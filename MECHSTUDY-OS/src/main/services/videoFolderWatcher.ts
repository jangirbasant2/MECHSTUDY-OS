import { existsSync, openSync, closeSync, readdirSync, statSync, watch, type FSWatcher } from 'node:fs';
import { mkdir, rename } from 'node:fs/promises';
import { basename, dirname, extname, join, relative } from 'node:path';
import { getDb, all, get, getSetting } from '../db';
import { addLectures } from './lectures';
import { assertValidVideoPath } from './lecturesHelpers';
import { buildGeneratedLectureFilename, sanitizePathSegment } from './videoFactoryHelpers';
import { getDownloadsVideoDir, isAutomationDownloadInProgress } from './notebooklmAutomation';
import { registerDownloadedVideoItemById } from './videoFactory';
import {
  isWatchableVideoFilename,
  matchVideoFileToQueueItem,
  matchVideoFileToSubjectAndUnit,
  type QueueCandidateItem,
  type WatchableSubjectCandidate,
} from './videoFolderWatcherHelpers';

type VoidCallback = () => void;

let watcherInstance: FSWatcher | null = null;
let fallbackInterval: ReturnType<typeof setInterval> | null = null;
let debounceTimer: ReturnType<typeof setTimeout> | null = null;
let scanInProgress = false;
let lecturesUpdatedCallback: VoidCallback | null = null;

export interface SyncDownloadsResult {
  folder: string;
  scannedCount: number;
  importedCount: number;
  importedPaths: string[];
}

export function ensureDownloadsVideoFolder(): string {
  return getDownloadsVideoDir();
}

function collectMp4FilesRecursively(rootDir: string, currentDir = rootDir): string[] {
  if (!existsSync(currentDir)) return [];
  const results: string[] = [];

  for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
    const full = join(currentDir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name.startsWith('.') || entry.name === '_incoming') continue;
      results.push(...collectMp4FilesRecursively(rootDir, full));
    } else if (entry.isFile() && isWatchableVideoFilename(entry.name)) {
      results.push(full);
    }
  }
  return results;
}

/** Verify Chrome finished flushing the `.mp4` and no `.crdownload` or write lock remains. */
async function isFileStableAndComplete(filePath: string, skipDelay = false): Promise<boolean> {
  if (!existsSync(filePath)) return false;

  // Check if Chrome still has a matching `.crdownload` partial file
  const dir = dirname(filePath);
  const nameLower = basename(filePath).toLowerCase();
  try {
    const siblings = readdirSync(dir);
    if (
      siblings.some(s => {
        const sl = s.toLowerCase();
        return (sl.endsWith('.crdownload') || sl.endsWith('.tmp')) && sl.startsWith(nameLower);
      })
    ) {
      return false;
    }
  } catch {
    return false;
  }

  let st1: ReturnType<typeof statSync>;
  try {
    st1 = statSync(filePath);
    if (!st1.isFile() || st1.size <= 0) return false;
  } catch {
    return false;
  }

  if (!skipDelay) {
    await new Promise(r => setTimeout(r, 1200));
    try {
      const st2 = statSync(filePath);
      if (st2.size !== st1.size || st2.size <= 0) return false;
    } catch {
      return false;
    }
  }

  // Confirm readable without sharing violation
  try {
    const fd = openSync(filePath, 'r');
    closeSync(fd);
    return true;
  } catch {
    return false;
  }
}

function getQueueCandidateItems(): QueueCandidateItem[] {
  const rows = all<any>(`
    SELECT i.id AS item_id, i.job_id, j.status AS job_status, j.mode, j.semester,
           j.subject_id, j.subject_name, i.unit_id, i.unit_number, i.unit_title,
           i.sort_order, i.status AS item_status, i.video_title, i.topic_titles_json,
           i.pyq_reference
    FROM video_gen_items i
    JOIN video_gen_jobs j ON j.id = i.job_id
    WHERE i.status IN ('ready_to_download', 'generating', 'pending', 'paused', 'rate_limited')
    ORDER BY
      CASE WHEN i.status = 'ready_to_download' THEN 0
           WHEN j.status = 'running' AND i.status = 'generating' THEN 1
           WHEN j.status = 'running' THEN 2
           WHEN j.status = 'paused' THEN 3
           ELSE 4 END ASC,
      i.attempts DESC,
      i.sort_order ASC,
      i.id ASC
  `);

  return rows.map(r => {
    let topicTitles: string[] = [];
    try {
      topicTitles = JSON.parse(r.topic_titles_json || '[]');
    } catch {
      topicTitles = [];
    }
    return {
      itemId: Number(r.item_id),
      jobId: Number(r.job_id),
      jobStatus: String(r.job_status || 'paused'),
      mode: r.mode === 'GATE' ? 'GATE' : 'RTU',
      semester: r.semester != null ? Number(r.semester) : null,
      subjectId: r.subject_id != null ? Number(r.subject_id) : null,
      subjectName: String(r.subject_name || ''),
      unitId: r.unit_id != null ? Number(r.unit_id) : null,
      unitNumber: r.unit_number != null ? Number(r.unit_number) : null,
      unitTitle: String(r.unit_title || 'General'),
      sortOrder: Number(r.sort_order || 1),
      itemStatus: String(r.item_status || 'pending'),
      videoTitle: String(r.video_title || ''),
      topicTitles,
      pyqReference: r.pyq_reference ?? null,
    };
  });
}

function getWatchableSubjects(): WatchableSubjectCandidate[] {
  const subs = all<any>(`
    SELECT s.id, s.name, s.code, s.semester, v.exam_type AS mode
    FROM subjects s
    JOIN syllabus_versions v ON v.id = s.version_id
    WHERE v.exam_type IN ('RTU', 'GATE')
      AND (s.code IS NULL OR s.code NOT IN ('3ME1-02', '4ME1-02'))
      AND s.name NOT LIKE '%Technical Communication%'
    ORDER BY v.exam_type ASC, COALESCE(s.semester, 99), s.sort_order ASC
  `);

  const units = all<any>('SELECT id, subject_id, number, title FROM units ORDER BY number ASC');
  const unitsBySub = new Map<number, Array<{ id: number; number: number; title: string }>>();
  for (const u of units) {
    const sid = Number(u.subject_id);
    if (!unitsBySub.has(sid)) unitsBySub.set(sid, []);
    unitsBySub.get(sid)!.push({ id: Number(u.id), number: Number(u.number), title: String(u.title) });
  }

  return subs.map(s => ({
    id: Number(s.id),
    name: String(s.name),
    code: s.code ?? null,
    semester: s.semester != null ? Number(s.semester) : null,
    mode: s.mode === 'GATE' ? 'GATE' : 'RTU',
    units: unitsBySub.get(Number(s.id)) ?? [],
  }));
}

async function moveSafely(srcPath: string, targetPath: string): Promise<string> {
  if (srcPath.toLowerCase() === targetPath.toLowerCase()) return srcPath;
  await mkdir(dirname(targetPath), { recursive: true });
  // Avoid clobbering an existing distinct file
  let finalTarget = targetPath;
  if (existsSync(finalTarget)) {
    const base = basename(targetPath, extname(targetPath));
    finalTarget = join(dirname(targetPath), `${base}_${Date.now()}.mp4`);
  }
  await rename(srcPath, finalTarget);
  return finalTarget;
}

/** Scan `Downloads\video` for stabilized `.mp4` files, organize them cleanly, link queue items, and register into Lectures. */
export async function scanAndSyncDownloadsVideoFolder(opts?: {
  skipStabilityDelay?: boolean;
}): Promise<SyncDownloadsResult> {
  const folder = ensureDownloadsVideoFolder();
  if (scanInProgress) {
    return { folder, scannedCount: 0, importedCount: 0, importedPaths: [] };
  }

  scanInProgress = true;
  const importedPaths: string[] = [];

  try {
    // Ensure DB initialized
    getDb();

    const files = collectMp4FilesRecursively(folder);
    const activeAutomation = isAutomationDownloadInProgress();
    const preferredMode: 'RTU' | 'GATE' =
      getSetting('activeExamMode', 'RTU') === 'GATE' ? 'GATE' : 'RTU';

    for (const filePath of files) {
      // Check if file is already imported in SQLite lectures
      const existingLecture = get<{ id: number }>(
        'SELECT id FROM lectures WHERE LOWER(file_path) = LOWER(?)',
        filePath,
      );
      if (existingLecture) continue;

      // While automation owns an active transfer in top-level Downloads\video, let automation handle naming first
      const rel = relative(folder, filePath);
      const isTopLevel = !rel.includes('\\') && !rel.includes('/');
      if (activeAutomation && isTopLevel) continue;

      const stable = await isFileStableAndComplete(filePath, Boolean(opts?.skipStabilityDelay));
      if (!stable) continue;

      const validatedSrc = assertValidVideoPath(filePath, 'Downloads video auto-import');
      const queueCandidates = getQueueCandidateItems();
      const matchedItem = matchVideoFileToQueueItem(basename(validatedSrc), queueCandidates);

      if (matchedItem) {
        const subFolder = sanitizePathSegment(matchedItem.subjectName, `Subject_${matchedItem.subjectId || matchedItem.jobId}`);
        const unitFolder = `Unit_${matchedItem.unitNumber ?? 1}_${sanitizePathSegment(matchedItem.unitTitle, 'Unit')}`;
        const organizedName = buildGeneratedLectureFilename(
          matchedItem.unitNumber,
          matchedItem.sortOrder,
          matchedItem.videoTitle,
        );
        const destPath = join(folder, subFolder, unitFolder, organizedName);
        const finalPath = await moveSafely(validatedSrc, destPath);
        registerDownloadedVideoItemById(matchedItem.itemId, finalPath);
        importedPaths.push(finalPath);
        continue;
      }

      // Manual download or standalone `.mp4`: match subject/unit from filename/folder and import directly
      const relDir = dirname(rel) === '.' ? '' : dirname(rel);
      const match = matchVideoFileToSubjectAndUnit(
        basename(validatedSrc),
        relDir,
        getWatchableSubjects(),
        preferredMode,
      );

      let finalPath = validatedSrc;
      if (match.subject && isTopLevel) {
        const subFolder = sanitizePathSegment(match.subject.name, `Subject_${match.subject.id}`);
        const unitSub = match.unitNumber ? `Unit_${match.unitNumber}` : 'General';
        finalPath = await moveSafely(validatedSrc, join(folder, subFolder, unitSub, basename(validatedSrc)));
      }

      const safeDest = assertValidVideoPath(finalPath, 'Downloads lecture video');
      const chapterName = match.unitNumber ? `Unit ${match.unitNumber}` : 'Downloads Auto-Import';
      const title = basename(safeDest, extname(safeDest)).replace(/[_-]+/g, ' ').trim() || 'Lecture Video';

      addLectures([
        {
          mode: match.subject ? match.subject.mode : preferredMode,
          semester: match.subject?.mode === 'RTU' ? match.subject.semester : null,
          subjectId: match.subject ? match.subject.id : null,
          unitId: match.unitId,
          chapterName,
          title,
          filePath: safeDest,
        },
      ]);
      importedPaths.push(safeDest);
    }

    if (importedPaths.length > 0) {
      console.log(`[videoWatcher] Auto-imported ${importedPaths.length} video(s) from ${folder}`);
      lecturesUpdatedCallback?.();
    }

    return {
      folder,
      scannedCount: files.length,
      importedCount: importedPaths.length,
      importedPaths,
    };
  } finally {
    scanInProgress = false;
  }
}

export function startVideoFolderWatcher(onLecturesUpdated?: VoidCallback): void {
  if (onLecturesUpdated) {
    lecturesUpdatedCallback = onLecturesUpdated;
  }
  const folder = ensureDownloadsVideoFolder();

  if (!watcherInstance) {
    try {
      watcherInstance = watch(folder, { recursive: true }, (_event, filename) => {
        if (filename && (String(filename).endsWith('.crdownload') || String(filename).endsWith('.tmp'))) {
          return;
        }
        if (debounceTimer) clearTimeout(debounceTimer);
        debounceTimer = setTimeout(() => {
          void scanAndSyncDownloadsVideoFolder().catch((err) => {
            console.warn('[videoWatcher] Scan error:', err instanceof Error ? err.message : String(err));
          });
        }, 1500);
      });
    } catch (err) {
      console.warn('[videoWatcher] fs.watch fallback to polling:', err instanceof Error ? err.message : String(err));
    }
  }

  if (!fallbackInterval) {
    fallbackInterval = setInterval(() => {
      void scanAndSyncDownloadsVideoFolder().catch(() => {});
    }, 12_000);
  }

  // Initial startup scan (deferred 2.5s so main window + IPC listener are ready)
  setTimeout(() => {
    void scanAndSyncDownloadsVideoFolder().catch(() => {});
  }, 2500);
}

export function stopVideoFolderWatcher(): void {
  if (debounceTimer) {
    clearTimeout(debounceTimer);
    debounceTimer = null;
  }
  if (fallbackInterval) {
    clearInterval(fallbackInterval);
    fallbackInterval = null;
  }
  if (watcherInstance) {
    try {
      watcherInstance.close();
    } catch {
      // ignore close errors
    }
    watcherInstance = null;
  }
}
