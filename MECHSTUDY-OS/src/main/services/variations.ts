import { all, get, getDb } from '../db';
import { getEffectiveApiKey, getGeminiClient, normalizeGeminiModel } from './ai/gemini';
import { retryGeminiOperation, formatReadableGeminiError } from './ai/geminiHelpers';
import { safeParseGeminiJson } from './ai/jsonSafe';
import { getAiSettings } from './ai/settings';
import { isExcludedTechCommSubject } from './examPredictorHelpers';
import { awardXp } from './gamification';
import { autoCompleteTasksForPracticeOrExam } from './study';
import { evaluateToNumber } from '../../shared/mathExpr';
import {
  insertPracticeVariationInDb,
  mapVariationRow,
  verifyVariationAnswerInDb,
} from './variationsHelpers';
import type {
  SimilarVariationRecord,
  SimilarVariationRequest,
  VerifyVariationAnswerResult,
} from '../../shared/types';

export async function generateSimilarVariation(req: SimilarVariationRequest): Promise<SimilarVariationRecord> {
  const examType: 'RTU' | 'GATE' = req.examType === 'GATE' ? 'GATE' : 'RTU';
  if (isExcludedTechCommSubject(null, req.subjectName)) {
    throw new Error('Technical Communication is excluded.');
  }

  const apiKey = getEffectiveApiKey();
  if (!apiKey) {
    throw new Error('Google AI Studio API Key is required to generate Similar Numerical Variations.');
  }

  const ai = getGeminiClient(apiKey);
  const preferredModel = normalizeGeminiModel(getAiSettings().selectedModel);

  const prompt = `You are a Mechanical Engineering Professor (${examType} exam pattern).
A student missed or practiced the problem below and wants a BRAND NEW variation testing the EXACT SAME engineering concept/governing law, but with completely DIFFERENT numbers, geometry, or boundary conditions so they cannot rely on memory.

SUBJECT: ${req.subjectName || 'Mechanical Engineering'}
ORIGINAL QUESTION:
${req.questionText}
${req.answerKey ? `ORIGINAL ANSWER: ${req.answerKey}` : ''}
${req.solutionText ? `ORIGINAL SOLUTION HINT: ${req.solutionText.slice(0, 600)}` : ''}

REQUIREMENTS:
1. Prefer numerical ("numerical") with unambiguous SI calculation, OR MCQ if the original is purely conceptual with numerical choices.
2. Solve your newly created problem completely first so "answerKey", "natRangeStart", "natRangeEnd" (±2% tolerance), and "solutionText" match 100% accurately.
3. Escape EVERY LaTeX backslash inside JSON strings as double backslashes (\\\\frac, \\\\sigma).

Return ONLY valid JSON:
{
  "questionText": "Complete new variation statement with clear numerical inputs...",
  "questionType": "numerical",
  "options": [],
  "answerKey": "42.5",
  "natRangeStart": 41.65,
  "natRangeEnd": 43.35,
  "unit": "MPa",
  "hintText": "Remember to convert diameter mm to m before calculating polar moment J.",
  "solutionText": "Step-by-step SI solution with KaTeX math..."
}`;

  try {
    const resp = await retryGeminiOperation(
      (model) =>
        ai.models.generateContent({
          model,
          contents: [{ role: 'user', parts: [{ text: prompt }] }],
          config: {
            temperature: 0.35,
            maxOutputTokens: 3072,
            responseMimeType: 'application/json',
          },
        }),
      {
        preferredModel,
        timeoutMs: 45_000,
        maxRetriesPerModel: 2,
        label: 'Similar numerical variation generation',
      },
    );

    const parsed = safeParseGeminiJson<any>(resp.text || '{}');
    const qText = String(parsed?.questionText || '').trim();
    const ansKey = String(parsed?.answerKey || '').trim();
    if (!qText || !ansKey) {
      throw new Error('Gemini returned an incomplete variation without question text or answer key.');
    }

    const numAns = parseFloat(ansKey.replace(/,/g, ''));
    const rangeStart =
      parsed?.natRangeStart != null && Number.isFinite(Number(parsed.natRangeStart))
        ? Number(parsed.natRangeStart)
        : Number.isFinite(numAns)
          ? Number((numAns * 0.98).toFixed(4))
          : null;
    const rangeEnd =
      parsed?.natRangeEnd != null && Number.isFinite(Number(parsed.natRangeEnd))
        ? Number(parsed.natRangeEnd)
        : Number.isFinite(numAns)
          ? Number((numAns * 1.02).toFixed(4))
          : null;

    let subjectId = req.subjectId ?? null;
    if (!subjectId && req.subjectName) {
      const sub = get<{ id: number }>(
        `SELECT s.id FROM subjects s
         JOIN syllabus_versions v ON v.id = s.version_id
         WHERE v.exam_type = ? AND LOWER(s.name) LIKE LOWER(?) LIMIT 1`,
        examType,
        `%${req.subjectName}%`,
      );
      if (sub) subjectId = Number(sub.id);
    }

    return insertPracticeVariationInDb(getDb(), {
      examType,
      subjectId,
      subjectName: req.subjectName || 'Mechanical Engineering',
      topicId: req.topicId ?? null,
      sourceKind: req.sourceKind,
      sourceRefId: req.sourceRefId ?? null,
      originalQuestion: req.questionText,
      questionText: qText,
      questionType: String(parsed?.questionType || 'numerical'),
      options: Array.isArray(parsed?.options) ? parsed.options.map(String) : [],
      answerKey: ansKey,
      natRangeStart: rangeStart,
      natRangeEnd: rangeEnd,
      unit: parsed?.unit ? String(parsed.unit) : null,
      hintText: parsed?.hintText ? String(parsed.hintText) : null,
      solutionText: String(parsed?.solutionText || '').trim() || `Expected answer: ${ansKey}`,
    });
  } catch (err) {
    throw new Error(`Could not generate similar variation: ${formatReadableGeminiError(err)}`);
  }
}

export function verifySimilarVariationAnswer(
  variationId: number,
  studentAnswer: string,
): VerifyVariationAnswerResult {
  const res = verifyVariationAnswerInDb(getDb(), Number(variationId), studentAnswer, evaluateToNumber);
  let xpAwarded = 0;
  if (res.isCorrect) {
    xpAwarded = 20;
    awardXp(xpAwarded, res.variation.exam_type);
    autoCompleteTasksForPracticeOrExam({
      subjectId: res.variation.subject_id ?? null,
      examMode: res.variation.exam_type,
    });
  }
  return {
    ...res,
    xpAwarded,
  };
}

export function listSimilarVariations(examType?: 'RTU' | 'GATE', limit = 25): SimilarVariationRecord[] {
  if (examType) {
    return all<any>(
      'SELECT * FROM practice_variations WHERE exam_type = ? ORDER BY id DESC LIMIT ?',
      examType,
      limit,
    ).map(mapVariationRow);
  }
  return all<any>('SELECT * FROM practice_variations ORDER BY id DESC LIMIT ?', limit).map(mapVariationRow);
}
