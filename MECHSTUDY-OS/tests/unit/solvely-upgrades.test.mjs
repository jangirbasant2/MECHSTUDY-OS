import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { MIGRATIONS } from '../../src/main/db/schema.ts';
import { sanitizeSvgMarkup, normalizeWhiteboardLessonPayload } from '../../src/main/services/ai/whiteboardSvg.ts';
import {
  parseSafeImageProtocolFilename,
  resolveAssetWithinBaseDir,
  serveSafeImageProtocolRequest,
  decodeSafeImageDataUrl,
} from '../../src/main/services/flashcardsHelpers.ts';
import {
  isExcludedTechCommSubject,
  classifyPredictionTier,
  scoreTopicPrediction,
  selectQuestionsByTierMix,
} from '../../src/main/services/examPredictorHelpers.ts';
import {
  normalizeVerifiedSolverPayloads,
  evaluateSolverSanity,
} from '../../src/main/services/ai/verifiedSolverHelpers.ts';
import {
  insertPracticeVariationInDb,
  verifyVariationAnswerInDb,
} from '../../src/main/services/variationsHelpers.ts';

test('Phase 1 SVG sanitizer strips scripts, handlers, foreignObject, and external URLs while keeping marker-end', () => {
  const dirtySvg = `
    <svg viewBox="0 0 200 100" xmlns="http://www.w3.org/2000/svg">
      <defs>
        <marker id="arrow" markerWidth="6" markerHeight="6" refX="5" refY="3" orient="auto">
          <path d="M0,0 L6,3 L0,6 Z" fill="#38bdf8" />
        </marker>
      </defs>
      <script>alert('xss')</script>
      <foreignObject x="0" y="0" width="100" height="50"><body>evil</body></foreignObject>
      <style>.x { background: url(https://evil.invalid/bg.png); }</style>
      <line id="load-vec" x1="20" y1="20" x2="180" y2="20" stroke="#38bdf8" stroke-width="2" marker-end="url(#arrow)" onclick="steal()" onload="leak()" />
      <image href="https://evil.invalid/img.png" />
      <text x="40" y="15" fill="#e2e8f0">F = 10 kN</text>
    </svg>
  `;

  const clean = sanitizeSvgMarkup(dirtySvg);
  assert.ok(clean.includes('<svg'));
  assert.ok(clean.includes('<marker'));
  assert.ok(clean.includes('marker-end="url(#arrow)"'));
  assert.ok(clean.includes('F = 10 kN'));
  assert.equal(/<script/i.test(clean), false);
  assert.equal(/foreignObject/i.test(clean), false);
  assert.equal(/<style/i.test(clean), false);
  assert.equal(/<image/i.test(clean), false);
  assert.equal(/onclick|onload/i.test(clean), false);
  assert.equal(/evil\.invalid/i.test(clean), false);
});

test('Phase 1 normalizeWhiteboardLessonPayload guarantees safe SVG and fallback step structure', () => {
  const payload = normalizeWhiteboardLessonPayload(
    {
      steps: [
        {
          id: 1,
          title: 'Simple Bending Equation',
          narration: 'Inspect neutral axis stresses carefully.',
          boardBlocks: [{ kind: 'katex', content: '\\frac{M}{I} = \\frac{\\sigma}{y}', label: 'Flexure Formula' }],
        },
      ],
    },
    {
      subjectName: 'Mechanics of Solids',
      unitNumber: 2,
      topicTitle: 'Pure Bending Theory',
      defaultClosingPyq: {
        question: 'Find max bending stress in a simply supported beam.',
        sourceHint: 'RTU 2023',
        marks: 10,
        solution: 'Use sigma = M * y / I in base SI units.',
      },
    },
  );

  assert.equal(payload.steps.length, 1);
  assert.ok(payload.steps[0].svgDiagram?.svg.includes('<svg'));
  assert.equal(payload.closingPyq?.marks, 10);
});

test('Phase 2 Exam Predictor scoring, tier classification, Tech Comm exclusion, and tierMix selection', () => {
  assert.equal(isExcludedTechCommSubject('3ME1-02', 'Whatever'), true);
  assert.equal(isExcludedTechCommSubject('4ME1-02', ''), true);
  assert.equal(isExcludedTechCommSubject('', 'Technical Communication'), true);
  assert.equal(isExcludedTechCommSubject('3ME4-07', 'Mechanics of Solids'), false);

  assert.equal(classifyPredictionTier(92), 'TIER_1');
  assert.equal(classifyPredictionTier(85), 'TIER_2');
  assert.equal(classifyPredictionTier(74), 'TIER_3');

  const highYield = scoreTopicPrediction({
    topicTitle: 'Mohr Circle for Plane Stress',
    unitNumber: 1,
    appearances: 3,
    distinctYears: [2024, 2022, 2020],
    mistakeCount: 1,
    isCoreDerivationOrLaw: true,
  });
  assert.equal(highYield.tier, 'TIER_1');
  assert.ok(highYield.probabilityScore >= 90);
  assert.ok(highYield.reasons.some(r => r.includes('Mistake Book')));

  const pool = [
    { number: '1', questionText: 'T1 Q1', type: 'DERIVATION', marks: 10, unitNumber: 1, topicTitle: 'A', part: 'Part C', probabilityScore: 95, tier: 'TIER_1', appearances: 3, years: [2024], mistakeBoosted: false, reasons: [] },
    { number: '2', questionText: 'T1 Q2', type: 'NUMERICAL', marks: 10, unitNumber: 2, topicTitle: 'B', part: 'Part C', probabilityScore: 91, tier: 'TIER_1', appearances: 2, years: [2023], mistakeBoosted: false, reasons: [] },
    { number: '3', questionText: 'T2 Q1', type: 'NUMERICAL', marks: 4, unitNumber: 3, topicTitle: 'C', part: 'Part B', probabilityScore: 84, tier: 'TIER_2', appearances: 1, years: [2022], mistakeBoosted: false, reasons: [] },
    { number: '4', questionText: 'T3 Q1', type: 'NUMERICAL', marks: 10, unitNumber: 4, topicTitle: 'D', part: 'Part C', probabilityScore: 68, tier: 'TIER_3', appearances: 0, years: [], mistakeBoosted: false, reasons: [] },
  ];

  const safePass = selectQuestionsByTierMix(pool, 'safe_pass', 3);
  assert.equal(safePass.length, 3);
  assert.equal(safePass[0].tier, 'TIER_1');
  assert.equal(safePass[1].tier, 'TIER_1');
  assert.equal(safePass[2].tier, 'TIER_2');

  const fullScore = selectQuestionsByTierMix(pool, 'full_score', 4);
  assert.equal(fullScore.length, 4);
  assert.ok(fullScore.some(q => q.tier === 'TIER_3'));
});

test('Phase 3 Verified Engineering Solver enforces 5-block output and flags physical sanity violations', () => {
  const valid = normalizeVerifiedSolverPayloads(
    {
      problemSummary: 'Compute hoop stress in thin cylinder',
      governingLaws: [{ name: 'Hoop Stress', formulaLatex: '\\sigma_h = \\frac{p d}{2 t}' }],
      assumptions: ['Thin wall ratio t/d < 1/20'],
      givenAndConversions: [{ symbol: 'p', rawValue: '2 MPa', siValue: '2e6 Pa', unitConversionNote: 'x10^6' }],
      calculationSteps: [{ stepNumber: 1, label: 'Hoop Stress', equationLatex: '\\sigma_h = \\frac{2\\times 1}{2\\times 0.01}', resultWithUnit: '100 MPa' }],
      finalAnswer: { value: '100', unit: 'MPa', summaryLatex: '\\sigma_h = 100\\text{ MPa}' },
    },
    {
      status: 'verified',
      summary: 'Dimensions and arithmetic verified.',
      correctedAnswer: null,
      checks: [{ name: 'SI Unit Conversions', passed: true, detail: 'MPa and m consistent' }],
    },
  );
  assert.equal(valid.verification.status, 'verified');

  const impossibleEfficiency = normalizeVerifiedSolverPayloads(
    {
      problemSummary: 'Compute Carnot heat engine thermal efficiency',
      governingLaws: [{ name: 'Carnot Efficiency', formulaLatex: '\\eta = 1 - \\frac{T_L}{T_H}' }],
      assumptions: ['Reversible cycle'],
      givenAndConversions: [{ symbol: 'T_H', rawValue: '600 K', siValue: '600 K', unitConversionNote: 'SI' }],
      calculationSteps: [{ stepNumber: 1, label: 'Efficiency', equationLatex: '\\eta = 115\\%', resultWithUnit: '115 %' }],
      finalAnswer: { value: '115', unit: '%', summaryLatex: '\\eta = 115\\%' },
    },
    { status: 'verified', checks: [{ name: 'Arithmetic', passed: true, detail: 'ok' }] },
  );
  assert.equal(impossibleEfficiency.verification.status, 'warning');
  assert.ok(impossibleEfficiency.verification.checks.some(c => !c.passed && c.name.includes('Efficiency')));

  const negKelvin = evaluateSolverSanity({
    ...valid,
    finalAnswer: { value: '-15', unit: 'K', summaryLatex: 'T = -15\\text{ K}' },
  });
  assert.equal(negKelvin.status, 'warning');
  assert.ok(negKelvin.extraChecks.some(c => !c.passed && c.name.includes('Temperature')));
});

test('Phase 4 mechstudy://flashcard-diagram and pyq-figure protocol rejects traversal, bad extensions, and bad hosts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mechstudy-diag-sec-'));
  try {
    // 1x1 valid minimal PNG header+bytes (>16 bytes)
    const pngBytes = Buffer.from(
      '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
      'hex',
    );
    writeFileSync(join(dir, 'mohr_circle_1.png'), pngBytes);

    assert.equal(parseSafeImageProtocolFilename('mechstudy://flashcard-diagram/../secret.png').ok, false);
    assert.equal(parseSafeImageProtocolFilename('mechstudy://flashcard-diagram/%2e%2e/secret.png').status, 403);
    assert.equal(parseSafeImageProtocolFilename('mechstudy://flashcard-diagram/foo%5cbar.png').status, 403);
    assert.equal(parseSafeImageProtocolFilename('mechstudy://flashcard-diagram/malware.exe').status, 403);
    assert.equal(parseSafeImageProtocolFilename('mechstudy://flashcard-diagram/book.pdf').status, 403);
    assert.equal(parseSafeImageProtocolFilename('mechstudy://video/123.png').status, 400);

    assert.throws(() => resolveAssetWithinBaseDir(dir, '../outside.png'), /escapes base directory/i);

    const okRes = await serveSafeImageProtocolRequest(
      new Request('mechstudy://flashcard-diagram/mohr_circle_1.png'),
      dir,
      'flashcard-diagram',
    );
    assert.equal(okRes.status, 200);
    assert.equal(okRes.headers.get('Content-Type'), 'image/png');
    const servedBuf = Buffer.from(await okRes.arrayBuffer());
    assert.equal(servedBuf.equals(pngBytes), true);

    const figRes = await serveSafeImageProtocolRequest(
      new Request('mechstudy://pyq-figure/mohr_circle_1.png'),
      dir,
      'pyq-figure',
    );
    assert.equal(figRes.status, 200);

    const missRes = await serveSafeImageProtocolRequest(
      new Request('mechstudy://flashcard-diagram/missing.png'),
      dir,
      'flashcard-diagram',
    );
    assert.equal(missRes.status, 404);

    assert.throws(
      () => decodeSafeImageDataUrl('data:image/svg+xml;base64,PHN2Zz48L3N2Zz4='),
      /PNG, JPEG, or WebP/i,
    );
    const decoded = decodeSafeImageDataUrl(`data:image/png;base64,${pngBytes.toString('base64')}`);
    assert.equal(decoded.ext, '.png');
    assert.equal(decoded.buffer.equals(pngBytes), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Migration 25 creates whiteboard_lessons, practice_variations, flashcard diagram columns and updates review_schedule on verify', () => {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON;');
  for (const m of MIGRATIONS) {
    db.exec(m.sql);
  }

  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('whiteboard_lessons', 'practice_variations') ORDER BY name")
    .all()
    .map(r => r.name);
  assert.deepEqual(tables, ['practice_variations', 'whiteboard_lessons']);

  const fcCols = db
    .prepare('PRAGMA table_info(flashcards)')
    .all()
    .map(c => c.name);
  assert.ok(fcCols.includes('diagram_path'));
  assert.ok(fcCols.includes('diagram_side'));

  // Seed subject -> unit -> topic
  const verId = Number(
    db.prepare("INSERT INTO syllabus_versions (name, exam_type) VALUES ('RTU Test', 'RTU')").run().lastInsertRowid,
  );
  const subId = Number(
    db.prepare("INSERT INTO subjects (version_id, code, name, semester) VALUES (?, '3ME4-07', 'Mechanics of Solids', 3)").run(verId).lastInsertRowid,
  );
  const unitId = Number(
    db.prepare("INSERT INTO units (subject_id, number, title) VALUES (?, 1, 'Stress and Strain')").run(subId).lastInsertRowid,
  );
  const topicId = Number(
    db.prepare("INSERT INTO topics (unit_id, title) VALUES (?, 'Principal Stresses & Mohr Circle')").run(unitId).lastInsertRowid,
  );

  const variation = insertPracticeVariationInDb(db, {
    examType: 'RTU',
    subjectId: subId,
    subjectName: 'Mechanics of Solids',
    topicId,
    sourceKind: 'mistake',
    sourceRefId: 99,
    originalQuestion: 'Original Mohr problem',
    questionText: 'New shaft torque variation: calculate max shear stress (MPa).',
    questionType: 'numerical',
    answerKey: '64.0',
    natRangeStart: 62.72,
    natRangeEnd: 65.28,
    unit: 'MPa',
    solutionText: 'tau = 16 T / (pi d^3) = 64.0 MPa',
  });

  const wrongRes = verifyVariationAnswerInDb(db, variation.id, '41.0');
  assert.equal(wrongRes.isCorrect, false);
  assert.equal(wrongRes.reviewUpdated, true);
  const schedAfterWrong = db.prepare('SELECT interval_days, last_outcome FROM review_schedule WHERE topic_id = ?').get(topicId);
  assert.equal(schedAfterWrong.interval_days, 1);
  assert.equal(schedAfterWrong.last_outcome, 'difficult');

  const okRes = verifyVariationAnswerInDb(db, variation.id, '64.5');
  assert.equal(okRes.isCorrect, true);
  assert.equal(okRes.reviewUpdated, true);
  const schedAfterRight = db.prepare('SELECT interval_days, review_count, last_outcome FROM review_schedule WHERE topic_id = ?').get(topicId);
  assert.ok(schedAfterRight.interval_days >= 3);
  assert.equal(schedAfterRight.review_count, 2);
  assert.equal(schedAfterRight.last_outcome, 'easy');
});
