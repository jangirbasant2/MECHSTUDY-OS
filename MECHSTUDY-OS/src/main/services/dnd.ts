import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import type { LectureDndStatus } from '../../shared/types';

const execFileAsync = promisify(execFile);

const WIN_NOTIFY_REG_KEY = 'HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Notifications\\Settings';
const WIN_TOAST_VALUE = 'NOC_GLOBAL_SETTING_TOASTS_ENABLED';

let lectureDndActive = false;
let priorOsToastsValue: number | null = null;
let osMutedByApp = false;

export function isLectureDndActive(): boolean {
  return lectureDndActive;
}

async function readWindowsToastSetting(): Promise<number | null> {
  if (process.platform !== 'win32') return null;
  try {
    const { stdout } = await execFileAsync(
      'reg.exe',
      ['query', WIN_NOTIFY_REG_KEY, '/v', WIN_TOAST_VALUE],
      { timeout: 2500, windowsHide: true },
    );
    const match = /NOC_GLOBAL_SETTING_TOASTS_ENABLED\s+REG_DWORD\s+0x([0-9a-fA-F]+)/.exec(stdout);
    if (!match) return null;
    return parseInt(match[1], 16);
  } catch {
    // Missing registry value means Windows notifications are enabled by default (1)
    return null;
  }
}

async function writeWindowsToastSetting(value: 0 | 1): Promise<boolean> {
  if (process.platform !== 'win32') return false;
  try {
    await execFileAsync(
      'reg.exe',
      ['add', WIN_NOTIFY_REG_KEY, '/v', WIN_TOAST_VALUE, '/t', 'REG_DWORD', '/d', String(value), '/f'],
      { timeout: 2500, windowsHide: true },
    );
    return true;
  } catch {
    return false;
  }
}

export async function setLectureDndMode(active: boolean): Promise<LectureDndStatus> {
  const next = Boolean(active);
  const osSupported = process.platform === 'win32';

  if (next === lectureDndActive) {
    return { active: lectureDndActive, osFocusSupported: osSupported, osFocusApplied: osMutedByApp };
  }

  lectureDndActive = next;

  if (!osSupported) {
    return { active: lectureDndActive, osFocusSupported: false, osFocusApplied: false };
  }

  if (next) {
    const current = await readWindowsToastSetting();
    priorOsToastsValue = current;
    if (current === 0) {
      // User already had OS notifications turned off; respect that state without altering it.
      osMutedByApp = false;
      return { active: true, osFocusSupported: true, osFocusApplied: true };
    }
    const ok = await writeWindowsToastSetting(0);
    osMutedByApp = ok;
    return { active: true, osFocusSupported: true, osFocusApplied: ok };
  }

  if (osMutedByApp) {
    const restoreVal: 0 | 1 = priorOsToastsValue === 0 ? 0 : 1;
    await writeWindowsToastSetting(restoreVal);
    osMutedByApp = false;
    priorOsToastsValue = null;
  }

  return { active: false, osFocusSupported: true, osFocusApplied: false };
}

export function restoreOsDndOnQuit(): void {
  lectureDndActive = false;
  if (process.platform !== 'win32' || !osMutedByApp) return;
  try {
    const restoreVal: 0 | 1 = priorOsToastsValue === 0 ? 0 : 1;
    execFileSync(
      'reg.exe',
      ['add', WIN_NOTIFY_REG_KEY, '/v', WIN_TOAST_VALUE, '/t', 'REG_DWORD', '/d', String(restoreVal), '/f'],
      { timeout: 1500, windowsHide: true },
    );
  } catch {
    // Non-fatal on app exit
  } finally {
    osMutedByApp = false;
    priorOsToastsValue = null;
  }
}
