import React from 'react';
import {
  BellOff, Bell, CheckCircle2, Circle, Clock, FolderPlus, Maximize2, Minimize2,
  Pause, Play, PlayCircle, RotateCcw, RotateCw, Search, Sparkles, Trash2, Volume2, VolumeX, ArrowLeft,
} from 'lucide-react';
import { api } from '../lib/api';
import { useApp } from '../store';
import { EmptyState, Loading, Modal, Spinner } from '../components/ui';
import type {
  LectureRow,
  LectureVideoAnalysisProgress,
  LectureVideoAnalysisResult,
  TreeSubject,
} from '../../../shared/types';

const SPEED_OPTIONS = [0.75, 1, 1.25, 1.5, 1.75, 2];

function formatDuration(totalSec: number): string {
  const s = Math.max(0, Math.floor(totalSec || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
  }
  return `${m}:${String(sec).padStart(2, '0')}`;
}

export function LecturesPage() {
  const activeExamMode = useApp(s => s.activeExamMode);
  const toast = useApp(s => s.toast);
  const setLecturePlaying = useApp(s => s.setLecturePlaying);
  const isLecturePlaying = useApp(s => s.isLecturePlaying);

  const trackMode: 'RTU' | 'GATE' = activeExamMode === 'GATE' ? 'GATE' : 'RTU';

  const [lectures, setLectures] = React.useState<LectureRow[] | null>(null);
  const [tree, setTree] = React.useState<TreeSubject[]>([]);
  const [semester, setSemester] = React.useState<number | 'all'>('all');
  const [subjectId, setSubjectId] = React.useState<number | 'all'>('all');
  const [unitId, setUnitId] = React.useState<number | 'all'>('all');
  const [statusFilter, setStatusFilter] = React.useState<'all' | 'unwatched' | 'watched'>('all');
  const [searchQuery, setSearchQuery] = React.useState('');

  const [activeLectureId, setActiveLectureId] = React.useState<number | null>(null);
  const [addModalOpen, setAddModalOpen] = React.useState(false);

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
    setSubjectId('all');
    setUnitId('all');
    setActiveLectureId(null);
    void loadData();
  }, [trackMode, loadData]);

  // Safety guarantee: exiting LecturesPage ALWAYS restores notifications immediately
  React.useEffect(() => {
    return () => {
      setLecturePlaying(false);
      void api.lectures.setDnd(false);
    };
  }, [setLecturePlaying]);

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

  const selectedSubject = React.useMemo(
    () => (subjectId === 'all' ? null : filteredSubjects.find(s => s.id === subjectId) ?? null),
    [filteredSubjects, subjectId],
  );

  const filteredLectures = React.useMemo(() => {
    if (!lectures) return [];
    const q = searchQuery.trim().toLowerCase();
    return lectures.filter(l => {
      if (trackMode === 'RTU' && semester !== 'all' && l.semester !== semester) return false;
      if (subjectId !== 'all' && l.subject_id !== subjectId) return false;
      if (unitId !== 'all' && l.unit_id !== unitId) return false;
      if (statusFilter === 'watched' && !l.is_watched) return false;
      if (statusFilter === 'unwatched' && !!l.is_watched) return false;
      if (q) {
        const hay = `${l.title} ${l.chapter_name} ${l.subject_name ?? ''} ${l.unit_title ?? ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [lectures, trackMode, semester, subjectId, unitId, statusFilter, searchQuery]);

  const activeLecture = React.useMemo(
    () => (activeLectureId && lectures ? lectures.find(l => l.id === activeLectureId) ?? null : null),
    [activeLectureId, lectures],
  );

  const groupedBySubjectUnit = React.useMemo(() => {
    const groups = new Map<string, { header: string; subheader: string; items: LectureRow[] }>();
    for (const item of filteredLectures) {
      const sub = item.subject_name || 'General Lectures';
      const unit = item.unit_title
        ? `Unit ${item.unit_number ?? ''}: ${item.unit_title}`
        : 'All Units';
      const key = `${sub}::${unit}`;
      if (!groups.has(key)) {
        groups.set(key, { header: sub, subheader: unit, items: [] });
      }
      groups.get(key)!.items.push(item);
    }
    return Array.from(groups.values());
  }, [filteredLectures]);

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

  if (lectures === null) {
    return (
      <div className="flex h-full items-center justify-center">
        <Loading label="Loading lectures…" />
      </div>
    );
  }

  return (
    <div className="flex h-full flex-col overflow-hidden" style={{ background: 'var(--color-bg)' }}>
      {/* Header & Filters */}
      <div className="shrink-0 border-b px-6 py-4" style={{ borderColor: 'var(--color-border)', background: 'var(--color-panel)' }}>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="flex items-center gap-2">
              <h1 className="text-lg font-bold tracking-tight">Study Lectures</h1>
              <span
                className="rounded-full px-2.5 py-0.5 text-[10.5px] font-semibold border"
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
                  <BellOff size={11} /> Focus Mode Active — Notifications Muted
                </span>
              )}
            </div>
            <p className="mt-0.5 text-xs" style={{ color: 'var(--color-muted)' }}>
              Organize recorded or NotebookLM lectures by Subject, Unit &amp; Chapter. Distraction-free playback mutes alerts automatically.
            </p>
          </div>

          <button
            type="button"
            className="btn btn-primary btn-sm gap-1.5"
            onClick={() => setAddModalOpen(true)}
            data-testid="add-lecture-btn"
          >
            <FolderPlus size={14} /> Add Lecture
          </button>
        </div>

        {/* Clean Filter Bar: Semester (RTU) -> Subject -> Unit -> Search */}
        <div className="mt-3 flex flex-wrap items-center gap-2">
          {trackMode === 'RTU' && (
            <select
              className="input text-xs py-1.5"
              value={semester === 'all' ? 'all' : String(semester)}
              onChange={e => {
                const v = e.target.value === 'all' ? 'all' : Number(e.target.value);
                setSemester(v);
                setSubjectId('all');
                setUnitId('all');
              }}
              aria-label="Filter by semester"
            >
              <option value="all">All Semesters</option>
              {semestersAvailable.map(sem => (
                <option key={sem} value={sem}>Semester {sem}</option>
              ))}
            </select>
          )}

          <select
            className="input text-xs py-1.5 max-w-[230px]"
            value={subjectId === 'all' ? 'all' : String(subjectId)}
            onChange={e => {
              const v = e.target.value === 'all' ? 'all' : Number(e.target.value);
              setSubjectId(v);
              setUnitId('all');
            }}
            aria-label="Filter by subject"
          >
            <option value="all">All Subjects</option>
            {filteredSubjects.map(s => (
              <option key={s.id} value={s.id}>
                {s.code ? `${s.code} · ` : ''}{s.name}
              </option>
            ))}
          </select>

          <select
            className="input text-xs py-1.5 max-w-[220px]"
            value={unitId === 'all' ? 'all' : String(unitId)}
            onChange={e => setUnitId(e.target.value === 'all' ? 'all' : Number(e.target.value))}
            disabled={!selectedSubject || selectedSubject.units.length === 0}
            aria-label="Filter by unit"
          >
            <option value="all">All Units</option>
            {selectedSubject?.units.map(u => (
              <option key={u.id} value={u.id}>
                Unit {u.number}: {u.title}
              </option>
            ))}
          </select>

          <div className="relative flex-1 min-w-[180px] max-w-[280px]">
            <Search size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-[var(--color-faint)]" />
            <input
              type="text"
              className="input w-full pl-8 py-1.5 text-xs"
              placeholder="Search chapter or lecture…"
              value={searchQuery}
              onChange={e => setSearchQuery(e.target.value)}
            />
          </div>

          <div className="ml-auto flex items-center gap-1 rounded-lg border p-0.5 text-[11px]"
            style={{ borderColor: 'var(--color-border)', background: 'var(--color-panel2)' }}>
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
        </div>
      </div>

      {/* Main Content: Player OR Grouped Library */}
      <div className="min-h-0 flex-1 overflow-y-auto p-6">
        {activeLecture ? (
          <LecturePlayerView
            lecture={activeLecture}
            onBack={() => setActiveLectureId(null)}
            onToggleWatched={() => void handleToggleWatched(activeLecture)}
            onProgressSaved={handleProgressSynced}
          />
        ) : filteredLectures.length === 0 ? (
          <EmptyState
            icon={<PlayCircle size={28} />}
            title={lectures.length === 0 ? 'No study lectures added yet' : 'No lectures match these filters'}
            description={
              lectures.length === 0
                ? `Add local .mp4, .webm, .mkv, or .mov lecture videos for your ${trackMode} subjects. Your original files remain untouched on disk.`
                : 'Try clearing one of the filters or add a new lecture to this chapter.'
            }
            action={(
              <button type="button" className="btn btn-primary btn-sm gap-1.5" onClick={() => setAddModalOpen(true)}>
                <FolderPlus size={14} /> Add Lecture
              </button>
            )}
          />
        ) : (
          <div className="mx-auto max-w-5xl space-y-6">
            {groupedBySubjectUnit.map(group => (
              <section
                key={`${group.header}-${group.subheader}`}
                className="rounded-xl border overflow-hidden"
                style={{ borderColor: 'var(--color-border)', background: 'var(--color-panel)' }}
              >
                <div
                  className="flex items-center justify-between border-b px-4 py-2.5"
                  style={{ borderColor: 'var(--color-border)', background: 'var(--color-panel2)' }}
                >
                  <div>
                    <div className="text-xs font-bold text-[var(--color-text)]">{group.header}</div>
                    <div className="text-[11px]" style={{ color: 'var(--color-muted)' }}>{group.subheader}</div>
                  </div>
                  <span className="text-[11px]" style={{ color: 'var(--color-faint)' }}>
                    {group.items.length} video{group.items.length === 1 ? '' : 's'}
                  </span>
                </div>

                <div className="divide-y" style={{ borderColor: 'var(--color-border)' }}>
                  {group.items.map(item => {
                    const pct =
                      item.duration_sec > 0
                        ? Math.min(100, Math.round((item.last_position_sec / item.duration_sec) * 100))
                        : 0;
                    return (
                      <div
                        key={item.id}
                        className="flex items-center gap-3 px-4 py-3 hover:bg-[var(--color-hover)] transition-colors"
                      >
                        <button
                          type="button"
                          onClick={() => setActiveLectureId(item.id)}
                          disabled={!item.file_exists}
                          className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border transition-colors"
                          style={{
                            borderColor: 'color-mix(in srgb, var(--color-accent) 40%, transparent)',
                            background: 'color-mix(in srgb, var(--color-accent) 12%, transparent)',
                            color: 'var(--color-accent)',
                          }}
                          title={item.file_exists ? 'Play lecture' : 'Video file missing at original path'}
                        >
                          <Play size={15} />
                        </button>

                        <div
                          className="min-w-0 flex-1 cursor-pointer"
                          onClick={() => {
                            if (item.file_exists) setActiveLectureId(item.id);
                          }}
                        >
                          <div className="flex items-center gap-2">
                            <span className="truncate text-[13px] font-semibold text-[var(--color-text)]">
                              {item.title}
                            </span>
                            <span className="rounded px-1.5 py-0.5 text-[10px] border border-[var(--color-border)] text-[var(--color-muted)]">
                              {item.chapter_name}
                            </span>
                            {!item.file_exists && (
                              <span className="rounded px-1.5 py-0.5 text-[10px] bg-red-500/15 text-red-300 border border-red-500/30">
                                Missing file
                              </span>
                            )}
                          </div>

                          <div className="mt-1 flex items-center gap-3 text-[11px]" style={{ color: 'var(--color-muted)' }}>
                            <span>
                              {item.last_position_sec > 0 && item.duration_sec > 0
                                ? `Resume ${formatDuration(item.last_position_sec)} / ${formatDuration(item.duration_sec)}`
                                : item.duration_sec > 0
                                  ? formatDuration(item.duration_sec)
                                  : 'Ready to watch'}
                            </span>
                            {pct > 0 && (
                              <div className="h-1.5 w-28 overflow-hidden rounded-full bg-white/10">
                                <div
                                  className="h-full rounded-full"
                                  style={{ width: `${pct}%`, background: item.is_watched ? '#10b981' : 'var(--color-accent)' }}
                                />
                              </div>
                            )}
                          </div>
                        </div>

                        <div className="flex items-center gap-1.5 shrink-0">
                          <button
                            type="button"
                            onClick={() => void handleToggleWatched(item)}
                            className={`btn btn-xs gap-1 ${item.is_watched ? 'text-emerald-400 border-emerald-500/30 bg-emerald-500/10' : 'btn-ghost'}`}
                            title={item.is_watched ? 'Marked as watched' : 'Mark as watched'}
                          >
                            {item.is_watched ? <CheckCircle2 size={13} /> : <Circle size={13} />}
                            <span>{item.is_watched ? 'Watched' : 'Mark Watched'}</span>
                          </button>

                          <button
                            type="button"
                            onClick={() => void handleDeleteLecture(item)}
                            className="btn btn-ghost btn-icon h-7 w-7 text-[var(--color-muted)] hover:text-red-400"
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
              </section>
            ))}
          </div>
        )}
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
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-white/10">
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
