// Распознавание речи на устройстве. Приходят готовые реплики, наружу уходит только текст.
import { WhisperForConditionalGeneration, WhisperProcessor, LogitsProcessor, LogitsProcessorList } from 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2';
import { hasLoop, isPhantom, toSentences } from './text.js';

const RATE = 16000, CODES = ['en', 'ru'];
const MODEL = 'onnx-community/whisper-large-v3-turbo';
let model, processor, language = 'auto', terms = [], lastLang = {}, queue = [], running = false, waiting = [], draft = null, draftCost = 0, draftAt = 0;

const post = (type, x = {}) => postMessage({ type, ...x });

async function load() {
  if (model) return;
  const files = new Map();
  const progress_callback = i => {
    if (i.status !== 'progress' && i.status !== 'done') return;
    const f = files.get(i.file) || { loaded: 0, total: 0 };
    if (i.status === 'done') f.loaded = f.total; else { f.loaded = i.loaded; f.total = i.total; }
    files.set(i.file, f);
    let loaded = 0; files.forEach(x => { loaded += x.loaded; });
    post('progress', { loaded });
  };
  processor = await WhisperProcessor.from_pretrained(MODEL);
  const m = await WhisperForConditionalGeneration.from_pretrained(MODEL, { device: 'webgpu', dtype: { encoder_model: 'q4f16', decoder_model_merged: 'q4f16' }, progress_callback });
  // Первый прогон готовит видеокарту, чтобы живой текст не запаздывал в начале встречи.
  const { input_features } = await processor(new Float32Array(RATE));
  await m.generate({ inputs: input_features, max_new_tokens: 1, language: 'en' });
  // Разрешаем передавать уже закодированный звук. Иначе библиотека молча кодирует его заново на каждый вызов.
  m.forward_params = [...m.forward_params, 'encoder_outputs'];
  model = m;
}

function add(job) {
  const last = queue.findLast(q => q.source === job.source), gap = last ? job.start - last.start - last.audio.length / RATE : 0;
  // Если модель не успевает, соседние реплики обрабатываем вместе: так быстрее и больше контекста.
  // Но длинные куски с автоязыком не смешиваем: люди могли говорить на разных языках. Исключение — большое отставание.
  const mix = language !== 'auto' || backlog() > 90 || Math.min(last?.audio.length ?? 0, job.audio.length) < 3 * RATE;
  if (last && mix && gap >= 0 && gap < 3 && job.start - last.start + job.audio.length / RATE < 26) {
    const merged = new Float32Array(Math.round((job.start - last.start) * RATE) + job.audio.length);
    merged.set(last.audio); merged.set(job.audio, merged.length - job.audio.length); last.audio = merged;
  } else queue.push(job);
  if (draft?.source === job.source) draft = null;
  pump();
}

class OnlyLanguages extends LogitsProcessor {
  constructor(ids) { super(); this.ids = ids; }
  _call(_, logits) {
    const d = logits.data, keep = this.ids.map(i => d[i]);
    d.fill(-Infinity); this.ids.forEach((i, k) => { d[i] = keep[k]; }); this.scores = keep;
    return logits;
  }
}

async function detect(heard, source, seconds) {
  const known = lastLang[source];
  if (language !== 'auto') return language;
  if (seconds < 1.2 && known) return known;
  const g = model.generation_config, only = new OnlyLanguages(CODES.map(c => g.lang_to_id[`<|${c}|>`])), list = new LogitsProcessorList();
  list.push(only);
  await model.generate({ ...heard, decoder_input_ids: [g.decoder_start_token_id], logits_processor: list, max_new_tokens: 1 });
  const e = only.scores.map(x => Math.exp(x - Math.max(...only.scores))), sum = e.reduce((a, b) => a + b), best = e.indexOf(Math.max(...e));
  // Неуверенный ответ на короткой фразе не должен переключать язык разговора.
  return e[best] / sum < 0.7 && known ? known : (lastLang[source] = CODES[best]);
}

// Звук кодируем один раз и используем дважды: для определения языка и для самого текста.
const encode = async input_features => (await model._prepare_encoder_decoder_kwargs_for_generation({
  inputs_tensor: input_features, model_inputs: { input_features }, model_input_name: 'input_features', generation_config: model.generation_config,
})).encoder_outputs;

async function recognize(job, timestamps = true) {
  const seconds = job.audio.length / RATE, g = model.generation_config, tok = processor.tokenizer;
  const { input_features } = await processor(job.audio);
  const heard = { input_features, encoder_outputs: await encode(input_features) };
  const lang = await detect(heard, job.source, seconds);
  const init = [...terms, g.decoder_start_token_id, g.lang_to_id[`<|${lang}|>`], g.task_to_id.transcribe, ...(timestamps ? [] : [g.no_timestamps_token_id])];
  const run = async extra => {
    const out = await model.generate({ ...heard, decoder_input_ids: init, return_timestamps: timestamps, max_new_tokens: Math.min(440 - init.length, 30 + Math.ceil(seconds * 14)), ...extra });
    return out[0].tolist().slice(init.length).map(Number);
  };
  let tokens = await run({});
  if (hasLoop(tok.decode(tokens, { skip_special_tokens: true }))) tokens = await run({ no_repeat_ngram_size: 4 });
  if (!timestamps) return { lang, text: tok.decode(tokens, { skip_special_tokens: true }).trim() };
  const [, { chunks }] = tok._decode_asr([{ stride: [seconds, 0, 0], tokens, is_last: true }], { time_precision: 0.02, return_timestamps: true, force_full_sequences: false });
  const parts = chunks.map(c => ({ start: job.start + Math.min(c.timestamp[0] ?? 0, seconds), end: job.start + Math.min(c.timestamp[1] ?? seconds, seconds), text: c.text.trim() })).filter(p => !isPhantom(p.text));
  return { lang, parts: toSentences(parts) };
}

const backlog = () => queue.reduce((n, q) => n + q.audio.length / RATE, 0);

async function pump() {
  if (running || !model) return;
  running = true;
  while (queue.length || draft) {
    if (!queue.length) {
      // Черновик текущей реплики считаем, только когда нет готовых.
      const job = draft; draft = null;
      if (performance.now() - draftAt < draftCost) continue;
      const t = performance.now();
      try { const r = await recognize(job, false); if (!isPhantom(r.text)) post('partial', { source: job.source, text: r.text }); } catch { /* черновик можно пропустить */ }
      draftAt = performance.now(); draftCost = draftAt - t;
      continue;
    }
    const job = queue.shift();
    post('backlog', { seconds: backlog() + job.audio.length / RATE });
    try {
      const { lang, parts } = await recognize(job);
      post('segments', { source: job.source, lang, segments: parts });
    } catch (e) { post('problem', { message: String(e?.message || e), at: job.start }); }
    waiting = waiting.filter(w => backlog() > w.limit || (w.ok(), false));
  }
  running = false;
  post('backlog', { seconds: 0 });
  waiting.splice(0).forEach(w => w.ok());
}

// Ждать, пока очередь станет короче limit секунд. 0 — пока всё не готово.
const below = limit => (limit ? backlog() <= limit : !running && !queue.length) ? Promise.resolve() : new Promise(ok => waiting.push({ limit: limit || -1, ok }));

onmessage = async ({ data: d }) => {
  try {
    if (d.type === 'load') { await load(); pump(); }
    if (d.type === 'start') {
      lastLang = {}; queue = []; draft = null; language = d.language;
      const t = d.terms?.trim(), tok = processor?.tokenizer;
      terms = t && tok ? [...tok.encode('<|startofprev|>', { add_special_tokens: false }), ...tok.encode(' ' + t, { add_special_tokens: false }).slice(0, 120)] : [];
    }
    if (d.type === 'utterance') add(d);
    if (d.type === 'draft') { draft = d; pump(); }
    if (d.type === 'below') await below(d.limit);
    if (d.id) post('done', { id: d.id });
  } catch (e) { post('done', { id: d.id, error: String(e?.message || e) }); }
};
