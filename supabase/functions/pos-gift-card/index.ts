// Tarjetas regalo de Shopify en el TPV (0067): buscar por el código, descontar al cobrar y
// devolver saldo (venta que no llegó a guardarse, o devolución a la tarjeta).
//
// · Verifica el JWT con auth.getUser() y la pertenencia con is_member_of_business usando el
//   cliente del usuario; solo después usa el service role, siempre filtrando por business_id.
// · Una sola tienda por despliegue (SHOPIFY_STORE_DOMAIN).
// · Cada movimiento lleva una clave (idempotency_key) y una nota con ella en Shopify: si se corta
//   la conexión, al repetir se busca el movimiento por la nota y nunca se descuenta dos veces.
// · El código completo de la tarjeta no se guarda, no se devuelve y no sale en los logs.
import { createClient, type SupabaseClient } from 'npm:@supabase/supabase-js@2';
import { corsHeaders } from 'npm:@supabase/supabase-js@2/cors';
import { getShopDomain, serviceClient, shopifyGraphql, ShopifyError } from '../_shared/shopify-client.ts';
import { storeConnection } from '../_shared/shopify-connection.ts';
import {
  debitNote,
  findTransactionByNote,
  GIFT_CARD_BY_ID,
  GIFT_CARD_CREDIT,
  GIFT_CARD_DEBIT,
  GIFT_CARD_SEARCH,
  giftCardProblem,
  type GiftCardNode,
  type GiftCardTransactionNode,
  isGiftCardGid,
  isUuid,
  LOOKUP_LIMITS,
  lookupBlocked,
  moneyInput,
  normalizeGiftCardCode,
  pickGiftCard,
  returnNote,
  round2,
  userErrorMessage,
  validAmount,
  voidNote,
} from '../_shared/gift-card-core.ts';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const ANON_KEY = Deno.env.get('SUPABASE_ANON_KEY')!;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });

const NO_RESPONSE = 'Shopify no ha respondido. Vuelve a intentarlo: no se descontará dos veces.';
/** Tiempo durante el que vale haber buscado una tarjeta por su código para descontar de ella. */
const LOOKUP_PROOF_MINUTES = 30;

/** Error con estado HTTP y mensaje para la dependienta. */
class Fail extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

interface ChargeRow {
  id: string;
  kind: 'debit' | 'credit';
  status: 'pending' | 'done' | 'failed' | 'refunded';
  shopify_gift_card_id: string;
  last_characters: string | null;
  amount: number;
  currency: string | null;
  balance_after: number | null;
  sale_id: string | null;
  return_id: string | null;
  debit_id: string | null;
  error: string | null;
  created_by: string | null;
  created_at: string;
}

const CHARGE_COLUMNS =
  'id, kind, status, shopify_gift_card_id, last_characters, amount, currency, balance_after, sale_id, return_id, debit_id, error, created_by, created_at';

const today = () => new Date().toISOString().slice(0, 10);

async function cardById(id: string): Promise<GiftCardNode & { transactions: { nodes: GiftCardTransactionNode[] } }> {
  const data = await shopifyGraphql<{ giftCard: (GiftCardNode & { transactions: { nodes: GiftCardTransactionNode[] } }) | null }>(
    GIFT_CARD_BY_ID, { id }, { requiredScopes: ['read_gift_cards', 'read_gift_card_transactions'] },
  );
  if (!data.giftCard) throw new Fail(404, 'No se encuentra la tarjeta regalo en Shopify');
  return data.giftCard;
}

/** Busca la tarjeta por el código, con límite de búsquedas fallidas por cuenta y por negocio. */
async function lookup(admin: SupabaseClient, businessId: string, userId: string, rawCode: unknown) {
  const since = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
  const [{ count: userFails }, { count: businessFails }] = await Promise.all([
    admin.from('gift_card_lookups').select('id', { count: 'exact', head: true })
      .eq('user_id', userId).eq('found', false).gte('created_at', since(LOOKUP_LIMITS.userWindowMinutes)),
    admin.from('gift_card_lookups').select('id', { count: 'exact', head: true })
      .eq('business_id', businessId).eq('found', false).gte('created_at', since(LOOKUP_LIMITS.businessWindowMinutes)),
  ]);
  const blocked = lookupBlocked({ user: userFails ?? 0, business: businessFails ?? 0 });
  if (blocked) throw new Fail(429, blocked);

  const record = (found: boolean, cardId: string | null = null) =>
    admin.from('gift_card_lookups').insert({ business_id: businessId, user_id: userId, found, gift_card_id: cardId });

  const code = normalizeGiftCardCode(rawCode);
  if (!code) {
    await record(false);
    throw new Fail(400, 'El código no parece de una tarjeta regalo: revísalo');
  }
  let picked: GiftCardNode | 'ambiguous' | null;
  try {
    const data = await shopifyGraphql<{ giftCards: { nodes: GiftCardNode[] } }>(
      GIFT_CARD_SEARCH, { q: code }, { requiredScopes: ['read_gift_cards'] },
    );
    picked = pickGiftCard(data.giftCards.nodes, code);
  } catch (error) {
    if (error instanceof ShopifyError) throw new Fail(503, 'No se puede consultar la tarjeta ahora: Shopify no responde');
    throw error;
  }
  if (picked === 'ambiguous') {
    await record(true);
    throw new Fail(409, 'Ese código coincide con más de una tarjeta regalo: revísalo en Shopify');
  }
  await record(!!picked, picked ? picked.id : null);
  if (!picked) throw new Fail(404, 'No hay ninguna tarjeta regalo con ese código');
  return {
    id: picked.id,
    last_characters: picked.lastCharacters,
    balance: round2(Number(picked.balance.amount)),
    currency: picked.balance.currencyCode,
    expires_on: picked.expiresOn,
    enabled: picked.enabled,
    problem: giftCardProblem(picked, today()),
  };
}

const chargeResult = (c: ChargeRow) => ({
  charge_id: c.id,
  status: c.status,
  amount: Number(c.amount),
  last_characters: c.last_characters,
  balance_after: c.balance_after === null ? null : Number(c.balance_after),
});

async function getCharge(admin: SupabaseClient, businessId: string, key: string): Promise<ChargeRow | null> {
  const { data, error } = await admin.from('gift_card_charges').select(CHARGE_COLUMNS)
    .eq('business_id', businessId).eq('idempotency_key', key).maybeSingle();
  if (error) throw error;
  return (data ?? null) as ChargeRow | null;
}

/**
 * Hace en Shopify el movimiento apuntado como `pending` (descontar o devolver), una sola vez:
 * si ya existe un movimiento con su nota, lo da por hecho; si no, lo hace.
 */
async function settle(
  admin: SupabaseClient,
  row: ChargeRow,
  note: string,
): Promise<ChargeRow> {
  const update = async (patch: Partial<ChargeRow> & { shopify_transaction_id?: string | null }) => {
    const { data, error } = await admin.from('gift_card_charges')
      .update({ ...patch, updated_at: new Date().toISOString() })
      .eq('id', row.id).select(CHARGE_COLUMNS).single();
    if (error) throw error;
    return data as ChargeRow;
  };
  let card;
  try {
    card = await cardById(row.shopify_gift_card_id);
  } catch (error) {
    if (error instanceof Fail) throw error;
    throw new Fail(503, NO_RESPONSE);
  }
  const done = findTransactionByNote(card.transactions.nodes, note);
  if (done) {
    return await update({ status: 'done', shopify_transaction_id: done.id, balance_after: round2(Number(card.balance.amount)), error: null });
  }
  if (row.kind === 'debit') {
    const problem = giftCardProblem(card, today());
    if (problem) return await update({ status: 'failed', error: problem });
    if (Number(row.amount) > Number(card.balance.amount)) {
      return await update({ status: 'failed', error: `La tarjeta regalo solo tiene ${Number(card.balance.amount).toFixed(2)} € de saldo` });
    }
  }
  const currency = row.currency ?? card.balance.currencyCode;
  try {
    if (row.kind === 'debit') {
      const res = await shopifyGraphql<{
        giftCardDebit: {
          giftCardDebitTransaction: { id: string; giftCard: { balance: { amount: string } } } | null;
          userErrors: { message: string; code: string | null }[];
        };
      }>(GIFT_CARD_DEBIT, { id: row.shopify_gift_card_id, input: { debitAmount: moneyInput(Number(row.amount), currency), note } },
        { requiredScopes: ['write_gift_card_transactions'] });
      const out = res.giftCardDebit;
      if (out.userErrors.length || !out.giftCardDebitTransaction) {
        return await update({ status: 'failed', error: userErrorMessage(out.userErrors) });
      }
      return await update({
        status: 'done',
        shopify_transaction_id: out.giftCardDebitTransaction.id,
        balance_after: round2(Number(out.giftCardDebitTransaction.giftCard.balance.amount)),
        error: null,
      });
    }
    const res = await shopifyGraphql<{
      giftCardCredit: {
        giftCardCreditTransaction: { id: string; giftCard: { balance: { amount: string } } } | null;
        userErrors: { message: string; code: string | null }[];
      };
    }>(GIFT_CARD_CREDIT, { id: row.shopify_gift_card_id, input: { creditAmount: moneyInput(Number(row.amount), currency), note } },
      { requiredScopes: ['write_gift_card_transactions'] });
    const out = res.giftCardCredit;
    if (out.userErrors.length || !out.giftCardCreditTransaction) {
      return await update({ status: 'failed', error: userErrorMessage(out.userErrors) });
    }
    return await update({
      status: 'done',
      shopify_transaction_id: out.giftCardCreditTransaction.id,
      balance_after: round2(Number(out.giftCardCreditTransaction.giftCard.balance.amount)),
      error: null,
    });
  } catch (error) {
    // Sin respuesta: queda `pending`; al repetir, se busca por la nota antes de volver a hacerlo.
    await admin.from('gift_card_charges').update({ error: NO_RESPONSE, updated_at: new Date().toISOString() }).eq('id', row.id);
    throw new Fail(503, NO_RESPONSE);
  }
}

/** Apunta un movimiento nuevo (o recupera el de esa clave) y lo hace en Shopify. */
async function chargeOnce(
  admin: SupabaseClient,
  businessId: string,
  key: string,
  fields: Omit<ChargeRow, 'id' | 'status' | 'balance_after' | 'error' | 'created_at'>,
  note: string,
): Promise<ChargeRow> {
  let row = await getCharge(admin, businessId, key);
  if (!row) {
    const { error } = await admin.from('gift_card_charges').insert({ business_id: businessId, idempotency_key: key, status: 'pending', ...fields });
    // Si dos peticiones con la misma clave llegan a la vez, una inserta y la otra la lee.
    if (error && error.code !== '23505') throw error;
    row = await getCharge(admin, businessId, key);
    if (!row) throw new Error('No se pudo apuntar el movimiento de la tarjeta regalo');
  }
  if (row.status === 'done' || row.status === 'refunded') return row;
  if (row.status === 'failed') {
    // Un descuento que falló no se repite (el TPV usa otra clave); una devolución sí se reintenta.
    if (row.kind === 'debit') throw new Fail(422, row.error ?? 'Shopify no aceptó el movimiento');
    const { data, error } = await admin.from('gift_card_charges')
      .update({ status: 'pending', updated_at: new Date().toISOString() })
      .eq('id', row.id).select(CHARGE_COLUMNS).single();
    if (error) throw error;
    row = data as ChargeRow;
  }
  const settled = await settle(admin, row, note);
  if (settled.status === 'failed') throw new Fail(422, settled.error ?? 'Shopify no aceptó el movimiento');
  return settled;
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
    const userId = userData.user.id;

    const businessId = String(body.business_id ?? '');
    if (!isUuid(businessId)) return json({ error: 'Falta el negocio activo' }, 400);
    const { data: isMember } = await userClient.rpc('is_member_of_business', { _business_id: businessId });
    if (!isMember) return json({ error: 'Sin acceso a este negocio' }, 403);

    const admin = serviceClient();
    const connection = await storeConnection<{ business_id: string }>(admin, businessId, getShopDomain(), 'business_id');
    if (!connection) return json({ error: 'Este negocio no tiene la tienda de Shopify conectada' }, 400);

    const action = String(body.action ?? '');

    if (action === 'lookup') {
      return json(await lookup(admin, businessId, userId, body.code));
    }

    if (action === 'debit') {
      const cardId = body.gift_card_id;
      const amount = validAmount(body.amount);
      const key = body.key;
      if (!isGiftCardGid(cardId) || amount === null || !isUuid(key)) return json({ error: 'Datos del cobro no válidos' }, 400);
      // Solo de una tarjeta que esta cuenta haya encontrado con su código hace poco: el id de una
      // tarjeta no es secreto (los números son correlativos), el código sí.
      const { count: seen } = await admin.from('gift_card_lookups').select('id', { count: 'exact', head: true })
        .eq('business_id', businessId).eq('user_id', userId).eq('gift_card_id', cardId)
        .gte('created_at', new Date(Date.now() - LOOKUP_PROOF_MINUTES * 60_000).toISOString());
      if (!seen) return json({ error: 'Vuelve a buscar la tarjeta regalo con su código antes de cobrar' }, 403);
      const card = await cardById(cardId).catch((error) => {
        if (error instanceof Fail) throw error;
        throw new Fail(503, NO_RESPONSE);
      });
      const row = await chargeOnce(admin, businessId, key, {
        kind: 'debit',
        shopify_gift_card_id: cardId,
        last_characters: card.lastCharacters,
        amount,
        currency: card.balance.currencyCode,
        sale_id: null,
        return_id: null,
        debit_id: null,
        created_by: userId,
      }, debitNote(key));
      if (Number(row.amount) !== amount || row.shopify_gift_card_id !== cardId) {
        return json({ error: 'Esa clave de cobro ya se usó con otra tarjeta o importe' }, 409);
      }
      return json(chargeResult(row));
    }

    if (action === 'void_debit') {
      // Devolver un cobro que no llegó a una venta. Quien lo hizo, en la hora siguiente; si no, un administrador.
      const chargeId = body.charge_id;
      if (!isUuid(chargeId)) return json({ error: 'Falta el cobro' }, 400);
      const { data: debit } = await admin.from('gift_card_charges').select(CHARGE_COLUMNS)
        .eq('id', chargeId).eq('business_id', businessId).eq('kind', 'debit').maybeSingle();
      const d = debit as ChargeRow | null;
      if (!d) return json({ error: 'Cobro no encontrado' }, 404);
      if (d.sale_id) return json({ error: 'Ese cobro ya está en una venta: devuélvelo con una devolución' }, 409);
      if (d.status === 'refunded') return json(chargeResult(d));
      if (d.status !== 'done') return json({ error: 'Ese cobro no llegó a descontarse' }, 409);
      const recent = d.created_by === userId && Date.now() - new Date(d.created_at).getTime() < 3_600_000;
      if (!recent) {
        const { data: isAdmin } = await userClient.rpc('has_min_role', { _business_id: businessId, _min_role: 'admin' });
        if (!isAdmin) return json({ error: 'Solo un administrador puede devolver este cobro' }, 403);
      }
      const credit = await chargeOnce(admin, businessId, d.id, {
        kind: 'credit',
        shopify_gift_card_id: d.shopify_gift_card_id,
        last_characters: d.last_characters,
        amount: Number(d.amount),
        currency: d.currency,
        sale_id: null,
        return_id: null,
        debit_id: d.id,
        created_by: userId,
      }, voidNote(d.id));
      await admin.from('gift_card_charges').update({ status: 'refunded', updated_at: new Date().toISOString() }).eq('id', d.id);
      return json(chargeResult(credit));
    }

    if (action === 'credit_return') {
      // Devolver a la misma tarjeta lo de una devolución con reembolso «Tarjeta regalo».
      const returnId = body.return_id;
      if (!isUuid(returnId)) return json({ error: 'Falta la devolución' }, 400);
      const { data: ret } = await admin.from('sale_returns').select('id, sale_id, return_number, total, refund_method')
        .eq('id', returnId).eq('business_id', businessId).maybeSingle();
      const r = ret as { id: string; sale_id: string | null; return_number: string; total: number; refund_method: string | null } | null;
      if (!r) return json({ error: 'Devolución no encontrada' }, 404);
      if (r.refund_method !== 'gift_card' || !r.sale_id) return json({ error: 'Esta devolución no es a una tarjeta regalo' }, 409);
      const amount = validAmount(Number(r.total));
      if (amount === null) return json({ error: 'La devolución no tiene importe' }, 409);
      const { data: pay } = await admin.from('sale_payments')
        .select('gift_card_charges!sale_payments_gift_card_charge_id_fkey(shopify_gift_card_id, last_characters, currency)')
        .eq('sale_id', r.sale_id).eq('method', 'gift_card').limit(1).maybeSingle();
      const gc = (pay as { gift_card_charges: { shopify_gift_card_id: string; last_characters: string | null; currency: string | null } | null } | null)
        ?.gift_card_charges;
      if (!gc) return json({ error: 'No se encuentra la tarjeta regalo de la venta' }, 409);
      const credit = await chargeOnce(admin, businessId, r.id, {
        kind: 'credit',
        shopify_gift_card_id: gc.shopify_gift_card_id,
        last_characters: gc.last_characters,
        amount,
        currency: gc.currency,
        sale_id: null,
        return_id: r.id,
        debit_id: null,
        created_by: userId,
      }, returnNote(r.return_number, r.id));
      return json(chargeResult(credit));
    }

    return json({ error: `Acción desconocida: ${action}` }, 400);
  } catch (error) {
    if (error instanceof Fail) return json({ error: error.message }, error.status);
    const status = error instanceof ShopifyError ? error.status : 500;
    // Sin el cuerpo de la petición en el log: puede llevar el código de la tarjeta.
    console.error('pos-gift-card', error instanceof Error ? error.message : 'Error');
    return json({ error: error instanceof Error ? error.message : 'Error inesperado' }, status);
  }
});
