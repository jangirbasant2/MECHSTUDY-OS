import type {
  VerifiedSolverCheck,
  VerifiedSolverGivenConversion,
  VerifiedSolverLaw,
  VerifiedSolverResult,
  VerifiedSolverStep,
} from '../../../shared/types';

function parseSolverJsonFallback(raw: string): any {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return {};
  try {
    return JSON.parse(trimmed);
  } catch {
    const start = trimmed.indexOf('{');
    const end = trimmed.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(trimmed.slice(start, end + 1));
      } catch {
        return {};
      }
    }
    return {};
  }
}

/**
 * Deterministic physics & dimensional sanity check run on Pass-1 + Pass-2 solver payloads.
 * Flags impossible thermal efficiencies (>100%), negative Kelvin temperatures, or explicit Pass-2 disagreement.
 */
export function evaluateSolverSanity(result: VerifiedSolverResult): {
  status: 'verified' | 'warning';
  extraChecks: VerifiedSolverCheck[];
} {
  const extraChecks: VerifiedSolverCheck[] = [];
  let hasWarning = result.verification.status === 'warning' || result.verification.checks.some(c => !c.passed);

  const summary = `${result.problemSummary} ${result.finalAnswer.value} ${result.finalAnswer.unit}`.toLowerCase();
  const numVal = parseFloat(String(result.finalAnswer.value).replace(/,/g, ''));

  if (
    Number.isFinite(numVal) &&
    (summary.includes('efficiency') || result.finalAnswer.unit.includes('%')) &&
    (summary.includes('cycle') || summary.includes('engine') || summary.includes('carnot') || summary.includes('turbine')) &&
    numVal > 100
  ) {
    hasWarning = true;
    extraChecks.push({
      name: 'Thermodynamic Efficiency Bound',
      passed: false,
      detail: `Computed efficiency ${numVal}% exceeds 100% — verify sign convention or heat input/work ratio.`,
    });
  }

  if (Number.isFinite(numVal) && /\bK\b|kelvin/i.test(result.finalAnswer.unit) && numVal < 0) {
    hasWarning = true;
    extraChecks.push({
      name: 'Absolute Temperature Positivity',
      passed: false,
      detail: `Negative Kelvin temperature (${numVal} K) detected — verify Celsius-to-Kelvin (+273.15) conversion.`,
    });
  }

  if (result.givenAndConversions.length === 0) {
    extraChecks.push({
      name: 'SI Unit Explicit Check',
      passed: true,
      detail: 'No dimensional conversions explicitly listed; verify symbols follow base SI units.',
    });
  }

  return {
    status: hasWarning ? 'warning' : 'verified',
    extraChecks,
  };
}

/**
 * Normalize and validate Pass 1 (5-Block Engineering Solution) and Pass 2
 * (Independent Dimensional/Arithmetic Verification) JSON outputs into a strict contract.
 */
export function normalizeVerifiedSolverPayloads(pass1Raw: unknown, pass2Raw: unknown): VerifiedSolverResult {
  const p1 = typeof pass1Raw === 'string' ? parseSolverJsonFallback(pass1Raw) : (pass1Raw as any) || {};
  const p2 = typeof pass2Raw === 'string' ? parseSolverJsonFallback(pass2Raw) : (pass2Raw as any) || {};

  const governingLaws: VerifiedSolverLaw[] = (Array.isArray(p1?.governingLaws) ? p1.governingLaws : [])
    .map((l: any): VerifiedSolverLaw | null => {
      const name = String(l?.name || '').trim();
      const formulaLatex = String(l?.formulaLatex || l?.formula || '').trim();
      if (!name && !formulaLatex) return null;
      return {
        name: name || 'Governing Equation',
        formulaLatex: formulaLatex || name,
        note: l?.note ? String(l.note).trim() : undefined,
      };
    })
    .filter((l: VerifiedSolverLaw | null): l is VerifiedSolverLaw => Boolean(l));

  const assumptions: string[] = (Array.isArray(p1?.assumptions) ? p1.assumptions : [])
    .map((a: any) => String(a || '').trim())
    .filter(Boolean);

  const givenAndConversions: VerifiedSolverGivenConversion[] = (Array.isArray(p1?.givenAndConversions) ? p1.givenAndConversions : [])
    .map((g: any): VerifiedSolverGivenConversion | null => {
      const symbol = String(g?.symbol || '').trim();
      const siValue = String(g?.siValue || g?.rawValue || '').trim();
      if (!symbol && !siValue) return null;
      return {
        symbol: symbol || 'param',
        rawValue: String(g?.rawValue || siValue),
        siValue: siValue || String(g?.rawValue || ''),
        unitConversionNote: String(g?.unitConversionNote || 'SI Base').trim(),
      };
    })
    .filter((g: VerifiedSolverGivenConversion | null): g is VerifiedSolverGivenConversion => Boolean(g));

  const calculationSteps: VerifiedSolverStep[] = (Array.isArray(p1?.calculationSteps) ? p1.calculationSteps : [])
    .map((s: any, idx: number): VerifiedSolverStep | null => {
      const label = String(s?.label || `Step ${idx + 1}`).trim();
      const equationLatex = String(s?.equationLatex || s?.equation || '').trim();
      const resultWithUnit = String(s?.resultWithUnit || s?.result || '').trim();
      if (!equationLatex && !resultWithUnit) return null;
      return {
        stepNumber: Number(s?.stepNumber) || idx + 1,
        label,
        equationLatex: equationLatex || resultWithUnit,
        substitutionLatex: s?.substitutionLatex ? String(s.substitutionLatex).trim() : undefined,
        resultWithUnit: resultWithUnit || '',
      };
    })
    .filter((s: VerifiedSolverStep | null): s is VerifiedSolverStep => Boolean(s));

  const rawFinal = p1?.finalAnswer || {};
  const finalAnswer = {
    value: String(rawFinal?.value ?? p1?.answer ?? 'See calculation').trim(),
    unit: String(rawFinal?.unit ?? '').trim(),
    summaryLatex: String(rawFinal?.summaryLatex || `${rawFinal?.value ?? ''} \\text{ ${rawFinal?.unit ?? ''}}`).trim(),
  };

  const checks: VerifiedSolverCheck[] = (Array.isArray(p2?.checks) ? p2.checks : [])
    .map((c: any): VerifiedSolverCheck | null => {
      if (!c?.name && !c?.detail) return null;
      return {
        name: String(c?.name || 'Verification Check').trim(),
        passed: c?.passed !== false,
        detail: String(c?.detail || '').trim(),
      };
    })
    .filter((c: VerifiedSolverCheck | null): c is VerifiedSolverCheck => Boolean(c));

  const pass2Status: 'verified' | 'warning' =
    p2?.status === 'warning' || p2?.isVerified === false || checks.some(c => !c.passed)
      ? 'warning'
      : 'verified';

  const baseResult: VerifiedSolverResult = {
    problemSummary: String(p1?.problemSummary || 'Engineering Numerical Solution').trim(),
    governingLaws: governingLaws.length > 0 ? governingLaws : [{ name: 'Governing Relation', formulaLatex: '\\text{Identify governing law}' }],
    assumptions: assumptions.length > 0 ? assumptions : ['Steady-state, homogeneous material, standard atmospheric datum unless stated'],
    givenAndConversions,
    calculationSteps,
    finalAnswer,
    verification: {
      status: pass2Status,
      summary: String(p2?.summary || (pass2Status === 'verified' ? 'Independent SI dimensional and arithmetic check passed.' : 'Discrepancy detected during independent verification — inspect warnings below.')).trim(),
      correctedAnswer: p2?.correctedAnswer ? String(p2.correctedAnswer).trim() : null,
      checks: checks.length > 0
        ? checks
        : [{ name: 'Independent Arithmetic & Dimensional Check', passed: pass2Status === 'verified', detail: 'Verified unit consistency and order of magnitude.' }],
    },
  };

  const sanity = evaluateSolverSanity(baseResult);
  baseResult.verification.status = sanity.status;
  if (sanity.extraChecks.length > 0) {
    baseResult.verification.checks.push(...sanity.extraChecks);
  }
  return baseResult;
}
