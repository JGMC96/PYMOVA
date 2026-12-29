// Crea en Shopify un pedido por cada venta de tienda (TPV) de Pymova.
// El stock va aparte, por la cola de envíos, por eso el pedido se crea con inventoryBehaviour BYPASS.
// Primero el stock y después el pedido: Stockagile ve el pedido, baja su stock y copia su cifra a
// Shopify; si el envío llega detrás, Shopify resta dos veces. Una venta con el envío sin hacer espera.
// Los pedidos llevan la etiqueta POS_TAG para que la traída de pedidos online los ignore.
// Sin duplicados: orderCreate no admite clave de idempotencia, así que cada venta se reclama
// antes (claim_pos_sales_for_shopify) y, antes de crear, se busca en Shopify si ya existe un
// pedido con su sourceIdentifier (una ejecución anterior pudo crearlo y cortarse).
// La llaman el TPV (usuario) y la tarea programada «shopify-tpv» (ticket de un solo uso).
// La venta de un cambio de talla (0070) es un pedido más: el valor del par devuelto va con las
// pasarelas del ticket original (reparto guardado en exchange_allocation) y lleva la etiqueta
// «Cambio de talla» y el ticket y el pedido de origen en la nota.
// Corregir ticket (0071): después de las ventas, avisa en el pedido de cada forma de pago corregida
// (etiqueta «Pago corregido» y una línea en la nota). Los cobros del pedido no se tocan.
// Cambio de talla de un pedido web (0073): la venta de la talla nueva es un pedido de 0 € sin cobros,
// con un descuento «Cambio del pedido web #…»; y el pedido web recibe la etiqueta «Cambio en tienda»
// y una línea en la nota. El pedido web no se reembolsa.
import { createClient, type SupabaseClient } from 'npm:@supabase/supabase-js@2';
import { corsHeaders } from 'npm:@supabase/supabase-js@2/cors';
import { getShopDomain, serviceClient, shopifyGraphql, ShopifyError } from '../_shared/shopify-client.ts';
import { storeBusinessIds, storeConnection } from '../_shared/shopify-connection.ts';
import {
  appendCorrectionNote, correctionMarker, EXCHANGE_TAG, exchangePartsMatch, exchangeSaleTransactions, expectedSaleTransactions,
  eurosText, moneyAllocation, posUnitPrice, WEB_EXCHANGE_POS_TAG, WEB_EXCHANGE_TAG, webExchangeMarker, webExchangeNoteLine, webExchangeOrderPricing, webOrderPart,
  orderPaymentsMatch, PAYMENT_CORRECTED_TAG, paymentCorrectionNoteLine, POS_PAYMENT_GATEWAY, posLineTaxes, posOrderAttributes,
  posOrderSearchQuery, posSaleTransactions, posTicketTags, POS_TAX_TITLE, type ExchangeAllocationEntry, type PaymentCorrectionValue,
  type ShopifyOrderTransaction,
} from '../_shared/shopify-core.ts';
import { sellerFirstName } from '../_shared/seller-name.ts';
import { consumeTicket, hasTicket } from '../_shared/scheduled-ticket.ts';
import { loadLevelsFor } from '../_shared/shopify-levels.ts';
import { levelPages } from '../_shared/shopify-levels-db.ts';
import { flushStockPushes } from '../_shared/shopify-stock-push.ts';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const ANON_KEY = Deno.env.get('SUPABASE_ANON_KEY')!;
const MAX_ATTEMPTS = 5;
const BATCH_SIZE = 20;
const POS_TAG = 'pymova-tpv';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });

const ORDER_CREATE = `
  mutation PosOrder($order: OrderCreateOrderInput!, $options: OrderCreateOptionsInput) {
    orderCreate(order: $order, options: $options) {
      order { id name totalPriceSet { shopMoney { amount } } }
      userErrors { field message }
    }
  }
`;

const ORDER_BY_SOURCE = `
  query PosOrderBySource($query: String!) {
    orders(first: 1, query: $query) { nodes { id name totalPriceSet { shopMoney { amount } } } }
  }
`;

const ORDER_PAYMENTS = `
  query PosOrderPayments($id: ID!) {
    order(id: $id) {
      id
      note
      transactions(first: 50) { id kind status gateway amountSet { shopMoney { amount } } parentTransaction { id } }
    }
  }
`;

const ORDER_NOTE = `
  query PosWebOrderNote($id: ID!) {
    order(id: $id) { id note }
  }
`;

const ORDER_NOTE_UPDATE = `
  mutation PosOrderNote($input: OrderInput!) {
    orderUpdate(input: $input) {
      order { id }
      userErrors { field message }
    }
  }
`;

const TAGS_ADD = `
  mutation PosOrderTags($id: ID!, $tags: [String!]!) {
    tagsAdd(id: $id, tags: $tags) {
      userErrors { field message }
    }
  }
`;

const PAYMENT_LABEL = POS_PAYMENT_GATEWAY;

type PosConnection = {
  pos_orders_enabled: boolean;
  pos_orders_since: string | null;
  default_location_gid: string | null;
};

interface CorrectionRow {
  id: string;
  sale_id: string;
  sale_number: string;
  order_gid: string;
  old_value: PaymentCorrectionValue | null;
  new_value: PaymentCorrectionValue | null;
  reason: string | null;
  created_at: string;
  attempts: number;
}

interface WebNoteRow {
  id: string;
  return_number: string;
  order_gid: string;
  order_number: string;
  sale_number: string | null;
  lines: Array<{ old?: string; new?: string; quantity: number }>;
  created_at: string;
  attempts: number;
}

interface SaleRow {
  id: string;
  sale_number: string;
  total: number;
  tax: number | null;
  tip: number | null;
  voucher_amount: number | null;
  payment_method: string | null;
  notes: string | null;
  created_at: string;
  seller_employee_id: string | null;
  shopify_order_attempts: number;
  exchange_return_id: string | null;
  exchange_allocation: ExchangeAllocationEntry[] | null;
  sale_items: Array<{
    id: string;
    product_id: string | null;
    variant_id: string | null;
    product_name: string;
    quantity: number;
    total: number;
  }>;
}

/** Guarda en la venta el pedido de Shopify. Si falla, lanza: la venta no queda a medias. */
type ShopOrderRef = { id: string; name: string; totalPriceSet?: { shopMoney: { amount: string } } | null };

/**
 * 0075: el pedido de un cambio con parte web tiene que quedar en lo cobrado en caja. Si Shopify
 * reparte el descuento de otra forma, el pedido ya existe (no se crea otro): se deja el aviso en la
 * venta (shopify_order_error con el pedido ya enlazado) y sale en «Problemas de Shopify» como
 * «total_pedido», sin reintento. Se llama después de markDone, que borra el error.
 */
async function checkWebExchangeTotal(admin: SupabaseClient, saleId: string, order: ShopOrderRef, webPart: number, charged: number) {
  const shopTotal = order.totalPriceSet?.shopMoney.amount;
  if (!(webPart > 0) || shopTotal == null || Math.abs(Number(shopTotal) - charged) <= 0.01) return;
  const warning = `Pedido ${order.name}: Shopify da ${eurosText(Number(shopTotal))} y se cobraron ${eurosText(charged)} en tienda: revisa el descuento del pedido`;
  console.error(warning);
  await admin.from('sales').update({ shopify_order_error: warning }).eq('id', saleId);
}

async function markDone(admin: SupabaseClient, sale: SaleRow, order: { id: string; name: string }) {
  const { error } = await admin.from('sales').update({
    shopify_order_gid: order.id,
    shopify_order_name: order.name,
    shopify_order_status: 'done',
    shopify_order_error: null,
    shopify_order_attempts: sale.shopify_order_attempts + 1,
    shopify_order_claimed_at: null,
  }).eq('id', sale.id);
  if (error) throw new Error(`Pedido ${order.name} creado en Shopify, pero no se pudo guardar: ${error.message}`);
}

/**
 * Avisa en Shopify de las formas de pago corregidas (0071). Por cada corrección reclamada: si los
 * cobros del pedido ya cuadran con la forma de pago actual de la venta, no hace falta aviso
 * (not_needed); si no, etiqueta «Pago corregido» y una línea en la nota con su marca (si la nota
 * ya la lleva, no se repite). Si falla, se reintenta hasta 5 veces y queda en los problemas.
 */
async function sendCorrectionNotes(admin: SupabaseClient, businessId: string): Promise<Record<string, number>> {
  const { data: claimed, error: claimError } = await admin.rpc('claim_sale_correction_notes', {
    _business_id: businessId,
    _limit: BATCH_SIZE,
  });
  if (claimError) throw claimError;
  const rows = (claimed ?? []) as CorrectionRow[];
  if (rows.length === 0) return { notes_done: 0, notes_not_needed: 0, notes_failed: 0 };

  // La forma de pago actual de cada venta, para ver si el pedido ya cuadra.
  const saleIds = [...new Set(rows.map((r) => r.sale_id))];
  const { data: salesData, error: salesError } = await admin
    .from('sales').select('id, total, voucher_amount').in('id', saleIds);
  if (salesError) throw salesError;
  const { data: paysData, error: paysError } = await admin
    .from('sale_payments').select('sale_id, method, amount').in('sale_id', saleIds);
  if (paysError) throw paysError;
  const saleById = new Map(((salesData ?? []) as { id: string; total: number; voucher_amount: number | null }[]).map((s) => [s.id, s]));
  const paymentsBySale = new Map<string, { method: string; amount: number }[]>();
  for (const p of (paysData ?? []) as { sale_id: string; method: string; amount: number }[]) {
    paymentsBySale.set(p.sale_id, [...(paymentsBySale.get(p.sale_id) ?? []), { method: p.method, amount: Number(p.amount) }]);
  }

  let done = 0;
  let notNeeded = 0;
  let failed = 0;
  for (const row of rows) {
    try {
      const sale = saleById.get(row.sale_id);
      if (!sale) throw new Error('La venta ya no existe');
      const data = await shopifyGraphql<{
        order: { id: string; note: string | null; transactions: ShopifyOrderTransaction[] } | null;
      }>(ORDER_PAYMENTS, { id: row.order_gid }, { requiredScopes: ['read_orders'] });
      if (!data.order) throw new Error('El pedido ya no existe en Shopify');

      const expected = expectedSaleTransactions(Number(sale.total), Number(sale.voucher_amount ?? 0), paymentsBySale.get(row.sale_id) ?? []);
      if (orderPaymentsMatch(data.order.transactions, expected)) {
        await admin.from('sale_corrections').update({
          shopify_note_status: 'not_needed', shopify_note_error: null, shopify_note_claimed_at: null,
        }).eq('id', row.id);
        notNeeded++;
        continue;
      }

      const tagged = await shopifyGraphql<{ tagsAdd: { userErrors: { message: string }[] } }>(
        TAGS_ADD, { id: row.order_gid, tags: [PAYMENT_CORRECTED_TAG] }, { requiredScopes: ['write_orders'] },
      );
      const tagErrors = tagged.tagsAdd?.userErrors ?? [];
      if (tagErrors.length) throw new Error(tagErrors.map((e) => e.message).join('; '));

      const marker = correctionMarker(row.id);
      const note = appendCorrectionNote(data.order.note, paymentCorrectionNoteLine({
        correctionId: row.id,
        saleNumber: row.sale_number,
        oldValue: row.old_value,
        newValue: row.new_value,
        correctedAt: row.created_at,
        reason: row.reason,
      }), marker);
      if (note !== null) {
        const updated = await shopifyGraphql<{ orderUpdate: { userErrors: { message: string }[] } }>(
          ORDER_NOTE_UPDATE, { input: { id: row.order_gid, note } }, { requiredScopes: ['write_orders'] },
        );
        const noteErrors = updated.orderUpdate?.userErrors ?? [];
        if (noteErrors.length) throw new Error(noteErrors.map((e) => e.message).join('; '));
      }

      await admin.from('sale_corrections').update({
        shopify_note_status: 'done', shopify_note_error: null, shopify_note_claimed_at: null,
        shopify_note_attempts: row.attempts + 1,
      }).eq('id', row.id);
      done++;
    } catch (error) {
      const attempts = row.attempts + 1;
      await admin.from('sale_corrections').update({
        shopify_note_status: attempts >= MAX_ATTEMPTS ? 'failed' : 'pending',
        shopify_note_error: error instanceof Error ? error.message : 'Error desconocido',
        shopify_note_attempts: attempts,
        shopify_note_claimed_at: null,
      }).eq('id', row.id);
      failed++;
    }
  }
  return { notes_done: done, notes_not_needed: notNeeded, notes_failed: failed };
}

/**
 * Avisa en cada pedido web de los pares cambiados en la tienda (0073): etiqueta «Cambio en tienda»
 * y una línea en la nota con su marca (si la nota ya la lleva, no se repite). El pedido no se
 * reembolsa. Si falla, se reintenta hasta 5 veces y queda en los problemas («cambio_web»).
 */
async function sendWebExchangeNotes(admin: SupabaseClient, businessId: string): Promise<Record<string, number>> {
  const { data: claimed, error: claimError } = await admin.rpc('claim_web_exchange_notes', {
    _business_id: businessId,
    _limit: BATCH_SIZE,
  });
  if (claimError) throw claimError;
  const rows = (claimed ?? []) as WebNoteRow[];
  let done = 0;
  let failed = 0;
  for (const row of rows) {
    try {
      const data = await shopifyGraphql<{ order: { id: string; note: string | null } | null }>(
        ORDER_NOTE, { id: row.order_gid }, { requiredScopes: ['read_orders'] },
      );
      if (!data.order) throw new Error('El pedido web ya no existe en Shopify');

      const tagged = await shopifyGraphql<{ tagsAdd: { userErrors: { message: string }[] } }>(
        TAGS_ADD, { id: row.order_gid, tags: [WEB_EXCHANGE_TAG] }, { requiredScopes: ['write_orders'] },
      );
      const tagErrors = tagged.tagsAdd?.userErrors ?? [];
      if (tagErrors.length) throw new Error(tagErrors.map((e) => e.message).join('; '));

      // 0075: si el artículo nuevo costaba más, la diferencia se cobró en caja: que conste en la nota
      // (revisión de Shopify del 29/12, punto 3), para que quien reembolse en la web lo sepa.
      // Si la lectura falla, se reintenta: con la marca ya puesta, la nota no se corregiría después.
      const { data: exchangeSale, error: exchangeSaleError } = await admin.from('sales')
        .select('total, exchange_allocation').eq('exchange_return_id', row.id).maybeSingle();
      if (exchangeSaleError) throw new Error(`No se pudo leer la venta del cambio: ${exchangeSaleError.message}`);
      const chargedInStore = exchangeSale
        ? Math.max(Math.round((Number(exchangeSale.total) - webOrderPart(exchangeSale.exchange_allocation)) * 100) / 100, 0)
        : 0;
      const note = appendCorrectionNote(data.order.note, webExchangeNoteLine({
        returnId: row.id,
        returnNumber: row.return_number,
        saleNumber: row.sale_number,
        lines: row.lines ?? [],
        exchangedAt: row.created_at,
        chargedInStore,
      }), webExchangeMarker(row.id));
      if (note !== null) {
        const updated = await shopifyGraphql<{ orderUpdate: { userErrors: { message: string }[] } }>(
          ORDER_NOTE_UPDATE, { input: { id: row.order_gid, note } }, { requiredScopes: ['write_orders'] },
        );
        const noteErrors = updated.orderUpdate?.userErrors ?? [];
        if (noteErrors.length) throw new Error(noteErrors.map((e) => e.message).join('; '));
      }

      await admin.from('sale_returns').update({
        web_note_status: 'done', web_note_error: null, web_note_claimed_at: null, web_note_attempts: row.attempts + 1,
      }).eq('id', row.id);
      done++;
    } catch (error) {
      const attempts = row.attempts + 1;
      await admin.from('sale_returns').update({
        web_note_status: attempts >= MAX_ATTEMPTS ? 'failed' : 'pending',
        web_note_error: error instanceof Error ? error.message : 'Error desconocido',
        web_note_attempts: attempts,
        web_note_claimed_at: null,
      }).eq('id', row.id);
      failed++;
    }
  }
  return { web_notes_done: done, web_notes_failed: failed };
}

/** Envía a Shopify las ventas pendientes de un negocio y después los avisos de pago corregido. */
async function processBusiness(admin: SupabaseClient, businessId: string): Promise<Record<string, unknown>> {
  // Solo la conexión de la tienda de este despliegue (S1): un dominio cualquiera no basta.
  const connection = await storeConnection<PosConnection>(
    admin, businessId, getShopDomain(), 'pos_orders_enabled, pos_orders_since, default_location_gid',
  );
  if (!connection) return { status: 'skipped', reason: 'Sin tienda de Shopify vinculada' };
  if (!connection.pos_orders_enabled) return { status: 'skipped', reason: 'Pedidos de tienda desactivados' };

  // Las ventas primero: un pedido recién creado ya cobra con la forma de pago corregida y su
  // aviso queda como «no hace falta». Si las ventas fallan, los avisos se intentan igual.
  let result: Record<string, unknown> = {};
  let salesError: unknown = null;
  try {
    result = await sendSales(admin, businessId, connection);
  } catch (error) {
    salesError = error;
  }
  let notes: Record<string, unknown>;
  try {
    notes = await sendCorrectionNotes(admin, businessId);
  } catch (error) {
    notes = { notes_error: error instanceof Error ? error.message : 'Error' };
  }
  let webNotes: Record<string, unknown>;
  try {
    webNotes = await sendWebExchangeNotes(admin, businessId);
  } catch (error) {
    webNotes = { web_notes_error: error instanceof Error ? error.message : 'Error' };
  }
  if (salesError) throw salesError;
  return { ...result, ...notes, ...webNotes };
}

/** Envía a Shopify las ventas pendientes de un negocio. */
async function sendSales(admin: SupabaseClient, businessId: string, connection: PosConnection): Promise<Record<string, unknown>> {
  // Reclama las ventas pendientes: dos ejecuciones a la vez nunca cogen la misma.
  const { data: claimed, error: claimError } = await admin.rpc('claim_pos_sales_for_shopify', {
    _business_id: businessId,
    _limit: BATCH_SIZE,
  });
  if (claimError) throw claimError;
  const ids = ((claimed ?? []) as string[]).filter(Boolean);
  if (ids.length === 0) return { status: 'ok', created: 0, linked: 0, failed: 0, held: 0 };

  const { data: salesData, error: salesError } = await admin
    .from('sales')
    .select('id, sale_number, total, tax, tip, voucher_amount, payment_method, notes, created_at, seller_employee_id, shopify_order_attempts, exchange_return_id, exchange_allocation, sale_items(id, product_id, variant_id, product_name, quantity, total)')
    .in('id', ids)
    .order('created_at', { ascending: true });
  if (salesError) throw salesError;
  const claimedSales = (salesData ?? []) as unknown as SaleRow[];

  // Pago mixto (0065) y cambios de talla (0070): las formas de pago de esas ventas, para un cobro por cada una.
  const mixedIds = claimedSales
    .filter((s) => s.payment_method === 'mixed' || s.exchange_return_id)
    .map((s) => s.id);
  const paymentsBySale = new Map<string, { method: string; amount: number }[]>();
  if (mixedIds.length) {
    const { data: pays, error: paysError } = await admin
      .from('sale_payments').select('sale_id, method, amount').in('sale_id', mixedIds);
    if (paysError) throw paysError;
    for (const p of (pays ?? []) as { sale_id: string; method: string; amount: number }[]) {
      paymentsBySale.set(p.sale_id, [...(paymentsBySale.get(p.sale_id) ?? []), { method: p.method, amount: Number(p.amount) }]);
    }
  }

  // Primero el stock. Lo que no haya llegado a Shopify espera a la siguiente ejecución, sin gastar
  // intentos: la venta vuelve a la cola tal como estaba.
  const owed = await flushStockPushes(admin, businessId, claimedSales.flatMap((s) => s.sale_items.map((i) => i.id)));
  const sales: SaleRow[] = [];
  let held = 0;
  for (const sale of claimedSales) {
    if (!sale.sale_items.some((i) => owed.has(i.id))) {
      sales.push(sale);
      continue;
    }
    await admin.from('sales').update({ shopify_order_status: 'pending', shopify_order_claimed_at: null }).eq('id', sale.id);
    held++;
  }
  if (sales.length === 0) return { status: 'ok', created: 0, linked: 0, failed: 0, held };

  // Solo los emparejamientos de los artículos de estas ventas (la tabla entera pasa de
  // las 1.000 filas y los que quedaban fuera salían como líneas sueltas sin variante).
  const items = sales.flatMap((s) => s.sale_items);
  const levels = await loadLevelsFor<{
    id: string;
    variant_external_id: string | null;
    local_variant_id: string | null;
    local_product_id: string | null;
  }>(levelPages(admin, businessId, 'variant_external_id, local_variant_id, local_product_id'), {
    variantIds: items.map((i) => i.variant_id),
    productIds: items.map((i) => i.product_id),
  });
  const byVariant = new Map<string, string>();
  const byProduct = new Map<string, string>();
  for (const l of levels) {
    if (!l.variant_external_id) continue;
    if (l.local_variant_id) byVariant.set(l.local_variant_id, l.variant_external_id);
    else if (l.local_product_id) byProduct.set(l.local_product_id, l.variant_external_id);
  }
  const toGid = (id: string) => (id.startsWith('gid://') ? id : `gid://shopify/ProductVariant/${id}`);

  const shop = await shopifyGraphql<{ shop: { currencyCode: string } }>(`{ shop { currencyCode } }`);
  const currency = shop.shop.currencyCode;
  const money = (n: number) => ({ shopMoney: { amount: Number(n).toFixed(2), currencyCode: currency } });

  // IVA: orderCreate no lo calcula, hay que mandarlo en cada línea. El mismo tipo que usa el TPV.
  const { data: settings } = await admin
    .from('business_settings')
    .select('tax_rate')
    .eq('business_id', businessId)
    .maybeSingle();
  const taxRate = Number((settings as { tax_rate?: number | null } | null)?.tax_rate ?? 21);

  // Nombre de quien atendió cada venta (dependiente con o sin cuenta). A Shopify solo va el de pila.
  const sellerNames = new Map<string, string>();
  for (const id of new Set(sales.map((s) => s.seller_employee_id).filter((v): v is string => !!v))) {
    const { data: name } = await admin.rpc('employee_display_name', { _employee_id: id });
    const first = sellerFirstName(typeof name === 'string' ? name : null);
    if (first) sellerNames.set(id, first);
  }

  // Ticket y pedido de origen de cada cambio de talla, para la nota y los detalles del pedido.
  const exchangeReturnIds = sales.map((s) => s.exchange_return_id).filter((v): v is string => !!v);
  const exchangeOrigins = new Map<string, { sale_number: string | null; shopify_order_name: string | null; web_order: string | null }>();
  if (exchangeReturnIds.length) {
    // El origen es un ticket de la tienda o, desde la 0073, un pedido web.
    const { data: origins, error: originsError } = await admin
      .from('sale_returns')
      .select('id, sales(sale_number, shopify_order_name), online_orders(order_number)')
      .in('id', exchangeReturnIds);
    if (originsError) throw originsError;
    for (const o of (origins ?? []) as unknown as {
      id: string;
      sales: { sale_number: string; shopify_order_name: string | null } | null;
      online_orders: { order_number: string } | null;
    }[]) {
      exchangeOrigins.set(o.id, {
        sale_number: o.sales?.sale_number ?? null,
        shopify_order_name: o.sales?.shopify_order_name ?? null,
        web_order: o.online_orders?.order_number ?? null,
      });
    }
  }
  // Un cambio pagado en la web (0073): el pedido web de origen, siguiendo la cadena si se volvió a cambiar.
  const webOrderOf = async (sale: SaleRow): Promise<string | null> => {
    let returnId = sale.exchange_return_id;
    for (let i = 0; returnId && i < 10; i++) {
      const known = exchangeOrigins.get(returnId);
      if (known?.web_order) return known.web_order;
      const { data } = await admin.from('sale_returns')
        .select('online_orders(order_number), sales(exchange_return_id)').eq('id', returnId).maybeSingle();
      const row = data as unknown as { online_orders: { order_number: string } | null; sales: { exchange_return_id: string | null } | null } | null;
      if (row?.online_orders?.order_number) return row.online_orders.order_number;
      returnId = row?.sales?.exchange_return_id ?? null;
    }
    return null;
  };

  let created = 0;
  let linked = 0;
  let failed = 0;
  for (const sale of sales) {
    try {
      // Pagado en la web (0073, 0075): lo pagado en la web va siempre como descuento, nunca como
      // cobro, y el pedido queda en lo cobrado en caja, con el IVA solo de eso. Sin cobro, 0 €.
      const voucher = Number(sale.voucher_amount ?? 0);
      const webPart = sale.exchange_return_id ? webOrderPart(sale.exchange_allocation) : 0;
      const charged = Math.round((Number(sale.total) - webPart) * 100) / 100;
      if (charged < 0) throw new Error(`Lo pagado en la web (${webPart.toFixed(2)} €) pasa del total de la venta`);

      // ¿Ya existe en Shopify? (una ejecución anterior pudo crearlo y cortarse antes de guardarlo)
      const found = await shopifyGraphql<{ orders: { nodes: ShopOrderRef[] } }>(
        ORDER_BY_SOURCE,
        { query: posOrderSearchQuery(sale.id) },
        { requiredScopes: ['read_orders'] },
      );
      const existing = found.orders.nodes[0] ?? null;
      if (existing) {
        await markDone(admin, sale, existing);
        await checkWebExchangeTotal(admin, sale.id, existing, webPart, charged);
        linked++;
        continue;
      }

      const lines = sale.sale_items.filter((i) => i.quantity > 0);
      const webOrder = webPart > 0 ? await webOrderOf(sale) : null;
      const webPricing = webPart > 0
        ? webExchangeOrderPricing({ orderNumber: webOrder, lines: lines.map((i) => ({ total: i.total, quantity: i.quantity })), charged, ratePercent: taxRate })
        : null;
      // El IVA va dentro del precio (taxesIncluded): el total del pedido no cambia.
      const taxes = webPricing ? webPricing.taxes : posLineTaxes(lines.map((i) => Number(i.total)), taxRate, sale.tax);
      const lineItems = lines.map((i, n) => {
        const variant = (i.variant_id && byVariant.get(i.variant_id)) || (i.product_id && byProduct.get(i.product_id));
        // El mismo precio por unidad que el descuento de lo pagado en la web (posUnitPrice).
        const unit = posUnitPrice(i.total, i.quantity);
        const taxLines = taxes[n] > 0 ? [{ title: POS_TAX_TITLE, rate: taxRate / 100, priceSet: money(taxes[n]) }] : [];
        return variant
          ? { variantId: toGid(variant), quantity: i.quantity, priceSet: money(unit), taxLines }
          : { title: i.product_name, quantity: i.quantity, priceSet: money(unit), requiresShipping: false, taxLines };
      });
      if (lineItems.length === 0) throw new Error('La venta no tiene artículos');

      const gateway = PAYMENT_LABEL[sale.payment_method ?? ''] ?? sale.payment_method ?? 'Tienda';
      const seller = sale.seller_employee_id ? sellerNames.get(sale.seller_employee_id) ?? null : null;
      const origin = sale.exchange_return_id ? exchangeOrigins.get(sale.exchange_return_id) ?? null : null;
      // 0075: con los importes, para que al volver a cambiar no parezca todo pagado en la web.
      const paidSplit = webPart > 0
        ? ` · ${eurosText(webPart)} pagados en el pedido web ${webOrder ?? origin?.web_order ?? '¿?'}${charged > 0 ? `, ${eurosText(charged)} en tienda` : ''}`
        : '';
      const exchangeNote = !sale.exchange_return_id
        ? null
        : origin?.web_order
          ? `${EXCHANGE_TAG} del pedido web ${origin.web_order}${paidSplit}`
          : `${EXCHANGE_TAG} del ticket ${origin?.sale_number ?? '¿?'}${origin?.shopify_order_name ? ` (pedido ${origin.shopify_order_name})` : ''}${paidSplit}`;
      const attributes = posOrderAttributes(sale.sale_number, seller);
      if (origin) attributes.push({ key: 'Cambio de', value: origin.web_order ?? origin.sale_number ?? '¿?' });
      const order: Record<string, unknown> = {
        currency,
        lineItems,
        taxesIncluded: true,
        financialStatus: 'PAID',
        fulfillmentStatus: 'FULFILLED',
        processedAt: sale.created_at,
        sourceIdentifier: sale.id,
        // El número de ticket va como etiqueta para buscar el pedido con el código de barras.
        tags: [
          POS_TAG, 'Venta en tienda', ...(sale.exchange_return_id ? [EXCHANGE_TAG] : []), ...(webPart > 0 ? [WEB_EXCHANGE_POS_TAG] : []),
          ...posTicketTags(sale.sale_number, seller),
        ],
        customAttributes: attributes,
        note: [
          `Venta en tienda Pymova ${sale.sale_number}`,
          seller ? `Atendido por ${seller}` : null,
          exchangeNote ?? sale.notes,
        ].filter(Boolean).join(' — '),
      };
      // Lo pagado con vale de tienda va como cobro aparte; el resto, con el método de la venta
      // o, en un pago mixto, un cobro por forma de pago (primero la tarjeta).
      // Una venta de 0 € va sin cobros: queda como pagada solo con financialStatus.
      // Un cambio de talla: el valor devuelto con las pasarelas del ticket original y la diferencia
      // cobrada con la suya (nunca la forma «exchange», que en Shopify no existe).
      // Lo pagado con vale va aparte (sales.voucher_amount), con su pasarela.
      const discount = webPricing?.discount;
      if (discount) {
        order.discountCode = 'itemFixedDiscountCode' in discount
          ? { itemFixedDiscountCode: { code: discount.itemFixedDiscountCode.code, amountSet: money(discount.itemFixedDiscountCode.amount) } }
          : discount;
      }
      const exchangeParts = sale.exchange_return_id
        ? exchangeSaleTransactions(moneyAllocation(sale.exchange_allocation), paymentsBySale.get(sale.id) ?? [])
        : null;
      const mixed = exchangeParts ?? (sale.payment_method === 'mixed'
        ? (paymentsBySale.get(sale.id) ?? [])
          .sort((a, b) => Number(b.method === 'card') - Number(a.method === 'card'))
          .map((p) => ({ gateway: PAYMENT_LABEL[p.method] ?? p.method, amount: p.amount }))
        : null);
      if (!exchangeParts && sale.payment_method === 'mixed' && !mixed?.length) throw new Error('Faltan las formas de pago de la venta mixta');
      if (exchangeParts && charged - voucher > 0.01 && !exchangeParts.length) throw new Error('Falta el reparto del cambio');
      if (exchangeParts && !exchangePartsMatch(exchangeParts, charged, voucher)) {
        throw new Error(`Los cobros del cambio no suman lo cobrado en la venta (${charged.toFixed(2)} €)`);
      }
      const transactions = posSaleTransactions(charged, voucher, mixed ?? gateway);
      if (transactions.length > 0) {
        order.transactions = transactions.map((t) => ({
          kind: 'SALE', status: 'SUCCESS', gateway: t.gateway, amountSet: money(t.amount),
        }));
      }
      if (connection.default_location_gid) order.fulfillment = { locationId: connection.default_location_gid };

      const result = await shopifyGraphql<{
        orderCreate: {
          order: ShopOrderRef | null;
          userErrors: { message: string }[];
        };
      }>(ORDER_CREATE, { order, options: { inventoryBehaviour: 'BYPASS', sendReceipt: false, sendFulfillmentReceipt: false } }, { requiredScopes: ['write_orders'] });

      const errors = result.orderCreate.userErrors ?? [];
      if (errors.length || !result.orderCreate.order) throw new Error(errors.map((e) => e.message).join('; ') || 'Shopify no devolvió el pedido');

      await markDone(admin, sale, result.orderCreate.order);
      await checkWebExchangeTotal(admin, sale.id, result.orderCreate.order, webPart, charged);
      created++;
    } catch (error) {
      const attempts = sale.shopify_order_attempts + 1;
      await admin.from('sales').update({
        shopify_order_status: attempts >= MAX_ATTEMPTS ? 'failed' : 'pending',
        shopify_order_error: error instanceof Error ? error.message : 'Error desconocido',
        shopify_order_attempts: attempts,
        shopify_order_claimed_at: null,
      }).eq('id', sale.id);
      failed++;
    }
  }
  return { status: 'ok', created, linked, failed, held };
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });

  try {
    const body = (await req.json().catch(() => ({}))) ?? {};
    const admin = serviceClient();

    // Tarea programada: sin JWT, con ticket de un solo uso; todos los negocios con pedidos de tienda.
    if (hasTicket(body)) {
      if (!(await consumeTicket(admin, body, 'pos-orders'))) return json({ error: 'No autorizado' }, 401);
      const ids = await storeBusinessIds(admin, getShopDomain(), 'pos_orders_enabled');
      const results = [];
      for (const id of ids) {
        try {
          results.push({ business_id: id, ...(await processBusiness(admin, id)) });
        } catch (error) {
          results.push({ business_id: id, error: error instanceof Error ? error.message : 'Error' });
        }
      }
      return json({ status: 'ok', results });
    }

    const authHeader = req.headers.get('Authorization') ?? '';
    if (!authHeader.startsWith('Bearer ')) return json({ error: 'No autorizado' }, 401);
    const userClient = createClient(SUPABASE_URL, ANON_KEY, {
      global: { headers: { Authorization: authHeader } },
    });
    const { data: userData, error: userError } = await userClient.auth.getUser();
    if (userError || !userData.user) return json({ error: 'No autorizado' }, 401);

    const businessId = String(body.business_id ?? '');
    if (!/^[0-9a-f-]{36}$/i.test(businessId)) return json({ error: 'Falta el negocio activo' }, 400);

    const { data: isMember } = await userClient.rpc('is_member_of_business', { _business_id: businessId });
    if (!isMember) return json({ error: 'Sin acceso a este negocio' }, 403);

    return json(await processBusiness(admin, businessId));
  } catch (error) {
    const status = error instanceof ShopifyError ? error.status : 500;
    return json({ error: error instanceof Error ? error.message : 'Error inesperado' }, status);
  }
});
