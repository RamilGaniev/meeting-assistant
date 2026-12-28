// Перевод с английского на русский прямо на устройстве. Сначала встроенный переводчик Chrome, если его нет — запасная модель.
const PAIR = { sourceLanguage: 'en', targetLanguage: 'ru' };
const timeout = (p, ms) => Promise.race([p, new Promise((_, no) => setTimeout(() => no(Error('timeout')), ms))]);
let native, worker, report = () => {}, n = 0; const wait = new Map();

// Вызывать из клика: браузер разрешает скачать языковой пакет только по действию человека.
export const prepare = (onProgress = () => {}) => { report = onProgress; return native ??= start(onProgress).then(t => { if (!t) fallback('').catch(() => {}); return t; }); };
async function start(onProgress) {
  if (!('Translator' in self)) return null;
  try {
    if (await timeout(Translator.availability(PAIR), 4000) === 'unavailable') return null;
    return await timeout(Translator.create({ ...PAIR, monitor: m => m.addEventListener('downloadprogress', e => onProgress(e.loaded)) }), 180000);
  } catch { return null; }
}

function fallback(text) {
  if (!worker) {
    worker = new Worker(new URL('opus.js', import.meta.url), { type: 'module' });
    worker.onmessage = ({ data: d }) => { if (d.progress !== undefined) return report(d.progress); const w = wait.get(d.id); wait.delete(d.id); d.error ? w[1](Error(d.error)) : w[0](d.text); };
    worker.onerror = () => { wait.forEach(w => w[1](Error('Перевод не запустился.'))); wait.clear(); worker = null; };
  }
  return new Promise((ok, no) => { wait.set(++n, [ok, no]); worker.postMessage({ id: n, text }); });
}

export async function translate(text) {
  const t = await native;
  if (t) try { return { text: await t.translate(text), by: 'chrome' }; } catch { /* ниже запасной путь */ }
  return { text: await fallback(text), by: 'opus' };
}
