import { app } from 'electron';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { all, get, run } from '../db';
import type {
  CreateDiagramFlashcardRequest,
  FlashcardDeckMode,
  FlashcardItem,
  FlashcardSourceType,
  FlashcardSubjectSheet,
} from '../../shared/types';
import { awardXp } from './gamification';
import { decodeSafeImageDataUrl, resolveAssetWithinBaseDir } from './flashcardsHelpers';
import { generateSubjectFlashcardsWithGemini, getEffectiveApiKey } from './ai/gemini';

export function listFlashcards(filter?: {
  sourceType?: FlashcardSourceType | 'ALL';
  deckMode?: FlashcardDeckMode | 'ALL';
  dueOnly?: boolean;
  subjectName?: string;
  examType?: string;
  semester?: number;
  unitNumber?: number;
  limit?: number;
}): FlashcardItem[] {
  let sql = 'SELECT * FROM flashcards WHERE 1=1';
  const params: any[] = [];

  if (filter?.sourceType && filter.sourceType !== 'ALL') {
    sql += ' AND source_type = ?';
    params.push(filter.sourceType);
  }

  if (filter?.deckMode && filter.deckMode !== 'ALL') {
    if (filter.deckMode === 'QUESTION_REVISION') {
      sql += " AND (deck_mode = 'QUESTION_REVISION' OR source_type IN ('GATE_MISTAKE', 'WEAK_TOPIC', 'SUBJECT_QUESTION'))";
    } else {
      sql += " AND (deck_mode = 'CONCEPT_REVISION' OR (deck_mode IS NULL AND source_type NOT IN ('GATE_MISTAKE', 'WEAK_TOPIC', 'SUBJECT_QUESTION')))";
    }
  }

  if (filter?.dueOnly) {
    sql += ' AND next_review_date <= date("now")';
  }

  if (filter?.subjectName && filter.subjectName !== 'All Subjects') {
    sql += ' AND subject_name = ?';
    params.push(filter.subjectName);
  }

  if (filter?.examType && filter.examType !== 'ALL') {
    sql += ' AND (exam_type = ? OR exam_type IS NULL)';
    params.push(filter.examType);
  }

  if (filter?.semester !== undefined && filter.semester !== null && filter.semester > 0) {
    sql += ' AND semester = ?';
    params.push(filter.semester);
  }

  if (filter?.unitNumber !== undefined && filter.unitNumber !== null && filter.unitNumber > 0) {
    sql += ' AND unit_number = ?';
    params.push(filter.unitNumber);
  }

  sql += ' ORDER BY next_review_date ASC, id DESC';

  if (filter?.limit) {
    sql += ' LIMIT ?';
    params.push(filter.limit);
  }

  return all<FlashcardItem>(sql, ...params);
}

export function createFlashcard(card: {
  source_type: FlashcardSourceType;
  deck_mode?: FlashcardDeckMode;
  source_id?: string;
  title: string;
  front: string;
  back: string;
  subject_name?: string;
  topic_name?: string;
  exam_type?: string;
  semester?: number;
  unit_number?: number;
  diagram_path?: string | null;
  diagram_side?: 'front' | 'back';
}): FlashcardItem {
  const inferredDeckMode: FlashcardDeckMode =
    card.deck_mode ||
    (card.source_type === 'GATE_MISTAKE' ||
    card.source_type === 'WEAK_TOPIC' ||
    card.source_type === 'SUBJECT_QUESTION'
      ? 'QUESTION_REVISION'
      : 'CONCEPT_REVISION');

  const info = run(
    `INSERT INTO flashcards (
      source_type, deck_mode, source_id, title, front, back, subject_name, topic_name,
      exam_type, semester, unit_number, diagram_path, diagram_side,
      interval_days, ease_factor, repetitions, next_review_date, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 2.5, 0, date('now'), datetime('now'), datetime('now'))`,
    card.source_type,
    inferredDeckMode,
    card.source_id || null,
    card.title,
    card.front,
    card.back,
    card.subject_name || null,
    card.topic_name || null,
    card.exam_type || 'RTU',
    card.semester ?? null,
    card.unit_number ?? null,
    card.diagram_path ?? null,
    card.diagram_side === 'back' ? 'back' : 'front',
  );

  return get<FlashcardItem>('SELECT * FROM flashcards WHERE id = ?', info.lastInsertRowid)!;
}

/**
 * Save a cropped diagram image from PDF Reader into `userData/flashcard-diagrams/`
 * (never modifying source PDFs) and persist a diagram-backed flashcard served via
 * `mechstudy://flashcard-diagram/<filename>`.
 */
export async function createDiagramFlashcard(req: CreateDiagramFlashcardRequest): Promise<FlashcardItem> {
  const { buffer, ext } = decodeSafeImageDataUrl(req.imageDataUrl);
  const diagramsDir = join(app.getPath('userData'), 'flashcard-diagrams');
  await mkdir(diagramsDir, { recursive: true });

  const safeFilename = `diagram_${Date.now()}_${randomUUID().slice(0, 8)}${ext}`;
  const outFile = resolveAssetWithinBaseDir(diagramsDir, safeFilename);
  await writeFile(outFile, buffer);

  const protocolUrl = `mechstudy://flashcard-diagram/${safeFilename}`;
  return createFlashcard({
    source_type: 'HIGHLIGHT',
    deck_mode: req.deckMode || 'CONCEPT_REVISION',
    title: req.title.trim() || 'PDF Diagram Flashcard',
    front: req.front.trim() || 'Identify and explain the cropped diagram shown above.',
    back: req.back.trim() || 'Review the diagram annotations, governing equation, and boundary conditions.',
    subject_name: req.subjectName,
    topic_name: req.topicName,
    exam_type: req.examType || 'RTU',
    semester: req.semester,
    unit_number: req.unitNumber,
    diagram_path: protocolUrl,
    diagram_side: req.diagramSide === 'back' ? 'back' : 'front',
  });
}

export function updateFlashcard(
  id: number,
  patch: Partial<Pick<FlashcardItem, 'title' | 'front' | 'back' | 'subject_name' | 'topic_name'>>
): FlashcardItem {
  const existing = get<FlashcardItem>('SELECT * FROM flashcards WHERE id = ?', id);
  if (!existing) throw new Error(`Flashcard #${id} not found`);

  const title = patch.title ?? existing.title;
  const front = patch.front ?? existing.front;
  const back = patch.back ?? existing.back;
  const subject = patch.subject_name ?? existing.subject_name;
  const topic = patch.topic_name ?? existing.topic_name;

  run(
    `UPDATE flashcards SET title = ?, front = ?, back = ?, subject_name = ?, topic_name = ?, updated_at = datetime('now') WHERE id = ?`,
    title,
    front,
    back,
    subject,
    topic,
    id
  );

  return get<FlashcardItem>('SELECT * FROM flashcards WHERE id = ?', id)!;
}

export function deleteFlashcard(id: number): boolean {
  run('DELETE FROM flashcards WHERE id = ?', id);
  return true;
}

/**
 * SuperMemo SM-2 interval calculator.
 */
export function reviewFlashcard(
  id: number,
  rating: 'again' | 'hard' | 'good' | 'easy'
): FlashcardItem {
  const card = get<FlashcardItem>('SELECT * FROM flashcards WHERE id = ?', id);
  if (!card) throw new Error(`Flashcard #${id} not found`);

  let { interval_days, ease_factor, repetitions } = card;

  switch (rating) {
    case 'again':
      repetitions = 0;
      interval_days = 1;
      ease_factor = Math.max(1.3, ease_factor - 0.2);
      break;
    case 'hard':
      repetitions = Math.max(1, repetitions + 1);
      interval_days = Math.max(1, Math.round(interval_days * 1.2));
      ease_factor = Math.max(1.3, ease_factor - 0.15);
      break;
    case 'good':
      repetitions += 1;
      if (repetitions === 1) interval_days = 1;
      else if (repetitions === 2) interval_days = 6;
      else interval_days = Math.max(1, Math.round(interval_days * ease_factor));
      break;
    case 'easy':
      repetitions += 1;
      if (repetitions === 1) interval_days = 4;
      else interval_days = Math.max(1, Math.round(interval_days * ease_factor * 1.3));
      ease_factor += 0.15;
      break;
  }

  run(
    `UPDATE flashcards
     SET interval_days = ?, ease_factor = ?, repetitions = ?,
         next_review_date = date('now', '+' || ? || ' days'),
         last_reviewed_at = datetime('now'),
         updated_at = datetime('now')
     WHERE id = ?`,
    interval_days,
    ease_factor,
    repetitions,
    interval_days,
    id
  );

  return get<FlashcardItem>('SELECT * FROM flashcards WHERE id = ?', id)!;
}

/**
 * List saved Subject Flashcard Sheets (Concept Revision + Question Revision counts per subject).
 */
export function listSubjectFlashcardSheets(filter: {
  examType: 'RTU' | 'GATE';
  semester?: number;
}): FlashcardSubjectSheet[] {
  let sql = `
    SELECT s.id as subjectId, s.name as subjectName, s.code as subjectCode,
           s.semester as semester, v.exam_type as examType,
           (SELECT COUNT(*) FROM units u WHERE u.subject_id = s.id) as unitCount
    FROM subjects s
    JOIN syllabus_versions v ON v.id = s.version_id
    WHERE v.exam_type = ?
      AND s.is_practical = 0
      AND s.name NOT LIKE '%Technical Communication%'
      AND COALESCE(s.code, '') NOT IN ('3ME1-02', '4ME1-02')
  `;
  const params: any[] = [filter.examType];

  if (filter.examType === 'RTU' && filter.semester && filter.semester > 0) {
    sql += ' AND s.semester = ?';
    params.push(filter.semester);
  }

  sql += ' ORDER BY s.semester ASC, s.sort_order ASC';
  const subjects = all<any>(sql, ...params);

  return subjects.map((subj) => {
    const counts = get<{
      conceptCount: number;
      questionCount: number;
      dueCount: number;
      lastUpdated: string | null;
    }>(
      `SELECT
         COALESCE(SUM(CASE WHEN deck_mode = 'CONCEPT_REVISION' OR (deck_mode IS NULL AND source_type NOT IN ('GATE_MISTAKE', 'WEAK_TOPIC', 'SUBJECT_QUESTION')) THEN 1 ELSE 0 END), 0) as conceptCount,
         COALESCE(SUM(CASE WHEN deck_mode = 'QUESTION_REVISION' OR source_type IN ('GATE_MISTAKE', 'WEAK_TOPIC', 'SUBJECT_QUESTION') THEN 1 ELSE 0 END), 0) as questionCount,
         COALESCE(SUM(CASE WHEN next_review_date <= date('now') THEN 1 ELSE 0 END), 0) as dueCount,
         MAX(updated_at) as lastUpdated
       FROM flashcards
       WHERE subject_name = ? AND (exam_type = ? OR exam_type IS NULL)`,
      subj.subjectName,
      filter.examType
    );

    return {
      subjectId: subj.subjectId,
      subjectName: subj.subjectName,
      subjectCode: subj.subjectCode || null,
      semester: subj.semester ?? null,
      examType: filter.examType,
      unitCount: Number(subj.unitCount || 0),
      conceptCount: Number(counts?.conceptCount || 0),
      questionCount: Number(counts?.questionCount || 0),
      dueCount: Number(counts?.dueCount || 0),
      lastUpdated: counts?.lastUpdated || null,
    };
  });
}

/**
 * Sync cards automatically from gate_mistakes notebook.
 */
export function autoSyncMistakeFlashcards(): number {
  const mistakes = all<any>(
    `SELECT * FROM gate_mistakes
     WHERE id NOT IN (
       SELECT CAST(source_id AS INTEGER) FROM flashcards WHERE source_type = 'GATE_MISTAKE' AND source_id IS NOT NULL
     )`
  );

  let created = 0;
  for (const m of mistakes) {
    const title = `[GATE ${m.section || 'ME'}] Question Review #${m.id}`;
    let front = m.question_text;
    if (m.options_json) {
      try {
        const opts = JSON.parse(m.options_json);
        if (Array.isArray(opts) && opts.length > 0) {
          front += '\n\n' + opts.map((o: string, idx: number) => `(${String.fromCharCode(65 + idx)}) ${o}`).join('\n');
        }
      } catch { /* ignore */ }
    }
    if (m.user_answer) {
      front += `\n\n⚠ Your Attempted Answer: ${m.user_answer}`;
    }

    const back = `**Correct Answer:** ${m.correct_answer || 'N/A'}\n\n**Solution & Key Concept:**\n${m.solution_text || 'See detailed derivation.'}`;

    createFlashcard({
      source_type: 'GATE_MISTAKE',
      deck_mode: 'QUESTION_REVISION',
      source_id: String(m.id),
      title,
      front,
      back,
      subject_name: m.subject_name || 'GATE Mechanical',
      topic_name: m.section || 'GATE Revision',
      exam_type: 'GATE',
    });
    created++;
  }

  return created;
}

/**
 * Sync cards from failed topic mastery quizzes.
 */
export function autoSyncWeakTopicFlashcards(): number {
  const weakQuizzes = all<any>(
    `SELECT tq.*, t.title as topic_title, s.name as subject_name, s.semester, u.number as unit_number, tq.exam_track
     FROM topic_quizzes tq
     JOIN topics t ON t.id = tq.topic_id
     JOIN units u ON u.id = t.unit_id
     JOIN subjects s ON s.id = u.subject_id
     WHERE tq.is_correct = 0
       AND tq.id NOT IN (
         SELECT CAST(source_id AS INTEGER) FROM flashcards WHERE source_type = 'WEAK_TOPIC' AND source_id IS NOT NULL
       )`
  );

  let created = 0;
  for (const q of weakQuizzes) {
    const title = `[Mastery Check] ${q.topic_title}`;
    let front = `${q.question_text}`;
    if (q.options_json) {
      try {
        const opts = JSON.parse(q.options_json);
        if (Array.isArray(opts) && opts.length > 0) {
          front += '\n\n' + opts.map((o: string, idx: number) => `(${String.fromCharCode(65 + idx)}) ${o}`).join('\n');
        }
      } catch { /* ignore */ }
    }

    const back = `**Correct Answer:** ${q.correct_answer}\n\n**Explanation:**\n${q.explanation || 'Review topic notes.'}`;

    createFlashcard({
      source_type: 'WEAK_TOPIC',
      deck_mode: 'QUESTION_REVISION',
      source_id: String(q.id),
      title,
      front,
      back,
      subject_name: q.subject_name,
      topic_name: q.topic_title,
      exam_type: q.exam_track || 'RTU',
      semester: q.semester,
      unit_number: q.unit_number,
    });
    created++;
  }

  return created;
}

/**
 * Generate & save DUAL flashcard sheets for a particular subject:
 * - Sheet 1 (CONCEPT_REVISION): Core theory, formulas, assumptions & exam pitfalls
 * - Sheet 2 (QUESTION_REVISION): Subject PYQs, practice problems & active-recall questions
 */
export async function generateSubjectFlashcardSheets(options: {
  examType: 'RTU' | 'GATE';
  semester?: number;
  subjectName: string;
  unitNumber?: number;
  useAi?: boolean;
}): Promise<{ conceptCreated: number; questionCreated: number; totalCreated: number; usedAi: boolean }> {
  const cleanSubject = (options.subjectName || '').trim();
  if (!cleanSubject || cleanSubject.toLowerCase().includes('technical communication')) {
    throw new Error('Select a valid Mechanical Engineering subject to generate flashcard sheets.');
  }

  let sql = `
    SELECT t.id as topic_id, t.title as topic_title, t.description as topic_desc,
           u.number as unit_number, u.title as unit_title,
           s.id as subject_id, s.name as subject_name, s.code as subject_code, s.semester,
           v.exam_type
    FROM topics t
    JOIN units u ON u.id = t.unit_id
    JOIN subjects s ON s.id = u.subject_id
    JOIN syllabus_versions v ON v.id = s.version_id
    WHERE v.exam_type = ?
      AND s.name = ?
      AND s.is_practical = 0
      AND s.name NOT LIKE '%Technical Communication%'
  `;
  const params: any[] = [options.examType, cleanSubject];
  if (options.examType === 'RTU' && options.semester && options.semester > 0) {
    sql += ' AND s.semester = ?';
    params.push(options.semester);
  }
  if (options.unitNumber && options.unitNumber > 0) {
    sql += ' AND u.number = ?';
    params.push(options.unitNumber);
  }
  sql += ' ORDER BY u.number ASC, t.sort_order ASC';

  const topicRows = all<any>(sql, ...params);
  if (topicRows.length === 0) {
    throw new Error(`No syllabus topics found for "${cleanSubject}" under ${options.examType}.`);
  }

  const subjectMeta = topicRows[0];
  let conceptCreated = 0;
  let questionCreated = 0;
  let usedAi = false;

  // Group into units for AI generation
  const unitsMap = new Map<number, { unitNumber: number; title: string; topics: string[] }>();
  for (const r of topicRows) {
    if (!unitsMap.has(r.unit_number)) {
      unitsMap.set(r.unit_number, { unitNumber: r.unit_number, title: r.unit_title, topics: [] });
    }
    unitsMap.get(r.unit_number)!.topics.push(r.topic_title);
  }

  // 1. If Gemini API key is available, generate rich Concept & Question Revision cards
  const hasApiKey = Boolean(getEffectiveApiKey());
  if (options.useAi !== false && hasApiKey) {
    try {
      const aiDecks = await generateSubjectFlashcardsWithGemini(
        cleanSubject,
        options.examType,
        Array.from(unitsMap.values()),
        6
      );
      usedAi = true;

      aiDecks.conceptCards.forEach((c, idx) => {
        const srcId = `ai_c_${options.examType}_${subjectMeta.subject_id}_${c.unitNumber || 1}_${c.title.slice(0, 40)}_${idx}`;
        const exists = get<{ id: number }>(
          "SELECT id FROM flashcards WHERE source_type = 'SUBJECT_CONCEPT' AND subject_name = ? AND title = ?",
          cleanSubject,
          c.title
        );
        if (!exists && c.front?.trim() && c.back?.trim()) {
          createFlashcard({
            source_type: 'SUBJECT_CONCEPT',
            deck_mode: 'CONCEPT_REVISION',
            source_id: srcId,
            title: c.title || `${cleanSubject} Concept`,
            front: c.front,
            back: c.back,
            subject_name: cleanSubject,
            topic_name: c.topic || unitsMap.get(c.unitNumber)?.title || cleanSubject,
            exam_type: options.examType,
            semester: subjectMeta.semester,
            unit_number: c.unitNumber || 1,
          });
          conceptCreated++;
        }
      });

      aiDecks.questionCards.forEach((q, idx) => {
        const srcId = `ai_q_${options.examType}_${subjectMeta.subject_id}_${q.unitNumber || 1}_${q.title.slice(0, 40)}_${idx}`;
        const exists = get<{ id: number }>(
          "SELECT id FROM flashcards WHERE source_type = 'SUBJECT_QUESTION' AND subject_name = ? AND title = ?",
          cleanSubject,
          q.title
        );
        if (!exists && q.front?.trim() && q.back?.trim()) {
          createFlashcard({
            source_type: 'SUBJECT_QUESTION',
            deck_mode: 'QUESTION_REVISION',
            source_id: srcId,
            title: q.title || `${cleanSubject} Question`,
            front: q.front,
            back: q.back,
            subject_name: cleanSubject,
            topic_name: q.topic || unitsMap.get(q.unitNumber)?.title || cleanSubject,
            exam_type: options.examType,
            semester: subjectMeta.semester,
            unit_number: q.unitNumber || 1,
          });
          questionCreated++;
        }
      });
    } catch (err) {
      console.warn('[flashcards] AI dual-sheet generation fallback to local syllabus/PYQs:', err);
    }
  }

  // 2. Always guarantee Concept Revision cards from verified syllabus units/topics (offline-ready)
  for (const t of topicRows.slice(0, 12)) {
    const existing = get<{ id: number }>(
      "SELECT id FROM flashcards WHERE (source_type = 'SYLLABUS_TOPIC' OR source_type = 'SUBJECT_CONCEPT') AND source_id = ?",
      String(t.topic_id)
    );
    if (existing) continue;

    const title = `Unit ${t.unit_number} · ${t.topic_title}`;
    const front = `**${t.topic_title}**\n\n*${t.subject_name} · Unit ${t.unit_number}: ${t.unit_title}*\n\nRecall the core principle, governing relation, and key assumptions for **${t.topic_title}**.`;
    const back = t.topic_desc
      ? `**Revision Summary:**\n${t.topic_desc}\n\n**Exam Checklist:**\n- State governing formula and SI units clearly.\n- Verify boundary / steady-state assumptions before applying.`
      : `**Key Revision Notes (${t.unit_title}):**\n- Review definitions, governing equations, and standard sign conventions for **${t.topic_title}**.\n- Check SI unit conversions before solving numericals.`;

    createFlashcard({
      source_type: 'SYLLABUS_TOPIC',
      deck_mode: 'CONCEPT_REVISION',
      source_id: String(t.topic_id),
      title,
      front,
      back,
      subject_name: t.subject_name,
      topic_name: t.topic_title,
      exam_type: t.exam_type,
      semester: t.semester,
      unit_number: t.unit_number,
    });
    conceptCreated++;
  }

  // 3. Populate Question Revision cards from local RTU PYQs / GATE PYQs / Practice Questions
  const dbQuestions = all<any>(
    `SELECT id, text, type, options_json, answer, solution, topic_id
     FROM questions
     WHERE subject_id = ?
     ORDER BY id DESC
     LIMIT 10`,
    subjectMeta.subject_id
  );
  for (const q of dbQuestions) {
    const srcId = `bank_q_${q.id}`;
    const exists = get<{ id: number }>(
      "SELECT id FROM flashcards WHERE source_type = 'SUBJECT_QUESTION' AND source_id = ?",
      srcId
    );
    if (exists) continue;

    let front = q.text;
    if (q.options_json) {
      try {
        const opts = JSON.parse(q.options_json);
        if (Array.isArray(opts) && opts.length > 0) {
          front += '\n\n' + opts.map((o: string, idx: number) => `(${String.fromCharCode(65 + idx)}) ${o}`).join('\n');
        }
      } catch { /* ignore */ }
    }
    const back = `**Answer:** ${q.answer || 'See solution'}\n\n${q.solution || 'Work through governing equations step-by-step.'}`;

    createFlashcard({
      source_type: 'SUBJECT_QUESTION',
      deck_mode: 'QUESTION_REVISION',
      source_id: srcId,
      title: `[${(q.type || 'PYQ').toUpperCase()}] ${cleanSubject} Q#${q.id}`,
      front,
      back,
      subject_name: cleanSubject,
      topic_name: cleanSubject,
      exam_type: options.examType,
      semester: subjectMeta.semester,
      unit_number: options.unitNumber ?? 1,
    });
    questionCreated++;
  }

  // Also pull GATE PYQs for GATE subjects
  if (options.examType === 'GATE') {
    const cleanSec = cleanSubject.replace(/^Section \d+:\s*/i, '');
    const gatePyqs = all<any>(
      `SELECT id, year, question_number, type, question_text, options_json, answer_key,
              nat_range_start, nat_range_end, marks, solution_text, section, subject_name
       FROM gate_pyqs
       WHERE subject_id = ?
          OR subject_name LIKE ?
          OR section LIKE ?
          OR ( ? LIKE '%General Aptitude%' AND section = 'GA' )
       ORDER BY year DESC, question_number ASC
       LIMIT 10`,
      subjectMeta.subject_id,
      `%${cleanSec.split(' ')[0]}%`,
      `%${cleanSec.split(' ')[0]}%`,
      cleanSubject
    );

    for (const gp of gatePyqs) {
      const srcId = `gate_pyq_${gp.id}`;
      const exists = get<{ id: number }>(
        "SELECT id FROM flashcards WHERE source_type = 'SUBJECT_QUESTION' AND source_id = ?",
        srcId
      );
      if (exists) continue;

      let front = gp.question_text;
      if (gp.options_json) {
        try {
          const opts = JSON.parse(gp.options_json);
          if (Array.isArray(opts) && opts.length > 0) {
            front += '\n\n' + opts.map((o: string, idx: number) => `(${String.fromCharCode(65 + idx)}) ${o}`).join('\n');
          }
        } catch { /* ignore */ }
      }
      const ans =
        gp.answer_key ||
        (gp.nat_range_start !== null && gp.nat_range_start !== undefined
          ? `${gp.nat_range_start}${gp.nat_range_end && gp.nat_range_end !== gp.nat_range_start ? ` to ${gp.nat_range_end}` : ''}`
          : 'See solution');
      const back = `**Answer:** ${ans}\n\n${gp.solution_text || 'Verify governing equations, boundary conditions, and SI units.'}`;

      createFlashcard({
        source_type: 'SUBJECT_QUESTION',
        deck_mode: 'QUESTION_REVISION',
        source_id: srcId,
        title: `[GATE ${gp.year || ''} · ${gp.type || 'MCQ'} · ${gp.marks || 1}M] Q${gp.question_number || gp.id}`,
        front,
        back,
        subject_name: cleanSubject,
        topic_name: gp.section || cleanSec,
        exam_type: 'GATE',
        semester: 0,
        unit_number: 1,
      });
      questionCreated++;
    }
  }

  // Also pull RTU PYQs for this subject if RTU
  const rtuPyqs = all<any>(
    `SELECT id, part, year, question_number, question_text, marks, unit_number, model_solution
     FROM rtu_pyqs
     WHERE subject_id = ? OR subject_name LIKE ?
     ORDER BY year DESC
     LIMIT 8`,
    subjectMeta.subject_id,
    `%${cleanSubject}%`
  );
  for (const pq of rtuPyqs) {
    const srcId = `rtu_pyq_${pq.id}`;
    const exists = get<{ id: number }>(
      "SELECT id FROM flashcards WHERE source_type = 'SUBJECT_QUESTION' AND source_id = ?",
      srcId
    );
    if (exists) continue;

    createFlashcard({
      source_type: 'SUBJECT_QUESTION',
      deck_mode: 'QUESTION_REVISION',
      source_id: srcId,
      title: `[RTU ${pq.year || 'PYQ'} · ${pq.part || 'Exam'} · ${pq.marks || 4}M] Q${pq.question_number || pq.id}`,
      front: `${pq.question_text}\n\n*(${pq.marks || 4} Marks — Practice solving step-by-step before flipping)*`,
      back: pq.model_solution || '**Model Approach:**\n1. Write given data in SI units.\n2. State governing formula & assumptions.\n3. Show step-by-step substitution and box final units.',
      subject_name: cleanSubject,
      topic_name: `Unit ${pq.unit_number || 1}`,
      exam_type: 'RTU',
      semester: subjectMeta.semester,
      unit_number: pq.unit_number || 1,
    });
    questionCreated++;
  }

  // Ensure Question Revision sheet ALWAYS has topic-based revision questions even if local PYQ tables are empty
  const existingQCount = get<{ c: number }>(
    "SELECT COUNT(*) as c FROM flashcards WHERE subject_name = ? AND (deck_mode = 'QUESTION_REVISION' OR source_type IN ('SUBJECT_QUESTION', 'GATE_MISTAKE', 'WEAK_TOPIC'))",
    cleanSubject
  )?.c ?? 0;

  if (existingQCount === 0) {
    for (const unit of Array.from(unitsMap.values()).slice(0, 5)) {
      const sampleTopic = unit.topics[0] || unit.title;
      const srcId = `unit_q_${options.examType}_${subjectMeta.subject_id}_u${unit.unitNumber}`;
      const exists = get<{ id: number }>(
        "SELECT id FROM flashcards WHERE source_type = 'SUBJECT_QUESTION' AND source_id = ?",
        srcId
      );
      if (exists) continue;

      createFlashcard({
        source_type: 'SUBJECT_QUESTION',
        deck_mode: 'QUESTION_REVISION',
        source_id: srcId,
        title: `[Unit ${unit.unitNumber} Exam Question] ${sampleTopic}`,
        front: `**Exam Revision Question (${unit.title}):**\n\nDerive the governing relationship and solve a standard problem on **${sampleTopic}**. Clearly state two key assumptions and SI units.`,
        back: `**Expected Exam Solution Structure:**\n1. **Diagram & Setup:** Draw labeled schematic / control volume / free-body diagram.\n2. **Governing Equation:** Write the fundamental law for **${sampleTopic}** with variable definitions.\n3. **Assumptions & Traps:** Verify boundary conditions and check SI units before final calculation.`,
        subject_name: cleanSubject,
        topic_name: sampleTopic,
        exam_type: options.examType,
        semester: subjectMeta.semester,
        unit_number: unit.unitNumber,
      });
      questionCreated++;
    }
  }

  return {
    conceptCreated,
    questionCreated,
    totalCreated: conceptCreated + questionCreated,
    usedAi,
  };
}

/**
 * Award +10 XP for completing a 10-card review session.
 */
export function completeFlashcardSession(cardsReviewed: number): { xpAwarded: number } {
  if (cardsReviewed >= 10) {
    awardXp(10, 'BOTH');
    return { xpAwarded: 10 };
  }
  return { xpAwarded: 0 };
}

/**
 * Legacy syllabus deck generator — populates Concept Revision sheet cleanly.
 */
export function generateSyllabusDeck(options: {
  examType: 'RTU' | 'GATE';
  semester?: number;
  subjectName?: string;
  unitNumber?: number;
}): { created: number; total: number } {
  let sql = `
    SELECT t.id as topic_id, t.title as topic_title, t.description as topic_desc,
           u.number as unit_number, u.title as unit_title,
           s.name as subject_name, s.code as subject_code, s.semester,
           v.exam_type
    FROM topics t
    JOIN units u ON u.id = t.unit_id
    JOIN subjects s ON s.id = u.subject_id
    JOIN syllabus_versions v ON v.id = s.version_id
    WHERE v.exam_type = ?
      AND s.is_practical = 0
      AND s.name NOT LIKE '%Technical Communication%'
  `;
  const params: any[] = [options.examType];

  if (options.semester !== undefined && options.semester !== null && options.semester > 0) {
    sql += ' AND s.semester = ?';
    params.push(options.semester);
  }

  if (options.subjectName && options.subjectName !== 'All Subjects') {
    sql += ' AND s.name = ?';
    params.push(options.subjectName);
  }

  if (options.unitNumber !== undefined && options.unitNumber !== null && options.unitNumber > 0) {
    sql += ' AND u.number = ?';
    params.push(options.unitNumber);
  }

  sql += ' ORDER BY s.semester ASC, s.sort_order ASC, u.number ASC, t.sort_order ASC';

  const topics = all<any>(sql, ...params);
  let created = 0;

  for (const t of topics) {
    const existing = get<{ id: number }>(
      "SELECT id FROM flashcards WHERE source_type = 'SYLLABUS_TOPIC' AND source_id = ?",
      String(t.topic_id)
    );
    if (existing) continue;

    const title = `[${t.subject_code || t.subject_name} · Unit ${t.unit_number}] ${t.topic_title}`;
    const front = `**${t.topic_title}**\n\n*${t.subject_name} (${t.exam_type}${t.semester ? ` Sem ${t.semester}` : ''}) · Unit ${t.unit_number}: ${t.unit_title}*\n\nRecall the core concept, governing formula, and engineering assumptions.`;

    const back = `${t.topic_desc || `Core physical mechanism and governing equations for **${t.topic_title}** in ${t.subject_name}.`}\n\n**Exam Checklist:**\n- Check boundary conditions and sign conventions.\n- Verify SI units (e.g., MPa vs kPa, K vs °C).`;

    createFlashcard({
      source_type: 'SYLLABUS_TOPIC',
      deck_mode: 'CONCEPT_REVISION',
      source_id: String(t.topic_id),
      title,
      front,
      back,
      subject_name: t.subject_name,
      topic_name: t.topic_title,
      exam_type: t.exam_type,
      semester: t.semester,
      unit_number: t.unit_number,
    });
    created++;
  }

  return { created, total: topics.length };
}

/**
 * Export active-recall flashcards to standard Anki TSV format with MathJax tags.
 */
export async function exportAnkiDeck(opts: {
  examType?: 'RTU' | 'GATE';
  semester?: number;
  subjectName?: string;
  unitNumber?: number;
  sourceType?: FlashcardSourceType;
  deckMode?: FlashcardDeckMode;
  outPath: string;
}): Promise<{ outPath: string; cardCount: number }> {
  const cards = listFlashcards({
    examType: opts.examType,
    semester: opts.semester,
    subjectName: opts.subjectName,
    unitNumber: opts.unitNumber,
    sourceType: opts.sourceType,
    deckMode: opts.deckMode,
  });

  const formatAnkiMath = (text: string): string => {
    if (!text) return '';
    let formatted = text
      .replace(/\$\$([\s\S]+?)\$\$/g, ' \\[$1\\] ')
      .replace(/\$([^\$]+?)\$/g, ' \\($1\\) ');
    formatted = formatted
      .replace(/\r\n/g, '\n')
      .replace(/\n/g, '<br>')
      .replace(/\t/g, '    ');
    return formatted;
  };

  const lines: string[] = [
    '#separator:tab',
    '#html:true',
    '#tags column:4',
  ];

  for (const c of cards) {
    const front = formatAnkiMath(`<h3>${c.title}</h3><br>${c.front}`);
    const back = formatAnkiMath(c.back);
    const deck = `MECHSTUDY::${c.exam_type || 'General'}::${(c.subject_name || 'Mechanical').replace(/::/g, '_')}`;
    const tags = [
      c.exam_type || 'MECHSTUDY',
      c.semester ? `Sem_${c.semester}` : null,
      c.unit_number ? `Unit_${c.unit_number}` : null,
      c.deck_mode || c.source_type,
    ].filter(Boolean).join(' ');

    lines.push(`${front}\t${back}\t${deck}\t${tags}`);
  }

  const content = lines.join('\n');
  fs.writeFileSync(opts.outPath, content, 'utf8');
  return { outPath: opts.outPath, cardCount: cards.length };
}
