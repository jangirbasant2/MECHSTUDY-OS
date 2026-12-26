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
  matchArtifactTitleToTarget,
  normalizeVideoFactorySettings,
  orderSubjectsForSem3Batch,
  parseNotebookLmResetTime,
  resolveItemVisualPrompt,
  resolveVideoOutputBaseDir,
  sanitizePathSegment,
  selectCompletedJobsToPrune,
} from './videoFactoryHelpers';
import {
  claimNextPendingItemInDb,
  createAccountInDb,
  ensurePrimaryAccountInDb,
  getAccountNotebookUrlInDb,
  getEarliestAccountRetryAfterInDb,
  isRetryDue,
  listAccountsInDb,
  markAccountRateLimitedAndReleaseItemInDb,
  releaseClaimedItemIfNotReadyInDb,
  saveAccountNotebookUrlInDb,
} from './videoFactoryPool';
import { selectSubjectSourcePdfs, splitPdfForNotebookLm } from './videoFactorySources';
import { planSubjectLectureVideos } from './videoFactoryPlanner';
import {
  checkNotebookLmAuthStatus,
  disconnectNotebookLmCdp,
  executeNotebookLmVideoItem,
  getDownloadsVideoDir,
  getNlmProfileDir,
  hasSavedProfileCookies,
  NotebookLmStepError,
  openNotebookLmLoginWindow,
  runNotebookLmReadySweep,
  type NotebookLmAccountTarget,
  type SweptCardDownloadPayload,
} from './notebooklmAutomation';
import type {
  LectureRow,
  NlmAccountRecord,
  NotebookLmAuthStatus,
  SubjectStudyRoadmap,
  SyncReadyVideosResult,
  VideoFactoryPacingMode,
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
const activeWorkerAccountIds = new Set<number>();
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
    pacing_mode: row.pacing_mode === 'deep' ? 'deep' : 'sprint',
    batch_group_id: row.batch_group_id ?? null,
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
    lesson_order: Number(row.lesson_order || row.sort_order || 0),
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
    claimed_by_account_id: row.claimed_by_account_id != null ? Number(row.claimed_by_account_id) : null,
    generated_by_account_id: row.generated_by_account_id != null ? Number(row.generated_by_account_id) : null,
    claimed_by_label: row.claimed_by_label ?? null,
    generated_by_label: row.generated_by_label ?? null,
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
  const pacingRaw = getSetting('videoFactory.pacingMode', 'sprint');
  const cooldownRaw = Number(getSetting('videoFactory.cooldownHours', '5'));
  const historyLimitRaw = Number(getSetting('videoFactory.historyLimit', '5'));
  const autoSweepRaw = getSetting('videoFactory.autoSweep', 'true');
  return normalizeVideoFactorySettings({
    format: fmtRaw as VideoFactorySettings['format'],
    pacingMode: pacingRaw as VideoFactorySettings['pacingMode'],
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
  setSetting('videoFactory.pacingMode', next.pacingMode);
  setSetting('videoFactory.cooldownHours', String(next.cooldownHours));
  setSetting('videoFactory.historyLimit', String(next.historyLimit));
  setSetting('videoFactory.autoSweep', next.autoSweep ? 'true' : 'false');
  pruneCompletedVideoGenJobs(next.historyLimit);
  return next;
}

function toAccountTarget(account: NlmAccountRecord): NotebookLmAccountTarget {
  return {
    accountId: account.id,
    label: account.label,
    profileDir: account.profile_dir,
    preferredPort: account.cdp_port,
  };
}

/** Ensure Account 1 (existing `nlm-chrome-profile`) is seeded, heal expired cooldowns, and return all accounts. */
export function listNlmAccounts(): NlmAccountRecord[] {
  const db = getDb();
  const primaryDir = getNlmProfileDir(1);
  const hasPrimaryCookies =
    hasSavedProfileCookies(primaryDir) && getSetting('notebooklm.systemSignedIn', 'false') === 'true';
  ensurePrimaryAccountInDb(db, primaryDir, hasPrimaryCookies);
  return listAccountsInDb(db, new Date(), activeWorkerAccountIds);
}

/** Add another Google Chrome/Edge NotebookLM account on its own profile directory + 127.0.0.1 CDP port and open sign-in. */
export async function addNlmAccount(label?: string): Promise<NlmAccountRecord> {
  listNlmAccounts();
  const db = getDb();
  const account = createAccountInDb(db, app.getPath('userData'), label);
  const auth = await openNotebookLmLoginWindow(toAccountTarget(account));
  if (auth.signedIn) {
    run(`UPDATE nlm_accounts SET status = 'ready', updated_at = datetime('now') WHERE id = ?`, account.id);
  }
  const latest = listNlmAccounts().find(a => a.id === account.id) ?? account;
  return {
    ...latest,
    system_browser: auth.systemBrowser ?? null,
    window_open: auth.windowOpen,
  };
}

/** Remove a secondary NotebookLM account cleanly (primary Account 1 is protected). */
export async function removeNlmAccount(accountId: number): Promise<boolean> {
  const row = get<{ id: number; is_primary: number }>('SELECT id, is_primary FROM nlm_accounts WHERE id = ?', Number(accountId));
  if (!row || row.is_primary) {
    throw new Error('Primary Account 1 cannot be removed.');
  }
  await disconnectNotebookLmCdp(Number(accountId)).catch(() => {});
  const res = run('DELETE FROM nlm_accounts WHERE id = ? AND is_primary = 0', Number(accountId));
  return res.changes > 0;
}

/** Passively or live-check auth status for a single NotebookLM account and persist its `ready`/`signed_out` state. */
export async function checkNlmAccountAuth(accountId: number): Promise<NlmAccountRecord> {
  const accounts = listNlmAccounts();
  const acc = accounts.find(a => a.id === Number(accountId));
  if (!acc) throw new Error(`NotebookLM account ${accountId} not found.`);

  const auth = await checkNotebookLmAuthStatus(toAccountTarget(acc));
  if (auth.signedIn) {
    if (acc.status === 'signed_out') {
      run(`UPDATE nlm_accounts SET status = 'ready', last_error = NULL, updated_at = datetime('now') WHERE id = ?`, acc.id);
    }
  } else if (acc.status === 'ready') {
    run(`UPDATE nlm_accounts SET status = 'signed_out', updated_at = datetime('now') WHERE id = ?`, acc.id);
  }

  const updated = listNlmAccounts().find(a => a.id === acc.id) ?? acc;
  return {
    ...updated,
    system_browser: auth.systemBrowser ?? null,
    window_open: auth.windowOpen,
  };
}

/** Open or reuse the isolated Chrome/Edge window for a specific NotebookLM account so user can sign into Google once. */
export async function openNlmAccountSignIn(accountId?: number): Promise<NlmAccountRecord> {
  const accounts = listNlmAccounts();
  const acc =
    (accountId ? accounts.find(a => a.id === Number(accountId)) : accounts.find(a => a.is_primary)) ??
    accounts[0];
  if (!acc) throw new Error('No NotebookLM accounts available.');

  const auth = await openNotebookLmLoginWindow(toAccountTarget(acc));
  if (auth.signedIn) {
    run(`UPDATE nlm_accounts SET status = 'ready', last_error = NULL, updated_at = datetime('now') WHERE id = ?`, acc.id);
  }
  const updated = listNlmAccounts().find(a => a.id === acc.id) ?? acc;
  return {
    ...updated,
    system_browser: auth.systemBrowser ?? null,
    window_open: auth.windowOpen,
  };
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
    `SELECT i.*,
            ca.label AS claimed_by_label,
            ga.label AS generated_by_label
     FROM video_gen_items i
     LEFT JOIN nlm_accounts ca ON ca.id = i.claimed_by_account_id
     LEFT JOIN nlm_accounts ga ON ga.id = i.generated_by_account_id
     WHERE i.job_id = ?
     ORDER BY i.sort_order ASC, i.id ASC`,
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
  pacingMode?: VideoFactoryPacingMode;
  batchGroupId?: string | null;
  initialStatus?: 'paused' | 'queued';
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
  const pacingMode: VideoFactoryPacingMode =
    input.pacingMode === 'deep' || input.pacingMode === 'sprint'
      ? input.pacingMode
      : vfSettings.pacingMode;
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

  // 3. Plan unit & topic videos in strict pedagogical order with dual interactive prompts
  const plan = await planSubjectLectureVideos({
    subjectId: subRow.id,
    mode,
    chunkCount: Math.max(1, chunks.length),
    pacingMode,
  });

  const notebookName = `MECHSTUDY — ${subRow.name}`;
  const startStatus = input.initialStatus === 'queued' ? 'queued' : 'paused';
  let createdJobId = 0;

  tx(() => {
    const res = run(
      `INSERT INTO video_gen_jobs (
        mode, semester, subject_id, subject_name, subject_code, notebook_name,
        source_docs_json, chunk_files_json, status, pacing_mode, batch_group_id,
        total_items, completed_items, cooldown_hours
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
      mode,
      mode === 'RTU' ? subRow.semester : null,
      subRow.id,
      subRow.name,
      subRow.code,
      notebookName,
      JSON.stringify(sourceDocs),
      JSON.stringify(chunks),
      startStatus,
      pacingMode,
      input.batchGroupId ?? null,
      plan.items.length,
      cooldownHours,
    );
    createdJobId = Number(res.lastInsertRowid);

    for (const item of plan.items) {
      run(
        `INSERT INTO video_gen_items (
          job_id, sort_order, lesson_order, unit_id, unit_number, unit_title,
          topic_ids_json, topic_titles_json, video_title, prompt_text, visual_prompt,
          pyq_reference, chunk_index, status
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')`,
        createdJobId,
        item.sortOrder,
        item.lessonOrder,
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

  // Immediately mark any already-imported lectures completed so nothing is duplicated
  reconcileJobItemsAgainstExistingLectures(createdJobId);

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

/**
 * 1-click Semester 3 Batch Queue: queues all 6 core RTU Sem 3 theory subjects
 * (Material Science first, resuming any active job without duplicating already-imported videos,
 * strictly excluding Technical Communication & labs).
 */
export async function createSem3BatchVideoPlan(input?: {
  cooldownHours?: number;
  pacingMode?: VideoFactoryPacingMode;
  autoStart?: boolean;
}): Promise<{
  batchGroupId: string;
  jobs: VideoGenJobRecord[];
  skippedSubjects: string[];
  resumedExistingCount: number;
}> {
  const vfSettings = getVideoFactorySettings();
  const pacingMode: VideoFactoryPacingMode =
    input?.pacingMode === 'deep' || input?.pacingMode === 'sprint'
      ? input.pacingMode
      : vfSettings.pacingMode;
  const cooldownHours = input?.cooldownHours && Number(input.cooldownHours) > 0
    ? Number(input.cooldownHours)
    : vfSettings.cooldownHours;

  const sem3Rows = all<{ id: number; code: string | null; name: string; semester: number | null; is_practical: number }>(
    `SELECT s.id, s.code, s.name, s.semester, s.is_practical
     FROM subjects s
     JOIN syllabus_versions v ON v.id = s.version_id
     WHERE v.exam_type = 'RTU' AND s.semester = 3`,
  );

  const orderedSubjects = orderSubjectsForSem3Batch(sem3Rows);
  const batchGroupId = `sem3-batch-${Date.now()}`;
  const jobs: VideoGenJobRecord[] = [];
  const skippedSubjects: string[] = [];
  let resumedExistingCount = 0;

  for (let idx = 0; idx < orderedSubjects.length; idx++) {
    const sub = orderedSubjects[idx];

    const existingActive = get<any>(
      `SELECT * FROM video_gen_jobs
       WHERE subject_id = ? AND mode = 'RTU' AND status IN ('running', 'rate_limited', 'paused', 'queued', 'planning')
       ORDER BY id DESC LIMIT 1`,
      sub.id,
    );

    if (existingActive) {
      reconcileJobItemsAgainstExistingLectures(Number(existingActive.id));
      const updatedExisting = reconcileJobCounters(Number(existingActive.id));
      if (updatedExisting && updatedExisting.status === 'completed') {
        skippedSubjects.push(sub.name);
        continue;
      }

      const nextStatus = existingActive.status === 'running' ? 'running' : 'queued';
      run(
        `UPDATE video_gen_jobs SET batch_group_id = ?, status = ?, updated_at = datetime('now') WHERE id = ?`,
        batchGroupId,
        nextStatus,
        existingActive.id,
      );
      const adopted = getVideoGenJobDetail(Number(existingActive.id))?.job;
      if (adopted) {
        jobs.push(adopted);
        resumedExistingCount++;
      }
      continue;
    }

    try {
      const detail = await createVideoGenPlan({
        subjectId: sub.id,
        mode: 'RTU',
        cooldownHours,
        pacingMode,
        batchGroupId,
        initialStatus: 'queued',
        autoStart: false,
      });
      const reconciled = reconcileJobCounters(detail.job.id) ?? detail.job;
      if (reconciled.status === 'completed') {
        skippedSubjects.push(sub.name);
      } else {
        jobs.push(reconciled);
      }
    } catch (planErr) {
      const msg = planErr instanceof Error ? planErr.message : String(planErr);
      console.warn(`[NLM] Batch skipped ${sub.name} (${sub.code ?? 'no-code'}): ${msg}`);
      skippedSubjects.push(sub.name);
    }
  }

  const autoStart = input?.autoStart !== false;
  if (autoStart && jobs.length > 0) {
    const runningAlready = jobs.find(j => j.status === 'running' && activeJobControllers.has(j.id));
    if (!runningAlready) {
      const firstToRun = jobs[0];
      void startOrResumeVideoGenJob(firstToRun.id, { forceResumeNow: true }).catch((err) => {
        console.error(`[NLM] Batch auto-start failed for job ${firstToRun.id}:`, err instanceof Error ? err.message : String(err));
      });
    }
  }

  return { batchGroupId, jobs, skippedSubjects, resumedExistingCount };
}

function registerDownloadedVideoAsLecture(item: VideoGenItemRecord, job: VideoGenJobRecord, filePath: string): LectureRow {
  const safePath = assertValidVideoPath(filePath, 'generated lecture video');
  const chapterName = `Unit ${item.unit_number ?? 1}: ${item.unit_title}`.slice(0, 120);
  const lessonOrder = Number(item.lesson_order || item.sort_order || 0);
  const added = addLectures([
    {
      mode: job.mode,
      semester: job.mode === 'RTU' ? job.semester : null,
      subjectId: job.subject_id,
      unitId: item.unit_id,
      chapterName,
      title: item.video_title,
      lessonOrder: lessonOrder > 0 ? lessonOrder : undefined,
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
      lessonOrder: matchedItem ? Number(matchedItem.lesson_order || matchedItem.sort_order || 0) || undefined : undefined,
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
 * Connect to NotebookLM Chrome session(s) and sweep/download ALL finished Explainer Studio cards
 * across ready accounts (hover -> `⋮` -> `Download`), deduplicating by SQLite `nlm_artifact_signature`.
 */
export async function syncReadyNotebookVideos(opts?: {
  jobId?: number;
  accountId?: number;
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
        allJobs.find(j => j.status === 'running' || j.status === 'rate_limited' || j.status === 'paused' || j.status === 'queued') ??
        allJobs[0];
      detail = getVideoGenJobDetail(preferred.id);
    }
  }

  const notebookName = opts?.notebookName || detail?.job.notebook_name;
  const explicitUrl = opts?.notebookUrl || detail?.job.notebook_url;
  if (!notebookName && !explicitUrl) {
    throw new Error('Plan or open a subject in Video Factory first so MECHSTUDY OS knows which NotebookLM notebook to sweep.');
  }

  const accounts = listNlmAccounts();
  const db = getDb();
  const targetAccounts = opts?.accountId
    ? accounts.filter(a => a.id === Number(opts.accountId))
    : accounts.filter(a => {
        if (a.status === 'signed_out') return false;
        if (a.is_primary) return true;
        return notebookName ? Boolean(getAccountNotebookUrlInDb(db, a.id, notebookName)) : false;
      });

  const runAccounts = targetAccounts.length > 0 ? targetAccounts : [accounts[0]].filter(Boolean);
  const knownSignatures = getKnownArtifactSignatures();

  const aggregate: SyncReadyVideosResult = {
    notebookUrl: explicitUrl ?? null,
    notebookTitle: notebookName ?? null,
    scannedCards: 0,
    readyCards: 0,
    downloadedCount: 0,
    importedCount: 0,
    skippedAlreadyDownloaded: 0,
    generatingCount: 0,
    scheduledResetText: null,
    importedPaths: [],
    items: [],
  };

  for (const acc of runAccounts) {
    const accUrl =
      (notebookName ? getAccountNotebookUrlInDb(db, acc.id, notebookName) : null) ||
      (acc.is_primary ? explicitUrl : null);
    if (!accUrl && !notebookName) continue;

    const res = await runNotebookLmReadySweep({
      notebookName: notebookName || 'NotebookLM Studio',
      notebookUrl: accUrl,
      accountTarget: toAccountTarget(acc),
      knownSignatures,
      onNotebookUrl: (url) => {
        if (url && notebookName) {
          saveAccountNotebookUrlInDb(db, acc.id, notebookName, url);
        }
        if (detail && acc.is_primary && url && url !== detail.job.notebook_url) {
          run("UPDATE video_gen_jobs SET notebook_url = ?, updated_at = datetime('now') WHERE id = ?", url, detail.job.id);
        }
      },
      onStatus: (msg) => {
        if (detail) {
          emitProgress({
            jobId: detail.job.id,
            accountId: acc.id,
            accountLabel: acc.label,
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

    aggregate.notebookUrl = aggregate.notebookUrl || res.notebookUrl;
    aggregate.notebookTitle = aggregate.notebookTitle || res.notebookTitle;
    aggregate.scannedCards += res.scannedCards;
    aggregate.readyCards += res.readyCards;
    aggregate.downloadedCount += res.downloadedCount;
    aggregate.importedCount += res.importedCount;
    aggregate.skippedAlreadyDownloaded += res.skippedAlreadyDownloaded;
    aggregate.generatingCount += res.generatingCount;
    aggregate.scheduledResetText = aggregate.scheduledResetText || res.scheduledResetText;
    aggregate.importedPaths.push(...res.importedPaths);
    aggregate.items.push(...res.items);
  }

  return aggregate;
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

async function runSingleAccountWorker(opts: {
  jobId: number;
  account: NlmAccountRecord;
  controller: AbortController;
  outputBase: string;
  knownSignatures: Set<string>;
  headless?: boolean;
  skipPreSweep?: boolean;
  onWorkerStopped: () => { activeWorkersRemaining: number };
}): Promise<{ hitAuthError: string | null; hitRateLimit: string | null; hitManualError: string | null }> {
  const { jobId, account, controller, outputBase, knownSignatures } = opts;
  const db = getDb();
  const vfSettings = getVideoFactorySettings();

  let hitAuthError: string | null = null;
  let hitRateLimit: string | null = null;
  let hitManualError: string | null = null;

  activeWorkerAccountIds.add(account.id);
  run(`UPDATE nlm_accounts SET status = 'busy', last_error = NULL, updated_at = datetime('now') WHERE id = ?`, account.id);

  try {
    const initialSnap = getVideoGenJobDetail(jobId);
    if (!initialSnap) return { hitAuthError, hitRateLimit, hitManualError };
    let accountNotebookUrl =
      getAccountNotebookUrlInDb(db, account.id, initialSnap.job.notebook_name) ||
      (account.is_primary ? initialSnap.job.notebook_url : null);

    if (vfSettings.autoSweep && !opts.skipPreSweep && accountNotebookUrl) {
      try {
        await syncReadyNotebookVideos({ jobId, accountId: account.id, notebookUrl: accountNotebookUrl });
        reconcileJobItemsAgainstExistingLectures(jobId);
      } catch (sweepErr: any) {
        if (sweepErr instanceof NotebookLmStepError && sweepErr.code === 'AUTH_REQUIRED') {
          throw sweepErr;
        }
      }
    }

    while (!controller.signal.aborted) {
      reconcileJobItemsAgainstExistingLectures(jobId);
      const claimedRaw = claimNextPendingItemInDb(db, jobId, account.id);
      if (!claimedRaw) break;

      const item = mapItemRow({ ...claimedRaw, claimed_by_label: account.label });
      const curJobSnap = getVideoGenJobDetail(jobId)?.job ?? initialSnap.job;

      emitProgress({
        jobId,
        itemId: item.id,
        accountId: account.id,
        accountLabel: account.label,
        status: 'running',
        stage: 'generating',
        message: `[${account.label}] Generating "${item.video_title}" (${item.sort_order}/${curJobSnap.total_items})...`,
        completedItems: curJobSnap.completed_items,
        totalItems: curJobSnap.total_items,
      });

      const unitFolder = `Unit_${item.unit_number ?? 1}_${sanitizePathSegment(item.unit_title, 'Unit')}`;
      const outputDir = join(outputBase, unitFolder);
      const outputFilename = buildGeneratedLectureFilename(item.unit_number, item.sort_order, item.video_title);

      try {
        const effectiveVisualPrompt = resolveItemVisualPrompt({
          visual_prompt: item.visual_prompt,
          subject_name: curJobSnap.subject_name,
          unit_number: item.unit_number,
          unit_title: item.unit_title,
          video_title: item.video_title,
          topic_titles: item.topic_titles,
        });

        accountNotebookUrl =
          getAccountNotebookUrlInDb(db, account.id, curJobSnap.notebook_name) ||
          accountNotebookUrl;

        const res = await executeNotebookLmVideoItem({
          notebookName: curJobSnap.notebook_name,
          notebookUrl: accountNotebookUrl,
          accountTarget: toAccountTarget(account),
          chunks: curJobSnap.chunk_files,
          videoTitle: `${String(item.sort_order).padStart(2, '0')}_${item.video_title}`,
          outputFilename,
          promptText: item.prompt_text,
          visualPrompt: effectiveVisualPrompt,
          videoFormat: vfSettings.format,
          outputDir,
          knownSignatures,
          headless: opts.headless,
          signal: controller.signal,
          onNotebookUrl: (url) => {
            if (url && url !== accountNotebookUrl) {
              accountNotebookUrl = url;
              saveAccountNotebookUrlInDb(db, account.id, curJobSnap.notebook_name, url);
              if (account.is_primary) {
                run("UPDATE video_gen_jobs SET notebook_url = ?, updated_at = datetime('now') WHERE id = ?", url, jobId);
              }
            }
          },
          onStatus: (msg) => {
            const latest = getVideoGenJobDetail(jobId)?.job ?? curJobSnap;
            emitProgress({
              jobId,
              itemId: item.id,
              accountId: account.id,
              accountLabel: account.label,
              status: 'running',
              stage: 'studio',
              message: msg,
              completedItems: latest.completed_items,
              totalItems: latest.total_items,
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
            const latest = getVideoGenJobDetail(jobId)?.job ?? curJobSnap;
            emitProgress({
              jobId,
              itemId: item.id,
              accountId: account.id,
              accountLabel: account.label,
              status: 'running',
              stage: 'ready_to_download',
              message: `[${account.label}] Video ready in Studio (${sig}) — downloading into Downloads\\video...`,
              completedItems: latest.completed_items,
              totalItems: latest.total_items,
            });
          },
          onCardDownloaded: async (payload) => {
            const latestDetail = getVideoGenJobDetail(jobId);
            return registerSweptStudioCard({
              payload,
              job: latestDetail?.job ?? curJobSnap,
              items: latestDetail?.items ?? [],
            });
          },
          onCheckCoveredAfterSweep: () => {
            reconcileJobItemsAgainstExistingLectures(jobId);
            const cur = get<{ status: string }>('SELECT status FROM video_gen_items WHERE id = ?', item.id);
            return cur?.status === 'completed';
          },
        });

        if (res.notebookUrl) {
          accountNotebookUrl = res.notebookUrl;
          saveAccountNotebookUrlInDb(db, account.id, curJobSnap.notebook_name, res.notebookUrl);
          if (account.is_primary) {
            run("UPDATE video_gen_jobs SET notebook_url = ?, updated_at = datetime('now') WHERE id = ?", res.notebookUrl, jobId);
          }
        }

        if (res.outcome === 'covered_by_sweep') {
          const jobAfterSweep = reconcileJobCounters(jobId)!;
          emitProgress({
            jobId,
            itemId: item.id,
            accountId: account.id,
            accountLabel: account.label,
            status: jobAfterSweep.status,
            stage: 'completed_item',
            message: `[${account.label}] Covered by swept Studio video — advancing to next topic (${jobAfterSweep.completed_items}/${jobAfterSweep.total_items}).`,
            completedItems: jobAfterSweep.completed_items,
            totalItems: jobAfterSweep.total_items,
          });
          continue;
        }

        if (!res.outputPath) {
          throw new NotebookLmStepError('MANUAL_ASSIST', 'Video completed in Studio, wait for download failed.');
        }

        const latestJobSnap = getVideoGenJobDetail(jobId)?.job ?? curJobSnap;
        const lecture = registerDownloadedVideoAsLecture(item, latestJobSnap, res.outputPath);

        if (res.artifactSignature) {
          knownSignatures.add(res.artifactSignature);
          recordDownloadedArtifactSignature({
            notebookUrl: accountNotebookUrl || '',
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
           SET status = 'completed',
               output_path = ?,
               lecture_id = ?,
               generated_by_account_id = ?,
               nlm_artifact_signature = COALESCE(?, nlm_artifact_signature),
               error_message = NULL,
               updated_at = datetime('now')
           WHERE id = ?`,
          res.outputPath,
          lecture.id,
          account.id,
          res.artifactSignature ?? null,
          item.id,
        );

        const jobAfterItem = reconcileJobCounters(jobId)!;
        emitProgress({
          jobId,
          itemId: item.id,
          accountId: account.id,
          accountLabel: account.label,
          status: jobAfterItem.status,
          stage: 'completed_item',
          message: `[${account.label}] Completed & imported "${item.video_title}" (${jobAfterItem.completed_items}/${jobAfterItem.total_items})`,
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

        if (code === 'ABORTED') {
          releaseClaimedItemIfNotReadyInDb(db, item.id, null);
          break;
        }

        if (code === 'RATE_LIMITED') {
          const parsedReset = parseNotebookLmResetTime(errMsg, curJobSnap.cooldown_hours || 5);
          markAccountRateLimitedAndReleaseItemInDb(db, {
            accountId: account.id,
            retryAfterIso: parsedReset.retryAfterIso,
            errorMessage: errMsg,
            itemId: item.id,
          });
          hitRateLimit = errMsg;
          const { activeWorkersRemaining } = opts.onWorkerStopped();
          const snap = getVideoGenJobDetail(jobId)?.job ?? curJobSnap;
          if (activeWorkersRemaining > 0) {
            emitProgress({
              jobId,
              itemId: item.id,
              accountId: account.id,
              accountLabel: account.label,
              status: 'running',
              stage: 'account_rate_limited',
              message: `${account.label} hit quota (resets ${parsedReset.displayLabel}) — failing over to ${activeWorkersRemaining} active account(s)!`,
              completedItems: snap.completed_items,
              totalItems: snap.total_items,
              retryAfter: parsedReset.retryAfterIso,
            });
          }
          return { hitAuthError, hitRateLimit, hitManualError };
        }

        if (code === 'AUTH_REQUIRED') {
          releaseClaimedItemIfNotReadyInDb(db, item.id, errMsg);
          run(
            `UPDATE nlm_accounts SET status = 'signed_out', last_error = ?, updated_at = datetime('now') WHERE id = ?`,
            errMsg,
            account.id,
          );
          hitAuthError = errMsg;
          opts.onWorkerStopped();
          return { hitAuthError, hitRateLimit, hitManualError };
        }

        releaseClaimedItemIfNotReadyInDb(db, item.id, errMsg);
        hitManualError = errMsg;
        opts.onWorkerStopped();
        return { hitAuthError, hitRateLimit, hitManualError };
      }
    }

    opts.onWorkerStopped();
    return { hitAuthError, hitRateLimit, hitManualError };
  } catch (outerErr: any) {
    const errMsg = outerErr?.message || String(outerErr);
    if (outerErr instanceof NotebookLmStepError && outerErr.code === 'AUTH_REQUIRED') {
      run(
        `UPDATE nlm_accounts SET status = 'signed_out', last_error = ?, updated_at = datetime('now') WHERE id = ?`,
        errMsg,
        account.id,
      );
      hitAuthError = errMsg;
    } else {
      hitManualError = errMsg;
    }
    opts.onWorkerStopped();
    return { hitAuthError, hitRateLimit, hitManualError };
  } finally {
    activeWorkerAccountIds.delete(account.id);
    const curAcc = get<{ status: string }>('SELECT status FROM nlm_accounts WHERE id = ?', account.id);
    if (curAcc?.status === 'busy') {
      run(`UPDATE nlm_accounts SET status = 'ready', updated_at = datetime('now') WHERE id = ?`, account.id);
    }
  }
}

async function triggerNextQueuedBatchJob(batchGroupId: string | null | undefined): Promise<void> {
  if (!batchGroupId) return;
  const nextQueued = get<{ id: number }>(
    `SELECT id FROM video_gen_jobs
     WHERE batch_group_id = ? AND status = 'queued'
     ORDER BY id ASC LIMIT 1`,
    batchGroupId,
  );
  if (!nextQueued) return;
  void startOrResumeVideoGenJob(Number(nextQueued.id), { forceResumeNow: true }).catch((err) => {
    console.error(`[NLM] Failed advancing batch to job ${nextQueued.id}:`, err instanceof Error ? err.message : String(err));
  });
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

  let accounts = listNlmAccounts();
  let readyAccounts = accounts.filter(a => a.status === 'ready');

  if (readyAccounts.length === 0) {
    // Live-check any signed_out accounts in case user finished logging into Chrome just now
    for (const acc of accounts.filter(a => a.status === 'signed_out')) {
      const checked = await checkNlmAccountAuth(acc.id).catch(() => acc);
      if (checked.status === 'ready') {
        readyAccounts.push(checked);
      }
    }
  }

  if (readyAccounts.length === 0 && opts?.forceResumeNow) {
    const rateLimited = accounts.filter(a => a.status === 'rate_limited');
    if (rateLimited.length > 0) {
      run(`UPDATE nlm_accounts SET status = 'ready', retry_after_ts = NULL, updated_at = datetime('now') WHERE status = 'rate_limited'`);
      accounts = listNlmAccounts();
      readyAccounts = accounts.filter(a => a.status === 'ready');
    }
  }

  if (
    !opts?.forceResumeNow &&
    detail.job.status === 'rate_limited' &&
    !isRetryDue(detail.job.retry_after) &&
    readyAccounts.length === 0
  ) {
    return detail;
  }

  if (readyAccounts.length === 0) {
    const rateLimited = accounts.filter(a => a.status === 'rate_limited');
    if (rateLimited.length > 0) {
      const earliestIso = getEarliestAccountRetryAfterInDb(getDb()) ?? detail.job.retry_after;
      run(
        `UPDATE video_gen_jobs SET status = 'rate_limited', retry_after = ?, updated_at = datetime('now') WHERE id = ?`,
        earliestIso,
        jobId,
      );
      return getVideoGenJobDetail(jobId)!;
    }

    const msg = 'Google NotebookLM sign-in required. Open Settings -> Video Factory or click Sign In to connect at least one Chrome/Edge Google account.';
    run(`UPDATE video_gen_jobs SET status = 'paused', last_error = ?, updated_at = datetime('now') WHERE id = ?`, msg, jobId);
    const snap = getVideoGenJobDetail(jobId)!;
    emitProgress({
      jobId,
      status: 'paused',
      stage: 'auth_required',
      message: msg,
      completedItems: snap.job.completed_items,
      totalItems: snap.job.total_items,
      manualAssistRequired: false,
    });
    return snap;
  }

  const controller = new AbortController();
  activeJobControllers.set(jobId, controller);

  run(
    `UPDATE video_gen_jobs SET status = 'running', retry_after = NULL, last_error = NULL, updated_at = datetime('now') WHERE id = ?`,
    jobId,
  );
  // Restore any non-ready_to_download interrupted items back to pending cleanly
  run(
    `UPDATE video_gen_items
     SET status = 'pending', claimed_by_account_id = NULL, updated_at = datetime('now')
     WHERE job_id = ? AND status IN ('rate_limited', 'generating')`,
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

  reconcileJobItemsAgainstExistingLectures(jobId);

  const refreshed = getVideoGenJobDetail(jobId)!;
  const accountLabels = readyAccounts.map(a => a.label).join(' + ');
  emitProgress({
    jobId,
    status: 'running',
    stage: 'starting',
    message: `Starting ${readyAccounts.length} parallel NotebookLM worker(s) (${accountLabels}) for ${refreshed.job.subject_name}...`,
    completedItems: refreshed.job.completed_items,
    totalItems: refreshed.job.total_items,
  });

  try {
    const knownSignatures = getKnownArtifactSignatures();
    let activeWorkersRemaining = readyAccounts.length;
    const workerResults = await Promise.all(
      readyAccounts.map((acc) =>
        runSingleAccountWorker({
          jobId,
          account: acc,
          controller,
          outputBase,
          knownSignatures,
          headless: opts?.headless,
          skipPreSweep: opts?.skipPreSweep,
          onWorkerStopped: () => {
            activeWorkersRemaining = Math.max(0, activeWorkersRemaining - 1);
            return { activeWorkersRemaining };
          },
        }),
      ),
    );

    const doneJob = reconcileJobCounters(jobId)!;

    if (controller.signal.aborted) {
      run(`UPDATE video_gen_jobs SET status = 'paused', updated_at = datetime('now') WHERE id = ?`, jobId);
      const finalSnap = getVideoGenJobDetail(jobId)!;
      emitProgress({
        jobId,
        status: finalSnap.job.status,
        stage: 'done',
        message: `Queue paused (${finalSnap.job.completed_items}/${finalSnap.job.total_items} completed).`,
        completedItems: finalSnap.job.completed_items,
        totalItems: finalSnap.job.total_items,
      });
      return finalSnap;
    }

    if (doneJob.status === 'completed') {
      emitProgress({
        jobId,
        status: 'completed',
        stage: 'done',
        message: `All ${doneJob.total_items} lecture videos generated and imported for ${doneJob.subject_name}!`,
        completedItems: doneJob.completed_items,
        totalItems: doneJob.total_items,
      });
      if (doneJob.batch_group_id) {
        await triggerNextQueuedBatchJob(doneJob.batch_group_id);
      }
      return getVideoGenJobDetail(jobId)!;
    }

    // Some items remain incomplete
    const postAccounts = listNlmAccounts();
    const rateLimitedAccounts = postAccounts.filter(a => a.status === 'rate_limited');
    const anyReadyLeft = postAccounts.some(a => a.status === 'ready');
    const firstManual = workerResults.find(r => r.hitManualError)?.hitManualError ?? null;
    const firstAuth = workerResults.find(r => r.hitAuthError)?.hitAuthError ?? null;
    const firstRate = workerResults.find(r => r.hitRateLimit)?.hitRateLimit ?? null;

    if (!anyReadyLeft && rateLimitedAccounts.length > 0 && !firstManual) {
      const earliestIso =
        getEarliestAccountRetryAfterInDb(getDb()) ??
        parseNotebookLmResetTime(firstRate || '', doneJob.cooldown_hours || 5).retryAfterIso;
      const msg = firstRate || 'All NotebookLM accounts reached quota limit.';
      run(
        `UPDATE video_gen_jobs SET status = 'rate_limited', retry_after = ?, last_error = ?, updated_at = datetime('now') WHERE id = ?`,
        earliestIso,
        msg,
        jobId,
      );
      const parsedDisplay = parseNotebookLmResetTime(msg, doneJob.cooldown_hours || 5);
      try {
        if (Notification.isSupported()) {
          new Notification({
            title: 'MECHSTUDY OS — NotebookLM Cooldown',
            body: `All Google accounts reached quota for ${doneJob.subject_name}. Auto-resume scheduled at ${parsedDisplay.displayLabel}.`,
          }).show();
        }
      } catch {
        // ignore notification errors in headless tests
      }

      const latest = getVideoGenJobDetail(jobId)!;
      emitProgress({
        jobId,
        status: 'rate_limited',
        stage: 'rate_limited',
        message: `${msg} — auto-sweep & resume at ${parsedDisplay.displayLabel} (or add another Google account).`,
        completedItems: latest.job.completed_items,
        totalItems: latest.job.total_items,
        retryAfter: earliestIso,
      });
      return latest;
    }

    const pauseReason = firstManual || firstAuth || firstRate || 'Queue paused before completion.';
    run(
      `UPDATE video_gen_jobs SET status = 'paused', last_error = ?, updated_at = datetime('now') WHERE id = ?`,
      pauseReason,
      jobId,
    );
    const finalSnap = getVideoGenJobDetail(jobId)!;
    emitProgress({
      jobId,
      status: 'paused',
      stage: firstAuth && !firstManual ? 'auth_required' : firstManual ? 'manual_assist' : 'done',
      message: pauseReason,
      completedItems: finalSnap.job.completed_items,
      totalItems: finalSnap.job.total_items,
      manualAssistRequired: Boolean(firstManual),
    });
    return finalSnap;
  } finally {
    activeJobControllers.delete(jobId);
  }
}

export function pauseVideoGenJob(jobId: number): VideoGenJobDetail | null {
  const controller = activeJobControllers.get(jobId);
  if (controller) controller.abort();
  run(
    `UPDATE video_gen_jobs SET status = 'paused', updated_at = datetime('now') WHERE id = ? AND status IN ('running', 'rate_limited', 'planning', 'queued')`,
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
 * Check `nlm_accounts` cooldowns, resume any `rate_limited` jobs when an account recovers,
 * and automatically start the next `'queued'` batch job when nothing is running.
 * Invoked every 60 seconds while MECHSTUDY OS stays open.
 */
export async function checkDueVideoFactoryJobs(): Promise<number[]> {
  if (schedulerRunning) return [];
  schedulerRunning = true;
  const resumed: number[] = [];

  try {
    const accounts = listNlmAccounts();
    const hasReadyAccount = accounts.some(a => a.status === 'ready');

    const dueCandidates = all<{ id: number; retry_after: string | null }>(
      `SELECT id, retry_after FROM video_gen_jobs WHERE status = 'rate_limited' ORDER BY id ASC`,
    );

    const readyIds = dueCandidates
      .filter(j => hasReadyAccount || isRetryDue(j.retry_after))
      .map(j => Number(j.id));

    if (readyIds.length > 0) {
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
      return resumed;
    }

    if (activeJobControllers.size === 0 && hasReadyAccount) {
      const nextQueued = get<{ id: number }>(
        `SELECT id FROM video_gen_jobs WHERE status = 'queued' ORDER BY id ASC LIMIT 1`,
      );
      if (nextQueued) {
        resumed.push(Number(nextQueued.id));
        await startOrResumeVideoGenJob(Number(nextQueued.id), { headless: true }).catch((err) => {
          const msg = err instanceof Error ? err.message : String(err);
          console.error(`[NLM] Queued batch auto-start failed for job ${nextQueued.id}: ${msg}`);
        });
      }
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
  activeWorkerAccountIds.clear();
}

export async function getNotebookLmAuthStatus(): Promise<NotebookLmAuthStatus> {
  const accounts = listNlmAccounts();
  const primary = accounts.find(a => a.is_primary) ?? accounts[0];
  const primaryStatus = await checkNotebookLmAuthStatus(primary ? toAccountTarget(primary) : undefined);

  if (primaryStatus.signedIn && primary && primary.status === 'signed_out') {
    run(`UPDATE nlm_accounts SET status = 'ready', updated_at = datetime('now') WHERE id = ?`, primary.id);
  }

  const readyAccounts = listNlmAccounts().filter(a => a.status === 'ready' || a.status === 'busy');
  if (readyAccounts.length > 0 && !primaryStatus.signedIn) {
    return {
      ...primaryStatus,
      signedIn: true,
      note: `${readyAccounts.length} Google account(s) ready (${readyAccounts.map(a => a.label).join(', ')}).`,
    };
  }
  return primaryStatus;
}

export async function openNotebookLmSignIn(): Promise<NotebookLmAuthStatus> {
  const acc = await openNlmAccountSignIn();
  return checkNotebookLmAuthStatus(toAccountTarget(acc));
}
