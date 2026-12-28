import { useCallback, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { supabase } from '@/integrations/supabase/client';
import { useBusiness } from '@/contexts/BusinessContext';
import type { CorrectionRow, PaymentChange } from '@/lib/corregirTicket';
import { pushShopifyPosOrders } from '@/lib/shopifyStockPush';

export interface SaleCorrectionChanges {
  payment?: PaymentChange;
  seller?: { employee_id: string | null };
  client?: { client_id: string | null };
  notes?: { text: string };
}

/**
 * «Corregir ticket» (0071): forma de pago, vendedor, cliente y notas, con motivo y el PIN de un
 * encargado. RPC y tabla nuevas: `as never` hasta que se regenere types.ts.
 */
export function useSaleCorrections() {
  const { activeBusinessId } = useBusiness();
  const queryClient = useQueryClient();
  const [isSaving, setIsSaving] = useState(false);

  /** Guarda la corrección. Devuelve cuántos cambios se registraron, o el mensaje de error. */
  const correctSale = useCallback(
    async (params: {
      saleId: string;
      changes: SaleCorrectionChanges;
      reason: string;
      sellerSessionId?: string | null;
      authorizationId?: string | null;
    }): Promise<{ count: number } | { error: string }> => {
      if (!activeBusinessId) return { error: 'No hay negocio activo' };
      setIsSaving(true);
      const { data, error } = await supabase.rpc('correct_sale' as never, {
        _business_id: activeBusinessId,
        _sale_id: params.saleId,
        _changes: params.changes,
        _reason: params.reason,
        _seller_session_id: params.sellerSessionId ?? null,
        _authorization_id: params.authorizationId ?? null,
      } as never);
      setIsSaving(false);
      if (error) return { error: error.message || 'No se pudo corregir el ticket' };
      const count = Number(data ?? 0);
      if (count > 0) {
        void queryClient.invalidateQueries({ queryKey: ['sale-corrections'] });
        // El aviso del pago corregido en el pedido de Shopify (si ya existe) va con los pedidos de tienda.
        if (params.changes.payment) void pushShopifyPosOrders(activeBusinessId);
      }
      return { count };
    },
    [activeBusinessId, queryClient],
  );

  const fetchCorrections = useCallback(
    async (saleId: string): Promise<CorrectionRow[]> => {
      if (!activeBusinessId) return [];
      const { data, error } = await supabase.rpc('get_sale_corrections' as never, {
        _business_id: activeBusinessId,
        _sale_id: saleId,
      } as never);
      if (error) {
        toast.error('No se pudo leer el historial de correcciones');
        return [];
      }
      return (data ?? []) as unknown as CorrectionRow[];
    },
    [activeBusinessId],
  );

  return { correctSale, fetchCorrections, isSaving };
}

/** Ventas corregidas entre las visibles, con la fecha de su última corrección. */
export function useCorrectedSales(saleIds: string[]) {
  const { activeBusinessId } = useBusiness();
  const key = [...saleIds].sort().join(',');
  return useQuery({
    queryKey: ['sale-corrections', 'by-sale', activeBusinessId, key],
    enabled: !!activeBusinessId && saleIds.length > 0,
    staleTime: 30_000,
    queryFn: async () => {
      const { data, error } = await supabase
        .from('sale_corrections' as never)
        .select('sale_id, created_at')
        .in('sale_id', saleIds);
      if (error) throw new Error(error.message);
      const last = new Map<string, string>();
      for (const r of (data ?? []) as unknown as { sale_id: string; created_at: string }[]) {
        if (!last.has(r.sale_id) || r.created_at > (last.get(r.sale_id) ?? '')) last.set(r.sale_id, r.created_at);
      }
      return last;
    },
  });
}

/** Correcciones hechas en una caja (para el cierre). */
export function useRegisterCorrectionsCount(sessionId: string | null | undefined) {
  const { activeBusinessId } = useBusiness();
  return useQuery({
    queryKey: ['sale-corrections', 'by-session', activeBusinessId, sessionId],
    enabled: !!activeBusinessId && !!sessionId,
    staleTime: 15_000,
    queryFn: async () => {
      const { count, error } = await supabase
        .from('sale_corrections' as never)
        .select('id', { count: 'exact', head: true })
        .eq('register_session_id', sessionId as string);
      if (error) throw new Error(error.message);
      return count ?? 0;
    },
  });
}
