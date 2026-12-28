import { useEffect, useState } from 'react';
import { Gift, Loader2, Printer, Receipt, X } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { supabase } from '@/integrations/supabase/client';
import { useTicketConfig } from '@/hooks/useTicketConfig';
import { correctedLabel, exchangeTicketDoc, saleTicketDoc, type StoredExchangeReturn, type StoredSaleRow } from '@/lib/saleTicket';
import { printGiftTicket, printTicket, type TicketDoc } from '@/lib/ticket';
import { TicketPreview } from './TicketPreview';
import { useSaleInvoices } from '@/hooks/useInvoiceTicket';

/** Reimprimir el ticket de una venta del historial. */
export function SaleReprintDialog({ saleId, onClose }: { saleId: string | null; onClose: () => void }) {
  const { business, prefs, taxRate } = useTicketConfig();
  const [doc, setDoc] = useState<TicketDoc | null>(null);
  // Si el ticket se canjeó por una factura (0068), se avisa: la factura es la que vale.
  const invoice = useSaleInvoices(saleId ? [saleId] : []).data?.get(saleId ?? '');

  useEffect(() => {
    setDoc(null);
    if (!saleId) return;
    let cancelled = false;
    void (async () => {
      const { data, error } = await supabase
        .from('sales')
        .select('sale_number, created_at, payment_method, total, tip, cash_received, change_given, notes, voucher_amount, seller_employee_id, exchange_return_id, clients(name), store_vouchers!sales_voucher_id_fkey(code), sale_items(product_name, quantity, unit_price, total, compare_at_price)')
        .eq('id', saleId)
        .maybeSingle();
      if (cancelled) return;
      if (error || !data) {
        toast.error('No se pudo cargar el ticket de la venta');
        onClose();
        return;
      }
      const row = data as unknown as StoredSaleRow & { seller_employee_id: string | null; exchange_return_id: string | null };
      // Pago mixto (0065), tarjeta regalo (0067) o cambio de talla (0070): sus formas de pago.
      if (row.payment_method === 'mixed' || row.payment_method === 'gift_card' || row.exchange_return_id) {
        const { data: pays } = await supabase
          .from('sale_payments' as never)
          .select('method, amount, gift_card_charges!sale_payments_gift_card_charge_id_fkey(last_characters, balance_after)')
          .eq('sale_id', saleId);
        type Pay = { method: string; amount: number; gift_card_charges: { last_characters: string | null; balance_after: number | null } | null };
        row.payments = ((pays ?? []) as unknown as Pay[]).map((p) => ({
          method: p.method,
          amount: p.amount,
          last: p.gift_card_charges?.last_characters ?? null,
          balanceLeft: p.gift_card_charges?.balance_after ?? null,
        }));
      }
      // Corregir ticket (0071): el reimpreso dice que se corrigió, para no confundirlo con el original.
      const { data: lastCorrection } = await supabase
        .from('sale_corrections' as never)
        .select('created_at')
        .eq('sale_id', saleId)
        .order('created_at', { ascending: false })
        .limit(1);
      const correctedAt = ((lastCorrection ?? []) as unknown as { created_at: string }[])[0]?.created_at ?? null;
      const withCorrection = (d: TicketDoc): TicketDoc =>
        correctedAt ? { ...d, duplicateLabel: d.duplicateLabel ?? correctedLabel(correctedAt) } : d;
      let cashier: string | null = null;
      if (row.seller_employee_id) {
        const { data: name } = await supabase.rpc('employee_display_name' as never, { _employee_id: row.seller_employee_id } as never);
        cashier = typeof name === 'string' ? name : null;
      }
      // Cambio de talla (0070): un solo «TICKET DE CAMBIO» con el par devuelto y la diferencia.
      if (row.exchange_return_id) {
        const { data: ret } = await supabase
          .from('sale_returns')
          .select('return_number, total, refund_method, sales(sale_number), online_orders(order_number), sale_return_items(product_name, quantity, unit_price, total), store_vouchers(code, initial_amount, expires_at)')
          .eq('id', row.exchange_return_id)
          .maybeSingle();
        if (!cancelled && ret) {
          setDoc(withCorrection(exchangeTicketDoc(row, ret as unknown as StoredExchangeReturn, taxRate, cashier)));
          return;
        }
      }
      if (!cancelled) setDoc(withCorrection(saleTicketDoc(row, taxRate, cashier)));
    })();
    return () => {
      cancelled = true;
    };
  }, [saleId, taxRate, onClose]);

  return (
    <Dialog open={!!saleId} onOpenChange={(v) => !v && onClose()}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Receipt className="w-5 h-5" />
            Ticket {doc?.number ?? ''}
          </DialogTitle>
        </DialogHeader>

        {doc ? (
          <TicketPreview business={business} doc={doc} prefs={prefs} className="max-h-[60vh]" />
        ) : (
          <div className="flex justify-center py-10">
            <Loader2 className="w-6 h-6 animate-spin text-muted-foreground" />
          </div>
        )}

        {invoice && (
          <p className="rounded-md bg-muted px-3 py-2 text-sm">
            Este ticket se canjeó por la factura <b>{invoice.invoice_number}</b>. La factura se reimprime desde el
            historial de ventas.
          </p>
        )}

        <DialogFooter className="gap-2 sm:gap-2">
          <Button variant="outline" onClick={onClose}>
            <X className="w-4 h-4 mr-2" />
            Cerrar
          </Button>
          <Button variant="outline" onClick={() => doc && printGiftTicket(business, doc, prefs)} disabled={!doc}>
            <Gift className="w-4 h-4 mr-2" />
            Ticket regalo
          </Button>
          <Button onClick={() => doc && printTicket(business, doc, prefs)} disabled={!doc} autoFocus>
            <Printer className="w-4 h-4 mr-2" />
            Imprimir ticket
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
