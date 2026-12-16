// Pruebas de las cuentas de objetivos de venta por día. Correr: npm test (desde backend/)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { listDays, monthBounds, cleanGoals, buildGoals, defaultRange, addDays } from '../src/services/salesGoalMath.js';

test('listDays incluye los dos extremos y cruza de año', () => {
  assert.deepEqual(listDays('2026-12-30', '2027-01-02'), ['2026-12-30', '2026-12-31', '2027-01-01', '2027-01-02']);
  assert.equal(addDays('2026-12-31', 1), '2027-01-01');
  assert.deepEqual(monthBounds('2026-12'), { from: '2026-12-01', to: '2026-12-31' });
  assert.deepEqual(monthBounds('2027-02'), { from: '2027-02-01', to: '2027-02-28' });
});

test('cleanGoals descarta fechas y montos inválidos', () => {
  assert.deepEqual(
    cleanGoals({ br_lomas: { '2026-12-01': 1000.126, 'ayer': 5, '2026-12-02': 0, '2026-12-03': 'x' }, br_x: [], otro: null }),
    { br_lomas: { '2026-12-01': 1000.13 } },
  );
  assert.deepEqual(cleanGoals(null), {});
});

test('buildGoals: diferencia por día, acumulado y lo que falta', () => {
  const days = listDays('2026-12-01', '2026-12-05');
  const goals = { '2026-12-01': 1000, '2026-12-02': 2000, '2026-12-04': 3000, '2026-12-05': 4000 };
  const sold = { '2026-12-01': { sold: 1500, count: 3 }, '2026-12-02': { sold: 1200, count: 2 }, '2026-12-04': { sold: 500, count: 1 } };
  const { rows, summary } = buildGoals(days, goals, sold, '2026-12-04');
  assert.deepEqual(rows.map((r) => r.diff), [500, -800, null, -2500, null]);
  assert.deepEqual(rows.map((r) => r.cumDiff), [500, -300, null, -2800, null]);
  assert.equal(rows[4].sold, null);          // día que todavía no llegó
  assert.equal(rows[3].isToday, true);
  assert.equal(summary.goal, 10000);
  assert.equal(summary.sold, 3200);
  assert.equal(summary.remaining, 6800);
  assert.equal(summary.exceeded, 0);
  // Cerrados = 1, 2 y 3 de diciembre: objetivo 3000, vendido 2700.
  assert.equal(summary.goalToYesterday, 3000);
  assert.equal(summary.soldToYesterday, 2700);
  assert.equal(summary.diffToYesterday, -300);
  assert.equal(summary.todayGoal, 3000);
  assert.equal(summary.todaySold, 500);
  assert.equal(summary.daysWithGoal, 4);
});

test('buildGoals: un día sin objetivo pero con venta suma a favor; objetivo superado', () => {
  const days = listDays('2026-12-06', '2026-12-07');
  const { rows, summary } = buildGoals(days, { '2026-12-07': 100 }, { '2026-12-06': { sold: 50, count: 1 }, '2026-12-07': { sold: 200, count: 1 } }, '2026-12-20');
  assert.deepEqual(rows.map((r) => r.diff), [50, 100]);
  assert.equal(rows[0].goal, null);
  assert.equal(summary.remaining, 0);
  assert.equal(summary.exceeded, 150);
});

test('defaultRange: toma la temporada cargada cerca de hoy; si no hay, el mes', () => {
  const g = { '2026-12-01': 1, '2026-12-31': 1, '2027-01-07': 1, '2025-08-10': 1 };
  assert.deepEqual(defaultRange(g, '2026-12-09'), { from: '2026-12-01', to: '2027-01-07' });
  assert.deepEqual(defaultRange({}, '2026-12-09'), { from: '2026-12-01', to: '2026-12-31' });
  assert.deepEqual(defaultRange(g, '2026-06-15'), { from: '2026-06-01', to: '2026-06-30' });
});

test('mergeGoals y mergeSold: suman las sucursales día por día', async () => {
  const { mergeGoals, mergeSold } = await import('../src/services/salesGoalMath.js');
  const g = mergeGoals({ a: { '2026-12-01': 100, '2026-12-02': 50.5 }, b: { '2026-12-01': 30 } }, ['a', 'b', 'c']);
  assert.deepEqual(g, { '2026-12-01': 130, '2026-12-02': 50.5 });
  const s = mergeSold({ a: { '2026-12-01': { sold: 10.1, count: 1 } }, b: { '2026-12-01': { sold: 5.2, count: 2 }, '2026-12-03': { sold: 1, count: 1 } } }, ['a', 'b']);
  assert.deepEqual(s, { '2026-12-01': { sold: 15.3, count: 3 }, '2026-12-03': { sold: 1, count: 1 } });
});
