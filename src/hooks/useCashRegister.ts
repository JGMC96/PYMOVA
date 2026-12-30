import { useState, useEffect, useCallback, useRef } from 'react';
import { supabase } from '@/integrations/supabase/client';
import { useBusiness } from '@/contexts/BusinessContext';
import { toast } from 'sonner';

export interface RegisterSession {
  id: string;
  business_id: string;
  status: 'open' | 'closed';
  opened_by: string | null;
  /** Dependiente que abrió (0033). */
  opened_by_employee_id?: string | null;
  opened_at: string;
  opening_amount: number;
  closed_by: string | null;
  /** Dependiente que cerró y quien lo autorizó, si hizo falta (0030). */
  closed_by_employee_id?: string | null;
  close_authorized_by_employee_id?: string | null;
  closed_at: string | null;
  counted_amount: number | null;
  expected_amount: number | null;
  difference: number | null;
  notes: string | null;
}

export interface RegisterSummaryRow {
  payment_method: string;
  sales_count: number;
  /** null con la caja abierta si nadie conectado puede cerrarla (arqueo a ciegas, 0030). */
  total_amount: number | null;
  refunds_count: number;
  refunds_amount: number | null;
}

/** Turno por vendedor (get_register_seller_summary, 0033). Importes null = a ciegas. */
export interface RegisterSellerRow {
  employee_id: string | null;
  name: string;
  sales_count: number;
  sales_total: number | null;
  cash_total: number | null;
  refunds_count: number;
  refunds_total: number | null;
  net_total: number | null;
}

/** Resumen por forma de pago de una caja (también de una ya cerrada, para reimprimir su cierre). */
export async function fetchRegisterSummary(sessionId: string): Promise<RegisterSummaryRow[]> {
  // Parámetro nuevo de la 0030: `as never` hasta que se regenere types.ts.
  const { data, error } = await supabase.rpc('get_register_summary', {
    _session_id: sessionId,
    _seller_session_ids: [],
  } as never);
  if (error) throw error;
  return (data ?? []) as RegisterSummaryRow[];
}

/**
 * Caja del negocio. `sellerSessionIds`: personas conectadas al TPV; si alguna puede cerrar
 * caja, el resumen trae importes (si no, arqueo a ciegas).
 */
export function useCashRegister(sellerSessionIds: string[] = []) {
  const { activeBusiness } = useBusiness();
  const sessionsKey = sellerSessionIds.join(',');
  const [openSession, setOpenSession] = useState<RegisterSession | null>(null);
  const [history, setHistory] = useState<RegisterSession[]>([]);
  const [summary, setSummary] = useState<RegisterSummaryRow[]>([]);
  const [bySeller, setBySeller] = useState<RegisterSellerRow[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [isWorking, setIsWorking] = useState(false);
  // Negocio ya cargado una vez. Las recargas siguientes (al abrir o cerrar la caja, al pulsar
  // «Actualizar») no vuelven a poner isLoading: la pantalla de Caja, mientras carga, se cambia
  // entera por un indicador, y eso cerraba la ventana del cierre antes de su resumen final.
  const loadedFor = useRef<string | null>(null);

  /** Recarga las cajas; devuelve la abierta (o null), para quien necesite saberlo ya. */
  const fetchSessions = useCallback(async (): Promise<RegisterSession | null> => {
    if (!activeBusiness?.id) return null;
    if (loadedFor.current !== activeBusiness.id) setIsLoading(true);

    const { data, error } = await supabase
      .from('cash_register_sessions')
      .select('*')
      .eq('business_id', activeBusiness.id)
      .order('opened_at', { ascending: false })
      .limit(30);

    if (error) {
      console.error('Error fetching register sessions:', error);
      toast.error('Error al cargar las cajas');
      setIsLoading(false);
      return null;
    }

    const sessions = (data ?? []) as RegisterSession[];
    const current = sessions.find((s) => s.status === 'open') ?? null;
    setOpenSession(current);
    setHistory(sessions.filter((s) => s.status === 'closed'));

    if (current) {
      // Parámetro nuevo de la 0030: `as never` hasta que se regenere types.ts.
      const { data: sum } = await supabase.rpc('get_register_summary', {
        _session_id: current.id,
        _seller_session_ids: sessionsKey ? sessionsKey.split(',') : [],
      } as never);
      setSummary((sum ?? []) as RegisterSummaryRow[]);
      // RPC nueva de la 0033: `as never` hasta que se regenere types.ts.
      const { data: perSeller } = await supabase.rpc('get_register_seller_summary' as never, {
        _session_id: current.id,
        _seller_session_ids: sessionsKey ? sessionsKey.split(',') : [],
      } as never);
      setBySeller(((perSeller ?? []) as RegisterSellerRow[]).map((r) => ({
        ...r,
        sales_count: Number(r.sales_count),
        refunds_count: Number(r.refunds_count),
      })));
    } else {
      setSummary([]);
      setBySeller([]);
    }

    loadedFor.current = activeBusiness.id;
    setIsLoading(false);
    return current;
  }, [activeBusiness?.id, sessionsKey]);

  useEffect(() => {
    fetchSessions();
  }, [fetchSessions]);

  const openRegister = async (
    openingAmount: number,
    opts: {
      sellerSessionId?: string | null;
      /** Desde el TPV: si otro equipo la abrió entre medias, vale igual (no es un error). */
      okIfAlreadyOpen?: boolean;
    } = {},
  ): Promise<boolean> => {
    if (!activeBusiness?.id) return false;
    setIsWorking(true);
    // Parámetro nuevo de la 0033: `as never` hasta que se regenere types.ts.
    const { error } = await supabase.rpc('open_register_session', {
      _business_id: activeBusiness.id,
      _opening_amount: openingAmount,
      _seller_session_id: opts.sellerSessionId ?? null,
    } as never);
    setIsWorking(false);

    if (error) {
      if (opts.okIfAlreadyOpen && /ya hay una caja abierta/i.test(error.message ?? '')) {
        toast.info('La caja ya estaba abierta en otro equipo');
        await fetchSessions();
        return true;
      }
      console.error('Error opening register:', error);
      toast.error(error.message || 'No se pudo abrir la caja');
      return false;
    }
    toast.success('Caja abierta');
    fetchSessions();
    return true;
  };

  const closeRegister = async (
    countedAmount: number,
    notes?: string,
    opts: { sellerSessionId?: string | null; authorizationId?: string | null } = {},
  ): Promise<boolean> => {
    if (!openSession) return false;
    setIsWorking(true);
    const { error } = await supabase.rpc('close_register_session', {
      _session_id: openSession.id,
      _counted_amount: countedAmount,
      _notes: notes || null,
      _seller_session_id: opts.sellerSessionId ?? null,
      _authorization_id: opts.authorizationId ?? null,
    } as never);
    setIsWorking(false);

    if (error) {
      if (/ya está cerrada/i.test(error.message ?? '')) {
        // Se cerró en otro equipo o en otra pestaña: se recarga y la ventana lo dice.
        toast.info('Esta caja ya estaba cerrada');
        await fetchSessions();
        return false;
      }
      console.error('Error closing register:', error);
      toast.error(error.message || 'No se pudo cerrar la caja');
      return false;
    }
    toast.success('Caja cerrada y arqueo guardado');
    fetchSessions();
    return true;
  };

  // Arqueo a ciegas: el servidor no da importes a quien no puede cerrar caja.
  const isBlind = !!openSession && summary.some((s) => s.total_amount === null);
  // Fondo + ventas en efectivo − devoluciones en efectivo. El arqueo (register_expected_cash, 0059)
  // también cuenta los movimientos de caja: los suma CashRegisterPanel con useCashMovements.
  const cashRow = summary.find((s) => s.payment_method === 'cash');
  const cashRefunds = Number(cashRow?.refunds_amount ?? 0);
  const expectedCash =
    Math.round(
      (Number(openSession?.opening_amount ?? 0) + Number(cashRow?.total_amount ?? 0) - cashRefunds) * 100,
    ) / 100;

  return {
    openSession,
    history,
    summary,
    bySeller,
    expectedCash,
    cashRefunds,
    isBlind,
    isLoading,
    isWorking,
    openRegister,
    closeRegister,
    refresh: fetchSessions,
  };
}
