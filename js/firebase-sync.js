import { initializeApp } from "./vendor/firebase-10.12.0/firebase-app.js";
import { getDatabase, ref, set, get, push, update, runTransaction, onValue, increment, query, orderByKey, startAt, endAt } from "./vendor/firebase-10.12.0/firebase-database.js";
import {
  getAuth,
  createUserWithEmailAndPassword,
  signInWithEmailAndPassword,
  onAuthStateChanged,
  signOut,
  updateProfile,
  deleteUser,
  sendPasswordResetEmail,
  updatePassword,
  verifyBeforeUpdateEmail,
  reauthenticateWithCredential,
  EmailAuthProvider
} from "./vendor/firebase-10.12.0/firebase-auth.js";

const _fbApp = initializeApp(window.FIREBASE_CONFIG);
const _db    = getDatabase(_fbApp);
const _auth  = getAuth(_fbApp);

/* ── Тренер ──
   Тренер входит с email владельца и своим паролем. Под капотом это отдельный
   технический аккаунт @coach.you-app. Доступ к данным: только training,
   это проверяют правила Firebase (coaches/{ключ}.uid + enabled). */
const COACH_DOMAIN = 'coach.you-app';
function isCoachUser(u) { return !!(u && u.email && u.email.toLowerCase().endsWith('@' + COACH_DOMAIN)); }
let _coachRoot = null;           /* 'nik-data' или 'users/<uid>' владельца данных */
function rootKeyFor(u) {         /* ключ данных владельца: 'nik-data' или uid */
  const ownerEmail = window.AUTH_CONFIG?.ownerEmail;
  return (ownerEmail && u && u.email === ownerEmail) ? 'nik-data' : (u ? u.uid : null);
}
async function sha256(t) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(t).trim().toLowerCase()));
  return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
}

/* ── Путь к данным пользователя ── */
function userRoot() {
  const user = _auth.currentUser;
  if (!user) return null;
  if (isCoachUser(user)) return _coachRoot;
  /* Владелец определяется по email — использует старый путь nik-data */
  const ownerEmail = window.AUTH_CONFIG?.ownerEmail;
  if (ownerEmail && user.email === ownerEmail) return 'nik-data';
  /* Остальные пользователи — изолированный путь */
  return 'users/' + user.uid;
}

const FirebaseSync = (() => {
  let _loaded  = false;
  let _pollTimer = null;
  let _lastWriteAt = 0;
  let _flushTimer = null;
  const _queue = new Map();
  let hideTimer = null;
  let _flushing = false;

  function isConfigured() {
    return !!(window.FIREBASE_CONFIG && window.FIREBASE_CONFIG.databaseURL);
  }

  function sanitizeKeys(value) {
    if (value === undefined || value === null) return null;
    if (Array.isArray(value)) return value.map(sanitizeKeys);
    if (value && typeof value === 'object') {
      const out = {};
      for (const key of Object.keys(value)) {
        const v = sanitizeKeys(value[key]);
        if (v !== undefined) out[key.replace(/[.#$\/\[\]]/g, '_')] = v;
      }
      return out;
    }
    if (typeof value === 'number' && !isFinite(value)) return null;
    return value;
  }

  function setStatus(text, isError) {
    const el = document.getElementById('sync-status');
    if (!el) return;
    if (!isError && _conflictMessage) { text = _conflictMessage; isError = true; }
    /* обычные «Сохранение / Сохранено / Данные загружены» не показываем: плашка мешала кнопкам и тостам.
       Показываем только то, что требует внимания */
    if (!isError && /^(Сохранение|Сохранено|Данные загружены)/.test(text)) { el.style.opacity = '0'; return; }
    if (hideTimer) { clearTimeout(hideTimer); hideTimer = null; }
    el.textContent = text;
    el.style.color = isError ? '#FF5C5C' : '#9D9A92';
    el.style.opacity = '1';
    if (!isError) hideTimer = setTimeout(() => { el.style.opacity = '0'; }, 2500);
  }

  /* что было на сервере по каждому разделу, когда мы его последний раз видели (база для слияния) */
  const _baseSec = {}, _baseRev = {};
  function _setBase(remote) {
    Object.keys(_baseSec).forEach(k => delete _baseSec[k]); Object.keys(_baseRev).forEach(k => delete _baseRev[k]);
    if (!remote || typeof remote !== 'object') return; const rv = remote._rev || {};
    Object.keys(remote).forEach(k => { if (k === '_rev') return; try { _baseSec[k] = JSON.parse(JSON.stringify(remote[k])); } catch (e) {} _baseRev[k] = rv[k] === undefined ? null : rv[k]; }); }
  /* Журнал каждого изменённого раздела переживает закрытие страницы.
     Старый ключ training оставлен совместимым с v306. */
  const _clone = v => v === undefined ? undefined : JSON.parse(JSON.stringify(v));
  let _conflictMessage = null;
  function _pendingKey(top) {
    const u = _auth.currentUser;
    if (!u || isCoachUser(u)) return null;
    return top === 'training' ? 'nik_training_pending_' + u.uid : 'nik_section_pending_' + u.uid + '_' + top;
  }
  function _readPendingSection(top) {
    try {
      const key = _pendingKey(top), p = key && JSON.parse(localStorage.getItem(key) || 'null');
      return p && p.root === userRoot() && (!p.section || p.section === top) && Object.prototype.hasOwnProperty.call(p, 'local') ? p : null;
    } catch (e) { return null; }
  }
  function _pendingSections() {
    const u = _auth.currentUser; if (!u || isCoachUser(u)) return [];
    const tops = new Set(['training']), prefix = 'nik_section_pending_' + u.uid + '_';
    try { for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i); if (k && k.startsWith(prefix)) tops.add(k.slice(prefix.length));
    } } catch (e) {}
    return [...tops].filter(t => /^[a-zA-Z][a-zA-Z0-9_]*$/.test(t) && t !== '_rev' && _readPendingSection(t));
  }
  function _rememberPendingSection(top, baseOverride) {
    try {
      const key = _pendingKey(top); if (!key) return;
      const previous = _readPendingSection(top);
      const base = arguments.length > 1 ? baseOverride : previous ? previous.base : (_baseSec[top] === undefined ? (_base && _base[top]) : _baseSec[top]);
      const local = Store.get()[top];
      localStorage.setItem(key, JSON.stringify({ root: userRoot(), section: top, id: Date.now() + ':' + Math.random(), base, local: local === undefined ? null : local }));
    } catch (e) { console.warn('sync journal failed', e); setStatus('Не удалось сохранить копию на устройстве. Проверь свободное место.', true); }
  }
  function _ackPendingSection(top, id) {
    try { const p = _readPendingSection(top); if (p && p.id === id) localStorage.removeItem(_pendingKey(top)); } catch (e) {}
  }
  function _archiveConflict(top, pending, server, conflicts) {
    if (!conflicts.length) return;
    const key = 'nik_sync_conflict_' + _auth.currentUser.uid + '_' + pending.id + '_' + top;
    localStorage.setItem(key, JSON.stringify({ ...pending, section: top, server, conflicts, savedAt: Date.now() }));
    _conflictMessage = 'Есть разные версии записей. Обе копии сохранены, проверь восстановление данных.';
    setStatus(_conflictMessage, true);
  }
  function _sectionValue(top, value) {
    if (top !== 'training' || value == null || !Store.shape) return _clone(value);
    /* Одинаковые индексы после нормализации дыр Firebase: сохраняем действующую схему Store. */
    return Store.shape({ training: _clone(value) }).training;
  }
  function _restorePendingSections(remote) {
    let restored = false;
    _pendingSections().forEach(top => {
      const pending = _readPendingSection(top), server = _sectionValue(top, (remote || {})[top]);
      const conflicts = [], merged = merge3(_sectionValue(top, pending.base), _sectionValue(top, pending.local), server, conflicts);
      _archiveConflict(top, pending, server, conflicts);
      if (merged !== undefined && !_sameData(merged, server)) {
        Store.set(top, merged);
        try { const replay = _readPendingSection(top); if (replay) { replay.base = server; localStorage.setItem(_pendingKey(top), JSON.stringify(replay)); } } catch (e) {}
        restored = true;
      } else _ackPendingSection(top, pending.id);
    });
    return restored;
  }
  const _withT = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms))]);
  async function _flushQueue() {
    const root = userRoot();
    if (!_loaded || _flushing || !root || _queue.size === 0) return;
    const entries = [..._queue.entries()], sections = new Set(entries.map(([path]) => path.split('.')[0]));
    const coach = isCoachUser(_auth.currentUser), trainerLinked = !!_myTrainer, captured = {};
    if (coach) [...sections].forEach(t => { if (t !== 'training') sections.delete(t); });
    sections.forEach(top => { captured[top] = { base: _sectionValue(top, _baseSec[top]), local: _sectionValue(top, Store.get()[top]), pending: _readPendingSection(top) }; });
    /* У клиента тренера оставляем точечную семантику путей; при сжатии дыр нужен весь training. */
    const compacted = sections.has('training') && Store.takeTrainingCompacted && Store.takeTrainingCompacted();
    const tp = entries.map(([p]) => p).filter(p => p === 'training' || p.startsWith('training.'));
    const keep = compacted ? ['training'] : tp.filter(p => !tp.some(q => q !== p && p.startsWith(q + '.')));
    const at = (obj, keys) => keys.reduce((o, k) => o == null ? undefined : o[k], obj);
    const put = (obj, keys, v) => { let o = obj; keys.slice(0, -1).forEach(k => { if (o[k] == null || typeof o[k] !== 'object') o[k] = {}; o = o[k]; });
      if (v === undefined) { if (Array.isArray(o)) o[keys.at(-1)] = null; else delete o[keys.at(-1)]; } else o[keys.at(-1)] = v; };
    _queue.clear(); _flushing = true; _lastWriteAt = Date.now();
    setStatus('Сохранение…');
    let failed = false;
    try {
      const pulledIn = []; let coachUpdated = false;
      for (const top of sections) {
        if (userRoot() !== root) break;
        const batch = captured[top]; if (batch.local === undefined) continue;
        if (coach) { await set(ref(_db, root + '/' + top), sanitizeKeys(batch.local)); continue; }
        const rev = Date.now() * 1000 + Math.floor(Math.random() * 1000);
        let conflicts = [];
        /* Не запускаем вторую отправку по таймауту первой: Firebase сам дождётся связи.
           Новые правки остаются в журнале и очереди, экран продолжает работать.
           Firebase повторяет функцию при конкурентной записи. Данные и _rev фиксируются вместе.
           Остальные разделы всегда берутся из актуального server, а не из копии устройства. */
        const result = await runTransaction(ref(_db, root), server => {
          const current = server || {}, remote = _sectionValue(top, current[top]);
          conflicts = [];
          let merged;
          if (top === 'training' && trainerLinked && !keep.includes('training')) {
            merged = _clone(remote) || {};
            keep.forEach(path => { const keys = path.split('.').slice(1);
              put(merged, keys, merge3(at(batch.base, keys), at(batch.local, keys), at(remote, keys), conflicts, keys)); });
          } else merged = merge3(batch.base, batch.local, remote, conflicts);
          return Object.assign({}, current, { [top]: sanitizeKeys(merged), _rev: Object.assign({}, current._rev, { [top]: rev }) });
        }, { applyLocally: false });
        if (!result.committed) throw new Error('Сохранение не подтверждено');
        if (userRoot() !== root) break;
        const committedRoot = result.snapshot.val() || {}, committed = _sectionValue(top, committedRoot[top]);
        if (top === 'training' && trainerLinked && +((committed || {}).coachRev || 0) > +((batch.local || {}).coachRev || 0)) coachUpdated = true;
        /* Новая правка, сделанная во время ожидания подтверждения, остаётся поверх отправленного снимка. */
        const latest = _sectionValue(top, Store.get()[top]), lateConflicts = [];
        const next = merge3(batch.local, latest, committed, lateConflicts);
        if (conflicts.length) _archiveConflict(top, batch.pending || { root, id: String(rev), base: batch.base, local: batch.local }, committed, conflicts);
        if (lateConflicts.length) _archiveConflict(top, { ...(_readPendingSection(top) || { root, id: String(rev) + ':later' }), base: batch.local, local: latest }, committed, lateConflicts);
        _baseSec[top] = _clone(committed); _baseRev[top] = (committedRoot._rev || {})[top] ?? null;
        if (!_sameData(next, latest)) { const cur = Store.get(); cur[top] = next; Store.replaceAll(cur); pulledIn.push(top); }
        if (_sameData(latest, batch.local)) {
          if (batch.pending) _ackPendingSection(top, batch.pending.id);
        } else _rememberPendingSection(top, committed);
      }
      if (pulledIn.length) window.dispatchEvent(new CustomEvent('firebase-remote-update', { detail: { sections: pulledIn } }));
      if (coachUpdated) window.dispatchEvent(new CustomEvent('coach-plan-update', { detail: {} }));
      _lastWriteAt = Date.now(); setStatus('Сохранено');
    } catch (e) {
      failed = true; console.error('flush failed', e); setStatus('Ошибка сохранения', true);
      if (userRoot() === root) for (const [p,v] of entries) if (!_queue.has(p)) _queue.set(p,v);
    } finally {
      _flushing = false;
      if (_queue.size) { clearTimeout(_flushTimer); _flushTimer = setTimeout(_flushQueue, failed ? 3000 : 600); }
    }
  }

  function scheduleSave(path, value) {
    _rememberPendingSection(path.split('.')[0]);
    if (!_loaded) { if (_offline && userRoot() && !isCoachUser(_auth.currentUser)) _queue.set(path, value); return; }
    _queue.set(path, value);
    if (_flushTimer) clearTimeout(_flushTimer);
    _flushTimer = setTimeout(_flushQueue, 600);
  }

  /* сравнение данных без учёта порядка ключей и пустых значений (Firebase их не хранит) */
  function _norm(v) {
    if (v === null || v === undefined) return undefined;
    if (typeof v === 'number' && !isFinite(v)) return undefined;
    if (typeof v !== 'object') return v;
    /* массив и объект {0:…,1:…} для Firebase одно и то же: приводим к объекту с отсортированными ключами */
    const keys = Array.isArray(v) ? v.map((_, i) => String(i)) : Object.keys(v);
    const o = {};
    keys.sort().forEach(k => { const x = _norm(v[k]); if (x !== undefined) o[k.replace(/[.#$\/\[\]]/g, '_')] = x; });
    return Object.keys(o).length ? o : undefined;
  }
  function _sameData(a, b) { try { return JSON.stringify(_norm(a)) === JSON.stringify(_norm(b)); } catch (e) { return false; } }
  /* какие разделы (training, finance, …) реально отличаются */
  function _changedSections(a, b) {
    const ks = new Set(Object.keys(a || {}).concat(Object.keys(b || {})));
    return [...ks].filter(k => !_sameData((a || {})[k], (b || {})[k]));
  }

  async function _silentPull() {
    const root = userRoot();
    if (!_loaded || !root) return;
    /* Не тянем, пока есть неотправленные правки — иначе старая версия
       с сервера затрёт свежие изменения (удалённое «воскресает») */
    if (_queue.size > 0 || _flushing) return;
    if (Date.now() - _lastWriteAt < 10000) return;
    try {
      const coach = isCoachUser(_auth.currentUser);
      const snap = await get(ref(_db, coach ? root + '/training' : root));
      if (!snap.exists()) return;
      if (userRoot() !== root || _queue.size > 0 || _flushing) return; /* пока ждали ответ, могли появиться правки или смениться аккаунт */
      const next = coach ? { training: snap.val() } : snap.val();
      /* ничего не изменилось на сервере: экран не перерисовываем, иначе страница «прыгает» каждые 5 минут */
      /* сравниваем с данными в том же виде, в каком их держит Store (ensureShape чинит дыры, типы и т.п.), иначе экран «прыгает» каждые 5 минут */
      let shaped = next;
      try { if (Store.shape) { const sh = Store.shape(JSON.parse(JSON.stringify(coach ? { training: next.training } : next))); shaped = coach ? { training: sh.training } : sh; } } catch (e) {}
      if (!coach) _setBase(next);
      const changed = _changedSections(coach ? { training: Store.get().training } : Store.get(), shaped).filter(k => k !== 'meta' && k !== '_rev');
      if (!changed.length) return;
      Store.replaceAll(next);
      window.dispatchEvent(new CustomEvent('firebase-remote-update', { detail: { sections: changed } }));
    } catch(e) {}
  }

  async function resolveCoachRoot() {
    const u = _auth.currentUser;
    if (!isCoachUser(u)) return null;
    const snap = await get(ref(_db, 'coachLinks/' + u.uid));
    const key = snap.exists() ? snap.val() : null;
    _coachRoot = key ? (key === 'nik-data' ? 'nik-data' : 'users/' + key) : null;
    return _coachRoot;
  }

  /* Ежедневный снимок: первый раз за день, когда данные пришли с сервера, кладём их копию в snapshots/{uid}/{дата}.
     Храним 14 последних дней, вернуть можно на странице recover.html */
  async function _snapshot(remote) {
    try {
      const u = _auth.currentUser; if (!u || isCoachUser(u) || !remote || typeof remote !== 'object') return;
      const d = new Date(), day = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
      const base = 'snapshots/' + u.uid;
      const lst = await get(ref(_db, base + '/_list')); const list = lst.exists() ? lst.val() : {};
      if (list[day]) return;
      await set(ref(_db, base + '/' + day), { at: Date.now(), data: sanitizeKeys(remote) });
      list[day] = Date.now(); await set(ref(_db, base + '/_list/' + day), list[day]);
      const old = Object.keys(list).sort().reverse().slice(14);
      for (const k of old) { await set(ref(_db, base + '/' + k), null); await set(ref(_db, base + '/_list/' + k), null); }
    } catch (e) { console.warn('snapshot failed', e); }
  }
  async function pullIntoStore(options = {}) {
    if (isCoachUser(_auth.currentUser)) {
      try {
        const root = await resolveCoachRoot();
        if (!root) { setStatus('Доступ тренера не найден', true); return 'error'; }
        const snap = await get(ref(_db, root + '/training'));
        Store.replaceAll({ training: snap.exists() ? snap.val() : { plans: [], measurements: [] } });
        _loaded = true;
        setStatus('Данные загружены');
        if (!_pollTimer) _pollTimer = setInterval(_silentPull, 300000);
        return true;
      } catch (e) {
        console.error('coach pull failed', e);
        setStatus('Доступ тренера закрыт', true);
        _loaded = false;
        return 'error';
      }
    }
    const root = userRoot();
    if (!root) { _loaded = true; return false; }
    try {
      if (navigator.onLine === false) throw new Error('offline');
      const snap = await Promise.race([
        get(ref(_db, root)),
        new Promise((_,reject) => setTimeout(() => reject(new Error('timeout')), options.timeoutMs || 6000))
      ]);
      const remote = snap.exists() ? snap.val() : null;
      if (userRoot() !== root) return 'error';
      /* Неплотные массивы Firebase приходят объектами без length. Учитываем также задачи и другие разделы. */
      const hasData = remote && Object.keys(remote).some(k => k !== 'meta' && k !== '_rev' && _norm(remote[k]) !== undefined);
      _setBase(remote);
      if (hasData) { Store.replaceAll(remote); setStatus('Данные загружены'); _snapshot(remote); }
      /* Если у пользователя нет данных но он владелец - данные уже в nik-data */
      _loaded = true;
      const restoredSections = _restorePendingSections(remote);
      if (!_pollTimer) _pollTimer = setInterval(_silentPull, 300000); /* 5 минут */
      return hasData || restoredSections ? true : false;
    } catch(e) {
      if (userRoot() !== root) return 'error';
      console.error('pullIntoStore failed', e);
      setStatus('Нет связи', true);
      _loaded = false;
      _offline = true; _startRetry();
      /* Дадим app.js загрузить копию и отметить базу, затем продолжим сверку фоном. */
      if (navigator.onLine !== false) setTimeout(_retryPull, 0);
      return 'error';
    }
  }

  /* Приложение открылось без связи (данные из копии на телефоне). Пробуем подтянуть сервер,
     как только появится сеть: сервер становится основой, а правки, сделанные без связи, ложатся сверху и уходят на сервер */
  let _offline = false, _retryT = null, _base = null;
  /* слепок данных, с которых начали работу без связи: по нему понятно, что поменял ты, а что изменилось на сервере */
  function markBase() { if (_offline && !_base) try { _base = JSON.parse(JSON.stringify(Store.get() || {})); } catch (e) {} }
  const _isObj = (v) => v && typeof v === 'object';
  const _asArr = (v) => Array.isArray(v) ? v : (_isObj(v) && Object.keys(v).length && Object.keys(v).every(k => /^\d+$/.test(k)) ? Object.keys(v).sort((a, b) => a - b).map(k => v[k]) : null);
  /* трёхстороннее слияние: берём твои правки поверх сервера только там, где ты реально что-то менял;
     если одно и то же поле поменялось и тут, и на сервере, остаётся серверное, а конфликт отдельно архивируется */
  function merge3(b, l, r, conflicts, path = []) {
    if (_sameData(l, b)) return r;
    if (_sameData(r, b) || _sameData(l, r)) return l;
    const la = _asArr(l), ra = _asArr(r), ba = _asArr(b) || [];
    /* Стабильные id не дают сдвинутому индексу связать чужие записи или размножить одну запись.
       Формат массива и порядок сервера остаются прежними; новые локальные id добавляются в конец. */
    const ids = a => a && a.every(x => x && typeof x === 'object' && (typeof x.id === 'string' || typeof x.id === 'number')) && new Set(a.map(x => String(x.id))).size === a.length;
    if (la && ra && ids(la) && ids(ra) && ids(ba)) {
      const bm = new Map(ba.map(x => [String(x.id), x])), lm = new Map(la.map(x => [String(x.id), x])), rm = new Map(ra.map(x => [String(x.id), x]));
      const out = [];
      new Set([...rm.keys(), ...lm.keys(), ...bm.keys()]).forEach(id => {
        const v = merge3(bm.get(id), lm.get(id), rm.get(id), conflicts, path.concat(id));
        if (v != null) out.push(v);
      });
      return out;
    }
    if (la && ra) { const n = ba.length, out = [];
      for (let i = 0; i < Math.min(n, Math.max(la.length, ra.length)); i++) { const v = merge3(ba[i], la[i], ra[i], conflicts, path.concat(String(i))); if (v !== undefined) out.push(v); }
      ra.slice(n).forEach(x => out.push(x));
      la.slice(n).forEach(x => { if (!ra.slice(n).some(y => _sameData(x, y))) out.push(x); });
      return out; }
    if (_isObj(l) && _isObj(r) && !la && !ra) { const out = {}; const bo = _isObj(b) ? b : {};
      new Set(Object.keys(l).concat(Object.keys(r))).forEach(k => { const v = merge3(bo[k], l[k], r[k], conflicts, path.concat(k)); if (v !== undefined && v !== null) out[k] = v; });
      return out; }
    if (conflicts) conflicts.push({ path: path.join('.'), base: b, local: l, server: r });
    return r;
  }
  function _startRetry() {
    if (_retryT) return;
    _retryT = setInterval(_retryPull, 20000);
    window.addEventListener('online', _retryPull);
  }
  function _editingLocal() {
    const active = document.activeElement;
    return !!(document.querySelector?.('.tr-modal-overlay,.tr-dragging') || (active && /^(INPUT|TEXTAREA|SELECT)$/.test(active.tagName)));
  }
  async function _retryPull() {
    const root = userRoot();
    if (_loaded || !_offline || navigator.onLine === false || !root || !_auth.currentUser || isCoachUser(_auth.currentUser) || _editingLocal()) return;
    try {
      const snap = await Promise.race([get(ref(_db, root)), new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 8000))]);
      if (_loaded || userRoot() !== root || _editingLocal()) return;
      const remote = snap.exists() ? snap.val() : null;
      const tops = [...new Set([..._queue.keys()].map(p => String(p).split('.')[0]))]; _queue.clear();
      let mine = null; try { mine = JSON.parse(JSON.stringify(Store.get() || {})); } catch (e) {}
      const base = _base || {};
      /* Подтверждённо пустой сервер тоже заменяет локальную копию: удалённые
         записи не должны возвращаться при быстром старте. Неотправленные правки
         восстанавливаются ниже из журнала относительно их собственной базы. */
      _setBase(remote); Store.replaceAll(remote || {});
      if (remote) _snapshot(remote);
      _loaded = true; _offline = false; _base = null;
      clearInterval(_retryT); _retryT = null; window.removeEventListener('online', _retryPull);
      if (!_pollTimer) _pollTimer = setInterval(_silentPull, 300000);
      /* правки без связи накладываем аккуратно: только то, что поменял ты, не затирая свежее с сервера */
      const pendingTops = new Set(_pendingSections());
      if (mine) tops.forEach(top => { if (pendingTops.has(top)) return;
        try { const r = (remote || {})[top], m = merge3(base[top], mine[top], r); if (m !== undefined && !_sameData(m, r)) Store.set(top, m); } catch (e) {} });
      _restorePendingSections(remote);
      setStatus('Данные загружены');
      window.dispatchEvent(new CustomEvent('firebase-remote-update', { detail: { sections: Object.keys(Store.get() || {}), initialSync: true } }));
    } catch (e) {}
  }

  /* При сворачивании отправляем ТОЛЬКО несохранённые правки.
     Раньше тут целиком перезаписывался весь корень данных локальной копией —
     если на другом устройстве данные были новее, они затирались, и удалённые
     тренировки/цели «возвращались». */
  function _pushBeacon() {
    const root = userRoot();
    if (!_loaded || !root) return;
    if (_flushTimer) { clearTimeout(_flushTimer); _flushTimer = null; }
    if (_queue.size > 0) _flushQueue();
  }

  let _hiddenAt = 0;
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      _touchActivity();
      /* Вернулись в приложение — подтягиваем свежие данные с других устройств */
      if (Date.now() - _hiddenAt > 15000) _silentPull();
    } else {
      _hiddenAt = Date.now();
      _pushBeacon();
    }
  });
  window.addEventListener('pagehide', _pushBeacon);

  /* ── Firebase Auth API ── */
  /* ── Настройки из админки (settings/*, читаются всеми) ── */
  let _settings = null;
  async function loadSettings() {
    try {
      const snap = await Promise.race([
        get(ref(_db, 'settings')),
        new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 6000))
      ]);
      _settings = snap.exists() ? snap.val() : {};
    } catch (e) { _settings = _settings || {}; }
    window.APP_CONFIG = window.APP_CONFIG || {};
    if (_settings.freeUsersLimit) window.APP_CONFIG.freeUsersLimit = Number(_settings.freeUsersLimit);
    if (_settings.supportUrl) window.APP_CONFIG.supportUrl = _settings.supportUrl;
    window.APP_CONFIG.registrationOpen = _settings.registrationOpen !== false;
    return window.APP_CONFIG;
  }

  /* ── Реестр пользователей для админки: userIndex/{uid} ──
     Пишем только свои поля (правила не дают трогать blocked) */
  const ACTIVITY_WRITE_MS = 300000;
  const _activity = new Map();
  function _sendActivity(uid, state) {
    if (state.pending || (state.sentAt !== null && state.seenAt - state.sentAt < ACTIVITY_WRITE_MS)) return state.pending;
    const at = state.seenAt;
    state.pending = (async () => {
      try {
        /* Старый офлайн-заход не должен затереть более свежий с другого устройства.
           Это отдельная служебная метка, данные разделов здесь не читаются и не пишутся. */
        await runTransaction(ref(_db, 'userIndex/' + uid + '/lastSeen'), current => {
          if (_auth.currentUser?.uid !== uid) return;
          if (new Date(current).getTime() >= at) return;
          return new Date(at).toISOString();
        }, { applyLocally: false });
        if (_auth.currentUser?.uid === uid) state.sentAt = at;
      } catch (e) { /* Ошибка аналитики не мешает работе; следующая активность повторит отправку. */ }
    })().finally(() => {
      state.pending = null;
      /* Пока Firebase ждал сеть, пользователь мог ещё раз открыть приложение.
         Отправляем последний реальный заход, даже если страница уже скрыта. */
      if (_auth.currentUser?.uid === uid && state.seenAt - at >= ACTIVITY_WRITE_MS) _sendActivity(uid, state);
    });
    return state.pending;
  }
  function _touchActivity(user = _auth.currentUser) {
    if (!user || user.uid !== _auth.currentUser?.uid || isCoachUser(user) || document.visibilityState === 'hidden') return;
    let state = _activity.get(user.uid);
    if (!state) { state = { seenAt: 0, sentAt: null, pending: null }; _activity.set(user.uid, state); }
    state.seenAt = Date.now();
    return _sendActivity(user.uid, state);
  }
  window.addEventListener('pageshow', () => _touchActivity());
  window.addEventListener('focus', () => _touchActivity());
  window.addEventListener('online', () => _touchActivity());
  /* Таймер проверяет видимость каждую минуту; запись в базу не чаще раза в пять минут. */
  setInterval(() => _touchActivity(), 60000);

  async function touchUserIndex(user) {
    if (!user || user.uid !== _auth.currentUser?.uid || isCoachUser(user)) return;
    _touchActivity(user);
    const base = 'userIndex/' + user.uid + '/';
    const upd = {};
    upd[base + 'email'] = user.email || '';
    if (user.displayName) upd[base + 'name'] = user.displayName;
    upd[base + 'ua'] = (navigator.userAgent || '').slice(0, 180);
    const created = user.metadata && user.metadata.creationTime ? new Date(user.metadata.creationTime).toISOString() : new Date().toISOString();
    upd[base + 'createdAt'] = created;
    try { await update(ref(_db), upd); } catch (e) { /* правила ещё не обновлены — не критично */ }
  }

  /* ── Аналитика: только счётчики, без самих данных ──
     userIndex/{uid}/m = { c: {раздел: число}, d: {ГГГГММДД: 1}, pwa, nps }
     userIndex/{uid}/errs/e0..e4 = последние ошибки
     userIndex/{uid}/ref = откуда пришёл; refs/{кто позвал}/{uid} = для счётчика у пригласившего */
  async function track(c, day, extra) {
    const u = _auth.currentUser; if (!u || isCoachUser(u)) return;
    const base = 'userIndex/' + u.uid + '/m/', upd = {};
    Object.keys(c || {}).forEach(k => { if (c[k] > 0 && /^[a-z]{2,12}$/.test(k)) upd[base + 'c/' + k] = increment(c[k]); });
    if (day) upd[base + 'd/' + day] = 1;
    Object.keys(extra || {}).forEach(k => { if (/^(pwa|nps|w\/\d{8})$/.test(k)) upd[base + k] = extra[k]; });
    if (!Object.keys(upd).length) return;
    try { await update(ref(_db), upd); } catch (e) {}
  }
  let _errN = 0;
  async function logError(info) {
    const u = _auth.currentUser; if (!u || isCoachUser(u) || _errN >= 5) return;
    const slot = 'e' + (Math.floor(Date.now() / 1000) % 5); _errN++;
    try { await set(ref(_db, 'userIndex/' + u.uid + '/errs/' + slot), { msg: String(info.msg || '').slice(0, 300), src: String(info.src || '').slice(0, 160), scr: String(info.scr || '').slice(0, 60), at: new Date().toISOString(), ua: (navigator.userAgent || '').slice(0, 160) }); } catch (e) {}
  }
  /* Источник регистрации: ссылка друга, тренера или кабинета тренера */
  async function saveReferral(user, name) {
    let r = null, join = null;
    try { r = JSON.parse(localStorage.getItem('you_ref') || 'null'); join = localStorage.getItem('you_join'); } catch (e) {}
    let by = null, kind = null;
    if (join) { try { const inv = await findInvite(join); if (inv && inv.trainerUid) { by = inv.trainerUid; kind = 'client'; } } catch (e) {} }
    if (!by && r && r.by && r.by !== user.uid) { by = String(r.by).slice(0, 64); kind = r.kind === 'trainer' ? 'trainer' : 'friend'; }
    if (!by) return;
    const at = Date.now();
    try { await set(ref(_db, 'userIndex/' + user.uid + '/ref'), { by, kind, at }); } catch (e) {}
    try { await set(ref(_db, 'refs/' + by + '/' + user.uid), { kind, at, name: String(name || user.displayName || '').slice(0, 60) }); } catch (e) {}
    try { localStorage.removeItem('you_ref'); } catch (e) {}
  }
  async function myRefs() {
    const u = _auth.currentUser; if (!u) return null;
    try { const s = await get(ref(_db, 'refs/' + u.uid)); return s.exists() ? s.val() : {}; } catch (e) { return null; }
  }
  async function getIndexMeta() {
    const u = _auth.currentUser; if (!u) return null;
    try { const s = await get(ref(_db, 'userIndex/' + u.uid + '/m')); return s.exists() ? s.val() : {}; } catch (e) { return null; }
  }

  /* Личное сообщение от админа: userIndex/{uid}/notice = {text, at}; прочитано → noticeSeen = at */
  let _myIndex = null;
  async function getNotice(user) {
    if (!user) return null;
    try {
      const snap = await get(ref(_db, 'userIndex/' + user.uid));
      const v = snap.exists() ? snap.val() : {}; _myIndex = v;
      if (v.notice && v.notice.text && v.notice.at !== v.noticeSeen) return v.notice;
    } catch (e) {}
    return null;
  }
  async function markNoticeSeen(user, at) {
    if (!user) return;
    try { await set(ref(_db, 'userIndex/' + user.uid + '/noticeSeen'), at); } catch (e) {}
  }
  function getAnnouncement() {
    const a = _settings && _settings.announcement;
    return a && a.active && a.text ? a : null;
  }

  async function isBlocked(user, waitMs = 3000) {
    if (!user || isCoachUser(user)) return false;
    try {
      /* без сети не ждём: get() у Firebase офлайн может висеть бесконечно, а приложение должно открыться */
      if (navigator.onLine === false) return false;
      const snap = await _withT(get(ref(_db, 'userIndex/' + user.uid + '/blocked')), waitMs);
      return snap.exists() && snap.val() === true;
    } catch (e) { return false; }
  }

  /* ── Счётчик пользователей и лимит бесплатных мест ──
     stats/usersCount — сколько зарегистрировано (правила: читать всем, писать залогиненным) */
  function freeLimit() { return (window.APP_CONFIG && window.APP_CONFIG.freeUsersLimit) || 1000; }

  async function getUsersCount() {
    try {
      const snap = await Promise.race([
        get(ref(_db, 'stats/usersCount')),
        new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 6000))
      ]);
      const v = snap.exists() ? Number(snap.val()) : 0;
      return isFinite(v) ? v : 0;
    } catch (e) { return null; } /* нет доступа / нет сети — счётчик просто не показываем */
  }

  async function register(email, password, displayName) {
    await loadSettings();
    if (window.APP_CONFIG.registrationOpen === false) { const e = new Error('closed'); e.code = 'app/registration-closed'; throw e; }
    const limit = freeLimit();
    const before = await getUsersCount();
    if (before !== null && before >= limit) { const e = new Error('limit'); e.code = 'app/limit-reached'; throw e; }
    const cred = await createUserWithEmailAndPassword(_auth, email, password);
    /* Бронируем место атомарно: если пока регистрировались, места кончились — откатываем аккаунт */
    try {
      const tx = await runTransaction(ref(_db, 'stats/usersCount'), (c) => {
        c = Number(c) || 0;
        if (c >= limit) return; /* abort */
        return c + 1;
      });
      if (!tx.committed) {
        try { await deleteUser(cred.user); } catch (e) {}
        const e = new Error('limit'); e.code = 'app/limit-reached'; throw e;
      }
    } catch (e) {
      if (e.code === 'app/limit-reached') throw e;
      console.warn('usersCount not updated (проверь правила stats в Firebase)', e);
    }
    if (displayName) await updateProfile(cred.user, { displayName });
    touchUserIndex(cred.user);
    saveReferral(cred.user, displayName);
    return cred.user;
  }

  /* ── Управление тренером (из шапки тренировок) ── */
  async function getCoach() {
    const u = _auth.currentUser; if (!u || isCoachUser(u)) return null;
    const snap = await get(ref(_db, 'coaches/' + rootKeyFor(u)));
    return snap.exists() ? snap.val() : null;
  }
  async function setCoachPassword(password) {
    const u = _auth.currentUser; if (!u || isCoachUser(u)) throw new Error('no user');
    const key = rootKeyFor(u);
    /* Отдельный экземпляр Firebase, чтобы создание аккаунта тренера не разлогинило тебя */
    const second = initializeApp(window.FIREBASE_CONFIG, 'coach-setup-' + Date.now());
    const auth2 = getAuth(second);
    const alias = 'c' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7) + '@' + COACH_DOMAIN;
    const cred = await createUserWithEmailAndPassword(auth2, alias, password);
    const coachUid = cred.user.uid;
    try { await signOut(auth2); } catch (e) {}
    await set(ref(_db, 'coachLinks/' + coachUid), key);
    await set(ref(_db, 'coaches/' + key), { uid: coachUid, enabled: true, updatedAt: new Date().toISOString() });
    await set(ref(_db, 'coachAlias/' + await sha256(u.email)), alias);
    return true;
  }
  async function setCoachEnabled(on) {
    const u = _auth.currentUser; if (!u || isCoachUser(u)) return;
    await set(ref(_db, 'coaches/' + rootKeyFor(u) + '/enabled'), !!on);
  }
  async function removeCoach() {
    const u = _auth.currentUser; if (!u || isCoachUser(u)) return;
    await set(ref(_db, 'coaches/' + rootKeyFor(u)), null);
    await set(ref(_db, 'coachAlias/' + await sha256(u.email)), null);
  }

  /* ── Обратная связь → feedback/{id} ── */
  async function sendFeedback(data) {
    const u = _auth.currentUser;
    const payload = {
      type: data.type || 'other', text: String(data.text || '').slice(0, 4000),
      contact: String(data.contact || '').slice(0, 200),
      telegram: String(data.telegram || '').slice(0, 64),
      uid: u ? u.uid : null, email: u ? u.email : null,
      at: new Date().toISOString(), ua: navigator.userAgent.slice(0, 200)
    };
    if (data.score != null) payload.score = Math.max(0, Math.min(10, Math.round(+data.score) || 0));
    await Promise.race([
      push(ref(_db, 'feedback'), payload),
      new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 8000))
    ]);
    return true;
  }

  async function login(email, password) {
    let cred;
    try {
      cred = await signInWithEmailAndPassword(_auth, email, password);
    } catch (e) {
      /* Не подошёл пароль владельца — может, это пароль тренера */
      let alias = null;
      try { const a = await get(ref(_db, 'coachAlias/' + await sha256(email))); alias = a.exists() ? a.val() : null; } catch (x) {}
      if (!alias) throw e;
      cred = await signInWithEmailAndPassword(_auth, alias, password); /* ошибка → «неверный пароль» */
      _coachRoot = null;
      return cred.user;
    }
    if (await isBlocked(cred.user)) {
      await signOut(_auth);
      const e = new Error('blocked'); e.code = 'app/blocked'; throw e;
    }
    touchUserIndex(cred.user);
    return cred.user;
  }

  async function logout() {
    _loaded = false; _offline = false; if (_retryT) { clearInterval(_retryT); _retryT = null; }
    _queue.clear(); clearTimeout(_flushTimer); _flushTimer = null; _setBase(null); _base = null; _conflictMessage = null;
    _coachRoot = null;
    try { _myTrainer = null; stopWatch(); stopSlots(); _slots = null; localStorage.removeItem('you_slots'); localStorage.removeItem('nik_backup_uid'); if (_linkUnsub) { _linkUnsub(); _linkUnsub = null; } } catch (e) {}
    Store.replaceAll(Store.defaultData ? Store.defaultData() : {});
    await signOut(_auth);
  }

  function onAuth(callback) {
    return onAuthStateChanged(_auth, callback);
  }

  function currentUser() {
    return _auth.currentUser;
  }

  /* Сброс пароля: Firebase присылает письмо со ссылкой */
  async function idToken() { return _auth && _auth.currentUser ? _auth.currentUser.getIdToken() : null; }

  async function resetPassword(email) {
    if (!_auth) throw new Error('not-configured');
    try { _auth.languageCode = 'ru'; } catch (e) {}
    await sendPasswordResetEmail(_auth, String(email || '').trim());
  }

  /* ════════ Тренеры и клиенты (B2B) ════════
     trainers/{uid}            — профиль тренера (name, code, limit)
     invites/{code}            — код приглашения → тренер
     clientTrainer/{key}       — у клиента (key = uid или 'nik-data') его тренер
     trainerClients/{t}/{key}  — список клиентов тренера
     Тренер пишет только в training клиента и ставит training.coachRev */
  let _myTrainer = null, _revUnsub = null;
  const myKey = () => rootKeyFor(_auth.currentUser);
  function genCode() { const a = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; let c = ''; for (let i = 0; i < 6; i++) c += a[Math.floor(Math.random() * a.length)]; return c; }
  async function isTrainer() { const u = _auth.currentUser; if (!u || isCoachUser(u)) return false; try { return (await get(ref(_db, 'trainers/' + u.uid))).exists(); } catch (e) { return false; } }
  async function becomeTrainer(name) {
    const u = _auth.currentUser; if (!u) throw new Error('auth');
    const ex = await get(ref(_db, 'trainers/' + u.uid)); if (ex.exists()) return ex.val();
    let code = genCode();
    for (let i = 0; i < 5 && (await get(ref(_db, 'invites/' + code))).exists(); i++) code = genCode();
    const t = { name: String(name || u.displayName || u.email.split('@')[0]).slice(0, 60), email: u.email, createdAt: Date.now(), tier: 'free', limit: 50, code };
    await set(ref(_db, 'trainers/' + u.uid), t);
    await set(ref(_db, 'invites/' + code), { trainerUid: u.uid, name: t.name, createdAt: Date.now() });
    return t;
  }
  /* ════════ Общие шаблоны планов: ссылка you-app.ru/#/t/КОД ════════
     sharedTemplates/{code}          — сам шаблон (автор, название, недели), читать может любой вошедший
     sharedTemplateUses/{code}/{uid} — кто взял себе (по одному разу)
     userShared/{uid}/{code}         — список ссылок автора */
  const TPL_ABC = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const tplCode = () => Array.from({ length: 6 }, () => TPL_ABC[Math.floor(Math.random() * TPL_ABC.length)]).join('');
  async function shareTemplate(tpl, authorName) {
    const u = _auth.currentUser; if (!u) throw new Error('auth');
    let code = tplCode();
    for (let i = 0; i < 5 && (await get(ref(_db, 'sharedTemplates/' + code))).exists(); i++) code = tplCode();
    const rec = Object.assign({}, tpl, { code, authorUid: u.uid, authorName: String(authorName || u.displayName || 'Автор').slice(0, 60), createdAt: Date.now() });
    await set(ref(_db, 'sharedTemplates/' + code), sanitizeKeys(rec));
    await set(ref(_db, 'userShared/' + u.uid + '/' + code), { name: rec.name, at: rec.createdAt });
    return code;
  }
  async function getShared(code) {
    code = String(code || '').trim().toUpperCase(); if (!code) return null;
    const s = await get(ref(_db, 'sharedTemplates/' + code)); if (!s.exists()) return null;
    let uses = 0; try { const us = await get(ref(_db, 'sharedTemplateUses/' + code)); uses = us.exists() ? Object.keys(us.val()).length : 0; } catch (e) {}
    return Object.assign({ code }, s.val(), { uses });
  }
  async function markSharedUse(code) { const u = _auth.currentUser; if (!u) return; try { await set(ref(_db, 'sharedTemplateUses/' + code + '/' + u.uid), Date.now()); } catch (e) {} }
  async function mySharedList() {
    const u = _auth.currentUser; if (!u) return [];
    /* Только коды шаблонов: личные файлы _recipes сюда не загружаются. Ключи индексируются Firebase автоматически. */
    const s = await get(query(ref(_db, 'userShared/' + u.uid), orderByKey(), startAt('0'), endAt('Z\uf8ff'))); if (!s.exists()) return [];
    const list = Object.entries(s.val()).filter(([code]) => /^[A-Z0-9]{6,10}$/.test(code)).map(([code, v]) => ({ code, name: v && v.name, at: v && v.at, uses: 0 }));
    await Promise.all(list.map(async x => { try { const us = await get(ref(_db, 'sharedTemplateUses/' + x.code)); x.uses = us.exists() ? Object.keys(us.val()).length : 0; } catch (e) {} }));
    return list.sort((a, b) => (b.at || 0) - (a.at || 0));
  }
  async function removeShared(code) {
    const u = _auth.currentUser; if (!u) return;
    await set(ref(_db, 'sharedTemplates/' + code), null);
    await set(ref(_db, 'userShared/' + u.uid + '/' + code), null);
  }

  /* Личная библиотека, отдельно от users/{uid} и nik-data: ни запуск, ни резервные копии Store
     не скачивают документы. Действующие правила userShared разрешают доступ только auth.uid.
     index содержит обложки и описания; files читается только по одному выбранному id. */
  function recipeRoot(uid, id) {
    const u = _auth.currentUser;
    if (!u || u.uid !== uid || !window.AUTH_CONFIG?.ownerEmail || u.email !== window.AUTH_CONFIG.ownerEmail || isCoachUser(u) || window.__coachMode) throw new Error('recipe-auth');
    if (id !== undefined && !/^[a-zA-Z0-9_-]{10,80}$/.test(id)) throw new Error('recipe-id');
    return 'userShared/' + uid + '/_recipes';
  }
  async function recipeIndex(uid) {
    const path = recipeRoot(uid), snap = await get(ref(_db, path + '/index'));
    recipeRoot(uid); return snap.exists() ? snap.val() : {};
  }
  async function recipeFile(uid, id) {
    const path = recipeRoot(uid, id), snap = await get(ref(_db, path + '/files/' + id));
    recipeRoot(uid, id); return snap.exists() ? snap.val() : null;
  }
  async function recipePut(uid, id, meta, file) {
    const path = recipeRoot(uid, id), changes = { ['index/' + id]: sanitizeKeys(meta) };
    if (file) changes['files/' + id] = file;
    await update(ref(_db, path), changes);
    recipeRoot(uid, id);
  }
  async function recipeDelete(uid, id) {
    const path = recipeRoot(uid, id);
    await update(ref(_db, path), { ['index/' + id]: null, ['files/' + id]: null });
    recipeRoot(uid, id);
  }

  /* ── Общие челленджи ──
     chGroups/{code}           условия (пишет автор), читает любой вошедший по коду
     chMembers/{code}/{uid}    строка участника: имя и прогресс (каждый пишет только свою) */
  async function chCreate(def, ownerName) {
    const u = _auth.currentUser; if (!u) throw new Error('auth');
    let code = tplCode();
    for (let i = 0; i < 5 && (await get(ref(_db, 'chGroups/' + code))).exists(); i++) code = tplCode();
    const rec = Object.assign({}, def, { code, ownerUid: u.uid, ownerName: String(ownerName || u.displayName || 'Участник').slice(0, 40), createdAt: Date.now() });
    await set(ref(_db, 'chGroups/' + code), sanitizeKeys(rec));
    return code;
  }
  async function chGet(code) {
    code = String(code || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, ''); if (!code) return null;
    const s = await get(ref(_db, 'chGroups/' + code)); if (!s.exists()) return null;
    let members = {}; try { const m = await get(ref(_db, 'chMembers/' + code)); members = m.exists() ? m.val() : {}; } catch (e) {}
    return Object.assign({ code }, s.val(), { members });
  }
  async function chPut(code, row) { const u = _auth.currentUser; if (!u || !code) return; await set(ref(_db, 'chMembers/' + code + '/' + u.uid), row ? sanitizeKeys(row) : null); }
  function chWatch(code, cb) { if (!code) return () => {}; return onValue(ref(_db, 'chMembers/' + code), (snap) => cb(snap.val() || {}), () => {}); }
  const chMe = () => (_auth.currentUser || {}).uid || '';

  async function findInvite(code) {
    code = String(code || '').trim().toUpperCase(); if (!code) return null;
    const s = await get(ref(_db, 'invites/' + code)); return s.exists() ? { code, ...s.val() } : null;
  }
  async function myTrainer() {
    const k = myKey(); if (!k || isCoachUser(_auth.currentUser)) return null;
    try { const s = await get(ref(_db, 'clientTrainer/' + k)); _myTrainer = s.exists() ? s.val() : null; } catch (e) { _myTrainer = null; }
    await cleanupPrev(k);
    if (_myTrainer) watchCoachRev(); else stopWatch();
    watchLink();
    loadSlots().catch(() => {});
    return _myTrainer;
  }
  /* записи тренера на меня: clientSlots/{мой ключ}/{id} = { t, tn, d, tm, dur, rep, skip, note }.
     Берём только от текущего тренера. Кэш в localStorage, чтобы «Фокус дня» видел сразу */
  let _slots = null, _slotsUnsub = null, _slotsK = null;
  function slotsCached() { if (_slots) return _slots; try { return JSON.parse(localStorage.getItem('you_slots') || '[]'); } catch (e) { return []; } }
  function setSlots(v) { _slots = v; try { if (v.length) localStorage.setItem('you_slots', JSON.stringify(v)); else localStorage.removeItem('you_slots'); } catch (e) {} try { window.dispatchEvent(new CustomEvent('you-slots')); } catch (e) {} }
  function stopSlots() { if (_slotsUnsub) { try { _slotsUnsub(); } catch (e) {} } _slotsUnsub = null; _slotsK = null; }
  function loadSlots() {
    const k = myKey(); const t = _myTrainer;
    if (!k || !t || !t.trainerUid) { stopSlots(); setSlots([]); return Promise.resolve([]); }
    if (_slotsUnsub && _slotsK === k) return Promise.resolve(slotsCached());
    stopSlots(); _slotsK = k;
    return new Promise(res => {
      _slotsUnsub = onValue(ref(_db, 'clientSlots/' + k), (snap) => {
        const cur = _myTrainer && _myTrainer.trainerUid;
        setSlots(snap.exists() ? Object.entries(snap.val() || {}).map(([id, v]) => ({ id, ...v })).filter(x => x && cur && x.t === cur && /^\d{4}-\d{2}-\d{2}$/.test(String(x.d))) : []);
        res(_slots);
      }, () => res(slotsCached()));
    });
  }
  /* записи на конкретный день (с учётом повторов каждую неделю и отменённых дат) */
  function slotsOn(date) {
    const k = date.getFullYear() + '-' + String(date.getMonth() + 1).padStart(2, '0') + '-' + String(date.getDate()).padStart(2, '0');
    const wd = date.getDay();
    const fy = (s) => { const [y, m, d] = String(s).split('-').map(Number); return new Date(y, m - 1, d); };
    return slotsCached().filter(x => x.rep ? (fy(x.d).getDay() === wd && k >= x.d && !(x.skip || {})[k]) : x.d === k).sort((a, b) => String(a.tm || '').localeCompare(String(b.tm || '')));
  }
  /* Новый тренер подключился по ключу → убираем себя из списка прежнего */
  async function cleanupPrev(k) {
    const t = _myTrainer; if (!t || !t.prev || t.prev === t.trainerUid) return;
    try { await set(ref(_db, 'trainerClients/' + t.prev + '/' + k), null); await set(ref(_db, 'clientTrainer/' + k + '/prev'), null); } catch (e) {}
    delete t.prev;
  }
  /* Следим за связью с тренером: тренер может подключиться по ключу в любой момент */
  let _linkUnsub = null;
  function watchLink() {
    if (_linkUnsub) return; const k = myKey(); if (!k) return;
    _linkUnsub = onValue(ref(_db, 'clientTrainer/' + k), async (snap) => {
      const v = snap.exists() ? snap.val() : null;
      const was = _myTrainer ? _myTrainer.trainerUid : null, now = v ? v.trainerUid : null;
      _myTrainer = v;
      if (v) { await cleanupPrev(k); watchCoachRev(); } else stopWatch();
      if (was !== now) window.dispatchEvent(new CustomEvent('trainer-link-change', { detail: { trainer: v } }));
      if (was !== now) { stopSlots(); loadSlots().catch(() => {}); }
    }, () => {});
  }

  /* ── Ключ доступа: клиент выдаёт его тренеру сам ──
     accessKeys/{KEY} = { key, uid, root, name, email, createdAt, expiresAt, prev } */
  const KEY_TTL = 24 * 3600 * 1000;
  function genKey() { const a = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789', r = new Uint32Array(8); crypto.getRandomValues(r); let c = ''; for (let i = 0; i < 8; i++) c += a[r[i] % a.length]; return c; }
  async function createAccessKey(fullName) {
    const u = _auth.currentUser; if (!u) throw { code: 'auth' };
    await revokeAccessKey();
    let code = genKey();
    for (let i = 0; i < 5 && (await get(ref(_db, 'accessKeys/' + code))).exists(); i++) code = genKey();
    const now = Date.now(), cur = _myTrainer || await myTrainer();
    const rec = { key: myKey(), uid: u.uid, root: userRoot(), name: String(fullName).slice(0, 80), email: u.email || '', createdAt: now, expiresAt: now + KEY_TTL };
    if (cur) rec.prev = cur.trainerUid;
    await set(ref(_db, 'accessKeys/' + code), rec);
    try { localStorage.setItem('you_akey_' + u.uid, JSON.stringify({ code, expiresAt: rec.expiresAt, name: rec.name })); } catch (e) {}
    watchLink();
    return { code, ...rec };
  }
  function myAccessKey() {
    const u = _auth.currentUser; if (!u) return null;
    try { const v = JSON.parse(localStorage.getItem('you_akey_' + u.uid) || 'null'); return v && v.expiresAt > Date.now() ? v : null; } catch (e) { return null; }
  }
  async function revokeAccessKey() {
    const u = _auth.currentUser; if (!u) return;
    let v = null; try { v = JSON.parse(localStorage.getItem('you_akey_' + u.uid) || 'null'); } catch (e) {}
    if (v && v.code) { try { await set(ref(_db, 'accessKeys/' + v.code), null); } catch (e) {} }
    try { localStorage.removeItem('you_akey_' + u.uid); } catch (e) {}
  }
  async function connectTrainer(code, fullName) {
    const u = _auth.currentUser; if (!u) throw { code: 'auth' };
    const inv = await findInvite(code); if (!inv) throw { code: 'not-found' };
    if (inv.trainerUid === u.uid) throw { code: 'self' };
    if (inv.full) throw { code: 'full' };
    const k = myKey(); const old = await myTrainer();
    if (old && old.trainerUid !== inv.trainerUid) { try { await set(ref(_db, 'trainerClients/' + old.trainerUid + '/' + k), null); } catch (e) {} }
    const now = Date.now();
    await set(ref(_db, 'clientTrainer/' + k), { trainerUid: inv.trainerUid, name: inv.name || 'Тренер', code: inv.code, since: now, uid: u.uid });
    await set(ref(_db, 'trainerClients/' + inv.trainerUid + '/' + k), { uid: u.uid, email: u.email || '', name: String(fullName || u.displayName || '').slice(0, 80), code: inv.code, since: now, root: userRoot() });
    _myTrainer = { trainerUid: inv.trainerUid, name: inv.name, code: inv.code, since: now };
    watchCoachRev();
    return _myTrainer;
  }
  async function disconnectTrainer() {
    const k = myKey(); const t = _myTrainer || await myTrainer(); if (!t) return;
    try { await set(ref(_db, 'trainerClients/' + t.trainerUid + '/' + k), null); } catch (e) {}
    await set(ref(_db, 'clientTrainer/' + k), null);
    _myTrainer = null; stopWatch();
  }
  /* Тренер поменял план → сразу подтягиваем тренировки */
  function watchCoachRev() {
    if (_revUnsub) return; const root = userRoot(); if (!root) return;
    _revUnsub = onValue(ref(_db, root + '/training/coachRev'), async (snap) => {
      const srv = snap.exists() ? +snap.val() : 0, loc = +((Store.get().training || {}).coachRev || 0);
      if (!srv || srv <= loc || _queue.size > 0 || _flushing) return;
      try {
        const ts = await get(ref(_db, root + '/training'));
        if (!ts.exists() || userRoot() !== root || _queue.size > 0 || _flushing) return;
        const cur = Store.get(); cur.training = ts.val(); Store.replaceAll(cur);
        window.dispatchEvent(new CustomEvent('coach-plan-update', { detail: {} }));
      } catch (e) {}
    });
  }
  /* ── Телефон и часы: личный ящик inbox/<ключ> ──
     Команды iPhone и MacroDroid пишут туда без входа (знают только ключ), читать и удалять может только владелец.
     inboxOwner/<ключ> = uid: по нему правила пускают владельца. Каждую запись забираем транзакцией,
     чтобы два открытых устройства не записали одну трату дважды */
  async function inboxClaim(key) {
    const u = _auth.currentUser; if (!u || !/^[A-Za-z0-9]{24}$/.test(key)) throw new Error('nokey');
    const r = ref(_db, 'inboxOwner/' + key); const s = await get(r);
    if (!s.exists()) await set(r, u.uid); else if (s.val() !== u.uid) throw new Error('taken');
  }
  async function inboxDrop(key) {
    if (!_auth.currentUser || !/^[A-Za-z0-9]{24}$/.test(key)) return;
    await update(ref(_db), { ['inbox/' + key]: null, ['inboxOwner/' + key]: null });
  }
  async function inboxTake(key, max) {
    if (!_auth.currentUser || !/^[A-Za-z0-9]{24}$/.test(key)) return [];
    const s = await get(ref(_db, 'inbox/' + key)); if (!s.exists()) return [];
    const v = s.val() || {}, out = [];
    for (const id of Object.keys(v).sort().slice(0, max || 60)) {
      let got = null;
      try {
        const tr = await runTransaction(ref(_db, 'inbox/' + key + '/' + id), (cur) => { got = cur; return null; }, { applyLocally: false });
        if (tr.committed && got) out.push(Object.assign({}, got, { _id: id }));
      } catch (e) {}
    }
    return out;
  }
  /* ── Настройки аккаунта: имя, почта, пароль ── */
  function _authErr(e) {
    const c = (e && e.code) || '';
    return ({ 'auth/wrong-password': 'Неверный текущий пароль', 'auth/invalid-credential': 'Неверный текущий пароль', 'auth/invalid-login-credentials': 'Неверный текущий пароль',
      'auth/weak-password': 'Новый пароль слишком простой, нужно минимум 6 символов', 'auth/email-already-in-use': 'Эта почта уже занята другим аккаунтом',
      'auth/invalid-email': 'Почта написана с ошибкой', 'auth/too-many-requests': 'Слишком много попыток, попробуй позже', 'auth/network-request-failed': 'Нет связи',
      'auth/requires-recent-login': 'Войди в аккаунт заново и повтори', 'auth/operation-not-allowed': 'Смена почты сейчас недоступна' })[c] || 'Не получилось, попробуй ещё раз';
  }
  async function _reauth(pass) { const u = _auth.currentUser; if (!u || !u.email) throw { code: 'auth/requires-recent-login' }; await reauthenticateWithCredential(u, EmailAuthProvider.credential(u.email, pass)); return u; }
  async function accountSetName(name) {
    const u = _auth.currentUser; if (!u) return { ok: false, err: 'Войди в аккаунт' };
    try { await updateProfile(u, { displayName: String(name || '').trim().slice(0, 60) }); try { touchUserIndex(u); } catch (e) {} return { ok: true }; } catch (e) { return { ok: false, err: _authErr(e) }; }
  }
  async function accountSetPassword(cur, next) {
    try { const u = await _reauth(cur); await updatePassword(u, next); return { ok: true }; } catch (e) { return { ok: false, err: _authErr(e) }; }
  }
  /* почта меняется после подтверждения из письма на новый адрес. У владельца данные привязаны к почте, ему смену не даём */
  async function accountSetEmail(cur, email) {
    const owner = (window.AUTH_CONFIG && AUTH_CONFIG.ownerEmail || '').toLowerCase(), u0 = _auth.currentUser;
    if (u0 && owner && (u0.email || '').toLowerCase() === owner) return { ok: false, err: 'У этого аккаунта почту меняем вручную: к ней привязаны данные. Напиши Claude, он перенесёт' };
    try { const u = await _reauth(cur); await verifyBeforeUpdateEmail(u, String(email || '').trim()); return { ok: true }; } catch (e) { return { ok: false, err: _authErr(e) }; }
  }

  function stopWatch() { if (_revUnsub) { try { _revUnsub(); } catch (e) {} _revUnsub = null; } }

  return {
    shareTemplate, getShared, markSharedUse, mySharedList, removeShared,
    recipeIndex, recipeFile, recipePut, recipeDelete,
    chCreate, chGet, chPut, chWatch, chMe,
    isTrainer, becomeTrainer, findInvite, myTrainer, createAccessKey, myAccessKey, revokeAccessKey, connectTrainer, disconnectTrainer, myTrainerCached: () => _myTrainer, loadSlots, slotsOn,
    inboxClaim, inboxDrop, inboxTake,
    /* быстрый старт: экран уже показан из копии на телефоне, сервер подтягиваем фоном (правки за это время не теряются) */
    markBase,
    startLocal: () => { if (!userRoot() || isCoachUser(_auth.currentUser)) return false; _loaded = false; _offline = true; _startRetry(); _retryPull(); return true; },
    isConfigured, pullIntoStore, scheduleSave, resetPassword, idToken,
    pushNow: _pushBeacon,
    register, login, logout, onAuth, currentUser, accountSetName, accountSetPassword, accountSetEmail,
    getUsersCount, sendFeedback, freeLimit, loadSettings, touchUserIndex, isBlocked,
    getNotice, markNoticeSeen, getAnnouncement, myIndexCached: () => _myIndex, track, logError, myRefs, getIndexMeta, saveReferral,
    isCoach: () => isCoachUser(_auth.currentUser), getCoach, setCoachPassword, setCoachEnabled, removeCoach,
    getConfig: () => window.FIREBASE_CONFIG
  };
})();

window.FirebaseSync = FirebaseSync;
