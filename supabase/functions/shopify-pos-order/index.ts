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
import { createClient, type SupabaseClient } from 'npm:@supabase/supabase-js@2';
import { corsHeaders } from 'npm:@supabase/supabase-js@2/cors';
import { getShopDomain, serviceClient, shopifyGraphql, ShopifyError } from '../_shared/shopify-client.ts';
import { storeBusinessIds, storeConnection } from '../_shared/shopify-connection.ts';
import {
  EXCHANGE_TAG, exchangePartsMatch, exchangeSaleTransactions, POS_PAYMENT_GATEWAY, posLineTaxes, posOrderAttributes, posOrderSearchQuery,
  posSaleTransactions, posTicketTags, POS_TAX_TITLE, type ExchangeAllocationEntry,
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
      order { id name }
      userErrors { field message }
    }
  }
`;

const ORDER_BY_SOURCE = `
  query PosOrderBySource($query: String!) {
    orders(first: 1, query: $query) { nodes { id name } }
  }
`;

const PAYMENT_LABEL = POS_PAYMENT_GATEWAY;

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

/** Envía a Shopify las ventas pendientes de un negocio. */
async function processBusiness(admin: SupabaseClient, businessId: string): Promise<Record<string, unknown>> {
  // Solo la conexión de la tienda de este despliegue (S1): un dominio cualquiera no basta.
  const connection = await storeConnection<{
    pos_orders_enabled: boolean;
    pos_orders_since: string | null;
    default_location_gid: string | null;
  }>(admin, businessId, getShopDomain(), 'pos_orders_enabled, pos_orders_since, default_location_gid');
  if (!connection) return { status: 'skipped', reason: 'Sin tienda de Shopify vinculada' };
  if (!connection.pos_orders_enabled) return { status: 'skipped', reason: 'Pedidos de tienda desactivados' };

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
  const exchangeOrigins = new Map<string, { sale_number: string; shopify_order_name: string | null }>();
  if (exchangeReturnIds.length) {
    const { data: origins, error: originsError } = await admin
      .from('sale_returns')
      .select('id, sales!inner(sale_number, shopify_order_name)')
      .in('id', exchangeReturnIds);
    if (originsError) throw originsError;
    for (const o of (origins ?? []) as unknown as { id: string; sales: { sale_number: string; shopify_order_name: string | null } }[]) {
      exchangeOrigins.set(o.id, o.sales);
    }
  }

  let created = 0;
  let linked = 0;
  let failed = 0;
  for (const sale of sales) {
    try {
      // ¿Ya existe en Shopify? (una ejecución anterior pudo crearlo y cortarse antes de guardarlo)
      const found = await shopifyGraphql<{ orders: { nodes: { id: string; name: string }[] } }>(
        ORDER_BY_SOURCE,
        { query: posOrderSearchQuery(sale.id) },
        { requiredScopes: ['read_orders'] },
      );
      const existing = found.orders.nodes[0] ?? null;
      if (existing) {
        await markDone(admin, sale, existing);
        linked++;
        continue;
      }

      const lines = sale.sale_items.filter((i) => i.quantity > 0);
      // El IVA va dentro del precio (taxesIncluded): el total del pedido no cambia.
      const taxes = posLineTaxes(lines.map((i) => Number(i.total)), taxRate, sale.tax);
      const lineItems = lines.map((i, n) => {
        const variant = (i.variant_id && byVariant.get(i.variant_id)) || (i.product_id && byProduct.get(i.product_id));
        const unit = Number(i.total) / i.quantity;
        const taxLines = taxes[n] > 0 ? [{ title: POS_TAX_TITLE, rate: taxRate / 100, priceSet: money(taxes[n]) }] : [];
        return variant
          ? { variantId: toGid(variant), quantity: i.quantity, priceSet: money(unit), taxLines }
          : { title: i.product_name, quantity: i.quantity, priceSet: money(unit), requiresShipping: false, taxLines };
      });
      if (lineItems.length === 0) throw new Error('La venta no tiene artículos');

      const gateway = PAYMENT_LABEL[sale.payment_method ?? ''] ?? sale.payment_method ?? 'Tienda';
      const seller = sale.seller_employee_id ? sellerNames.get(sale.seller_employee_id) ?? null : null;
      const origin = sale.exchange_return_id ? exchangeOrigins.get(sale.exchange_return_id) ?? null : null;
      const exchangeNote = sale.exchange_return_id
        ? `${EXCHANGE_TAG} del ticket ${origin?.sale_number ?? '¿?'}${origin?.shopify_order_name ? ` (pedido ${origin.shopify_order_name})` : ''}`
        : null;
      const attributes = posOrderAttributes(sale.sale_number, seller);
      if (origin) attributes.push({ key: 'Cambio de', value: origin.sale_number });
      const order: Record<string, unknown> = {
        currency,
        lineItems,
        taxesIncluded: true,
        financialStatus: 'PAID',
        fulfillmentStatus: 'FULFILLED',
        processedAt: sale.created_at,
        sourceIdentifier: sale.id,
        // El número de ticket va como etiqueta para buscar el pedido con el código de barras.
        tags: [POS_TAG, 'Venta en tienda', ...(sale.exchange_return_id ? [EXCHANGE_TAG] : []), ...posTicketTags(sale.sale_number, seller)],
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
      const exchangeParts = sale.exchange_return_id
        ? exchangeSaleTransactions(sale.exchange_allocation, paymentsBySale.get(sale.id) ?? [])
        : null;
      const mixed = exchangeParts ?? (sale.payment_method === 'mixed'
        ? (paymentsBySale.get(sale.id) ?? [])
          .sort((a, b) => Number(b.method === 'card') - Number(a.method === 'card'))
          .map((p) => ({ gateway: PAYMENT_LABEL[p.method] ?? p.method, amount: p.amount }))
        : null);
      if (!exchangeParts && sale.payment_method === 'mixed' && !mixed?.length) throw new Error('Faltan las formas de pago de la venta mixta');
      if (exchangeParts && Number(sale.total) > 0 && !exchangeParts.length) throw new Error('Falta el reparto del cambio de talla');
      if (exchangeParts && !exchangePartsMatch(exchangeParts, Number(sale.total))) {
        throw new Error(`Los cobros del cambio de talla no suman el total de la venta (${Number(sale.total).toFixed(2)} €)`);
      }
      const transactions = posSaleTransactions(Number(sale.total), Number(sale.voucher_amount ?? 0), mixed ?? gateway);
      if (transactions.length > 0) {
        order.transactions = transactions.map((t) => ({
          kind: 'SALE', status: 'SUCCESS', gateway: t.gateway, amountSet: money(t.amount),
        }));
      }
      if (connection.default_location_gid) order.fulfillment = { locationId: connection.default_location_gid };

      const result = await shopifyGraphql<{
        orderCreate: { order: { id: string; name: string } | null; userErrors: { message: string }[] };
      }>(ORDER_CREATE, { order, options: { inventoryBehaviour: 'BYPASS', sendReceipt: false, sendFulfillmentReceipt: false } }, { requiredScopes: ['write_orders'] });

      const errors = result.orderCreate.userErrors ?? [];
      if (errors.length || !result.orderCreate.order) throw new Error(errors.map((e) => e.message).join('; ') || 'Shopify no devolvió el pedido');

      await markDone(admin, sale, result.orderCreate.order);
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
