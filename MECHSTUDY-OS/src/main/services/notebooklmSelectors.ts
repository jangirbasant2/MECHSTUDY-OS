import { existsSync } from 'node:fs';
import { win32 } from 'node:path';

/**
 * Isolated DOM locators, system browser discovery, and loopback CDP helpers for NotebookLM Studio.
 * Kept pure (no Electron/Playwright imports) so unit tests exercise every rule deterministically.
 */

export const NOTEBOOKLM_ORIGIN = 'https://notebooklm.google.com/';
export const NLM_BROWSER_PROFILE_DIRNAME = 'nlm-chrome-profile';
export const NLM_LEGACY_PROFILE_DIRNAME = 'nlm-browser-profile';
export const DEFAULT_NLM_CDP_PORT = 9222;

export interface SystemBrowserInfo {
  browser: 'chrome' | 'edge';
  executablePath: string;
}

/**
 * Auto-detect installed Google Chrome or Microsoft Edge binary on Windows in exact priority order:
 * 1. C:\Program Files\Google\Chrome\Application\chrome.exe
 * 2. C:\Program Files (x86)\Google\Chrome\Application\chrome.exe
 * 3. %LOCALAPPDATA%\Google\Chrome\Application\chrome.exe
 * 4. C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe
 * 5. C:\Program Files\Microsoft\Edge\Application\msedge.exe
 */
export function detectSystemChromiumBinary(
  pathExists: (p: string) => boolean = existsSync,
  env: Record<string, string | undefined> = process.env,
): SystemBrowserInfo | null {
  const pf = env.ProgramFiles || 'C:\\Program Files';
  const pf86 = env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const localApp = env.LOCALAPPDATA || '';

  const candidates: SystemBrowserInfo[] = [
    { browser: 'chrome', executablePath: win32.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe') },
    { browser: 'chrome', executablePath: win32.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe') },
    ...(localApp ? [{ browser: 'chrome' as const, executablePath: win32.join(localApp, 'Google', 'Chrome', 'Application', 'chrome.exe') }] : []),
    { browser: 'edge', executablePath: win32.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe') },
    { browser: 'edge', executablePath: win32.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe') },
  ];

  for (const cand of candidates) {
    try {
      if (cand.executablePath && pathExists(cand.executablePath)) {
        return cand;
      }
    } catch {
      // ignore invalid path checks
    }
  }
  return null;
}

/** Strictly require CDP endpoints to bind exclusively to loopback 127.0.0.1. */
export function isLoopbackCdpEndpoint(endpointUrl: string): boolean {
  try {
    const parsed = new URL(String(endpointUrl || '').trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'ws:') return false;
    if (parsed.hostname !== '127.0.0.1') return false;
    const port = Number(parsed.port);
    return Number.isInteger(port) && port >= 1 && port <= 65535;
  } catch {
    return false;
  }
}

/** Parse Chromium's `<userDataDir>/DevToolsActivePort` contents cleanly. */
export function parseDevToolsActivePortText(rawText: string): { port: number; wsPath: string | null } | null {
  const lines = String(rawText || '')
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return null;
  const port = Number(lines[0]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  const wsPath = lines[1] && lines[1].startsWith('/devtools/') ? lines[1] : null;
  return { port, wsPath };
}

/** Classify whether a loaded browser tab URL indicates signed-in NotebookLM or Google Auth gating. */
export function evaluateNotebookLmPageUrl(urlStr: string): 'signed_in' | 'auth_required' | 'unknown' {
  try {
    const parsed = new URL(String(urlStr || '').trim());
    if (parsed.protocol !== 'https:') return 'unknown';
    const host = parsed.hostname.toLowerCase();
    if (
      host === 'accounts.google.com' ||
      host.endsWith('.accounts.google.com') ||
      host === 'accounts.youtube.com' ||
      host === 'consent.google.com' ||
      (host === 'notebook.google.com' && parsed.pathname.includes('trynow'))
    ) {
      return 'auth_required';
    }
    if (
      host === 'notebooklm.google.com' ||
      host.endsWith('.notebooklm.google.com') ||
      host === 'notebook.google.com' ||
      host.endsWith('.notebook.google.com')
    ) {
      if (parsed.pathname.includes('trynow')) return 'auth_required';
      return 'signed_in';
    }
    return 'unknown';
  } catch {
    return 'unknown';
  }
}

/**
 * Determine whether a NotebookLM tab DOM is truly signed in.
 * Crucially, signed-in Google headers include `accounts.google.com/SignOutOptions` links,
 * which must NEVER be mistaken for a signed-out login gate.
 */
export function classifySignedInDomProbe(opts: {
  url: string;
  hasSignInLinkOrPrompt: boolean;
  hasSignedInAccountBadge: boolean;
  hasWorkspaceControls: boolean;
  readyState: string;
  bodyLen: number;
}): boolean {
  if (evaluateNotebookLmPageUrl(opts.url) !== 'signed_in') {
    return false;
  }
  if (opts.hasSignInLinkOrPrompt && !opts.hasSignedInAccountBadge && !opts.hasWorkspaceControls) {
    return false;
  }
  return Boolean(
    opts.hasSignedInAccountBadge ||
      opts.hasWorkspaceControls ||
      (opts.readyState === 'complete' && opts.bodyLen > 60),
  );
}

export const NOTEBOOKLM_SELECTORS = {
  /** Login indicators present when user is NOT signed in */
  signedOutTextHints: [
    'sign in',
    'try notebooklm',
    'choose an account',
    'use another account',
  ],

  /** Buttons that create a new notebook on the home screen or inside a workspace */
  createNotebookButtons: [
    'button[aria-label="New notebook"]',
    'button[aria-label="Create notebook"]',
    'button[aria-label*="New notebook"]',
    'button[aria-label*="Create new"]',
    '[data-testid="create-notebook-button"]',
    'mat-card.create-new-action-button',
  ],

  /** Text matches for fallback button scanning */
  createNotebookTexts: ['new notebook', 'create new', 'create notebook', '+ create'],

  /** Notebook title editable field inside a notebook (skipping hidden emoji picker inputs) */
  notebookTitleInputs: [
    'input[aria-label*="Notebook title"]',
    'input[aria-label*="title"]',
    'input.title-input',
    'input:not([type="checkbox"]):not([type="radio"]):not([type="file"]):not([aria-label*="emoji"])',
    'h1[contenteditable="true"]',
    '[data-testid="notebook-title"] input',
  ],

  /** Source upload triggers & native filechooser buttons inside Add Sources modal */
  addSourceButtons: [
    'button[aria-label="Add source"]',
    'button[aria-label*="Add source"]',
    'button[aria-label*="Add sources"]',
    '[data-testid="add-source-button"]',
  ],
  addSourceTexts: ['add sources', 'add source', 'add a source', '+ add'],
  uploadTriggerButtons: [
    'button[aria-label*="Upload files"]',
    'button[aria-label*="Upload sources"]',
    'button[aria-label*="Choose file"]',
    'button[aria-label*="Upload from computer"]',
    '[data-testid="upload-source-button"]',
  ],
  uploadTriggerTexts: [
    'upload files',
    'choose file',
    'upload sources',
    'upload from computer',
    'select file',
    'upload pdf',
  ],
  fileInput: 'input[type="file"]',

  /** Studio panel & Video Overview trigger (verified live on https://notebook.google.com/) */
  studioTabTexts: ['studio'],
  videoOverviewCardTexts: ['video overview', 'video summary'],
  customizeVideoButtons: [
    '[data-testid="create-artifact-tile"][aria-label="Video Overview"]',
    '[role="button"][aria-label="Video Overview"]',
    'button[aria-label*="Customize Video Overview"]',
    'button[aria-label*="Customise Video Overview"]',
    'button[aria-label*="Customize"][aria-label*="Video"]',
    'button[aria-label*="Edit Video Overview"]',
  ],

  /** Custom prompt input & generate controls inside Video Overview dialog/panel */
  visualStyleTextareas: [
    'textarea[aria-label*="custom visual style" i]',
    'textarea[aria-label*="visual style" i]',
    'textarea[placeholder*="visual style" i]',
    'textarea[placeholder*="storybook" i]',
  ],
  promptTextareas: [
    'textarea[aria-label="What should the video focus on?"]',
    'textarea[placeholder*="Describe your own"]',
    'textarea[placeholder*="focus on" i]',
    'textarea[aria-label*="focus on" i]',
  ],

  generateButtons: [
    '.cdk-overlay-pane button:has-text("Generate now")',
    '[role="dialog"] button:has-text("Generate now")',
    'mat-dialog-container button:has-text("Generate now")',
    '.cdk-overlay-pane button:text-is("Generate")',
    '[role="dialog"] button:text-is("Generate")',
    'mat-dialog-container button:text-is("Generate")',
    'mat-dialog-container button[type="submit"]',
  ],
  generateTexts: ['generate now', 'generate', 'create video'],

  /** Studio Artifact library cards & Hover-to-Reveal Download selectors */
  studioArtifactItem: 'artifact-library-item',
  studioArtifactLabel: '[id^="artifact-labels"]',
  studioArtifactMoreWrap: '.artifact-more-button, nb-icon-button.artifact-more-button',
  studioArtifactMoreButtons: [
    '.artifact-more-button button[aria-label="More"]',
    'button[aria-label="More"]',
    'button[aria-label*="More options"]',
    'button[aria-label*="More actions"]',
  ],
  studioArtifactPlayButton: 'button[aria-label="Play"]',
  studioMenuDownloadItems: '.cdk-overlay-pane [role="menuitem"], .cdk-overlay-pane button',

  /** Download menu / action on completed Studio Video Overview artifact */
  artifactDownloadButtons: [
    'button[aria-label*="Download Video Overview"]',
    'button[aria-label*="Download"]',
  ],
  artifactMoreMenuButtons: [
    'button[aria-label="More"]',
    'button[aria-label*="More options"]',
    'button[aria-label*="More actions"]',
  ],
  downloadTexts: ['download'],
} as const;

export const QUOTA_BANNER_PATTERNS: RegExp[] = [
  /daily\s+limit/i,
  /rate\s+limit/i,
  /quota\s+exceeded/i,
  /reached\s+(?:your|the)\s+.*limit/i,
  /usage\s+limit\s+reached/i,
  /video\s+overview.*limit/i,
  /limit\s+resets?\s+(?:at|around)/i,
  /scheduled\s+for\s+(?:after|later|\d)/i,
  /try\s+again\s+(?:later|in\s+\d+\s*(?:hours?|hrs?|minutes?))/i,
  /too\s+many\s+requests/i,
];

/** Match any Studio / overlay text snippet indicating NotebookLM generation quota exhaustion. */
export function findMatchingQuotaSnippet(text: string): string | null {
  const source = String(text || '');
  if (!source.trim()) return null;
  for (const pat of QUOTA_BANNER_PATTERNS) {
    if (pat.test(source)) {
      const m = source.match(new RegExp(`.{0,60}${pat.source}.{0,80}`, 'i'));
      return m ? m[0].trim() : 'NotebookLM Video Overview quota reached.';
    }
  }
  return null;
}

/**
 * Evaluate which NotebookLM Video Overview format card is currently selected.
 * Ensures the selected format matches `targetFormat` (defaults to 'explainer').
 */
export function evaluateModalFormatState(
  options: ReadonlyArray<{ text: string; checked: boolean }>,
  targetFormat: 'explainer' | 'cinematic' | 'short' = 'explainer',
): {
  selectedFormat: 'explainer' | 'cinematic' | 'short' | 'unknown';
  explainerSelected: boolean;
  disallowedSelected: boolean;
  matchesTarget: boolean;
} {
  let explainerSelected = false;
  let selectedFormat: 'explainer' | 'cinematic' | 'short' | 'unknown' = 'unknown';

  for (const opt of options) {
    if (!opt.checked) continue;
    const lower = String(opt.text || '').toLowerCase();
    if (lower.includes('explainer') || lower.includes('structured, comprehensive overview')) {
      explainerSelected = true;
      selectedFormat = 'explainer';
    } else if (lower.includes('cinematic')) {
      selectedFormat = 'cinematic';
    } else if (lower.includes('short') || lower.includes('brief') || lower.includes('bite-sized')) {
      selectedFormat = 'short';
    }
  }

  const matchesTarget = selectedFormat === targetFormat;
  const disallowedSelected = selectedFormat !== 'unknown' && !matchesTarget;

  return { selectedFormat, explainerSelected, disallowedSelected, matchesTarget };
}

/**
 * Check bottom AI usage meter / warning text inside Customise Video Overview modal (excluding prompt inputs)
 * and disabled Generate button state to catch insufficient quota before generating.
 */
export function detectDialogUsageExhausted(
  nonInputDialogText: string,
  generateDisabled: boolean,
  tileDisabled = false,
): string | null {
  if (tileDisabled) {
    return 'NotebookLM Video Overview is disabled due to active usage/quota limit.';
  }
  const text = String(nonInputDialogText || '');
  const lower = text.toLowerCase();
  const usagePatterns: RegExp[] = [
    /exceeds\s+(?:your\s+)?(?:remaining|available)/i,
    /not\s+enough\s+(?:ai\s+)?(?:usage|credits|quota)/i,
    /insufficient\s+(?:ai\s+)?(?:usage|credits|quota)/i,
    /ai\s+usage\s+(?:limit|exhausted|reached)/i,
    /0%\s*(?:remaining|left)/i,
    /remaining\s*(?:usage|credits)?\s*[:\-]?\s*0\b/i,
    /(?:daily|usage)\s+limit\s+reached/i,
    /out\s+of\s+(?:ai\s+)?credits/i,
  ];
  for (const pat of usagePatterns) {
    const m = text.match(pat);
    if (m) return `NotebookLM AI usage limit check: ${m[0].trim()}`;
  }
  if (generateDisabled && /(?:ai\s+usage|quota|credit|limit|unavailable|upgrade)/i.test(lower)) {
    return 'NotebookLM Generate button is disabled due to AI usage/quota limit.';
  }
  return null;
}

/**
 * Match uploaded PDF chunks cleanly against visible text AND aria-label / title attributes
 * from NotebookLM's Sources sidebar (which visually truncates long filenames with ellipses).
 */
export function matchExistingSourceChunks(
  sourceTextBlob: string,
  chunks: ReadonlyArray<{ chunkFilename: string; sourceFilename: string }>,
): Set<string> {
  const haystack = String(sourceTextBlob || '').toLowerCase();
  const matched = new Set<string>();
  if (!haystack) return matched;

  for (const chunk of chunks) {
    const full = String(chunk.chunkFilename || '').toLowerCase();
    const stem = full.replace(/\.pdf$/i, '');
    const source = String(chunk.sourceFilename || '').toLowerCase();
    if (
      (full && haystack.includes(full)) ||
      (stem.length >= 4 && haystack.includes(stem)) ||
      (source && haystack.includes(source))
    ) {
      matched.add(chunk.chunkFilename);
    }
  }
  return matched;
}
