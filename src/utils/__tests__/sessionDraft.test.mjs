// Tests du brouillon de séance et de la saisie des nombres. Lancer : npm run test:stats (Node 22.18+).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseDecimal } from '../format.ts';
import { draftSetCount, parseSessionDraft, resumedStartTime } from '../sessionDraft.ts';

const MIN = 60 * 1000;
const draft = {
  workoutId: 1,
  workoutName: 'Push',
  date: '2026-12-21',
  startTime: 0,
  savedAt: 40 * MIN,
  completedExercises: [{ exerciseId: 3, exerciseName: 'Decline', category: 'HAMMER_STRENGTH', sets: [{ setNumber: 1 }, { setNumber: 2 }] }],
  easyByExerciseId: { 3: true },
  currentExerciseId: 3,
  sharkAppeared: false,
};

test('parseSessionDraft : relit un brouillon, refuse le vide et l’illisible', () => {
  assert.deepEqual(parseSessionDraft(JSON.stringify(draft)), draft);
  assert.equal(draftSetCount(draft), 2);
  for (const bad of [null, '', '{', 'null', '{}', JSON.stringify({ ...draft, completedExercises: [] })]) {
    assert.equal(parseSessionDraft(bad), null);
  }
});

test('resumedStartTime : une courte pause compte, une longue coupure non', () => {
  assert.equal(resumedStartTime(draft, 50 * MIN), 0);
  assert.equal(resumedStartTime(draft, 1000 * MIN), 960 * MIN);
});

test('parseDecimal : virgule ou point, 0 accepté', () => {
  assert.equal(parseDecimal('22,5'), 22.5);
  assert.equal(parseDecimal(' 22.5 '), 22.5);
  assert.equal(parseDecimal('0'), 0);
  for (const bad of ['', 'abc', '1,2,3', '-5']) assert.equal(parseDecimal(bad), null);
});
