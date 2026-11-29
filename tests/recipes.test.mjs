import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

function client(email = 'owner@test.invalid', uid = 'owner-uid') {
  const server = { userShared: { [uid]: { AB2345: { name: 'План', at: 1 }, _recipes: { index: {}, files: {} } } }, users: { [uid]: { training: { coachNote: 'Сохранить' } } } };
  const reads = [], writes = [], auth = { currentUser: { uid, email } };
  const read = path => path.split('/').reduce((o, k) => o?.[k], server);
  const write = (path, value) => { const keys = path.split('/'); let o = server; for (const k of keys.slice(0, -1)) o = o[k] ??= {}; if (value === null) delete o[keys.at(-1)]; else o[keys.at(-1)] = structuredClone(value); };
  const ctx = vm.createContext({
    console, FIREBASE_CONFIG: {}, AUTH_CONFIG: { ownerEmail: 'owner@test.invalid' }, document: { addEventListener() {} }, addEventListener() {}, setInterval() {}, clearInterval() {}, setTimeout() {}, clearTimeout() {},
    initializeApp: () => ({}), getDatabase: () => ({}), getAuth: () => auth, ref: (_, path) => path,
    query: (path, ...filters) => ({ path, filters }), orderByKey: () => ({}), startAt: value => ({ start: value }), endAt: value => ({ end: value }),
    get: async target => {
      reads.push(target); let value = read(target.path || target);
      if (target.filters && value) { const start = target.filters.find(f => f.start)?.start, end = target.filters.find(f => f.end)?.end; value = Object.fromEntries(Object.entries(value).filter(([key]) => key >= start && key <= end)); }
      return { exists: () => value != null, val: () => structuredClone(value) };
    },
    update: async (path, changes) => { writes.push({ path, changes }); for (const [key, value] of Object.entries(changes)) write(path + '/' + key, value); },
  }); ctx.window = ctx;
  const source = readFileSync(new URL('../js/firebase-sync.js', import.meta.url), 'utf8').replace(/^import\s[\s\S]*?from\s+"[^"]+";\s*/gm, '');
  vm.runInContext(source, ctx);
  return { api: ctx.FirebaseSync, server, ctx, auth, reads, writes };
}
const id = 'recipe-test-123', meta = { id, title: 'Смузи', type: 'pdf', size: 3 }, file = { chunks: ['YWJj'], size: 3, mime: 'application/pdf' };

test('recipes publish a file and its card atomically outside startup data', async () => {
  const c = client(); await c.api.recipePut('owner-uid', id, meta, file);
  assert.equal(c.writes.length, 1);
  assert.equal(c.writes[0].path, 'userShared/owner-uid/_recipes');
  assert.deepEqual(Object.keys(c.writes[0].changes).sort(), ['files/' + id, 'index/' + id]);
  assert.equal(c.server.users['owner-uid'].training.coachNote, 'Сохранить');
  await c.api.recipeIndex('owner-uid');
  assert.equal(c.reads.at(-1), 'userShared/owner-uid/_recipes/index');
  await c.api.recipeFile('owner-uid', id);
  assert.equal(c.reads.at(-1), 'userShared/owner-uid/_recipes/files/' + id);
});
test('renaming keeps the original file; deleting removes both file and card only', async () => {
  const c = client(); await c.api.recipePut('owner-uid', id, meta, file);
  await c.api.recipePut('owner-uid', id, { ...meta, title: 'После тренировки' });
  assert.deepEqual(c.server.userShared['owner-uid']._recipes.files[id], file);
  await c.api.recipeDelete('owner-uid', id);
  assert.equal(c.server.userShared['owner-uid']._recipes.files[id], undefined);
  assert.equal(c.server.userShared['owner-uid']._recipes.index[id], undefined);
  assert.equal(c.server.userShared['owner-uid'].AB2345.name, 'План');
});
test('recipes are owner-only, including direct API calls and coach preview', async () => {
  for (const c of [client('other@test.invalid'), client()]) {
    if (c.auth.currentUser.email.startsWith('owner')) c.ctx.__coachMode = true;
    for (const fn of [() => c.api.recipeIndex('owner-uid'), () => c.api.recipeFile('owner-uid', id), () => c.api.recipePut('owner-uid', id, meta, file), () => c.api.recipeDelete('owner-uid', id)]) await assert.rejects(fn, /recipe-auth/);
    assert.equal(c.reads.length, 0); assert.equal(c.writes.length, 0);
  }
});
test('recipes reject a different account and invalid paths before reading or writing', async () => {
  const c = client();
  await assert.rejects(() => c.api.recipeIndex('other-uid'), /recipe-auth/);
  await assert.rejects(() => c.api.recipePut('owner-uid', '../outside/path', meta, file), /recipe-id/);
  assert.equal(c.reads.length, 0); assert.equal(c.writes.length, 0);
});
test('a session change during a download never returns the previous account file', async () => {
  const c = client(); const request = c.api.recipeFile('owner-uid', id); c.auth.currentUser = { uid: 'other', email: 'other@test.invalid' };
  await assert.rejects(request, /recipe-auth/);
});
test('shared plan listing excludes the complete private recipe subtree in its server query', async () => {
  const c = client(); await c.api.recipePut('owner-uid', id, meta, file);
  const list = await c.api.mySharedList();
  assert.equal(list.length, 1); assert.equal(list[0].code, 'AB2345');
  const query = c.reads[0]; assert.equal(query.path, 'userShared/owner-uid');
  assert.ok('_recipes' > query.filters.find(f => f.end).end);
  const rules = JSON.parse(readFileSync(new URL('../FIREBASE_RULES.json', import.meta.url), 'utf8')).rules.userShared.$uid;
  assert.match(rules['.read'], /\$uid === auth.uid/); assert.match(rules['.write'], /\$uid === auth.uid/);
});
