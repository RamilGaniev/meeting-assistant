import { capture, canCaptureCall } from './capture.js';
import { clock, isEcho, joinPieces, LANGS, soften, speakerKey, speakerName, toParagraphs, toText } from './text.js';
import { speakerAt } from './diarize.js';
import * as store from './store.js';
import * as tr from './translate.js';

const $ = id => document.getElementById(id);
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const COLORS = ['light-dark(#1d4fb8,#8fb2ff)', 'light-dark(#a3420a,#ffb27d)', 'light-dark(#7a2f8f,#dba0ee)', 'light-dark(#8a6400,#e6c262)', 'light-dark(#a8235a,#ff9cc0)', 'light-dark(#2d6b1f,#9bd58b)', 'light-dark(#00687a,#7fd3e4)', 'light-dark(#5b5b5b,#c4c4c4)'];
const color = key => key === 'me' ? 'var(--brand)' : COLORS[+key.slice(1) % COLORS.length];
const MODEL_BYTES = 572e6, LITE_BYTES = 39.2e6, PRECISE_BYTES = 1084e6;

let warming = '', meetings = [], current = null, session = null, view = localStorage.view || 'both', turns = [], playerUrl = null, pip = null;

// ——— Связь с фоновыми процессами
function connect(file, onMessage) {
  let worker, n = 0; const wait = new Map();
  const start = () => {
    worker = new Worker(file, { type: 'module' });
    worker.onmessage = ({ data }) => {
      if (data.type !== 'done') return onMessage(data);
      const w = wait.get(data.id); wait.delete(data.id);
      if (w) data.error ? w[1](Error(data.error)) : w[0](data.value);
    };
    worker.onerror = e => { wait.forEach(w => w[1](Error(e.message || 'Модуль не запустился.'))); wait.clear(); worker = null; };
  };
  return {
    stop() { worker?.terminate(); worker = null; wait.forEach(w => w[1](Error('Остановлено.'))); wait.clear(); },
    send(msg, transfer = []) { if (!worker) start(); worker.postMessage(msg, transfer); },
    ask(msg, transfer = []) { if (!worker) start(); return new Promise((ok, no) => { wait.set(++n, [ok, no]); worker.postMessage({ ...msg, id: n }, transfer); }); },
  };
}
const full = connect('engine.js', d => onEngine(d, full)), light = connect('lite.js', d => onEngine(d, light));
let engine = light;
const ears = connect('ears.js', d => engine.send(d, [d.audio.buffer])), voices = connect('voices.js', d => { if (d.type === 'turns') { turns = d.turns; applySpeakers(); } });

function notice(text) { $('notice').hidden = !text; $('notice').textContent = text || ''; if (text) $('notice').scrollIntoView({ block: 'nearest' }); }
function work(text) { $('work').hidden = !text; $('work').textContent = text || ''; }
function ask(title, text, yes, value) {
  const d = $('dialog'), form = d.firstElementChild;
  form.querySelector('h2').textContent = title; form.querySelector('p').textContent = text; form.querySelector('[value=yes]').textContent = yes;
  form.querySelector('input')?.remove();
  let input; if (value !== undefined) { input = el('input'); input.value = value; input.maxLength = 60; input.setAttribute('aria-label', title); form.querySelector('p').after(input); }
  d.returnValue = ''; d.showModal(); input?.select();
  return new Promise(r => { d.onclose = () => r(d.returnValue === 'yes' ? (input ? input.value.trim() : true) : null); });
}

// ——— Сохранение
let saveTimer; const dirty = new Set();
function touch(m = current) { dirty.add(m); clearTimeout(saveTimer); saveTimer = setTimeout(flushSave, 800); }
async function flushSave() {
  clearTimeout(saveTimer);
  for (const m of [...dirty]) { dirty.delete(m); if (m.deleted || m.demo) continue; try { await store.save(m); } catch { notice('Не удалось сохранить встречу. Проверь свободное место на диске.'); } }
}
addEventListener('pagehide', flushSave);
document.addEventListener('visibilitychange', () => { if (document.hidden) flushSave(); });

// ——— Модель. Быстрая (TinyASR) готова за секунды и работает везде. Точная (Whisper) включается, если её скачали.
let loaded = null, broken = false, told = false;
const BROKEN = 'Точная модель не запустилась, текст сделала быстрая. Чтобы попробовать ещё раз, обнови страницу.';
const phone = /iPhone|iPad|Android|Mobi/i.test(navigator.userAgent) || navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1;
// Точным моделям нужна видеокарта с shader-f16. На телефоне им не хватит памяти.
const strong = (async () => !phone && !new URLSearchParams(location.search).has('lite') && !!(await navigator.gpu?.requestAdapter())?.features.has('shader-f16'))().catch(() => false);
let isStrong = false;
const helpers = () => [ears.ask({ type: 'load' }), voices.ask({ type: 'load' }).catch(() => {})];
const loadModel = () => loaded ??= (async () => {
  engine = localStorage.model && !broken && await strong ? full : light;
  $('model').hidden = false; $('modelText').textContent = 'Готовлю распознавание…';
  try { await Promise.all([engine.ask({ type: 'load' }), ...helpers()]); }
  catch (e) {
    if (engine === light) throw e;
    broken = true; full.stop(); engine = light; await Promise.all([light.ask({ type: 'load' }), ...helpers()]);
    notice(BROKEN);
  }
  if (engine === light) localStorage.lite = '1';
  if (!warming) $('model').hidden = true;
})().catch(e => { loaded = null; if (!warming) $('model').hidden = true; throw e; });
// Точную модель докачали: со следующей встречи работает она.
function upgrade() { if (engine === light && loaded && localStorage.model && !broken && isStrong && !session) { light.stop(); loaded = null; } }

const megabytes = (n, all) => `${Math.round(Math.min(n, all) / 1e6)} из ${Math.round(all / 1e6)} МБ`;
function onEngine(d, from) {
  if (d.type === 'progress') {
    const all = from === full ? MODEL_BYTES : LITE_BYTES, known = localStorage[from === full ? 'model' : 'lite'];
    const text = d.loaded < all * .99 && !known ? `Скачиваю ${from === full ? 'точную модель распознавания' : 'распознавание'}: ${megabytes(d.loaded, all)}. Это нужно один раз. Не закрывай страницу.` : 'Запускаю распознавание…';
    if (from === full || !warming) { $('modelBar').value = Math.min(1, d.loaded / all); $('modelText').textContent = text; }
    if (from === engine && session?.live) $('lag').textContent = text; else if (from === engine && !$('work').hidden) work(text);
    return;
  }
  if (!session) return;
  const m = session.meeting;
  if (d.type === 'segments') {
    for (const s of d.segments) {
      const seg = { id: crypto.randomUUID(), source: d.source, lang: d.lang, ...s, speaker: d.source === 'me' ? null : speakerAt(turns, s.start, s.end) };
      if (seg.source === 'me' && session.call && isEcho(seg, m.segments.filter(x => x.source !== 'me'))) continue;
      if (seg.source !== 'me' && session.call) m.segments = m.segments.filter(x => x.source !== 'me' || !isEcho(x, [seg]));
      m.segments.push(seg);
      if ($('translate').checked) queueTranslation(m, seg);
    }
    m.segments.sort((a, b) => a.start - b.start);
    $('draft').hidden = true; touch(m); render();
  }
  if (d.type === 'partial') { $('draft').hidden = current !== m; $('draft').textContent = d.text; }
  if (d.type === 'backlog') { session.lag = d.seconds; $('lag').textContent = d.seconds > 30 ? `Текст отстаёт на ${clock(d.seconds)}. Запись идёт полностью.` : ''; if (session.finishing) work(d.seconds ? `Дописываю текст, осталось ${clock(d.seconds)} звука.` : 'Проверяю голоса…'); }
  if (d.type === 'problem') notice('Часть речи не распознана. После встречи нажми «Ещё», затем «Расшифровать заново».');
}

// ——— Точный перевод после встречи. Модель большая, поэтому на это время распознавание выгружаем из памяти.
let improving = null;
const mt = connect('mt.js', d => {
  if (d.type !== 'progress') return;
  const text = d.loaded < PRECISE_BYTES * .99 && !localStorage.precise ? `Скачиваю модель точного перевода: ${Math.round(d.loaded / 1e6)} из ${Math.round(PRECISE_BYTES / 1e6)} МБ. Это нужно один раз. Не закрывай страницу.` : 'Запускаю точный перевод…';
  if (warming === 'mt') { $('model').hidden = false; $('modelText').textContent = text; $('modelBar').value = Math.min(1, d.loaded / PRECISE_BYTES); } else if (improving && improving === current) work(text);
});
// Точные модели скачиваем по кнопке и не держим в памяти вместе: на ноутбуке с 8 ГБ им тесно.
function stopWarm() { if (warming === 'mt') { mt.stop(); endWarm(); } }
function endWarm() { warming = ''; $('model').hidden = true; $('warm').disabled = false; showWarm(); }
function showWarm() {
  const ready = localStorage.model && localStorage.precise;
  $('warmBox').hidden = isStrong && ready; $('warm').hidden = !isStrong;
  $('warmText').textContent = isStrong ? 'Сейчас работает быстрая модель. С точными текст и перевод лучше. Скачать нужно 1,7 ГБ, один раз. Страницу не закрывай.' : 'На этом устройстве работает быстрая модель. Точные здесь не запустятся, им нужен MacBook с чипом Apple или ноутбук с новой видеокартой.';
}
async function warm() {
  if (session || improving) return notice('Сначала дождись, пока закончится работа с текущей встречей.');
  notice(''); prepareTranslation(); $('warm').disabled = true;
  try {
    if (!localStorage.model) { warming = 'whisper'; $('model').hidden = false; $('modelText').textContent = 'Скачиваю точную модель распознавания…'; await full.ask({ type: 'load' }); localStorage.model = '1'; full.stop(); upgrade(); }
    if (!localStorage.precise && !session) { warming = 'mt'; engine.stop(); loaded = null; await mt.ask({ type: 'load' }); localStorage.precise = '1'; mt.stop(); }
  } catch (e) { if (e.message !== 'Остановлено.') notice('Не получилось скачать: ' + e.message + ' Быстрая модель работает и без этого.'); }
  finally { if (warming) endWarm(); }
}
function stopPrecise() { stopWarm(); if (improving) { improving = null; mt.stop(); work(''); if (current) draw(); } }
async function precise(m, auto) {
  if (session) return notice('Сначала дождись конца текущей встречи.');
  if (warming) return auto || notice('Сначала дождись, пока скачаются точные модели.');
  if (editing && current === m) return notice('Сначала сохрани правку, затем запусти точный перевод.');
  if (improving) { const same = improving === m; stopPrecise(); if (same) return; }
  improving = m; if (!auto) notice(''); if (current === m) { draw(); work('Готовлю точный перевод…'); }
  for (let i = pending.length; i--;) if (pending[i][0] === m) pending.splice(i, 1);
  engine.stop(); loaded = null;
  try {
    await mt.ask({ type: 'load' }); localStorage.precise = '1';
    m.segments = joinPieces(m.segments); m.translate = true;
    const todo = m.segments.filter(s => s.lang !== 'ru' && !s.fixed);
    for (const [i, s] of todo.entries()) {
      if (!m.segments.includes(s)) continue;
      if (current === m) work(`Перевожу точно: ${i + 1} из ${todo.length}`);
      const at = m.segments.indexOf(s), before = m.segments.slice(Math.max(0, at - 4), at).map(x => x.text).join(' ').slice(-500), source = s.text;
      const text = await mt.ask({ type: 'translate', text: source, before, terms: m.terms || '' });
      if (improving !== m || m.deleted) return;
      if (text && s.text === source) { s.tr = soften(source, text); s.by = 'mt'; s.failed = false; }
      touch(m); if (current === m) render();
    }
  } catch (e) { if (improving === m) notice('Точный перевод не получился: ' + e.message); }
  finally { if (improving === m) stopPrecise(); }
}

function applySpeakers() {
  if (!session) return;
  let changed = false;
  for (const s of session.meeting.segments) if (s.source !== 'me' && !s.fixed) { const k = speakerAt(turns, s.start, s.end); if (k !== null && k !== s.speaker) { s.speaker = k; changed = true; } }
  if (changed) { touch(session.meeting); render(); }
}

// ——— Перевод по очереди, чтобы не тормозить распознавание
const pending = []; let translating = null, active = null;
function queueTranslation(m, s) { if (s.lang !== 'ru') { pending.push([m, s]); translating ??= runTranslation().finally(() => { translating = null; }); } }
// Страницу могли закрыть раньше, чем перевод закончился.
function resumeTranslation(m) {
  if (!m.translate || session?.meeting === m) return;
  const rest = m.segments.filter(s => s.lang !== 'ru' && !s.tr && !s.failed && !s.fixed && !pending.some(p => p[1] === s) && s !== active);
  if (rest.length) { tr.prepare(showTranslationLoad); rest.forEach(s => queueTranslation(m, s)); }
}
async function runTranslation() {
  while (pending.length) {
    const [m, s] = pending.shift(), source = s.text; active = s;
    if (m.deleted || !m.segments.includes(s)) continue;
    try { const r = await tr.translate(source); if (s.text === source) { s.tr = soften(source, r.text); s.by = r.by; } }
    catch { s.failed = true; notice('Перевод не загрузился. Проверь интернет и нажми «Ещё», затем «Перевести заново».'); }
    touch(m); if (m === current) render();
  }
}

// ——— Экран
function show(m) {
  current = m; notice(''); $('setup').hidden = !!m; $('meeting').hidden = !m; $('more').open = false;
  $('draft').hidden = true; $('transcript').replaceChildren(); nodes = []; editing = null;
  if (playerUrl) URL.revokeObjectURL(playerUrl); playerUrl = null; $('player').hidden = true; $('player').removeAttribute('src');
  if (m) {
    $('name').value = m.title; $('summary').value = m.summary || ''; $('notes').value = m.notes || '';
    $('live').hidden = !(session?.live && session.meeting === m); $('extra').hidden = !$('live').hidden;
    if (session?.meeting !== m) { work(''); store.audio(m.id).then(b => { if (!b || current !== m) return; playerUrl = URL.createObjectURL(b); $('player').src = playerUrl; $('player').hidden = false; }); }
    resumeTranslation(m); render(true);
  } else setMode();
  renderList(); scrollTo(0, 0);
}

function renderList() {
  const q = $('search').value.trim().toLowerCase();
  const hit = m => !q || [m.title, m.notes, m.summary, ...Object.values(m.names || {}), ...m.segments.flatMap(s => [s.text, s.tr])].some(t => t?.toLowerCase().includes(q));
  const found = meetings.filter(hit).sort((a, b) => b.created - a.created);
  $('list').replaceChildren(...found.map(m => {
    const b = el('button'); b.append(el('span', '', m.title), el('small', '', new Date(m.created).toLocaleDateString('ru-RU', { day: 'numeric', month: 'short' }) + ', ' + clock(m.duration)));
    if (m === current) b.setAttribute('aria-current', 'true'); b.onclick = () => show(m); return b;
  }));
  if (!found.length) $('list').append(el('p', '', q ? 'Ничего не нашлось.' : 'Здесь появятся сохранённые встречи.'));
}

let nodes = [], frame = 0, editing = null;
// Таймер, а не requestAnimationFrame: тот останавливается, когда поверх браузера лежит окно Teams.
function render(now) { if (now) return draw(); frame ||= setTimeout(() => { frame = 0; draw(); }, 100); }
function draw() {
  const m = current; if (!m) return;
  const langs = [...new Set(m.segments.map(s => LANGS[s.lang]))].filter(Boolean).join(', ').toLowerCase();
  $('meta').textContent = [new Date(m.created).toLocaleString('ru-RU', { dateStyle: 'long', timeStyle: 'short' }), clock(m.duration), langs].filter(Boolean).join(' · ');
  const keys = [...new Set(m.segments.map(speakerKey))];
  $('people').replaceChildren(...keys.map(k => { const b = el('button', 'who', speakerName(m, k)); b.style.setProperty('--c', color(k)); b.title = 'Изменить имя'; b.onclick = () => rename(k); return b; }));
  $('transcript').className = 'v-' + view;
  $('views').querySelectorAll('button').forEach(b => b.setAttribute('aria-pressed', b.dataset.view === view));
  $('precise').textContent = improving === m ? 'Остановить перевод' : 'Точный перевод'; $('precise').hidden = !isStrong || m.demo || session?.meeting === m || !m.segments.some(s => s.lang !== 'ru');
  const near = innerHeight + scrollY > document.body.scrollHeight - 160, ps = toParagraphs(m.segments);
  ps.forEach((p, i) => {
    const sig = JSON.stringify([p.key, speakerName(m, p.key), p.items.map(s => [s.id, s.text, s.tr, s.failed])]);
    if (nodes[i]?.sig === sig || editing && nodes[i]?.box === editing) return;
    const box = paragraph(m, p);
    nodes[i] ? nodes[i].box.replaceWith(box) : $('transcript').append(box);
    nodes[i] = { sig, box, p };
  });
  nodes.splice(ps.length).forEach(n => n.box.remove());
  if (!ps.length) { if (!$('transcript').firstChild) $('transcript').append(el('p', 'fine', session?.meeting === m ? 'Жду речь…' : 'В этой встрече пока нет текста.')); }
  else $('transcript').querySelector(':scope>.fine')?.remove();
  if (session?.live && near) scrollTo(0, document.body.scrollHeight);
  drawPip();
}
const translated = p => p.items.map(s => s.lang === 'ru' ? s.text : s.tr || '').join(' ').trim();
function paragraph(m, p) {
  const box = el('div', 'p'), side = el('aside'), who = el('button', 'who', speakerName(m, p.key)), time = el('time', '', clock(p.start)), edit = el('button', 'edit', 'Исправить');
  box.style.setProperty('--c', color(p.key)); who.onclick = () => rename(p.key); time.onclick = () => { if (!$('player').hidden) { $('player').currentTime = p.start; $('player').play(); } };
  edit.onclick = () => editParagraph(m, p, box); side.append(who, time, edit);
  const t = translated(p), wait = p.items.some(s => s.lang !== 'ru' && !s.tr && !s.failed) && pending.length + (translating ? 1 : 0);
  box.append(side, el('p', 'orig', p.items.map(s => s.text).join(' ')), el('p', 'tr' + (t ? '' : ' none'), t || (wait ? 'Перевожу…' : 'Нет перевода')));
  return box;
}
function editParagraph(m, p, box) {
  if (editing) return; editing = box;
  const a = el('textarea'), b = el('textarea'), row = el('div', 'actions'), ok = el('button', 'main', 'Сохранить'), no = el('button', 'quiet', 'Отмена'), who = el('select');
  a.value = p.items.map(s => s.text).join(' '); b.value = translated(p); a.setAttribute('aria-label', 'Оригинал'); b.setAttribute('aria-label', 'Перевод'); who.setAttribute('aria-label', 'Кто говорит');
  const keys = [...new Set([...m.segments.map(speakerKey), 'me'])]; who.append(...keys.map(k => new Option(speakerName(m, k), k, false, k === p.key)), new Option('Новый человек', 's' + (Math.max(-1, ...keys.filter(k => k !== 'me').map(k => +k.slice(1))) + 1))); who.style.width = 'auto';
  row.append(who, ok, no); box.append(row); box.querySelector('.orig').replaceWith(a); box.querySelector('.tr').replaceWith(b); a.focus();
  const close = () => { const i = nodes.findIndex(n => n.box === box); editing = null; if (i >= 0) nodes[i].sig = ''; draw(); };
  no.onclick = close;
  ok.onclick = () => {
    const first = p.items[0], textChanged = a.value.trim() !== p.items.map(s => s.text).join(' '), trChanged = b.value.trim() !== translated(p);
    const s = { ...first, id: crypto.randomUUID(), text: a.value.trim(), tr: b.value.trim(), end: p.end, fixed: true, source: who.value === 'me' ? 'me' : 'them', speaker: who.value === 'me' ? null : +who.value.slice(1) };
    m.segments = m.segments.filter(x => !p.items.includes(x)); if (s.text) m.segments.push(s); m.segments.sort((x, y) => x.start - y.start);
    if (textChanged && !trChanged && s.lang !== 'ru') { s.tr = ''; queueTranslation(m, s); }
    touch(m); close();
  };
}
async function rename(key) {
  const m = current, others = [...new Set(m.segments.map(speakerKey))].filter(k => k !== key);
  const name = await ask('Как зовут этого человека?', 'Если ввести имя, которое уже есть в этой встрече, реплики объединятся.', 'Сохранить', m.names?.[key] || '');
  if (!name) return;
  const same = others.find(k => speakerName(m, k).toLowerCase() === name.toLowerCase());
  if (same) { for (const s of m.segments) if (speakerKey(s) === key) { s.source = same === 'me' ? 'me' : 'them'; s.speaker = same === 'me' ? null : +same.slice(1); s.fixed = true; } }
  else m.names = { ...m.names, [key]: name };
  touch(m); draw(); renderList();
}

// ——— Окошко с переводом поверх Teams и Zoom
async function togglePip() {
  if (pip) { pip.close(); return; }
  try { pip = await documentPictureInPicture.requestWindow({ width: 460, height: 260 }); } catch { notice('Браузер не открыл окно поверх остальных.'); return; }
  const css = pip.document.createElement('style'); css.textContent = 'body{margin:0;padding:14px 16px;background:#131615;color:#fff;font:18px/1.4 system-ui;display:flex;flex-direction:column;justify-content:flex-end;height:100vh;overflow:hidden;box-sizing:border-box}p{margin:6px 0}b{color:#7cc4b7}p:not(:last-child){opacity:.65}';
  pip.document.head.append(css); pip.addEventListener('pagehide', () => { pip = null; }); drawPip();
}
function drawPip() {
  if (!pip || !session) return;
  const m = session.meeting;
  pip.document.body.replaceChildren(...m.segments.slice(-4).map(s => { const p = pip.document.createElement('p'), b = pip.document.createElement('b'); b.textContent = speakerName(m, speakerKey(s)) + ': '; p.append(b, view === 'orig' ? s.text : s.lang === 'ru' ? s.text : s.tr || s.text); return p; }));
}

// ——— Запись
const mode = () => document.querySelector('[name=mode]:checked').value;
function setMode() {
  $('how').hidden = mode() !== 'call'; $('go').textContent = mode() === 'file' ? 'Выбрать файл' : 'Начать запись';
  if (!canCaptureCall() && mode() === 'call') notice('Звук звонка умеют записывать только Chrome и Edge на компьютере. Здесь доступны микрофон и готовые записи.'); else notice('');
}
const PROBLEMS = {
  'share-cancelled': 'Запись не началась: доступ к экрану не дан. Нажми «Начать запись» ещё раз и выбери «Весь экран». Если окно выбора не появилось, разреши Chrome запись экрана в настройках macOS.',
  'share-failed': 'Браузер не смог получить звук звонка. Перезапусти Chrome и попробуй снова.',
  'no-call-audio': 'Звук звонка не передан. Начни ещё раз и включи переключатель звука внизу окна выбора.',
  'no-mic': 'Нет доступа к микрофону. Разреши его в настройках браузера.',
};
const blank = title => ({ id: crypto.randomUUID(), title: title || 'Встреча ' + new Date().toLocaleString('ru-RU', { day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' }), auto: !title, created: Date.now(), duration: 0, segments: [], names: {}, notes: '', summary: '' });

async function begin(meeting, extra) {
  session = { meeting, lag: 0, ...extra }; turns = [];
  await engine.ask({ type: 'start', language: $('language').value, terms: $('terms').value }); ears.send({ type: 'start', every: engine === light ? 31 : 62 }); voices.send({ type: 'start' });
}
const prepareTranslation = () => $('translate').checked && $('language').value !== 'ru' && tr.prepare(showTranslationLoad);
function showTranslationLoad(p) { $('trText').hidden = p >= 1; $('trText').textContent = $('lag').textContent = p < 1 ? `Загружаю перевод: ${Math.round(p * 100)}%` : ''; }

async function record() {
  const call = mode() === 'call'; notice(''); $('go').disabled = true; stopPrecise(); prepareTranslation();
  let n = 0, quiet = 0, meeting = blank($('title').value.trim());
  const early = []; let ready = false;
  const hear = (source, samples) => {
    if (!ready) { early.push([source, samples]); return; }
    if (source === 'them') { const copy = samples.slice(); voices.send({ type: 'audio', samples: copy }, [copy.buffer]); }
    ears.send({ type: 'audio', source, samples }, [samples.buffer]);
  };
  try {
    const rec = await capture({
      call, mic: true, onAudio: hear, onChunk: blob => store.addAudio(meeting.id, n++, blob).catch(() => notice('Не хватает места: звук больше не сохраняется.')),
      onLevel(a, b) {
        const w = x => Math.min(100, Math.sqrt(x) * 220) + '%'; $('themLevel').style.width = w(call ? a : b); $('meLevel').style.width = w(b);
        quiet = (call ? a : b) < 1e-5 ? quiet + 1 : 0; if (quiet === 120) notice(call ? 'Полминуты нет звука звонка. Если собеседники говорят, начни запись заново и включи звук системы.' : 'Микрофон молчит. Проверь, что он включён.');
        meeting.duration = rec?.seconds() || 0; $('timer').textContent = clock(meeting.duration);
      },
      onEnded(kind) { if (kind === 'call') finish('Доступ к звуку звонка закрыт. Запись сохранена.'); },
    });
    meeting.split = call; meeting.translate = $('translate').checked; meeting.terms = $('terms').value; session = { meeting, live: true, call, rec, lag: 0 }; meetings.push(meeting); await store.save(meeting);
    $('themLabel').textContent = call ? 'Звонок' : 'Микрофон'; $('meMeter').hidden = !call || !rec.hasMic; $('pip').hidden = !('documentPictureInPicture' in window); $('live').classList.remove('paused'); $('pause').textContent = 'Пауза';
    show(meeting); if (call && !rec.hasMic) notice('Микрофон недоступен. Записываю только собеседников.');
    lock();
    await loadModel(); await engine.ask({ type: 'start', language: $('language').value, terms: $('terms').value }); ears.send({ type: 'start', every: engine === light ? 31 : 62 }); voices.send({ type: 'start' }); $('lag').textContent = '';
    ready = true; for (const [s, a] of early.splice(0)) hear(s, a);
  } catch (e) {
    if (session?.live) notice('Звук пишется, но текста не будет: ' + e.message + ' После встречи его можно расшифровать.'); else notice(PROBLEMS[e.code] || e.message);
  } finally { $('go').disabled = false; }
}

let wake; const lock = async () => { try { wake = await navigator.wakeLock.request('screen'); } catch { /* не критично */ } };
document.addEventListener('visibilitychange', () => { if (!document.hidden && session?.live) lock(); });
addEventListener('beforeunload', e => { if (session) e.preventDefault(); });

async function finish(message) {
  if (!session?.live) return;
  const { rec, meeting } = session; session.live = false; session.finishing = true;
  $('live').hidden = true; $('extra').hidden = false; pip?.close(); wake?.release().catch(() => {}); work('Дописываю текст…');
  meeting.duration = rec.seconds(); await rec.stop();
  await complete(meeting); if (message) notice(message);
}
async function complete(meeting) {
  try { if (loaded) { await loaded; await ears.ask({ type: 'stop' }); await engine.ask({ type: 'below', limit: 0 }); await voices.ask({ type: 'stop' }).catch(() => {}); } }
  catch (e) { notice('Не всё удалось расшифровать: ' + e.message); }
  session = null; upgrade(); touch(meeting); await flushSave();
  if (current === meeting) { const text = $('notice').textContent || (broken && !told ? BROKEN : ''); told ||= broken; show(meeting); notice(text); } else renderList();
  // Кто один раз скачал точный перевод, дальше получает его сам.
  if (isStrong && localStorage.precise && meeting.translate && meeting.segments.some(s => s.lang !== 'ru')) precise(meeting, true);
}

async function transcribeFile(blob, meeting, split) {
  const abort = new AbortController(); notice(''); stopPrecise();
  const old = meeting.segments;
  try {
    if (!loaded) work('Готовлю распознавание…');
    await loadModel();
    meeting.segments = []; await begin(meeting, { call: split, finishing: true }); show(meeting); work('Читаю запись…');
    const { readAudio } = await import('./files.js');
    meeting.duration = await readAudio(blob, {
      split, signal: abort.signal,
      onProgress: (s, total) => work(`Расшифровываю: ${clock(s)} из ${clock(total)}`),
      async onAudio(source, samples) {
        if (source === 'them') { const c = samples.slice(); voices.send({ type: 'audio', samples: c }, [c.buffer]); }
        await ears.ask({ type: 'audio', source, samples }, [samples.buffer]); await engine.ask({ type: 'below', limit: 60 });
      },
    });
    await complete(meeting);
  } catch (e) { session = null; if (!meeting.segments.length) meeting.segments = old; touch(meeting); work(''); notice('Не удалось расшифровать запись: ' + e.message); render(true); }
}

// ——— Кнопки
$('new').onclick = () => show(null);
$('search').oninput = renderList;
document.querySelectorAll('[name=mode]').forEach(r => { r.onchange = setMode; });
$('go').onclick = () => { if (session) return notice('Сначала дождись конца текущей встречи.'); mode() === 'file' ? (prepareTranslation(), $('file').click()) : record(); };
$('file').onchange = async () => {
  const f = $('file').files[0]; $('file').value = ''; if (!f) return;
  const m = blank($('title').value.trim() || f.name.replace(/\.[^.]+$/, '')); m.created = f.lastModified || m.created;
  m.translate = $('translate').checked; m.terms = $('terms').value; meetings.push(m); await store.save(m); await store.addAudio(m.id, 0, f); show(m); await transcribeFile(f, m, false);
};
$('warm').onclick = warm;
$('precise').onclick = () => precise(current);
$('stop').onclick = () => finish();
$('pause').onclick = () => { const on = $('live').classList.toggle('paused'); session.rec.pause(on); $('pause').textContent = on ? 'Продолжить' : 'Пауза'; };
$('pip').onclick = togglePip;
$('views').onclick = e => { if (e.target.dataset.view) { view = localStorage.view = e.target.dataset.view; draw(); } };
$('name').oninput = () => { current.title = $('name').value.trim() || 'Без названия'; touch(); renderList(); };
$('summary').oninput = () => { current.summary = $('summary').value; touch(); };
$('notes').oninput = () => { current.notes = $('notes').value; touch(); };
const flash = (b, text) => { const old = b.textContent; b.textContent = text; setTimeout(() => { b.textContent = old; }, 1600); };
const copy = async (b, text) => { try { await navigator.clipboard.writeText(text); flash(b, 'Скопировано'); } catch { notice('Браузер не дал скопировать. Используй «Скачать текст».'); } };
const download = (blob, name) => { const a = el('a'); a.href = URL.createObjectURL(blob); a.download = name.replace(/[\\/:*?"<>|]/g, ' '); a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 60000); };
$('copy').onclick = () => copy($('copy'), toText(current, view));
$('save').onclick = () => download(new Blob(['\ufeff' + toText(current, view)], { type: 'text/plain;charset=utf-8' }), current.title + '.txt');
$('ask').onclick = async () => {
  if (!await ask('Скопировать запрос?', 'Текст встречи покинет компьютер, когда ты вставишь его в ChatGPT или Claude. Проверь, что на работе это разрешено.', 'Скопировать')) return;
  copy($('ask'), 'Ниже расшифровка рабочей встречи. Сделай на русском: 1) краткие итоги, 2) принятые решения, 3) задачи: кто, что, к какому сроку, 4) открытые вопросы. Затем дай полный естественный перевод реплик на русский. Не добавляй того, чего нет в тексте. Неясные места помечай [неразборчиво].\n\n' + toText({ ...current, summary: '', notes: '' }, 'orig'));
};
$('retranslate').onclick = () => { tr.prepare(showTranslationLoad); current.translate = true; $('more').open = false; for (const s of current.segments) if (s.lang !== 'ru' && !s.fixed) { s.tr = ''; s.failed = false; queueTranslation(current, s); } draw(); };
$('again').onclick = async () => {
  const m = current; $('more').open = false; if (session) return notice('Сначала дождись конца текущей встречи.');
  const b = await store.audio(m.id); if (!b) return notice('У этой встречи нет звука.');
  if (m.segments.length && !await ask('Расшифровать заново?', 'Текущий текст и ручные правки заменятся новыми.', 'Заменить')) return;
  await transcribeFile(b, m, !!m.split);
};
$('saveAudio').onclick = async () => { const b = await store.audio(current.id); if (b) download(b, current.title + (b.type.includes('webm') ? '.webm' : b.type.includes('mp4') ? '.m4a' : '')); else notice('У этой встречи нет звука.'); };
$('delete').onclick = async () => {
  const m = current; if (session?.meeting === m) return notice('Сначала заверши запись.');
  if (!m.demo && !await ask('Удалить встречу?', 'Звук и текст удалятся с этого компьютера. Вернуть их нельзя.', 'Удалить')) return;
  m.deleted = true; await store.remove(m.id); meetings = meetings.filter(x => x !== m); show(null);
};
// У записи из браузера нет длины в файле: просим плеер дойти до конца, тогда он её узнаёт.
$('player').onloadedmetadata = () => { const p = $('player'); if (p.duration === Infinity) { p.addEventListener('timeupdate', () => { p.currentTime = 0; }, { once: true }); p.currentTime = 1e9; } };
$('player').ontimeupdate = () => { const t = $('player').currentTime; nodes.forEach(n => n.box.classList.toggle('now', !$('player').paused && t >= n.p.start && t < n.p.end)); };
$('demo').onclick = () => {
  const s = (source, speaker, start, end, lang, text, tr) => ({ id: crypto.randomUUID(), source, speaker, start, end, lang, text, tr });
  const m = { ...blank('Пример: план на квартал'), demo: true, duration: 74, names: { s0: 'Анна', s1: 'Марк' }, segments: [
    s('them', 0, 2, 12, 'en', 'Good morning, everyone. Let’s start with the delivery plan for the spring range.', 'Всем доброе утро. Начнём с плана поставок весенней коллекции.'),
    s('them', 1, 13, 27, 'en', 'We still have problems with two suppliers, but the rest is on track.', 'У нас всё ещё проблемы с двумя поставщиками, но остальное идёт по плану.'),
    s('me', null, 29, 38, 'en', 'I can call both suppliers today and share an update by Friday.', 'Я могу сегодня позвонить обоим поставщикам и до пятницы прислать новости.'),
    s('them', 0, 40, 52, 'en', 'Perfect. Then we decide on the budget next week.', 'Отлично. Тогда решение по бюджету примем на следующей неделе.')] };
  meetings = meetings.filter(x => !x.demo); meetings.push(m); show(m);
};
for (const id of ['language', 'terms']) { $(id).value = localStorage['set-' + id] ?? $(id).value; $(id).onchange = () => { localStorage['set-' + id] = $(id).value; }; }

// ——— Старт
try { meetings = await store.all(); } catch { notice('Хранилище браузера недоступно. Открой сайт в обычном окне, не в режиме инкогнито.'); }
strong.then(yes => { isStrong = yes; showWarm(); if (current) draw(); });
if (!canCaptureCall()) document.querySelector('[value=room]').checked = true;
show(null);
