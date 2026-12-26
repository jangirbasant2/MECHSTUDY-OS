import { PDFDocument } from 'pdf-lib';
import { existsSync, statSync } from 'node:fs';
import { copyFile, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  classifyNoteType,
  docMatchesSubjectKey,
  SUBJECT_ALIAS_MAP,
  type CanonicalSubjectKey,
} from './ai/libraryRetrieval';
import { sanitizePathSegment } from './videoFactoryHelpers';
import type { VideoGenChunkInfo, VideoGenSourceDoc } from '../../shared/types';

/**
 * NotebookLM limits: 200 MB / 500,000 words per source and max 50 sources per notebook.
 * We cap uploads well below those bounds (45 MB / 120 pages / 40 chunks) so uploads stay
 * responsive, avoid word-count truncation, and never modify any original PDF on disk.
 */
export const NOTEBOOKLM_LIMITS = {
  maxFileBytes: 45 * 1024 * 1024,
  maxNotebookLmHardBytes: 190 * 1024 * 1024,
  maxPagesPerChunk: 120,
  maxSourcesPerNotebook: 40,
} as const;

export function resolveCanonicalSubjectKey(
  subjectName: string,
  subjectCode?: string | null,
): CanonicalSubjectKey | null {
  const code = String(subjectCode || '').trim().toUpperCase();
  const name = String(subjectName || '').trim();
  for (const key of Object.keys(SUBJECT_ALIAS_MAP) as CanonicalSubjectKey[]) {
    const def = SUBJECT_ALIAS_MAP[key];
    if (code && def.codes.some(c => c.toUpperCase() === code)) {
      return key;
    }
    if (def.positivePatterns.some(re => re.test(name))) {
      return key;
    }
  }
  return null;
}

function docMatchesGenericSubjectName(
  doc: { filename?: string | null; rel_path?: string | null; subject_name?: string | null },
  subjectName: string,
): boolean {
  const sName = String(subjectName || '').toLowerCase();
  const docSub = String(doc.subject_name || '').toLowerCase();
  if (docSub && (docSub.includes(sName) || sName.includes(docSub))) return true;

  const stop = new Set(['engineering', 'and', 'the', 'for', 'basic', 'advanced', 'practical', 'lab', 'notes']);
  const tokens = sName
    .replace(/[^a-z0-9]+/g, ' ')
    .split(/\s+/)
    .filter(t => t.length > 3 && !stop.has(t));
  if (tokens.length === 0) return false;
  const hay = `${doc.filename || ''} ${doc.rel_path || ''}`.toLowerCase();
  const matchedTokens = tokens.filter(t => hay.includes(t));
  return matchedTokens.length >= Math.min(2, tokens.length);
}

/**
 * Scan SQLite library to pick the best detailed study notes for a subject.
 * Excludes short-notes-only summaries unless zero detailed notes exist on disk.
 * Never picks Technical Communication (3ME1-02 / 4ME1-02).
 */
export function selectSubjectSourcePdfs(
  db: DatabaseSync,
  subjectId: number,
  subjectName: string,
  subjectCode?: string | null,
): VideoGenSourceDoc[] {
  if (
    subjectCode === '3ME1-02' ||
    subjectCode === '4ME1-02' ||
    /technical\s+communication/i.test(subjectName)
  ) {
    throw new Error('Technical Communication is excluded from MECHSTUDY OS.');
  }

  const rows = db.prepare(`
    SELECT d.id, d.filename, d.rel_path, d.path, d.size_bytes, d.page_count,
           d.material_type, d.subject_id, d.has_text_layer,
           COALESCE(d.subject_code, s.code) AS subject_code,
           s.name AS subject_name
    FROM documents d
    LEFT JOIN subjects s ON s.id = d.subject_id
    WHERE COALESCE(d.available, 1) = 1
      AND (COALESCE(d.subject_code, s.code) IS NULL OR COALESCE(d.subject_code, s.code) NOT IN ('3ME1-02', '4ME1-02'))
      AND (s.name IS NULL OR s.name NOT LIKE '%Technical Communication%')
      AND d.filename NOT LIKE '%Technical Communication%'
    ORDER BY d.id ASC
  `).all() as any[];

  const canonicalKey = resolveCanonicalSubjectKey(subjectName, subjectCode);

  const candidates = rows.filter(doc => {
    if (!doc.path || typeof doc.path !== 'string' || !doc.path.toLowerCase().endsWith('.pdf')) return false;
    if (Number(doc.subject_id) === Number(subjectId)) return true;
    if (canonicalKey) return docMatchesSubjectKey(doc, canonicalKey);
    return docMatchesGenericSubjectName(doc, subjectName);
  });

  const classified = candidates
    .filter(doc => {
      try {
        return existsSync(doc.path) && statSync(doc.path).isFile();
      } catch {
        return false;
      }
    })
    .map(doc => {
      const noteType = classifyNoteType(doc);
      let diskSize = Number(doc.size_bytes || 0);
      if (diskSize <= 0) {
        try {
          diskSize = statSync(doc.path).size;
        } catch {
          diskSize = 0;
        }
      }
      return {
        documentId: Number(doc.id),
        filename: String(doc.filename),
        path: String(doc.path),
        sizeBytes: diskSize,
        pageCount: doc.page_count != null ? Number(doc.page_count) : null,
        noteType,
        hasTextLayer: Boolean(doc.has_text_layer),
        isLinkedToSubject: Number(doc.subject_id) === Number(subjectId),
      };
    })
    .filter(d => d.noteType !== 'syllabus' && d.noteType !== 'lab' && d.noteType !== 'pyq');

  if (classified.length === 0) return [];

  const detailed = classified.filter(d => d.noteType === 'detailed');
  const pool = detailed.length > 0 ? detailed : classified;
  const usingShortFallback = detailed.length === 0;

  pool.sort((a, b) => {
    if (a.isLinkedToSubject !== b.isLinkedToSubject) return a.isLinkedToSubject ? -1 : 1;
    if (a.hasTextLayer !== b.hasTextLayer) return a.hasTextLayer ? -1 : 1;
    const pagesA = a.pageCount ?? 0;
    const pagesB = b.pageCount ?? 0;
    if (pagesA !== pagesB) return pagesB - pagesA;
    return b.sizeBytes - a.sizeBytes;
  });

  return pool.slice(0, 8).map(d => ({
    documentId: d.documentId,
    filename: d.filename,
    path: d.path,
    sizeBytes: d.sizeBytes,
    pageCount: d.pageCount,
    noteType: d.noteType,
    isShortNotesFallback: usingShortFallback && d.noteType === 'short',
  }));
}

async function writePdfPageRangeChunk(
  srcDoc: PDFDocument,
  startZeroBased: number,
  endZeroBasedExclusive: number,
  outPath: string,
): Promise<number> {
  const chunkDoc = await PDFDocument.create();
  const indices: number[] = [];
  for (let i = startZeroBased; i < endZeroBasedExclusive; i++) {
    indices.push(i);
  }
  const copied = await chunkDoc.copyPages(srcDoc, indices);
  for (const page of copied) {
    chunkDoc.addPage(page);
  }
  const saved = await chunkDoc.save();
  await writeFile(outPath, saved);
  return saved.length;
}

/**
 * Split oversized PDFs into size- and page-bounded temporary chunk PDFs via `pdf-lib`.
 * Original PDF files are NEVER modified; chunks live exclusively inside `outDir`.
 */
export async function splitPdfForNotebookLm(
  sourceDocs: VideoGenSourceDoc[],
  outDir: string,
  opts?: {
    maxBytes?: number;
    maxPages?: number;
    maxTotalChunks?: number;
  },
): Promise<VideoGenChunkInfo[]> {
  const maxBytes = opts?.maxBytes ?? NOTEBOOKLM_LIMITS.maxFileBytes;
  const maxPages = opts?.maxPages ?? NOTEBOOKLM_LIMITS.maxPagesPerChunk;
  const maxTotalChunks = opts?.maxTotalChunks ?? NOTEBOOKLM_LIMITS.maxSourcesPerNotebook;

  await mkdir(outDir, { recursive: true });
  const chunks: VideoGenChunkInfo[] = [];

  for (const source of sourceDocs) {
    if (chunks.length >= maxTotalChunks) break;
    if (!existsSync(source.path)) continue;

    const rawBytes = await readFile(source.path);
    const baseLabel = sanitizePathSegment(
      basename(source.filename, '.pdf'),
      `doc_${source.documentId}`,
    ).slice(0, 40);

    let srcDoc: PDFDocument | null = null;
    let totalPages = 0;
    try {
      srcDoc = await PDFDocument.load(rawBytes, { ignoreEncryption: true });
      totalPages = srcDoc.getPageCount();
    } catch (loadErr) {
      console.warn(
        `[videoFactorySources] pdf-lib inspect failed on "${source.filename}" (${loadErr instanceof Error ? loadErr.message : String(loadErr)}); using single-file fallback.`,
      );
      // Fallback: copy unreadable/corrupted-xref/encrypted PDF directly if within NotebookLM size cap
      if (rawBytes.length <= NOTEBOOKLM_LIMITS.maxNotebookLmHardBytes) {
        const chunkFilename = `${String(chunks.length + 1).padStart(2, '0')}_${baseLabel}.pdf`;
        const chunkPath = join(outDir, chunkFilename);
        await copyFile(source.path, chunkPath);
        const st = await stat(chunkPath);
        chunks.push({
          chunkIndex: chunks.length,
          sourceDocumentId: source.documentId,
          sourceFilename: source.filename,
          chunkPath,
          chunkFilename,
          startPage: 1,
          endPage: source.pageCount || 1,
          pageCount: source.pageCount || 1,
          sizeBytes: st.size,
          wasSplit: false,
        });
      }
      continue;
    }

    if (!srcDoc || totalPages === 0) continue;

    // Fast path: already safely within NotebookLM page and byte caps
    if (totalPages <= maxPages && rawBytes.length <= maxBytes) {
      const chunkFilename = `${String(chunks.length + 1).padStart(2, '0')}_${baseLabel}_full.pdf`;
      const chunkPath = join(outDir, chunkFilename);
      await copyFile(source.path, chunkPath);
      chunks.push({
        chunkIndex: chunks.length,
        sourceDocumentId: source.documentId,
        sourceFilename: source.filename,
        chunkPath,
        chunkFilename,
        startPage: 1,
        endPage: totalPages,
        pageCount: totalPages,
        sizeBytes: rawBytes.length,
        wasSplit: false,
      });
      continue;
    }

    // Proportional page-span estimate bounded by both maxPages and byte cap
    const bytesPerPage = Math.max(1, rawBytes.length / totalPages);
    const estPagesByBytes = Math.max(2, Math.floor((maxBytes * 0.85) / bytesPerPage));
    const initialSpan = Math.max(2, Math.min(maxPages, estPagesByBytes));

    let start = 0;
    let splitFailed = false;
    while (start < totalPages && chunks.length < maxTotalChunks) {
      let span = Math.min(initialSpan, totalPages - start);
      let chunkFilename = `${String(chunks.length + 1).padStart(2, '0')}_${baseLabel}_p${start + 1}-${start + span}.pdf`;
      let chunkPath = join(outDir, chunkFilename);
      let writtenSize = 0;
      try {
        writtenSize = await writePdfPageRangeChunk(srcDoc, start, start + span, chunkPath);

        // Shrink span dynamically if dense images make this chunk exceed maxBytes
        while (writtenSize > maxBytes && span > 1) {
          span = Math.max(1, Math.floor(span / 2));
          chunkFilename = `${String(chunks.length + 1).padStart(2, '0')}_${baseLabel}_p${start + 1}-${start + span}.pdf`;
          chunkPath = join(outDir, chunkFilename);
          writtenSize = await writePdfPageRangeChunk(srcDoc, start, start + span, chunkPath);
        }
      } catch (splitErr) {
        console.warn(
          `[videoFactorySources] pdf-lib split hit broken object ref on "${source.filename}" (${splitErr instanceof Error ? splitErr.message : String(splitErr)}); falling back cleanly.`,
        );
        splitFailed = true;
        break;
      }

      chunks.push({
        chunkIndex: chunks.length,
        sourceDocumentId: source.documentId,
        sourceFilename: source.filename,
        chunkPath,
        chunkFilename,
        startPage: start + 1,
        endPage: start + span,
        pageCount: span,
        sizeBytes: writtenSize,
        wasSplit: true,
      });

      start += span;
    }

    if (splitFailed && rawBytes.length <= NOTEBOOKLM_LIMITS.maxNotebookLmHardBytes) {
      const chunkFilename = `${String(chunks.length + 1).padStart(2, '0')}_${baseLabel}.pdf`;
      const chunkPath = join(outDir, chunkFilename);
      await copyFile(source.path, chunkPath);
      const st = await stat(chunkPath);
      chunks.push({
        chunkIndex: chunks.length,
        sourceDocumentId: source.documentId,
        sourceFilename: source.filename,
        chunkPath,
        chunkFilename,
        startPage: 1,
        endPage: totalPages,
        pageCount: totalPages,
        sizeBytes: st.size,
        wasSplit: false,
      });
    }
  }

  return chunks;
}
