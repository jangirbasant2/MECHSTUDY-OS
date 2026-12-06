import type { DatabaseSync } from 'node:sqlite';

export type DocLockChecker = (doc: any) => { isLocked: boolean };

function defaultLockChecker(d: any): { isLocked: boolean } {
  const mat = (d?.material_type || '').toLowerCase();
  const fn = (d?.filename || '').toLowerCase();
  const isFree =
    mat === 'assignment' ||
    mat === 'syllabus' ||
    mat === 'pyq' ||
    mat === 'question_paper' ||
    mat === 'lab' ||
    mat === 'lab_manual' ||
    mat === 'practical' ||
    fn.includes('assignment') ||
    fn.includes('lab') ||
    fn.includes('practical') ||
    fn.includes('syllabus');
  return { isLocked: !isFree };
}

export type LibraryNoteType = 'detailed' | 'short' | 'pyq' | 'syllabus' | 'lab' | 'other';

export type CanonicalSubjectKey =
  | 'MOS'
  | 'EM'
  | 'THERMO'
  | 'MATH'
  | 'MATSCI'
  | 'FLUID'
  | 'HT'
  | 'TOM'
  | 'MD'
  | 'MFG'
  | 'IE'
  | 'MEFA';

export interface SubjectAliasDef {
  key: CanonicalSubjectKey;
  displayName: string;
  dbNamePatterns: string[];
  codes: string[];
  /** Explicit patterns that positively identify this subject (ordered longest/most specific first). */
  positivePatterns: RegExp[];
  /** Negation noun patterns inside negative clauses (not/no/except/without/gave me ...). */
  negationTargetPattern: RegExp;
  /** Filename / rel_path positive patterns for matching unlinked PDFs. */
  docIncludePatterns: RegExp[];
  /** Filename / rel_path / subject_code exclusion patterns to stop cross-subject bleeding. */
  docExcludeCodes?: string[];
  docExcludePatterns?: RegExp[];
  defaultUnit1Terms: string[];
}

export const SUBJECT_ALIAS_MAP: Record<CanonicalSubjectKey, SubjectAliasDef> = {
  MOS: {
    key: 'MOS',
    displayName: 'Mechanics of Solids / Strength of Materials',
    dbNamePatterns: ['%Mechanics of Solids%', '%Strength of Materials%'],
    codes: ['3ME4-07', '4ME4-07'],
    positivePatterns: [
      /\bmechanics\s+of\s+solids\b/i,
      /\bstrength\s+of\s+materials?\b/i,
      /\bmos\b/i,
      /\bsom\b/i,
      /\b3me4-07\b/i,
    ],
    negationTargetPattern: /(?:mechanics\s+of\s+solids|strength\s+of\s+materials?|\bmos\b|\bsom\b)/i,
    docIncludePatterns: [
      /\bmos\b/i,
      /\bsom\b/i,
      /mechanics\s*of\s*solids/i,
      /strength\s*of\s*materials?/i,
      /3me4-07/i,
    ],
    docExcludeCodes: ['3ME3-04'],
    docExcludePatterns: [/engineering\s+mechanics/i],
    defaultUnit1Terms: ['stress', 'strain', 'hooke', 'elastic', 'poisson', 'thermal stress'],
  },
  EM: {
    key: 'EM',
    displayName: 'Engineering Mechanics',
    dbNamePatterns: ['%Engineering Mechanics%'],
    codes: ['3ME3-04'],
    positivePatterns: [
      /\bengineering\s+mechanics\b/i,
      /\bapplied\s+mechanics\b/i,
      /\b3me3-04\b/i,
      /(?<!\bfluid\s+)\bmechanics\b(?!\s+of\s+(?:solids|materials))/i,
    ],
    negationTargetPattern: /(?:engineering\s+mechanics|applied\s+mechanics|(?<!\bfluid\s+)\bmechanics\b(?!\s+of\s+(?:solids|materials)))/i,
    docIncludePatterns: [/engineering\s+mechanics/i, /applied\s+mechanics/i, /3me3-04/i],
    docExcludeCodes: ['3ME4-07', '4ME4-07'],
    docExcludePatterns: [/strength\s+of\s+materials?/i, /mechanics\s+of\s+solids/i, /fluid[\s_-]*mechanics/i, /\bsom\b/i, /\bmos\b/i],
    defaultUnit1Terms: ['force', 'equilibrium', 'truss', 'friction', 'centroid', 'moment of inertia'],
  },
  THERMO: {
    key: 'THERMO',
    displayName: 'Engineering Thermodynamics',
    dbNamePatterns: ['%Thermodynamics%'],
    codes: ['3ME4-05'],
    positivePatterns: [/\bthermo(?:dynamics)?\b/i, /\btd\b/i, /\b3me4-05\b/i],
    negationTargetPattern: /(?:engineering\s+)?thermo(?:dynamics)?\b|\btd\b/i,
    docIncludePatterns: [/thermo/i, /\b3me4-05\b/i],
    defaultUnit1Terms: ['zeroth law', 'first law', 'enthalpy', 'entropy', 'property', 'state'],
  },
  MATH: {
    key: 'MATH',
    displayName: 'Advance Engineering Mathematics-I',
    dbNamePatterns: ['%Mathematics%'],
    codes: ['3ME2-01', '4ME2-01'],
    positivePatterns: [/\bmathematics\b/i, /\bmaths?\b/i, /\b3me2-01\b/i],
    negationTargetPattern: /(?:advance[d]?\s+)?(?:engineering\s+)?(?:mathematics|maths?)\b/i,
    docIncludePatterns: [/math/i, /\b3me2-01\b/i],
    defaultUnit1Terms: ['finite difference', 'interpolation', 'newton', 'simpson', 'integration'],
  },
  MATSCI: {
    key: 'MATSCI',
    displayName: 'Material Science and Engineering',
    dbNamePatterns: ['%Material Science%', '%Engineering Materials%'],
    codes: ['3ME4-06'],
    positivePatterns: [/\bmaterial\s+science\b/i, /\bengineering\s+materials?\b/i, /\bmetallurgy\b/i, /\b3me4-06\b/i],
    negationTargetPattern: /material\s+science|engineering\s+materials?|metallurgy/i,
    docIncludePatterns: [/material\s*science/i, /engineering\s*material/i, /metallurgy/i, /\b3me4-06\b/i],
    defaultUnit1Terms: ['crystal', 'iron carbon', 'phase diagram', 'heat treatment', 'grain'],
  },
  FLUID: {
    key: 'FLUID',
    displayName: 'Fluid Mechanics',
    dbNamePatterns: ['%Fluid Mechanics%', '%Fluid%'],
    codes: [],
    positivePatterns: [/\bfluid\s+mechanics\b/i, /\bfm\b/i, /\bhydraulics\b/i],
    negationTargetPattern: /fluid\s+mechanics|\bfm\b|hydraulics/i,
    docIncludePatterns: [/fluid/i, /hydraulic/i],
    defaultUnit1Terms: ['viscosity', 'pressure', 'manometer', 'buoyancy', 'bernoulli'],
  },
  HT: {
    key: 'HT',
    displayName: 'Heat Transfer',
    dbNamePatterns: ['%Heat Transfer%', '%Heat and Mass%'],
    codes: [],
    positivePatterns: [/\bheat\s+(?:and\s+mass\s+)?transfer\b/i, /\bhmt\b/i],
    negationTargetPattern: /heat\s+(?:and\s+mass\s+)?transfer|\bhmt\b/i,
    docIncludePatterns: [/heat[\s_-]*transfer/i, /\bhmt\b/i],
    defaultUnit1Terms: ['conduction', 'fourier', 'thermal conductivity', 'convection', 'radiation'],
  },
  TOM: {
    key: 'TOM',
    displayName: 'Theory of Machines',
    dbNamePatterns: ['%Theory of Machines%', '%Kinematics%', '%Dynamics of Machines%'],
    codes: [],
    positivePatterns: [/\btheory\s+of\s+machines?\b/i, /\btom\b/i, /\bkinematics\b/i],
    negationTargetPattern: /theory\s+of\s+machines?|\btom\b|kinematics/i,
    docIncludePatterns: [/theory\s*of\s*machine/i, /\btom\b/i, /kinematic/i],
    defaultUnit1Terms: ['mechanism', 'degree of freedom', 'inversion', 'velocity', 'acceleration'],
  },
  MD: {
    key: 'MD',
    displayName: 'Machine Design',
    dbNamePatterns: ['%Machine Design%', '%Design of Machine%'],
    codes: [],
    positivePatterns: [/\bmachine\s+design\b/i, /\bdesign\s+of\s+machine\b/i],
    negationTargetPattern: /machine\s+design|design\s+of\s+machine/i,
    docIncludePatterns: [/machine\s*design/i, /\bmd\b/i],
    defaultUnit1Terms: ['failure theory', 'fatigue', 'soderberg', 'goodman', 'shaft'],
  },
  MFG: {
    key: 'MFG',
    displayName: 'Manufacturing / Production Engineering',
    dbNamePatterns: ['%Manufacturing%', '%Production%'],
    codes: [],
    positivePatterns: [/\bmanufacturing\b/i, /\bproduction\b/i, /\bmachining\b/i],
    negationTargetPattern: /manufacturing|production|machining/i,
    docIncludePatterns: [/manufactur/i, /production/i, /machin/i],
    defaultUnit1Terms: ['casting', 'welding', 'metal cutting', 'forming', 'tolerance'],
  },
  IE: {
    key: 'IE',
    displayName: 'Industrial Engineering',
    dbNamePatterns: ['%Industrial Engineering%'],
    codes: ['3ME1-03', '4ME1-03'],
    positivePatterns: [/\bindustrial\s+engineering\b/i],
    negationTargetPattern: /industrial\s+engineering/i,
    docIncludePatterns: [/industrial/i],
    defaultUnit1Terms: ['linear programming', 'pert', 'cpm', 'inventory', 'forecasting'],
  },
  MEFA: {
    key: 'MEFA',
    displayName: 'Managerial Economics and Financial Accounting',
    dbNamePatterns: ['%Managerial Economics%', '%Financial Accounting%'],
    codes: ['3ME1-01'],
    positivePatterns: [/\bmefa\b/i, /\bmanagerial\s+economics\b/i, /\bfinancial\s+accounting\b/i, /\beconomics\b/i],
    negationTargetPattern: /\bmefa\b|managerial\s+economics|financial\s+accounting|economics/i,
    docIncludePatterns: [/mefa/i, /economic/i, /accounting/i],
    defaultUnit1Terms: ['demand', 'elasticity', 'balance sheet', 'cost', 'break even'],
  },
};

const SUBJECT_RESOLUTION_ORDER: CanonicalSubjectKey[] = [
  'MOS', // Specific multi-word mechanics subjects MUST precede generic EM
  'FLUID',
  'EM',
  'THERMO',
  'MATH',
  'MATSCI',
  'HT',
  'TOM',
  'MD',
  'MFG',
  'IE',
  'MEFA',
];

const SHORT_NOTE_RE = /(?:short|formula|quick|revision|cheat|summary|handbook|capsule|digest)/i;
const PYQ_RE = /(?:\bpyq\b|previous\s+year|question\s+paper|answer\s+key|solved\s+paper)/i;

export function classifyNoteType(doc: {
  filename?: string | null;
  rel_path?: string | null;
  path?: string | null;
  material_type?: string | null;
}): LibraryNoteType {
  const mat = (doc.material_type || '').toLowerCase();
  const fn = (doc.filename || '').toLowerCase();
  const rp = `${doc.rel_path || ''} ${doc.path || ''}`.toLowerCase();
  const combined = `${fn} ${rp}`;

  if (mat === 'syllabus' || /\bsyllabus\b/i.test(fn)) return 'syllabus';
  if (mat === 'lab_manual' || mat === 'lab' || mat === 'practical' || /\blab\s+manual\b/i.test(fn)) return 'lab';
  if (mat === 'question_paper' || mat === 'pyq' || PYQ_RE.test(fn)) return 'pyq';
  if (mat === 'short_notes' || SHORT_NOTE_RE.test(combined)) return 'short';
  return 'detailed';
}

export interface ParsedLibraryQueryIntent {
  rawQuery: string;
  positiveQuery: string;
  subjectKey: CanonicalSubjectKey | null;
  excludedSubjects: CanonicalSubjectKey[];
  preferredNoteType: 'detailed' | 'short' | 'pyq' | null;
  excludedNoteTypes: LibraryNoteType[];
  semesterNumber: number | null;
  unitNumber: number | null;
}

const NEGATIVE_SUBJECT_PHRASES: Array<{ regex: RegExp; key: CanonicalSubjectKey }> = [
  {
    regex: /\b(?:not|no|without|exclude|excluding|except|avoid|don'?t\s+(?:want|give(?:\s+me)?)|you\s+gave(?:\s+me)?|wrongly\s+gave)\s+(?:the\s+)?(?:mechanics\s+of\s+solids|strength\s+of\s+materials?|\bmos\b|\bsom\b)\b/gi,
    key: 'MOS',
  },
  {
    regex: /\b(?:not|no|without|exclude|excluding|except|avoid|don'?t\s+(?:want|give(?:\s+me)?)|you\s+gave(?:\s+me)?|wrongly\s+gave)\s+(?:the\s+)?(?:engineering\s+mechanics|applied\s+mechanics|mechanics\b(?!\s+of\s+(?:solids|materials)))/gi,
    key: 'EM',
  },
  {
    regex: /\b(?:not|no|without|exclude|excluding|except|avoid|don'?t\s+(?:want|give(?:\s+me)?)|you\s+gave(?:\s+me)?)\s+(?:the\s+)?(?:engineering\s+)?thermo(?:dynamics)?\b/gi,
    key: 'THERMO',
  },
  {
    regex: /\b(?:not|no|without|exclude|excluding|except|avoid|don'?t\s+(?:want|give(?:\s+me)?)|you\s+gave(?:\s+me)?)\s+(?:the\s+)?(?:engineering\s+)?(?:mathematics|maths?)\b/gi,
    key: 'MATH',
  },
  {
    regex: /\b(?:not|no|without|exclude|excluding|except|avoid|don'?t\s+(?:want|give(?:\s+me)?)|you\s+gave(?:\s+me)?)\s+(?:the\s+)?(?:material\s+science|metallurgy)\b/gi,
    key: 'MATSCI',
  },
  {
    regex: /\b(?:not|no|without|exclude|excluding|except|avoid|don'?t\s+(?:want|give(?:\s+me)?)|you\s+gave(?:\s+me)?)\s+(?:the\s+)?(?:fluid\s+mechanics|hydraulics)\b/gi,
    key: 'FLUID',
  },
  {
    regex: /\b(?:not|no|without|exclude|excluding|except|avoid|don'?t\s+(?:want|give(?:\s+me)?)|you\s+gave(?:\s+me)?)\s+(?:the\s+)?heat\s+(?:and\s+mass\s+)?transfer\b/gi,
    key: 'HT',
  },
  {
    regex: /\b(?:not|no|without|exclude|excluding|except|avoid|don'?t\s+(?:want|give(?:\s+me)?)|you\s+gave(?:\s+me)?)\s+(?:the\s+)?(?:theory\s+of\s+machines?|\btom\b)\b/gi,
    key: 'TOM',
  },
  {
    regex: /\b(?:not|no|without|exclude|excluding|except|avoid|don'?t\s+(?:want|give(?:\s+me)?)|you\s+gave(?:\s+me)?)\s+(?:the\s+)?machine\s+design\b/gi,
    key: 'MD',
  },
  {
    regex: /\b(?:not|no|without|exclude|excluding|except|avoid|don'?t\s+(?:want|give(?:\s+me)?)|you\s+gave(?:\s+me)?)\s+(?:the\s+)?(?:manufacturing|production)\b/gi,
    key: 'MFG',
  },
];

const NEGATIVE_SHORT_RE = /\b(?:not|no|without|exclude|excluding|except|avoid|don'?t\s+(?:want|give(?:\s+me)?))\s+(?:the\s+)?(?:short(?:\s+notes?)?|formula(?:\s+(?:sheet|sheets|notes))?|cheat\s+sheets?|quick(?:\s+revision)?|summary)\b/gi;
const NEGATIVE_PYQ_RE = /\b(?:not|no|without|exclude|excluding|except|avoid|don'?t\s+(?:want|give(?:\s+me)?))\s+(?:the\s+)?(?:pyqs?|previous\s+year(?:\s+papers?)?|question\s+papers?)\b/gi;
const NEGATIVE_DETAILED_RE = /\b(?:not|no|without|exclude|excluding|except|avoid)\s+(?:the\s+)?(?:detailed|full|handwritten)\s*(?:notes?)?\b/gi;

export function parseLibraryQueryIntent(rawQuery: string): ParsedLibraryQueryIntent {
  let working = String(rawQuery ?? '').trim();
  const excludedSubjects = new Set<CanonicalSubjectKey>();
  const excludedNoteTypes = new Set<LibraryNoteType>();

  // 1. Parse and strip explicit subject negations BEFORE positive alias matching
  for (const { regex, key } of NEGATIVE_SUBJECT_PHRASES) {
    regex.lastIndex = 0;
    if (regex.test(working)) {
      excludedSubjects.add(key);
      regex.lastIndex = 0;
      working = working.replace(regex, ' ');
    }
  }

  // 2. Parse and strip explicit note-type negations BEFORE positive checks
  NEGATIVE_SHORT_RE.lastIndex = 0;
  if (NEGATIVE_SHORT_RE.test(working)) {
    excludedNoteTypes.add('short');
    NEGATIVE_SHORT_RE.lastIndex = 0;
    working = working.replace(NEGATIVE_SHORT_RE, ' ');
  }

  NEGATIVE_PYQ_RE.lastIndex = 0;
  if (NEGATIVE_PYQ_RE.test(working)) {
    excludedNoteTypes.add('pyq');
    NEGATIVE_PYQ_RE.lastIndex = 0;
    working = working.replace(NEGATIVE_PYQ_RE, ' ');
  }

  NEGATIVE_DETAILED_RE.lastIndex = 0;
  if (NEGATIVE_DETAILED_RE.test(working)) {
    excludedNoteTypes.add('detailed');
    NEGATIVE_DETAILED_RE.lastIndex = 0;
    working = working.replace(NEGATIVE_DETAILED_RE, ' ');
  }

  const positiveQuery = working.replace(/\s+/g, ' ').trim();

  // 3. Detect preferred note type on remaining positive clauses
  let preferredNoteType: 'detailed' | 'short' | 'pyq' | null = null;
  if (/\b(?:detailed|full|complete|comprehensive|handwritten|in-depth|textbook)\b/i.test(positiveQuery)) {
    preferredNoteType = 'detailed';
    // Asking for detailed notes strictly filters out short notes
    excludedNoteTypes.add('short');
  } else if (!excludedNoteTypes.has('short') && /\b(?:short|formula|quick|cheat|revision|summary)\b/i.test(positiveQuery)) {
    preferredNoteType = 'short';
  } else if (!excludedNoteTypes.has('pyq') && /\b(?:pyq|previous\s+year|question\s+paper|past\s+paper)\b/i.test(positiveQuery)) {
    preferredNoteType = 'pyq';
  }

  // 4. Resolve positive subject strictly using ordered aliases (MOS before EM!)
  let subjectKey: CanonicalSubjectKey | null = null;
  for (const key of SUBJECT_RESOLUTION_ORDER) {
    if (excludedSubjects.has(key)) continue;
    const def = SUBJECT_ALIAS_MAP[key];
    if (def.positivePatterns.some(re => re.test(positiveQuery))) {
      subjectKey = key;
      break;
    }
  }

  const semMatch = positiveQuery.match(/\bsem(?:ester)?\s*#?([1-8])\b/i);
  const semesterNumber = semMatch ? parseInt(semMatch[1], 10) : null;

  const unitMatch = positiveQuery.match(/\bunit\s*#?([1-5])\b/i) || positiveQuery.match(/\bu([1-5])\b/i);
  const unitNumber = unitMatch ? parseInt(unitMatch[1], 10) : null;

  return {
    rawQuery,
    positiveQuery,
    subjectKey,
    excludedSubjects: Array.from(excludedSubjects),
    preferredNoteType,
    excludedNoteTypes: Array.from(excludedNoteTypes),
    semesterNumber,
    unitNumber,
  };
}

export function docMatchesSubjectKey(
  doc: {
    filename?: string | null;
    rel_path?: string | null;
    path?: string | null;
    subject_code?: string | null;
    subject_name?: string | null;
  },
  key: CanonicalSubjectKey,
): boolean {
  const def = SUBJECT_ALIAS_MAP[key];
  const code = (doc.subject_code || '').toUpperCase();
  const sName = (doc.subject_name || '').toLowerCase();
  const blob = `${doc.filename || ''} ${doc.rel_path || ''} ${doc.path || ''}`;

  // Technical Communication is never eligible
  if (code === '3ME1-02' || code === '4ME1-02' || /technical\s+communication/i.test(`${sName} ${blob}`)) {
    return false;
  }

  if (def.docExcludeCodes?.some(ex => code === ex.toUpperCase())) return false;
  if (def.docExcludePatterns?.some(re => re.test(`${sName} ${blob}`))) return false;

  if (def.codes.some(c => c.toUpperCase() === code)) return true;
  if (def.dbNamePatterns.some(pat => {
    const clean = pat.replace(/%/g, '').toLowerCase();
    return clean.length > 0 && sName.includes(clean);
  })) {
    return true;
  }

  return def.docIncludePatterns.some(re => re.test(blob));
}

export function isDocExcludedBySubjects(
  doc: {
    filename?: string | null;
    rel_path?: string | null;
    path?: string | null;
    subject_code?: string | null;
    subject_name?: string | null;
  },
  excludedSubjects: CanonicalSubjectKey[],
): boolean {
  for (const key of excludedSubjects) {
    if (docMatchesSubjectKey(doc, key)) return true;
  }
  return false;
}

export interface GroundedDocumentMatch {
  id: number;
  filename: string;
  rel_path: string | null;
  note_type: LibraryNoteType;
  page_count: number;
  subject_id: number | null;
  subject_code: string | null;
  subject_name: string | null;
  has_text_layer: boolean;
  indexed_pages: number;
  verified_pages: Array<{ page: number; snippet: string }>;
  recommended_page: number;
  clickable_link: string;
  is_locked: boolean;
}

export interface GroundedLibrarySearchResult {
  intent: ParsedLibraryQueryIntent;
  subject: { id: number; code: string; name: string; semester: number } | null;
  unit: { id: number; number: number; title: string } | null;
  topics: Array<{ id: number; title: string }>;
  documents: GroundedDocumentMatch[];
  alternativeDocuments: GroundedDocumentMatch[];
  missingDetailedMessage: string | null;
}

function dbAll<T = any>(db: DatabaseSync, sql: string, ...params: unknown[]): T[] {
  return db.prepare(sql).all(...(params as any[])) as T[];
}

function dbGet<T = any>(db: DatabaseSync, sql: string, ...params: unknown[]): T | undefined {
  return db.prepare(sql).get(...(params as any[])) as T | undefined;
}

export function findVerifiedPagesForDocument(
  db: DatabaseSync,
  doc: { id: number; filename: string; page_count?: number | null; material_type?: string | null },
  searchTerms: string[],
  limit = 5,
  checkLock: DocLockChecker = defaultLockChecker,
): { indexedPages: number; verifiedPages: Array<{ page: number; snippet: string }> } {
  const countRow = dbGet<{ c: number }>(db, 'SELECT COUNT(*) AS c FROM document_pages WHERE document_id = ?', doc.id);
  const indexedPages = Number(countRow?.c ?? 0);
  const maxPage = doc.page_count && doc.page_count > 0 ? doc.page_count : 99999;

  if (indexedPages === 0 || searchTerms.length === 0) {
    return { indexedPages, verifiedPages: [] };
  }

  const safeTerms = searchTerms
    .map(t => t.toLowerCase().replace(/[^a-z0-9_]/g, '').trim())
    .filter(t => t.length > 2)
    .slice(0, 8);

  if (safeTerms.length === 0) {
    return { indexedPages, verifiedPages: [] };
  }

  const lock = checkLock(doc);
  try {
    const fq = safeTerms.map(t => `"${t}"*`).join(' OR ');
    const rows = dbAll<{ page: number; snip: string }>(
      db,
      `SELECT f.page, snippet(fts_pages, 0, '[', ']', '…', 14) AS snip
       FROM fts_pages f
       WHERE f.document_id = ?
         AND f.page >= 1
         AND f.page <= ?
         AND fts_pages MATCH ?
       ORDER BY rank, f.page ASC
       LIMIT ?`,
      doc.id,
      maxPage,
      fq,
      limit,
    );

    const deduped: Array<{ page: number; snippet: string }> = [];
    const seen = new Set<number>();
    for (const r of rows) {
      if (seen.has(r.page)) continue;
      seen.add(r.page);
      deduped.push({
        page: r.page,
        snippet: lock.isLocked ? '[Content locked — Lifetime Notes Pass required]' : (r.snip || '').trim(),
      });
    }
    return { indexedPages, verifiedPages: deduped };
  } catch {
    return { indexedPages, verifiedPages: [] };
  }
}

export function resolveSubjectRow(
  db: DatabaseSync,
  key: CanonicalSubjectKey | null,
  semesterNumber: number | null,
): { id: number; code: string; name: string; semester: number } | null {
  if (!key) return null;
  const def = SUBJECT_ALIAS_MAP[key];

  for (const pat of def.dbNamePatterns) {
    if (semesterNumber) {
      const exactSem = dbGet<{ id: number; code: string; name: string; semester: number }>(
        db,
        `SELECT id, code, name, semester FROM subjects
         WHERE LOWER(name) LIKE LOWER(?) AND semester = ?
           AND (code IS NULL OR code NOT IN ('3ME1-02', '4ME1-02'))
           AND name NOT LIKE '%Technical Communication%'
         ORDER BY id LIMIT 1`,
        pat,
        semesterNumber,
      );
      if (exactSem) return exactSem;
    }

    const row = dbGet<{ id: number; code: string; name: string; semester: number }>(
      db,
      `SELECT id, code, name, semester FROM subjects
       WHERE LOWER(name) LIKE LOWER(?)
         AND (code IS NULL OR code NOT IN ('3ME1-02', '4ME1-02'))
         AND name NOT LIKE '%Technical Communication%'
       ORDER BY COALESCE(semester, 99), id LIMIT 1`,
      pat,
    );
    if (row) return row;
  }

  for (const code of def.codes) {
    const row = dbGet<{ id: number; code: string; name: string; semester: number }>(
      db,
      `SELECT id, code, name, semester FROM subjects WHERE UPPER(code) = UPPER(?) LIMIT 1`,
      code,
    );
    if (row) return row;
  }

  return null;
}

export function searchGroundedLibraryDocuments(
  db: DatabaseSync,
  rawQuery: string,
  overrideIntent?: Partial<ParsedLibraryQueryIntent>,
  checkLock: DocLockChecker = defaultLockChecker,
): GroundedLibrarySearchResult {
  const baseIntent = parseLibraryQueryIntent(rawQuery);
  const intent: ParsedLibraryQueryIntent = {
    ...baseIntent,
    ...overrideIntent,
    excludedSubjects: overrideIntent?.excludedSubjects ?? baseIntent.excludedSubjects,
    excludedNoteTypes: overrideIntent?.excludedNoteTypes ?? baseIntent.excludedNoteTypes,
  };

  const subject = resolveSubjectRow(db, intent.subjectKey, intent.semesterNumber);
  const targetUnitNo = intent.unitNumber ?? (subject ? 1 : null);

  const unit = subject && targetUnitNo
    ? dbGet<{ id: number; number: number; title: string }>(
        db,
        'SELECT id, number, title FROM units WHERE subject_id = ? AND number = ? LIMIT 1',
        subject.id,
        targetUnitNo,
      ) ?? null
    : null;

  const topics = unit
    ? dbAll<{ id: number; title: string }>(db, 'SELECT id, title FROM topics WHERE unit_id = ? ORDER BY id', unit.id)
    : [];

  // Pull all non-excluded documents from SQLite cleanly and filter deterministically in TS
  const allDocs = dbAll<any>(
    db,
    `SELECT d.id, d.filename, d.rel_path, d.path, d.page_count, d.has_text_layer,
            d.material_type, d.subject_id,
            COALESCE(d.subject_code, s.code) AS subject_code,
            s.name AS subject_name
     FROM documents d
     LEFT JOIN subjects s ON s.id = d.subject_id
     WHERE (COALESCE(d.subject_code, s.code) IS NULL OR COALESCE(d.subject_code, s.code) NOT IN ('3ME1-02', '4ME1-02'))
       AND (s.name IS NULL OR s.name NOT LIKE '%Technical Communication%')
       AND d.filename NOT LIKE '%Technical Communication%'
     ORDER BY d.id ASC`,
  );

  // Build search keywords from positive query + unit title + syllabus topics for FTS5 page lookup
  const topicWords = [
    ...(unit ? unit.title.split(/\s+/) : []),
    ...topics.flatMap(t => t.title.split(/\s+/)),
    ...(intent.subjectKey ? SUBJECT_ALIAS_MAP[intent.subjectKey].defaultUnit1Terms : []),
    ...intent.positiveQuery.split(/\s+/),
  ]
    .map(w => w.replace(/[^a-zA-Z0-9]/g, '').toLowerCase())
    .filter(w => w.length > 3 && !['unit', 'notes', 'detailed', 'short', 'give', 'want', 'what', 'which', 'from'].includes(w));

  const subjectCandidates = allDocs.filter(doc => {
    if (isDocExcludedBySubjects(doc, intent.excludedSubjects)) return false;
    if (intent.subjectKey) {
      return docMatchesSubjectKey(doc, intent.subjectKey);
    }
    return true;
  });

  const toMatch = (doc: any): GroundedDocumentMatch => {
    const noteType = classifyNoteType(doc);
    const { indexedPages, verifiedPages } = findVerifiedPagesForDocument(db, doc, topicWords, 5, checkLock);
    const pageCount = Number(doc.page_count || 0);
    const firstVerified = verifiedPages.length > 0 ? verifiedPages[0].page : 1;
    const boundedPage = pageCount > 0 ? Math.min(Math.max(1, firstVerified), pageCount) : Math.max(1, firstVerified);
    const lock = checkLock(doc);

    return {
      id: Number(doc.id),
      filename: String(doc.filename),
      rel_path: doc.rel_path ?? null,
      note_type: noteType,
      page_count: pageCount,
      subject_id: doc.subject_id ? Number(doc.subject_id) : null,
      subject_code: doc.subject_code ?? null,
      subject_name: doc.subject_name ?? null,
      has_text_layer: Boolean(doc.has_text_layer),
      indexed_pages: indexedPages,
      verified_pages: verifiedPages,
      recommended_page: boundedPage,
      clickable_link: `mechstudy://open-doc?id=${doc.id}&page=${boundedPage}`,
      is_locked: lock.isLocked,
    };
  };

  const mappedSubjectDocs = subjectCandidates.map(toMatch);

  // Filter strictly by preferred / excluded note_type
  const filtered = mappedSubjectDocs.filter(doc => {
    if (intent.excludedNoteTypes.includes(doc.note_type)) return false;
    if (intent.preferredNoteType === 'detailed') {
      return doc.note_type === 'detailed';
    }
    if (intent.preferredNoteType === 'short') {
      return doc.note_type === 'short';
    }
    if (intent.preferredNoteType === 'pyq') {
      return doc.note_type === 'pyq';
    }
    // General note queries exclude standalone syllabus/lab unless explicitly matched
    return doc.note_type !== 'syllabus';
  });

  // Order detailed > short > pyq > other, and higher page count / verified page hits first
  filtered.sort((a, b) => {
    const rank = (t: LibraryNoteType) =>
      t === 'detailed' ? 0 : t === 'short' ? 1 : t === 'pyq' ? 2 : 3;
    const diff = rank(a.note_type) - rank(b.note_type);
    if (diff !== 0) return diff;
    const hitDiff = b.verified_pages.length - a.verified_pages.length;
    if (hitDiff !== 0) return hitDiff;
    return b.page_count - a.page_count;
  });

  let alternativeDocuments: GroundedDocumentMatch[] = [];
  let missingDetailedMessage: string | null = null;

  if (intent.preferredNoteType === 'detailed' && filtered.length === 0) {
    const subjectLabel = subject?.name || (intent.subjectKey ? SUBJECT_ALIAS_MAP[intent.subjectKey].displayName : 'this subject');
    missingDetailedMessage = `No detailed PDF for ${subjectLabel} was found in your library.`;
    alternativeDocuments = mappedSubjectDocs.filter(d => d.note_type !== 'syllabus');
  }

  return {
    intent,
    subject,
    unit,
    topics,
    documents: filtered,
    alternativeDocuments,
    missingDetailedMessage,
  };
}
