import type { DocumentRow, LectureRow, TreeSubject, TreeUnit } from '../../../shared/types';

export type DetailedNotesDocCandidate = Pick<
  DocumentRow,
  'id' | 'filename' | 'path' | 'rel_path' | 'material_type' | 'collection' | 'available' | 'page_count' | 'unit_id' | 'chapter'
>;

export interface SubjectCardModel {
  subject: TreeSubject;
  unitCount: number;
  videoCount: number;
  watchedCount: number;
  inProgressCount: number;
  percent: number;
  lectures: LectureRow[];
}

export interface UnitCardModel {
  key: string;
  unitId: number | null;
  unitNumber: number | null;
  title: string;
  unit: TreeUnit | null;
  videoCount: number;
  watchedCount: number;
  inProgressCount: number;
  percent: number;
  coverageVerdict: UnitCoverageVerdict | null;
  previewTopics: string[];
  lectures: LectureRow[];
}

export interface UnitCoverageVerdict {
  status: 'sufficient' | 'additional_needed';
  label: 'Sufficient' | 'Additional Theory Needed';
  coveredCount: number;
  totalTopics: number;
  missingTopics: string[];
}

export interface LectureUnitGroup {
  key: string;
  subjectId: number | null;
  subjectName: string;
  unitId: number | null;
  unitNumber: number | null;
  unitTitle: string;
  headerLabel: string;
  watchedCount: number;
  items: LectureRow[];
  coverageVerdict: UnitCoverageVerdict | null;
}

export function formatLectureDuration(totalSec: number): string {
  const s = Math.max(0, Math.floor(totalSec || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
  }
  return `${m}:${String(sec).padStart(2, '0')}`;
}

/** Pick the highest-priority partially watched lecture (last_position_sec > 0, not yet watched). */
export function pickContinueWatchingLecture(lectures: LectureRow[]): LectureRow | null {
  const inProgress = lectures.filter(
    l => !l.is_watched && (l.last_position_sec || 0) > 0 && l.file_exists !== false,
  );
  if (inProgress.length === 0) return null;

  return [...inProgress].sort((a, b) => {
    const pctA = a.duration_sec > 0 ? a.last_position_sec / a.duration_sec : 0;
    const pctB = b.duration_sec > 0 ? b.last_position_sec / b.duration_sec : 0;
    if (pctB !== pctA) return pctB - pctA;
    return b.id - a.id;
  })[0];
}

/** Compute overall lecture completion stats for the current filtered or subject slice. */
export function computeLecturesProgress(lectures: LectureRow[]): {
  watchedCount: number;
  totalCount: number;
  percent: number;
} {
  const totalCount = lectures.length;
  if (totalCount === 0) {
    return { watchedCount: 0, totalCount: 0, percent: 0 };
  }
  const watchedCount = lectures.filter(l => Boolean(l.is_watched)).length;
  const percent = Math.round((watchedCount / totalCount) * 100);
  return { watchedCount, totalCount, percent };
}

function normalizeTerms(text: string): string[] {
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .split(' ')
    .filter(w => w.length >= 4);
}

/**
 * Compute an actionable unit syllabus coverage badge when at least one lecture in the unit
 * carries a `topic_summary` (or return `null` cleanly if no topic_summary metadata is present).
 */
export function computeUnitCoverageVerdict(
  unit: TreeUnit | undefined,
  unitLectures: LectureRow[],
): UnitCoverageVerdict | null {
  if (!unit || unit.topics.length === 0 || unitLectures.length === 0) {
    return null;
  }

  const summaries = unitLectures
    .map(l => (l.topic_summary || '').trim())
    .filter(Boolean);
  if (summaries.length === 0) {
    return null;
  }

  const haystack = unitLectures
    .map(l => `${l.title} ${l.chapter_name} ${l.topic_summary || ''}`.toLowerCase())
    .join(' ');

  const missingTopics: string[] = [];
  let coveredCount = 0;

  for (const topic of unit.topics) {
    const cleanTitle = topic.title.trim().toLowerCase();
    const keywords = normalizeTerms(topic.title);
    const fullMatch = cleanTitle.length >= 4 && haystack.includes(cleanTitle);
    const hitCount = keywords.filter(kw => haystack.includes(kw)).length;
    const isCovered =
      fullMatch ||
      (keywords.length > 0 && hitCount >= Math.max(1, Math.ceil(keywords.length * 0.5)));

    if (isCovered) {
      coveredCount++;
    } else {
      missingTopics.push(topic.title);
    }
  }

  const totalTopics = unit.topics.length;
  const sufficient = coveredCount >= Math.ceil(totalTopics * 0.8) || missingTopics.length === 0;
  return {
    status: sufficient ? 'sufficient' : 'additional_needed',
    label: sufficient ? 'Sufficient' : 'Additional Theory Needed',
    coveredCount,
    totalTopics,
    missingTopics,
  };
}

/** Group filtered lectures cleanly by Subject + Unit, stripping redundant labels from rows. */
export function groupLecturesByUnit(
  filteredLectures: LectureRow[],
  tree: TreeSubject[],
): LectureUnitGroup[] {
  const subjectById = new Map<number, TreeSubject>();
  for (const sub of tree) {
    subjectById.set(sub.id, sub);
  }

  const groups = new Map<string, LectureUnitGroup>();

  for (const item of filteredLectures) {
    const subjectName = item.subject_name || 'General Lectures';
    const unitNum = item.unit_number ?? null;
    const unitTitle = item.unit_title ? item.unit_title.trim() : 'General';
    const headerLabel = unitTitle && unitTitle !== 'General'
      ? (unitNum != null ? `Unit ${unitNum} · ${unitTitle}` : unitTitle)
      : 'General & Unassigned';

    const key = `${item.subject_id ?? subjectName}::${item.unit_id ?? unitNum ?? unitTitle}`;
    let grp = groups.get(key);
    if (!grp) {
      grp = {
        key,
        subjectId: item.subject_id ?? null,
        subjectName,
        unitId: item.unit_id ?? null,
        unitNumber: unitNum,
        unitTitle,
        headerLabel,
        watchedCount: 0,
        items: [],
        coverageVerdict: null,
      };
      groups.set(key, grp);
    }
    grp.items.push(item);
    if (item.is_watched) grp.watchedCount++;
  }

  const list = Array.from(groups.values());
  for (const grp of list) {
    const sub = grp.subjectId ? subjectById.get(grp.subjectId) : undefined;
    const treeUnit = sub && grp.unitId
      ? sub.units.find(u => u.id === grp.unitId)
      : sub && grp.unitNumber != null
        ? sub.units.find(u => u.number === grp.unitNumber)
        : undefined;
    grp.coverageVerdict = computeUnitCoverageVerdict(treeUnit, grp.items);
  }

  list.sort((a, b) => {
    if (a.subjectName !== b.subjectName) return a.subjectName.localeCompare(b.subjectName);
    const numA = a.unitNumber ?? 999;
    const numB = b.unitNumber ?? 999;
    if (numA !== numB) return numA - numB;
    return a.headerLabel.localeCompare(b.headerLabel);
  });

  for (const grp of list) {
    grp.items = sortUnitLecturesByLearningOrder(grp.items);
  }

  return list;
}

/** Deterministic learning-order sort inside a unit (`lesson_order ASC`, never download time or title). */
export function sortUnitLecturesByLearningOrder<T extends Pick<LectureRow, 'id' | 'lesson_order'>>(
  items: ReadonlyArray<T>,
): T[] {
  return [...items].sort((a, b) => {
    const ao = Number(a.lesson_order || 0);
    const bo = Number(b.lesson_order || 0);
    const rankA = ao > 0 ? ao : 999999;
    const rankB = bo > 0 ? bo : 999999;
    if (rankA !== rankB) return rankA - rankB;
    return Number(a.id) - Number(b.id);
  });
}

export function isTechnicalCommunicationSubject(
  code?: string | null,
  name?: string | null,
): boolean {
  const c = String(code ?? '').trim().toUpperCase();
  if (c === '3ME1-02' || c === '4ME1-02') return true;
  return /technical\s+communication/i.test(String(name ?? ''));
}

export function buildSubjectCards(
  treeSubjects: TreeSubject[],
  lectures: LectureRow[],
): SubjectCardModel[] {
  const filtered = treeSubjects.filter(
    (s) => !isTechnicalCommunicationSubject(s.code, s.name),
  );
  const bySubject = new Map<number, LectureRow[]>();
  for (const lec of lectures) {
    if (lec.subject_id == null) continue;
    const arr = bySubject.get(lec.subject_id) ?? [];
    arr.push(lec);
    bySubject.set(lec.subject_id, arr);
  }

  const models: SubjectCardModel[] = filtered.map((subject) => {
    const subjLectures = bySubject.get(subject.id) ?? [];
    const progress = computeLecturesProgress(subjLectures);
    const inProgressCount = subjLectures.filter(
      (l) => !l.is_watched && l.last_position_sec > 0,
    ).length;
    return {
      subject,
      unitCount: subject.units.length,
      videoCount: progress.totalCount,
      watchedCount: progress.watchedCount,
      inProgressCount,
      percent: progress.percent,
      lectures: subjLectures,
    };
  });

  return models
    .map((m, idx) => ({ m, idx }))
    .sort((a, b) => {
      const aHas = a.m.videoCount > 0 ? 1 : 0;
      const bHas = b.m.videoCount > 0 ? 1 : 0;
      if (aHas !== bHas) return bHas - aHas;
      const aPrac = a.m.subject.isPractical ? 1 : 0;
      const bPrac = b.m.subject.isPractical ? 1 : 0;
      if (aPrac !== bPrac) return aPrac - bPrac;
      return a.idx - b.idx;
    })
    .map((entry) => entry.m);
}

export function pickUnassignedSubjectLectures(
  treeSubjects: TreeSubject[],
  lectures: LectureRow[],
): LectureRow[] {
  const validIds = new Set(
    treeSubjects
      .filter((s) => !isTechnicalCommunicationSubject(s.code, s.name))
      .map((s) => s.id),
  );
  return lectures.filter((l) => l.subject_id == null || !validIds.has(l.subject_id));
}

export function buildUnitCardsForSubject(
  subject: TreeSubject,
  subjectLectures: LectureRow[],
): UnitCardModel[] {
  const sortedUnits = [...subject.units].sort((a, b) => a.number - b.number);
  const unitIds = new Set(sortedUnits.map((u) => u.id));
  const byUnit = new Map<number, LectureRow[]>();
  const unassigned: LectureRow[] = [];

  for (const lec of subjectLectures) {
    if (lec.unit_id != null && unitIds.has(lec.unit_id)) {
      const arr = byUnit.get(lec.unit_id) ?? [];
      arr.push(lec);
      byUnit.set(lec.unit_id, arr);
    } else {
      unassigned.push(lec);
    }
  }

  const cards: UnitCardModel[] = sortedUnits.map((unit) => {
    const unitLectures = sortUnitLecturesByLearningOrder(byUnit.get(unit.id) ?? []);
    const progress = computeLecturesProgress(unitLectures);
    const inProgressCount = unitLectures.filter(
      (l) => !l.is_watched && l.last_position_sec > 0,
    ).length;
    return {
      key: `unit-${unit.id}`,
      unitId: unit.id,
      unitNumber: unit.number,
      title: unit.title,
      unit,
      videoCount: progress.totalCount,
      watchedCount: progress.watchedCount,
      inProgressCount,
      percent: progress.percent,
      coverageVerdict: computeUnitCoverageVerdict(unit, unitLectures),
      previewTopics: unit.topics.slice(0, 3).map((t) => t.title),
      lectures: unitLectures,
    };
  });

  if (unassigned.length > 0) {
    const sortedUnassigned = sortUnitLecturesByLearningOrder(unassigned);
    const progress = computeLecturesProgress(sortedUnassigned);
    const inProgressCount = sortedUnassigned.filter(
      (l) => !l.is_watched && l.last_position_sec > 0,
    ).length;
    cards.push({
      key: 'unassigned',
      unitId: null,
      unitNumber: null,
      title: 'General & Unassigned',
      unit: null,
      videoCount: progress.totalCount,
      watchedCount: progress.watchedCount,
      inProgressCount,
      percent: progress.percent,
      coverageVerdict: null,
      previewTopics: [],
      lectures: sortedUnassigned,
    });
  }

  return cards;
}

export function pickBestDetailedNotesDoc<T extends DetailedNotesDocCandidate>(
  docs: T[],
  unitId?: number | null,
  unitTitle?: string | null,
): T | null {
  if (!docs.length) return null;
  const availableDocs = docs.filter((d) => d.available !== 0);
  const pool = availableDocs.length > 0 ? availableDocs : docs;

  const isShortNotes = (d: T) =>
    d.material_type === 'short_notes' ||
    /\bshort\s*[-_]?\s*notes?\b/i.test(`${d.filename} ${d.rel_path ?? ''}`);

  const nonShort = pool.filter((d) => !isShortNotes(d));
  const candidates = nonShort.length > 0 ? nonShort : pool;

  const tokens = String(unitTitle ?? '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 4);

  const scoreDoc = (d: T): number => {
    let score = 0;
    const text = `${d.filename} ${d.rel_path ?? ''} ${d.chapter ?? ''}`.toLowerCase();
    const isPyqOrSyllabus =
      d.material_type === 'pyq' ||
      d.material_type === 'syllabus' ||
      /\b(pyq|previous\s*year|question\s*paper|syllabus)\b/i.test(text);
    if (!isPyqOrSyllabus) score += 100;
    if (d.material_type === 'notes' || d.material_type === 'handwritten_notes' || d.material_type === 'detailed_notes') {
      score += 40;
    }
    if (unitId != null && d.unit_id === unitId) score += 60;
    if (tokens.length > 0) {
      const hits = tokens.filter((t) => text.includes(t)).length;
      score += Math.min(35, hits * 10);
    }
    if (d.page_count && d.page_count > 10) score += Math.min(20, Math.floor(d.page_count / 10));
    return score;
  };

  return [...candidates].sort((a, b) => scoreDoc(b) - scoreDoc(a))[0] ?? null;
}
