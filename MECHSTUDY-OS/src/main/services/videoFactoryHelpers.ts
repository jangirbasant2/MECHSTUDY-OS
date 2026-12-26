import { existsSync } from 'node:fs';
import { posix, win32 } from 'node:path';
import type {
  LectureRow,
  SubjectRoadmapStep,
  VideoFactoryFormat,
  VideoFactoryPacingMode,
  VideoFactorySettings,
  VideoGenItemRecord,
  VideoGenJobRecord,
} from '../../shared/types';

export interface PlannerUnitInput {
  unitId: number;
  unitNumber: number;
  unitTitle: string;
  topics: Array<{ id: number; title: string }>;
}

export interface RawVideoPlanItem {
  unitNumber: number;
  lessonOrder?: number;
  videoTitle: string;
  topicTitles: string[];
  chunkIndex?: number;
  pyqHint?: string | null;
  topicPrompt?: string | null;
  visualPrompt?: string | null;
}

export interface PlannedVideoItem {
  sortOrder: number;
  lessonOrder: number;
  unitId: number;
  unitNumber: number;
  unitTitle: string;
  topicIds: number[];
  topicTitles: string[];
  videoTitle: string;
  promptText: string;
  visualPrompt: string;
  pyqReference: string | null;
  chunkIndex: number;
}

/** Sanitize a string for safe use as a single Windows/POSIX directory or file name segment. */
export function sanitizePathSegment(name: string, fallback = 'Subject'): string {
  const cleaned = String(name || '')
    .replace(/\.\.+/g, '_')
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/g, '');
  return cleaned.slice(0, 72) || fallback;
}

/** Compute an ISO UTC retry_after timestamp `cooldownHours` in the future (defaults to 5h). */
export function computeRetryAfterIso(cooldownHours = 5, now = new Date()): string {
  const safeHours = Number.isFinite(cooldownHours)
    ? Math.max(0.01, Math.min(72, cooldownHours))
    : 5;
  const targetMs = now.getTime() + safeHours * 3600 * 1000;
  return new Date(targetMs).toISOString();
}

/** Detect whether a NotebookLM message or banner indicates video quota / rate limit exhaustion. */
export function detectNotebookLmQuotaError(message: string): boolean {
  const lower = String(message || '').toLowerCase();
  if (!lower) return false;
  return (
    lower.includes('rate limit') ||
    lower.includes('rate_limited') ||
    lower.includes('quota') ||
    lower.includes('daily limit') ||
    lower.includes('limit reached') ||
    lower.includes('reached your limit') ||
    lower.includes('usage limit') ||
    lower.includes('overview limit') ||
    lower.includes('scheduled for after') ||
    lower.includes('too many') ||
    lower.includes('try again later') ||
    lower.includes('try again in') ||
    lower.includes('resource_exhausted') ||
    /\b429\b/.test(lower)
  );
}

function inferLessonDiagramCue(text: string): string {
  const lower = text.toLowerCase();
  if (/mohr|principal stress|strain transformation|torsion|shaft/.test(lower)) {
    return 'animate step-by-step Mohr circle geometric construction, stress-element orientation rotation, principal axes, and torque/shear distributions';
  }
  if (/shear force|bending moment|sfd|bmd|beam|deflection|cantilever|truss|free[- ]?body|fbd|equilibrium/.test(lower)) {
    return 'draw clean Free-Body Diagrams first with color-coded support reactions, then trace live synchronized SFD, BMD, or elastic deflection curves beneath the beam';
  }
  if (/thermo|carnot|rankine|brayton|otto|diesel|entropy|enthalpy|steam|refrigeration|heat transfer|conduction|convection|radiation/.test(lower)) {
    return 'plot animated P-v, T-s, or h-s property diagrams and temperature profiles with live cycle state-point transitions and energy-flow arrows';
  }
  if (/crystal|lattice|miller|bragg|phase diagram|iron[- ]?carbon|ttt|heat treatment|dislocation|imperfection|steel|alloy/.test(lower)) {
    return 'render 3D/isometric crystal unit cells, crystallographic planes/directions, dislocation glide arrows, and interactive phase-diagram cooling tie-lines';
  }
  if (/fluid|bernoulli|reynolds|boundary layer|navier|pipe|moody|turbine|pump|velocity triangle/.test(lower)) {
    return 'animate streamline trajectories, parabolic vs turbulent velocity profiles, boundary-layer growth curves, and labeled inlet/outlet velocity triangles';
  }
  if (/kinematic|mechanism|gear|cam|follower|vibration|balancing|governor|flywheel/.test(lower)) {
    return 'animate kinematic link motion, instantaneous centers, velocity/acceleration vector polygons, cam displacement profiles, and response graphs';
  }
  return 'sketch clean labeled engineering schematic diagrams, control volumes, and governing graphs with progressive callouts';
}

/**
 * Tailored NotebookLM Explainer "Visual style -> Custom" prompt enforcing animated
 * engineering instruction motion instead of static PowerPoint slide decks.
 */
export function buildCustomVisualStylePrompt(input: {
  subjectName: string;
  unitNumber: number;
  unitTitle: string;
  videoTitle: string;
  topics: string[];
  customVisualHint?: string | null;
}): string {
  const diagramCue = input.customVisualHint?.trim()
    ? input.customVisualHint.trim()
    : inferLessonDiagramCue(`${input.subjectName} ${input.unitTitle} ${input.videoTitle} ${input.topics.join(' ')}`);

  return [
    `Animated dark/slate engineering whiteboard instructional video specifically tailored for "${input.videoTitle}" (${input.subjectName}, Unit ${input.unitNumber}).`,
    `CRITICAL VISUAL RULE — NO STATIC POWERPOINT SLIDES: keep continuous teaching motion on screen at all times using smooth instructor-led transitions.`,
    `Use live handwriting and progressive text-typing reveal effects as every formula, substitution step, and worked numerical calculation unfolds line by line.`,
    `Specifically ${diagramCue}, using crisp cyan, amber, and emerald animated pointer arrows and pulsing highlights to call out exact diagram features, vectors, axes, and units as they are explained.`,
  ].join(' ');
}

/**
 * Backwards-compatible fallback resolver for stored queue rows (e.g., pre-Migration-22 items).
 */
export function resolveItemVisualPrompt(item: {
  visual_prompt?: string | null;
  subject_name?: string;
  unit_number?: number | null;
  unit_title?: string;
  video_title: string;
  topic_titles?: string[];
}): string {
  const existing = String(item.visual_prompt || '').trim();
  if (existing) return existing;
  return buildCustomVisualStylePrompt({
    subjectName: item.subject_name || 'Mechanical Engineering',
    unitNumber: Number(item.unit_number || 1),
    unitTitle: item.unit_title || 'Core Unit',
    videoTitle: item.video_title,
    topics: item.topic_titles || [],
  });
}

/**
 * Mandatory 4-part NotebookLM Studio Video Overview topic prompt syntax ("Customised topic -> Describe your own"):
 * 1) Full syllabus sub-topic coverage (zero skipped points)
 * 2) Beginner-friendly first-principles teaching
 * 3) Practical math & formula usage with a concrete step-by-step worked numerical example (never origin-only)
 * 4) 1 closing Previous Year Question (PYQ) challenge
 */
export function buildMandatoryVideoPrompt(input: {
  subjectName: string;
  mode: 'RTU' | 'GATE';
  unitNumber: number;
  unitTitle: string;
  videoTitle: string;
  topics: string[];
  pyqQuestion?: string | null;
  chunkHint?: string | null;
  topicFocusHint?: string | null;
}): string {
  const topicBullets =
    input.topics.length > 0
      ? input.topics.map((t, i) => `  ${i + 1}. ${t}`).join('\n')
      : `  1. Core concepts of Unit ${input.unitNumber}: ${input.unitTitle}`;

  const pyqBlock = input.pyqQuestion?.trim()
    ? `Use this exact Previous Year Question from the student's ${input.mode} question bank:\n"${input.pyqQuestion.trim()}"`
    : `Pose 1 realistic ${input.mode === 'GATE' ? 'GATE Mechanical' : 'RTU Kota'} Previous Year Exam Question directly testing these topics (state the question, marks, and give a quick final hint so the student solves it right after the video).`;

  return [
    `Create an engaging 8–10 minute Explainer Video Overview for "${input.videoTitle}" in ${input.subjectName} (${input.mode} Syllabus — Unit ${input.unitNumber}: ${input.unitTitle}).`,
    input.chunkHint ? `Source focus: ${input.chunkHint}.` : '',
    input.topicFocusHint?.trim() ? `Lesson focus guidance: ${input.topicFocusHint.trim()}` : '',
    ``,
    `SYLLABUS TOPICS YOU MUST COVER COMPLETELY (DO NOT SKIP ANY POINT):`,
    topicBullets,
    ``,
    `MANDATORY TEACHING & NUMERICAL RULES:`,
    `1. BEGINNER-FRIENDLY FIRST PRINCIPLES: Start from physical intuition in clear, accessible language. Define every variable, assumption, sign convention, and SI unit before using any equation.`,
    `2. PRACTICAL MATH & WORKED NUMERICAL EXAMPLE (NEVER FORMULA-ORIGIN ONLY): Never stop after stating a formula and where it comes from. Immediately show a simple, concrete worked numerical example—writing out Given data, Formula selection, step-by-step numerical substitution with units, and the final boxed result.`,
    `3. ACTIVE DIAGRAM WALKTHROUGH: Constantly refer directly to specific parts of the labeled diagrams, plots, FBDs, or equations shown on screen so visuals and narration stay tightly synchronized.`,
    `4. CLOSING PYQ CHALLENGE: End the video with 1 Previous Year Question (PYQ) practice challenge for the student to solve right after watching.`,
    pyqBlock,
  ]
    .filter(Boolean)
    .join('\n');
}

function norm(s: string): string {
  return String(s || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function pickBestPyq(
  unitNumber: number,
  topics: string[],
  pyqsByUnit: Map<number, string[]>,
  fallbackPyqs: string[],
): string | null {
  const unitPool = pyqsByUnit.get(unitNumber) || [];
  const searchPool = unitPool.length > 0 ? unitPool : fallbackPyqs;
  if (searchPool.length === 0) return null;

  const keywords = topics
    .flatMap(t => norm(t).split(' '))
    .filter(w => w.length > 3);

  if (keywords.length > 0) {
    let bestText = searchPool[0];
    let bestHits = -1;
    for (const q of searchPool) {
      const nq = norm(q);
      const hits = keywords.reduce((sum, kw) => sum + (nq.includes(kw) ? 1 : 0), 0);
      if (hits > bestHits) {
        bestHits = hits;
        bestText = q;
      }
    }
    return bestText;
  }

  return searchPool[0];
}

/**
 * Validate raw planned items and deterministically fill in any omitted syllabus topics
 * so 100% of every unit's syllabus topics are represented in strict pedagogical `lessonOrder`.
 * In `'sprint'` pacingMode (default), limits each unit to 2–3 consolidated Explainer videos.
 */
export function normalizeVideoPlanItems(opts: {
  rawItems: RawVideoPlanItem[];
  units: PlannerUnitInput[];
  pyqsByUnit: Map<number, string[]>;
  fallbackPyqs: string[];
  subjectName: string;
  mode: 'RTU' | 'GATE';
  chunkCount: number;
  pacingMode?: VideoFactoryPacingMode;
}): PlannedVideoItem[] {
  const { rawItems, units, pyqsByUnit, fallbackPyqs, subjectName, mode, chunkCount } = opts;
  const pacingMode: VideoFactoryPacingMode = opts.pacingMode === 'deep' ? 'deep' : 'sprint';
  const maxChunkIdx = Math.max(0, chunkCount - 1);
  const unitByNum = new Map<number, PlannerUnitInput>();
  for (const u of units) unitByNum.set(u.unitNumber, u);

  interface DraftPlanned extends PlannedVideoItem {
    _earliestTopicIdx: number;
    _rawOrder: number;
  }

  const drafts: DraftPlanned[] = [];
  const coveredTopicIdsByUnit = new Map<number, Set<number>>();

  for (const u of units) {
    coveredTopicIdsByUnit.set(u.unitNumber, new Set<number>());
  }

  for (let rawIdx = 0; rawIdx < rawItems.length; rawIdx++) {
    const raw = rawItems[rawIdx];
    const u = unitByNum.get(Number(raw.unitNumber));
    if (!u) continue;

    const coveredSet = coveredTopicIdsByUnit.get(u.unitNumber)!;
    const matchedTopicIds: number[] = [];
    const matchedTopicTitles: string[] = [];
    let earliestTopicIdx = Number.MAX_SAFE_INTEGER;

    for (const requestedTitle of raw.topicTitles || []) {
      const reqNorm = norm(requestedTitle);
      if (!reqNorm) continue;
      const foundIdx = u.topics.findIndex(t => {
        const tn = norm(t.title);
        return tn === reqNorm || tn.includes(reqNorm) || reqNorm.includes(tn);
      });
      const found = foundIdx >= 0 ? u.topics[foundIdx] : undefined;
      if (found) {
        if (foundIdx < earliestTopicIdx) earliestTopicIdx = foundIdx;
        if (!matchedTopicIds.includes(found.id)) {
          matchedTopicIds.push(found.id);
          matchedTopicTitles.push(found.title);
          coveredSet.add(found.id);
        }
      } else if (!matchedTopicTitles.includes(requestedTitle.trim())) {
        matchedTopicTitles.push(requestedTitle.trim());
      }
    }

    if (matchedTopicTitles.length === 0) continue;
    if (earliestTopicIdx === Number.MAX_SAFE_INTEGER) {
      earliestTopicIdx = 500 + rawIdx;
    }

    const pyqRef =
      (raw.pyqHint && raw.pyqHint.trim()) ||
      pickBestPyq(u.unitNumber, matchedTopicTitles, pyqsByUnit, fallbackPyqs);

    const safeChunkIdx = Math.max(
      0,
      Math.min(
        maxChunkIdx,
        Number.isFinite(Number(raw.chunkIndex))
          ? Number(raw.chunkIndex)
          : Math.min(maxChunkIdx, Math.floor(((u.unitNumber - 1) / Math.max(1, units.length)) * chunkCount)),
      ),
    );

    const rawOrder =
      raw.lessonOrder != null && Number.isFinite(Number(raw.lessonOrder)) && Number(raw.lessonOrder) > 0
        ? Number(raw.lessonOrder)
        : rawIdx + 1;
    const videoTitle = String(raw.videoTitle || '').trim() || `Unit ${u.unitNumber}: ${matchedTopicTitles[0]}`;
    const promptText = buildMandatoryVideoPrompt({
      subjectName,
      mode,
      unitNumber: u.unitNumber,
      unitTitle: u.unitTitle,
      videoTitle,
      topics: matchedTopicTitles,
      pyqQuestion: pyqRef,
      topicFocusHint: raw.topicPrompt,
    });
    const visualPrompt = buildCustomVisualStylePrompt({
      subjectName,
      unitNumber: u.unitNumber,
      unitTitle: u.unitTitle,
      videoTitle,
      topics: matchedTopicTitles,
      customVisualHint: raw.visualPrompt,
    });

    drafts.push({
      sortOrder: drafts.length + 1,
      lessonOrder: rawOrder,
      unitId: u.unitId,
      unitNumber: u.unitNumber,
      unitTitle: u.unitTitle,
      topicIds: matchedTopicIds,
      topicTitles: matchedTopicTitles,
      videoTitle,
      promptText,
      visualPrompt,
      pyqReference: pyqRef,
      chunkIndex: safeChunkIdx,
      _earliestTopicIdx: earliestTopicIdx,
      _rawOrder: rawOrder,
    });
  }

  // Deterministic coverage guarantee: ensure EVERY topic across EVERY unit has a video
  for (const u of units) {
    const covered = coveredTopicIdsByUnit.get(u.unitNumber)!;
    const uncoveredWithIdx = u.topics
      .map((t, idx) => ({ ...t, origIdx: idx }))
      .filter(t => !covered.has(t.id));

    if (u.topics.length === 0) {
      const hasUnitVideo = drafts.some(p => p.unitNumber === u.unitNumber);
      if (!hasUnitVideo) {
        const pyqRef = pickBestPyq(u.unitNumber, [u.unitTitle], pyqsByUnit, fallbackPyqs);
        const videoTitle = `Unit ${u.unitNumber}: ${u.unitTitle}`;
        drafts.push({
          sortOrder: drafts.length + 1,
          lessonOrder: 1,
          unitId: u.unitId,
          unitNumber: u.unitNumber,
          unitTitle: u.unitTitle,
          topicIds: [],
          topicTitles: [u.unitTitle],
          videoTitle,
          promptText: buildMandatoryVideoPrompt({
            subjectName,
            mode,
            unitNumber: u.unitNumber,
            unitTitle: u.unitTitle,
            videoTitle,
            topics: [u.unitTitle],
            pyqQuestion: pyqRef,
          }),
          visualPrompt: buildCustomVisualStylePrompt({
            subjectName,
            unitNumber: u.unitNumber,
            unitTitle: u.unitTitle,
            videoTitle,
            topics: [u.unitTitle],
          }),
          pyqReference: pyqRef,
          chunkIndex: Math.min(maxChunkIdx, Math.floor(((u.unitNumber - 1) / Math.max(1, units.length)) * chunkCount)),
          _earliestTopicIdx: 0,
          _rawOrder: 1,
        });
      }
      continue;
    }

    if (uncoveredWithIdx.length === 0) continue;

    // Pacing-aware grouping: Exam Sprint produces 2–3 consolidated videos/unit; Deep keeps 1–2 sub-topics/video
    const existingForUnit = drafts.filter(d => d.unitNumber === u.unitNumber).length;
    let chunkSize = 1;
    if (pacingMode === 'sprint') {
      const remainingBudget = existingForUnit === 0
        ? (uncoveredWithIdx.length <= 2 ? uncoveredWithIdx.length : uncoveredWithIdx.length <= 4 ? 2 : 3)
        : Math.max(1, 3 - existingForUnit);
      chunkSize = Math.max(1, Math.ceil(uncoveredWithIdx.length / Math.max(1, remainingBudget)));
    } else {
      chunkSize = uncoveredWithIdx.length <= 2 ? 1 : 2;
    }

    for (let i = 0; i < uncoveredWithIdx.length; i += chunkSize) {
      const slice = uncoveredWithIdx.slice(i, i + chunkSize);
      const titles = slice.map(t => t.title);
      const pyqRef = pickBestPyq(u.unitNumber, titles, pyqsByUnit, fallbackPyqs);
      const videoTitle =
        titles.length === 1
          ? `U${u.unitNumber} · ${titles[0]}`
          : titles.length === 2
          ? `U${u.unitNumber} · ${titles[0]} & ${titles[1]}`
          : `U${u.unitNumber} · ${titles[0]} (+${titles.length - 1} topics)`;

      drafts.push({
        sortOrder: drafts.length + 1,
        lessonOrder: slice[0].origIdx + 1,
        unitId: u.unitId,
        unitNumber: u.unitNumber,
        unitTitle: u.unitTitle,
        topicIds: slice.map(t => t.id),
        topicTitles: titles,
        videoTitle: videoTitle.slice(0, 140),
        promptText: buildMandatoryVideoPrompt({
          subjectName,
          mode,
          unitNumber: u.unitNumber,
          unitTitle: u.unitTitle,
          videoTitle,
          topics: titles,
          pyqQuestion: pyqRef,
        }),
        visualPrompt: buildCustomVisualStylePrompt({
          subjectName,
          unitNumber: u.unitNumber,
          unitTitle: u.unitTitle,
          videoTitle,
          topics: titles,
        }),
        pyqReference: pyqRef,
        chunkIndex: Math.min(maxChunkIdx, Math.floor(((u.unitNumber - 1) / Math.max(1, units.length)) * chunkCount)),
        _earliestTopicIdx: slice[0].origIdx,
        _rawOrder: slice[0].origIdx + 1,
      });
    }
  }

  // In sprint mode, if Gemini generated >3 items inside any single unit, gently merge excess consecutive pairs into <=3 lessons
  if (pacingMode === 'sprint') {
    const byUnit = new Map<number, DraftPlanned[]>();
    for (const d of drafts) {
      const arr = byUnit.get(d.unitNumber) ?? [];
      arr.push(d);
      byUnit.set(d.unitNumber, arr);
    }
    drafts.length = 0;
    const unitNums = Array.from(byUnit.keys()).sort((a, b) => a - b);
    for (const uNum of unitNums) {
      const list = byUnit.get(uNum)!;
      list.sort((a, b) => {
        if (a._earliestTopicIdx !== b._earliestTopicIdx) return a._earliestTopicIdx - b._earliestTopicIdx;
        return a._rawOrder - b._rawOrder;
      });
      while (list.length > 3) {
        const last = list.pop()!;
        const target = list[list.length - 1];
        const mergedIds = Array.from(new Set([...target.topicIds, ...last.topicIds]));
        const mergedTitles = Array.from(new Set([...target.topicTitles, ...last.topicTitles]));
        const mergedTitle = mergedTitles.length >= 2
          ? `U${target.unitNumber} · ${mergedTitles[0]} (+${mergedTitles.length - 1} topics)`
          : target.videoTitle;
        const u = unitByNum.get(uNum)!;
        target.topicIds = mergedIds;
        target.topicTitles = mergedTitles;
        target.videoTitle = mergedTitle.slice(0, 140);
        target.pyqReference = target.pyqReference || last.pyqReference;
        target.promptText = buildMandatoryVideoPrompt({
          subjectName,
          mode,
          unitNumber: target.unitNumber,
          unitTitle: u?.unitTitle || target.unitTitle,
          videoTitle: target.videoTitle,
          topics: mergedTitles,
          pyqQuestion: target.pyqReference,
        });
        target.visualPrompt = buildCustomVisualStylePrompt({
          subjectName,
          unitNumber: target.unitNumber,
          unitTitle: u?.unitTitle || target.unitTitle,
          videoTitle: target.videoTitle,
          topics: mergedTitles,
        });
      }
      drafts.push(...list);
    }
  }

  // Sort strictly by Unit number then pedagogical topic progression -> assign 1..N per unit
  drafts.sort((a, b) => {
    if (a.unitNumber !== b.unitNumber) return a.unitNumber - b.unitNumber;
    if (a._earliestTopicIdx !== b._earliestTopicIdx) return a._earliestTopicIdx - b._earliestTopicIdx;
    return a._rawOrder - b._rawOrder;
  });

  const perUnitCounter = new Map<number, number>();
  return drafts.map((item, idx) => {
    const nextUnitLesson = (perUnitCounter.get(item.unitNumber) ?? 0) + 1;
    perUnitCounter.set(item.unitNumber, nextUnitLesson);
    const { _earliestTopicIdx: _e, _rawOrder: _r, ...clean } = item;
    return {
      ...clean,
      lessonOrder: nextUnitLesson,
      sortOrder: idx + 1,
    };
  });
}

export function buildSubjectStudyRoadmapSteps(opts: {
  subjectName: string;
  items: VideoGenItemRecord[];
  watchedByLectureId: Map<number, boolean>;
  job?: VideoGenJobRecord | null;
}): SubjectRoadmapStep[] {
  const { subjectName, items, watchedByLectureId } = opts;
  const steps: SubjectRoadmapStep[] = [];
  let stepNo = 1;
  let lastUnit: number | null = null;

  for (const item of items) {
    if (lastUnit !== null && item.unit_number !== lastUnit) {
      steps.push({
        stepNumber: stepNo++,
        kind: 'revise_formulas',
        title: `Revise Unit ${lastUnit} Formulas & Key Concepts`,
        subtitle: `Open Formula Vault & review active recall cards for Unit ${lastUnit} before starting Unit ${item.unit_number}.`,
        unitNumber: lastUnit,
        status: 'ready',
      });
    }
    lastUnit = item.unit_number ?? lastUnit;

    const watched = item.lecture_id ? Boolean(watchedByLectureId.get(item.lecture_id)) : false;
    const vidStatus: SubjectRoadmapStep['status'] = watched
      ? 'watched'
      : item.status === 'completed'
      ? 'ready'
      : item.status === 'generating' || item.status === 'ready_to_download'
      ? 'generating'
      : item.status === 'rate_limited'
      ? 'rate_limited'
      : item.status === 'failed'
      ? 'failed'
      : 'pending';

    steps.push({
      stepNumber: stepNo++,
      kind: 'watch_video',
      title: `Watch: ${item.video_title}`,
      subtitle: item.topic_titles.length > 0
        ? `Covers: ${item.topic_titles.join(', ')}`
        : item.unit_title,
      unitNumber: item.unit_number,
      lectureId: item.lecture_id,
      itemId: item.id,
      status: vidStatus,
      pyqReference: item.pyq_reference,
    });

    if (item.pyq_reference) {
      steps.push({
        stepNumber: stepNo++,
        kind: 'practice_pyq',
        title: `Solve Closing PYQ for ${item.video_title}`,
        subtitle: item.pyq_reference.slice(0, 180),
        unitNumber: item.unit_number,
        itemId: item.id,
        status: watched ? 'ready' : vidStatus === 'ready' ? 'ready' : 'pending',
        pyqReference: item.pyq_reference,
      });
    }
  }

  if (items.length > 0) {
    steps.push({
      stepNumber: stepNo++,
      kind: 'revise_formulas',
      title: `Final Consolidation: ${subjectName} Formula Vault & Timed Quiz`,
      subtitle: 'Complete spaced-repetition flashcards and attempt a timed test in Exam Mode.',
      unitNumber: lastUnit,
      status: 'ready',
    });
  }

  return steps;
}

/**
 * Build a clean, deterministic lecture filename such as `Unit1_01_Hookes_Law.mp4`.
 */
export function buildGeneratedLectureFilename(
  unitNumber: number | null | undefined,
  sortOrder: number,
  videoTitle: string,
): string {
  const unitIdx = Number.isFinite(Number(unitNumber)) && Number(unitNumber) > 0 ? Number(unitNumber) : 1;
  const orderIdx = String(Math.max(1, Math.round(Number(sortOrder) || 1))).padStart(2, '0');
  const cleanTopic = sanitizePathSegment(videoTitle, 'Topic')
    .replace(/\s+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '');
  return `Unit${unitIdx}_${orderIdx}_${cleanTopic || 'Topic'}.mp4`;
}

/** Canonical signature for deduplicating finished NotebookLM Studio cards (`Title|Duration`). */
export function buildArtifactSignature(title: string, duration: string): string {
  const cleanTitle = String(title || '').trim().replace(/\s+/g, ' ');
  const cleanDur = String(duration || '').trim().replace(/\s+/g, '');
  return `${cleanTitle}|${cleanDur}`;
}

/**
 * Parse NotebookLM quota reset / schedule strings such as:
 * - "Limit resets at 14:30"
 * - "Limit resets at 2:00 PM"
 * - "Scheduled for after 2am"
 * - "Scheduled for after 20 minutes"
 * - "Try again in 2 hours"
 * Returns local calendar next occurrence or falls back cleanly to `fallbackHours`.
 */
export function parseNotebookLmResetTime(
  text: string,
  fallbackHours = 5,
  now = new Date(),
): { retryAfterIso: string; parsedExplicit: boolean; displayLabel: string } {
  const source = String(text || '').trim();
  if (source) {
    const relMin = source.match(/\b(?:after|in)\s+(\d+(?:\.\d+)?)\s*(?:minutes?|mins?)\b/i);
    if (relMin) {
      const mins = Math.max(1, Math.min(24 * 60, Number(relMin[1]) || 1));
      const dt = new Date(now.getTime() + mins * 60_000);
      return {
        retryAfterIso: dt.toISOString(),
        parsedExplicit: true,
        displayLabel: dt.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      };
    }

    const relHr = source.match(/\b(?:after|in)\s+(\d+(?:\.\d+)?)\s*(?:hours?|hrs?)\b/i);
    if (relHr) {
      const hrs = Math.max(0.05, Math.min(72, Number(relHr[1]) || 1));
      const dt = new Date(now.getTime() + hrs * 3600_000);
      return {
        retryAfterIso: dt.toISOString(),
        parsedExplicit: true,
        displayLabel: dt.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      };
    }

    const clockMatch = source.match(
      /(?:limit\s+resets?\s+(?:at|around)|scheduled\s+for\s+(?:after|around|at)?|resets?\s+(?:at|around)|try\s+again\s+(?:after|at)|available\s+(?:after|at))\s*(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b/i,
    );
    if (clockMatch) {
      const rawHour = Number(clockMatch[1]);
      const mins = clockMatch[2] ? Number(clockMatch[2]) : 0;
      const meridiem = clockMatch[3]?.toLowerCase() ?? '';
      if (Number.isInteger(rawHour) && Number.isInteger(mins) && mins >= 0 && mins <= 59) {
        let h24 = rawHour;
        if (meridiem === 'am') {
          if (rawHour >= 1 && rawHour <= 12) {
            h24 = rawHour === 12 ? 0 : rawHour;
          } else {
            h24 = -1;
          }
        } else if (meridiem === 'pm') {
          if (rawHour >= 1 && rawHour <= 12) {
            h24 = rawHour === 12 ? 12 : rawHour + 12;
          } else {
            h24 = -1;
          }
        } else if (!clockMatch[2] && rawHour > 23) {
          h24 = -1;
        }

        if (h24 >= 0 && h24 <= 23) {
          const candidate = new Date(
            now.getFullYear(),
            now.getMonth(),
            now.getDate(),
            h24,
            mins,
            0,
            0,
          );
          if (candidate.getTime() <= now.getTime()) {
            candidate.setDate(candidate.getDate() + 1);
          }
          return {
            retryAfterIso: candidate.toISOString(),
            parsedExplicit: true,
            displayLabel: candidate.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
          };
        }
      }
    }
  }

  const fallbackIso = computeRetryAfterIso(fallbackHours, now);
  return {
    retryAfterIso: fallbackIso,
    parsedExplicit: false,
    displayLabel: new Date(fallbackIso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
  };
}

export interface ParsedStudioArtifactInfo {
  title: string;
  duration: string;
  isGenerating: boolean;
  isScheduled: boolean;
  scheduleText: string | null;
  signature: string;
}

/** Parse raw text from NotebookLM `artifact-library-item` / `[id^="artifact-labels"]`. */
export function parseStudioArtifactLabel(
  rawLabelText: string,
  rawFullText = '',
): ParsedStudioArtifactInfo {
  const combinedLower = `${rawLabelText}\n${rawFullText}`.toLowerCase();
  const iconLigatures = new Set([
    'unread',
    'videocam',
    'play_arrow',
    'more_vert',
    'progress_activity',
    'headphones',
    'description',
    'slideshow',
    'info',
    'audio_magic_eraser',
  ]);

  const rawSource = String(rawLabelText || rawFullText || '').trim();
  const lines = rawSource
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(l => l.length > 0 && !iconLigatures.has(l.toLowerCase()));

  const scheduleMatch = `${rawLabelText}\n${rawFullText}`.match(/scheduled\s+for\s+[^\n\r·]+/i);
  const isScheduled = Boolean(scheduleMatch);
  const scheduleText = scheduleMatch ? scheduleMatch[0].trim() : null;

  const isGenerating =
    rawFullText.toLowerCase().includes('progress_activity') ||
    /\bgenerating\b/i.test(combinedLower) ||
    /\bwrapping\s+things\s+up\b/i.test(combinedLower) ||
    /\bvisualis(?:ing|ing)\s+the\s+layout\b/i.test(combinedLower);

  let duration = '';
  let title = '';

  for (const line of lines) {
    const durMatch = line.match(/\b(\d{1,2}:\d{2}(?::\d{2})?)\b/);
    const isMetaLine =
      Boolean(durMatch && (line.includes('·') || /\bsources?\b|\bago\b|\bexplainer\b|\bcinematic\b/i.test(line))) ||
      /^scheduled\s+for\b/i.test(line) ||
      /^generating\b/i.test(line);

    if (durMatch && !duration) {
      duration = durMatch[1];
    }
    if (!isMetaLine && !title) {
      title = line;
    }
  }

  if (!title && lines.length > 0) {
    title = lines[0];
  }

  return {
    title: title.trim(),
    duration,
    isGenerating,
    isScheduled,
    scheduleText,
    signature: buildArtifactSignature(title, duration),
  };
}

function tokenizeTechnicalTerms(text: string): string[] {
  const stop = new Set([
    'the', 'and', 'for', 'with', 'into', 'from', 'that', 'this', 'unit', 'chapter',
    'lecture', 'video', 'overview', 'explainer', 'cinematic', 'notes', 'study',
    'part', 'module', 'concept', 'concepts', 'introduction', 'intro', 'basics',
    'mechstudy', 'properties', 'effects', 'effect', 'various', 'different', 'systems',
    'in', 'on', 'of', 'to', 'at', 'by', 'is', 'or', 'an', 'as', 'vs',
  ]);
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .split(/\s+/)
    .filter(w => w.length >= 2 && !stop.has(w));
}

function scoreTitleOverlap(aText: string, bText: string): number {
  const aNorm = norm(aText);
  const bNorm = norm(bText);
  if (!aNorm || !bNorm) return 0;
  if (aNorm === bNorm) return 1;

  const aTokens = Array.from(new Set(tokenizeTechnicalTerms(aText)));
  const bTokens = Array.from(new Set(tokenizeTechnicalTerms(bText)));
  if (aTokens.length === 0 || bTokens.length === 0) return 0;

  const bSet = new Set(bTokens);
  let hits = 0;
  for (const t of aTokens) {
    if (bSet.has(t)) hits++;
  }
  if (hits === 0) return 0;

  const ratioMin = hits / Math.min(aTokens.length, bTokens.length);
  const ratioUnion = hits / (aTokens.length + bTokens.length - hits);
  const subBonus =
    Math.min(aNorm.length, bNorm.length) >= 8 && (aNorm.includes(bNorm) || bNorm.includes(aNorm))
      ? 0.2
      : 0;

  return Math.min(1, ratioMin * 0.65 + ratioUnion * 0.35 + subBonus);
}

export interface ArtifactMatchTargetResult {
  matchedJobItemId: number | null;
  matchedItemCanComplete: boolean;
  unitId: number | null;
  unitNumber: number | null;
  unitTitle: string | null;
  topicTitles: string[];
  score: number;
}

/**
 * Match a swept NotebookLM Studio artifact title against the subject's planned
 * `video_gen_items` and official SQLite syllabus units/topics.
 */
export function matchArtifactTitleToTarget(opts: {
  artifactTitle: string;
  jobItems: VideoGenItemRecord[];
  units: Array<{ id: number; number: number; title: string; topics?: Array<{ id: number; title: string }> }>;
}): ArtifactMatchTargetResult {
  const title = String(opts.artifactTitle || '').trim();
  let bestItem: { item: VideoGenItemRecord; score: number } | null = null;

  for (const item of opts.jobItems) {
    const titleScore = scoreTitleOverlap(title, item.video_title);
    const topicScore =
      item.topic_titles.length > 0
        ? Math.max(...item.topic_titles.map(t => scoreTitleOverlap(title, t)))
        : 0;
    const score = Math.max(titleScore, topicScore * 0.95);
    if (!bestItem || score > bestItem.score) {
      bestItem = { item, score };
    }
  }

  let bestUnit: { unitId: number; unitNumber: number; unitTitle: string; topicTitle: string | null; score: number } | null = null;
  for (const u of opts.units) {
    const uScore = scoreTitleOverlap(title, u.title);
    let topTopicTitle: string | null = null;
    let bestTScore = uScore;
    for (const t of u.topics ?? []) {
      const ts = scoreTitleOverlap(title, t.title);
      if (ts > bestTScore) {
        bestTScore = ts;
        topTopicTitle = t.title;
      }
    }
    if (!bestUnit || bestTScore > bestUnit.score) {
      bestUnit = {
        unitId: u.id,
        unitNumber: u.number,
        unitTitle: u.title,
        topicTitle: topTopicTitle,
        score: bestTScore,
      };
    }
  }

  if (bestItem && bestItem.score >= 0.42 && (!bestUnit || bestItem.score >= bestUnit.score - 0.1)) {
    return {
      matchedJobItemId: bestItem.item.id,
      matchedItemCanComplete: bestItem.item.status !== 'completed',
      unitId: bestItem.item.unit_id,
      unitNumber: bestItem.item.unit_number,
      unitTitle: bestItem.item.unit_title,
      topicTitles: bestItem.item.topic_titles,
      score: bestItem.score,
    };
  }

  if (bestUnit && bestUnit.score >= 0.28) {
    return {
      matchedJobItemId: null,
      matchedItemCanComplete: false,
      unitId: bestUnit.unitId,
      unitNumber: bestUnit.unitNumber,
      unitTitle: bestUnit.unitTitle,
      topicTitles: bestUnit.topicTitle ? [bestUnit.topicTitle] : [title],
      score: bestUnit.score,
    };
  }

  const firstUnit = opts.units[0] ?? null;
  return {
    matchedJobItemId: null,
    matchedItemCanComplete: false,
    unitId: firstUnit ? firstUnit.id : null,
    unitNumber: firstUnit ? firstUnit.number : null,
    unitTitle: firstUnit ? firstUnit.title : null,
    topicTitles: [title],
    score: bestUnit?.score ?? 0,
  };
}

/**
 * Determine if an active `lectures` row on disk already covers a planned queue item
 * so queue execution skips regenerating it and advances to the next uncovered topic.
 */
export function findCoveredExistingLectureForItem(
  item: Pick<VideoGenItemRecord, 'unit_id' | 'video_title' | 'topic_titles'>,
  existingLectures: ReadonlyArray<Pick<LectureRow, 'id' | 'unit_id' | 'title' | 'topic_summary' | 'file_path' | 'file_exists'>>,
): Pick<LectureRow, 'id' | 'unit_id' | 'title' | 'topic_summary' | 'file_path' | 'file_exists'> | null {
  const itemTokens = new Set(tokenizeTechnicalTerms(item.video_title));
  if (itemTokens.size === 0 && item.topic_titles.length === 0) return null;

  const itemNorm = norm(item.video_title);

  for (const lec of existingLectures) {
    if (lec.file_exists === false) continue;
    if (item.unit_id != null && lec.unit_id != null && Number(item.unit_id) !== Number(lec.unit_id)) {
      continue;
    }

    const lecText = `${lec.title} ${lec.topic_summary ?? ''}`;
    const lecNorm = norm(lec.title);
    if (itemNorm.length >= 6 && lecNorm && (lecNorm === itemNorm || lecNorm.includes(itemNorm) || itemNorm.includes(lecNorm))) {
      return lec;
    }

    const lecTitleTokens = Array.from(new Set(tokenizeTechnicalTerms(lec.title)));
    if (lecTitleTokens.length > 0 && itemTokens.size > 0) {
      let hits = 0;
      for (const tok of lecTitleTokens) {
        if (itemTokens.has(tok)) hits++;
      }
      const ratioMin = hits / Math.min(lecTitleTokens.length, itemTokens.size);
      if (hits >= 2 && ratioMin >= 0.6) {
        return lec;
      }
    }

    for (const topic of item.topic_titles) {
      const topicNorm = norm(topic);
      if (topicNorm.length >= 8 && norm(lecText).includes(topicNorm)) {
        return lec;
      }
      const tTokens = Array.from(new Set(tokenizeTechnicalTerms(topic)));
      if (tTokens.length >= 2) {
        const lecAllSet = new Set(tokenizeTechnicalTerms(lecText));
        let tHits = 0;
        for (const tok of tTokens) {
          if (lecAllSet.has(tok)) tHits++;
        }
        if (tHits >= 2 && tHits / tTokens.length >= 0.7) {
          return lec;
        }
      }
    }
  }

  return null;
}

function joinPreservingStyle(base: string, ...segments: string[]): string {
  if (/^[a-zA-Z]:[\\/]/.test(base) || base.includes('\\')) {
    return win32.join(base, ...segments);
  }
  return posix.join(base, ...segments);
}

/**
 * Resolve base directory where generated `.mp4` lecture videos should be organized.
 * Uses `<Downloads>/video` by default so Chrome CDP downloads and the background folder
 * watcher operate in one canonical, permission-free location.
 */
export function resolveVideoOutputBaseDir(opts: {
  videosFolderSetting?: string;
  lecturesFolderSetting?: string;
  projectRootSetting?: string;
  downloadsVideoPath?: string;
  userDataPath: string;
  pathExists?: (p: string) => boolean;
}): string {
  const checkExists = opts.pathExists ?? existsSync;
  const explicit = String(opts.videosFolderSetting || opts.lecturesFolderSetting || '').trim();
  if (explicit) return explicit;

  const dlVideo = String(opts.downloadsVideoPath || '').trim();
  if (dlVideo) return dlVideo;

  const root = String(opts.projectRootSetting || '').trim();
  if (root) {
    const videosPlural = joinPreservingStyle(root, 'Videos');
    if (checkExists(videosPlural)) return videosPlural;
    const videoSingular = joinPreservingStyle(root, 'Video');
    if (checkExists(videoSingular)) return videoSingular;
  }

  return joinPreservingStyle(opts.userDataPath, 'generated-lectures');
}

export const DEFAULT_VIDEO_FACTORY_SETTINGS: VideoFactorySettings = {
  format: 'explainer',
  pacingMode: 'sprint',
  cooldownHours: 5,
  historyLimit: 5,
  autoSweep: true,
};

/** Normalize Video Factory configuration values with safe format, pacingMode and bounds checks. */
export function normalizeVideoFactorySettings(
  raw?: Partial<VideoFactorySettings> | null,
): VideoFactorySettings {
  const fmtRaw = String(raw?.format || '').toLowerCase();
  const format: VideoFactoryFormat =
    fmtRaw === 'cinematic' || fmtRaw === 'short' ? fmtRaw : 'explainer';

  const pacingRaw = String(raw?.pacingMode || '').toLowerCase();
  const pacingMode: VideoFactoryPacingMode =
    pacingRaw === 'deep' ? 'deep' : 'sprint';

  const rawCooldown = Number(raw?.cooldownHours);
  const cooldownHours =
    Number.isFinite(rawCooldown) && rawCooldown > 0
      ? Math.max(0.5, Math.min(24, rawCooldown))
      : DEFAULT_VIDEO_FACTORY_SETTINGS.cooldownHours;

  const rawLimit = Number(raw?.historyLimit);
  const historyLimit =
    Number.isFinite(rawLimit) && rawLimit >= 1
      ? Math.max(1, Math.min(50, Math.round(rawLimit)))
      : DEFAULT_VIDEO_FACTORY_SETTINGS.historyLimit;

  const autoSweep =
    typeof raw?.autoSweep === 'boolean'
      ? raw.autoSweep
      : DEFAULT_VIDEO_FACTORY_SETTINGS.autoSweep;

  return { format, pacingMode, cooldownHours, historyLimit, autoSweep };
}

/** Build an isolated per-account staging folder inside `<Downloads>/video/_incoming/acct_<id>`. */
export function buildAccountStagingDir(downloadsVideoDir: string, accountId: number): string {
  const safeId = Math.max(1, Math.round(Number(accountId) || 1));
  return joinPreservingStyle(downloadsVideoDir, '_incoming', `acct_${safeId}`);
}

export const SEM3_THEORY_PRIORITY_CODES: readonly string[] = [
  '3ME4-06',        // Material Science and Engineering
  '3ME4-07',        // Mechanics of Solids
  '3ME4-05',        // Engineering Thermodynamics
  '3ME3-04',        // Engineering Mechanics
  '3ME2-01',        // Advance Engineering Mathematics-I
  '3ME1-03/4ME1-03', // Managerial Economics and Financial Accounting
];

/** Filter & sort Semester 3 theory subjects in exam-priority order, strictly excluding Technical Communication & labs. */
export function orderSubjectsForSem3Batch<T extends { id: number; code?: string | null; name: string; semester?: number | null; is_practical?: number | boolean }>(
  subjects: ReadonlyArray<T>,
): T[] {
  const eligible = subjects.filter(s => {
    const code = String(s.code || '').toUpperCase().trim();
    if (code === '3ME1-02' || code === '4ME1-02' || /technical\s+communication/i.test(s.name)) {
      return false;
    }
    if (s.is_practical === 1 || s.is_practical === true) {
      return false;
    }
    if (s.semester != null && Number(s.semester) !== 3) {
      return false;
    }
    return true;
  });

  const rankOf = (s: T): number => {
    const code = String(s.code || '').toUpperCase().trim();
    const idx = SEM3_THEORY_PRIORITY_CODES.findIndex(c => code === c || code.includes(c.split('/')[0]));
    return idx >= 0 ? idx : 99;
  };

  return [...eligible].sort((a, b) => {
    const ra = rankOf(a);
    const rb = rankOf(b);
    if (ra !== rb) return ra - rb;
    return a.id - b.id;
  });
}

/**
 * Given newest-first jobs (`ORDER BY id DESC`), return IDs of completed jobs exceeding `keepLimit`.
 * Never selects active (`running`, `rate_limited`, `paused`, `planning`, `failed`) jobs.
 */
export function selectCompletedJobsToPrune(
  jobsNewestFirst: ReadonlyArray<{ id: number; status: string }>,
  keepLimit = 5,
): number[] {
  const safeLimit = Math.max(1, Math.min(50, Math.round(Number(keepLimit) || 5)));
  const completedIds: number[] = [];
  for (const job of jobsNewestFirst) {
    if (job.status === 'completed') {
      completedIds.push(Number(job.id));
    }
  }
  return completedIds.slice(safeLimit);
}

/** Partition Video Factory jobs into Active Queue (`status !== 'completed'`) and History (`status === 'completed'`). */
export function splitVideoJobsActiveAndHistory<T extends { status: string }>(
  jobs: ReadonlyArray<T>,
): { activeJobs: T[]; historyJobs: T[] } {
  const activeJobs: T[] = [];
  const historyJobs: T[] = [];
  for (const job of jobs) {
    if (job.status === 'completed') {
      historyJobs.push(job);
    } else {
      activeJobs.push(job);
    }
  }
  return { activeJobs, historyJobs };
}
