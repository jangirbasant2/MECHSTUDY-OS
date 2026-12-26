// AudioWorkletProcessor capturing 16kHz 16-bit Little-Endian PCM frames cleanly under strict CSP
class PcmCaptureWorkletProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this._targetRate = (options && options.processorOptions && options.processorOptions.targetSampleRate) || 16000;
    this._buffer = [];
    this._chunkSize = 1600; // 100ms at 16kHz
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || !input[0] || input[0].length === 0) return true;

    const channel = input[0];
    const ratio = sampleRate / this._targetRate;

    if (Math.abs(ratio - 1) < 0.01) {
      for (let i = 0; i < channel.length; i++) {
        this._buffer.push(channel[i]);
      }
    } else {
      const outLen = Math.floor(channel.length / ratio);
      for (let i = 0; i < outLen; i++) {
        const srcIdx = i * ratio;
        const idx0 = Math.floor(srcIdx);
        const idx1 = Math.min(channel.length - 1, idx0 + 1);
        const frac = srcIdx - idx0;
        const sample = channel[idx0] * (1 - frac) + channel[idx1] * frac;
        this._buffer.push(sample);
      }
    }

    while (this._buffer.length >= this._chunkSize) {
      const slice = this._buffer.splice(0, this._chunkSize);
      const pcm16 = new Int16Array(slice.length);
      for (let i = 0; i < slice.length; i++) {
        const clamped = Math.max(-1, Math.min(1, slice[i]));
        pcm16[i] = clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff);
      }
      this.port.postMessage(pcm16.buffer, [pcm16.buffer]);
    }

    return true;
  }
}

registerProcessor('pcm-capture-worklet', PcmCaptureWorkletProcessor);
