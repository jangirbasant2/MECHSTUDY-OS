import type { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import type { NlmAccountRecord, NlmAccountStatus } from '../../shared/types';

/** Return true once the stored `retryAfter` timestamp has elapsed. */
export function isRetryDue(retryAfterIso: string | null | undefined, now = new Date()): boolean {
  if (!retryAfterIso || !String(retryAfterIso).trim()) return false;
  const raw = String(retryAfterIso).trim();
  const parsed = Date.parse(
    /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(raw)
      ? `${raw.replace(' ', 'T')}Z`
      : raw,
  );
  if (Number.isNaN(parsed)) return false;
  return parsed <= now.getTime();
}

/** Pick the next available loopback CDP port not already assigned to another NotebookLM account. */
export function pickNextAccountCdpPort(existingPorts: ReadonlyArray<number>, basePort = 9222): number {
  const used = new Set(existingPorts.map(p => Number(p)).filter(p => Number.isInteger(p) && p > 0));
  let candidate = Math.max(1024, Math.round(basePort));
  while (used.has(candidate)) {
    candidate++;
  }
  return candidate;
}

function mapAccountRow(row: any): NlmAccountRecord {
  return {
    id: Number(row.id),
    label: String(row.label),
    profile_dir: String(row.profile_dir),
    cdp_port: Number(row.cdp_port),
    status: (row.status || 'signed_out') as NlmAccountStatus,
    retry_after_ts: row.retry_after_ts ?? null,
    last_error: row.last_error ?? null,
    is_primary: Boolean(row.is_primary),
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  };
}

/**
 * Seed primary `Account 1` (preserving existing `nlm-chrome-profile` so user never has to re-login)
 * and migrate any pre-v24 `video_gen_jobs.notebook_url` entries into `nlm_account_notebooks`.
 */
export function ensurePrimaryAccountInDb(
  db: DatabaseSync,
  primaryProfileDir: string,
  primaryHasCookies: boolean,
): NlmAccountRecord {
  let primary = db
    .prepare('SELECT * FROM nlm_accounts WHERE is_primary = 1 ORDER BY id ASC LIMIT 1')
    .get() as any;

  if (!primary) {
    const initialStatus: NlmAccountStatus = primaryHasCookies ? 'ready' : 'signed_out';
    const existingByDir = db
      .prepare('SELECT * FROM nlm_accounts WHERE LOWER(profile_dir) = LOWER(?) LIMIT 1')
      .get(primaryProfileDir) as any;

    if (existingByDir) {
      db.prepare(
        `UPDATE nlm_accounts
         SET is_primary = 1,
             status = CASE WHEN status = 'signed_out' AND ? = 1 THEN 'ready' ELSE status END,
             updated_at = datetime('now')
         WHERE id = ?`,
      ).run(primaryHasCookies ? 1 : 0, existingByDir.id);
      primary = db.prepare('SELECT * FROM nlm_accounts WHERE id = ?').get(existingByDir.id);
    } else {
      const ins = db
        .prepare(
          `INSERT INTO nlm_accounts (label, profile_dir, cdp_port, status, is_primary)
           VALUES (?, ?, ?, ?, 1)`,
        )
        .run('Account 1 (Primary)', primaryProfileDir, 9222, initialStatus);
      primary = db.prepare('SELECT * FROM nlm_accounts WHERE id = ?').get(Number(ins.lastInsertRowid));
    }
  } else if (primary.status === 'signed_out' && primaryHasCookies) {
    db.prepare(
      `UPDATE nlm_accounts SET status = 'ready', updated_at = datetime('now') WHERE id = ?`,
    ).run(primary.id);
    primary = db.prepare('SELECT * FROM nlm_accounts WHERE id = ?').get(primary.id);
  }

  // Migrate legacy single-account job notebook URLs once so Account 1 keeps its active notebooks
  const legacyJobs = db
    .prepare(
      `SELECT DISTINCT notebook_name, notebook_url
       FROM video_gen_jobs
       WHERE notebook_url IS NOT NULL AND notebook_url != ''`,
    )
    .all() as Array<{ notebook_name: string; notebook_url: string }>;

  const seedNbStmt = db.prepare(
    `INSERT OR IGNORE INTO nlm_account_notebooks (account_id, notebook_name, notebook_url)
     VALUES (?, ?, ?)`,
  );
  for (const job of legacyJobs) {
    seedNbStmt.run(Number(primary.id), job.notebook_name, job.notebook_url);
  }

  return mapAccountRow(primary);
}

/** Heal expired rate-limit cooldowns on accounts and return full account roster ordered primary-first. */
export function listAccountsInDb(
  db: DatabaseSync,
  now = new Date(),
  activeAccountIds: ReadonlySet<number> = new Set(),
): NlmAccountRecord[] {
  const rows = db.prepare('SELECT * FROM nlm_accounts ORDER BY is_primary DESC, id ASC').all() as any[];

  for (const r of rows) {
    const id = Number(r.id);
    if (r.status === 'rate_limited' && isRetryDue(r.retry_after_ts, now)) {
      db.prepare(
        `UPDATE nlm_accounts SET status = 'ready', retry_after_ts = NULL, last_error = NULL, updated_at = datetime('now') WHERE id = ?`,
      ).run(id);
      r.status = 'ready';
      r.retry_after_ts = null;
      r.last_error = null;
    } else if (r.status === 'busy' && !activeAccountIds.has(id)) {
      db.prepare(
        `UPDATE nlm_accounts SET status = 'ready', updated_at = datetime('now') WHERE id = ?`,
      ).run(id);
      r.status = 'ready';
    }
  }

  return rows.map(mapAccountRow);
}

/** Create a secondary Google account profile directory + unique loopback CDP port cleanly in SQLite. */
export function createAccountInDb(
  db: DatabaseSync,
  userDataDir: string,
  customLabel?: string,
): NlmAccountRecord {
  const existing = db
    .prepare('SELECT id, cdp_port, profile_dir FROM nlm_accounts ORDER BY id ASC')
    .all() as Array<{ id: number; cdp_port: number; profile_dir: string }>;

  const nextPort = pickNextAccountCdpPort(existing.map(a => Number(a.cdp_port)), 9222);
  let idx = existing.length + 1;
  const usedDirs = new Set(existing.map(a => a.profile_dir.toLowerCase()));
  let profileDir = join(userDataDir, `nlm-chrome-profile-${idx}`);
  while (usedDirs.has(profileDir.toLowerCase())) {
    idx++;
    profileDir = join(userDataDir, `nlm-chrome-profile-${idx}`);
  }

  const label = customLabel?.trim()
    ? customLabel.trim().slice(0, 60)
    : `Account ${idx}`;

  const ins = db
    .prepare(
      `INSERT INTO nlm_accounts (label, profile_dir, cdp_port, status, is_primary)
       VALUES (?, ?, ?, 'signed_out', 0)`,
    )
    .run(label, profileDir, nextPort);

  const created = db
    .prepare('SELECT * FROM nlm_accounts WHERE id = ?')
    .get(Number(ins.lastInsertRowid));
  return mapAccountRow(created);
}

export function getAccountNotebookUrlInDb(
  db: DatabaseSync,
  accountId: number,
  notebookName: string,
): string | null {
  const row = db
    .prepare('SELECT notebook_url FROM nlm_account_notebooks WHERE account_id = ? AND notebook_name = ? LIMIT 1')
    .get(Number(accountId), notebookName) as { notebook_url: string } | undefined;
  return row?.notebook_url ?? null;
}

export function saveAccountNotebookUrlInDb(
  db: DatabaseSync,
  accountId: number,
  notebookName: string,
  notebookUrl: string,
): void {
  if (!notebookUrl) return;
  db.prepare(
    `INSERT INTO nlm_account_notebooks (account_id, notebook_name, notebook_url)
     VALUES (?, ?, ?)
     ON CONFLICT(account_id, notebook_name) DO UPDATE SET
       notebook_url = excluded.notebook_url,
       updated_at = datetime('now')`,
  ).run(Number(accountId), notebookName, notebookUrl);
}

/**
 * Atomically claim the next `pending` video item in SQLite so two parallel account workers
 * never pick up the same topic. Returns null when no `pending` items remain for `jobId`.
 */
export function claimNextPendingItemInDb(db: DatabaseSync, jobId: number, accountId: number): any | null {
  let claimed: any | null = null;
  db.exec('BEGIN IMMEDIATE');
  try {
    const candidate = db
      .prepare(
        `SELECT * FROM video_gen_items
         WHERE job_id = ? AND status = 'pending'
         ORDER BY COALESCE(unit_number, 999) ASC,
                  CASE WHEN lesson_order > 0 THEN lesson_order ELSE sort_order END ASC,
                  sort_order ASC,
                  id ASC
         LIMIT 1`,
      )
      .get(Number(jobId)) as any;

    if (candidate) {
      const upd = db
        .prepare(
          `UPDATE video_gen_items
           SET status = 'generating',
               claimed_by_account_id = ?,
               attempts = attempts + 1,
               error_message = NULL,
               updated_at = datetime('now')
           WHERE id = ? AND status = 'pending'`,
        )
        .run(Number(accountId), Number(candidate.id));

      if (upd.changes === 1) {
        claimed = db.prepare('SELECT * FROM video_gen_items WHERE id = ?').get(Number(candidate.id));
      }
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return claimed;
}

/**
 * Mark an account `rate_limited` with its parsed reset timestamp and release its active `generating` item
 * cleanly back to `pending` (unless it already reached `ready_to_download`) so another ready account picks it up.
 */
export function markAccountRateLimitedAndReleaseItemInDb(
  db: DatabaseSync,
  opts: {
    accountId: number;
    retryAfterIso: string;
    errorMessage: string;
    itemId?: number | null;
  },
): { releasedToPending: boolean } {
  let releasedToPending = false;
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare(
      `UPDATE nlm_accounts
       SET status = 'rate_limited',
           retry_after_ts = ?,
           last_error = ?,
           updated_at = datetime('now')
       WHERE id = ?`,
    ).run(opts.retryAfterIso, opts.errorMessage, Number(opts.accountId));

    if (opts.itemId) {
      const row = db
        .prepare('SELECT status FROM video_gen_items WHERE id = ?')
        .get(Number(opts.itemId)) as { status: string } | undefined;
      if (row && row.status !== 'ready_to_download' && row.status !== 'completed') {
        db.prepare(
          `UPDATE video_gen_items
           SET status = 'pending',
               claimed_by_account_id = NULL,
               error_message = ?,
               updated_at = datetime('now')
           WHERE id = ?`,
        ).run(opts.errorMessage, Number(opts.itemId));
        releasedToPending = true;
      }
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return { releasedToPending };
}

/** Reset an interrupted or aborted item cleanly back to `pending` if not already downloaded or `ready_to_download`. */
export function releaseClaimedItemIfNotReadyInDb(
  db: DatabaseSync,
  itemId: number,
  errorMessage: string | null = null,
): void {
  const row = db
    .prepare('SELECT status FROM video_gen_items WHERE id = ?')
    .get(Number(itemId)) as { status: string } | undefined;
  if (!row || row.status === 'ready_to_download' || row.status === 'completed') return;

  db.prepare(
    `UPDATE video_gen_items
     SET status = 'pending',
         claimed_by_account_id = NULL,
         error_message = ?,
         updated_at = datetime('now')
     WHERE id = ?`,
  ).run(errorMessage, Number(itemId));
}

/** Pick the earliest upcoming `retry_after_ts` across all currently `rate_limited` accounts. */
export function getEarliestAccountRetryAfterInDb(db: DatabaseSync): string | null {
  const rows = db
    .prepare(`SELECT retry_after_ts FROM nlm_accounts WHERE status = 'rate_limited' AND retry_after_ts IS NOT NULL`)
    .all() as Array<{ retry_after_ts: string }>;

  let bestIso: string | null = null;
  let bestMs = Number.POSITIVE_INFINITY;
  for (const r of rows) {
    const ms = Date.parse(r.retry_after_ts);
    if (!Number.isNaN(ms) && ms < bestMs) {
      bestMs = ms;
      bestIso = r.retry_after_ts;
    }
  }
  return bestIso;
}
