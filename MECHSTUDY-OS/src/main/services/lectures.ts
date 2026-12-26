import { existsSync, statSync } from 'node:fs';
import { basename, extname } from 'node:path';
import { all, get, getDb, run, tx } from '../db';
import { assertValidVideoPath } from './lecturesHelpers';
import { backfillMissingLectureOrdersInDb, reorderLectureInUnitInDb } from './lecturesOrdering';
import { autoCompleteTasksForWatchedLecture } from './study';
import type { CreateLectureInput, LectureRow } from '../../shared/types';

export function listLectures(filter?: {
  mode?: 'RTU' | 'GATE';
  semester?: number | null;
  subjectId?: number | null;
  unitId?: number | null;
}): LectureRow[] {
  try {
    backfillMissingLectureOrdersInDb(getDb());
  } catch {
    // non-fatal if partial test DB lacks full topics tables
  }

  const where: string[] = [
    "(s.code IS NULL OR s.code NOT IN ('3ME1-02', '4ME1-02'))",
    "(s.name IS NULL OR s.name NOT LIKE '%Technical Communication%')",
  ];
  const params: unknown[] = [];

  if (filter?.mode) {
    where.push('l.mode = ?');
    params.push(filter.mode);
  }
  if (filter?.semester !== undefined && filter.semester !== null && filter.semester > 0) {
    where.push('l.semester = ?');
    params.push(Number(filter.semester));
  }
  if (filter?.subjectId !== undefined && filter.subjectId !== null && filter.subjectId > 0) {
    where.push('l.subject_id = ?');
    params.push(Number(filter.subjectId));
  }
  if (filter?.unitId !== undefined && filter.unitId !== null && filter.unitId > 0) {
    where.push('l.unit_id = ?');
    params.push(Number(filter.unitId));
  }

  const rows = all<any>(
    `SELECT l.*,
            s.name AS subject_name,
            s.code AS subject_code,
            u.number AS unit_number,
            u.title AS unit_title
     FROM lectures l
     LEFT JOIN subjects s ON s.id = l.subject_id
     LEFT JOIN units u ON u.id = l.unit_id
     WHERE ${where.join(' AND ')}
     ORDER BY COALESCE(l.semester, 0) ASC,
              COALESCE(s.sort_order, 999) ASC,
              COALESCE(u.number, 999) ASC,
              CASE WHEN COALESCE(l.lesson_order, 0) > 0 THEN l.lesson_order ELSE 999999 END ASC,
              l.id ASC`,
    ...params,
  );

  return rows.map(r => ({
    ...r,
    lesson_order: Number(r.lesson_order || 0),
    file_exists: existsSync(r.file_path),
  }));
}

export function getLectureById(id: number): LectureRow | undefined {
  if (!Number.isSafeInteger(id) || id <= 0) return undefined;
  const row = get<any>(
    `SELECT l.*,
            s.name AS subject_name,
            s.code AS subject_code,
            u.number AS unit_number,
            u.title AS unit_title
     FROM lectures l
     LEFT JOIN subjects s ON s.id = l.subject_id
     LEFT JOIN units u ON u.id = l.unit_id
     WHERE l.id = ?`,
    id,
  );
  if (!row) return undefined;
  return { ...row, file_exists: existsSync(row.file_path) };
}

function defaultTitleFromPath(filePath: string): string {
  const name = basename(filePath, extname(filePath));
  return name.replace(/[_-]+/g, ' ').trim() || 'Untitled Lecture';
}

function validateSubjectAllowed(subjectId: number | null | undefined): number | null {
  if (!subjectId || !Number.isFinite(Number(subjectId))) return null;
  const sid = Number(subjectId);
  const sub = get<{ id: number; code: string | null; name: string }>(
    'SELECT id, code, name FROM subjects WHERE id = ?',
    sid,
  );
  if (!sub) return null;
  if (
    sub.code === '3ME1-02' ||
    sub.code === '4ME1-02' ||
    /technical\s+communication/i.test(sub.name)
  ) {
    throw new Error('Technical Communication is excluded from MECHSTUDY OS.');
  }
  return sub.id;
}

export function addLectures(items: CreateLectureInput[]): LectureRow[] {
  if (!Array.isArray(items) || items.length === 0) {
    throw new Error('Select at least one video file.');
  }

  const insertedIds: number[] = [];

  tx(() => {
    for (const item of items) {
      const safePath = assertValidVideoPath(item.filePath, 'lecture video');
      if (!existsSync(safePath) || !statSync(safePath).isFile()) {
        throw new Error(`Video file does not exist on disk: ${basename(safePath)}`);
      }

      const mode: 'RTU' | 'GATE' = item.mode === 'GATE' ? 'GATE' : 'RTU';
      const subjectId = validateSubjectAllowed(item.subjectId);
      const unitId = item.unitId && Number.isFinite(Number(item.unitId)) ? Number(item.unitId) : null;
      const semester =
        mode === 'RTU' && item.semester !== undefined && item.semester !== null && Number(item.semester) > 0
          ? Number(item.semester)
          : null;
      const chapterName = (item.chapterName || 'General').trim().slice(0, 120) || 'General';
      const title =
        items.length === 1 && item.title?.trim()
          ? item.title.trim().slice(0, 200)
          : defaultTitleFromPath(safePath).slice(0, 200);
      const topicSummary = item.topicSummary?.trim()
        ? item.topicSummary.trim().slice(0, 1500)
        : null;
      const explicitOrder =
        item.lessonOrder != null && Number.isFinite(Number(item.lessonOrder)) && Number(item.lessonOrder) > 0
          ? Math.round(Number(item.lessonOrder))
          : 0;

      const existing = get<{ id: number }>(
        'SELECT id FROM lectures WHERE LOWER(file_path) = LOWER(?)',
        safePath,
      );
      if (existing) {
        run(
          `UPDATE lectures
           SET mode = ?, semester = ?, subject_id = ?, unit_id = ?, chapter_name = ?, title = ?,
               topic_summary = COALESCE(?, topic_summary),
               lesson_order = CASE WHEN ? > 0 THEN ? ELSE lesson_order END
           WHERE id = ?`,
          mode,
          semester,
          subjectId,
          unitId,
          chapterName,
          title,
          topicSummary,
          explicitOrder,
          explicitOrder,
          existing.id,
        );
        insertedIds.push(existing.id);
      } else {
        const res = run(
          `INSERT INTO lectures (mode, semester, subject_id, unit_id, chapter_name, title, topic_summary, lesson_order, file_path)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          mode,
          semester,
          subjectId,
          unitId,
          chapterName,
          title,
          topicSummary,
          explicitOrder,
          safePath,
        );
        insertedIds.push(Number(res.lastInsertRowid));
      }
    }
  });

  try {
    backfillMissingLectureOrdersInDb(getDb());
  } catch {
    // non-fatal
  }

  return insertedIds
    .map(id => getLectureById(id))
    .filter((r): r is LectureRow => Boolean(r));
}

export function updateLectureProgress(
  id: number,
  patch: { lastPositionSec?: number; durationSec?: number; isWatched?: boolean },
): LectureRow | undefined {
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw new Error('Invalid lecture id.');
  }

  const sets: string[] = [];
  const params: unknown[] = [];

  if (patch.lastPositionSec !== undefined) {
    const pos = Math.max(0, Math.round(Number(patch.lastPositionSec) || 0));
    sets.push('last_position_sec = ?');
    params.push(pos);
  }
  if (patch.durationSec !== undefined) {
    const dur = Math.max(0, Math.round(Number(patch.durationSec) || 0));
    sets.push('duration_sec = ?');
    params.push(dur);
  }
  if (patch.isWatched !== undefined) {
    sets.push('is_watched = ?');
    params.push(patch.isWatched ? 1 : 0);
  }

  if (sets.length > 0) {
    run(`UPDATE lectures SET ${sets.join(', ')} WHERE id = ?`, ...params, id);
  }

  const updated = getLectureById(id);
  if (patch.isWatched === true && updated) {
    try {
      autoCompleteTasksForWatchedLecture(updated);
    } catch {
      // ignore closed-loop update errors in isolated DB unit tests
    }
  }
  return updated;
}

export function updateLectureMeta(
  id: number,
  patch: {
    title?: string;
    chapterName?: string;
    subjectId?: number | null;
    unitId?: number | null;
    semester?: number | null;
    lessonOrder?: number;
  },
): LectureRow | undefined {
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw new Error('Invalid lecture id.');
  }

  const sets: string[] = [];
  const params: unknown[] = [];

  if (patch.title !== undefined && patch.title.trim()) {
    sets.push('title = ?');
    params.push(patch.title.trim().slice(0, 200));
  }
  if (patch.chapterName !== undefined) {
    sets.push('chapter_name = ?');
    params.push((patch.chapterName.trim() || 'General').slice(0, 120));
  }
  if (patch.subjectId !== undefined) {
    sets.push('subject_id = ?');
    params.push(validateSubjectAllowed(patch.subjectId));
  }
  if (patch.unitId !== undefined) {
    sets.push('unit_id = ?');
    params.push(patch.unitId ? Number(patch.unitId) : null);
  }
  if (patch.semester !== undefined) {
    sets.push('semester = ?');
    params.push(patch.semester ? Number(patch.semester) : null);
  }
  if (patch.lessonOrder !== undefined && Number.isFinite(Number(patch.lessonOrder))) {
    sets.push('lesson_order = ?');
    params.push(Math.max(0, Math.round(Number(patch.lessonOrder))));
  }

  if (sets.length > 0) {
    run(`UPDATE lectures SET ${sets.join(', ')} WHERE id = ?`, ...params, id);
  }

  return getLectureById(id);
}

/** Swap a lecture cleanly one position up/down within its unit and return updated sorted unit lectures. */
export function reorderLecture(lectureId: number, direction: 'up' | 'down'): LectureRow[] {
  if (!Number.isSafeInteger(lectureId) || lectureId <= 0) {
    throw new Error('Invalid lecture id.');
  }
  const cur = getLectureById(lectureId);
  if (!cur) return [];
  reorderLectureInUnitInDb(getDb(), lectureId, direction === 'down' ? 'down' : 'up');
  return listLectures({
    mode: cur.mode,
    subjectId: cur.subject_id,
    unitId: cur.unit_id,
  });
}

/** Removes lecture metadata from SQLite only. Original video file on disk is NEVER touched. */
export function deleteLecture(id: number): boolean {
  if (!Number.isSafeInteger(id) || id <= 0) return false;
  const res = run('DELETE FROM lectures WHERE id = ?', id);
  return res.changes > 0;
}
