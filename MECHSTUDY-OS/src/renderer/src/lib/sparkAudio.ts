/**
 * Full-duplex Web Audio PCM engine for Gemini Live API (`Leda` voice):
 * - 16 kHz Int16 PCM microphone capture via AudioWorklet (`./pcm-capture-worklet.js`)
 * - 24 kHz Int16 PCM jitter-free queued speaker playback with instant barge-in cancellation
 */

export function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export function base64ToInt16(base64: string): Int16Array {
  const bin = atob(base64);
  const len = bin.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return new Int16Array(bytes.buffer, 0, Math.floor(bytes.byteLength / 2));
}

export class SparkAudioEngine {
  private playCtx: AudioContext | null = null;
  private capCtx: AudioContext | null = null;
  private micStream: MediaStream | null = null;
  private workletNode: AudioWorkletNode | null = null;
  private activeSources = new Set<AudioBufferSourceNode>();
  private nextStartTime = 0;
  private muted = false;
  private playbackRate = 1;

  public setMuted(muted: boolean): void {
    this.muted = muted;
    if (muted) {
      this.interruptPlayback();
    }
  }

  public setPlaybackRate(rate: number): void {
    this.playbackRate = Math.max(0.75, Math.min(1.5, Number(rate) || 1));
  }

  public getRemainingPlaybackMs(): number {
    if (this.muted || !this.playCtx || this.playCtx.state === 'closed') {
      return 0;
    }
    const diffMs = Math.max(0, (this.nextStartTime - this.playCtx.currentTime) * 1000);
    if (diffMs > 0) return diffMs;
    return this.activeSources.size > 0 ? 80 : 0;
  }

  public async waitForPlaybackDrain(shouldAbort?: () => boolean, maxWaitMs = 25000): Promise<void> {
    const started = Date.now();
    while (!this.muted && !shouldAbort?.() && Date.now() - started < maxWaitMs) {
      const rem = this.getRemainingPlaybackMs();
      if (rem <= 30 && this.activeSources.size === 0) {
        return;
      }
      await new Promise(resolve => setTimeout(resolve, Math.min(80, Math.max(30, rem))));
    }
  }

  private ensurePlayContext(sampleRate = 24000): AudioContext {
    if (!this.playCtx || this.playCtx.state === 'closed') {
      const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
      this.playCtx = new AudioCtx({ sampleRate });
      this.nextStartTime = 0;
    }
    if (this.playCtx.state === 'suspended') {
      void this.playCtx.resume().catch(() => {});
    }
    return this.playCtx;
  }

  public enqueuePcm24Chunk(pcmBase64: string, sampleRate = 24000): void {
    if (this.muted || !pcmBase64) return;
    const ctx = this.ensurePlayContext(sampleRate);
    const int16 = base64ToInt16(pcmBase64);
    if (int16.length === 0) return;

    const float32 = new Float32Array(int16.length);
    for (let i = 0; i < int16.length; i++) {
      float32[i] = int16[i] / 32768;
    }

    const buffer = ctx.createBuffer(1, float32.length, sampleRate);
    buffer.copyToChannel(float32, 0);

    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.playbackRate.value = this.playbackRate;
    source.connect(ctx.destination);

    const now = ctx.currentTime;
    const startAt = Math.max(now + 0.02, this.nextStartTime);
    this.nextStartTime = startAt + buffer.duration / this.playbackRate;

    this.activeSources.add(source);
    source.onended = () => {
      this.activeSources.delete(source);
    };
    source.start(startAt);
  }

  public interruptPlayback(): void {
    for (const src of Array.from(this.activeSources)) {
      try {
        src.stop();
      } catch {
        // ignore stopped sources
      }
      this.activeSources.delete(src);
    }
    if (this.playCtx) {
      this.nextStartTime = this.playCtx.currentTime;
    } else {
      this.nextStartTime = 0;
    }
  }

  public async startMicCapture(onPcmBase64: (b64: string) => void): Promise<void> {
    this.stopMicCapture();
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error('Microphone input is not supported on this device.');
    }

    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });
    this.micStream = stream;

    const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
    const capCtx = new AudioCtx({ sampleRate: 16000 });
    this.capCtx = capCtx;
    if (capCtx.state === 'suspended') {
      await capCtx.resume();
    }

    const source = capCtx.createMediaStreamSource(stream);

    if (capCtx.audioWorklet) {
      try {
        const workletUrl = new URL('./pcm-capture-worklet.js', window.location.href).href;
        await capCtx.audioWorklet.addModule(workletUrl);
        const node = new AudioWorkletNode(capCtx, 'pcm-capture-worklet', {
          processorOptions: { targetSampleRate: 16000 },
        });
        node.port.onmessage = (ev: MessageEvent<ArrayBuffer>) => {
          if (ev.data) {
            onPcmBase64(arrayBufferToBase64(ev.data));
          }
        };
        source.connect(node);
        // Connect silently to destination via gain=0 so Chromium keeps graph active cleanly
        const silentGain = capCtx.createGain();
        silentGain.gain.value = 0;
        node.connect(silentGain);
        silentGain.connect(capCtx.destination);
        this.workletNode = node;
        return;
      } catch (workletErr) {
        console.warn('[SparkAudio] Worklet load failed, falling back to ScriptProcessor:', workletErr);
      }
    }

    // Legacy fallback cleanly resampled to 16kHz if AudioWorklet unavailable
    const proc = capCtx.createScriptProcessor(2048, 1, 1);
    const ratio = capCtx.sampleRate / 16000;
    proc.onaudioprocess = (ev) => {
      const ch = ev.inputBuffer.getChannelData(0);
      const outLen = Math.floor(ch.length / ratio);
      const pcm = new Int16Array(outLen);
      for (let i = 0; i < outLen; i++) {
        const s = ch[Math.min(ch.length - 1, Math.floor(i * ratio))];
        const clamped = Math.max(-1, Math.min(1, s));
        pcm[i] = clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff);
      }
      onPcmBase64(arrayBufferToBase64(pcm.buffer));
    };
    const silentGain = capCtx.createGain();
    silentGain.gain.value = 0;
    source.connect(proc);
    proc.connect(silentGain);
    silentGain.connect(capCtx.destination);
  }

  public stopMicCapture(): void {
    if (this.workletNode) {
      try {
        this.workletNode.disconnect();
      } catch {}
      this.workletNode = null;
    }
    if (this.capCtx) {
      try {
        void this.capCtx.close();
      } catch {}
      this.capCtx = null;
    }
    if (this.micStream) {
      this.micStream.getTracks().forEach(t => t.stop());
      this.micStream = null;
    }
  }

  public dispose(): void {
    this.stopMicCapture();
    this.interruptPlayback();
    if (this.playCtx) {
      try {
        void this.playCtx.close();
      } catch {}
      this.playCtx = null;
    }
  }
}
