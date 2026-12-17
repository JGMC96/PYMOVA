// «Facturar» un ticket del TPV (0068): pide los datos fiscales de quien la pide, emite la
// factura completa que sustituye al ticket y la imprime. La venta ya está cobrada: no se
// crea ningún cobro ni se toca el stock. Lo comprueba todo create_invoice_from_sale.
import { useEffect, useState } from 'react';
import { FileText, Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { supabase } from '@/integrations/supabase/client';
import { useBusiness } from '@/contexts/BusinessContext';
import { useSellerSession } from '@/contexts/SellerSessionContext';
import { useRoleAccess } from '@/hooks/useRoleAccess';
import { createInvoiceFromSale, fetchInvoiceDocument, type SaleInvoiceRef } from '@/hooks/useInvoiceTicket';
import { FiscalDataFields } from './FiscalDataFields';
import { printInvoice } from '@/lib/invoiceDoc';
import { isSellerSessionError } from '@/lib/sellerSession';
import { EMPTY_FISCAL_DATA, missingFiscalData, type FiscalData } from '@/lib/nif';

export interface SaleToInvoice {
  id: string;
  number: string;
  clientId: string | null;
  /** Lo que queda por facturar (venta menos devoluciones). */
  amount: number;
}

interface Props {
  sale: SaleToInvoice | null;
  onClose: () => void;
  onIssued: (saleId: string, invoice: SaleInvoiceRef) => void;
}

const eur = (n: number) => n.toLocaleString('es-ES', { style: 'currency', currency: 'EUR' });

export function InvoiceFromSaleDialog({ sale, onClose, onIssued }: Props) {
  const { activeBusinessId } = useBusiness();
  const { isAdmin } = useRoleAccess('admin');
  const sellerSession = useSellerSession();
  const [fiscal, setFiscal] = useState<FiscalData>(EMPTY_FISCAL_DATA);
  const [email, setEmail] = useState('');
  const [clientId, setClientId] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Si la venta tiene cliente, se parte de su ficha.
  useEffect(() => {
    setFiscal(EMPTY_FISCAL_DATA);
    setEmail('');
    setError(null);
    setClientId(sale?.clientId ?? null);
    if (!sale?.clientId) return;
    let cancelled = false;
    setLoading(true);
    void supabase
      .from('clients')
      .select('name, email, client_type, tax_id, legal_name, address, postal_code, city, province')
      .eq('id', sale.clientId)
      .maybeSingle()
      .then(({ data }) => {
        if (cancelled) return;
        setLoading(false);
        if (!data) return;
        setEmail(data.email ?? '');
        setFiscal({
          client_type: data.client_type === 'empresa' ? 'empresa' : 'particular',
          name: data.name ?? '',
          legal_name: data.legal_name ?? '',
          tax_id: data.tax_id ?? '',
          address: data.address ?? '',
          postal_code: data.postal_code ?? '',
          city: data.city ?? '',
          province: data.province ?? '',
        });
      });
    return () => {
      cancelled = true;
    };
  }, [sale]);

  const faltan = missingFiscalData(fiscal);

  const submit = async () => {
    if (!sale || !activeBusinessId) return;
    if (faltan.length) {
      setError(`Falta: ${faltan.join(', ')}.`);
      return;
    }
    setError(null);
    // Los administradores facturan siempre; si no, quien esté en el TPV con «Facturar tickets».
    let sessionId: string | null = null;
    if (!isAdmin) {
      const pick = await sellerSession.chooseSeller('facturar el ticket');
      if (pick.cancelled) return;
      sessionId = pick.seller?.sessionId ?? null;
    }
    setSaving(true);
    try {
      const invoice = await createInvoiceFromSale({
        businessId: activeBusinessId,
        saleId: sale.id,
        clientId,
        client: { ...fiscal, email },
        sellerSessionId: sessionId,
      });
      toast.success(`Factura ${invoice.invoice_number} emitida`);
      onIssued(sale.id, invoice);
      onClose();
      try {
        printInvoice(await fetchInvoiceDocument(activeBusinessId, invoice.invoice_id, sessionId));
      } catch (e) {
        toast.error(`La factura está hecha, pero no se ha podido imprimir: ${(e as Error).message}`);
      }
    } catch (e) {
      const message = (e as { message?: string }).message ?? 'No se ha podido emitir la factura';
      if (sessionId && isSellerSessionError(message)) sellerSession.dropSession(sessionId);
      setError(message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={sale !== null} onOpenChange={(o) => !o && !saving && onClose()}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-[560px]">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <FileText className="h-5 w-5" />
            Facturar el ticket {sale?.number}
          </DialogTitle>
          <DialogDescription>
            Factura completa por {sale ? eur(sale.amount) : ''} (lo devuelto no entra), ya pagada. Sustituye al ticket y
            no se puede cambiar después: revisa los datos con la persona.
          </DialogDescription>
        </DialogHeader>

        {loading ? (
          <div className="flex justify-center py-10">
            <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
          </div>
        ) : (
          <div className="space-y-4">
            <FiscalDataFields value={fiscal} onChange={setFiscal} showName disabled={saving} />
            <div className="space-y-1.5">
              <Label htmlFor="invoice-email">Correo (opcional)</Label>
              <Input
                id="invoice-email"
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="correo@ejemplo.com"
                disabled={saving}
              />
            </div>
            {clientId && (
              <p className="text-xs text-muted-foreground">
                Los datos se guardan también en la ficha del cliente de esta venta.
              </p>
            )}
            {error && <p className="text-sm text-destructive">{error}</p>}
          </div>
        )}

        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={saving}>
            Cancelar
          </Button>
          <Button onClick={() => void submit()} disabled={saving || loading}>
            {saving && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
            Emitir e imprimir
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
