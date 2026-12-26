import { Modality, type LiveServerMessage, type Session } from '@google/genai';
import { getEffectiveApiKey, getGeminiClient } from './gemini';
import { formatReadableGeminiError } from './geminiHelpers';
import { sanitizePencilCommands } from '../../../shared/whiteboardCommands';
import type { SparkVoiceEvent } from '../../../shared/types';

export const SPARK_LIVE_MODEL_CANDIDATES = [
  'gemini-2.5-flash-native-audio-preview-12-2025',
  'gemini-live-2.5-flash-preview',
  'gemini-2.0-flash-live-001',
] as const;

export const SPARK_VOICE_NAME = 'Leda';

type SparkEventEmitter = (ev: SparkVoiceEvent) => void;

interface ActiveSparkSession {
  session: Session;
  model: string;
  mode: 'narrate' | 'doubt';
  subjectName: string;
  topicTitle: string;
  stepTitle: string;
  stepNarration: string;
  setupDone: boolean;
}

let activeSpark: ActiveSparkSession | null = null;
let currentEmitter: SparkEventEmitter = () => {};
let connectPromise: Promise<void> | null = null;

function emitEvent(ev: SparkVoiceEvent): void {
  try {
    currentEmitter(ev);
  } catch {
    // non-fatal
  }
}

export function setSparkVoiceEmitter(emitter: SparkEventEmitter): void {
  currentEmitter = emitter;
}

export function isSparkVoiceConnected(): boolean {
  return Boolean(activeSpark?.session);
}

export async function stopSparkVoiceSession(): Promise<boolean> {
  const curr = activeSpark;
  activeSpark = null;
  if (curr?.session) {
    try {
      curr.session.close();
    } catch {
      // ignore close errors
    }
  }
  emitEvent({ type: 'status', status: 'disconnected' });
  return true;
}

function buildSparkSystemInstruction(ctx: {
  mode: 'narrate' | 'doubt';
  subjectName: string;
  unitNumber?: number | null;
  topicTitle: string;
  stepTitle?: string;
  stepNarration?: string;
}): string {
  const base = `You are Leda, an authoritative yet warm Mechanical Engineering GATE professor teaching inside MECHSTUDY OS.
Speak clearly and naturally. NEVER read dollar signs or raw LaTeX backslashes aloud (say "sigma equals M y over I", "d Q minus d W equals d U").
Stay strictly grounded in Subject "${ctx.subjectName}"${ctx.unitNumber ? ` (Unit ${ctx.unitNumber})` : ''} and Topic "${ctx.topicTitle}".`;

  if (ctx.mode === 'doubt') {
    return `${base}

MODE: LIVE HANDS-FREE VOICE DOUBT TUTOR
The student paused the chalkboard at "${ctx.stepTitle || 'Current Concept'}".
Context just drawn on screen: ${ctx.stepNarration || ctx.topicTitle}.
Rules:
1. Answer the student's spoken doubt in 2-4 crystal-clear spoken sentences with physical intuition and exact SI accuracy.
2. Call \`emit_doubt_pencil_commands\` whenever a visual circle, arrow, equation, or note helps clarify the question (X: 740..1240, Y: 390..690).
3. If the student says "got it", "continue", "understood", or "resume", call \`signal_resume_lesson\`.`;
  }

  return `${base}

MODE: BEAT-SYNCED CHALKBOARD NARRATOR
Read ONLY the exact single beat narration text sent to you verbatim at a smooth classroom professor pace, without greetings or extra commentary.`;
}

async function handleLiveServerMessage(msg: LiveServerMessage): Promise<void> {
  if (msg.setupComplete) {
    if (activeSpark) activeSpark.setupDone = true;
    emitEvent({ type: 'status', status: activeSpark?.mode === 'doubt' ? 'listening' : 'ready' });
  }

  const sc = msg.serverContent;
  if (sc) {
    if (sc.interrupted) {
      emitEvent({ type: 'interrupted', status: activeSpark?.mode === 'doubt' ? 'listening' : 'ready' });
    }

    if (sc.inputTranscription?.text) {
      emitEvent({ type: 'inputTranscript', text: String(sc.inputTranscription.text) });
    }
    if (sc.outputTranscription?.text) {
      emitEvent({ type: 'outputTranscript', text: String(sc.outputTranscription.text) });
    }

    if (Array.isArray(sc.modelTurn?.parts)) {
      for (const part of sc.modelTurn.parts) {
        const inline = (part as any)?.inlineData;
        if (inline?.data && (!inline.mimeType || String(inline.mimeType).startsWith('audio/pcm'))) {
          emitEvent({
            type: 'audio',
            pcmBase64: String(inline.data),
            sampleRate: 24000,
            status: 'speaking',
          });
        }
      }
    }

    if (sc.turnComplete || sc.generationComplete) {
      emitEvent({
        type: 'turnComplete',
        status: activeSpark?.mode === 'doubt' ? 'listening' : 'ready',
      });
    }
  }

  if (msg.toolCall && Array.isArray(msg.toolCall.functionCalls) && activeSpark?.session) {
    const responses: Array<{ id?: string; name?: string; response: Record<string, unknown> }> = [];
    for (const fc of msg.toolCall.functionCalls) {
      if (fc.name === 'emit_doubt_pencil_commands') {
        const args = (fc.args || {}) as Record<string, unknown>;
        const cmds = sanitizePencilCommands(args.commands);
        if (cmds.length > 0) {
          emitEvent({ type: 'doubtCommands', commands: cmds });
        }
        responses.push({
          id: fc.id,
          name: fc.name,
          response: { ok: true, drawnCommands: cmds.length },
        });
      } else if (fc.name === 'signal_resume_lesson') {
        emitEvent({ type: 'doubtCommands', commands: [], resumeSuggested: true });
        responses.push({
          id: fc.id,
          name: fc.name,
          response: { ok: true, resuming: true },
        });
      }
    }
    if (responses.length > 0) {
      try {
        activeSpark.session.sendToolResponse({ functionResponses: responses });
      } catch {
        // non-fatal
      }
    }
  }
}

function buildLiveTools(): any[] {
  return [
    {
      functionDeclarations: [
        {
          name: 'emit_doubt_pencil_commands',
          description:
            'Draw clarifying pencil strokes, circles, arrows, text, or equations on the right-lower corner doubt overlay (X: 740..1240, Y: 390..690).',
          parametersJsonSchema: {
            type: 'object',
            properties: {
              commands: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    op: {
                      type: 'string',
                      enum: ['draw_rect', 'draw_line', 'draw_arrow', 'draw_circle', 'draw_path', 'write_text', 'write_equation', 'highlight'],
                    },
                    x: { type: 'number' },
                    y: { type: 'number' },
                    w: { type: 'number' },
                    h: { type: 'number' },
                    x1: { type: 'number' },
                    y1: { type: 'number' },
                    x2: { type: 'number' },
                    y2: { type: 'number' },
                    cx: { type: 'number' },
                    cy: { type: 'number' },
                    r: { type: 'number' },
                    text: { type: 'string' },
                    latex: { type: 'string' },
                    label: { type: 'string' },
                    style: { type: 'string', enum: ['underline', 'circle', 'box'] },
                    color: { type: 'string' },
                  },
                  required: ['op'],
                },
              },
            },
            required: ['commands'],
          },
        },
        {
          name: 'signal_resume_lesson',
          description: 'Resume the paused whiteboard unit lesson when the student says got it / continue.',
          parametersJsonSchema: {
            type: 'object',
            properties: { ready: { type: 'boolean' } },
          },
        },
      ],
    },
  ];
}

export async function connectSparkVoiceSession(opts: {
  mode: 'narrate' | 'doubt';
  subjectName: string;
  unitNumber?: number | null;
  topicTitle: string;
  stepTitle?: string;
  stepNarration?: string;
}): Promise<{ ok: boolean; model: string; voice: string }> {
  if (connectPromise) {
    await connectPromise.catch(() => {});
  }

  const apiKey = getEffectiveApiKey();
  if (!apiKey) {
    const errMsg = 'Google AI Studio (Gemini) API Key missing — add your Gemini key in Settings -> Reader & AI for Leda Live Voice.';
    emitEvent({ type: 'error', status: 'error', error: errMsg });
    throw new Error(errMsg);
  }

  await stopSparkVoiceSession();
  emitEvent({ type: 'status', status: 'connecting' });

  const ai = getGeminiClient(apiKey);
  const sysInst = buildSparkSystemInstruction(opts);

  const attemptConnect = async (model: string): Promise<Session> => {
    let setupResolved = false;
    let resolveSetup!: () => void;
    let rejectSetup!: (err: Error) => void;
    const setupWait = new Promise<void>((res, rej) => {
      resolveSetup = res;
      rejectSetup = rej;
    });

    const session = await ai.live.connect({
      model,
      config: {
        responseModalities: [Modality.AUDIO],
        speechConfig: {
          voiceConfig: {
            prebuiltVoiceConfig: {
              voiceName: SPARK_VOICE_NAME,
            },
          },
        },
        systemInstruction: sysInst,
        inputAudioTranscription: {},
        outputAudioTranscription: {},
        ...(opts.mode === 'doubt' ? { tools: buildLiveTools() } : {}),
      },
      callbacks: {
        onopen: () => {
          emitEvent({ type: 'status', status: opts.mode === 'doubt' ? 'listening' : 'ready' });
          if (!setupResolved) {
            setupResolved = true;
            resolveSetup();
          }
        },
        onmessage: (msg) => {
          if (msg.setupComplete && !setupResolved) {
            setupResolved = true;
            resolveSetup();
          }
          void handleLiveServerMessage(msg);
        },
        onerror: (ev) => {
          const msg = formatReadableGeminiError((ev as any)?.error || (ev as any)?.message || 'Live voice WebSocket error');
          emitEvent({ type: 'error', status: 'error', error: msg });
          if (!setupResolved) {
            setupResolved = true;
            rejectSetup(new Error(msg));
          }
        },
        onclose: (e) => {
          const reason = (e as any)?.reason ? `: ${(e as any).reason}` : '';
          if (!setupResolved) {
            setupResolved = true;
            rejectSetup(new Error(`Gemini Live closed before ready${reason}`));
          }
          if (activeSpark?.model === model) {
            activeSpark = null;
            emitEvent({ type: 'status', status: 'disconnected' });
          }
        },
      },
    });

    const timeoutHandle = setTimeout(() => {
      if (!setupResolved) {
        setupResolved = true;
        resolveSetup();
      }
    }, 3500);

    try {
      await setupWait;
    } finally {
      clearTimeout(timeoutHandle);
    }

    return session;
  };

  const runConnect = async () => {
    let lastError: unknown = null;
    for (const model of SPARK_LIVE_MODEL_CANDIDATES) {
      for (let retry = 0; retry < 2; retry++) {
        try {
          const session = await attemptConnect(model);
          activeSpark = {
            session,
            model,
            mode: opts.mode,
            subjectName: opts.subjectName,
            topicTitle: opts.topicTitle,
            stepTitle: opts.stepTitle || '',
            stepNarration: opts.stepNarration || '',
            setupDone: true,
          };
          emitEvent({ type: 'status', status: opts.mode === 'doubt' ? 'listening' : 'ready' });
          return { ok: true, model, voice: SPARK_VOICE_NAME };
        } catch (err) {
          lastError = err;
          const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
          if (msg.includes('api_key') || msg.includes('401') || msg.includes('403') || msg.includes('permission')) {
            const readable = formatReadableGeminiError(err);
            emitEvent({ type: 'error', status: 'error', error: readable });
            throw new Error(readable);
          }
          if (msg.includes('enotfound') || msg.includes('etimedout') || msg.includes('network')) {
            await new Promise(r => setTimeout(r, 800));
            continue;
          }
          break;
        }
      }
    }
    const readable = `Could not connect Gemini Live API (Leda): ${formatReadableGeminiError(lastError)}`;
    emitEvent({ type: 'error', status: 'error', error: readable });
    throw new Error(readable);
  };

  let res!: { ok: boolean; model: string; voice: string };
  const p = runConnect();
  connectPromise = p.then(() => undefined, () => undefined);
  try {
    res = await p;
    return res;
  } finally {
    connectPromise = null;
  }
}

export async function narrateWithSparkVoice(opts: {
  text: string;
  subjectName: string;
  unitNumber?: number | null;
  topicTitle: string;
  stepTitle?: string;
}): Promise<{ ok: boolean }> {
  const cleanText = String(opts.text || '').trim();
  if (!cleanText) return { ok: true };

  if (!activeSpark || activeSpark.mode !== 'narrate') {
    await connectSparkVoiceSession({
      mode: 'narrate',
      subjectName: opts.subjectName,
      unitNumber: opts.unitNumber,
      topicTitle: opts.topicTitle,
      stepTitle: opts.stepTitle,
    });
  }

  if (!activeSpark?.session) {
    throw new Error('Spark Live Voice session could not be established.');
  }

  try {
    activeSpark.session.sendClientContent({
      turns: [
        {
          role: 'user',
          parts: [
            {
              text: `Read ONLY this single teaching beat clearly in the Leda voice right now without adding extra greetings:\n\n${cleanText}`,
            },
          ],
        },
      ],
      turnComplete: true,
    });
  } catch (err) {
    // Reconnect once if existing WebSocket went stale
    await connectSparkVoiceSession({
      mode: 'narrate',
      subjectName: opts.subjectName,
      unitNumber: opts.unitNumber,
      topicTitle: opts.topicTitle,
      stepTitle: opts.stepTitle,
    });
    activeSpark?.session?.sendClientContent({
      turns: [{ role: 'user', parts: [{ text: `Read ONLY this single teaching beat clearly right now:\n\n${cleanText}` }] }],
      turnComplete: true,
    });
  }

  return { ok: true };
}

export function pushSparkMicAudioChunk(pcm16Base64: string): boolean {
  if (!activeSpark?.session || !pcm16Base64) return false;
  try {
    activeSpark.session.sendRealtimeInput({
      audio: {
        data: pcm16Base64,
        mimeType: 'audio/pcm;rate=16000',
      },
    });
    return true;
  } catch {
    return false;
  }
}

export function endSparkMicAudioTurn(): boolean {
  if (!activeSpark?.session) return false;
  try {
    activeSpark.session.sendRealtimeInput({ audioStreamEnd: true });
    return true;
  } catch {
    return false;
  }
}
