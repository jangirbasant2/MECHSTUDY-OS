import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PDFDocument } from 'pdf-lib';

import { all, closeDb, get, getDb, initDb, run } from '../../src/main/db';
import { seedSyllabus } from '../../src/main/services/seed';
import { listSubjects } from '../../src/main/services/syllabus';
import { listQuestions, listMistakes, createQuestion } from '../../src/main/services/practice';
import {
  createRtuExamPaper,
  exportRtuPaper,
  getGateCbtPaper,
  getGateMistakes,
  submitGateAttempt,
} from '../../src/main/services/pyqIngest';
import {
  selectSubjectSourcePdfs,
  splitPdfForNotebookLm,
} from '../../src/main/services/videoFactorySources';
import { updateVideoGenJobStatusForTest } from './video-factory-helper';
import { dropTempDatabase, useTempDatabase } from './helpers';

const tmp = useTempDatabase('exam-paper-vf');
const exportDir = mkdtempSync(join(tmpdir(), 'mechstudy-pdf-exp-'));

before(() => {
  initDb();
  seedSyllabus();
});

after(() => {
  closeDb();
  dropTempDatabase(tmp);
  rmSync(exportDir, { recursive: true, force: true });
});

test('RTU MT-1 (60m), MT-2 (60m) & End-Sem (180m) paper generation and PDF export work offline with Tech Comm excluded', async () => {
  const rtuSubs = listSubjects('RTU');
  assert.equal(
    rtuSubs.some(s => s.code === '3ME1-02' || s.code === '4ME1-02' || /technical communication/i.test(s.name)),
    false,
    'Technical Communication must never be listed in RTU subjects',
  );

  const thermo = rtuSubs.find(s => s.code === '3ME4-05');
  assert.ok(thermo, '3ME4-05 Engineering Thermodynamics must exist');

  // MT-1 (Units 1 & 2, 60 min / 30 marks)
  const mt1 = await createRtuExamPaper(thermo.id, 'MT1', [1, 2]);
  assert.equal(mt1.duration_minutes, 60);
  assert.equal(mt1.total_marks, 30);
  assert.equal(mt1.source, 'local_fallback');

  const mt1PdfPath = join(exportDir, 'thermo-mt1.pdf');
  await exportRtuPaper(mt1.id, mt1PdfPath);
  const mt1Bytes = readFileSync(mt1PdfPath);
  assert.ok(mt1Bytes.slice(0, 5).toString('utf8').startsWith('%PDF-'));
  assert.ok(mt1Bytes.length > 1000);

  // MT-2 (Units 3, 4 & 5, 60 min / 30 marks)
  const mt2 = await createRtuExamPaper(thermo.id, 'MT2', [3, 4, 5]);
  assert.equal(mt2.duration_minutes, 60);
  assert.equal(mt2.total_marks, 30);

  // End-Sem (Units 1-5, 180 min / 100 marks)
  const endSem = await createRtuExamPaper(thermo.id, 'END_SEM', [1, 2, 3, 4, 5]);
  assert.equal(endSem.duration_minutes, 180);
  assert.equal(endSem.total_marks, 100);
});

test('GATE CBT paper attempt submission persists valid exam_attempts FK and enforces RTU/GATE isolation', () => {
  const rtuSubs = listSubjects('RTU');
  const gateSubs = listSubjects('GATE');
  const rtuSubId = rtuSubs[0].id;
  const gateSubId = gateSubs[0].id;

  createQuestion({
    text: 'RTU only derivation problem for cycle efficiency',
    type: 'short',
    subjectId: rtuSubId,
    exam: 'RTU',
    marks: 8,
  });
  createQuestion({
    text: 'GATE only Carnot NAT efficiency numerical',
    type: 'numerical',
    subjectId: gateSubId,
    exam: 'GATE',
    marks: 2,
    answer: '0.5',
  });

  const gateQs = listQuestions({ examType: 'GATE' });
  assert.ok(gateQs.some(q => q.text.includes('GATE only Carnot')));
  assert.equal(gateQs.some(q => q.text.includes('RTU only derivation')), false);

  const paper = getGateCbtPaper('PRACTICE');
  assert.ok(paper.attemptId && paper.attemptId > 0);

  const res = submitGateAttempt({
    attemptId: paper.attemptId,
    examType: 'GATE_MOCK',
    timeSpentSeconds: 950,
    score: 2,
    maxScore: 2,
    responsesJson: JSON.stringify({ 1: '0.5' }),
    mistakes: [
      {
        question_id: 1,
        subject_name: 'Thermodynamics',
        section: 'Mechanical Engineering',
        question_text: 'Sample GATE Mistake',
        correct_answer: 'A',
        user_answer: 'B',
        marks: 2,
        negative_marks_lost: 0.66,
      },
    ],
  });

  assert.equal(res.attemptId, paper.attemptId);
  assert.equal(res.mistakesRecorded, 1);

  const attemptRow = get<{ score: number; time_spent_seconds: number }>(
    'SELECT score, time_spent_seconds FROM exam_attempts WHERE id = ?',
    paper.attemptId,
  );
  assert.equal(attemptRow?.score, 2);
  assert.equal(attemptRow?.time_spent_seconds, 950);

  const mistakes = getGateMistakes('Thermodynamics');
  assert.ok(mistakes.some(m => m.attempt_id === paper.attemptId));

  // Ensure RTU mistake filter stays isolated
  run(`
    INSERT INTO mistakes (question_text, wrong_approach, correct_concept, exam_type, subject_name)
    VALUES ('RTU Heat Transfer Q1', 'Missed radiation factor', 'Apply Stefan-Boltzmann law', 'RTU', 'Heat Transfer')
  `);
  const gateMistakesList = listMistakes({ examType: 'GATE' });
  assert.equal(gateMistakesList.some((m: any) => m.question_text === 'RTU Heat Transfer Q1'), false);
});

test('SQLite video_gen_jobs persists rate-limited cooldown and scheduler-ready rows cleanly', () => {
  const ins = run(
    `INSERT INTO video_gen_jobs (mode, subject_name, notebook_name, status, total_items, completed_items, cooldown_hours)
     VALUES ('RTU', 'Fluid Mechanics', 'MECHSTUDY — Fluid Mechanics', 'running', 5, 2, 5)`,
  );
  const jobId = Number(ins.lastInsertRowid);

  updateVideoGenJobStatusForTest(jobId, 'rate_limited', '2020-01-01T00:00:00.000Z');
  const dueRows = all<{ id: number; status: string; retry_after: string }>(
    `SELECT id, status, retry_after FROM video_gen_jobs WHERE status = 'rate_limited' AND id = ?`,
    jobId,
  );
  assert.equal(dueRows.length, 1);
  assert.equal(dueRows[0].retry_after, '2020-01-01T00:00:00.000Z');
});

test('selectSubjectSourcePdfs prioritizes detailed notes and splitPdfForNotebookLm leaves original SHA-256 unchanged', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mechstudy-vf-int-'));
  try {
    const db = getDb();
    const rtuSubs = listSubjects('RTU');
    const mos = rtuSubs.find(s => s.code === '3ME4-07');
    assert.ok(mos, '3ME4-07 Mechanics of Solids must exist');

    const detailedPath = join(dir, 'MOS_Complete_Handwritten_Notes.pdf');
    const shortPath = join(dir, 'MOS_Short_Revision_Notes.pdf');

    const pdf = await PDFDocument.create();
    for (let i = 0; i < 10; i++) pdf.addPage([595, 842]);
    writeFileSync(detailedPath, await pdf.save());
    writeFileSync(shortPath, '%PDF-1.4\n%short\n');

    const beforeHash = createHash('sha256').update(readFileSync(detailedPath)).digest('hex');

    run(
      `INSERT INTO documents (path, filename, size_bytes, page_count, material_type, subject_id, available)
       VALUES (?, 'MOS_Short_Revision_Notes.pdf', 1200, 15, 'short_notes', ?, 1)`,
      shortPath,
      mos.id,
    );
    run(
      `INSERT INTO documents (path, filename, size_bytes, page_count, material_type, subject_id, available)
       VALUES (?, 'MOS_Complete_Handwritten_Notes.pdf', ?, 10, 'notes', ?, 1)`,
      detailedPath,
      readFileSync(detailedPath).length,
      mos.id,
    );

    const selected = selectSubjectSourcePdfs(db, mos.id, mos.name, mos.code);
    assert.ok(selected.length >= 1);
    assert.equal(selected[0].filename, 'MOS_Complete_Handwritten_Notes.pdf');
    assert.equal(selected[0].isShortNotesFallback, false);

    const chunks = await splitPdfForNotebookLm([selected[0]], join(dir, 'chunks'), {
      maxPages: 4,
      maxBytes: 10 * 1024 * 1024,
    });
    assert.equal(chunks.length, 3);
    assert.deepEqual(
      chunks.map(c => [c.startPage, c.endPage, c.wasSplit]),
      [
        [1, 4, true],
        [5, 8, true],
        [9, 10, true],
      ],
    );

    const afterHash = createHash('sha256').update(readFileSync(detailedPath)).digest('hex');
    assert.equal(afterHash, beforeHash);

    assert.throws(
      () => selectSubjectSourcePdfs(db, 999, 'Technical Communication', '3ME1-02'),
      /excluded/i,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
