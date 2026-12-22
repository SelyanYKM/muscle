// Tests de la répartition des disques. Lancer : npm run test:engine (Node 22.18+).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getPlateBreakdownPerSide } from '../plateCalculator.ts';

const perSide = (total, base) => getPlateBreakdownPerSide(total, base).reduce((sum, p) => sum + p.weight * p.count, 0);

test('pas de 2,5 kg : les disques donnent exactement la charge affichée', () => {
  for (const base of [0, 20]) {
    for (let total = base; total <= 250; total += 2.5) assert.equal(perSide(total, base) * 2 + base, total);
  }
});

test('charge impossible à poser : arrondie au disque le plus proche', () => {
  assert.equal(perSide(51, 0), 25);
  assert.equal(perSide(10, 20), 0);
});
