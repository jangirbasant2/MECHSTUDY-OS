import { app } from 'electron';
import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { mkdir, rename, unlink } from 'node:fs/promises';
import { createServer } from 'node:net';
import { basename, dirname, extname, join } from 'node:path';
import { chromium, type Browser, type CDPSession, type Download, type FileChooser, type Locator, type Page } from 'playwright-core';
import { getSetting, setSetting } from '../db';
import { assertValidVideoPath } from './lecturesHelpers';
import {
  classifySignedInDomProbe,
  DEFAULT_NLM_CDP_PORT,
  detectDialogUsageExhausted,
  detectSystemChromiumBinary,
  evaluateModalFormatState,
  evaluateNotebookLmPageUrl,
  findMatchingQuotaSnippet,
  isLoopbackCdpEndpoint,
  matchExistingSourceChunks,
  NLM_BROWSER_PROFILE_DIRNAME,
  NLM_LEGACY_PROFILE_DIRNAME,
  NOTEBOOKLM_ORIGIN,
  NOTEBOOKLM_SELECTORS,
  parseDevToolsActivePortText,
  type SystemBrowserInfo,
} from './notebooklmSelectors';
import {
  buildAccountStagingDir,
  detectNotebookLmQuotaError,
  parseStudioArtifactLabel,
  sanitizePathSegment,
  type ParsedStudioArtifactInfo,
} from './videoFactoryHelpers';
import type {
  NotebookLmAuthStatus,
  SyncReadyVideosItemResult,
  SyncReadyVideosResult,
  VideoFactoryFormat,
  VideoGenChunkInfo,
} from '../../shared/types';

export type NotebookLmStepErrorCode =
  | 'AUTH_REQUIRED'
  | 'RATE_LIMITED'
  | 'MANUAL_ASSIST'
  | 'ABORTED';

export class NotebookLmStepError extends Error {
  code: NotebookLmStepErrorCode;
  constructor(code: NotebookLmStepErrorCode, message: string) {
    super(message);
    this.name = 'NotebookLmStepError';
    this.code = code;
  }
}

export interface NotebookLmAccountTarget {
  accountId: number;
  label: string;
  profileDir: string;
  preferredPort: number;
}

interface AccountCdpState {
  accountId: number;
  label: string;
  profileDir: string;
  preferredPort: number;
  activePort: number | null;
  browser: Browser | null;
  attachedPort: number | null;
  executionCount: number;
  mutexChain: Promise<void>;
}

const accountCdpStates = new Map<number, AccountCdpState>();

function resolveAccountTarget(target?: Partial<NotebookLmAccountTarget>): NotebookLmAccountTarget {
  const accountId = target?.accountId && Number.isFinite(Number(target.accountId)) && Number(target.accountId) > 0
    ? Number(target.accountId)
    : 1;
  const label = target?.label?.trim() || (accountId === 1 ? 'Account 1' : `Account ${accountId}`);
  const profileDir = target?.profileDir?.trim()
    ? target.profileDir.trim()
    : getNlmProfileDir(accountId);
  const preferredPort =
    target?.preferredPort && Number.isInteger(Number(target.preferredPort)) && Number(target.preferredPort) > 0
      ? Number(target.preferredPort)
      : DEFAULT_NLM_CDP_PORT + (accountId - 1);
  return { accountId, label, profileDir, preferredPort };
}

function getAccountCdpState(target?: Partial<NotebookLmAccountTarget>): AccountCdpState {
  const resolved = resolveAccountTarget(target);
  let state = accountCdpStates.get(resolved.accountId);
  if (!state) {
    state = {
      accountId: resolved.accountId,
      label: resolved.label,
      profileDir: resolved.profileDir,
      preferredPort: resolved.preferredPort,
      activePort: null,
      browser: null,
      attachedPort: null,
      executionCount: 0,
      mutexChain: Promise.resolve(),
    };
    accountCdpStates.set(resolved.accountId, state);
  } else {
    state.label = resolved.label;
    state.profileDir = resolved.profileDir;
    state.preferredPort = resolved.preferredPort;
  }
  return state;
}

/** Serialize CDP operations per account so multiple Google accounts run in parallel without interfering. */
function runWithAccountCdpLock<T>(state: AccountCdpState, task: () => Promise<T>): Promise<T> {
  const prev = state.mutexChain;
  let release!: () => void;
  state.mutexChain = new Promise<void>((res) => {
    release = res;
  });
  return prev.then(
    async () => {
      try {
        return await task();
      } finally {
        release();
      }
    },
  );
}

function logStep(stepMessage: string, onStatus?: (msg: string) => void, accountLabel?: string): void {
  const stepTagged = /^\d+\./.test(stepMessage) ? `Step ${stepMessage}` : stepMessage;
  const tag = accountLabel ? `[NLM:${accountLabel}]` : '[NLM]';
  console.log(`${tag} ${stepTagged}`);
  onStatus?.(accountLabel ? `[${accountLabel}] ${stepMessage}` : stepMessage);
}

export function getDownloadsVideoDir(): string {
  const dir = join(app.getPath('downloads'), 'video');
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  return dir;
}

export function isAutomationDownloadInProgress(): boolean {
  for (const state of accountCdpStates.values()) {
    if (state.executionCount > 0) return true;
  }
  return false;
}

export function getAccountDownloadStagingDir(accountId = 1): string {
  const dir = buildAccountStagingDir(getDownloadsVideoDir(), accountId);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  return dir;
}

export function getNlmProfileDir(accountIndex = 1): string {
  if (accountIndex > 1) {
    return join(app.getPath('userData'), `${NLM_BROWSER_PROFILE_DIRNAME}-${accountIndex}`);
  }

  const target = join(app.getPath('userData'), NLM_BROWSER_PROFILE_DIRNAME);
  const legacy = join(app.getPath('userData'), NLM_LEGACY_PROFILE_DIRNAME);

  // Preserve signed-in Google session one-time from legacy profile directory when migrating to nlm-chrome-profile
  try {
    const legacyCookies = join(legacy, 'Default', 'Network', 'Cookies');
    const targetCookies = join(target, 'Default', 'Network', 'Cookies');
    const lockFile = join(target, 'SingletonLock');
    if (
      existsSync(legacyCookies) &&
      !existsSync(lockFile) &&
      (!existsSync(targetCookies) || statSync(legacyCookies).size > statSync(targetCookies).size)
    ) {
      mkdirSync(target, { recursive: true });
      cpSync(legacy, target, {
        recursive: true,
        force: true,
        filter: (src) => !basename(src).startsWith('DevToolsActivePort') && !basename(src).startsWith('Singleton'),
      });
    }
  } catch {
    // non-fatal migration fallback
  }

  return target;
}

export function hasSavedProfileCookies(profileDir: string): boolean {
  return (
    existsSync(join(profileDir, 'Default', 'Network', 'Cookies')) ||
    existsSync(join(profileDir, 'Default', 'Cookies')) ||
    existsSync(join(profileDir, 'Network', 'Cookies'))
  );
}

async function probeCdpHttpVersion(port: number): Promise<boolean> {
  const endpoint = `http://127.0.0.1:${port}`;
  if (!isLoopbackCdpEndpoint(endpoint)) return false;

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 1200);
  try {
    const res = await fetch(`${endpoint}/json/version`, { signal: ctrl.signal });
    if (!res.ok) return false;
    const data = (await res.json()) as { webSocketDebuggerUrl?: string };
    return Boolean(data?.webSocketDebuggerUrl);
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/** Read open browser tabs passively over HTTP (zero CDP attach/flash overhead while typing passwords). */
async function fetchCdpTargetsHttp(port: number): Promise<CdpTargetEntry[] | null> {
  const endpoint = `http://127.0.0.1:${port}`;
  if (!isLoopbackCdpEndpoint(endpoint)) return null;

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 1200);
  try {
    const res = await fetch(`${endpoint}/json/list`, { signal: ctrl.signal });
    if (!res.ok) return null;
    const list = (await res.json()) as CdpTargetEntry[];
    return Array.isArray(list) ? list : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

interface CdpTargetEntry {
  id?: string;
  type?: string;
  url?: string;
  title?: string;
}

async function resolveLiveCdpPortForAccount(state: AccountCdpState): Promise<number | null> {
  if (state.browser?.isConnected() && state.attachedPort) {
    return state.attachedPort;
  }

  const activePortFile = join(state.profileDir, 'DevToolsActivePort');
  let portFromProfileFile: number | null = null;
  if (existsSync(activePortFile)) {
    try {
      const parsed = parseDevToolsActivePortText(readFileSync(activePortFile, 'utf8'));
      if (parsed) portFromProfileFile = parsed.port;
    } catch {
      // ignore stale DevToolsActivePort file
    }
  }

  const savedPrimaryPort =
    state.accountId === 1 ? Number(getSetting('notebooklm.lastCdpPort', '0')) || 0 : 0;

  // Strictly probe ONLY this account's own port candidates so Account 2 never latches onto Account 1
  const candidatePorts = Array.from(
    new Set(
      [state.activePort, portFromProfileFile, state.preferredPort, savedPrimaryPort].filter(
        (p): p is number => p !== null && Number.isInteger(p) && p > 0,
      ),
    ),
  );

  for (const port of candidatePorts) {
    if (await probeCdpHttpVersion(port)) {
      state.activePort = port;
      return port;
    }
  }
  state.activePort = null;
  return null;
}

function canBindLoopbackPort(port: number): Promise<number | null> {
  return new Promise((resolve) => {
    const server = createServer();
    server.unref();
    server.on('error', () => resolve(null));
    server.listen({ host: '127.0.0.1', port }, () => {
      const addr = server.address();
      const boundPort = typeof addr === 'object' && addr ? addr.port : null;
      server.close(() => resolve(boundPort));
    });
  });
}

async function pickFreeLoopbackPort(preferred = DEFAULT_NLM_CDP_PORT): Promise<number> {
  const preferredPort = await canBindLoopbackPort(preferred);
  if (preferredPort) return preferredPort;
  const ephemeralPort = await canBindLoopbackPort(0);
  if (ephemeralPort) return ephemeralPort;
  throw new Error('Could not bind a free loopback port on 127.0.0.1 for Chrome/Edge remote debugging.');
}

function ensureChromeProfileDownloadDirectory(profileDir: string, downloadDir: string): void {
  try {
    mkdirSync(downloadDir, { recursive: true });
    const defaultDir = join(profileDir, 'Default');
    mkdirSync(defaultDir, { recursive: true });
    const prefsPath = join(defaultDir, 'Preferences');
    let prefs: Record<string, any> = {};
    if (existsSync(prefsPath)) {
      const parsed = JSON.parse(readFileSync(prefsPath, 'utf8'));
      if (parsed && typeof parsed === 'object') prefs = parsed;
    }
    prefs.download = {
      ...(prefs.download && typeof prefs.download === 'object' ? prefs.download : {}),
      default_directory: downloadDir,
      prompt_for_download: false,
      directory_upgrade: true,
    };
    prefs.savefile = {
      ...(prefs.savefile && typeof prefs.savefile === 'object' ? prefs.savefile : {}),
      default_directory: downloadDir,
    };
    writeFileSync(prefsPath, JSON.stringify(prefs), 'utf8');
  } catch {
    // Non-fatal fallback; CDP Browser.setDownloadBehavior still enforces downloadsVideoDir
  }
}

async function getOrAttachAccountBrowser(state: AccountCdpState, port: number): Promise<Browser> {
  if (state.browser && state.browser.isConnected() && state.attachedPort === port) {
    return state.browser;
  }

  if (state.browser) {
    await state.browser.close().catch(() => {});
    state.browser = null;
    state.attachedPort = null;
  }

  const endpoint = `http://127.0.0.1:${port}`;
  if (!isLoopbackCdpEndpoint(endpoint)) {
    throw new Error(`Security block: refused non-loopback CDP endpoint "${endpoint}".`);
  }

  const browser = await chromium.connectOverCDP(endpoint, { timeout: 12_000 });
  state.browser = browser;
  state.attachedPort = port;
  state.activePort = port;
  if (state.accountId === 1) {
    setSetting('notebooklm.lastCdpPort', String(port));
  }

  // Isolate Chrome CDP downloads per account inside Downloads\video\_incoming\acct_<id>
  const captureDir = getAccountDownloadStagingDir(state.accountId);
  mkdirSync(captureDir, { recursive: true });
  let keepAliveCdp: any = null;
  try {
    keepAliveCdp = await browser.newBrowserCDPSession();
    await keepAliveCdp.send('Browser.setDownloadBehavior', {
      behavior: 'allow',
      downloadPath: captureDir,
      eventsEnabled: true,
    });
  } catch (err) {
    console.warn(`[notebooklm:${state.label}] Browser.setDownloadBehavior attach notice:`, err instanceof Error ? err.message : String(err));
  }

  browser.on('disconnected', () => {
    if (keepAliveCdp) {
      void keepAliveCdp.detach().catch(() => {});
      keepAliveCdp = null;
    }
    if (state.browser === browser) {
      state.browser = null;
      state.attachedPort = null;
      state.activePort = null;
    }
  });

  return browser;
}

export async function disconnectNotebookLmCdp(accountId?: number): Promise<void> {
  const targets =
    accountId != null
      ? ([accountCdpStates.get(accountId)].filter(Boolean) as AccountCdpState[])
      : Array.from(accountCdpStates.values());

  for (const state of targets) {
    if (state.browser) {
      const b = state.browser;
      state.browser = null;
      state.attachedPort = null;
      state.activePort = null;
      // In CDP mode, close() disconnects Playwright gracefully without closing Chrome/Edge
      await b.close().catch(() => {});
    }
  }
}

async function collectVisibleControlDiagnostics(page: Page): Promise<string[]> {
  return page
    .evaluate(() => {
      const doc = (globalThis as any).document;
      if (!doc) return [];
      const els: any[] = Array.from(
        doc.querySelectorAll('button, [role="button"], [role="tab"], input, textarea, [role="heading"], h1, h2'),
      );
      const labels: string[] = [];
      for (const el of els) {
        const rect = el.getBoundingClientRect?.();
        if (!rect || rect.width === 0 || rect.height === 0) continue;
        const text = String(
          el.innerText || el.getAttribute?.('aria-label') || el.getAttribute?.('placeholder') || '',
        )
          .replace(/\s+/g, ' ')
          .trim();
        if (text && !labels.includes(text)) {
          labels.push(text.slice(0, 80));
          if (labels.length >= 25) break;
        }
      }
      return labels;
    })
    .catch(() => []);
}

async function failWithDiagnostic(
  page: Page,
  code: NotebookLmStepErrorCode,
  stepName: string,
  message: string,
): Promise<never> {
  const controls = await collectVisibleControlDiagnostics(page);
  console.warn(
    `[notebooklm] Failed step="${stepName}" url="${page.url()}" controls=${JSON.stringify(controls)} reason="${message}"`,
  );
  throw new NotebookLmStepError(code, message);
}

/**
 * Spawn genuine Google Chrome or Microsoft Edge cleanly with `--remote-debugging-port` on
 * `127.0.0.1` and dedicated `--user-data-dir` (zero automation flags so Google Sign-In works natively).
 * NEVER reloads or navigates an already-open NotebookLM/Google Auth tab.
 */
async function launchOrReuseSystemBrowserForAccount(state: AccountCdpState): Promise<{
  port: number;
  browserInfo: SystemBrowserInfo;
}> {
  const browserInfo = detectSystemChromiumBinary();
  if (!browserInfo) {
    throw new Error(
      'Google Chrome or Microsoft Edge was not found on this Windows system. Please install Chrome or Edge to sign in to NotebookLM.',
    );
  }

  const profileDir = state.profileDir;
  mkdirSync(profileDir, { recursive: true });

  const existingPort = await resolveLiveCdpPortForAccount(state);
  if (existingPort) {
    // Check targets passively first — never navigate/reload if NotebookLM or Accounts tab already exists
    const targets = await fetchCdpTargetsHttp(existingPort);
    const hasRelevantTab = Boolean(
      targets?.some(
        t => t.type === 'page' && evaluateNotebookLmPageUrl(String(t.url || '')) !== 'unknown',
      ),
    );

    if (!hasRelevantTab) {
      await runWithAccountCdpLock(state, async () => {
        const browser = await getOrAttachAccountBrowser(state, existingPort);
        const ctx = browser.contexts()[0];
        if (!ctx) return;
        const blankPage =
          ctx.pages().find(p => !p.url() || p.url() === 'about:blank' || p.url().startsWith('chrome://newtab')) ||
          (await ctx.newPage());
        await blankPage.goto(NOTEBOOKLM_ORIGIN, { waitUntil: 'domcontentloaded', timeout: 25_000 }).catch(() => {});
        await blankPage.bringToFront().catch(() => {});
      });
    }
    return { port: existingPort, browserInfo };
  }

  const port = await pickFreeLoopbackPort(state.preferredPort || DEFAULT_NLM_CDP_PORT);
  ensureChromeProfileDownloadDirectory(profileDir, getAccountDownloadStagingDir(state.accountId));
  console.log(`[notebooklm:${state.label}] Launching ${browserInfo.browser} cleanly on 127.0.0.1:${port} (profile=${profileDir})`);
  const child = spawn(
    browserInfo.executablePath,
    [
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${profileDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      'https://notebooklm.google.com/',
    ],
    {
      detached: true,
      stdio: 'ignore',
    },
  );
  child.unref();

  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (await probeCdpHttpVersion(port)) {
      state.activePort = port;
      return { port, browserInfo };
    }
    await new Promise(r => setTimeout(r, 300));
  }

  throw new Error(
    `Launched ${browserInfo.browser === 'edge' ? 'Microsoft Edge' : 'Google Chrome'} for ${state.label}, but its local CDP endpoint on 127.0.0.1:${port} did not become ready in time. Close any stale browser windows using "${profileDir}" and try again.`,
  );
}

async function inspectTabAuthState(page: Page): Promise<{
  signedIn: boolean;
  url: string;
}> {
  const url = page.url() || '';
  if (evaluateNotebookLmPageUrl(url) !== 'signed_in') {
    return { signedIn: false, url };
  }

  const probe = await page
    .evaluate(() => {
      const doc = (globalThis as any).document;
      const bodyText = String(doc?.body?.innerText || '').trim();
      const lower = bodyText.toLowerCase();

      // Signed-in Google bar uses accounts.google.com/SignOutOptions + aria-label="Google Account: ..."
      const hasSignedInAccountBadge = Boolean(
        doc?.querySelector('a[href*="accounts.google.com/SignOutOptions"], a[aria-label*="Google Account:"]'),
      );

      // Only treat explicit login links / Sign-In CTAs as signed-out signals (never SignOutOptions)
      const hasExplicitSignInLink = Boolean(
        doc?.querySelector(
          'a[href*="accounts.google.com/ServiceLogin"], a[href*="accounts.google.com/v3/signin"], a[href*="accounts.google.com/AccountChooser"], button[aria-label="Sign in"], a[aria-label="Sign in"]',
        ),
      );
      const hasTryLanding = lower.includes('try notebooklm') && bodyText.length < 3000;
      const hasWorkspaceControls =
        Boolean(
          doc?.querySelector(
            'button[aria-label="New notebook"], button[aria-label="Create notebook"], button[aria-label="Add source"], button[aria-label*="Create"], [data-testid="create-artifact-tile"], [data-testid="create-notebook-button"], mat-card',
          ),
        ) ||
        /new notebook|create new|my notebooks|all notebooks|recent notebooks|studio|sources/i.test(bodyText) ||
        /\/notebook\//.test(String((globalThis as any).location?.pathname || ''));

      return {
        bodyLen: bodyText.length,
        readyState: String(doc?.readyState || 'loading'),
        hasSignInLinkOrPrompt: hasExplicitSignInLink || hasTryLanding,
        hasSignedInAccountBadge,
        hasWorkspaceControls,
      };
    })
    .catch(() => ({
      bodyLen: 0,
      readyState: 'loading',
      hasSignInLinkOrPrompt: false,
      hasSignedInAccountBadge: false,
      hasWorkspaceControls: false,
    }));

  const signedIn = classifySignedInDomProbe({
    url,
    ...probe,
  });

  return { signedIn, url };
}

export async function checkNotebookLmAuthStatus(
  accountTarget?: Partial<NotebookLmAccountTarget>,
): Promise<NotebookLmAuthStatus> {
  const now = new Date().toISOString();
  const state = getAccountCdpState(accountTarget);
  const profileDir = state.profileDir;
  const detected = detectSystemChromiumBinary();
  const savedBrowser = getSetting('notebooklm.systemBrowser', '') as 'chrome' | 'edge' | '';
  const browserKind = detected?.browser ?? (savedBrowser === 'chrome' || savedBrowser === 'edge' ? savedBrowser : null);
  const browserLabel = browserKind === 'edge' ? 'Microsoft Edge' : 'Google Chrome';

  const livePort = await resolveLiveCdpPortForAccount(state);
  if (livePort) {
    if (state.executionCount > 0) {
      return {
        signedIn: true,
        windowOpen: true,
        waitingForSignIn: false,
        systemBrowser: browserKind,
        cdpPort: livePort,
        profileDir,
        currentUrl: NOTEBOOKLM_ORIGIN,
        lastCheckedAt: now,
        backend: 'chrome_cdp',
        note: `Video generation active for ${state.label} inside ${browserLabel} on 127.0.0.1:${livePort}.`,
      };
    }

    // Step 1: Passively read /json/list over HTTP first (ZERO DevTools attach while user signs into Google -> ZERO white flash!)
    const targets = await fetchCdpTargetsHttp(livePort);
    if (targets) {
      const pageTargets = targets.filter(t => t.type === 'page');
      const nlmTab = pageTargets.find(t => evaluateNotebookLmPageUrl(String(t.url || '')) === 'signed_in');
      const authTab = pageTargets.find(t => evaluateNotebookLmPageUrl(String(t.url || '')) === 'auth_required');

      if (!nlmTab) {
        return {
          signedIn: false,
          windowOpen: true,
          waitingForSignIn: true,
          systemBrowser: browserKind,
          cdpPort: livePort,
          profileDir,
          currentUrl: authTab?.url || pageTargets[0]?.url || null,
          lastCheckedAt: now,
          backend: 'chrome_cdp',
          note: `Waiting for ${state.label} sign-in in ${browserLabel}... Finish logging into Google without closing the window.`,
        };
      }

      // Step 2: Settled on https://notebooklm.google.com — attach once via per-account mutex and inspect DOM passively
      try {
        const inspected = await runWithAccountCdpLock(state, async () => {
          const browser = await getOrAttachAccountBrowser(state, livePort);
          const allPages = browser.contexts().flatMap(c => c.pages());
          const targetPage =
            allPages.find(p => evaluateNotebookLmPageUrl(p.url()) === 'signed_in') || allPages[0];
          if (!targetPage) return { signedIn: false, url: nlmTab.url || '' };
          return await inspectTabAuthState(targetPage);
        });

        if (inspected.signedIn) {
          if (state.accountId === 1) {
            setSetting('notebooklm.systemSignedIn', 'true');
            if (browserKind) setSetting('notebooklm.systemBrowser', browserKind);
          }
          return {
            signedIn: true,
            windowOpen: true,
            waitingForSignIn: false,
            systemBrowser: browserKind,
            cdpPort: livePort,
            profileDir,
            currentUrl: inspected.url,
            lastCheckedAt: now,
            backend: 'chrome_cdp',
            note: `${state.label} signed in via real ${browserLabel}. Ready for automated Video Overview creation.`,
          };
        }

        return {
          signedIn: false,
          windowOpen: true,
          waitingForSignIn: true,
          systemBrowser: browserKind,
          cdpPort: livePort,
          profileDir,
          currentUrl: inspected.url || nlmTab.url || null,
          lastCheckedAt: now,
          backend: 'chrome_cdp',
          note: `Waiting for NotebookLM workspace (${state.label}) to finish loading in ${browserLabel}...`,
        };
      } catch {
        // Fallback smoothly if tab transitioned cleanly mid-check
      }
    }
  }

  const persistedSignedIn =
    hasSavedProfileCookies(profileDir) &&
    (state.accountId > 1 || getSetting('notebooklm.systemSignedIn', 'false') === 'true');

  if (persistedSignedIn) {
    return {
      signedIn: true,
      windowOpen: false,
      waitingForSignIn: false,
      systemBrowser: browserKind,
      cdpPort: null,
      profileDir,
      currentUrl: NOTEBOOKLM_ORIGIN,
      lastCheckedAt: now,
      backend: 'chrome_cdp',
      note: `${state.label} (${browserLabel}) profile ready — launches automatically during video generation.`,
    };
  }

  return {
    signedIn: false,
    windowOpen: false,
    waitingForSignIn: false,
    systemBrowser: browserKind,
    cdpPort: null,
    profileDir,
    currentUrl: null,
    lastCheckedAt: now,
    backend: 'chrome_cdp',
    note: detected
      ? `Click Sign In for ${state.label} to open ${browserLabel} on 127.0.0.1:${state.preferredPort} and log in with Google once.`
      : 'Install Google Chrome or Microsoft Edge on Windows to sign in to NotebookLM.',
  };
}

export async function openNotebookLmLoginWindow(
  accountTarget?: Partial<NotebookLmAccountTarget>,
): Promise<NotebookLmAuthStatus> {
  const state = getAccountCdpState(accountTarget);
  await launchOrReuseSystemBrowserForAccount(state);
  const status = await checkNotebookLmAuthStatus(state);
  if (!status.signedIn) {
    return {
      ...status,
      waitingForSignIn: true,
      note: `Waiting for ${state.label} sign-in in ${status.systemBrowser === 'edge' ? 'Microsoft Edge' : 'Google Chrome'}...`,
    };
  }
  return status;
}

/**
 * Check active modal dialogs, snackbars, and alert banners for quota exhaustion.
 * Excludes existing Studio artifact library cards so an older "Scheduled for..." item
 * in the sidebar never causes false RATE_LIMITED aborts while another card finishes or sweeps.
 */
async function inspectQuotaBanner(page: Page, includeFullBody = false): Promise<string | null> {
  const scopedText: string = await page
    .evaluate((full) => {
      const doc = (globalThis as any).document;
      if (!doc) return '';
      if (full) {
        const clone = doc.body?.cloneNode?.(true);
        clone?.querySelectorAll?.('artifact-library-item')?.forEach?.((n: any) => n.remove());
        return String(clone?.innerText || doc.body?.innerText || '');
      }

      const chunks: string[] = [];
      const overlays = doc.querySelectorAll(
        '.cdk-overlay-pane, [role="dialog"], [role="alert"], [role="status"], mat-dialog-container, mat-snack-bar-container, simple-snack-bar',
      );
      for (const el of overlays) {
        const txt = String(el.innerText || '').trim();
        if (txt) chunks.push(txt);
      }

      return chunks.join('\n');
    }, includeFullBody)
    .catch(() => '');

  const snippet = findMatchingQuotaSnippet(scopedText);
  if (snippet) return snippet;
  return detectNotebookLmQuotaError(scopedText) ? 'NotebookLM Video Overview limit reached.' : null;
}

async function clickFirstMatchingElement(
  page: Page,
  selectors: readonly string[],
  texts: readonly string[],
  scope?: Locator,
): Promise<boolean> {
  const root = scope ?? page;

  for (const sel of selectors) {
    const loc = root.locator(sel);
    const count = await loc.count().catch(() => 0);
    for (let i = 0; i < count; i++) {
      const candidate = loc.nth(i);
      const visible = await candidate.isVisible().catch(() => false);
      const enabled = await candidate.isEnabled().catch(() => true);
      if (visible && enabled) {
        await candidate.click({ timeout: 4000 }).catch(() => {});
        return true;
      }
    }
  }

  if (texts.length > 0 && !scope) {
    const clicked = await page
      .evaluate((needles: string[]) => {
        const doc = (globalThis as any).document;
        if (!doc) return false;
        const lowerNeedles = needles.map(n => n.toLowerCase());
        const candidates: any[] = Array.from(
          doc.querySelectorAll('button, [role="button"], [role="tab"], mat-card, a, [role="menuitem"]'),
        );
        for (const el of candidates) {
          const rect = el.getBoundingClientRect?.();
          if (!rect || rect.width === 0 || rect.height === 0) continue;
          const label = String(el.innerText || el.getAttribute?.('aria-label') || '')
            .replace(/\s+/g, ' ')
            .trim()
            .toLowerCase();
          if (lowerNeedles.some(n => label === n || label.includes(n))) {
            el.click();
            return true;
          }
        }
        return false;
      }, [...texts])
      .catch(() => false);
    if (clicked) return true;
  }

  return false;
}

async function setNotebookTitleSafely(page: Page, desiredTitle: string): Promise<void> {
  for (const sel of NOTEBOOKLM_SELECTORS.notebookTitleInputs) {
    const loc = page.locator(sel).first();
    const visible = await loc.isVisible().catch(() => false);
    if (!visible) continue;
    try {
      const currentVal = await loc.inputValue().catch(async () => (await loc.innerText().catch(() => '')) || '');
      if (currentVal.trim() === desiredTitle.trim()) return;
      await loc.click({ timeout: 2500 });
      await loc.fill(desiredTitle, { timeout: 2500 }).catch(async () => {
        await page.keyboard.press('Control+A');
        await page.keyboard.type(desiredTitle);
      });
      await page.keyboard.press('Enter').catch(() => {});
      console.log(`[notebooklm] Set notebook title to "${desiredTitle}"`);
      return;
    } catch {
      // title field may be covered by Add Sources modal initially; retried after upload
    }
  }
}

async function waitForNotebookHomeSettled(page: Page, signal?: AbortSignal): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (signal?.aborted) throw new NotebookLmStepError('ABORTED', 'Video generation cancelled by user.');
    const urlClass = evaluateNotebookLmPageUrl(page.url());
    if (urlClass === 'auth_required') {
      throw new NotebookLmStepError(
        'AUTH_REQUIRED',
        'Google NotebookLM session expired. Sign in again via Chrome/Edge and click Resume.',
      );
    }
    if (urlClass === 'signed_in') {
      await page.waitForLoadState('domcontentloaded', { timeout: 10_000 }).catch(() => {});
      const state = await inspectTabAuthState(page);
      if (state.signedIn) {
        // Wait until Angular actually hydrates workspace controls (not just the top Google bar!)
        const onNotebook = /\/notebook\//.test(state.url);
        const workspaceReady = await page
          .locator(
            onNotebook
              ? 'button[aria-label="Add source"], [data-testid="create-artifact-tile"], textarea'
              : 'button[aria-label="New notebook"], button[aria-label="Create new"], button[aria-label="Create notebook"], [data-testid="create-notebook-button"], mat-card',
          )
          .first()
          .isVisible()
          .catch(() => false);
        if (workspaceReady) return;
      }
    }
    await page.waitForTimeout(600);
  }
  await failWithDiagnostic(
    page,
    'AUTH_REQUIRED',
    'waitForNotebookHomeSettled',
    'NotebookLM workspace did not finish loading in Chrome/Edge. Check your Chrome/Edge tab and resume.',
  );
}

/** Upload missing chunks via Playwright native `filechooser` + direct `input[type="file"]` fallback. */
async function uploadChunksWithFileChooserAndWait(
  page: Page,
  chunks: VideoGenChunkInfo[],
  alreadyPresent: Set<string>,
  signal: AbortSignal | undefined,
  onStatus?: (msg: string) => void,
): Promise<void> {
  const missing = chunks.filter(c => !alreadyPresent.has(c.chunkFilename) && existsSync(c.chunkPath));
  if (missing.length === 0) return;

  for (let i = 0; i < missing.length; i++) {
    if (signal?.aborted) throw new NotebookLmStepError('ABORTED', 'Video generation cancelled by user.');
    const chunk = missing[i];
    logStep(`3. Uploading PDF (${i + 1}/${missing.length}): ${chunk.chunkFilename}`, onStatus);

    // Check directly whether an Upload Files button or file input is currently open (do not rely on generic dialogs)
    let uploadTriggered = false;
    const directFileInputCount = await page.locator(NOTEBOOKLM_SELECTORS.fileInput).count().catch(() => 0);

    const roleUploadBtn = page
      .locator('.cdk-overlay-pane, [role="dialog"], mat-dialog-container, main')
      .getByRole('button', { name: /upload files|choose file|upload sources|upload from computer|select file|upload pdf/i })
      .first();
    const uploadBtnVisible = await roleUploadBtn.isVisible().catch(() => false);

    if (!uploadBtnVisible && directFileInputCount === 0) {
      const addSourceRoleBtn = page.getByRole('button', { name: /add source|upload source/i }).first();
      if (await addSourceRoleBtn.isVisible().catch(() => false)) {
        await addSourceRoleBtn.click({ timeout: 4000 }).catch(() => {});
      } else {
        await clickFirstMatchingElement(page, NOTEBOOKLM_SELECTORS.addSourceButtons, NOTEBOOKLM_SELECTORS.addSourceTexts);
      }
      await page.waitForTimeout(1200);
    }

    // Intercept OS filechooser event BEFORE clicking upload/choose-file button so Windows dialog never freezes Chrome
    const fileChooserPromise: Promise<FileChooser | null> = page
      .waitForEvent('filechooser', { timeout: 6000 })
      .catch(() => null);

    if (await roleUploadBtn.isVisible().catch(() => false)) {
      await roleUploadBtn.click({ timeout: 4000 }).catch(() => {});
      uploadTriggered = true;
    } else {
      uploadTriggered = await clickFirstMatchingElement(
        page,
        NOTEBOOKLM_SELECTORS.uploadTriggerButtons,
        NOTEBOOKLM_SELECTORS.uploadTriggerTexts,
      );
    }

    const chooser = await fileChooserPromise;
    if (chooser) {
      await chooser.setFiles([chunk.chunkPath]);
      console.log(`[notebooklm] Uploaded chunk via Playwright filechooser: ${chunk.chunkFilename}`);
    } else {
      const inputLoc = page.locator(NOTEBOOKLM_SELECTORS.fileInput).first();
      const inputAttached = await inputLoc
        .waitFor({ state: 'attached', timeout: 7000 })
        .then(() => true)
        .catch(() => false);

      if (!inputAttached) {
        if (!uploadTriggered) {
          await failWithDiagnostic(
            page,
            'MANUAL_ASSIST',
            'uploadChunks.noFileInput',
            'Could not find NotebookLM "Upload sources" trigger or <input type="file">. Open Manual Assist -> Open Chunks Folder to upload PDFs.',
          );
        }
        await failWithDiagnostic(
          page,
          'MANUAL_ASSIST',
          'uploadChunks.noChooserOrInput',
          'Clicked NotebookLM Upload trigger, but neither a filechooser dialog nor <input type="file"> appeared.',
        );
      }

      await inputLoc.setInputFiles([chunk.chunkPath], { timeout: 25_000 });
      console.log(`[notebooklm] Uploaded chunk via input[type="file"].setInputFiles: ${chunk.chunkFilename}`);
    }

    await roleUploadBtn.waitFor({ state: 'hidden', timeout: 6000 }).catch(() => {});
    await page.waitForTimeout(1500);
  }
}

/** Strictly wait until uploaded source filenames appear in Sources panel, spinners vanish, and checkboxes settle ready. */
async function waitForSourcesProcessed(
  page: Page,
  chunks: VideoGenChunkInfo[],
  signal: AbortSignal | undefined,
  onStatus?: (msg: string) => void,
): Promise<void> {
  logStep('4. Waiting for source processing...', onStatus);
  const startedAt = Date.now();
  const maxWaitMs = Math.min(480_000, 150_000 + chunks.length * 18_000);
  let lastNoticeAt = 0;

  while (Date.now() - startedAt < maxWaitMs) {
    if (signal?.aborted) throw new NotebookLmStepError('ABORTED', 'Video generation cancelled by user.');

    const quota = await inspectQuotaBanner(page);
    if (quota) throw new NotebookLmStepError('RATE_LIMITED', quota);

    const probes = await page
      .evaluate((expectedNames: string[]) => {
        const doc = (globalThis as any).document;
        const win = globalThis as any;
        if (!doc) return { matchedCount: 0, spinnerCount: 1, checkedCount: 0 };

        const vw = Number(win.innerWidth || 1280);
        const ariaParts = Array.from(doc.querySelectorAll('[aria-label], [title]')).map(
          (n: any) => `${n.getAttribute?.('aria-label') || ''} ${n.getAttribute?.('title') || ''}`,
        );
        const bodyText = `${String(doc.body?.innerText || '')}\n${ariaParts.join('\n')}`.toLowerCase();

        // Check filenames (exact or without .pdf extension since NotebookLM strips .pdf on source chips)
        let matchedCount = 0;
        for (const rawName of expectedNames) {
          const full = rawName.toLowerCase();
          const stem = full.replace(/\.pdf$/i, '');
          if (bodyText.includes(full) || (stem.length >= 4 && bodyText.includes(stem))) {
            matchedCount++;
          }
        }

        // Count active upload / indexing spinners inside left Sources area or active upload dialog
        let spinnerCount = 0;
        const spinNodes: any[] = Array.from(
          doc.querySelectorAll('[role="progressbar"], mat-spinner, mat-progress-bar, [aria-busy="true"], .uploading, .spinner'),
        );
        for (const node of spinNodes) {
          const rect = node.getBoundingClientRect?.();
          if (!rect || rect.width === 0 || rect.height === 0) continue;
          const inDialog = Boolean(node.closest?.('[role="dialog"], mat-dialog-container'));
          const inLeftSources = rect.left < vw * 0.45;
          if (inDialog || inLeftSources) spinnerCount++;
        }

        // Count checked source checkboxes in left sidebar
        let checkedCount = 0;
        const cbNodes: any[] = Array.from(
          doc.querySelectorAll(
            'input[type="checkbox"]:checked, [role="checkbox"][aria-checked="true"], mat-checkbox.mat-mdc-checkbox-checked',
          ),
        );
        for (const cb of cbNodes) {
          const rect = cb.getBoundingClientRect?.();
          if (rect && rect.left < vw * 0.48) checkedCount++;
        }

        return { matchedCount, spinnerCount, checkedCount };
      }, chunks.map(c => c.chunkFilename))
      .catch(() => ({ matchedCount: 0, spinnerCount: 1, checkedCount: 0 }));

    if (
      probes.matchedCount >= 1 &&
      probes.spinnerCount === 0 &&
      (probes.checkedCount >= 1 || Date.now() - startedAt > 12_000)
    ) {
      console.log(
        `[notebooklm] Sources ready: matched=${probes.matchedCount}/${chunks.length}, checked=${probes.checkedCount}, elapsed=${Math.round((Date.now() - startedAt) / 1000)}s`,
      );
      await page.waitForTimeout(1000);
      return;
    }

    if (Date.now() - lastNoticeAt >= 12_000) {
      lastNoticeAt = Date.now();
      const secs = Math.round((Date.now() - startedAt) / 1000);
      onStatus?.(`4. Waiting for source processing (${secs}s · ${probes.matchedCount}/${chunks.length} listed)...`);
    }

    await page.waitForTimeout(2500);
  }

  await failWithDiagnostic(
    page,
    'MANUAL_ASSIST',
    'waitForSourcesProcessed.timeout',
    'Timed out waiting for NotebookLM to finish indexing uploaded PDF sources. Check Chrome/Edge Sources panel and click Resume.',
  );
}

async function fillDialogTextareaWithVerification(
  page: Page,
  scope: Locator,
  selectors: readonly string[],
  text: string,
  label: string,
): Promise<boolean> {
  for (const sel of selectors) {
    const loc = scope.locator(sel);
    const count = await loc.count().catch(() => 0);
    for (let i = 0; i < count; i++) {
      const area = loc.nth(i);
      if (!(await area.isVisible().catch(() => false))) continue;
      await area.scrollIntoViewIfNeeded().catch(() => {});
      await area.click({ timeout: 3000 }).catch(() => {});
      await area.fill('', { timeout: 3000 }).catch(() => {});
      await area.fill(text, { timeout: 6000 });
      const val = await area.inputValue().catch(() => '');
      if (!val || val.length < Math.min(20, text.length)) {
        await page.evaluate(
          ({ txt }) => {
            const doc = (globalThis as any).document;
            const active = doc?.activeElement;
            if (active && 'value' in active) {
              active.value = txt;
              active.dispatchEvent(new Event('input', { bubbles: true }));
              active.dispatchEvent(new Event('change', { bubbles: true }));
            }
          },
          { txt: text },
        );
      }
      console.log(`[notebooklm] Injected ${text.length}-char ${label} via "${sel}"`);
      return true;
    }
  }
  return false;
}

async function readModalFormatState(
  videoDialog: Locator,
  targetFormat: VideoFactoryFormat = 'explainer',
) {
  const options = await videoDialog
    .evaluate((root: any) => {
      const nodes = Array.from(root.querySelectorAll('label.mdc-form-field, [role="radio"], mat-card'));
      return nodes
        .map((el: any) => {
          const txt = String(el.innerText || '').trim().replace(/\s+/g, ' ');
          if (!/explainer|cinematic|short|brief|bite-sized|structured,\s*comprehensive\s*overview/i.test(txt)) {
            return null;
          }
          const radio = el.querySelector?.('input[type="radio"]');
          const checked = Boolean(
            radio?.checked ||
              el.getAttribute?.('aria-checked') === 'true' ||
              el.getAttribute?.('aria-pressed') === 'true' ||
              el.classList?.contains('mdc-radio--selected'),
          );
          return { text: txt, checked };
        })
        .filter(Boolean);
    })
    .catch(() => []);
  return evaluateModalFormatState(options as Array<{ text: string; checked: boolean }>, targetFormat);
}

/** Open Studio -> Video Overview modal, enforce configured format + Custom visual style + topic prompt. */
async function openVideoOverviewCustomizeAndInject(
  page: Page,
  topicPrompt: string,
  visualPrompt?: string | null,
  onStatus?: (msg: string) => void,
  targetFormat: VideoFactoryFormat = 'explainer',
): Promise<boolean> {
  // Ensure Studio panel/tab is visible (wide layouts show Studio directly; narrow viewports have a Studio tab)
  const videoLabelVisible = await page.getByText(/video overview/i).first().isVisible().catch(() => false);
  if (!videoLabelVisible) {
    const studioTab = page.getByRole('tab', { name: /^studio$/i }).first();
    if (await studioTab.isVisible().catch(() => false)) {
      await studioTab.click({ timeout: 4000 }).catch(() => {});
    } else {
      await clickFirstMatchingElement(page, [], NOTEBOOKLM_SELECTORS.studioTabTexts);
    }
    await page.waitForTimeout(900);
  }

  // Detect immediately if NotebookLM disabled the Video Overview Studio tile due to usage limit
  const tileLoc = page.locator('[data-testid="create-artifact-tile"][aria-label="Video Overview"]').first();
  if (await tileLoc.isVisible().catch(() => false)) {
    const isDisabledTile = await tileLoc
      .evaluate((el: any) =>
        el.getAttribute('data-disabled') === 'true' ||
        el.getAttribute('aria-disabled') === 'true' ||
        el.classList?.contains('disabled-tile'),
      )
      .catch(() => false);
    if (isDisabledTile) {
      throw new NotebookLmStepError(
        'RATE_LIMITED',
        'NotebookLM Video Overview tile is disabled due to active AI usage limit.',
      );
    }
  }

  // First try clicking the live Video Overview tile / customize buttons directly (opens Customise Video Overview dialog)
  let openedDialog = false;
  const directCustomize = await clickFirstMatchingElement(page, NOTEBOOKLM_SELECTORS.customizeVideoButtons, []);
  if (directCustomize) {
    await page.waitForTimeout(1400);
    openedDialog = await page
      .locator('textarea[aria-label="What should the video focus on?"], textarea[placeholder*="Describe your own"]')
      .first()
      .isVisible()
      .catch(() => false);
  }

  // Otherwise locate the exact Video Overview card container (strictly excluding Audio Overview) and click its edit/customize icon
  if (!openedDialog) {
    const clickedScopedEdit = await page
      .evaluate(() => {
        const doc = (globalThis as any).document;
        if (!doc) return false;
        const win = globalThis as any;
        const vw = Number(win.innerWidth || 1280);
        const candidates: any[] = Array.from(doc.querySelectorAll('mat-card, section, div, article, button'));
        let bestContainer: any = null;
        let bestArea = Infinity;

        for (const el of candidates) {
          const rect = el.getBoundingClientRect?.();
          if (!rect || rect.width === 0 || rect.height === 0) continue;
          // Prefer right-half Studio panel containers or reasonable card sizes
          if (rect.height > 420 || rect.width > 650) continue;
          const txt = String(el.innerText || '').toLowerCase();
          if (!txt.includes('video overview') && !txt.includes('video summary')) continue;
          if (txt.includes('audio overview')) continue;
          const area = rect.width * rect.height;
          if (area < bestArea && (rect.left >= vw * 0.45 || area < 90_000)) {
            bestArea = area;
            bestContainer = el;
          }
        }

        if (!bestContainer) return false;

        // Look inside bestContainer specifically for an edit/customize icon button first
        const innerButtons: any[] = Array.from(bestContainer.querySelectorAll('button, [role="button"]'));
        for (const btn of innerButtons) {
          const label = String(btn.getAttribute?.('aria-label') || btn.innerText || '').toLowerCase();
          if (label.includes('customize') || label.includes('customise') || label.includes('edit') || label.includes('settings')) {
            btn.click();
            return true;
          }
        }
        // Fallback: click secondary icon button (often pencil/sliders) inside that Video Overview tile
        if (innerButtons.length > 0) {
          innerButtons[innerButtons.length - 1].click();
          return true;
        }
        bestContainer.click();
        return true;
      })
      .catch(() => false);

    if (clickedScopedEdit) {
      await page.waitForTimeout(1200);
      openedDialog = await page
        .locator('textarea[aria-label="What should the video focus on?"], textarea[placeholder*="Describe your own"]')
        .first()
        .isVisible()
        .catch(() => false);
    }
  }

  if (!openedDialog) {
    // Last fallback: click accessible Video Overview text button
    const cardBtn = page.getByRole('button', { name: /video overview/i }).first();
    if (await cardBtn.isVisible().catch(() => false)) {
      await cardBtn.click({ timeout: 3500 }).catch(() => {});
      await page.waitForTimeout(1200);
    }
  }

  // Locate active visible Customise Video Overview modal container (ignoring hidden emoji picker dialogs)
  const videoDialog = page
    .locator('.cdk-overlay-pane mat-dialog-container, [role="dialog"], mat-dialog-container, .cdk-overlay-pane')
    .filter({ has: page.locator('textarea[aria-label="What should the video focus on?"], textarea[placeholder*="Describe your own"], label:has-text("Format")') })
    .last();

  if (!(await videoDialog.isVisible().catch(() => false))) {
    return false;
  }

  // 1. Switch Format to configured VideoFactoryFormat (default: 'explainer') & verify active
  let formatState = await readModalFormatState(videoDialog, targetFormat);
  if (!formatState.matchesTarget || formatState.disallowedSelected) {
    const targetPrimaryRe =
      targetFormat === 'cinematic'
        ? /Cinematic/i
        : targetFormat === 'short'
        ? /\b(?:Short|Brief)\b/i
        : /Explainer/i;
    const targetSecondaryRe =
      targetFormat === 'cinematic'
        ? /Cinematic/i
        : targetFormat === 'short'
        ? /bite-sized|quick/i
        : /structured,\s*comprehensive\s*overview/i;
    const targetStartRe =
      targetFormat === 'cinematic'
        ? /^Cinematic\b/i
        : targetFormat === 'short'
        ? /^(?:Short|Brief)\b/i
        : /^Explainer\b/i;

    const preferredCard = videoDialog
      .locator('label.mdc-form-field, [role="radio"], mat-card, button')
      .filter({ hasText: targetPrimaryRe })
      .filter({ hasText: targetSecondaryRe })
      .first();
    const fallbackCard = videoDialog
      .locator('label.mdc-form-field, [role="radio"], mat-card, button')
      .filter({ hasText: targetStartRe })
      .first();
    const clickTarget = (await preferredCard.isVisible().catch(() => false)) ? preferredCard : fallbackCard;

    if (await clickTarget.isVisible().catch(() => false)) {
      await clickTarget.scrollIntoViewIfNeeded().catch(() => {});
      await clickTarget.click({ timeout: 3500 }).catch(() => {});
      await page.waitForTimeout(650);
      formatState = await readModalFormatState(videoDialog, targetFormat);
    }

    if (!formatState.matchesTarget || formatState.disallowedSelected) {
      const radioInput = clickTarget.locator('input[type="radio"]').first();
      if ((await radioInput.count().catch(() => 0)) > 0) {
        await radioInput.click({ force: true, timeout: 3000 }).catch(() => {});
        await page.waitForTimeout(550);
        formatState = await readModalFormatState(videoDialog, targetFormat);
      }
    }
  }

  if (!formatState.matchesTarget || formatState.disallowedSelected) {
    await page.keyboard.press('Escape').catch(() => {});
    throw new NotebookLmStepError(
      'MANUAL_ASSIST',
      `Aborted before generation: NotebookLM format stayed "${formatState.selectedFormat}" instead of "${targetFormat}".`,
    );
  }
  const fmtLabel = targetFormat.charAt(0).toUpperCase() + targetFormat.slice(1);
  logStep(`5a. ${fmtLabel} format verified active`, onStatus);

  // Guard against NotebookLM format-toggle quirk resetting Choose language dropdown to Afrikaans
  const langBtn = videoDialog.locator('button.mat-mdc-menu-trigger').first();
  if (await langBtn.isVisible().catch(() => false)) {
    const langTxt = (await langBtn.innerText().catch(() => '')).trim();
    if (/^.*afrikaans$/i.test(langTxt)) {
      await langBtn.click({ timeout: 2500 }).catch(() => {});
      await page.waitForTimeout(450);
      const engItem = page.locator('[role="menuitem"], .cdk-overlay-pane button').filter({ hasText: /English \(United Kingdom\)|English \(US\)|^English$/i }).first();
      if (await engItem.isVisible().catch(() => false)) {
        await engItem.click({ timeout: 2500 }).catch(() => {});
        await page.waitForTimeout(350);
      } else {
        await page.keyboard.press('Escape').catch(() => {});
      }
    }
  }

  // 2. Scroll modal & Select Visual style -> Custom, then inject lesson-specific visual_prompt
  await videoDialog
    .evaluate((el: any) => {
      for (const child of [el, ...el.querySelectorAll('*')]) {
        if (child.scrollHeight > child.clientHeight + 20) {
          child.scrollTop = Math.min(child.scrollHeight, 320);
        }
      }
    })
    .catch(() => {});
  await page.waitForTimeout(350);

  if (visualPrompt && visualPrompt.trim()) {
    const customLabel = videoDialog
      .locator('label.mdc-form-field, [role="radio"], button')
      .filter({ hasText: /^(?:check\s*)?Custom$/i })
      .first();
    const customFallback = videoDialog.locator('label.mdc-form-field').filter({ hasText: /\bCustom\b/i }).first();
    const visualTile = (await customLabel.isVisible().catch(() => false)) ? customLabel : customFallback;

    if (await visualTile.isVisible().catch(() => false)) {
      await visualTile.scrollIntoViewIfNeeded().catch(() => {});
      await visualTile.click({ timeout: 3500 }).catch(() => {});
      await page.waitForTimeout(600);

      const customRadio = visualTile.locator('input[type="radio"]').first();
      if ((await customRadio.count().catch(() => 0)) > 0 && !(await customRadio.isChecked().catch(() => false))) {
        await customRadio.click({ force: true, timeout: 3000 }).catch(() => {});
        await page.waitForTimeout(500);
      }

      await videoDialog
        .locator(NOTEBOOKLM_SELECTORS.visualStyleTextareas[0])
        .first()
        .waitFor({ state: 'visible', timeout: 4500 })
        .catch(() => {});

      const injectedVisual = await fillDialogTextareaWithVerification(
        page,
        videoDialog,
        NOTEBOOKLM_SELECTORS.visualStyleTextareas,
        visualPrompt.trim(),
        'Custom visual_prompt',
      );
      if (!injectedVisual) {
        await page.keyboard.press('Escape').catch(() => {});
        throw new NotebookLmStepError(
          'MANUAL_ASSIST',
          `Selected ${targetFormat} -> Custom visual style, but could not locate "Describe a custom visual style" textarea.`,
        );
      }
      logStep('5b. Custom Visual Style injected', onStatus);
    } else if (targetFormat === 'explainer') {
      await page.keyboard.press('Escape').catch(() => {});
      throw new NotebookLmStepError(
        'MANUAL_ASSIST',
        'Could not locate Custom visual style option in Explainer modal.',
      );
    }
  }

  // 3. Scroll to Customised topic ("Describe your own") and inject topic_prompt
  const injectedTopic = await fillDialogTextareaWithVerification(
    page,
    videoDialog,
    NOTEBOOKLM_SELECTORS.promptTextareas,
    topicPrompt,
    'Customised topic prompt',
  );
  if (!injectedTopic) {
    return false;
  }
  logStep('5c. Customised topic prompt injected', onStatus);
  return true;
}

export interface ScannedStudioArtifact extends ParsedStudioArtifactInfo {
  index: number;
  kind: 'ready' | 'generating' | 'scheduled';
  hasUnreadDot: boolean;
  generatingAttr: string;
}

export interface StudioScanResult {
  artifacts: ScannedStudioArtifact[];
  readyCards: ScannedStudioArtifact[];
  generatingCount: number;
  scheduledCards: ScannedStudioArtifact[];
}

export interface SweptCardDownloadPayload {
  card: ScannedStudioArtifact;
  rawFilePath: string;
  notebookUrl: string;
}

/**
 * Scan every Video Overview artifact card currently rendered in the right-hand Studio panel,
 * separating actively generating cards, scheduled cooldown cards, and finished downloadable videos.
 */
async function scanStudioArtifacts(page: Page): Promise<StudioScanResult> {
  const rawList = await page
    .evaluate((cardSelector) => {
      const doc = (globalThis as any).document;
      const win = globalThis as any;
      if (!doc) return [];
      const vw = Number(win.innerWidth || 1280);
      const nodes: any[] = Array.from(doc.querySelectorAll(cardSelector));
      const out: Array<{
        index: number;
        labelText: string;
        fullText: string;
        dataType: string;
        generatingAttr: string;
        hasPlay: boolean;
        hasUnreadDot: boolean;
      }> = [];

      nodes.forEach((el, index) => {
        const r = el.getBoundingClientRect?.();
        if (!r || r.width === 0 || r.height === 0 || r.left < vw * 0.45) return;
        const item = el.querySelector?.('[data-testid="artifact-item"]');
        const dataType = String(item?.getAttribute?.('data-artifact-type') || '');
        const generatingAttr = String(item?.getAttribute?.('data-generating') || '');
        const labelEl = el.querySelector?.('[id^="artifact-labels"]');
        const labelText = String(labelEl?.innerText || '');
        const fullText = String(el.innerText || '');
        const lower = `${labelText}\n${fullText}`.toLowerCase();

        const looksVideo =
          dataType === '3' ||
          lower.includes('videocam') ||
          lower.includes('video overview') ||
          lower.includes('generating explainer') ||
          lower.includes('explainer') ||
          lower.includes('cinematic');
        const looksOtherArtifact =
          dataType !== '3' &&
          (lower.includes('audio overview') ||
            lower.includes('study guide') ||
            lower.includes('briefing doc') ||
            lower.includes('faq') ||
            lower.includes('timeline') ||
            lower.includes('flashcards') ||
            lower.includes('mind map'));
        if (!looksVideo || looksOtherArtifact) return;

        out.push({
          index,
          labelText,
          fullText,
          dataType,
          generatingAttr,
          hasPlay: Boolean(el.querySelector?.('button[aria-label="Play"]')),
          hasUnreadDot: Boolean(el.querySelector?.('.studio-unseen-dot')),
        });
      });

      return out;
    }, NOTEBOOKLM_SELECTORS.studioArtifactItem)
    .catch(() => []);

  const artifacts: ScannedStudioArtifact[] = [];
  for (const row of rawList) {
    const parsed = parseStudioArtifactLabel(row.labelText, row.fullText);
    let kind: 'ready' | 'generating' | 'scheduled';
    if (row.generatingAttr === 'true' || parsed.isGenerating) {
      kind = 'generating';
    } else if (parsed.isScheduled && !row.hasPlay) {
      kind = 'scheduled';
    } else if (row.hasPlay || parsed.duration || !parsed.isScheduled) {
      kind = 'ready';
    } else {
      kind = 'scheduled';
    }

    artifacts.push({
      ...parsed,
      index: row.index,
      kind,
      hasUnreadDot: row.hasUnreadDot,
      generatingAttr: row.generatingAttr,
    });
  }

  return {
    artifacts,
    readyCards: artifacts.filter(a => a.kind === 'ready'),
    generatingCount: artifacts.filter(a => a.kind === 'generating').length,
    scheduledCards: artifacts.filter(a => a.kind === 'scheduled'),
  };
}

/** Verify Chrome finished flushing `.mp4` and no `.crdownload`/`.tmp` lock remains. */
async function waitForDownloadedMp4Stability(filePath: string, timeoutMs = 45_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  const dir = dirname(filePath);
  const nameLower = basename(filePath).toLowerCase();

  while (Date.now() < deadline) {
    try {
      const siblings = existsSync(dir) ? readdirSync(dir) : [];
      const hasTemp = siblings.some(s => {
        const sl = s.toLowerCase();
        return (sl.endsWith('.crdownload') || sl.endsWith('.tmp') || sl.endsWith('.part')) && sl.startsWith(nameLower);
      });
      if (!hasTemp && existsSync(filePath)) {
        const s1 = statSync(filePath);
        if (s1.isFile() && s1.size > 0) {
          await new Promise(r => setTimeout(r, 500));
          if (existsSync(filePath)) {
            const s2 = statSync(filePath);
            if (s2.size === s1.size && s2.size > 0) return true;
          }
        }
      }
    } catch {
      // retry briefly
    }
    await new Promise(r => setTimeout(r, 400));
  }
  return false;
}

/**
 * Scroll a specific Studio artifact card into view, explicitly hover over it to reveal the
 * `⋮` (`More`) button (replacing the blue unread dot `.studio-unseen-dot`), click `Download`,
 * and capture the stabilized `.mp4` inside `Downloads\video`.
 */
async function hoverAndDownloadStudioCard(opts: {
  page: Page;
  cdpSession: CDPSession;
  card: ScannedStudioArtifact;
  destDir: string;
  captureDownloadDir?: string;
  preferredFilename?: string;
  signal?: AbortSignal;
  onStatus?: (msg: string) => void;
}): Promise<string> {
  const { page, cdpSession, card, destDir, signal } = opts;
  const downloadsVideoDir = opts.captureDownloadDir || getAccountDownloadStagingDir(1);
  mkdirSync(downloadsVideoDir, { recursive: true });
  await mkdir(destDir, { recursive: true });

  const targetName =
    opts.preferredFilename && opts.preferredFilename.toLowerCase().endsWith('.mp4')
      ? sanitizePathSegment(opts.preferredFilename.replace(/\.mp4$/i, ''), 'lecture_video') + '.mp4'
      : `${sanitizePathSegment(card.title || 'NotebookLM_Video', 'lecture_video')}.mp4`;

  let targetDest = join(destDir, targetName);
  if (existsSync(targetDest)) {
    const stem = targetName.replace(/\.mp4$/i, '');
    targetDest = join(destDir, `${stem}_${Date.now()}.mp4`);
  }

  const allItems = page.locator(NOTEBOOKLM_SELECTORS.studioArtifactItem);
  let cardLoc = allItems.nth(card.index);
  const currentCardText = await cardLoc.innerText().catch(() => '');
  if (!currentCardText || (card.title && !currentCardText.toLowerCase().includes(card.title.toLowerCase().slice(0, 16)))) {
    const total = await allItems.count().catch(() => 0);
    for (let i = 0; i < total; i++) {
      const candidate = allItems.nth(i);
      const txt = await candidate.innerText().catch(() => '');
      if (card.title && txt.toLowerCase().includes(card.title.toLowerCase()) && (!card.duration || txt.includes(card.duration))) {
        cardLoc = candidate;
        break;
      }
    }
  }

  await cardLoc.scrollIntoViewIfNeeded({ timeout: 5000 }).catch(() => {});

  const revealMoreAndClick = async (useForce: boolean): Promise<void> => {
    await cardLoc.hover({ timeout: 5000 });
    const box = await cardLoc.boundingBox().catch(() => null);
    if (box) {
      await page.mouse.move(box.x + box.width - 28, box.y + box.height / 2, { steps: 4 });
    }
    await page.waitForTimeout(300);

    const moreBtn = cardLoc
      .locator(NOTEBOOKLM_SELECTORS.studioArtifactMoreButtons.join(', '))
      .first();
    await moreBtn.waitFor({ state: 'visible', timeout: 3500 });
    await moreBtn.click({ timeout: 4000, force: useForce });
  };

  const beforeFiles = new Map<string, number>();
  for (const name of readdirSync(downloadsVideoDir)) {
    if (!name.toLowerCase().endsWith('.mp4')) continue;
    try {
      beforeFiles.set(join(downloadsVideoDir, name).toLowerCase(), statSync(join(downloadsVideoDir, name)).mtimeMs);
    } catch {
      // ignore stat race
    }
  }

  let settled = false;
  let finishLock = false;
  let activeGuid: string | null = null;
  let suggestedFilename = targetName;
  const localAbort = new AbortController();

  let resolvePath!: (p: string) => void;
  let rejectPath!: (err: Error) => void;
  const resultPromise = new Promise<string>((res, rej) => {
    resolvePath = res;
    rejectPath = rej;
  });

  const finishError = (err: Error) => {
    if (settled) return;
    settled = true;
    localAbort.abort();
    rejectPath(err);
  };

  const finishSuccess = (p: string) => {
    if (settled) return;
    settled = true;
    localAbort.abort();
    resolvePath(p);
  };

  const onWillBegin = (ev: { guid: string; suggestedFilename: string }) => {
    if (settled) return;
    const ext = extname(ev.suggestedFilename || '').toLowerCase();
    if (ext && ext !== '.mp4') {
      finishError(
        new NotebookLmStepError(
          'MANUAL_ASSIST',
          `Blocked unexpected download extension (${basename(ev.suggestedFilename)}); only .mp4 allowed.`,
        ),
      );
      return;
    }
    activeGuid = ev.guid;
    suggestedFilename = ev.suggestedFilename || targetName;
  };

  const onProgress = async (ev: { guid: string; state: string; filePath?: string }) => {
    if (settled || finishLock || (activeGuid && ev.guid !== activeGuid)) return;
    if (ev.state === 'canceled') {
      finishError(new NotebookLmStepError('MANUAL_ASSIST', `Download canceled for "${card.title}".`));
      return;
    }
    if (ev.state === 'completed') {
      finishLock = true;
      try {
        let src =
          ev.filePath && existsSync(ev.filePath)
            ? ev.filePath
            : join(downloadsVideoDir, suggestedFilename);
        if (!existsSync(src)) {
          const newest = readdirSync(downloadsVideoDir)
            .filter(f => f.toLowerCase().endsWith('.mp4'))
            .map(f => {
              const full = join(downloadsVideoDir, f);
              return { full, mtime: statSync(full).mtimeMs };
            })
            .filter(x => (beforeFiles.get(x.full.toLowerCase()) ?? 0) < x.mtime)
            .sort((a, b) => b.mtime - a.mtime);
          if (newest.length > 0) src = newest[0].full;
        }
        const okStable = await waitForDownloadedMp4Stability(src, 30_000);
        if (!okStable) {
          finishError(new NotebookLmStepError('MANUAL_ASSIST', `Downloaded .mp4 did not stabilize on disk for "${card.title}".`));
          return;
        }
        if (src.toLowerCase() !== targetDest.toLowerCase()) {
          await rename(src, targetDest);
        }
        finishSuccess(assertValidVideoPath(targetDest, 'downloaded NotebookLM lecture'));
      } catch (err: any) {
        finishError(new NotebookLmStepError('MANUAL_ASSIST', err?.message || 'Failed finalizing downloaded .mp4.'));
      }
    }
  };

  const onPlaywrightDownload = async (dl: Download) => {
    if (settled) return;
    const dlName = dl.suggestedFilename() || '';
    const ext = extname(dlName).toLowerCase();
    if (ext && ext !== '.mp4') {
      await dl.cancel().catch(() => {});
      finishError(new NotebookLmStepError('MANUAL_ASSIST', `Blocked non-mp4 download (${dlName}).`));
      return;
    }
    if (dlName && !suggestedFilename) {
      suggestedFilename = dlName;
    }
    // CDP Browser.setDownloadBehavior writes directly to downloadsVideoDir; onProgress / diskFallbackLoop finalizes the move.
  };

  cdpSession.on('Browser.downloadWillBegin', onWillBegin);
  cdpSession.on('Browser.downloadProgress', onProgress);
  page.on('download', onPlaywrightDownload);

  try {
    opts.onStatus?.(`Downloading "${card.title || 'Studio video'}" (${card.duration || 'Explainer'})...`);
    await revealMoreAndClick(false);

    const dlMenuItem = page
      .locator(NOTEBOOKLM_SELECTORS.studioMenuDownloadItems)
      .filter({ hasText: /\bdownload\b/i })
      .first();

    let menuVisible = await dlMenuItem.waitFor({ state: 'visible', timeout: 3500 }).then(() => true).catch(() => false);
    if (!menuVisible) {
      await page.keyboard.press('Escape').catch(() => {});
      await revealMoreAndClick(true);
      menuVisible = await dlMenuItem.waitFor({ state: 'visible', timeout: 3500 }).then(() => true).catch(() => false);
    }

    if (!menuVisible) {
      throw new NotebookLmStepError('MANUAL_ASSIST', `Could not open More -> Download menu on "${card.title}".`);
    }

    await dlMenuItem.click({ timeout: 4000 });

    const diskFallbackLoop = (async (): Promise<string> => {
      const deadline = Date.now() + 3 * 60 * 1000;
      while (!settled && !localAbort.signal.aborted && Date.now() < deadline) {
        if (signal?.aborted) {
          throw new NotebookLmStepError('ABORTED', 'Video download cancelled by user.');
        }
        if (!finishLock) {
          const candidates = readdirSync(downloadsVideoDir)
            .filter(f => f.toLowerCase().endsWith('.mp4'))
            .map(f => {
              const full = join(downloadsVideoDir, f);
              try {
                return { full, mtime: statSync(full).mtimeMs };
              } catch {
                return null;
              }
            })
            .filter((x): x is { full: string; mtime: number } => Boolean(x))
            .filter(x => (beforeFiles.get(x.full.toLowerCase()) ?? 0) < x.mtime)
            .sort((a, b) => b.mtime - a.mtime);

          if (candidates.length > 0 && await waitForDownloadedMp4Stability(candidates[0].full, 10_000)) {
            if (!finishLock && !settled) {
              finishLock = true;
              const src = candidates[0].full;
              if (src.toLowerCase() !== targetDest.toLowerCase()) {
                await rename(src, targetDest);
              }
              return assertValidVideoPath(targetDest, 'downloaded NotebookLM lecture');
            }
          }
        }
        await new Promise(r => setTimeout(r, 900));
      }
      throw new NotebookLmStepError('MANUAL_ASSIST', `Timed out waiting for Chrome to download "${card.title}" into Downloads\\video.`);
    })();

    const finalPath = await Promise.race([resultPromise, diskFallbackLoop]);
    settled = true;
    localAbort.abort();
    return finalPath;
  } finally {
    settled = true;
    localAbort.abort();
    page.off('download', onPlaywrightDownload);
    cdpSession.off('Browser.downloadWillBegin', onWillBegin);
    cdpSession.off('Browser.downloadProgress', onProgress);
    const anyMenuOpen = await page
      .locator(NOTEBOOKLM_SELECTORS.studioMenuDownloadItems)
      .first()
      .isVisible()
      .catch(() => false);
    if (anyMenuOpen) {
      await page.keyboard.press('Escape').catch(() => {});
    }
  }
}

/** Shared helper to attach Chrome CDP for a specific account, set isolated staging downloads, and open the target notebook. */
async function ensureNotebookSessionPage(opts: {
  state: AccountCdpState;
  notebookName: string;
  notebookUrl?: string | null;
  createIfMissing: boolean;
  signal?: AbortSignal;
  onNotebookUrl?: (url: string) => void;
  onStatus?: (msg: string) => void;
}): Promise<{ browser: Browser; page: Page; cdpSession: CDPSession; notebookUrl: string; captureDownloadDir: string }> {
  const { state, signal } = opts;
  const checkAborted = () => {
    if (signal?.aborted) {
      throw new NotebookLmStepError('ABORTED', 'NotebookLM operation cancelled by user.');
    }
  };
  checkAborted();

  const captureDownloadDir = getAccountDownloadStagingDir(state.accountId);
  mkdirSync(captureDownloadDir, { recursive: true });

  let port = await resolveLiveCdpPortForAccount(state);
  if (!port) {
    const savedOk =
      hasSavedProfileCookies(state.profileDir) &&
      (state.accountId > 1 || getSetting('notebooklm.systemSignedIn', 'false') === 'true');
    if (!savedOk) {
      throw new NotebookLmStepError(
        'AUTH_REQUIRED',
        `Google NotebookLM sign-in required for ${state.label}. Sign in once via Chrome/Edge in Video Factory.`,
      );
    }
    logStep('1. Launching signed-in Chrome/Edge profile...', opts.onStatus, state.label);
    const launched = await launchOrReuseSystemBrowserForAccount(state);
    port = launched.port;
  }

  const browser = await getOrAttachAccountBrowser(state, port);
  const ctx = browser.contexts()[0];
  if (!ctx) {
    throw new NotebookLmStepError('MANUAL_ASSIST', `Could not attach to Chrome/Edge context for ${state.label} on 127.0.0.1:${port}.`);
  }

  const cdpSession = await browser.newBrowserCDPSession();
  await cdpSession.send('Browser.setDownloadBehavior', {
    behavior: 'allow',
    downloadPath: captureDownloadDir,
    eventsEnabled: true,
  });

  const pages = ctx.pages();
  const page =
    pages.find(p => evaluateNotebookLmPageUrl(p.url()) === 'signed_in') ||
    pages[0] ||
    (await ctx.newPage());

  const currentTabUrl = page.url() || '';
  const desiredNotebookIdMatch = opts.notebookUrl?.match(/\/notebook\/([^/?#]+)/);
  const currentNotebookIdMatch = currentTabUrl.match(/\/notebook\/([^/?#]+)/);
  const needNav =
    evaluateNotebookLmPageUrl(currentTabUrl) !== 'signed_in' ||
    Boolean(desiredNotebookIdMatch && desiredNotebookIdMatch[1] !== currentNotebookIdMatch?.[1]);

  if (needNav) {
    const navTarget =
      opts.notebookUrl && evaluateNotebookLmPageUrl(opts.notebookUrl) === 'signed_in'
        ? opts.notebookUrl
        : NOTEBOOKLM_ORIGIN;
    await page.goto(navTarget, { waitUntil: 'domcontentloaded', timeout: 40_000 });
  }

  await waitForNotebookHomeSettled(page, signal);
  logStep('1. Connected to signed-in Chrome', opts.onStatus, state.label);
  checkAborted();

  let currentUrl = page.url();
  if (!/\/notebook\//.test(currentUrl)) {
    const existingCard = page
      .locator('project-button, [data-testid="notebook-card"]')
      .filter({ hasText: opts.notebookName })
      .first();

    if (await existingCard.isVisible().catch(() => false)) {
      logStep(`2. Opening existing notebook "${opts.notebookName}"`, opts.onStatus, state.label);
      const primaryLink = existingCard.locator('a[href*="/notebook/"], a.primary-action-button').first();
      if ((await primaryLink.count().catch(() => 0)) > 0) {
        await primaryLink.click({ force: true, timeout: 8000 }).catch(async () => {
          await existingCard.click({ timeout: 8000 }).catch(() => {});
        });
      } else {
        await existingCard.click({ timeout: 8000 }).catch(() => {});
      }
      await page.waitForURL(/\/notebook\//, { timeout: 25_000 }).catch(() => {});
      await page.waitForLoadState('domcontentloaded', { timeout: 15_000 }).catch(() => {});
    } else if (opts.createIfMissing) {
      logStep(`2. Creating notebook "${opts.notebookName}"`, opts.onStatus, state.label);
      const createRoleBtn = page.getByRole('button', { name: /new notebook|create new|create notebook/i }).first();
      await createRoleBtn.waitFor({ state: 'visible', timeout: 12_000 }).catch(() => {});
      let created = false;
      if (await createRoleBtn.isVisible().catch(() => false)) {
        try {
          await createRoleBtn.click({ timeout: 8000 });
          created = true;
        } catch {
          created = false;
        }
      }
      if (!created) {
        created = await clickFirstMatchingElement(
          page,
          NOTEBOOKLM_SELECTORS.createNotebookButtons,
          NOTEBOOKLM_SELECTORS.createNotebookTexts,
        );
      }
      if (!created) {
        await failWithDiagnostic(
          page,
          'MANUAL_ASSIST',
          'createNotebook',
          'Could not locate "Create new" / "New notebook" button on NotebookLM home.',
        );
      }
      await page.waitForURL(/\/notebook\//, { timeout: 25_000 }).catch(() => {});
      await page.waitForLoadState('domcontentloaded', { timeout: 15_000 }).catch(() => {});
    } else {
      await failWithDiagnostic(
        page,
        'MANUAL_ASSIST',
        'openExistingNotebookForSweep',
        `Could not find NotebookLM notebook "${opts.notebookName}" on home page for ${state.label}.`,
      );
    }

    await page.waitForTimeout(1500);
    currentUrl = page.url();
    if (!currentUrl.includes('/notebook/')) {
      await failWithDiagnostic(
        page,
        'MANUAL_ASSIST',
        'openOrCreateNotebook',
        `Could not open or create notebook "${opts.notebookName}" (still at ${currentUrl}).`,
      );
    }
    if (opts.createIfMissing) {
      await setNotebookTitleSafely(page, opts.notebookName);
    }
    opts.onNotebookUrl?.(currentUrl);
  }

  await page.locator('artifact-library-item, [data-testid="create-artifact-tile"]').first().waitFor({ state: 'visible', timeout: 8000 }).catch(() => {});
  await page.waitForTimeout(1200);

  return { browser, page, cdpSession, notebookUrl: page.url() || currentUrl, captureDownloadDir };
}

/** Sweep every completed ready Studio card on the currently open page (hover -> More -> Download). */
async function sweepReadyCardsOnOpenPage(opts: {
  page: Page;
  cdpSession: CDPSession;
  captureDownloadDir?: string;
  knownSignatures: Set<string>;
  stagingDir: string;
  signal?: AbortSignal;
  onStatus?: (msg: string) => void;
  onCardDownloaded: (payload: SweptCardDownloadPayload) => Promise<{ filePath: string; lectureId?: number; unitNumber?: number | null }>;
}): Promise<SyncReadyVideosResult> {
  const { page, cdpSession, knownSignatures, stagingDir, signal } = opts;
  const scan = await scanStudioArtifacts(page);
  const items: SyncReadyVideosItemResult[] = [];
  const importedPaths: string[] = [];
  let downloadedCount = 0;
  let importedCount = 0;
  let skippedAlreadyDownloaded = 0;

  // Iterate chronological order (oldest ready card at bottom -> newest at top)
  const orderedReady = [...scan.readyCards].reverse();
  for (const card of orderedReady) {
    if (signal?.aborted) break;
    if (knownSignatures.has(card.signature)) {
      skippedAlreadyDownloaded++;
      items.push({
        signature: card.signature,
        title: card.title,
        duration: card.duration,
        status: 'skipped_duplicate',
      });
      continue;
    }

    try {
      const rawFilePath = await hoverAndDownloadStudioCard({
        page,
        cdpSession,
        card,
        destDir: stagingDir,
        captureDownloadDir: opts.captureDownloadDir,
        signal,
        onStatus: opts.onStatus,
      });
      downloadedCount++;
      knownSignatures.add(card.signature);
      const reg = await opts.onCardDownloaded({
        card,
        rawFilePath,
        notebookUrl: page.url(),
      });
      importedCount++;
      importedPaths.push(reg.filePath);
      items.push({
        signature: card.signature,
        title: card.title,
        duration: card.duration,
        status: 'downloaded',
        filePath: reg.filePath,
        lectureId: reg.lectureId,
        unitNumber: reg.unitNumber,
      });
    } catch (err: any) {
      if (err instanceof NotebookLmStepError && err.code === 'ABORTED') throw err;
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[notebooklm] Sweep failed for card "${card.signature}": ${msg}`);
      items.push({
        signature: card.signature,
        title: card.title,
        duration: card.duration,
        status: 'failed',
        error: msg,
      });
    }
  }

  const notebookTitle = await page
    .evaluate(() => {
      const doc = (globalThis as any).document;
      const el = doc?.querySelector?.('input.title-input, input[aria-label*="title" i], h1');
      const txt = String(el?.value || el?.innerText || doc?.title || '').trim();
      return txt || null;
    })
    .catch(() => null);

  return {
    notebookUrl: page.url() || null,
    notebookTitle,
    scannedCards: scan.artifacts.length,
    readyCards: scan.readyCards.length,
    downloadedCount,
    importedCount,
    skippedAlreadyDownloaded,
    generatingCount: scan.generatingCount,
    scheduledResetText: scan.scheduledCards[0]?.scheduleText ?? null,
    importedPaths,
    items,
  };
}

/**
 * Connect to NotebookLM in Chrome/Edge over CDP and download all ready Studio Explainer videos
 * not yet recorded by `signature` (`title|duration`), skipping Generating/Scheduled cards cleanly.
 */
export async function runNotebookLmReadySweep(opts: {
  notebookName: string;
  notebookUrl?: string | null;
  accountTarget?: Partial<NotebookLmAccountTarget>;
  knownSignatures: Set<string>;
  stagingDir?: string;
  signal?: AbortSignal;
  onNotebookUrl?: (url: string) => void;
  onStatus?: (msg: string) => void;
  onCardDownloaded: (payload: SweptCardDownloadPayload) => Promise<{ filePath: string; lectureId?: number; unitNumber?: number | null }>;
}): Promise<SyncReadyVideosResult> {
  const state = getAccountCdpState(opts.accountTarget);
  return runWithAccountCdpLock(state, async () => {
    state.executionCount++;
    let cdpSession: CDPSession | null = null;
    try {
      const session = await ensureNotebookSessionPage({
        state,
        notebookName: opts.notebookName,
        notebookUrl: opts.notebookUrl,
        createIfMissing: false,
        signal: opts.signal,
        onNotebookUrl: opts.onNotebookUrl,
        onStatus: opts.onStatus,
      });
      cdpSession = session.cdpSession;
      const stagingDir = opts.stagingDir || join(session.captureDownloadDir, 'swept');
      logStep(`Sweeping ready Studio videos in "${opts.notebookName}"...`, opts.onStatus, state.label);
      return await sweepReadyCardsOnOpenPage({
        page: session.page,
        cdpSession,
        captureDownloadDir: session.captureDownloadDir,
        knownSignatures: opts.knownSignatures,
        stagingDir,
        signal: opts.signal,
        onStatus: opts.onStatus,
        onCardDownloaded: opts.onCardDownloaded,
      });
    } finally {
      state.executionCount = Math.max(0, state.executionCount - 1);
      if (cdpSession) {
        await cdpSession.detach().catch(() => {});
      }
    }
  });
}

export interface ExecuteNotebookLmVideoResult {
  outcome: 'generated' | 'covered_by_sweep';
  notebookUrl: string;
  outputPath?: string;
  artifactSignature?: string;
  artifactTitle?: string;
  artifactDuration?: string;
}

/**
 * Automate NotebookLM Studio -> Video Overview generation + `.mp4` download via real Chrome/Edge over CDP.
 * Supports isolated per-account Chrome profiles & loopback CDP ports for parallel workers + instant failover.
 */
export async function executeNotebookLmVideoItem(opts: {
  notebookName: string;
  notebookUrl?: string | null;
  accountTarget?: Partial<NotebookLmAccountTarget>;
  chunks: VideoGenChunkInfo[];
  videoTitle: string;
  outputFilename?: string;
  promptText: string;
  visualPrompt?: string | null;
  videoFormat?: VideoFactoryFormat;
  outputDir: string;
  knownSignatures?: Set<string>;
  headless?: boolean;
  signal?: AbortSignal;
  onNotebookUrl?: (url: string) => void;
  onStatus?: (msg: string) => void;
  onReadyToDownload?: (signature: string) => void;
  onCardDownloaded?: (payload: SweptCardDownloadPayload) => Promise<{ filePath: string; lectureId?: number; unitNumber?: number | null }>;
  onCheckCoveredAfterSweep?: () => boolean;
}): Promise<ExecuteNotebookLmVideoResult> {
  const { signal } = opts;
  const checkAborted = () => {
    if (signal?.aborted) {
      throw new NotebookLmStepError('ABORTED', 'Video generation cancelled by user.');
    }
  };
  checkAborted();

  const state = getAccountCdpState(opts.accountTarget);
  return runWithAccountCdpLock(state, async () => {
    state.executionCount++;
    let cdpSession: CDPSession | null = null;
    const knownSignatures = opts.knownSignatures ?? new Set<string>();

    try {
      const session = await ensureNotebookSessionPage({
        state,
        notebookName: opts.notebookName,
        notebookUrl: opts.notebookUrl,
        createIfMissing: true,
        signal,
        onNotebookUrl: opts.onNotebookUrl,
        onStatus: opts.onStatus,
      });
      const { page, captureDownloadDir } = session;
      const stagingDir = join(captureDownloadDir, 'swept');
      cdpSession = session.cdpSession;
      let currentUrl = session.notebookUrl;

      await page
        .locator('[aria-label*=".pdf"], mat-checkbox, button:has-text("Add sources"), button:has-text("Upload sources")')
        .first()
        .waitFor({ state: 'visible', timeout: 6000 })
        .catch(() => {});

      const sourceTextBlob = await page
        .evaluate(() => {
          const d = (globalThis as any).document;
          const parts: string[] = [String(d?.body?.innerText ?? '')];
          const nodes = d?.querySelectorAll?.('[aria-label], [title]') ?? [];
          for (const el of nodes) {
            const aria = el.getAttribute?.('aria-label');
            const title = el.getAttribute?.('title');
            if (aria) parts.push(aria);
            if (title) parts.push(title);
          }
          return parts.join('\n');
        })
        .catch(() => '');
      const existingSourceNames = matchExistingSourceChunks(sourceTextBlob, opts.chunks);

      if (existingSourceNames.size < opts.chunks.length) {
        await uploadChunksWithFileChooserAndWait(page, opts.chunks, existingSourceNames, signal, opts.onStatus);
        await waitForSourcesProcessed(page, opts.chunks, signal, opts.onStatus);
      }
      await setNotebookTitleSafely(page, opts.notebookName);
      if (page.url().includes('/notebook/')) {
        currentUrl = page.url();
        opts.onNotebookUrl?.(currentUrl);
      }
      checkAborted();

      if (opts.onCardDownloaded) {
        const preSweep = await sweepReadyCardsOnOpenPage({
          page,
          cdpSession,
          captureDownloadDir,
          knownSignatures,
          stagingDir,
          signal,
          onStatus: opts.onStatus,
          onCardDownloaded: opts.onCardDownloaded,
        });
        if (preSweep.importedCount > 0 && opts.onCheckCoveredAfterSweep?.()) {
          return {
            outcome: 'covered_by_sweep',
            notebookUrl: page.url() || currentUrl,
          };
        }
      }

      let preScan = await scanStudioArtifacts(page);
      if (preScan.generatingCount > 0) {
        logStep('Waiting for active NotebookLM Studio video to finish first...', opts.onStatus, state.label);
        const activeWaitDeadline = Date.now() + 14 * 60 * 1000;
        const beforeActiveReady = new Set(preScan.readyCards.map(c => c.signature));
        while (Date.now() < activeWaitDeadline) {
          checkAborted();
          const curScan = await scanStudioArtifacts(page);
          const freshFinished = curScan.readyCards.filter(c => !beforeActiveReady.has(c.signature));
          if (curScan.generatingCount === 0 || freshFinished.length > 0) {
            if (opts.onCardDownloaded) {
              const postActiveSweep = await sweepReadyCardsOnOpenPage({
                page,
                cdpSession,
                captureDownloadDir,
                knownSignatures,
                stagingDir,
                signal,
                onStatus: opts.onStatus,
                onCardDownloaded: opts.onCardDownloaded,
              });
              if (postActiveSweep.importedCount > 0 && opts.onCheckCoveredAfterSweep?.()) {
                return {
                  outcome: 'covered_by_sweep',
                  notebookUrl: page.url() || currentUrl,
                };
              }
            }
            if (curScan.generatingCount === 0) break;
          }
          await new Promise(r => setTimeout(r, 6000));
        }
        preScan = await scanStudioArtifacts(page);
      }

      const baselineSignatures = new Set(preScan.readyCards.map(c => c.signature));
      const baselineScheduledCount = preScan.scheduledCards.length;

      // Step 5: Open Studio -> Video Overview Explainer -> Custom Visual Style -> Customised Topic
      const targetFormat: VideoFactoryFormat = opts.videoFormat ?? 'explainer';
      const fmtDisplay = targetFormat.charAt(0).toUpperCase() + targetFormat.slice(1);
      logStep(`5. Opening Video Overview (${fmtDisplay})`, opts.onStatus, state.label);
      const injected = await openVideoOverviewCustomizeAndInject(
        page,
        opts.promptText,
        opts.visualPrompt,
        opts.onStatus,
        targetFormat,
      );
      if (!injected) {
        const fallbackQuota = await inspectQuotaBanner(page, true);
        if (fallbackQuota) {
          throw new NotebookLmStepError('RATE_LIMITED', fallbackQuota);
        }
        await failWithDiagnostic(
          page,
          'MANUAL_ASSIST',
          'openVideoOverviewAndInject',
          'Could not locate Video Overview custom prompt box in NotebookLM Studio. Open Manual Assist to copy the prompt and attach the downloaded .mp4.',
        );
      }

      const dialogScope = page
        .locator('.cdk-overlay-pane mat-dialog-container, [role="dialog"], mat-dialog-container, .cdk-overlay-pane')
        .filter({ has: page.locator('textarea[aria-label="What should the video focus on?"], textarea[placeholder*="Describe your own"]') })
        .last();

      let started = false;
      if (await dialogScope.isVisible().catch(() => false)) {
        await dialogScope
          .evaluate((el: any) => {
            for (const child of [el, ...el.querySelectorAll('*')]) {
              if (child.scrollHeight > child.clientHeight + 20) {
                child.scrollTop = child.scrollHeight;
              }
            }
          })
          .catch(() => {});
        await page.waitForTimeout(300);

        const preGenFormat = await readModalFormatState(dialogScope, targetFormat);
        if (!preGenFormat.matchesTarget || preGenFormat.disallowedSelected) {
          await page.keyboard.press('Escape').catch(() => {});
          throw new NotebookLmStepError(
            'MANUAL_ASSIST',
            `Aborted right before Generate: format was "${preGenFormat.selectedFormat}", expected "${targetFormat}".`,
          );
        }

        const dlgGen = dialogScope
          .locator('button')
          .filter({ hasText: /^(?:generate(?:\s+now)?|create video)$/i })
          .last();
        const dlgVisible = await dlgGen.isVisible().catch(() => false);
        const dlgDisabled = dlgVisible ? !(await dlgGen.isEnabled().catch(() => false)) : false;

        const nonInputModalText = await dialogScope
          .evaluate((root: any) => {
            const clone = root.cloneNode(true);
            clone.querySelectorAll?.('textarea, input').forEach((n: any) => n.remove());
            return String(clone.innerText || '').trim();
          })
          .catch(() => '');

        const usageErr = detectDialogUsageExhausted(nonInputModalText, dlgDisabled);
        if (usageErr) {
          await page.keyboard.press('Escape').catch(() => {});
          throw new NotebookLmStepError('RATE_LIMITED', nonInputModalText || usageErr);
        }

        if (dlgVisible && !dlgDisabled) {
          await dlgGen.scrollIntoViewIfNeeded().catch(() => {});
          await dlgGen.click({ timeout: 4000 });
          started = true;
        } else {
          started = await clickFirstMatchingElement(page, NOTEBOOKLM_SELECTORS.generateButtons, NOTEBOOKLM_SELECTORS.generateTexts, dialogScope);
        }
      }
      if (!started) {
        started = await clickFirstMatchingElement(page, NOTEBOOKLM_SELECTORS.generateButtons, NOTEBOOKLM_SELECTORS.generateTexts);
      }
      if (!started) {
        await failWithDiagnostic(
          page,
          'MANUAL_ASSIST',
          'clickGenerate',
          'Entered prompt in NotebookLM Studio, but could not auto-click Generate. Click Generate manually or attach the finished .mp4 in Manual Assist.',
        );
      }

      await page.waitForTimeout(2800);
      const postStartQuota = await inspectQuotaBanner(page);
      if (postStartQuota) {
        throw new NotebookLmStepError('RATE_LIMITED', postStartQuota);
      }

      const initialAfterClick = await scanStudioArtifacts(page);
      if (
        initialAfterClick.generatingCount === 0 &&
        initialAfterClick.scheduledCards.length > baselineScheduledCount
      ) {
        const newestSched = initialAfterClick.scheduledCards[0];
        throw new NotebookLmStepError(
          'RATE_LIMITED',
          newestSched.scheduleText || 'Scheduled for after reset time',
        );
      }

      // Step 6: Wait passively for newly generated Video Overview card to complete
      logStep('6. Generating video...', opts.onStatus, state.label);
      const genStartedAt = Date.now();
      let lastGenUpdateAt = Date.now();
      const ceilingMs = 14 * 60 * 1000;
      let completedCard: ScannedStudioArtifact | null = null;

      while (Date.now() - genStartedAt < ceilingMs) {
        checkAborted();

        const quotaErr = await inspectQuotaBanner(page);
        if (quotaErr) throw new NotebookLmStepError('RATE_LIMITED', quotaErr);

        const scan = await scanStudioArtifacts(page);
        if (scan.generatingCount === 0 && scan.scheduledCards.length > baselineScheduledCount) {
          const newestSched = scan.scheduledCards[0];
          throw new NotebookLmStepError(
            'RATE_LIMITED',
            newestSched.scheduleText || 'Scheduled for after reset time',
          );
        }

        const freshReady = scan.readyCards.filter(c => !baselineSignatures.has(c.signature));
        const elapsedGenMs = Date.now() - genStartedAt;

        if (elapsedGenMs >= 10_000 && freshReady.length >= 1) {
          completedCard = freshReady[0];
          break;
        }

        if (elapsedGenMs > 45_000 && scan.generatingCount === 0 && scan.readyCards.length <= baselineSignatures.size) {
          const silentQuota = await inspectQuotaBanner(page, true);
          if (silentQuota) {
            throw new NotebookLmStepError('RATE_LIMITED', silentQuota);
          }
        }

        if (Date.now() - lastGenUpdateAt >= 18_000) {
          lastGenUpdateAt = Date.now();
          const secs = Math.round((Date.now() - genStartedAt) / 1000);
          opts.onStatus?.(`[${state.label}] 6. Generating video... (${secs}s elapsed)`);
        }

        await new Promise<void>((resolveSleep) => {
          const sleepId = setTimeout(() => {
            signal?.removeEventListener('abort', onAbort);
            resolveSleep();
          }, 6000);
          const onAbort = () => {
            clearTimeout(sleepId);
            resolveSleep();
          };
          if (signal?.aborted) {
            clearTimeout(sleepId);
            resolveSleep();
          } else {
            signal?.addEventListener('abort', onAbort, { once: true });
          }
        });
      }

      if (!completedCard) {
        return await failWithDiagnostic(
          page,
          'MANUAL_ASSIST',
          'waitForVideoDownload.timeout',
          'Timed out waiting for NotebookLM Video Overview generation to finish. Run Download Ready Videos from NotebookLM once ready.',
        );
      }

      const finalCard: ScannedStudioArtifact = completedCard;

      // Decouple Generation from Download cleanly: mark ready_to_download BEFORE triggering Chrome download!
      opts.onReadyToDownload?.(finalCard.signature);
      logStep('7. Downloading .mp4 to Video folder', opts.onStatus, state.label);

      const targetFilename =
        opts.outputFilename && opts.outputFilename.toLowerCase().endsWith('.mp4')
          ? opts.outputFilename
          : undefined;
      const downloadedPath = await hoverAndDownloadStudioCard({
        page,
        cdpSession,
        card: finalCard,
        destDir: opts.outputDir,
        captureDownloadDir,
        preferredFilename: targetFilename,
        signal,
        onStatus: opts.onStatus,
      });

      const validated = assertValidVideoPath(downloadedPath, 'downloaded NotebookLM lecture');
      if (!existsSync(validated) || statSync(validated).size === 0) {
        try {
          await unlink(validated);
        } catch {
          // ignore cleanup
        }
        throw new NotebookLmStepError('MANUAL_ASSIST', 'Downloaded video file was empty.');
      }

      console.log(`[notebooklm:${state.label}] Saved Video Overview cleanly: ${validated} (${finalCard.signature})`);
      return {
        outcome: 'generated',
        notebookUrl: page.url() || currentUrl,
        outputPath: validated,
        artifactSignature: finalCard.signature,
        artifactTitle: finalCard.title,
        artifactDuration: finalCard.duration,
      };
    } finally {
      state.executionCount = Math.max(0, state.executionCount - 1);
      if (cdpSession) {
        await cdpSession.detach().catch(() => {});
      }
      // Keep per-account browser connected cleanly across queued items (closed on app before-quit)
    }
  });
}
