// Точный перевод на устройстве: отдельная модель Hy-MT3 (Tencent, Apache 2.0). Видит предыдущие реплики и рабочие термины.
import { AutoModelForCausalLM, AutoTokenizer, env } from 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2';
import { hasLoop, isRude } from './text.js';
const MODEL = 'konstbet/Hy-MT3-1.8B-ONNX', revision = '295f56a850f91236a2766560022852fc33eb7009';
let model, tokenizer, chain = Promise.resolve();

// Веса весят больше гигабайта. Качаем их кусками и каждый сразу сохраняем: если интернет пропал, продолжаем с того же места.
const WEIGHTS = `https://huggingface.co/${MODEL}/resolve/${revision}/onnx/model_q4f16.onnx_data`, SIZE = 1074841600, PART = 16 * 2 ** 20;
const partUrl = i => `${WEIGHTS}?part=${i}`, pause = ms => new Promise(r => setTimeout(r, ms));
async function fetchPart(i, onBytes) {
  const from = i * PART, to = Math.min(SIZE, from + PART) - 1;
  for (let n = 1; ; n++) {
    // Полминуты без новых данных: связь зависла, начинаем кусок заново.
    let got = 0, timer; const stop = new AbortController(), alive = () => { clearTimeout(timer); timer = setTimeout(() => stop.abort(), 30000); };
    try {
      alive();
      const r = await fetch(WEIGHTS, { headers: { Range: `bytes=${from}-${to}` }, cache: 'no-store', signal: stop.signal });
      if (r.status !== 206) throw Error('Сервер ответил ' + r.status);
      const chunks = [];
      for (const reader = r.body.getReader(); ;) { const { done, value } = await reader.read(); if (done) break; chunks.push(value); got += value.length; alive(); onBytes(value.length); }
      if (got !== to - from + 1) throw Error('Файл пришёл не целиком');
      return new Blob(chunks);
    } catch (e) { onBytes(-got); if (n === 8) throw e; await pause(Math.min(30000, 1000 * 2 ** n)); }
    finally { clearTimeout(timer); }
  }
}
async function download(cache) {
  const count = Math.ceil(SIZE / PART), have = new Set((await cache.keys()).map(q => q.url)), todo = [];
  let loaded = 0, shown = 0; const onBytes = n => { loaded += n; if (Math.abs(loaded - shown) > 1e6) postMessage({ type: 'progress', loaded: shown = loaded }); };
  for (let i = 0; i < count; i++) if (have.has(partUrl(i))) loaded += Math.min(PART, SIZE - i * PART); else todo.push(i);
  await Promise.all([1, 2, 3].map(async () => { while (todo.length) { const i = todo.shift(); await cache.put(partUrl(i), new Response(await fetchPart(i, onBytes))); } }));
  return Promise.all(Array.from({ length: count }, async (_, i) => (await cache.match(partUrl(i))).blob()));
}

async function load() {
  if (model) return;
  const cache = await caches.open('transformers-cache'), weights = new Blob(await download(cache));
  env.useCustomCache = true;
  env.customCache = {
    match: async k => String(k?.url || k) === WEIGHTS ? new Response(weights, { headers: { 'content-length': String(SIZE) } }) : cache.match(k),
    put: (k, r) => cache.put(k, r),
  };
  tokenizer = await AutoTokenizer.from_pretrained(MODEL, { revision });
  model = await AutoModelForCausalLM.from_pretrained(MODEL, { revision, device: 'webgpu', dtype: 'q4f16' });
  // Первый перевод идёт до полуминуты: видеокарта готовит программы. Делаем его заранее.
  await translate({ text: 'Good morning, everyone.', before: 'Hello.' });
}

async function translate({ text, before, terms, penalty = 1 }) {
  const about = [terms && 'Names and terms: ' + terms, before && 'Earlier in this work meeting: ' + before].filter(Boolean).join('\n');
  const content = about
    ? `[Background Information]\n${about}\n\nPlease translate the following text into Russian, taking the provided background information into consideration.\n\n[Source Text]\n${text}`
    : `Translate the following text into Russian. Note that you should only output the translated result without any additional explanation:\n\n${text}`;
  const inputs = tokenizer.apply_chat_template([{ role: 'user', content }], { add_generation_prompt: true, return_dict: true });
  const out = await model.generate({ ...inputs, max_new_tokens: 40 + text.length, do_sample: false, repetition_penalty: penalty });
  const ru = tokenizer.decode(out[0].tolist().slice(inputs.input_ids.dims.at(-1)), { skip_special_tokens: true }).trim();
  if (penalty === 1 && hasLoop(ru)) return translate({ text, penalty: 1.1 });
  return about && isRude(text, ru) ? translate({ text }) : ru;
}

onmessage = ({ data: d }) => {
  chain = chain.then(async () => {
    try {
      if (d.type === 'load') await load();
      postMessage({ type: 'done', id: d.id, value: d.type === 'translate' ? await translate(d) : undefined });
    } catch (e) { postMessage({ type: 'done', id: d.id, error: String(e?.message || e) }); }
  });
};
