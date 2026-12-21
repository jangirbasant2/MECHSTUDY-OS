import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MIGRATIONS } from '../../src/main/db/schema.ts';
import {
  assertValidVideoPath,
  parseHttpRangeHeader,
  parseVideoIdFromProtocolUrl,
  serveLectureVideoRequest,
} from '../../src/main/services/lecturesHelpers.ts';
import {
  buildSubjectCards,
  buildUnitCardsForSubject,
  computeLecturesProgress,
  computeUnitCoverageVerdict,
  formatLectureDuration,
  groupLecturesByUnit,
  pickBestDetailedNotesDoc,
  pickContinueWatchingLecture,
  pickUnassignedSubjectLectures,
} from '../../src/renderer/src/lib/lecturesUiHelpers.ts';

test('Migration 18 creates lectures table cleanly with indexes and unique file_path', () => {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON;');
  for (const m of MIGRATIONS) {
    db.exec(m.sql);
  }

  const cols = db.prepare('PRAGMA table_info(lectures)').all().map(r => r.name);
  for (const col of [
    'id', 'mode', 'semester', 'subject_id', 'unit_id', 'chapter_name',
    'title', 'file_path', 'duration_sec', 'last_position_sec', 'is_watched', 'created_at',
  ]) {
    assert.ok(cols.includes(col), `lectures table should include ${col}`);
  }

  db.prepare(`
    INSERT INTO lectures (mode, semester, chapter_name, title, file_path)
    VALUES ('RTU', 3, 'Laplace Transforms', 'Intro Video', 'C:/Videos/laplace.mp4')
  `).run();

  assert.throws(() => {
    db.prepare(`
      INSERT INTO lectures (mode, semester, chapter_name, title, file_path)
      VALUES ('RTU', 3, 'Laplace Transforms', 'Duplicate Video', 'C:/Videos/laplace.mp4')
    `).run();
  });
});

test('Negative security: rejects non-video extensions (.exe, .bat, .js, .pdf), UNC paths, and null bytes', () => {
  for (const ok of [
    'C:/Lectures/thermo.mp4',
    'D:/GATE/som.WEBM',
    'C:/videos/fluid.mkv',
    'C:/videos/demo.mov',
    'C:/videos/clip.m4v',
  ]) {
    assert.equal(assertValidVideoPath(ok), ok);
  }

  const hostilePaths = [
    '',
    'C:/bad/payload.exe',
    'C:/bad/script.bat',
    'C:/bad/malware.js',
    'C:/notes/book.pdf',
    'C:/bad/shell.ps1',
    'C:/bad/no_extension',
    '\\\\attacker-smb\\share\\video.mp4',
    '//server/share/video.mp4',
    'C:/bad/video.mp4\0.exe',
  ];

  for (const p of hostilePaths) {
    assert.throws(() => assertValidVideoPath(p), /Security Exception|Invalid/i, `Must reject ${p}`);
  }
});

test('Negative security: mechstudy://video/:id rejects path traversal, invalid IDs, and disallowed extensions via protocol', async () => {
  const traversalUrls = [
    'mechstudy://video/../Windows/System32/cmd.exe',
    'mechstudy://video/1/../2',
    'mechstudy://video/%2e%2e/secrets.mp4',
    'mechstudy://video/1%5cevil',
  ];

  for (const u of traversalUrls) {
    const parsed = parseVideoIdFromProtocolUrl(u);
    assert.equal(parsed.ok, false);
    assert.equal(parsed.status, 403, `Expected 403 for traversal URL: ${u}`);
  }

  for (const encodedOrPathUrl of [
    'mechstudy://video/../Windows/System32/cmd.exe',
    'mechstudy://video/%2e%2e/secrets.mp4',
    'mechstudy://video/1%5cevil',
  ]) {
    const resp = await serveLectureVideoRequest(new Request(encodedOrPathUrl), () => ({ id: 1, file_path: 'C:/video.mp4' }));
    assert.ok(resp.status === 403 || resp.status === 400, `Expected 400/403 rejection for ${encodedOrPathUrl}, got ${resp.status}`);
  }

  for (const badIdUrl of ['mechstudy://video/0', 'mechstudy://video/-1', 'mechstudy://video/abc', 'mechstudy://doc/1']) {
    const resp = await serveLectureVideoRequest(new Request(badIdUrl), () => ({ id: 1, file_path: 'C:/video.mp4' }));
    assert.equal(resp.status, 400);
  }

  // Even if DB contained a non-video extension (.exe/.pdf), protocol handler enforces extension whitelist with 403
  const dir = mkdtempSync(join(tmpdir(), 'mechstudy-vid-sec-'));
  try {
    const evilFile = join(dir, 'not_a_video.pdf');
    writeFileSync(evilFile, 'PDF-FAKE-DATA');

    const forbiddenResp = await serveLectureVideoRequest(
      new Request('mechstudy://video/42'),
      (id) => (id === 42 ? { id: 42, file_path: evilFile } : undefined),
    );
    assert.equal(forbiddenResp.status, 403);

    const notFoundResp = await serveLectureVideoRequest(
      new Request('mechstudy://video/999'),
      () => undefined,
    );
    assert.equal(notFoundResp.status, 404);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Lectures UI helpers select Continue Watching, compute progress, verdicts & clean unit grouping', () => {
  assert.equal(formatLectureDuration(264), '4:24');
  assert.equal(formatLectureDuration(3725), '1:02:05');

  const sampleLectures = [
    {
      id: 1, mode: 'RTU', semester: 3, subject_id: 5, unit_id: 21,
      chapter_name: 'Stress and Strain', title: 'Hooke Law and Elastic Constants',
      file_path: 'C:/vid/1.mp4', duration_sec: 745, last_position_sec: 0, is_watched: 1,
      created_at: '2026-12-20', subject_name: 'Mechanics of Solids', unit_number: 1,
      unit_title: 'Stress and Strain', topic_summary: 'Hooke Law, Young Modulus, Shear Strain', file_exists: true,
    },
    {
      id: 2, mode: 'RTU', semester: 3, subject_id: 5, unit_id: 21,
      chapter_name: 'Stress and Strain', title: 'Thermal Stress & Compound Bars',
      file_path: 'C:/vid/2.mp4', duration_sec: 745, last_position_sec: 264, is_watched: 0,
      created_at: '2026-12-20', subject_name: 'Mechanics of Solids', unit_number: 1,
      unit_title: 'Stress and Strain', topic_summary: 'Thermal Stresses, Compound Bars', file_exists: true,
    },
    {
      id: 3, mode: 'RTU', semester: 3, subject_id: 5, unit_id: 22,
      chapter_name: 'SFD & BMD', title: 'Cantilever Beams SFD',
      file_path: 'C:/vid/3.mp4', duration_sec: 600, last_position_sec: 0, is_watched: 0,
      created_at: '2026-12-20', subject_name: 'Mechanics of Solids', unit_number: 2,
      unit_title: 'Shear Force and Bending Moment', topic_summary: null, file_exists: true,
    },
  ];

  const resume = pickContinueWatchingLecture(sampleLectures);
  assert.equal(resume?.id, 2);

  const prog = computeLecturesProgress(sampleLectures);
  assert.deepEqual(prog, { watchedCount: 1, totalCount: 3, percent: 33 });

  const tree = [
    {
      id: 5, code: '3ME4-06', name: 'Mechanics of Solids', semester: 3, credits: 3,
      isPractical: false, examType: 'RTU', verification: 'VERIFIED', completed: 0, total: 3,
      units: [
        {
          id: 21, number: 1, title: 'Stress and Strain', hours: 8, completed: 0, total: 2,
          topics: [
            { id: 1, number: 1, title: 'Hooke Law and Elastic Constants', status: 'not_started' },
            { id: 2, number: 2, title: 'Thermal Stresses in Compound Bars', status: 'not_started' },
          ],
        },
        {
          id: 22, number: 2, title: 'Shear Force and Bending Moment', hours: 8, completed: 0, total: 1,
          topics: [
            { id: 3, number: 1, title: 'SFD and BMD Diagrams', status: 'not_started' },
          ],
        },
      ],
    },
  ];

  const groups = groupLecturesByUnit(sampleLectures, tree);
  assert.equal(groups.length, 2);
  assert.equal(groups[0].headerLabel, 'Unit 1 · Stress and Strain');
  assert.equal(groups[0].watchedCount, 1);
  assert.equal(groups[0].coverageVerdict?.status, 'sufficient');
  assert.equal(groups[1].headerLabel, 'Unit 2 · Shear Force and Bending Moment');
  assert.equal(groups[1].coverageVerdict, null);

  const partial = computeUnitCoverageVerdict(tree[0].units[0], [sampleLectures[0]]);
  assert.equal(partial?.status, 'additional_needed');
  assert.deepEqual(partial?.missingTopics, ['Thermal Stresses in Compound Bars']);
});

test('serveLectureVideoRequest supports HTTP Range 206 Partial Content streaming and 416 handling cleanly', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mechstudy-vid-range-'));
  try {
    const videoFile = join(dir, 'sample_lecture.mp4');
    const content = Buffer.from('0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ');
    writeFileSync(videoFile, content);

    const lookup = (id) => (id === 7 ? { id: 7, file_path: videoFile } : undefined);

    // 1. Full 200 response
    const fullResp = await serveLectureVideoRequest(new Request('mechstudy://video/7'), lookup);
    assert.equal(fullResp.status, 200);
    assert.equal(fullResp.headers.get('accept-ranges'), 'bytes');
    assert.equal(fullResp.headers.get('content-type'), 'video/mp4');
    assert.equal(fullResp.headers.get('content-length'), String(content.length));
    const fullBody = Buffer.from(await fullResp.arrayBuffer()).toString();
    assert.equal(fullBody, content.toString());

    // 2. Partial 206 Range request
    const rangeResp = await serveLectureVideoRequest(
      new Request('mechstudy://video/7', { headers: { Range: 'bytes=10-19' } }),
      lookup,
    );
    assert.equal(rangeResp.status, 206);
    assert.equal(rangeResp.headers.get('content-range'), `bytes 10-19/${content.length}`);
    assert.equal(rangeResp.headers.get('content-length'), '10');
    assert.equal(rangeResp.headers.get('accept-ranges'), 'bytes');
    const sliceText = Buffer.from(await rangeResp.arrayBuffer()).toString();
    assert.equal(sliceText, 'ABCDEFGHIJ');

    // 3. Out-of-bounds range -> 416
    const badRange = parseHttpRangeHeader('bytes=999-1005', content.length);
    assert.deepEqual(badRange, { ok: false, status: 416 });
    const oobResp = await serveLectureVideoRequest(
      new Request('mechstudy://video/7', { headers: { Range: 'bytes=999-1005' } }),
      lookup,
    );
    assert.equal(oobResp.status, 416);
    assert.equal(oobResp.headers.get('content-range'), `bytes */${content.length}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Lectures UI helpers select Continue Watching, compute progress, verdicts & clean unit grouping', () => {
  assert.equal(formatLectureDuration(264), '4:24');
  assert.equal(formatLectureDuration(3725), '1:02:05');

  const sampleLectures = [
    {
      id: 1, mode: 'RTU', semester: 3, subject_id: 5, unit_id: 21,
      chapter_name: 'Stress and Strain', title: 'Hooke Law and Elastic Constants',
      file_path: 'C:/vid/1.mp4', duration_sec: 745, last_position_sec: 0, is_watched: 1,
      created_at: '2026-12-20', subject_name: 'Mechanics of Solids', unit_number: 1,
      unit_title: 'Stress and Strain', topic_summary: 'Hooke Law, Young Modulus, Shear Strain', file_exists: true,
    },
    {
      id: 2, mode: 'RTU', semester: 3, subject_id: 5, unit_id: 21,
      chapter_name: 'Stress and Strain', title: 'Thermal Stress & Compound Bars',
      file_path: 'C:/vid/2.mp4', duration_sec: 745, last_position_sec: 264, is_watched: 0,
      created_at: '2026-12-20', subject_name: 'Mechanics of Solids', unit_number: 1,
      unit_title: 'Stress and Strain', topic_summary: 'Thermal Stresses, Compound Bars', file_exists: true,
    },
    {
      id: 3, mode: 'RTU', semester: 3, subject_id: 5, unit_id: 22,
      chapter_name: 'SFD & BMD', title: 'Cantilever Beams SFD',
      file_path: 'C:/vid/3.mp4', duration_sec: 600, last_position_sec: 0, is_watched: 0,
      created_at: '2026-12-20', subject_name: 'Mechanics of Solids', unit_number: 2,
      unit_title: 'Shear Force and Bending Moment', topic_summary: null, file_exists: true,
    },
  ];

  const resume = pickContinueWatchingLecture(sampleLectures);
  assert.equal(resume?.id, 2);

  const prog = computeLecturesProgress(sampleLectures);
  assert.deepEqual(prog, { watchedCount: 1, totalCount: 3, percent: 33 });

  const tree = [
    {
      id: 5, code: '3ME4-06', name: 'Mechanics of Solids', semester: 3, credits: 3,
      isPractical: false, examType: 'RTU', verification: 'VERIFIED', completed: 0, total: 3,
      units: [
        {
          id: 21, number: 1, title: 'Stress and Strain', hours: 8, completed: 0, total: 2,
          topics: [
            { id: 1, number: 1, title: 'Hooke Law and Elastic Constants', status: 'not_started' },
            { id: 2, number: 2, title: 'Thermal Stresses in Compound Bars', status: 'not_started' },
          ],
        },
        {
          id: 22, number: 2, title: 'Shear Force and Bending Moment', hours: 8, completed: 0, total: 1,
          topics: [
            { id: 3, number: 1, title: 'SFD and BMD Diagrams', status: 'not_started' },
          ],
        },
      ],
    },
  ];

  const groups = groupLecturesByUnit(sampleLectures, tree);
  assert.equal(groups.length, 2);
  assert.equal(groups[0].headerLabel, 'Unit 1 · Stress and Strain');
  assert.equal(groups[0].watchedCount, 1);
  assert.equal(groups[0].coverageVerdict?.status, 'sufficient');
  assert.equal(groups[1].headerLabel, 'Unit 2 · Shear Force and Bending Moment');
  assert.equal(groups[1].coverageVerdict, null);

  const partial = computeUnitCoverageVerdict(tree[0].units[0], [sampleLectures[0]]);
  assert.equal(partial?.status, 'additional_needed');
  assert.deepEqual(partial?.missingTopics, ['Thermal Stresses in Compound Bars']);
});

test('Lectures 3-level drill-down helpers build Subject cards, Unit cards, exclude Technical Communication, and pick Detailed Notes', () => {
  const treeWithTc = [
    {
      id: 99,
      code: '3ME1-02',
      name: 'Technical Communication',
      semester: 3,
      credits: 2,
      isPractical: false,
      examType: 'RTU',
      verification: 'verified',
      completed: 0,
      total: 1,
      units: [{ id: 991, number: 1, title: 'Intro', hours: 4, completed: 0, total: 1, topics: [] }],
    },
    {
      id: 1,
      code: '3ME4-07',
      name: 'Mechanics of Solids',
      semester: 3,
      credits: 3,
      isPractical: false,
      examType: 'RTU',
      verification: 'verified',
      completed: 0,
      total: 2,
      units: [
        {
          id: 10,
          number: 1,
          title: 'Stress and Strain',
          hours: 8,
          completed: 0,
          total: 2,
          topics: [
            { id: 101, number: 1, title: 'Simple Stress and Strain', description: null, status: 'not_started', confidence: null, nextReviewAt: null, reviewCount: 0, rtuMappings: 0, gateMappings: 0, noteCount: 0, docCount: 0 },
            { id: 102, number: 2, title: 'Thermal Stresses in Compound Bars', description: null, status: 'not_started', confidence: null, nextReviewAt: null, reviewCount: 0, rtuMappings: 0, gateMappings: 0, noteCount: 0, docCount: 0 },
          ],
        },
        {
          id: 11,
          number: 2,
          title: 'Members Subjected to Flexural Loads',
          hours: 8,
          completed: 0,
          total: 1,
          topics: [
            { id: 103, number: 1, title: 'Bending Stress in Beams', description: null, status: 'not_started', confidence: null, nextReviewAt: null, reviewCount: 0, rtuMappings: 0, gateMappings: 0, noteCount: 0, docCount: 0 },
          ],
        },
      ],
    },
    {
      id: 2,
      code: '3ME4-06',
      name: 'Engineering Thermodynamics',
      semester: 3,
      credits: 3,
      isPractical: false,
      examType: 'RTU',
      verification: 'verified',
      completed: 0,
      total: 1,
      units: [],
    },
  ];

  const sampleLectures = [
    {
      id: 1, mode: 'RTU', semester: 3, subject_id: 1, unit_id: 10,
      chapter_name: 'Unit 1', title: 'Simple Stress and Strain', file_path: 'C:/v/1.mp4',
      duration_sec: 700, last_position_sec: 700, is_watched: 1, created_at: '2026-01-01',
      topic_summary: 'Simple Stress and Strain',
    },
    {
      id: 2, mode: 'RTU', semester: 3, subject_id: 1, unit_id: 10,
      chapter_name: 'Unit 1', title: 'Strain Basics', file_path: 'C:/v/2.mp4',
      duration_sec: 500, last_position_sec: 120, is_watched: 0, created_at: '2026-01-02',
      topic_summary: 'Hooks Law',
    },
    {
      id: 3, mode: 'RTU', semester: 3, subject_id: 1, unit_id: null,
      chapter_name: 'Overview', title: 'Course Intro', file_path: 'C:/v/3.mp4',
      duration_sec: 300, last_position_sec: 0, is_watched: 0, created_at: '2026-01-03',
    },
    {
      id: 4, mode: 'RTU', semester: 3, subject_id: null, unit_id: null,
      chapter_name: 'Misc', title: 'General Study Tip', file_path: 'C:/v/4.mp4',
      duration_sec: 200, last_position_sec: 0, is_watched: 0, created_at: '2026-01-04',
    },
  ];

  const subjectCards = buildSubjectCards(treeWithTc, sampleLectures);
  assert.equal(subjectCards.length, 2);
  assert.equal(subjectCards[0].subject.code, '3ME4-07');
  assert.equal(subjectCards[0].unitCount, 2);
  assert.equal(subjectCards[0].videoCount, 3);
  assert.equal(subjectCards[0].watchedCount, 1);
  assert.equal(subjectCards[0].inProgressCount, 1);
  assert.equal(subjectCards[0].percent, 33);
  assert.equal(subjectCards[1].subject.code, '3ME4-06');
  assert.equal(subjectCards[1].videoCount, 0);

  const unassigned = pickUnassignedSubjectLectures(treeWithTc, sampleLectures);
  assert.equal(unassigned.length, 1);
  assert.equal(unassigned[0].id, 4);

  const unitCards = buildUnitCardsForSubject(treeWithTc[1], subjectCards[0].lectures);
  assert.equal(unitCards.length, 3); // Unit 1, Unit 2, General & Unassigned
  assert.equal(unitCards[0].unitNumber, 1);
  assert.equal(unitCards[0].videoCount, 2);
  assert.equal(unitCards[0].watchedCount, 1);
  assert.equal(unitCards[0].coverageVerdict?.status, 'additional_needed');
  assert.deepEqual(unitCards[0].previewTopics, ['Simple Stress and Strain', 'Thermal Stresses in Compound Bars']);
  assert.equal(unitCards[1].unitNumber, 2);
  assert.equal(unitCards[1].videoCount, 0);
  assert.equal(unitCards[1].coverageVerdict, null);
  assert.equal(unitCards[2].key, 'unassigned');
  assert.equal(unitCards[2].videoCount, 1);

  const docs = [
    { id: 10, filename: 'MOS_Short_Notes.pdf', path: 'a', rel_path: 'Short Notes/MOS_Short_Notes.pdf', material_type: 'short_notes', collection: 'RTU', available: 1, page_count: 15, unit_id: 10, chapter: null },
    { id: 11, filename: 'MOS_PYQ_2024.pdf', path: 'b', rel_path: 'PYQ/MOS_PYQ_2024.pdf', material_type: 'pyq', collection: 'RTU', available: 1, page_count: 20, unit_id: 10, chapter: null },
    { id: 12, filename: 'Stress_and_Strain_Complete_Notes.pdf', path: 'c', rel_path: 'Notes/Stress_and_Strain_Complete_Notes.pdf', material_type: 'notes', collection: 'RTU', available: 1, page_count: 65, unit_id: 10, chapter: 'Stress and Strain' },
  ];
  const best = pickBestDetailedNotesDoc(docs, 10, 'Stress and Strain');
  assert.equal(best?.id, 12);
});
