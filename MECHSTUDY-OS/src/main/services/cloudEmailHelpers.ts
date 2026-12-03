import { randomBytes } from 'node:crypto';
import type { CloudSyncOp } from '../../shared/types';

const PRIVATE_HOSTNAME_RE = /^(?:localhost|.*\.local|.*\.internal|127(?:\.\d{1,3}){3}|10(?:\.\d{1,3}){3}|192\.168(?:\.\d{1,3}){2}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2}|169\.254(?:\.\d{1,3}){2}|0\.0\.0\.0|\[?::1\]?|\[?fe80:.*|\[?f[cd][0-9a-f]{2}:.*)$/i;

export function assertSafeCloudWebhookUrl(rawUrl: string): URL {
  const trimmed = String(rawUrl ?? '').trim();
  if (!trimmed) {
    throw new Error('Cloud Web App URL is required.');
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Invalid Cloud Web App URL format.');
  }

  if (parsed.protocol !== 'https:') {
    throw new Error('Cloud Web App URL must use HTTPS.');
  }

  if (parsed.username || parsed.password) {
    throw new Error('Cloud Web App URL must not embed credentials.');
  }

  const host = parsed.hostname.toLowerCase();
  if (!host || PRIVATE_HOSTNAME_RE.test(host) || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) {
    throw new Error('Cloud Web App URL cannot point to localhost, IP literals, or private network hosts.');
  }

  return parsed;
}

export function isExcludedCloudSubjectText(fields: Array<string | null | undefined>): boolean {
  const joined = fields.filter(Boolean).join(' ');
  return /3me1-02|4me1-02|technical\s+communication/i.test(joined);
}

function isIsoDate(val: unknown): val is string {
  return typeof val === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(val);
}

function clampInt(val: unknown, min: number, max: number, fallback: number): number {
  const n = Math.round(Number(val));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function normalizePriority(val: unknown): 'HIGH' | 'MEDIUM' | 'LOW' {
  const up = String(val ?? 'MEDIUM').toUpperCase();
  if (up === 'HIGH' || up === 'MEDIUM' || up === 'LOW') return up;
  return 'MEDIUM';
}

export function sanitizeIncomingCloudOp(raw: unknown): CloudSyncOp | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;

  const opId = typeof r.opId === 'string' ? r.opId.trim().slice(0, 120) : '';
  if (!opId) return null;

  const type = String(r.type ?? '');
  if (
    type !== 'add_task' &&
    type !== 'reschedule_task' &&
    type !== 'update_task' &&
    type !== 'mark_done' &&
    type !== 'delete_task'
  ) {
    return null;
  }

  if (
    isExcludedCloudSubjectText([
      typeof r.title === 'string' ? r.title : undefined,
      typeof r.titleMatch === 'string' ? r.titleMatch : undefined,
      typeof r.subjectName === 'string' ? r.subjectName : undefined,
      typeof r.notes === 'string' ? r.notes : undefined,
    ])
  ) {
    return null;
  }

  const out: CloudSyncOp = {
    opId,
    type,
    createdAt: typeof r.createdAt === 'string' ? r.createdAt : new Date().toISOString(),
  };

  if (r.taskId !== undefined && r.taskId !== null && Number.isFinite(Number(r.taskId))) {
    out.taskId = Number(r.taskId);
  }
  if (typeof r.titleMatch === 'string' && r.titleMatch.trim()) {
    out.titleMatch = r.titleMatch.trim().slice(0, 150);
  }

  if (type === 'add_task') {
    const title = typeof r.title === 'string' ? r.title.trim().slice(0, 180) : '';
    if (!title) return null;
    out.title = title;
    out.plannedDate = isIsoDate(r.plannedDate) ? r.plannedDate : new Date().toISOString().slice(0, 10);
    out.estMinutes = clampInt(r.estMinutes, 5, 480, 45);
    out.priority = normalizePriority(r.priority);
    out.examTarget = r.examTarget === 'GATE' || r.examTarget === 'IIT' ? r.examTarget : 'RTU';
    if (typeof r.subjectName === 'string' && r.subjectName.trim()) {
      out.subjectName = r.subjectName.trim().slice(0, 100);
    }
    if (typeof r.notes === 'string' && r.notes.trim()) {
      out.notes = r.notes.trim().slice(0, 400);
    }
    return out;
  }

  if (type === 'reschedule_task') {
    if (!isIsoDate(r.newDate)) return null;
    out.newDate = r.newDate;
    return out;
  }

  if (type === 'update_task') {
    if (typeof r.title === 'string' && r.title.trim()) out.title = r.title.trim().slice(0, 180);
    if (isIsoDate(r.plannedDate)) out.plannedDate = r.plannedDate;
    if (r.estMinutes !== undefined) out.estMinutes = clampInt(r.estMinutes, 5, 480, 45);
    if (r.priority !== undefined) out.priority = normalizePriority(r.priority);
    if (r.status === 'todo' || r.status === 'done') out.status = r.status;
    if (typeof r.notes === 'string') out.notes = r.notes.trim().slice(0, 400);
    return out;
  }

  return out;
}

export function appendAppliedOpId(existingIds: string[], newId: string, maxKeep = 200): string[] {
  const filtered = existingIds.filter(id => id !== newId);
  filtered.push(newId);
  if (filtered.length > maxKeep) {
    return filtered.slice(filtered.length - maxKeep);
  }
  return filtered;
}

export function generateCloudSyncSecret(): string {
  return randomBytes(24).toString('base64url');
}
