// Llamadas a la edge function pos-gift-card (0067): buscar una tarjeta regalo de Shopify por su
// código, descontar al cobrar y devolver saldo. El código solo viaja en la búsqueda.
import { supabase } from '@/integrations/supabase/client';
import type { FoundGiftCard } from '@/lib/giftCards';

/** Mensaje de error de la edge function (el cuerpo trae `{ error }`). */
async function functionError(error: unknown, fallback: string): Promise<string> {
  const ctx = (error as { context?: Response } | null)?.context;
  if (ctx && typeof ctx.json === 'function') {
    try {
      const body = await ctx.clone().json();
      if (typeof body?.error === 'string') return body.error;
    } catch {
      // sin cuerpo JSON
    }
  }
  return fallback;
}

async function call<T>(businessId: string, body: Record<string, unknown>, fallback: string): Promise<T> {
  const { data, error } = await supabase.functions.invoke('pos-gift-card', { body: { business_id: businessId, ...body } });
  if (error) throw new Error(await functionError(error, fallback));
  return data as T;
}

export interface GiftCardCharge {
  charge_id: string;
  status: string;
  amount: number;
  last_characters: string | null;
  balance_after: number | null;
}

export const lookupGiftCard = (businessId: string, code: string) =>
  call<FoundGiftCard>(businessId, { action: 'lookup', code }, 'No se pudo consultar la tarjeta regalo');

export const debitGiftCard = (businessId: string, p: { cardId: string; amount: number; key: string }) =>
  call<GiftCardCharge>(businessId, { action: 'debit', gift_card_id: p.cardId, amount: p.amount, key: p.key },
    'No se pudo descontar de la tarjeta regalo');

export const voidGiftCardDebit = (businessId: string, chargeId: string) =>
  call<GiftCardCharge>(businessId, { action: 'void_debit', charge_id: chargeId }, 'No se pudo devolver el saldo a la tarjeta regalo');

export const creditGiftCardReturn = (businessId: string, returnId: string) =>
  call<GiftCardCharge>(businessId, { action: 'credit_return', return_id: returnId }, 'No se pudo devolver a la tarjeta regalo');

export interface GiftCardPending {
  kind: 'unsold_debit' | 'return_credit';
  id: string;
  last_characters: string | null;
  amount: number;
  created_at: string;
  reference: string | null;
  error: string | null;
}

/** Cobros sin venta y devoluciones aún sin devolver a la tarjeta (solo administradores). */
export async function fetchGiftCardPending(businessId: string): Promise<GiftCardPending[]> {
  // RPC nueva de la 0067: `as never` hasta que se regenere types.ts.
  const { data, error } = await supabase.rpc('get_gift_card_pending' as never, { _business_id: businessId } as never);
  if (error) throw error;
  return ((data ?? []) as GiftCardPending[]).map((p) => ({ ...p, amount: Number(p.amount) }));
}
