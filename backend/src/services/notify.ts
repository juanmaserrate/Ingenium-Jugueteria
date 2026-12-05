import { prisma } from '../db.js';
import { randomId } from '../utils/crypto.js';

// Aviso en la campana (misma forma que src/core/notifications.js). branchId = sucursal que
// lo ve (null = todas). Best-effort: nunca frena la operación que lo dispara.
export async function notifyBranch(n: { title: string; body?: string; branchId?: string | null; link?: string | null; type?: 'info' | 'warn' | 'success' | 'error'; tx?: any }) {
  try {
    const id = `ntf_${randomId()}`;
    await (n.tx ?? prisma).kvItem.create({
      data: {
        collection: 'notifications', key: id,
        value: { id, datetime: new Date().toISOString(), user_id: null, branch_id: n.branchId ?? null, type: n.type ?? 'info', title: n.title, body: n.body ?? '', link: n.link ?? null, read_at: null } as any,
      },
    });
  } catch (e: any) { console.warn('[notify] no se pudo crear la notificación:', e?.message); }
}

const names = new Map<string, string>();
export async function branchName(id: string) {
  if (!names.has(id)) {
    const b = await prisma.branch.findUnique({ where: { id }, select: { name: true } }).catch(() => null);
    names.set(id, b?.name ?? id);
  }
  return names.get(id)!;
}
