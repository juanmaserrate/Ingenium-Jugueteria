// Cuentas de los objetivos de venta por día. Sin acceso a la base, para poder probarlas solas.
// Ver services/salesGoals.ts.

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
export const MAX_DAYS = 400;

export type GoalsMap = Record<string, Record<string, number>>;
export type DaySold = { sold: number; count: number };

export const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

export function isDay(s: unknown): s is string {
  return typeof s === 'string' && DAY_RE.test(s) && !Number.isNaN(new Date(`${s}T12:00:00.000Z`).getTime());
}
export function addDays(day: string, n: number): string {
  const d = new Date(`${day}T12:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
/** Días de `from` a `to`, los dos incluidos. */
export function listDays(from: string, to: string): string[] {
  const out: string[] = [];
  for (let d = from; d <= to && out.length < MAX_DAYS; d = addDays(d, 1)) out.push(d);
  return out;
}
export function monthBounds(month: string): { from: string; to: string } {
  const [y, m] = month.split('-').map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return { from: `${month}-01`, to: `${month}-${String(last).padStart(2, '0')}` };
}

/** Deja solo lo que tiene forma válida (por si la configuración se tocó a mano). */
export function cleanGoals(raw: unknown): GoalsMap {
  const out: GoalsMap = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [branchId, days] of Object.entries(raw as Record<string, unknown>)) {
    if (!days || typeof days !== 'object' || Array.isArray(days)) continue;
    const clean: Record<string, number> = {};
    for (const [day, amount] of Object.entries(days as Record<string, unknown>)) {
      const n = Number(amount);
      if (isDay(day) && Number.isFinite(n) && n > 0) clean[day] = round2(n);
    }
    if (Object.keys(clean).length) out[branchId] = clean;
  }
  return out;
}

export type GoalRow = {
  date: string;
  goal: number | null;      // objetivo del día (null = sin objetivo)
  sold: number | null;      // vendido (null = día que todavía no llegó)
  count: number;
  diff: number | null;      // vendido − objetivo (null si el día no llegó o no hay nada)
  cumDiff: number | null;   // diferencia acumulada hasta ese día
  isToday: boolean;
};
export type GoalSummary = {
  goal: number;             // objetivo de todo el período
  sold: number;             // vendido hasta hoy dentro del período
  remaining: number;        // lo que falta para llegar al objetivo (0 si ya se llegó)
  exceeded: number;         // lo que se pasó del objetivo (0 si todavía falta)
  goalToYesterday: number;  // objetivo acumulado de los días ya cerrados
  soldToYesterday: number;  // vendido en los días ya cerrados
  diffToYesterday: number;  // vendido − objetivo en los días ya cerrados
  todayGoal: number | null;
  todaySold: number | null;
  daysWithGoal: number;
};

/** Arma la tabla día por día y el resumen. Sin acceso a la base (se puede probar sola). */
export function buildGoals(days: string[], goals: Record<string, number>, sold: Record<string, DaySold>, today: string): { rows: GoalRow[]; summary: GoalSummary } {
  const rows: GoalRow[] = [];
  const s: GoalSummary = { goal: 0, sold: 0, remaining: 0, exceeded: 0, goalToYesterday: 0, soldToYesterday: 0, diffToYesterday: 0, todayGoal: null, todaySold: null, daysWithGoal: 0 };
  let cum = 0;
  for (const date of days) {
    const goal = goals[date] ?? null;
    const future = date > today;
    const d = sold[date];
    const soldDay = future ? null : round2(d?.sold || 0);
    if (goal != null) { s.goal += goal; s.daysWithGoal++; }
    let diff: number | null = null;
    let cumDiff: number | null = null;
    if (!future && (goal != null || (soldDay || 0) > 0)) {
      diff = round2((soldDay || 0) - (goal || 0));
      cum = round2(cum + diff);
      cumDiff = cum;
    }
    if (!future) s.sold += soldDay || 0;
    if (date < today) { s.goalToYesterday += goal || 0; s.soldToYesterday += soldDay || 0; }
    if (date === today) { s.todayGoal = goal; s.todaySold = soldDay; }
    rows.push({ date, goal, sold: soldDay, count: future ? 0 : d?.count || 0, diff, cumDiff, isToday: date === today });
  }
  s.goal = round2(s.goal); s.sold = round2(s.sold);
  s.goalToYesterday = round2(s.goalToYesterday); s.soldToYesterday = round2(s.soldToYesterday);
  s.diffToYesterday = round2(s.soldToYesterday - s.goalToYesterday);
  s.remaining = round2(Math.max(0, s.goal - s.sold));
  s.exceeded = round2(Math.max(0, s.sold - s.goal));
  return { rows, summary: s };
}

/** Suma los objetivos de varias sucursales día por día ("Ambas sucursales"). */
export function mergeGoals(all: GoalsMap, branchIds: string[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const b of branchIds) for (const [d, amount] of Object.entries(all[b] || {})) out[d] = round2((out[d] || 0) + amount);
  return out;
}
/** Suma lo vendido de varias sucursales día por día. */
export function mergeSold(perBranch: Record<string, Record<string, DaySold>>, branchIds: string[]): Record<string, DaySold> {
  const out: Record<string, DaySold> = {};
  for (const b of branchIds) {
    for (const [d, v] of Object.entries(perBranch[b] || {})) {
      const c = (out[d] ||= { sold: 0, count: 0 });
      c.sold = round2(c.sold + v.sold); c.count += v.count;
    }
  }
  return out;
}

/**
 * Período que se muestra si no se pide uno: la temporada cargada alrededor de hoy
 * (por ejemplo 1/12 al 7/1). Si no hay objetivos cerca, el mes en curso.
 */
export function defaultRange(goals: Record<string, number>, today: string): { from: string; to: string } {
  const lo = addDays(today, -62), hi = addDays(today, 62);
  const near = Object.keys(goals).filter((d) => d >= lo && d <= hi).sort();
  if (near.length) return { from: near[0], to: near[near.length - 1] };
  return monthBounds(today.slice(0, 7));
}
