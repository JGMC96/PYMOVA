import { useEffect, useState } from 'react';
import { RotateCcw, Loader2 } from 'lucide-react';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { useSaleReturns, type SaleDetailLine } from '@/hooks/useSaleReturns';
import { useSellerSession } from '@/contexts/SellerSessionContext';
import { useCashRegister } from '@/hooks/useCashRegister';
import { useStoreProfile } from '@/hooks/useStoreProfile';
import { REFUND_LABELS, refundMethods } from '@/lib/storeProfiles';
import { supabase } from '@/integrations/supabase/client';
import { largestPaymentMethod } from '@/lib/cobro';
import { useBusiness } from '@/contexts/BusinessContext';
import { creditGiftCardReturn } from '@/hooks/useGiftCards';
import { toast } from 'sonner';
import { round2 } from '@/lib/tax';

/** Lo cobrado en la línea por las unidades a devolver (con su descuento), igual que create_sale_return. */
const lineRefund = (line: SaleDetailLine, qty: number) => {
  if (qty <= 0 || Number(line.quantity) <= 0) return 0;
  const unit = Number(line.total) / Number(line.quantity);
  const already = Number(line.returned_quantity);
  return round2(round2((already + qty) * unit) - round2(already * unit));
};

interface ReturnDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  saleId: string | null;
  saleNumber?: string;
  onCompleted?: () => void;
  /** Devolución registrada: el padre abre su ticket de abono. */
  onReturned?: (returnId: string) => void;
}

export function ReturnDialog({ open, onOpenChange, saleId, saleNumber, onCompleted, onReturned }: ReturnDialogProps) {
  const { fetchSaleDetail, createReturn, isLoading, isSubmitting } = useSaleReturns();
  const { chooseSeller, dropSession, can, authorize } = useSellerSession();
  const { openSession } = useCashRegister();
  const [lines, setLines] = useState<SaleDetailLine[]>([]);
  const [quantities, setQuantities] = useState<Record<string, number>>({});
  const [reason, setReason] = useState('');
  const { profile } = useStoreProfile();
  const [refundMethod, setRefundMethod] = useState('cash');
  const [restock, setRestock] = useState(true);
  /** Pago mixto (0065) o tarjeta regalo (0067): lo que se pagó con cada forma, para proponer el reembolso. */
  const [mixedPays, setMixedPays] = useState<{ method: string; amount: number }[] | null>(null);
  const { activeBusiness } = useBusiness();
  // Con tarjeta regalo de Shopify, se puede devolver a la misma tarjeta.
  const paidWithGiftCard = !!mixedPays?.some((p) => p.method === 'gift_card');

  useEffect(() => {
    if (!open || !saleId) return;
    let cancelled = false;
    setReason('');
    setRefundMethod('cash');
    setRestock(true);
    setQuantities({});
    setMixedPays(null);
    fetchSaleDetail(saleId).then((l) => { if (!cancelled) setLines(l); });
    // Venta mixta o con tarjeta regalo: se propone devolver con la forma de pago que más pagó.
    void (async () => {
      const { data: sale } = await supabase.from('sales').select('payment_method').eq('id', saleId).maybeSingle();
      const method = (sale as { payment_method?: string } | null)?.payment_method;
      if (cancelled || (method !== 'mixed' && method !== 'gift_card')) return;
      const { data: pays } = await supabase.from('sale_payments' as never).select('method, amount').eq('sale_id', saleId);
      const list = ((pays ?? []) as unknown as { method: string; amount: number | string }[])
        .map((p) => ({ method: p.method, amount: Number(p.amount) }));
      if (cancelled) return;
      setMixedPays(list);
      const best = largestPaymentMethod(list);
      if (best) setRefundMethod(best);
    })();
    return () => {
      cancelled = true;
    };
  }, [open, saleId, fetchSaleDetail]);

  const remaining = (line: SaleDetailLine) => Number(line.quantity) - Number(line.returned_quantity);

  const totalRefund = round2(
    lines.reduce((sum, line) => sum + lineRefund(line, quantities[line.sale_item_id] || 0), 0),
  );
  const cashWithoutRegister = refundMethod === 'cash' && !openSession;

  const handleSubmit = async () => {
    if (!saleId) return;
    const items = lines
      .map((line) => ({ sale_item_id: line.sale_item_id, quantity: quantities[line.sale_item_id] || 0 }))
      .filter((i) => i.quantity > 0);

    // Igual que al vender: la devolución va a nombre de quien la hace.
    const pick = await chooseSeller('la devolución');
    if (pick.cancelled) return;
    // Sin permiso de devoluciones, la autoriza alguien que lo tenga.
    let authorizationId: string | null = null;
    if (!can(pick.seller, 'return')) {
      authorizationId = await authorize('return', 'la devolución');
      if (!authorizationId) return;
    }
    const result = await createReturn({
      saleId, items, reason, refundMethod, restock,
      sellerSessionId: pick.seller?.sessionId ?? null,
      authorizationId,
    });
    if (!result && pick.seller) dropSession(pick.seller.sessionId);
    if (result && refundMethod === 'gift_card' && activeBusiness?.id) {
      // El saldo vuelve a la misma tarjeta en Shopify. Si falla, queda pendiente para reintentar.
      try {
        await creditGiftCardReturn(activeBusiness.id, result.id);
        toast.success('Devuelto a la tarjeta regalo');
      } catch (err) {
        toast.error(`${err instanceof Error ? err.message : 'No se pudo devolver a la tarjeta regalo'}. Queda pendiente: un encargado puede reintentarlo en el Historial.`);
      }
    }
    if (result) {
      onOpenChange(false);
      onCompleted?.();
      onReturned?.(result.id);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <RotateCcw className="w-5 h-5" />
            Devolución {saleNumber ? `· ${saleNumber}` : ''}
          </DialogTitle>
          <DialogDescription>
            Indica las unidades a devolver. Si repones inventario, el stock se sumará de nuevo automáticamente.
          </DialogDescription>
        </DialogHeader>

        {isLoading ? (
          <div className="flex justify-center py-10">
            <Loader2 className="w-6 h-6 animate-spin text-muted-foreground" />
          </div>
        ) : (
          <div className="space-y-4">
            <div className="space-y-2 max-h-64 overflow-y-auto pr-1">
              {lines.map((line) => {
                const max = remaining(line);
                return (
                  <div
                    key={line.sale_item_id}
                    className="flex items-center justify-between gap-4 rounded-lg border p-3"
                  >
                    <div className="min-w-0">
                      <p className="font-medium truncate">{line.product_name}</p>
                      <p className="text-xs text-muted-foreground">
                        {Number(line.quantity)} vendidas · {Number(line.returned_quantity)} devueltas ·{' '}
                        {Number(line.unit_price).toFixed(2)} €/ud
                      </p>
                    </div>
                    <Input
                      type="number"
                      min={0}
                      max={max}
                      step={1}
                      disabled={max <= 0}
                      className="w-24"
                      value={quantities[line.sale_item_id] ?? ''}
                      placeholder="0"
                      onChange={(e) => {
                        const value = Math.max(0, Math.min(max, Number(e.target.value) || 0));
                        setQuantities((prev) => ({ ...prev, [line.sale_item_id]: value }));
                      }}
                    />
                  </div>
                );
              })}
              {lines.length === 0 && (
                <p className="text-sm text-muted-foreground text-center py-6">
                  Esta venta no tiene líneas.
                </p>
              )}
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-2">
                <Label htmlFor="refund-method">Reembolso</Label>
                <Select value={refundMethod} onValueChange={setRefundMethod}>
                  <SelectTrigger id="refund-method">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {[...refundMethods(profile), ...(paidWithGiftCard ? ['gift_card'] : [])].map((m) => (
                      <SelectItem key={m} value={m}>{REFUND_LABELS[m] ?? m}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                {mixedPays && mixedPays.length > 0 && (
                  <p className="text-xs text-muted-foreground">
                    Pago mixto: {mixedPays.map((p) => `${REFUND_LABELS[p.method] ?? p.method} ${p.amount.toFixed(2)} €`).join(' · ')}
                  </p>
                )}
              </div>
              <div className="flex items-end">
                <label className="flex items-center gap-2 text-sm">
                  <Checkbox checked={restock} onCheckedChange={(v) => setRestock(v === true)} />
                  Reponer al inventario
                </label>
              </div>
            </div>

            <div className="space-y-2">
              <Label htmlFor="return-reason">Motivo (opcional)</Label>
              <Textarea
                id="return-reason"
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                placeholder="Talla incorrecta, producto defectuoso..."
                rows={2}
              />
            </div>

            <div className="flex items-center justify-between rounded-lg bg-muted px-4 py-3">
              <span className="text-sm text-muted-foreground">Total a reembolsar</span>
              <span className="text-lg font-semibold">{totalRefund.toFixed(2)} €</span>
            </div>
            {cashWithoutRegister && (
              <p className="text-sm text-destructive">
                Abre la caja para devolver en efectivo, o elige otro método de reembolso.
              </p>
            )}
          </div>
        )}

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Cancelar
          </Button>
          <Button onClick={handleSubmit} disabled={isSubmitting || totalRefund <= 0 || cashWithoutRegister}>
            {isSubmitting && <Loader2 className="w-4 h-4 mr-2 animate-spin" />}
            Registrar devolución
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
