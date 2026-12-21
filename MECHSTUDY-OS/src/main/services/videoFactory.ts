import { app, Notification, shell } from 'electron';
import { existsSync, renameSync, copyFileSync, unlinkSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { getDb, all, get, run, tx, getSetting, setSetting } from '../db';
import { addLectures, listLectures } from './lectures';
import { assertValidVideoPath } from './lecturesHelpers';
import {
  buildGeneratedLectureFilename,
  buildSubjectStudyRoadmapSteps,
  detectNotebookLmQuotaError,
  findCoveredExistingLectureForItem,
  isRetryDue,
  matchArtifactTitleToTarget,
  normalizeVideoFactorySettings,
  parseNotebookLmResetTime,
  resolveItemVisualPrompt,
  resolveVideoOutputBaseDir,
  sanitizePathSegment,
  selectCompletedJobsToPrune,
} from './videoFactoryHelpers';
import { selectSubjectSourcePdfs, splitPdfForNotebookLm } from './videoFactorySources';
import { planSubjectLectureVideos } from './videoFactoryPlanner';
import {
  checkNotebookLmAuthStatus,
  executeNotebookLmVideoItem,
  getDownloadsVideoDir,
  NotebookLmStepError,
  openNotebookLmLoginWindow,
  runNotebookLmReadySweep,
  type SweptCardDownloadPayload,
} from './notebooklmAutomation';
import type {
  LectureRow,
  NotebookLmAuthStatus,
  SubjectStudyRoadmap,
  SyncReadyVideosResult,
  VideoFactoryProgressEvent,
  VideoFactorySettings,
  VideoGenChunkInfo,
  VideoGenItemRecord,
  VideoGenItemStatus,
  VideoGenJobDetail,
  VideoGenJobRecord,
  VideoGenJobStatus,
  VideoGenSourceDoc,
} from '../../shared/types';

type ProgressListener = (ev: VideoFactoryProgressEvent) => void;

const listeners = new Set<ProgressListener>();
const activeJobControllers = new Map<number, AbortController>();
let schedulerTimer: ReturnType<typeof setInterval> | null = null;
let schedulerRunning = false;

export function onVideoFactoryProgress(cb: ProgressListener): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

function emitProgress(ev: VideoFactoryProgressEvent): void {
  for (const cb of listeners) {
    try {
      cb(ev);
    } catch {
      // ignore listener errors
    }
  }
}

function mapJobRow(row: any): VideoGenJobRecord {
  let sourceDocs: VideoGenSourceDoc[] = [];
  let chunkFiles: VideoGenChunkInfo[] = [];
  try {
    sourceDocs = JSON.parse(row.source_docs_json || '[]');
  } catch {
    sourceDocs = [];
  }
  try {
    chunkFiles = JSON.parse(row.chunk_files_json || '[]');
  } catch {
    chunkFiles = [];
  }

  return {
    id: Number(row.id),
    mode: row.mode === 'GATE' ? 'GATE' : 'RTU',
    semester: row.semester != null ? Number(row.semester) : null,
    subject_id: row.subject_id != null ? Number(row.subject_id) : null,
    subject_name: String(row.subject_name),
    subject_code: row.subject_code ?? null,
    notebook_name: String(row.notebook_name),
    notebook_url: row.notebook_url ?? null,
    source_docs: sourceDocs,
    chunk_files: chunkFiles,
    status: row.status as VideoGenJobStatus,
    total_items: Number(row.total_items || 0),
    completed_items: Number(row.completed_items || 0),
    cooldown_hours: Number(row.cooldown_hours || 5),
    retry_after: row.retry_after ?? null,
    last_error: row.last_error ?? null,
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  };
}

function mapItemRow(row: any): VideoGenItemRecord {
  let topicIds: number[] = [];
  let topicTitles: string[] = [];
  try {
    topicIds = JSON.parse(row.topic_ids_json || '[]');
  } catch {
    topicIds = [];
  }
  try {
    topicTitles = JSON.parse(row.topic_titles_json || '[]');
  } catch {
    topicTitles = [];
  }

  return {
    id: Number(row.id),
    job_id: Number(row.job_id),
    sort_order: Number(row.sort_order || 0),
    unit_id: row.unit_id != null ? Number(row.unit_id) : null,
    unit_number: row.unit_number != null ? Number(row.unit_number) : null,
    unit_title: String(row.unit_title || 'General'),
    topic_ids: topicIds,
    topic_titles: topicTitles,
    video_title: String(row.video_title),
    prompt_text: String(row.prompt_text),
    visual_prompt: resolveItemVisualPrompt({
      visual_prompt: row.visual_prompt,
      unit_number: row.unit_number != null ? Number(row.unit_number) : 1,
      unit_title: String(row.unit_title || 'General'),
      video_title: String(row.video_title),
      topic_titles: topicTitles,
    }),
    pyq_reference: row.pyq_reference ?? null,
    chunk_index: Number(row.chunk_index || 0),
    status: row.status as VideoGenItemStatus,
    output_path: row.output_path ?? null,
    lecture_id: row.lecture_id != null ? Number(row.lecture_id) : null,
    nlm_artifact_signature: row.nlm_artifact_signature ?? null,
    error_message: row.error_message ?? null,
    attempts: Number(row.attempts || 0),
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  };
}

function reconcileJobCounters(jobId: number): VideoGenJobRecord | null {
  const row = get<any>('SELECT * FROM video_gen_jobs WHERE id = ?', jobId);
  if (!row) return null;

  const stats = get<{ total: number; completed: number }>(
    `SELECT COUNT(*) AS total,
            COALESCE(SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END), 0) AS completed
     FROM video_gen_items WHERE job_id = ?`,
    jobId,
  ) ?? { total: 0, completed: 0 };

  let nextStatus = row.status as VideoGenJobStatus;
  if (stats.total > 0 && stats.completed >= stats.total) {
    nextStatus = 'completed';
  }

  run(
    `UPDATE video_gen_jobs
     SET total_items = ?, completed_items = ?, status = ?, updated_at = datetime('now')
     WHERE id = ?`,
    stats.total,
    stats.completed,
    nextStatus,
    jobId,
  );

  if (nextStatus === 'completed' && row.status !== 'completed') {
    pruneCompletedVideoGenJobs();
  }

  const updated = get<any>('SELECT * FROM video_gen_jobs WHERE id = ?', jobId);
  return updated ? mapJobRow(updated) : null;
}

export function getVideoFactorySettings(): VideoFactorySettings {
  const fmtRaw = getSetting('videoFactory.format', 'explainer');
  const cooldownRaw = Number(getSetting('videoFactory.cooldownHours', '5'));
  const historyLimitRaw = Number(getSetting('videoFactory.historyLimit', '5'));
  const autoSweepRaw = getSetting('videoFactory.autoSweep', 'true');
  return normalizeVideoFactorySettings({
    format: fmtRaw as VideoFactorySettings['format'],
    cooldownHours: cooldownRaw,
    historyLimit: historyLimitRaw,
    autoSweep: autoSweepRaw !== 'false',
  });
}

export function updateVideoFactorySettings(
  patch: Partial<VideoFactorySettings>,
): VideoFactorySettings {
  const current = getVideoFactorySettings();
  const next = normalizeVideoFactorySettings({ ...current, ...patch });
  setSetting('videoFactory.format', next.format);
  setSetting('videoFactory.cooldownHours', String(next.cooldownHours));
  setSetting('videoFactory.historyLimit', String(next.historyLimit));
  setSetting('videoFactory.autoSweep', next.autoSweep ? 'true' : 'false');
  pruneCompletedVideoGenJobs(next.historyLimit);
  return next;
}

/** Auto-prune completed jobs beyond `keepLimit` (default 5); never deletes lectures or disk `.mp4` files. */
export function pruneCompletedVideoGenJobs(keepLimit?: number): number {
  const limit = keepLimit ?? getVideoFactorySettings().historyLimit;
  const rows = all<{ id: number; status: string }>(
    'SELECT id, status FROM video_gen_jobs ORDER BY id DESC',
  );
  const toDelete = selectCompletedJobsToPrune(rows, limit);
  if (toDelete.length === 0) return 0;

  let deleted = 0;
  tx(() => {
    for (const id of toDelete) {
      const res = run('DELETE FROM video_gen_jobs WHERE id = ? AND status = \'completed\'', id);
      deleted += res.changes;
    }
  });
  return deleted;
}

/** Normalize stale 'running' jobs/items left behind by an abrupt app close when no active controller is attached. */
export function recoverStaleRunningJobs(): number {
  const staleRows = all<{ id: number }>(
    `SELECT id FROM video_gen_jobs WHERE status = 'running'`,
  ).filter((row) => !activeJobControllers.has(Number(row.id)));

  for (const row of staleRows) {
    run(
      `UPDATE video_gen_items
       SET status = 'pending', updated_at = datetime('now')
       WHERE job_id = ? AND status = 'generating'`,
      row.id,
    );
    run(
      `UPDATE video_gen_jobs
       SET status = 'paused', updated_at = datetime('now')
       WHERE id = ?`,
      row.id,
    );
  }
  return staleRows.length;
}

export function listVideoGenJobs(filter?: { mode?: 'RTU' | 'GATE'; subjectId?: number }): VideoGenJobRecord[] {
  recoverStaleRunningJobs();
  const where: string[] = [];
  const params: unknown[] = [];
  if (filter?.mode) {
    where.push('mode = ?');
    params.push(filter.mode);
  }
  if (filter?.subjectId) {
    where.push('subject_id = ?');
    params.push(Number(filter.subjectId));
  }

  const rows = all<any>(
    `SELECT * FROM video_gen_jobs
     ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
     ORDER BY id DESC`,
    ...params,
  );
  return rows.map(mapJobRow);
}

export function getVideoGenJobDetail(jobId: number): VideoGenJobDetail | null {
  const jobRow = get<any>('SELECT * FROM video_gen_jobs WHERE id = ?', Number(jobId));
  if (!jobRow) return null;
  const itemRows = all<any>(
    'SELECT * FROM video_gen_items WHERE job_id = ? ORDER BY sort_order ASC, id ASC',
    Number(jobId),
  );
  return {
    job: mapJobRow(jobRow),
    items: itemRows.map(mapItemRow),
  };
}

export async function createVideoGenPlan(input: {
  subjectId: number;
  mode?: 'RTU' | 'GATE';
  cooldownHours?: number;
  autoStart?: boolean;
}): Promise<VideoGenJobDetail> {
  const db = getDb();
  const subRow = get<{ id: number; name: string; code: string | null; semester: number | null; exam_type?: string }>(
    `SELECT s.id, s.name, s.code, s.semester, v.exam_type
     FROM subjects s
     JOIN syllabus_versions v ON v.id = s.version_id
     WHERE s.id = ?`,
    Number(input.subjectId),
  );

  if (!subRow) {
    throw new Error(`Subject ID ${input.subjectId} not found.`);
  }
  if (
    subRow.code === '3ME1-02' ||
    subRow.code === '4ME1-02' ||
    /technical\s+communication/i.test(subRow.name)
  ) {
    throw new Error('Technical Communication is excluded from MECHSTUDY OS.');
  }

  const vfSettings = getVideoFactorySettings();
  const mode: 'RTU' | 'GATE' = input.mode === 'GATE' || subRow.exam_type === 'GATE' ? 'GATE' : 'RTU';
  const cooldownHours = input.cooldownHours && Number(input.cooldownHours) > 0
    ? Number(input.cooldownHours)
    : vfSettings.cooldownHours;

  // 1. Select best source PDFs (preferring detailed notes)
  const sourceDocs = selectSubjectSourcePdfs(db, subRow.id, subRow.name, subRow.code);

  // 2. Split oversized PDFs non-destructively inside app temp folder
  const tempRoot = join(
    app.getPath('temp'),
    'mechstudy-nlm-chunks',
    `${sanitizePathSegment(subRow.name, 'sub')}-${Date.now()}`,
  );
  const chunks = sourceDocs.length > 0
    ? await splitPdfForNotebookLm(sourceDocs, tempRoot)
    : [];

  // 3. Plan granular unit & topic videos with mandatory interactive prompts
  const plan = await planSubjectLectureVideos({
    subjectId: subRow.id,
    mode,
    chunkCount: Math.max(1, chunks.length),
  });

  const notebookName = `MECHSTUDY — ${subRow.name}`;
  let createdJobId = 0;

  tx(() => {
    const res = run(
      `INSERT INTO video_gen_jobs (
        mode, semester, subject_id, subject_name, subject_code, notebook_name,
        source_docs_json, chunk_files_json, status, total_items, completed_items, cooldown_hours
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'paused', ?, 0, ?)`,
      mode,
      mode === 'RTU' ? subRow.semester : null,
      subRow.id,
      subRow.name,
      subRow.code,
      notebookName,
      JSON.stringify(sourceDocs),
      JSON.stringify(chunks),
      plan.items.length,
      cooldownHours,
    );
    createdJobId = Number(res.lastInsertRowid);

    for (const item of plan.items) {
      run(
        `INSERT INTO video_gen_items (
          job_id, sort_order, unit_id, unit_number, unit_title,
          topic_ids_json, topic_titles_json, video_title, prompt_text, visual_prompt,
          pyq_reference, chunk_index, status
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')`,
        createdJobId,
        item.sortOrder,
        item.unitId,
        item.unitNumber,
        item.unitTitle,
        JSON.stringify(item.topicIds),
        JSON.stringify(item.topicTitles),
        item.videoTitle,
        item.promptText,
        item.visualPrompt,
        item.pyqReference,
        item.chunkIndex,
      );
    }
  });

  if (input.autoStart) {
    void startOrResumeVideoGenJob(createdJobId, { forceResumeNow: true }).catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[NLM] Failed starting job ${createdJobId}: ${msg}`);
      run(
        `UPDATE video_gen_jobs SET status = 'paused', last_error = ?, updated_at = datetime('now') WHERE id = ?`,
        msg,
        createdJobId,
      );
      emitProgress({
        jobId: createdJobId,
        status: 'paused',
        stage: 'error',
        message: `Error: ${msg}`,
        completedItems: 0,
        totalItems: plan.items.length,
        manualAssistRequired: true,
      });
    });
  }

  return getVideoGenJobDetail(createdJobId)!;
}

function registerDownloadedVideoAsLecture(item: VideoGenItemRecord, job: VideoGenJobRecord, filePath: string): LectureRow {
  const safePath = assertValidVideoPath(filePath, 'generated lecture video');
  const chapterName = `Unit ${item.unit_number ?? 1}: ${item.unit_title}`.slice(0, 120);
  const added = addLectures([
    {
      mode: job.mode,
      semester: job.mode === 'RTU' ? job.semester : null,
      subjectId: job.subject_id,
      unitId: item.unit_id,
      chapterName,
      title: item.video_title,
      filePath: safePath,
    },
  ]);

  const lecture = added[0];
  const topicSummary = [
    ...item.topic_titles,
    item.pyq_reference ? `Closing PYQ: ${item.pyq_reference}` : '',
  ]
    .filter(Boolean)
    .join(' | ');

  if (lecture && topicSummary) {
    run('UPDATE lectures SET topic_summary = ? WHERE id = ?', topicSummary.slice(0, 1500), lecture.id);
    lecture.topic_summary = topicSummary.slice(0, 1500);
  }

  return lecture;
}

/** Register a finished video file cleanly into Lectures and mark its queue item completed. */
export function registerDownloadedVideoItemById(itemId: number, filePath: string): VideoGenJobDetail {
  const itemRow = get<any>('SELECT * FROM video_gen_items WHERE id = ?', Number(itemId));
  if (!itemRow) throw new Error(`Video item ${itemId} not found.`);
  const item = mapItemRow(itemRow);
  const jobRow = get<any>('SELECT * FROM video_gen_jobs WHERE id = ?', item.job_id);
  if (!jobRow) throw new Error(`Video job ${item.job_id} not found.`);
  const job = mapJobRow(jobRow);

  const safePath = assertValidVideoPath(filePath, 'lecture video');
  if (!existsSync(safePath)) {
    throw new Error('Selected video file does not exist on disk.');
  }

  const lecture = registerDownloadedVideoAsLecture(item, job, safePath);

  run(
    `UPDATE video_gen_items
     SET status = 'completed', output_path = ?, lecture_id = ?, error_message = NULL, updated_at = datetime('now')
     WHERE id = ?`,
    safePath,
    lecture.id,
    item.id,
  );

  const updatedJob = reconcileJobCounters(job.id)!;
  emitProgress({
    jobId: job.id,
    itemId: item.id,
    status: updatedJob.status,
    stage: 'imported',
    message: `Added to Lectures: "${item.video_title}" (${updatedJob.completed_items}/${updatedJob.total_items}).`,
    completedItems: updatedJob.completed_items,
    totalItems: updatedJob.total_items,
  });

  return getVideoGenJobDetail(job.id)!;
}

export async function manualAttachVideoToItem(itemId: number, filePath: string): Promise<VideoGenJobDetail> {
  return registerDownloadedVideoItemById(itemId, filePath);
}

function getKnownArtifactSignatures(): Set<string> {
  const sigs = new Set<string>();
  try {
    const aRows = all<{ signature: string }>('SELECT signature FROM nlm_downloaded_artifacts');
    for (const r of aRows) {
      if (r.signature) sigs.add(String(r.signature));
    }
    const iRows = all<{ sig: string }>(
      `SELECT nlm_artifact_signature AS sig FROM video_gen_items
       WHERE nlm_artifact_signature IS NOT NULL AND nlm_artifact_signature != ''`,
    );
    for (const r of iRows) {
      if (r.sig) sigs.add(String(r.sig));
    }
  } catch {
    // ignore before migration 23 in partial test contexts
  }
  return sigs;
}

function recordDownloadedArtifactSignature(opts: {
  notebookUrl: string;
  signature: string;
  title: string;
  duration: string;
  filePath: string;
  lectureId: number | null;
  jobItemId: number | null;
}): void {
  if (!opts.signature) return;
  try {
    run(
      `INSERT INTO nlm_downloaded_artifacts (
         notebook_url, signature, artifact_title, duration_text, file_path, lecture_id, job_item_id
       ) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(signature) DO UPDATE SET
         notebook_url = COALESCE(NULLIF(excluded.notebook_url, ''), notebook_url),
         file_path = excluded.file_path,
         lecture_id = COALESCE(excluded.lecture_id, lecture_id),
         job_item_id = COALESCE(excluded.job_item_id, job_item_id),
         downloaded_at = datetime('now')`,
      opts.notebookUrl || '',
      opts.signature,
      opts.title || 'NotebookLM Video',
      opts.duration || '',
      opts.filePath,
      opts.lectureId,
      opts.jobItemId,
    );
  } catch (err) {
    console.warn('[videoFactory] Failed persisting artifact signature:', err instanceof Error ? err.message : String(err));
  }
}

async function moveFileSafelyAcrossDevices(srcPath: string, targetPath: string): Promise<string> {
  if (srcPath.toLowerCase() === targetPath.toLowerCase()) return srcPath;
  await mkdir(dirname(targetPath), { recursive: true });
  let finalTarget = targetPath;
  if (existsSync(finalTarget)) {
    const stem = basename(targetPath, '.mp4');
    finalTarget = join(dirname(targetPath), `${stem}_${Date.now()}.mp4`);
  }
  try {
    renameSync(srcPath, finalTarget);
  } catch {
    copyFileSync(srcPath, finalTarget);
    try {
      unlinkSync(srcPath);
    } catch {
      // ignore temp cleanup failure
    }
  }
  return finalTarget;
}

function loadUnitsAndTopicsForSubject(subjectId: number | null) {
  if (!subjectId) return [];
  const units = all<{ id: number; number: number; title: string }>(
    'SELECT id, number, title FROM units WHERE subject_id = ? ORDER BY number ASC',
    Number(subjectId),
  );
  const topics = all<{ id: number; unit_id: number; title: string }>(
    `SELECT t.id, t.unit_id, t.title
     FROM topics t
     JOIN units u ON u.id = t.unit_id
     WHERE u.subject_id = ?
     ORDER BY u.number ASC, t.sort_order ASC, t.id ASC`,
    Number(subjectId),
  );
  const byUnit = new Map<number, Array<{ id: number; title: string }>>();
  for (const t of topics) {
    const arr = byUnit.get(Number(t.unit_id)) ?? [];
    arr.push({ id: Number(t.id), title: String(t.title) });
    byUnit.set(Number(t.unit_id), arr);
  }
  return units.map(u => ({
    id: Number(u.id),
    number: Number(u.number),
    title: String(u.title),
    topics: byUnit.get(Number(u.id)) ?? [],
  }));
}

async function registerSweptStudioCard(opts: {
  payload: SweptCardDownloadPayload;
  job?: VideoGenJobRecord | null;
  items?: VideoGenItemRecord[];
  subjectId?: number | null;
  subjectName?: string | null;
  mode?: 'RTU' | 'GATE';
  semester?: number | null;
}): Promise<{ filePath: string; lectureId: number; unitNumber: number | null }> {
  const { payload, job } = opts;
  const card = payload.card;
  const items = opts.items ?? [];
  const subjectId = job?.subject_id ?? opts.subjectId ?? null;
  const subjectName = job?.subject_name ?? opts.subjectName ?? 'NotebookLM Lectures';
  const mode: 'RTU' | 'GATE' = job?.mode ?? opts.mode ?? 'RTU';
  const semester = mode === 'RTU' ? (job?.semester ?? opts.semester ?? null) : null;

  const units = loadUnitsAndTopicsForSubject(subjectId);
  const match = matchArtifactTitleToTarget({
    artifactTitle: card.title,
    jobItems: items,
    units,
  });

  const matchedItem =
    match.matchedJobItemId != null
      ? items.find(i => i.id === match.matchedJobItemId) ?? null
      : null;

  const baseVideosDir = resolveVideoOutputBaseDir({
    videosFolderSetting: getSetting('videosFolder', ''),
    lecturesFolderSetting: getSetting('lecturesFolder', ''),
    projectRootSetting: getSetting('projectRoot', ''),
    downloadsVideoPath: getDownloadsVideoDir(),
    userDataPath: app.getPath('userData'),
  });
  const subFolder = sanitizePathSegment(subjectName, `subject_${subjectId || job?.id || 'nlm'}`);
  const unitFolder = match.unitNumber
    ? `Unit_${match.unitNumber}_${sanitizePathSegment(match.unitTitle || 'Unit', 'Unit')}`
    : 'General';
  const outputFilename =
    match.matchedItemCanComplete && matchedItem
      ? buildGeneratedLectureFilename(match.unitNumber, matchedItem.sort_order, matchedItem.video_title)
      : buildGeneratedLectureFilename(match.unitNumber, items.length + 1, card.title || 'Explainer');

  const rawSafe = assertValidVideoPath(payload.rawFilePath, 'swept NotebookLM lecture');
  const destPath = join(baseVideosDir, subFolder, unitFolder, outputFilename);
  const finalPath = assertValidVideoPath(
    await moveFileSafelyAcrossDevices(rawSafe, destPath),
    'organized NotebookLM lecture',
  );

  const chapterName = match.unitNumber
    ? `Unit ${match.unitNumber}: ${match.unitTitle || 'Topic'}`.slice(0, 120)
    : 'NotebookLM Studio';
  const lectureTitle =
    match.matchedItemCanComplete && matchedItem
      ? matchedItem.video_title
      : card.title || outputFilename.replace(/\.mp4$/i, '');

  const summaryParts = Array.from(
    new Set([
      card.title,
      ...(match.topicTitles || []),
      matchedItem?.pyq_reference ? `Closing PYQ: ${matchedItem.pyq_reference}` : '',
    ].filter(Boolean)),
  );
  const topicSummary = summaryParts.join(' | ').slice(0, 1500);

  const added = addLectures([
    {
      mode,
      semester,
      subjectId,
      unitId: match.unitId,
      chapterName,
      title: lectureTitle,
      topicSummary,
      filePath: finalPath,
    },
  ]);
  const lecture = added[0];

  if (match.matchedItemCanComplete && matchedItem && job) {
    run(
      `UPDATE video_gen_items
       SET status = 'completed', output_path = ?, lecture_id = ?, nlm_artifact_signature = ?,
           error_message = NULL, updated_at = datetime('now')
       WHERE id = ?`,
      finalPath,
      lecture.id,
      card.signature,
      matchedItem.id,
    );
    const updatedJob = reconcileJobCounters(job.id);
    if (updatedJob) {
      emitProgress({
        jobId: job.id,
        itemId: matchedItem.id,
        status: updatedJob.status,
        stage: 'imported',
        message: `Swept & imported "${lectureTitle}" (${updatedJob.completed_items}/${updatedJob.total_items})`,
        completedItems: updatedJob.completed_items,
        totalItems: updatedJob.total_items,
      });
    }
  } else if (job) {
    emitProgress({
      jobId: job.id,
      status: job.status,
      stage: 'imported',
      message: `Swept ready Studio video "${card.title}" into Unit ${match.unitNumber ?? 1}`,
      completedItems: job.completed_items,
      totalItems: job.total_items,
    });
  }

  recordDownloadedArtifactSignature({
    notebookUrl: payload.notebookUrl,
    signature: card.signature,
    title: card.title,
    duration: card.duration,
    filePath: finalPath,
    lectureId: lecture.id,
    jobItemId: match.matchedItemCanComplete && matchedItem ? matchedItem.id : null,
  });

  return {
    filePath: finalPath,
    lectureId: lecture.id,
    unitNumber: match.unitNumber,
  };
}

/**
 * Connect to NotebookLM Chrome session and sweep/download ALL finished Explainer Studio cards
 * (hovering each unread/finished card -> `⋮` -> `Download`), deduplicating by SQLite `nlm_artifact_signature`.
 */
export async function syncReadyNotebookVideos(opts?: {
  jobId?: number;
  notebookUrl?: string;
  notebookName?: string;
}): Promise<SyncReadyVideosResult> {
  let detail: VideoGenJobDetail | null = null;
  if (opts?.jobId) {
    detail = getVideoGenJobDetail(Number(opts.jobId));
  } else {
    const allJobs = listVideoGenJobs();
    if (opts?.notebookUrl) {
      const targetJob = allJobs.find(j => j.notebook_url === opts.notebookUrl);
      if (targetJob) detail = getVideoGenJobDetail(targetJob.id);
    } else if (opts?.notebookName) {
      const targetJob = allJobs.find(j => j.notebook_name === opts.notebookName);
      if (targetJob) detail = getVideoGenJobDetail(targetJob.id);
    }
    if (!detail && allJobs.length > 0) {
      const preferred =
        allJobs.find(j => j.status === 'running' || j.status === 'rate_limited' || j.status === 'paused') ??
        allJobs[0];
      detail = getVideoGenJobDetail(preferred.id);
    }
  }

  const notebookName = opts?.notebookName || detail?.job.notebook_name;
  const notebookUrl = opts?.notebookUrl || detail?.job.notebook_url;
  if (!notebookName && !notebookUrl) {
    throw new Error('Plan or open a subject in Video Factory first so MECHSTUDY OS knows which NotebookLM notebook to sweep.');
  }

  const knownSignatures = getKnownArtifactSignatures();
  const res = await runNotebookLmReadySweep({
    notebookName: notebookName || 'NotebookLM Studio',
    notebookUrl,
    knownSignatures,
    onNotebookUrl: (url) => {
      if (detail && url && url !== detail.job.notebook_url) {
        run("UPDATE video_gen_jobs SET notebook_url = ?, updated_at = datetime('now') WHERE id = ?", url, detail.job.id);
      }
    },
    onStatus: (msg) => {
      if (detail) {
        emitProgress({
          jobId: detail.job.id,
          status: detail.job.status,
          stage: 'sweeping',
          message: msg,
          completedItems: detail.job.completed_items,
          totalItems: detail.job.total_items,
        });
      }
    },
    onCardDownloaded: async (payload) => {
      const freshDetail = detail ? getVideoGenJobDetail(detail.job.id) : null;
      return registerSweptStudioCard({
        payload,
        job: freshDetail?.job ?? detail?.job ?? null,
        items: freshDetail?.items ?? detail?.items ?? [],
      });
    },
  });

  return res;
}

function reconcileJobItemsAgainstExistingLectures(jobId: number): number {
  const detail = getVideoGenJobDetail(jobId);
  if (!detail || !detail.job.subject_id) return 0;

  const existingLectures = listLectures({
    mode: detail.job.mode,
    subjectId: detail.job.subject_id,
  });
  let completedNow = 0;

  for (const item of detail.items) {
    if (item.status === 'completed') continue;
    const matchedLecture = findCoveredExistingLectureForItem(item, existingLectures);
    if (!matchedLecture || !existsSync(matchedLecture.file_path)) continue;

    run(
      `UPDATE video_gen_items
       SET status = 'completed', output_path = ?, lecture_id = ?, error_message = NULL, updated_at = datetime('now')
       WHERE id = ?`,
      matchedLecture.file_path,
      matchedLecture.id,
      item.id,
    );
    completedNow++;
    const updatedJob = reconcileJobCounters(jobId);
    if (updatedJob) {
      emitProgress({
        jobId,
        itemId: item.id,
        status: updatedJob.status,
        stage: 'completed_item',
        message: `Already covered by "${matchedLecture.title}" — advancing to next topic (${updatedJob.completed_items}/${updatedJob.total_items}).`,
        completedItems: updatedJob.completed_items,
        totalItems: updatedJob.total_items,
      });
    }
  }

  return completedNow;
}

export async function startOrResumeVideoGenJob(
  jobId: number,
  opts?: { forceResumeNow?: boolean; headless?: boolean; skipPreSweep?: boolean },
): Promise<VideoGenJobDetail> {
  const detail = getVideoGenJobDetail(jobId);
  if (!detail) throw new Error(`Video job ${jobId} not found.`);

  if (detail.job.status === 'running' && activeJobControllers.has(jobId)) {
    return detail;
  }

  if (
    !opts?.forceResumeNow &&
    detail.job.status === 'rate_limited' &&
    !isRetryDue(detail.job.retry_after)
  ) {
    return detail;
  }

  const controller = new AbortController();
  activeJobControllers.set(jobId, controller);

  run(
    `UPDATE video_gen_jobs SET status = 'running', retry_after = NULL, last_error = NULL, updated_at = datetime('now') WHERE id = ?`,
    jobId,
  );

  const baseVideosDir = resolveVideoOutputBaseDir({
    videosFolderSetting: getSetting('videosFolder', ''),
    lecturesFolderSetting: getSetting('lecturesFolder', ''),
    projectRootSetting: getSetting('projectRoot', ''),
    downloadsVideoPath: getDownloadsVideoDir(),
    userDataPath: app.getPath('userData'),
  });
  const outputBase = join(
    baseVideosDir,
    sanitizePathSegment(detail.job.subject_name, `subject_${detail.job.subject_id || jobId}`),
  );

  // First reconcile any items already covered by downloaded lectures on disk
  reconcileJobItemsAgainstExistingLectures(jobId);

  const refreshed = getVideoGenJobDetail(jobId)!;
  emitProgress({
    jobId,
    status: 'running',
    stage: 'starting',
    message: `Starting NotebookLM Video Factory for ${refreshed.job.subject_name}...`,
    completedItems: refreshed.job.completed_items,
    totalItems: refreshed.job.total_items,
  });

  try {
    const vfSettings = getVideoFactorySettings();
    let notebookUrl = refreshed.job.notebook_url;

    // Best-effort pre-run sweep so any finished Studio videos download & advance the queue immediately
    if (vfSettings.autoSweep && !opts?.skipPreSweep && notebookUrl) {
      try {
        await syncReadyNotebookVideos({ jobId });
        reconcileJobItemsAgainstExistingLectures(jobId);
      } catch (sweepErr: any) {
        if (sweepErr instanceof NotebookLmStepError && sweepErr.code === 'AUTH_REQUIRED') {
          throw sweepErr;
        }
        // Ignore transient sweep errors (e.g. notebook not yet created) so normal loop proceeds cleanly
      }
    }

    const itemsAfterSweep = getVideoGenJobDetail(jobId)!.items;
    const knownSignatures = getKnownArtifactSignatures();

    for (const item of itemsAfterSweep) {
      if (controller.signal.aborted) break;

      // Re-fetch current item status because pre-sweeps/callbacks may have completed it cleanly
      const latestItemRow = get<any>('SELECT * FROM video_gen_items WHERE id = ?', item.id);
      if (!latestItemRow) continue;
      const latestItem = mapItemRow(latestItemRow);
      if (latestItem.status === 'completed') continue;

      reconcileJobItemsAgainstExistingLectures(jobId);
      const afterDiskReconcile = get<{ status: string }>('SELECT status FROM video_gen_items WHERE id = ?', item.id);
      if (afterDiskReconcile?.status === 'completed') continue;

      run(
        `UPDATE video_gen_items SET status = 'generating', attempts = attempts + 1, error_message = NULL, updated_at = datetime('now') WHERE id = ?`,
        item.id,
      );

      emitProgress({
        jobId,
        itemId: item.id,
        status: 'running',
        stage: 'generating',
        message: `Generating "${item.video_title}" (${item.sort_order}/${refreshed.job.total_items})...`,
        completedItems: getVideoGenJobDetail(jobId)?.job.completed_items ?? refreshed.job.completed_items,
        totalItems: refreshed.job.total_items,
      });

      const unitFolder = `Unit_${item.unit_number ?? 1}_${sanitizePathSegment(item.unit_title, 'Unit')}`;
      const outputDir = join(outputBase, unitFolder);
      const outputFilename = buildGeneratedLectureFilename(item.unit_number, item.sort_order, item.video_title);

      try {
        const effectiveVisualPrompt = resolveItemVisualPrompt({
          visual_prompt: item.visual_prompt,
          subject_name: refreshed.job.subject_name,
          unit_number: item.unit_number,
          unit_title: item.unit_title,
          video_title: item.video_title,
          topic_titles: item.topic_titles,
        });
        const res = await executeNotebookLmVideoItem({
          notebookName: refreshed.job.notebook_name,
          notebookUrl,
          chunks: refreshed.job.chunk_files,
          videoTitle: `${String(item.sort_order).padStart(2, '0')}_${item.video_title}`,
          outputFilename,
          promptText: item.prompt_text,
          visualPrompt: effectiveVisualPrompt,
          videoFormat: vfSettings.format,
          outputDir,
          knownSignatures,
          headless: opts?.headless,
          signal: controller.signal,
          onNotebookUrl: (url) => {
            if (url && url !== notebookUrl) {
              notebookUrl = url;
              run("UPDATE video_gen_jobs SET notebook_url = ?, updated_at = datetime('now') WHERE id = ?", url, jobId);
            }
          },
          onStatus: (msg) => {
            emitProgress({
              jobId,
              itemId: item.id,
              status: 'running',
              stage: 'studio',
              message: msg,
              completedItems: getVideoGenJobDetail(jobId)?.job.completed_items ?? refreshed.job.completed_items,
              totalItems: refreshed.job.total_items,
            });
          },
          onReadyToDownload: (sig) => {
            run(
              `UPDATE video_gen_items
               SET status = 'ready_to_download', nlm_artifact_signature = ?, updated_at = datetime('now')
               WHERE id = ?`,
              sig,
              item.id,
            );
            emitProgress({
              jobId,
              itemId: item.id,
              status: 'running',
              stage: 'ready_to_download',
              message: `Video ready in Studio (${sig}) — downloading into Downloads\\video...`,
              completedItems: getVideoGenJobDetail(jobId)?.job.completed_items ?? refreshed.job.completed_items,
              totalItems: refreshed.job.total_items,
            });
          },
          onCardDownloaded: async (payload) => {
            const latestDetail = getVideoGenJobDetail(jobId);
            return registerSweptStudioCard({
              payload,
              job: latestDetail?.job ?? refreshed.job,
              items: latestDetail?.items ?? itemsAfterSweep,
            });
          },
          onCheckCoveredAfterSweep: () => {
            reconcileJobItemsAgainstExistingLectures(jobId);
            const cur = get<{ status: string }>('SELECT status FROM video_gen_items WHERE id = ?', item.id);
            return cur?.status === 'completed';
          },
        });

        notebookUrl = res.notebookUrl || notebookUrl;
        if (notebookUrl) {
          run('UPDATE video_gen_jobs SET notebook_url = ?, updated_at = datetime(\'now\') WHERE id = ?', notebookUrl, jobId);
        }

        if (res.outcome === 'covered_by_sweep') {
          const jobAfterSweep = reconcileJobCounters(jobId)!;
          emitProgress({
            jobId,
            itemId: item.id,
            status: jobAfterSweep.status,
            stage: 'completed_item',
            message: `Covered by swept Studio video — advancing to next topic (${jobAfterSweep.completed_items}/${jobAfterSweep.total_items}).`,
            completedItems: jobAfterSweep.completed_items,
            totalItems: jobAfterSweep.total_items,
          });
          continue;
        }

        if (!res.outputPath) {
          throw new NotebookLmStepError('MANUAL_ASSIST', 'Video completed in Studio, wait for download failed.');
        }

        const latestJobSnap = getVideoGenJobDetail(jobId)?.job ?? refreshed.job;
        const lecture = registerDownloadedVideoAsLecture(item, latestJobSnap, res.outputPath);

        if (res.artifactSignature) {
          knownSignatures.add(res.artifactSignature);
          recordDownloadedArtifactSignature({
            notebookUrl: notebookUrl || '',
            signature: res.artifactSignature,
            title: res.artifactTitle || item.video_title,
            duration: res.artifactDuration || '',
            filePath: res.outputPath,
            lectureId: lecture.id,
            jobItemId: item.id,
          });
        }

        run(
          `UPDATE video_gen_items
           SET status = 'completed', output_path = ?, lecture_id = ?, nlm_artifact_signature = COALESCE(?, nlm_artifact_signature),
               error_message = NULL, updated_at = datetime('now')
           WHERE id = ?`,
          res.outputPath,
          lecture.id,
          res.artifactSignature ?? null,
          item.id,
        );

        const jobAfterItem = reconcileJobCounters(jobId)!;
        emitProgress({
          jobId,
          itemId: item.id,
          status: jobAfterItem.status,
          stage: 'completed_item',
          message: `Completed & imported "${item.video_title}" (${jobAfterItem.completed_items}/${jobAfterItem.total_items})`,
          completedItems: jobAfterItem.completed_items,
          totalItems: jobAfterItem.total_items,
        });
      } catch (err: any) {
        const errMsg = err?.message || String(err);
        const code = err instanceof NotebookLmStepError
          ? err.code
          : detectNotebookLmQuotaError(errMsg)
          ? 'RATE_LIMITED'
          : 'MANUAL_ASSIST';

        // Preserve 'ready_to_download' state strictly — NEVER revert a generated video back to 'pending'!
        const currentRow = get<{ status: string }>('SELECT status FROM video_gen_items WHERE id = ?', item.id);
        const alreadyGenerated = currentRow?.status === 'ready_to_download';

        if (code === 'ABORTED') {
          if (!alreadyGenerated) {
            run(`UPDATE video_gen_items SET status = 'pending', updated_at = datetime('now') WHERE id = ?`, item.id);
          }
          run(`UPDATE video_gen_jobs SET status = 'paused', updated_at = datetime('now') WHERE id = ?`, jobId);
          break;
        }

        if (code === 'RATE_LIMITED') {
          const parsedReset = parseNotebookLmResetTime(errMsg, refreshed.job.cooldown_hours || 5);
          if (!alreadyGenerated) {
            run(
              `UPDATE video_gen_items SET status = 'rate_limited', error_message = ?, updated_at = datetime('now') WHERE id = ?`,
              errMsg,
              item.id,
            );
          } else {
            run(
              `UPDATE video_gen_items SET error_message = ?, updated_at = datetime('now') WHERE id = ?`,
              errMsg,
              item.id,
            );
          }
          run(
            `UPDATE video_gen_jobs SET status = 'rate_limited', retry_after = ?, last_error = ?, updated_at = datetime('now') WHERE id = ?`,
            parsedReset.retryAfterIso,
            errMsg,
            jobId,
          );

          try {
            if (Notification.isSupported()) {
              new Notification({
                title: 'MECHSTUDY OS — NotebookLM Cooldown',
                body: `Video quota paused for ${refreshed.job.subject_name} (${errMsg}). Auto-sweep & resume scheduled at ${parsedReset.displayLabel}.`,
              }).show();
            }
          } catch {
            // ignore notification errors in headless tests
          }

          const latest = getVideoGenJobDetail(jobId)!;
          emitProgress({
            jobId,
            itemId: item.id,
            status: 'rate_limited',
            stage: 'rate_limited',
            message: `${errMsg} — auto-sweep & resume at ${parsedReset.displayLabel} (or click Resume Now).`,
            completedItems: latest.job.completed_items,
            totalItems: latest.job.total_items,
            retryAfter: parsedReset.retryAfterIso,
          });
          return latest;
        }

        // AUTH_REQUIRED or MANUAL_ASSIST: pause cleanly without losing 'ready_to_download' progress
        if (!alreadyGenerated) {
          run(
            `UPDATE video_gen_items SET status = 'pending', error_message = ?, updated_at = datetime('now') WHERE id = ?`,
            errMsg,
            item.id,
          );
        } else {
          run(
            `UPDATE video_gen_items SET error_message = ?, updated_at = datetime('now') WHERE id = ?`,
            errMsg,
            item.id,
          );
        }
        run(
          `UPDATE video_gen_jobs SET status = 'paused', last_error = ?, updated_at = datetime('now') WHERE id = ?`,
          errMsg,
          jobId,
        );
        const latest = getVideoGenJobDetail(jobId)!;
        emitProgress({
          jobId,
          itemId: item.id,
          status: 'paused',
          stage: code === 'AUTH_REQUIRED' ? 'auth_required' : 'manual_assist',
          message: errMsg,
          completedItems: latest.job.completed_items,
          totalItems: latest.job.total_items,
          manualAssistRequired: code === 'MANUAL_ASSIST',
        });
        return latest;
      }
    }

    const doneJob = reconcileJobCounters(jobId)!;
    emitProgress({
      jobId,
      status: doneJob.status,
      stage: 'done',
      message:
        doneJob.status === 'completed'
          ? `All ${doneJob.total_items} lecture videos generated and imported for ${doneJob.subject_name}!`
          : `Queue paused (${doneJob.completed_items}/${doneJob.total_items} completed).`,
      completedItems: doneJob.completed_items,
      totalItems: doneJob.total_items,
    });
    return getVideoGenJobDetail(jobId)!;
  } finally {
    activeJobControllers.delete(jobId);
  }
}

export function pauseVideoGenJob(jobId: number): VideoGenJobDetail | null {
  const controller = activeJobControllers.get(jobId);
  if (controller) controller.abort();
  run(
    `UPDATE video_gen_jobs SET status = 'paused', updated_at = datetime('now') WHERE id = ? AND status IN ('running', 'rate_limited', 'planning')`,
    jobId,
  );
  return getVideoGenJobDetail(jobId);
}

export function deleteVideoGenJob(jobId: number): boolean {
  const controller = activeJobControllers.get(jobId);
  if (controller) controller.abort();
  const res = run('DELETE FROM video_gen_jobs WHERE id = ?', Number(jobId));
  return res.changes > 0;
}

export function openVideoChunksFolder(jobId: number): boolean {
  const detail = getVideoGenJobDetail(jobId);
  if (!detail || detail.job.chunk_files.length === 0) return false;
  const firstPath = detail.job.chunk_files[0].chunkPath;
  if (!firstPath) return false;
  shell.showItemInFolder(firstPath);
  return true;
}

export function getSubjectStudyRoadmap(subjectId: number, mode: 'RTU' | 'GATE' = 'RTU'): SubjectStudyRoadmap {
  const sub = get<{ id: number; name: string }>('SELECT id, name FROM subjects WHERE id = ?', Number(subjectId));
  const subjectName = sub?.name || 'Subject';

  const latestJobRow = get<any>(
    `SELECT * FROM video_gen_jobs
     WHERE subject_id = ? AND mode = ?
     ORDER BY id DESC LIMIT 1`,
    Number(subjectId),
    mode,
  );

  const job = latestJobRow ? mapJobRow(latestJobRow) : null;
  const items = job
    ? all<any>('SELECT * FROM video_gen_items WHERE job_id = ? ORDER BY sort_order ASC, id ASC', job.id).map(mapItemRow)
    : [];

  const lectures = all<{ id: number; is_watched: number }>(
    'SELECT id, is_watched FROM lectures WHERE subject_id = ? AND mode = ?',
    Number(subjectId),
    mode,
  );
  const watchedMap = new Map<number, boolean>();
  for (const l of lectures) {
    watchedMap.set(Number(l.id), Boolean(l.is_watched));
  }

  const steps = buildSubjectStudyRoadmapSteps({
    subjectName,
    items,
    watchedByLectureId: watchedMap,
    job,
  });

  const watchedVideos = items.filter(i => i.lecture_id && watchedMap.get(i.lecture_id)).length;

  return {
    subjectId: Number(subjectId),
    subjectName,
    mode,
    totalVideos: items.length,
    completedVideos: items.filter(i => i.status === 'completed').length,
    watchedVideos,
    jobStatus: job ? job.status : null,
    retryAfter: job ? job.retry_after : null,
    steps,
  };
}

/**
 * Check all `rate_limited` jobs in SQLite and automatically resume any job whose cooldown expired.
 * Invoked every 60 seconds while MECHSTUDY OS stays open.
 */
export async function checkDueVideoFactoryJobs(): Promise<number[]> {
  if (schedulerRunning) return [];
  schedulerRunning = true;
  const resumed: number[] = [];

  try {
    const dueCandidates = all<{ id: number; retry_after: string | null }>(
      `SELECT id, retry_after FROM video_gen_jobs WHERE status = 'rate_limited'`,
    );

    const readyIds = dueCandidates.filter(j => isRetryDue(j.retry_after)).map(j => Number(j.id));
    if (readyIds.length === 0) return [];

    const auth = await checkNotebookLmAuthStatus();
    if (!auth.signedIn) return [];

    for (const id of readyIds) {
      resumed.push(id);
      await syncReadyNotebookVideos({ jobId: id }).catch(() => {});
      await startOrResumeVideoGenJob(id, { headless: true, skipPreSweep: true }).catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`[NLM] Auto-resume failed for job ${id}: ${msg}`);
        run(
          `UPDATE video_gen_jobs SET status = 'paused', last_error = ?, updated_at = datetime('now') WHERE id = ?`,
          msg,
          id,
        );
      });
    }
  } finally {
    schedulerRunning = false;
  }

  return resumed;
}

export function startVideoFactoryScheduler(): void {
  recoverStaleRunningJobs();
  if (schedulerTimer) return;
  schedulerTimer = setInterval(() => {
    void checkDueVideoFactoryJobs().catch(() => {});
  }, 60_000);
}

export function stopVideoFactoryScheduler(): void {
  if (schedulerTimer) {
    clearInterval(schedulerTimer);
    schedulerTimer = null;
  }
  for (const [, controller] of activeJobControllers) {
    controller.abort();
  }
  activeJobControllers.clear();
}

export async function getNotebookLmAuthStatus(): Promise<NotebookLmAuthStatus> {
  return checkNotebookLmAuthStatus();
}

export async function openNotebookLmSignIn(): Promise<NotebookLmAuthStatus> {
  return openNotebookLmLoginWindow();
}
