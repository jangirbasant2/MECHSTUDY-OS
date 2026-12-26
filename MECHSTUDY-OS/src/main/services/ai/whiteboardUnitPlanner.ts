export interface UnitModulePlan {
  moduleIndex: number;
  totalModules: number;
  phaseLabel:
    | 'Physical Intuition & Core Concepts'
    | 'Step-by-Step Derivations & Formula Toolkit'
    | 'Verified Solved PYQ & Practice Challenge';
  topicTitles: string[];
  targetSheetRange: string;
}

export function isExcludedTechCommTopic(code?: string | null, name?: string | null): boolean {
  const c = String(code || '').trim().toUpperCase();
  const n = String(name || '').trim();
  return c === '3ME1-02' || c === '4ME1-02' || /technical\s+communication/i.test(n);
}

/**
 * Deterministically partition ANY topic or complete unit into a deep 3-act
 * GATE/RTU professor lesson spanning 8-12 detailed sheets:
 *   - Act 0 (Sheets 1-3): Physical Apparatus Diagram + First Principles + Derivation Part A
 *   - Act 1 (Sheets 4-6): Complete Algebra/Calculus Derivation Part B + Formula Toolkit + Exam Traps & Checkpoint
 *   - Act 2 (Sheets 7-9+): Mandatory Verified Solved PYQ + Final Practice PYQ Challenge
 */
export function planCompleteUnitCurriculum(input: {
  subjectCode?: string | null;
  subjectName: string;
  unitNumber?: number | null;
  unitTitle?: string | null;
  topics: Array<{ number?: number; title: string }>;
}): UnitModulePlan[] {
  if (isExcludedTechCommTopic(input.subjectCode, input.subjectName)) {
    throw new Error('Technical Communication (3ME1-02/4ME1-02) is excluded from MECHSTUDY OS.');
  }

  const orderedTopics = [...input.topics]
    .sort((a, b) => (Number(a.number) || 0) - (Number(b.number) || 0))
    .map(t => String(t.title || '').trim())
    .filter(t => t && !isExcludedTechCommTopic(null, t));

  const topicList =
    orderedTopics.length > 0
      ? orderedTopics
      : [String(input.unitTitle || `Unit ${input.unitNumber || 1} Fundamentals`).trim()];

  // Ensure minimum 3 rich pedagogical acts (8-12 sheets total) even for a single focused topic!
  if (topicList.length === 1) {
    const t = topicList[0];
    return [
      {
        moduleIndex: 0,
        totalModules: 3,
        phaseLabel: 'Physical Intuition & Core Concepts',
        topicTitles: [t],
        targetSheetRange: 'Sheets 1–3',
      },
      {
        moduleIndex: 1,
        totalModules: 3,
        phaseLabel: 'Step-by-Step Derivations & Formula Toolkit',
        topicTitles: [t],
        targetSheetRange: 'Sheets 4–6',
      },
      {
        moduleIndex: 2,
        totalModules: 3,
        phaseLabel: 'Verified Solved PYQ & Practice Challenge',
        topicTitles: [t],
        targetSheetRange: 'Sheets 7–9',
      },
    ];
  }

  // Partition multi-topic units cleanly across balanced non-empty acts without duplicating or skipping any topic
  const chunkCount = Math.min(topicList.length, Math.min(4, Math.max(2, Math.ceil(topicList.length / 2))));
  const actCount = chunkCount + 1;
  const plans: UnitModulePlan[] = [];

  let cursor = 0;
  for (let i = 0; i < chunkCount; i++) {
    const remainingTopics = topicList.length - cursor;
    const remainingChunks = chunkCount - i;
    const take = Math.ceil(remainingTopics / remainingChunks);
    const slice = topicList.slice(cursor, cursor + take);
    cursor += take;
    plans.push({
      moduleIndex: i,
      totalModules: actCount,
      phaseLabel:
        i === 0 ? 'Physical Intuition & Core Concepts' : 'Step-by-Step Derivations & Formula Toolkit',
      topicTitles: slice,
      targetSheetRange: `Sheets ${i * 3 + 1}–${i * 3 + 3}`,
    });
  }

  plans.push({
    moduleIndex: actCount - 1,
    totalModules: actCount,
    phaseLabel: 'Verified Solved PYQ & Practice Challenge',
    topicTitles: topicList,
    targetSheetRange: `Sheets ${chunkCount * 3 + 1}–${chunkCount * 3 + 3}`,
  });

  return plans;
}
