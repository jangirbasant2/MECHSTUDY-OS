import { get, getDb } from '../../db';
import { getDocumentPageText } from '../../db/pageTextHelper';
import { checkDocumentLock } from '../library';
import {
  generateOpenRouterCompletion,
  getEffectiveOpenRouterKey,
  getEffectiveOpenRouterModel,
} from './openrouter';
import { formatReadableOpenRouterError } from './openrouterHelpers';
import { safeParseGeminiJson } from './jsonSafe';
import { normalizeVerifiedSolverPayloads } from './verifiedSolverHelpers';
import type { VerifiedSolverRequest, VerifiedSolverResult } from '../../../shared/types';

/**
 * Solve a typed or screenshot-cropped Mechanical Engineering numerical using a strict
 * 2-pass OpenRouter pipeline (preserving Google AI Studio quota for Live Voice & OCR):
 *  - Pass 1: 5-block engineering structure (Governing Laws, Assumptions, SI Conversions, Steps, Final Answer)
 *  - Pass 2: Independent dimensional, sign-convention, magnitude, and arithmetic verification pass
 */
export async function solveEngineeringNumericalVerified(
  req: VerifiedSolverRequest,
): Promise<VerifiedSolverResult> {
  const apiKey = getEffectiveOpenRouterKey();
  if (!apiKey) {
    throw new Error('OpenRouter API Key is required to run Verified Engineering Solver. Configure it in Settings -> Reader & AI.');
  }
  const model = getEffectiveOpenRouterModel();

  let docContext = '';
  if (req.contextDocumentId) {
    const doc = get<any>('SELECT id, filename, material_type FROM documents WHERE id = ?', Number(req.contextDocumentId));
    if (doc && !checkDocumentLock(doc).isLocked && req.contextPage) {
      const raw = getDocumentPageText(getDb(), Number(req.contextDocumentId), Number(req.contextPage));
      if (raw) {
        docContext = `\nPage Context (${doc.filename}, p.${req.contextPage}):\n${raw.slice(0, 1800)}`;
      }
    }
  }

  const problemDesc = [
    req.problemText?.trim(),
    req.selectedText?.trim() ? `Highlighted Text:\n${req.selectedText.trim()}` : '',
    req.subjectName?.trim() ? `Subject: ${req.subjectName.trim()}` : '',
    docContext,
  ]
    .filter(Boolean)
    .join('\n\n');

  if (!problemDesc && (!req.images || req.images.length === 0)) {
    throw new Error('Provide either a typed numerical problem or a cropped PDF screenshot to solve.');
  }

  const imageList: string[] = [];
  if (Array.isArray(req.images)) {
    for (const img of req.images.slice(0, 3)) {
      const clean = String(img || '').replace(/^data:image\/[a-z0-9+.-]+;base64,/i, '').trim();
      if (clean) {
        imageList.push(clean);
      }
    }
  }

  const pass1Prompt = `You are a Principal Mechanical Engineering Numerical Solver.
Solve the engineering problem carefully following strict SI discipline.

PROBLEM:
${problemDesc || 'Read and solve the mechanical engineering numerical shown in the attached screenshot image.'}

MANDATORY OUTPUT RULES:
1. Convert EVERY given value into strict base SI units (e.g. mm -> m, MPa -> Pa or N/mm^2 consistently, kW -> W, deg C -> K, rpm -> rad/s).
2. Use clean KaTeX expressions without outer $ delimiters inside "formulaLatex", "equationLatex", "substitutionLatex", "summaryLatex".
3. Escape EVERY LaTeX backslash inside JSON strings as double backslashes (\\\\frac, \\\\sigma, \\\\pi, \\\\times).

Return ONLY valid JSON:
{
  "problemSummary": "1-sentence restatement of what is asked",
  "governingLaws": [
    { "name": "Bending Equation", "formulaLatex": "\\\\frac{M}{I} = \\\\frac{\\\\sigma}{y}", "note": "Flexural stress formula" }
  ],
  "assumptions": ["Steady-state incompressible flow", "Linear elastic isotropic material"],
  "givenAndConversions": [
    { "symbol": "d", "rawValue": "40 mm", "siValue": "0.04 m", "unitConversionNote": "divide by 1000" }
  ],
  "calculationSteps": [
    {
      "stepNumber": 1,
      "label": "Moment of Inertia",
      "equationLatex": "I = \\\\frac{\\\\pi d^4}{64}",
      "substitutionLatex": "I = \\\\frac{\\\\pi (0.04)^4}{64}",
      "resultWithUnit": "1.2566e-7 m^4"
    }
  ],
  "finalAnswer": {
    "value": "124.5",
    "unit": "MPa",
    "summaryLatex": "\\\\sigma_{\\\\max} = 124.5 \\\\text{ MPa}"
  }
}`;

  try {
    const pass1Text = await generateOpenRouterCompletion({
      apiKey,
      model,
      messages: [
        {
          role: 'user',
          content: pass1Prompt,
          ...(imageList.length > 0 ? { images: imageList } : {}),
        },
      ],
      temperature: 0.1,
      maxTokens: 4096,
      timeoutMs: 45_000,
      jsonMode: true,
    });

    // Independent Pass 2: Dimensional analysis, sign convention, arithmetic recomputation
    const pass2Prompt = `You are an independent Engineering QA Verifier checking a numerical solution.
Verify the following Pass 1 solution strictly for:
1) SI Unit Conversions (e.g. mm->m, MPa->Pa, kW->W, rpm->rad/s)
2) Sign Conventions & Physical Laws (Carnot/Second Law limits, tension/compression signs, Kelvin conversions)
3) Arithmetic & Order of Magnitude recomputation from the listed SI values.

ORIGINAL PROBLEM:
${problemDesc || 'Solved from attached screenshot diagram'}

PASS 1 SOLUTION JSON:
${pass1Text}

Return ONLY valid JSON:
{
  "status": "verified" or "warning",
  "summary": "Brief verdict on whether units, signs, and arithmetic are verified",
  "correctedAnswer": "Optional corrected value + unit if Pass 1 made an arithmetic/unit error, else null",
  "checks": [
    { "name": "SI Unit Conversions", "passed": true, "detail": "..." },
    { "name": "Sign Convention & Physical Bounds", "passed": true, "detail": "..." },
    { "name": "Arithmetic Recomputation", "passed": true, "detail": "..." }
  ]
}`;

    const pass2Text = await generateOpenRouterCompletion({
      apiKey,
      model,
      messages: [{ role: 'user', content: pass2Prompt }],
      temperature: 0.05,
      maxTokens: 2048,
      timeoutMs: 35_000,
      jsonMode: true,
    });

    return normalizeVerifiedSolverPayloads(
      safeParseGeminiJson<any>(pass1Text),
      safeParseGeminiJson<any>(pass2Text || '{}'),
    );
  } catch (err) {
    throw new Error(`Verified Engineering Solver failed: ${formatReadableOpenRouterError(err)}`);
  }
}
