export type RtuPaperSubMode = 'END_SEM' | 'MT1' | 'MT2';

export interface RtuFallbackUnit {
  unitNumber: number;
  title: string;
  topics?: string[];
}

export interface RtuFallbackPyq {
  unit_number?: number | null;
  part?: string | null;
  question_number?: string | null;
  question_text: string;
  marks?: number | null;
  solution_text?: string | null;
}

export interface GeneratedRtuQuestion {
  number: string;
  text: string;
  marks: number;
  unit: number;
  solution: string;
}

export interface GeneratedRtuSection {
  name: string;
  description: string;
  questions: GeneratedRtuQuestion[];
}

export interface GeneratedRtuPaper {
  title: string;
  totalMarks: number;
  durationMinutes: number;
  sections: GeneratedRtuSection[];
  source?: 'gemini' | 'local_fallback';
}

function cleanTopicLabel(raw: string): string {
  return String(raw || '')
    .replace(/\s+/g, ' ')
    .trim();
}

function buildTopicQuestion(
  unit: RtuFallbackUnit,
  topic: string,
  kind: 'short' | 'analytical' | 'derivation',
): { text: string; solution: string } {
  const unitTitle = cleanTopicLabel(unit.title);
  const t = cleanTopicLabel(topic) || unitTitle;
  if (kind === 'short') {
    return {
      text: `Define ${t} and state its governing formula with SI units (Unit ${unit.unitNumber}: ${unitTitle}).`,
      solution: `State standard definition of ${t}, write the governing equation cleanly, define every symbol with SI units, and list any standard assumptions.`,
    };
  }
  if (kind === 'analytical') {
    return {
      text: `Explain the analytical formulation and working principles of ${t} from Unit ${unit.unitNumber} (${unitTitle}), and illustrate with a step-by-step calculation procedure.`,
      solution: `Start from fundamentals of ${t}, draw a neat schematic/FBD, write governing balance equations, and show boundary conditions and unit checks.`,
    };
  }
  return {
    text: `Derive the complete mathematical expression for ${t} under Unit ${unit.unitNumber} (${unitTitle}), stating assumptions, boundary conditions, and practical engineering applications.`,
    solution: `Draw labeled diagram, derive the governing differential/algebraic relation for ${t} step by step, box the final result, and discuss limiting cases.`,
  };
}

/**
 * Deterministic RTU Exam Paper assembler used when offline, missing an API key,
 * or after Gemini transient failures/timeouts so paper generation never blocks exam practice.
 */
export function buildOfflineRtuPaperFallback(params: {
  subjectName: string;
  subjectCode?: string | null;
  mode: RtuPaperSubMode;
  units: RtuFallbackUnit[];
  pyqs?: RtuFallbackPyq[];
}): GeneratedRtuPaper {
  const { subjectName, subjectCode, mode } = params;
  const safeUnits: RtuFallbackUnit[] =
    params.units.length > 0
      ? params.units
      : (mode === 'MT1' ? [1, 2] : mode === 'MT2' ? [3, 4, 5] : [1, 2, 3, 4, 5]).map((n) => ({
          unitNumber: n,
          title: `Unit ${n}`,
          topics: [`Core concepts of Unit ${n}`],
        }));

  const selectedNums = new Set(safeUnits.map((u) => u.unitNumber));
  const poolPyqs = (params.pyqs ?? []).filter(
    (q) =>
      q.question_text?.trim() &&
      (q.unit_number == null || selectedNums.size === 0 || selectedNums.has(Number(q.unit_number))),
  );

  const usedTexts = new Set<string>();
  const pickPyq = (partPrefix: string, targetUnit?: number): RtuFallbackPyq | null => {
    const match =
      poolPyqs.find(
        (q) =>
          !usedTexts.has(q.question_text) &&
          String(q.part || '').toUpperCase().includes(partPrefix.toUpperCase()) &&
          (targetUnit === undefined || Number(q.unit_number) === targetUnit),
      ) ||
      poolPyqs.find(
        (q) =>
          !usedTexts.has(q.question_text) &&
          (targetUnit === undefined || Number(q.unit_number) === targetUnit),
      ) ||
      poolPyqs.find((q) => !usedTexts.has(q.question_text));
    if (match) usedTexts.add(match.question_text);
    return match ?? null;
  };

  // Build rolling topic cursor across chosen units
  const unitTopics = safeUnits.map((u) => ({
    unit: u,
    topics: (u.topics && u.topics.length > 0 ? u.topics : [u.title]).filter(Boolean),
    cursor: 0,
  }));

  const nextTopicForUnitIndex = (idx: number): { unit: RtuFallbackUnit; topic: string } => {
    const bucket = unitTopics[idx % unitTopics.length];
    const topic = bucket.topics[bucket.cursor % bucket.topics.length] || bucket.unit.title;
    bucket.cursor += 1;
    return { unit: bucket.unit, topic };
  };

  const partACount = mode === 'END_SEM' ? 10 : 4;
  const partBCount = mode === 'END_SEM' ? 7 : 3;
  const partCCount = mode === 'END_SEM' ? 5 : 2;

  const partA: GeneratedRtuQuestion[] = [];
  for (let i = 0; i < partACount; i++) {
    const { unit, topic } = nextTopicForUnitIndex(i);
    const pyq = pickPyq('A', unit.unitNumber);
    const synthetic = buildTopicQuestion(unit, topic, 'short');
    const sub = String.fromCharCode(97 + i); // (a)..(j)
    partA.push({
      number: `1(${sub})`,
      text: pyq?.question_text?.trim() || synthetic.text,
      marks: 2,
      unit: unit.unitNumber,
      solution: pyq?.solution_text?.trim() || synthetic.solution,
    });
  }

  const partBMarks = mode === 'END_SEM' ? 8 : 4;
  const partB: GeneratedRtuQuestion[] = [];
  for (let i = 0; i < partBCount; i++) {
    const { unit, topic } = nextTopicForUnitIndex(i + 1);
    const pyq = pickPyq('B', unit.unitNumber);
    const synthetic = buildTopicQuestion(unit, topic, 'analytical');
    partB.push({
      number: String(2 + i),
      text: pyq?.question_text?.trim() || synthetic.text,
      marks: partBMarks,
      unit: unit.unitNumber,
      solution: pyq?.solution_text?.trim() || synthetic.solution,
    });
  }

  const partCMarks = mode === 'END_SEM' ? 15 : 7;
  const partC: GeneratedRtuQuestion[] = [];
  for (let i = 0; i < partCCount; i++) {
    const { unit, topic } = nextTopicForUnitIndex(i + 2);
    const pyq = pickPyq('C', unit.unitNumber);
    const synthetic = buildTopicQuestion(unit, topic, 'derivation');
    partC.push({
      number: String(2 + partBCount + i),
      text: pyq?.question_text?.trim() || synthetic.text,
      marks: partCMarks,
      unit: unit.unitNumber,
      solution: pyq?.solution_text?.trim() || synthetic.solution,
    });
  }

  const codePrefix = subjectCode ? `[${subjectCode}] ` : '';
  const modeLabel =
    mode === 'END_SEM'
      ? 'Predicted End-Semester Paper'
      : mode === 'MT1'
      ? 'Mid-Term 1 Exam'
      : 'Mid-Term 2 Exam';

  return {
    title: `${codePrefix}${subjectName} - ${modeLabel}`,
    totalMarks: mode === 'END_SEM' ? 100 : 30,
    durationMinutes: mode === 'END_SEM' ? 180 : 60,
    source: 'local_fallback',
    sections: [
      {
        name: 'Part A',
        description:
          mode === 'END_SEM'
            ? 'Short compulsory conceptual questions (10 x 2 = 20 Marks)'
            : 'Short compulsory questions (4 x 2 = 8 Marks)',
        questions: partA,
      },
      {
        name: 'Part B',
        description:
          mode === 'END_SEM'
            ? 'Analytical / Numerical problems (Attempt any 5 of 7, 5 x 8 = 40 Marks)'
            : 'Analytical / Numerical problems (Attempt any 2 of 3, 2 x 4 = 8 Marks)',
        questions: partB,
      },
      {
        name: 'Part C',
        description:
          mode === 'END_SEM'
            ? 'Comprehensive derivations & design problems (Attempt any 2 of 5 + design weightage = 40 Marks)'
            : 'In-depth derivations / design questions (Attempt both, 2 x 7 = 14 Marks)',
        questions: partC,
      },
    ],
  };
}
