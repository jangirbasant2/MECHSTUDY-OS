import React from 'react';
import {
  AlertTriangle, Archive, Check, CheckCircle2, Clock, Copy, Download, ExternalLink, Film,
  FolderOpen, Loader2, Pause, Play, Plus, RefreshCw, Settings, Sparkles, Trash2, Upload, Users, X, Zap,
} from 'lucide-react';
import { api } from '../lib/api';
import { useApp } from '../store';
import type {
  NlmAccountRecord,
  NotebookLmAuthStatus,
  SubjectStudyRoadmap,
  TreeSubject,
  VideoFactoryPacingMode,
  VideoFactoryProgressEvent,
  VideoFactorySettings,
  VideoGenJobDetail,
  VideoGenJobRecord,
} from '../../../shared/types';

interface VideoFactoryDrawerProps {
  open: boolean;
  onClose: () => void;
  mode: 'RTU' | 'GATE';
  subjects: TreeSubject[];
  initialSubjectId?: number | 'all';
  onPlayLecture: (lectureId: number) => void;
  onLecturesChanged: () => void;
}

function formatCountdown(iso: string | null | undefined): string {
  if (!iso) return 'Pending';
  const target = Date.parse(iso);
  if (Number.isNaN(target)) return 'Scheduled';
  const diffSec = Math.max(0, Math.floor((target - Date.now()) / 1000));
  if (diffSec === 0) return 'Ready to auto-resume now';
  const h = Math.floor(diffSec / 3600);
  const m = Math.floor((diffSec % 3600) / 60);
  const s = diffSec % 60;
  return `${h}h ${String(m).padStart(2, '0')}m ${String(s).padStart(2, '0')}s`;
}

export function VideoFactoryDrawer({
  open,
  onClose,
  mode,
  subjects,
  initialSubjectId,
  onPlayLecture,
  onLecturesChanged,
}: VideoFactoryDrawerProps) {
  const toast = useApp(s => s.toast);
  const setPage = useApp(s => s.setPage);
  const openSettingsTab = useApp(s => s.openSettingsTab);

  const nonPracticalSubjects = React.useMemo(() => {
    const clean = subjects.filter(
      s => s.code !== '3ME1-02' && s.code !== '4ME1-02' && !/technical\s+communication/i.test(s.name),
    );
    const theory = clean.filter(s => !s.isPractical);
    return theory.length > 0 ? theory : clean;
  }, [subjects]);

  const [selectedSubId, setSelectedSubId] = React.useState<number>(0);
  const [cooldownHours, setCooldownHours] = React.useState<number>(5);
  const [vfSettings, setVfSettings] = React.useState<VideoFactorySettings>({
    format: 'explainer',
    pacingMode: 'sprint',
    cooldownHours: 5,
    historyLimit: 5,
    autoSweep: true,
  });
  const cooldownInitRef = React.useRef(false);
  const [activeTab, setActiveTab] = React.useState<'queue' | 'history' | 'roadmap' | 'assist'>('queue');

  const [authStatus, setAuthStatus] = React.useState<NotebookLmAuthStatus | null>(null);
  const [accounts, setAccounts] = React.useState<NlmAccountRecord[]>([]);
  const [jobs, setJobs] = React.useState<VideoGenJobRecord[]>([]);
  const [activeJobId, setActiveJobId] = React.useState<number | null>(null);
  const [jobDetail, setJobDetail] = React.useState<VideoGenJobDetail | null>(null);
  const [historyDetailsById, setHistoryDetailsById] = React.useState<Record<number, VideoGenJobDetail>>({});
  const [expandedHistoryJobId, setExpandedHistoryJobId] = React.useState<number | null>(null);
  const [roadmap, setRoadmap] = React.useState<SubjectStudyRoadmap | null>(null);
  const [liveProgress, setLiveProgress] = React.useState<VideoFactoryProgressEvent | null>(null);

  const [planning, setPlanning] = React.useState(false);
  const [batchPlanning, setBatchPlanning] = React.useState(false);
  const [accountActionId, setAccountActionId] = React.useState<number | 'add' | null>(null);
  const [sweeping, setSweeping] = React.useState(false);
  const [copiedId, setCopiedId] = React.useState<number | null>(null);
  const [expandedPromptId, setExpandedPromptId] = React.useState<number | null>(null);
  const [, setClockTick] = React.useState(0);

  React.useEffect(() => {
    if (!open) return;
    if (initialSubjectId && initialSubjectId !== 'all') {
      setSelectedSubId(initialSubjectId);
    } else if (nonPracticalSubjects.length > 0 && !nonPracticalSubjects.some(s => s.id === selectedSubId)) {
      setSelectedSubId(nonPracticalSubjects[0].id);
    }
  }, [open, initialSubjectId, nonPracticalSubjects, selectedSubId]);

  const refreshState = React.useCallback(async (preferredJobId?: number | null, opts?: { skipAuth?: boolean }) => {
    try {
      const [auth, accList, jobList, fetchedSettings] = await Promise.all([
        opts?.skipAuth ? Promise.resolve(null) : api.videoFactory.checkAuth(),
        api.videoFactory.listAccounts().catch(() => []),
        api.videoFactory.listJobs({ mode }),
        api.videoFactory.getSettings().catch(() => null),
      ]);
      if (auth) setAuthStatus(auth);
      if (accList) setAccounts(accList);
      if (fetchedSettings) {
        setVfSettings(fetchedSettings);
        if (!cooldownInitRef.current) {
          cooldownInitRef.current = true;
          setCooldownHours(fetchedSettings.cooldownHours);
        }
      }
      setJobs(jobList);

      const nonCompletedJobs = jobList.filter(j => j.status !== 'completed');
      const targetId =
        preferredJobId ??
        (activeJobId && nonCompletedJobs.some(j => j.id === activeJobId) ? activeJobId : null) ??
        nonCompletedJobs.find(j => j.subject_id === selectedSubId)?.id ??
        nonCompletedJobs[0]?.id ??
        null;

      if (targetId) {
        setActiveJobId(targetId);
        const detail = await api.videoFactory.getJob(targetId);
        setJobDetail(detail);
      } else {
        setActiveJobId(null);
        setJobDetail(null);
      }

      if (selectedSubId) {
        const rm = await api.videoFactory.getRoadmap(selectedSubId, mode);
        setRoadmap(rm);
      }
    } catch {
      // ignore transient refresh failure
    }
  }, [mode, activeJobId, selectedSubId]);

  React.useEffect(() => {
    if (!open) return;
    void refreshState();
  }, [open, refreshState]);

  React.useEffect(() => {
    if (!open) return;
    const unsub = api.videoFactory.onProgress((ev) => {
      setLiveProgress(ev);
      if (ev.manualAssistRequired) {
        setActiveTab('assist');
      }
      if (ev.stage === 'completed_item' || ev.stage === 'imported' || ev.stage === 'done') {
        onLecturesChanged();
      }
      void refreshState(ev.jobId, { skipAuth: ev.stage === 'studio' });
    });
    return unsub;
  }, [open, refreshState, onLecturesChanged]);

  // Update 1-second cooldown countdown cleanly when rate_limited
  React.useEffect(() => {
    if (!open || jobDetail?.job.status !== 'rate_limited') return;
    const timer = window.setInterval(() => setClockTick(t => t + 1), 1000);
    return () => window.clearInterval(timer);
  }, [open, jobDetail?.job.status]);

  // Poll NotebookLM sign-in state cleanly while Chrome/Edge sign-in is active
  React.useEffect(() => {
    if (!open || authStatus?.signedIn || (!authStatus?.windowOpen && !authStatus?.waitingForSignIn)) return;
    const timer = window.setInterval(() => {
      void api.videoFactory.checkAuth().then(setAuthStatus).catch(() => {});
    }, 2000);
    return () => window.clearInterval(timer);
  }, [open, authStatus?.windowOpen, authStatus?.waitingForSignIn, authStatus?.signedIn]);

  const handleConnectNotebookLm = async () => {
    try {
      const status = await api.videoFactory.openLoginWindow();
      setAuthStatus(status);
      const label = status.systemBrowser === 'edge' ? 'Microsoft Edge' : 'Google Chrome';
      if (status.signedIn) {
        toast(`NotebookLM signed in via ${label}. Ready to generate lecture videos.`, 'success');
      } else {
        toast(`Opened ${label}. Sign in with Google once — cookies persist in nlm-browser-profile.`, 'info');
      }
    } catch (e: any) {
      toast(e?.message || 'Could not launch Chrome/Edge for NotebookLM sign-in', 'error');
    }
  };

  const handleCreatePlan = async (autoStart: boolean) => {
    if (!selectedSubId) {
      toast('Select a syllabus subject first.', 'info');
      return;
    }
    setPlanning(true);
    try {
      const detail = await api.videoFactory.createPlan({
        subjectId: selectedSubId,
        mode,
        cooldownHours,
        pacingMode: vfSettings.pacingMode,
        autoStart,
      });
      setActiveJobId(detail.job.id);
      setJobDetail(detail);
      await refreshState(detail.job.id);
      setActiveTab('queue');
      toast(
        autoStart
          ? `Planned ${detail.items.length} ${vfSettings.pacingMode === 'sprint' ? 'Exam-Sprint' : 'Granular'} videos for ${detail.job.subject_name} and launched NotebookLM Studio!`
          : `Planned ${detail.items.length} videos for ${detail.job.subject_name} (100% syllabus coverage).`,
        'success',
      );
    } catch (e: any) {
      toast(e?.message || 'Failed to plan lecture videos', 'error');
    } finally {
      setPlanning(false);
    }
  };

  const handleCreateSem3Batch = async () => {
    setBatchPlanning(true);
    try {
      const res = await api.videoFactory.createSem3BatchPlan({
        cooldownHours,
        pacingMode: vfSettings.pacingMode,
        autoStart: true,
      });
      const firstId = res.jobs[0]?.id ?? null;
      await refreshState(firstId);
      setActiveTab('queue');
      const readyCount = accounts.filter(a => a.status === 'ready' || a.status === 'busy').length || 1;
      toast(
        `Queued ${res.jobs.length} Sem 3 Theory Subject(s) across ${readyCount} account(s)${res.resumedExistingCount ? ` (adopted ${res.resumedExistingCount} in-progress job)` : ''}. Technical Communication & labs excluded.`,
        'success',
      );
    } catch (e: any) {
      toast(e?.message || 'Failed to queue Sem 3 batch', 'error');
    } finally {
      setBatchPlanning(false);
    }
  };

  const handleAddSecondAccount = async () => {
    setAccountActionId('add');
    try {
      const acc = await api.videoFactory.addAccount();
      setAccounts(prev => [...prev.filter(x => x.id !== acc.id), acc]);
      toast(
        acc.status === 'ready'
          ? `${acc.label} connected & ready!`
          : `Opened ${acc.label} on 127.0.0.1:${acc.cdp_port} — sign in once with your second Google email.`,
        'info',
      );
    } catch (e: any) {
      toast(e?.message || 'Could not add Google account', 'error');
    } finally {
      setAccountActionId(null);
    }
  };

  const handleOpenOrVerifyAccount = async (acc: NlmAccountRecord) => {
    setAccountActionId(acc.id);
    try {
      const updated = acc.status === 'signed_out'
        ? await api.videoFactory.openAccountLogin(acc.id)
        : await api.videoFactory.checkAccountAuth(acc.id);
      setAccounts(prev => prev.map(a => (a.id === updated.id ? updated : a)));
      toast(
        updated.status === 'ready'
          ? `${updated.label} is ready!`
          : `Opened ${updated.label} (${updated.cdp_port}) — finish signing in with Google.`,
        updated.status === 'ready' ? 'success' : 'info',
      );
    } catch (e: any) {
      toast(e?.message || 'Account check failed', 'error');
    } finally {
      setAccountActionId(null);
    }
  };

  const handleChangePacingMode = async (pacingMode: VideoFactoryPacingMode) => {
    setVfSettings(prev => ({ ...prev, pacingMode }));
    try {
      const saved = await api.videoFactory.updateSettings({ pacingMode });
      setVfSettings(saved);
    } catch {
      // non-fatal optimistic state
    }
  };

  const handleResumeNow = async (jobId: number) => {
    try {
      await api.videoFactory.startOrResume(jobId, { forceResumeNow: true });
      await refreshState(jobId);
      toast('Resumed NotebookLM Video Factory queue.', 'success');
    } catch (e: any) {
      toast(e?.message || 'Could not resume job', 'error');
    }
  };

  const handlePause = async (jobId: number) => {
    try {
      await api.videoFactory.pause(jobId);
      await refreshState(jobId);
      toast('Queue paused cleanly.', 'info');
    } catch (e: any) {
      toast(e?.message || 'Could not pause job', 'error');
    }
  };

  const handleSweepReadyVideos = async () => {
    setSweeping(true);
    try {
      const subObj = nonPracticalSubjects.find(s => s.id === selectedSubId);
      const res = await api.videoFactory.syncReadyVideos({
        jobId: activeJobId ?? undefined,
        notebookName: subObj ? `MECHSTUDY — ${subObj.name}` : undefined,
      });
      await refreshState(activeJobId);
      if (res.importedCount > 0) {
        onLecturesChanged();
        toast(
          `Downloaded & imported ${res.importedCount} ready Studio video(s) into Lectures (${res.skippedAlreadyDownloaded} already synced).`,
          'success',
        );
      } else if (res.readyCards > 0) {
        toast(
          `All ${res.readyCards} finished Studio video(s) are already synced${res.generatingCount > 0 ? ` (${res.generatingCount} still generating)` : ''}.`,
          'info',
        );
      } else {
        toast(
          res.generatingCount > 0
            ? `No ready videos to download yet — ${res.generatingCount} still generating in Studio.`
            : res.scheduledResetText
            ? `Studio cooldown active (${res.scheduledResetText}).`
            : 'No ready Studio videos found yet.',
          'info',
        );
      }
    } catch (e: any) {
      toast(e?.message || 'Could not sweep ready videos from NotebookLM Studio', 'error');
    } finally {
      setSweeping(false);
    }
  };

  const handleDeleteJob = async (jobId: number) => {
    try {
      await api.videoFactory.deleteJob(jobId);
      setActiveJobId(null);
      setJobDetail(null);
      await refreshState(null);
      toast('Removed Video Factory job.', 'info');
    } catch (e: any) {
      toast(e?.message || 'Failed to remove job', 'error');
    }
  };

  const handleCopyPrompt = async (itemId: number, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(itemId);
      window.setTimeout(() => setCopiedId(null), 2000);
      toast('NotebookLM video prompt copied!', 'success');
    } catch {
      toast('Could not copy to clipboard', 'error');
    }
  };

  const handleManualAttach = async (itemId: number) => {
    try {
      const updated = await api.videoFactory.manualAttachVideo(itemId);
      setJobDetail(updated);
      onLecturesChanged();
      await refreshState(updated.job.id);
      toast('Video attached and imported into Lectures library!', 'success');
    } catch (e: any) {
      if (!String(e?.message || '').includes('No video file selected')) {
        toast(e?.message || 'Could not attach video file', 'error');
      }
    }
  };

  const activeJobs = React.useMemo(() => jobs.filter(j => j.status !== 'completed'), [jobs]);
  const historyJobs = React.useMemo(() => jobs.filter(j => j.status === 'completed'), [jobs]);

  if (!open) return null;

  const job = jobDetail?.job || null;
  const items = jobDetail?.items || [];

  const toggleHistoryJob = async (jobId: number) => {
    if (expandedHistoryJobId === jobId) {
      setExpandedHistoryJobId(null);
      return;
    }
    setExpandedHistoryJobId(jobId);
    if (!historyDetailsById[jobId]) {
      try {
        const det = await api.videoFactory.getJob(jobId);
        if (det) {
          setHistoryDetailsById(prev => ({ ...prev, [jobId]: det }));
        }
      } catch {
        // ignore transient error
      }
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-black/60 backdrop-blur-xs">
      <div
        className="flex h-full w-full max-w-4xl flex-col border-l shadow-2xl"
        style={{ background: 'var(--color-bg)', borderColor: 'var(--color-border)' }}
        data-testid="video-factory-drawer"
      >
        {/* Drawer Header */}
        <div
          className="flex items-center justify-between border-b px-5 py-4"
          style={{ borderColor: 'var(--color-border)', background: 'var(--color-panel)' }}
        >
          <div>
            <div className="flex items-center gap-2">
              <Sparkles size={17} className="text-purple-400" />
              <h2 className="text-base font-bold text-[var(--color-text)]">
                Auto-Lecture Video Factory (Gemini + NotebookLM)
              </h2>
              <span className="rounded-full border border-purple-500/30 bg-purple-500/10 px-2 py-0.5 text-[10px] font-semibold text-purple-300">
                {mode} Track
              </span>
              <button
                type="button"
                onClick={() => {
                  openSettingsTab('videoFactory');
                  onClose();
                }}
                data-testid="vf-settings-link"
                title="Configure Video Format & History Auto-Prune in Settings -> Video Factory"
                className="inline-flex items-center gap-1 rounded-full border border-sky-500/30 bg-sky-500/10 px-2 py-0.5 text-[10px] font-semibold text-sky-300 hover:bg-sky-500/20"
              >
                <Settings size={10} />
                Format: {vfSettings.format.toUpperCase()}
              </button>
            </div>
            <p className="mt-0.5 text-xs text-[var(--color-muted)]">
              Auto-splits oversized detailed PDFs safely, plans 100% topic coverage prompts, queues NotebookLM Studio videos, and auto-resumes after 5h cooldowns.
            </p>
          </div>
          <button type="button" onClick={onClose} className="btn btn-ghost btn-icon" aria-label="Close Video Factory">
            <X size={16} />
          </button>
        </div>

        {/* NotebookLM Session & Launcher */}
        <div
          className="border-b px-5 py-3.5 space-y-3"
          style={{ borderColor: 'var(--color-border)', background: 'var(--color-panel2)' }}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-xs">
              <span
                className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11px] font-semibold border ${
                  authStatus?.signedIn
                    ? 'border-emerald-500/30 bg-emerald-500/15 text-emerald-300'
                    : authStatus?.waitingForSignIn
                      ? 'border-sky-500/30 bg-sky-500/15 text-sky-300'
                      : 'border-amber-500/30 bg-amber-500/15 text-amber-300'
                }`}
              >
                {authStatus?.signedIn ? (
                  <CheckCircle2 size={12} />
                ) : authStatus?.waitingForSignIn ? (
                  <Loader2 size={12} className="animate-spin" />
                ) : (
                  <AlertTriangle size={12} />
                )}
                {authStatus?.signedIn
                  ? `NotebookLM Session Ready (${authStatus.systemBrowser === 'edge' ? 'Edge' : 'Chrome'})`
                  : authStatus?.waitingForSignIn
                    ? `Waiting for sign-in in Chrome/Edge...`
                    : 'NotebookLM Sign-In Required'}
              </span>
              <span className="text-[11px] text-[var(--color-muted)]">
                {authStatus?.waitingForSignIn
                  ? 'Finish signing into Google in the opened browser window — detection is automatic.'
                  : authStatus?.note || 'One-time Google login in Chrome/Edge (cookies persist cleanly; passwords never stored)'}
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                className="btn btn-xs btn-secondary gap-1"
                disabled={accountActionId === 'add'}
                onClick={() => void handleAddSecondAccount()}
                data-testid="drawer-add-account-btn"
              >
                {accountActionId === 'add' ? <Loader2 size={11} className="animate-spin" /> : <Plus size={12} />}
                Add Account
              </button>
              <button
                type="button"
                className="btn btn-xs btn-secondary gap-1"
                onClick={() => void handleConnectNotebookLm()}
                data-testid="nlm-signin-btn"
              >
                <ExternalLink size={12} />
                {authStatus?.signedIn ? 'Open Primary Chrome' : 'Sign in to NotebookLM'}
              </button>
              <button type="button" className="btn btn-xs btn-ghost gap-1" onClick={() => void refreshState()}>
                <RefreshCw size={12} /> Refresh
              </button>
            </div>
          </div>

          {/* Multi-Account Pool Status Strip */}
          {accounts.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5 text-[10.5px]" data-testid="drawer-accounts-strip">
              <span className="inline-flex items-center gap-1 font-semibold text-[var(--color-muted)] mr-1">
                <Users size={11} /> Pool ({accounts.filter(a => a.status === 'ready' || a.status === 'busy').length}/{accounts.length} ready):
              </span>
              {accounts.map(acc => (
                <button
                  key={acc.id}
                  type="button"
                  disabled={accountActionId === acc.id}
                  onClick={() => void handleOpenOrVerifyAccount(acc)}
                  title={`Click to ${acc.status === 'signed_out' ? 'open Chrome sign-in' : 'verify status'} (${acc.profile_dir})`}
                  className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 transition-colors ${
                    acc.status === 'ready'
                      ? 'border-emerald-500/35 bg-emerald-500/12 text-emerald-300'
                      : acc.status === 'busy'
                      ? 'border-purple-500/40 bg-purple-500/15 text-purple-300'
                      : acc.status === 'rate_limited'
                      ? 'border-amber-500/35 bg-amber-500/12 text-amber-300'
                      : 'border-sky-500/35 bg-sky-500/12 text-sky-300'
                  }`}
                  data-testid={`drawer-account-chip-${acc.id}`}
                >
                  <span className="font-semibold">{acc.label}</span>
                  <span className="font-mono opacity-80">:{acc.cdp_port}</span>
                  <span>· {acc.status.replace('_', ' ')}</span>
                </button>
              ))}
            </div>
          )}

          {/* Launcher Controls */}
          <div className="flex flex-wrap items-end gap-2.5">
            <div className="min-w-[210px] flex-1">
              <label className="mb-1 block text-[10.5px] font-semibold text-[var(--color-muted)]">
                Target Syllabus Subject (Tech Comm Excluded)
              </label>
              <select
                className="input w-full py-1.5 text-xs"
                value={selectedSubId || ''}
                onChange={e => setSelectedSubId(Number(e.target.value))}
              >
                {nonPracticalSubjects.map(s => (
                  <option key={s.id} value={s.id}>
                    {s.semester ? `Sem ${s.semester} · ` : ''}{s.code ? `${s.code} · ` : ''}{s.name}
                  </option>
                ))}
              </select>
            </div>

            <div className="w-44">
              <label className="mb-1 block text-[10.5px] font-semibold text-[var(--color-muted)]">
                Pacing Mode
              </label>
              <div
                className="flex rounded-lg border p-0.5 text-[11px]"
                style={{ borderColor: 'var(--color-border)', background: 'var(--color-panel)' }}
                data-testid="drawer-pacing-toggle"
              >
                <button
                  type="button"
                  onClick={() => void handleChangePacingMode('sprint')}
                  className={`flex-1 rounded-md px-2 py-1 font-semibold transition-colors ${
                    vfSettings.pacingMode === 'sprint' ? 'bg-purple-600 text-white' : 'text-[var(--color-muted)]'
                  }`}
                  title="2–3 Explainer videos/unit (~12–15/subject)"
                  data-testid="drawer-pacing-sprint"
                >
                  Sprint
                </button>
                <button
                  type="button"
                  onClick={() => void handleChangePacingMode('deep')}
                  className={`flex-1 rounded-md px-2 py-1 font-semibold transition-colors ${
                    vfSettings.pacingMode === 'deep' ? 'bg-purple-600 text-white' : 'text-[var(--color-muted)]'
                  }`}
                  title="1 video per sub-topic (~25–38/subject)"
                  data-testid="drawer-pacing-deep"
                >
                  Deep
                </button>
              </div>
            </div>

            <div className="w-28">
              <label className="mb-1 block text-[10.5px] font-semibold text-[var(--color-muted)]">
                Cooldown (hrs)
              </label>
              <input
                type="number"
                min={1}
                max={24}
                step={0.5}
                className="input w-full py-1.5 text-xs"
                value={cooldownHours}
                onChange={e => setCooldownHours(Math.max(0.5, Number(e.target.value) || 5))}
              />
            </div>

            <button
              type="button"
              className="btn btn-xs btn-ghost gap-1"
              onClick={() => void api.videoFactory.openDownloadsFolder()}
              title="Open Downloads\video where Chrome saves generated lectures"
            >
              <FolderOpen size={12} /> Open Downloads\video Folder
            </button>

            <button
              type="button"
              className="btn btn-xs btn-ghost gap-1"
              onClick={async () => {
                try {
                  const res = await api.videoFactory.syncDownloadsFolder();
                  if (res.importedCount > 0) {
                    toast(`Imported ${res.importedCount} video(s) from Downloads\\video.`, 'success');
                    onLecturesChanged();
                    await refreshState();
                  } else {
                    toast(`Downloads\\video checked (${res.scannedCount} .mp4 file(s)) — up to date.`, 'info');
                  }
                } catch (e: any) {
                  toast(e?.message || 'Could not sync Downloads\\video', 'error');
                }
              }}
            >
              <RefreshCw size={12} /> Sync Folder Now
            </button>

            <button
              type="button"
              className="btn btn-sm btn-secondary gap-1.5"
              disabled={sweeping}
              onClick={() => void handleSweepReadyVideos()}
              title="Scan NotebookLM Studio for finished Explainer videos, hover to reveal ⋮ Download, and import into Lectures"
              data-testid="sweep-ready-videos-btn"
            >
              {sweeping ? <Loader2 size={13} className="animate-spin" /> : <Download size={13} />}
              Download Ready Videos from NotebookLM
            </button>

            <button
              type="button"
              className="btn btn-sm btn-secondary gap-1.5"
              disabled={planning || !selectedSubId}
              onClick={() => void handleCreatePlan(false)}
            >
              {planning ? <Loader2 size={13} className="animate-spin" /> : <Film size={13} />}
              Plan Only
            </button>

            <button
              type="button"
              className="btn btn-sm btn-primary gap-1.5"
              disabled={planning || batchPlanning || !selectedSubId}
              onClick={() => void handleCreatePlan(true)}
              data-testid="generate-videos-1click-btn"
            >
              {planning ? <Loader2 size={13} className="animate-spin" /> : <Sparkles size={13} />}
              Generate Videos
            </button>

            {mode === 'RTU' && (
              <button
                type="button"
                className="btn btn-sm gap-1.5 font-semibold"
                style={{
                  background: 'color-mix(in srgb, #10b981 20%, transparent)',
                  borderColor: 'color-mix(in srgb, #10b981 45%, transparent)',
                  color: '#6ee7b7',
                }}
                disabled={planning || batchPlanning}
                onClick={() => void handleCreateSem3Batch()}
                title="Queue all 6 Sem 3 Theory subjects sequentially across all ready Google accounts (resuming Material Science & excluding Tech Comm)"
                data-testid="generate-all-sem3-btn"
              >
                {batchPlanning ? <Loader2 size={13} className="animate-spin" /> : <Zap size={13} />}
                Generate All Sem 3 Theory Subjects
              </button>
            )}
          </div>
        </div>

        {/* Sub-Tabs */}
        <div className="flex items-center justify-between border-b px-5 py-2" style={{ borderColor: 'var(--color-border)' }}>
          <div className="flex items-center gap-1.5">
            {([
              { id: 'queue', label: `Active Queue (${activeJobs.length})` },
              { id: 'history', label: `History (${historyJobs.length}/${vfSettings.historyLimit})` },
              { id: 'roadmap', label: `How to Study This Subject (${roadmap?.steps.length ?? 0})` },
              { id: 'assist', label: 'Manual Assist & Chunks' },
            ] as const).map(t => (
              <button
                key={t.id}
                type="button"
                data-testid={`vf-tab-${t.id}`}
                onClick={() => setActiveTab(t.id)}
                className={`rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors ${
                  activeTab === t.id
                    ? 'bg-[var(--color-accent)] text-white'
                    : 'text-[var(--color-muted)] hover:bg-[var(--color-panel2)]'
                }`}
              >
                {t.label}
              </button>
            ))}
          </div>

          {activeTab === 'queue' && activeJobs.length > 0 && (
            <select
              className="input py-1 text-[11px] max-w-[230px]"
              value={activeJobId || ''}
              onChange={async e => {
                const jid = Number(e.target.value);
                setActiveJobId(jid);
                const det = await api.videoFactory.getJob(jid);
                setJobDetail(det);
              }}
            >
              {activeJobs.map(j => (
                <option key={j.id} value={j.id}>
                  #{j.id} · {j.subject_name} ({j.completed_items}/{j.total_items} · {j.status})
                </option>
              ))}
            </select>
          )}
        </div>

        {/* Body Content */}
        <div className="min-h-0 flex-1 overflow-y-auto p-5 space-y-4">
          {liveProgress && (
            <div data-testid="video-factory-live-progress" className="rounded-xl border border-purple-500/30 bg-purple-500/10 px-3.5 py-2.5 text-xs text-purple-200 space-y-2">
              <div className="flex items-center justify-between gap-3">
                <span className="flex items-center gap-2 font-medium">
                  {liveProgress.status === 'running' && <Loader2 size={13} className="animate-spin text-purple-300 shrink-0" />}
                  <span>{liveProgress.message}</span>
                </span>
                <span className="font-mono text-[11px] shrink-0">
                  {liveProgress.completedItems}/{liveProgress.totalItems}
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-1.5 text-[10px]">
                {([
                  { key: 'chrome', label: 'Connecting to Chrome', match: /1\.|connect|launch/i },
                  { key: 'notebook', label: 'Creating Notebook', match: /2\.|notebook/i },
                  { key: 'upload', label: 'Uploading PDF', match: /3\.|4\.|upload|processing/i },
                  { key: 'gen', label: `Generating Video (${liveProgress.completedItems + (liveProgress.status === 'running' ? 1 : 0)}/${liveProgress.totalItems})`, match: /5\.|6\.|video overview|generating/i },
                  { key: 'save', label: 'Saving to Downloads\\video', match: /7\.|downloading|downloads/i },
                  { key: 'added', label: 'Added to Lectures', match: /added to lectures|completed|imported|done/i },
                ]).map((st, idx) => {
                  const active = st.match.test(liveProgress.message);
                  return (
                    <React.Fragment key={st.key}>
                      {idx > 0 && <span className="text-[var(--color-muted)]">→</span>}
                      <span
                        className={`rounded px-1.5 py-0.5 ${
                          active
                            ? 'bg-purple-500/30 text-white font-semibold border border-purple-400/50'
                            : 'text-[var(--color-muted)]'
                        }`}
                      >
                        {st.label}
                      </span>
                    </React.Fragment>
                  );
                })}
              </div>
            </div>
          )}

          {activeTab === 'queue' && (
            <>
              {!job ? (
                <div className="rounded-xl border border-dashed p-8 text-center text-xs text-[var(--color-muted)] space-y-2.5" style={{ borderColor: 'var(--color-border)' }}>
                  <div>
                    No active generation queue right now. Choose a subject above and click <strong>Plan Only</strong> or <strong>Generate Videos</strong> to start.
                  </div>
                  {historyJobs.length > 0 && (
                    <button
                      type="button"
                      className="btn btn-xs btn-secondary gap-1"
                      onClick={() => setActiveTab('history')}
                    >
                      <Archive size={12} /> View Completed History ({historyJobs.length})
                    </button>
                  )}
                </div>
              ) : (
                <div className="space-y-4">
                  {/* Job Summary Card */}
                  <div className="rounded-xl border p-4 space-y-3" style={{ borderColor: 'var(--color-border)', background: 'var(--color-panel)' }}>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <div className="flex items-center gap-2">
                          <span className="text-sm font-bold text-[var(--color-text)]">{job.notebook_name}</span>
                          <span className="rounded-full bg-[var(--color-panel2)] px-2.5 py-0.5 text-[10px] font-bold uppercase text-purple-300 border border-purple-500/30">
                            {job.status}
                          </span>
                        </div>
                        <div className="mt-1 text-[11px] text-[var(--color-muted)]">
                          {job.completed_items} of {job.total_items} videos imported · {job.source_docs.length} source PDF(s) → {job.chunk_files.length} upload chunk(s)
                        </div>
                      </div>

                      <div className="flex items-center gap-2">
                        {job.status === 'running' ? (
                          <button type="button" className="btn btn-xs btn-secondary gap-1" onClick={() => void handlePause(job.id)}>
                            <Pause size={12} /> Pause
                          </button>
                        ) : (
                          <button type="button" className="btn btn-xs btn-primary gap-1" onClick={() => void handleResumeNow(job.id)}>
                            <Play size={12} /> {job.status === 'rate_limited' ? 'Resume Now' : 'Run Auto-Generation'}
                          </button>
                        )}
                        <button type="button" className="btn btn-xs btn-ghost text-red-400" onClick={() => void handleDeleteJob(job.id)}>
                          <Trash2 size={12} />
                        </button>
                      </div>
                    </div>

                    {/* Progress bar */}
                    <div className="h-2 w-full overflow-hidden rounded-full bg-white/10">
                      <div
                        className="h-full rounded-full bg-purple-500 transition-all"
                        style={{ width: `${job.total_items > 0 ? Math.round((job.completed_items / job.total_items) * 100) : 0}%` }}
                      />
                    </div>

                    {/* 5-hour cooldown alert banner */}
                    {job.status === 'rate_limited' && (
                      <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 flex flex-wrap items-center justify-between gap-2 text-xs text-amber-200">
                        <div className="flex items-center gap-2">
                          <Clock size={15} className="text-amber-400 shrink-0" />
                          <div>
                            <div className="font-bold">NotebookLM Quota Cooldown Active</div>
                            <div className="text-[11px] text-amber-300/90">
                              Auto-resumes while MECHSTUDY OS is open in: <strong>{formatCountdown(job.retry_after)}</strong>
                            </div>
                          </div>
                        </div>
                        <button type="button" className="btn btn-xs bg-amber-500 text-black font-bold" onClick={() => void handleResumeNow(job.id)}>
                          Resume Now
                        </button>
                      </div>
                    )}

                    {job.last_error && job.status === 'paused' && (
                      <div className="rounded-lg border border-sky-500/30 bg-sky-500/10 p-2.5 text-[11px] text-sky-200 flex items-center justify-between gap-2">
                        <span>{job.last_error}</span>
                        <button type="button" className="btn btn-xs btn-secondary shrink-0" onClick={() => setActiveTab('assist')}>
                          Open Manual Assist
                        </button>
                      </div>
                    )}
                  </div>

                  {/* Video Items Queue */}
                  <div className="space-y-2.5">
                    {items.map(item => (
                      <div
                        key={item.id}
                        className="rounded-xl border p-3.5 space-y-2"
                        style={{ borderColor: 'var(--color-border)', background: 'var(--color-panel)' }}
                      >
                        <div className="flex flex-wrap items-start justify-between gap-2">
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="rounded bg-purple-500/15 px-1.5 py-0.5 font-mono text-[10px] font-bold text-purple-300">
                                U{item.unit_number ?? 1} · Step {String(item.lesson_order || item.sort_order).padStart(2, '0')}
                              </span>
                              {(item.generated_by_label || item.claimed_by_label) && (
                                <span className="rounded border border-sky-500/30 bg-sky-500/10 px-1.5 py-0.5 text-[10px] font-medium text-sky-300">
                                  {item.generated_by_label || item.claimed_by_label}
                                </span>
                              )}
                              <span className="text-xs font-bold text-[var(--color-text)] truncate">
                                {item.video_title}
                              </span>
                            </div>
                            <div className="mt-1 text-[11px] text-[var(--color-muted)]">
                              Syllabus topics: {item.topic_titles.join(' · ')}
                            </div>
                            {item.pyq_reference && (
                              <div className="mt-1 text-[10.5px] text-emerald-300/90 truncate">
                                Closing PYQ: {item.pyq_reference}
                              </div>
                            )}
                          </div>

                          <div className="flex items-center gap-1.5 shrink-0">
                            {item.lecture_id && (
                              <button
                                type="button"
                                className="btn btn-xs bg-emerald-600 text-white gap-1"
                                onClick={() => {
                                  onPlayLecture(item.lecture_id!);
                                  onClose();
                                }}
                              >
                                <Play size={11} /> Play
                              </button>
                            )}
                            <button
                              type="button"
                              className="btn btn-xs btn-secondary gap-1"
                              onClick={() => void handleCopyPrompt(item.id, item.prompt_text)}
                              title="Copy Customised Topic prompt"
                            >
                              {copiedId === item.id ? <Check size={11} className="text-emerald-400" /> : <Copy size={11} />}
                              Copy Topic
                            </button>
                            <button
                              type="button"
                              className="btn btn-xs btn-secondary gap-1"
                              onClick={() => void handleCopyPrompt(item.id + 100000, item.visual_prompt)}
                              title="Copy Explainer Custom Visual Style prompt"
                            >
                              {copiedId === item.id + 100000 ? <Check size={11} className="text-emerald-400" /> : <Copy size={11} />}
                              Copy Visual
                            </button>
                            <button
                              type="button"
                              className="btn btn-xs btn-ghost gap-1"
                              onClick={() => void handleManualAttach(item.id)}
                              title="Attach manually downloaded .mp4 for this item"
                            >
                              <Upload size={11} /> Attach .mp4
                            </button>
                            <span
                              className={`rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase ${
                                item.status === 'completed'
                                  ? 'bg-emerald-500/15 text-emerald-300'
                                  : item.status === 'ready_to_download'
                                  ? 'bg-sky-500/15 text-sky-300'
                                  : item.status === 'generating'
                                  ? 'bg-purple-500/15 text-purple-300'
                                  : item.status === 'rate_limited'
                                  ? 'bg-amber-500/15 text-amber-300'
                                  : 'bg-white/10 text-[var(--color-muted)]'
                              }`}
                            >
                              {item.status === 'ready_to_download' ? 'ready to download' : item.status}
                            </span>
                          </div>
                        </div>

                        <div className="flex items-center justify-between pt-1">
                          <button
                            type="button"
                            className="text-[10.5px] text-[var(--color-accent)] hover:underline"
                            onClick={() => setExpandedPromptId(expandedPromptId === item.id ? null : item.id)}
                          >
                            {expandedPromptId === item.id ? 'Hide Explainer Prompts' : 'View Explainer Topic + Custom Visual Style Prompts'}
                          </button>
                          {item.error_message && (
                            <span className="text-[10.5px] text-amber-300 truncate max-w-[340px]">
                              {item.error_message}
                            </span>
                          )}
                        </div>

                        {expandedPromptId === item.id && (
                          <div className="space-y-2">
                            <div>
                              <div className="mb-1 text-[10px] font-semibold uppercase tracking-wide text-purple-300">
                                Explainer · Custom Visual Style Prompt
                              </div>
                              <pre className="whitespace-pre-wrap rounded-lg border border-purple-500/30 bg-black/30 p-3 text-[11px] font-mono text-[var(--color-text)] leading-relaxed">
                                {item.visual_prompt}
                              </pre>
                            </div>
                            <div>
                              <div className="mb-1 text-[10px] font-semibold uppercase tracking-wide text-emerald-300">
                                Customised Topic Prompt (Worked Numerical + Closing PYQ)
                              </div>
                              <pre className="whitespace-pre-wrap rounded-lg border border-[var(--color-border)] bg-black/30 p-3 text-[11px] font-mono text-[var(--color-text)] leading-relaxed">
                                {item.prompt_text}
                              </pre>
                            </div>
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </>
          )}

          {activeTab === 'history' && (
            <div className="space-y-3" data-testid="vf-history-panel">
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border px-4 py-3 text-xs" style={{ borderColor: 'var(--color-border)', background: 'var(--color-panel)' }}>
                <div className="flex items-center gap-2">
                  <Archive size={14} className="text-emerald-400" />
                  <span>
                    Showing last <strong>{historyJobs.length}</strong> of max <strong>{vfSettings.historyLimit}</strong> completed queues (older finished queues auto-prune cleanly; Lectures remain intact).
                  </span>
                </div>
                <button
                  type="button"
                  className="btn btn-xs btn-ghost gap-1"
                  onClick={() => {
                    openSettingsTab('videoFactory');
                    onClose();
                  }}
                >
                  <Settings size={11} /> History Limit ({vfSettings.historyLimit})
                </button>
              </div>

              {historyJobs.length === 0 ? (
                <div className="rounded-xl border border-dashed p-8 text-center text-xs text-[var(--color-muted)]" style={{ borderColor: 'var(--color-border)' }}>
                  No completed Video Factory queues archived yet. Finished subjects move here automatically once all videos are imported.
                </div>
              ) : (
                historyJobs.map(hJob => {
                  const isOpen = expandedHistoryJobId === hJob.id;
                  const hDetail = historyDetailsById[hJob.id];
                  return (
                    <div
                      key={hJob.id}
                      className="rounded-xl border p-4 space-y-3"
                      style={{ borderColor: 'var(--color-border)', background: 'var(--color-panel)' }}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div>
                          <div className="flex items-center gap-2">
                            <span className="text-sm font-bold text-[var(--color-text)]">{hJob.notebook_name}</span>
                            <span className="rounded-full bg-emerald-500/15 px-2.5 py-0.5 text-[10px] font-bold uppercase text-emerald-300 border border-emerald-500/30">
                              COMPLETED
                            </span>
                          </div>
                          <div className="mt-1 text-[11px] text-[var(--color-muted)]">
                            {hJob.completed_items}/{hJob.total_items} videos imported · Updated {hJob.updated_at}
                          </div>
                        </div>

                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            className="btn btn-xs btn-secondary"
                            onClick={() => void toggleHistoryJob(hJob.id)}
                          >
                            {isOpen ? 'Hide Videos' : 'View Videos'}
                          </button>
                          {hJob.subject_id && (
                            <button
                              type="button"
                              className="btn btn-xs btn-primary gap-1"
                              onClick={() => {
                                setSelectedSubId(hJob.subject_id!);
                                setActiveTab('roadmap');
                              }}
                            >
                              Study Roadmap
                            </button>
                          )}
                          <button
                            type="button"
                            className="btn btn-xs btn-ghost text-red-400"
                            onClick={() => void handleDeleteJob(hJob.id)}
                            title="Delete history entry (Lectures stay intact)"
                          >
                            <Trash2 size={12} />
                          </button>
                        </div>
                      </div>

                      {isOpen && hDetail && (
                        <div className="space-y-2 border-t pt-3" style={{ borderColor: 'var(--color-border)' }}>
                          {hDetail.items.map(hItem => (
                            <div
                              key={hItem.id}
                              className="flex items-center justify-between gap-2 rounded-lg border px-3 py-2 text-xs"
                              style={{ borderColor: 'var(--color-border)', background: 'var(--color-panel2)' }}
                            >
                              <div className="min-w-0">
                                <div className="font-semibold text-[var(--color-text)] truncate">
                                  #{hItem.sort_order} · Unit {hItem.unit_number ?? 1} — {hItem.video_title}
                                </div>
                                {hItem.pyq_reference && (
                                  <div className="text-[10.5px] text-emerald-300/90 truncate">
                                    PYQ: {hItem.pyq_reference}
                                  </div>
                                )}
                              </div>
                              {hItem.lecture_id && (
                                <button
                                  type="button"
                                  className="btn btn-xs bg-emerald-600 text-white gap-1 shrink-0"
                                  onClick={() => {
                                    onPlayLecture(hItem.lecture_id!);
                                    onClose();
                                  }}
                                >
                                  <Play size={11} /> Play
                                </button>
                              )}
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          )}

          {activeTab === 'roadmap' && (
            <div className="space-y-3">
              <div className="flex items-center justify-between rounded-xl border p-4" style={{ borderColor: 'var(--color-border)', background: 'var(--color-panel)' }}>
                <div>
                  <h3 className="text-sm font-bold text-[var(--color-text)]">
                    How to Study {roadmap?.subjectName || 'This Subject'}
                  </h3>
                  <p className="text-xs text-[var(--color-muted)]">
                    Follow this exact sequence: Video -&gt; Closing PYQ -&gt; Formula Vault &amp; Flashcard Consolidation.
                  </p>
                </div>
                <div className="text-right text-xs font-mono">
                  <div>{roadmap?.completedVideos ?? 0}/{roadmap?.totalVideos ?? 0} Ready</div>
                  <div className="text-emerald-400">{roadmap?.watchedVideos ?? 0} Watched</div>
                </div>
              </div>

              {!roadmap || roadmap.steps.length === 0 ? (
                <div className="rounded-xl border border-dashed p-6 text-center text-xs text-[var(--color-muted)]" style={{ borderColor: 'var(--color-border)' }}>
                  Create a Video Factory plan for this subject to unlock your step-by-step study roadmap.
                </div>
              ) : (
                <div className="space-y-2">
                  {roadmap.steps.map(step => (
                    <div
                      key={step.stepNumber}
                      className="rounded-xl border p-3.5 flex items-center justify-between gap-3"
                      style={{ borderColor: 'var(--color-border)', background: 'var(--color-panel)' }}
                    >
                      <div className="flex items-start gap-3 min-w-0">
                        <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-purple-500/20 text-[11px] font-bold text-purple-300">
                          {step.stepNumber}
                        </span>
                        <div className="min-w-0">
                          <div className="text-xs font-bold text-[var(--color-text)] truncate">{step.title}</div>
                          <div className="text-[11px] text-[var(--color-muted)] line-clamp-2">{step.subtitle}</div>
                        </div>
                      </div>

                      <div className="shrink-0">
                        {step.kind === 'watch_video' && step.lectureId && (
                          <button
                            type="button"
                            className="btn btn-xs btn-primary gap-1"
                            onClick={() => {
                              onPlayLecture(step.lectureId!);
                              onClose();
                            }}
                          >
                            <Play size={11} /> Watch
                          </button>
                        )}
                        {step.kind === 'practice_pyq' && (
                          <button
                            type="button"
                            className="btn btn-xs btn-secondary"
                            onClick={() => {
                              setPage('practice');
                              onClose();
                            }}
                          >
                            Practice PYQ
                          </button>
                        )}
                        {step.kind === 'revise_formulas' && (
                          <button
                            type="button"
                            className="btn btn-xs btn-secondary"
                            onClick={() => {
                              setPage('formulas');
                              onClose();
                            }}
                          >
                            Formula Vault
                          </button>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {activeTab === 'assist' && (
            <div className="space-y-4">
              <div className="rounded-xl border p-4 space-y-3" style={{ borderColor: 'var(--color-border)', background: 'var(--color-panel)' }}>
                <div className="flex items-center justify-between">
                  <div>
                    <h3 className="text-sm font-bold text-[var(--color-text)]">Manual Assist — Chunks &amp; Custom Prompts</h3>
                    <p className="text-xs text-[var(--color-muted)]">
                      Upload prepared PDF chunks cleanly in NotebookLM (without modifying your originals), paste each copied prompt into Studio -&gt; Video Overview, and attach the downloaded `.mp4` back here.
                    </p>
                  </div>
                  {job && job.chunk_files.length > 0 && (
                    <button
                      type="button"
                      className="btn btn-xs btn-secondary gap-1 shrink-0"
                      onClick={() => void api.videoFactory.openChunksFolder(job.id)}
                    >
                      <FolderOpen size={12} /> Open Chunks Folder
                    </button>
                  )}
                </div>

                {job && job.chunk_files.length > 0 ? (
                  <div className="space-y-1.5">
                    {job.chunk_files.map(c => (
                      <div key={c.chunkIndex} className="rounded-lg border px-3 py-2 text-xs flex items-center justify-between" style={{ borderColor: 'var(--color-border)', background: 'var(--color-panel2)' }}>
                        <span className="font-mono text-[11px] truncate">{c.chunkFilename}</span>
                        <span className="text-[11px] text-[var(--color-muted)] shrink-0">
                          Pages {c.startPage}–{c.endPage} ({Math.round((c.sizeBytes / (1024 * 1024)) * 10) / 10} MB){c.wasSplit ? ' · Split Chunk' : ''}
                        </span>
                      </div>
                    ))}
                  </div>
                ) : (
                  <div className="text-xs text-[var(--color-muted)]">
                    No chunk PDFs prepared yet. Create a plan from the Queue tab to select &amp; split detailed study notes.
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
