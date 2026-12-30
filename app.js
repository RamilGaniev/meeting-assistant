import { capture, canCaptureCall } from './capture.js';
import { clock, isEcho, joinPieces, LANGS, soften, speakerKey, speakerName, toParagraphs, toText } from './text.js';
import { speakerAt } from './diarize.js';
import * as store from './store.js';
import * as tr from './translate.js';

const $ = id => document.getElementById(id);
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const COLORS = ['light-dark(#1d4fb8,#8fb2ff)', 'light-dark(#a3420a,#ffb27d)', 'light-dark(#7a2f8f,#dba0ee)', 'light-dark(#8a6400,#e6c262)', 'light-dark(#a8235a,#ff9cc0)', 'light-dark(#2d6b1f,#9bd58b)', 'light-dark(#00687a,#7fd3e4)', 'light-dark(#5b5b5b,#c4c4c4)'];
const color = key => key === 'me' ? 'var(--brand)' : COLORS[+key.slice(1) % COLORS.length];
const MODEL_BYTES = 39.2e6, PRECISE_BYTES = 1075e6;

let meetings = [], current = null, session = null, view = localStorage.view || 'both', turns = [], playerUrl = null, pip = null;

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
const engine = connect('lite.js', onEngine);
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

// ——— Модель
let loaded = null;
const loadModel = () => loaded ??= (async () => {
  $('model').hidden = false; $('modelText').textContent = 'Готовлю распознавание…';
  await Promise.all([engine.ask({ type: 'load' }), ears.ask({ type: 'load' }), voices.ask({ type: 'load' }).catch(() => {})]);
  localStorage.lite = '1';
})().catch(e => { loaded = null; throw e; }).finally(() => { $('model').hidden = true; });

const megabytes = (n, all) => `${Math.round(Math.min(n, all) / 1e6)} из ${Math.round(all / 1e6)} МБ`;
function onEngine(d) {
  if (d.type === 'progress') {
    const text = d.loaded < MODEL_BYTES * .99 && !localStorage.lite ? `Скачиваю распознавание: ${megabytes(d.loaded, MODEL_BYTES)}. Это нужно один раз. Не закрывай страницу.` : 'Запускаю распознавание…';
    $('modelBar').value = Math.min(1, d.loaded / MODEL_BYTES); $('modelText').textContent = text;
    if (session?.live) $('lag').textContent = text; else if (!$('work').hidden) work(text);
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
      if ($('translate').checked) { queueTranslation(m, seg); if (session.live) refine(m, [seg]); }
    }
    m.segments.sort((a, b) => a.start - b.start);
    $('draft').hidden = true; touch(m); render();
  }
  if (d.type === 'partial') { $('draft').hidden = current !== m; $('draft').textContent = d.text; }
  if (d.type === 'backlog') { session.lag = d.seconds; $('lag').textContent = d.seconds > 30 ? `Текст отстаёт на ${clock(d.seconds)}. Запись идёт полностью.` : ''; if (session.finishing) work(d.seconds ? `Дописываю текст, осталось ${clock(d.seconds)} звука.` : 'Проверяю голоса…'); }
  if (d.type === 'problem') notice('Часть речи не распознана. После встречи нажми «Ещё», затем «Расшифровать заново».');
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
    try { const r = await tr.translate(source); if (s.text === source && s.by !== 'mt') { s.tr = soften(source, r.text); s.by = r.by; } }
    catch { s.failed = true; notice('Перевод не загрузился. Проверь интернет и нажми «Ещё», затем «Перевести заново».'); }
    touch(m); if (m === current) render();
  }
}

// ——— Точный перевод. Черновик виден сразу, точный заменяет его через пару секунд. Работает на видеокарте.
const phone = /iPhone|iPad|Android|Mobi/i.test(navigator.userAgent) || navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1;
const fine = []; let strong = false, broken = false, refining = null, mtReady = null;
const mt = connect('mt.js', d => { if (d.type === 'progress' && !localStorage.precise) { $('warmBar').value = Math.min(1, d.loaded / PRECISE_BYTES); $('warmText').textContent = `Скачиваю: ${megabytes(d.loaded, PRECISE_BYTES)}. Это нужно один раз. Не закрывай страницу.`; } });
const loadMt = () => mtReady ??= mt.ask({ type: 'load' }).then(() => { localStorage.precise = '1'; }).catch(e => { mtReady = null; mt.stop(); throw e; });
const canRefine = () => strong && !broken && !!localStorage.precise && $('precise').checked;
// Модель занимает больше гигабайта памяти, поэтому без дела её не держим.
const restMt = () => { if (!session && !refining && localStorage.precise) { mt.stop(); mtReady = null; } };
function refine(m, list) {
  if (!canRefine()) return;
  for (const s of list) if (s.lang !== 'ru' && !s.fixed && s.by !== 'mt') fine.push([m, s]);
  refining ??= runRefine().finally(() => { refining = null; restMt(); });
}
async function runRefine() {
  try {
    if (!session && fine.length) work('Запускаю точный перевод…');
    await loadMt();
    while (fine.length && canRefine()) {
      // Во время звонка важнее свежая фраза. Пропущенные догоняем потом.
      const [m, s] = session?.live ? fine.pop() : fine.shift(), at = m.segments.indexOf(s), source = s.text;
      if (m.deleted || at < 0 || s.fixed || s.by === 'mt') continue;
      if (!session && current === m) work(`Уточняю перевод, осталось фраз: ${fine.length + 1}`);
      const text = await mt.ask({ type: 'translate', text: source, before: m.segments.slice(Math.max(0, at - 4), at).map(x => x.text).join(' ').slice(-500), terms: m.terms || '' });
      if (text && s.text === source && !s.fixed) { s.tr = soften(source, text); s.by = 'mt'; s.failed = false; }
      touch(m); if (m === current) render();
    }
  } catch (e) {
    console.warn('Точный перевод:', e.message); broken = true; fine.length = 0; mt.stop(); mtReady = null; if (current) resumeTranslation(current);
    notice('Точный перевод не запустился, остаётся черновой. Чтобы попробовать ещё раз, обнови страницу.');
  } finally { fine.length = 0; if (!session) work(''); }
}
function showWarm() { const have = !!localStorage.precise; $('warmBox').hidden = !strong || have; $('preciseRow').hidden = !strong || !have; }
$('warm').onclick = async () => {
  $('warm').disabled = true; $('warmBar').hidden = false; $('warmText').textContent = 'Скачиваю…';
  try { await loadMt(); if (session) refine(session.meeting, session.meeting.segments); restMt(); }
  catch (e) { console.warn('Точный перевод:', e.message); $('warmText').textContent = 'Загрузка остановилась. Проверь интернет и нажми ещё раз: она продолжится с того же места. Черновой перевод работает и без этого.'; }
  $('warm').disabled = false; $('warmBar').hidden = true; showWarm();
};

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
  await engine.ask({ type: 'start', language: $('language').value, terms: $('terms').value }); ears.send({ type: 'start' }); voices.send({ type: 'start' });
}
const prepareTranslation = () => $('translate').checked && $('language').value !== 'ru' && tr.prepare(showTranslationLoad);
function showTranslationLoad(p) { $('trText').hidden = p >= 1; $('trText').textContent = $('lag').textContent = p < 1 ? `Загружаю перевод: ${Math.round(p * 100)}%` : ''; }

async function record() {
  const call = mode() === 'call'; notice(''); $('go').disabled = true; prepareTranslation();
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
    await loadModel(); await engine.ask({ type: 'start', language: $('language').value, terms: $('terms').value }); ears.send({ type: 'start' }); voices.send({ type: 'start' }); $('lag').textContent = '';
    ready = true; for (const [s, a] of early.splice(0)) hear(s, a);
    if (meeting.translate && $('language').value !== 'ru') refine(meeting, []);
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
  const live = !!session.rec;
  try { if (loaded) { await loaded; await ears.ask({ type: 'stop' }); await engine.ask({ type: 'below', limit: 0 }); await voices.ask({ type: 'stop' }).catch(() => {}); } }
  catch (e) { notice('Не всё удалось расшифровать: ' + e.message); }
  session = null; touch(meeting); await flushSave();
  if (current === meeting) { const text = $('notice').textContent; show(meeting); notice(text); } else renderList();
  if (meeting.translate && canRefine()) { meeting.segments = joinPieces(meeting.segments, live ? 0 : 600); touch(meeting); if (current === meeting) render(true); refine(meeting, meeting.segments); }
  restMt();
}

async function transcribeFile(blob, meeting, split) {
  const abort = new AbortController(); notice('');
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
$('retranslate').onclick = () => {
  $('more').open = false; current.translate = true;
  for (const s of current.segments) if (!s.fixed) s.by = '';
  if (canRefine()) return refine(current, current.segments);
  tr.prepare(showTranslationLoad); for (const s of current.segments) if (s.lang !== 'ru' && !s.fixed) { s.tr = ''; s.failed = false; queueTranslation(current, s); } draw();
};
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
$('precise').checked = localStorage.fine !== 'off'; $('precise').onchange = () => { localStorage.fine = $('precise').checked ? 'on' : 'off'; };
for (const id of ['language', 'terms']) { $(id).value = localStorage['set-' + id] ?? $(id).value; $(id).onchange = () => { localStorage['set-' + id] = $(id).value; }; }

// ——— Старт
try { meetings = await store.all(); } catch { notice('Хранилище браузера недоступно. Открой сайт в обычном окне, не в режиме инкогнито.'); }
// Раньше сайт скачивал большую модель распознавания. Она больше не нужна, освобождаем место на диске.
if (localStorage.model) caches.open('transformers-cache').then(async c => {
  for (const q of await c.keys()) if (/whisper-large-v3-turbo/.test(q.url)) await c.delete(q);
  delete localStorage.model;
}).catch(() => {});
// Точному переводу нужна видеокарта с shader-f16. На телефоне ему не хватит памяти.
if (!phone) navigator.gpu?.requestAdapter().then(a => { strong = !!a?.features.has('shader-f16'); showWarm(); }).catch(() => {});
if (!canCaptureCall()) document.querySelector('[value=room]').checked = true;
show(null);
