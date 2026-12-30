// Точный перевод на устройстве: отдельная модель Hy-MT3 (Tencent, Apache 2.0). Видит предыдущие реплики и рабочие термины.
import { AutoModelForCausalLM, AutoTokenizer } from 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2';
import { hasLoop, isRude } from './text.js';
const MODEL = 'konstbet/Hy-MT3-1.8B-ONNX';
let model, tokenizer, chain = Promise.resolve();

async function load() {
  if (model) return;
  const files = new Map();
  tokenizer = await AutoTokenizer.from_pretrained(MODEL);
  model = await AutoModelForCausalLM.from_pretrained(MODEL, {
    device: 'webgpu', dtype: 'q4f16',
    progress_callback: i => { if (i.status === 'progress') { files.set(i.file, i.loaded); let loaded = 0; files.forEach(x => { loaded += x; }); postMessage({ type: 'progress', loaded }); } },
  });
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
