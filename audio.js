// Приведение звука к 16 кГц потоком. Фильтр убирает высокие частоты, иначе они портят распознавание.
export class Resampler {
  constructor(from, to = 16000) {
    this.ratio = from / to; this.pos = 0; this.half = Math.ceil(16 * Math.max(1, this.ratio));
    this.buf = new Float32Array(this.half); this.cut = Math.min(1, 1 / this.ratio) * 0.94; this.same = from === to;
  }
  push(input) {
    if (this.same) return input.slice();
    const all = new Float32Array(this.buf.length + input.length);
    all.set(this.buf); all.set(input, this.buf.length);
    const out = [];
    let at = this.pos + this.half;
    for (; at + this.half < all.length; at += this.ratio) {
      const c = Math.floor(at); let sum = 0, norm = 0;
      for (let i = c - this.half + 1; i <= c + this.half; i++) {
        const x = i - at, w = 0.5 + 0.5 * Math.cos(Math.PI * x / (this.half + 1)), a = Math.PI * x * this.cut, k = (Math.abs(a) < 1e-6 ? 1 : Math.sin(a) / a) * w;
        sum += all[i] * k; norm += k;
      }
      out.push(sum / norm);
    }
    const keep = Math.max(0, Math.floor(at) - this.half);
    this.pos = at - this.half - keep; this.buf = all.slice(keep);
    return Float32Array.from(out);
  }
}
