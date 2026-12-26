import type { WhiteboardTeachingPreset } from '../../../shared/types';

export interface BeatPromptBuildInput {
  mode: 'RTU' | 'GATE';
  tutorLevel: string;
  preset: WhiteboardTeachingPreset;
  subjectCode?: string | null;
  subjectName: string;
  unitNumber: number | null;
  unitTitle: string | null;
  moduleIndex: number;
  totalModules: number;
  phaseLabel: string;
  topicsList: string[];
  teachingStyle: string;
  notesContextText: string;
  solvedPyqBlock?: {
    question: string;
    sourceHint: string;
    marks: number;
    verifiedSolutionSummary: string;
    verifiedBadge: boolean;
  } | null;
  practicePyq?: {
    question: string;
    sourceHint: string;
    marks: number;
    solution: string;
  } | null;
}

/**
 * Detect Advanced Engineering Mathematics or heavily quantitative numerical courses
 * so GP Sir Question-First + Pre-Check + Zero-Skip algebra discipline activates automatically.
 */
export function isMathOrQuantitativeSubject(
  subjectName: string,
  topicLabel: string,
  subjectCode?: string | null,
): boolean {
  const code = String(subjectCode || '').toUpperCase();
  if (/^(?:3|4|5)ME2-0?1$/.test(code) || code.includes('MA') || code.includes('ME2-01')) {
    return true;
  }
  const combined = `${subjectName} ${topicLabel}`.toLowerCase();
  return /\b(mathematics|math|calculus|differential\s+equation|laplace|fourier|transform|eigen|matrix|matrices|numerical\s+method|runge|simpson|newton\s+raphson|gauss|interpolation|probability|statistics|partial\s+differential|vector\s+calculus|complex\s+variable|z-transform|taylor|seidel)\b/i.test(
    combined,
  );
}

/**
 * Build the explicit BKP + GP Sir Hybrid (or Pure GATE / Custom) instructional rubric
 * injected into the OpenRouter Whiteboard lesson generator prompt.
 */
export function buildHybridPedagogyRubric(opts: {
  preset: WhiteboardTeachingPreset;
  isMathCourse: boolean;
  teachingStyle: string;
}): string {
  if (opts.preset === 'pure_gate') {
    return `TEACHING PERSONA: Pure GATE Professor (Concise Formal Rigor)
${opts.teachingStyle}
- Focus strictly on clear formal English derivations, physical boundary diagrams, explicit applicability conditions, base SI unit discipline, exam sign traps, and a final Back-Substitution / Dimensional Check step.`;
  }

  if (opts.preset === 'custom') {
    return `TEACHING PERSONA: Custom Professor Teaching Style
${opts.teachingStyle}
- Also preserve Applicability Pre-Checks, strict base SI unit conversions, zero skipped algebra, and an explicit Back-Substitution / Dimensional Check before marking a PYQ verified.`;
  }

  // Default: BKP + GP Sir Hybrid
  const mathFocus = opts.isMathCourse
    ? `GP SIR MATH PRIORITY (ACTIVE FOR THIS MATH/NUMERICAL SUBJECT):
   - Skip long abstract theory walls: cover the intuition & Method A vs Method B comparison crisply in 1-2 sheets, then teach ALL steps through worked PYQs.
   - Explicitly write a MANDATORY PRE-CHECK block before solving (verify theorem hypotheses, linearity/order, diagonal dominance, boundary conditions, step size h, radians mode).`
    : `BKP + GP SIR CONCEPTUAL-TO-NUMERICAL BALANCE:
   - First explain every new mechanical/physical concept in friendly Hinglish intuition ("Chalo pehle feel lete hain ki system ke andar kya chal raha hai...") paired with an incremental from-scratch sketch.
   - Add symbol & pronunciation cues on the board ("ye 'v' nahi, 'nu' hai" / "sigma normal stress aur tau shear stress hai").
   - Immediately follow with the formal definition ("Ab isi baat ko exam-ready English mein dekho...") so RTU/GATE theory answers score full marks.`;

  return `TEACHING PERSONA: BKP + GP Sir Hybrid Teaching Engine (Default)
${opts.teachingStyle}

MANDATORY BKP + GP SIR RULES:
1. BKP Two-Layer Intuition & Incremental Sketching:
   - In "spoken_line", blend friendly relatable Hinglish with crisp technical terms cleanly ("Ab isi baat ko exam-ready English mein dekho...").
   - Draw diagrams incrementally beat-by-beat: skeleton walls/axes -> labels & Greek symbol cues -> main boxed formula -> use "erase_region" to swap/rearrange an old curve or rearranged formula in place!
   - End multi-case concepts cleanly with a "comparison_grid_2x2" quadrant summary.
2. ${mathFocus}
3. Zero Skipped Steps & Pointer Linking:
   - List EVERY given parameter clearly, convert non-SI units explicitly (cm -> m, mm -> m, kPa -> Pa, MPa -> N/m^2, deg C -> K, rpm -> rad/s), and use "circle_and_link" to draw an arrow from a given/intermediate value directly to where it is substituted!
   - Flag exact EXAM TRAP & CALCULATOR WARNINGS (sign conventions, calculator RAD vs DEG mode, iteration stopping tolerance).
4. Pause & Mandatory Back-Check:
   - After writing any PYQ statement cleanly, insert a "pause_for_student" command (seconds: 6) so the student tries setting up the problem before the solution reveals.
   - Every solved PYQ MUST end with a visible BACK-SUBSTITUTION / DIMENSIONAL VERIFICATION step checking LHS = RHS or SI units before highlighting the Verified Answer.`;
}

export function buildBeatPromptText(opts: BeatPromptBuildInput): string {
  const isFinalAct = opts.moduleIndex === opts.totalModules - 1;
  const isMathCourse = isMathOrQuantitativeSubject(
    opts.subjectName,
    opts.topicsList.join(' '),
    opts.subjectCode,
  );
  const personaRubric = buildHybridPedagogyRubric({
    preset: opts.preset,
    isMathCourse,
    teachingStyle: opts.teachingStyle,
  });

  const actInstruction =
    opts.moduleIndex === 0
      ? isMathCourse && opts.preset === 'bkp_gp_hybrid'
        ? `Generate 3 DETAILED TEACHING SHEETS (Sheets 1 to 3 — GP Sir Question-First + BKP Intuition):
- Sheet 1 ("sheetRole": "intuition"): Quick relatable intuition (Hinglish -> Exam-Ready English definition) + Side-by-Side Method Contrast (Method A vs Method B / when to pick which) with incremental diagram skeleton.
- Sheet 2 ("sheetRole": "derivation"): Mandatory Applicability Pre-Check conditions (e.g., linearity, diagonal dominance, steady/initial conditions) + Calculator Mode & Exam Trap checklist + Governing formula build-up.
- Sheet 3 ("sheetRole": "derivation"): Complete Step-by-Step Mathematical Derivation / Algorithm Walkthrough showing EVERY algebraic/calculus step and using "circle_and_link" to connect parameters.`
        : `Generate 3 DETAILED TEACHING SHEETS (Sheets 1 to 3 — BKP Visual Intuition -> Exam English):
- Sheet 1 ("sheetRole": "intuition"): Real Engineering Apparatus / Stick-Figure Intuition drawn skeleton-first from scratch (cylinder walls, piston, beam supports, 3D axes — STRICTLY ZERO generic "Response vs State" charts!). Spoken in relatable Hinglish, followed by crisp "Exam-Ready English Definition" text block.
- Sheet 2 ("sheetRole": "intuition"): Deeper Physical Mechanism + Greek Symbol Cues + Formula Box + in-place live mutation via "erase_region" swapping an old curve/value for the updated relation.
- Sheet 3 ("sheetRole": "derivation"): Complete Step-by-Step Derivation (Part A) — zero skipped algebra, showing every calculus/balance line while explaining WHY.`
      : !isFinalAct
        ? `Generate 3 DETAILED TEACHING SHEETS (Sheets ${opts.moduleIndex * 3 + 1} to ${opts.moduleIndex * 3 + 3}):
- Sheet 1 ("sheetRole": "derivation"): Complete Derivation (Part B) — integration limits, boundary conditions, "circle_and_link" pointing substituted terms, and sign-convention warnings.
- Sheet 2 ("sheetRole": "formula_toolkit"): Formula Toolkit & Strict SI Unit Conversion Matrix (mm->m, kPa->Pa, deg C->K, rpm->rad/s) + Calculator RAD/DEG & GATE Exam Traps.
- Sheet 3 ("sheetRole": "formula_toolkit"): 2x2 Visual Contrast Summary using a "comparison_grid_2x2" command comparing 4 cases/behaviors side-by-side + include a mid-lesson "checkpoint" MCQ/numerical!`
        : `Generate 2 DETAILED VERIFIED PYQ SHEETS (Final Act — Sheets ${opts.moduleIndex * 3 + 1} to ${opts.moduleIndex * 3 + 2}):
- Sheet 1 ("sheetRole": "solved_pyq", "pyqVerified": ${Boolean(opts.solvedPyqBlock?.verifiedBadge)}, "pyqSourceBadge": ${JSON.stringify(opts.solvedPyqBlock?.sourceHint || 'Exam-Pattern PYQ')}): Draw physical setup / matrix + list Given Data + SI Unit Conversions + Applicability Pre-Check + include a "pause_for_student" beat so the student attempts the setup before viewing steps!
- Sheet 2 ("sheetRole": "solved_pyq", "pyqVerified": ${Boolean(opts.solvedPyqBlock?.verifiedBadge)}, "pyqSourceBadge": ${JSON.stringify(opts.solvedPyqBlock?.sourceHint || 'Exam-Pattern PYQ')}): Zero-Skip Solution using "circle_and_link" for substitutions + Mandatory BACK-SUBSTITUTION / DIMENSIONAL CHECK + Highlighted Verified Final Answer + closing PYQ preview ("closingPyq").

PRE-VERIFIED SOLVED PYQ DATA (USE THESE EXACT VERIFIED STEPS, UNITS & BACK-CHECK):
${(opts.solvedPyqBlock?.verifiedSolutionSummary || 'Solve a standard GATE/RTU SI numerical rigorously with pre-check and back-substitution.').slice(0, 1400)}`;

  return `You are MECHSTUDY OS Whiteboard Tutor teaching on a 1280x720 DARK-MODE chalkboard (#0B1120).

SUBJECT: ${opts.subjectName} (${opts.mode} · ${opts.tutorLevel} level)
${opts.unitNumber ? `UNIT: Unit ${opts.unitNumber}${opts.unitTitle ? ` — ${opts.unitTitle}` : ''}` : ''}
ACT ${opts.moduleIndex + 1} OF ${opts.totalModules} (${opts.phaseLabel})
TOPICS TO COVER THOROUGHLY: ${opts.topicsList.map((t, i) => `${i + 1}. ${t}`).join(' | ')}

${personaRubric}
${opts.notesContextText}

${actInstruction}

CRITICAL BEAT-TO-PENCIL 1-TO-1 SYNCHRONIZATION RULES:
1. Every sheet MUST contain 4 to 6 "beats" in "beats[]".
2. Inside EACH beat:
   - "spoken_line": 1-2 crisp conversational sentences spoken by Leda Voice RIGHT NOW (NO raw $$ or LaTeX backslashes in "spoken_line" — say "sigma equals M y over I", "d Q minus d W equals d U").
   - "pencil_actions": ONLY the exact strokes/text/equations/mutations drawn WHILE "spoken_line" is spoken!
   - 1-TO-1 RULE: Whatever "spoken_line" describes ("cylinder walls", "erasing old wave", "pointing P into formula", "2x2 comparison"), THOSE EXACT commands MUST appear in that beat's "pencil_actions"!
3. DARK-BOARD HIGH-CONTRAST COLORS: Chalk white "#F8FAFC", cyan "#38BDF8", amber "#FBBF24", emerald "#34D399", coral "#FB7185" on "#0B1120".
4. NON-OVERLAPPING 1280x720 LAYOUT (STRICT BOUNDS):
   - Left Zone (X: 50..560, Y: 115..640): Diagrams, apparatus sketches, axes, FBDs, vectors, curves.
   - Right Zone (X: 600..1210, Y: 115..650): Step text ("write_text", space Y >= 58px, size 17-20) & equations ("write_equation", space Y >= 72px, size 19-22). Keep X <= 620 for multi-word lines so zero right clipping happens.
   - For "comparison_grid_2x2", devote an entire dedicated sheet cleanly to that grid + optional title!
   - ZERO IMAGES OR URLS: NEVER emit image ops, .png/.pdf strings, or URLs.
5. JSON ESCAPING & STRICT VALIDITY: Double-escape EVERY LaTeX backslash inside JSON strings (\\\\frac, \\\\sigma, \\\\Delta, \\\\theta). NEVER use double quotes " inside strings (use single quotes '). NEVER write "..." ellipsis or comments inside JSON.

ALLOWED PENCIL COMMANDS ONLY:
- { "op": "draw_line", "x1": 120, "y1": 220, "x2": 120, "y2": 500, "color": "#F8FAFC", "strokeWidth": 3 }
- { "op": "draw_arrow", "x1": 180, "y1": 480, "x2": 180, "y2": 390, "label": "Q in", "color": "#FB7185", "strokeWidth": 3 }
- { "op": "draw_rect", "x1": 122, "y1": 280, "w": 220, "h": 28, "color": "#38BDF8", "fill": "rgba(56,189,248,0.16)" }
- { "op": "draw_circle", "cx": 300, "cy": 380, "r": 110, "color": "#38BDF8" }
- { "op": "draw_arc", "cx": 300, "cy": 380, "r": 55, "startAngle": 0, "endAngle": 90, "color": "#FBBF24" }
- { "op": "draw_path", "points": [[120,440],[200,340],[310,270],[450,235]], "smooth": true, "color": "#34D399" }
- { "op": "write_text", "x": 610, "y": 150, "text": "Step 1: Define system boundary", "size": 19, "color": "#F8FAFC" }
- { "op": "write_equation", "x": 610, "y": 220, "latex": "\\\\delta Q - \\\\delta W = dU", "size": 22, "color": "#38BDF8" }
- { "op": "highlight", "x": 600, "y": 205, "w": 360, "h": 54, "style": "box", "color": "#FBBF24" }
- { "op": "erase_region", "x": 600, "y": 200, "w": 380, "h": 65 }
- { "op": "circle_and_link", "x1": 650, "y1": 150, "r1": 34, "x2": 720, "y2": 295, "color": "#FBBF24" }
- { "op": "comparison_grid_2x2", "title": "Four Cases Compared", "quadrants": [{ "heading": "Case 1", "points": ["Point A", "Formula B"] }, { "heading": "Case 2", "points": ["Point C", "Formula D"] }, { "heading": "Case 3", "points": ["Point E", "Formula F"] }, { "heading": "Case 4", "points": ["Point G", "Formula H"] }] }
- { "op": "pause_for_student", "seconds": 6, "promptText": "Pause 6s: Try converting units to SI and setting up the balance equation yourself!" }

Return ONLY valid JSON:
{
  "title": "${opts.unitTitle || opts.topicsList[0]} — BKP & GP Sir Lecture",
  "sheets": [
    {
      "id": 1,
      "title": "Physical Intuition and Setup",
      "sheetRole": "intuition",
      "beats": [
        {
          "id": 1,
          "spoken_line": "Chalo pehle intuitive sense samajhte hain ki system ke andar kya ho raha hai.",
          "pencil_actions": [
            { "op": "draw_line", "x1": 150, "y1": 180, "x2": 150, "y2": 500, "color": "#F8FAFC", "strokeWidth": 3 },
            { "op": "write_text", "x": 610, "y": 150, "text": "Intuition: Boundary separates system from surroundings", "size": 19, "color": "#F8FAFC" }
          ]
        }
      ],
      "checkpoint": null
    }
  ]${isFinalAct && opts.practicePyq ? `,
  "closingPyq": {
    "question": ${JSON.stringify(opts.practicePyq.question)},
    "sourceHint": ${JSON.stringify(opts.practicePyq.sourceHint)},
    "marks": ${opts.practicePyq.marks},
    "solution": ${JSON.stringify(opts.practicePyq.solution || 'Apply governing equation cleanly in SI units and verify units.')}
  }` : ''}
}`;
}
