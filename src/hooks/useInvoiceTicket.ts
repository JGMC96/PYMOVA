// Facturas desde un ticket del TPV (0068): permiso «Facturar tickets», números de factura de
// las ventas del historial, emitir la factura y leerla para imprimirla. Todo lo comprueba el
// servidor; aquí solo se muestra u oculta.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { supabase } from '@/integrations/supabase/client';
import { useBusiness } from '@/contexts/BusinessContext';
import { parseInvoiceDocument, type InvoiceDocument } from '@/lib/invoiceDoc';
import { normalizeTaxId, type FiscalData } from '@/lib/nif';

export interface SaleInvoiceRef {
  invoice_id: string;
  invoice_number: string;
}

/** Facturas de canje de estas ventas, por id de venta. */
export function useSaleInvoices(saleIds: string[]) {
  const { activeBusinessId } = useBusiness();
  const key = [...saleIds].sort().join(',');
  return useQuery({
    queryKey: ['sale-invoices', activeBusinessId, key],
    enabled: !!activeBusinessId && saleIds.length > 0,
    staleTime: 30_000,
    queryFn: async () => {
      const { data, error } = await supabase.rpc('get_sale_invoices', {
        _business_id: activeBusinessId!,
        _sale_ids: saleIds,
      });
      if (error) throw new Error(error.message);
      return new Map((data ?? []).map((r) => [r.sale_id, { invoice_id: r.invoice_id, invoice_number: r.invoice_number }]));
    },
  });
}

/** Emite la factura de un ticket. `client`: datos fiscales nuevos o corregidos. */
export async function createInvoiceFromSale(args: {
  businessId: string;
  saleId: string;
  clientId?: string | null;
  client?: FiscalData & { email?: string | null; phone?: string | null };
  notes?: string | null;
  sellerSessionId?: string | null;
}): Promise<SaleInvoiceRef> {
  const c = args.client;
  const client = c
    ? {
        client_type: c.client_type,
        name: c.name.trim() || c.legal_name.trim(),
        legal_name: c.client_type === 'empresa' ? c.legal_name.trim() : null,
        tax_id: normalizeTaxId(c.tax_id),
        address: c.address.trim(),
        postal_code: c.postal_code.trim(),
        city: c.city.trim(),
        province: c.province.trim() || null,
        email: c.email?.trim() || null,
        phone: c.phone?.trim() || null,
      }
    : null;
  const { data, error } = await supabase.rpc('create_invoice_from_sale', {
    _business_id: args.businessId,
    _sale_id: args.saleId,
    _client_id: args.clientId ?? undefined,
    _client: client ?? undefined,
    _notes: args.notes?.trim() || undefined,
    _seller_session_id: args.sellerSessionId ?? undefined,
  });
  if (error) throw error;
  const row = data?.[0];
  if (!row) throw new Error('No se ha podido emitir la factura');
  return row;
}

/** La factura lista para imprimir (los administradores, cualquiera; el personal, las de ticket). */
export async function fetchInvoiceDocument(
  businessId: string,
  invoiceId: string,
  sellerSessionId?: string | null,
): Promise<InvoiceDocument> {
  const { data, error } = await supabase.rpc('get_invoice_document', {
    _business_id: businessId,
    _invoice_id: invoiceId,
    _seller_session_id: sellerSessionId ?? undefined,
  });
  if (error) throw error;
  return parseInvoiceDocument(data);
}

/** Para el propietario: qué personas tienen «Facturar tickets» y cómo cambiarlo. */
export function useInvoiceTicketAccess(enabled: boolean) {
  const { activeBusinessId, user } = useBusiness();
  const queryClient = useQueryClient();
  const queryKey = ['invoice-ticket-access', user?.id, activeBusinessId];

  const query = useQuery({
    queryKey,
    enabled: enabled && !!activeBusinessId,
    queryFn: async () => {
      const { data, error } = await supabase.rpc('get_invoice_ticket_access', { _business_id: activeBusinessId! });
      if (error) throw new Error(error.message);
      return (data ?? []).map((r) => r.employee_id);
    },
  });

  const mutation = useMutation({
    mutationFn: async ({ employeeId, allowed }: { employeeId: string; allowed: boolean }) => {
      const { error } = await supabase.rpc('set_invoice_ticket_access', {
        _business_id: activeBusinessId!,
        _employee_id: employeeId,
        _allowed: allowed,
      });
      if (error) throw new Error(error.message);
    },
    onSuccess: () => toast.success('«Facturar tickets» guardado'),
    onError: (error: Error) => toast.error(error.message),
    onSettled: () => queryClient.invalidateQueries({ queryKey }),
  });

  return {
    /** Personas con el permiso; undefined mientras carga o si no se ha podido leer. */
    allowed: query.data,
    isSaving: mutation.isPending,
    setAccess: (employeeId: string, allowed: boolean) => mutation.mutateAsync({ employeeId, allowed }),
  };
}
