import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import {
  buildOpenRouterHeaders,
  buildOpenRouterRequestBody,
  finalizeAccumulatedToolCalls,
  formatReadableOpenRouterError,
  isOpenRouterDailyLimitError,
  isTransientOpenRouterError,
  mergeStreamingToolCalls,
  normalizeOpenRouterModel,
  redactOpenRouterSecrets,
} from '../../src/main/services/ai/openrouterHelpers.ts';
import { redactSensitiveData } from '../../src/main/services/redact.ts';
import {
  containsForbiddenImageEmbed,
  sanitizePencilCommands,
  splitOverflowingBeatsIntoSheets,
  validateAndNormalizePencilCommand,
  validateAndNormalizePencilLesson,
  wrapBoardTextLines,
} from '../../src/shared/whiteboardCommands.ts';
import {
  isExcludedTechCommTopic,
  planCompleteUnitCurriculum,
} from '../../src/main/services/ai/whiteboardUnitPlanner.ts';
import {
  getDocumentPageText,
  inspectPageTextSchema,
  queryDocumentTopicPages,
} from '../../src/main/db/pageTextHelper.ts';
import { safeParseGeminiJson } from '../../src/main/services/ai/jsonSafe.ts';
import {
  buildBeatPromptText,
  isMathOrQuantitativeSubject,
} from '../../src/main/services/ai/whiteboardPromptHelpers.ts';
import {
  DEFAULT_BKP_GP_TEACHING_STYLE,
  PURE_GATE_TEACHING_STYLE,
} from '../../src/shared/types.ts';

test('OpenRouter helpers construct safe headers, redact keys, and assemble streamed tool calls', () => {
  const sampleOrHeaderKey = ['sk-or', 'v1-testsecret1234567890'].join('-');
  const headers = buildOpenRouterHeaders(sampleOrHeaderKey);
  assert.equal(headers.Authorization, `Bearer ${sampleOrHeaderKey}`);
  assert.equal(headers['X-Title'], 'MECHSTUDY OS');
  assert.equal(headers['HTTP-Referer'], 'https://mechstudy.local');

  assert.equal(normalizeOpenRouterModel('anthropic/claude-sonnet-4.6'), 'anthropic/claude-sonnet-4.6');
  assert.equal(normalizeOpenRouterModel('gemini-2.5-flash'), 'openrouter/free');
  assert.equal(normalizeOpenRouterModel('gemini-2.5-flash-lite'), 'google/gemini-2.5-flash-lite');

  const sampleLeakyOr = ['sk-or', 'v1-abcdef1234567890abcdef'].join('-');
  const sampleLeakyGem = ['AIza', 'SyA123456789012345678901234567890123'].join('');
  const redacted = formatReadableOpenRouterError(`Auth failed for ${sampleLeakyOr} and ${sampleLeakyGem}`);
  assert.equal(redacted.includes('abcdef1234567890abcdef'), false);
  assert.equal(redacted.includes('A123456789012345'), false);
  assert.ok(redactOpenRouterSecrets('Bearer tok_12345678901234567890').includes('[REDACTED_TOKEN]'));
  const sampleSensitiveOr = ['sk-or', 'v1-99887766554433221100'].join('-');
  assert.ok(redactSensitiveData(`key ${sampleSensitiveOr}`).includes('[REDACTED_OPENROUTER_KEY]'));

  assert.equal(isTransientOpenRouterError(new Error('HTTP 429 rate limit'), 429), true);
  assert.equal(isTransientOpenRouterError(new Error('HTTP 503'), 503), true);
  assert.equal(isTransientOpenRouterError(new Error('Invalid API key'), 401), false);

  const body = buildOpenRouterRequestBody({
    model: 'openai/gpt-4o-mini',
    systemPrompt: 'Teach MOS',
    messages: [{ role: 'user', content: 'Solve bending stress', images: ['AAAA'] }],
    stream: false,
    jsonMode: true,
  });
  assert.equal(body.model, 'openai/gpt-4o-mini');
  assert.deepEqual(body.response_format, { type: 'json_object' });
  assert.equal(body.messages.length, 2);

  // Incremental OpenAI/OpenRouter tool_call streaming accumulation
  const acc = new Map();
  mergeStreamingToolCalls(acc, [{ index: 0, id: 'call_1', function: { name: 'create_study', arguments: '{"subjectName":' } }]);
  mergeStreamingToolCalls(acc, [{ index: 0, function: { name: '_plan', arguments: '"MOS"}' } }]);
  const finalCalls = finalizeAccumulatedToolCalls(acc);
  assert.equal(finalCalls.length, 1);
  assert.equal(finalCalls[0].name, 'create_study_plan');
  assert.deepEqual(finalCalls[0].arguments, { subjectName: 'MOS' });
});

test('Whiteboard pencil command validator strictly rejects image/PDF embeds and validates 1280x720 primitives', () => {
  assert.equal(containsForbiddenImageEmbed('data:image/png;base64,iVBOR'), true);
  assert.equal(containsForbiddenImageEmbed('mechstudy://doc/1'), true);
  assert.equal(containsForbiddenImageEmbed('chapter1.pdf'), true);
  assert.equal(containsForbiddenImageEmbed('<script>alert(1)</script>'), true);

  // Forbidden ops & payloads must be dropped cleanly
  const sanitized = sanitizePencilCommands([
    { op: 'draw_image', src: 'mechstudy://flashcard-diagram/x.png', x: 10, y: 10 },
    { op: 'embed_pdf', documentId: 3, pdfPage: 2 },
    { op: 'write_text', x: 100, y: 100, text: 'Open notes.pdf right now' },
    { op: 'write_text', x: 100, y: 100, text: 'Simple Bending Equation', size: 22, color: '#f8fafc' },
    { op: 'draw_arrow', x1: 200, y1: 150, x2: 200, y2: 300, label: 'F = 10 kN', color: '#facc15' },
    { op: 'draw_arc', cx: 300, cy: 360, r: 80, startAngle: 0, endAngle: 180 },
    { op: 'draw_path', points: [[120, 420], [220, 320], [340, 260]], smooth: true },
    { op: 'write_equation', x: 600, y: 240, latex: '\\sigma = \\frac{M y}{I}' },
    { op: 'highlight', x: 590, y: 220, w: 300, h: 52, style: 'box' },
    { op: 'new_page', title: 'Worked Numerical' },
  ]);

  assert.equal(sanitized.length, 7);
  assert.equal(sanitized.some(c => c.op === 'draw_image' || c.op === 'embed_pdf'), false);
  assert.equal(sanitized[0].op, 'write_text');
  assert.equal(sanitized[0].text, 'Simple Bending Equation');

  // Coordinates clamp strictly inside 1280x720
  const clamped = validateAndNormalizePencilCommand({ op: 'move_to', x: 9999, y: -50 });
  assert.deepEqual(clamped, { op: 'move_to', x: 1280, y: 0 });

  const normalizedLesson = validateAndNormalizePencilLesson(
    {
      title: 'Mohr Circle Construction',
      segments: [
        {
          id: 1,
          title: 'Principal Stresses',
          pyqVerified: true,
          pyqSourceBadge: 'GATE ME 2021 · 2 Marks',
          beats: [
            {
              id: 1,
              spoken_line: 'Here $$\\sigma = M y / I$$ on the stress element.',
              pencil_actions: sanitized,
            },
          ],
        },
      ],
    },
    { subjectName: 'Mechanics of Solids', unitNumber: 1, topicTitle: 'Mohr Circle' },
  );
  assert.equal(normalizedLesson.segments?.length, 1);
  assert.equal(normalizedLesson.segments?.[0].pyqVerified, true);
  assert.equal(normalizedLesson.segments?.[0].pyqSourceBadge, 'GATE ME 2021 · 2 Marks');
  assert.equal(normalizedLesson.segments?.[0].beats?.length, 1);
  // Narration must strip raw LaTeX dollar delimiters cleanly
  assert.equal(normalizedLesson.segments?.[0].narration.includes('$$'), false);

  // Never generate fake "Response vs State / Axis" charts when segments have empty invalid ops
  const emptyLesson = validateAndNormalizePencilLesson(
    {
      title: 'Empty Invalid Payload',
      segments: [{ id: 1, title: 'Bad', commands: [{ op: 'draw_image', src: 'mechstudy://bad.png' }] }],
    },
    { subjectName: 'Thermodynamics', topicTitle: 'First Law' },
  );
  assert.equal(emptyLesson.segments?.length, 0);
  assert.equal(JSON.stringify(emptyLesson).includes('Response vs State'), false);
});

test('Canvas word-wrapper and beat overflow splitter keep all content inside 1280x720 sheets', () => {
  const longLine =
    'Real or imaginary boundary separating the thermodynamic system from the surroundings across which heat Q and work W cross cleanly.';
  const wrapped = wrapBoardTextLines(longLine, 680, 20, 1230);
  assert.ok(wrapped.length >= 2);
  assert.ok(wrapped.every(l => l.length <= 55));

  const tallBeats = Array.from({ length: 5 }, (_, i) => ({
    id: i + 1,
    spoken_line: `Step ${i + 1} explanation`,
    pencil_actions: [
      { op: 'write_text', x: 70, y: 120 + i * 165, text: `Block ${i + 1}: ${longLine}`, size: 22 },
    ],
  }));
  const split = splitOverflowingBeatsIntoSheets({
    id: 1,
    title: 'First Law Energy Balance',
    narration: 'Full derivation',
    commands: [],
    beats: tallBeats,
  });
  assert.ok(split.length >= 2);
  assert.ok(split[1].title.includes('(cont.)'));
});

test('Complete-unit pedagogical planner keeps exact topic sequence, builds 3+ deep acts, and excludes Tech Comm', () => {
  assert.equal(isExcludedTechCommTopic('3ME1-02', 'Whatever'), true);
  assert.equal(isExcludedTechCommTopic('4ME1-02', ''), true);
  assert.equal(isExcludedTechCommTopic('', 'Technical Communication'), true);

  assert.throws(
    () =>
      planCompleteUnitCurriculum({
        subjectCode: '3ME1-02',
        subjectName: 'Technical Communication',
        unitNumber: 1,
        topics: [{ number: 1, title: 'Listening skills' }],
      }),
    /excluded/i,
  );

  // Even a single focused topic gets 3 full pedagogical acts (8-12 sheets)
  const singleTopicPlan = planCompleteUnitCurriculum({
    subjectCode: '3ME4-05',
    subjectName: 'Engineering Thermodynamics',
    unitNumber: 1,
    unitTitle: 'Basic Concepts',
    topics: [{ number: 1, title: 'First Law for Closed System' }],
  });
  assert.equal(singleTopicPlan.length, 3);
  assert.equal(singleTopicPlan[0].phaseLabel, 'Physical Intuition & Core Concepts');
  assert.equal(singleTopicPlan[1].phaseLabel, 'Step-by-Step Derivations & Formula Toolkit');
  assert.equal(singleTopicPlan[2].phaseLabel, 'Verified Solved PYQ & Practice Challenge');

  const plan = planCompleteUnitCurriculum({
    subjectCode: '3ME4-07',
    subjectName: 'Mechanics of Solids',
    unitNumber: 1,
    unitTitle: 'Stress and Strain',
    topics: [
      { number: 3, title: 'Generalized Hookes Law' },
      { number: 1, title: 'Simple Stress and Strain' },
      { number: 2, title: 'Elastic Constants E, G, K' },
      { number: 5, title: 'Principal Stresses and Mohr Circle' },
      { number: 4, title: 'Thermal Stresses in Composite Bars' },
    ],
  });

  assert.equal(plan[0].phaseLabel, 'Physical Intuition & Core Concepts');
  assert.equal(plan[plan.length - 1].phaseLabel, 'Verified Solved PYQ & Practice Challenge');

  const contentTopics = plan.slice(0, -1).flatMap(m => m.topicTitles);
  assert.deepEqual(contentTopics, [
    'Simple Stress and Strain',
    'Elastic Constants E, G, K',
    'Generalized Hookes Law',
    'Thermal Stresses in Composite Bars',
    'Principal Stresses and Mohr Circle',
  ]);
});

test('pageTextHelper inspects real SQLite document_pages + fts_pages safely without missing ocr_text column', () => {
  const mem = new DatabaseSync(':memory:');
  try {
    mem.exec(`
      CREATE TABLE document_pages (
        document_id INTEGER NOT NULL,
        page INTEGER NOT NULL,
        text TEXT,
        source TEXT NOT NULL DEFAULT 'pdfjs',
        confidence REAL
      );
      CREATE VIRTUAL TABLE fts_pages USING fts5(text, document_id UNINDEXED, page UNINDEXED, source UNINDEXED);
    `);
    mem.prepare('INSERT INTO document_pages (document_id, page, text, source) VALUES (?, ?, ?, ?)').run(
      7,
      1,
      'First law of thermodynamics for closed piston cylinder system: dQ = dU + dW.',
      'pdfjs',
    );
    mem.prepare('INSERT INTO fts_pages (text, document_id, page, source) VALUES (?, ?, ?, ?)').run(
      'First law of thermodynamics for closed piston cylinder system: dQ = dU + dW.',
      7,
      1,
      'pdfjs',
    );

    const schema = inspectPageTextSchema(mem);
    assert.equal(schema.columns.has('ocr_text'), false);
    assert.equal(schema.ftsTable, 'fts_pages');

    const pageTxt = getDocumentPageText(mem, 7, 1);
    assert.ok(pageTxt.includes('piston cylinder'));

    const matched = queryDocumentTopicPages(mem, 7, ['thermodynamics', 'piston'], 3);
    assert.equal(matched.length, 1);
    assert.equal(matched[0].page, 1);
  } finally {
    mem.close();
  }

  // Strip structural ellipsis & comments outside JSON strings safely, and skip prose braces before JSON object
  const parsed = safeParseGeminiJson(
    'Note for formula \\frac{1}{2}:\n{\n  "title": "Test",\n  // inline comment\n  "sheets": [ { "id": 1 } { "id": 2 }, ... ]\n}',
  );
  assert.equal(parsed.title, 'Test');
  assert.equal(parsed.sheets.length, 2);
});

test('Live board mutation primitives validate, clamp to 1280x720, and reject forbidden embeds', () => {
  const cmds = sanitizePencilCommands([
    { op: 'erase_region', x: 600, y: 200, w: 9999, h: 80 },
    { op: 'circle_and_link', x1: 200, y1: 180, r1: 500, x2: 740, y2: 320, color: '#fbbf24' },
    {
      op: 'comparison_grid_2x2',
      title: 'Thermodynamic Processes Compared',
      quadrants: [
        { heading: 'Isochoric (V=C)', points: ['dW = 0', 'Q = m Cv dT'] },
        { heading: 'Isobaric (P=C)', points: ['W = P dV', 'Q = dH'] },
        { heading: 'Isothermal (T=C)', points: ['dU = 0', 'Q = W'] },
        { heading: 'Adiabatic (Q=0)', points: ['P V^gamma = C', 'W = -dU'] },
      ],
    },
    {
      op: 'comparison_grid_2x2',
      quadrants: [
        { heading: '<script>xss</script>', points: ['mechstudy://hack'] },
        { heading: 'Safe', points: ['Ok'] },
      ],
    },
    { op: 'pause_for_student', seconds: 99, promptText: 'Convert mm to m first before solving!' },
  ]);

  assert.equal(cmds.length, 4);
  assert.equal(cmds[0].op, 'erase_region');
  assert.equal(cmds[0].w, 680); // 1280 - 600 clamped cleanly
  assert.equal(cmds[1].op, 'circle_and_link');
  assert.equal(cmds[1].r1, 140); // radius clamped cleanly
  assert.equal(cmds[2].op, 'comparison_grid_2x2');
  assert.equal(cmds[2].quadrants.length, 4);
  assert.equal(cmds[3].op, 'pause_for_student');
  assert.equal(cmds[3].seconds, 20); // clamped to max 20s
});

test('BKP + GP Sir Hybrid prompt builder activates Hinglish->English + Math Pre-Check + PYQ back-check rules', () => {
  assert.equal(isMathOrQuantitativeSubject('Advanced Engineering Mathematics-I', 'Laplace Transforms', '3ME2-01'), true);
  assert.equal(isMathOrQuantitativeSubject('Engineering Thermodynamics', 'First Law for Closed Systems', '3ME4-05'), false);

  const mathPrompt = buildBeatPromptText({
    mode: 'RTU',
    tutorLevel: 'university',
    preset: 'bkp_gp_hybrid',
    subjectCode: '3ME2-01',
    subjectName: 'Advanced Engineering Mathematics-I',
    unitNumber: 1,
    unitTitle: 'Numerical Methods',
    moduleIndex: 0,
    totalModules: 3,
    phaseLabel: 'Physical Intuition & Core Concepts',
    topicsList: ['Gauss-Seidel Method', 'Newton-Raphson Method'],
    teachingStyle: DEFAULT_BKP_GP_TEACHING_STYLE,
    notesContextText: '',
  });
  assert.ok(mathPrompt.includes('GP SIR MATH PRIORITY'));
  assert.ok(mathPrompt.includes('MANDATORY APPLICABILITY PRE-CHECK') || mathPrompt.includes('MANDATORY PRE-CHECK'));
  assert.ok(mathPrompt.includes('circle_and_link'));
  assert.ok(mathPrompt.includes('EXAM TRAP & CALCULATOR WARNINGS'));

  const theoryFinalPrompt = buildBeatPromptText({
    mode: 'GATE',
    tutorLevel: 'gate',
    preset: 'bkp_gp_hybrid',
    subjectCode: '3ME4-05',
    subjectName: 'Engineering Thermodynamics',
    unitNumber: 1,
    unitTitle: 'First Law',
    moduleIndex: 2,
    totalModules: 3,
    phaseLabel: 'Verified Solved PYQ & Practice Challenge',
    topicsList: ['First Law for Closed Systems'],
    teachingStyle: DEFAULT_BKP_GP_TEACHING_STYLE,
    notesContextText: '',
    solvedPyqBlock: {
      question: 'Heat 50 kJ enters system while work 20 kJ leaves.',
      sourceHint: 'GATE 2019 · ME',
      marks: 2,
      verifiedSolutionSummary: 'Back-Substitution Check: dU = 50 - 20 = +30 kJ',
      verifiedBadge: true,
    },
  });
  assert.ok(theoryFinalPrompt.includes('exam-ready English'));
  assert.ok(theoryFinalPrompt.includes('pause_for_student'));
  assert.ok(theoryFinalPrompt.includes('BACK-SUBSTITUTION'));
  assert.ok(theoryFinalPrompt.includes('GATE 2019'));

  const pureGatePrompt = buildBeatPromptText({
    mode: 'GATE',
    tutorLevel: 'gate',
    preset: 'pure_gate',
    subjectCode: '3ME4-05',
    subjectName: 'Engineering Thermodynamics',
    unitNumber: 1,
    unitTitle: 'First Law',
    moduleIndex: 0,
    totalModules: 3,
    phaseLabel: 'Physical Intuition & Core Concepts',
    topicsList: ['Entropy'],
    teachingStyle: PURE_GATE_TEACHING_STYLE,
    notesContextText: '',
  });
  assert.ok(pureGatePrompt.includes('Pure GATE Professor'));
});

test('validateAndNormalizePencilLesson unwraps keyed sheet maps and alternate beat keys cleanly', () => {
  const keyedSheetsPayload = validateAndNormalizePencilLesson(
    {
      sheet1: {
        title: 'Sheet One',
        beats: [
          {
            spokenLine: 'First step equation.',
            actions: [{ op: 'write_equation', x: 80, y: 180, equation: 'y_1 = y_0 + h f_0', size: 22 }],
          },
        ],
      },
      sheet2: {
        title: 'Sheet Two',
        steps: [
          {
            speech: 'Second step draw line.',
            ops: [{ op: 'draw_line', x1: 60, y1: 300, x2: 320, y2: 300 }],
          },
        ],
      },
    },
    { subjectName: 'Advance Engineering Mathematics-I', unitNumber: 1, topicTitle: 'Finite differences' },
  );
  assert.equal(keyedSheetsPayload.segments.length, 2);
  assert.equal(keyedSheetsPayload.segments[0].beats.length, 1);
  assert.equal(keyedSheetsPayload.segments[1].beats.length, 1);

  const nestedSheetMapPayload = validateAndNormalizePencilLesson(
    {
      title: 'Wrapped Sheets',
      sheets: {
        s1: {
          title: 'Nested Sheet',
          beats: {
            b1: { spoken_line: 'Beat via object map', pencil_actions: [{ op: 'write_text', x: 70, y: 160, text: 'Ok' }] },
          },
        },
      },
    },
    { subjectName: 'Engineering Thermodynamics', unitNumber: 1, topicTitle: 'First Law' },
  );
  assert.equal(nestedSheetMapPayload.segments.length, 1);
  assert.equal(nestedSheetMapPayload.segments[0].beats.length, 1);
});

test('safeParseGeminiJson handles think tags, prose braces before fenced JSON, comments, and unquoted keys', () => {
  const raw = `<think>Consider formula $\\Delta f_{i+1}$ and {x}.</think>
Here is the requested JSON object:
\`\`\`json
/* board lesson */
{
  title: 'Test Sheet',
  sheets: [
    { title: "One", beats: [{ spoken_line: "Value \\sigma = P/A", pencil_actions: [] }] },
  ]
}
\`\`\``;
  const parsed = safeParseGeminiJson(raw);
  assert.equal(parsed.title, 'Test Sheet');
  assert.equal(parsed.sheets.length, 1);
  assert.ok(parsed.sheets[0].beats[0].spoken_line.includes('\\sigma'));

  const reasoningWithEarlySkeleton = `Let me plan the JSON output carefully:
{ "title": "Skeleton", "sheets": [ { ... }, { ... } ] }
Each sheet has id, title, and beats. Now here is the full final JSON:
{
  "title": "Real Final Sheet",
  "sheets": [
    {
      "id": 1,
      "title": "Gauss-Seidel",
      "beats": [
        { "id": 1, "spoken_line": "Diagonal dominance check", "pencil_actions": [{ "op": "write_text", "x": 64, "y": 140, "text": "|a_ii| > sum|a_ij|" }] }
      ]
    }
  ]
}`;
  const selected = safeParseGeminiJson(reasoningWithEarlySkeleton);
  assert.equal(selected.title, 'Real Final Sheet');
  assert.equal(selected.sheets[0].beats.length, 1);
});

test('OpenRouter daily free-tier limit errors are NOT classified as transient retries', () => {
  const dailyErr = new Error('OpenRouter HTTP 429: {"error":{"message":"Rate limit exceeded: free-models-per-day. Add 10 credits","code":429}}');
  assert.equal(isOpenRouterDailyLimitError(dailyErr, 429), true);
  assert.equal(isTransientOpenRouterError(dailyErr, 429), false);

  const shortBurstErr = new Error('OpenRouter HTTP 429: upstream temporarily overloaded');
  assert.equal(isOpenRouterDailyLimitError(shortBurstErr, 429), false);
  assert.equal(isTransientOpenRouterError(shortBurstErr, 429), true);
});
