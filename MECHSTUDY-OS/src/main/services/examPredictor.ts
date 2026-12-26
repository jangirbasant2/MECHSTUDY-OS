import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, extname } from 'node:path';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { all, get, run, tx } from '../db';
import {
  classifyPredictionTier,
  isExcludedTechCommSubject,
  looksLikeCoreEngineeringStaple,
  scoreTopicPrediction,
  selectQuestionsByTierMix,
} from './examPredictorHelpers';
import { getEffectiveApiKey, getGeminiClient, normalizeGeminiModel } from './ai/gemini';
import { retryGeminiOperation } from './ai/geminiHelpers';
import { safeParseGeminiJson } from './ai/jsonSafe';
import { getAiSettings } from './ai/settings';
import { awardXp } from './gamification';
import { autoCompleteTasksForPracticeOrExam } from './study';
import type {
  ExamPredictorRequest,
  GradePredictedMockRequest,
  GradePredictedMockResult,
  PredictedMockPaper,
  PredictedQuestionItem,
  PredictedTierMix,
  PredictedTopicSummary,
  PredictorPattern,
} from '../../shared/types';

function assertSubjectAllowed(examMode: 'RTU' | 'GATE', subjectId: number | null): { id: number; name: string; code: string | null } | null {
  if (!subjectId) return null;
  const sub = get<{ id: number; name: string; code: string | null; exam_type: string }>(
    `SELECT s.id, s.name, s.code, v.exam_type
     FROM subjects s
     JOIN syllabus_versions v ON v.id = s.version_id
     WHERE s.id = ?`,
    Number(subjectId),
  );
  if (!sub) throw new Error(`Subject ID ${subjectId} not found.`);
  if (isExcludedTechCommSubject(sub.code, sub.name)) {
    throw new Error('Technical Communication (3ME1-02/4ME1-02) is excluded from Exam Predictor.');
  }
  if (sub.exam_type !== examMode) {
    throw new Error(`Mode Isolation Violation: Subject "${sub.name}" belongs to ${sub.exam_type}, not ${examMode}.`);
  }
  return { id: Number(sub.id), name: sub.name, code: sub.code };
}

function tokenizeWords(s: string): string[] {
  return String(s || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(w => w.length > 3);
}

function computeTopicAndCandidatePools(opts: {
  examMode: 'RTU' | 'GATE';
  subjectId: number | null;
  subjectName: string;
  selectedUnits?: number[];
}): {
  topicSummaries: PredictedTopicSummary[];
  candidates: PredictedQuestionItem[];
} {
  const { examMode, subjectId, subjectName, selectedUnits } = opts;

  // 1. Load official syllabus topics strictly for active mode + optional unit scope
  let topicSql = `
    SELECT t.id, t.title, u.number AS unit_number, u.title AS unit_title,
           s.id AS subject_id, s.name AS subject_name, s.code AS subject_code,
           COALESCE(tp.status, 'not_started') AS progress_status
    FROM topics t
    JOIN units u ON u.id = t.unit_id
    JOIN subjects s ON s.id = u.subject_id
    JOIN syllabus_versions v ON v.id = s.version_id
    LEFT JOIN topic_progress tp ON tp.topic_id = t.id
    WHERE v.exam_type = ?
      AND (s.code IS NULL OR s.code NOT IN ('3ME1-02', '4ME1-02'))
      AND s.name NOT LIKE '%Technical Communication%'
  `;
  const tParams: any[] = [examMode];
  if (subjectId) {
    topicSql += ' AND s.id = ?';
    tParams.push(subjectId);
  }
  if (examMode === 'RTU' && Array.isArray(selectedUnits) && selectedUnits.length > 0) {
    topicSql += ` AND u.number IN (${selectedUnits.map(() => '?').join(', ')})`;
    tParams.push(...selectedUnits.map(Number));
  }
  topicSql += ' ORDER BY s.id ASC, u.number ASC, t.id ASC LIMIT 180';

  const syllabusTopics = all<any>(topicSql, ...tParams);

  // 2. Load strictly isolated PYQs and mistakes
  const pyqRows = examMode === 'RTU'
    ? all<any>(
        `SELECT * FROM rtu_pyqs
         WHERE (? IS NULL OR subject_id = ? OR LOWER(subject_name) LIKE LOWER(?))
           AND (subject_code IS NULL OR subject_code NOT IN ('3ME1-02', '4ME1-02'))
           AND subject_name NOT LIKE '%Technical Communication%'
         ORDER BY year DESC, id DESC
         LIMIT 200`,
        subjectId,
        subjectId ?? -1,
        `%${subjectName || ''}%`,
      )
    : all<any>(
        `SELECT * FROM gate_pyqs
         WHERE (? IS NULL OR subject_id = ? OR LOWER(subject_name) LIKE LOWER(?))
           AND (subject_code IS NULL OR subject_code NOT IN ('3ME1-02', '4ME1-02'))
         ORDER BY year DESC, id DESC
         LIMIT 250`,
        subjectId,
        subjectId ?? -1,
        `%${subjectName || ''}%`,
      );

  const filteredPyqs = examMode === 'RTU' && Array.isArray(selectedUnits) && selectedUnits.length > 0
    ? pyqRows.filter(p => p.unit_number == null || selectedUnits.includes(Number(p.unit_number)))
    : pyqRows;

  // Strictly isolated mistake records
  const mistakeTexts: string[] = examMode === 'RTU'
    ? all<any>(
        `SELECT question_text, wrong_approach, correct_concept, subject_name
         FROM mistakes
         WHERE (exam_type = 'RTU' OR exam_type IS NULL)
           AND review_status != 'mastered'
           AND (? = '' OR LOWER(COALESCE(subject_name, '')) LIKE LOWER(?))
         LIMIT 80`,
        subjectName || '',
        `%${subjectName || ''}%`,
      ).map(m => `${m.question_text || ''} ${m.correct_concept || ''} ${m.wrong_approach || ''}`)
    : all<any>(
        `SELECT question_text, solution_text, notes, subject_name, section
         FROM gate_mistakes
         WHERE section != 'RTU Exam'
           AND reviewed = 0
           AND (? = '' OR LOWER(COALESCE(subject_name, '')) LIKE LOWER(?))
         LIMIT 80`,
        subjectName || '',
        `%${subjectName || ''}%`,
      ).map(m => `${m.question_text || ''} ${m.solution_text || ''} ${m.notes || ''}`);

  // 3. Score syllabus topics against PYQ frequency + open mistakes
  const topicSummaries: PredictedTopicSummary[] = syllabusTopics.map(t => {
    const words = tokenizeWords(t.title);
    const matchedPyqs = filteredPyqs.filter(p => {
      if (t.id && p.topic_id && Number(p.topic_id) === Number(t.id)) return true;
      const qLower = String(p.question_text || '').toLowerCase();
      return words.some(w => qLower.includes(w));
    });
    const mistakeHits = mistakeTexts.filter(txt => {
      const lower = txt.toLowerCase();
      return words.some(w => lower.includes(w));
    }).length;

    return scoreTopicPrediction({
      topicTitle: String(t.title),
      unitNumber: t.unit_number != null ? Number(t.unit_number) : null,
      appearances: matchedPyqs.length,
      distinctYears: matchedPyqs.map(p => Number(p.year)).filter(y => y > 0),
      mistakeCount: mistakeHits,
      isWeakTopic: t.progress_status === 'needs_revision' || t.progress_status === 'not_started',
      isCoreDerivationOrLaw: looksLikeCoreEngineeringStaple(t.title),
    });
  });

  topicSummaries.sort((a, b) => b.probabilityScore - a.probabilityScore);

  // 4. Score individual PYQ candidates + synthesize syllabus staple candidates when PYQ bank is sparse
  const candidates: PredictedQuestionItem[] = [];
  const seenPrompts = new Set<string>();

  for (const p of filteredPyqs) {
    const qText = String(p.question_text || '').trim();
    if (!qText) continue;
    const norm = qText.toLowerCase().slice(0, 90);
    if (seenPrompts.has(norm)) continue;
    seenPrompts.add(norm);

    const qWords = tokenizeWords(qText).slice(0, 4);
    const similarYears = filteredPyqs
      .filter(other => {
        const oText = String(other.question_text || '').toLowerCase();
        return qWords.length > 0 && qWords.filter(w => oText.includes(w)).length >= Math.min(2, qWords.length);
      })
      .map(other => Number(other.year))
      .filter(y => y > 1990);

    const uniqueYears = Array.from(new Set(similarYears.length > 0 ? similarYears : [Number(p.year)].filter(y => y > 1990)));
    const mistakeHits = mistakeTexts.filter(mt => qWords.some(w => mt.toLowerCase().includes(w))).length;
    const topicMatch = topicSummaries.find(ts => qWords.some(w => ts.topicTitle.toLowerCase().includes(w)));

    const scored = scoreTopicPrediction({
      topicTitle: topicMatch?.topicTitle || qText.slice(0, 60),
      unitNumber: p.unit_number != null ? Number(p.unit_number) : topicMatch?.unitNumber ?? null,
      appearances: Math.max(1, uniqueYears.length),
      distinctYears: uniqueYears,
      mistakeCount: mistakeHits,
      isCoreDerivationOrLaw: looksLikeCoreEngineeringStaple(qText),
    });

    let options: string[] | undefined;
    if (p.options_json) {
      try {
        const parsed = JSON.parse(String(p.options_json));
        if (Array.isArray(parsed)) options = parsed.map(String);
      } catch {
        options = undefined;
      }
    }

    const rawType = String(p.type || '').toUpperCase();
    const qType: PredictedQuestionItem['type'] =
      rawType === 'MCQ' || rawType === 'MSQ' || rawType === 'NAT'
        ? rawType
        : /derive|prove|explain|state|distinguish/i.test(qText)
          ? 'DERIVATION'
          : /\d+\s*(?:mm|m|kn|mpa|kpa|bar|kw|kg|deg|rpm|°c)/i.test(qText)
            ? 'NUMERICAL'
            : 'THEORY';

    candidates.push({
      number: String(candidates.length + 1),
      questionText: qText,
      type: qType,
      options,
      answerKey: p.answer_key ?? p.solution_text ?? null,
      marks: Number(p.marks) || (examMode === 'RTU' ? 4 : 2),
      unitNumber: p.unit_number != null ? Number(p.unit_number) : topicMatch?.unitNumber ?? null,
      topicTitle: topicMatch?.topicTitle || String(p.part || p.section || 'Core Syllabus'),
      part: p.part || p.section || undefined,
      probabilityScore: scored.probabilityScore,
      tier: classifyPredictionTier(scored.probabilityScore),
      appearances: Math.max(1, uniqueYears.length),
      years: uniqueYears,
      mistakeBoosted: mistakeHits > 0,
      reasons: scored.reasons,
      solution: String(p.solution_text || p.answer_key || 'Apply governing formula with consistent SI units and clean FBD/sketch.'),
    });
  }

  // Ensure every top syllabus topic is represented if PYQs didn't yield enough items
  for (const ts of topicSummaries.slice(0, 18)) {
    const alreadyCovered = candidates.some(c => c.topicTitle === ts.topicTitle);
    if (alreadyCovered) continue;

    const unitNum = ts.unitNumber ?? 1;
    const isMath = looksLikeCoreEngineeringStaple(ts.topicTitle);
    const qType: PredictedQuestionItem['type'] =
      examMode === 'GATE' ? 'NAT' : isMath ? 'DERIVATION' : 'NUMERICAL';
    const marks = examMode === 'RTU' ? (ts.tier === 'TIER_1' ? 10 : 4) : ts.tier === 'TIER_1' ? 2 : 1;

    candidates.push({
      number: String(candidates.length + 1),
      questionText:
        examMode === 'RTU'
          ? `Explain and derive the governing principles of ${ts.topicTitle} (Unit ${unitNum}). State key engineering assumptions and solve an illustrative numerical case.`
          : `Determine the governing output parameter for ${ts.topicTitle} under standard SI boundary conditions (justify your formula & unit conversion).`,
      type: qType,
      marks,
      unitNumber: unitNum,
      topicTitle: ts.topicTitle,
      part: examMode === 'RTU' ? (marks >= 10 ? 'Part C' : 'Part B') : 'ME',
      probabilityScore: ts.probabilityScore,
      tier: ts.tier,
      appearances: ts.appearances,
      years: ts.years,
      mistakeBoosted: ts.mistakeCount > 0,
      reasons: ts.reasons,
      solution: `Start from core definitions of ${ts.topicTitle}, convert parameters to base SI units, substitute into the governing balance equation, and verify dimensional consistency.`,
    });
  }

  return { topicSummaries, candidates };
}

export function previewExamPredictions(opts: {
  examMode: 'RTU' | 'GATE';
  subjectId: number | null;
  selectedUnits?: number[];
}): PredictedTopicSummary[] {
  const examMode: 'RTU' | 'GATE' = opts.examMode === 'GATE' ? 'GATE' : 'RTU';
  const sub = assertSubjectAllowed(examMode, opts.subjectId);
  const { topicSummaries } = computeTopicAndCandidatePools({
    examMode,
    subjectId: sub?.id ?? null,
    subjectName: sub?.name ?? '',
    selectedUnits: opts.selectedUnits,
  });
  return topicSummaries.slice(0, 15);
}

function patternQuestionCountAndDuration(examMode: 'RTU' | 'GATE', pattern: PredictorPattern): {
  count: number;
  durationMinutes: number;
  label: string;
} {
  if (examMode === 'RTU') {
    if (pattern === 'RTU_MT1') return { count: 7, durationMinutes: 60, label: 'RTU Mid-Term 1 Predicted' };
    if (pattern === 'RTU_MT2') return { count: 7, durationMinutes: 60, label: 'RTU Mid-Term 2 Predicted' };
    return { count: 14, durationMinutes: 180, label: 'RTU End-Sem Predicted' };
  }
  if (pattern === 'GATE_FULL_SIM') return { count: 25, durationMinutes: 90, label: 'GATE High-Yield Full Sprint' };
  return { count: 15, durationMinutes: 45, label: 'GATE Sectional Predicted Mock' };
}

export async function generatePredictedMockPaper(req: ExamPredictorRequest): Promise<PredictedMockPaper> {
  const examMode: 'RTU' | 'GATE' = req.examMode === 'GATE' ? 'GATE' : 'RTU';
  const tierMix: PredictedTierMix =
    req.tierMix === 'safe_pass' || req.tierMix === 'full_score' ? req.tierMix : 'balanced';

  const sub = assertSubjectAllowed(examMode, req.subjectId);
  const subjectName = sub?.name || (examMode === 'GATE' ? 'GATE Mechanical Engineering' : 'RTU Mechanical Core');
  const { count, durationMinutes, label } = patternQuestionCountAndDuration(examMode, req.pattern);

  const selectedUnits =
    examMode === 'RTU'
      ? req.selectedUnits && req.selectedUnits.length > 0
        ? req.selectedUnits
        : req.pattern === 'RTU_MT1'
          ? [1, 2]
          : req.pattern === 'RTU_MT2'
            ? [3, 4, 5]
            : [1, 2, 3, 4, 5]
      : undefined;

  const { topicSummaries, candidates } = computeTopicAndCandidatePools({
    examMode,
    subjectId: sub?.id ?? null,
    subjectName: sub?.name ?? '',
    selectedUnits,
  });

  let selectedQuestions = selectQuestionsByTierMix(candidates, tierMix, count);
  let source: PredictedMockPaper['source'] = candidates.some(c => c.appearances > 0) ? 'pyq_hybrid' : 'offline_predictor';

  // Optional Gemini refinement/enrichment for sparse banks or TIER_3 rank-boosters
  const apiKey = getEffectiveApiKey();
  if (req.enrichWithAi && apiKey && selectedQuestions.length > 0) {
    try {
      const ai = getGeminiClient(apiKey);
      const model = normalizeGeminiModel(getAiSettings().selectedModel);
      const prompt = `You are a ${examMode} Mechanical Engineering exam paper setter specializing in predictive high-yield questions.
Subject: ${subjectName}
Pattern: ${label} (${count} questions, tier mix: ${tierMix})
Top predicted topics: ${topicSummaries.slice(0, 8).map(t => `${t.topicTitle} (${t.probabilityScore}% ${t.tier})`).join('; ')}

Refine/upgrade these ${Math.min(6, selectedQuestions.length)} draft question slots so every question is crisp, solvable with exact numerical/derivation clarity, and includes a concise complete solution (escape LaTeX backslashes as \\\\):
${selectedQuestions.slice(0, 6).map(q => `- Q${q.number} [Tier ${q.tier}, ${q.marks}M]: ${q.questionText}`).join('\n')}

Return JSON:
{
  "questions": [
    { "number": "1", "questionText": "...", "answerKey": "...", "solution": "...", "marks": 4 }
  ]
}`;

      const res = await retryGeminiOperation(
        (m) =>
          ai.models.generateContent({
            model: m,
            contents: [{ role: 'user', parts: [{ text: prompt }] }],
            config: { temperature: 0.25, maxOutputTokens: 4096, responseMimeType: 'application/json' },
          }),
        { preferredModel: model, timeoutMs: 35_000, maxRetriesPerModel: 1, label: 'Exam Predictor enrichment' },
      );

      const parsed = safeParseGeminiJson<{ questions?: Array<{ number?: string; questionText?: string; answerKey?: string; solution?: string }> }>(res.text || '{}');
      if (Array.isArray(parsed?.questions) && parsed.questions.length > 0) {
        selectedQuestions = selectedQuestions.map((q, idx) => {
          const patch = parsed.questions?.[idx];
          if (!patch?.questionText) return q;
          return {
            ...q,
            questionText: String(patch.questionText).trim(),
            answerKey: patch.answerKey ? String(patch.answerKey).trim() : q.answerKey,
            solution: patch.solution ? String(patch.solution).trim() : q.solution,
          };
        });
        source = 'gemini_enriched';
      }
    } catch {
      // Fall back transparently to deterministic SQLite/PYQ prediction
    }
  }

  const totalMarks = Math.max(1, selectedQuestions.reduce((s, q) => s + (Number(q.marks) || 1), 0));
  const title = `${subjectName} — ${label} (${tierMix === 'safe_pass' ? 'Safe Pass ≥80%' : tierMix === 'full_score' ? 'Full Score + Challenge' : 'Balanced'})`;

  const storedPayload = {
    title,
    examMode,
    pattern: req.pattern,
    tierMix,
    totalMarks,
    durationMinutes,
    source,
    topPredictedTopics: topicSummaries.slice(0, 10),
    questions: selectedQuestions,
  };

  const examType = examMode === 'RTU' ? 'RTU_PREDICTED' : 'GATE_PREDICTED';
  const ins = run(
    `INSERT INTO exam_papers (exam_type, title, subject_id, config_json, questions_json, duration_minutes, total_marks, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'))`,
    examType,
    title,
    sub?.id ?? null,
    JSON.stringify({ examMode, pattern: req.pattern, tierMix, selectedUnits, source }),
    JSON.stringify(storedPayload),
    durationMinutes,
    totalMarks,
  );

  return {
    paperId: Number(ins.lastInsertRowid),
    examMode,
    pattern: req.pattern,
    tierMix,
    subjectId: sub?.id ?? null,
    subjectName,
    title,
    durationMinutes,
    totalMarks,
    source,
    topPredictedTopics: topicSummaries.slice(0, 10),
    questions: selectedQuestions,
    createdAt: new Date().toISOString(),
  };
}

export function gradePredictedMockAttempt(req: GradePredictedMockRequest): GradePredictedMockResult {
  const examMode: 'RTU' | 'GATE' = req.examMode === 'GATE' ? 'GATE' : 'RTU';
  assertSubjectAllowed(examMode, req.subjectId);

  let score = 0;
  let maxScore = 0;
  let correctCount = 0;
  let wrongCount = 0;
  let mistakesRecorded = 0;

  tx(() => {
    for (const r of req.responses) {
      const m = Math.max(1, Number(r.marks) || 1);
      maxScore += m;

      let isCorrect = false;
      const userAns = String(r.userAnswer || '').trim();
      const key = String(r.correctAnswer || '').trim();

      if (r.selfMarked === 'correct') {
        isCorrect = true;
      } else if (r.selfMarked === 'wrong') {
        isCorrect = false;
      } else if (userAns && key) {
        if (r.type === 'MCQ' || r.type === 'MSQ') {
          isCorrect = userAns.toUpperCase() === key.toUpperCase();
        } else if (r.type === 'NAT' || r.type === 'NUMERICAL') {
          const uNum = parseFloat(userAns);
          const kNum = parseFloat(key);
          if (Number.isFinite(uNum) && Number.isFinite(kNum)) {
            isCorrect = Math.abs(uNum - kNum) <= Math.max(0.05, Math.abs(kNum) * 0.02);
          } else {
            isCorrect = userAns.toLowerCase() === key.toLowerCase();
          }
        } else {
          isCorrect = userAns.length >= 12;
        }
      }

      if (isCorrect) {
        score += m;
        correctCount++;
      } else if (userAns || r.selfMarked === 'wrong') {
        wrongCount++;
        mistakesRecorded++;
        if (examMode === 'RTU') {
          run(
            `INSERT INTO mistakes
               (question_text, wrong_approach, correct_concept, error_category, review_status, exam_type, subject_name, created_at)
             VALUES (?, ?, ?, 'conceptual', 'open', 'RTU', ?, datetime('now'))`,
            `[Predicted Mock Q${r.number}] ${r.questionText}`,
            `Your response: ${userAns || '(Marked wrong during self-check)'}`,
            r.solution || r.correctAnswer || 'Review predicted syllabus derivation and units.',
            req.subjectName,
          );
        } else {
          run(
            `INSERT INTO gate_mistakes
               (subject_name, section, question_text, correct_answer, user_answer, marks, negative_marks_lost, solution_text, reviewed, notes, created_at)
             VALUES (?, 'Predicted Mock', ?, ?, ?, ?, ?, ?, 0, 'From GATE Exam Predictor mock', datetime('now'))`,
            req.subjectName,
            `[Q${r.number}] ${r.questionText}`,
            r.correctAnswer || 'See step-by-step solution',
            userAns || 'Unattempted/Wrong',
            m,
            r.type === 'MCQ' ? (m === 2 ? 0.66 : 0.33) : 0,
            r.solution || '',
          );
        }
      }
    }
  });

  const percent = maxScore > 0 ? Math.round((score / maxScore) * 100) : 0;
  awardXp(Math.max(15, correctCount * 10), examMode);
  const tasksCompleted = autoCompleteTasksForPracticeOrExam({
    subjectId: req.subjectId ?? null,
    examMode,
  });

  return {
    score,
    maxScore,
    percent,
    correctCount,
    wrongCount,
    mistakesRecorded,
    tasksCompleted,
  };
}

function sanitizePdfText(text: string): string {
  return String(text || '')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/\u2265/g, '>=')
    .replace(/\u2264/g, '<=')
    .replace(/\u00B0/g, ' deg ')
    .replace(/\u00D7/g, 'x')
    .replace(/\u0394/g, 'Delta')
    .replace(/\u03C0/g, 'pi')
    .replace(/\u03C3/g, 'sigma')
    .replace(/\u03C4/g, 'tau')
    .replace(/\u03B8/g, 'theta')
    .replace(/[^\x20-\x7E\xA0-\xFF]/g, ' ');
}

function wrapLinesPdf(text: string, font: any, size: number, maxWidth: number): string[] {
  const out: string[] = [];
  for (const para of sanitizePdfText(text).split(/\r?\n/)) {
    let line = '';
    for (const word of para.split(/\s+/)) {
      if (!word) continue;
      const cand = line ? `${line} ${word}` : word;
      if (font.widthOfTextAtSize(cand, size) <= maxWidth || !line) {
        line = cand;
      } else {
        out.push(line);
        line = word;
      }
    }
    if (line) out.push(line);
  }
  return out;
}

export async function exportPredictedMockPdf(paperId: number, savePath: string): Promise<string> {
  if (extname(savePath).toLowerCase() !== '.pdf') {
    throw new Error('Save path must end with .pdf');
  }
  const row = get<{ title: string; questions_json: string; duration_minutes: number; total_marks: number }>(
    'SELECT title, questions_json, duration_minutes, total_marks FROM exam_papers WHERE id = ?',
    Number(paperId),
  );
  if (!row) throw new Error(`Predicted mock paper #${paperId} not found.`);

  const data = JSON.parse(row.questions_json);
  const questions: PredictedQuestionItem[] = Array.isArray(data?.questions) ? data.questions : [];

  const pdf = await PDFDocument.create();
  const fontReg = await pdf.embedFont(StandardFonts.Helvetica);
  const fontBold = await pdf.embedFont(StandardFonts.HelveticaBold);

  let page = pdf.addPage([595.28, 841.89]);
  const { width, height } = page.getSize();
  const margin = 38;
  const contentWidth = width - margin * 2;
  let y = height - margin;

  const ensureSpace = (needed: number) => {
    if (y - needed < margin + 28) {
      page = pdf.addPage([595.28, 841.89]);
      y = height - margin;
    }
  };

  page.drawRectangle({ x: margin, y: y - 48, width: contentWidth, height: 48, color: rgb(0.08, 0.14, 0.25) });
  page.drawText(sanitizePdfText(row.title).slice(0, 74), {
    x: margin + 12,
    y: y - 22,
    size: 12,
    font: fontBold,
    color: rgb(1, 1, 1),
  });
  page.drawText(
    sanitizePdfText(`PYQ-Powered Predicted Paper · Time: ${row.duration_minutes} min · Max Marks: ${row.total_marks} · MECHSTUDY OS`),
    { x: margin + 12, y: y - 38, size: 8, font: fontReg, color: rgb(0.72, 0.85, 1) },
  );
  y -= 64;

  for (const q of questions) {
    ensureSpace(58);
    const tierLabel = q.tier === 'TIER_1' ? 'Tier 1 >=90%' : q.tier === 'TIER_2' ? 'Tier 2 80-89%' : 'Tier 3 Challenge';
    const meta = `Q${q.number} [${q.marks}M] · ${q.probabilityScore}% Likely (${tierLabel}${q.appearances > 0 ? `, Appeared ${q.appearances}x` : ''})`;
    page.drawText(sanitizePdfText(meta), {
      x: margin,
      y,
      size: 8.5,
      font: fontBold,
      color: q.tier === 'TIER_1' ? rgb(0.08, 0.45, 0.24) : rgb(0.15, 0.3, 0.65),
    });
    y -= 13;

    for (const line of wrapLinesPdf(q.questionText, fontReg, 9.5, contentWidth - 12)) {
      ensureSpace(14);
      page.drawText(line, { x: margin + 8, y, size: 9.5, font: fontReg, color: rgb(0.1, 0.1, 0.12) });
      y -= 12;
    }

    if (Array.isArray(q.options) && q.options.length > 0) {
      for (let oi = 0; oi < q.options.length; oi++) {
        ensureSpace(13);
        const optText = `(${String.fromCharCode(65 + oi)}) ${q.options[oi]}`;
        for (const line of wrapLinesPdf(optText, fontReg, 8.5, contentWidth - 22)) {
          page.drawText(line, { x: margin + 16, y, size: 8.5, font: fontReg, color: rgb(0.25, 0.25, 0.3) });
          y -= 11;
        }
      }
    }
    y -= 8;
  }

  const pages = pdf.getPageCount();
  for (let i = 0; i < pages; i++) {
    pdf.getPage(i).drawText(`Page ${i + 1} of ${pages} · MECHSTUDY OS PYQ Exam Predictor`, {
      x: margin,
      y: 18,
      size: 7.5,
      font: fontReg,
      color: rgb(0.5, 0.5, 0.55),
    });
  }

  await mkdir(dirname(savePath), { recursive: true });
  await writeFile(savePath, await pdf.save());
  return savePath;
}
