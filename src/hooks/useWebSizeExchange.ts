// Cambiar un pedido web desde el TPV (0073; 0075 «Cambiar artículo»): buscar el pedido, leerlo en
// Shopify en ese momento (shopify-web-order «read») y hacer el cambio («save», que llama a
// create_web_exchange con la cuenta de la dependienta). El pedido web no se reembolsa; si el
// artículo nuevo cuesta más, la diferencia se cobra en caja.
import { useCallback, useState } from 'react';
import { toast } from 'sonner';
import { supabase } from '@/integrations/supabase/client';
import { useBusiness } from '@/contexts/BusinessContext';
import { webOrderNumberCandidates, type WebOrderSnapshot } from '@/lib/cambioTallaWeb';
import { pushShopifyPosOrders, pushShopifyStock, pushStockagileMoves } from '@/lib/shopifyStockPush';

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

export interface FoundWebOrder {
  id: string;
  order_number: string;
  customer_name: string | null;
  created_at: string;
  status: string | null;
}

/** Busca un pedido web de Shopify por su número (con o sin «#», en cualquier mayúscula). */
export async function findWebOrder(businessId: string, query: string): Promise<FoundWebOrder | null> {
  const candidates = webOrderNumberCandidates(query);
  if (candidates.length === 0) return null;
  const { data, error } = await supabase
    .from('online_orders')
    .select('id, order_number, customer_name, created_at, status')
    .eq('business_id', businessId)
    .eq('source', 'shopify')
    .in('order_number', candidates)
    .limit(1);
  if (error) {
    console.error('Error buscando el pedido web:', error);
    return null;
  }
  return ((data ?? [])[0] as FoundWebOrder | undefined) ?? null;
}

export function useWebSizeExchange() {
  const { activeBusiness } = useBusiness();
  const [isReading, setIsReading] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);

  const readOrder = useCallback(async (orderId: string): Promise<WebOrderSnapshot | null> => {
    const bizId = activeBusiness?.id;
    if (!bizId) return null;
    setIsReading(true);
    const { data, error } = await supabase.functions.invoke('shopify-web-order', {
      body: { business_id: bizId, action: 'read', order_id: orderId },
    });
    setIsReading(false);
    if (error) {
      toast.error(await functionError(error, 'No se pudo leer el pedido en Shopify'));
      return null;
    }
    return data as WebOrderSnapshot;
  }, [activeBusiness?.id]);

  const createExchange = useCallback(async (params: {
    orderId: string;
    lines: { line_gid: string; quantity: number; new_variant_id: string; discount?: number }[];
    expectedDifference?: number | null;
    voucherCode?: string | null;
    voucherAmount?: number | null;
    payments?: { method: string; amount: number }[] | null;
    cashReceived?: number | null;
    sellerSessionId?: string | null;
    authorizationId?: string | null;
    lateAuthorizationId?: string | null;
    priceAuthorizationId?: string | null;
  }): Promise<{ saleId: string; saleNumber: string; returnNumber: string } | null> => {
    const bizId = activeBusiness?.id;
    if (!bizId) {
      toast.error('No hay negocio activo');
      return null;
    }
    setIsSubmitting(true);
    const { data, error } = await supabase.functions.invoke('shopify-web-order', {
      body: {
        business_id: bizId,
        action: 'save',
        order_id: params.orderId,
        lines: params.lines,
        expected_difference: params.expectedDifference ?? null,
        voucher_code: params.voucherCode ?? null,
        voucher_amount: params.voucherAmount ?? null,
        payments: params.payments?.length ? params.payments : null,
        cash_received: params.cashReceived ?? null,
        seller_session_id: params.sellerSessionId ?? null,
        authorization_id: params.authorizationId ?? null,
        late_authorization_id: params.lateAuthorizationId ?? null,
        price_authorization_id: params.priceAuthorizationId ?? null,
      },
    });
    setIsSubmitting(false);
    if (error) {
      toast.error(await functionError(error, 'No se pudo hacer el cambio'));
      return null;
    }
    const row = (data as { result?: { sale_id: string; sale_number: string; return_number: string } | null })?.result;
    if (!row?.sale_id) return null;
    // Primero el stock de los dos artículos; después el pedido nuevo y la nota del pedido web.
    void pushShopifyStock(bizId).then(() => pushShopifyPosOrders(bizId));
    void pushStockagileMoves(bizId);
    toast.success(`Cambio hecho: ${row.sale_number}`);
    return { saleId: row.sale_id, saleNumber: row.sale_number, returnNumber: row.return_number };
  }, [activeBusiness?.id]);

  return { readOrder, createExchange, isReading, isSubmitting };
}
