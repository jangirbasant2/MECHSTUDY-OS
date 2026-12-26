import { create } from 'zustand';
import type { AppUser } from '../../shared/types';
import { api } from './lib/api';

export type PageId =
  | 'home' | 'library' | 'lectures' | 'rtu' | 'gate' | 'iit' | 'planner' | 'reader' | 'notes'
  | 'revision' | 'practice' | 'exam' | 'formulas' | 'search' | 'analytics' | 'import' | 'settings' | 'ai' | 'profile' | 'login' | 'admin';

export interface Toast {
  id: number;
  message: string;
  kind: 'info' | 'success' | 'error';
}

interface TimerState {
  sessionId: number | null;
  running: boolean;
  startedAt: number | null;
  elapsed: number;
  mode: 'stopwatch' | 'pomodoro';
  targetSeconds: number | null;
  label: string;
  examTarget: string;
  subjectId: number | null;
}

interface AppState {
  booted: boolean;
  page: PageId;

  /* ---- application layout ---------------------------------------- */
  // Every one of these is application-level state. The reader must never be
  // able to hide chrome that only the reader can bring back.
  sidebarVisible: boolean;        // sidebar shown at all (persisted)
  sidebarCollapsed: boolean;      // sidebar shown as a 58px rail (persisted)
  simpleSidebar: boolean;         // clean 6-item sidebar vs all pages (persisted)
  topbarVisible: boolean;         // top toolbar shown (persisted)
  readerFocus: boolean;           // reader focus mode: app chrome hidden (session only)
  readerToolbarVisible: boolean;  // reader's own toolbar (persisted)
  readerPanelOpen: boolean;       // reader side panel (persisted)

  theme: 'dark' | 'light' | 'system';
  readerDocId: number | null;
  readerPage: number | null;
  paletteOpen: boolean;
  guideOpen: boolean;
  onboardingDismissed: boolean;
  gateCalcOpen: boolean;
  splitViewOpen: boolean;
  splitDocId: number | null;
  splitPage: number | null;
  activeExamMode: 'RTU' | 'GATE' | 'IIT';
  examModeChosenThisLaunch: boolean;
  pendingTopicId: number | null;
  pendingPracticeSubject: string | null;
  pendingAiPrompt: string | null;
  pendingWhiteboardLaunch: {
    mode?: 'RTU' | 'GATE';
    subjectId?: number | null;
    subjectName?: string;
    unitNumber?: number | null;
    topicTitle: string;
    documentId?: number | null;
    autoStart?: boolean;
  } | null;
  pendingSettingsTab: 'general' | 'reader' | 'ocr' | 'videoFactory' | 'data' | 'integrity' | 'about' | null;
  quickNote: { open: boolean; documentId?: number; page?: number } | null;
  timer: TimerState;
  toasts: Toast[];

  examActive: boolean;
  isLecturePlaying: boolean;
  pyqVersion: number;

  /* ---- authentication & licensing state -------------------------- */
  currentUser: AppUser | null;
  authLoading: boolean;
  upgradeModalOpen: boolean;
  targetLockedDoc: any | null;

  checkAuth(): Promise<void>;
  setCurrentUser(user: AppUser | null): void;
  setUpgradeModalOpen(open: boolean, doc?: any | null): void;
  logoutUser(): Promise<void>;

  boot(): void;
  setPage(page: PageId): void;
  setActiveExamMode(mode: 'RTU' | 'GATE' | 'IIT'): void;
  confirmStartupMode(mode: 'RTU' | 'GATE'): void;
  setExamActive(active: boolean): void;
  setLecturePlaying(playing: boolean): void;
  invalidatePyqs(): void;
  openDocument(id: number, page?: number): void;
  openTopic(topicId: number, examType: 'GATE' | 'IIT' | 'RTU'): void;
  clearPendingTopic(): void;
  openPracticeForSubject(subjectName: string): void;
  clearPendingPracticeSubject(): void;
  openAiWithPrompt(prompt: string): void;
  clearPendingAiPrompt(): void;
  openWhiteboardTutor(launch: {
    mode?: 'RTU' | 'GATE';
    subjectId?: number | null;
    subjectName?: string;
    unitNumber?: number | null;
    topicTitle: string;
    documentId?: number | null;
    autoStart?: boolean;
  }): void;
  clearPendingWhiteboardLaunch(): void;
  openSettingsTab(tab: 'general' | 'reader' | 'ocr' | 'videoFactory' | 'data' | 'integrity' | 'about'): void;
  clearPendingSettingsTab(): void;

  toggleSidebar(): void;
  setSidebarVisible(v: boolean): void;
  toggleSidebarVisible(): void;
  setSimpleSidebar(v: boolean): void;
  setTopbarVisible(v: boolean): void;
  toggleTopbarVisible(): void;
  setReaderFocus(v: boolean): void;
  toggleReaderFocus(): void;
  setReaderToolbarVisible(v: boolean): void;
  setReaderPanelOpen(v: boolean): void;
  toggleReaderPanel(): void;
  restoreLayout(): void;

  setTheme(theme: 'dark' | 'light' | 'system'): void;
  setPaletteOpen(open: boolean): void;
  setGuideOpen(open: boolean): void;
  dismissOnboarding(): void;
  setGateCalcOpen(open: boolean): void;
  toggleGateCalc(): void;
  setSplitView(open: boolean, docId?: number | null, page?: number | null): void;
  toggleSplitView(): void;
  openQuickNote(ctx?: { documentId?: number; page?: number }): void;
  closeQuickNote(): void;
  toast(message: string, kind?: Toast['kind']): void;
  dismissToast(id: number): void;
  setTimer(patch: Partial<TimerState>): void;
  resetTimer(): void;
}

const LS = {
  page: 'ui.page',
  sidebar: 'ui.sidebarCollapsed',
  sidebarVisible: 'ui.sidebarVisible',
  simpleSidebar: 'ui.simpleSidebar',
  topbarVisible: 'ui.topbarVisible',
  readerToolbar: 'ui.readerToolbarVisible',
  readerPanel: 'ui.readerPanelOpen',
  theme: 'ui.theme',
  readerDoc: 'ui.readerDocId',
  timer: 'ui.timer',
  activeExamMode: 'ui.activeExamMode',
  onboardingDismissed: 'ui.onboardingDismissed',
};

const defaultTimer: TimerState = {
  sessionId: null,
  running: false,
  startedAt: null,
  elapsed: 0,
  mode: 'stopwatch',
  targetSeconds: null,
  label: '',
  examTarget: 'GATE',
  subjectId: null,
};

// `ui.focusMode` was persisted by an earlier build and could leave the app
// with no sidebar, no topbar and no in-app way back. Focus mode is now
// session-only, so the stale key is removed on load.
try { localStorage.removeItem('ui.focusMode'); } catch { /* ignore */ }

function read<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    if (raw === null) return fallback;
    return JSON.parse(raw) as T;
  } catch { return fallback; }
}

function write(key: string, value: unknown): void {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* ignore */ }
}

let toastSeq = 0;

export const useApp = create<AppState>((set, get) => ({
  booted: false,
  page: read<PageId>(LS.page, 'home'),
  sidebarVisible: read<boolean>(LS.sidebarVisible, true),
  sidebarCollapsed: read<boolean>(LS.sidebar, false),
  simpleSidebar: read<boolean>(LS.simpleSidebar, true),
  topbarVisible: read<boolean>(LS.topbarVisible, true),
  readerFocus: false,
  readerToolbarVisible: read<boolean>(LS.readerToolbar, true),
  readerPanelOpen: read<boolean>(LS.readerPanel, true),
  theme: read<'dark' | 'light' | 'system'>(LS.theme, 'dark'),
  readerDocId: read<number | null>(LS.readerDoc, null),
  readerPage: null,
  paletteOpen: false,
  guideOpen: false,
  onboardingDismissed: read<boolean>(LS.onboardingDismissed, false),
  gateCalcOpen: false,
  splitViewOpen: false,
  splitDocId: null,
  splitPage: null,
  activeExamMode: read<'RTU' | 'GATE' | 'IIT'>(LS.activeExamMode, 'RTU'),
  examModeChosenThisLaunch: false,
  pendingTopicId: null,
  pendingPracticeSubject: null,
  pendingAiPrompt: null,
  pendingWhiteboardLaunch: null,
  pendingSettingsTab: null,
  quickNote: null,
  timer: read<TimerState>(LS.timer, defaultTimer),
  toasts: [],
  examActive: false,
  isLecturePlaying: false,
  pyqVersion: 0,

  currentUser: null,
  authLoading: true,
  upgradeModalOpen: false,
  targetLockedDoc: null,

  async checkAuth() {
    try {
      const session = await api.auth.getSession();
      set({ currentUser: session?.user ?? null, authLoading: false });
    } catch {
      set({ currentUser: null, authLoading: false });
    }
  },

  setCurrentUser(user) {
    set({ currentUser: user });
  },

  setUpgradeModalOpen(open, doc) {
    set({ upgradeModalOpen: open, targetLockedDoc: doc ?? null });
  },

  async logoutUser() {
    try {
      await api.auth.logout();
      set({ currentUser: null });
      get().toast('Signed out successfully', 'info');
      get().setPage('login');
    } catch (e) {
      get().toast((e as Error).message, 'error');
    }
  },

  setExamActive(active: boolean) {
    set({ examActive: active });
  },

  openSettingsTab(tab) {
    write(LS.page, 'settings');
    set({ page: 'settings', pendingSettingsTab: tab });
  },

  clearPendingSettingsTab() {
    set({ pendingSettingsTab: null });
  },

  setLecturePlaying(playing: boolean) {
    set({ isLecturePlaying: Boolean(playing) });
  },

  invalidatePyqs() {
    set(s => ({ pyqVersion: s.pyqVersion + 1 }));
  },

  boot() {
    applyTheme(get().theme);
    applyExamModeTheme(get().activeExamMode);
    void get().checkAuth();
    // Defensive: a stale layout preference must never start the app with no
    // way to navigate. Focus mode is not persisted at all, but if a future
    // bug ever persisted it, this keeps the app usable.
    if (!get().sidebarVisible && !get().topbarVisible) {
      write(LS.sidebarVisible, true);
      write(LS.topbarVisible, true);
      set({ sidebarVisible: true, topbarVisible: true });
    }
    set({ booted: true, readerFocus: false });
  },

  setPage(page) {
    write(LS.page, page);
    const examModePatch = page === 'gate'
      ? { activeExamMode: 'GATE' as const }
      : page === 'rtu'
      ? { activeExamMode: 'RTU' as const }
      : page === 'iit'
      ? { activeExamMode: 'IIT' as const }
      : {};

    if (examModePatch.activeExamMode) {
      write(LS.activeExamMode, examModePatch.activeExamMode);
      applyExamModeTheme(examModePatch.activeExamMode);
    }
    // Leaving the reader always restores the application chrome. This is the
    // root fix for "sidebar disappeared after the PDF view" — focus mode can
    // only ever apply to the reader page.
    set(state => ({
      page,
      paletteOpen: false,
      ...(page === 'reader' ? {} : { readerFocus: false }),
      ...examModePatch,
      ...(examModePatch.activeExamMode ? { timer: { ...state.timer, examTarget: examModePatch.activeExamMode } } : {}),
    }));
  },

  setActiveExamMode(mode) {
    write(LS.activeExamMode, mode);
    applyExamModeTheme(mode);
    set(state => {
      let nextPage = state.page;
      if (mode === 'RTU' && (state.page === 'gate' || state.page === 'iit')) nextPage = 'rtu';
      else if (mode === 'GATE' && (state.page === 'rtu' || state.page === 'iit')) nextPage = 'gate';
      else if (mode === 'IIT' && (state.page === 'rtu' || state.page === 'gate')) nextPage = 'iit';
      if (nextPage !== state.page) write(LS.page, nextPage);

      return {
        activeExamMode: mode,
        examModeChosenThisLaunch: true,
        page: nextPage,
        timer: { ...state.timer, examTarget: mode },
      };
    });
  },

  confirmStartupMode(mode) {
    write(LS.activeExamMode, mode);
    applyExamModeTheme(mode);
    set(state => {
      let nextPage = state.page;
      if (mode === 'RTU' && (state.page === 'gate' || state.page === 'iit')) nextPage = 'rtu';
      else if (mode === 'GATE' && (state.page === 'rtu' || state.page === 'iit')) nextPage = 'gate';
      if (nextPage !== state.page) write(LS.page, nextPage);

      return {
        activeExamMode: mode,
        examModeChosenThisLaunch: true,
        page: nextPage,
        timer: { ...state.timer, examTarget: mode },
      };
    });
  },

  openDocument(id, page) {
    write(LS.readerDoc, id);
    set({ readerDocId: id, readerPage: page ?? null, page: 'reader' });
    write(LS.page, 'reader');
  },

  openTopic(topicId, examType) {
    const target: PageId = examType === 'IIT' ? 'iit' : examType === 'GATE' ? 'gate' : 'rtu';
    write(LS.page, target);
    set({ pendingTopicId: topicId, page: target, paletteOpen: false, readerFocus: false });
  },

  clearPendingTopic() {
    set({ pendingTopicId: null });
  },

  openPracticeForSubject(subjectName) {
    write(LS.page, 'practice');
    set({ pendingPracticeSubject: subjectName, page: 'practice', paletteOpen: false, readerFocus: false });
  },

  clearPendingPracticeSubject() {
    set({ pendingPracticeSubject: null });
  },

  openAiWithPrompt(prompt) {
    write(LS.page, 'ai');
    set({ pendingAiPrompt: prompt, page: 'ai', paletteOpen: false, readerFocus: false });
  },

  clearPendingAiPrompt() {
    set({ pendingAiPrompt: null });
  },

  openWhiteboardTutor(launch) {
    write(LS.page, 'ai');
    set({
      pendingWhiteboardLaunch: launch,
      page: 'ai',
      paletteOpen: false,
      readerFocus: false,
    });
  },

  clearPendingWhiteboardLaunch() {
    set({ pendingWhiteboardLaunch: null });
  },

  toggleSidebar() {
    const next = !get().sidebarCollapsed;
    write(LS.sidebar, next);
    set({ sidebarCollapsed: next, sidebarVisible: true });
    write(LS.sidebarVisible, true);
  },

  setSidebarVisible(v) {
    write(LS.sidebarVisible, v);
    set({ sidebarVisible: v });
  },

  toggleSidebarVisible() {
    get().setSidebarVisible(!get().sidebarVisible);
  },

  setSimpleSidebar(v) {
    write(LS.simpleSidebar, v);
    set({ simpleSidebar: v });
  },

  setTopbarVisible(v) {
    write(LS.topbarVisible, v);
    set({ topbarVisible: v });
  },

  toggleTopbarVisible() {
    get().setTopbarVisible(!get().topbarVisible);
  },

  setReaderFocus(v) {
    // Deliberately NOT persisted: restarting the app must always show chrome.
    set({ readerFocus: v });
  },

  toggleReaderFocus() {
    set({ readerFocus: !get().readerFocus });
  },

  setReaderToolbarVisible(v) {
    write(LS.readerToolbar, v);
    set({ readerToolbarVisible: v });
  },

  setReaderPanelOpen(v) {
    write(LS.readerPanel, v);
    set({ readerPanelOpen: v });
  },

  toggleReaderPanel() {
    get().setReaderPanelOpen(!get().readerPanelOpen);
  },

  restoreLayout() {
    write(LS.sidebarVisible, true);
    write(LS.topbarVisible, true);
    write(LS.readerToolbar, true);
    set({
      sidebarVisible: true, topbarVisible: true, readerFocus: false, readerToolbarVisible: true,
    });
  },

  setTheme(theme) {
    write(LS.theme, theme);
    applyTheme(theme);
    set({ theme });
  },

  setPaletteOpen(open) {
    set({ paletteOpen: open });
  },

  setGuideOpen(open) {
    set({ guideOpen: open });
  },

  dismissOnboarding() {
    write(LS.onboardingDismissed, true);
    set({ onboardingDismissed: true });
  },

  setGateCalcOpen(open) {
    set({ gateCalcOpen: open });
  },

  toggleGateCalc() {
    set(s => ({ gateCalcOpen: !s.gateCalcOpen }));
  },

  setSplitView(open, docId = null, page = null) {
    set({ splitViewOpen: open, splitDocId: docId, splitPage: page });
  },

  toggleSplitView() {
    set(s => ({ splitViewOpen: !s.splitViewOpen }));
  },

  openQuickNote(ctx) {
    set({ quickNote: { open: true, documentId: ctx?.documentId, page: ctx?.page } });
  },

  closeQuickNote() {
    set({ quickNote: null });
  },

  toast(message, kind = 'info') {
    if (get().isLecturePlaying) return;
    const id = ++toastSeq;
    set(s => ({ toasts: [...s.toasts, { id, message, kind }] }));
    window.setTimeout(() => {
      set(s => ({ toasts: s.toasts.filter(t => t.id !== id) }));
    }, kind === 'error' ? 7000 : 4000);
  },

  dismissToast(id) {
    set(s => ({ toasts: s.toasts.filter(t => t.id !== id) }));
  },

  setTimer(patch) {
    const next = { ...get().timer, ...patch };
    write(LS.timer, next);
    set({ timer: next });
  },

  resetTimer() {
    write(LS.timer, defaultTimer);
    set({ timer: defaultTimer });
  },
}));

export function applyTheme(theme: 'dark' | 'light' | 'system'): void {
  const resolved = theme === 'system'
    ? (window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark')
    : theme;
  document.documentElement.setAttribute('data-theme', resolved);
  document.documentElement.classList.toggle('dark', resolved === 'dark');
  document.documentElement.classList.toggle('light', resolved === 'light');
  document.documentElement.style.colorScheme = resolved;
}

export function applyExamModeTheme(mode: 'RTU' | 'GATE' | 'IIT'): void {
  document.documentElement.setAttribute('data-exam-mode', mode);
}

export const useAppStore = useApp;
