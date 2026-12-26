import type { DatabaseSync } from 'node:sqlite';
import type { SimilarVariationRecord, VerifyVariationAnswerResult } from '../../shared/types';

function defaultNumericEval(raw: string): number | null {
  const cleaned = String(raw || '').trim().replace(/,/g, '');
  if (!cleaned) return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

export function mapVariationRow(row: any): SimilarVariationRecord {
  let options: string[] = [];
  if (row.options_json) {
    try {
      const parsed = JSON.parse(String(row.options_json));
      if (Array.isArray(parsed)) options = parsed.map(String);
    } catch {
      options = [];
    }
  }
  return {
    id: Number(row.id),
    exam_type: row.exam_type === 'GATE' ? 'GATE' : 'RTU',
    subject_id: row.subject_id != null ? Number(row.subject_id) : null,
    subject_name: String(row.subject_name || ''),
    topic_id: row.topic_id != null ? Number(row.topic_id) : null,
    source_kind: String(row.source_kind || 'mistake'),
    source_ref_id: row.source_ref_id != null ? Number(row.source_ref_id) : null,
    original_question: String(row.original_question || ''),
    question_text: String(row.question_text || ''),
    question_type: String(row.question_type || 'numerical'),
    options,
    answer_key: String(row.answer_key || ''),
    nat_range_start: row.nat_range_start != null ? Number(row.nat_range_start) : null,
    nat_range_end: row.nat_range_end != null ? Number(row.nat_range_end) : null,
    unit: row.unit ?? null,
    hint_text: row.hint_text ?? null,
    solution_text: String(row.solution_text || ''),
    user_answer: row.user_answer ?? null,
    is_correct: row.is_correct != null ? Number(row.is_correct) : null,
    attempted_at: row.attempted_at ?? null,
    created_at: String(row.created_at || ''),
  };
}

export function insertPracticeVariationInDb(
  db: DatabaseSync,
  input: {
    examType: 'RTU' | 'GATE';
    subjectId?: number | null;
    subjectName: string;
    topicId?: number | null;
    sourceKind: string;
    sourceRefId?: number | null;
    originalQuestion: string;
    questionText: string;
    questionType?: string;
    options?: string[];
    answerKey: string;
    natRangeStart?: number | null;
    natRangeEnd?: number | null;
    unit?: string | null;
    hintText?: string | null;
    solutionText: string;
  },
): SimilarVariationRecord {
  const optionsJson = Array.isArray(input.options) && input.options.length > 0
    ? JSON.stringify(input.options)
    : null;

  const info = db.prepare(
    `INSERT INTO practice_variations (
       exam_type, subject_id, subject_name, topic_id, source_kind, source_ref_id,
       original_question, question_text, question_type, options_json, answer_key,
       nat_range_start, nat_range_end, unit, hint_text, solution_text, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))`,
  ).run(
    input.examType,
    input.subjectId ?? null,
    input.subjectName,
    input.topicId ?? null,
    input.sourceKind,
    input.sourceRefId ?? null,
    input.originalQuestion,
    input.questionText,
    input.questionType || (optionsJson ? 'MCQ' : 'numerical'),
    optionsJson,
    input.answerKey,
    input.natRangeStart ?? null,
    input.natRangeEnd ?? null,
    input.unit ?? null,
    input.hintText ?? null,
    input.solutionText,
  );

  const row = db.prepare('SELECT * FROM practice_variations WHERE id = ?').get(Number(info.lastInsertRowid));
  return mapVariationRow(row);
}

/**
 * Evaluate a student's answer on a Similar Numerical variation, persist the attempt in
 * `practice_variations`, and automatically update `review_schedule` for spaced repetition.
 */
export function verifyVariationAnswerInDb(
  db: DatabaseSync,
  variationId: number,
  studentAnswer: string,
  evalNumber: (expr: string) => number | null = defaultNumericEval,
): Omit<VerifyVariationAnswerResult, 'xpAwarded'> {
  const row = db.prepare('SELECT * FROM practice_variations WHERE id = ?').get(Number(variationId)) as any;
  if (!row) {
    throw new Error(`Variation #${variationId} not found.`);
  }

  const record = mapVariationRow(row);
  const rawStudent = String(studentAnswer || '').trim();
  if (!rawStudent) {
    throw new Error('Please enter an answer before verifying.');
  }

  let isCorrect = false;
  if (record.options.length > 0 && record.question_type.toUpperCase() === 'MCQ') {
    isCorrect = rawStudent.toUpperCase() === record.answer_key.trim().toUpperCase();
  } else {
    const stuVal = evalNumber(rawStudent);
    const keyVal = evalNumber(record.answer_key);
    if (stuVal !== null && record.nat_range_start != null && record.nat_range_end != null) {
      isCorrect = stuVal >= record.nat_range_start && stuVal <= record.nat_range_end;
    } else if (stuVal !== null && keyVal !== null) {
      const tol = Math.max(0.02, Math.abs(keyVal) * 0.02);
      isCorrect = Math.abs(stuVal - keyVal) <= tol;
    } else {
      isCorrect = rawStudent.toLowerCase() === record.answer_key.trim().toLowerCase();
    }
  }

  db.prepare(
    `UPDATE practice_variations
     SET user_answer = ?, is_correct = ?, attempted_at = datetime('now')
     WHERE id = ?`,
  ).run(rawStudent, isCorrect ? 1 : 0, Number(variationId));

  let reviewUpdated = false;
  let targetTopicId = record.topic_id;

  if (!targetTopicId && record.subject_id) {
    const fallbackTopic = db.prepare(
      `SELECT t.id
       FROM topics t
       JOIN units u ON u.id = t.unit_id
       WHERE u.subject_id = ?
       ORDER BY u.number ASC, t.id ASC
       LIMIT 1`,
    ).get(record.subject_id) as { id: number } | undefined;
    if (fallbackTopic) targetTopicId = Number(fallbackTopic.id);
  }

  if (targetTopicId) {
    const existing = db.prepare('SELECT interval_days, review_count FROM review_schedule WHERE topic_id = ?').get(targetTopicId) as any;
    const prevInterval = Number(existing?.interval_days || 1);
    const nextInterval = isCorrect ? Math.min(30, Math.max(3, prevInterval * 2)) : 1;
    const nextCount = Number(existing?.review_count || 0) + 1;
    const outcome = isCorrect ? 'easy' : 'difficult';

    db.prepare(
      `INSERT INTO review_schedule (
         topic_id, first_studied_at, last_reviewed_at, confidence, review_count,
         last_outcome, interval_days, next_review_at
       ) VALUES (?, datetime('now'), datetime('now'), ?, 1, ?, ?, datetime('now', '+' || ? || ' days'))
       ON CONFLICT(topic_id) DO UPDATE SET
         last_reviewed_at = datetime('now'),
         review_count = ?,
         last_outcome = ?,
         interval_days = ?,
         next_review_at = datetime('now', '+' || ? || ' days')`,
    ).run(
      targetTopicId,
      isCorrect ? 5 : 2,
      outcome,
      nextInterval,
      nextInterval,
      nextCount,
      outcome,
      nextInterval,
      nextInterval,
    );
    reviewUpdated = true;
  }

  const updatedRow = db.prepare('SELECT * FROM practice_variations WHERE id = ?').get(Number(variationId));
  return {
    variation: mapVariationRow(updatedRow),
    isCorrect,
    reviewUpdated,
    feedback: isCorrect
      ? `Correct! Expected ${record.answer_key}${record.unit ? ` ${record.unit}` : ''}. Spaced-repetition schedule updated.`
      : `Not quite (you entered "${rawStudent}", expected ${record.answer_key}${record.unit ? ` ${record.unit}` : ''}). Review the SI solution below and retry.`,
  };
}
