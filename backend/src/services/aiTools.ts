import type Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod';
import { prisma } from '../db.js';
import { leerFactura, leerFacturaInput, guardarCompra, guardarCompraInput } from './aiPurchaseTools.js';

// Herramientas de SOLO LECTURA que el asistente de IA puede usar para responder con datos
// reales del sistema (ventas, productos, stock). Ninguna modifica nada.
//
// Permisos: el encargado solo ve SU sucursal en ventas, y no ve costos ni ganancias
// (mismo criterio que el resto del sistema). El admin ve todo.

export type ToolCtx = {
  role: string;
  branchId: string;
  userId: string;
  userName: string;
  branches: Array<{ id: string; name: string }>;
};

const AR = '-03:00';
const MAX_DAYS = 400;
const isAdmin = (ctx: ToolCtx) => ctx.role === 'admin';
const r2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100;

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Fecha con formato AAAA-MM-DD');
const range = { desde: day, hasta: day, sucursal: z.string().optional() };

// Rango [desde 00:00, hasta+1 00:00) en hora de Argentina.
function dateRange(desde: string, hasta: string) {
  const gte = new Date(`${desde}T00:00:00.000${AR}`);
  const lt = new Date(new Date(`${hasta}T00:00:00.000${AR}`).getTime() + 24 * 60 * 60 * 1000);
  if (!(lt > gte)) throw new Error('El rango de fechas está al revés: "desde" tiene que ser anterior o igual a "hasta".');
  const days = (lt.getTime() - gte.getTime()) / (24 * 60 * 60 * 1000);
  if (days > MAX_DAYS) throw new Error(`El rango máximo es de ${MAX_DAYS} días. Pedí un período más corto.`);
  return { gte, lt };
}

// Sucursal pedida → id. El encargado queda siempre en la suya.
function resolveBranch(ctx: ToolCtx, wanted?: string): { branchId?: string; note?: string } {
  if (!isAdmin(ctx)) {
    const mine = ctx.branches.find((b) => b.id === ctx.branchId);
    return { branchId: ctx.branchId, note: `Datos solo de la sucursal ${mine?.name ?? ctx.branchId} (el usuario es encargado de esa sucursal).` };
  }
  const w = String(wanted ?? '').trim().toLowerCase();
  if (!w || w === 'todas' || w === 'ambas') return {};
  const hit = ctx.branches.find((b) => b.id.toLowerCase() === w || b.name.toLowerCase() === w || b.name.toLowerCase().includes(w) || b.id.toLowerCase().includes(w));
  if (!hit) throw new Error(`Sucursal desconocida: "${wanted}". Las sucursales son: ${ctx.branches.map((b) => b.name).join(', ')}.`);
  return { branchId: hit.id };
}

const branchName = (ctx: ToolCtx, id: string) => ctx.branches.find((b) => b.id === id)?.name ?? id;
const CANAL: Record<string, string> = { pos: 'Local', tn: 'Tienda Nube', ml: 'Mercado Libre' };

function saleWhere(branchId: string | undefined, gte: Date, lt: Date) {
  return { status: 'confirmed', ...(branchId ? { branchId } : {}), datetime: { gte, lt } };
}

// ---------- resumen_ventas ----------
const resumenInput = z.object(range);
async function resumenVentas(input: z.infer<typeof resumenInput>, ctx: ToolCtx) {
  const { gte, lt } = dateRange(input.desde, input.hasta);
  const { branchId, note } = resolveBranch(ctx, input.sucursal);
  const where = saleWhere(branchId, gte, lt);
  const [agg, byBranch, bySource, bySeller, payments, returns] = await Promise.all([
    prisma.sale.aggregate({ _sum: { total: true }, _count: true, where }),
    prisma.sale.groupBy({ by: ['branchId'], _sum: { total: true }, _count: true, where }),
    prisma.sale.groupBy({ by: ['source'], _sum: { total: true }, _count: true, where }),
    prisma.sale.groupBy({ by: ['sellerName'], _sum: { total: true }, _count: true, where }),
    prisma.salePayment.groupBy({ by: ['methodName'], _sum: { amount: true }, where: { sale: where } }),
    prisma.return.findMany({ where: { ...(branchId ? { branchId } : {}), datetime: { gte, lt } }, select: { difference: true } }),
  ]);
  const total = agg._sum.total ?? 0;
  const count = agg._count ?? 0;
  const out: Record<string, unknown> = {
    periodo: { desde: input.desde, hasta: input.hasta },
    ...(note ? { aclaracion: note } : {}),
    total_facturado: r2(total),
    cantidad_ventas: count,
    ticket_promedio: count ? r2(total / count) : 0,
    devuelto_a_clientes: r2(returns.reduce((s, r) => s + Math.max(0, r.difference || 0), 0)),
    por_sucursal: byBranch.map((b) => ({ sucursal: branchName(ctx, b.branchId), total: r2(b._sum.total ?? 0), ventas: b._count })),
    por_canal: bySource.map((s) => ({ canal: CANAL[s.source] ?? s.source, total: r2(s._sum.total ?? 0), ventas: s._count })),
    por_vendedor: bySeller
      .map((s) => ({ vendedor: s.sellerName || 'Sin vendedor', total: r2(s._sum.total ?? 0), ventas: s._count }))
      .sort((a, b) => b.total - a.total),
    por_medio_de_pago: payments
      .map((p) => ({ medio: p.methodName || 'Sin medio', total: r2(p._sum.amount ?? 0) }))
      .sort((a, b) => b.total - a.total),
  };
  if (isAdmin(ctx)) {
    const items = await prisma.saleItem.findMany({ where: { sale: where }, select: { qty: true, costSnapshot: true } });
    const costo = items.reduce((s, it) => s + (it.costSnapshot || 0) * (it.qty || 0), 0);
    out.costo_mercaderia = r2(costo);
    out.ganancia_bruta = r2(total - costo);
    out.margen_pct = total > 0 ? r2(((total - costo) / total) * 100) : 0;
  }
  return out;
}

// ---------- ventas_por_periodo ----------
const periodoInput = z.object({ ...range, agrupar: z.enum(['dia', 'mes']).optional() });
async function ventasPorPeriodo(input: z.infer<typeof periodoInput>, ctx: ToolCtx) {
  const { gte, lt } = dateRange(input.desde, input.hasta);
  const { branchId, note } = resolveBranch(ctx, input.sucursal);
  const sales = await prisma.sale.findMany({ where: saleWhere(branchId, gte, lt), select: { datetime: true, total: true } });
  const byMonth = input.agrupar === 'mes';
  const map = new Map<string, { total: number; ventas: number }>();
  for (const s of sales) {
    const key = new Date(s.datetime.getTime() - 3 * 60 * 60 * 1000).toISOString().slice(0, byMonth ? 7 : 10);
    const cur = map.get(key) ?? { total: 0, ventas: 0 };
    cur.total += s.total || 0; cur.ventas += 1;
    map.set(key, cur);
  }
  return {
    ...(note ? { aclaracion: note } : {}),
    agrupado_por: byMonth ? 'mes' : 'dia',
    filas: [...map.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([periodo, v]) => ({ periodo, total: r2(v.total), ventas: v.ventas })),
  };
}

// ---------- productos_vendidos ----------
const vendidosInput = z.object({
  ...range,
  texto: z.string().optional(),
  orden: z.enum(['unidades', 'importe']).optional(),
  limite: z.number().int().min(1).max(50).optional(),
});
async function productosVendidos(input: z.infer<typeof vendidosInput>, ctx: ToolCtx) {
  const { gte, lt } = dateRange(input.desde, input.hasta);
  const { branchId, note } = resolveBranch(ctx, input.sucursal);
  const words = String(input.texto ?? '').trim().split(/\s+/).filter(Boolean).slice(0, 6);
  const rows = await prisma.saleItem.groupBy({
    by: ['productNameSnap'],
    _sum: { qty: true, subtotal: true },
    where: {
      sale: saleWhere(branchId, gte, lt),
      ...(words.length ? { AND: words.map((w) => ({ productNameSnap: { contains: w, mode: 'insensitive' as const } })) } : {}),
    },
  });
  const list = rows.map((r) => ({ producto: r.productNameSnap, unidades: r._sum.qty ?? 0, importe: r2(r._sum.subtotal ?? 0) }));
  list.sort((a, b) => (input.orden === 'importe' ? b.importe - a.importe : b.unidades - a.unidades));
  const limite = input.limite ?? 15;
  return {
    ...(note ? { aclaracion: note } : {}),
    productos_distintos: list.length,
    unidades_totales: list.reduce((s, x) => s + x.unidades, 0),
    importe_total: r2(list.reduce((s, x) => s + x.importe, 0)),
    mostrando: Math.min(limite, list.length),
    productos: list.slice(0, limite),
  };
}

// ---------- buscar_productos ----------
const buscarInput = z.object({ texto: z.string().min(1), limite: z.number().int().min(1).max(25).optional() });
async function buscarProductos(input: z.infer<typeof buscarInput>, ctx: ToolCtx) {
  const text = input.texto.trim();
  const words = text.split(/\s+/).filter(Boolean).slice(0, 6);
  const limite = input.limite ?? 10;
  const where = {
    active: true,
    OR: [
      { AND: words.map((w) => ({ name: { contains: w, mode: 'insensitive' as const } })) },
      { code: { contains: text, mode: 'insensitive' as const } },
      { variants: { some: { OR: [{ barcode: text }, { code: text }] } } },
    ],
  };
  const [total, products] = await Promise.all([
    prisma.product.count({ where }),
    prisma.product.findMany({
      where, take: limite, orderBy: { name: 'asc' },
      select: {
        name: true, code: true, price: true, cost: true, publishedTn: true, publishedMeli: true,
        category: { select: { name: true } }, brand: { select: { name: true } }, supplier: { select: { name: true } },
        variants: { select: { name: true, stocks: { select: { branchId: true, qty: true } } } },
      },
    }),
  ]);
  return {
    encontrados: total,
    mostrando: products.length,
    productos: products.map((p) => {
      const stock: Record<string, number> = {};
      for (const b of ctx.branches) stock[b.name] = 0;
      for (const v of p.variants) for (const s of v.stocks) stock[branchName(ctx, s.branchId)] = (stock[branchName(ctx, s.branchId)] ?? 0) + s.qty;
      return {
        nombre: p.name, codigo: p.code, precio: r2(p.price),
        ...(isAdmin(ctx) ? { costo: r2(p.cost) } : {}),
        categoria: p.category?.name ?? null, marca: p.brand?.name ?? null, proveedor: p.supplier?.name ?? null,
        stock_por_sucursal: stock,
        ...(p.variants.length > 1 ? {
          variantes: p.variants.map((v) => ({ variante: v.name, stock: Object.fromEntries(v.stocks.map((s) => [branchName(ctx, s.branchId), s.qty])) })),
        } : {}),
        publicado_en: [p.publishedTn ? 'Tienda Nube' : null, p.publishedMeli ? 'Mercado Libre' : null].filter(Boolean),
      };
    }),
  };
}

// ---------- resumen_inventario ----------
const inventarioInput = z.object({ sucursal: z.string().optional() });
async function resumenInventario(input: z.infer<typeof inventarioInput>, ctx: ToolCtx) {
  // El inventario lo ven todos de ambas sucursales (igual que la pantalla de Inventario).
  const w = String(input.sucursal ?? '').trim().toLowerCase();
  const hit = w && w !== 'todas' && w !== 'ambas'
    ? ctx.branches.find((b) => b.id.toLowerCase() === w || b.name.toLowerCase().includes(w) || b.id.toLowerCase().includes(w))
    : null;
  if (w && w !== 'todas' && w !== 'ambas' && !hit) throw new Error(`Sucursal desconocida: "${input.sucursal}".`);
  const stocks = await prisma.stock.findMany({
    where: { ...(hit ? { branchId: hit.id } : {}), variant: { product: { active: true } } },
    select: { qty: true, branchId: true, variant: { select: { product: { select: { cost: true, price: true } } } } },
  });
  const per = new Map<string, { unidades: number; valorVenta: number; valorCosto: number; sinStock: number; stockBajo: number }>();
  for (const s of stocks) {
    const cur = per.get(s.branchId) ?? { unidades: 0, valorVenta: 0, valorCosto: 0, sinStock: 0, stockBajo: 0 };
    const p = s.variant.product;
    cur.unidades += s.qty;
    cur.valorVenta += s.qty * (p.price || 0);
    cur.valorCosto += s.qty * (p.cost || 0);
    if (s.qty <= 0) cur.sinStock++; else if (s.qty <= 3) cur.stockBajo++;
    per.set(s.branchId, cur);
  }
  return {
    por_sucursal: [...per.entries()].map(([id, v]) => ({
      sucursal: branchName(ctx, id),
      unidades: v.unidades,
      valor_a_precio_de_venta: r2(v.valorVenta),
      ...(isAdmin(ctx) ? { valor_a_costo: r2(v.valorCosto) } : {}),
      variantes_sin_stock: v.sinStock,
      variantes_con_stock_bajo_1_a_3: v.stockBajo,
    })),
  };
}

// ---------- registro ----------
type ToolDef = { tool: Anthropic.Tool; schema: z.ZodTypeAny; run: (input: any, ctx: ToolCtx) => Promise<unknown>; label: string; adminOnly?: boolean };

const dateProps = {
  desde: { type: 'string', description: 'Primer día del período, AAAA-MM-DD (hora de Argentina).' },
  hasta: { type: 'string', description: 'Último día del período, inclusive, AAAA-MM-DD. Para un solo día, igual a "desde".' },
  sucursal: { type: 'string', description: 'Nombre de la sucursal (por ejemplo "Lomas" o "Banfield"). Omitir para todas.' },
} as const;

// eager_input_streaming: las entradas se transmiten a medida que se generan; por eso cada
// entrada se valida contra su esquema (zod) antes de ejecutar la herramienta.
const DEFS: ToolDef[] = [
  {
    label: 'Consultando las ventas',
    schema: resumenInput, run: resumenVentas,
    tool: {
      name: 'resumen_ventas',
      description: 'Resumen de las ventas confirmadas de un período: total facturado, cantidad de ventas, ticket promedio, devoluciones, y el desglose por sucursal, canal (Local / Tienda Nube / Mercado Libre), vendedor y medio de pago. Para el administrador incluye costo de la mercadería, ganancia bruta y margen. Usala para cualquier pregunta de "cuánto se vendió".',
      eager_input_streaming: true,
      input_schema: { type: 'object', properties: { ...dateProps }, required: ['desde', 'hasta'] },
    },
  },
  {
    label: 'Armando la evolución de ventas',
    schema: periodoInput, run: ventasPorPeriodo,
    tool: {
      name: 'ventas_por_periodo',
      description: 'Serie de ventas día por día o mes por mes dentro de un período (total y cantidad de ventas de cada uno). Usala para comparar días o meses, ver tendencias o encontrar el mejor y el peor día.',
      eager_input_streaming: true,
      input_schema: {
        type: 'object',
        properties: { ...dateProps, agrupar: { type: 'string', enum: ['dia', 'mes'], description: 'Por día (default) o por mes.' } },
        required: ['desde', 'hasta'],
      },
    },
  },
  {
    label: 'Buscando los productos vendidos',
    schema: vendidosInput, run: productosVendidos,
    tool: {
      name: 'productos_vendidos',
      description: 'Productos vendidos en un período con unidades e importe, ordenados de mayor a menor. Sin "texto" devuelve el ranking de los más vendidos; con "texto" devuelve cuánto se vendió de los productos cuyo nombre contiene esas palabras (por ejemplo una marca o un producto puntual).',
      eager_input_streaming: true,
      input_schema: {
        type: 'object',
        properties: {
          ...dateProps,
          texto: { type: 'string', description: 'Palabras que tiene que tener el nombre del producto (opcional).' },
          orden: { type: 'string', enum: ['unidades', 'importe'], description: 'Ordenar por unidades (default) o por importe.' },
          limite: { type: 'integer', description: 'Cuántos productos devolver (default 15, máximo 50).' },
        },
        required: ['desde', 'hasta'],
      },
    },
  },
  {
    label: 'Buscando en el inventario',
    schema: buscarInput, run: buscarProductos,
    tool: {
      name: 'buscar_productos',
      description: 'Busca productos del inventario por nombre, código interno o código de barras. Devuelve precio, categoría, marca, proveedor, stock por sucursal (y por variante si tiene talles o colores) y en qué canales está publicado. Usala para preguntas de precio o de "¿hay stock de…?".',
      eager_input_streaming: true,
      input_schema: {
        type: 'object',
        properties: {
          texto: { type: 'string', description: 'Palabras del nombre, o el código exacto.' },
          limite: { type: 'integer', description: 'Cuántos productos devolver (default 10, máximo 25).' },
        },
        required: ['texto'],
      },
    },
  },
  {
    label: 'Revisando el inventario',
    schema: inventarioInput, run: resumenInventario,
    tool: {
      name: 'resumen_inventario',
      description: 'Totales del inventario por sucursal: unidades en stock, valor a precio de venta (y a costo para el administrador), cuántas variantes están sin stock y cuántas con stock bajo (1 a 3 unidades).',
      eager_input_streaming: true,
      input_schema: { type: 'object', properties: { sucursal: dateProps.sucursal } },
    },
  },
  // ---- Facturas de proveedor (solo administrador). Arman un BORRADOR en Compras; no suman stock. ----
  {
    label: 'Leyendo la factura', adminOnly: true,
    schema: leerFacturaInput, run: (input, ctx) => leerFactura(input, ctx),
    tool: {
      name: 'leer_factura',
      description: 'Lee una factura de proveedor que el usuario adjuntó en el chat y devuelve sus líneas: nombre, cantidad, costo unitario sin IVA, código de barras, código del proveedor, precio sugerido y, si el producto ya está en el sistema, su nombre, costo y precio actuales. Usala apenas el usuario adjunta una factura; los identificadores vienen en el bloque <adjunto> del mensaje.',
      eager_input_streaming: true,
      input_schema: {
        type: 'object',
        properties: { compra_id: { type: 'string', description: 'compra_id del bloque <adjunto>.' }, documento_id: { type: 'string', description: 'documento_id del bloque <adjunto>.' } },
        required: ['compra_id', 'documento_id'],
      },
    },
  },
  {
    label: 'Armando la compra', adminOnly: true,
    schema: guardarCompraInput, run: (input, ctx) => guardarCompra(input, ctx),
    tool: {
      name: 'guardar_compra',
      description: 'Guarda en el módulo Compras, como borrador, la compra de una factura ya leída: proveedor, tipo y número, y una línea por producto con cantidad, costo, precio de venta y reparto entre sucursales. No suma stock: eso pasa cuando una persona la recibe en Compras. El sistema decide solo qué se publica: los productos que ya existen no se publican; los nuevos quedan marcados para Tienda Nube y Mercado Libre. Llamala una sola vez con TODAS las líneas (reemplaza las anteriores).',
      eager_input_streaming: true,
      input_schema: {
        type: 'object',
        properties: {
          compra_id: { type: 'string', description: 'compra_id del bloque <adjunto>.' },
          proveedor: { type: 'string', description: 'Nombre del proveedor como figura en la factura.' },
          tipo_factura: { type: 'string', enum: ['A', 'B', 'X'] },
          numero_factura: { type: 'string' },
          margen_pct: { type: 'number', description: 'Margen sobre el costo para calcular el precio de los productos nuevos sin precio sugerido. Default 100.' },
          lineas: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                nombre: { type: 'string', description: 'Nombre del producto. Para uno nuevo, un nombre claro y completo (qué es, marca, variante), no la abreviatura de la factura.' },
                cantidad: { type: 'integer' },
                costo_unitario: { type: 'number', description: 'Costo neto por unidad, sin IVA.' },
                barcode: { type: 'string', description: 'Código de barras, solo si figura en la factura.' },
                sku: { type: 'string', description: 'Código del proveedor, si figura.' },
                codigo_sistema: { type: 'string', description: 'Código que el producto tiene en el sistema (campo "codigo" de buscar_productos), solo cuando la factura no lo reconoció por sus códigos pero vos lo identificaste como un producto que ya está cargado. Así se vincula al existente en vez de crear uno duplicado.' },
                precio_venta: { type: 'number', description: 'Precio de venta. Omitir para usar el precio actual (producto existente) o costo + margen (producto nuevo).' },
                lomas: { type: 'integer', description: 'Unidades para Lomas. Omitir junto con banfield para repartir mitad y mitad.' },
                banfield: { type: 'integer', description: 'Unidades para Banfield.' },
                titulo_ml: { type: 'string', description: 'Solo productos nuevos: título para Mercado Libre de hasta 60 caracteres, descriptivo (tipo de producto + marca + modelo o característica). Un título corto o ambiguo hace que ML dé de baja la publicación.' },
              },
              required: ['nombre', 'cantidad', 'costo_unitario'],
            },
          },
        },
        required: ['compra_id', 'lineas'],
      },
    },
  },
];

// Herramientas disponibles según el rol (las de facturas son solo del administrador).
export const toolsFor = (ctx: ToolCtx): Anthropic.Tool[] => DEFS.filter((d) => !d.adminOnly || ctx.role === 'admin').map((d) => d.tool);
export const toolLabel = (name: string) => DEFS.find((d) => d.tool.name === name)?.label ?? 'Consultando el sistema';

// Ejecuta una herramienta pedida por el modelo. Nunca tira: un error vuelve como texto
// con isError para que el modelo lo vea y pueda corregir la consulta.
export async function runAiTool(name: string, input: unknown, ctx: ToolCtx): Promise<{ content: string; isError: boolean }> {
  const def = DEFS.find((d) => d.tool.name === name);
  if (!def) return { content: `Herramienta desconocida: ${name}`, isError: true };
  if (def.adminOnly && ctx.role !== 'admin') return { content: 'Esa acción solo la puede hacer el administrador.', isError: true };
  const parsed = def.schema.safeParse(input);
  if (!parsed.success) {
    return { content: JSON.stringify({ INVALID_JSON: JSON.stringify(input), detalle: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`) }), isError: true };
  }
  try {
    return { content: JSON.stringify(await def.run(parsed.data, ctx)), isError: false };
  } catch (e: any) {
    return { content: String(e?.message || 'No se pudo consultar'), isError: true };
  }
}
