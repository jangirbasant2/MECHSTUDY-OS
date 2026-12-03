import { BrowserWindow } from 'electron';
import { all, get, getSetting, setSetting } from '../db';
import { secureEncrypt, secureDecrypt } from './ai/settings';
import { createTask, updateTask, deleteTask } from './study';
import { APPS_SCRIPT_CODE } from '../data/appsScriptTemplate';
import {
  assertSafeCloudWebhookUrl,
  sanitizeIncomingCloudOp,
  appendAppliedOpId,
  generateCloudSyncSecret,
  isExcludedCloudSubjectText,
} from './cloudEmailHelpers';
import type {
  CloudEmailSyncSettings,
  CloudEmailSyncResult,
  CloudEmailPingResult,
  CloudSyncOp,
} from '../../shared/types';

let mainWindowGetter: (() => BrowserWindow | null) | null = null;
let pushDebounceTimer: NodeJS.Timeout | null = null;
let syncInFlight = false;

export function setCloudSyncWindowGetter(getter: () => BrowserWindow | null): void {
  mainWindowGetter = getter;
}

function notifyPlannerRefresh(): void {
  const win = mainWindowGetter ? mainWindowGetter() : null;
  if (win && !win.isDestroyed()) {
    win.webContents.send('planner:refresh');
  }
}

export function getCloudEmailSyncSettings(): CloudEmailSyncSettings {
  const encryptedToken = getSetting('email.cloudSyncToken', '');
  return {
    enabled: getSetting('email.cloudSyncEnabled', 'false') === 'true',
    webhookUrl: getSetting('email.cloudWebhookUrl', ''),
    syncToken: encryptedToken ? secureDecrypt(encryptedToken) : '',
    lastSyncAt: getSetting('email.lastCloudSyncAt', ''),
    lastSyncError: getSetting('email.lastCloudSyncError', ''),
  };
}

export function updateCloudEmailSyncSettings(patch: Partial<CloudEmailSyncSettings>): CloudEmailSyncSettings {
  if (patch.enabled !== undefined) {
    setSetting('email.cloudSyncEnabled', patch.enabled ? 'true' : 'false');
  }
  if (patch.webhookUrl !== undefined) {
    const clean = patch.webhookUrl.trim();
    if (clean) {
      assertSafeCloudWebhookUrl(clean);
    }
    setSetting('email.cloudWebhookUrl', clean);
  }
  if (patch.syncToken !== undefined) {
    const clean = patch.syncToken.trim();
    setSetting('email.cloudSyncToken', clean ? secureEncrypt(clean) : '');
  }
  return getCloudEmailSyncSettings();
}

export function regenerateCloudSyncToken(): CloudEmailSyncSettings {
  const token = generateCloudSyncSecret();
  setSetting('email.cloudSyncToken', secureEncrypt(token));
  return getCloudEmailSyncSettings();
}

export function getAppsScriptSource(): string {
  return APPS_SCRIPT_CODE;
}

async function callAppsScript(action: string, extraPayload: Record<string, unknown> = {}): Promise<any> {
  const settings = getCloudEmailSyncSettings();
  const url = assertSafeCloudWebhookUrl(settings.webhookUrl);
  if (!settings.syncToken) {
    throw new Error('Sync Secret Token is required.');
  }

  const resp = await fetch(url.toString(), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    redirect: 'follow',
    signal: AbortSignal.timeout(20000),
    body: JSON.stringify({
      token: settings.syncToken,
      action,
      ...extraPayload,
    }),
  });

  if (resp.url && resp.url.includes('accounts.google.com')) {
    throw new Error(
      'Apps Script redirected to Google Sign-In. In Deploy -> Manage deployments, set "Who has access" to "Anyone" (your SYNC_TOKEN still keeps it private).',
    );
  }

  const text = await resp.text();
  if (!resp.ok) {
    throw new Error(`Cloud endpoint HTTP ${resp.status}`);
  }

  const trimmed = text.trim();
  if (trimmed.startsWith('<')) {
    throw new Error(
      'Apps Script returned HTML instead of JSON. Make sure you pasted the /exec Web App URL and set "Who has access" to "Anyone".',
    );
  }

  let data: any;
  try {
    data = JSON.parse(trimmed);
  } catch {
    throw new Error('Invalid JSON returned by Apps Script endpoint.');
  }

  if (!data || data.ok === false) {
    throw new Error(data?.error || 'Apps Script rejected the request.');
  }

  return data;
}

function loadAppliedOpIds(): string[] {
  const raw = getSetting('email.appliedCloudOpIds', '[]');
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

function saveAppliedOpIds(ids: string[]): void {
  setSetting('email.appliedCloudOpIds', JSON.stringify(ids));
}

function resolveTaskIdForOp(op: CloudSyncOp): number | null {
  if (op.taskId && op.taskId > 0) {
    const row = get<{ id: number; subject_name?: string | null; subject_code?: string | null; title?: string }>(
      `SELECT t.id, t.title, s.name AS subject_name, s.code AS subject_code
       FROM study_tasks t LEFT JOIN subjects s ON s.id = t.subject_id
       WHERE t.id = ?`,
      op.taskId,
    );
    if (row && !isExcludedCloudSubjectText([row.title, row.subject_name, row.subject_code])) {
      return row.id;
    }
  }

  if (op.titleMatch) {
    const needle = `%${op.titleMatch.toLowerCase()}%`;
    const row = get<{ id: number; title: string; subject_name?: string | null; subject_code?: string | null }>(
      `SELECT t.id, t.title, s.name AS subject_name, s.code AS subject_code
       FROM study_tasks t LEFT JOIN subjects s ON s.id = t.subject_id
       WHERE LOWER(t.title) LIKE ?
         AND (s.code IS NULL OR s.code NOT IN ('3ME1-02', '4ME1-02'))
         AND (s.name IS NULL OR s.name NOT LIKE '%Technical Communication%')
       ORDER BY CASE WHEN t.status = 'todo' THEN 0 ELSE 1 END, t.id DESC
       LIMIT 1`,
      needle,
    );
    if (row) return row.id;
  }

  return null;
}

function resolveSubjectIdByName(subjectName?: string): number | undefined {
  if (!subjectName || isExcludedCloudSubjectText([subjectName])) return undefined;
  const row = get<{ id: number }>(
    `SELECT id FROM subjects
     WHERE LOWER(name) LIKE ?
       AND (code IS NULL OR code NOT IN ('3ME1-02', '4ME1-02'))
       AND name NOT LIKE '%Technical Communication%'
     LIMIT 1`,
    `%${subjectName.toLowerCase()}%`,
  );
  return row?.id;
}

function buildCompactTasksSnapshot() {
  const rows = all<any>(`
    SELECT t.id, t.title, t.planned_date, t.est_minutes, t.priority, t.status, t.exam_target, t.notes,
           s.name AS subject_name, s.code AS subject_code
    FROM study_tasks t
    LEFT JOIN subjects s ON s.id = t.subject_id
    WHERE (s.code IS NULL OR s.code NOT IN ('3ME1-02', '4ME1-02'))
      AND (s.name IS NULL OR s.name NOT LIKE '%Technical Communication%')
      AND (
        t.status != 'done'
        OR date(COALESCE(t.completed_at, t.created_at)) >= date('now', 'localtime', '-7 days')
      )
    ORDER BY CASE t.status WHEN 'done' THEN 1 ELSE 0 END,
             COALESCE(t.planned_date, '9999') ASC,
             CASE t.priority WHEN 'HIGH' THEN 0 WHEN 'MEDIUM' THEN 1 ELSE 2 END
    LIMIT 100
  `);

  return rows.map(r => ({
    id: r.id,
    title: r.title,
    subjectName: r.subject_name || null,
    subjectCode: r.subject_code || null,
    plannedDate: r.planned_date || null,
    estMinutes: r.est_minutes || 45,
    priority: r.priority || 'MEDIUM',
    status: r.status || 'todo',
    examTarget: r.exam_target || 'RTU',
    notes: r.notes ? String(r.notes).slice(0, 140) : null,
  }));
}

export async function syncWithCloudEmailAssistant(): Promise<CloudEmailSyncResult> {
  if (syncInFlight) {
    const s = getCloudEmailSyncSettings();
    return {
      success: true,
      appliedCount: 0,
      skippedCount: 0,
      pushedTaskCount: 0,
      appliedSummaries: [],
      lastSyncAt: s.lastSyncAt,
      message: 'Sync already in progress.',
    };
  }

  syncInFlight = true;
  try {
    const pullRes = await callAppsScript('pull');
    const rawOps = Array.isArray(pullRes.pendingOps) ? pullRes.pendingOps : [];

    let appliedIds = loadAppliedOpIds();
    const ackOpIds: string[] = [];
    const appliedSummaries: string[] = [];
    let appliedCount = 0;
    let skippedCount = 0;

    for (const rawOp of rawOps) {
      const op = sanitizeIncomingCloudOp(rawOp);
      if (!op) {
        if (rawOp && typeof rawOp.opId === 'string') ackOpIds.push(rawOp.opId);
        skippedCount++;
        continue;
      }

      if (appliedIds.includes(op.opId)) {
        ackOpIds.push(op.opId);
        skippedCount++;
        continue;
      }

      if (op.type === 'add_task' && op.title) {
        createTask({
          title: op.title,
          subjectId: resolveSubjectIdByName(op.subjectName),
          examTarget: op.examTarget ?? 'RTU',
          plannedDate: op.plannedDate,
          priority: op.priority ?? 'MEDIUM',
          estMinutes: op.estMinutes ?? 45,
          notes: op.notes ?? 'Added via 24/7 Email Assistant',
        });
        appliedSummaries.push(`Added: ${op.title} (${op.plannedDate})`);
        appliedCount++;
      } else {
        const targetId = resolveTaskIdForOp(op);
        if (targetId !== null) {
          if (op.type === 'reschedule_task' && op.newDate) {
            updateTask(targetId, { plannedDate: op.newDate });
            appliedSummaries.push(`Rescheduled "${op.titleMatch || `#${targetId}`}" -> ${op.newDate}`);
            appliedCount++;
          } else if (op.type === 'mark_done') {
            updateTask(targetId, { status: 'done' });
            appliedSummaries.push(`Completed "${op.titleMatch || `#${targetId}`}"`);
            appliedCount++;
          } else if (op.type === 'delete_task') {
            deleteTask(targetId);
            appliedSummaries.push(`Removed "${op.titleMatch || `#${targetId}`}"`);
            appliedCount++;
          } else if (op.type === 'update_task') {
            updateTask(targetId, {
              ...(op.title ? { title: op.title } : {}),
              ...(op.plannedDate ? { plannedDate: op.plannedDate } : {}),
              ...(op.estMinutes !== undefined ? { estMinutes: op.estMinutes } : {}),
              ...(op.priority ? { priority: op.priority } : {}),
              ...(op.status ? { status: op.status } : {}),
              ...(op.notes !== undefined ? { notes: op.notes } : {}),
            });
            appliedSummaries.push(`Updated "${op.titleMatch || `#${targetId}`}"`);
            appliedCount++;
          }
        } else {
          skippedCount++;
        }
      }

      appliedIds = appendAppliedOpId(appliedIds, op.opId);
      ackOpIds.push(op.opId);
    }

    if (ackOpIds.length > 0) {
      saveAppliedOpIds(appliedIds);
    }

    const tasksSnapshot = buildCompactTasksSnapshot();
    const pushRes = await callAppsScript('push', {
      ackOpIds,
      tasks: tasksSnapshot,
      studentName: getSetting('email.studentName', 'Mechanical Engineering Scholar'),
      examMeta: {
        examName: getSetting('exam.targetName', 'RTU / GATE Mechanical Exam'),
        examDate: getSetting('exam.targetDate', '2026-12-10'),
        examTime: getSetting('exam.targetTime', '10:00 AM'),
      },
    });

    const syncAt = new Date().toISOString();
    setSetting('email.lastCloudSyncAt', syncAt);
    setSetting('email.lastCloudSyncError', '');

    if (appliedCount > 0) {
      notifyPlannerRefresh();
    }

    const msg = appliedCount > 0
      ? `Synced ${appliedCount} email update(s) and uploaded ${pushRes.taskCount ?? tasksSnapshot.length} task(s).`
      : `Synced cleanly (${pushRes.taskCount ?? tasksSnapshot.length} task(s) up to date in cloud).`;

    return {
      success: true,
      appliedCount,
      skippedCount,
      pushedTaskCount: pushRes.taskCount ?? tasksSnapshot.length,
      appliedSummaries,
      lastSyncAt: syncAt,
      message: msg,
    };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    setSetting('email.lastCloudSyncError', errMsg);
    throw new Error(errMsg);
  } finally {
    syncInFlight = false;
  }
}

export async function testCloudEmailSync(): Promise<CloudEmailPingResult> {
  const res = await callAppsScript('ping');
  const warnings: string[] = [];
  if (!res.hasGeminiKey) warnings.push('GEMINI_API_KEY is missing in Apps Script Properties');
  if (!res.studentEmailConfigured) warnings.push('STUDENT_EMAIL is missing in Apps Script Properties');

  return {
    success: true,
    botEmail: res.botEmail || '',
    hasGeminiKey: Boolean(res.hasGeminiKey),
    studentEmailConfigured: Boolean(res.studentEmailConfigured),
    taskCount: Number(res.taskCount || 0),
    pendingOpsCount: Number(res.pendingOpsCount || 0),
    lastDailySentDate: res.lastDailySentDate || null,
    lastReplyHandledAt: res.lastReplyHandledAt || null,
    message: warnings.length > 0
      ? `Connected to ${res.botEmail || 'Apps Script'}, but setup incomplete: ${warnings.join('; ')}.`
      : `Connected to ${res.botEmail || 'Apps Script'}! Gemini key and student allowlist are active.`,
  };
}

export async function triggerCloudPollNow(): Promise<{
  success: boolean;
  handledMessages: number;
  changesApplied: number;
  syncResult: CloudEmailSyncResult;
}> {
  const pollRes = await callAppsScript('pollNow');
  const syncResult = await syncWithCloudEmailAssistant();
  return {
    success: true,
    handledMessages: Number(pollRes.handledMessages || 0),
    changesApplied: Number(pollRes.changesApplied || 0),
    syncResult,
  };
}

export async function triggerCloudDailyEmailNow(): Promise<{ success: boolean; message: string }> {
  await syncWithCloudEmailAssistant();
  const res = await callAppsScript('sendDaily');
  return {
    success: true,
    message: res.sentTo
      ? `24/7 AI morning study email dispatched to ${res.sentTo} (${res.taskCount ?? 0} task(s)).`
      : '24/7 daily email request processed.',
  };
}

export function scheduleCloudPush(): void {
  const settings = getCloudEmailSyncSettings();
  if (!settings.enabled || !settings.webhookUrl || !settings.syncToken) return;

  if (pushDebounceTimer) clearTimeout(pushDebounceTimer);
  pushDebounceTimer = setTimeout(() => {
    pushDebounceTimer = null;
    syncWithCloudEmailAssistant().catch(err => {
      console.warn('[MECHSTUDY OS] Debounced cloud sync error:', err instanceof Error ? err.message : err);
    });
  }, 2500);
}
