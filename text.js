// Работа с текстом: чистка ошибок модели, склейка фраз, экспорт. Чистые функции.
export const LANGS = { en: 'Английский', ru: 'Русский' };

const words = s => String(s || '').toLowerCase().replace(/ё/g, 'е').match(/[\p{L}\p{N}']+/gu) || [];

// Фразы, которые модель может придумать на тишине. Удаляем, только если в отрезке нет ничего другого.
const PHANTOM = /^(?:thanks? (?:you )?(?:so much )?for watching|please subscribe.*|subtitles? by .*|субтитры .*|продолжение следует|спасибо за просмотр|редактор субтитров .*|\[?(?:music|музыка|applause)\]?)$/iu;
export const isPhantom = s => { const t = String(s || '').replace(/[.!?…♪\s]+$/u, '').trim(); return !words(t).length || PHANTOM.test(t); };

// Модель зациклилась: одна и та же фраза подряд шесть и более раз.
export function hasLoop(s) {
  const w = words(s);
  for (let n = 1; n <= 8; n++) for (let i = 0; i + n * 6 <= w.length; i++) {
    let k = 1;
    while (k < 6 && w.slice(i, i + n).every((x, j) => x === w[i + k * n + j])) k++;
    if (k === 6) return true;
  }
  return false;
}

// Переводчик изредка выдаёт брань, которой в речи не было. Такое слово закрываем пометкой.
const RUDE = /(?<!\p{L})(?:педик(?!юр|ул|еб)|пид[оа]р|(?:на|по|о|до)?ху[йеёяи](?!т)|(?:с|о|рас|на)?пизд|(?:за|на|вы|у|по|от|до|про|объ|разъ|съ|въ)?[её]б(?:ат|ал|ан|аш|уч|ут(?!\p{L})|ись|ну|ло|ля)|бля(?:д|т|(?!\p{L}))|сук[аиу](?!\p{L})|шлюх|шалав|говн|дерьм|жоп|какашк|ниггер)\p{L}*/giu;
const RUDE_EN = /\b(?:\w*fuck\w*|\w*shit\w*|bitch\w*|ass(?:es|hole\w*)?|crap\w*|damn\w*|whore\w*|slut\w*|fag\w*|dick\w*|cunt\w*|poop\w*|pussy)\b/i;
export const isRude = (source, ru) => !RUDE_EN.test(source) && new RegExp(RUDE, 'iu').test(ru);
export const soften = (source, ru) => isRude(source, ru) ? ru.replace(RUDE, '[неясно]') : ru;

export function similarity(a, b) {
  const x = words(a), y = words(b);
  if (!x.length || !y.length) return 0;
  const left = new Map();
  y.forEach(w => left.set(w, (left.get(w) || 0) + 1));
  let hit = 0;
  for (const w of x) if (left.get(w) > 0) { hit++; left.set(w, left.get(w) - 1); }
  return hit / x.length;
}

// Без наушников микрофон слышит собеседников из колонок. Такой повтор не записываем как слова владельца.
export const isEcho = (mine, theirs) => {
  const count = words(mine.text).length;
  if (count < 2) return false;
  const near = theirs.filter(t => t.end > mine.start - 2 && t.start < mine.end + 2).map(t => t.text).join(' ');
  if (count === 2) return ` ${words(near).join(' ')} `.includes(` ${words(mine.text).join(' ')} `);
  return similarity(mine.text, near) >= 0.6;
};

// Короткие куски одной мысли соединяем в предложение: так перевод получает контекст.
export function toSentences(parts) {
  const out = [];
  for (const p of parts) {
    const text = p.text.trim(), last = out.at(-1);
    if (!text) continue;
    if (last && !/[.!?…]["»”)]?$/u.test(last.text) && p.start - last.end < 1.2 && last.text.length + text.length < 420) { last.text += ' ' + text; last.end = p.end; }
    else out.push({ ...p, text });
  }
  return out;
}

// Слова с временем превращаем в предложения. Раньше skip звучала прошлая реплика, её текст — tail.
// Время слов у модели грубое, поэтому слово у самой границы отбрасываем, только если им закончилась прошлая реплика.
const sameWord = (a, b) => a === b || Math.min(a.length, b.length) > 3 && a.slice(0, 4) === b.slice(0, 4);
export function fromWords(list, start, seconds, skip = 0, tail = '') {
  const parts = [], ending = words(tail).slice(-2), at = t => start + Math.min(t, seconds); let open = null, border = !!skip;
  for (const w of list) {
    const text = w.text.replace(/\.{3}$/, '…');
    if (!text.trim() || skip && w.end <= skip - 0.35) continue;
    if (border && w.start < skip + 0.1 && words(text).some(x => ending.some(y => sameWord(x, y)))) continue;
    border = false;
    if (open) { open.text += (w.join ? '' : ' ') + text; open.end = at(w.end); } else open = { start: at(Math.max(w.start, skip)), end: at(Math.max(w.end, skip)), text };
    if (/[.!?…]["»”)]?$/u.test(text)) { parts.push(open); open = null; }
  }
  if (open) parts.push(open);
  return toSentences(parts.filter(p => !isPhantom(p.text)));
}

export const speakerKey = s => s.source === 'me' ? 'me' : 's' + (s.speaker ?? 0);
export const speakerName = (m, key) => m.names?.[key] || (key === 'me' ? 'Я' : 'Собеседник ' + (+key.slice(1) + 1));

// Реплики одного человека подряд показываем одним абзацем.
export function toParagraphs(segments) {
  const out = [];
  for (const s of segments) {
    const key = speakerKey(s), last = out.at(-1);
    if (last && last.key === key && s.start - last.end < 6 && last.end - last.start < 45) { last.items.push(s); last.end = Math.max(last.end, s.end); }
    else out.push({ key, start: s.start, end: s.end, items: [s] });
  }
  return out;
}

// Для точного перевода соединяем обрывки одного человека в цельный кусок. Правки, сделанные руками, не трогаем.
// limit — до какой длины соединять законченные фразы. Ноль: только оборванные.
export function joinPieces(segments, limit = 600) {
  return toParagraphs(segments).flatMap(p => {
    const out = [];
    for (const s of p.items) {
      const last = out.at(-1), whole = last && /[.!?]["»”)]?$/u.test(last.text), head = last && /^\p{Ll}/u.test(s.text) ? last.text.replace(/…$/, '') : last?.text;
      if (last && !last.fixed && !s.fixed && last.lang === s.lang && last.text.length + s.text.length < (whole ? limit : 1200)) out[out.length - 1] = { ...last, text: head + ' ' + s.text, end: Math.max(last.end, s.end), tr: [last.tr, s.tr].filter(Boolean).join(' '), by: '' };
      else out.push(s);
    }
    return out;
  });
}

export function clock(t) {
  t = Math.max(0, Math.floor(t || 0));
  const h = Math.floor(t / 3600), m = String(Math.floor(t / 60) % 60).padStart(2, '0'), s = String(t % 60).padStart(2, '0');
  return h ? `${h}:${m}:${s}` : `${m}:${s}`;
}

export function toText(m, view = 'both') {
  const head = [m.title, new Date(m.created).toLocaleString('ru-RU', { dateStyle: 'long', timeStyle: 'short' }) + ', ' + clock(m.duration)];
  const sum = m.summary ? ['', 'ИТОГИ', m.summary] : [], notes = m.notes ? ['', 'ЗАМЕТКИ', m.notes] : [];
  const body = toParagraphs(m.segments).flatMap(p => {
    const orig = p.items.map(s => s.text).join(' '), tr = p.items.map(s => s.lang === 'ru' ? s.text : s.tr || '').join(' ').trim();
    const rows = ['', `[${clock(p.start)}] ${speakerName(m, p.key)}`];
    if (view !== 'tr') rows.push(orig);
    if (view !== 'orig' && tr && (tr !== orig || view === 'tr')) rows.push((view === 'both' ? '→ ' : '') + tr);
    return rows;
  });
  return [...head, ...sum, ...notes, '', 'РАСШИФРОВКА', ...body].join('\n');
}
