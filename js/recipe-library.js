/* Личные рецепты: небольшое облачное оглавление и файлы по запросу.
   IndexedDB хранит Blob, офлайн-правки и удаления с ключом [uid, id].
   Файл и карточка публикуются атомарно. Подтверждение старой загрузки не стирает новую правку. */
window.RecipeLibrary = (() => {
  const MAX_BYTES = 10 * 1024 * 1024;
  const listeners = new Set(), flights = new Map();
  let dbPromise;
  const user = () => window.FirebaseSync?.currentUser()?.uid || '';
  function available() { const u = window.FirebaseSync?.currentUser(); return !!(u && window.AUTH_CONFIG?.ownerEmail && u.email === window.AUTH_CONFIG.ownerEmail && !window.__coachMode); }
  function guard(uid) { if (!uid || user() !== uid || !available()) throw new Error('recipe-auth'); }
  const revision = () => crypto.randomUUID();
  function database() {
    if (!dbPromise) dbPromise = new Promise((resolve, reject) => {
      const request = indexedDB.open('you-recipes-v1', 1);
      request.onupgradeneeded = () => {
        const store = request.result.createObjectStore('items', { keyPath: ['uid', 'id'] });
        store.createIndex('uid', 'uid');
      };
      request.onsuccess = () => { request.result.onversionchange = () => { request.result.close(); dbPromise = null; }; resolve(request.result); };
      request.onerror = () => { dbPromise = null; reject(request.error); };
    });
    return dbPromise;
  }
  async function records(uid) {
    guard(uid); const db = await database(); guard(uid);
    return new Promise((resolve, reject) => {
      const tx = db.transaction('items', 'readonly'), request = tx.objectStore('items').index('uid').getAll(uid);
      request.onsuccess = () => { try { guard(uid); resolve(request.result); } catch (e) { reject(e); } };
      request.onerror = () => reject(request.error);
    });
  }
  /* Изменения выполняются в одной транзакции, включая проверку версии записи. */
  async function change(uid, id, fn) {
    guard(uid); const db = await database(); guard(uid);
    return new Promise((resolve, reject) => {
      const tx = db.transaction('items', 'readwrite'), store = tx.objectStore('items'), request = store.get([uid, id]);
      let result;
      request.onsuccess = () => {
        try {
          guard(uid); result = fn(request.result);
          if (result === null) store.delete([uid, id]);
          else if (result !== undefined) store.put(result);
        } catch (e) { tx.abort(); reject(e); }
      };
      tx.oncomplete = () => resolve(result);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error('recipe-storage'));
    });
  }
  function notify(uid) { if (user() === uid) listeners.forEach(fn => fn(uid)); }
  function clean(meta, id) {
    if (!meta || !/^[a-zA-Z0-9_-]{10,80}$/.test(id)) return null;
    if (!['pdf', 'image', 'text'].includes(meta.type)) return null;
    const title = String(meta.title || '').trim().slice(0, 120); if (!title) return null;
    const size = Number(meta.size) || 0;
    if (size < 0 || size > MAX_BYTES) return null;
    const mime = meta.type === 'pdf' ? 'application/pdf' : meta.type === 'text' ? 'text/plain' : String(meta.mime || '');
    if (meta.type === 'image' && !/^image\/(jpeg|png|webp|gif|avif|heic|heif)$/.test(mime)) return null;
    const out = { id, title, type: meta.type, mime, size, pages: Math.max(1, Math.min(10000, Number(meta.pages) || 1)), createdAt: Number(meta.createdAt) || Date.now(), updatedAt: Number(meta.updatedAt) || Number(meta.createdAt) || Date.now() };
    if (meta.type === 'pdf') out.pagesKnown = meta.pagesKnown !== false && Number(meta.pages) > 0;
    if (typeof meta.thumb === 'string' && /^data:image\/(webp|jpeg);base64,[A-Za-z0-9+/=]+$/.test(meta.thumb) && meta.thumb.length < 100000) out.thumb = meta.thumb;
    if (meta.type === 'text') out.text = String(meta.text || '').slice(0, 30000);
    return out;
  }
  async function list(uid) {
    return (await records(uid)).filter(r => r.pending !== 'delete' && clean(r.meta, r.id)).map(r => ({ ...r.meta, pending: !!r.pending, offline: !!r.blob || r.meta.type === 'text' })).sort((a, b) => b.createdAt - a.createdAt);
  }
  async function add(uid, meta, blob) {
    guard(uid);
    if (blob && (!blob.size || blob.size > MAX_BYTES)) throw new Error('recipe-size');
    const id = revision(), now = Date.now(), safe = clean({ ...meta, createdAt: now, updatedAt: now, size: blob?.size || 0 }, id);
    if (!safe || (safe.type !== 'text' && !(blob instanceof Blob))) throw new Error('recipe-file');
    await change(uid, id, () => ({ uid, id, meta: safe, blob: blob || null, pending: 'put', rev: revision(), uploaded: false }));
    notify(uid); void sync(uid).catch(() => {}); return id;
  }
  async function edit(uid, id, title, text) {
    await change(uid, id, rec => {
      if (!rec || rec.pending === 'delete') throw new Error('recipe-missing');
      const meta = clean({ ...rec.meta, title, ...(rec.meta.type === 'text' ? { text } : {}), updatedAt: Date.now() }, id);
      if (!meta) throw new Error('recipe-title');
      return { ...rec, meta, pending: 'put', rev: revision() };
    });
    notify(uid); void sync(uid).catch(() => {});
  }
  async function remove(uid, id) {
    await change(uid, id, rec => rec ? { ...rec, blob: null, pending: 'delete', rev: revision() } : undefined);
    notify(uid); void sync(uid).catch(() => {});
  }
  async function preview(uid, id, pages, thumb) {
    await change(uid, id, rec => {
      if (!rec || rec.pending === 'delete') return undefined;
      const meta = clean({ ...rec.meta, pages, pagesKnown: true, thumb }, id);
      return { ...rec, meta, pending: 'put', rev: revision() };
    });
    notify(uid); void sync(uid).catch(() => {});
  }
  function encode(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader(); reader.onerror = () => reject(reader.error);
      reader.onload = () => { const data = String(reader.result).split(',')[1]; resolve({ chunks: data.match(/.{1,262144}/g) || [], size: blob.size, mime: blob.type }); };
      reader.readAsDataURL(blob);
    });
  }
  async function sync(uid) {
    guard(uid); if (navigator.onLine === false) return;
    if (flights.has(uid)) { await flights.get(uid); return sync(uid); }
    const flight = (async () => {
      for (;;) {
        const pending = (await records(uid)).find(r => r.pending); if (!pending) break;
        guard(uid);
        if (pending.pending === 'delete') await FirebaseSync.recipeDelete(uid, pending.id);
        else {
          const file = !pending.uploaded && pending.blob ? await encode(pending.blob) : null;
          guard(uid); await FirebaseSync.recipePut(uid, pending.id, pending.meta, file);
        }
        guard(uid);
        await change(uid, pending.id, latest => {
          if (!latest || latest.rev !== pending.rev) return undefined;
          return pending.pending === 'delete' ? null : { ...latest, pending: null, uploaded: true };
        });
        notify(uid);
      }
    })();
    flights.set(uid, flight);
    try { await flight; } finally { flights.delete(uid); }
  }
  async function refresh(uid) {
    guard(uid); await sync(uid);
    const local = await records(uid), base = new Map(local.map(r => [r.id, r.rev]));
    const remote = await FirebaseSync.recipeIndex(uid); guard(uid);
    const ids = new Set();
    for (const [id, value] of Object.entries(remote || {})) {
      const meta = clean(value, id); if (!meta) continue; ids.add(id);
      await change(uid, id, previous => previous?.pending || previous?.rev !== base.get(id) ? undefined : { uid, id, meta, blob: previous?.blob || null, pending: null, uploaded: true, rev: revision() });
    }
    for (const rec of local) if (!ids.has(rec.id)) await change(uid, rec.id, latest => latest?.pending || latest?.rev !== rec.rev ? undefined : null);
    notify(uid);
  }
  async function file(uid, id) {
    const rec = (await records(uid)).find(r => r.id === id && r.pending !== 'delete');
    if (!rec) throw new Error('recipe-missing');
    if (rec.blob) return rec.blob;
    if (navigator.onLine === false) throw new Error('recipe-offline');
    const data = await FirebaseSync.recipeFile(uid, id); guard(uid);
    const chunks = Array.isArray(data?.chunks) ? data.chunks : data?.chunks && Object.keys(data.chunks).sort((a, b) => Number(a) - Number(b)).map(k => data.chunks[k]);
    if (!chunks || chunks.length > 60 || chunks.some(c => typeof c !== 'string' || c.length > 262144 || !/^[A-Za-z0-9+/=]+$/.test(c))) throw new Error('recipe-missing');
    const raw = atob(chunks.join(''));
    if (raw.length !== rec.meta.size || raw.length > MAX_BYTES) throw new Error('recipe-file');
    const bytes = Uint8Array.from(raw, c => c.charCodeAt(0)), blob = new Blob([bytes], { type: rec.meta.mime });
    await change(uid, id, latest => latest && latest.pending !== 'delete' ? { ...latest, blob } : undefined);
    guard(uid); notify(uid); return blob;
  }
  window.addEventListener('online', () => { const uid = user(); if (uid && dbPromise) void sync(uid).catch(() => {}); });
  return { available, MAX_BYTES, list, add, edit, remove, preview, refresh, sync, file, subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); } };
})();
