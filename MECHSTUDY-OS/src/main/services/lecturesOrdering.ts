import type { DatabaseSync } from 'node:sqlite';

function normText(s: string): string {
  return String(s || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function significantTokens(s: string): string[] {
  const STOP = new Set([
    'and', 'for', 'the', 'with', 'from', 'into', 'unit', 'part', 'introduction',
    'basics', 'properties', 'analysis', 'method', 'methods', 'problems', 'examples',
  ]);
  return normText(s)
    .split(' ')
    .filter(w => w.length >= 3 && !STOP.has(w));
}

/**
 * Extract numeric sequence hints from filenames/titles such as:
 * `1.2 ...` -> 2, `Unit1_03_...` -> 3, `Lesson 4` -> 4, `#2` -> 2, leading `01_` -> 1.
 */
export function extractFilenameSequenceHint(titleOrPath: string): number {
  const s = String(titleOrPath || '');
  const unitAndSeq = s.match(/\b(?:unit|u)[_-]?\d+[_.-](\d{1,3})\b/i);
  if (unitAndSeq) return Number(unitAndSeq[1]);

  const dotted = s.match(/\b\d+\.(\d{1,3})\b/);
  if (dotted) return Number(dotted[1]);

  const explicit = s.match(/(?:\b(?:lesson|lecture|part|step|video)\s*#?\s*|#)(\d{1,3})\b/i);
  if (explicit) return Number(explicit[1]);

  const leading = s.match(/^\s*0*(\d{1,3})[\s._:-]/);
  if (leading) return Number(leading[1]);

  return 9999;
}

/**
 * Score a lecture against ordered unit syllabus topics (`0..N-1`) so basics/definitions
 * appear first (`01`) and applications/advanced topics appear later (`N`).
 */
export function scoreLectureAgainstOrderedTopics(
  lecture: { id: number; title: string; topic_summary?: string | null; file_path?: string },
  orderedTopicTitles: ReadonlyArray<string>,
): { topicIndex: number; sequenceHint: number } {
  const titleText = normText(lecture.title);
  const summaryText = normText(lecture.topic_summary || '');
  const titleTokens = new Set(significantTokens(lecture.title));
  const fullTokens = new Set(significantTokens(`${lecture.title} ${lecture.topic_summary || ''}`));

  let bestIdx = 9999;
  let bestStrength = 0;

  orderedTopicTitles.forEach((topicTitle, idx) => {
    const tNorm = normText(topicTitle);
    const tTokens = significantTokens(topicTitle);
    if (!tNorm) return;

    // Exact phrase match inside title carries highest strength
    if (titleText.includes(tNorm) || (titleText.length >= 6 && tNorm.includes(titleText))) {
      const strength = 100 - idx * 0.01;
      if (bestIdx === 9999 || idx < bestIdx || strength > bestStrength + 10) {
        bestIdx = idx;
        bestStrength = strength;
      }
      return;
    }

    // Token overlap against title first, then topic_summary
    if (tTokens.length > 0) {
      let titleHits = 0;
      for (const tok of tTokens) {
        if (titleTokens.has(tok)) titleHits++;
      }
      const titleRatio = titleHits / tTokens.length;
      if (titleHits >= 2 || (tTokens.length === 1 && titleHits === 1) || titleRatio >= 0.5) {
        const strength = 60 + titleRatio * 20;
        if (idx < bestIdx && strength >= bestStrength - 20) {
          bestIdx = idx;
          bestStrength = strength;
        }
        return;
      }

      if (summaryText) {
        if (summaryText.includes(tNorm)) {
          if (idx < bestIdx) {
            bestIdx = idx;
            bestStrength = Math.max(bestStrength, 50);
          }
          return;
        }
        let sumHits = 0;
        for (const tok of tTokens) {
          if (fullTokens.has(tok)) sumHits++;
        }
        const sumRatio = sumHits / tTokens.length;
        if (sumHits >= 2 || (tTokens.length === 1 && sumHits === 1) || sumRatio >= 0.6) {
          if (idx < bestIdx && bestStrength < 80) {
            bestIdx = idx;
            bestStrength = 40 + sumRatio * 10;
          }
        }
      }
    }
  });

  const sequenceHint = extractFilenameSequenceHint(lecture.title) !== 9999
    ? extractFilenameSequenceHint(lecture.title)
    : extractFilenameSequenceHint(lecture.file_path || '');

  return { topicIndex: bestIdx, sequenceHint };
}

/**
 * Determine pedagogical order (`1..N`) for a group of lectures inside the same unit
 * given ordered syllabus topic titles.
 */
export function rankUnitLecturesPedagogically<
  T extends { id: number; title: string; topic_summary?: string | null; file_path?: string; lesson_order?: number | null },
>(unitLectures: ReadonlyArray<T>, orderedTopicTitles: ReadonlyArray<string>): T[] {
  const scored = unitLectures.map(lec => ({
    lec,
    score: scoreLectureAgainstOrderedTopics(lec, orderedTopicTitles),
  }));

  scored.sort((a, b) => {
    const ao = Number(a.lec.lesson_order || 0);
    const bo = Number(b.lec.lesson_order || 0);
    if (ao > 0 && bo > 0 && ao !== bo) return ao - bo;

    if (a.score.topicIndex !== b.score.topicIndex) {
      return a.score.topicIndex - b.score.topicIndex;
    }
    if (a.score.sequenceHint !== b.score.sequenceHint) {
      return a.score.sequenceHint - b.score.sequenceHint;
    }
    return a.lec.id - b.lec.id;
  });

  return scored.map(s => s.lec);
}

/**
 * Idempotently backfill `lesson_order` on existing lectures whose `lesson_order <= 0`
 * (using ordered syllabus topics per unit + filename numbering hints).
 */
export function backfillMissingLectureOrdersInDb(db: DatabaseSync): number {
  const zeroRows = db
    .prepare('SELECT id, mode, subject_id, unit_id FROM lectures WHERE lesson_order IS NULL OR lesson_order <= 0')
    .all() as Array<{ id: number; mode: string; subject_id: number | null; unit_id: number | null }>;

  if (zeroRows.length === 0) return 0;

  const unitGroups = new Map<string, { mode: string; subjectId: number | null; unitId: number | null }>();
  for (const r of zeroRows) {
    const key = `${r.mode}::${r.subject_id ?? 'null'}::${r.unit_id ?? 'null'}`;
    if (!unitGroups.has(key)) {
      unitGroups.set(key, { mode: r.mode, subjectId: r.subject_id, unitId: r.unit_id });
    }
  }

  const getTopicsStmt = db.prepare(
    'SELECT title FROM topics WHERE unit_id = ? ORDER BY sort_order ASC, number ASC, id ASC',
  );
  const updateStmt = db.prepare('UPDATE lectures SET lesson_order = ? WHERE id = ?');
  let updatedCount = 0;

  db.exec('BEGIN IMMEDIATE');
  try {
    for (const grp of unitGroups.values()) {
      const groupRows = db
        .prepare(
          `SELECT id, title, topic_summary, file_path, lesson_order
           FROM lectures
           WHERE mode = ?
             AND COALESCE(subject_id, -1) = COALESCE(?, -1)
             AND COALESCE(unit_id, -1) = COALESCE(?, -1)
           ORDER BY id ASC`,
        )
        .all(grp.mode, grp.subjectId, grp.unitId) as Array<{
          id: number;
          title: string;
          topic_summary: string | null;
          file_path: string;
          lesson_order: number | null;
        }>;

      const orderedTopics = grp.unitId
        ? (getTopicsStmt.all(grp.unitId) as Array<{ title: string }>).map(t => String(t.title))
        : [];

      const ranked = rankUnitLecturesPedagogically(groupRows, orderedTopics);
      ranked.forEach((lec, idx) => {
        const nextOrder = idx + 1;
        if (Number(lec.lesson_order || 0) !== nextOrder) {
          updateStmt.run(nextOrder, lec.id);
          updatedCount++;
        }
      });
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  return updatedCount;
}

/** Swap a lecture one position `'up'` or `'down'` within its `(mode, subject_id, unit_id)` group and persist cleanly. */
export function reorderLectureInUnitInDb(
  db: DatabaseSync,
  lectureId: number,
  direction: 'up' | 'down',
): boolean {
  const target = db
    .prepare('SELECT id, mode, subject_id, unit_id FROM lectures WHERE id = ?')
    .get(Number(lectureId)) as { id: number; mode: string; subject_id: number | null; unit_id: number | null } | undefined;

  if (!target) return false;

  const siblings = db
    .prepare(
      `SELECT id, lesson_order
       FROM lectures
       WHERE mode = ?
         AND COALESCE(subject_id, -1) = COALESCE(?, -1)
         AND COALESCE(unit_id, -1) = COALESCE(?, -1)
       ORDER BY CASE WHEN lesson_order > 0 THEN lesson_order ELSE 999999 END ASC, id ASC`,
    )
    .all(target.mode, target.subject_id, target.unit_id) as Array<{ id: number; lesson_order: number | null }>;

  if (siblings.length < 2) return false;
  const idx = siblings.findIndex(s => Number(s.id) === Number(lectureId));
  if (idx < 0) return false;

  const swapIdx = direction === 'up' ? idx - 1 : idx + 1;
  if (swapIdx < 0 || swapIdx >= siblings.length) return false;

  db.exec('BEGIN IMMEDIATE');
  try {
    // Re-normalize sequential 1..N first so swapping adjacent positions is always exact
    const reordered = [...siblings];
    const tmp = reordered[idx];
    reordered[idx] = reordered[swapIdx];
    reordered[swapIdx] = tmp;

    const upd = db.prepare('UPDATE lectures SET lesson_order = ? WHERE id = ?');
    reordered.forEach((s, i) => upd.run(i + 1, Number(s.id)));
    db.exec('COMMIT');
    return true;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}
