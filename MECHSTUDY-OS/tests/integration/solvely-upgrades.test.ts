import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { closeDb, get, getDb, initDb, run } from '../../src/main/db';
import { seedSyllabus } from '../../src/main/services/seed';
import { listSubjects } from '../../src/main/services/syllabus';
import {
  previewExamPredictions,
  generatePredictedMockPaper,
  gradePredictedMockAttempt,
  exportPredictedMockPdf,
} from '../../src/main/services/examPredictor';
import { compileCheatSheetPdf } from '../../src/main/services/export';
import {
  listWhiteboardLessons,
  getWhiteboardLesson,
  deleteWhiteboardLesson,
  exportWhiteboardLessonPdf,
} from '../../src/main/services/ai/whiteboard';
import { normalizeWhiteboardLessonPayload } from '../../src/main/services/ai/whiteboardSvg';
import { insertPracticeVariationInDb } from '../../src/main/services/variationsHelpers';
import { verifySimilarVariationAnswer, listSimilarVariations } from '../../src/main/services/variations';
import { dropTempDatabase, useTempDatabase } from './helpers';

const tmp = useTempDatabase('solvely');
const exportDir = join(tmp, 'exports');

before(() => {
  initDb();
  seedSyllabus();
});

after(() => {
  closeDb();
  dropTempDatabase(tmp);
});

test('Exam Predictor enforces RTU vs GATE isolation, excludes Tech Comm, generates PDF, and grades into mode-specific mistakes', async () => {
  const rtuSubjects = listSubjects('RTU');
  const gateSubjects = listSubjects('GATE');
  const mos = rtuSubjects.find(s => /Mechanics of Solids/i.test(s.name))!;
  const gateSom = gateSubjects.find(s => /Strength of Materials/i.test(s.name)) || gateSubjects[0];
  assert.ok(mos, 'Mechanics of Solids RTU subject must exist');
  assert.ok(gateSom, 'GATE subject must exist');

  // Verify Technical Communication (3ME1-02 / 4ME1-02) is excluded everywhere
  const techComm = get<{ id: number }>(
    "SELECT id FROM subjects WHERE code IN ('3ME1-02', '4ME1-02') LIMIT 1",
  );
  if (techComm) {
    assert.throws(
      () => previewExamPredictions({ examMode: 'RTU', subjectId: techComm.id }),
      /Technical Communication.*excluded/i,
    );
  }

  // Verify cross-mode isolation rejects GATE preview on RTU subject ID
  assert.throws(
    () => previewExamPredictions({ examMode: 'GATE', subjectId: mos.id }),
    /Mode Isolation Violation/i,
  );

  // Seed recurring RTU PYQs and an open RTU mistake vs GATE PYQ/mistake
  for (const yr of [2024, 2023, 2022]) {
    run(
      `INSERT INTO rtu_pyqs (subject_id, subject_code, subject_name, unit_number, year, part, question_text, marks, solution_text)
       VALUES (?, ?, ?, 1, ?, 'Part C', ?, 10, 'Apply Mohr circle equations with principal stress angle 2 theta.')`,
      mos.id,
      mos.code || '3ME4-07',
      mos.name,
      yr,
      `Derive principal stress relations and construct Mohr Circle for plane stress state (${yr}).`,
    );
  }
  run(
    `INSERT INTO mistakes (question_text, wrong_approach, correct_concept, error_category, review_status, exam_type, subject_name)
     VALUES ('Mohr Circle shear sign convention slip', 'Flipped tau sign', 'Clock-wise shear plotted above sigma axis', 'conceptual', 'open', 'RTU', ?)`,
    mos.name,
  );

  run(
    `INSERT INTO gate_pyqs (subject_id, subject_code, subject_name, year, question_number, type, question_text, answer_key, marks)
     VALUES (?, ?, ?, 2024, 15, 'NAT', 'GATE ONLY Rayleigh damping eigenfrequency calculation', '12.5', 2)`,
    gateSom.id,
    gateSom.code || 'GATE-ME',
    gateSom.name,
  );

  const previews = previewExamPredictions({ examMode: 'RTU', subjectId: mos.id, selectedUnits: [1, 2] });
  assert.ok(previews.length > 0);
  const topHighYield = previews.find(t => t.tier === 'TIER_1');
  assert.ok(topHighYield, 'Recurring PYQ + mistake should yield a TIER_1 prediction');

  const mock = await generatePredictedMockPaper({
    examMode: 'RTU',
    pattern: 'RTU_END_SEM',
    tierMix: 'safe_pass',
    subjectId: mos.id,
    selectedUnits: [1, 2],
    enrichWithAi: false,
  });
  assert.ok(mock.paperId > 0);
  assert.equal(mock.examMode, 'RTU');
  assert.ok(mock.questions.length > 0);
  assert.equal(
    mock.questions.some(q => q.questionText.includes('GATE ONLY Rayleigh')),
    false,
    'GATE PYQs must NEVER leak into RTU Predicted Mock',
  );

  const pdfPath = join(exportDir, 'mos-predicted.pdf');
  await exportPredictedMockPdf(mock.paperId, pdfPath);
  const pdfBytes = readFileSync(pdfPath);
  assert.ok(pdfBytes.slice(0, 5).toString('utf8').startsWith('%PDF-'));
  assert.ok(pdfBytes.length > 1000);

  const gateMistakesBefore = get<{ c: number }>('SELECT COUNT(*) c FROM gate_mistakes')!.c;
  const gradeRes = gradePredictedMockAttempt({
    paperId: mock.paperId,
    examMode: 'RTU',
    subjectId: mos.id,
    subjectName: mos.name,
    responses: [
      {
        number: mock.questions[0].number,
        questionText: mock.questions[0].questionText,
        type: mock.questions[0].type,
        marks: mock.questions[0].marks,
        userAnswer: 'Complete derivation written cleanly',
        selfMarked: 'correct',
      },
      ...(mock.questions[1]
        ? [
            {
              number: mock.questions[1].number,
              questionText: mock.questions[1].questionText,
              type: mock.questions[1].type,
              marks: mock.questions[1].marks,
              userAnswer: 'wrong guess',
              selfMarked: 'wrong' as const,
            },
          ]
        : []),
    ],
  });
  assert.ok(gradeRes.correctCount >= 1);
  const gateMistakesAfter = get<{ c: number }>('SELECT COUNT(*) c FROM gate_mistakes')!.c;
  assert.equal(gateMistakesAfter, gateMistakesBefore, 'Grading RTU predicted mock must not insert into gate_mistakes');
});

test('Last-Night Exam Cheat Sheet merges formulas, Tier-1 predicted PYQ topics, and track-isolated mistakes into valid PDF', async () => {
  const outPath = join(exportDir, 'last-night-rtu.pdf');
  const res = await compileCheatSheetPdf({
    title: 'RTU Sem 3 MOS Last-Night Cheat Sheet',
    examTrack: 'RTU',
    subjectName: 'Mechanics of Solids',
    semester: 3,
    includePredictedTopics: true,
    formulas: [
      {
        title: 'Flexural Bending Equation',
        topic: 'Pure Bending',
        latex: 'M / I = sigma / y = E / R',
        conditions: 'Plane sections remain plane; linear elastic isotropic material',
      },
    ],
    outPath,
  });

  assert.ok(existsSync(res.outPath));
  assert.ok(res.pages >= 1);
  assert.equal(res.formulaCount, 1);
  assert.ok(res.topicCount >= 1);
  const pdfBytes = readFileSync(outPath);
  assert.ok(pdfBytes.slice(0, 5).toString('utf8').startsWith('%PDF-'));
});

test('Whiteboard lesson persists offline in whiteboard_lessons and exports clean pdf-lib board PDF', async () => {
  const mos = listSubjects('RTU').find(s => /Mechanics of Solids/i.test(s.name))!;
  const lessonPayload = normalizeWhiteboardLessonPayload(
    {
      title: 'Shear Stress in Circular Shafts',
      steps: [
        {
          id: 1,
          title: 'Torsion Assumption & Shear Strain',
          narration: 'Twist angle varies linearly along radius r from shaft centerline.',
          boardBlocks: [
            { kind: 'katex', content: '\\frac{T}{J} = \\frac{\\tau}{r} = \\frac{G\\theta}{L}', label: 'Torsion Equation' },
            { kind: 'example', content: 'Given T = 2 kN.m, d = 50 mm -> tau_max = 16T/(pi d^3) = 81.49 MPa.' },
          ],
          svgDiagram: {
            caption: 'Shaft cross-section linear shear variation',
            svg: '<svg viewBox="0 0 220 120"><circle cx="80" cy="60" r="42" fill="none" stroke="#38bdf8" stroke-width="2"/><script>alert(9)</script></svg>',
            callouts: [{ label: 'Outer Fiber Max Tau' }],
          },
        },
      ],
      closingPyq: {
        question: 'Find power transmitted by 60 mm solid shaft at 240 rpm with allowable shear stress 50 MPa.',
        sourceHint: 'RTU 2022',
        marks: 10,
        solution: 'P = 2 * pi * N * T / 60.',
      },
    },
    { subjectName: mos.name, unitNumber: 3, topicTitle: 'Torsion of Circular Shafts' },
  );

  // Confirm XSS script was stripped cleanly during normalization
  assert.equal(/<script/i.test(lessonPayload.steps[0].svgDiagram?.svg || ''), false);

  const ins = run(
    `INSERT INTO whiteboard_lessons
       (mode, semester, subject_id, subject_name, unit_number, topic_title, title, lesson_json, created_at, updated_at)
     VALUES ('RTU', 3, ?, ?, 3, 'Torsion of Circular Shafts', ?, ?, datetime('now'), datetime('now'))`,
    mos.id,
    mos.name,
    lessonPayload.title,
    JSON.stringify(lessonPayload),
  );
  const id = Number(ins.lastInsertRowid);

  const list = listWhiteboardLessons({ mode: 'RTU', subjectId: mos.id });
  assert.ok(list.some(item => item.id === id));

  const fetched = getWhiteboardLesson(id);
  assert.ok(fetched);
  assert.equal(fetched.lesson.steps.length, 1);

  const boardPdfPath = join(exportDir, 'whiteboard-torsion.pdf');
  const exportRes = await exportWhiteboardLessonPdf(id, boardPdfPath);
  assert.ok(exportRes.pages >= 1);
  const bytes = readFileSync(boardPdfPath);
  assert.ok(bytes.slice(0, 5).toString('utf8').startsWith('%PDF-'));

  assert.equal(deleteWhiteboardLesson(id), true);
  assert.equal(getWhiteboardLesson(id), null);
  rmSync(boardPdfPath, { force: true });
});

test('Similar numerical variations track RTU vs GATE isolation and update review_schedule via integration service', () => {
  const mos = listSubjects('RTU').find(s => /Mechanics of Solids/i.test(s.name))!;
  const topic = get<{ id: number }>(
    `SELECT t.id FROM topics t JOIN units u ON u.id = t.unit_id WHERE u.subject_id = ? LIMIT 1`,
    mos.id,
  )!;

  const created = insertPracticeVariationInDb(getDb(), {
    examType: 'RTU',
    subjectId: mos.id,
    subjectName: mos.name,
    topicId: topic.id,
    sourceKind: 'pyq',
    originalQuestion: 'Original beam bending stress problem',
    questionText: 'Compute maximum bending stress for 40 mm x 80 mm section with M = 3.2 kN.m (MPa).',
    questionType: 'numerical',
    answerKey: '75',
    natRangeStart: 73.5,
    natRangeEnd: 76.5,
    unit: 'MPa',
    solutionText: 'I = bd^3/12 = 1.7067e-6 m^4, sigma = My/I = 75 MPa.',
  });

  const evalRes = verifySimilarVariationAnswer(created.id, '3*25'); // evaluates mathExpr -> 75!
  assert.equal(evalRes.isCorrect, true);
  assert.equal(evalRes.reviewUpdated, true);
  assert.ok(evalRes.xpAwarded > 0);

  const rtuList = listSimilarVariations('RTU');
  const gateList = listSimilarVariations('GATE');
  assert.ok(rtuList.some(v => v.id === created.id));
  assert.equal(gateList.some(v => v.id === created.id), false);
});
