import { prisma } from '../db.js';

// Medidor de gasto del asistente de IA. Cada respuesta de Claude informa cuántos tokens usó;
// acá se acumulan por día (hora de Argentina) y se pasan a dólares con el precio de lista
// del modelo. Es una ESTIMACIÓN: la factura real es la de la consola de Anthropic.
//
// Se guarda en kv_items, colección "ai_usage" (reservada: no sale por /api/kv), una fila por día.

export type CallUsage = { model: string; input: number; cacheRead: number; cacheWrite: number; output: number };

// Dólares por millón de tokens (precios de lista de la API de Anthropic).
const PRICES: Record<string, { in: number; out: number; cacheRead: number }> = {
  'claude-fable-5-2': { in: 8, out: 40, cacheRead: 0.2 },
  'claude-opus-5-5': { in: 4, out: 20, cacheRead: 0.2 },
  'claude-opus-5': { in: 5, out: 25, cacheRead: 0.5 },
  'claude-opus-4-8': { in: 5, out: 25, cacheRead: 0.5 },
  'claude-sonnet-5-5': { in: 2, out: 10, cacheRead: 0.1 },
  'claude-sonnet-5': { in: 2, out: 10, cacheRead: 0.2 },
  'claude-haiku-5-5': { in: 0.1, out: 0.5, cacheRead: 0.01 },
};
const CACHE_WRITE_FACTOR = 1.25; // escribir en caché cuesta 1,25x la entrada

export function costUsd(u: CallUsage): number | null {
  const p = PRICES[u.model];
  if (!p) return null; // modelo sin precio cargado: se cuentan los tokens pero no los dólares
  return (u.input * p.in + u.cacheWrite * p.in * CACHE_WRITE_FACTOR + u.cacheRead * p.cacheRead + u.output * p.out) / 1_000_000;
}

type UserRow = { name: string; questions: number; cost: number };
type DayRow = {
  day: string;            // AAAA-MM-DD (Argentina)
  questions: number;      // preguntas del usuario
  calls: number;          // llamadas a la API (una pregunta puede llevar varias)
  input: number; cacheRead: number; cacheWrite: number; output: number;
  cost: number;           // USD estimados
  unpriced: number;       // llamadas de modelos sin precio cargado
  byUser: Record<string, UserRow>;
};

const KV = 'ai_usage';
const arDay = (d = new Date()) => new Date(d.getTime() - 3 * 60 * 60 * 1000).toISOString().slice(0, 10);
const emptyDay = (day: string): DayRow => ({ day, questions: 0, calls: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, cost: 0, unpriced: 0, byUser: {} });

// Suma el uso de una pregunta (aunque haya fallado a mitad: los tokens se gastaron igual).
// Devuelve el costo estimado de esa pregunta.
export async function recordUsage(user: { id: string; name: string }, calls: CallUsage[]): Promise<number> {
  if (!calls.length) return 0;
  let cost = 0, unpriced = 0;
  for (const c of calls) { const k = costUsd(c); if (k == null) unpriced++; else cost += k; }
  try {
    const day = arDay();
    const row = await prisma.kvItem.findUnique({ where: { collection_key: { collection: KV, key: day } } });
    const cur: DayRow = { ...emptyDay(day), ...((row?.value as any) ?? {}) };
    cur.questions += 1;
    cur.calls += calls.length;
    for (const c of calls) { cur.input += c.input; cur.cacheRead += c.cacheRead; cur.cacheWrite += c.cacheWrite; cur.output += c.output; }
    cur.cost += cost;
    cur.unpriced += unpriced;
    const u = cur.byUser[user.id] ?? { name: user.name, questions: 0, cost: 0 };
    u.name = user.name || u.name; u.questions += 1; u.cost += cost;
    cur.byUser[user.id] = u;
    await prisma.kvItem.upsert({
      where: { collection_key: { collection: KV, key: day } },
      create: { collection: KV, key: day, value: cur as any },
      update: { value: cur as any },
    });
  } catch (e: any) {
    console.warn('[aiUsage] no se pudo registrar el uso:', e?.message);
  }
  return cost;
}

// Resumen para el medidor: hoy, el mes en curso, el mes anterior y el detalle por día y por usuario.
export async function usageSummary() {
  const today = arDay();
  const month = today.slice(0, 7);
  const prev = arDay(new Date(new Date(`${month}-01T12:00:00-03:00`).getTime() - 24 * 60 * 60 * 1000)).slice(0, 7);
  const rows = (await prisma.kvItem.findMany({ where: { collection: KV, key: { gte: `${prev}-01` } } })).map((r) => ({ ...emptyDay(r.key), ...(r.value as any) }) as DayRow);
  const sum = (list: DayRow[]) => ({
    questions: list.reduce((s, r) => s + r.questions, 0),
    cost: list.reduce((s, r) => s + r.cost, 0),
    input: list.reduce((s, r) => s + r.input + r.cacheRead + r.cacheWrite, 0),
    output: list.reduce((s, r) => s + r.output, 0),
    unpriced: list.reduce((s, r) => s + r.unpriced, 0),
  });
  const thisMonth = rows.filter((r) => r.day.startsWith(month));
  const users = new Map<string, UserRow>();
  for (const r of thisMonth) for (const [id, u] of Object.entries(r.byUser ?? {})) {
    const cur = users.get(id) ?? { name: u.name, questions: 0, cost: 0 };
    cur.questions += u.questions; cur.cost += u.cost; cur.name = u.name || cur.name;
    users.set(id, cur);
  }
  return {
    today: sum(rows.filter((r) => r.day === today)),
    month: { ...sum(thisMonth), label: month },
    prevMonth: { ...sum(rows.filter((r) => r.day.startsWith(prev))), label: prev },
    days: thisMonth.sort((a, b) => b.day.localeCompare(a.day)).map((r) => ({ day: r.day, questions: r.questions, cost: r.cost })),
    users: [...users.values()].sort((a, b) => b.cost - a.cost),
  };
}
