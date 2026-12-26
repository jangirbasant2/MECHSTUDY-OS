import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { MIGRATIONS } from '../../src/main/db/schema.ts';
import {
  buildAccountStagingDir,
  buildArtifactSignature,
  buildCustomVisualStylePrompt,
  buildGeneratedLectureFilename,
  buildMandatoryVideoPrompt,
  buildSubjectStudyRoadmapSteps,
  computeRetryAfterIso,
  detectNotebookLmQuotaError,
  findCoveredExistingLectureForItem,
  matchArtifactTitleToTarget,
  normalizeVideoFactorySettings,
  normalizeVideoPlanItems,
  orderSubjectsForSem3Batch,
  parseNotebookLmResetTime,
  parseStudioArtifactLabel,
  resolveItemVisualPrompt,
  resolveVideoOutputBaseDir,
  sanitizePathSegment,
  selectCompletedJobsToPrune,
  splitVideoJobsActiveAndHistory,
} from '../../src/main/services/videoFactoryHelpers.ts';
import {
  claimNextPendingItemInDb,
  createAccountInDb,
  ensurePrimaryAccountInDb,
  isRetryDue,
  listAccountsInDb,
  markAccountRateLimitedAndReleaseItemInDb,
  pickNextAccountCdpPort,
} from '../../src/main/services/videoFactoryPool.ts';
import {
  backfillMissingLectureOrdersInDb,
  rankUnitLecturesPedagogically,
  reorderLectureInUnitInDb,
} from '../../src/main/services/lecturesOrdering.ts';
import { sortUnitLecturesByLearningOrder } from '../../src/renderer/src/lib/lecturesUiHelpers.ts';
import { assertValidVideoPath } from '../../src/main/services/lecturesHelpers.ts';
import { buildOfflineRtuPaperFallback } from '../../src/main/services/rtuPaperFallback.ts';
import {
  classifySignedInDomProbe,
  detectDialogUsageExhausted,
  detectSystemChromiumBinary,
  evaluateModalFormatState,
  evaluateNotebookLmPageUrl,
  findMatchingQuotaSnippet,
  isLoopbackCdpEndpoint,
  matchExistingSourceChunks,
  NOTEBOOKLM_SELECTORS,
  parseDevToolsActivePortText,
} from '../../src/main/services/notebooklmSelectors.ts';
import {
  isWatchableVideoFilename,
  matchVideoFileToQueueItem,
  matchVideoFileToSubjectAndUnit,
} from '../../src/main/services/videoFolderWatcherHelpers.ts';

function createMigratedDb() {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON;');
  for (const m of MIGRATIONS) {
    db.exec(m.sql);
  }
  return db;
}

test('Migration 21 creates video_gen_jobs & video_gen_items with 5-hour default cooldown and cascade delete', () => {
  const db = createMigratedDb();

  const jobCols = db.prepare('PRAGMA table_info(video_gen_jobs)').all().map(r => r.name);
  for (const col of [
    'id', 'mode', 'subject_id', 'subject_name', 'notebook_name',
    'source_docs_json', 'chunk_files_json', 'status', 'total_items',
    'completed_items', 'cooldown_hours', 'retry_after', 'last_error',
  ]) {
    assert.ok(jobCols.includes(col), `video_gen_jobs missing ${col}`);
  }

  const insJob = db.prepare(`
    INSERT INTO video_gen_jobs (mode, subject_name, notebook_name)
    VALUES ('RTU', 'Mechanics of Solids', 'MECHSTUDY — Mechanics of Solids')
  `).run();
  const jobId = Number(insJob.lastInsertRowid);

  const row = db.prepare('SELECT cooldown_hours, status FROM video_gen_jobs WHERE id = ?').get(jobId);
  assert.equal(row.cooldown_hours, 5);
  assert.equal(row.status, 'planning');

  db.prepare(`
    INSERT INTO video_gen_items (job_id, sort_order, unit_number, unit_title, video_title, prompt_text)
    VALUES (?, 1, 1, 'Simple Stress and Strain', 'Hookes Law & Thermal Stress', 'Prompt text')
  `).run(jobId);

  db.prepare('DELETE FROM video_gen_jobs WHERE id = ?').run(jobId);
  const leftover = db.prepare('SELECT COUNT(*) AS c FROM video_gen_items WHERE job_id = ?').get(jobId);
  assert.equal(leftover.c, 0);
});

test('normalizeVideoPlanItems guarantees 100% syllabus coverage & enforces 4-part prompt syntax', () => {
  const units = [
    {
      unitId: 10,
      unitNumber: 1,
      unitTitle: 'Simple Stress and Strain',
      topics: [
        { id: 101, title: 'Hooke Law and Elastic Constants' },
        { id: 102, title: 'Thermal Stress in Composite Bars' },
        { id: 103, title: 'Mohr Circle for 2D Stress' },
      ],
    },
  ];
  const pyqsByUnit = new Map([
    [1, ['[RTU 2023 · Part C · 15M] Derive the relation between E, G and K and calculate principal stresses at a point.']],
  ]);

  // Simulate Gemini returning only the first topic and skipping 102 & 103
  const items = normalizeVideoPlanItems({
    rawItems: [
      {
        unitNumber: 1,
        videoTitle: 'Elasticity Basics',
        topicTitles: ['Hooke Law and Elastic Constants'],
      },
    ],
    units,
    pyqsByUnit,
    fallbackPyqs: [],
    subjectName: 'Mechanics of Solids',
    mode: 'RTU',
    chunkCount: 2,
  });

  const coveredIds = new Set(items.flatMap(i => i.topicIds));
  assert.deepEqual(Array.from(coveredIds).sort((a, b) => a - b), [101, 102, 103]);

  for (const item of items) {
    assert.match(item.promptText, /ACTIVE DIAGRAM WALKTHROUGH/i);
    assert.match(item.visualPrompt, /NO STATIC POWERPOINT SLIDES/i);
    assert.match(item.promptText, /BEGINNER-FRIENDLY FIRST PRINCIPLES/i);
    assert.match(item.promptText, /worked numerical example/i);
    assert.match(item.promptText, /CLOSING PYQ CHALLENGE/i);
    assert.ok(item.pyqReference && item.pyqReference.includes('RTU 2023'));
  }

  const standalonePrompt = buildMandatoryVideoPrompt({
    subjectName: 'Fluid Mechanics',
    mode: 'GATE',
    unitNumber: 2,
    unitTitle: 'Fluid Kinematics',
    videoTitle: 'Stream Function & Velocity Potential',
    topics: ['Continuity Equation', 'Laplace Equation'],
  });
  assert.match(standalonePrompt, /GATE Mechanical/);
  assert.match(standalonePrompt, /Continuity Equation/);
});

test('Rate-limit detection, 5-hour auto-resume timestamps, roadmap steps & video path security', () => {
  assert.equal(detectNotebookLmQuotaError('You have reached your daily Video Overview limit. Try again in 5 hours.'), true);
  assert.equal(detectNotebookLmQuotaError('HTTP 429 rate limit exceeded'), true);
  assert.equal(detectNotebookLmQuotaError('Video overview exported successfully'), false);

  const now = new Date('2026-12-19T10:00:00.000Z');
  const retryAt = computeRetryAfterIso(5, now);
  assert.equal(retryAt, '2026-12-19T15:00:00.000Z');
  assert.equal(isRetryDue(retryAt, new Date('2026-12-19T14:59:59.000Z')), false);
  assert.equal(isRetryDue(retryAt, new Date('2026-12-19T15:00:01.000Z')), true);

  assert.equal(sanitizePathSegment('..\\bad/name:test*.mp4'), '__bad_name_test_.mp4');
  assert.throws(() => assertValidVideoPath('\\\\smb\\evil\\video.mp4', 'test'), /Security Exception/i);
  assert.throws(() => assertValidVideoPath('C:/tmp/payload.exe', 'test'), /Security Exception/i);

  const roadmap = buildSubjectStudyRoadmapSteps({
    subjectName: 'Thermodynamics',
    items: [
      {
        id: 1,
        job_id: 1,
        sort_order: 1,
        unit_id: 1,
        unit_number: 1,
        unit_title: 'First Law',
        topic_ids: [1],
        topic_titles: ['Zeroth Law & Work'],
        video_title: 'Zeroth Law',
        prompt_text: '...',
        pyq_reference: 'RTU PYQ: State First Law',
        chunk_index: 0,
        status: 'completed',
        output_path: 'C:/vid.mp4',
        lecture_id: 42,
        error_message: null,
        attempts: 1,
        created_at: '',
        updated_at: '',
      },
    ],
    watchedByLectureId: new Map([[42, true]]),
  });

  assert.deepEqual(roadmap.map(s => s.kind), ['watch_video', 'practice_pyq', 'revise_formulas']);
  assert.equal(roadmap[0].status, 'watched');

  // Verify MT-1 fallback builds strictly 60-min / 30-Mark RTU structure cleanly
  const mt1 = buildOfflineRtuPaperFallback({
    subjectName: 'Engineering Thermodynamics',
    subjectCode: '3ME4-05',
    mode: 'MT1',
    units: [{ unitNumber: 1, title: 'Basic Concepts', topics: ['Zeroth Law', 'Entropy'] }],
    pyqs: [],
  });
  assert.equal(mt1.durationMinutes, 60);
  assert.equal(mt1.totalMarks, 30);
  assert.equal(mt1.sections.length, 3);
});

test('System Chrome/Edge priority discovery, strict 127.0.0.1 CDP validation & page auth state classification', () => {
  const env = {
    ProgramFiles: 'C:\\Program Files',
    'ProgramFiles(x86)': 'C:\\Program Files (x86)',
    LOCALAPPDATA: 'C:\\Users\\Student\\AppData\\Local',
  };

  // 1. Exact priority order:
  // (1) Program Files Chrome -> (2) x86 Chrome -> (3) LocalAppData Chrome -> (4) x86 Edge -> (5) Program Files Edge
  const seenPaths = [];
  const allMatch = detectSystemChromiumBinary((p) => {
    seenPaths.push(p);
    return false;
  }, env);
  assert.equal(allMatch, null);
  assert.deepEqual(seenPaths, [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Users\\Student\\AppData\\Local\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  ]);

  const foundLocalChrome = detectSystemChromiumBinary(
    (p) => p === 'C:\\Users\\Student\\AppData\\Local\\Google\\Chrome\\Application\\chrome.exe',
    env,
  );
  assert.equal(foundLocalChrome?.browser, 'chrome');
  assert.match(foundLocalChrome.executablePath, /AppData\\Local\\Google\\Chrome/);

  const foundEdge = detectSystemChromiumBinary(
    (p) => p.toLowerCase().endsWith('msedge.exe'),
    env,
  );
  assert.equal(foundEdge?.browser, 'edge');
  assert.equal(foundEdge?.executablePath, 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe');

  // 2. Strict 127.0.0.1 loopback CDP validation
  assert.equal(isLoopbackCdpEndpoint('http://127.0.0.1:9222'), true);
  assert.equal(isLoopbackCdpEndpoint('ws://127.0.0.1:9333/devtools/browser/abc'), true);
  assert.equal(isLoopbackCdpEndpoint('http://0.0.0.0:9222'), false);
  assert.equal(isLoopbackCdpEndpoint('http://192.168.1.50:9222'), false);
  assert.equal(isLoopbackCdpEndpoint('http://evil.com:9222'), false);
  assert.equal(isLoopbackCdpEndpoint('https://127.0.0.1:9222'), false);
  assert.equal(isLoopbackCdpEndpoint('http://127.0.0.1:99999'), false);

  // 3. DevToolsActivePort parser
  assert.deepEqual(
    parseDevToolsActivePortText('9222\n/devtools/browser/1111-2222\n'),
    { port: 9222, wsPath: '/devtools/browser/1111-2222' },
  );
  assert.equal(parseDevToolsActivePortText('not-a-port'), null);
  assert.equal(parseDevToolsActivePortText('0\n/devtools/browser/bad'), null);

  // 4. Tab URL sign-in classification (covers both notebooklm.google.com & notebook.google.com redirects)
  assert.equal(evaluateNotebookLmPageUrl('https://notebooklm.google.com/'), 'signed_in');
  assert.equal(evaluateNotebookLmPageUrl('https://notebooklm.google.com/notebook/abc'), 'signed_in');
  assert.equal(evaluateNotebookLmPageUrl('https://notebook.google.com/'), 'signed_in');
  assert.equal(evaluateNotebookLmPageUrl('https://notebook.google.com/notebook/35ca4898-7504-4a6d-8386-291c4104d85d'), 'signed_in');
  assert.equal(evaluateNotebookLmPageUrl('https://accounts.google.com/v3/signin/identifier'), 'auth_required');
  assert.equal(evaluateNotebookLmPageUrl('https://notebook.google.com/trynow'), 'auth_required');
  assert.equal(evaluateNotebookLmPageUrl('about:blank'), 'unknown');

  // 5. DOM auth probe must NEVER treat Google SignOutOptions avatar link as signed-out
  assert.equal(
    classifySignedInDomProbe({
      url: 'https://notebook.google.com/',
      hasSignInLinkOrPrompt: false,
      hasSignedInAccountBadge: true,
      hasWorkspaceControls: true,
      readyState: 'complete',
      bodyLen: 850,
    }),
    true,
  );
  assert.equal(
    classifySignedInDomProbe({
      url: 'https://notebook.google.com/',
      hasSignInLinkOrPrompt: true,
      hasSignedInAccountBadge: false,
      hasWorkspaceControls: false,
      readyState: 'complete',
      bodyLen: 400,
    }),
    false,
  );
});

test('Generated lecture filename and app Video folder destination resolver follow deterministic structure', () => {
  assert.equal(
    buildGeneratedLectureFilename(1, 1, 'Hookes Law & Thermal Stress'),
    'Unit1_01_Hookes_Law_&_Thermal_Stress.mp4',
  );
  assert.equal(
    buildGeneratedLectureFilename(3, 12, 'SFD / BMD: Cantilever Beam'),
    'Unit3_12_SFD_BMD_Cantilever_Beam.mp4',
  );

  // Explicit setting wins first
  assert.equal(
    resolveVideoOutputBaseDir({
      videosFolderSetting: 'D:\\MyVideos',
      downloadsVideoPath: 'C:\\Users\\Student\\Downloads\\video',
      projectRootSetting: 'C:\\Study',
      userDataPath: 'C:\\Users\\Student\\AppData\\Roaming\\MECHSTUDY OS',
      pathExists: () => true,
    }),
    'D:\\MyVideos',
  );

  // Canonical Downloads\video path preferred over legacy folder fallbacks
  assert.equal(
    resolveVideoOutputBaseDir({
      downloadsVideoPath: 'C:\\Users\\Student\\Downloads\\video',
      projectRootSetting: 'C:\\Study',
      userDataPath: 'C:\\Users\\Student\\AppData\\Roaming\\MECHSTUDY OS',
      pathExists: () => true,
    }),
    'C:\\Users\\Student\\Downloads\\video',
  );

  // Existing <projectRoot>/Video fallback
  assert.equal(
    resolveVideoOutputBaseDir({
      projectRootSetting: 'C:\\Study',
      userDataPath: 'C:\\Users\\Student\\AppData\\Roaming\\MECHSTUDY OS',
      pathExists: (p) => p === 'C:\\Study\\Video',
    }),
    'C:\\Study\\Video',
  );

  // UserData generated-lectures fallback when no folder exists
  assert.equal(
    resolveVideoOutputBaseDir({
      projectRootSetting: 'C:\\Study',
      userDataPath: 'C:\\Users\\Student\\AppData\\Roaming\\MECHSTUDY OS',
      pathExists: () => false,
    }),
    'C:\\Users\\Student\\AppData\\Roaming\\MECHSTUDY OS\\generated-lectures',
  );

  // POSIX paths preserve forward slashes cleanly on both Windows and Linux test runners
  assert.equal(
    resolveVideoOutputBaseDir({
      projectRootSetting: '/home/student/Study',
      userDataPath: '/home/student/.config/mechstudy-os',
      pathExists: (p) => p === '/home/student/Study/Video',
    }),
    '/home/student/Study/Video',
  );
  assert.equal(
    resolveVideoOutputBaseDir({
      projectRootSetting: '/home/student/Study',
      userDataPath: '/home/student/.config/mechstudy-os',
      pathExists: () => false,
    }),
    '/home/student/.config/mechstudy-os/generated-lectures',
  );
});

test('Downloads\\video watcher rejects temp Chrome files and matches queue items + subjects accurately', () => {
  assert.equal(isWatchableVideoFilename('Hooke_s_Law___Elasticity.mp4'), true);
  assert.equal(isWatchableVideoFilename('Hooke_s_Law___Elasticity.mp4.crdownload'), false);
  assert.equal(isWatchableVideoFilename('Unconfirmed 1234.tmp'), false);
  assert.equal(isWatchableVideoFilename('partial.part'), false);
  assert.equal(isWatchableVideoFilename('~$draft.mp4'), false);
  assert.equal(isWatchableVideoFilename('installer.exe'), false);

  const candidates = [
    {
      itemId: 10,
      jobId: 2,
      jobStatus: 'running',
      mode: 'RTU',
      semester: 3,
      subjectId: 5,
      subjectName: 'Mechanics of Solids',
      unitId: 21,
      unitNumber: 1,
      unitTitle: 'Simple Stress and Strain',
      sortOrder: 1,
      itemStatus: 'generating',
      videoTitle: 'Hooke Law and Elastic Constants',
      topicTitles: ['Hookes Law', 'Elastic Constants', 'Poisson Ratio'],
      pyqReference: null,
    },
    {
      itemId: 11,
      jobId: 2,
      jobStatus: 'running',
      mode: 'RTU',
      semester: 3,
      subjectId: 5,
      subjectName: 'Mechanics of Solids',
      unitId: 22,
      unitNumber: 2,
      unitTitle: 'Shear Force and Bending Moment',
      sortOrder: 2,
      itemStatus: 'pending',
      videoTitle: 'SFD and BMD Diagrams',
      topicTitles: ['Shear Force', 'Bending Moment'],
      pyqReference: null,
    },
  ];

  // Semantic match to real NotebookLM filename (e.g., Hooke_s_Law___Elasticity.mp4)
  assert.equal(matchVideoFileToQueueItem('Hooke_s_Law___Elasticity.mp4', candidates)?.itemId, 10);
  assert.equal(matchVideoFileToQueueItem('Crystal_Structures___Cells.mp4', [
    {
      itemId: 12,
      jobId: 1,
      mode: 'RTU',
      semester: 3,
      subjectId: 4,
      subjectName: 'Material Science and Engineering',
      unitId: 10,
      unitNumber: 1,
      unitTitle: 'Crystal Structure, Imperfections and Deformation',
      sortOrder: 1,
      itemStatus: 'rate_limited',
      videoTitle: 'Crystal Structures and Unit Cells',
      topicTitles: ['Crystal Structures', 'Miller Indices'],
      pyqReference: null,
    },
  ])?.itemId, 12);
  // Active generating item fallback for generic NotebookLM title
  assert.equal(matchVideoFileToQueueItem('Video Overview.mp4', candidates)?.itemId, 10);
  // Exact organized filename match
  assert.equal(matchVideoFileToQueueItem('Unit2_02_SFD_and_BMD_Diagrams.mp4', candidates)?.itemId, 11);

  // Manual download subject/unit matching strictly skips Technical Communication
  const subMatch = matchVideoFileToSubjectAndUnit(
    'Unit_2_SFD_BMD_SOM.mp4',
    'Mechanics of Solids',
    [
      { id: 1, name: 'Technical Communication', code: '3ME1-02', semester: 3, mode: 'RTU', units: [{ id: 9, number: 2, title: 'Unit 2' }] },
      { id: 5, name: 'Mechanics of Solids', code: '3ME4-06', semester: 3, mode: 'RTU', units: [{ id: 21, number: 1, title: 'Stress' }, { id: 22, number: 2, title: 'SFD BMD' }] },
    ],
    'RTU',
  );
  assert.equal(subMatch.subject?.id, 5);
  assert.equal(subMatch.unitId, 22);
  assert.equal(subMatch.unitNumber, 2);
});

test('matchExistingSourceChunks detects already-uploaded PDFs from aria-label and truncated stems', () => {
  const blob = [
    'Material Science Complete...',
    'MSE_Part_01_p1-25.pdf',
    'aria-label=MSE_Part_02_p26-50',
    'Crystal_Structures_Notes.pdf',
  ].join('\n');

  const chunks = [
    { chunkFilename: 'MSE_Part_01_p1-25.pdf', sourceFilename: 'MSE_Full.pdf' },
    { chunkFilename: 'MSE_Part_02_p26-50.pdf', sourceFilename: 'MSE_Full.pdf' },
    { chunkFilename: 'MSE_Part_03_p51-75.pdf', sourceFilename: 'MSE_Full.pdf' },
    { chunkFilename: 'Single_Chunk_Ref.pdf', sourceFilename: 'Crystal_Structures_Notes.pdf' },
  ];

  const matched = matchExistingSourceChunks(blob, chunks);
  assert.equal(matched.has('MSE_Part_01_p1-25.pdf'), true);
  assert.equal(matched.has('MSE_Part_02_p26-50.pdf'), true);
  assert.equal(matched.has('MSE_Part_03_p51-75.pdf'), false);
  assert.equal(matched.has('Single_Chunk_Ref.pdf'), true);
});

test('findMatchingQuotaSnippet catches real Video Overview usage limits cleanly without false empty match', () => {
  assert.equal(findMatchingQuotaSnippet('Crystal Structures 8:00'), null);
  const hit = findMatchingQuotaSnippet('AI usage limit reached. All features will be available after 21:01.');
  assert.ok(hit && hit.toLowerCase().includes('usage limit reached'));
  const schedHit = findMatchingQuotaSnippet('MECHSTUDY — Material Science\nScheduled for after 10pm');
  assert.ok(schedHit && schedHit.toLowerCase().includes('scheduled for after'));
  assert.equal(detectNotebookLmQuotaError('Scheduled for after 10pm'), true);
});

test('Migration 22 adds visual_prompt column to video_gen_items safely with empty default', () => {
  const db = new DatabaseSync(':memory:');
  for (const m of MIGRATIONS) {
    db.exec(m.sql);
  }
  const cols = db.prepare("PRAGMA table_info('video_gen_items')").all();
  assert.ok(cols.some((c) => c.name === 'visual_prompt'));

  const jobRes = db
    .prepare(
      `INSERT INTO video_gen_jobs (mode, subject_name, notebook_name) VALUES ('RTU', 'Mechanics of Solids', 'MECHSTUDY — MOS')`,
    )
    .run();
  db.prepare(
    `INSERT INTO video_gen_items (job_id, sort_order, unit_number, unit_title, video_title, prompt_text, visual_prompt)
     VALUES (?, 1, 2, 'SFD & BMD', 'Shear Force & Bending Moment', 'Topic focus', 'Visual focus')`,
  ).run(jobRes.lastInsertRowid);
  const row = db.prepare('SELECT visual_prompt FROM video_gen_items WHERE job_id = ?').get(jobRes.lastInsertRowid);
  assert.equal(row.visual_prompt, 'Visual focus');
  db.close();
});

test('Dual-prompt planner builds separate topic_prompt and lesson-tailored Explainer visual_prompt', () => {
  const plan = normalizeVideoPlanItems({
    rawItems: [
      {
        unitNumber: 1,
        videoTitle: "Principal Stresses and Mohr's Circle",
        topicTitles: ["Mohr's Circle Construction"],
        topicPrompt: 'Focus on graphical sign convention for shear stress.',
        visualPrompt: "animate Mohr's circle construction step-by-step on a dark slate grid with rotating element angles",
      },
    ],
    units: [
      {
        unitId: 21,
        unitNumber: 1,
        unitTitle: 'Compound Stresses',
        topics: [
          { id: 101, title: "Mohr's Circle Construction" },
          { id: 102, title: 'Principal Planes' },
        ],
      },
    ],
    pyqsByUnit: new Map([[1, ['[RTU 2023 · 10M] Find principal stresses using Mohr circle.']]]),
    fallbackPyqs: [],
    subjectName: 'Mechanics of Solids',
    mode: 'RTU',
    chunkCount: 1,
  });

  assert.equal(plan.length, 2);
  assert.match(plan[0].promptText, /Explainer Video Overview/i);
  assert.match(plan[0].promptText, /worked numerical example/i);
  assert.match(plan[0].promptText, /CLOSING PYQ CHALLENGE/i);
  assert.match(plan[0].visualPrompt, /NO STATIC POWERPOINT SLIDES/i);
  assert.match(plan[0].visualPrompt, /live handwriting/i);
  assert.match(plan[0].visualPrompt, /Mohr's circle/i);

  // Deterministic fallback item (Principal Planes) + resolveItemVisualPrompt backwards compatibility
  assert.match(plan[1].visualPrompt, /NO STATIC POWERPOINT SLIDES/i);
  const resolvedFallback = resolveItemVisualPrompt({
    visual_prompt: '',
    subject_name: 'Engineering Thermodynamics',
    unit_number: 2,
    unit_title: 'Second Law & Entropy',
    video_title: 'Carnot & Rankine P-v T-s Cycles',
    topic_titles: ['Carnot Cycle', 'T-s Diagrams'],
  });
  assert.match(resolvedFallback, /P-v, T-s, or h-s/i);
  assert.match(resolvedFallback, /NO STATIC POWERPOINT SLIDES/i);

  const builtDirect = buildCustomVisualStylePrompt({
    subjectName: 'Mechanics of Solids',
    unitNumber: 2,
    unitTitle: 'Beams',
    videoTitle: 'Cantilever SFD and BMD',
    topics: ['Shear Force Diagram'],
  });
  assert.match(builtDirect, /Free-Body Diagrams/i);
});

test('Explainer format guard rejects Cinematic/Short and AI usage check detects exhausted dialog limits cleanly', () => {
  const cinematicState = evaluateModalFormatState([
    { text: 'Short bite-sized overview', checked: false },
    { text: 'Explainer A structured, comprehensive overview', checked: false },
    { text: 'Cinematic', checked: true },
  ]);
  assert.equal(cinematicState.explainerSelected, false);
  assert.equal(cinematicState.disallowedSelected, true);
  assert.equal(cinematicState.selectedFormat, 'cinematic');

  const explainerState = evaluateModalFormatState([
    { text: 'Short', checked: false },
    { text: 'Explainer crop_16_9 check A structured, comprehensive overview that connects the dots within your sources', checked: true },
  ]);
  assert.equal(explainerState.explainerSelected, true);
  assert.equal(explainerState.disallowedSelected, false);
  assert.equal(explainerState.selectedFormat, 'explainer');

  // Verify visual style textarea & topic textarea selectors never collide
  assert.ok(NOTEBOOKLM_SELECTORS.visualStyleTextareas.every((s) => /visual|storybook/i.test(s)));
  assert.ok(NOTEBOOKLM_SELECTORS.promptTextareas.every((s) => /focus on|Describe your own/i.test(s)));

  // AI usage meter / limit detection
  assert.equal(detectDialogUsageExhausted('Format Explainer Choose visual style Custom Generate', false), null);
  assert.ok(detectDialogUsageExhausted('AI usage: exceeds your remaining credits', false));
  assert.ok(detectDialogUsageExhausted('AI usage limit warning', true));
});

test('Migration 23 creates nlm_downloaded_artifacts table and nlm_artifact_signature column cleanly', () => {
  const db = createMigratedDb();
  const itemCols = db.prepare("PRAGMA table_info('video_gen_items')").all().map((c) => c.name);
  assert.ok(itemCols.includes('nlm_artifact_signature'));

  const artCols = db.prepare("PRAGMA table_info('nlm_downloaded_artifacts')").all().map((c) => c.name);
  assert.ok(artCols.includes('signature'));
  assert.ok(artCols.includes('artifact_title'));
  assert.ok(artCols.includes('duration_text'));

  db.prepare(
    `INSERT INTO nlm_downloaded_artifacts (notebook_url, signature, artifact_title, duration_text, file_path)
     VALUES ('https://notebook.google.com/notebook/abc', 'Crystal Structures & Unit Cell|7:58', 'Crystal Structures & Unit Cell', '7:58', 'C:/Videos/u1.mp4')`,
  ).run();

  assert.throws(() => {
    db.prepare(
      `INSERT INTO nlm_downloaded_artifacts (notebook_url, signature, artifact_title, duration_text, file_path)
       VALUES ('https://notebook.google.com/notebook/abc', 'Crystal Structures & Unit Cell|7:58', 'Duplicate', '7:58', 'C:/Videos/u1b.mp4')`,
    ).run();
  }, /UNIQUE/i);
  db.close();
});

test('parseNotebookLmResetTime parses clock reset times and relative cooldowns without blind 5h fallback', () => {
  const nowEvening = new Date(2026, 11, 20, 22, 30, 0); // 2026-12-20 22:30 local
  const sched2am = parseNotebookLmResetTime('Scheduled for after 2am', 5, nowEvening);
  assert.equal(sched2am.parsedExplicit, true);
  const dt2am = new Date(sched2am.retryAfterIso);
  assert.equal(dt2am.getDate(), 21);
  assert.equal(dt2am.getHours(), 2);
  assert.equal(dt2am.getMinutes(), 0);

  const nowMorning = new Date(2026, 11, 20, 10, 0, 0);
  const reset1430 = parseNotebookLmResetTime('Limit resets at 14:30', 5, nowMorning);
  assert.equal(reset1430.parsedExplicit, true);
  const dt1430 = new Date(reset1430.retryAfterIso);
  assert.equal(dt1430.getDate(), 20);
  assert.equal(dt1430.getHours(), 14);
  assert.equal(dt1430.getMinutes(), 30);

  const rel25m = parseNotebookLmResetTime('Scheduled for after 25 minutes', 5, nowMorning);
  assert.equal(rel25m.parsedExplicit, true);
  assert.equal(Math.round((Date.parse(rel25m.retryAfterIso) - nowMorning.getTime()) / 60_000), 25);

  const generic = parseNotebookLmResetTime('Daily quota exceeded', 5, nowMorning);
  assert.equal(generic.parsedExplicit, false);
  assert.equal(Math.round((Date.parse(generic.retryAfterIso) - nowMorning.getTime()) / 3600_000), 5);
});

test('parseStudioArtifactLabel & buildArtifactSignature parse unread cards, durations, generating & scheduled items', () => {
  const unreadReady = parseStudioArtifactLabel(
    'Unread\nCrystal Structures & Unit Cell\n7:58 · Explainer · 15 sources · 11m ago',
    'videocam Unread Crystal Structures & Unit Cell 7:58 · Explainer · 15 sources · 11m ago play_arrow more_vert',
  );
  assert.equal(unreadReady.title, 'Crystal Structures & Unit Cell');
  assert.equal(unreadReady.duration, '7:58');
  assert.equal(unreadReady.isGenerating, false);
  assert.equal(unreadReady.isScheduled, false);
  assert.equal(unreadReady.signature, buildArtifactSignature('Crystal Structures & Unit Cell', '7:58'));

  const genCard = parseStudioArtifactLabel(
    '',
    'progress_activity\nGenerating explainer Video Overview…\nWrapping things up…',
  );
  assert.equal(genCard.isGenerating, true);

  const schedCard = parseStudioArtifactLabel(
    '',
    'videocam\nMECHSTUDY — Material Science and Engineering\nScheduled for after 2am\nmore_vert',
  );
  assert.equal(schedCard.isScheduled, true);
  assert.equal(schedCard.scheduleText, 'Scheduled for after 2am');
});

test('matchArtifactTitleToTarget & findCoveredExistingLectureForItem prevent duplicate generation & advance to next topic', () => {
  const units = [
    {
      id: 21,
      number: 1,
      title: 'Crystal Structure, Imperfections and Deformation',
      topics: [
        { id: 101, title: 'Crystal structure of metals, crystal lattice, space lattice, unit cell' },
        { id: 102, title: 'Crystallographic planes and directions, Miller indices' },
        { id: 103, title: 'Crystal imperfections: point, line, surface and volume defects' },
      ],
    },
  ];
  const items = [
    {
      id: 1, job_id: 1, sort_order: 1, unit_id: 21, unit_number: 1,
      unit_title: 'Crystal Structure, Imperfections and Deformation',
      topic_ids: [101], topic_titles: ['Crystal structure of metals, crystal lattice, space lattice, unit cell'],
      video_title: 'Crystal Structures: BCC, FCC, HCP and Unit Cells',
      prompt_text: '', visual_prompt: '', pyq_reference: null, chunk_index: 0,
      status: 'completed', output_path: 'C:/v/1.mp4', lecture_id: 61, error_message: null, attempts: 1,
      created_at: '', updated_at: '',
    },
    {
      id: 2, job_id: 1, sort_order: 2, unit_id: 21, unit_number: 1,
      unit_title: 'Crystal Structure, Imperfections and Deformation',
      topic_ids: [102], topic_titles: ['Crystallographic planes and directions, Miller indices'],
      video_title: 'Crystallographic Planes, Directions and Miller Indices',
      prompt_text: '', visual_prompt: '', pyq_reference: null, chunk_index: 0,
      status: 'pending', output_path: null, lecture_id: null, error_message: null, attempts: 0,
      created_at: '', updated_at: '',
    },
    {
      id: 3, job_id: 1, sort_order: 3, unit_id: 21, unit_number: 1,
      unit_title: 'Crystal Structure, Imperfections and Deformation',
      topic_ids: [103], topic_titles: ['Crystal imperfections: point, line, surface and volume defects'],
      video_title: 'Crystal Imperfections: Point, Line, Surface and Volume Defects',
      prompt_text: '', visual_prompt: '', pyq_reference: null, chunk_index: 0,
      status: 'pending', output_path: null, lecture_id: null, error_message: null, attempts: 0,
      created_at: '', updated_at: '',
    },
  ];

  // Sweeping extra Crystal Structures card stays in Unit 1 and NEVER steals completion of Item #2!
  const sweptExtraCrystal = matchArtifactTitleToTarget({
    artifactTitle: 'Crystal Structures & Unit Cell',
    jobItems: items,
    units,
  });
  assert.equal(sweptExtraCrystal.unitId, 21);
  assert.equal(sweptExtraCrystal.matchedJobItemId, 1);
  assert.equal(sweptExtraCrystal.matchedItemCanComplete, false);

  // Sweeping Miller Indices card DOES complete Item #2 cleanly
  const sweptMiller = matchArtifactTitleToTarget({
    artifactTitle: 'Crystallographic Planes & Miller Indices',
    jobItems: items,
    units,
  });
  assert.equal(sweptMiller.matchedJobItemId, 2);
  assert.equal(sweptMiller.matchedItemCanComplete, true);

  // Pre-generation duplicate topic check: matches Item #1, NEVER Item #2 or Item #3
  const existingLectures = [
    {
      id: 61,
      unit_id: 21,
      title: 'Crystal Structures: BCC, FCC, HCP and Unit Cells',
      topic_summary: 'Crystal Structures & Cells',
      file_path: 'C:/v/1.mp4',
      file_exists: true,
    },
  ];
  assert.equal(findCoveredExistingLectureForItem(items[0], existingLectures)?.id, 61);
  assert.equal(findCoveredExistingLectureForItem(items[1], existingLectures), null);
  assert.equal(findCoveredExistingLectureForItem(items[2], existingLectures), null);

  // Watcher queue matching must NEVER assign Crystal_Structures.mp4 to Crystal Imperfections or Nanomaterials
  const watcherCandidates = [
    {
      itemId: 3, jobId: 1, jobStatus: 'rate_limited', mode: 'RTU', semester: 3,
      subjectId: 5, subjectName: 'Material Science and Engineering',
      unitId: 21, unitNumber: 1, unitTitle: 'Crystal Structure, Imperfections and Deformation',
      sortOrder: 3, itemStatus: 'pending',
      videoTitle: 'Crystal Imperfections: Point, Line, Surface and Volume Defects',
      topicTitles: ['Crystal imperfections: point, line, surface and volume defects'],
      pyqReference: null,
    },
    {
      itemId: 38, jobId: 1, jobStatus: 'rate_limited', mode: 'RTU', semester: 3,
      subjectId: 5, subjectName: 'Material Science and Engineering',
      unitId: 25, unitNumber: 5, unitTitle: 'Mechanical Properties and Testing; Steels, Ceramics, Composites, Nanomaterials',
      sortOrder: 38, itemStatus: 'pending',
      videoTitle: 'Introduction to Nanomaterials: Structures, Clusters and Crystals',
      topicTitles: ['Nanomaterials structures and properties'],
      pyqReference: null,
    },
  ];
  assert.equal(matchVideoFileToQueueItem('Crystal_Structures___Cells.mp4', watcherCandidates), null);
  assert.equal(matchVideoFileToQueueItem('Crystal_Structures.mp4', watcherCandidates), null);
});

test('Video Factory settings defaults, format guard variants (Explainer/Cinematic/Short), and last-5 auto-prune behave cleanly', () => {
  const defaults = normalizeVideoFactorySettings();
  assert.equal(defaults.format, 'explainer');
  assert.equal(defaults.pacingMode, 'sprint');
  assert.equal(defaults.cooldownHours, 5);
  assert.equal(defaults.historyLimit, 5);
  assert.equal(defaults.autoSweep, true);

  const custom = normalizeVideoFactorySettings({
    format: 'short',
    pacingMode: 'deep',
    cooldownHours: 0.1,
    historyLimit: 999,
    autoSweep: false,
  });
  assert.equal(custom.format, 'short');
  assert.equal(custom.pacingMode, 'deep');
  assert.equal(custom.cooldownHours, 0.5);
  assert.equal(custom.historyLimit, 50);
  assert.equal(custom.autoSweep, false);

  const shortOk = evaluateModalFormatState(
    [
      { text: 'Short bite-sized overview', checked: true },
      { text: 'Explainer A structured, comprehensive overview', checked: false },
    ],
    'short',
  );
  assert.equal(shortOk.matchesTarget, true);
  assert.equal(shortOk.disallowedSelected, false);

  const cinematicOk = evaluateModalFormatState(
    [
      { text: 'Explainer A structured, comprehensive overview', checked: false },
      { text: 'Cinematic', checked: true },
    ],
    'cinematic',
  );
  assert.equal(cinematicOk.matchesTarget, true);
  assert.equal(cinematicOk.disallowedSelected, false);

  const jobs = [
    { id: 10, status: 'rate_limited' },
    { id: 9, status: 'completed' },
    { id: 8, status: 'completed' },
    { id: 7, status: 'running' },
    { id: 6, status: 'completed' },
    { id: 5, status: 'completed' },
    { id: 4, status: 'completed' },
    { id: 3, status: 'completed' },
    { id: 2, status: 'completed' },
    { id: 1, status: 'paused' },
  ];
  const pruneIds = selectCompletedJobsToPrune(jobs, 5);
  assert.deepEqual(pruneIds, [3, 2]);
  const split = splitVideoJobsActiveAndHistory(jobs);
  assert.equal(split.activeJobs.length, 3);
  assert.equal(split.historyJobs.length, 7);
});

test('Migration 24 multi-account pool: atomic claiming, isolated staging dirs, and quota failover to Account 2', () => {
  const db = createMigratedDb();

  // Seed a pre-v24 job with a primary notebook URL so primary migration preserves it
  db.prepare(`
    INSERT INTO video_gen_jobs (mode, subject_name, notebook_name, notebook_url, status, total_items)
    VALUES ('RTU', 'Material Science and Engineering', 'MECHSTUDY — Material Science and Engineering', 'https://notebooklm.google.com/notebook/abc', 'paused', 3)
  `).run();
  const jobId = 1;
  db.prepare(`
    INSERT INTO video_gen_items (job_id, sort_order, lesson_order, unit_number, unit_title, video_title, prompt_text)
    VALUES
      (1, 1, 1, 1, 'Crystal Structure', 'Lesson 1: BCC FCC HCP', 'prompt 1'),
      (1, 2, 2, 1, 'Crystal Structure', 'Lesson 2: Miller Indices', 'prompt 2'),
      (1, 3, 3, 1, 'Crystal Structure', 'Lesson 3: Crystal Defects', 'prompt 3')
  `).run();

  const primary = ensurePrimaryAccountInDb(db, 'C:/Users/test/AppData/Roaming/MECHSTUDY OS/nlm-chrome-profile', true);
  assert.equal(primary.is_primary, true);
  assert.equal(primary.cdp_port, 9222);
  assert.equal(primary.status, 'ready');

  const second = createAccountInDb(db, 'C:/Users/test/AppData/Roaming/MECHSTUDY OS', 'Account 2 (Backup)');
  assert.equal(second.is_primary, false);
  assert.equal(second.cdp_port, 9223);
  assert.equal(second.status, 'signed_out');
  db.prepare(`UPDATE nlm_accounts SET status = 'ready' WHERE id = ?`).run(second.id);

  assert.equal(pickNextAccountCdpPort([9222, 9223]), 9224);
  assert.ok(buildAccountStagingDir('C:/Downloads/video', 1).endsWith('acct_1'));
  assert.ok(buildAccountStagingDir('C:/Downloads/video', 2).endsWith('acct_2'));

  // Two competing workers atomically claim distinct items (zero duplicates!)
  const claim1 = claimNextPendingItemInDb(db, jobId, primary.id);
  const claim2 = claimNextPendingItemInDb(db, jobId, second.id);
  assert.ok(claim1 && claim2);
  assert.notEqual(claim1.id, claim2.id);
  assert.equal(claim1.video_title, 'Lesson 1: BCC FCC HCP');
  assert.equal(claim2.video_title, 'Lesson 2: Miller Indices');

  // Account 1 hits quota -> ONLY Account 1 becomes rate_limited, and Lesson 1 returns to pending for Account 2!
  const rel = markAccountRateLimitedAndReleaseItemInDb(db, {
    accountId: primary.id,
    retryAfterIso: '2099-01-01T10:00:00.000Z',
    errorMessage: 'Limit resets at 10:00',
    itemId: claim1.id,
  });
  assert.equal(rel.releasedToPending, true);

  const accAfterFail = listAccountsInDb(db, new Date('2026-12-22T05:00:00Z'));
  assert.equal(accAfterFail.find(a => a.id === primary.id)?.status, 'rate_limited');
  assert.equal(accAfterFail.find(a => a.id === second.id)?.status, 'ready');

  // Account 2 immediately picks up the released Lesson 1 (before Lesson 3 due to lesson_order ASC)
  const failoverClaim = claimNextPendingItemInDb(db, jobId, second.id);
  assert.equal(failoverClaim?.id, claim1.id);

  // Cooldown expiry heals Account 1 cleanly back to ready
  const healed = listAccountsInDb(db, new Date('2099-01-01T10:01:00Z'));
  assert.equal(healed.find(a => a.id === primary.id)?.status, 'ready');
});

test('Exam-Sprint mode groups dense units to 2-3 Explainer videos/unit (~12-15/subject) with 100% syllabus coverage & lessonOrder', () => {
  const units = [1, 2, 3, 4, 5].map(num => ({
    unitId: num,
    unitNumber: num,
    unitTitle: `Unit ${num}`,
    topics: [1, 2, 3, 4, 5, 6].map(ti => ({
      id: num * 10 + ti,
      title: `Unit ${num} Topic ${ti}`,
    })),
  }));

  const sprintPlan = normalizeVideoPlanItems({
    rawItems: [],
    units,
    pyqsByUnit: new Map(),
    fallbackPyqs: ['RTU PYQ Sample'],
    subjectName: 'Material Science and Engineering',
    mode: 'RTU',
    chunkCount: 2,
    pacingMode: 'sprint',
  });

  // 5 units * 3 consolidated videos = 15 total (Exam Sprint bounds)
  assert.ok(sprintPlan.length >= 10 && sprintPlan.length <= 15, `Expected 10..15 sprint videos, got ${sprintPlan.length}`);
  const sprintTopicSet = new Set(sprintPlan.flatMap(p => p.topicIds));
  assert.equal(sprintTopicSet.size, 30, 'All 30 syllabus topics must still be 100% covered in Sprint mode');
  for (const unitNum of [1, 2, 3, 4, 5]) {
    const unitItems = sprintPlan.filter(p => p.unitNumber === unitNum);
    assert.ok(unitItems.length >= 2 && unitItems.length <= 3, `Unit ${unitNum} should have 2-3 sprint videos`);
    assert.deepEqual(unitItems.map(u => u.lessonOrder), unitItems.map((_, idx) => idx + 1));
  }

  const deepPlan = normalizeVideoPlanItems({
    rawItems: [],
    units,
    pyqsByUnit: new Map(),
    fallbackPyqs: [],
    subjectName: 'Material Science and Engineering',
    mode: 'RTU',
    chunkCount: 2,
    pacingMode: 'deep',
  });
  assert.equal(deepPlan.length, 15 * 1 || 15); // 6 topics grouped by 2 -> 3/unit when 2 per video; test explicit 1-topic deep if needed
});

test('Learning-order backfill sorts unordered imported lectures to RTU syllabus order & supports manual up/down reorder', () => {
  const db = createMigratedDb();

  db.prepare(`INSERT INTO syllabus_versions (name, exam_type, university) VALUES ('RTU', 'RTU', 'RTU Kota')`).run();
  db.prepare(`INSERT INTO subjects (version_id, code, name, semester, is_practical) VALUES (1, '3ME4-06', 'Material Science and Engineering', 3, 0)`).run();
  db.prepare(`INSERT INTO units (subject_id, number, title, sort_order) VALUES (1, 1, 'Crystal Structure, Imperfections and Deformation', 1)`).run();
  db.prepare(`
    INSERT INTO topics (unit_id, number, title, sort_order) VALUES
      (1, 1, 'Crystal structure: BCC, FCC and HCP, unit cell', 1),
      (1, 2, 'Crystallographic planes and directions, Miller indices', 2),
      (1, 3, 'Crystal imperfections: point, line, surface and volume defects', 3),
      (1, 4, 'Cold/hot working, recovery, recrystallization and grain growth', 4)
  `).run();

  // Insert out-of-order downloaded videos with lesson_order = 0 (simulating parallel or late downloads)
  db.prepare(`
    INSERT INTO lectures (mode, semester, subject_id, unit_id, chapter_name, title, file_path, lesson_order) VALUES
      ('RTU', 3, 1, 1, 'Unit 1', 'Recovery, Recrystallization and Grain Growth', 'C:/Videos/recryst.mp4', 0),
      ('RTU', 3, 1, 1, 'Unit 1', 'Crystal Imperfections & Point Defects', 'C:/Videos/defects.mp4', 0),
      ('RTU', 3, 1, 1, 'Unit 1', 'Crystal Structure: BCC, FCC & HCP Unit Cell', 'C:/Videos/crystal.mp4', 0)
  `).run();

  const updated = backfillMissingLectureOrdersInDb(db);
  assert.equal(updated, 3);

  const ordered = db
    .prepare('SELECT id, title, lesson_order FROM lectures WHERE unit_id = 1 ORDER BY lesson_order ASC')
    .all();

  assert.equal(ordered[0].title, 'Crystal Structure: BCC, FCC & HCP Unit Cell');
  assert.equal(ordered[0].lesson_order, 1);
  assert.equal(ordered[1].title, 'Crystal Imperfections & Point Defects');
  assert.equal(ordered[1].lesson_order, 2);
  assert.equal(ordered[2].title, 'Recovery, Recrystallization and Grain Growth');
  assert.equal(ordered[2].lesson_order, 3);

  // Move final lecture up cleanly
  assert.equal(reorderLectureInUnitInDb(db, Number(ordered[2].id), 'up'), true);
  const afterSwap = sortUnitLecturesByLearningOrder(
    db.prepare('SELECT id, title, lesson_order FROM lectures WHERE unit_id = 1').all(),
  );
  assert.equal(afterSwap[1].title, 'Recovery, Recrystallization and Grain Growth');
  assert.equal(afterSwap[2].title, 'Crystal Imperfections & Point Defects');

  // Direct pedagogical ranker handles unordered mock array cleanly
  const ranked = rankUnitLecturesPedagogically(
    [
      { id: 10, title: 'Mohr Circle Numerical Examples', lesson_order: 0 },
      { id: 11, title: 'Elementary Definition of Stress and Strain', lesson_order: 0 },
    ],
    ['Elementary definition of stress and strain', "Mohr's circle of stress and strain"],
  );
  assert.equal(ranked[0].id, 11);
});

test('Sem 3 batch planner orders 6 core theory subjects with Material Science first & excludes Tech Comm and Labs', () => {
  const mixed = [
    { id: 1, code: '3ME1-02', name: 'Technical Communication', semester: 3, is_practical: 0 },
    { id: 2, code: '3ME4-21', name: 'Machine Drawing Practice', semester: 3, is_practical: 1 },
    { id: 3, code: '3ME2-01', name: 'Advance Engineering Mathematics-I', semester: 3, is_practical: 0 },
    { id: 4, code: '3ME4-05', name: 'Engineering Thermodynamics', semester: 3, is_practical: 0 },
    { id: 5, code: '3ME4-06', name: 'Material Science and Engineering', semester: 3, is_practical: 0 },
    { id: 6, code: '3ME4-07', name: 'Mechanics of Solids', semester: 3, is_practical: 0 },
    { id: 7, code: '3ME1-03/4ME1-03', name: 'Managerial Economics and Financial Accounting', semester: 3, is_practical: 0 },
    { id: 8, code: '3ME3-04', name: 'Engineering Mechanics', semester: 3, is_practical: 0 },
    { id: 9, code: '4ME4-01', name: 'Fluid Mechanics', semester: 4, is_practical: 0 },
  ];
  const ordered = orderSubjectsForSem3Batch(mixed);
  assert.deepEqual(
    ordered.map(s => s.code),
    ['3ME4-06', '3ME4-07', '3ME4-05', '3ME3-04', '3ME2-01', '3ME1-03/4ME1-03'],
  );
});
