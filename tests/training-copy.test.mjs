import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
const source = readFileSync(new URL('../js/screens/training.js', import.meta.url), 'utf8');
function client() {
  let id = 0; const c = vm.createContext({ trUid: () => 'new-' + ++id });
  vm.runInContext(source.slice(source.indexOf('function trMigrateDayToSessions('), source.indexOf('/* экранирование текста пользователя')), c);
  return c;
}
const plan = () => ({ weeks: [{ days: [
  { date: '02.12', done: { by: 'client', at: 1 }, comment: 'Исходная заметка', sessions: [{ id: 'original', type: 'Тренажерный зал', groups: ['Спина'], ai: true, aiQ: 'queue-1', aiSig: 'signature', aiOk: true, exercises: [{ id: 'exercise', name: 'Пуловер на верхнем блоке', kind: 'strength', sets: 3, reps: 15, weight: 27, setDetails: [{ reps: 15, weight: 27 }] }] }] },
  { date: '04.12', comment: 'Заметка назначения', sessions: [{ type: 'Теннис', exercises: [{ kind: 'time_calorie', play: 45 }] }] }
] }] });
test('copying adds an independent session, preserving the source and existing destination records', () => {
  const c = client(), p = plan(), before = JSON.stringify(p.weeks[0].days[0]);
  const copied = c.trCopySessionToDay(p, 0, 0, 0, 0, 1);
  assert.equal(JSON.stringify(p.weeks[0].days[0]), before);
  const target = p.weeks[0].days[1]; assert.equal(target.sessions.length, 2); assert.equal(target.sessions[0].type, 'Теннис'); assert.equal(target.comment, 'Заметка назначения'); assert.equal(target.done, undefined);
  assert.equal(copied.exercises[0].weight, 27); assert.equal(copied.exercises[0].reps, 15);
  copied.groups.push('Руки'); copied.exercises[0].setDetails[0].weight = 30;
  assert.equal(JSON.stringify(p.weeks[0].days[0]), before);
  assert.notEqual(copied.id, 'original'); assert.notEqual(copied.exercises[0].id, 'exercise');
  for (const key of ['ai', 'aiQ', 'aiSig', 'aiOk']) assert.equal(copied[key], undefined);
});
test('legacy session shapes copy without modifying the original record', () => {
  const c = client(), source = { type: 'Силовая', groups: { 0: 'Грудь' }, exercises: { 0: { name: 'Жим', sets: 3 } } }, p = { weeks: [{ days: [source, {}] }] }, before = JSON.stringify(source);
  assert.equal(c.trCopySessionToDay(p, 0, 0, 0, 0, 1).exercises[0].name, 'Жим');
  assert.equal(JSON.stringify(source), before);
});
test('invalid or same-day copy does not modify the plan', () => {
  const c = client(), p = plan(), before = JSON.stringify(p);
  for (const args of [[0, 0, 0, 0, 0], [0, 0, 9, 0, 1], [0, 0, 0, 9, 0]]) assert.equal(c.trCopySessionToDay(p, ...args), null);
  assert.equal(JSON.stringify(p), before);
});
