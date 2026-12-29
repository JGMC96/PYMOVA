import { useCallback, useState } from 'react';
import { toast } from 'sonner';
import { supabase } from '@/integrations/supabase/client';
import { useBusiness } from '@/contexts/BusinessContext';
import { pushShopifyPosOrders, pushShopifyPosRefunds, pushShopifyStock, pushStockagileMoves } from '@/lib/shopifyStockPush';

export interface SizeExchangeLine {
  sale_item_id: string;
  quantity: number;
  new_variant_id: string;
  keep_price?: boolean;
  /** 0075: descuento a mano de la línea, en euros (solo con otro artículo). */
  discount?: number;
}

export interface SizeExchangeResult {
  returnId: string;
  returnNumber: string;
  saleId: string;
  saleNumber: string;
  difference: number;
}

/**
 * Cambio en un paso (0070; 0075 «Cambiar artículo»): devolución del par viejo y venta del nuevo, en
 * una transacción, con la diferencia cobrada (vale, efectivo, tarjeta) o devuelta.
 */
export function useSizeExchange() {
  const { activeBusiness } = useBusiness();
  const [isSubmitting, setIsSubmitting] = useState(false);

  const createExchange = useCallback(
    async (params: {
      saleId: string;
      lines: SizeExchangeLine[];
      restock: boolean;
      /** Cómo se devuelve la diferencia, si el artículo nuevo cuesta menos. */
      differenceMethod: string | null;
      expectedDifference: number;
      /** Cobro de la diferencia, si cuesta más (0075). */
      voucherCode?: string | null;
      voucherAmount?: number | null;
      payments?: { method: string; amount: number }[] | null;
      cashReceived?: number | null;
      sellerSessionId?: string | null;
      authorizationId?: string | null;
      lateAuthorizationId?: string | null;
      priceAuthorizationId?: string | null;
      reason?: string | null;
    }): Promise<SizeExchangeResult | null> => {
      const bizId = activeBusiness?.id;
      if (!bizId) {
        toast.error('No hay negocio activo');
        return null;
      }
      const lines = params.lines.filter((l) => l.quantity > 0);
      if (lines.length === 0) {
        toast.error('Elige al menos un par para cambiar');
        return null;
      }
      setIsSubmitting(true);
      // RPC nueva de la 0075: `as never` hasta que se regenere types.ts.
      const { data, error } = await supabase.rpc('create_exchange' as never, {
        _business_id: bizId,
        _sale_id: params.saleId,
        _lines: lines.map((l) => ({
          sale_item_id: l.sale_item_id, quantity: l.quantity, new_variant_id: l.new_variant_id, discount: l.discount ?? 0,
        })),
        _restock: params.restock,
        _difference_method: params.differenceMethod,
        _expected_difference: params.expectedDifference,
        _voucher_code: params.voucherCode ?? null,
        _voucher_amount: params.voucherAmount ?? null,
        _payments: params.payments?.length ? params.payments : null,
        _cash_received: params.cashReceived ?? null,
        _seller_session_id: params.sellerSessionId ?? null,
        _authorization_id: params.authorizationId ?? null,
        _late_authorization_id: params.lateAuthorizationId ?? null,
        _price_authorization_id: params.priceAuthorizationId ?? null,
        _reason: params.reason || null,
      } as never);
      setIsSubmitting(false);
      if (error) {
        console.error('Error en el cambio:', error);
        toast.error(error.message || 'No se pudo hacer el cambio');
        return null;
      }
      const rows = data as unknown;
      const row = (Array.isArray(rows) ? rows[0] : rows) as {
        return_id: string; return_number: string; sale_id: string; sale_number: string; difference: number | string;
      } | null;
      if (!row?.sale_id) return null;

      // Primero el stock de las dos tallas; después el pedido nuevo y el reembolso del original.
      // Si algo falla, queda en cola y la tarea programada lo reintenta.
      void pushShopifyStock(bizId).then(() => Promise.all([pushShopifyPosOrders(bizId), pushShopifyPosRefunds(bizId)]));
      if (params.restock) void pushStockagileMoves(bizId);
      toast.success(`Cambio hecho: ${row.sale_number}`);
      return {
        returnId: row.return_id,
        returnNumber: row.return_number,
        saleId: row.sale_id,
        saleNumber: row.sale_number,
        difference: Number(row.difference),
      };
    },
    [activeBusiness?.id],
  );

  return { createExchange, isSubmitting };
}
