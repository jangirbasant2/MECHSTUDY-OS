import { basename, extname } from 'node:path';

const SUBJECT_KEYWORD_RULES: Array<{
  codes: string[];
  patterns: RegExp[];
}> = [
  { codes: ['3ME2-01', '4ME2-01'], patterns: [/\b(math|maths|mathematics|laplace|fourier|pde|calculus)\b/i] },
  { codes: ['3ME4-06'], patterns: [/\b(mos|som|strength of materials|mechanics of solids|stress|strain|hooke|beam|bending|torsion|mohr)\b/i] },
  { codes: ['3ME4-04'], patterns: [/\b(thermo|thermodynamics|entropy|enthalpy|carnot|rankine|brayton)\b/i] },
  { codes: ['3ME3-04'], patterns: [/\b(engineering mechanics|statics|dynamics|truss|friction|moment of inertia)\b/i] },
  { codes: ['3ME4-05'], patterns: [/\b(material science|metallurgy|phase diagram|iron carbon|heat treatment|crystal)\b/i] },
  { codes: ['3ME1-01', '4ME1-01'], patterns: [/\b(mefa|economics|financial|accounting|depreciation|break even)\b/i] },
  { codes: ['4ME4-06'], patterns: [/\b(fluid mechanics|reynolds|bernoulli|navier|boundary layer|turbine|pump)\b/i] },
  { codes: ['4ME4-04'], patterns: [/\b(tom|theory of machines|kinematics|gear|cam|governor|flywheel|balancing)\b/i] },
  { codes: ['5ME4-02', '6ME4-01'], patterns: [/\b(heat transfer|conduction|convection|radiation|nusselt|lmtd|heat exchanger)\b/i] },
  { codes: ['5ME4-03'], patterns: [/\b(machine design|bearing|gear design|fatigue|soderberg|goodman|rivet|weld)\b/i] },
  { codes: ['5ME4-05'], patterns: [/\b(production|manufacturing|casting|welding|machining|taylor|merchant|metrology)\b/i] },
  { codes: ['6ME4-04'], patterns: [/\b(rac|refrigeration|air conditioning|psychrometry|cop|vapor compression)\b/i] },
];

export const IGNORED_TEMP_VIDEO_EXTENSIONS = new Set([
  '.crdownload',
  '.tmp',
  '.part',
  '.partial',
  '.download',
]);

export const WATCHABLE_VIDEO_EXTENSIONS = new Set(['.mp4']);

export interface QueueCandidateItem {
  itemId: number;
  jobId: number;
  jobStatus: string;
  mode: 'RTU' | 'GATE';
  semester: number | null;
  subjectId: number | null;
  subjectName: string;
  unitId: number | null;
  unitNumber: number | null;
  unitTitle: string;
  sortOrder: number;
  itemStatus: string;
  videoTitle: string;
  topicTitles: string[];
  pyqReference: string | null;
}

export interface WatchableSubjectCandidate {
  id: number;
  name: string;
  code: string | null;
  semester: number | null;
  mode: 'RTU' | 'GATE';
  units: Array<{ id: number; number: number; title: string }>;
}

/** Validate that a candidate filename inside `Downloads\video` is a finished `.mp4` and not a Chrome temp file. */
export function isWatchableVideoFilename(filename: string): boolean {
  const clean = basename(String(filename || '').trim());
  if (!clean || clean.startsWith('~$') || clean.startsWith('.')) return false;
  const lower = clean.toLowerCase();
  if (lower.endsWith('.crdownload') || lower.endsWith('.tmp') || lower.endsWith('.part')) {
    return false;
  }
  const ext = extname(lower);
  if (IGNORED_TEMP_VIDEO_EXTENSIONS.has(ext)) return false;
  return WATCHABLE_VIDEO_EXTENSIONS.has(ext);
}

function tokenizeNormalized(text: string): string[] {
  const stop = new Set(['unit', 'chapter', 'lecture', 'video', 'overview', 'gate', 'rtu', 'notes', 'and', 'for', 'the', 'part', 'mp4']);
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .split(/\s+/)
    .filter(w => w.length > 2 && !stop.has(w));
}

/** Match a newly stabilized `.mp4` filename inside `Downloads\video` to a queued Video Factory item. */
export function matchVideoFileToQueueItem(
  filename: string,
  candidates: QueueCandidateItem[],
): QueueCandidateItem | null {
  if (!isWatchableVideoFilename(filename) || candidates.length === 0) return null;

  const stem = basename(filename, extname(filename)).toLowerCase();
  const fileTokens = new Set(tokenizeNormalized(stem));

  // 1. Exact stem / generated Unit1_01_<Topic> pattern match
  for (const c of candidates) {
    const unitPrefix = `unit${c.unitNumber ?? 1}_${String(c.sortOrder).padStart(2, '0')}`;
    const cleanTitle = c.videoTitle.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
    if (
      stem.startsWith(unitPrefix) ||
      (cleanTitle.length >= 5 && stem.includes(cleanTitle))
    ) {
      return c;
    }
  }

  // 2. Semantic token overlap across title / topic titles (excluding subjectName so shared subject words never steal wrong units)
  let bestOverlap: { item: QueueCandidateItem; score: number; coverage: number } | null = null;
  for (const c of candidates) {
    const targetWords = Array.from(new Set(tokenizeNormalized([c.videoTitle, ...c.topicTitles].join(' '))));
    if (targetWords.length === 0 || fileTokens.size === 0) continue;
    let hits = 0;
    for (const w of targetWords) {
      if (fileTokens.has(w)) hits++;
    }
    const coverage = hits / fileTokens.size;
    if (hits >= 2 && coverage >= 0.5) {
      const bonus = c.itemStatus === 'ready_to_download' ? 0.6 : c.itemStatus === 'generating' ? 0.4 : 0;
      const weighted = hits + bonus;
      if (!bestOverlap || weighted > bestOverlap.score) {
        bestOverlap = { item: c, score: weighted, coverage };
      }
    }
  }
  if (bestOverlap) {
    return bestOverlap.item;
  }

  // 3. Fallback: ONLY when a job is actively generating AND a generic NotebookLM filename (`Video_Overview.mp4`) arrives
  const activeGenerating = candidates.find(
    c => c.jobStatus === 'running' && (c.itemStatus === 'generating' || c.itemStatus === 'ready_to_download'),
  );
  if (activeGenerating && (fileTokens.size === 0 || stem.includes('video_overview'))) {
    return activeGenerating;
  }

  return null;
}

/** Auto-match a manually downloaded `.mp4` (when no queue item matches) to its Subject & Unit cleanly. */
export function matchVideoFileToSubjectAndUnit(
  filename: string,
  relSubdir: string,
  subjects: WatchableSubjectCandidate[],
  preferredMode: 'RTU' | 'GATE' = 'RTU',
): { subject: WatchableSubjectCandidate | null; unitId: number | null; unitNumber: number | null } {
  const cleanSubjects = subjects.filter(
    s =>
      s.code !== '3ME1-02' &&
      s.code !== '4ME1-02' &&
      !/technical\s+communication/i.test(s.name),
  );
  const hay = `${relSubdir} ${basename(filename, extname(filename))}`;
  const hayLower = hay.toLowerCase();
  const hayTokens = new Set(tokenizeNormalized(hay));

  let matchedSubject: WatchableSubjectCandidate | null = null;
  let bestScore = 0;

  for (const sub of cleanSubjects) {
    let score = 0;
    if (sub.code && hayLower.includes(sub.code.toLowerCase())) score += 8;
    if (hayLower.includes(sub.name.toLowerCase())) score += 6;

    for (const rule of SUBJECT_KEYWORD_RULES) {
      const subjectIsRule =
        (sub.code && rule.codes.some(c => c.toLowerCase() === sub.code?.toLowerCase())) ||
        rule.patterns.some(re => re.test(sub.name));
      if (subjectIsRule && rule.patterns.some(re => re.test(hay))) {
        score += 5;
      }
    }

    for (const t of tokenizeNormalized(sub.name)) {
      if (hayTokens.has(t)) score += 1.5;
    }

    if (score > 0 && sub.mode === preferredMode) score += 0.25;

    if (score > bestScore) {
      bestScore = score;
      matchedSubject = sub;
    }
  }

  if (bestScore < 1.5) matchedSubject = null;

  let unitId: number | null = null;
  let unitNumber: number | null = null;
  const unitMatch = hay.match(/(?:unit|u|ch|chapter)[\s_-]*(\d+)/i);
  if (unitMatch) {
    const parsedNum = Number(unitMatch[1]);
    if (Number.isInteger(parsedNum) && parsedNum > 0) {
      unitNumber = parsedNum;
      if (matchedSubject) {
        const foundUnit = matchedSubject.units.find(u => u.number === parsedNum);
        if (foundUnit) unitId = foundUnit.id;
      }
    }
  }

  return { subject: matchedSubject, unitId, unitNumber };
}
