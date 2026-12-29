// Cambiar talla de un pedido web desde el TPV (0073, plan del 28/12, opción B).
//
// · «read»: lee el pedido en Shopify en ese momento (líneas, lo que queda por reembolsar, lo que
//   falta por entregar, reembolsos, IVA) y guarda una foto de 2 minutos en online_order_line_refs
//   con el service role. Devuelve al TPV solo las líneas, lo pagado y el nombre del cliente.
// · «save»: vuelve a leer y guardar la foto y llama a create_web_exchange (0075: otra talla u otro
//   artículo, con la diferencia cobrada en caja) con la cuenta de la dependienta (la RPC comprueba
//   el negocio, el PIN, la caja, cada id, el vale y los cobros).
// · Verifica el JWT con auth.getUser() y la pertenencia con is_member_of_business usando el cliente
//   del usuario; el service role solo después y siempre filtrando por business_id.
// · El pedido web no se reembolsa ni cambia de total: eso lo hace shopify-pos-order con una nota.
import { createClient, type SupabaseClient } from 'npm:@supabase/supabase-js@2';
import { corsHeaders } from 'npm:@supabase/supabase-js@2/cors';
import { getShopDomain, serviceClient, shopifyGraphql, ShopifyError } from '../_shared/shopify-client.ts';
import { storeConnection } from '../_shared/shopify-connection.ts';
import { suggestedPaidByLine, webExchangeLineRefs, type WebExchangeOrder } from '../_shared/shopify-core.ts';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const ANON_KEY = Deno.env.get('SUPABASE_ANON_KEY')!;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });

const isUuid = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f-]{36}$/i.test(v);

const ORDER = `
  query WebExchangeOrder($id: ID!) {
    order(id: $id) {
      id
      name
      createdAt
      cancelledAt
      tags
      taxesIncluded
      currentTotalTaxSet { shopMoney { amount } }
      lineItems(first: 100) {
        nodes { id name quantity refundableQuantity unfulfilledQuantity isGiftCard variant { id } }
      }
      refunds(first: 50) {
        totalRefundedSet { shopMoney { amount } }
        refundLineItems(first: 100) { nodes { quantity } }
        refundShippingLines(first: 10) { nodes { subtotalAmountSet { shopMoney { amount } } taxAmountSet { shopMoney { amount } } } }
      }
    }
  }
`;

// Lo pagado por las unidades que quedan de cada línea: el importe exacto que Shopify devolvería
// (descuentos de pedido incluidos), sin crear nada.
const SUGGESTED = `
  query WebExchangePaid($id: ID!, $lines: [RefundLineItemInput!]!) {
    order(id: $id) {
      suggestedRefund(refundLineItems: $lines, suggestFullRefund: false) {
        refundLineItems {
          lineItem { id }
          quantity
          subtotalSet { shopMoney { amount } }
          totalTaxSet { shopMoney { amount } }
        }
      }
    }
  }
`;

class Fail extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

interface LocalOrder {
  id: string;
  order_number: string;
  external_id: string | null;
  source: string | null;
  status: string | null;
  customer_name: string | null;
}

/** Lee el pedido en Shopify y guarda la foto. Devuelve lo que ve el TPV. */
async function refresh(admin: SupabaseClient, businessId: string, orderId: string) {
  const { data: local, error } = await admin.from('online_orders')
    .select('id, order_number, external_id, source, status, customer_name')
    .eq('id', orderId).eq('business_id', businessId).maybeSingle();
  if (error) throw error;
  const order = local as LocalOrder | null;
  if (!order) throw new Fail(404, 'Pedido no encontrado');
  if (order.source !== 'shopify' || !order.external_id?.startsWith('gid://shopify/Order/')) {
    throw new Fail(400, 'Solo se cambian aquí los pedidos de la web de Shopify');
  }

  const data = await shopifyGraphql<{ order: WebExchangeOrder | null }>(ORDER, { id: order.external_id }, { requiredScopes: ['read_orders'] });
  if (!data.order) throw new Fail(404, 'El pedido ya no existe en Shopify');

  const pending = data.order.lineItems.nodes.filter((l) => l.refundableQuantity > 0 && !l.isGiftCard);
  let paid = new Map<string, number>();
  if (pending.length) {
    const suggested = await shopifyGraphql<{
      order: { suggestedRefund: Parameters<typeof suggestedPaidByLine>[0] } | null;
    }>(SUGGESTED, {
      id: order.external_id,
      lines: pending.map((l) => ({ lineItemId: l.id, quantity: l.refundableQuantity, restockType: 'NO_RESTOCK' })),
    }, { requiredScopes: ['read_orders'] });
    paid = suggestedPaidByLine(suggested.order?.suggestedRefund, data.order.taxesIncluded);
  }

  const { blocked, lines } = webExchangeLineRefs(data.order, paid);
  const { error: saveError } = await admin.rpc('save_online_order_line_refs', {
    _business_id: businessId,
    _order_id: order.id,
    _order_created_at: data.order.createdAt,
    _lines: lines,
  });
  if (saveError) throw saveError;

  // Lo ya cambiado en la tienda de cada línea y la talla emparejada, para la pantalla.
  const [{ data: refs }, { data: exchanged }] = await Promise.all([
    admin.from('online_order_line_refs').select('line_gid, variant_id, product_id')
      .eq('business_id', businessId).eq('order_id', order.id),
    admin.from('sale_return_items').select('online_line_id, quantity, sale_returns!inner(online_order_id)')
      .eq('business_id', businessId).eq('sale_returns.online_order_id', order.id).not('online_line_id', 'is', null),
  ]);
  const refBy = new Map(((refs ?? []) as { line_gid: string; variant_id: string | null; product_id: string | null }[]).map((r) => [r.line_gid, r]));
  const doneBy = new Map<string, number>();
  for (const e of (exchanged ?? []) as { online_line_id: string; quantity: number }[]) {
    doneBy.set(e.online_line_id, (doneBy.get(e.online_line_id) ?? 0) + Number(e.quantity));
  }
  // El plazo sin PIN de encargada (pos_exchange_days) lo aplica la RPC; el TPV lo avisa antes.
  return {
    order: {
      id: order.id,
      order_number: order.order_number,
      customer_name: order.customer_name,
      created_at: data.order.createdAt,
      blocked,
    },
    lines: lines.map((l) => {
      const done = doneBy.get(l.line_gid) ?? 0;
      const available = Math.max(l.refundable_quantity - done, 0);
      const ref = refBy.get(l.line_gid);
      return {
        line_gid: l.line_gid,
        product_name: l.product_name,
        quantity: l.quantity,
        exchanged: done,
        available,
        unit_paid: l.paid_quantity > 0 ? Math.round((l.paid_total / l.paid_quantity) * 100) / 100 : 0,
        // 0075: para calcular en el TPV lo mismo que la RPC (la diferencia que se cobra).
        paid_total: l.paid_total,
        paid_quantity: l.paid_quantity,
        variant_id: ref?.variant_id ?? null,
        product_id: ref?.product_id ?? null,
        blocked_reason: l.blocked_reason
          ?? (!ref?.variant_id ? 'Esta talla no está emparejada con PYMOVA' : null)
          ?? (available <= 0 ? 'Ya se cambió en la tienda' : null),
      };
    }),
  };
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  try {
    const body = (await req.json().catch(() => ({}))) ?? {};
    const authHeader = req.headers.get('Authorization') ?? '';
    if (!authHeader.startsWith('Bearer ')) return json({ error: 'No autorizado' }, 401);
    const userClient = createClient(SUPABASE_URL, ANON_KEY, { global: { headers: { Authorization: authHeader } } });
    const { data: userData, error: userError } = await userClient.auth.getUser();
    if (userError || !userData.user) return json({ error: 'No autorizado' }, 401);

    const businessId = String(body.business_id ?? '');
    if (!isUuid(businessId)) return json({ error: 'Falta el negocio activo' }, 400);
    const { data: isMember } = await userClient.rpc('is_member_of_business', { _business_id: businessId });
    if (!isMember) return json({ error: 'Sin acceso a este negocio' }, 403);

    const admin = serviceClient();
    const connection = await storeConnection<{ business_id: string }>(admin, businessId, getShopDomain(), 'business_id');
    if (!connection) return json({ error: 'Este negocio no tiene la tienda de Shopify conectada' }, 400);

    const orderId = body.order_id;
    if (!isUuid(orderId)) return json({ error: 'Falta el pedido' }, 400);
    const action = String(body.action ?? 'read');

    if (action === 'read') return json(await refresh(admin, businessId, orderId));

    if (action === 'save') {
      const lines = Array.isArray(body.lines) ? body.lines : [];
      if (lines.length === 0 || lines.length > 50) return json({ error: 'Elige qué pares se cambian' }, 400);
      const clean: { line_gid: string; quantity: number; new_variant_id: string; discount: number }[] = lines.map((l: Record<string, unknown>) => ({
        line_gid: String(l.line_gid ?? ''),
        quantity: Number(l.quantity),
        new_variant_id: String(l.new_variant_id ?? ''),
        discount: Number(l.discount ?? 0),
      }));
      if (clean.some((l) => !l.line_gid.startsWith('gid://shopify/LineItem/') || !Number.isInteger(l.quantity) || l.quantity <= 0 || !isUuid(l.new_variant_id) || !Number.isFinite(l.discount) || l.discount < 0)) {
        return json({ error: 'Datos del cambio no válidos' }, 400);
      }
      const money = (v: unknown) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
      const payments = Array.isArray(body.payments)
        ? body.payments.slice(0, 5).map((p: Record<string, unknown>) => ({ method: String(p.method ?? ''), amount: Number(p.amount) }))
        : null;
      // Foto nueva justo antes de guardar: si en la web se ha devuelto algo, la RPC lo rechaza.
      await refresh(admin, businessId, orderId);
      const { data, error } = await userClient.rpc('create_web_exchange', {
        _business_id: businessId,
        _order_id: orderId,
        _lines: clean,
        _expected_difference: money(body.expected_difference),
        _voucher_code: typeof body.voucher_code === 'string' && body.voucher_code.trim() ? body.voucher_code.trim().slice(0, 64) : null,
        _voucher_amount: money(body.voucher_amount),
        _payments: payments?.length ? payments : null,
        _cash_received: money(body.cash_received),
        _seller_session_id: isUuid(body.seller_session_id) ? body.seller_session_id : null,
        _authorization_id: isUuid(body.authorization_id) ? body.authorization_id : null,
        _late_authorization_id: isUuid(body.late_authorization_id) ? body.late_authorization_id : null,
        _price_authorization_id: isUuid(body.price_authorization_id) ? body.price_authorization_id : null,
        _reason: typeof body.reason === 'string' ? body.reason.slice(0, 500) : null,
      });
      if (error) return json({ error: error.message, code: error.code }, error.code === '42501' ? 403 : 400);
      return json({ ok: true, result: (data ?? [])[0] ?? null });
    }

    return json({ error: 'Acción no válida' }, 400);
  } catch (error) {
    const status = error instanceof Fail ? error.status : error instanceof ShopifyError ? error.status : 500;
    return json({ error: error instanceof Error ? error.message : 'Error inesperado' }, status);
  }
});
