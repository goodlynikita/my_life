import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
const source = readFileSync(new URL('../js/screens/training.js', import.meta.url), 'utf8');
function client(last) {
  const c = vm.createContext({ trFindLastStrength: () => last ? { ex: last, date: '17.11' } : null, trTopSet: ex => ex, trSetsStr: ex => `${ex.sets} × ${ex.reps} · ${ex.weight} кг`, trEsc: String, fetch: () => { throw Error('recommendations must work offline'); } });
  vm.runInContext(source.slice(source.indexOf('function trNameKey('), source.indexOf('/* какое название семейства')), c);
  vm.runInContext(source.slice(source.indexOf('const EXERCISE_PROGRESSION ='), source.indexOf('/* Крайнее выполнение')), c);
  vm.runInContext(source.slice(source.indexOf('function trProgressionHint('), source.indexOf('function trRenderExercise(')), c);
  return c;
}
test('pullover variants show a recommendation in addition to the previous record', () => {
  const c = client({ sets: 3, reps: 15, weight: 27 });
  for (const name of ['Пуловер на верхнем блоке', 'ПУЛОВЕР', 'Пуловер с канатом']) {
    const hint = c.trProgressionHint(null, name); assert.equal(hint.type, 'increase'); assert.match(hint.html, /tr-prog-target/); assert.match(hint.html, /17.11/);
  }
});
test('normalization preserves known progression for different grip and spelling', () => {
  const c = client(); const p = c.trGetProgression('  ТЯГА верхнего блока (широкий хват) ');
  assert.equal(p.step, 5); assert.equal(p.min, 8); assert.equal(p.max, 12);
});
test('a custom strength exercise gets a target without inventing an equipment weight increment', () => {
  const c = client({ sets: 3, reps: 12, weight: 27 }); const hint = c.trProgressionHint(null, 'Жим в хаммере');
  assert.match(hint.html, /минимальный доступный вес/); assert.doesNotMatch(hint.html, /29[,.]5/);
});
test('a first-time custom exercise still has an offline recommendation', () => {
  const c = client(); const hint = c.trProgressionHint(null, 'Моё упражнение'); assert.equal(hint.type, 'first'); assert.match(hint.html, /комфортного веса/);
});
