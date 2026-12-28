// Чтение готовых записей потоком: память не растёт, даже если встреча длится часами.
import { Input, ALL_FORMATS, BlobSource, AudioSampleSink } from 'https://cdn.jsdelivr.net/npm/mediabunny@1.66.5/dist/bundles/mediabunny.min.mjs';
import { Resampler } from './audio.js';

// split: в записи этого приложения слева звонок, справа микрофон.
export async function readAudio(blob, { split = false, signal, onAudio, onProgress }) {
  const input = new Input({ formats: ALL_FORMATS, source: new BlobSource(blob) });
  const track = await input.getPrimaryAudioTrack();
  if (!track) throw Error('В файле нет звука.');
  if (!(await track.canDecode())) throw Error('Браузер не умеет читать звук этого формата.');
  const total = await input.computeDuration();
  let resamplers = null, seconds = 0, pending = [[], []], held = 0;
  const flush = async () => {
    if (!held) return;
    for (let k = 0; k < (split ? 2 : 1); k++) {
      const all = new Float32Array(pending[k].reduce((n, p) => n + p.length, 0)); let at = 0;
      for (const p of pending[k]) { all.set(p, at); at += p.length; }
      await onAudio(k ? 'me' : 'them', all);
    }
    pending = [[], []]; held = 0; onProgress(seconds, total);
  };
  for await (const s of new AudioSampleSink(track).samples()) {
    if (signal?.aborted) { s.close(); throw new DOMException('Остановлено', 'AbortError'); }
    const n = s.numberOfFrames, planes = [];
    for (let c = 0; c < s.numberOfChannels; c++) { const p = new Float32Array(n); s.copyTo(p, { planeIndex: c, format: 'f32-planar' }); planes.push(p); }
    resamplers ??= [new Resampler(s.sampleRate), new Resampler(s.sampleRate)];
    if (split && planes.length > 1) { pending[0].push(resamplers[0].push(planes[0])); pending[1].push(resamplers[1].push(planes[1])); }
    else {
      const mono = planes[0];
      for (let c = 1; c < planes.length; c++) for (let i = 0; i < n; i++) mono[i] += planes[c][i];
      if (planes.length > 1) for (let i = 0; i < n; i++) mono[i] /= planes.length;
      pending[0].push(resamplers[0].push(mono));
    }
    seconds = s.timestamp + s.duration; held += s.duration; s.close();
    if (held > 5) await flush();
  }
  await flush();
  return total;
}
