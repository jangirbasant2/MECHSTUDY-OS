import React from 'react';
import ReactMarkdown from 'react-markdown';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';
import katex from 'katex';
import 'katex/dist/katex.min.css';
import {
  Play, Pause, SkipForward, SkipBack, Volume2, VolumeX, Download,
  Sparkles, Mic, MicOff, CheckCircle2, BookOpen,
  Trash2, Presentation, Loader2, HelpCircle, Sun, Moon, RotateCcw, Send,
} from 'lucide-react';
import { api } from '../lib/api';
import { useApp } from '../store';
import { Spinner } from './ui';
import { formatMathMarkdown } from '../lib/markdown';
import { SparkAudioEngine } from '../lib/sparkAudio';
import { buildBoardSheets, WhiteboardCanvas } from './WhiteboardCanvas';
import type { WhiteboardPencilCommand } from '../../../shared/whiteboardCommands';
import type {
  DocumentRow,
  TreeSubject,
  WhiteboardDoubtResponse,
  WhiteboardLessonRecord,
  WhiteboardTeachingPreset,
} from '../../../shared/types';

function KatexDisplay({ latex }: { latex: string }) {
  const html = React.useMemo(() => {
    const cleaned = String(latex || '').replace(/^\$\$|\$\$$/g, '').trim();
    try {
      return katex.renderToString(cleaned, { displayMode: true, throwOnError: false, trust: false });
    } catch {
      return cleaned;
    }
  }, [latex]);

  return (
    <div
      className="overflow-x-auto rounded-lg border border-sky-500/20 bg-slate-950/60 px-3 py-2 text-center text-sm text-sky-100"
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}

const SPEEDS = [0.75, 1, 1.25, 1.5];

export function WhiteboardTutorView() {
  const activeExamMode = useApp(s => s.activeExamMode);
  const appTheme = useApp(s => s.theme);
  const toast = useApp(s => s.toast);
  const openDocument = useApp(s => s.openDocument);
  const pendingWhiteboardLaunch = useApp(s => s.pendingWhiteboardLaunch);
  const clearPendingWhiteboardLaunch = useApp(s => s.clearPendingWhiteboardLaunch);

  const trackMode: 'RTU' | 'GATE' = activeExamMode === 'GATE' ? 'GATE' : 'RTU';

  const [subjects, setSubjects] = React.useState<TreeSubject[]>([]);
  const [activeSemester, setActiveSemester] = React.useState<number>(3);
  const [docs, setDocs] = React.useState<DocumentRow[]>([]);
  const [savedLessons, setSavedLessons] = React.useState<WhiteboardLessonRecord[]>([]);

  const [selectedSubjectId, setSelectedSubjectId] = React.useState<number | ''>('');
  const [selectedUnitNumber, setSelectedUnitNumber] = React.useState<number | ''>('');
  const [selectedTopicMode, setSelectedTopicMode] = React.useState<string>('__COMPLETE_UNIT__');
  const [customTopicInput, setCustomTopicInput] = React.useState('');
  const [selectedDocId, setSelectedDocId] = React.useState<number | ''>('');
  const [teachingPreset, setTeachingPreset] = React.useState<WhiteboardTeachingPreset>('bkp_gp_hybrid');
  const [generating, setGenerating] = React.useState(false);
  const [prefetchProgress, setPrefetchProgress] = React.useState<string | null>(null);
  const [studentPause, setStudentPause] = React.useState<{ secondsLeft: number; promptText: string } | null>(null);

  const [activeLesson, setActiveLesson] = React.useState<WhiteboardLessonRecord | null>(null);
  const [activeSheetIdx, setActiveSheetIdx] = React.useState(0);
  const [activeBeatIdx, setActiveBeatIdx] = React.useState(0);
  const [isPlaying, setIsPlaying] = React.useState(false);
  const [muted, setMuted] = React.useState(false);
  const [speed, setSpeed] = React.useState(1);
  const [lightSurface, setLightSurface] = React.useState<boolean>(() => {
    try {
      const saved = localStorage.getItem('wb.surfaceMode');
      if (saved === 'light') return true;
      if (saved === 'dark') return false;
    } catch {
      // ignore storage errors
    }
    return appTheme === 'light';
  });

  // Spark Live Voice ('Leda') + Hands-Free Doubt State
  const audioRef = React.useRef<SparkAudioEngine | null>(null);
  const [voiceStatus, setVoiceStatus] = React.useState<'disconnected' | 'connecting' | 'ready' | 'listening' | 'speaking' | 'error'>('disconnected');
  const [voiceNotice, setVoiceNotice] = React.useState<string | null>(null);
  const [liveCaptions, setLiveCaptions] = React.useState<string>('');
  const [heardStudentText, setHeardStudentText] = React.useState<string>('');

  // Doubt Overlay / Fallback Typed Doubt State
  const [doubtActive, setDoubtActive] = React.useState(false);
  const [doubtCommands, setDoubtCommands] = React.useState<WhiteboardPencilCommand[]>([]);
  const [typedDoubtOpen, setTypedDoubtOpen] = React.useState(false);
  const [doubtInput, setDoubtInput] = React.useState('');
  const [doubtLoading, setDoubtLoading] = React.useState(false);
  const [doubtAnswer, setDoubtAnswer] = React.useState<WhiteboardDoubtResponse | null>(null);

  // Checkpoint + Closing PYQ
  const [checkpointChoice, setCheckpointChoice] = React.useState('');
  const [checkpointRevealed, setCheckpointRevealed] = React.useState(false);
  const [pyqSolutionOpen, setPyqSolutionOpen] = React.useState(false);
  const [exportingPdf, setExportingPdf] = React.useState(false);

  // Beat-level synchronization barrier refs
  const lastNarratedKeyRef = React.useRef<string>('');
  const activeBeatKeyRef = React.useRef<string>('');
  const pencilDoneRef = React.useRef<boolean>(false);
  const voiceDoneRef = React.useRef<boolean>(false);
  const isPlayingRef = React.useRef<boolean>(false);
  const mutedRef = React.useRef<boolean>(false);
  const doubtActiveRef = React.useRef<boolean>(false);
  const turnWaiterRef = React.useRef<{ beatKey: string; resolve: () => void } | null>(null);
  const checkpointGateRef = React.useRef<{ hasGate: boolean }>({ hasGate: false });
  const completedPauseKeyRef = React.useRef<string>('');
  const studentPauseTimerRef = React.useRef<number | null>(null);

  const clearStudentPause = React.useCallback(() => {
    if (studentPauseTimerRef.current !== null) {
      window.clearInterval(studentPauseTimerRef.current);
      studentPauseTimerRef.current = null;
    }
    setStudentPause(null);
  }, []);

  const ensureAudioEngine = React.useCallback(() => {
    if (!audioRef.current) {
      audioRef.current = new SparkAudioEngine();
    }
    return audioRef.current;
  }, []);

  const stopAllAudio = React.useCallback(async () => {
    audioRef.current?.stopMicCapture();
    audioRef.current?.interruptPlayback();
    try {
      await api.sparkVoice.stop();
    } catch {
      // ignore
    }
  }, []);

  const loadMetadata = React.useCallback(async () => {
    try {
      const [tree, docList, lessons, aiCfg, prof] = await Promise.all([
        api.syllabus.tree(trackMode),
        api.library.list({}),
        api.whiteboard.list({ mode: trackMode }),
        api.ai.settings().catch(() => null),
        api.gamification.getProfile().catch(() => null),
      ]);
      const profSem = prof?.current_semester ? Number(prof.current_semester) : 3;
      setActiveSemester(profSem);
      if (aiCfg?.whiteboardTeachingPreset) {
        setTeachingPreset(aiCfg.whiteboardTeachingPreset);
      }
      const cleanTree = tree
        .filter(
          s => !s.isPractical && s.code !== '3ME1-02' && s.code !== '4ME1-02' && !/technical\s+communication/i.test(s.name),
        )
        .sort((a, b) => (a.semester ?? 99) - (b.semester ?? 99) || a.name.localeCompare(b.name));
      setSubjects(cleanTree);
      setDocs(docList.filter(d => d.available));
      setSavedLessons(lessons);
      if (!selectedSubjectId && cleanTree.length > 0) {
        const pref = cleanTree.find(s => s.semester === profSem) || cleanTree.find(s => s.semester === 3) || cleanTree[0];
        setSelectedSubjectId(pref.id);
        if (pref.units.length > 0) {
          setSelectedUnitNumber(pref.units[0].number);
        }
      }
      if (!activeLesson && lessons.length > 0) {
        setActiveLesson(lessons[0]);
      }
    } catch {
      // non-fatal
    }
  }, [trackMode]);

  React.useEffect(() => {
    void loadMetadata();
    return () => {
      audioRef.current?.dispose();
      void api.sparkVoice.stop().catch(() => {});
    };
  }, [loadMetadata]);

  // Keep whiteboard surface synced to app theme unless user chose an explicit board override
  React.useEffect(() => {
    try {
      if (!localStorage.getItem('wb.surfaceMode')) {
        setLightSurface(appTheme === 'light');
      }
    } catch {
      setLightSurface(appTheme === 'light');
    }
  }, [appTheme]);

  // Subscribe to Gemini Live API ('Leda') PCM + transcript + turn completion + doubt sketch events
  React.useEffect(() => {
    const unsub = api.sparkVoice.onEvent((ev) => {
      const engine = ensureAudioEngine();
      if (ev.status) setVoiceStatus(ev.status);

      if (ev.type === 'audio' && ev.pcmBase64) {
        setVoiceNotice(null);
        engine.enqueuePcm24Chunk(ev.pcmBase64, ev.sampleRate || 24000);
      } else if (ev.type === 'interrupted') {
        engine.interruptPlayback();
      } else if (ev.type === 'turnComplete') {
        if (turnWaiterRef.current) {
          turnWaiterRef.current.resolve();
          turnWaiterRef.current = null;
        }
      } else if (ev.type === 'inputTranscript' && ev.text) {
        setHeardStudentText(prev => (prev ? `${prev} ${ev.text}`.slice(-180) : ev.text!));
      } else if (ev.type === 'outputTranscript' && ev.text) {
        setLiveCaptions(prev => (prev ? `${prev} ${ev.text}`.slice(-240) : ev.text!));
      } else if (ev.type === 'doubtCommands') {
        if (ev.commands && ev.commands.length > 0) {
          setDoubtCommands(ev.commands);
        }
        if (ev.resumeSuggested) {
          void handleResumeFromDoubt();
        }
      } else if (ev.type === 'error' && ev.error) {
        setVoiceNotice(ev.error);
        if (turnWaiterRef.current) {
          turnWaiterRef.current.resolve();
          turnWaiterRef.current = null;
        }
      }
    });
    return unsub;
  }, [ensureAudioEngine]);

  React.useEffect(() => {
    isPlayingRef.current = isPlaying;
  }, [isPlaying]);

  React.useEffect(() => {
    mutedRef.current = muted;
    audioRef.current?.setMuted(muted);
  }, [muted]);

  React.useEffect(() => {
    doubtActiveRef.current = doubtActive;
  }, [doubtActive]);

  React.useEffect(() => {
    audioRef.current?.setPlaybackRate(speed);
  }, [speed]);

  // Hands-free Spacebar shortcut: toggle Live Voice Doubt / Resume Unit Lesson when not typing in an input
  React.useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.code !== 'Space' || !activeLesson) return;
      const tag = (e.target as HTMLElement | null)?.tagName?.toLowerCase();
      if (tag === 'input' || tag === 'textarea' || tag === 'select' || (e.target as HTMLElement | null)?.isContentEditable) {
        return;
      }
      e.preventDefault();
      if (doubtActive) {
        void handleResumeFromDoubt();
      } else {
        void handleStartLiveVoiceDoubt();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [activeLesson, doubtActive]);

  const semesterGroups = React.useMemo(() => {
    if (trackMode !== 'RTU') return [];
    const bySem = new Map<number, TreeSubject[]>();
    for (const s of subjects) {
      const sem = s.semester ?? 0;
      const arr = bySem.get(sem) || [];
      arr.push(s);
      bySem.set(sem, arr);
    }
    return Array.from(bySem.entries()).sort((a, b) => {
      if (a[0] === activeSemester) return -1;
      if (b[0] === activeSemester) return 1;
      return a[0] - b[0];
    });
  }, [subjects, trackMode, activeSemester]);

  const currentSubject = React.useMemo(
    () => subjects.find(s => s.id === selectedSubjectId) || null,
    [subjects, selectedSubjectId],
  );

  React.useEffect(() => {
    if (currentSubject && currentSubject.units.length > 0) {
      const hasCurrUnit = currentSubject.units.some(u => u.number === Number(selectedUnitNumber));
      if (!hasCurrUnit) {
        setSelectedUnitNumber(currentSubject.units[0].number);
      }
    }
  }, [currentSubject, selectedUnitNumber]);

  const unitTopics = React.useMemo(() => {
    if (!currentSubject || !selectedUnitNumber) return [];
    const u = currentSubject.units.find(x => x.number === Number(selectedUnitNumber));
    return u ? u.topics : [];
  }, [currentSubject, selectedUnitNumber]);

  const handleGenerateLesson = React.useCallback(
    async (override?: {
      mode?: 'RTU' | 'GATE';
      subjectId?: number | null;
      subjectName?: string;
      unitNumber?: number | null;
      topicTitle?: string;
      documentId?: number | null;
      completeUnit?: boolean;
    }) => {
      const targetSubjectId = override?.subjectId !== undefined ? override.subjectId : selectedSubjectId ? Number(selectedSubjectId) : null;
      const targetSubjectName = override?.subjectName ?? currentSubject?.name;
      const targetUnitNum = override?.unitNumber !== undefined ? override.unitNumber : selectedUnitNumber ? Number(selectedUnitNumber) : null;
      const isCompleteUnit =
        override?.completeUnit !== undefined
          ? override.completeUnit
          : !override?.topicTitle && selectedTopicMode === '__COMPLETE_UNIT__' && Boolean(targetUnitNum);

      const singleTopicTitle =
        override?.topicTitle ||
        customTopicInput.trim() ||
        (selectedTopicMode !== '__COMPLETE_UNIT__' ? selectedTopicMode : '');

      if (!isCompleteUnit && !singleTopicTitle) {
        toast('Select a Unit or enter a Topic to start the Pencil Whiteboard lesson.', 'error');
        return;
      }

      await stopAllAudio();
      clearStudentPause();
      completedPauseKeyRef.current = '';
      setIsPlaying(false);
      setDoubtActive(false);
      setDoubtCommands([]);
      setDoubtAnswer(null);
      setPrefetchProgress(null);
      setGenerating(true);

      try {
        const created = await api.whiteboard.generate({
          mode: override?.mode ?? trackMode,
          subjectId: targetSubjectId,
          subjectName: targetSubjectName,
          unitNumber: targetUnitNum,
          topicTitle: singleTopicTitle || `Unit ${targetUnitNum || 1}`,
          documentId: override?.documentId !== undefined ? override.documentId : selectedDocId ? Number(selectedDocId) : null,
          completeUnit: isCompleteUnit,
          moduleIndex: isCompleteUnit ? 0 : undefined,
          preset: teachingPreset,
        });

        lastNarratedKeyRef.current = '';
        activeBeatKeyRef.current = '';
        pencilDoneRef.current = false;
        voiceDoneRef.current = false;
        setActiveLesson(created);
        setActiveSheetIdx(0);
        setActiveBeatIdx(0);
        setCheckpointChoice('');
        setCheckpointRevealed(false);
        setPyqSolutionOpen(false);
        setLiveCaptions('');
        setSavedLessons(prev => [created, ...prev.filter(l => l.id !== created.id)]);
        setIsPlaying(true);
        toast(`Pencil Whiteboard ready: ${created.lesson.title}`, 'success');

        // Progressive background prefetch for remaining pedagogical acts (7-12 sheets + Verified Solved PYQ)
        const totalMods = created.lesson.unitPlan?.totalModules ?? 1;
        if (totalMods > 1) {
          void (async () => {
            for (let m = 1; m < totalMods; m++) {
              setPrefetchProgress(`Prefetching Lesson Act ${m + 1}/${totalMods} (derivations & PYQs)…`);
              try {
                const updated = await api.whiteboard.generate({
                  mode: override?.mode ?? trackMode,
                  subjectId: targetSubjectId,
                  subjectName: targetSubjectName,
                  unitNumber: targetUnitNum,
                  topicTitle: created.topic_title,
                  documentId: override?.documentId !== undefined ? override.documentId : selectedDocId ? Number(selectedDocId) : null,
                  completeUnit: isCompleteUnit,
                  moduleIndex: m,
                  existingLessonId: created.id,
                  preset: teachingPreset,
                });
                setActiveLesson(curr => (curr?.id === created.id ? updated : curr));
                setSavedLessons(prev => prev.map(l => (l.id === created.id ? updated : l)));
              } catch {
                // ignore background prefetch failures non-fatally
              }
            }
            setPrefetchProgress(null);
          })();
        }
      } catch (err: any) {
        toast(err?.message || 'Could not generate Pencil Whiteboard lesson', 'error');
      } finally {
        setGenerating(false);
      }
    },
    [selectedSubjectId, currentSubject, selectedUnitNumber, selectedTopicMode, customTopicInput, selectedDocId, trackMode, teachingPreset, stopAllAudio, clearStudentPause, toast],
  );

  // Consume deep link from Lectures or PDF Reader ("Teach on Whiteboard")
  React.useEffect(() => {
    if (!pendingWhiteboardLaunch) return;
    const launch = pendingWhiteboardLaunch;
    clearPendingWhiteboardLaunch();
    if (launch.subjectId) setSelectedSubjectId(launch.subjectId);
    if (launch.unitNumber) setSelectedUnitNumber(launch.unitNumber);
    if (launch.documentId) setSelectedDocId(launch.documentId);
    if (launch.topicTitle) {
      setSelectedTopicMode(launch.topicTitle);
      setCustomTopicInput(launch.topicTitle);
    }
    if (launch.autoStart !== false && launch.topicTitle) {
      void handleGenerateLesson({ ...launch, completeUnit: false });
    }
  }, [pendingWhiteboardLaunch, clearPendingWhiteboardLaunch, handleGenerateLesson]);

  const segments = React.useMemo(() => activeLesson?.lesson.segments || [], [activeLesson]);
  const sheets = React.useMemo(() => buildBoardSheets(segments), [segments]);
  const currentSheet = sheets[activeSheetIdx] || sheets[0] || { sheetIndex: 0, segmentIdx: 0, title: '', commands: [], beats: [] };
  const currentSegment = segments[currentSheet.segmentIdx] || segments[0] || null;
  const currentBeats = currentSheet.beats || [];
  const currentBeat = activeBeatIdx < currentBeats.length ? currentBeats[activeBeatIdx] : null;
  const targetBeatDurationMs = React.useMemo(() => {
    const line = currentBeat?.spoken_line || currentSegment?.narration || '';
    const words = line.trim().split(/\s+/).filter(Boolean).length;
    return Math.max(2200, Math.min(12500, Math.round((words / 2.3) * 1000)));
  }, [currentBeat, currentSegment]);

  React.useEffect(() => {
    checkpointGateRef.current = {
      hasGate: Boolean(currentSegment?.checkpoint && !checkpointRevealed),
    };
  }, [currentSegment, checkpointRevealed]);

  const performAdvance = React.useCallback(() => {
    if (!isPlayingRef.current || doubtActiveRef.current) return;
    clearStudentPause();
    if (activeBeatIdx + 1 < currentBeats.length) {
      setActiveBeatIdx(activeBeatIdx + 1);
    } else if (activeSheetIdx + 1 < sheets.length) {
      if (checkpointGateRef.current.hasGate) {
        setIsPlaying(false);
        return;
      }
      setCheckpointChoice('');
      setCheckpointRevealed(false);
      setActiveSheetIdx(activeSheetIdx + 1);
      setActiveBeatIdx(0);
    } else {
      setIsPlaying(false);
    }
  }, [activeBeatIdx, activeSheetIdx, currentBeats.length, sheets.length, clearStudentPause]);

  const advanceBeatOrSheet = React.useCallback(
    (expectedKey: string) => {
      if (!isPlayingRef.current || doubtActiveRef.current || activeBeatKeyRef.current !== expectedKey) {
        return;
      }
      if (!pencilDoneRef.current || !voiceDoneRef.current) {
        return;
      }

      const pauseAction = currentBeat?.pencil_actions.find(
        (c): c is { op: 'pause_for_student'; seconds: number; promptText: string } => c.op === 'pause_for_student',
      );
      if (pauseAction && completedPauseKeyRef.current !== expectedKey) {
        completedPauseKeyRef.current = expectedKey;
        clearStudentPause();
        let remaining = pauseAction.seconds;
        setStudentPause({ secondsLeft: remaining, promptText: pauseAction.promptText });
        studentPauseTimerRef.current = window.setInterval(() => {
          remaining -= 1;
          if (remaining <= 0) {
            performAdvance();
          } else {
            setStudentPause(prev => (prev ? { ...prev, secondsLeft: remaining } : null));
          }
        }, 1000);
        return;
      }

      performAdvance();
    },
    [currentBeat, clearStudentPause, performAdvance],
  );

  React.useEffect(() => clearStudentPause, [clearStudentPause]);

  const handleBeatPencilComplete = React.useCallback(
    (sheetIdx: number, beatIdx: number) => {
      if (!activeLesson) return;
      const key = `${activeLesson.id}:${sheetIdx}:${beatIdx}`;
      if (activeBeatKeyRef.current !== key) return;
      pencilDoneRef.current = true;
      advanceBeatOrSheet(key);
    },
    [activeLesson, advanceBeatOrSheet],
  );

  // Strict 1-to-1 Beat Synchronization: Beat i+1 waits for BOTH Beat i Voice AND Beat i Pencil Drawing
  React.useEffect(() => {
    if (!isPlaying || !activeLesson || doubtActive) return;

    if (!currentBeat) {
      if (currentBeats.length > 0 && activeBeatIdx >= currentBeats.length) {
        setActiveBeatIdx(0);
      }
      return;
    }

    const beatKey = `${activeLesson.id}:${activeSheetIdx}:${activeBeatIdx}`;
    activeBeatKeyRef.current = beatKey;
    if (lastNarratedKeyRef.current === beatKey) return;
    lastNarratedKeyRef.current = beatKey;

    pencilDoneRef.current = false;
    voiceDoneRef.current = false;

    const spoken = (currentBeat.spoken_line || currentSegment?.narration || '').trim();
    if (spoken) {
      setLiveCaptions(spoken);
    }

    if (muted || !spoken) {
      voiceDoneRef.current = true;
      advanceBeatOrSheet(beatKey);
      return;
    }

    let cancelled = false;
    const engine = ensureAudioEngine();
    const safetyTurnMs = Math.max(8500, targetBeatDurationMs + 5500);

    const runBeatVoice = async () => {
      try {
        const turnPromise = new Promise<void>((resolve) => {
          turnWaiterRef.current = { beatKey, resolve };
        });

        await api.sparkVoice.narrate({
          text: spoken,
          subjectName: activeLesson.subject_name,
          unitNumber: activeLesson.unit_number,
          topicTitle: activeLesson.topic_title,
          stepTitle: currentSegment?.title,
        });
        setVoiceNotice(null);

        await Promise.race([
          turnPromise,
          new Promise<void>((resolve) => window.setTimeout(resolve, safetyTurnMs)),
        ]);

        if (!cancelled && activeBeatKeyRef.current === beatKey) {
          await engine.waitForPlaybackDrain(
            () => cancelled || activeBeatKeyRef.current !== beatKey || !isPlayingRef.current || mutedRef.current || doubtActiveRef.current,
            20000,
          );
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!cancelled) {
          setVoiceNotice(
            msg.includes('API Key')
              ? 'Muted Leda Voice (add Gemini API key in Settings -> Reader & AI for live audio; visual pencil continues).'
              : msg,
          );
          await new Promise<void>((resolve) => window.setTimeout(resolve, Math.min(3500, targetBeatDurationMs)));
        }
      } finally {
        if (turnWaiterRef.current?.beatKey === beatKey) {
          turnWaiterRef.current = null;
        }
        if (!cancelled && activeBeatKeyRef.current === beatKey) {
          voiceDoneRef.current = true;
          advanceBeatOrSheet(beatKey);
        }
      }
    };

    void runBeatVoice();
    return () => {
      cancelled = true;
      if (turnWaiterRef.current?.beatKey === beatKey) {
        turnWaiterRef.current = null;
      }
    };
  }, [
    isPlaying,
    activeLesson,
    activeSheetIdx,
    activeBeatIdx,
    currentBeat,
    currentBeats.length,
    currentSegment,
    muted,
    doubtActive,
    targetBeatDurationMs,
    ensureAudioEngine,
    advanceBeatOrSheet,
  ]);

  // If user mutes mid-beat, immediately satisfy the voice barrier cleanly
  React.useEffect(() => {
    if (muted && isPlaying && activeBeatKeyRef.current) {
      voiceDoneRef.current = true;
      if (turnWaiterRef.current) {
        turnWaiterRef.current.resolve();
        turnWaiterRef.current = null;
      }
      advanceBeatOrSheet(activeBeatKeyRef.current);
    }
  }, [muted, isPlaying, advanceBeatOrSheet]);

  const handleReconnectVoice = React.useCallback(async () => {
    if (!activeLesson) return;
    setVoiceNotice(null);
    setVoiceStatus('connecting');
    try {
      await api.sparkVoice.connect({
        mode: 'narrate',
        subjectName: activeLesson.subject_name,
        unitNumber: activeLesson.unit_number,
        topicTitle: activeLesson.topic_title,
        stepTitle: currentSegment?.title,
        stepNarration: currentBeat?.spoken_line || currentSegment?.narration,
      });
      setVoiceNotice(null);
      if (isPlaying) {
        lastNarratedKeyRef.current = '';
        setIsPlaying(false);
        window.setTimeout(() => setIsPlaying(true), 40);
      }
      toast('Spark Leda Voice connected!', 'success');
    } catch (err: any) {
      const msg = err?.message || 'Could not reconnect Gemini Live Leda voice';
      setVoiceStatus('error');
      setVoiceNotice(msg);
      toast(msg, 'error');
    }
  }, [activeLesson, currentSegment, currentBeat, isPlaying, toast]);

  // Hands-Free "Ask Doubt (Live Voice)" start
  const handleStartLiveVoiceDoubt = async () => {
    if (!activeLesson || !currentSegment) {
      toast('Start or select a whiteboard lesson first to ask a live voice doubt.', 'info');
      return;
    }

    setIsPlaying(false);
    setDoubtActive(true);
    setHeardStudentText('');
    setLiveCaptions('Listening via Leda Live Voice… speak your doubt aloud.');
    setDoubtAnswer(null);

    const engine = ensureAudioEngine();
    engine.interruptPlayback();

    try {
      await api.sparkVoice.connect({
        mode: 'doubt',
        subjectName: activeLesson.subject_name,
        unitNumber: activeLesson.unit_number,
        topicTitle: activeLesson.topic_title,
        stepTitle: currentSegment.title,
        stepNarration: currentSegment.narration,
      });
      await engine.startMicCapture((b64) => {
        void api.sparkVoice.pushAudio(b64);
      });
      setVoiceNotice(null);
    } catch (err: any) {
      const msg = err?.message || 'Live mic voice requires Gemini API key + mic permission.';
      setVoiceNotice(msg);
      setTypedDoubtOpen(true);
      toast('Live mic unavailable — you can type your doubt below cleanly.', 'info');
    }
  };

  const handleResumeFromDoubt = async () => {
    audioRef.current?.stopMicCapture();
    try {
      await api.sparkVoice.endAudio();
      await api.sparkVoice.stop();
    } catch {
      // ignore
    }
    setDoubtActive(false);
    setDoubtCommands([]);
    setDoubtAnswer(null);
    lastNarratedKeyRef.current = '';
    setIsPlaying(true);
  };

  // Fallback typed doubt solver (OpenRouter + corner pencil sketch)
  const handleTypedDoubt = async () => {
    if (!activeLesson || !currentSegment || !doubtInput.trim()) return;
    setIsPlaying(false);
    setDoubtLoading(true);
    try {
      const ans = await api.whiteboard.answerDoubt({
        lessonId: activeLesson.id,
        topicTitle: activeLesson.topic_title,
        subjectName: activeLesson.subject_name,
        stepTitle: currentSegment.title,
        stepNarration: currentSegment.narration,
        doubt: doubtInput.trim(),
        documentId: activeLesson.document_id,
      });
      setDoubtAnswer(ans);
      setDoubtInput('');
      if (ans.commands && ans.commands.length > 0) {
        setDoubtCommands(ans.commands);
      }
      if (!muted && ans.spokenSummary) {
        void api.sparkVoice
          .narrate({
            text: ans.spokenSummary,
            subjectName: activeLesson.subject_name,
            unitNumber: activeLesson.unit_number,
            topicTitle: activeLesson.topic_title,
            stepTitle: 'Doubt Clarification',
          })
          .catch(() => {});
      }
    } catch (err: any) {
      toast(err?.message || 'Could not resolve doubt', 'error');
    } finally {
      setDoubtLoading(false);
    }
  };

  const handleExportPdf = async () => {
    if (!activeLesson) return;
    setExportingPdf(true);
    try {
      const cleanName = activeLesson.topic_title.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 36);
      const savePath = await api.whiteboard.pickSavePath(`Whiteboard_${cleanName || 'Lesson'}.pdf`);
      if (!savePath) return;
      const res = await api.whiteboard.exportPdf(activeLesson.id, savePath);
      toast(`Exported ${res.pages}-page vector whiteboard PDF cleanly!`, 'success');
    } catch (err: any) {
      toast(err?.message || 'Export failed', 'error');
    } finally {
      setExportingPdf(false);
    }
  };

  const handleDeleteSaved = async (id: number) => {
    try {
      await api.whiteboard.delete(id);
      setSavedLessons(prev => prev.filter(l => l.id !== id));
      if (activeLesson?.id === id) {
        setActiveLesson(null);
        setIsPlaying(false);
      }
      toast('Saved lesson deleted', 'info');
    } catch (err: any) {
      toast(err?.message || 'Delete failed', 'error');
    }
  };

  return (
    <div className="flex h-full min-h-0 overflow-hidden" data-testid="whiteboard-tutor-view">
      {/* Left Sidebar: Saved Offline Replay Lessons */}
      <aside
        className="hidden lg:flex w-64 shrink-0 flex-col border-r"
        style={{ borderColor: 'var(--color-border)', background: 'var(--color-panel)' }}
      >
        <div className="border-b px-3 py-2.5 flex items-center justify-between" style={{ borderColor: 'var(--color-border)' }}>
          <span className="text-[11px] font-bold uppercase tracking-wider" style={{ color: 'var(--color-faint)' }}>
            Saved Pencil Boards
          </span>
          <span className="badge badge-accent text-[10px]">{savedLessons.length}</span>
        </div>

        <div className="flex-1 overflow-y-auto p-2 space-y-1.5">
          {savedLessons.length === 0 ? (
            <div className="p-3 text-center text-[11px]" style={{ color: 'var(--color-muted)' }}>
              Pick Subject &amp; Unit to generate your first live pencil-drawn lesson.
            </div>
          ) : (
            savedLessons.map(item => {
              const selected = activeLesson?.id === item.id;
              return (
                <div
                  key={item.id}
                  onClick={() => {
                    void stopAllAudio();
                    setIsPlaying(false);
                    lastNarratedKeyRef.current = '';
                    activeBeatKeyRef.current = '';
                    setActiveLesson(item);
                    setActiveSheetIdx(0);
                    setActiveBeatIdx(0);
                    setCheckpointChoice('');
                    setCheckpointRevealed(false);
                    setDoubtCommands([]);
                    setDoubtAnswer(null);
                    setPyqSolutionOpen(false);
                  }}
                  className="group flex cursor-pointer items-start justify-between gap-1.5 rounded-lg border px-2.5 py-2 transition-all"
                  style={{
                    borderColor: selected ? 'var(--color-accent)' : 'transparent',
                    background: selected ? 'color-mix(in srgb, var(--color-accent) 12%, transparent)' : 'var(--color-panel2)',
                  }}
                >
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-[11.5px] font-semibold">{item.title}</div>
                    <div className="truncate text-[10px]" style={{ color: 'var(--color-muted)' }}>
                      {item.subject_name} {item.unit_number ? `· Unit ${item.unit_number}` : ''}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      void handleDeleteSaved(item.id);
                    }}
                    className="opacity-0 group-hover:opacity-100 p-1 text-rose-400 hover:text-rose-300"
                    title="Delete lesson"
                  >
                    <Trash2 size={12} />
                  </button>
                </div>
              );
            })
          )}
        </div>
      </aside>

      {/* Main Stage */}
      <div className="flex flex-1 min-w-0 flex-col overflow-hidden">
        {/* Compact 2-Click Curriculum Launcher Bar */}
        <div
          className="border-b px-3 py-2.5 flex flex-wrap items-center gap-2 max-w-full"
          style={{ borderColor: 'var(--color-border)', background: 'var(--color-panel)' }}
          data-testid="whiteboard-toolbar"
        >
          <select
            className="select text-xs min-w-[160px] max-w-[230px] flex-1 sm:flex-none"
            value={selectedSubjectId}
            onChange={(e) => {
              setSelectedSubjectId(e.target.value ? Number(e.target.value) : '');
              setSelectedTopicMode('__COMPLETE_UNIT__');
              setCustomTopicInput('');
            }}
            data-testid="whiteboard-subject-select"
          >
            {trackMode === 'RTU' && semesterGroups.length > 0
              ? semesterGroups.map(([sem, semSubjects]) => (
                  <optgroup
                    key={sem}
                    label={
                      sem > 0
                        ? sem === activeSemester
                          ? `Semester ${sem} (Active)`
                          : `Semester ${sem}`
                        : 'Other Subjects'
                    }
                  >
                    {semSubjects.map(s => (
                      <option key={s.id} value={s.id}>
                        {s.code ? `${s.code} · ` : ''}{s.name}
                      </option>
                    ))}
                  </optgroup>
                ))
              : subjects.map(s => (
                  <option key={s.id} value={s.id}>
                    {s.code ? `${s.code} · ` : ''}{s.name}
                  </option>
                ))}
          </select>

          <select
            className="select text-xs min-w-[150px] max-w-[205px] flex-1 sm:flex-none"
            value={selectedUnitNumber}
            onChange={(e) => {
              setSelectedUnitNumber(e.target.value ? Number(e.target.value) : '');
              setSelectedTopicMode('__COMPLETE_UNIT__');
            }}
            data-testid="whiteboard-unit-select"
          >
            {(currentSubject?.units || []).map(u => (
              <option key={u.id} value={u.number}>
                Unit {u.number}: {u.title} ({u.topics.length} topics)
              </option>
            ))}
          </select>

          <select
            className="select text-xs min-w-[160px] max-w-[215px] flex-1 sm:flex-none"
            value={selectedTopicMode}
            onChange={(e) => {
              setSelectedTopicMode(e.target.value);
              setCustomTopicInput(e.target.value === '__COMPLETE_UNIT__' ? '' : e.target.value);
            }}
            data-testid="whiteboard-topic-select"
          >
            <option value="__COMPLETE_UNIT__">Complete Unit — All Topics ({unitTopics.length})</option>
            {unitTopics.map((t, i) => (
              <option key={t.id || i} value={t.title}>
                {t.title}
              </option>
            ))}
          </select>

          <input
            type="text"
            className="input flex-1 min-w-[130px] max-w-[240px] text-xs"
            placeholder="Or enter a specific topic…"
            value={customTopicInput}
            onChange={(e) => setCustomTopicInput(e.target.value)}
            data-testid="whiteboard-topic-input"
          />

          <select
            className="select text-xs min-w-[135px] max-w-[175px]"
            value={selectedDocId}
            onChange={(e) => setSelectedDocId(e.target.value ? Number(e.target.value) : '')}
            title="Optional source notes (text indexed only — zero images pasted)"
            data-testid="whiteboard-doc-select"
          >
            <option value="">Auto Notes Lookup</option>
            {docs.slice(0, 60).map(d => (
              <option key={d.id} value={d.id}>
                {d.filename}
              </option>
            ))}
          </select>

          <select
            className="select text-xs min-w-[140px] max-w-[170px]"
            value={teachingPreset}
            onChange={(e) => {
              const next = e.target.value as WhiteboardTeachingPreset;
              setTeachingPreset(next);
              void api.ai.updateSettings({ whiteboardTeachingPreset: next });
            }}
            title="Teaching Persona Style"
            data-testid="whiteboard-preset-select"
          >
            <option value="bkp_gp_hybrid">BKP + GP Sir (Default)</option>
            <option value="pure_gate">Pure GATE Prof</option>
            <option value="custom">Custom Style</option>
          </select>

          <button
            type="button"
            className="btn btn-primary btn-sm gap-1.5 shrink-0"
            onClick={() => void handleGenerateLesson()}
            disabled={generating}
            data-testid="whiteboard-generate-btn"
          >
            {generating ? <Spinner size={13} /> : <Presentation size={14} />}
            <span>{generating ? 'Sketching Lesson…' : selectedTopicMode === '__COMPLETE_UNIT__' && !customTopicInput.trim() ? 'Teach Complete Unit' : 'Teach on Whiteboard'}</span>
          </button>
        </div>

        {/* Interactive Board Area */}
        <div className="flex-1 overflow-y-auto p-4">
          {!activeLesson ? (
            <div className="mx-auto max-w-2xl py-12 text-center space-y-4">
              <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-2xl bg-sky-500/15 text-sky-400">
                <Presentation size={28} />
              </div>
              <h2 className="text-lg font-bold">AI Pencil-Animated Whiteboard &amp; Leda Live Voice</h2>
              <p className="text-xs leading-relaxed" style={{ color: 'var(--color-muted)' }}>
                Pick a <strong>Subject</strong> and <strong>Unit</strong> above, then click <strong>Teach Complete Unit</strong>. OpenRouter scripts step-by-step vector drawings and KaTeX derivations from scratch (zero PDF image pasting), animated by a live pencil synced with Gemini Live <strong>Leda</strong> voice and hands-free <strong>Ask Doubt</strong> interruption.
              </p>
            </div>
          ) : (
            <div className="mx-auto max-w-6xl space-y-3">
              {/* Board Header + Voice / Surface Toolbar */}
              <div
                className="flex flex-wrap items-center justify-between gap-2 rounded-xl border px-4 py-2.5"
                style={{ borderColor: 'var(--color-border)', background: 'var(--color-panel)' }}
              >
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="truncate text-sm font-bold">{activeLesson.lesson.title}</h2>
                    {currentSheet.pyqVerified && (
                      <span
                        className="inline-flex items-center gap-1 rounded bg-emerald-500/15 border border-emerald-500/35 px-2 py-0.5 text-[10px] font-semibold text-emerald-300"
                        data-testid="whiteboard-pyq-verified-badge"
                      >
                        <CheckCircle2 size={11} />
                        Verified Answer ✓{currentSheet.pyqSourceBadge ? ` · ${currentSheet.pyqSourceBadge}` : ''}
                      </span>
                    )}
                    {activeLesson.lesson.unitPlan?.completeUnitMode && (
                      <span className="rounded bg-sky-500/15 px-2 py-0.5 text-[10px] font-semibold text-sky-300">
                        Complete Unit ({activeLesson.lesson.unitPlan.loadedModules}/{activeLesson.lesson.unitPlan.totalModules} modules)
                      </span>
                    )}
                    {prefetchProgress && (
                      <span className="inline-flex items-center gap-1 text-[10px] text-amber-300">
                        <Loader2 size={11} className="animate-spin" /> {prefetchProgress}
                      </span>
                    )}
                  </div>
                  <div className="mt-0.5 flex flex-wrap items-center gap-2 text-[11px]" style={{ color: 'var(--color-muted)' }}>
                    <span>{activeLesson.subject_name}</span>
                    <span>
                      · Sheet {activeSheetIdx + 1}/{sheets.length} ({currentSheet.title})
                      {currentBeats.length > 0 ? ` · Beat ${Math.min(activeBeatIdx + 1, currentBeats.length)}/${currentBeats.length}` : ''}
                    </span>
                    {activeLesson.lesson.sourceDoc && (
                      <button
                        type="button"
                        className="inline-flex items-center gap-1 text-cyan-400 hover:underline"
                        onClick={() =>
                          openDocument(
                            activeLesson.lesson.sourceDoc!.documentId,
                            activeLesson.lesson.sourceDoc!.pages[0] || 1,
                          )
                        }
                      >
                        <BookOpen size={11} />
                        {activeLesson.lesson.sourceDoc.filename}
                      </button>
                    )}
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    className="btn btn-sm btn-primary gap-1"
                    onClick={() => {
                      if (doubtActive) {
                        void handleResumeFromDoubt();
                      } else if (isPlaying) {
                        audioRef.current?.interruptPlayback();
                        clearStudentPause();
                        setIsPlaying(false);
                      } else {
                        lastNarratedKeyRef.current = '';
                        if (activeBeatIdx >= currentBeats.length) {
                          setActiveBeatIdx(0);
                        }
                        setIsPlaying(true);
                      }
                    }}
                    data-testid="whiteboard-play-pause"
                  >
                    {isPlaying ? <Pause size={13} /> : <Play size={13} />}
                    <span>{isPlaying ? 'Pause' : 'Play'}</span>
                  </button>

                  <button
                    type="button"
                    className="btn btn-sm btn-ghost"
                    onClick={() => {
                      audioRef.current?.interruptPlayback();
                      setIsPlaying(false);
                      lastNarratedKeyRef.current = '';
                      const prevIdx = Math.max(0, activeSheetIdx - 1);
                      setActiveSheetIdx(prevIdx);
                      setActiveBeatIdx(sheets[prevIdx]?.beats?.length || 0);
                    }}
                    disabled={activeSheetIdx === 0}
                    title="Previous Sheet"
                  >
                    <SkipBack size={13} />
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm btn-ghost"
                    onClick={() => {
                      audioRef.current?.interruptPlayback();
                      setIsPlaying(false);
                      lastNarratedKeyRef.current = '';
                      const nextIdx = Math.min(sheets.length - 1, activeSheetIdx + 1);
                      setActiveSheetIdx(nextIdx);
                      setActiveBeatIdx(0);
                    }}
                    disabled={activeSheetIdx >= sheets.length - 1}
                    title="Next Sheet"
                  >
                    <SkipForward size={13} />
                  </button>

                  <button
                    type="button"
                    className="btn btn-sm btn-ghost"
                    onClick={() => {
                      audioRef.current?.interruptPlayback();
                      lastNarratedKeyRef.current = '';
                      setIsPlaying(false);
                      setActiveBeatIdx(0);
                      window.setTimeout(() => setIsPlaying(true), 25);
                    }}
                    title="Replay this sheet beat-by-beat"
                  >
                    <RotateCcw size={13} />
                  </button>

                  <select
                    className="select text-[11px] py-1"
                    value={speed}
                    onChange={(e) => setSpeed(Number(e.target.value))}
                  >
                    {SPEEDS.map(sp => (
                      <option key={sp} value={sp}>{sp}x Speed</option>
                    ))}
                  </select>

                  <button
                    type="button"
                    className="btn btn-sm btn-ghost"
                    onClick={() => setMuted(m => !m)}
                    title={muted ? 'Unmute Leda Live Voice' : 'Mute Leda Live Voice'}
                  >
                    {muted ? <VolumeX size={14} className="text-rose-400" /> : <Volume2 size={14} className="text-emerald-400" />}
                  </button>

                  <button
                    type="button"
                    className="btn btn-sm btn-ghost gap-1"
                    onClick={() => {
                      setLightSurface(v => {
                        const next = !v;
                        try {
                          localStorage.setItem('wb.surfaceMode', next ? 'light' : 'dark');
                        } catch {
                          // ignore
                        }
                        return next;
                      });
                    }}
                    title={lightSurface ? 'Switch to Dark Board (Chalkboard)' : 'Switch to White Board'}
                    data-testid="whiteboard-theme-toggle"
                  >
                    {lightSurface ? <Moon size={14} /> : <Sun size={14} className="text-amber-300" />}
                    <span className="hidden xl:inline text-[11px]">{lightSurface ? 'Dark Board' : 'White Board'}</span>
                  </button>

                  {!doubtActive ? (
                    <button
                      type="button"
                      className="btn btn-sm bg-amber-500/20 text-amber-300 border border-amber-500/40 hover:bg-amber-500/30 gap-1.5 font-semibold"
                      onClick={() => void handleStartLiveVoiceDoubt()}
                      data-testid="whiteboard-voice-doubt-btn"
                    >
                      <Mic size={13} />
                      <span>Ask Doubt (Live Voice)</span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="btn btn-sm bg-emerald-500/25 text-emerald-300 border border-emerald-500/40 hover:bg-emerald-500/35 gap-1.5 font-semibold animate-pulse"
                      onClick={() => void handleResumeFromDoubt()}
                      data-testid="whiteboard-resume-lesson-btn"
                    >
                      <MicOff size={13} />
                      <span>Resume Unit Lesson</span>
                    </button>
                  )}

                  <button
                    type="button"
                    className="btn btn-sm btn-ghost"
                    onClick={() => setTypedDoubtOpen(v => !v)}
                    title="Type a doubt manually"
                  >
                    <HelpCircle size={14} />
                  </button>

                  <button
                    type="button"
                    className="btn btn-sm btn-ghost"
                    onClick={() => void handleExportPdf()}
                    disabled={exportingPdf}
                    title="Export all drawn sheets to vector PDF"
                  >
                    {exportingPdf ? <Loader2 size={13} className="animate-spin" /> : <Download size={13} />}
                  </button>
                </div>
              </div>

              {/* Spark Leda Voice Live Strip + Reconnect Control + Graceful Warning */}
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-1.5 text-[11px]" style={{ borderColor: 'var(--color-border)', background: 'var(--color-panel2)' }}>
                <div className="flex items-center gap-2 min-w-0 flex-1">
                  <Sparkles size={13} className={doubtActive ? 'text-amber-400 animate-pulse' : voiceStatus === 'error' ? 'text-rose-400' : 'text-sky-400'} />
                  <span className="font-semibold shrink-0">
                    Spark Leda Voice ({voiceStatus}):
                  </span>
                  <span className="truncate" style={{ color: 'var(--color-text)' }}>
                    {liveCaptions || currentBeat?.spoken_line || currentSegment?.narration || 'Press Play to start live whiteboard teaching.'}
                  </span>
                </div>
                <div className="flex items-center gap-2">
                  {heardStudentText && (
                    <span className="text-[10.5px] text-amber-300 truncate max-w-[260px]">
                      You: “{heardStudentText}”
                    </span>
                  )}
                  {(voiceStatus === 'disconnected' || voiceStatus === 'error' || Boolean(voiceNotice)) && (
                    <button
                      type="button"
                      className="rounded border border-sky-500/40 bg-sky-500/15 px-2 py-0.5 text-[10.5px] font-semibold text-sky-300 hover:bg-sky-500/25"
                      onClick={() => void handleReconnectVoice()}
                      data-testid="whiteboard-reconnect-voice"
                    >
                      Reconnect Voice
                    </button>
                  )}
                </div>
              </div>

              {voiceNotice && (
                <div className="rounded-lg border border-amber-500/35 bg-amber-500/10 px-3 py-1.5 text-[11px] text-amber-200">
                  {voiceNotice}
                </div>
              )}

              {studentPause && (
                <div
                  className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-500/45 bg-amber-500/15 px-3.5 py-2 text-xs text-amber-200"
                  data-testid="whiteboard-student-pause"
                >
                  <div className="flex items-center gap-2 font-medium">
                    <span className="inline-flex h-5 items-center rounded bg-amber-500/30 px-1.5 font-mono text-[11px] font-bold text-amber-100">
                      Try It Yourself · {studentPause.secondsLeft}s
                    </span>
                    <span>{studentPause.promptText}</span>
                  </div>
                  <button
                    type="button"
                    className="btn btn-sm bg-emerald-500/25 border border-emerald-400/50 text-emerald-200 hover:bg-emerald-500/35 text-[11px]"
                    onClick={() => performAdvance()}
                    data-testid="whiteboard-skip-student-pause"
                  >
                    Resume / Skip
                  </button>
                </div>
              )}

              {/* True Beat-Synced 60fps Pencil-Animated Board */}
              <WhiteboardCanvas
                sheets={sheets}
                activeSheetIdx={activeSheetIdx}
                activeBeatIdx={activeBeatIdx}
                isPlaying={isPlaying}
                speed={speed}
                lightSurface={lightSurface}
                targetBeatDurationMs={targetBeatDurationMs}
                doubtCommands={doubtCommands}
                onBeatPencilComplete={handleBeatPencilComplete}
              />

              {/* Horizontal Sheet History Strip */}
              <div className="flex items-center gap-1.5 overflow-x-auto pb-1" data-testid="whiteboard-sheet-strip">
                {sheets.map((sh, i) => (
                  <button
                    key={`${sh.sheetIndex}-${sh.title}`}
                    type="button"
                    onClick={() => {
                      audioRef.current?.interruptPlayback();
                      setIsPlaying(false);
                      lastNarratedKeyRef.current = '';
                      setActiveSheetIdx(i);
                      setActiveBeatIdx(sh.beats?.length || 0);
                    }}
                    className={`shrink-0 rounded-lg border px-2.5 py-1 text-[11px] font-medium transition-colors ${
                      i === activeSheetIdx
                        ? 'border-sky-400 bg-sky-500/20 text-sky-200'
                        : 'border-slate-700/60 bg-slate-900/40 text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    {sh.pyqVerified ? '✓ ' : ''}Sheet {i + 1}: {sh.title.slice(0, 26)}
                  </button>
                ))}
              </div>

              {/* Typed Doubt Fallback / Corner Companion Box */}
              {(typedDoubtOpen || doubtAnswer) && (
                <div
                  className="rounded-xl border border-amber-500/30 bg-amber-500/5 p-3.5 space-y-2.5"
                  data-testid="whiteboard-doubt-drawer"
                >
                  <div className="flex gap-2">
                    <input
                      type="text"
                      className="input flex-1 text-xs"
                      placeholder="Type a quick question about what the pencil just drew…"
                      value={doubtInput}
                      onChange={(e) => setDoubtInput(e.target.value)}
                      onKeyDown={(e) => e.key === 'Enter' && void handleTypedDoubt()}
                    />
                    <button
                      type="button"
                      className="btn btn-sm btn-primary gap-1"
                      onClick={() => void handleTypedDoubt()}
                      disabled={doubtLoading}
                    >
                      {doubtLoading ? <Spinner size={12} /> : <Send size={12} />}
                      Resolve
                    </button>
                  </div>
                  {doubtAnswer && (
                    <div className="rounded-lg border border-amber-500/20 bg-slate-950/50 p-3 space-y-2 text-xs">
                      <ReactMarkdown remarkPlugins={[remarkMath]} rehypePlugins={[[rehypeKatex, { trust: false }]]}>
                        {formatMathMarkdown(doubtAnswer.answer)}
                      </ReactMarkdown>
                      {doubtAnswer.katexFormula && <KatexDisplay latex={doubtAnswer.katexFormula} />}
                    </div>
                  )}
                </div>
              )}

              {/* Mid-Lesson Checkpoint Gate */}
              {currentSegment?.checkpoint && (
                <div
                  className="rounded-xl border border-amber-500/35 bg-amber-500/10 p-4 space-y-2"
                  data-testid="whiteboard-checkpoint"
                >
                  <div className="flex items-center gap-2 text-xs font-bold text-amber-300">
                    <HelpCircle size={14} /> Checkpoint Question
                  </div>
                  <div className="text-xs font-medium">{currentSegment.checkpoint.question}</div>
                  {currentSegment.checkpoint.options && currentSegment.checkpoint.options.length > 0 && (
                    <div className="flex flex-wrap gap-1.5">
                      {currentSegment.checkpoint.options.map((opt, idx) => (
                        <button
                          key={idx}
                          type="button"
                          onClick={() => setCheckpointChoice(opt)}
                          className={`rounded-lg border px-2.5 py-1 text-xs ${
                            checkpointChoice === opt
                              ? 'border-sky-400 bg-sky-500/20 text-sky-200'
                              : 'border-slate-700 hover:border-slate-500'
                          }`}
                        >
                          {opt}
                        </button>
                      ))}
                    </div>
                  )}
                  <div className="flex items-center gap-2 pt-1">
                    <button
                      type="button"
                      className="btn btn-sm btn-primary gap-1"
                      onClick={() => setCheckpointRevealed(true)}
                    >
                      <CheckCircle2 size={12} /> Reveal Answer
                    </button>
                    {checkpointRevealed && (
                      <span className="text-xs font-semibold text-emerald-300">
                        Ans: {currentSegment.checkpoint.answer} — {currentSegment.checkpoint.explanation}
                      </span>
                    )}
                  </div>
                </div>
              )}

              {/* Closing PYQ Challenge */}
              {activeLesson.lesson.closingPyq && activeSheetIdx === sheets.length - 1 && (
                <div
                  className="rounded-xl border border-emerald-500/30 bg-emerald-500/10 p-4 space-y-2"
                  data-testid="whiteboard-closing-pyq"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 text-xs font-bold text-emerald-300">
                      <Sparkles size={14} /> Closing PYQ Challenge ({activeLesson.lesson.closingPyq.sourceHint || trackMode})
                    </div>
                    <button
                      type="button"
                      className="btn btn-sm btn-secondary"
                      onClick={() => setPyqSolutionOpen(s => !s)}
                    >
                      {pyqSolutionOpen ? 'Hide Solution' : 'Check Solution'}
                    </button>
                  </div>
                  <div className="text-xs leading-relaxed">
                    <ReactMarkdown remarkPlugins={[remarkMath]} rehypePlugins={[[rehypeKatex, { trust: false }]]}>
                      {formatMathMarkdown(activeLesson.lesson.closingPyq.question)}
                    </ReactMarkdown>
                  </div>
                  {pyqSolutionOpen && (
                    <div className="rounded-lg border border-emerald-500/25 bg-slate-950/60 p-3 text-xs">
                      <ReactMarkdown remarkPlugins={[remarkMath]} rehypePlugins={[[rehypeKatex, { trust: false }]]}>
                        {formatMathMarkdown(activeLesson.lesson.closingPyq.solution)}
                      </ReactMarkdown>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
