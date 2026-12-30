// Лёгкое распознавание: TinyASR от Telegram. Работает на процессоре, видеокарта не нужна.
// Понимает те же сообщения, что и engine.js, поэтому остальной сайт не видит разницы.
import { fromWords } from './text.js';

const RATE = 16000, FILES = 'https://huggingface.co/TelegramMessenger/TinyASR/resolve/0b8ad96c026b90e3d47e20fa2b3d7b0c87a68239/models/';
let x, model, lid, errorAt, language = 'en', terms = '', lastLang = {}, queue = [], running = false, waiting = [], draft = null, draftCost = 0, draftAt = 0, before = {};

const post = (type, o = {}) => postMessage({ type, ...o });

// ——— Обмен данными с программой модели
const put = bytes => { const p = x.tinyasr_alloc(bytes.length); new Uint8Array(x.memory.buffer, p, bytes.length).set(bytes); return p; };
const free = (p, n) => x.tinyasr_dealloc(p, n);
const bytesOf = a => new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
const read = p => { const m = new Uint8Array(x.memory.buffer); let e = p; while (m[e]) e++; return new TextDecoder().decode(m.slice(p, e)); };
function withText(text, use) { const b = new TextEncoder().encode(text + '\0'), p = put(b); try { return use(p); } finally { free(p, b.length); } }

// ——— Загрузка. Файлы остаются в браузере, второй раз не скачиваются.
async function download(name, onBytes) {
  const cache = await caches.open('tinyasr').catch(() => null), url = FILES + name;
  const saved = await cache?.match(url);
  let packed;
  if (saved) packed = new Uint8Array(await saved.arrayBuffer());
  else {
    const r = await fetch(url); if (!r.ok) throw Error('Модель не скачалась, код ' + r.status + '.');
    const parts = [], reader = r.body.getReader(); let n = 0;
    for (;;) { const { done, value } = await reader.read(); if (done) break; parts.push(value); n += value.length; onBytes(value.length); }
    packed = new Uint8Array(n); let at = 0; for (const p of parts) { packed.set(p, at); at += p.length; }
    await cache?.put(url, new Response(packed)).catch(() => {});
  }
  return new Uint8Array(await new Response(new Blob([packed]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer());
}

let ready = null;
const load = () => ready ??= (async () => {
  let loaded = 0; const onBytes = n => { loaded += n; post('progress', { loaded }); };
  const [wasm, asr, vad, langs] = await Promise.all([fetch('tinyasr/tinyasr.wasm').then(r => r.arrayBuffer()), download('en-ru-uk.tzf.gz', onBytes), download('silero_vad.onnx.gz', onBytes), download('tinylid.bin.gz', onBytes)]);
  x = (await WebAssembly.instantiate(wasm, { env: { now: () => performance.now() / 1000 } })).instance.exports;
  errorAt = x.tinyasr_alloc(512);
  const a = put(asr), v = put(vad), l = put(langs);
  const m = x.tinyasr_load(a, asr.length, v, vad.length, errorAt, 512); if (!m) throw Error(read(errorAt));
  lid = x.tinylid_load(l, langs.length); if (lid) x.tinylid_set_vad(lid, v, vad.length);
  free(a, asr.length); free(v, vad.length); free(l, langs.length);
  model = m;
})().catch(e => { ready = null; throw e; });

// ——— Распознавание
function detect({ audio, source }) {
  const known = lastLang[source], n = audio.length;
  if (language !== 'auto') return language;
  if (!lid || n < 1.2 * RATE && known) return known || 'en';
  const raw = bytesOf(audio), p = put(raw), out = x.tinyasr_alloc(32), sure = x.tinyasr_alloc(4);
  try {
    const found = withText('en,ru', list => x.tinylid_detect(lid, p, n, list, out, 32, sure)) === 1;
    if (!found) return known || 'en';
    // Неуверенный ответ на короткой фразе не должен переключать язык разговора.
    return new Float32Array(x.memory.buffer, sure, 1)[0] < 0.7 && known ? known : (lastLang[source] = read(out));
  } finally { free(p, raw.length); free(out, 32); free(sure, 4); }
}

// Перед репликой даём модели услышать конец предыдущей: с контекстом она ошибается реже. Слова оттуда отбрасываем.
// Коротким ответам добавляем тишину по краям: без неё модель их чаще теряет.
const CONTEXT = 4 * RATE, SILENCE = RATE / 2;
function withContext({ audio, source, start }, lang) {
  const b = before[source], gap = b?.lang === lang ? Math.round((start - b.end) * RATE) : -1, near = gap >= 0 && gap <= 3 * RATE, pad = audio.length < 2 * RATE ? SILENCE : 0;
  const skip = near ? b.audio.length + gap : pad, heard = new Float32Array(skip + audio.length + pad);
  if (near) heard.set(b.audio);
  heard.set(audio, skip);
  return { heard, skip: skip / RATE };
}

function recognize(job) {
  const lang = detect(job), { heard, skip } = withContext(job, lang), raw = bytesOf(heard), p = put(raw), words = [];
  try {
    const f = withText(lang, l => x.tinyasr_file_new(model, l, 0, errorAt, 512)); if (!f) throw Error(read(errorAt));
    try {
      if (terms) withText(terms, t => x.tinyasr_file_set_context(f, t, 0, 0, 0));
      const drain = () => { for (let r; (r = x.tinyasr_file_next(f));) words.push(...JSON.parse(read(r))); };
      x.tinyasr_file_push(f, p, heard.length); drain(); x.tinyasr_file_finish(f); drain();
    } finally { x.tinyasr_file_free(f); }
    return { lang, parts: fromWords(words, job.start - skip, skip + job.audio.length / RATE, skip) };
  } finally { free(p, raw.length); }
}

// ——— Очередь
const backlog = () => queue.reduce((n, q) => n + q.audio.length / RATE, 0);
const pause = () => new Promise(r => setTimeout(r));

async function pump() {
  if (running || !model) return;
  running = true;
  while (queue.length || draft) {
    await pause(); // даём прийти новым репликам
    if (!queue.length) {
      const job = draft; draft = null;
      if (!job || performance.now() - draftAt < draftCost * 1.5) continue;
      const t = performance.now();
      try { const text = recognize(job).parts.map(p => p.text).join(' '); if (text) post('partial', { source: job.source, text }); } catch { /* черновик можно пропустить */ }
      draftAt = performance.now(); draftCost = draftAt - t;
      continue;
    }
    const job = queue[0];
    post('backlog', { seconds: backlog() });
    try { const { lang, parts } = recognize(job); post('segments', { source: job.source, lang, segments: parts }); before[job.source] = { lang, audio: job.audio.slice(-CONTEXT), end: job.start + job.audio.length / RATE }; }
    catch (e) { post('problem', { message: String(e?.message || e), at: job.start }); }
    queue.shift();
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
    if (d.type === 'start') { lastLang = {}; before = {}; queue = []; draft = null; language = d.language; terms = d.terms?.trim() || ''; }
    if (d.type === 'utterance') { queue.push(d); if (draft?.source === d.source) draft = null; pump(); }
    if (d.type === 'draft') { draft = d; pump(); }
    if (d.type === 'below') await below(d.limit);
    if (d.id) post('done', { id: d.id });
  } catch (e) { post('done', { id: d.id, error: String(e?.message || e) }); }
};
