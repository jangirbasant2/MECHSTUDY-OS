import { run } from '../../src/main/db';

export function updateVideoGenJobStatusForTest(jobId: number, status: string, retryAfter: string | null): void {
  run(
    `UPDATE video_gen_jobs SET status = ?, retry_after = ?, updated_at = datetime('now') WHERE id = ?`,
    status,
    retryAfter,
    jobId,
  );
}
