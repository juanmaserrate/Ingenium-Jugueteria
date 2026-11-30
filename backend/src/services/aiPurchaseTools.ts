import { z } from 'zod';
import { prisma } from '../db.js';
import { scanInvoice } from './invoiceScan.js';
import { autoMatch, getPurchase, updatePurchase, type PurchaseItemInput } from './purchases.js';

// Herramientas del asistente para cargar una FACTURA de proveedor (solo administrador).
//
// El asistente NO suma stock: lee la factura y deja la compra armada como BORRADOR en el
// módulo Compras. El stock entra recién cuando una persona la pasa a Pendiente y toca
// Recibir (ahí también se publican en Tienda Nube y Mercado Libre los productos marcados).
//
// Regla de publicación (pedida por el dueño, se aplica acá y no depende del modelo):
//   producto que YA está en el sistema → no se publica (solo se le suma stock al recibir);
//   producto NUEVO → se marca para publicar en Tienda Nube y en Mercado Libre.

export type PurchaseToolCtx = { userId: string; userName: string };

const r2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100;
const round100 = (n: number) => Math.round((Number(n) || 0) / 100) * 100;

export const leerFacturaInput = z.object({ compra_id: z.string().min(1), documento_id: z.string().min(1) });

export async function leerFactura(input: z.infer<typeof leerFacturaInput>, ctx: PurchaseToolCtx) {
  const scan = await scanInvoice(input.compra_id, input.documento_id, { id: ctx.userId, name: ctx.userName });
  if (scan.scanStatus === 'failed' || !scan.lines.length) {
    return { estado: 'no_se_pudo_leer', detalle: 'No se pudieron extraer productos del archivo. Puede ser una imagen borrosa o un documento que no es una factura. La compra quedó en Compras como borrador vacío para cargarla a mano.' };
  }
  const matches = await autoMatch(scan.lines.map((l) => ({ barcode: l.barcode, sku: l.sku })));
  return {
    estado: scan.scanStatus === 'ok' ? 'leida' : 'leida_con_dudas',
    tipo_factura: scan.invoiceType ?? null,
    numero_factura: scan.invoiceNumber ?? null,
    proveedor: scan.supplierName ?? null,
    lineas: scan.lines.map((l, i) => {
      const m: any = matches[i];
      return {
        nombre: l.nombre, cantidad: l.cantidad, costo_unitario_sin_iva: l.costoUnitario,
        barcode: l.barcode, sku: l.sku, pvp_sugerido: l.pvpSugerido, confianza: l.confianza,
        en_sistema: m?.variantId ? { nombre: m.productName, costo_actual: r2(m.currentCost), precio_actual: r2(m.currentPrice) } : null,
      };
    }),
  };
}

export const guardarCompraInput = z.object({
  compra_id: z.string().min(1),
  proveedor: z.string().nullable().optional(),
  tipo_factura: z.enum(['A', 'B', 'X']).nullable().optional(),
  numero_factura: z.string().nullable().optional(),
  margen_pct: z.number().min(0).max(1000).nullable().optional(),
  lineas: z.array(z.object({
    nombre: z.string().min(1),
    cantidad: z.number().int().min(1),
    costo_unitario: z.number().min(0),
    barcode: z.string().nullable().optional(),
    sku: z.string().nullable().optional(),
    codigo_sistema: z.string().nullable().optional(),
    precio_venta: z.number().min(0).nullable().optional(),
    lomas: z.number().int().min(0).nullable().optional(),
    banfield: z.number().int().min(0).nullable().optional(),
    titulo_ml: z.string().nullable().optional(),
  })).min(1).max(400),
});

export async function guardarCompra(input: z.infer<typeof guardarCompraInput>, ctx: PurchaseToolCtx) {
  const purchase = await getPurchase(input.compra_id);
  if (purchase.status !== 'draft') throw new Error(`La compra #${purchase.number} ya no es un borrador (está ${purchase.status}): no la modifico. Se edita desde Compras.`);
  const margin = input.margen_pct ?? purchase.marginPctDefault ?? 100;

  // Proveedor: se vincula solo si hay UNO cuyo nombre coincide; si no, queda anotado en las notas.
  let supplierId: string | null = purchase.supplierId ?? null;
  let supplierNote = '';
  const sup = String(input.proveedor ?? '').trim();
  if (sup) {
    const found = await prisma.supplier.findMany({ where: { name: { contains: sup, mode: 'insensitive' } }, select: { id: true, name: true }, take: 3 });
    if (found.length === 1) supplierId = found[0].id;
    else supplierNote = found.length ? `Proveedor de la factura: "${sup}" (hay ${found.length}+ parecidos: elegilo en Compras).` : `Proveedor de la factura: "${sup}" (no está cargado en el sistema).`;
  }

  const matches: any[] = await autoMatch(input.lineas.map((l) => ({ barcode: l.barcode, sku: l.sku })));
  // Líneas que no se reconocieron por los códigos de la factura pero que el asistente
  // identificó como un producto ya cargado (por nombre): se vinculan por su código del sistema.
  for (let i = 0; i < input.lineas.length; i++) {
    const code = input.lineas[i].codigo_sistema?.trim();
    if (!matches[i]?.variantId && code) {
      const [m2] = await autoMatch([{ barcode: code, sku: code }]);
      if ((m2 as any)?.variantId) matches[i] = m2;
    }
  }
  const nuevos: string[] = [];
  let existentes = 0;
  const items: PurchaseItemInput[] = input.lineas.map((l, i) => {
    const m: any = matches[i];
    const isNew = !m?.variantId;
    if (isNew) nuevos.push(l.nombre); else existentes++;
    const cost = r2(l.costo_unitario);
    const price = l.precio_venta && l.precio_venta > 0 ? r2(l.precio_venta) : (!isNew && m.currentPrice > 0 ? r2(m.currentPrice) : round100(cost * (1 + margin / 100)));
    // Reparto: el que venga, si suma la cantidad; si no, mitad y mitad (impar: una más a Lomas).
    let lomas = l.lomas ?? null, banfield = l.banfield ?? null;
    if (lomas == null || banfield == null || lomas + banfield !== l.cantidad) { lomas = Math.ceil(l.cantidad / 2); banfield = Math.floor(l.cantidad / 2); }
    return {
      variantId: isNew ? null : m.variantId,
      productId: isNew ? null : m.productId,
      matchType: m?.matchType ?? 'new',
      rawName: (isNew ? l.nombre : m.productName || l.nombre).trim(),
      barcode: l.barcode?.trim() || null,
      sku: l.sku?.trim() || null,
      qtyOrdered: l.cantidad,
      unitCost: cost,
      marginPct: cost > 0 ? r2((price / cost - 1) * 100) : margin,
      salePrice: price,
      qtyLomas: lomas, qtyBanfield: banfield,
      tnConfig: null,
      publishTn: isNew,
      publishMl: isNew,
      mlTitle: isNew ? (l.titulo_ml?.trim().slice(0, 60) || null) : null,
    };
  });

  const notes = ['Armada por el Asistente IA a partir de la factura adjunta. Revisar antes de recibir.', supplierNote].filter(Boolean).join(' ');
  const saved = await updatePurchase(purchase.id, {
    branchId: purchase.branchId, supplierId,
    invoiceType: input.tipo_factura ?? purchase.invoiceType,
    invoiceNumber: input.numero_factura ?? purchase.invoiceNumber,
    marginPctDefault: margin, notes, items,
  }, ctx.userId);

  return {
    resultado: 'compra_guardada_como_borrador',
    compra_numero: saved.number,
    lineas: items.length,
    unidades: items.reduce((s, it) => s + it.qtyOrdered, 0),
    costo_total_sin_iva: r2(items.reduce((s, it) => s + it.unitCost * it.qtyOrdered, 0)),
    productos_ya_en_sistema: existentes,
    productos_nuevos: nuevos.length,
    nuevos_marcados_para_publicar_en_tienda_nube_y_mercado_libre: nuevos.slice(0, 60),
    proveedor: supplierId ? 'vinculado' : (supplierNote || 'sin proveedor'),
    enlace: '#/purchases',
    siguiente_paso: `El stock todavía NO se sumó. Hay que abrir Compras, revisar la compra #${saved.number}, pasarla a Pendiente y tocar Recibir. Para que un producto nuevo quede publicado en Mercado Libre necesita foto (se carga con el botón TN de su fila), código de barras y precio de $5.000 o más.`,
  };
}
