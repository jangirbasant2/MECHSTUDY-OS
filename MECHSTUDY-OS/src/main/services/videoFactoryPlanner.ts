import { getDb } from '../db';
import { getAiSettings } from './ai/settings';
import { getEffectiveApiKey, getGeminiClient, normalizeGeminiModel } from './ai/gemini';
import { retryGeminiOperation } from './ai/geminiHelpers';
import { safeParseGeminiJson } from './ai/jsonSafe';
import {
  normalizeVideoPlanItems,
  type PlannedVideoItem,
  type PlannerUnitInput,
  type RawVideoPlanItem,
} from './videoFactoryHelpers';
import type { VideoFactoryPacingMode } from '../../shared/types';

function loadSubjectUnitsAndTopics(subjectId: number): {
  subject: { id: number; name: string; code: string | null; semester: number | null };
  units: PlannerUnitInput[];
} {
  const db = getDb();
  const subject = db
    .prepare('SELECT id, name, code, semester FROM subjects WHERE id = ?')
    .get(subjectId) as { id: number; name: string; code: string | null; semester: number | null } | undefined;

  if (!subject) {
    throw new Error(`Subject ID ${subjectId} not found.`);
  }
  if (
    subject.code === '3ME1-02' ||
    subject.code === '4ME1-02' ||
    /technical\s+communication/i.test(subject.name)
  ) {
    throw new Error('Technical Communication is excluded from MECHSTUDY OS.');
  }

  const unitRows = db
    .prepare('SELECT id, number, title FROM units WHERE subject_id = ? ORDER BY number ASC')
    .all(subjectId) as Array<{ id: number; number: number; title: string }>;

  const topicStmt = db.prepare('SELECT id, title FROM topics WHERE unit_id = ? ORDER BY number ASC, id ASC');
  const units: PlannerUnitInput[] = unitRows.map(u => ({
    unitId: Number(u.id),
    unitNumber: Number(u.number),
    unitTitle: String(u.title),
    topics: (topicStmt.all(u.id) as Array<{ id: number; title: string }>).map(t => ({
      id: Number(t.id),
      title: String(t.title),
    })),
  }));

  return { subject, units };
}

function loadSubjectPyqsByUnit(
  subjectId: number,
  subjectName: string,
  mode: 'RTU' | 'GATE',
): { pyqsByUnit: Map<number, string[]>; fallbackPyqs: string[] } {
  const db = getDb();
  const pyqsByUnit = new Map<number, string[]>();
  const fallbackPyqs: string[] = [];

  if (mode === 'RTU') {
    const rows = db.prepare(`
      SELECT unit_number, year, part, question_text, marks
      FROM rtu_pyqs
      WHERE subject_id = ? OR LOWER(subject_name) LIKE LOWER(?)
      ORDER BY year DESC, id DESC
      LIMIT 60
    `).all(subjectId, `%${subjectName}%`) as Array<{
      unit_number: number | null;
      year: number | null;
      part: string | null;
      question_text: string;
      marks: number | null;
    }>;

    for (const r of rows) {
      const formatted = `[RTU ${r.year || 'PYQ'} · ${r.part || 'Part B'} · ${r.marks || 5}M] ${r.question_text}`;
      fallbackPyqs.push(formatted);
      if (r.unit_number != null && Number.isFinite(Number(r.unit_number))) {
        const uNum = Number(r.unit_number);
        const list = pyqsByUnit.get(uNum) || [];
        list.push(formatted);
        pyqsByUnit.set(uNum, list);
      }
    }
  } else {
    const rows = db.prepare(`
      SELECT year, marks, type, question_text
      FROM gate_pyqs
      WHERE subject_id = ? OR LOWER(subject_name) LIKE LOWER(?)
      ORDER BY year DESC, id DESC
      LIMIT 60
    `).all(subjectId, `%${subjectName}%`) as Array<{
      year: number | null;
      marks: number | null;
      type: string | null;
      question_text: string;
    }>;

    for (const r of rows) {
      fallbackPyqs.push(`[GATE ${r.year || 'PYQ'} · ${r.type || 'MCQ'} · ${r.marks || 2}M] ${r.question_text}`);
    }
  }

  return { pyqsByUnit, fallbackPyqs };
}

/**
 * Use Gemini (with automatic deterministic fallback) to break every Unit of a subject
 * into granular ~8–10 minute focused video lessons so 0 syllabus points are skipped.
 */
export async function planSubjectLectureVideos(opts: {
  subjectId: number;
  mode: 'RTU' | 'GATE';
  chunkCount: number;
  pacingMode?: VideoFactoryPacingMode;
  apiKey?: string;
}): Promise<{
  subject: { id: number; name: string; code: string | null; semester: number | null };
  items: PlannedVideoItem[];
  usedGemini: boolean;
}> {
  const pacingMode: VideoFactoryPacingMode = opts.pacingMode === 'deep' ? 'deep' : 'sprint';
  const { subject, units } = loadSubjectUnitsAndTopics(opts.subjectId);
  const { pyqsByUnit, fallbackPyqs } = loadSubjectPyqsByUnit(opts.subjectId, subject.name, opts.mode);

  let rawItems: RawVideoPlanItem[] = [];
  let usedGemini = false;

  const key = getEffectiveApiKey(opts.apiKey);
  if (key && units.length > 0) {
    try {
      const selectedModel = normalizeGeminiModel(getAiSettings().selectedModel);
      const ai = getGeminiClient(key);

      const syllabusPayload = units.map(u => ({
        unitNumber: u.unitNumber,
        unitTitle: u.unitTitle,
        topics: u.topics.map(t => t.title),
      }));

      const pacingRule =
        pacingMode === 'sprint'
          ? `2. EXAM-SPRINT PACING (URGENT PREP): Group closely related topics inside each unit logically into ONLY 2 to 3 high-yield Explainer videos per unit (~10–15 total videos across 5 units). Group adjacent topics in exact syllabus order so ZERO topics are skipped while saving quota and watch time.`
          : `2. DEEP GRANULAR PACING: Plan focused ~8–10 minute videos (typically 1 sub-topic per video; 3–6 videos per unit) rather than cramming a dense unit together.`;

      const prompt = `You are an expert Mechanical Engineering curriculum designer planning NotebookLM **Explainer** Video Overviews (max ~10 minutes each) for "${subject.name}" (${opts.mode} Syllabus).

STRICT COVERAGE, PEDAGOGICAL ORDER & DUAL-PROMPT RULES:
1. ZERO SKIPPED TOPICS: Every single topic listed in every unit MUST appear inside at least one planned video's "topicTitles" array. Use the exact topic title strings.
${pacingRule}
3. STRICT LEARNING ORDER ("lessonOrder"): Assign sequential integer "lessonOrder": 1, 2, 3... within each unit strictly following: Basics & Definitions -> Core Derivations/Principles -> Applications & Numericals -> Advanced/Final Unit Topics.
4. PDF CHUNK INDEX: There are ${Math.max(1, opts.chunkCount)} source PDF chunk(s) indexed 0 to ${Math.max(0, opts.chunkCount - 1)}. Assign each video to the most likely "chunkIndex".
5. DUAL LESSON-SPECIFIC PROMPTS FOR EVERY VIDEO:
   - "topicPrompt": Clear beginner-friendly walkthrough of the lesson's exact sub-topics + a concrete step-by-step worked numerical example applying the formula (never just formula name/origin) + 1 PYQ focus.
   - "visualPrompt": Tailored visual direction for THIS specific lesson's diagrams/equations/graphs (e.g., Mohr's circle construction, SFD/BMD curves, P-V/T-s cycles, Free-Body Diagrams, crystal unit cells) explicitly enforcing continuous teaching motion (NO static PowerPoint slides), live handwriting/typing reveal of derivations, animated arrows/highlights, and dark/slate whiteboard clarity.

SYLLABUS UNITS AND TOPICS:
${JSON.stringify(syllabusPayload, null, 2)}

${fallbackPyqs.length > 0 ? `SAMPLE SUBJECT PYQs:\n${fallbackPyqs.slice(0, 12).join('\n')}` : ''}

Return ONLY valid JSON:
{
  "videos": [
    {
      "unitNumber": 1,
      "lessonOrder": 1,
      "videoTitle": "Short clear lecture title",
      "topicTitles": ["Exact topic title from unit"],
      "chunkIndex": 0,
      "pyqHint": "Optional matching PYQ or leave null",
      "topicPrompt": "Lesson-specific teaching & worked numerical example focus",
      "visualPrompt": "Lesson-specific animated whiteboard/diagram/arrow visual style brief"
    }
  ]
}`;

      const response = await retryGeminiOperation(
        (activeModel) =>
          ai.models.generateContent({
            model: activeModel,
            contents: [{ role: 'user', parts: [{ text: prompt }] }],
            config: {
              temperature: 0.2,
              maxOutputTokens: 8192,
              responseMimeType: 'application/json',
            },
          }),
        {
          preferredModel: selectedModel,
          timeoutMs: 45_000,
          maxRetriesPerModel: 2,
          label: 'Lecture video curriculum planning',
        },
      );

      const parsed = safeParseGeminiJson(response.text?.trim() || '{}', 'video factory plan');
      if (Array.isArray(parsed?.videos) && parsed.videos.length > 0) {
        rawItems = parsed.videos.map((v: any) => ({
          unitNumber: Number(v.unitNumber),
          lessonOrder: v.lessonOrder != null ? Number(v.lessonOrder) : undefined,
          videoTitle: String(v.videoTitle || '').trim(),
          topicTitles: Array.isArray(v.topicTitles) ? v.topicTitles.map(String) : [],
          chunkIndex: v.chunkIndex != null ? Number(v.chunkIndex) : undefined,
          pyqHint: v.pyqHint ? String(v.pyqHint) : null,
          topicPrompt: v.topicPrompt ? String(v.topicPrompt).trim() : null,
          visualPrompt: v.visualPrompt ? String(v.visualPrompt).trim() : null,
        }));
        usedGemini = true;
      }
    } catch (err: any) {
      console.warn('[videoFactoryPlanner] Gemini video planning failed, using deterministic syllabus breakdown:', err?.message || err);
    }
  }

  // Always pass through normalizeVideoPlanItems so ANY omitted syllabus topic is guaranteed covered
  // and every planned video gets the mandatory 4-part NotebookLM interactive prompt.
  const items = normalizeVideoPlanItems({
    rawItems,
    units,
    pyqsByUnit,
    fallbackPyqs,
    subjectName: subject.name,
    mode: opts.mode,
    chunkCount: Math.max(1, opts.chunkCount),
    pacingMode,
  });

  return { subject, items, usedGemini };
}
