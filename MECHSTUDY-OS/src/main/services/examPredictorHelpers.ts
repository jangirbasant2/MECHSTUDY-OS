import type {
  PredictedQuestionItem,
  PredictedTierMix,
  PredictedTopicSummary,
  PredictionTier,
} from '../../shared/types';

export function isExcludedTechCommSubject(code?: string | null, name?: string | null): boolean {
  const c = String(code || '').trim().toUpperCase();
  const n = String(name || '').trim();
  return c === '3ME1-02' || c === '4ME1-02' || /technical\s+communication/i.test(n);
}

export function classifyPredictionTier(probabilityScore: number): PredictionTier {
  if (probabilityScore >= 90) return 'TIER_1';
  if (probabilityScore >= 80) return 'TIER_2';
  return 'TIER_3';
}

export interface ScoreTopicInput {
  topicTitle: string;
  unitNumber: number | null;
  appearances: number;
  distinctYears: number[];
  mistakeCount: number;
  isWeakTopic?: boolean;
  isCoreDerivationOrLaw?: boolean;
}

/**
 * Deterministic frequency + syllabus weightage + mistake-boost probability scorer.
 * Maps recurring PYQs + weak spots to transparent scores (`62..99`) and tiers (`TIER_1`..`TIER_3`).
 */
export function scoreTopicPrediction(input: ScoreTopicInput): PredictedTopicSummary {
  const years = Array.from(new Set(input.distinctYears.filter(y => Number.isFinite(y) && y > 1990))).sort((a, b) => b - a);
  const appearances = Math.max(0, Number(input.appearances) || 0);
  const mistakeCount = Math.max(0, Number(input.mistakeCount) || 0);

  let score = 62;
  const reasons: string[] = [];

  if (appearances >= 3 || years.length >= 3) {
    score += 24;
    reasons.push(`Repeated ${Math.max(appearances, years.length)}x across past exams`);
  } else if (appearances === 2 || years.length === 2) {
    score += 18;
    reasons.push(`Appeared 2x (${years.join(', ')})`);
  } else if (appearances === 1) {
    score += 11;
    reasons.push(years.length ? `Previously asked (${years[0]})` : 'Previous year exam topic');
  } else {
    reasons.push('Core official syllabus topic');
  }

  // Recent exam bonus
  if (years.length > 0 && years[0] >= 2022) {
    score += 4;
  }

  // Core law / derivation bonus for university/GATE staples
  if (input.isCoreDerivationOrLaw) {
    score += 7;
    reasons.push('Fundamental law / staple derivation');
  }

  // Mistake Book & weak-topic personalization boost
  if (mistakeCount > 0) {
    score += Math.min(14, mistakeCount * 7);
    reasons.push(`Boosted from your Mistake Book (${mistakeCount} logged)`);
  } else if (input.isWeakTopic) {
    score += 9;
    reasons.push('Prioritized weak syllabus topic');
  }

  const clamped = Math.max(60, Math.min(99, Math.round(score)));
  return {
    topicTitle: input.topicTitle,
    unitNumber: input.unitNumber,
    probabilityScore: clamped,
    tier: classifyPredictionTier(clamped),
    appearances,
    years,
    mistakeCount,
    reasons,
  };
}

export function looksLikeCoreEngineeringStaple(text: string): boolean {
  return /\b(derive|derivation|theorem|law|equation|bernoulli|euler|mohr|rankine|carnot|otto|diesel|brayton|clausius|enthalpy|entropy|torsion|bending|stress|strain|centroid|friction|equilibrium|phase diagram|iron carbon|ttt|miller|heat treatment|crystal)\b/i.test(
    text || '',
  );
}

/**
 * Select candidate questions according to the user's chosen `tierMix`:
 * - `safe_pass`: Tier 1 (>=90%) first, then Tier 2 (80-89%), then Tier 3
 * - `balanced`: ~55% Tier 1, ~30% Tier 2, ~15% Tier 3
 * - `full_score`: includes Tier 3 challenge/rank-booster numericals (~40% T1, ~30% T2, ~30% T3)
 */
export function selectQuestionsByTierMix(
  candidates: PredictedQuestionItem[],
  tierMix: PredictedTierMix,
  targetCount: number,
): PredictedQuestionItem[] {
  if (targetCount <= 0 || candidates.length === 0) return [];

  const t1 = candidates.filter(c => c.tier === 'TIER_1').sort((a, b) => b.probabilityScore - a.probabilityScore);
  const t2 = candidates.filter(c => c.tier === 'TIER_2').sort((a, b) => b.probabilityScore - a.probabilityScore);
  const t3 = candidates.filter(c => c.tier === 'TIER_3').sort((a, b) => b.probabilityScore - a.probabilityScore);

  const picked: PredictedQuestionItem[] = [];
  const usedKeys = new Set<string>();

  const pushFrom = (pool: PredictedQuestionItem[], maxPick: number) => {
    for (const item of pool) {
      if (picked.length >= targetCount || maxPick <= 0) break;
      const key = item.questionText.trim().toLowerCase().slice(0, 120);
      if (usedKeys.has(key)) continue;
      usedKeys.add(key);
      picked.push(item);
      maxPick--;
    }
  };

  if (tierMix === 'safe_pass') {
    pushFrom(t1, targetCount);
    pushFrom(t2, targetCount - picked.length);
    pushFrom(t3, targetCount - picked.length);
  } else if (tierMix === 'full_score') {
    const c1 = Math.max(1, Math.round(targetCount * 0.4));
    const c2 = Math.max(1, Math.round(targetCount * 0.3));
    const c3 = Math.max(1, targetCount - c1 - c2);
    pushFrom(t1, c1);
    pushFrom(t2, c2);
    pushFrom(t3, c3);
    // Fill any remaining slots across tiers
    pushFrom(t1, targetCount - picked.length);
    pushFrom(t2, targetCount - picked.length);
    pushFrom(t3, targetCount - picked.length);
  } else {
    // 'balanced'
    const c1 = Math.max(1, Math.round(targetCount * 0.55));
    const c2 = Math.max(1, Math.round(targetCount * 0.3));
    const c3 = Math.max(0, targetCount - c1 - c2);
    pushFrom(t1, c1);
    pushFrom(t2, c2);
    pushFrom(t3, c3);
    pushFrom(t1, targetCount - picked.length);
    pushFrom(t2, targetCount - picked.length);
    pushFrom(t3, targetCount - picked.length);
  }

  return picked.slice(0, targetCount).map((q, idx) => ({
    ...q,
    number: String(idx + 1),
  }));
}
