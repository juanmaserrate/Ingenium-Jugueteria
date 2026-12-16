import { prisma } from '../db.js';
import { getSetting, setSetting } from './settings.js';
import { ValidationError } from '../utils/errors.js';
import {
  MAX_DAYS, round2, isDay, addDays, listDays, monthBounds, cleanGoals, buildGoals, defaultRange, mergeGoals, mergeSold,
  type GoalsMap, type DaySold,
} from './salesGoalMath.js';

// =========================================================
// OBJETIVOS DE VENTA POR DÍA (Navidad, Reyes, Día del Niño…)
// Se cargan a mano, por sucursal y por día. Se comparan contra lo vendido, que es la
// MISMA cuenta que el box "Total facturado" del módulo Ventas: total de las ventas
// confirmadas del día (local + Tienda Nube + Mercado Libre) más lo que el cliente pagó
// de diferencia en un cambio.
// Se guardan en la configuración (clave sales_goals): { sucursal: { 'AAAA-MM-DD': monto } }.
// =========================================================

const AR = '-03:00';
const KEY = 'sales_goals';

const arDay = (d: Date) => new Date(d.getTime() - 3 * 3600 * 1000).toISOString().slice(0, 10);
const dayStart = (day: string) => new Date(`${day}T00:00:00.000${AR}`);

export async function readGoals(): Promise<GoalsMap> {
  return cleanGoals(await getSetting(KEY));
}

/** Guarda objetivos de una sucursal. Monto vacío, nulo o 0 = quitar el objetivo de ese día. */
export async function saveGoals(branchId: string, changes: Record<string, number | null>) {
  const branch = await prisma.branch.findUnique({ where: { id: branchId }, select: { id: true } });
  if (!branch) throw new ValidationError('Sucursal inexistente');
  const all = await readGoals();
  const mine = { ...(all[branchId] || {}) };
  let changed = 0;
  for (const [day, amount] of Object.entries(changes || {})) {
    if (!isDay(day)) throw new ValidationError(`Fecha inválida: ${day}`);
    if (amount == null || Number(amount) === 0) {
      if (day in mine) { delete mine[day]; changed++; }
      continue;
    }
    const n = Number(amount);
    if (!Number.isFinite(n) || n < 0 || n > 1e12) throw new ValidationError(`Monto inválido para el ${day}`);
    if (mine[day] !== round2(n)) { mine[day] = round2(n); changed++; }
  }
  if (Object.keys(mine).length) all[branchId] = mine; else delete all[branchId];
  await setSetting(KEY, all);
  return { branchId, changed, days: Object.keys(mine).length };
}

/** Lo vendido por sucursal y por día (hora de Argentina), de `from` a `to` incluidos. */
export async function soldByDay(branchIds: string[], from: string, to: string): Promise<Record<string, Record<string, DaySold>>> {
  const out: Record<string, Record<string, DaySold>> = {};
  if (!branchIds.length) return out;
  const range = { gte: dayStart(from), lt: dayStart(addDays(to, 1)) };
  const [sales, returns] = await Promise.all([
    prisma.sale.findMany({
      where: { status: 'confirmed', branchId: { in: branchIds }, datetime: range },
      select: { datetime: true, total: true, branchId: true },
    }),
    prisma.return.findMany({
      where: { branchId: { in: branchIds }, datetime: range },
      select: { datetime: true, returnedTotal: true, takenTotal: true, branchId: true },
    }),
  ]);
  const cell = (branchId: string, day: string) => ((out[branchId] ||= {})[day] ||= { sold: 0, count: 0 });
  for (const s of sales) {
    const c = cell(s.branchId, arDay(s.datetime));
    c.sold += s.total || 0; c.count += 1;
  }
  // Cambio en el que el cliente se lleva más de lo que devuelve: paga la diferencia y eso
  // también es venta (igual que en el módulo Ventas).
  for (const r of returns) {
    const extra = (r.takenTotal || 0) - (r.returnedTotal || 0);
    if (extra > 0) cell(r.branchId, arDay(r.datetime)).sold += extra;
  }
  return out;
}

/** Identificador para ver todas las sucursales juntas (solo administrador). */
export const ALL_BRANCHES = 'all';

/** Objetivos de una sucursal en un período: tabla por día + resumen. */
export async function getGoals(params: { branchId: string; from?: string; to?: string; today: string }) {
  if (params.branchId === ALL_BRANCHES) return getGoalsAll(params);
  const { branchId, today } = params;
  const goals = (await readGoals())[branchId] || {};
  let { from, to } = params;
  if (!from || !to) ({ from, to } = defaultRange(goals, today));
  if (!isDay(from) || !isDay(to)) throw new ValidationError('Fechas inválidas (AAAA-MM-DD)');
  if (to < from) throw new ValidationError('La fecha "hasta" es anterior a la fecha "desde"');
  const days = listDays(from, to);
  if (days[days.length - 1] !== to) throw new ValidationError(`El período no puede tener más de ${MAX_DAYS} días`);
  const sold = (await soldByDay([branchId], from, to < today ? to : today))[branchId] || {};
  return { branchId, from, to, today, ...buildGoals(days, goals, sold, today) };
}

/**
 * Todas las sucursales juntas: objetivos y ventas sumados día por día, más el resumen y el
 * detalle de cada sucursal (para ver cómo va cada una dentro del total).
 */
async function getGoalsAll(params: { from?: string; to?: string; today: string }) {
  const { today } = params;
  const all = await readGoals();
  const branches = await prisma.branch.findMany({ select: { id: true, name: true }, orderBy: { name: 'asc' } });
  const branchIds = branches.map((b) => b.id);
  const goals = mergeGoals(all, branchIds);
  let { from, to } = params;
  if (!from || !to) ({ from, to } = defaultRange(goals, today));
  if (!isDay(from) || !isDay(to)) throw new ValidationError('Fechas inválidas (AAAA-MM-DD)');
  if (to < from) throw new ValidationError('La fecha "hasta" es anterior a la fecha "desde"');
  const days = listDays(from, to);
  if (days[days.length - 1] !== to) throw new ValidationError(`El período no puede tener más de ${MAX_DAYS} días`);
  const perBranch = await soldByDay(branchIds, from, to < today ? to : today);
  const total = buildGoals(days, goals, mergeSold(perBranch, branchIds), today);
  const parts = branches.map((b) => ({ branchId: b.id, name: b.name, ...buildGoals(days, all[b.id] || {}, perBranch[b.id] || {}, today) }));
  // Detalle por sucursal en cada día (objetivo y vendido), para mostrarlo al lado del total.
  const rows = total.rows.map((r, i) => ({
    ...r,
    byBranch: parts.map((p) => ({ branchId: p.branchId, goal: p.rows[i].goal, sold: p.rows[i].sold })),
  }));
  return {
    branchId: ALL_BRANCHES, from, to, today, rows, summary: total.summary,
    branches: parts.map((p) => ({ branchId: p.branchId, name: p.name, summary: p.summary })),
  };
}

/**
 * Objetivo del mes para el panel. Con sucursal: el de esa sucursal. Sin sucursal (total):
 * suma las sucursales que tienen objetivos cargados ese mes, y compara contra lo vendido
 * por ESAS sucursales (si no, se compararía la venta de todas contra el objetivo de una).
 * Devuelve null si no hay objetivos cargados para el mes.
 */
export async function monthGoal(params: { branchId?: string; month: string; today: string }) {
  const { branchId, month, today } = params;
  const { from, to } = monthBounds(month);
  const all = await readGoals();
  const hasMonth = (b: string) => Object.keys(all[b] || {}).some((d) => d >= from && d <= to);
  const branchIds = (branchId ? [branchId] : Object.keys(all)).filter(hasMonth);
  if (!branchIds.length) return null;
  const merged: Record<string, number> = {};
  for (const b of branchIds) {
    for (const [d, amount] of Object.entries(all[b])) if (d >= from && d <= to) merged[d] = round2((merged[d] || 0) + amount);
  }
  const perBranch = await soldByDay(branchIds, from, to < today ? to : today);
  const sold: Record<string, DaySold> = {};
  for (const b of branchIds) {
    for (const [d, v] of Object.entries(perBranch[b] || {})) {
      const c = (sold[d] ||= { sold: 0, count: 0 });
      c.sold += v.sold; c.count += v.count;
    }
  }
  const { summary } = buildGoals(listDays(from, to), merged, sold, today);
  const branches = await prisma.branch.findMany({ where: { id: { in: branchIds } }, select: { id: true, name: true } });
  return { month, ...summary, branchIds, branchNames: branches.map((b) => b.name) };
}
