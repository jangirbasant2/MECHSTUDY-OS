import { redactSensitiveData } from '../redact';

export const GEMINI_FALLBACK_ORDER = [
  'gemini-2.5-flash',
  'gemini-2.5-flash-lite',
] as const;

export function normalizeGeminiModel(model?: string): string {
  if (!model) return 'gemini-2.5-flash';
  const m = model.trim().toLowerCase();
  if (m === 'gemini-3.8-flash' || m.includes('3.8-flash')) return 'gemini-3.8-flash';
  if (m === 'gemini-2.5-flash-lite' || m.includes('flash-lite')) return 'gemini-2.5-flash-lite';
  return 'gemini-2.5-flash';
}

export function buildModelFallbackChain(preferredModel?: string): string[] {
  const primary = normalizeGeminiModel(preferredModel);
  const chain = [primary];
  for (const fallback of GEMINI_FALLBACK_ORDER) {
    if (!chain.includes(fallback)) chain.push(fallback);
  }
  return chain;
}

export function isTransientGeminiError(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err || '')).toLowerCase();
  const status = (err as any)?.status ?? (err as any)?.statusCode ?? (err as any)?.code;
  if (status === 429 || status === 500 || status === 502 || status === 503 || status === 504) {
    return true;
  }
  return (
    msg.includes('429') ||
    msg.includes('500') ||
    msg.includes('502') ||
    msg.includes('503') ||
    msg.includes('504') ||
    msg.includes('resource_exhausted') ||
    msg.includes('quota') ||
    msg.includes('rate limit') ||
    msg.includes('overloaded') ||
    msg.includes('high demand') ||
    msg.includes('unavailable') ||
    msg.includes('timed out') ||
    msg.includes('timeout') ||
    msg.includes('fetch failed') ||
    msg.includes('econnreset') ||
    msg.includes('etimedout') ||
    msg.includes('enotfound') ||
    msg.includes('econnrefused') ||
    msg.includes('socket')
  );
}

export function formatReadableGeminiError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err || 'Unknown Gemini API error');
  return redactSensitiveData(raw);
}

export function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return promise;
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${Math.round(timeoutMs / 1000)}s.`));
    }, timeoutMs);
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

export async function retryGeminiOperation<T>(
  op: (model: string, attemptIndex: number) => Promise<T>,
  opts: {
    preferredModel?: string;
    timeoutMs?: number;
    maxRetriesPerModel?: number;
    baseBackoffMs?: number;
    label?: string;
    sleep?: (ms: number) => Promise<void>;
  } = {},
): Promise<T> {
  const models = buildModelFallbackChain(opts.preferredModel);
  const timeoutMs = opts.timeoutMs ?? 45_000;
  const maxRetries = opts.maxRetriesPerModel ?? 2;
  const baseBackoffMs = opts.baseBackoffMs ?? 900;
  const label = opts.label || 'Gemini API request';
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

  let lastError: unknown;

  for (let mIdx = 0; mIdx < models.length; mIdx++) {
    const model = models[mIdx];
    for (let attempt = 0; attempt < maxRetries; attempt++) {
      try {
        return await withTimeout(op(model, attempt), timeoutMs, label);
      } catch (err) {
        lastError = err;
        if (!isTransientGeminiError(err)) {
          throw new Error(formatReadableGeminiError(err));
        }
        if (attempt < maxRetries - 1) {
          const waitMs = baseBackoffMs * Math.pow(2, attempt);
          await sleep(waitMs);
          continue;
        }
        if (mIdx < models.length - 1) {
          await sleep(baseBackoffMs);
          break;
        }
      }
    }
  }

  throw new Error(formatReadableGeminiError(lastError));
}
