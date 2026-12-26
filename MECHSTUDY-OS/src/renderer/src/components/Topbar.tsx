import React from 'react';
import {
  Search, StickyNote, Sun, Moon, Play, Pause, Square, Timer,
  PanelLeftClose, GraduationCap, Sparkles, Bot, Eye, EyeOff,
  Loader2, ChevronDown, Cpu,
  LogIn, Lock, HelpCircle, Settings, Shield, Award, LogOut, LayoutGrid,
} from 'lucide-react';
import { useApp } from '../store';
import { pageTitle } from './Sidebar';
import { clock } from '../lib/format';
import { api } from '../lib/api';

export function Topbar() {
  const page = useApp(s => s.page);
  const setPage = useApp(s => s.setPage);
  const setPaletteOpen = useApp(s => s.setPaletteOpen);
  const setGuideOpen = useApp(s => s.setGuideOpen);
  const openQuickNote = useApp(s => s.openQuickNote);
  const theme = useApp(s => s.theme);
  const setTheme = useApp(s => s.setTheme);
  const timer = useApp(s => s.timer);
  const setTimer = useApp(s => s.setTimer);
  const resetTimer = useApp(s => s.resetTimer);
  const toast = useApp(s => s.toast);
  const toggleSidebarVisible = useApp(s => s.toggleSidebarVisible);
  const activeExamMode = useApp(s => s.activeExamMode);
  const setActiveExamMode = useApp(s => s.setActiveExamMode);
  const currentUser = useApp(s => s.currentUser);
  const logoutUser = useApp(s => s.logoutUser);
  const simpleSidebar = useApp(s => s.simpleSidebar);
  const setSimpleSidebar = useApp(s => s.setSimpleSidebar);
  const setUpgradeModalOpen = useApp(s => s.setUpgradeModalOpen);

  // Dual AI Engine Header Menu state (OpenRouter for Tutor/Whiteboard + Gemini for Spark Leda Voice/OCR)
  const [aiMenuOpen, setAiMenuOpen] = React.useState(false);
  const [accountMenuOpen, setAccountMenuOpen] = React.useState(false);
  const [openrouterKey, setOpenrouterKey] = React.useState('');
  const [openrouterModel, setOpenrouterModel] = React.useState('openrouter/free');
  const [showOrKey, setShowOrKey] = React.useState(false);
  const [orKeyStatus, setOrKeyStatus] = React.useState<'checking' | 'connected' | 'error' | 'none'>('none');
  const [apiKey, setApiKey] = React.useState('');
  const [showKey, setShowKey] = React.useState(false);
  const [selectedModel, setSelectedModel] = React.useState('gemini-2.5-flash');
  const [autoOcr, setAutoOcr] = React.useState(true);
  const [keyStatus, setKeyStatus] = React.useState<'checking' | 'connected' | 'error' | 'none'>('none');
  const [statusMessage, setStatusMessage] = React.useState<string>('');
  const [isTesting, setIsTesting] = React.useState(false);
  const [isTestingOr, setIsTestingOr] = React.useState(false);

  const menuRef = React.useRef<HTMLDivElement>(null);
  const accountMenuRef = React.useRef<HTMLDivElement>(null);

  // Load existing AI settings on mount
  React.useEffect(() => {
    api.ai.settings()
      .then((cfg) => {
        if (cfg.openrouterApiKey) {
          setOpenrouterKey(cfg.openrouterApiKey);
          setOrKeyStatus('connected');
        } else {
          setOrKeyStatus('none');
        }
        if (cfg.openrouterModel) setOpenrouterModel(cfg.openrouterModel);
        if (cfg.apiKey) {
          setApiKey(cfg.apiKey);
          setKeyStatus('connected');
          setStatusMessage('Gemini Voice & OCR Ready');
        } else {
          setKeyStatus('none');
          setStatusMessage('No Gemini Key');
        }
        if (cfg.selectedModel) setSelectedModel(cfg.selectedModel);
        if (cfg.autoOcr !== undefined) setAutoOcr(cfg.autoOcr);
      })
      .catch(() => {});
  }, []);

  // Close dropdowns when clicking outside
  React.useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setAiMenuOpen(false);
      }
      if (accountMenuRef.current && !accountMenuRef.current.contains(e.target as Node)) {
        setAccountMenuOpen(false);
      }
    };
    if (aiMenuOpen || accountMenuOpen) {
      document.addEventListener('mousedown', handleClickOutside);
    }
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
    };
  }, [aiMenuOpen, accountMenuOpen]);

  const onToggleTheme = () => {
    setTheme(theme === 'dark' ? 'light' : 'dark');
  };

  const pauseResume = () => {
    setTimer({ running: !timer.running });
  };

  const stopTimer = async () => {
    if (timer.sessionId) {
      try {
        await api.sessions.end(timer.sessionId, timer.elapsed);
        toast(`Session saved: ${clock(timer.elapsed)}`, 'success');
      } catch (e) {
        toast(`Could not save session: ${(e as Error).message}`, 'error');
      }
    }
    resetTimer();
  };

  const handleTestAndSaveOpenRouter = async () => {
    if (!openrouterKey.trim()) {
      setOrKeyStatus('none');
      toast('Please enter an OpenRouter API key.', 'error');
      return;
    }
    setIsTestingOr(true);
    setOrKeyStatus('checking');
    try {
      const res = await api.ai.testOpenRouterKey(openrouterKey.trim(), openrouterModel.trim());
      if (res.ok) {
        setOrKeyStatus('connected');
        await api.ai.updateSettings({
          openrouterApiKey: openrouterKey.trim(),
          openrouterModel: openrouterModel.trim() || 'google/gemini-2.5-flash',
        });
        toast('OpenRouter connected & encrypted!', 'success');
      } else {
        setOrKeyStatus('error');
        toast(`OpenRouter Test Failed: ${res.error || 'Invalid key'}`, 'error');
      }
    } catch (err: any) {
      setOrKeyStatus('error');
      toast(`OpenRouter error: ${err?.message || 'Connection failed'}`, 'error');
    } finally {
      setIsTestingOr(false);
    }
  };

  const handleTestAndSaveKey = async () => {
    if (!apiKey.trim()) {
      setKeyStatus('none');
      setStatusMessage('Please enter an API Key.');
      toast('Please enter a Google AI Studio API key.', 'error');
      return;
    }

    setIsTesting(true);
    setKeyStatus('checking');
    setStatusMessage('Testing connection...');

    try {
      const res = await api.ai.testKey(apiKey.trim(), selectedModel);
      if (res.ok) {
        setKeyStatus('connected');
        setStatusMessage('Connected to Gemini');
        await api.ai.updateSettings({
          apiKey: apiKey.trim(),
          selectedModel,
          autoOcr,
        });
        toast('Google AI Studio connected successfully!', 'success');
      } else {
        setKeyStatus('error');
        setStatusMessage(res.error || 'Connection failed');
        toast(`API Test Failed: ${res.error || 'Invalid API key'}`, 'error');
      }
    } catch (err: any) {
      setKeyStatus('error');
      const msg = err?.message || 'Connection failed';
      setStatusMessage(msg);
      toast(`API Connection error: ${msg}`, 'error');
    } finally {
      setIsTesting(false);
    }
  };

  const handleModelChange = async (e: React.ChangeEvent<HTMLSelectElement>) => {
    const nextModel = e.target.value;
    setSelectedModel(nextModel);
    try {
      await api.ai.updateSettings({ selectedModel: nextModel });
      toast(`Active model set to ${nextModel}`, 'info');
    } catch {
      // Non-fatal
    }
  };

  const handleAutoOcrToggle = async () => {
    const next = !autoOcr;
    setAutoOcr(next);
    try {
      await api.ai.updateSettings({ autoOcr: next });
      toast(next ? 'Automatic Scanned-PDF OCR enabled' : 'Automatic Scanned-PDF OCR disabled', 'info');
    } catch {
      // Non-fatal
    }
  };

  return (
    <header
      className="no-select flex h-12 shrink-0 items-center justify-between gap-2 border-b px-3"
      style={{ background: 'var(--color-panel)', borderColor: 'var(--color-border)' }}
      data-testid="topbar"
    >
      <div className="flex min-w-0 items-center gap-2 shrink-0">
        <button
          className="btn btn-ghost btn-icon"
          onClick={toggleSidebarVisible}
          title="Hide sidebar (Ctrl+B)"
          aria-label="Hide sidebar"
          data-testid="topbar-sidebar-toggle"
        >
          <PanelLeftClose size={16} />
        </button>

        <div className="flex min-w-0 items-baseline gap-2">
          <h1 className="truncate text-[14px] font-semibold">{pageTitle(page)}</h1>
        </div>
      </div>

      {/* Center: Global RTU <-> GATE Mode Switch (non-overlapping flex slot) */}
      <div className="flex items-center shrink-0" data-testid="top-exam-switch">
        <div
          className="flex items-center rounded-lg border p-0.5 shadow-xs transition-all"
          style={{
            background: 'var(--color-bg)',
            borderColor: 'var(--color-border)',
          }}
          role="group"
          aria-label="RTU vs GATE Exam Mode Switch"
        >
          <button
            onClick={() => {
              setActiveExamMode('RTU');
              toast('Switched mode to RTU Kota B.Tech III Semester', 'info');
            }}
            className={`flex items-center gap-1.5 rounded-md px-3 py-1 text-xs font-semibold transition-all ${
              activeExamMode === 'RTU'
                ? 'bg-blue-600 text-white shadow-xs'
                : 'text-[var(--color-muted)] hover:text-[var(--color-text)]'
            }`}
            title="Switch study workspace to RTU Kota (B.Tech III Semester Mechanical)"
            aria-pressed={activeExamMode === 'RTU'}
          >
            <GraduationCap size={14} />
            <span>RTU</span>
          </button>

          <button
            onClick={() => {
              setActiveExamMode('GATE');
              toast('Switched mode to GATE Mechanical Engineering', 'info');
            }}
            className={`flex items-center gap-1.5 rounded-md px-3 py-1 text-xs font-semibold transition-all ${
              activeExamMode === 'GATE'
                ? 'bg-cyan-600 text-white shadow-xs'
                : 'text-[var(--color-muted)] hover:text-[var(--color-text)]'
            }`}
            title="Switch study workspace to GATE Mechanical Engineering"
            aria-pressed={activeExamMode === 'GATE'}
          >
            <Sparkles size={13} />
            <span>GATE</span>
          </button>
        </div>
      </div>

      <div className="flex min-w-0 items-center justify-end gap-1.5">
        <button
          className="btn btn-ghost h-8 w-[140px] sm:w-[165px] xl:w-[210px] justify-start gap-2 text-xs"
          onClick={() => setPaletteOpen(true)}
          title="Search everything (Ctrl+K)"
          aria-label="Open command palette"
          style={{ background: 'var(--color-panel2)', border: '1px solid var(--color-border)' }}
        >
          <Search size={14} className="shrink-0" />
          <span className="truncate" style={{ color: 'var(--color-faint)' }}>Search…</span>
          <kbd
            className="ml-auto hidden sm:inline rounded px-1 py-0.5 text-[10px] shrink-0"
            style={{ background: 'var(--color-panel3)', color: 'var(--color-muted)' }}
          >
            Ctrl K
          </kbd>
        </button>

        {/* Header Dropdown Menu: Google AI Studio API Configuration */}
        <div className="relative" ref={menuRef}>
          <button
            className="flex h-8 items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium transition-all"
            style={{
              background: aiMenuOpen ? 'var(--color-panel3)' : 'var(--color-panel2)',
              borderColor: 'var(--color-border)',
              color: 'var(--color-text)',
            }}
            onClick={() => setAiMenuOpen(!aiMenuOpen)}
            title="Google AI Studio & Gemini Configuration"
            aria-expanded={aiMenuOpen}
          >
            <Bot size={14} className={orKeyStatus === 'connected' ? 'text-emerald-400' : 'text-cyan-400'} />
            <span className="hidden sm:inline">AI Engines</span>
            <span
              className={`h-2 w-2 rounded-full ${
                orKeyStatus === 'connected' && keyStatus === 'connected'
                  ? 'bg-emerald-500'
                  : orKeyStatus === 'connected' || keyStatus === 'connected'
                  ? 'bg-cyan-400'
                  : orKeyStatus === 'checking' || keyStatus === 'checking'
                  ? 'bg-amber-400 animate-pulse'
                  : orKeyStatus === 'error' || keyStatus === 'error'
                  ? 'bg-rose-500'
                  : 'bg-neutral-500'
              }`}
              title={statusMessage || 'AI API status'}
            />
            <ChevronDown size={12} className="opacity-60" />
          </button>

          {aiMenuOpen && (
            <div
              className="absolute right-0 top-full mt-2 z-50 w-[330px] rounded-xl border p-4 shadow-2xl transition-all"
              style={{
                background: 'var(--color-panel)',
                borderColor: 'var(--color-border)',
              }}
              data-testid="ai-studio-dropdown"
            >
              <div className="flex items-center justify-between pb-2.5 border-b" style={{ borderColor: 'var(--color-border)' }}>
                <div className="flex items-center gap-2">
                  <Cpu size={15} className="text-cyan-400" />
                  <span className="text-xs font-semibold text-[var(--color-text)]">AI Engines (OpenRouter + Gemini Voice)</span>
                </div>
              </div>

              <div className="mt-3 space-y-3">
                {/* OpenRouter Key + Model */}
                <div className="rounded-lg border p-2.5 space-y-2" style={{ borderColor: 'var(--color-border)', background: 'var(--color-panel2)' }}>
                  <div className="flex items-center justify-between">
                    <span className="text-[11px] font-semibold text-cyan-300">OpenRouter (Tutor &amp; Whiteboard)</span>
                    <span className={`text-[10px] font-medium ${orKeyStatus === 'connected' ? 'text-emerald-400' : orKeyStatus === 'error' ? 'text-rose-400' : 'text-[var(--color-muted)]'}`}>
                      {orKeyStatus === 'connected' ? 'Connected' : orKeyStatus === 'error' ? 'Invalid' : 'Not set'}
                    </span>
                  </div>
                  <div className="relative flex items-center">
                    <input
                      type={showOrKey ? 'text' : 'password'}
                      className="input w-full pr-8 text-[11px] font-mono"
                      placeholder="sk-or-v1-..."
                      value={openrouterKey}
                      onChange={(e) => setOpenrouterKey(e.target.value)}
                    />
                    <button
                      type="button"
                      className="absolute right-2 text-[var(--color-muted)] hover:text-[var(--color-text)]"
                      onClick={() => setShowOrKey(!showOrKey)}
                    >
                      {showOrKey ? <EyeOff size={13} /> : <Eye size={13} />}
                    </button>
                  </div>
                  <input
                    type="text"
                    className="input w-full text-[11px] font-mono"
                    placeholder="openrouter/free"
                    value={openrouterModel}
                    onChange={(e) => setOpenrouterModel(e.target.value)}
                  />
                  <button
                    type="button"
                    className="btn btn-primary w-full text-[11px] py-1 font-medium flex items-center justify-center gap-1"
                    onClick={handleTestAndSaveOpenRouter}
                    disabled={isTestingOr}
                  >
                    {isTestingOr ? <Loader2 size={12} className="animate-spin" /> : null}
                    Verify &amp; Save OpenRouter
                  </button>
                </div>

                {/* Gemini Key (Spark Live Voice 'Leda' + OCR) */}
                <div>
                  <div className="flex items-center justify-between mb-1">
                    <label className="block text-[11px] font-medium text-[var(--color-muted)]">
                      Google AI Studio (Spark Leda Voice &amp; OCR)
                    </label>
                    <span className={`text-[10px] ${keyStatus === 'connected' ? 'text-emerald-400' : keyStatus === 'error' ? 'text-rose-400' : 'text-[var(--color-faint)]'}`}>
                      {keyStatus === 'connected' ? 'Connected' : keyStatus === 'error' ? 'Invalid' : 'Not set'}
                    </span>
                  </div>
                  <div className="relative flex items-center">
                    <input
                      type={showKey ? 'text' : 'password'}
                      className="input w-full pr-8 text-[11px] font-mono"
                      placeholder="Paste AIzaSy... key"
                      value={apiKey}
                      onChange={(e) => setApiKey(e.target.value)}
                    />
                    <button
                      type="button"
                      className="absolute right-2 text-[var(--color-muted)] hover:text-[var(--color-text)]"
                      onClick={() => setShowKey(!showKey)}
                    >
                      {showKey ? <EyeOff size={13} /> : <Eye size={13} />}
                    </button>
                  </div>
                </div>

                {/* Gemini Model Selector */}
                <div>
                  <label className="block text-[11px] font-medium text-[var(--color-muted)] mb-1">
                    AI Model
                  </label>
                  <select
                    className="input w-full text-xs"
                    value={selectedModel}
                    onChange={handleModelChange}
                  >
                    <option value="gemini-2.5-flash">Gemini 2.5 Flash (Recommended)</option>
                    <option value="gemini-2.5-flash-lite">Gemini 2.5 Flash Lite (Fastest)</option>
                    <option value="gemini-3.8-flash">Gemini 3.8 Flash (Preview)</option>
                  </select>
                </div>

                {/* Auto Scanned-PDF OCR Toggle */}
                <div
                  className="flex items-center justify-between rounded-lg p-2 border"
                  style={{ background: 'var(--color-panel2)', borderColor: 'var(--color-border)' }}
                >
                  <div className="min-w-0 pr-2">
                    <div className="text-[11px] font-semibold text-[var(--color-text)]">Read Scanned PDFs</div>
                    <div className="text-[10px] text-[var(--color-faint)] truncate">Make handwritten notes searchable</div>
                  </div>
                  <button
                    type="button"
                    onClick={handleAutoOcrToggle}
                    className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out ${
                      autoOcr ? 'bg-cyan-600' : 'bg-neutral-600'
                    }`}
                    role="switch"
                    aria-checked={autoOcr}
                  >
                    <span
                      className={`pointer-events-none inline-block h-4 w-4 transform rounded-full bg-white shadow-sm ring-0 transition duration-200 ease-in-out ${
                        autoOcr ? 'translate-x-4' : 'translate-x-0'
                      }`}
                    />
                  </button>
                </div>

                {/* Test & Save Button */}
                <button
                  type="button"
                  className="btn btn-primary w-full text-xs py-1.5 font-medium flex items-center justify-center gap-1.5"
                  onClick={handleTestAndSaveKey}
                  disabled={isTesting}
                >
                  {isTesting ? (
                    <>
                      <Loader2 size={13} className="animate-spin" /> Connecting...
                    </>
                  ) : (
                    'Connect & Save'
                  )}
                </button>
              </div>
            </div>
          )}
        </div>

        {timer.running || timer.sessionId ? (
          <div
            className="flex items-center gap-1 rounded-lg px-2 py-1"
            style={{ background: 'var(--color-panel2)', border: '1px solid var(--color-border)' }}
          >
            <Timer size={13} style={{ color: 'var(--color-accent)' }} />
            <span className="tabular-nums text-xs font-semibold" style={{ minWidth: 44 }}>
              {clock(timer.elapsed)}
            </span>
            <button
              className="btn btn-ghost btn-icon h-6 w-6"
              onClick={pauseResume}
              title={timer.running ? 'Pause session' : 'Resume session'}
              aria-label={timer.running ? 'Pause session' : 'Resume session'}
            >
              {timer.running ? <Pause size={12} /> : <Play size={12} />}
            </button>
            <button
              className="btn btn-ghost btn-icon h-6 w-6"
              onClick={stopTimer}
              title="End and save session"
              aria-label="End and save session"
            >
              <Square size={11} />
            </button>
          </div>
        ) : (
          <button
            className="btn btn-ghost btn-icon"
            onClick={() => setPage('planner')}
            title="Study timer"
            aria-label="Open study timer"
          >
            <Timer size={16} />
          </button>
        )}

        <button
          className="btn btn-ghost btn-icon"
          onClick={() => openQuickNote()}
          title="Quick note (Ctrl+Shift+N)"
          aria-label="Create quick note"
        >
          <StickyNote size={16} />
        </button>

        <button
          className="btn btn-ghost btn-icon"
          onClick={onToggleTheme}
          title={`Switch to ${theme === 'dark' ? 'light' : 'dark'} theme`}
          aria-label="Toggle theme"
        >
          {theme === 'dark' ? <Sun size={16} /> : <Moon size={16} />}
        </button>

        <button
          className="btn btn-ghost btn-icon"
          onClick={() => setGuideOpen(true)}
          title="How MECHSTUDY OS works"
          aria-label="Open quick guide"
          data-testid="topbar-help-guide"
        >
          <HelpCircle size={16} />
        </button>

        {/* Free Plan Upgrade Banner Button */}
        {currentUser && currentUser.licenseType === 'free' && currentUser.role !== 'admin' && (
          <button
            className="flex h-8 items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium text-amber-400 bg-amber-500/10 border-amber-500/20 hover:bg-amber-500/20 transition-all"
            onClick={() => setUpgradeModalOpen(true)}
            title="Upgrade to Lifetime Notes Pass"
          >
            <Lock size={12} />
            <span className="hidden lg:inline">Unlock Notes</span>
          </button>
        )}

        {/* User Account Menu / Sign In */}
        {currentUser ? (
          <div className="relative" ref={accountMenuRef}>
            <button
              className="flex h-8 items-center gap-1.5 rounded-lg border px-2 text-xs font-medium transition-all"
              style={{ background: 'var(--color-panel2)', borderColor: 'var(--color-border)', color: 'var(--color-text)' }}
              onClick={() => setAccountMenuOpen(v => !v)}
              title={`${currentUser.username} — Account & Settings`}
              aria-expanded={accountMenuOpen}
            >
              <span className="h-5 w-5 rounded-full bg-cyan-500/20 text-cyan-400 flex items-center justify-center font-bold text-[10px] border border-cyan-500/30">
                {currentUser.username.charAt(0).toUpperCase()}
              </span>
              <span className="hidden xl:inline truncate max-w-[100px]">{currentUser.username}</span>
              <ChevronDown size={12} className="opacity-60" />
            </button>

            {accountMenuOpen && (
              <div
                className="absolute right-0 top-full mt-2 z-50 w-56 rounded-xl border p-2 shadow-2xl space-y-0.5"
                style={{ background: 'var(--color-panel)', borderColor: 'var(--color-border)' }}
                data-testid="account-dropdown"
              >
                <div className="px-2.5 py-2 border-b mb-1" style={{ borderColor: 'var(--color-border)' }}>
                  <div className="text-xs font-semibold truncate" style={{ color: 'var(--color-text)' }}>
                    {currentUser.username}
                  </div>
                  <div className="text-[10px]" style={{ color: 'var(--color-muted)' }}>
                    {currentUser.role === 'admin'
                      ? 'Administrator'
                      : currentUser.licenseType === 'lifetime_notes'
                      ? 'Lifetime Notes Pass'
                      : 'Free Plan'}
                  </div>
                </div>

                <button
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs hover:bg-[var(--color-panel2)]"
                  onClick={() => { setPage('profile'); setAccountMenuOpen(false); }}
                >
                  <Award size={14} className="text-amber-400" />
                  <span>Profile &amp; Trophies</span>
                </button>

                <button
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs hover:bg-[var(--color-panel2)]"
                  onClick={() => { setPage('settings'); setAccountMenuOpen(false); }}
                >
                  <Settings size={14} className="text-sky-400" />
                  <span>Settings</span>
                </button>

                {currentUser.role === 'admin' && (
                  <button
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-amber-400 hover:bg-[var(--color-panel2)]"
                    onClick={() => { setPage('admin'); setAccountMenuOpen(false); }}
                  >
                    <Shield size={14} />
                    <span>Admin Panel</span>
                  </button>
                )}

                <button
                  className="flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs hover:bg-[var(--color-panel2)]"
                  onClick={() => {
                    const next = !simpleSidebar;
                    setSimpleSidebar(next);
                    toast(next ? 'Simple sidebar enabled' : 'Showing all sidebar pages', 'info');
                  }}
                >
                  <span className="flex items-center gap-2">
                    <LayoutGrid size={14} className="text-cyan-400" />
                    <span>Sidebar view</span>
                  </span>
                  <span className="text-[10px] font-semibold text-cyan-400">
                    {simpleSidebar ? 'Simple' : 'All'}
                  </span>
                </button>

                <div className="pt-1 mt-1 border-t" style={{ borderColor: 'var(--color-border)' }}>
                  <button
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-rose-400 hover:bg-[var(--color-panel2)]"
                    onClick={() => { void logoutUser(); setAccountMenuOpen(false); }}
                  >
                    <LogOut size={14} />
                    <span>Sign Out</span>
                  </button>
                </div>
              </div>
            )}
          </div>
        ) : (
          <button
            className="flex h-8 items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium border-cyan-500/30 bg-cyan-500/10 text-cyan-400 hover:bg-cyan-500/20 transition-all"
            onClick={() => setPage('login')}
            title="Sign In or Register"
          >
            <LogIn size={13} />
            <span className="hidden sm:inline">Sign In</span>
          </button>
        )}
      </div>
    </header>
  );
}
