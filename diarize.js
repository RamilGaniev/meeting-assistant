// Кто говорит: группировка голосов. Чистые функции без браузера, чтобы их можно было проверять отдельно.
export const RATE = 16000;

export function normalize(v) {
  let s = 0;
  for (const x of v) s += x * x;
  s = Math.sqrt(s) || 1;
  return Float32Array.from(v, x => x / s);
}

export function cosine(a, b) {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

// Из вероятностей pyannote (7 классов: тишина, 1, 2, 3, 1+2, 1+3, 2+3) получаем отрезки речи.
const MEMBERS = [[], [0], [1], [2], [0, 1], [0, 2], [1, 2]];
export function framesToTurns(data, frames, classes, windowSeconds) {
  const step = windowSeconds / frames, turns = [], open = [null, null, null];
  for (let f = 0; f <= frames; f++) {
    let active = [];
    if (f < frames) {
      let best = 0;
      for (let c = 1; c < classes; c++) if (data[f * classes + c] > data[f * classes + best]) best = c;
      active = MEMBERS[best];
    }
    for (let s = 0; s < 3; s++) {
      const on = active.includes(s);
      if (on && !open[s]) open[s] = { speaker: s, start: f * step, clean: 0 };
      if (on && active.length === 1) open[s].clean += step;
      if (!on && open[s]) { turns.push({ ...open[s], end: f * step }); open[s] = null; }
    }
  }
  return turns.filter(t => t.end - t.start > 0.15);
}

// Объединяем самые похожие голоса, пока сходство выше порога (или пока не останется exact групп).
// Два голоса из одного окна модель уже различила, поэтому друг с другом их не объединяем.
export function cluster(items, { threshold = 0.45, max = 8, exact = 0, crumbs = Math.max(3, items.reduce((x, i) => x + i.weight, 0) * 0.005) } = {}) {
  const n = items.length, dim = items[0].vector.length;
  const g = items.map((x, i) => ({ sum: Float32Array.from(x.vector, v => v * x.weight), members: [i], windows: new Set([x.window]) }));
  const alive = new Set(g.keys()), unit = g.map(x => normalize(x.sum)), near = new Array(n);
  const score = (i, j) => { for (const w of g[i].windows) if (g[j].windows.has(w)) return -2; return cosine(unit[i], unit[j]); };
  const nearest = i => { let best = -3, at = -1; for (const j of alive) if (j !== i) { const s = score(i, j); if (s > best) { best = s; at = j; } } near[i] = { best, at }; };
  for (const i of alive) nearest(i);
  while (alive.size > 1) {
    let i = -1;
    for (const k of alive) if (i < 0 || near[k].best > near[i].best) i = k;
    const { best, at: j } = near[i];
    if (best <= -2) break;
    if (exact ? alive.size <= exact : best < threshold && alive.size <= max) break;
    for (let k = 0; k < dim; k++) g[i].sum[k] += g[j].sum[k];
    g[i].members.push(...g[j].members); g[j].windows.forEach(w => g[i].windows.add(w));
    alive.delete(j); unit[i] = normalize(g[i].sum); nearest(i);
    for (const k of alive) if (k !== i) { if (near[k].at === i || near[k].at === j) nearest(k); else { const s = score(k, i); if (s > near[k].best) near[k] = { best: s, at: i }; } }
  }
  // Крошечная группа — обычно смех или обрывок. Отдаём её ближайшему настоящему голосу.
  const total = i => g[i].members.reduce((x, m) => x + items[m].weight, 0), large = [...alive].filter(i => total(i) >= crumbs);
  if (large.length) for (const i of [...alive]) if (!large.includes(i)) {
    const to = large.reduce((a, b) => cosine(unit[i], unit[b]) > cosine(unit[i], unit[a]) ? b : a);
    g[to].members.push(...g[i].members); alive.delete(i);
  }
  const labels = new Array(n);
  [...alive].map(i => g[i]).sort((a, b) => Math.min(...a.members) - Math.min(...b.members)).forEach((x, k) => x.members.forEach(m => { labels[m] = k; }));
  return labels;
}

// После пересчёта номера групп могут сдвинуться. Сохраняем прежние, чтобы введённые имена не перепутались.
export function relabel(before, after, weights) {
  const votes = new Map();
  after.forEach((l, i) => { if (l === null || before[i] == null) return; const k = l + ':' + before[i]; votes.set(k, (votes.get(k) || 0) + weights[i]); });
  const map = new Map(), used = new Set();
  for (const [k] of [...votes].sort((a, b) => b[1] - a[1])) { const [n, o] = k.split(':').map(Number); if (!map.has(n) && !used.has(o)) { map.set(n, o); used.add(o); } }
  let free = 0;
  return after.map(l => { if (l === null) return null; if (!map.has(l)) { while (used.has(free)) free++; map.set(l, free); used.add(free); } return map.get(l); });
}

// Кому принадлежит отрезок текста: тот, кто дольше говорил в это время.
export function speakerAt(turns, start, end) {
  const time = new Map();
  for (const t of turns) {
    const o = Math.min(end, t.end) - Math.max(start, t.start);
    if (o > 0) time.set(t.speaker, (time.get(t.speaker) || 0) + o);
  }
  let best = null, most = 0;
  for (const [s, v] of time) if (v > most) { best = s; most = v; }
  return best;
}
