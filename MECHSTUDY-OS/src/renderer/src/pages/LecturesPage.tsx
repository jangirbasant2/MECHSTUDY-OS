import React from 'react';
import {
  AlertTriangle, ArrowDown, ArrowLeft, ArrowRight, ArrowUp, Bell, BellOff, BookOpen, CheckCircle2,
  ChevronRight, Circle, Clock, FolderOpen, FolderPlus, Layers, LayoutGrid, List,
  Maximize2, MessageSquare, Minimize2, Pause, Play, PlayCircle, Plus, Presentation, RefreshCw,
  RotateCcw, RotateCw, Search, Sparkles, Trash2, Volume2, VolumeX,
} from 'lucide-react';
import { api } from '../lib/api';
import {
  buildSubjectCards,
  buildUnitCardsForSubject,
  computeLecturesProgress,
  formatLectureDuration as formatDuration,
  pickBestDetailedNotesDoc,
  pickContinueWatchingLecture,
  pickUnassignedSubjectLectures,
  sortUnitLecturesByLearningOrder,
  type UnitCardModel,
  type UnitCoverageVerdict,
} from '../lib/lecturesUiHelpers';
import { useApp } from '../store';
import { EmptyState, Loading, Modal, Spinner } from '../components/ui';
import { VideoFactoryDrawer } from '../components/VideoFactoryDrawer';
import type {
  LectureRow,
  LectureVideoAnalysisProgress,
  LectureVideoAnalysisResult,
  TreeSubject,
} from '../../../shared/types';

const SPEED_OPTIONS = [0.75, 1, 1.25, 1.5, 1.75, 2];

export function LecturesPage() {
  const activeExamMode = useApp(s => s.activeExamMode);
  const toast = useApp(s => s.toast);
  const setLecturePlaying = useApp(s => s.setLecturePlaying);
  const isLecturePlaying = useApp(s => s.isLecturePlaying);
  const openDocument = useApp(s => s.openDocument);
  const openTopic = useApp(s => s.openTopic);
  const openAiWithPrompt = useApp(s => s.openAiWithPrompt);
  const openWhiteboardTutor = useApp(s => s.openWhiteboardTutor);

  const trackMode: 'RTU' | 'GATE' = activeExamMode === 'GATE' ? 'GATE' : 'RTU';

  const [lectures, setLectures] = React.useState<LectureRow[] | null>(null);
  const [tree, setTree] = React.useState<TreeSubject[]>([]);

  // 3-Level Drill-down State:
  // Level 1: selectedSubjectKey === null (Subjects Grid)
  // Level 2: selectedSubjectKey !== null && selectedUnitKey === null (Units Grid)
  // Level 3: selectedUnitKey !== null (Topic Videos List/Grid)
  const [semester, setSemester] = React.useState<number | 'all'>('all');
  const [selectedSubjectKey, setSelectedSubjectKey] = React.useState<number | '__unassigned__' | null>(null);
  const [selectedUnitKey, setSelectedUnitKey] = React.useState<string | null>(null);

  // Level 3 filters (preserved cleanly when navigating up/down)
  const [statusFilter, setStatusFilter] = React.useState<'all' | 'unwatched' | 'watched'>('all');
  const [searchQuery, setSearchQuery] = React.useState('');
  const [viewMode, setViewMode] = React.useState<'list' | 'grid'>('list');

  const [activeLectureId, setActiveLectureId] = React.useState<number | null>(null);
  const [addModalOpen, setAddModalOpen] = React.useState(false);
  const [videoFactoryOpen, setVideoFactoryOpen] = React.useState(false);
  const [syncingDownloads, setSyncingDownloads] = React.useState(false);

  const loadData = React.useCallback(async () => {
    try {
      const [rows, syllabus] = await Promise.all([
        api.lectures.list({ mode: trackMode }),
        api.syllabus.tree(trackMode),
      ]);
      const cleanTree = syllabus.filter(
        s => s.code !== '3ME1-02' && s.code !== '4ME1-02' && !/technical\s+communication/i.test(s.name),
      );
      setLectures(rows);
      setTree(cleanTree);
    } catch (err: any) {
      toast(err?.message || 'Failed to load lectures', 'error');
      setLectures([]);
    }
  }, [trackMode, toast]);

  React.useEffect(() => {
    setSemester('all');
    setSelectedSubjectKey(null);
    setSelectedUnitKey(null);
    setActiveLectureId(null);
    void loadData();
  }, [trackMode, loadData]);

  // Auto-refresh immediately when Downloads\video watcher or Video Factory imports a new .mp4
  React.useEffect(() => {
    return api.lectures.onUpdated(() => {
      void loadData();
    });
  }, [loadData]);

  // Safety guarantee: exiting LecturesPage ALWAYS restores notifications immediately
  React.useEffect(() => {
    return () => {
      setLecturePlaying(false);
      void api.lectures.setDnd(false);
    };
  }, [setLecturePlaying]);

  const handleOpenDownloadsVideoFolder = async () => {
    try {
      await api.videoFactory.openDownloadsFolder();
    } catch (err: any) {
      toast(err?.message || 'Could not open Downloads\\video folder', 'error');
    }
  };

  const handleSyncDownloadsNow = async () => {
    setSyncingDownloads(true);
    try {
      const res = await api.videoFactory.syncDownloadsFolder();
      if (res.importedCount > 0) {
        toast(`Synced & imported ${res.importedCount} new lecture video(s) from Downloads\\video.`, 'success');
        await loadData();
      } else {
        toast(`Scanned Downloads\\video (${res.scannedCount} .mp4 file(s)) — everything is already synced.`, 'info');
      }
    } catch (err: any) {
      toast(err?.message || 'Failed syncing Downloads\\video folder', 'error');
    } finally {
      setSyncingDownloads(false);
    }
  };

  const semestersAvailable = React.useMemo(() => {
    const sems = new Set<number>();
    for (const s of tree) {
      if (s.semester && s.semester > 0) sems.add(s.semester);
    }
    return Array.from(sems).sort((a, b) => a - b);
  }, [tree]);

  const filteredSubjects = React.useMemo(() => {
    if (trackMode === 'GATE' || semester === 'all') return tree;
    return tree.filter(s => s.semester === semester);
  }, [tree, trackMode, semester]);

  const semesterScopedLectures = React.useMemo(() => {
    if (!lectures) return [];
    if (trackMode !== 'RTU' || semester === 'all') return lectures;
    return lectures.filter(l => l.semester === semester);
  }, [lectures, trackMode, semester]);

  const subjectCards = React.useMemo(
    () => buildSubjectCards(filteredSubjects, semesterScopedLectures),
    [filteredSubjects, semesterScopedLectures],
  );

  const unassignedSubjectLectures = React.useMemo(
    () => (semester === 'all' || trackMode === 'GATE'
      ? pickUnassignedSubjectLectures(tree, semesterScopedLectures)
      : semesterScopedLectures.filter(l => l.subject_id == null)),
    [tree, semesterScopedLectures, semester, trackMode],
  );

  const selectedSubjectCard = React.useMemo(
    () => (typeof selectedSubjectKey === 'number'
      ? subjectCards.find(c => c.subject.id === selectedSubjectKey) ?? null
      : null),
    [subjectCards, selectedSubjectKey],
  );

  const unitCards = React.useMemo(() => {
    if (selectedSubjectKey === '__unassigned__') {
      const progress = computeLecturesProgress(unassignedSubjectLectures);
      const inProgressCount = unassignedSubjectLectures.filter(
        l => !l.is_watched && l.last_position_sec > 0,
      ).length;
      const fallbackCard: UnitCardModel = {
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
        lectures: unassignedSubjectLectures,
      };
      return [fallbackCard];
    }
    if (!selectedSubjectCard) return [];
    return buildUnitCardsForSubject(selectedSubjectCard.subject, selectedSubjectCard.lectures);
  }, [selectedSubjectKey, selectedSubjectCard, unassignedSubjectLectures]);

  const selectedUnitCard = React.useMemo(
    () => (selectedUnitKey ? unitCards.find(u => u.key === selectedUnitKey) ?? null : null),
    [unitCards, selectedUnitKey],
  );

  const level3FilteredLectures = React.useMemo(() => {
    if (!selectedUnitCard) return [];
    const ordered = sortUnitLecturesByLearningOrder(selectedUnitCard.lectures);
    const q = searchQuery.trim().toLowerCase();
    return ordered.filter(l => {
      if (statusFilter === 'watched' && !l.is_watched) return false;
      if (statusFilter === 'unwatched' && !!l.is_watched) return false;
      if (q) {
        const hay = `${l.title} ${l.chapter_name} ${l.topic_summary ?? ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [selectedUnitCard, statusFilter, searchQuery]);

  const continueWatchingLecture = React.useMemo(
    () => pickContinueWatchingLecture(semesterScopedLectures),
    [semesterScopedLectures],
  );

  const overallProgress = React.useMemo(
    () => computeLecturesProgress(semesterScopedLectures),
    [semesterScopedLectures],
  );

  const activeLecture = React.useMemo(
    () => (activeLectureId && lectures ? lectures.find(l => l.id === activeLectureId) ?? null : null),
    [activeLectureId, lectures],
  );

  const drillLevel: 1 | 2 | 3 = selectedUnitCard
    ? 3
    : selectedSubjectCard || selectedSubjectKey === '__unassigned__'
      ? 2
      : 1;

  const handleGoBack = () => {
    if (drillLevel === 3) {
      if (selectedSubjectKey === '__unassigned__') {
        setSelectedUnitKey(null);
        setSelectedSubjectKey(null);
      } else {
        setSelectedUnitKey(null);
      }
      return;
    }
    if (drillLevel === 2) {
      setSelectedUnitKey(null);
      setSelectedSubjectKey(null);
    }
  };

  const handleToggleWatched = async (lecture: LectureRow) => {
    try {
      const updated = await api.lectures.updateProgress(lecture.id, {
        isWatched: !lecture.is_watched,
      });
      if (updated) {
        setLectures(prev => (prev ? prev.map(l => (l.id === updated.id ? updated : l)) : prev));
      }
    } catch (err: any) {
      toast(err?.message || 'Could not update lecture status', 'error');
    }
  };

  const handleDeleteLecture = async (lecture: LectureRow) => {
    try {
      await api.lectures.delete(lecture.id);
      if (activeLectureId === lecture.id) {
        setActiveLectureId(null);
      }
      setLectures(prev => (prev ? prev.filter(l => l.id !== lecture.id) : prev));
      toast('Removed from Lectures library (your original video file was not touched).', 'info');
    } catch (err: any) {
      toast(err?.message || 'Could not remove lecture', 'error');
    }
  };

  const handleProgressSynced = React.useCallback((updated: LectureRow) => {
    setLectures(prev => (prev ? prev.map(l => (l.id === updated.id ? updated : l)) : prev));
  }, []);

  const handleReorderLecture = async (lectureId: number, direction: 'up' | 'down') => {
    try {
      const updatedUnitRows = await api.lectures.reorder(lectureId, direction);
      if (updatedUnitRows && updatedUnitRows.length > 0) {
        const byId = new Map(updatedUnitRows.map(r => [r.id, r]));
        setLectures(prev => (prev ? prev.map(l => byId.get(l.id) ?? l) : prev));
      } else {
        await loadData();
      }
    } catch (err: any) {
      toast(err?.message || 'Could not reorder lecture', 'error');
    }
  };

  const handleReadDetailedNotes = async (
    subject: TreeSubject,
    unitCard: UnitCardModel,
    verdict: UnitCoverageVerdict,
  ) => {
    try {
      const docs = await api.library.list({ subjectId: subject.id });
      const bestDoc = pickBestDetailedNotesDoc(docs, unitCard.unitId, unitCard.title);
      if (bestDoc) {
        openDocument(bestDoc.id, 1);
        return;
      }
      if (unitCard.unit && verdict.missingTopics.length > 0) {
        const missingName = verdict.missingTopics[0].toLowerCase();
        const matchingTopic = unitCard.unit.topics.find(t => t.title.toLowerCase() === missingName);
        if (matchingTopic) {
          openTopic(matchingTopic.id, trackMode);
          return;
        }
      }
      toast('No detailed PDF notes found for this subject yet — import PDFs in Study Library.', 'info');
    } catch (err: any) {
      toast(err?.message || 'Could not open matching notes', 'error');
    }
  };

  const handleAskAiTutor = (
    subject: TreeSubject,
    unitCard: UnitCardModel,
    verdict: UnitCoverageVerdict,
  ) => {
    const unitLabel = unitCard.unitNumber != null ? `Unit ${unitCard.unitNumber}: ${unitCard.title}` : unitCard.title;
    const topicsText = verdict.missingTopics.join(', ');
    openAiWithPrompt(
      `Teach the missing syllabus topics for ${subject.name} (${unitLabel}): ${topicsText}. Give a clear first-principles explanation with KaTeX derivations, a step-by-step worked numerical example, and key points from my detailed notes.`,
    );
  };

  const handleTeachOnWhiteboard = (
    subject: TreeSubject,
    unitCard: UnitCardModel,
    verdict: UnitCoverageVerdict,
  ) => {
    const missingTopic = verdict.missingTopics[0] || unitCard.title;
    openWhiteboardTutor({
      mode: trackMode,
      subjectId: subject.id,
      subjectName: subject.name,
      unitNumber: unitCard.unitNumber ?? null,
      topicTitle: missingTopic,
      autoStart: true,
    });
  };

  if (lectures === null) {
    return (
      <div className="flex h-full items-center justify-center">
        <Loading label="Loading lectures…" />
      </div>
    );
  }

  return (
    <div className="flex h-full flex-col overflow-hidden" style={{ background: 'var(--color-bg)' }}>
      {/* Clean Top Header Bar */}
      {!activeLecture && (
        <div className="shrink-0 border-b px-5 py-3.5" style={{ borderColor: 'var(--color-border)', background: 'var(--color-panel)' }}>
          <div className="mx-auto w-full max-w-7xl">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <h1 className="text-lg font-bold tracking-tight">Study Lectures</h1>
                  <span
                    className="rounded-full border px-2.5 py-0.5 text-[10.5px] font-semibold"
                    style={{
                      borderColor: 'color-mix(in srgb, var(--color-accent) 40%, transparent)',
                      background: 'color-mix(in srgb, var(--color-accent) 12%, transparent)',
                      color: 'var(--color-accent)',
                    }}
                  >
                    {trackMode} Track
                  </span>
                  {isLecturePlaying && (
                    <span className="inline-flex items-center gap-1.5 rounded-full border border-amber-500/40 bg-amber-500/15 px-2.5 py-0.5 text-[10.5px] font-semibold text-amber-300">
                      <BellOff size={11} /> Focus Mode Active
                    </span>
                  )}
                </div>
                <p className="mt-0.5 truncate text-xs" style={{ color: 'var(--color-muted)' }}>
                  Browse Subjects → Units → Topic Videos. Focus mode mutes desktop alerts automatically during playback.
                </p>
              </div>

              {/* Only two primary action buttons + clean icon utilities */}
              <div className="flex shrink-0 items-center gap-2">
                <div
                  className="flex items-center rounded-lg border p-0.5"
                  style={{ borderColor: 'var(--color-border)', background: 'var(--color-panel2)' }}
                  role="group"
                  aria-label="Folder utilities"
                >
                  <button
                    type="button"
                    className="btn btn-ghost btn-icon h-7 w-7"
                    onClick={() => void handleOpenDownloadsVideoFolder()}
                    title="Open Downloads\\video folder"
                    aria-label="Open Downloads\\video folder"
                    data-testid="open-downloads-video-btn"
                  >
                    <FolderOpen size={14} />
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost btn-icon h-7 w-7"
                    disabled={syncingDownloads}
                    onClick={() => void handleSyncDownloadsNow()}
                    title="Sync Downloads\\video folder now"
                    aria-label="Sync Downloads\\video folder now"
                    data-testid="sync-downloads-video-btn"
                  >
                    <RefreshCw size={14} className={syncingDownloads ? 'animate-spin' : ''} />
                  </button>
                </div>

                <button
                  type="button"
                  className="btn btn-sm gap-1.5"
                  style={{
                    background: 'color-mix(in srgb, #8b5cf6 16%, transparent)',
                    borderColor: 'color-mix(in srgb, #8b5cf6 42%, transparent)',
                    color: 'var(--color-text)',
                  }}
                  onClick={() => setVideoFactoryOpen(true)}
                  data-testid="video-factory-btn"
                >
                  <Sparkles size={14} className="text-purple-400" /> Generate Videos
                </button>

                <button
                  type="button"
                  className="btn btn-primary btn-sm gap-1.5"
                  onClick={() => setAddModalOpen(true)}
                  data-testid="add-lecture-btn"
                >
                  <Plus size={14} /> Add Lecture
                </button>
              </div>
            </div>

            {/* Interactive Breadcrumb / Level-1 Semester Strip */}
            {drillLevel === 1 ? (
              <div
                className="mt-3 flex flex-wrap items-center justify-between gap-2.5 border-t pt-2.5"
                style={{ borderColor: 'var(--color-border)' }}
                data-testid="lectures-level1-bar"
              >
                <div className="flex items-center gap-2 text-xs">
                  <span className="font-semibold text-[var(--color-text)]">
                    {trackMode === 'RTU'
                      ? (semester === 'all' ? 'All Semesters · Subjects' : `Semester ${semester} · Subjects`)
                      : 'GATE Mechanical · Subjects'}
                  </span>
                  <span style={{ color: 'var(--color-faint)' }}>•</span>
                  <span className="tabular-nums" style={{ color: 'var(--color-muted)' }}>
                    {subjectCards.length} Subjects · {overallProgress.watchedCount}/{overallProgress.totalCount} Videos Watched
                  </span>
                </div>

                {trackMode === 'RTU' && semestersAvailable.length > 0 && (
                  <div
                    className="flex flex-wrap items-center gap-1"
                    role="group"
                    aria-label="Select RTU semester"
                    data-testid="lectures-semester-pills"
                  >
                    <button
                      type="button"
                      onClick={() => {
                        setSemester('all');
                        setSelectedSubjectKey(null);
                        setSelectedUnitKey(null);
                      }}
                      className={`rounded-md border px-2 py-0.5 text-[11px] font-medium transition-colors ${
                        semester === 'all'
                          ? 'border-[var(--color-accent)] bg-[var(--color-accent)] text-white'
                          : 'border-[var(--color-border)] bg-[var(--color-panel2)] text-[var(--color-muted)] hover:text-[var(--color-text)]'
                      }`}
                    >
                      All
                    </button>
                    {semestersAvailable.map(sem => (
                      <button
                        key={sem}
                        type="button"
                        onClick={() => {
                          setSemester(sem);
                          setSelectedSubjectKey(null);
                          setSelectedUnitKey(null);
                        }}
                        className={`rounded-md border px-2 py-0.5 text-[11px] font-medium transition-colors ${
                          semester === sem
                            ? 'border-[var(--color-accent)] bg-[var(--color-accent)] text-white'
                            : 'border-[var(--color-border)] bg-[var(--color-panel2)] text-[var(--color-muted)] hover:text-[var(--color-text)]'
                        }`}
                        data-testid={`semester-pill-${sem}`}
                      >
                        Sem {sem}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            ) : (
              <nav
                className="mt-3 flex flex-wrap items-center gap-1.5 border-t pt-2.5 text-xs"
                style={{ borderColor: 'var(--color-border)' }}
                aria-label="Lectures navigation breadcrumb"
                data-testid="lectures-breadcrumb"
              >
                <button
                  type="button"
                  onClick={handleGoBack}
                  className="btn btn-ghost btn-sm h-7 gap-1 px-2 text-xs"
                  data-testid="lectures-back-btn"
                >
                  <ArrowLeft size={13} /> Back
                </button>

                <span style={{ color: 'var(--color-faint)' }}>|</span>

                <button
                  type="button"
                  onClick={() => {
                    setSelectedUnitKey(null);
                    setSelectedSubjectKey(null);
                  }}
                  className="rounded px-1.5 py-0.5 font-medium text-[var(--color-muted)] transition-colors hover:bg-[var(--color-hover)] hover:text-[var(--color-text)]"
                  data-testid="breadcrumb-all-subjects"
                >
                  All Subjects
                </button>

                <ChevronRight size={13} style={{ color: 'var(--color-faint)' }} />

                {selectedSubjectKey === '__unassigned__' ? (
                  <span className="font-semibold text-[var(--color-text)]">General & Unassigned</span>
                ) : selectedSubjectCard ? (
                  <>
                    {drillLevel === 2 ? (
                      <span className="font-semibold text-[var(--color-text)]">
                        {selectedSubjectCard.subject.code ? `${selectedSubjectCard.subject.code} · ` : ''}
                        {selectedSubjectCard.subject.name}
                      </span>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setSelectedUnitKey(null)}
                        className="rounded px-1.5 py-0.5 font-medium text-[var(--color-muted)] transition-colors hover:bg-[var(--color-hover)] hover:text-[var(--color-text)]"
                        data-testid="breadcrumb-subject"
                      >
                        {selectedSubjectCard.subject.name}
                      </button>
                    )}

                    {drillLevel === 3 && selectedUnitCard && (
                      <>
                        <ChevronRight size={13} style={{ color: 'var(--color-faint)' }} />
                        <span className="truncate font-semibold text-[var(--color-text)]">
                          {selectedUnitCard.unitNumber != null
                            ? `Unit ${selectedUnitCard.unitNumber} · ${selectedUnitCard.title}`
                            : selectedUnitCard.title}
                        </span>
                      </>
                    )}
                  </>
                ) : null}
              </nav>
            )}
          </div>
        </div>
      )}

      {/* Main Scrollable Stage */}
      <div className="min-h-0 flex-1 overflow-y-auto px-5 py-5">
        {activeLecture ? (
          <LecturePlayerView
            lecture={activeLecture}
            onBack={() => setActiveLectureId(null)}
            onToggleWatched={() => void handleToggleWatched(activeLecture)}
            onProgressSaved={handleProgressSynced}
          />
        ) : drillLevel === 1 ? (
          /* ================= LEVEL 1: SUBJECT-WISE GRID ================= */
          <div className="mx-auto w-full max-w-7xl space-y-5" data-testid="lectures-level-1">
            {continueWatchingLecture && (
              <div
                className="flex flex-col sm:flex-row sm:items-center gap-4 rounded-xl border p-3.5 transition-colors"
                style={{
                  borderColor: 'color-mix(in srgb, var(--color-accent) 35%, var(--color-border))',
                  background: 'linear-gradient(135deg, color-mix(in srgb, var(--color-accent) 10%, var(--color-panel)), var(--color-panel))',
                }}
                data-testid="continue-watching-strip"
              >
                <button
                  type="button"
                  onClick={() => setActiveLectureId(continueWatchingLecture.id)}
                  className="group relative flex h-24 w-full sm:w-44 shrink-0 items-center justify-center overflow-hidden rounded-lg border bg-slate-950/90"
                  style={{ borderColor: 'var(--color-border2)' }}
                  aria-label={`Resume ${continueWatchingLecture.title}`}
                >
                  <div className="flex items-end gap-1 opacity-30">
                    <span className="h-4 w-1 rounded-full bg-blue-400" />
                    <span className="h-7 w-1 rounded-full bg-blue-400" />
                    <span className="h-5 w-1 rounded-full bg-purple-400" />
                    <span className="h-8 w-1 rounded-full bg-blue-400" />
                    <span className="h-3 w-1 rounded-full bg-purple-400" />
                  </div>
                  <div className="absolute inset-0 flex items-center justify-center bg-black/25 transition-colors group-hover:bg-black/40">
                    <span
                      className="flex h-10 w-10 items-center justify-center rounded-full shadow-lg transition-transform group-hover:scale-105"
                      style={{ background: 'var(--color-accent)', color: '#fff' }}
                    >
                      <Play size={16} className="ml-0.5 fill-current" />
                    </span>
                  </div>
                  <span className="absolute bottom-1.5 right-1.5 rounded bg-black/75 px-1.5 py-0.5 font-mono text-[10px] text-white">
                    {formatDuration(continueWatchingLecture.last_position_sec)}
                    {continueWatchingLecture.duration_sec > 0 ? ` / ${formatDuration(continueWatchingLecture.duration_sec)}` : ''}
                  </span>
                </button>

                <div className="min-w-0 flex-1 space-y-1.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <span
                      className="rounded-full px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider"
                      style={{
                        background: 'color-mix(in srgb, var(--color-accent) 18%, transparent)',
                        color: 'var(--color-accent)',
                      }}
                    >
                      Continue Watching
                    </span>
                    {continueWatchingLecture.subject_name && (
                      <span className="text-[11px] font-medium" style={{ color: 'var(--color-muted)' }}>
                        {continueWatchingLecture.subject_name}
                        {continueWatchingLecture.unit_title ? ` · Unit ${continueWatchingLecture.unit_number ?? 1}` : ''}
                      </span>
                    )}
                  </div>
                  <div className="truncate text-sm font-bold text-[var(--color-text)]">
                    {continueWatchingLecture.title}
                  </div>
                  <div className="flex items-center gap-3">
                    <div className="h-1.5 flex-1 max-w-md overflow-hidden rounded-full bg-[var(--color-panel3)]">
                      <div
                        className="h-full rounded-full transition-all"
                        style={{
                          width: `${
                            continueWatchingLecture.duration_sec > 0
                              ? Math.min(100, Math.round((continueWatchingLecture.last_position_sec / continueWatchingLecture.duration_sec) * 100))
                              : 15
                          }%`,
                          background: 'var(--color-accent)',
                        }}
                      />
                    </div>
                    <span className="shrink-0 text-[11px] font-medium tabular-nums" style={{ color: 'var(--color-muted)' }}>
                      Resume {formatDuration(continueWatchingLecture.last_position_sec)}
                      {continueWatchingLecture.duration_sec > 0 ? ` / ${formatDuration(continueWatchingLecture.duration_sec)}` : ''}
                    </span>
                  </div>
                </div>

                <button
                  type="button"
                  onClick={() => setActiveLectureId(continueWatchingLecture.id)}
                  className="btn btn-primary btn-sm shrink-0 gap-1.5 self-start sm:self-center"
                  data-testid="continue-watching-resume-btn"
                >
                  <Play size={13} className="fill-current" /> Resume
                </button>
              </div>
            )}

            {subjectCards.length === 0 && unassignedSubjectLectures.length === 0 ? (
              <EmptyState
                icon={<PlayCircle size={28} />}
                title="No subjects or lectures yet"
                description={`Add local .mp4, .webm, .mkv, or .mov lecture videos for ${trackMode} or generate chapter videos using NotebookLM.`}
                action={(
                  <button type="button" className="btn btn-primary btn-sm gap-1.5" onClick={() => setAddModalOpen(true)}>
                    <Plus size={14} /> Add Lecture
                  </button>
                )}
              />
            ) : (
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3" data-testid="subjects-card-grid">
                {subjectCards.map(card => {
                  const hasVideos = card.videoCount > 0;
                  return (
                    <button
                      key={card.subject.id}
                      type="button"
                      onClick={() => {
                        setSelectedSubjectKey(card.subject.id);
                        setSelectedUnitKey(null);
                      }}
                      className="group flex flex-col justify-between rounded-xl border p-4 text-left transition-all duration-150 hover:-translate-y-0.5 hover:border-[var(--color-accent)] hover:shadow-md"
                      style={{
                        borderColor: hasVideos
                          ? 'color-mix(in srgb, var(--color-accent) 28%, var(--color-border))'
                          : 'var(--color-border)',
                        background: 'var(--color-panel)',
                      }}
                      data-testid={`subject-card-${card.subject.id}`}
                    >
                      <div className="space-y-2.5">
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex flex-wrap items-center gap-1.5">
                            {card.subject.code && (
                              <span
                                className="rounded-md border px-2 py-0.5 font-mono text-[11px] font-semibold"
                                style={{
                                  borderColor: 'color-mix(in srgb, var(--color-accent) 35%, transparent)',
                                  background: 'color-mix(in srgb, var(--color-accent) 12%, transparent)',
                                  color: 'var(--color-accent)',
                                }}
                              >
                                {card.subject.code}
                              </span>
                            )}
                            {trackMode === 'RTU' && semester === 'all' && card.subject.semester && (
                              <span className="rounded-md border border-[var(--color-border)] bg-[var(--color-panel2)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--color-muted)]">
                                Sem {card.subject.semester}
                              </span>
                            )}
                            {card.subject.isPractical && (
                              <span className="rounded-md border border-[var(--color-border)] bg-[var(--color-panel2)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--color-muted)]">
                                Lab
                              </span>
                            )}
                          </div>
                          <span className="inline-flex items-center gap-1 text-[11px] font-medium text-[var(--color-muted)] transition-colors group-hover:text-[var(--color-accent)]">
                            Explore Units <ArrowRight size={12} className="transition-transform group-hover:translate-x-0.5" />
                          </span>
                        </div>

                        <h2 className="line-clamp-2 text-[15px] font-bold leading-snug text-[var(--color-text)]">
                          {card.subject.name}
                        </h2>
                      </div>

                      <div className="mt-4 space-y-2">
                        <div className="flex items-center justify-between text-xs" style={{ color: 'var(--color-muted)' }}>
                          <span className="inline-flex items-center gap-1">
                            <Layers size={12} /> {card.unitCount} {card.unitCount === 1 ? 'Unit' : 'Units'} · {card.videoCount} {card.videoCount === 1 ? 'Video' : 'Videos'}
                          </span>
                          <span className="font-medium tabular-nums">
                            {hasVideos ? `${card.watchedCount}/${card.videoCount} watched · ${card.percent}%` : 'No videos yet'}
                          </span>
                        </div>
                        <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--color-panel3)]">
                          <div
                            className="h-full rounded-full transition-all duration-300"
                            style={{
                              width: `${card.percent}%`,
                              background: card.percent === 100 && hasVideos ? '#10b981' : 'var(--color-accent)',
                            }}
                          />
                        </div>
                      </div>
                    </button>
                  );
                })}

                {unassignedSubjectLectures.length > 0 && (() => {
                  const prog = computeLecturesProgress(unassignedSubjectLectures);
                  return (
                    <button
                      type="button"
                      onClick={() => {
                        setSelectedSubjectKey('__unassigned__');
                        setSelectedUnitKey('unassigned');
                      }}
                      className="group flex flex-col justify-between rounded-xl border p-4 text-left transition-all duration-150 hover:-translate-y-0.5 hover:border-[var(--color-accent)]"
                      style={{ borderColor: 'var(--color-border)', background: 'var(--color-panel)' }}
                      data-testid="subject-card-unassigned"
                    >
                      <div className="space-y-2.5">
                        <div className="flex items-center justify-between gap-2">
                          <span className="rounded-md border border-[var(--color-border)] bg-[var(--color-panel2)] px-2 py-0.5 text-[11px] font-semibold text-[var(--color-muted)]">
                            GENERAL
                          </span>
                          <span className="inline-flex items-center gap-1 text-[11px] font-medium text-[var(--color-muted)] group-hover:text-[var(--color-accent)]">
                            Open Videos <ArrowRight size={12} />
                          </span>
                        </div>
                        <h2 className="text-[15px] font-bold text-[var(--color-text)]">General & Unassigned</h2>
                      </div>
                      <div className="mt-4 space-y-2">
                        <div className="flex items-center justify-between text-xs" style={{ color: 'var(--color-muted)' }}>
                          <span>{prog.totalCount} {prog.totalCount === 1 ? 'Video' : 'Videos'}</span>
                          <span className="tabular-nums">{prog.watchedCount}/{prog.totalCount} watched · {prog.percent}%</span>
                        </div>
                        <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--color-panel3)]">
                          <div className="h-full rounded-full" style={{ width: `${prog.percent}%`, background: 'var(--color-accent)' }} />
                        </div>
                      </div>
                    </button>
                  );
                })()}
              </div>
            )}
          </div>
        ) : drillLevel === 2 && selectedSubjectCard ? (
          /* ================= LEVEL 2: UNIT-WISE GRID ================= */
          <div className="mx-auto w-full max-w-7xl space-y-5" data-testid="lectures-level-2">
            {/* Subject Summary Strip */}
            <div
              className="flex flex-wrap items-center justify-between gap-4 rounded-xl border p-4"
              style={{ borderColor: 'var(--color-border)', background: 'var(--color-panel)' }}
              data-testid="level2-subject-summary"
            >
              <div className="min-w-0 flex-1 space-y-1.5">
                <div className="flex flex-wrap items-center gap-2">
                  {selectedSubjectCard.subject.code && (
                    <span
                      className="rounded-md border px-2 py-0.5 font-mono text-[11px] font-semibold"
                      style={{
                        borderColor: 'color-mix(in srgb, var(--color-accent) 35%, transparent)',
                        background: 'color-mix(in srgb, var(--color-accent) 12%, transparent)',
                        color: 'var(--color-accent)',
                      }}
                    >
                      {selectedSubjectCard.subject.code}
                    </span>
                  )}
                  <h2 className="truncate text-base font-bold text-[var(--color-text)]">
                    {selectedSubjectCard.subject.name}
                  </h2>
                </div>
                <div className="flex flex-wrap items-center gap-3">
                  <div className="h-1.5 w-48 max-w-full overflow-hidden rounded-full bg-[var(--color-panel3)]">
                    <div
                      className="h-full rounded-full transition-all"
                      style={{
                        width: `${selectedSubjectCard.percent}%`,
                        background: selectedSubjectCard.percent === 100 && selectedSubjectCard.videoCount > 0 ? '#10b981' : 'var(--color-accent)',
                      }}
                    />
                  </div>
                  <span className="text-xs font-medium tabular-nums" style={{ color: 'var(--color-muted)' }}>
                    {selectedSubjectCard.watchedCount}/{selectedSubjectCard.videoCount} watched · {selectedSubjectCard.percent}% · {unitCards.length} Units
                  </span>
                </div>
              </div>

              <button
                type="button"
                className="btn btn-sm shrink-0 gap-1.5"
                style={{
                  background: 'color-mix(in srgb, #8b5cf6 16%, transparent)',
                  borderColor: 'color-mix(in srgb, #8b5cf6 42%, transparent)',
                  color: 'var(--color-text)',
                }}
                onClick={() => setVideoFactoryOpen(true)}
                data-testid="generate-subject-videos-btn"
              >
                <Sparkles size={13} className="text-purple-400" /> Generate Videos for this Subject
              </button>
            </div>

            {unitCards.length === 0 ? (
              <EmptyState
                icon={<Layers size={28} />}
                title="No units defined for this subject"
                description="Generate unit lecture videos or upload your own video files to get started."
                action={(
                  <button type="button" className="btn btn-primary btn-sm gap-1.5" onClick={() => setAddModalOpen(true)}>
                    <Plus size={14} /> Add Lecture
                  </button>
                )}
              />
            ) : (
              <div className="grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-3" data-testid="units-card-grid">
                {unitCards.map(u => {
                  const hasVideos = u.videoCount > 0;
                  return (
                    <button
                      key={u.key}
                      type="button"
                      onClick={() => setSelectedUnitKey(u.key)}
                      className="group flex flex-col justify-between rounded-xl border p-4 text-left transition-all duration-150 hover:-translate-y-0.5 hover:border-[var(--color-accent)] hover:shadow-md"
                      style={{ borderColor: 'var(--color-border)', background: 'var(--color-panel)' }}
                      data-testid={`unit-card-${u.key}`}
                    >
                      <div className="space-y-2.5">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span
                            className="rounded-md border px-2 py-0.5 text-[11px] font-bold"
                            style={{
                              borderColor: 'color-mix(in srgb, var(--color-accent) 35%, transparent)',
                              background: 'color-mix(in srgb, var(--color-accent) 12%, transparent)',
                              color: 'var(--color-accent)',
                            }}
                          >
                            {u.unitNumber != null ? `Unit ${u.unitNumber}` : 'General'}
                          </span>

                          {u.coverageVerdict && (
                            <span
                              className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[10.5px] font-semibold ${
                                u.coverageVerdict.status === 'sufficient'
                                  ? 'border-emerald-500/35 bg-emerald-500/12 text-emerald-300'
                                  : 'border-amber-500/35 bg-amber-500/12 text-amber-300'
                              }`}
                            >
                              {u.coverageVerdict.label}
                            </span>
                          )}
                        </div>

                        <h3 className="line-clamp-2 text-[15px] font-bold leading-snug text-[var(--color-text)]">
                          {u.title}
                        </h3>

                        {u.previewTopics.length > 0 ? (
                          <ul className="space-y-1 pt-0.5">
                            {u.previewTopics.map((topicTitle, idx) => (
                              <li
                                key={idx}
                                className="flex items-start gap-1.5 text-[11.5px]"
                                style={{ color: 'var(--color-muted)' }}
                              >
                                <span className="mt-1.5 h-1 w-1 shrink-0 rounded-full bg-[var(--color-accent)] opacity-75" />
                                <span className="line-clamp-1">{topicTitle}</span>
                              </li>
                            ))}
                          </ul>
                        ) : (
                          <p className="text-[11.5px]" style={{ color: 'var(--color-faint)' }}>
                            {hasVideos ? `${u.videoCount} video(s) ready to watch` : 'No syllabus topics listed'}
                          </p>
                        )}
                      </div>

                      <div className="mt-4 space-y-2 border-t pt-3" style={{ borderColor: 'var(--color-border)' }}>
                        <div className="flex items-center justify-between text-xs" style={{ color: 'var(--color-muted)' }}>
                          <span>{u.videoCount} {u.videoCount === 1 ? 'video' : 'videos'}</span>
                          <span className="inline-flex items-center gap-1.5 font-medium tabular-nums">
                            <span>{u.watchedCount}/{u.videoCount} watched</span>
                            <ArrowRight size={12} className="text-[var(--color-muted)] transition-transform group-hover:translate-x-0.5 group-hover:text-[var(--color-accent)]" />
                          </span>
                        </div>
                        <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--color-panel3)]">
                          <div
                            className="h-full rounded-full transition-all duration-300"
                            style={{
                              width: `${u.percent}%`,
                              background: u.percent === 100 && hasVideos ? '#10b981' : 'var(--color-accent)',
                            }}
                          />
                        </div>
                      </div>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        ) : selectedUnitCard ? (
          /* ================= LEVEL 3: TOPIC VIDEOS VIEW ================= */
          <div className="mx-auto w-full max-w-7xl space-y-4" data-testid="lectures-level-3">
            {/* Unit Header & Controls */}
            <div
              className="rounded-xl border p-4 space-y-3"
              style={{ borderColor: 'var(--color-border)', background: 'var(--color-panel)' }}
            >
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="text-base font-bold text-[var(--color-text)]">
                      {selectedUnitCard.unitNumber != null
                        ? `Unit ${selectedUnitCard.unitNumber} · ${selectedUnitCard.title}`
                        : selectedUnitCard.title}
                    </h2>
                    {selectedUnitCard.coverageVerdict && (
                      <span
                        className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[10.5px] font-semibold ${
                          selectedUnitCard.coverageVerdict.status === 'sufficient'
                            ? 'border-emerald-500/35 bg-emerald-500/12 text-emerald-300'
                            : 'border-amber-500/35 bg-amber-500/12 text-amber-300'
                        }`}
                      >
                        {selectedUnitCard.coverageVerdict.label}
                      </span>
                    )}
                  </div>
                  <p className="text-xs" style={{ color: 'var(--color-muted)' }}>
                    {selectedUnitCard.watchedCount} / {selectedUnitCard.videoCount} topic videos watched · {selectedUnitCard.percent}%
                  </p>
                </div>

                <div className="h-1.5 w-48 max-w-full overflow-hidden rounded-full bg-[var(--color-panel3)]">
                  <div
                    className="h-full rounded-full transition-all duration-300"
                    style={{
                      width: `${selectedUnitCard.percent}%`,
                      background: selectedUnitCard.percent === 100 && selectedUnitCard.videoCount > 0 ? '#10b981' : 'var(--color-accent)',
                    }}
                  />
                </div>
              </div>

              {/* Controls: Search + Status Pills + List/Grid Toggle */}
              <div className="flex flex-wrap items-center gap-2 border-t pt-3" style={{ borderColor: 'var(--color-border)' }}>
                <div className="relative min-w-[180px] flex-1">
                  <Search size={13} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-[var(--color-faint)]" />
                  <input
                    type="text"
                    className="input w-full pl-8 py-1.5 text-xs"
                    placeholder="Search topic video…"
                    value={searchQuery}
                    onChange={e => setSearchQuery(e.target.value)}
                    aria-label="Search topic video"
                    data-testid="level3-search-input"
                  />
                </div>

                <div
                  className="flex shrink-0 items-center gap-0.5 rounded-lg border p-0.5 text-[11px]"
                  style={{ borderColor: 'var(--color-border)', background: 'var(--color-panel2)' }}
                  role="group"
                  aria-label="Filter by completion status"
                >
                  {(['all', 'unwatched', 'watched'] as const).map(st => (
                    <button
                      key={st}
                      type="button"
                      onClick={() => setStatusFilter(st)}
                      className={`rounded-md px-2.5 py-1 capitalize transition-colors ${
                        statusFilter === st ? 'bg-[var(--color-accent)] text-white font-semibold' : 'text-[var(--color-muted)] hover:text-[var(--color-text)]'
                      }`}
                    >
                      {st}
                    </button>
                  ))}
                </div>

                <div
                  className="flex shrink-0 items-center gap-0.5 rounded-lg border p-0.5"
                  style={{ borderColor: 'var(--color-border)', background: 'var(--color-panel2)' }}
                  role="group"
                  aria-label="View layout"
                >
                  <button
                    type="button"
                    onClick={() => setViewMode('list')}
                    className={`rounded-md p-1 transition-colors ${
                      viewMode === 'list' ? 'bg-[var(--color-accent)] text-white' : 'text-[var(--color-muted)] hover:text-[var(--color-text)]'
                    }`}
                    title="List view"
                    aria-label="List view"
                    data-testid="lectures-view-list"
                  >
                    <List size={14} />
                  </button>
                  <button
                    type="button"
                    onClick={() => setViewMode('grid')}
                    className={`rounded-md p-1 transition-colors ${
                      viewMode === 'grid' ? 'bg-[var(--color-accent)] text-white' : 'text-[var(--color-muted)] hover:text-[var(--color-text)]'
                    }`}
                    title="Grid view"
                    aria-label="Grid view"
                    data-testid="lectures-view-grid"
                  >
                    <LayoutGrid size={14} />
                  </button>
                </div>
              </div>
            </div>

            {/* Additional Theory Needed Banner (Missing Topics Action Strip) */}
            {selectedSubjectCard &&
              selectedUnitCard.coverageVerdict?.status === 'additional_needed' &&
              selectedUnitCard.coverageVerdict.missingTopics.length > 0 && (
                <div
                  className="flex flex-col md:flex-row md:items-center justify-between gap-3 rounded-xl border p-3.5"
                  style={{
                    borderColor: 'color-mix(in srgb, #f59e0b 40%, var(--color-border))',
                    background: 'color-mix(in srgb, #f59e0b 10%, var(--color-panel))',
                  }}
                  data-testid="missing-topics-banner"
                >
                  <div className="min-w-0 flex items-start gap-2.5">
                    <AlertTriangle size={16} className="mt-0.5 shrink-0 text-amber-400" />
                    <div className="min-w-0">
                      <div className="text-xs font-bold text-amber-200">
                        Video covers{' '}
                        {selectedUnitCard.coverageVerdict.totalTopics > 0
                          ? Math.round(
                              (selectedUnitCard.coverageVerdict.coveredCount /
                                selectedUnitCard.coverageVerdict.totalTopics) *
                                100,
                            )
                          : 0}
                        % ({selectedUnitCard.coverageVerdict.coveredCount}/
                        {selectedUnitCard.coverageVerdict.totalTopics} topics) — Additional Theory Needed
                      </div>
                      <div className="mt-0.5 text-xs text-amber-100/80">
                        Still missing: {selectedUnitCard.coverageVerdict.missingTopics.join(', ')}
                      </div>
                    </div>
                  </div>
                  <div className="flex shrink-0 flex-wrap items-center gap-2">
                    <button
                      type="button"
                      className="btn btn-sm gap-1.5"
                      style={{
                        borderColor: 'color-mix(in srgb, #f59e0b 45%, transparent)',
                        background: 'var(--color-panel2)',
                        color: 'var(--color-text)',
                      }}
                      onClick={() =>
                        void handleReadDetailedNotes(
                          selectedSubjectCard.subject,
                          selectedUnitCard,
                          selectedUnitCard.coverageVerdict!,
                        )
                      }
                      data-testid="read-detailed-notes-btn"
                    >
                      <BookOpen size={13} className="text-amber-300" /> Read Detailed Notes
                    </button>
                    <button
                      type="button"
                      className="btn btn-primary btn-sm gap-1.5"
                      onClick={() =>
                        handleAskAiTutor(
                          selectedSubjectCard.subject,
                          selectedUnitCard,
                          selectedUnitCard.coverageVerdict!,
                        )
                      }
                      data-testid="ask-ai-tutor-missing-btn"
                    >
                      <MessageSquare size={13} /> Ask AI Tutor
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm gap-1.5"
                      style={{
                        borderColor: 'color-mix(in srgb, #38bdf8 45%, transparent)',
                        background: 'color-mix(in srgb, #38bdf8 14%, var(--color-panel2))',
                        color: 'var(--color-text)',
                      }}
                      onClick={() =>
                        handleTeachOnWhiteboard(
                          selectedSubjectCard.subject,
                          selectedUnitCard,
                          selectedUnitCard.coverageVerdict!,
                        )
                      }
                      data-testid="teach-whiteboard-missing-btn"
                    >
                      <Presentation size={13} className="text-sky-400" /> Teach on Whiteboard
                    </button>
                  </div>
                </div>
              )}

            {/* Topic Videos List / Grid */}
            {selectedUnitCard.lectures.length === 0 ? (
              <EmptyState
                icon={<PlayCircle size={28} />}
                title="No topic videos in this unit yet"
                description="Generate tailored unit videos automatically or add local lecture recordings for this chapter."
                action={(
                  <div className="flex flex-wrap items-center justify-center gap-2">
                    <button
                      type="button"
                      className="btn btn-sm gap-1.5"
                      style={{
                        background: 'color-mix(in srgb, #8b5cf6 16%, transparent)',
                        borderColor: 'color-mix(in srgb, #8b5cf6 42%, transparent)',
                        color: 'var(--color-text)',
                      }}
                      onClick={() => setVideoFactoryOpen(true)}
                    >
                      <Sparkles size={13} className="text-purple-400" /> Generate Videos
                    </button>
                    <button type="button" className="btn btn-primary btn-sm gap-1.5" onClick={() => setAddModalOpen(true)}>
                      <Plus size={14} /> Add Lecture
                    </button>
                  </div>
                )}
              />
            ) : level3FilteredLectures.length === 0 ? (
              <EmptyState
                icon={<Search size={24} />}
                title="No matching topic videos"
                description="Try clearing your search query or switching the Watched/Unwatched filter."
                action={(
                  <button
                    type="button"
                    className="btn btn-sm btn-ghost"
                    onClick={() => {
                      setSearchQuery('');
                      setStatusFilter('all');
                    }}
                  >
                    Clear Filters
                  </button>
                )}
              />
            ) : viewMode === 'list' ? (
              <div
                className="overflow-hidden rounded-xl border divide-y"
                style={{ borderColor: 'var(--color-border)', background: 'var(--color-panel)' }}
                data-testid="topic-videos-list"
              >
                {level3FilteredLectures.map((item, idx) => {
                  const canReorder = statusFilter === 'all' && !searchQuery.trim() && level3FilteredLectures.length > 1;
                  const stepOrd = item.lesson_order && item.lesson_order > 0 ? item.lesson_order : idx + 1;
                  const lessonNum = String(idx + 1).padStart(2, '0');
                  const isStartHere = canReorder && idx === 0;
                  const isFinalLesson = canReorder && idx === level3FilteredLectures.length - 1 && level3FilteredLectures.length > 1;
                  const pct =
                    item.duration_sec > 0
                      ? Math.min(100, Math.round((item.last_position_sec / item.duration_sec) * 100))
                      : 0;
                  const isWatched = Boolean(item.is_watched);
                  const isInProgress = !isWatched && item.last_position_sec > 0;

                  return (
                    <div
                      key={item.id}
                      className="group flex items-center gap-3.5 px-4 py-3 transition-colors hover:bg-[var(--color-hover)]"
                      data-testid={`topic-video-row-${item.id}`}
                    >
                      <button
                        type="button"
                        onClick={() => setActiveLectureId(item.id)}
                        disabled={!item.file_exists}
                        className="relative flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border transition-colors"
                        style={{
                          borderColor: isWatched
                            ? 'color-mix(in srgb, #10b981 35%, transparent)'
                            : 'var(--color-border)',
                          background: isWatched
                            ? 'color-mix(in srgb, #10b981 10%, transparent)'
                            : 'var(--color-panel2)',
                          color: isWatched ? '#34d399' : 'var(--color-muted)',
                        }}
                        title={item.file_exists ? `Play Step ${lessonNum} (order #${stepOrd})` : 'Video file missing at original path'}
                        aria-label={`Play ${item.title}`}
                      >
                        <span className="font-mono text-[11px] font-bold transition-opacity group-hover:opacity-0">
                          {lessonNum}
                        </span>
                        <Play
                          size={14}
                          className="absolute fill-current opacity-0 transition-opacity group-hover:opacity-100"
                          style={{ color: 'var(--color-accent)' }}
                        />
                      </button>

                      <div
                        className="min-w-0 flex-1 cursor-pointer"
                        onClick={() => {
                          if (item.file_exists) setActiveLectureId(item.id);
                        }}
                      >
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="truncate text-[13.5px] font-semibold text-[var(--color-text)]">
                            {item.title}
                          </span>
                          {isStartHere && (
                            <span
                              className="shrink-0 rounded-full border px-2 py-0.5 text-[10px] font-semibold"
                              style={{
                                borderColor: 'color-mix(in srgb, var(--color-accent) 40%, transparent)',
                                background: 'color-mix(in srgb, var(--color-accent) 12%, transparent)',
                                color: 'var(--color-accent)',
                              }}
                              data-testid={`step-badge-start-${item.id}`}
                            >
                              Step 01 · Start Here
                            </span>
                          )}
                          {isFinalLesson && (
                            <span
                              className="shrink-0 rounded-full border border-purple-500/35 bg-purple-500/12 px-2 py-0.5 text-[10px] font-semibold text-purple-300"
                              data-testid={`step-badge-final-${item.id}`}
                            >
                              Step {lessonNum} · Final
                            </span>
                          )}
                          {!item.file_exists && (
                            <span className="shrink-0 rounded border border-red-500/30 bg-red-500/15 px-1.5 py-0.5 text-[10px] text-red-300">
                              Missing file
                            </span>
                          )}
                        </div>

                        {(isInProgress || pct > 0) && (
                          <div className="mt-1.5 flex items-center gap-2.5">
                            <div className="h-1 w-36 max-w-full overflow-hidden rounded-full bg-[var(--color-panel3)]">
                              <div
                                className="h-full rounded-full"
                                style={{ width: `${pct}%`, background: isWatched ? '#10b981' : 'var(--color-accent)' }}
                              />
                            </div>
                            {isInProgress && (
                              <span className="text-[10.5px] tabular-nums" style={{ color: 'var(--color-accent)' }}>
                                Resume {formatDuration(item.last_position_sec)}
                                {item.duration_sec > 0 ? ` / ${formatDuration(item.duration_sec)}` : ''}
                              </span>
                            )}
                          </div>
                        )}
                      </div>

                      <div className="flex shrink-0 items-center gap-1.5">
                        {canReorder && (
                          <div className="flex items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
                            <button
                              type="button"
                              disabled={idx === 0}
                              onClick={() => void handleReorderLecture(item.id, 'up')}
                              className="btn btn-ghost btn-icon h-6 w-6 disabled:opacity-30"
                              title="Move earlier in study order"
                              aria-label="Move lecture up"
                              data-testid={`reorder-up-${item.id}`}
                            >
                              <ArrowUp size={12} />
                            </button>
                            <button
                              type="button"
                              disabled={idx === level3FilteredLectures.length - 1}
                              onClick={() => void handleReorderLecture(item.id, 'down')}
                              className="btn btn-ghost btn-icon h-6 w-6 disabled:opacity-30"
                              title="Move later in study order"
                              aria-label="Move lecture down"
                              data-testid={`reorder-down-${item.id}`}
                            >
                              <ArrowDown size={12} />
                            </button>
                          </div>
                        )}

                        <span className="w-12 text-right font-mono text-xs tabular-nums" style={{ color: 'var(--color-muted)' }}>
                          {item.duration_sec > 0 ? formatDuration(item.duration_sec) : '--:--'}
                        </span>

                        <button
                          type="button"
                          onClick={() => void handleToggleWatched(item)}
                          className={`btn btn-ghost btn-icon h-7 w-7 rounded-full transition-colors ${
                            isWatched
                              ? 'text-emerald-400 hover:bg-emerald-500/15'
                              : 'text-[var(--color-muted)] hover:text-[var(--color-text)]'
                          }`}
                          title={isWatched ? 'Marked as watched (click to undo)' : 'Mark as watched'}
                          aria-label={isWatched ? 'Marked as watched' : 'Mark as watched'}
                        >
                          {isWatched ? <CheckCircle2 size={16} /> : <Circle size={16} />}
                        </button>

                        <button
                          type="button"
                          onClick={() => void handleDeleteLecture(item)}
                          className="btn btn-ghost btn-icon h-7 w-7 opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100 text-[var(--color-muted)] hover:text-red-400"
                          title="Remove from Lectures list (keeps original file on disk)"
                          aria-label="Remove lecture"
                        >
                          <Trash2 size={13} />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : (
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3" data-testid="topic-videos-grid">
                {level3FilteredLectures.map((item, idx) => {
                  const canReorder = statusFilter === 'all' && !searchQuery.trim() && level3FilteredLectures.length > 1;
                  const lessonNum = String(idx + 1).padStart(2, '0');
                  const isStartHere = canReorder && idx === 0;
                  const isFinalLesson = canReorder && idx === level3FilteredLectures.length - 1 && level3FilteredLectures.length > 1;
                  const pct =
                    item.duration_sec > 0
                      ? Math.min(100, Math.round((item.last_position_sec / item.duration_sec) * 100))
                      : 0;
                  const isWatched = Boolean(item.is_watched);
                  const isInProgress = !isWatched && item.last_position_sec > 0;

                  return (
                    <div
                      key={item.id}
                      className="group flex flex-col overflow-hidden rounded-xl border transition-colors hover:border-[var(--color-accent)]"
                      style={{ borderColor: 'var(--color-border)', background: 'var(--color-panel)' }}
                      data-testid={`topic-video-card-${item.id}`}
                    >
                      <button
                        type="button"
                        disabled={!item.file_exists}
                        onClick={() => setActiveLectureId(item.id)}
                        className="relative aspect-video w-full overflow-hidden bg-slate-950/90 text-left"
                        title={item.file_exists ? `Play ${item.title}` : 'Video file missing at original path'}
                      >
                        <div
                          className="absolute inset-0 opacity-60"
                          style={{
                            background: 'radial-gradient(circle at 30% 25%, color-mix(in srgb, var(--color-accent) 22%, transparent), transparent 65%)',
                          }}
                        />
                        <span className="absolute left-2.5 top-2.5 rounded-md border border-white/10 bg-black/60 px-2 py-0.5 font-mono text-[10.5px] font-semibold text-white/90">
                          {isStartHere ? `Step ${lessonNum} · Start Here` : isFinalLesson ? `Step ${lessonNum} · Final` : `Step ${lessonNum}`}
                        </span>

                        <div className="absolute inset-0 flex items-center justify-center">
                          <span className="flex h-11 w-11 items-center justify-center rounded-full border border-white/15 bg-black/50 text-white shadow-lg transition-all group-hover:scale-110 group-hover:bg-[var(--color-accent)]">
                            <Play size={17} className="ml-0.5 fill-current" />
                          </span>
                        </div>

                        <span className="absolute bottom-2 right-2 rounded bg-black/80 px-1.5 py-0.5 font-mono text-[10.5px] text-white">
                          {item.duration_sec > 0 ? formatDuration(item.duration_sec) : '--:--'}
                        </span>

                        {pct > 0 && (
                          <div className="absolute inset-x-0 bottom-0 h-1 bg-white/15">
                            <div
                              className="h-full"
                              style={{ width: `${pct}%`, background: isWatched ? '#10b981' : 'var(--color-accent)' }}
                            />
                          </div>
                        )}
                      </button>

                      <div className="flex items-center justify-between gap-2 px-3.5 py-3">
                        <div
                          className="min-w-0 flex-1 cursor-pointer"
                          onClick={() => {
                            if (item.file_exists) setActiveLectureId(item.id);
                          }}
                        >
                          <div className="truncate text-[13px] font-semibold text-[var(--color-text)]" title={item.title}>
                            {item.title}
                          </div>
                          {isInProgress && (
                            <span className="mt-0.5 inline-block text-[10.5px] tabular-nums" style={{ color: 'var(--color-accent)' }}>
                              Resume {formatDuration(item.last_position_sec)}
                              {item.duration_sec > 0 ? ` / ${formatDuration(item.duration_sec)}` : ''}
                            </span>
                          )}
                          {!item.file_exists && (
                            <span className="mt-0.5 inline-block text-[10px] text-red-400">Missing file</span>
                          )}
                        </div>

                        <div className="flex shrink-0 items-center gap-1">
                          <button
                            type="button"
                            onClick={() => void handleToggleWatched(item)}
                            className={`btn btn-ghost btn-icon h-7 w-7 rounded-full ${
                              isWatched ? 'text-emerald-400' : 'text-[var(--color-muted)] hover:text-[var(--color-text)]'
                            }`}
                            title={isWatched ? 'Marked as watched' : 'Mark as watched'}
                            aria-label={isWatched ? 'Marked as watched' : 'Mark as watched'}
                          >
                            {isWatched ? <CheckCircle2 size={15} /> : <Circle size={15} />}
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleDeleteLecture(item)}
                            className="btn btn-ghost btn-icon h-7 w-7 opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100 text-[var(--color-muted)] hover:text-red-400"
                            title="Remove from Lectures list"
                            aria-label="Remove lecture"
                          >
                            <Trash2 size={13} />
                          </button>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        ) : null}
      </div>

      <AddLectureModal
        open={addModalOpen}
        defaultMode={trackMode}
        onClose={() => setAddModalOpen(false)}
        onAdded={(addedRows) => {
          setAddModalOpen(false);
          void loadData();
          if (addedRows.length === 1) {
            toast(`Added "${addedRows[0].title}"`, 'success');
          } else if (addedRows.length > 1) {
            toast(`Added ${addedRows.length} lectures`, 'success');
          }
        }}
      />

      <VideoFactoryDrawer
        open={videoFactoryOpen}
        onClose={() => setVideoFactoryOpen(false)}
        mode={trackMode}
        subjects={filteredSubjects}
        initialSubjectId={typeof selectedSubjectKey === 'number' ? selectedSubjectKey : 'all'}
        onPlayLecture={(id) => {
          void loadData();
          setActiveLectureId(id);
        }}
        onLecturesChanged={() => void loadData()}
      />
    </div>
  );
}

/* ------------------------------------------------------------------ */

function LecturePlayerView({
  lecture,
  onBack,
  onToggleWatched,
  onProgressSaved,
}: {
  lecture: LectureRow;
  onBack: () => void;
  onToggleWatched: () => void;
  onProgressSaved: (row: LectureRow) => void;
}) {
  const setLecturePlaying = useApp(s => s.setLecturePlaying);
  const videoRef = React.useRef<HTMLVideoElement>(null);
  const containerRef = React.useRef<HTMLDivElement>(null);

  const [playing, setPlaying] = React.useState(false);
  const [currentTime, setCurrentTime] = React.useState(lecture.last_position_sec || 0);
  const [duration, setDuration] = React.useState(lecture.duration_sec || 0);
  const [volume, setVolume] = React.useState(1);
  const [muted, setMuted] = React.useState(false);
  const [speed, setSpeed] = React.useState(1);
  const [isFullscreen, setIsFullscreen] = React.useState(false);
  const [dndActive, setDndActive] = React.useState(false);
  const [videoError, setVideoError] = React.useState<string | null>(null);

  const savePosition = React.useCallback(async (markWatched?: boolean) => {
    const vid = videoRef.current;
    if (!vid) return;
    const pos = Math.floor(vid.currentTime || 0);
    const dur = Math.floor(vid.duration || duration || 0);
    try {
      const updated = await api.lectures.updateProgress(lecture.id, {
        lastPositionSec: pos,
        durationSec: dur > 0 ? dur : undefined,
        ...(markWatched !== undefined ? { isWatched: markWatched } : {}),
      });
      if (updated) onProgressSaved(updated);
    } catch {
      // Non-fatal
    }
  }, [lecture.id, duration, onProgressSaved]);

  const activateDnd = React.useCallback((active: boolean) => {
    setPlaying(active);
    setDndActive(active);
    setLecturePlaying(active);
    void api.lectures.setDnd(active);
  }, [setLecturePlaying]);

  // Reset on lecture switch + cleanup on unmount
  React.useEffect(() => {
    setVideoError(null);
    setCurrentTime(lecture.last_position_sec || 0);
    setDuration(lecture.duration_sec || 0);
    activateDnd(false);

    return () => {
      void savePosition();
      setLecturePlaying(false);
      void api.lectures.setDnd(false);
    };
  }, [lecture.id]); // eslint-disable-line react-hooks/exhaustive-deps

  // Periodic position persistence every 5s while playing
  React.useEffect(() => {
    if (!playing) return;
    const id = window.setInterval(() => {
      void savePosition();
    }, 5000);
    return () => window.clearInterval(id);
  }, [playing, savePosition]);

  // Fullscreen state listener
  React.useEffect(() => {
    const onFsChange = () => {
      setIsFullscreen(Boolean(document.fullscreenElement));
    };
    document.addEventListener('fullscreenchange', onFsChange);
    return () => document.removeEventListener('fullscreenchange', onFsChange);
  }, []);

  const togglePlay = () => {
    const vid = videoRef.current;
    if (!vid) return;
    if (vid.paused) {
      void vid.play();
    } else {
      vid.pause();
    }
  };

  const skipBy = (delta: number) => {
    const vid = videoRef.current;
    if (!vid) return;
    const next = Math.max(0, Math.min(vid.duration || duration || 0, vid.currentTime + delta));
    vid.currentTime = next;
    setCurrentTime(next);
    void savePosition();
  };

  const changeSpeed = (rate: number) => {
    setSpeed(rate);
    if (videoRef.current) videoRef.current.playbackRate = rate;
  };

  const toggleFullscreen = async () => {
    try {
      if (document.fullscreenElement) {
        await document.exitFullscreen();
      } else if (containerRef.current) {
        await containerRef.current.requestFullscreen();
      }
    } catch {
      // Ignore fullscreen restrictions
    }
  };

  return (
    <div ref={containerRef} className="mx-auto flex h-full max-w-5xl flex-col gap-3 rounded-xl" style={{ background: isFullscreen ? '#05070a' : 'transparent' }}>
      {/* Player Header */}
      <div
        className="flex flex-wrap items-center justify-between gap-2 rounded-xl border px-4 py-2.5"
        style={{ borderColor: 'var(--color-border)', background: 'var(--color-panel)' }}
      >
        <div className="flex items-center gap-3 min-w-0">
          <button
            type="button"
            className="btn btn-sm btn-ghost gap-1.5"
            onClick={() => {
              void savePosition();
              activateDnd(false);
              onBack();
            }}
          >
            <ArrowLeft size={14} /> Lectures
          </button>
          <div className="min-w-0">
            <div className="truncate text-sm font-bold text-[var(--color-text)]">{lecture.title}</div>
            <div className="truncate text-[11px]" style={{ color: 'var(--color-muted)' }}>
              {lecture.subject_name || lecture.mode}
              {lecture.unit_title ? ` · Unit ${lecture.unit_number ?? ''}: ${lecture.unit_title}` : ''}
              {lecture.chapter_name ? ` · ${lecture.chapter_name}` : ''}
            </div>
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <span
            className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-medium ${
              dndActive
                ? 'border-amber-500/40 bg-amber-500/15 text-amber-300'
                : 'border-[var(--color-border)] bg-[var(--color-panel2)] text-[var(--color-muted)]'
            }`}
            data-testid="lecture-dnd-badge"
          >
            {dndActive ? <BellOff size={12} /> : <Bell size={12} />}
            <span>{dndActive ? 'Focus Mode Active — Notifications Muted' : 'Paused — Notifications Restored'}</span>
          </span>

          <button
            type="button"
            onClick={onToggleWatched}
            className={`btn btn-sm gap-1.5 ${lecture.is_watched ? 'bg-emerald-600 text-white' : ''}`}
          >
            {lecture.is_watched ? <CheckCircle2 size={13} /> : <Circle size={13} />}
            <span>{lecture.is_watched ? 'Watched' : 'Mark as Watched'}</span>
          </button>
        </div>
      </div>

      {/* Video Surface */}
      <div
        className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden rounded-xl border bg-black"
        style={{ borderColor: 'var(--color-border)' }}
      >
        {videoError ? (
          <div className="p-6 text-center text-xs text-red-300">{videoError}</div>
        ) : (
          <video
            ref={videoRef}
            src={`mechstudy://video/${lecture.id}`}
            className="h-full w-full object-contain cursor-pointer"
            preload="metadata"
            onClick={togglePlay}
            onDoubleClick={() => void toggleFullscreen()}
            onLoadedMetadata={() => {
              const vid = videoRef.current;
              if (!vid) return;
              vid.playbackRate = speed;
              const dur = Math.floor(vid.duration || 0);
              setDuration(dur);
              if (lecture.last_position_sec > 0 && (dur === 0 || lecture.last_position_sec < dur - 3)) {
                vid.currentTime = lecture.last_position_sec;
                setCurrentTime(lecture.last_position_sec);
              }
              void savePosition();
            }}
            onTimeUpdate={() => {
              if (videoRef.current) setCurrentTime(videoRef.current.currentTime);
            }}
            onPlay={() => activateDnd(true)}
            onPause={() => {
              activateDnd(false);
              void savePosition();
            }}
            onSeeked={() => void savePosition()}
            onEnded={() => {
              activateDnd(false);
              void savePosition(true);
            }}
            onError={() => {
              activateDnd(false);
              setVideoError('Could not load this video format or file is missing on disk.');
            }}
          />
        )}
      </div>

      {/* Controls Bar */}
      <div
        className="rounded-xl border px-4 py-2.5 space-y-2"
        style={{ borderColor: 'var(--color-border)', background: 'var(--color-panel)' }}
      >
        {/* Seek Bar */}
        <div className="flex items-center gap-3 text-[11px] tabular-nums" style={{ color: 'var(--color-muted)' }}>
          <span className="w-12 text-right">{formatDuration(currentTime)}</span>
          <input
            type="range"
            min={0}
            max={Math.max(1, duration)}
            step={1}
            value={Math.min(duration || 0, Math.floor(currentTime))}
            onChange={e => {
              const t = Number(e.target.value);
              setCurrentTime(t);
              if (videoRef.current) videoRef.current.currentTime = t;
            }}
            className="flex-1 accent-[var(--color-accent)] cursor-pointer"
            aria-label="Seek video"
          />
          <span className="w-12">{formatDuration(duration)}</span>
        </div>

        {/* Transport & Speed Controls */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              className="btn btn-sm btn-primary gap-1.5"
              onClick={togglePlay}
              data-testid="lecture-play-btn"
            >
              {playing ? <Pause size={14} /> : <Play size={14} />}
              <span>{playing ? 'Pause' : 'Play'}</span>
            </button>

            <button type="button" className="btn btn-sm btn-ghost gap-1" onClick={() => skipBy(-10)} title="Back 10s">
              <RotateCcw size={13} /> 10s
            </button>
            <button type="button" className="btn btn-sm btn-ghost gap-1" onClick={() => skipBy(10)} title="Forward 10s">
              <RotateCw size={13} /> 10s
            </button>

            <div className="ml-2 flex items-center gap-1.5">
              <button
                type="button"
                className="btn btn-ghost btn-icon h-7 w-7"
                onClick={() => {
                  const nextMuted = !muted;
                  setMuted(nextMuted);
                  if (videoRef.current) videoRef.current.muted = nextMuted;
                }}
                aria-label={muted ? 'Unmute' : 'Mute'}
              >
                {muted || volume === 0 ? <VolumeX size={14} /> : <Volume2 size={14} />}
              </button>
              <input
                type="range"
                min={0}
                max={1}
                step={0.05}
                value={muted ? 0 : volume}
                onChange={e => {
                  const v = Number(e.target.value);
                  setVolume(v);
                  setMuted(v === 0);
                  if (videoRef.current) {
                    videoRef.current.volume = v;
                    videoRef.current.muted = v === 0;
                  }
                }}
                className="w-20 accent-[var(--color-accent)] cursor-pointer"
                aria-label="Volume"
              />
            </div>
          </div>

          <div className="flex items-center gap-2">
            {/* Speed Selector */}
            <div className="flex items-center gap-0.5 rounded-lg border p-0.5 text-[11px]"
              style={{ borderColor: 'var(--color-border)', background: 'var(--color-panel2)' }}>
              {SPEED_OPTIONS.map(rate => (
                <button
                  key={rate}
                  type="button"
                  onClick={() => changeSpeed(rate)}
                  className={`rounded-md px-2 py-0.5 tabular-nums transition-colors ${
                    speed === rate
                      ? 'bg-[var(--color-accent)] text-white font-semibold'
                      : 'text-[var(--color-muted)] hover:text-[var(--color-text)]'
                  }`}
                >
                  {rate}x
                </button>
              ))}
            </div>

            <button
              type="button"
              className="btn btn-sm btn-ghost gap-1"
              onClick={() => void toggleFullscreen()}
              title="Toggle fullscreen"
            >
              {isFullscreen ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */

function AddLectureModal({
  open,
  defaultMode,
  onClose,
  onAdded,
}: {
  open: boolean;
  defaultMode: 'RTU' | 'GATE';
  onClose: () => void;
  onAdded: (rows: LectureRow[]) => void;
}) {
  const toast = useApp(s => s.toast);

  const [mode, setMode] = React.useState<'RTU' | 'GATE'>(defaultMode);
  const [tree, setTree] = React.useState<TreeSubject[]>([]);
  const [semester, setSemester] = React.useState<number | ''>('');
  const [subjectId, setSubjectId] = React.useState<number | ''>('');
  const [unitId, setUnitId] = React.useState<number | ''>('');
  const [chapterName, setChapterName] = React.useState('');
  const [title, setTitle] = React.useState('');
  const [pickedFiles, setPickedFiles] = React.useState<string[]>([]);
  const [saving, setSaving] = React.useState(false);
  const [analyzing, setAnalyzing] = React.useState(false);
  const [analysisProgress, setAnalysisProgress] = React.useState<LectureVideoAnalysisProgress | null>(null);
  const [analysisResult, setAnalysisResult] = React.useState<LectureVideoAnalysisResult | null>(null);
  const [analysisElapsedSec, setAnalysisElapsedSec] = React.useState(0);
  const [analysisNotice, setAnalysisNotice] = React.useState<string | null>(null);
  const [errorMsg, setErrorMsg] = React.useState<string | null>(null);

  React.useEffect(() => {
    if (!open) return;
    setMode(defaultMode);
    setSemester('');
    setSubjectId('');
    setUnitId('');
    setChapterName('');
    setTitle('');
    setPickedFiles([]);
    setAnalyzing(false);
    setAnalysisProgress(null);
    setAnalysisResult(null);
    setAnalysisElapsedSec(0);
    setAnalysisNotice(null);
    setErrorMsg(null);
  }, [open, defaultMode]);

  React.useEffect(() => {
    if (!open) return;
    api.syllabus.tree(mode)
      .then(rows => {
        const clean = rows.filter(
          s => s.code !== '3ME1-02' && s.code !== '4ME1-02' && !/technical\s+communication/i.test(s.name),
        );
        setTree(clean);
      })
      .catch(() => setTree([]));
  }, [open, mode]);

  // Subscribe to Gemini video upload/analysis progress events
  React.useEffect(() => {
    if (!open || !api.lectures?.onAnalyzeProgress) return;
    const unsub = api.lectures.onAnalyzeProgress((p) => {
      setAnalysisProgress(p);
    });
    return unsub;
  }, [open]);

  // Live 1s elapsed timer while Gemini analysis runs
  React.useEffect(() => {
    if (!analyzing) return;
    setAnalysisElapsedSec(0);
    const id = window.setInterval(() => {
      setAnalysisElapsedSec(s => s + 1);
    }, 1000);
    return () => window.clearInterval(id);
  }, [analyzing]);

  const semesters = React.useMemo(() => {
    const s = new Set<number>();
    tree.forEach(item => { if (item.semester && item.semester > 0) s.add(item.semester); });
    return Array.from(s).sort((a, b) => a - b);
  }, [tree]);

  const subjects = React.useMemo(() => {
    if (mode === 'GATE' || semester === '') return tree;
    return tree.filter(s => s.semester === semester);
  }, [tree, mode, semester]);

  const selectedSubject = React.useMemo(
    () => (subjectId === '' ? null : subjects.find(s => s.id === subjectId) ?? null),
    [subjects, subjectId],
  );

  const runVideoAnalysis = React.useCallback(async (filePath: string) => {
    setAnalyzing(true);
    setAnalysisNotice(null);
    setAnalysisResult(null);
    setAnalysisProgress({
      filePath,
      stage: 'validating',
      percent: 5,
      message: 'Starting Gemini video analysis...',
      elapsedMs: 0,
    });
    try {
      const res = await api.lectures.analyzeVideo(filePath);
      setAnalysisResult(res);
      if (res.matched) {
        setMode(res.mode);
        setSemester(res.mode === 'RTU' && res.semester ? res.semester : '');
        setSubjectId(res.subject_id ?? '');
        setUnitId(res.unit_id ?? '');
        if (res.chapter_name) setChapterName(res.chapter_name);
        if (res.suggested_title) setTitle(res.suggested_title);
      } else {
        setAnalysisNotice(res.reason || 'Gemini could not auto-match a subject — please select Subject & Unit manually.');
      }
    } catch (err: any) {
      const msg = err?.message || 'AI video classification skipped.';
      setAnalysisNotice(`${msg} You can still select Subject & Unit manually.`);
    } finally {
      setAnalyzing(false);
    }
  }, []);

  const handlePickFiles = async () => {
    setErrorMsg(null);
    try {
      const files = await api.lectures.pickFiles();
      if (files && files.length > 0) {
        setPickedFiles(files);
        if (files.length === 1 && !title.trim()) {
          const base = files[0].split(/[\\/]/).pop() || '';
          setTitle(base.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' '));
        }
        // Automatically analyze single uploaded video with Gemini AI
        if (files.length === 1) {
          void runVideoAnalysis(files[0]);
        }
      }
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to pick video files');
    }
  };

  const handleSave = async () => {
    setErrorMsg(null);
    if (pickedFiles.length === 0) {
      setErrorMsg('Please select at least one video file.');
      return;
    }

    setSaving(true);
    try {
      const chosenSem =
        mode === 'RTU'
          ? (semester !== '' ? Number(semester) : selectedSubject?.semester ?? null)
          : null;

      const rows = await api.lectures.add(
        pickedFiles.map(filePath => ({
          mode,
          semester: chosenSem,
          subjectId: subjectId !== '' ? Number(subjectId) : null,
          unitId: unitId !== '' ? Number(unitId) : null,
          chapterName: chapterName.trim() || 'General',
          title: pickedFiles.length === 1 ? (title.trim() || undefined) : undefined,
          filePath,
        })),
      );
      onAdded(rows);
    } catch (err: any) {
      const msg = err?.message || 'Could not add lecture';
      setErrorMsg(msg);
      toast(msg, 'error');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Add Study Lecture Video(s)"
      width={560}
      footer={(
        <div className="flex w-full items-center justify-between gap-2">
          <span className="text-[11px]" style={{ color: 'var(--color-muted)' }}>
            Original video files stay untouched on disk.
          </span>
          <div className="flex items-center gap-2">
            <button type="button" className="btn btn-sm btn-ghost" onClick={onClose}>Cancel</button>
            <button
              type="button"
              className="btn btn-sm btn-primary gap-1.5"
              onClick={() => void handleSave()}
              disabled={saving || pickedFiles.length === 0}
            >
              {saving ? <Spinner size={12} /> : <FolderPlus size={13} />}
              <span>Save {pickedFiles.length > 1 ? `${pickedFiles.length} Lectures` : 'Lecture'}</span>
            </button>
          </div>
        </div>
      )}
    >
      <div className="space-y-3 text-xs">
        {errorMsg && (
          <div className="rounded-lg border border-red-500/30 bg-red-500/10 p-2.5 text-red-200">
            {errorMsg}
          </div>
        )}

        <div>
          <label className="mb-1 block text-[11px] font-medium text-[var(--color-muted)]">Video File(s)</label>
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <button type="button" className="btn btn-sm gap-1.5" onClick={() => void handlePickFiles()} disabled={analyzing}>
                <FolderPlus size={13} /> Choose Video File(s)…
              </button>
              <span className="truncate text-[11px]" style={{ color: 'var(--color-muted)' }}>
                {pickedFiles.length === 0
                  ? 'Supports .mp4, .webm, .mkv, .mov'
                  : pickedFiles.length === 1
                    ? pickedFiles[0].split(/[\\/]/).pop()
                    : `${pickedFiles.length} video files selected`}
              </span>
            </div>
            {pickedFiles.length === 1 && (
              <button
                type="button"
                className="btn btn-xs gap-1 shrink-0"
                onClick={() => void runVideoAnalysis(pickedFiles[0])}
                disabled={analyzing}
                title="Run Gemini AI video classification again"
              >
                {analyzing ? <Spinner size={11} /> : <Sparkles size={11} className="text-purple-400" />}
                <span>{analyzing ? 'Analyzing…' : 'AI Auto-Classify'}</span>
              </button>
            )}
          </div>
        </div>

        {(analyzing || analysisProgress) && pickedFiles.length === 1 && (
          <div
            className="rounded-lg border p-2.5 space-y-1.5"
            style={{ borderColor: 'var(--color-border)', background: 'var(--color-panel2)' }}
            data-testid="gemini-video-progress"
          >
            <div className="flex items-center justify-between text-[11px]">
              <span className="flex items-center gap-1.5 font-medium text-[var(--color-text)]">
                {analyzing ? <Spinner size={11} /> : <Sparkles size={11} className="text-emerald-400" />}
                <span>{analysisProgress?.message || 'Processing lecture video...'}</span>
              </span>
              <span className="inline-flex items-center gap-1 font-mono text-[10.5px] text-[var(--color-muted)]">
                <Clock size={10} />
                {formatDuration(analyzing ? analysisElapsedSec : Math.round((analysisProgress?.elapsedMs || 0) / 1000))}
                <span>· {analysisProgress?.percent ?? 0}%</span>
              </span>
            </div>
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--color-panel3)]">
              <div
                className="h-full rounded-full transition-all duration-300"
                style={{
                  width: `${analysisProgress?.percent ?? 0}%`,
                  background: analysisProgress?.stage === 'error' ? '#ef4444' : analysisProgress?.stage === 'done' ? '#10b981' : 'var(--color-accent)',
                }}
              />
            </div>
            {analysisResult?.matched && !analyzing && (
              <div className="text-[10.5px] text-emerald-300">
                Matched ({Math.round(analysisResult.confidence * 100)}% confidence): {analysisResult.reason}
              </div>
            )}
          </div>
        )}

        {analysisNotice && (
          <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-2 text-[11px] text-amber-200">
            {analysisNotice}
          </div>
        )}

        <div className="grid grid-cols-2 gap-3">
          <div>
            <label className="mb-1 block text-[11px] font-medium text-[var(--color-muted)]">Track</label>
            <select
              className="input w-full"
              value={mode}
              onChange={e => {
                setMode(e.target.value as 'RTU' | 'GATE');
                setSemester('');
                setSubjectId('');
                setUnitId('');
              }}
            >
              <option value="RTU">RTU B.Tech</option>
              <option value="GATE">GATE Mechanical</option>
            </select>
          </div>

          {mode === 'RTU' && (
            <div>
              <label className="mb-1 block text-[11px] font-medium text-[var(--color-muted)]">Semester</label>
              <select
                className="input w-full"
                value={semester === '' ? '' : String(semester)}
                onChange={e => {
                  setSemester(e.target.value === '' ? '' : Number(e.target.value));
                  setSubjectId('');
                  setUnitId('');
                }}
              >
                <option value="">Any / Auto from Subject</option>
                {semesters.map(s => <option key={s} value={s}>Semester {s}</option>)}
              </select>
            </div>
          )}
        </div>

        <div className="grid grid-cols-2 gap-3">
          <div>
            <label className="mb-1 block text-[11px] font-medium text-[var(--color-muted)]">Subject</label>
            <select
              className="input w-full"
              value={subjectId === '' ? '' : String(subjectId)}
              onChange={e => {
                setSubjectId(e.target.value === '' ? '' : Number(e.target.value));
                setUnitId('');
              }}
            >
              <option value="">General / Unassigned</option>
              {subjects.map(s => (
                <option key={s.id} value={s.id}>
                  {s.code ? `${s.code} · ` : ''}{s.name}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label className="mb-1 block text-[11px] font-medium text-[var(--color-muted)]">Unit</label>
            <select
              className="input w-full"
              value={unitId === '' ? '' : String(unitId)}
              onChange={e => setUnitId(e.target.value === '' ? '' : Number(e.target.value))}
              disabled={!selectedSubject || selectedSubject.units.length === 0}
            >
              <option value="">All / General</option>
              {selectedSubject?.units.map(u => (
                <option key={u.id} value={u.id}>Unit {u.number}: {u.title}</option>
              ))}
            </select>
          </div>
        </div>

        <div className="grid grid-cols-2 gap-3">
          <div>
            <label className="mb-1 block text-[11px] font-medium text-[var(--color-muted)]">Chapter Name</label>
            <input
              type="text"
              className="input w-full"
              placeholder="e.g. Laplace Transforms"
              value={chapterName}
              onChange={e => setChapterName(e.target.value)}
            />
          </div>

          <div>
            <label className="mb-1 block text-[11px] font-medium text-[var(--color-muted)]">
              Lecture Title {pickedFiles.length > 1 ? '(auto per file)' : ''}
            </label>
            <input
              type="text"
              className="input w-full"
              disabled={pickedFiles.length > 1}
              placeholder={pickedFiles.length > 1 ? 'Using filenames' : 'e.g. Part 1 - Inverse Laplace'}
              value={pickedFiles.length > 1 ? '' : title}
              onChange={e => setTitle(e.target.value)}
            />
          </div>
        </div>
      </div>
    </Modal>
  );
}
