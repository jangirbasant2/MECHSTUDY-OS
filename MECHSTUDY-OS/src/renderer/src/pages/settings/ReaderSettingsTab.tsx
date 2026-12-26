import React from 'react';
import {
  BookOpen, Bell, Camera, Trash2, AlertTriangle,
  Eye, Mail, Send, Key, Cpu, CheckCircle2, ExternalLink, Sparkles, RotateCcw, Presentation,
} from 'lucide-react';
import { api } from '../../lib/api';
import { Badge, Spinner } from '../../components/ui';
import {
  DEFAULT_BKP_GP_TEACHING_STYLE,
  DEFAULT_WHITEBOARD_TEACHING_STYLE,
  PURE_GATE_TEACHING_STYLE,
  type ReaderSettings,
  type ReminderSettings,
  type EmailSettings,
  type AiModelInfo,
  type WhiteboardTeachingPreset,
} from '../../../../shared/types';

const OPENROUTER_PRESETS = [
  'openrouter/free',
  'google/gemma-4-31b-it:free',
  'nvidia/nemotron-3.5-lightning:free',
  'google/gemini-2.5-flash-lite',
  'anthropic/claude-sonnet-4.6',
  'openai/gpt-4o-mini',
  'deepseek/deepseek-r1-0528',
];

export function ReaderSettingsTab({
  toast,
}: {
  toast: (m: string, k?: 'info' | 'success' | 'error') => void;
}) {
  const [readerSettings, setReaderSettings] = React.useState<ReaderSettings>({
    defaultTool: 'select',
    defaultNoteColor: 'yellow',
    aiPanelWidth: 340,
  });
  const [reminderSettings, setReminderSettings] = React.useState<ReminderSettings>({
    enabled: true,
    dailyTime: '18:00',
    quietHoursStart: '23:00',
    quietHoursEnd: '08:00',
  });
  const [emailSettings, setEmailSettings] = React.useState<EmailSettings>({
    enabled: false,
    recipientEmail: '',
    studentName: 'Mechanical Engineering Scholar',
    dispatchTime: '07:30',
    smtpHost: 'smtp.gmail.com',
    smtpPort: 465,
    smtpSecure: true,
    smtpUser: '',
    smtpPass: '',
  });
  const [showSmtpPass, setShowSmtpPass] = React.useState(false);
  const [models, setModels] = React.useState<AiModelInfo[]>([]);
  const [orKeyInput, setOrKeyInput] = React.useState('');
  const [orModelInput, setOrModelInput] = React.useState('openrouter/free');
  const [showOrKey, setShowOrKey] = React.useState(false);
  const [testingOr, setTestingOr] = React.useState(false);
  const [orStatus, setOrStatus] = React.useState<{ ok: boolean; msg: string } | null>(null);
  const [gemKeyInput, setGemKeyInput] = React.useState('');
  const [gemModelInput, setGemModelInput] = React.useState('gemini-2.5-flash');
  const [showGemKey, setShowGemKey] = React.useState(false);
  const [testingGem, setTestingGem] = React.useState(false);
  const [gemStatus, setGemStatus] = React.useState<{ ok: boolean; msg: string } | null>(null);
  const [teachingPreset, setTeachingPreset] = React.useState<WhiteboardTeachingPreset>('bkp_gp_hybrid');
  const [teachingStyle, setTeachingStyle] = React.useState(DEFAULT_WHITEBOARD_TEACHING_STYLE);
  const [savingTeachingStyle, setSavingTeachingStyle] = React.useState(false);
  const [screenshotStats, setScreenshotStats] = React.useState<{ count: number; dirPath: string }>({
    count: 0,
    dirPath: '',
  });
  const [loading, setLoading] = React.useState(true);
  const [testingReminder, setTestingReminder] = React.useState(false);
  const [testingEmail, setTestingEmail] = React.useState(false);
  const [sendingTodayPlan, setSendingTodayPlan] = React.useState(false);
  const [cleaningScreenshots, setCleaningScreenshots] = React.useState(false);

  const loadData = React.useCallback(async () => {
    try {
      const [rSet, remSet, emSet, mdlList, ssStats, aiCfg] = await Promise.all([
        api.reader.getSettings(),
        api.reminders.getSettings(),
        api.email.getSettings().catch(() => ({
          enabled: false,
          recipientEmail: '',
          studentName: 'Student',
          dispatchTime: '07:30',
          smtpHost: 'smtp.gmail.com',
          smtpPort: 465,
          smtpSecure: true,
          smtpUser: '',
          smtpPass: '',
        })),
        api.ai.listModels().catch(() => []),
        api.ai.countScreenshots().catch(() => ({ count: 0, dirPath: '' })),
        api.ai.settings().catch(() => null),
      ]);
      setReaderSettings(rSet);
      setReminderSettings(remSet);
      setEmailSettings(emSet);
      setModels(mdlList);
      setScreenshotStats(ssStats);
      if (aiCfg) {
        setOrKeyInput(aiCfg.openrouterApiKey || '');
        setOrModelInput(aiCfg.openrouterModel || 'openrouter/free');
        setGemKeyInput(aiCfg.apiKey || '');
        setGemModelInput(aiCfg.selectedModel || 'gemini-2.5-flash');
        setTeachingPreset(aiCfg.whiteboardTeachingPreset || 'bkp_gp_hybrid');
        setTeachingStyle(aiCfg.whiteboardTeachingStyle || DEFAULT_WHITEBOARD_TEACHING_STYLE);
        if (aiCfg.openrouterApiKey) setOrStatus({ ok: true, msg: 'OpenRouter key encrypted & stored' });
        if (aiCfg.apiKey) setGemStatus({ ok: true, msg: 'Gemini key encrypted & stored' });
      }
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setLoading(false);
    }
  }, [toast]);

  React.useEffect(() => {
    void loadData();
  }, [loadData]);

  const updateReader = async (patch: Partial<ReaderSettings>) => {
    setReaderSettings(prev => ({ ...prev, ...patch }));
    try {
      await api.reader.updateSettings(patch);
      toast('Reader settings saved', 'success');
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };

  const updateReminder = async (patch: Partial<ReminderSettings>) => {
    setReminderSettings(prev => ({ ...prev, ...patch }));
    try {
      await api.reminders.updateSettings(patch);
      toast('Reminder settings saved', 'success');
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };

  const handleTestReminder = async () => {
    setTestingReminder(true);
    try {
      const res = await api.reminders.test();
      if (res.success) {
        toast(`Notification triggered: "${res.payload.title}"`, 'success');
      } else {
        toast('Windows notifications are disabled or unsupported on this system.', 'error');
      }
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setTestingReminder(false);
    }
  };

  const updateEmail = async (patch: Partial<EmailSettings>) => {
    setEmailSettings(prev => ({ ...prev, ...patch }));
    try {
      await api.email.updateSettings(patch);
      toast('Email dispatch settings saved', 'success');
    } catch (e: any) {
      toast(`Failed to save email settings: ${e?.message}`, 'error');
    }
  };

  const handleTestEmail = async () => {
    setTestingEmail(true);
    try {
      const res = await api.email.testConnection();
      toast(res.message, 'success');
    } catch (e: any) {
      toast(`Email connection test failed: ${e?.message}`, 'error');
    } finally {
      setTestingEmail(false);
    }
  };

  const handleSendTodayPlan = async () => {
    setSendingTodayPlan(true);
    try {
      const res = await api.email.sendTodayPlan(true);
      if (res.needsSetup) {
        toast(res.message, 'info');
      } else if (res.previewOnly) {
        toast(`📧 ${res.message}`, 'info');
      } else {
        toast(`✅ Today's plan successfully emailed to ${res.recipient}!`, 'success');
      }
    } catch (e: any) {
      toast(`Failed to dispatch today's plan: ${e?.message}`, 'error');
    } finally {
      setSendingTodayPlan(false);
    }
  };

  const handleCleanupScreenshots = async () => {
    setCleaningScreenshots(true);
    try {
      const res = await api.ai.cleanupScreenshots();
      const updated = await api.ai.countScreenshots();
      setScreenshotStats(updated);
      toast(`Cleaned up ${res.cleanedFiles} file(s) and ${res.cleanedRows} database record(s).`, 'success');
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setCleaningScreenshots(false);
    }
  };

  if (loading) {
    return (
      <div className="flex h-48 items-center justify-center">
        <Spinner size={18} />
      </div>
    );
  }

  const visionModels = (Array.isArray(models) ? models : []).filter(m => {
    const rawName = typeof m === 'string' ? m : (m?.name ?? m?.model ?? '');
    const name = String(rawName).toLowerCase();
    return (
      name.includes('gemini') ||
      name.includes('vision') ||
      name.includes('flash') ||
      name.includes('pro') ||
      name.includes('llava') ||
      name.includes('vl')
    );
  });

  const handleVerifyOpenRouter = async () => {
    if (!orKeyInput.trim()) {
      setOrStatus({ ok: false, msg: 'Enter your OpenRouter API key (sk-or-v1-...)' });
      toast('Enter an OpenRouter API key first', 'error');
      return;
    }
    setTestingOr(true);
    try {
      const res = await api.ai.testOpenRouterKey(orKeyInput.trim(), orModelInput.trim());
      if (res.ok) {
        await api.ai.updateSettings({
          openrouterApiKey: orKeyInput.trim(),
          openrouterModel: orModelInput.trim() || 'google/gemini-2.5-flash',
        });
        setOrStatus({ ok: true, msg: `Verified & saved (${res.model || orModelInput})` });
        toast('OpenRouter key verified and encrypted via safeStorage!', 'success');
      } else {
        setOrStatus({ ok: false, msg: res.error || 'OpenRouter verification failed' });
        toast(res.error || 'OpenRouter verification failed', 'error');
      }
    } catch (err: any) {
      const msg = err?.message || 'Verification failed';
      setOrStatus({ ok: false, msg });
      toast(msg, 'error');
    } finally {
      setTestingOr(false);
    }
  };

  const handleSaveOpenRouterModelOnly = async () => {
    try {
      await api.ai.updateSettings({ openrouterModel: orModelInput.trim() || 'google/gemini-2.5-flash' });
      toast('OpenRouter model updated', 'success');
    } catch (err: any) {
      toast(err?.message || 'Could not save model', 'error');
    }
  };

  const handleVerifyGemini = async () => {
    if (!gemKeyInput.trim()) {
      setGemStatus({ ok: false, msg: 'Enter your Google AI Studio API key' });
      toast('Enter a Google AI Studio key first', 'error');
      return;
    }
    setTestingGem(true);
    try {
      const res = await api.ai.testKey(gemKeyInput.trim(), gemModelInput);
      if (res.ok) {
        await api.ai.updateSettings({ apiKey: gemKeyInput.trim(), selectedModel: gemModelInput });
        setGemStatus({ ok: true, msg: 'Verified & saved for Spark Live Voice (Leda) & OCR' });
        toast('Google AI Studio key verified and encrypted!', 'success');
      } else {
        setGemStatus({ ok: false, msg: res.error || 'Gemini key test failed' });
        toast(res.error || 'Gemini key test failed', 'error');
      }
    } catch (err: any) {
      const msg = err?.message || 'Verification failed';
      setGemStatus({ ok: false, msg });
      toast(msg, 'error');
    } finally {
      setTestingGem(false);
    }
  };

  const handlePresetChange = async (nextPreset: WhiteboardTeachingPreset) => {
    setTeachingPreset(nextPreset);
    const nextStyle =
      nextPreset === 'pure_gate'
        ? PURE_GATE_TEACHING_STYLE
        : nextPreset === 'bkp_gp_hybrid'
          ? DEFAULT_BKP_GP_TEACHING_STYLE
          : teachingStyle;
    if (nextPreset !== 'custom') {
      setTeachingStyle(nextStyle);
    }
    try {
      await api.ai.updateSettings({
        whiteboardTeachingPreset: nextPreset,
        ...(nextPreset !== 'custom' ? { whiteboardTeachingStyle: nextStyle } : {}),
      });
      toast('Teaching persona updated', 'success');
    } catch (err: any) {
      toast(err?.message || 'Could not update persona', 'error');
    }
  };

  const handleSaveTeachingStyle = async () => {
    setSavingTeachingStyle(true);
    try {
      const normalized = teachingStyle.trim() || DEFAULT_WHITEBOARD_TEACHING_STYLE;
      await api.ai.updateSettings({
        whiteboardTeachingPreset: teachingPreset,
        whiteboardTeachingStyle: normalized,
      });
      setTeachingStyle(normalized);
      toast('Whiteboard professor teaching style saved', 'success');
    } catch (err: any) {
      toast(err?.message || 'Could not save teaching style', 'error');
    } finally {
      setSavingTeachingStyle(false);
    }
  };

  const handleResetTeachingStyle = async () => {
    setTeachingPreset('bkp_gp_hybrid');
    setTeachingStyle(DEFAULT_BKP_GP_TEACHING_STYLE);
    setSavingTeachingStyle(true);
    try {
      await api.ai.updateSettings({
        whiteboardTeachingPreset: 'bkp_gp_hybrid',
        whiteboardTeachingStyle: DEFAULT_BKP_GP_TEACHING_STYLE,
      });
      toast('Reset to BKP + GP Sir Hybrid default style', 'success');
    } catch (err: any) {
      toast(err?.message || 'Could not reset teaching style', 'error');
    } finally {
      setSavingTeachingStyle(false);
    }
  };

  return (
    <div className="space-y-4">
      {/* Dedicated Dual AI Engine Config: OpenRouter + Google AI Studio (Leda Voice) */}
      <div className="grid gap-4 lg:grid-cols-2">
        <section className="card p-4" data-testid="settings-openrouter-card">
          <div className="mb-3 flex items-start justify-between gap-2">
            <div className="flex items-start gap-2">
              <Cpu size={16} className="mt-0.5 text-cyan-400" />
              <div>
                <div className="text-[13px] font-semibold">OpenRouter (openrouter.ai) — AI Tutor &amp; Whiteboard</div>
                <div className="text-[11px]" style={{ color: 'var(--color-muted)' }}>
                  Dedicated engine for AI Tutor chat, Reader AI, Verified Numerical Solver, and Whiteboard Pencil Scripts.
                </div>
              </div>
            </div>
            <button
              type="button"
              onClick={() => void api.app.openExternal('https://openrouter.ai/keys')}
              className="inline-flex items-center gap-1 text-[10.5px] text-cyan-400 hover:underline shrink-0"
            >
              <span>Keys</span>
              <ExternalLink size={10} />
            </button>
          </div>

          <div className="space-y-3">
            <div>
              <div className="mb-1 flex items-center justify-between">
                <label className="text-[11px] font-medium" style={{ color: 'var(--color-muted)' }}>
                  OpenRouter API Key (OS safeStorage encrypted)
                </label>
                <button type="button" className="text-[10.5px] text-cyan-400 hover:underline" onClick={() => setShowOrKey(v => !v)}>
                  {showOrKey ? 'Hide' : 'Show'}
                </button>
              </div>
              <input
                type={showOrKey ? 'text' : 'password'}
                className="input w-full text-xs font-mono"
                placeholder="sk-or-v1-..."
                value={orKeyInput}
                onChange={e => setOrKeyInput(e.target.value)}
              />
            </div>

            <div className="grid gap-2 sm:grid-cols-2">
              <div>
                <label className="mb-1 block text-[11px] font-medium" style={{ color: 'var(--color-muted)' }}>
                  Recommended Preset
                </label>
                <select
                  className="select w-full text-xs"
                  value={OPENROUTER_PRESETS.includes(orModelInput) ? orModelInput : '__custom__'}
                  onChange={e => {
                    if (e.target.value !== '__custom__') {
                      setOrModelInput(e.target.value);
                    }
                  }}
                >
                  <option value="openrouter/free">openrouter/free (Free Auto-Router)</option>
                  <option value="google/gemma-4-31b-it:free">google/gemma-4-31b-it:free</option>
                  <option value="nvidia/nemotron-3.5-lightning:free">nvidia/nemotron-3.5-lightning:free</option>
                  <option value="google/gemini-2.5-flash-lite">google/gemini-2.5-flash-lite</option>
                  <option value="anthropic/claude-sonnet-4.6">anthropic/claude-sonnet-4.6</option>
                  <option value="openai/gpt-4o-mini">openai/gpt-4o-mini</option>
                  <option value="deepseek/deepseek-r1-0528">deepseek/deepseek-r1-0528</option>
                  <option value="__custom__">Custom Model Slug…</option>
                </select>
              </div>

              <div>
                <label className="mb-1 block text-[11px] font-medium" style={{ color: 'var(--color-muted)' }}>
                  OpenRouter Model Slug
                </label>
                <input
                  type="text"
                  className="input w-full text-xs font-mono"
                  placeholder="provider/model-name"
                  value={orModelInput}
                  onChange={e => setOrModelInput(e.target.value)}
                  onBlur={() => void handleSaveOpenRouterModelOnly()}
                />
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
              <div className="flex items-center gap-1.5 text-[11px]">
                {orStatus ? (
                  <span className={orStatus.ok ? 'text-emerald-400 flex items-center gap-1' : 'text-rose-400'}>
                    {orStatus.ok && <CheckCircle2 size={12} />}
                    {orStatus.msg}
                  </span>
                ) : (
                  <span style={{ color: 'var(--color-faint)' }}>Key never leaves Node main process</span>
                )}
              </div>
              <button
                type="button"
                className="btn btn-sm btn-primary gap-1.5"
                onClick={() => void handleVerifyOpenRouter()}
                disabled={testingOr}
              >
                {testingOr ? <Spinner size={12} /> : <CheckCircle2 size={12} />}
                Verify OpenRouter Key
              </button>
            </div>
          </div>
        </section>

        <section className="card p-4" data-testid="settings-gemini-voice-card">
          <div className="mb-3 flex items-start justify-between gap-2">
            <div className="flex items-start gap-2">
              <Sparkles size={16} className="mt-0.5 text-amber-400" />
              <div>
                <div className="text-[13px] font-semibold">Google AI Studio — Spark Live Voice (Leda) &amp; OCR</div>
                <div className="text-[11px]" style={{ color: 'var(--color-muted)' }}>
                  Kept isolated for real-time full-duplex Gemini Live Voice (Leda), scanned PDF OCR, PYQ vision, and Video Factory.
                </div>
              </div>
            </div>
            <button
              type="button"
              onClick={() => void api.app.openExternal('https://aistudio.google.com/apikey')}
              className="inline-flex items-center gap-1 text-[10.5px] text-amber-400 hover:underline shrink-0"
            >
              <span>AI Studio</span>
              <ExternalLink size={10} />
            </button>
          </div>

          <div className="space-y-3">
            <div>
              <div className="mb-1 flex items-center justify-between">
                <label className="text-[11px] font-medium" style={{ color: 'var(--color-muted)' }}>
                  Google AI Studio Key (OS safeStorage encrypted)
                </label>
                <button type="button" className="text-[10.5px] text-amber-400 hover:underline" onClick={() => setShowGemKey(v => !v)}>
                  {showGemKey ? 'Hide' : 'Show'}
                </button>
              </div>
              <input
                type={showGemKey ? 'text' : 'password'}
                className="input w-full text-xs font-mono"
                placeholder="AIzaSy..."
                value={gemKeyInput}
                onChange={e => setGemKeyInput(e.target.value)}
              />
            </div>

            <div>
              <label className="mb-1 block text-[11px] font-medium" style={{ color: 'var(--color-muted)' }}>
                Gemini OCR / Vision Model (Voice uses Gemini Live Leda)
              </label>
              <select
                className="select w-full text-xs"
                value={gemModelInput}
                onChange={e => setGemModelInput(e.target.value)}
              >
                <option value="gemini-2.5-flash">gemini-2.5-flash (Recommended)</option>
                <option value="gemini-2.5-flash-lite">gemini-2.5-flash-lite (Lightweight)</option>
              </select>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
              <div className="flex items-center gap-1.5 text-[11px]">
                {gemStatus ? (
                  <span className={gemStatus.ok ? 'text-emerald-400 flex items-center gap-1' : 'text-rose-400'}>
                    {gemStatus.ok && <CheckCircle2 size={12} />}
                    {gemStatus.msg}
                  </span>
                ) : (
                  <span style={{ color: 'var(--color-faint)' }}>Powers Spark Live Voice (Leda)</span>
                )}
              </div>
              <button
                type="button"
                className="btn btn-sm gap-1.5"
                onClick={() => void handleVerifyGemini()}
                disabled={testingGem}
              >
                {testingGem ? <Spinner size={12} /> : <CheckCircle2 size={12} />}
                Verify Gemini Key
              </button>
            </div>
          </div>
        </section>
      </div>

      {/* Whiteboard Professor Teaching Style */}
      <section className="card p-4" data-testid="settings-whiteboard-teaching-style">
        <div className="mb-3 flex flex-wrap items-start justify-between gap-2">
          <div className="flex items-start gap-2">
            <Presentation size={16} className="mt-0.5 text-sky-400" />
            <div>
              <div className="text-[13px] font-semibold">Whiteboard Teaching Persona &amp; Rigor</div>
              <div className="text-[11px]" style={{ color: 'var(--color-muted)' }}>
                Select BKP visual Hinglish intuition + GP Sir Math zero-skip rigor, Pure GATE formal mode, or customize your own prompt.
              </div>
            </div>
          </div>
          <Badge>
            {teachingPreset === 'bkp_gp_hybrid'
              ? 'BKP + GP Hybrid'
              : teachingPreset === 'pure_gate'
                ? 'Pure GATE'
                : 'Custom'}
          </Badge>
        </div>

        <div className="mb-2.5 flex flex-wrap items-center gap-2">
          <label className="text-[11px] font-medium" style={{ color: 'var(--color-muted)' }}>
            Persona Preset:
          </label>
          <select
            className="select text-xs max-w-xs"
            value={teachingPreset}
            onChange={e => void handlePresetChange(e.target.value as WhiteboardTeachingPreset)}
            data-testid="settings-whiteboard-preset-select"
          >
            <option value="bkp_gp_hybrid">BKP + GP Sir Hybrid (Default)</option>
            <option value="pure_gate">Pure GATE Professor</option>
            <option value="custom">Custom Style Prompt</option>
          </select>
        </div>

        <textarea
          rows={5}
          className="input w-full text-xs leading-relaxed"
          value={teachingStyle}
          onChange={e => {
            setTeachingStyle(e.target.value);
            if (teachingPreset !== 'custom') setTeachingPreset('custom');
          }}
          placeholder={DEFAULT_WHITEBOARD_TEACHING_STYLE}
        />

        <div className="mt-2 flex flex-wrap items-center justify-end gap-2">
          <button
            type="button"
            className="btn btn-sm gap-1.5"
            onClick={() => void handleResetTeachingStyle()}
            disabled={savingTeachingStyle}
          >
            <RotateCcw size={12} />
            Reset to BKP + GP Default
          </button>
          <button
            type="button"
            className="btn btn-primary btn-sm gap-1.5"
            onClick={() => void handleSaveTeachingStyle()}
            disabled={savingTeachingStyle}
          >
            {savingTeachingStyle ? <Spinner size={12} /> : <CheckCircle2 size={12} />}
            Save Teaching Style
          </button>
        </div>
      </section>

      {/* PDF Reader Defaults */}
      <section className="card p-4">
        <div className="mb-3 flex items-start gap-2">
          <BookOpen size={16} className="mt-0.5" style={{ color: 'var(--color-accent)' }} />
          <div>
            <div className="text-[13px] font-semibold">PDF Reader Preferences</div>
            <div className="text-[11px]" style={{ color: 'var(--color-muted)' }}>
              Configure your default interaction tools and sticky note appearance.
            </div>
          </div>
        </div>

        <div className="grid gap-3 sm:grid-cols-3">
          <div>
            <label className="mb-1 block text-[11px] font-medium" style={{ color: 'var(--color-muted)' }}>
              Default Reading Tool
            </label>
            <select
              className="select w-full text-xs"
              value={readerSettings.defaultTool}
              onChange={e => void updateReader({ defaultTool: e.target.value as any })}
            >
              <option value="select">Select Text (Esc)</option>
              <option value="highlight">Highlighter (H)</option>
              <option value="pan">Hand / Pan tool</option>
              <option value="pen">Freehand Pen</option>
              <option value="note">Sticky Note (N)</option>
            </select>
          </div>

          <div>
            <label className="mb-1 block text-[11px] font-medium" style={{ color: 'var(--color-muted)' }}>
              Default Sticky Note Color
            </label>
            <select
              className="select w-full text-xs"
              value={readerSettings.defaultNoteColor}
              onChange={e => void updateReader({ defaultNoteColor: e.target.value as any })}
            >
              <option value="yellow">Yellow (Classic)</option>
              <option value="blue">Blue (Soft)</option>
              <option value="pink">Pink (Alert)</option>
              <option value="green">Green (Formulas)</option>
            </select>
          </div>

          <div>
            <label className="mb-1 block text-[11px] font-medium" style={{ color: 'var(--color-muted)' }}>
              AI Panel Width
            </label>
            <select
              className="select w-full text-xs"
              value={readerSettings.aiPanelWidth}
              onChange={e => void updateReader({ aiPanelWidth: Number(e.target.value) })}
            >
              <option value={320}>Standard (320px)</option>
              <option value={380}>Comfortable (380px)</option>
              <option value={440}>Wide / Math (440px)</option>
            </select>
          </div>
        </div>
      </section>

      {/* Daily Study Reminders */}
      <section className="card p-4">
        <div className="mb-3 flex items-start justify-between">
          <div className="flex items-start gap-2">
            <Bell size={16} className="mt-0.5" style={{ color: 'var(--color-accent)' }} />
            <div>
              <div className="text-[13px] font-semibold">Daily Study Reminders</div>
              <div className="text-[11px]" style={{ color: 'var(--color-muted)' }}>
                Native desktop notifications for today's scheduled tasks. Clicking starts your session, timer, and opens the PDF.
              </div>
            </div>
          </div>
          <button
            className="btn btn-sm gap-1"
            onClick={() => void handleTestReminder()}
            disabled={testingReminder}
            title="Trigger an immediate test desktop notification"
          >
            {testingReminder ? <Spinner size={12} /> : <Bell size={12} />}
            Test Notification
          </button>
        </div>

        <div className="space-y-3">
          <label className="flex cursor-pointer items-center gap-2 text-xs">
            <input
              type="checkbox"
              className="checkbox"
              checked={reminderSettings.enabled}
              onChange={e => void updateReminder({ enabled: e.target.checked })}
            />
            <span className="font-medium">Enable daily study reminder notifications</span>
          </label>

          <div className="grid gap-3 sm:grid-cols-3 pt-1">
            <div>
              <label className="mb-1 block text-[11px]" style={{ color: 'var(--color-muted)' }}>
                Scheduled Reminder Time
              </label>
              <input
                type="time"
                className="input w-full text-xs"
                value={reminderSettings.dailyTime}
                onChange={e => void updateReminder({ dailyTime: e.target.value })}
              />
            </div>
            <div>
              <label className="mb-1 block text-[11px]" style={{ color: 'var(--color-muted)' }}>
                Quiet Hours Start
              </label>
              <input
                type="time"
                className="input w-full text-xs"
                value={reminderSettings.quietHoursStart}
                onChange={e => void updateReminder({ quietHoursStart: e.target.value })}
              />
            </div>
            <div>
              <label className="mb-1 block text-[11px]" style={{ color: 'var(--color-muted)' }}>
                Quiet Hours End
              </label>
              <input
                type="time"
                className="input w-full text-xs"
                value={reminderSettings.quietHoursEnd}
                onChange={e => void updateReminder({ quietHoursEnd: e.target.value })}
              />
            </div>
          </div>

          <div className="rounded-md border p-2.5 text-[11px] leading-snug" style={{ borderColor: 'var(--color-border)', background: 'var(--color-panel2)' }}>
            <span className="font-semibold">⚡ Study Start Action: </span>
            When you click a reminder notification, MECHSTUDY-OS brings itself to focus, starts an active study session in SQLite, activates the global timer, and opens the relevant textbook or notes page immediately.
          </div>
        </div>
      </section>

      {/* Daily Study Plan Email Notifications & Dispatch */}
      <section className="card p-4">
        <div className="mb-3 flex items-start justify-between">
          <div className="flex items-start gap-2">
            <Mail size={16} className="mt-0.5 text-blue-400" />
            <div>
              <div className="text-[13px] font-semibold">Daily Study Plan Email Notifications &amp; Dispatch</div>
              <div className="text-[11px]" style={{ color: 'var(--color-muted)' }}>
                Automated daily study timetable emails with countdowns, current sprint phase (Syllabus vs Exam Pattern), and planned session targets.
              </div>
            </div>
          </div>
          <div className="flex items-center gap-1.5">
            <button
              className="btn btn-sm gap-1"
              onClick={() => void handleTestEmail()}
              disabled={testingEmail || !emailSettings.recipientEmail}
              title="Test SMTP connection and send a test email"
            >
              {testingEmail ? <Spinner size={12} /> : <Mail size={12} />}
              Test Connection
            </button>
            <button
              className="btn btn-sm btn-primary gap-1"
              onClick={() => void handleSendTodayPlan()}
              disabled={sendingTodayPlan || !emailSettings.recipientEmail}
              title="Dispatch today's schedule to your email now"
            >
              {sendingTodayPlan ? <Spinner size={12} /> : <Send size={12} />}
              Send Today's Plan
            </button>
          </div>
        </div>

        <div className="space-y-3">
          <label className="flex cursor-pointer items-center gap-2 text-xs">
            <input
              type="checkbox"
              className="checkbox"
              checked={emailSettings.enabled}
              onChange={e => void updateEmail({ enabled: e.target.checked })}
            />
            <span className="font-medium">Enable automated morning study plan emails</span>
          </label>

          <div className="grid gap-3 sm:grid-cols-3 pt-1">
            <div>
              <label className="mb-1 block text-[11px]" style={{ color: 'var(--color-muted)' }}>
                Recipient Email Address *
              </label>
              <input
                type="email"
                placeholder="your.email@gmail.com"
                className="input w-full text-xs"
                value={emailSettings.recipientEmail}
                onChange={e => void updateEmail({ recipientEmail: e.target.value })}
              />
            </div>
            <div>
              <label className="mb-1 block text-[11px]" style={{ color: 'var(--color-muted)' }}>
                Student Name
              </label>
              <input
                type="text"
                placeholder="Scholar Name"
                className="input w-full text-xs"
                value={emailSettings.studentName}
                onChange={e => void updateEmail({ studentName: e.target.value })}
              />
            </div>
            <div>
              <label className="mb-1 block text-[11px]" style={{ color: 'var(--color-muted)' }}>
                Morning Dispatch Time
              </label>
              <input
                type="time"
                className="input w-full text-xs"
                value={emailSettings.dispatchTime}
                onChange={e => void updateEmail({ dispatchTime: e.target.value })}
              />
            </div>
          </div>

          {/* SMTP Credentials */}
          <div className="rounded-lg border p-3 space-y-3" style={{ borderColor: 'var(--color-border)', background: 'var(--color-panel2)' }}>
            <div className="flex items-center justify-between">
              <span className="text-[12px] font-semibold text-[var(--color-text)] flex items-center gap-1.5">
                <Key size={13} className="text-amber-400" /> Direct SMTP Delivery (e.g. Gmail, Outlook, Custom)
              </span>
              <span className="text-[10.5px] text-[var(--color-muted)]">
                Required for direct inbox delivery without opening local email clients
              </span>
            </div>

            <div className="grid gap-2.5 sm:grid-cols-4">
              <div className="sm:col-span-2">
                <label className="mb-1 block text-[10.5px]" style={{ color: 'var(--color-muted)' }}>SMTP Host</label>
                <input
                  type="text"
                  placeholder="smtp.gmail.com"
                  className="input w-full text-xs"
                  value={emailSettings.smtpHost}
                  onChange={e => void updateEmail({ smtpHost: e.target.value })}
                />
              </div>
              <div>
                <label className="mb-1 block text-[10.5px]" style={{ color: 'var(--color-muted)' }}>Port</label>
                <input
                  type="number"
                  placeholder="465"
                  className="input w-full text-xs"
                  value={emailSettings.smtpPort}
                  onChange={e => void updateEmail({ smtpPort: Number(e.target.value) || 465 })}
                />
              </div>
              <div className="flex items-end pb-1.5">
                <label className="flex cursor-pointer items-center gap-1.5 text-xs">
                  <input
                    type="checkbox"
                    className="checkbox"
                    checked={emailSettings.smtpSecure}
                    onChange={e => void updateEmail({ smtpSecure: e.target.checked })}
                  />
                  <span>SSL / TLS</span>
                </label>
              </div>
            </div>

            <div className="grid gap-2.5 sm:grid-cols-2">
              <div>
                <label className="mb-1 block text-[10.5px]" style={{ color: 'var(--color-muted)' }}>
                  SMTP Username / Gmail Address
                </label>
                <input
                  type="text"
                  placeholder="username@gmail.com"
                  className="input w-full text-xs"
                  value={emailSettings.smtpUser}
                  onChange={e => void updateEmail({ smtpUser: e.target.value })}
                />
              </div>
              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="block text-[10.5px]" style={{ color: 'var(--color-muted)' }}>
                    SMTP Password / Gmail App Password
                  </label>
                  <button
                    type="button"
                    className="text-[10px] text-blue-400 hover:underline"
                    onClick={() => setShowSmtpPass(!showSmtpPass)}
                  >
                    {showSmtpPass ? 'Hide' : 'Show'}
                  </button>
                </div>
                <input
                  type={showSmtpPass ? 'text' : 'password'}
                  placeholder="16-character App Password"
                  className="input w-full text-xs"
                  value={emailSettings.smtpPass}
                  onChange={e => void updateEmail({ smtpPass: e.target.value })}
                />
              </div>
            </div>

            <p className="text-[11px] leading-relaxed text-[var(--color-muted)] m-0">
              💡 <strong>Gmail Tip:</strong> To send emails from your personal Gmail, enable 2-Step Verification in your Google Account and generate an <strong>App Password</strong> at <code>myaccount.google.com/apppasswords</code>. Paste the 16-character app password above.
            </p>
          </div>
        </div>
      </section>

      {/* Vision & Diagram Understanding */}
      <section className="card p-4">
        <div className="mb-3 flex items-start gap-2">
          <Eye size={16} className="mt-0.5" style={{ color: 'var(--color-accent)' }} />
          <div>
            <div className="text-[13px] font-semibold">Vision & Diagram Inspection</div>
            <div className="text-[11px]" style={{ color: 'var(--color-muted)' }}>
              Multimodal Gemini Flash models analyze cropped diagrams, thermodynamic cycles, and equations captured with the PDF Reader screenshot tool.
            </div>
          </div>
        </div>

        <div className="space-y-2 text-xs">
          {visionModels.length > 0 ? (
            <div className="flex items-center gap-2">
              <Badge color="var(--color-accent2)">Multimodal Gemini Ready</Badge>
              <span className="text-[11.5px]" style={{ color: 'var(--color-muted)' }}>
                Supported: {visionModels.map(m => typeof m === 'string' ? m : (m?.name || m?.model || '')).join(', ')}
              </span>
            </div>
          ) : (
            <div className="rounded-md border p-2.5 text-[11px] leading-snug" style={{ borderColor: 'var(--color-border)', background: 'var(--color-panel2)' }}>
              <div className="flex items-center gap-1.5 font-semibold text-amber-500">
                <AlertTriangle size={13} /> Offline OCR Fallback Active
              </div>
              <p className="mt-1" style={{ color: 'var(--color-muted)' }}>
                Add your Google AI Studio API key in the top bar to enable direct Gemini Vision diagram inspection, or use local Tesseract OCR for cropped PDF screenshots.
              </p>
            </div>
          )}
        </div>
      </section>

      {/* Temporary Screenshot Storage Management */}
      <section className="card p-4">
        <div className="mb-3 flex items-start justify-between">
          <div className="flex items-start gap-2">
            <Camera size={16} className="mt-0.5" style={{ color: 'var(--color-accent)' }} />
            <div>
              <div className="text-[13px] font-semibold">Temporary Screenshot Storage</div>
              <div className="text-[11px]" style={{ color: 'var(--color-muted)' }}>
                Cropped regions captured in the PDF reader are stored temporarily to protect disk space and privacy.
              </div>
            </div>
          </div>
          <button
            className="btn btn-sm gap-1"
            onClick={() => void handleCleanupScreenshots()}
            disabled={cleaningScreenshots}
            title="Clean up all expired screenshots immediately"
          >
            {cleaningScreenshots ? <Spinner size={12} /> : <Trash2 size={12} />}
            Clean Up Expired
          </button>
        </div>

        <div className="space-y-2 text-xs">
          <div className="flex items-center justify-between border-b pb-2" style={{ borderColor: 'var(--color-border)' }}>
            <span style={{ color: 'var(--color-muted)' }}>Active Temporary Screenshots</span>
            <span className="font-semibold">{screenshotStats.count} file(s)</span>
          </div>
          <div className="flex items-center justify-between border-b pb-2" style={{ borderColor: 'var(--color-border)' }}>
            <span style={{ color: 'var(--color-muted)' }}>Automatic Expiry Policy</span>
            <Badge color="var(--color-accent)">Strict 5-message countdown</Badge>
          </div>
          <p className="text-[11px] leading-snug" style={{ color: 'var(--color-faint)' }}>
            Every screenshot is automatically deleted from disk and SQLite after 5 subsequent messages in the conversation, when the conversation is deleted, or on application startup.
          </p>
        </div>
      </section>
    </div>
  );
}
