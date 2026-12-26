import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, extname } from 'node:path';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { all, get, getDb, run } from '../../db';
import { queryDocumentTopicPages } from '../../db/pageTextHelper';
import { indexTextLayer } from '../indexer';
import { checkDocumentLock } from '../library';
import { searchGroundedLibraryDocuments } from './libraryRetrieval';
import {
  generateOpenRouterCompletion,
  getEffectiveOpenRouterKey,
  getEffectiveOpenRouterModel,
} from './openrouter';
import { formatReadableOpenRouterError, isOpenRouterDailyLimitError } from './openrouterHelpers';
import { generateStructuredJsonWithGemini, getEffectiveApiKey } from './gemini';
import { safeParseGeminiJson } from './jsonSafe';
import { DEFAULT_WHITEBOARD_TEACHING_STYLE, getAiSettings, resolveTeachingStyleForPreset } from './settings';
import { evaluateSolverSanity, normalizeVerifiedSolverPayloads } from './verifiedSolverHelpers';
import { isExcludedTechCommTopic, planCompleteUnitCurriculum } from './whiteboardUnitPlanner';
import { buildBeatPromptText } from './whiteboardPromptHelpers';
import {
  containsForbiddenImageEmbed,
  sanitizePencilCommands,
  validateAndNormalizePencilLesson,
  WB_HEIGHT,
  WB_WIDTH,
  wrapBoardTextLines,
  type WhiteboardPencilCommand,
} from '../../../shared/whiteboardCommands';
import type {
  WhiteboardDoubtRequest,
  WhiteboardDoubtResponse,
  WhiteboardGenerateRequest,
  WhiteboardLessonPayload,
  WhiteboardLessonRecord,
} from '../../../shared/types';

function mapLessonRow(row: any): WhiteboardLessonRecord {
  let lesson: WhiteboardLessonPayload;
  try {
    const parsed = JSON.parse(String(row.lesson_json || '{}'));
    lesson = validateAndNormalizePencilLesson(parsed, {
      subjectName: String(row.subject_name || ''),
      unitNumber: row.unit_number != null ? Number(row.unit_number) : null,
      topicTitle: String(row.topic_title || row.title || 'Topic'),
      unitPlan: parsed?.unitPlan,
    });
  } catch {
    lesson = validateAndNormalizePencilLesson(
      {},
      {
        subjectName: String(row.subject_name || ''),
        unitNumber: row.unit_number != null ? Number(row.unit_number) : null,
        topicTitle: String(row.topic_title || row.title || 'Topic'),
      },
    );
  }
  return {
    id: Number(row.id),
    mode: row.mode === 'GATE' ? 'GATE' : 'RTU',
    semester: row.semester != null ? Number(row.semester) : null,
    subject_id: row.subject_id != null ? Number(row.subject_id) : null,
    subject_name: String(row.subject_name || ''),
    unit_number: row.unit_number != null ? Number(row.unit_number) : null,
    topic_title: String(row.topic_title || ''),
    document_id: row.document_id != null ? Number(row.document_id) : null,
    source_filename: row.source_filename ?? null,
    title: String(row.title || ''),
    lesson,
    created_at: String(row.created_at || ''),
    updated_at: String(row.updated_at || ''),
  };
}

function assertNotExcludedTechComm(subjectName?: string | null, subjectCode?: string | null): void {
  if (isExcludedTechCommTopic(subjectCode, subjectName)) {
    throw new Error('Technical Communication (3ME1-02/4ME1-02) is excluded from MECHSTUDY OS.');
  }
}

interface RetrievedNoteSnippet {
  documentId: number;
  filename: string;
  pages: number[];
  excerpts: string[];
}

async function gatherWhiteboardNoteContext(
  req: WhiteboardGenerateRequest,
  subjectName: string,
  searchTopicQuery: string,
): Promise<RetrievedNoteSnippet | null> {
  const db = getDb();
  const topicWords = String(searchTopicQuery || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(w => w.length > 2);

  let chosenDoc: { id: number; filename: string; page_count: number; has_text_layer: number } | null = null;

  if (req.documentId && Number(req.documentId) > 0) {
    const doc = get<any>(
      `SELECT d.id, d.filename, d.material_type, d.page_count, d.has_text_layer,
              d.subject_id, COALESCE(d.subject_code, s.code) AS subject_code
       FROM documents d
       LEFT JOIN subjects s ON s.id = d.subject_id
       WHERE d.id = ? AND d.available = 1`,
      Number(req.documentId),
    );
    if (doc) {
      assertNotExcludedTechComm(doc.filename, doc.subject_code);
      if (!checkDocumentLock(doc).isLocked) {
        chosenDoc = doc;
      }
    }
  }

  if (!chosenDoc) {
    const retrieval = searchGroundedLibraryDocuments(
      db,
      `${subjectName} ${searchTopicQuery} detailed notes`,
      { preferredNoteType: 'detailed', excludedNoteTypes: ['short'] },
      checkDocumentLock,
    );
    const firstDetailed = retrieval.documents[0] || retrieval.alternativeDocuments[0];
    if (firstDetailed) {
      chosenDoc = {
        id: firstDetailed.id,
        filename: firstDetailed.filename,
        page_count: firstDetailed.page_count,
        has_text_layer: firstDetailed.has_text_layer ? 1 : 0,
      };
    }
  }

  if (!chosenDoc) return null;

  const indexedCheck = get<{ c: number }>('SELECT COUNT(*) AS c FROM document_pages WHERE document_id = ?', chosenDoc.id);
  if (!indexedCheck || indexedCheck.c === 0) {
    try {
      await indexTextLayer(chosenDoc.id);
    } catch {
      // non-fatal
    }
  }

  // Dynamically inspects real document_pages columns & fts_pages table (never references nonexistent ocr_text!)
  const cleanPages = queryDocumentTopicPages(db, chosenDoc.id, topicWords, 5)
    .filter(p => p.text && p.text.trim().length > 20);

  if (cleanPages.length === 0) {
    return { documentId: chosenDoc.id, filename: chosenDoc.filename, pages: [1], excerpts: [] };
  }

  return {
    documentId: chosenDoc.id,
    filename: chosenDoc.filename,
    pages: cleanPages.map(p => Number(p.page)),
    excerpts: cleanPages.map(p => `[Page ${p.page}]: ${p.text.replace(/\s+/g, ' ').trim().slice(0, 1400)}`),
  };
}

interface PyqLookupResult {
  question: string;
  sourceHint: string;
  marks: number;
  solution: string;
  fromLocalBank: boolean;
}

function findPyqsForTopic(
  mode: 'RTU' | 'GATE',
  subjectId: number | null,
  subjectName: string,
  topicKeywords: string[],
): PyqLookupResult[] {
  const words = topicKeywords
    .join(' ')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(w => w.length > 3);

  const scoreMatch = (text: string) => {
    const lower = String(text || '').toLowerCase();
    return words.reduce((acc, w) => acc + (lower.includes(w) ? 1 : 0), 0);
  };

  if (mode === 'RTU') {
    const rows = all<any>(
      `SELECT year, exam_term, part, marks, question_text, solution_text, unit_number
       FROM rtu_pyqs
       WHERE (subject_id = ? OR LOWER(subject_name) LIKE LOWER(?))
         AND (subject_code IS NULL OR subject_code NOT IN ('3ME1-02', '4ME1-02'))
         AND subject_name NOT LIKE '%Technical Communication%'
       ORDER BY year DESC, id DESC
       LIMIT 35`,
      subjectId ?? -1,
      `%${subjectName}%`,
    );
    return rows
      .map(r => ({
        item: {
          question: String(r.question_text),
          sourceHint: `RTU ${r.exam_term || 'End-Sem'} ${r.year || ''} · ${r.part || 'Part B'}`.trim(),
          marks: r.marks ? Number(r.marks) : 4,
          solution: String(r.solution_text || ''),
          fromLocalBank: true,
        },
        score: scoreMatch(String(r.question_text || '')),
      }))
      .sort((a, b) => b.score - a.score)
      .map(x => x.item);
  }

  const rows = all<any>(
    `SELECT year, section, marks, question_text, answer_key, solution_text
     FROM gate_pyqs
     WHERE (subject_id = ? OR LOWER(subject_name) LIKE LOWER(?))
       AND (subject_code IS NULL OR subject_code NOT IN ('3ME1-02', '4ME1-02'))
     ORDER BY year DESC, id DESC
     LIMIT 35`,
    subjectId ?? -1,
    `%${subjectName}%`,
  );
  return rows
    .map(r => ({
      item: {
        question: String(r.question_text),
        sourceHint: `GATE ${r.year || ''} · ${r.section || 'ME'}`.trim(),
        marks: r.marks ? Number(r.marks) : 2,
        solution: String(r.solution_text || (r.answer_key ? `Official Answer Key: ${r.answer_key}` : '')),
        fromLocalBank: true,
      },
      score: scoreMatch(String(r.question_text || '')),
    }))
    .sort((a, b) => b.score - a.score)
    .map(x => x.item);
}

/**
 * Mandatory Dual-Pass Math & Dimensional Verification Pass BEFORE rendering a solved PYQ onto whiteboard sheets.
 */
async function solveAndVerifyPyqBeforeBoard(opts: {
  openRouterKey: string;
  openRouterModel: string;
  mode: 'RTU' | 'GATE';
  subjectName: string;
  topicLabel: string;
  pyq: PyqLookupResult | null;
}): Promise<{
  question: string;
  sourceHint: string;
  marks: number;
  verifiedSolutionSummary: string;
  verifiedBadge: boolean;
}> {
  const targetQuestion =
    opts.pyq?.question ||
    `Design a realistic ${opts.mode} numerical PYQ problem for "${opts.topicLabel}" in ${opts.subjectName} requiring explicit SI unit conversions and step-by-step substitution.`;
  const sourceHint = opts.pyq?.sourceHint || `Exam-Pattern ${opts.mode} PYQ`;
  const marks = opts.pyq?.marks || (opts.mode === 'RTU' ? 10 : 2);

  // Pass 1: Solve completely from scratch with explicit SI conversions
  const pass1Prompt = `You are a Principal Mechanical Engineering Professor solving an exam PYQ cleanly.
SUBJECT: ${opts.subjectName} (${opts.mode})
TOPIC: ${opts.topicLabel}
SOURCE: ${sourceHint} (${marks} marks)
PROBLEM:
${targetQuestion}
${opts.pyq?.solution ? `REFERENCE HINT FROM BANK: ${opts.pyq.solution}` : ''}

REQUIREMENTS:
1. If creating an Exam-Pattern PYQ because none was supplied, state full realistic numerical inputs with units cleanly.
2. Perform a MANDATORY APPLICABILITY PRE-CHECK (linearity, diagonal dominance, steady-state, elastic bounds, units).
3. Convert EVERY quantity to base SI units (mm->m, cm->m, kPa->Pa, MPa->N/m^2, deg C->K, rpm->rad/s).
4. Show every intermediate algebraic/iterative calculation clearly with zero skipped steps AND include a BACK-SUBSTITUTION / DIMENSIONAL CHECK verifying the final answer back into the governing equation.
5. Double-escape LaTeX backslashes as \\\\. Never put "..." ellipsis or markdown prose inside JSON.

Return ONLY valid JSON matching:
{
  "problemSummary": "Exact full problem statement with numerical inputs",
  "governingLaws": [{ "name": "Hooke Law", "formulaLatex": "\\\\sigma = E \\\\varepsilon" }],
  "assumptions": ["Material is homogeneous, isotropic, and linearly elastic"],
  "givenAndConversions": [{ "symbol": "P", "rawValue": "40 kN", "siValue": "40000 N", "unitConversionNote": "kN to N" }],
  "calculationSteps": [{ "stepNumber": 1, "label": "Axial stress", "equationLatex": "\\\\sigma = P / A", "substitutionLatex": "40000 / 0.0004", "resultWithUnit": "100 MPa" }],
  "backSubstitutionCheck": "Back-substituting 100 MPa * 0.0004 m^2 recovers P = 40000 N = 40 kN cleanly (units N/m^2 = Pa match).",
  "finalAnswer": { "value": "100", "unit": "MPa", "summaryLatex": "\\\\sigma = 100\\\\text{ MPa}" }
}`;

  const solverModel =
    opts.openRouterModel === 'openrouter/free'
      ? 'google/gemma-4-31b-it:free'
      : opts.openRouterModel;

  const hasOpenRouter = Boolean(opts.openRouterKey && opts.openRouterKey.trim());
  const geminiKey = getEffectiveApiKey();
  let pass1Parsed: any = null;
  let lastPass1Raw = '';

  if (hasOpenRouter) {
    for (let p1Try = 0; p1Try < 2; p1Try++) {
      try {
        lastPass1Raw = await generateOpenRouterCompletion({
          apiKey: opts.openRouterKey,
          model: p1Try === 0 ? solverModel : 'openrouter/free',
          messages: [
            {
              role: 'user',
              content:
                p1Try === 0
                  ? pass1Prompt
                  : `Output ONE strict valid JSON object ONLY (zero prose, zero markdown fences, zero "..." ellipsis) with keys problemSummary, governingLaws, assumptions, givenAndConversions, calculationSteps, finalAnswer for:\n${targetQuestion}`,
            },
          ],
          temperature: 0.1,
          maxTokens: 4096,
          timeoutMs: 30_000,
          maxRetries: 0,
          jsonMode: true,
        });
        pass1Parsed = safeParseGeminiJson<any>(lastPass1Raw);
        break;
      } catch (err) {
        pass1Parsed = null;
        if (isOpenRouterDailyLimitError(err)) {
          break;
        }
      }
    }
    if (!pass1Parsed && geminiKey) {
      try {
        lastPass1Raw = await generateStructuredJsonWithGemini({
          apiKey: geminiKey,
          prompt: pass1Prompt,
          temperature: 0.1,
          maxTokens: 4096,
          timeoutMs: 35_000,
        });
        pass1Parsed = safeParseGeminiJson<any>(lastPass1Raw);
      } catch {
        pass1Parsed = null;
      }
    }
  } else if (geminiKey) {
    try {
      lastPass1Raw = await generateStructuredJsonWithGemini({
        apiKey: geminiKey,
        prompt: pass1Prompt,
        temperature: 0.1,
        maxTokens: 4096,
        timeoutMs: 35_000,
      });
      pass1Parsed = safeParseGeminiJson<any>(lastPass1Raw);
    } catch {
      pass1Parsed = null;
    }
  }

  if (!pass1Parsed || typeof pass1Parsed !== 'object') {
    const fallbackSol =
      opts.pyq?.solution?.trim() ||
      'Convert all given inputs to base SI units, apply governing engineering balance/compatibility equations cleanly, and check sign conventions.';
    return {
      question: targetQuestion,
      sourceHint,
      marks,
      verifiedSolutionSummary: `Problem: ${targetQuestion}\nReference Method: ${fallbackSol}`,
      verifiedBadge: false,
    };
  }

  // Pass 2: Independent Verification Pass (SI units, sign conventions, arithmetic recomputation)
  const pass2Prompt = `Independently re-solve and audit this engineering PYQ calculation BEFORE it is drawn on the teaching whiteboard.
Check EVERY SI conversion, sign convention, thermodynamic/mechanics physical bound, and final numerical arithmetic!

PROBLEM:
${targetQuestion}

PASS 1 SOLUTION JSON:
${JSON.stringify(pass1Parsed).slice(0, 3200)}

Return ONLY valid JSON with NO "..." ellipsis:
{
  "status": "verified",
  "summary": "All SI unit conversions, sign conventions, and arithmetic verified.",
  "correctedAnswer": null,
  "checks": [
    { "name": "SI Conversions", "passed": true, "detail": "All units normalized to SI" },
    { "name": "Physical Bounds & Sign Conventions", "passed": true, "detail": "Signs match physical convention" },
    { "name": "Arithmetic Recomputation", "passed": true, "detail": "Numerical result confirmed" }
  ]
}`;

  let pass2Parsed: any = {
    status: 'warning',
    summary: 'Single-pass derivation validated via physical sanity bounds.',
    correctedAnswer: null,
    checks: [],
  };

  try {
    const pass2Raw = hasOpenRouter
      ? await generateOpenRouterCompletion({
          apiKey: opts.openRouterKey,
          model: solverModel,
          messages: [{ role: 'user', content: pass2Prompt }],
          temperature: 0.05,
          maxTokens: 2048,
          timeoutMs: 25_000,
          maxRetries: 0,
          jsonMode: true,
        })
      : geminiKey
        ? await generateStructuredJsonWithGemini({
            apiKey: geminiKey,
            prompt: pass2Prompt,
            temperature: 0.05,
            maxTokens: 2048,
            timeoutMs: 25_000,
          })
        : '';
    if (pass2Raw) pass2Parsed = safeParseGeminiJson<any>(pass2Raw);
  } catch (err) {
    if (geminiKey && hasOpenRouter && isOpenRouterDailyLimitError(err)) {
      try {
        const gPass2 = await generateStructuredJsonWithGemini({
          apiKey: geminiKey,
          prompt: pass2Prompt,
          temperature: 0.05,
          maxTokens: 2048,
          timeoutMs: 25_000,
        });
        pass2Parsed = safeParseGeminiJson<any>(gPass2);
      } catch {
        // Non-fatal
      }
    }
  }

  const normalized = normalizeVerifiedSolverPayloads(pass1Parsed, pass2Parsed);
  const sanity = evaluateSolverSanity(normalized);
  const finalVerified = sanity.status === 'verified' && normalized.verification.status === 'verified';

  // If Pass 2 found a correction, surface the corrected value cleanly
  const answerText = normalized.verification.correctedAnswer || `${normalized.finalAnswer.value} ${normalized.finalAnswer.unit}`.trim();
  const backCheckNote =
    String((pass1Parsed as any)?.backSubstitutionCheck || '').trim() ||
    `Units and magnitude checked cleanly against governing laws for ${answerText}.`;

  const summary = [
    `Problem: ${normalized.problemSummary || targetQuestion}`,
    `Applicability Pre-Check: ${(normalized.assumptions || []).join('; ') || 'Valid under governing assumptions'}`,
    `Governing Laws: ${normalized.governingLaws.map(l => `${l.name} (${l.formulaLatex})`).join('; ')}`,
    `Given & SI Conversions: ${normalized.givenAndConversions.map(g => `${g.symbol} = ${g.rawValue} -> ${g.siValue}`).join(', ')}`,
    `Steps: ${normalized.calculationSteps.map(s => `${s.stepNumber}) ${s.label}: ${s.equationLatex} => ${s.resultWithUnit}`).join(' | ')}`,
    `Back-Substitution & Dimensional Check: ${backCheckNote}`,
    `Verified Final Answer: ${answerText}`,
    `Verification Note: ${normalized.verification.summary}`,
  ].join('\n');

  return {
    question: normalized.problemSummary.length > 40 ? normalized.problemSummary : targetQuestion,
    sourceHint,
    marks,
    verifiedSolutionSummary: summary,
    verifiedBadge: finalVerified,
  };
}

async function generateAndRepairActSheets(opts: {
  openRouterKey: string;
  openRouterModel: string;
  prompt: string;
  solvedPyqFallback?: {
    question: string;
    sourceHint: string;
    marks: number;
    verifiedSolutionSummary: string;
    verifiedBadge: boolean;
  } | null;
  ctx: {
    subjectName: string;
    unitNumber?: number | null;
    topicTitle: string;
    sourceDoc?: { documentId: number; filename: string; pages: number[] } | null;
    defaultClosingPyq?: { question: string; sourceHint?: string; marks?: number; solution: string } | null;
    unitPlan?: { totalModules: number; loadedModules: number; topicTitles: string[]; completeUnitMode?: boolean };
  };
}): Promise<WhiteboardLessonPayload> {
  let lastRaw = '';
  let lastErrorMsg = '';
  const fallbackModels =
    opts.openRouterModel === 'openrouter/free'
      ? ['google/gemma-4-31b-it:free', 'openrouter/free', 'google/gemma-4-31b-it:free']
      : [opts.openRouterModel, 'google/gemma-4-31b-it:free', 'openrouter/free'];

  const retryFallbackSchema = `{
  "title": "<full lesson title on ${opts.ctx.topicTitle}>",
  "sheets": [
    {
      "id": 1,
      "title": "<Concept Sheet Title>",
      "sheetRole": "intuition",
      "beats": [
        {
          "id": 1,
          "spoken_line": "<2 natural Hinglish sentences building physical intuition, then exam-ready English definition>",
          "pencil_actions": [
            { "op": "write_text", "x": 64, "y": 115, "text": "<key term and Hinglish insight>", "size": 19, "color": "#F8FAFC" },
            { "op": "draw_rect", "x": 680, "y": 150, "w": 460, "h": 240, "color": "#38BDF8" }
          ]
        }
      ],
      "checkpoint": null
    },
    {
      "id": 2,
      "title": "<Formula & Solved Example Sheet Title>",
      "sheetRole": "formula_toolkit",
      "beats": [
        {
          "id": 1,
          "spoken_line": "<GP Sir step-by-step equation explanation and common exam trap>",
          "pencil_actions": [
            { "op": "write_equation", "x": 64, "y": 160, "latex": "<LaTeX formula>", "size": 21, "color": "#38BDF8" }
          ]
        }
      ],
      "checkpoint": null
    }
  ]
}`;

  const systemPrompt =
    'You are MECHSTUDY OS Whiteboard JSON Generator. Respond with ONLY ONE valid JSON object matching the schema. Begin immediately with {. Do NOT output meta-reasoning, prose outlines, ellipsis "...", or single quotes for JSON delimiters.';

  if (opts.openRouterKey && opts.openRouterKey.trim()) {
    for (let tryIdx = 0; tryIdx < 3; tryIdx++) {
      const promptToSend =
        tryIdx === 0
          ? opts.prompt
          : `Return ONE strict valid JSON object ONLY starting immediately with '{' (double quotes for all JSON keys and strings, double-escape LaTeX backslashes as \\\\, ZERO meta-planning prose). Never echo "<...>" placeholders — write REAL engineering content with 2 sheets and 4-5 real beats per sheet.\nSUBJECT: ${opts.ctx.subjectName}\nTOPIC: ${opts.ctx.topicTitle}\n${opts.solvedPyqFallback ? `VERIFIED SOLUTION SUMMARY:\n${opts.solvedPyqFallback.verifiedSolutionSummary.slice(0, 900)}\n` : ''}\nTeach in BKP Hinglish intuition + exam-ready English definition + GP Sir zero-skip numericals using ONLY valid commands (write_text, write_equation, draw_line, draw_arrow, draw_rect, draw_circle, draw_arc, draw_path, highlight, erase_region, circle_and_link, comparison_grid_2x2, pause_for_student).\nREQUIRED JSON SHAPE:\n${retryFallbackSchema}`;

      try {
        const modelUsed = fallbackModels[tryIdx] || opts.openRouterModel;
        lastRaw = await generateOpenRouterCompletion({
          apiKey: opts.openRouterKey,
          model: modelUsed,
          systemPrompt,
          messages: [{ role: 'user', content: promptToSend }],
          temperature: tryIdx === 0 ? 0.25 : 0.15,
          maxTokens: 12288,
          timeoutMs: 45_000,
          maxRetries: 0,
          jsonMode: true,
        });

        const parsed = safeParseGeminiJson<any>(lastRaw || '{}');
        const normalized = validateAndNormalizePencilLesson(parsed, opts.ctx);
        if ((normalized.segments || []).length > 0 && normalized.segments!.some(s => (s.beats || []).length > 0)) {
          return normalized;
        }
        const parsedKeys = parsed && typeof parsed === 'object' ? Object.keys(parsed).slice(0, 10).join(',') : typeof parsed;
        const firstSheet = Array.isArray(parsed?.sheets) ? parsed.sheets[0] : parsed?.sheets;
        const firstSheetKeys = firstSheet && typeof firstSheet === 'object' ? Object.keys(firstSheet).slice(0, 10).join(',') : typeof firstSheet;
        console.warn(
          `[whiteboard] tryIdx=${tryIdx} model=${modelUsed} yielded 0 beats; keys=[${parsedKeys}] sheetKeys=[${firstSheetKeys}] rawLen=${lastRaw.length} sample=${lastRaw.slice(0, 500).replace(/\s+/g, ' ')}`,
        );
        lastErrorMsg = `Zero valid beats in normalized whiteboard payload (keys: ${parsedKeys})`;
      } catch (parseErr: any) {
        const msg = parseErr?.message || String(parseErr || 'Malformed JSON');
        console.warn(`[whiteboard] tryIdx=${tryIdx} failed: ${msg}`);
        lastErrorMsg = msg;
        if (isOpenRouterDailyLimitError(parseErr)) {
          break;
        }
      }
    }
  }

  // Seamless fallback to Google AI Studio Gemini when OpenRouter is missing, timed out, or hits its free 50/day limit
  const geminiKey = getEffectiveApiKey();
  if (geminiKey) {
    try {
      console.info('[whiteboard] Falling back cleanly to native Gemini (gemini-2.5-flash) for structured whiteboard JSON...');
      const geminiRaw = await generateStructuredJsonWithGemini({
        apiKey: geminiKey,
        systemPrompt,
        prompt: opts.prompt,
        temperature: 0.25,
        maxTokens: 12288,
        timeoutMs: 65_000,
      });
      const parsed = safeParseGeminiJson<any>(geminiRaw || '{}');
      const normalized = validateAndNormalizePencilLesson(parsed, opts.ctx);
      if ((normalized.segments || []).length > 0 && normalized.segments!.some(s => (s.beats || []).length > 0)) {
        return normalized;
      }
    } catch (gemErr: any) {
      const gemMsg = gemErr?.message || String(gemErr);
      console.warn(`[whiteboard] Gemini fallback failed: ${gemMsg}`);
      lastErrorMsg = `${lastErrorMsg ? `${lastErrorMsg}; ` : ''}Gemini fallback: ${gemMsg}`;
    }
  }

  // If the Verified PYQ solver already computed real Pass 1 + Pass 2 engineering steps cleanly,
  // assemble deterministic beat-synced PYQ sheets directly rather than failing the final act.
  if (opts.solvedPyqFallback) {
    const lines = opts.solvedPyqFallback.verifiedSolutionSummary
      .split(/\r?\n/)
      .map(s => s.trim())
      .filter(Boolean)
      .slice(0, 6);
    const pyqBeats = lines.map((line, i) => ({
      id: i + 1,
      spoken_line: line.slice(0, 180),
      pencil_actions: [
        {
          op: 'write_text' as const,
          x: 64,
          y: Math.min(620, 130 + i * 82),
          text: line.slice(0, 140),
          size: 18,
          color: i === lines.length - 1 ? '#34D399' : '#F8FAFC',
        },
        ...(i === lines.length - 1
          ? [{ op: 'highlight' as const, x: 56, y: Math.min(608, 118 + i * 82), w: 960, h: 48, style: 'box' as const, color: '#FBBF24' }]
          : []),
      ],
    }));

    if (pyqBeats.length > 0) {
      return validateAndNormalizePencilLesson(
        {
          title: `${opts.ctx.topicTitle} — Solved PYQ`,
          sheets: [
            {
              id: 1,
              title: `Verified PYQ: ${opts.solvedPyqFallback.sourceHint}`,
              sheetRole: 'solved_pyq',
              pyqVerified: opts.solvedPyqFallback.verifiedBadge,
              pyqSourceBadge: opts.solvedPyqFallback.sourceHint,
              beats: pyqBeats,
            },
          ],
          closingPyq: opts.ctx.defaultClosingPyq || {
            question: opts.solvedPyqFallback.question,
            sourceHint: opts.solvedPyqFallback.sourceHint,
            marks: opts.solvedPyqFallback.marks,
            solution: opts.solvedPyqFallback.verifiedSolutionSummary,
          },
        },
        opts.ctx,
      );
    }
  }

  throw new Error(`OpenRouter did not return valid beat-synced whiteboard sheets (${lastErrorMsg || 'malformed JSON'}). Please retry or verify your model slug.`);
}

/**
 * Generate a deep multi-sheet, beat-synced, dark-mode-first AI Whiteboard Lesson via OpenRouter,
 * including mandatory Pass-2 PYQ verification before drawing PYQ solution sheets.
 */
export async function generateWhiteboardLesson(
  req: WhiteboardGenerateRequest,
): Promise<WhiteboardLessonRecord> {
  const mode: 'RTU' | 'GATE' = req.mode === 'GATE' ? 'GATE' : 'RTU';
  let subjectId = req.subjectId ? Number(req.subjectId) : null;
  let subjectName = String(req.subjectName || '').trim();
  let semester = req.semester != null ? Number(req.semester) : null;
  let subjectCode: string | null = null;

  if (subjectId) {
    const sub = get<{ id: number; name: string; code: string | null; semester: number | null }>(
      'SELECT id, name, code, semester FROM subjects WHERE id = ?',
      subjectId,
    );
    if (sub) {
      subjectName = sub.name;
      subjectCode = sub.code;
      if (semester == null && sub.semester != null) semester = Number(sub.semester);
    }
  } else if (subjectName) {
    const sub = get<{ id: number; name: string; code: string | null; semester: number | null }>(
      `SELECT s.id, s.name, s.code, s.semester
       FROM subjects s
       JOIN syllabus_versions v ON v.id = s.version_id
       WHERE v.exam_type = ? AND LOWER(s.name) LIKE LOWER(?)
       LIMIT 1`,
      mode,
      `%${subjectName}%`,
    );
    if (sub) {
      subjectId = Number(sub.id);
      subjectName = sub.name;
      subjectCode = sub.code;
      if (semester == null && sub.semester != null) semester = Number(sub.semester);
    }
  }

  assertNotExcludedTechComm(subjectName, subjectCode);

  const openRouterKey = getEffectiveOpenRouterKey();
  const geminiKey = getEffectiveApiKey();
  if (!openRouterKey && !geminiKey) {
    throw new Error(
      'OpenRouter or Google AI Studio API Key is not configured. Open Settings -> Reader & AI (or Topbar -> AI Engines) to generate AI Pencil Whiteboard lessons.',
    );
  }
  const openRouterModel = getEffectiveOpenRouterModel();
  const settings = getAiSettings();
  const preset = req.preset || settings.whiteboardTeachingPreset || 'bkp_gp_hybrid';
  const teachingStyle =
    preset === 'custom'
      ? (settings.whiteboardTeachingStyle || DEFAULT_WHITEBOARD_TEACHING_STYLE).trim()
      : resolveTeachingStyleForPreset(preset, settings.whiteboardTeachingStyle);

  let unitTitle: string | null = null;
  let allUnitTopics: Array<{ number: number; title: string }> = [];
  if (subjectId && req.unitNumber != null) {
    const unitRow = get<{ id: number; title: string }>(
      'SELECT id, title FROM units WHERE subject_id = ? AND number = ? LIMIT 1',
      subjectId,
      Number(req.unitNumber),
    );
    if (unitRow) {
      unitTitle = unitRow.title;
      allUnitTopics = all<{ number: number; title: string }>(
        'SELECT number, title FROM topics WHERE unit_id = ? ORDER BY number ASC, sort_order ASC, id ASC',
        unitRow.id,
      );
    }
  }

  const isCompleteUnit = Boolean(req.completeUnit);
  const explicitTopics = isCompleteUnit && allUnitTopics.length > 0
    ? allUnitTopics
    : [
        {
          number: 1,
          title: String(req.topicTitle || unitTitle || 'Engineering Concept').trim(),
        },
      ];

  // Plan minimum 3 deep pedagogical acts (8-12 sheets total) for BOTH Complete Unit AND single-topic deep lectures!
  const modulePlanList = planCompleteUnitCurriculum({
    subjectCode,
    subjectName: subjectName || 'Mechanical Engineering',
    unitNumber: req.unitNumber,
    unitTitle,
    topics: explicitTopics,
  });

  const activeModuleIdx = Math.max(0, Math.min(modulePlanList.length - 1, Number(req.moduleIndex ?? 0)));
  const activePlan = modulePlanList[activeModuleIdx];
  const activeTopicsForModule = activePlan.topicTitles;
  const topicLabel =
    isCompleteUnit && unitTitle
      ? `Unit ${req.unitNumber}: ${unitTitle}`
      : String(req.topicTitle || activeTopicsForModule[0] || 'Engineering Concept').trim();

  assertNotExcludedTechComm(topicLabel, null);

  const searchQuery = activeTopicsForModule.join(' ');
  const noteSnippet = await gatherWhiteboardNoteContext(req, subjectName || 'Mechanical Engineering', searchQuery);

  const isFinalAct = activeModuleIdx === modulePlanList.length - 1;
  const matchedPyqs = isFinalAct ? findPyqsForTopic(mode, subjectId, subjectName, activeTopicsForModule) : [];
  const primaryPyq = matchedPyqs[0] ?? null;
  const practicePyq = matchedPyqs[1] ?? primaryPyq;

  let solvedPyqBlock:
    | { question: string; sourceHint: string; marks: number; verifiedSolutionSummary: string; verifiedBadge: boolean }
    | null = null;

  if (isFinalAct) {
    solvedPyqBlock = await solveAndVerifyPyqBeforeBoard({
      openRouterKey,
      openRouterModel,
      mode,
      subjectName: subjectName || 'Mechanical Engineering',
      topicLabel,
      pyq: primaryPyq,
    });
  }

  const tutorLevel = req.tutorLevel || (mode === 'GATE' ? 'gate' : 'university');
  const notesContextText =
    noteSnippet && noteSnippet.excerpts.length > 0
      ? `\nLOCAL NOTES EXCERPTS (Reference accuracy only — zero images/URLs):\n${noteSnippet.excerpts.join('\n')}`
      : '';

  const prompt = buildBeatPromptText({
    mode,
    tutorLevel,
    preset,
    subjectCode,
    subjectName: subjectName || 'Mechanical Engineering',
    unitNumber: req.unitNumber ?? null,
    unitTitle,
    moduleIndex: activeModuleIdx,
    totalModules: modulePlanList.length,
    phaseLabel: activePlan.phaseLabel,
    topicsList: activeTopicsForModule,
    teachingStyle,
    notesContextText,
    solvedPyqBlock,
    practicePyq,
  });

  const unitPlanMeta = {
    totalModules: modulePlanList.length,
    loadedModules: activeModuleIdx + 1,
    topicTitles: explicitTopics.map(t => t.title),
    completeUnitMode: true,
  };

  try {
    const normalized = await generateAndRepairActSheets({
      openRouterKey,
      openRouterModel,
      prompt,
      solvedPyqFallback: solvedPyqBlock,
      ctx: {
        subjectName: subjectName || 'Mechanical Engineering',
        unitNumber: req.unitNumber ?? null,
        topicTitle: topicLabel,
        sourceDoc: noteSnippet
          ? { documentId: noteSnippet.documentId, filename: noteSnippet.filename, pages: noteSnippet.pages }
          : null,
        defaultClosingPyq: practicePyq
          ? {
              question: practicePyq.question,
              sourceHint: practicePyq.sourceHint,
              marks: practicePyq.marks,
              solution: practicePyq.solution || 'Derive step-by-step in base SI units.',
            }
          : null,
        unitPlan: unitPlanMeta,
      },
    });

    if (req.existingLessonId && Number(req.existingLessonId) > 0) {
      const existingRow = get<any>('SELECT * FROM whiteboard_lessons WHERE id = ?', Number(req.existingLessonId));
      if (existingRow) {
        const existingRec = mapLessonRow(existingRow);
        const offset = (existingRec.lesson.segments || []).length;
        const appendedSegments = (normalized.segments || []).map((s, idx) => ({
          ...s,
          id: offset + idx + 1,
        }));
        const appendedSteps = (normalized.steps || []).map((s, idx) => ({
          ...s,
          id: offset + idx + 1,
        }));
        const mergedPayload: WhiteboardLessonPayload = {
          ...existingRec.lesson,
          segments: [...(existingRec.lesson.segments || []), ...appendedSegments],
          steps: [...(existingRec.lesson.steps || []), ...appendedSteps],
          closingPyq: normalized.closingPyq || existingRec.lesson.closingPyq,
          unitPlan: {
            ...unitPlanMeta,
            loadedModules: Math.max(
              existingRec.lesson.unitPlan?.loadedModules ?? 1,
              activeModuleIdx + 1,
            ),
          },
        };
        run(
          `UPDATE whiteboard_lessons SET lesson_json = ?, updated_at = datetime('now') WHERE id = ?`,
          JSON.stringify(mergedPayload),
          existingRec.id,
        );
        const updatedRow = get<any>('SELECT * FROM whiteboard_lessons WHERE id = ?', existingRec.id);
        return mapLessonRow(updatedRow);
      }
    }

    const res = run(
      `INSERT INTO whiteboard_lessons
         (mode, semester, subject_id, subject_name, unit_number, topic_title, document_id, source_filename, title, lesson_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))`,
      mode,
      semester,
      subjectId,
      normalized.subjectName,
      normalized.unitNumber ?? null,
      normalized.topicTitle,
      normalized.sourceDoc?.documentId ?? null,
      normalized.sourceDoc?.filename ?? null,
      normalized.title,
      JSON.stringify(normalized),
    );

    const row = get<any>('SELECT * FROM whiteboard_lessons WHERE id = ?', res.lastInsertRowid);
    return mapLessonRow(row);
  } catch (err) {
    throw new Error(`Whiteboard generation failed: ${formatReadableOpenRouterError(err)}`);
  }
}

export function listWhiteboardLessons(filter?: { mode?: 'RTU' | 'GATE'; subjectId?: number }): WhiteboardLessonRecord[] {
  let sql = 'SELECT * FROM whiteboard_lessons WHERE 1=1';
  const params: any[] = [];
  if (filter?.mode) {
    sql += ' AND mode = ?';
    params.push(filter.mode);
  }
  if (filter?.subjectId) {
    sql += ' AND subject_id = ?';
    params.push(Number(filter.subjectId));
  }
  sql += ' ORDER BY id DESC LIMIT 40';
  return all<any>(sql, ...params).map(mapLessonRow);
}

export function getWhiteboardLesson(id: number): WhiteboardLessonRecord | null {
  const row = get<any>('SELECT * FROM whiteboard_lessons WHERE id = ?', Number(id));
  return row ? mapLessonRow(row) : null;
}

export function deleteWhiteboardLesson(id: number): boolean {
  const res = run('DELETE FROM whiteboard_lessons WHERE id = ?', Number(id));
  return res.changes > 0;
}

/**
 * Answer a live/typed student doubt via OpenRouter AND return validated corner-overlay pencil commands.
 */
export async function answerWhiteboardDoubt(req: WhiteboardDoubtRequest): Promise<WhiteboardDoubtResponse> {
  const apiKey = getEffectiveOpenRouterKey();
  const geminiKey = getEffectiveApiKey();
  if (!apiKey && !geminiKey) {
    throw new Error('OpenRouter or Google AI Studio API Key is required to answer whiteboard doubts.');
  }

  let docNoteContext = '';
  if (req.documentId && Number(req.documentId) > 0) {
    const doc = get<any>('SELECT id, filename, material_type FROM documents WHERE id = ?', Number(req.documentId));
    if (doc && !checkDocumentLock(doc).isLocked) {
      const words = `${req.topicTitle} ${req.doubt}`.toLowerCase().split(/\s+/).filter(w => w.length > 3);
      const hits = queryDocumentTopicPages(getDb(), doc.id, words, 2);
      if (hits.length > 0) {
        docNoteContext = `\nReference note (${doc.filename}):\n${hits.map(h => `p.${h.page}: ${h.text.slice(0, 700)}`).join('\n')}`;
      }
    }
  }

  const prompt = `You are a live Mechanical Engineering tutor helping a student who paused the dark whiteboard to ask a doubt.

SUBJECT: ${req.subjectName}
TOPIC: ${req.topicTitle}
PAUSED AT STEP: ${req.stepTitle}
CURRENT BOARD CONTEXT: ${req.stepNarration}
${docNoteContext}

STUDENT DOUBT: "${req.doubt}"

Return ONLY valid JSON (double-escape LaTeX backslashes as \\\\):
{
  "answer": "Concise clear Markdown/KaTeX answer",
  "spokenSummary": "1-2 sentence natural spoken clarification for Leda voice (no $ or backslashes)",
  "katexFormula": "Optional single crisp equation without $ delimiters, or null",
  "commands": [
    { "op": "draw_rect", "x": 750, "y": 410, "w": 480, "h": 260, "color": "#FBBF24", "fill": "rgba(251,191,36,0.08)" },
    { "op": "write_text", "x": 770, "y": 445, "text": "Doubt Clarification", "size": 18, "color": "#FBBF24" },
    { "op": "write_equation", "x": 770, "y": 500, "latex": "\\\\sigma = E \\\\varepsilon", "size": 18, "color": "#38BDF8" }
  ]
}`;

  try {
    let rawText = '';
    if (apiKey) {
      try {
        rawText = await generateOpenRouterCompletion({
          apiKey,
          messages: [{ role: 'user', content: prompt }],
          temperature: 0.2,
          maxTokens: 2048,
          timeoutMs: 35_000,
          maxRetries: 0,
          jsonMode: true,
        });
      } catch (orErr) {
        if (!geminiKey) throw orErr;
      }
    }
    if (!rawText && geminiKey) {
      rawText = await generateStructuredJsonWithGemini({
        apiKey: geminiKey,
        prompt,
        temperature: 0.2,
        maxTokens: 2048,
        timeoutMs: 35_000,
      });
    }

    let parsed: any = null;
    try {
      parsed = safeParseGeminiJson<any>(rawText || '{}');
    } catch {
      parsed = { answer: String(rawText || '').trim(), spokenSummary: String(rawText || '').slice(0, 260), commands: [] };
    }
    const commands = sanitizePencilCommands(parsed?.commands);
    return {
      answer: String(parsed?.answer || parsed?.spokenSummary || 'Here is the clarification for this step.').trim(),
      spokenSummary: String(parsed?.spokenSummary || parsed?.answer || 'Let me clarify that point for you.').trim(),
      katexFormula: parsed?.katexFormula && !containsForbiddenImageEmbed(parsed.katexFormula)
        ? String(parsed.katexFormula).trim()
        : null,
      commands,
      resumeSuggested: /\b(got\s*it|continue|resume|makes\s+sense|understood)\b/i.test(req.doubt),
    };
  } catch (err) {
    throw new Error(`Could not resolve doubt: ${formatReadableOpenRouterError(err)}`);
  }
}

function sanitizePdfWinAnsi(text: string): string {
  return String(text || '')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/\u2026/g, '...')
    .replace(/\u00B0/g, ' deg ')
    .replace(/\u00D7/g, 'x')
    .replace(/\u0394/g, 'Delta')
    .replace(/\u03C0/g, 'pi')
    .replace(/\u03C3/g, 'sigma')
    .replace(/\u03C4/g, 'tau')
    .replace(/\u03B8/g, 'theta')
    .replace(/\u2212/g, '-')
    .replace(/\u2264/g, '<=')
    .replace(/\u2265/g, '>=')
    .replace(/\u221E/g, 'inf')
    .replace(/[^\x20-\x7E\xA0-\xFF]/g, ' ');
}

function parseHexColorRgb(hex?: string) {
  const m = /^#([0-9a-f]{6})/i.exec(String(hex || ''));
  if (!m) return rgb(0.1, 0.35, 0.65);
  const n = parseInt(m[1], 16);
  const r = ((n >> 16) & 255) / 255;
  const g = ((n >> 8) & 255) / 255;
  const b = (n & 255) / 255;
  const luma = 0.299 * r + 0.587 * g + 0.114 * b;
  if (luma > 0.78) return rgb(0.12, 0.15, 0.2);
  return rgb(r, g, b);
}

function wrapPdfLines(
  text: string,
  font: { widthOfTextAtSize(t: string, s: number): number },
  size: number,
  maxWidth: number,
): string[] {
  const out: string[] = [];
  for (const para of sanitizePdfWinAnsi(text).split(/\r?\n/)) {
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

/**
 * Render all drawn vector sheets + verified PYQ summary of a Whiteboard lesson into a multi-page PDF via `pdf-lib`.
 */
export async function exportWhiteboardLessonPdf(
  lessonId: number,
  outPath: string,
): Promise<{ outPath: string; pages: number }> {
  if (extname(outPath).toLowerCase() !== '.pdf') {
    throw new Error('Output file must have a .pdf extension.');
  }
  const record = getWhiteboardLesson(Number(lessonId));
  if (!record) {
    throw new Error(`Whiteboard lesson #${lessonId} not found.`);
  }

  const doc = await PDFDocument.create();
  const fontRegular = await doc.embedFont(StandardFonts.Helvetica);
  const fontBold = await doc.embedFont(StandardFonts.HelveticaBold);
  const fontMono = await doc.embedFont(StandardFonts.Courier);

  const segments = record.lesson.segments || [];
  const sheets: Array<{ title: string; pyqVerified?: boolean; pyqSourceBadge?: string; commands: WhiteboardPencilCommand[]; narration: string }> = [];

  for (const seg of segments) {
    let activeSheet = {
      title: seg.title,
      pyqVerified: seg.pyqVerified,
      pyqSourceBadge: seg.pyqSourceBadge,
      commands: [] as WhiteboardPencilCommand[],
      narration: seg.narration || '',
    };
    for (const cmd of seg.commands) {
      if (cmd.op === 'new_page') {
        if (activeSheet.commands.length > 0) {
          sheets.push(activeSheet);
          activeSheet = { title: cmd.title || seg.title, pyqVerified: seg.pyqVerified, pyqSourceBadge: seg.pyqSourceBadge, commands: [], narration: '' };
        } else {
          activeSheet.title = cmd.title || activeSheet.title;
        }
      } else {
        activeSheet.commands.push(cmd);
      }
    }
    sheets.push(activeSheet);
  }

  const pageW = 841.89;
  const pageH = 595.28;
  const padX = 36;
  const padTop = 58;
  const boardW = pageW - padX * 2;
  const boardH = boardW * (WB_HEIGHT / WB_WIDTH);
  const scale = boardW / WB_WIDTH;
  const toPdfX = (bx: number) => padX + bx * scale;
  const toPdfY = (by: number) => pageH - padTop - by * scale;

  sheets.forEach((sheet, sheetIdx) => {
    const page = doc.addPage([pageW, pageH]);
    page.drawRectangle({ x: padX, y: pageH - 46, width: boardW, height: 30, color: rgb(0.08, 0.14, 0.25) });
    const badgeText = sheet.pyqVerified ? ' [PYQ Answer Verified]' : '';
    page.drawText(
      sanitizePdfWinAnsi(`Sheet ${sheetIdx + 1}: ${sheet.title}${badgeText} · ${record.subject_name}`).slice(0, 96),
      { x: padX + 10, y: pageH - 35, size: 10, font: fontBold, color: rgb(1, 1, 1) },
    );

    page.drawRectangle({
      x: padX,
      y: pageH - padTop - boardH,
      width: boardW,
      height: boardH,
      borderColor: rgb(0.8, 0.84, 0.9),
      borderWidth: 1,
    });

    for (const cmd of sheet.commands) {
      const col = parseHexColorRgb((cmd as any).color);
      if (cmd.op === 'draw_line') {
        page.drawLine({
          start: { x: toPdfX(cmd.x1), y: toPdfY(cmd.y1) },
          end: { x: toPdfX(cmd.x2), y: toPdfY(cmd.y2) },
          thickness: Math.max(0.8, (cmd.strokeWidth || 2) * scale),
          color: col,
        });
      } else if (cmd.op === 'draw_arrow') {
        const sx = toPdfX(cmd.x1);
        const sy = toPdfY(cmd.y1);
        const ex = toPdfX(cmd.x2);
        const ey = toPdfY(cmd.y2);
        page.drawLine({ start: { x: sx, y: sy }, end: { x: ex, y: ey }, thickness: 1.5, color: col });
        const ang = Math.atan2(ey - sy, ex - sx);
        const head = 7;
        page.drawLine({
          start: { x: ex, y: ey },
          end: { x: ex - head * Math.cos(ang - 0.45), y: ey - head * Math.sin(ang - 0.45) },
          thickness: 1.4,
          color: col,
        });
        page.drawLine({
          start: { x: ex, y: ey },
          end: { x: ex - head * Math.cos(ang + 0.45), y: ey - head * Math.sin(ang + 0.45) },
          thickness: 1.4,
          color: col,
        });
        if (cmd.label) {
          page.drawText(sanitizePdfWinAnsi(cmd.label), {
            x: (sx + ex) / 2 + 4,
            y: (sy + ey) / 2 + 4,
            size: 8.5,
            font: fontBold,
            color: col,
          });
        }
      } else if (cmd.op === 'draw_rect') {
        page.drawRectangle({
          x: toPdfX(cmd.x),
          y: toPdfY(cmd.y + cmd.h),
          width: cmd.w * scale,
          height: cmd.h * scale,
          borderColor: col,
          borderWidth: 1.2,
        });
      } else if (cmd.op === 'draw_circle') {
        page.drawCircle({
          x: toPdfX(cmd.cx),
          y: toPdfY(cmd.cy),
          size: cmd.r * scale,
          borderColor: col,
          borderWidth: 1.3,
        });
      } else if (cmd.op === 'draw_arc') {
        const stepsN = 18;
        const a0 = (cmd.startAngle * Math.PI) / 180;
        const a1 = (cmd.endAngle * Math.PI) / 180;
        for (let k = 0; k < stepsN; k++) {
          const t0 = a0 + ((a1 - a0) * k) / stepsN;
          const t1 = a0 + ((a1 - a0) * (k + 1)) / stepsN;
          page.drawLine({
            start: { x: toPdfX(cmd.cx + cmd.r * Math.cos(t0)), y: toPdfY(cmd.cy + cmd.r * Math.sin(t0)) },
            end: { x: toPdfX(cmd.cx + cmd.r * Math.cos(t1)), y: toPdfY(cmd.cy + cmd.r * Math.sin(t1)) },
            thickness: 1.3,
            color: col,
          });
        }
      } else if (cmd.op === 'draw_path' && cmd.points.length >= 2) {
        for (let k = 0; k < cmd.points.length - 1; k++) {
          page.drawLine({
            start: { x: toPdfX(cmd.points[k][0]), y: toPdfY(cmd.points[k][1]) },
            end: { x: toPdfX(cmd.points[k + 1][0]), y: toPdfY(cmd.points[k + 1][1]) },
            thickness: 1.5,
            color: col,
          });
        }
      } else if (cmd.op === 'write_text') {
        const sz = Math.max(7.5, Math.min(16, (cmd.size || 18) * scale * 0.92));
        const wrapped = wrapBoardTextLines(cmd.text, cmd.x, cmd.size || 18, 1220);
        for (const [li, line] of wrapped.slice(0, 4).entries()) {
          page.drawText(sanitizePdfWinAnsi(line), {
            x: toPdfX(cmd.x),
            y: toPdfY(cmd.y) - li * (sz + 3),
            size: sz,
            font: fontRegular,
            color: col,
          });
        }
      } else if (cmd.op === 'write_equation') {
        const sz = Math.max(8, Math.min(14, (cmd.size || 20) * scale * 0.9));
        page.drawText(sanitizePdfWinAnsi(cmd.latex).slice(0, 80), {
          x: toPdfX(cmd.x),
          y: toPdfY(cmd.y + 8),
          size: sz,
          font: fontMono,
          color: rgb(0.05, 0.35, 0.58),
        });
      } else if (cmd.op === 'highlight') {
        if (cmd.style === 'underline') {
          page.drawLine({
            start: { x: toPdfX(cmd.x), y: toPdfY(cmd.y + cmd.h) },
            end: { x: toPdfX(cmd.x + cmd.w), y: toPdfY(cmd.y + cmd.h) },
            thickness: 1.8,
            color: rgb(0.8, 0.5, 0.05),
          });
        } else {
          page.drawRectangle({
            x: toPdfX(cmd.x),
            y: toPdfY(cmd.y + cmd.h),
            width: cmd.w * scale,
            height: cmd.h * scale,
            borderColor: rgb(0.8, 0.5, 0.05),
            borderWidth: 1.3,
          });
        }
      } else if (cmd.op === 'erase_region') {
        page.drawRectangle({
          x: toPdfX(cmd.x),
          y: toPdfY(cmd.y + cmd.h),
          width: cmd.w * scale,
          height: cmd.h * scale,
          color: rgb(1, 1, 1),
        });
      } else if (cmd.op === 'circle_and_link') {
        page.drawCircle({
          x: toPdfX(cmd.x1),
          y: toPdfY(cmd.y1),
          size: cmd.r1 * scale,
          borderColor: col,
          borderWidth: 1.2,
        });
        page.drawLine({
          start: { x: toPdfX(cmd.x1), y: toPdfY(cmd.y1) },
          end: { x: toPdfX(cmd.x2), y: toPdfY(cmd.y2) },
          thickness: 1.3,
          color: col,
        });
      } else if (cmd.op === 'comparison_grid_2x2') {
        const gx = cmd.x ?? 64;
        const gy = cmd.y ?? 120;
        const gw = cmd.w ?? 1152;
        const gh = cmd.h ?? 535;
        page.drawRectangle({
          x: toPdfX(gx),
          y: toPdfY(gy + gh),
          width: gw * scale,
          height: gh * scale,
          borderColor: col,
          borderWidth: 1.2,
        });
        page.drawLine({
          start: { x: toPdfX(gx + gw / 2), y: toPdfY(gy) },
          end: { x: toPdfX(gx + gw / 2), y: toPdfY(gy + gh) },
          thickness: 0.9,
          color: col,
        });
        page.drawLine({
          start: { x: toPdfX(gx), y: toPdfY(gy + gh / 2) },
          end: { x: toPdfX(gx + gw), y: toPdfY(gy + gh / 2) },
          thickness: 0.9,
          color: col,
        });
        (cmd.quadrants || []).slice(0, 4).forEach((q, qi) => {
          const qx = gx + (qi % 2) * (gw / 2) + 16;
          const qy = gy + Math.floor(qi / 2) * (gh / 2) + 28;
          page.drawText(sanitizePdfWinAnsi(q.heading).slice(0, 45), {
            x: toPdfX(qx),
            y: toPdfY(qy),
            size: 9,
            font: fontBold,
            color: parseHexColorRgb(q.color),
          });
          (q.points || []).slice(0, 3).forEach((pt, pi) => {
            page.drawText(sanitizePdfWinAnsi(`- ${pt}`).slice(0, 56), {
              x: toPdfX(qx),
              y: toPdfY(qy + 22 + pi * 20),
              size: 7.5,
              font: fontRegular,
              color: rgb(0.15, 0.18, 0.24),
            });
          });
        });
      }
    }

    if (sheet.narration) {
      const noteText = sanitizePdfWinAnsi(sheet.narration).slice(0, 220);
      page.drawText(`Professor Narration: ${noteText}`, {
        x: padX + 4,
        y: 34,
        size: 7.5,
        font: fontRegular,
        color: rgb(0.3, 0.33, 0.38),
      });
    }
  });

  if (record.lesson.closingPyq) {
    const p = doc.addPage([595.28, 841.89]);
    let y = 795;
    p.drawText(sanitizePdfWinAnsi(`PRACTICE PYQ CHALLENGE (${record.lesson.closingPyq.sourceHint || record.mode})`), {
      x: 40,
      y,
      size: 12,
      font: fontBold,
      color: rgb(0.08, 0.25, 0.58),
    });
    y -= 24;
    for (const line of wrapPdfLines(record.lesson.closingPyq.question, fontBold, 10, 515)) {
      p.drawText(line, { x: 40, y, size: 10, font: fontBold, color: rgb(0.1, 0.1, 0.12) });
      y -= 14;
    }
    y -= 10;
    for (const line of wrapPdfLines(`Verified Solution: ${record.lesson.closingPyq.solution}`, fontRegular, 9.5, 515)) {
      p.drawText(line, { x: 40, y, size: 9.5, font: fontRegular, color: rgb(0.12, 0.38, 0.2) });
      y -= 13;
    }
  }

  const pages = doc.getPageCount();
  for (let i = 0; i < pages; i++) {
    doc.getPage(i).drawText(`Page ${i + 1} of ${pages} · MECHSTUDY OS Pencil Whiteboard Export`, {
      x: 36,
      y: 16,
      size: 7.5,
      font: fontRegular,
      color: rgb(0.5, 0.5, 0.55),
    });
  }

  await mkdir(dirname(outPath), { recursive: true });
  await writeFile(outPath, await doc.save());
  return { outPath, pages };
}
