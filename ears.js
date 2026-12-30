// «Уши»: находят речь в потоке звука и режут её на реплики по паузам. Отдельный процесс, чтобы не ждать распознавания.
import { AutoModel, Tensor } from 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2';

const RATE = 16000, FRAME = 512, STEP = FRAME / RATE, BEFORE = 15, LONGEST = 780, CALMEST_FROM = 530;
// Чем дольше человек говорит, тем короче пауза, на которой отдаём текст: перевод не должен ждать конца монолога.
const pauseFor = frames => frames < 190 ? 20 : frames < 380 ? 12 : 7;
const EVERY = 31; // черновик примерно раз в секунду
let vad, sources = {}, chain = Promise.resolve();

const load = () => vad ??= AutoModel.from_pretrained('onnx-community/silero-vad', { config: { model_type: 'custom' }, device: 'wasm', dtype: 'fp32' });
const source = name => sources[name] ??= { name, time: 0, rest: new Float32Array(0), context: new Float32Array(64), state: new Tensor('float32', new Float32Array(256), [2, 1, 128]), level: 0, speech: false, quiet: 0, frames: [], probs: [], start: 0, drafted: 0 };

// Автогромкость: тихий собеседник должен быть слышен так же, как громкий.
function amplify(s, frame) {
  let sum = 0; for (const v of frame) sum += v * v;
  s.level = Math.max(Math.sqrt(sum / FRAME), s.level * 0.9945, 0.0008);
  const gain = Math.min(100, Math.max(1, 0.08 / s.level));
  return gain === 1 ? frame : frame.map(v => Math.max(-1, Math.min(1, v * gain)));
}

async function probability(s, frame) {
  const input = new Float32Array(FRAME + 64);
  input.set(s.context); input.set(frame, 64); s.context = frame.slice(-64);
  const r = await (await load())({ input: new Tensor('float32', input, [1, FRAME + 64]), sr: new Tensor('int64', [BigInt(RATE)], []), state: s.state });
  s.state = r.stateN;
  return r.output.data[0];
}

function send(type, s, frames) {
  const audio = new Float32Array(frames.length * FRAME);
  frames.forEach((f, i) => audio.set(f, i * FRAME));
  postMessage({ type, source: s.name, start: s.start, audio }, [audio.buffer]);
}

function finish(s, upto = s.frames.length) {
  const frames = s.frames.splice(0, upto), voiced = s.probs.splice(0, upto).filter(p => p > 0.5).length;
  if (voiced >= 6) send('utterance', s, frames);
  s.start += upto * STEP; s.drafted = 0;
}

async function listen(s, samples, live) {
  const all = new Float32Array(s.rest.length + samples.length);
  all.set(s.rest); all.set(samples, s.rest.length);
  let i = 0;
  for (; i + FRAME <= all.length; i += FRAME) {
    const frame = amplify(s, all.slice(i, i + FRAME)), p = await probability(s, frame);
    s.time += STEP; s.frames.push(frame); s.probs.push(p);
    if (!s.speech) {
      if (s.frames.length > BEFORE) { s.frames.shift(); s.probs.shift(); }
      if (p > 0.5) { s.speech = true; s.quiet = 0; s.drafted = 0; s.start = s.time - s.frames.length * STEP; }
      continue;
    }
    s.quiet = p < 0.35 ? s.quiet + 1 : 0;
    if (s.quiet >= pauseFor(s.frames.length)) { finish(s); s.speech = false; }
    else if (s.frames.length >= LONGEST) {
      // Говорят без пауз 25 секунд: режем в самом тихом месте последних восьми, а не посреди слова.
      let cut = CALMEST_FROM;
      for (let k = CALMEST_FROM; k < LONGEST - 5; k++) if (s.probs[k] < s.probs[cut]) cut = k;
      finish(s, cut);
    } else if (live && s.frames.length - s.drafted >= EVERY) { s.drafted = s.frames.length; send('draft', s, s.frames); }
  }
  s.rest = all.slice(i);
}

onmessage = ({ data: d }) => {
  chain = chain.then(async () => {
    try {
      if (d.type === 'load') await load();
      if (d.type === 'start') { sources = {}; }
      if (d.type === 'audio') await listen(source(d.source), d.samples, !d.id);
      if (d.type === 'stop') for (const s of Object.values(sources)) if (s.speech) { finish(s); s.speech = false; }
      if (d.id) postMessage({ type: 'done', id: d.id });
    } catch (e) { postMessage({ type: 'done', id: d.id, error: String(e?.message || e) }); }
  });
};
