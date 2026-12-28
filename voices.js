// Кто говорит: режем звук на окна по 10 секунд, для каждого голоса считаем отпечаток, затем группируем.
import { AutoProcessor, AutoModel, AutoModelForAudioFrameClassification } from 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2';
import { cluster, framesToTurns, normalize, relabel } from './diarize.js';

const RATE = 16000, WINDOW = 10 * RATE, SEG = 'onnx-community/pyannote-segmentation-3.0', EMB = 'onnx-community/wespeaker-voxceleb-resnet34-LM';
let ready, state, chain = Promise.resolve();
const fresh = () => ({ items: [], turns: [], labels: [], buffer: new Float32Array(WINDOW), filled: 0, window: 0 });
state = fresh();

const load = () => ready ??= (async () => {
  const o = { device: 'wasm', dtype: 'fp32' };
  const [sp, sm, ep, em] = await Promise.all([AutoProcessor.from_pretrained(SEG), AutoModelForAudioFrameClassification.from_pretrained(SEG, o), AutoProcessor.from_pretrained(EMB), AutoModel.from_pretrained(EMB, o)]);
  return { sp, sm, ep, em };
})();

async function analyse(audio, offset) {
  const { sp, sm, ep, em } = await load();
  const { logits } = await sm(await sp(audio)), [, frames, classes] = logits.dims, turns = framesToTurns(logits.data, frames, classes, 10);
  for (let k = 0; k < 3; k++) {
    const mine = turns.filter(t => t.speaker === k);
    if (!mine.length) continue;
    const seconds = mine.reduce((n, t) => n + t.end - t.start, 0), item = state.items.length;
    let vector = null;
    if (seconds >= 0.8) {
      const pieces = mine.map(t => audio.subarray(Math.floor(t.start * RATE), Math.floor(t.end * RATE))), voice = new Float32Array(pieces.reduce((n, p) => n + p.length, 0));
      let at = 0; for (const p of pieces) { voice.set(p, at); at += p.length; }
      const out = await em(await ep(voice));
      vector = normalize(Object.values(out)[0].data);
    }
    state.items.push({ window: state.window, weight: seconds, vector });
    for (const t of mine) state.turns.push({ item, start: t.start + offset, end: t.end + offset });
  }
  state.window++;
}

function group(people) {
  const known = state.items.map((x, i) => ({ ...x, i })).filter(x => x.vector), labels = new Array(state.items.length).fill(null);
  if (known.length) cluster(known, people ? { exact: people } : {}).forEach((l, k) => { labels[known[k].i] = l; });
  state.labels = relabel(state.labels, labels, state.items.map(x => x.weight));
  return state.turns.filter(t => state.labels[t.item] !== null).map(t => ({ start: t.start, end: t.end, speaker: state.labels[t.item] }));
}

async function flush() {
  if (state.filled > RATE / 2) { const a = state.buffer.slice(); a.fill(0, state.filled); await analyse(a, state.window * 10); }
  state.filled = 0;
}

onmessage = ({ data: d }) => {
  chain = chain.then(async () => {
    try {
      if (d.type === 'load') await load();
      if (d.type === 'start') state = fresh();
      if (d.type === 'audio') {
        for (let i = 0; i < d.samples.length;) {
          const n = Math.min(WINDOW - state.filled, d.samples.length - i);
          state.buffer.set(d.samples.subarray(i, i + n), state.filled); state.filled += n; i += n;
          if (state.filled === WINDOW) { const a = state.buffer.slice(); state.filled = 0; await analyse(a, state.window * 10); if (state.window % 2 === 0) postMessage({ type: 'turns', turns: group() }); }
        }
      }
      if (d.type === 'stop') { await flush(); postMessage({ type: 'turns', turns: group(d.people) }); }
      if (d.id) postMessage({ type: 'done', id: d.id });
    } catch (e) { postMessage({ type: 'done', id: d.id, error: String(e?.message || e) }); }
  });
};
