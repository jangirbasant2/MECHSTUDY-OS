import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { all, closeDb, get, getDb, initDb, run } from '../../src/main/db';
import { seedSyllabus } from '../../src/main/services/seed';
import { listSubjects } from '../../src/main/services/syllabus';
import { DEFAULT_WHITEBOARD_TEACHING_STYLE, getAiSettings, updateAiSettings } from '../../src/main/services/ai/settings';
import { planCompleteUnitCurriculum } from '../../src/main/services/ai/whiteboardUnitPlanner';
import { getDocumentPageText, queryDocumentTopicPages } from '../../src/main/db/pageTextHelper';
import { validateAndNormalizePencilLesson } from '../../src/shared/whiteboardCommands';
import { exportWhiteboardLessonPdf, getWhiteboardLesson } from '../../src/main/services/ai/whiteboard';
import { dropTempDatabase, useTempDatabase } from './helpers';

const tmp = useTempDatabase('openrouter-wb');

before(() => {
  initDb();
  seedSyllabus();
});

after(() => {
  closeDb();
  dropTempDatabase(tmp);
});

test('OpenRouter API key and model persist independently alongside Google AI Studio Gemini key', () => {
  const sampleOrKey = ['sk-or', 'v1-unit-test-key-0001'].join('-');
  const sampleGemKey = ['AIza', 'SyTestGeminiLiveKey0000000000000000'].join('');
  updateAiSettings({
    openrouterApiKey: sampleOrKey,
    openrouterModel: 'anthropic/claude-3.5-sonnet',
    apiKey: sampleGemKey,
    selectedModel: 'gemini-2.5-flash',
  });

  const cfg = getAiSettings();
  assert.equal(cfg.openrouterApiKey, sampleOrKey);
  assert.equal(cfg.openrouterModel, 'anthropic/claude-3.5-sonnet');
  assert.equal(cfg.apiKey, sampleGemKey);
  assert.equal(cfg.selectedModel, 'gemini-2.5-flash');

  // Updating OpenRouter model must not clobber Gemini key
  updateAiSettings({ openrouterModel: 'deepseek/deepseek-r1' });
  const updated = getAiSettings();
  assert.equal(updated.openrouterModel, 'deepseek/deepseek-r1');
  assert.equal(updated.apiKey, sampleGemKey);

  // Teaching persona preset defaults to bkp_gp_hybrid & persists custom/pure_gate cleanly
  assert.equal(updated.whiteboardTeachingPreset, 'bkp_gp_hybrid');
  assert.ok((updated.whiteboardTeachingStyle || '').includes('Hinglish'));
  updateAiSettings({ whiteboardTeachingPreset: 'pure_gate' });
  assert.equal(getAiSettings().whiteboardTeachingPreset, 'pure_gate');
  assert.ok((getAiSettings().whiteboardTeachingStyle || '').includes('Pure') || (getAiSettings().whiteboardTeachingStyle || '').includes('GATE Mechanical'));
  updateAiSettings({ whiteboardTeachingPreset: 'custom', whiteboardTeachingStyle: 'Custom GATE Prof: 1. FBD first 2. SI units always.' });
  assert.equal(getAiSettings().whiteboardTeachingPreset, 'custom');
  assert.equal(getAiSettings().whiteboardTeachingStyle, 'Custom GATE Prof: 1. FBD first 2. SI units always.');
  updateAiSettings({ whiteboardTeachingPreset: 'bkp_gp_hybrid', whiteboardTeachingStyle: '' });
  assert.equal(getAiSettings().whiteboardTeachingStyle, DEFAULT_WHITEBOARD_TEACHING_STYLE);
});

test('Complete-unit planner covers every topic of seeded RTU Mechanics of Solids Unit 1 & exports multi-sheet vector PDF', async () => {
  const mos = listSubjects('RTU').find(s => /Mechanics of Solids/i.test(s.name))!;
  assert.ok(mos);

  const unit1 = get<{ id: number; number: number; title: string }>(
    'SELECT id, number, title FROM units WHERE subject_id = ? AND number = 1',
    mos.id,
  )!;
  const topics = all<{ number: number; title: string }>(
    'SELECT number, title FROM topics WHERE unit_id = ? ORDER BY number ASC, sort_order ASC, id ASC',
    unit1.id,
  );
  assert.ok(topics.length > 0);

  const modules = planCompleteUnitCurriculum({
    subjectCode: mos.code,
    subjectName: mos.name,
    unitNumber: unit1.number,
    unitTitle: unit1.title,
    topics,
  });
  assert.ok(modules.length >= 3);
  assert.equal(modules.slice(0, -1).flatMap(m => m.topicTitles).length, topics.length);

  // Save a multi-sheet beat-synced lesson directly & verify vector PDF rendering via pdf-lib
  const lessonPayload = validateAndNormalizePencilLesson(
    {
      title: 'MOS Unit 1 Complete Pencil Lesson',
      segments: [
        {
          id: 1,
          title: 'Stress-Strain Diagram',
          sheetRole: 'intuition',
          beats: [
            {
              id: 1,
              spoken_line: 'First we sketch the strain axis on the x-axis and stress axis on the y-axis.',
              pencil_actions: [
                { op: 'draw_arrow', x1: 100, y1: 500, x2: 480, y2: 500, label: 'Strain epsilon' },
                { op: 'draw_arrow', x1: 100, y1: 500, x2: 100, y2: 160, label: 'Stress sigma' },
              ],
            },
            {
              id: 2,
              spoken_line: 'Next the ductile curve rises linearly under Hooke law then yields.',
              pencil_actions: [
                { op: 'draw_path', points: [[100, 500], [180, 310], [210, 295], [320, 210], [420, 260]], smooth: true },
                { op: 'write_equation', x: 600, y: 220, latex: '\\sigma = E \\varepsilon' },
              ],
            },
          ],
        },
        {
          id: 2,
          title: 'Solved PYQ: Mohr Circle Principal Stress',
          sheetRole: 'solved_pyq',
          pyqVerified: true,
          pyqSourceBadge: 'GATE ME 2020 · 2 Marks',
          beats: [
            {
              id: 1,
              spoken_line: 'Drawing Mohr circle centered at average normal stress.',
              pencil_actions: [
                { op: 'draw_circle', cx: 300, cy: 360, r: 120, color: '#38bdf8' },
                { op: 'draw_arc', cx: 300, cy: 360, r: 45, startAngle: 0, endAngle: 60, color: '#fbbf24' },
                { op: 'highlight', x: 590, y: 200, w: 340, h: 60, style: 'box', color: '#fbbf24' },
              ],
            },
          ],
        },
      ],
    },
    { subjectName: mos.name, unitNumber: 1, topicTitle: unit1.title },
  );

  const ins = run(
    `INSERT INTO whiteboard_lessons
       (mode, semester, subject_id, subject_name, unit_number, topic_title, title, lesson_json, created_at, updated_at)
     VALUES ('RTU', 3, ?, ?, 1, ?, ?, ?, datetime('now'), datetime('now'))`,
    mos.id,
    mos.name,
    unit1.title,
    lessonPayload.title,
    JSON.stringify(lessonPayload),
  );
  const id = Number(ins.lastInsertRowid);
  const rec = getWhiteboardLesson(id);
  assert.ok(rec);
  assert.equal(rec.lesson.segments?.length, 2);
  assert.equal(rec.lesson.segments?.[0].beats?.length, 2);
  assert.equal(rec.lesson.segments?.[1].pyqVerified, true);

  const pdfPath = join(tmp, 'multi-sheet-pencil.pdf');
  const exportRes = await exportWhiteboardLessonPdf(id, pdfPath);
  assert.equal(exportRes.pages, 2);
  const bytes = readFileSync(pdfPath);
  assert.ok(bytes.slice(0, 5).toString('utf8').startsWith('%PDF-'));
});

test('Consecutive topic lookups against real SQLite schema v25+ never throw missing column ocr_text', async () => {
  const insDoc = run(
    `INSERT INTO documents (path, rel_path, filename, size_bytes, page_count, has_text_layer, available)
     VALUES (?, ?, ?, 1024, 3, 1, 1)`,
    join(tmp, 'mos_notes.pdf'),
    'mos_notes.pdf',
    'mos_notes.pdf',
  );
  const docId = Number(insDoc.lastInsertRowid);

  const pages = [
    { page: 1, text: 'Simple axial stress sigma = P / A and Hooke Law within proportional limit.' },
    { page: 2, text: 'Bending moment diagram and shear force relation dM/dx = V along beam.' },
    { page: 3, text: 'Torsion of circular shaft tau / r = T / J = G * theta / L.' },
  ];
  for (const p of pages) {
    run(
      'INSERT INTO document_pages (document_id, page, text, source, confidence) VALUES (?, ?, ?, ?, 1.0)',
      docId,
      p.page,
      p.text,
      'pdfjs',
    );
    run(
      'INSERT INTO fts_pages (text, document_id, page, source) VALUES (?, ?, ?, ?)',
      p.text,
      docId,
      p.page,
      'pdfjs',
    );
  }

  const db = getDb();
  const consecutiveTopics = [
    ['axial', 'stress', 'Hooke'],
    ['bending', 'moment', 'shear'],
    ['torsion', 'shaft', 'theta'],
  ];

  consecutiveTopics.forEach((terms, idx) => {
    const matched = queryDocumentTopicPages(db, docId, terms, 3);
    assert.ok(matched.length >= 1);
    assert.equal(matched[0].page, idx + 1);
    assert.ok(getDocumentPageText(db, docId, idx + 1).length > 20);
  });

  // Also test Math + Thermodynamics consecutive docs + new live mutation commands PDF export
  const insMathDoc = run(
    `INSERT INTO documents (path, rel_path, filename, size_bytes, page_count, has_text_layer, available)
     VALUES (?, ?, ?, 2048, 2, 1, 1)`,
    join(tmp, 'adv_math_thermo.pdf'),
    'adv_math_thermo.pdf',
    'adv_math_thermo.pdf',
  );
  const mathDocId = Number(insMathDoc.lastInsertRowid);
  const mathPages = [
    { page: 1, text: 'Laplace transform linearity L{f(t)} and Runge Kutta fourth order initial value check.' },
    { page: 2, text: 'First law thermodynamics piston cylinder dQ = dU + dW and Clausius entropy inequality.' },
  ];
  for (const p of mathPages) {
    run('INSERT INTO document_pages (document_id, page, text, source, confidence) VALUES (?, ?, ?, ?, 1.0)', mathDocId, p.page, p.text, 'pdfjs');
    run('INSERT INTO fts_pages (text, document_id, page, source) VALUES (?, ?, ?, ?)', p.text, mathDocId, p.page, 'pdfjs');
  }
  assert.equal(queryDocumentTopicPages(db, mathDocId, ['laplace', 'runge'], 2)[0].page, 1);
  assert.equal(queryDocumentTopicPages(db, mathDocId, ['entropy', 'piston'], 2)[0].page, 2);

  // Verify erase_region, circle_and_link, comparison_grid_2x2 & pause_for_student persist & export cleanly to PDF
  const bkpLesson = validateAndNormalizePencilLesson(
    {
      title: 'BKP + GP Sir Live Mutation Board',
      segments: [
        {
          id: 1,
          title: 'In-Place Rearrangement & 2x2 Grid',
          sheetRole: 'formula_toolkit',
          pyqVerified: true,
          pyqSourceBadge: 'RTU End-Sem 2023 · Part B',
          beats: [
            {
              id: 1,
              spoken_line: 'Pehle given value circle karke formula mein link karte hain.',
              pencil_actions: [
                { op: 'write_text', x: 100, y: 150, text: 'Given P = 40 kN -> 40000 N', size: 19, color: '#F8FAFC' },
                { op: 'circle_and_link', x1: 180, y1: 150, r1: 36, x2: 650, y2: 260, color: '#FBBF24' },
                { op: 'pause_for_student', seconds: 6, promptText: 'Convert kN to N and solve!' },
              ],
            },
            {
              id: 2,
              spoken_line: 'Purana expression erase karke 2x2 comparison grid draw karte hain.',
              pencil_actions: [
                { op: 'erase_region', x: 600, y: 140, w: 300, h: 80 },
                {
                  op: 'comparison_grid_2x2',
                  title: 'Four Thermodynamic Processes',
                  quadrants: [
                    { heading: 'Isochoric', points: ['V = const', 'dW = 0'] },
                    { heading: 'Isobaric', points: ['P = const', 'W = P dV'] },
                    { heading: 'Isothermal', points: ['T = const', 'dU = 0'] },
                    { heading: 'Adiabatic', points: ['dQ = 0', 'P V^gamma = C'] },
                  ],
                },
              ],
            },
          ],
        },
      ],
    },
    { subjectName: 'Engineering Thermodynamics', unitNumber: 1, topicTitle: 'First Law' },
  );

  const insBkp = run(
    `INSERT INTO whiteboard_lessons (mode, semester, subject_name, unit_number, topic_title, title, lesson_json, created_at, updated_at)
     VALUES ('RTU', 3, 'Engineering Thermodynamics', 1, 'First Law', ?, ?, datetime('now'), datetime('now'))`,
    bkpLesson.title,
    JSON.stringify(bkpLesson),
  );
  const bkpPdfPath = join(tmp, 'bkp-gp-mutations.pdf');
  const bkpRes = await exportWhiteboardLessonPdf(Number(insBkp.lastInsertRowid), bkpPdfPath);
  assert.equal(bkpRes.pages, 1);
  assert.ok(readFileSync(bkpPdfPath).slice(0, 5).toString('utf8').startsWith('%PDF-'));
});
