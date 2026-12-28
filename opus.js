// Запасной черновой перевод с английского, если в браузере нет встроенного переводчика.
import { pipeline } from 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2';
let ready, chain = Promise.resolve(), last = -1;
const BYTES = 110e6, files = {};
const progress_callback = i => {
  if (i.status !== 'progress') return;
  files[i.file] = i.loaded; const p = Math.min(1, Math.round(Object.values(files).reduce((a, b) => a + b, 0) / BYTES * 100) / 100);
  if (p !== last) postMessage({ progress: last = p });
};
const load = () => ready ??= pipeline('translation', 'Xenova/opus-mt-en-ru', { device: 'wasm', dtype: 'q8', progress_callback }).catch(e => { ready = null; throw e; });
onmessage = ({ data: { id, text } }) => {
  chain = chain.then(async () => {
    try {
      // Делим на предложения: эта модель теряет хвост длинных абзацев.
      const model = await load(), out = [];
      if (last < 1) postMessage({ progress: last = 1 });
      if (!text) return postMessage({ id, text });
      for (const part of text.match(/[^.!?…]+[.!?…]*\s*/gu) || [text]) out.push((await model(part.trim(), { max_new_tokens: 400, num_beams: 1 }))[0].translation_text);
      postMessage({ id, text: out.join(' ') });
    } catch (e) { postMessage({ id, error: String(e?.message || e) }); }
  });
};
