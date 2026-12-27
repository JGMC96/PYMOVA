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
}

export interface SizeExchangeResult {
  returnId: string;
  returnNumber: string;
  saleId: string;
  saleNumber: string;
  difference: number;
}

/** Cambio de talla en un paso (0070): devolución del par viejo y venta del nuevo, en una transacción. */
export function useSizeExchange() {
  const { activeBusiness } = useBusiness();
  const [isSubmitting, setIsSubmitting] = useState(false);

  const createExchange = useCallback(
    async (params: {
      saleId: string;
      lines: SizeExchangeLine[];
      restock: boolean;
      differenceMethod: string | null;
      expectedDifference: number;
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
      // RPC nueva de la 0070: `as never` hasta que se regenere types.ts.
      const { data, error } = await supabase.rpc('create_size_exchange' as never, {
        _business_id: bizId,
        _sale_id: params.saleId,
        _lines: lines,
        _restock: params.restock,
        _difference_method: params.differenceMethod,
        _expected_difference: params.expectedDifference,
        _cash_received: params.cashReceived ?? null,
        _seller_session_id: params.sellerSessionId ?? null,
        _authorization_id: params.authorizationId ?? null,
        _late_authorization_id: params.lateAuthorizationId ?? null,
        _price_authorization_id: params.priceAuthorizationId ?? null,
        _reason: params.reason || null,
      } as never);
      setIsSubmitting(false);
      if (error) {
        console.error('Error en el cambio de talla:', error);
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
