import dns from 'node:dns';
import { getAiSettings } from './settings';
import {
  buildOpenRouterHeaders,
  buildOpenRouterRequestBody,
  DEFAULT_OPENROUTER_MODEL,
  finalizeAccumulatedToolCalls,
  formatReadableOpenRouterError,
  isOpenRouterDailyLimitError,
  isTransientOpenRouterError,
  mergeStreamingToolCalls,
  normalizeOpenRouterModel,
  OPENROUTER_API_BASE,
  OPENROUTER_CURATED_MODELS,
  type OpenRouterInputMessage,
  type StreamingToolAccumulatorItem,
} from './openrouterHelpers';
import type { ToolDefinition } from './toolRegistry';
import type { AiToolCall } from '../../../shared/types';

try {
  dns.setDefaultResultOrder('ipv4first');
} catch {
  // non-fatal
}

export interface ChatStreamOpenRouterOptions {
  apiKey?: string;
  model?: string;
  systemPrompt?: string;
  messages: OpenRouterInputMessage[];
  tools?: ToolDefinition[];
  temperature?: number;
  maxTokens?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  onChunk: (chunk: { delta: string; toolCalls?: AiToolCall[] }) => void;
}

export interface ChatStreamOpenRouterResult {
  content: string;
  toolCalls?: AiToolCall[];
}

export function getEffectiveOpenRouterKey(explicitKey?: string): string {
  if (explicitKey && explicitKey.trim()) return explicitKey.trim();
  const fromSettings = getAiSettings().openrouterApiKey;
  if (fromSettings && fromSettings.trim()) return fromSettings.trim();
  return (process.env.OPENROUTER_API_KEY || '').trim();
}

export function getEffectiveOpenRouterModel(explicitModel?: string): string {
  return normalizeOpenRouterModel(explicitModel || getAiSettings().openrouterModel || DEFAULT_OPENROUTER_MODEL);
}

async function withRequestTimeout<T>(
  timeoutMs: number,
  externalSignal: AbortSignal | undefined,
  fn: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  const onExternalAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) {
      clearTimeout(timer);
      controller.abort();
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  try {
    return await fn(controller.signal);
  } catch (err) {
    if (timedOut) {
      throw new Error(`OpenRouter request timed out after ${Math.round(timeoutMs / 1000)}s.`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
    if (externalSignal) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
  }
}

export async function testOpenRouterApiKey(
  apiKey: string,
  model?: string,
): Promise<{ ok: boolean; model?: string; error?: string }> {
  const cleanKey = String(apiKey || '').trim();
  if (!cleanKey) {
    return { ok: false, error: 'OpenRouter API Key is empty.' };
  }

  const targetModel = normalizeOpenRouterModel(model || getAiSettings().openrouterModel);
  try {
    // 1. Validate credentials against OpenRouter auth/key endpoint
    const authStatus = await withRequestTimeout(15_000, undefined, async signal => {
      const authRes = await fetch(`${OPENROUTER_API_BASE}/auth/key`, {
        method: 'GET',
        headers: buildOpenRouterHeaders(cleanKey),
        signal,
      });
      await authRes.text().catch(() => '');
      return authRes.status;
    });

    if (authStatus === 401 || authStatus === 403) {
      return { ok: false, error: 'OpenRouter rejected this API key (401/403). Check your key on openrouter.ai/keys.' };
    }

    // Also run a lightweight completion against the chosen model (falling back once to openrouter/free on 404/429 if free-tier key)
    let activeModel = targetModel;
    const compBody = (m: string) => JSON.stringify({
      model: m,
      messages: [{ role: 'user', content: 'Reply with OK.' }],
      max_tokens: 256,
      temperature: 0.1,
    });
    const probeCompletion = async (m: string) =>
      withRequestTimeout(25_000, undefined, async signal => {
        const res = await fetch(`${OPENROUTER_API_BASE}/chat/completions`, {
          method: 'POST',
          headers: buildOpenRouterHeaders(cleanKey),
          body: compBody(m),
          signal,
        });
        const txt = await res.text().catch(() => '');
        return { ok: res.ok, status: res.status, text: txt };
      });

    let compRes = await probeCompletion(activeModel);
    if (!compRes.ok && (compRes.status === 404 || compRes.status === 429 || compRes.status === 402) && activeModel !== DEFAULT_OPENROUTER_MODEL) {
      activeModel = DEFAULT_OPENROUTER_MODEL;
      compRes = await probeCompletion(activeModel);
    }

    if (!compRes.ok) {
      return {
        ok: false,
        error: formatReadableOpenRouterError(`HTTP ${compRes.status}: ${compRes.text.slice(0, 220)}`),
      };
    }

    return { ok: true, model: activeModel };
  } catch (err) {
    return {
      ok: false,
      error: formatReadableOpenRouterError(err),
    };
  }
}

export async function listOpenRouterModels(
  apiKey?: string,
): Promise<Array<{ id: string; name: string; description?: string }>> {
  const baseList = OPENROUTER_CURATED_MODELS.map(m => ({ ...m }));
  const key = getEffectiveOpenRouterKey(apiKey);
  if (!key) return baseList;

  try {
    const json = await withRequestTimeout(12_000, undefined, async signal => {
      const res = await fetch(`${OPENROUTER_API_BASE}/models`, {
        method: 'GET',
        headers: buildOpenRouterHeaders(key),
        signal,
      });
      if (!res.ok) return null;
      return (await res.json()) as { data?: Array<{ id?: string; name?: string; description?: string }> };
    });
    if (!json || !Array.isArray(json?.data)) return baseList;
    const seen = new Set(baseList.map(b => b.id));
    for (const m of json.data.slice(0, 60)) {
      if (!m?.id || seen.has(m.id)) continue;
      seen.add(m.id);
      baseList.push({
        id: m.id,
        name: m.name || m.id,
        description: (m.description || '').slice(0, 90),
      });
    }
  } catch {
    // non-fatal, keep curated list
  }
  return baseList;
}

/**
 * Stream chat completions + OpenAI-format tool calls from OpenRouter (`v1/chat/completions`).
 */
export async function chatStreamOpenRouter(
  options: ChatStreamOpenRouterOptions,
): Promise<ChatStreamOpenRouterResult> {
  const apiKey = getEffectiveOpenRouterKey(options.apiKey);
  if (!apiKey) {
    throw new Error(
      'OpenRouter API Key is not configured. Open Settings -> Reader & AI (or Topbar -> AI Setup) and enter your openrouter.ai key.',
    );
  }

  let activeModel = getEffectiveOpenRouterModel(options.model);
  const timeoutMs = options.timeoutMs ?? 45_000;
  const maxRetries = 2;
  let didFallbackModel = false;
  let lastError: unknown = null;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const body = buildOpenRouterRequestBody({
        model: activeModel,
        systemPrompt: options.systemPrompt,
        messages: options.messages,
        tools: options.tools as any,
        temperature: options.temperature,
        maxTokens: options.maxTokens,
        stream: true,
      });

      const streamOutcome = await withRequestTimeout(timeoutMs, options.signal, async signal => {
        const res = await fetch(`${OPENROUTER_API_BASE}/chat/completions`, {
          method: 'POST',
          headers: buildOpenRouterHeaders(apiKey),
          body: JSON.stringify(body),
          signal,
        });

        if (!res.ok) {
          const errBody = await res.text().catch(() => '');
          return { kind: 'http_error' as const, status: res.status, errBody };
        }

        const contentType = String(res.headers.get('content-type') || '').toLowerCase();
        if (!res.body || !contentType.includes('text/event-stream')) {
          // Handle non-SSE JSON fallback gracefully
          const json = (await res.json()) as any;
          const msg = json?.choices?.[0]?.message;
          const text = String(msg?.content || '');
          if (text) options.onChunk({ delta: text });
          const rawCalls = Array.isArray(msg?.tool_calls) ? msg.tool_calls : [];
          const toolCalls: AiToolCall[] = rawCalls.map((c: any, idx: number) => {
            let args: Record<string, unknown> = {};
            try {
              args = typeof c?.function?.arguments === 'string'
                ? JSON.parse(c.function.arguments)
                : (c?.function?.arguments || {});
            } catch {
              args = {};
            }
            return {
              id: c?.id || `or_call_${Date.now()}_${idx}`,
              name: String(c?.function?.name || ''),
              arguments: args,
            };
          }).filter((c: AiToolCall) => Boolean(c.name));
          if (toolCalls.length > 0) {
            options.onChunk({ delta: '', toolCalls });
          }
          return { kind: 'ok' as const, result: { content: text, toolCalls: toolCalls.length > 0 ? toolCalls : undefined } };
        }

        // SSE Stream parser
        const reader = res.body.getReader();
        const decoder = new TextDecoder('utf-8');
        let buffer = '';
        let fullContent = '';
        const toolAcc = new Map<number, StreamingToolAccumulatorItem>();

        while (true) {
          if (options.signal?.aborted) {
            throw new Error('Generation aborted');
          }
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });

          let newlineIdx: number;
          while ((newlineIdx = buffer.indexOf('\n')) !== -1) {
            const rawLine = buffer.slice(0, newlineIdx).trim();
            buffer = buffer.slice(newlineIdx + 1);
            if (!rawLine || rawLine.startsWith(':')) continue;
            if (!rawLine.startsWith('data:')) continue;
            const payloadStr = rawLine.slice(5).trim();
            if (payloadStr === '[DONE]') continue;

            try {
              const parsed = JSON.parse(payloadStr);
              if (parsed?.error?.message) {
                throw new Error(String(parsed.error.message));
              }
              const choice = parsed?.choices?.[0];
              const delta = choice?.delta;
              if (delta?.content) {
                const txt = String(delta.content);
                fullContent += txt;
                options.onChunk({ delta: txt });
              }
              if (Array.isArray(delta?.tool_calls)) {
                mergeStreamingToolCalls(toolAcc, delta.tool_calls);
              }
            } catch (innerErr) {
              if (innerErr instanceof Error && !innerErr.message.includes('JSON')) {
                throw innerErr;
              }
            }
          }
        }

        const finalCalls = finalizeAccumulatedToolCalls(toolAcc);
        if (finalCalls.length > 0) {
          options.onChunk({ delta: '', toolCalls: finalCalls });
        }
        return {
          kind: 'ok' as const,
          result: {
            content: fullContent,
            toolCalls: finalCalls.length > 0 ? finalCalls : undefined,
          },
        };
      });

      if (streamOutcome.kind === 'http_error') {
        const err = new Error(`OpenRouter HTTP ${streamOutcome.status}: ${streamOutcome.errBody.slice(0, 320)}`);
        lastError = err;
        if (
          !didFallbackModel &&
          !isOpenRouterDailyLimitError(err, streamOutcome.status) &&
          (streamOutcome.status === 404 || streamOutcome.status === 402 || streamOutcome.status === 429) &&
          activeModel !== DEFAULT_OPENROUTER_MODEL
        ) {
          didFallbackModel = true;
          activeModel = DEFAULT_OPENROUTER_MODEL;
          attempt -= 1;
          continue;
        }
        if (isTransientOpenRouterError(err, streamOutcome.status) && attempt < maxRetries) {
          await new Promise(r => setTimeout(r, 900 * Math.pow(2, attempt)));
          continue;
        }
        throw err;
      }

      return streamOutcome.result;
    } catch (err) {
      if (options.signal?.aborted) {
        throw new Error('Generation aborted');
      }
      lastError = err;
      if (isTransientOpenRouterError(err) && attempt < maxRetries) {
        await new Promise(r => setTimeout(r, 900 * Math.pow(2, attempt)));
        continue;
      }
      throw new Error(formatReadableOpenRouterError(err));
    }
  }

  throw new Error(formatReadableOpenRouterError(lastError));
}

/**
 * Execute a non-streaming structured JSON or text completion against OpenRouter
 * with automatic 45s timeout and exponential backoff retries.
 */
export async function generateOpenRouterCompletion(opts: {
  apiKey?: string;
  model?: string;
  systemPrompt?: string;
  messages: OpenRouterInputMessage[];
  temperature?: number;
  maxTokens?: number;
  timeoutMs?: number;
  maxRetries?: number;
  jsonMode?: boolean;
}): Promise<string> {
  const apiKey = getEffectiveOpenRouterKey(opts.apiKey);
  if (!apiKey) {
    throw new Error(
      'OpenRouter API Key is not configured. Open Settings -> Reader & AI and enter your openrouter.ai API key.',
    );
  }

  let activeModel = getEffectiveOpenRouterModel(opts.model);
  const timeoutMs = opts.timeoutMs ?? 45_000;
  const maxRetries = opts.maxRetries ?? 2;
  let tryJsonFormat = opts.jsonMode !== false;
  let didFallbackModel = false;
  let didDisableJsonFormat = false;
  let lastError: unknown = null;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const body = buildOpenRouterRequestBody({
        model: activeModel,
        systemPrompt: opts.systemPrompt,
        messages: opts.messages,
        temperature: opts.temperature ?? 0.2,
        maxTokens: Math.max(2048, opts.maxTokens ?? 4096),
        stream: false,
        jsonMode: tryJsonFormat,
      });

      const compOutcome = await withRequestTimeout(timeoutMs, undefined, async signal => {
        const res = await fetch(`${OPENROUTER_API_BASE}/chat/completions`, {
          method: 'POST',
          headers: buildOpenRouterHeaders(apiKey),
          body: JSON.stringify(body),
          signal,
        });

        if (!res.ok) {
          const errBody = await res.text().catch(() => '');
          return { kind: 'http_error' as const, status: res.status, errBody };
        }

        const json = (await res.json()) as any;
        return { kind: 'ok' as const, json };
      });

      if (compOutcome.kind === 'http_error') {
        const { status, errBody } = compOutcome;
        const err = new Error(`OpenRouter HTTP ${status}: ${errBody.slice(0, 320)}`);
        lastError = err;
        // Auto-fallback to openrouter/free if model slug is retired (404), unpaid (402), or transient 429 (NOT daily hard cap)
        if (
          !didFallbackModel &&
          !isOpenRouterDailyLimitError(err, status) &&
          (status === 404 || status === 402 || status === 429) &&
          activeModel !== DEFAULT_OPENROUTER_MODEL
        ) {
          didFallbackModel = true;
          activeModel = DEFAULT_OPENROUTER_MODEL;
          attempt -= 1;
          continue;
        }
        // Some reasoning models (e.g. deepseek-r1) disallow response_format json_object; retry once without it
        if (!didDisableJsonFormat && status === 400 && tryJsonFormat && /response_format|json_object/i.test(errBody)) {
          didDisableJsonFormat = true;
          tryJsonFormat = false;
          attempt -= 1;
          continue;
        }
        if (isTransientOpenRouterError(err, status) && attempt < maxRetries) {
          await new Promise(r => setTimeout(r, 900 * Math.pow(2, attempt)));
          continue;
        }
        throw err;
      }

      const json = compOutcome.json;
      const msg = json?.choices?.[0]?.message;
      let content = String(msg?.content || '').trim();
      if (!content && msg?.reasoning) {
        // Keep full reasoning text so safeParseGeminiJson can examine all JSON blocks from last to first
        content = String(msg.reasoning).trim();
      }
      if (!content) {
        throw new Error('OpenRouter returned an empty completion.');
      }
      return content;
    } catch (err) {
      lastError = err;
      if (isTransientOpenRouterError(err) && attempt < maxRetries) {
        await new Promise(r => setTimeout(r, 900 * Math.pow(2, attempt)));
        continue;
      }
      throw new Error(formatReadableOpenRouterError(err));
    }
  }

  throw new Error(formatReadableOpenRouterError(lastError));
}
