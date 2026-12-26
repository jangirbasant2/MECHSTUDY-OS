import type { AiToolCall } from '../../../shared/types';

export const OPENROUTER_API_BASE = 'https://openrouter.ai/api/v1';
export const DEFAULT_OPENROUTER_MODEL = 'openrouter/free';

export interface OpenRouterCuratedModel {
  id: string;
  name: string;
  description: string;
}

export const OPENROUTER_CURATED_MODELS: OpenRouterCuratedModel[] = [
  { id: 'openrouter/free', name: 'OpenRouter Free Auto-Router (Recommended)', description: 'Auto-picks healthy free tool-capable models (0 credits needed)' },
  { id: 'google/gemma-4-31b-it:free', name: 'Google Gemma 4 31B (Free)', description: 'Free 262K context model with function calling' },
  { id: 'nvidia/nemotron-3.5-lightning:free', name: 'NVIDIA Nemotron 3.5 Lightning (Free)', description: 'Fast 1M context reasoning + tool calls' },
  { id: 'google/gemini-2.5-flash-lite', name: 'Google Gemini 2.5 Flash Lite', description: 'Fast multimodal JSON & tutoring (Paid balance)' },
  { id: 'anthropic/claude-sonnet-4.6', name: 'Claude Sonnet 4.6', description: 'Top engineering derivations & tool calling' },
  { id: 'openai/gpt-4o-mini', name: 'GPT-4o Mini', description: 'Reliable low-latency tutoring & equations' },
  { id: 'deepseek/deepseek-r1-0528', name: 'DeepSeek R1 0528', description: 'Deep mathematical derivations & analysis' },
];

export function normalizeOpenRouterModel(model?: string | null): string {
  const clean = String(model || '').trim();
  if (!clean) return DEFAULT_OPENROUTER_MODEL;
  const lower = clean.toLowerCase();
  // Map retired OpenRouter model slugs to active defaults
  if (lower === 'google/gemini-2.5-flash' || lower === 'anthropic/claude-3.5-sonnet' || lower === 'deepseek/deepseek-r1') {
    return lower === 'deepseek/deepseek-r1' ? 'deepseek/deepseek-r1-0528' : DEFAULT_OPENROUTER_MODEL;
  }
  if (!clean.includes('/')) {
    if (lower.startsWith('gemini-')) {
      return lower.includes('flash-lite')
        ? 'google/gemini-2.5-flash-lite'
        : DEFAULT_OPENROUTER_MODEL;
    }
    return DEFAULT_OPENROUTER_MODEL;
  }
  return clean;
}

export function buildOpenRouterHeaders(apiKey: string): Record<string, string> {
  return {
    Authorization: `Bearer ${String(apiKey || '').trim()}`,
    'Content-Type': 'application/json',
    'X-Title': 'MECHSTUDY OS',
    'HTTP-Referer': 'https://mechstudy.local',
  };
}

export function redactOpenRouterSecrets(text: string): string {
  return String(text || '')
    .replace(/sk-or-(?:v\d+-)?[A-Za-z0-9_-]{12,}/gi, 'sk-or-[REDACTED_KEY]')
    .replace(/AIzaSy[A-Za-z0-9_-]{33}/g, 'AIzaSy[REDACTED_KEY]')
    .replace(/(bearer\s+)[A-Za-z0-9._-]{16,}/gi, '$1[REDACTED_TOKEN]');
}

export function formatReadableOpenRouterError(err: unknown): string {
  const base = err instanceof Error ? err.message : String(err || 'Unknown OpenRouter API error');
  const cause = err && typeof err === 'object' ? (err as any).cause : null;
  const causeParts: string[] = [];
  if (cause && typeof cause === 'object') {
    if (cause.code) causeParts.push(String(cause.code));
    if (cause.message && String(cause.message) !== base) causeParts.push(String(cause.message));
  }
  const combined = causeParts.length > 0 ? `${base} (${causeParts.join(': ')})` : base;
  return redactOpenRouterSecrets(combined);
}

export function isOpenRouterDailyLimitError(err: unknown, httpStatus?: number): boolean {
  const status = httpStatus ?? (err as any)?.status ?? (err as any)?.statusCode;
  const msg = (err instanceof Error ? err.message : String(err || '')).toLowerCase();
  return (
    (status === 429 || status === 402 || msg.includes('429') || msg.includes('402')) &&
    (msg.includes('free-models-per-day') ||
      msg.includes('add 10 credits') ||
      msg.includes('daily limit') ||
      msg.includes('insufficient credits') ||
      /"x-ratelimit-remaining"\s*:\s*"?0"?/i.test(msg))
  );
}

export function isTransientOpenRouterError(err: unknown, httpStatus?: number): boolean {
  if (isOpenRouterDailyLimitError(err, httpStatus)) {
    return false;
  }
  const status = httpStatus ?? (err as any)?.status ?? (err as any)?.statusCode;
  if (status === 429 || status === 500 || status === 502 || status === 503 || status === 504) {
    return true;
  }
  const msg = (err instanceof Error ? err.message : String(err || '')).toLowerCase();
  return (
    msg.includes('429') ||
    msg.includes('502') ||
    msg.includes('503') ||
    msg.includes('504') ||
    msg.includes('rate limit') ||
    msg.includes('overloaded') ||
    msg.includes('timed out') ||
    msg.includes('timeout') ||
    msg.includes('aborted') ||
    msg.includes('fetch failed') ||
    msg.includes('econnreset') ||
    msg.includes('etimedout') ||
    msg.includes('enotfound') ||
    msg.includes('socket')
  );
}

export interface OpenRouterInputMessage {
  role: 'user' | 'assistant' | 'system';
  content: string;
  images?: string[];
}

export interface OpenRouterToolDef {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export function buildOpenRouterRequestBody(opts: {
  model: string;
  systemPrompt?: string;
  messages: OpenRouterInputMessage[];
  tools?: OpenRouterToolDef[];
  temperature?: number;
  maxTokens?: number;
  stream?: boolean;
  jsonMode?: boolean;
}): Record<string, unknown> {
  const wireMessages: Array<Record<string, unknown>> = [];

  if (opts.systemPrompt && !opts.messages.some(m => m.role === 'system')) {
    wireMessages.push({ role: 'system', content: opts.systemPrompt });
  }

  for (const m of opts.messages) {
    if (m.role === 'user' && Array.isArray(m.images) && m.images.length > 0) {
      const contentParts: Array<Record<string, unknown>> = [];
      if (m.content) {
        contentParts.push({ type: 'text', text: m.content });
      }
      for (const img of m.images.slice(0, 4)) {
        const clean = String(img || '').trim();
        if (!clean) continue;
        const url = /^data:image\//i.test(clean) ? clean : `data:image/png;base64,${clean}`;
        contentParts.push({ type: 'image_url', image_url: { url } });
      }
      wireMessages.push({ role: 'user', content: contentParts });
    } else {
      wireMessages.push({ role: m.role, content: m.content });
    }
  }

  const body: Record<string, unknown> = {
    model: normalizeOpenRouterModel(opts.model),
    messages: wireMessages,
    temperature: typeof opts.temperature === 'number' ? Math.max(0, Math.min(2, opts.temperature)) : 0.4,
    max_tokens: typeof opts.maxTokens === 'number' ? Math.max(64, Math.min(16384, opts.maxTokens)) : 4096,
    stream: Boolean(opts.stream),
  };

  if (Array.isArray(opts.tools) && opts.tools.length > 0) {
    body.tools = opts.tools;
    body.tool_choice = 'auto';
  }

  if (opts.jsonMode && !opts.stream) {
    body.response_format = { type: 'json_object' };
  }

  return body;
}

export interface StreamingToolAccumulatorItem {
  id: string;
  name: string;
  argumentsText: string;
}

export function mergeStreamingToolCalls(
  acc: Map<number, StreamingToolAccumulatorItem>,
  deltas: Array<{ index?: number; id?: string; function?: { name?: string; arguments?: string } }> | undefined,
): void {
  if (!Array.isArray(deltas)) return;
  for (let i = 0; i < deltas.length; i++) {
    const d = deltas[i];
    const idx = typeof d.index === 'number' ? d.index : i;
    const prev = acc.get(idx) ?? {
      id: d.id || `or_call_${Date.now()}_${idx}`,
      name: '',
      argumentsText: '',
    };
    if (d.id) prev.id = d.id;
    if (d.function?.name) prev.name += d.function.name;
    if (d.function?.arguments) prev.argumentsText += d.function.arguments;
    acc.set(idx, prev);
  }
}

export function finalizeAccumulatedToolCalls(acc: Map<number, StreamingToolAccumulatorItem>): AiToolCall[] {
  const result: AiToolCall[] = [];
  for (const [, item] of Array.from(acc.entries()).sort((a, b) => a[0] - b[0])) {
    if (!item.name) continue;
    let parsedArgs: Record<string, unknown> = {};
    if (item.argumentsText.trim()) {
      try {
        const parsed = JSON.parse(item.argumentsText);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          parsedArgs = parsed as Record<string, unknown>;
        }
      } catch {
        parsedArgs = {};
      }
    }
    result.push({
      id: item.id,
      name: item.name,
      arguments: parsedArgs,
    });
  }
  return result;
}
