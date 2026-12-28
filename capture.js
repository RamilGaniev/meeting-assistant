// Захват звука: звонок и микрофон идут отдельными дорожками, поэтому «Я» и «Собеседники» не смешиваются.
const WORKLET = `registerProcessor('tap', class extends AudioWorkletProcessor {
  constructor() { super(); this.parts = [[], []]; this.n = 0; }
  process(inputs) {
    const len = 128;
    for (let k = 0; k < 2; k++) {
      const c = inputs[k], out = new Float32Array(len);
      if (c && c.length) for (const ch of c) for (let i = 0; i < len; i++) out[i] += ch[i] / c.length;
      this.parts[k].push(out);
    }
    this.n += len;
    if (this.n >= 4096) {
      const pack = p => { const a = new Float32Array(this.n); p.forEach((x, i) => a.set(x, i * len)); return a; };
      const a = pack(this.parts[0]), b = pack(this.parts[1]);
      this.port.postMessage([a, b], [a.buffer, b.buffer]); this.parts = [[], []]; this.n = 0;
    }
    return true;
  }
});`;

export class CaptureError extends Error { constructor(code) { super(code); this.code = code; } }

export const canCaptureCall = () => !!navigator.mediaDevices?.getDisplayMedia && !!window.chrome && !/Mobi|Android/i.test(navigator.userAgent);

export async function capture({ call, mic, onAudio, onChunk, onLevel, onEnded }) {
  const streams = [];
  const stopAll = () => streams.forEach(s => s.getTracks().forEach(t => t.stop()));
  let callStream = null, micStream = null;
  try {
    if (call) {
      try {
        callStream = await navigator.mediaDevices.getDisplayMedia({
          video: { frameRate: 1, width: 320 }, systemAudio: 'include', windowAudio: 'system', surfaceSwitching: 'include', selfBrowserSurface: 'exclude',
          audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, suppressLocalAudioPlayback: false },
        });
      } catch (e) { throw new CaptureError(e.name === 'NotAllowedError' ? 'share-cancelled' : 'share-failed'); }
      streams.push(callStream);
      if (!callStream.getAudioTracks().length) throw new CaptureError('no-call-audio');
    }
    if (mic) {
      try { micStream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: call, noiseSuppression: false, autoGainControl: true } }); streams.push(micStream); }
      catch (e) { if (!call) throw new CaptureError('no-mic'); }
    }
  } catch (e) { stopAll(); throw e; }

  const ctx = new AudioContext({ sampleRate: 16000 });
  await ctx.audioWorklet.addModule(URL.createObjectURL(new Blob([WORKLET], { type: 'text/javascript' })));
  const tap = new AudioWorkletNode(ctx, 'tap', { numberOfInputs: 2, numberOfOutputs: 0 }), merge = ctx.createChannelMerger(2), out = ctx.createMediaStreamDestination();
  out.channelCount = 2;
  [callStream, micStream].forEach((s, k) => {
    if (!s) return;
    const node = ctx.createMediaStreamSource(new MediaStream(s.getAudioTracks())), mono = ctx.createGain();
    mono.channelCount = 1; mono.channelCountMode = 'explicit';
    node.connect(mono); mono.connect(tap, 0, k); mono.connect(merge, 0, k);
  });
  merge.connect(out);
  await ctx.resume();

  let samples = 0, paused = false;
  tap.port.onmessage = ({ data: [a, b] }) => {
    if (paused) return;
    samples += a.length;
    const level = x => { let s = 0; for (const v of x) s += v * v; return Math.sqrt(s / x.length); };
    onLevel(level(a), level(b));
    if (callStream) onAudio('them', a);
    if (micStream) onAudio(call ? 'me' : 'them', b);
  };
  const mimeType = ['audio/webm;codecs=opus', 'audio/mp4'].find(t => MediaRecorder.isTypeSupported(t));
  const recorder = new MediaRecorder(out.stream, { mimeType, audioBitsPerSecond: 64000 });
  recorder.ondataavailable = e => { if (e.data.size) onChunk(e.data); };
  recorder.start(5000);
  callStream?.getAudioTracks()[0].addEventListener('ended', () => onEnded('call'));
  micStream?.getAudioTracks()[0].addEventListener('ended', () => onEnded('mic'));

  return {
    hasMic: !!micStream,
    seconds: () => samples / 16000,
    pause(on) { paused = on; on ? recorder.pause() : recorder.resume(); },
    async stop() {
      await new Promise(r => { recorder.onstop = r; recorder.state === 'inactive' ? r() : recorder.stop(); });
      stopAll(); await ctx.close();
    },
  };
}
