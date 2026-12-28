// Хранилище в браузере. Звук пишется кусками по 5 секунд: сбой не уничтожит встречу.
let db;
const wrap = r => new Promise((ok, no) => { r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); });

export async function open() {
  if (db) return db;
  const r = indexedDB.open('meetings-local', 1);
  r.onupgradeneeded = () => {
    r.result.createObjectStore('meetings', { keyPath: 'id' });
    r.result.createObjectStore('audio', { keyPath: ['meeting', 'n'] });
  };
  db = await wrap(r);
  db.onversionchange = () => { db.close(); db = null; };
  navigator.storage?.persist?.();
  return db;
}

const run = async (name, mode, f) => {
  const t = (await open()).transaction(name, mode), r = f(t.objectStore(name));
  const value = r ? await wrap(r) : undefined;
  if (mode === 'readwrite') await new Promise((ok, no) => { t.oncomplete = ok; t.onerror = t.onabort = () => no(t.error); });
  return value;
};
const range = id => IDBKeyRange.bound([id, 0], [id, Infinity]);

export const all = () => run('meetings', 'readonly', s => s.getAll());
export const save = m => run('meetings', 'readwrite', s => s.put(m));
export const addAudio = (meeting, n, blob) => run('audio', 'readwrite', s => s.put({ meeting, n, blob }));
export async function audio(id) {
  const parts = await run('audio', 'readonly', s => s.getAll(range(id)));
  return parts.length ? new Blob(parts.map(p => p.blob), { type: parts[0].blob.type }) : null;
}
export async function remove(id) {
  await run('meetings', 'readwrite', s => s.delete(id));
  await run('audio', 'readwrite', s => s.delete(range(id)));
}
