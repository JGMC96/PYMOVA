import { useEffect, useMemo, useState } from 'react';
import { format } from 'date-fns';
import { es } from 'date-fns/locale';
import { ArrowLeftRight, Banknote, CreditCard, History, Loader2, Lock, PencilLine, Printer, RotateCcw, SplitSquareHorizontal } from 'lucide-react';
import { toast } from 'sonner';
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { supabase } from '@/integrations/supabase/client';
import { useSellerSession } from '@/contexts/SellerSessionContext';
import { useRoleAccess } from '@/hooks/useRoleAccess';
import { useSaleCorrections, type SaleCorrectionChanges } from '@/hooks/useSaleCorrections';
import type { PosClient } from '@/hooks/usePosClients';
import { isSellerSessionError } from '@/lib/sellerSession';
import {
  buildPaymentChange, CORRECTION_REASONS, describeCorrection, initialPayment, paymentBlocker, paymentChanged,
  shopifyNoteLabel, type CorrectablePayment, type CorrectionRow,
} from '@/lib/corregirTicket';
import { PosClientPicker } from './PosClientPicker';

const NONE = '__none__';
const eur = (n: number) => `${n.toLocaleString('es-ES', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} €`;
const parseAmount = (s: string) => (s.trim() === '' ? null : Number(s.replace(',', '.')));

/** Lo que el Historial ya tiene de la venta (columnas de `sales`). */
export interface SaleToCorrect {
  id: string;
  sale_number: string;
  total: number | string;
  tip?: number | string | null;
  payment_method: string | null;
  cash_received?: number | string | null;
  voucher_amount?: number | string | null;
  voucher_id?: string | null;
  exchange_return_id?: string | null;
  register_session_id?: string | null;
  seller_employee_id?: string | null;
  client_id?: string | null;
  client_name?: string | null;
  notes?: string | null;
}

interface CorrectSaleDialogProps {
  sale: SaleToCorrect | null;
  /** Tiene factura de canje (0068). */
  invoiced: boolean;
  onClose: () => void;
  /** Se guardó al menos un cambio. */
  onCorrected?: () => void;
  onReprint?: (saleId: string) => void;
  /** El error es de importe, artículo o talla: abre la devolución o el cambio. */
  onReturn?: () => void;
  onExchange?: () => void;
}

/**
 * Corregir ticket (0071): forma de pago, vendedor, cliente y notas. El importe, los artículos y
 * las tallas no se corrigen aquí. Cada corrección lleva motivo y el PIN de un encargado, y queda
 * registrada. La regla de verdad está en la RPC correct_sale; aquí solo se avisa antes.
 */
export function CorrectSaleDialog({ sale, invoiced, onClose, onCorrected, onReprint, onReturn, onExchange }: CorrectSaleDialogProps) {
  const open = !!sale;
  const { employees, requiresSeller, chooseSeller, dropSession, can, authorize } = useSellerSession();
  const { isAdmin } = useRoleAccess('admin');
  const { correctSale, fetchCorrections, isSaving } = useSaleCorrections();

  const [loading, setLoading] = useState(false);
  const [payments, setPayments] = useState<{ method: string; amount: number }[]>([]);
  const [registerOpen, setRegisterOpen] = useState<boolean | null>(null);
  const [hasReturns, setHasReturns] = useState(false);
  const [history, setHistory] = useState<CorrectionRow[]>([]);

  const [method, setMethod] = useState<CorrectablePayment>('cash');
  const [cashPart, setCashPart] = useState('');
  const [cashReceived, setCashReceived] = useState('');
  const [sellerId, setSellerId] = useState(NONE);
  const [client, setClient] = useState<PosClient | null>(null);
  const [notes, setNotes] = useState('');
  const [reason, setReason] = useState('');
  const [done, setDone] = useState(false);

  const due = sale ? Math.round((Number(sale.total) + Number(sale.tip ?? 0)) * 100) / 100 : 0;

  useEffect(() => {
    if (!sale) return;
    let cancelled = false;
    setDone(false);
    setReason('');
    setSellerId(sale.seller_employee_id ?? NONE);
    setClient(sale.client_id ? { id: sale.client_id, name: sale.client_name ?? 'Cliente', email: null, phone: null, receipt_email_consent: false } : null);
    setNotes(sale.notes ?? '');
    // Lo entregado de partida es lo guardado: sin tocarlo, no cuenta como cambio.
    setCashReceived(sale.cash_received != null ? String(Number(sale.cash_received)) : '');
    setPayments([]);
    setRegisterOpen(null);
    setHasReturns(false);
    setHistory([]);
    setLoading(true);
    void (async () => {
      const [pays, register, rets, corrections] = await Promise.all([
        supabase.from('sale_payments' as never).select('method, amount').eq('sale_id', sale.id),
        sale.register_session_id
          ? supabase.from('cash_register_sessions').select('status').eq('id', sale.register_session_id).maybeSingle()
          : Promise.resolve({ data: null }),
        supabase.from('sale_returns').select('id', { count: 'exact', head: true }).eq('sale_id', sale.id),
        fetchCorrections(sale.id),
      ]);
      if (cancelled) return;
      const ps = ((pays.data ?? []) as unknown as { method: string; amount: number | string }[]).map((p) => ({ method: p.method, amount: Number(p.amount) }));
      setPayments(ps);
      setRegisterOpen(((register as { data: { status?: string } | null }).data?.status ?? null) === 'open');
      setHasReturns((rets.count ?? 0) > 0);
      setHistory(corrections);
      const start = initialPayment(sale.payment_method, ps, due);
      setMethod(start.method);
      setCashPart(start.method === 'mixed' ? String(start.cashPart) : '');
      setLoading(false);
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sale?.id]);

  const blocker = sale
    ? paymentBlocker({
      paymentMethod: sale.payment_method,
      exchangeReturnId: sale.exchange_return_id ?? null,
      voucherAmount: Number(sale.voucher_amount ?? 0),
      voucherId: sale.voucher_id ?? null,
      payments,
      hasReturns,
      invoiced,
      registerOpen: sale.register_session_id ? registerOpen : false,
    })
    : null;

  const built = buildPaymentChange(method, due, parseAmount(cashPart) ?? 0, parseAmount(cashReceived));
  const savedCashReceived = sale?.cash_received != null ? Number(sale.cash_received) : null;
  const payChanged = !blocker && !loading && !!built.change && paymentChanged(payments, savedCashReceived, built.change);
  const cashAmount = built.change?.parts.find((p) => p.method === 'cash')?.amount ?? 0;

  const changes = useMemo<SaleCorrectionChanges>(() => {
    if (!sale) return {};
    const c: SaleCorrectionChanges = {};
    if (payChanged && built.change) c.payment = built.change;
    const seller = sellerId === NONE ? null : sellerId;
    if (seller !== (sale.seller_employee_id ?? null)) c.seller = { employee_id: seller };
    if (!invoiced && (client?.id ?? null) !== (sale.client_id ?? null)) c.client = { client_id: client?.id ?? null };
    if (notes.trim() !== (sale.notes ?? '').trim()) c.notes = { text: notes.trim() };
    return c;
  }, [sale, payChanged, built.change, sellerId, client, notes, invoiced]);

  const hasChanges = Object.keys(changes).length > 0;
  // Poner el cliente cuando no había ninguno no corrige nada: no pide PIN.
  const needsAuth = !!(changes.payment || changes.seller || changes.notes || (changes.client && sale?.client_id));
  const adminOnly = needsAuth && !requiresSeller && !isAdmin;
  const reasonOk = reason.trim().length >= 3;
  const paymentError = !blocker && !loading ? built.error : null;
  const canSave = hasChanges && reasonOk && !paymentError && !adminOnly && !isSaving && !loading;

  const save = async () => {
    if (!sale || !canSave) return;
    let sessionId: string | null = null;
    let authorizationId: string | null = null;
    if (needsAuth) {
      const pick = await chooseSeller('corregir el ticket');
      if (pick.cancelled) return;
      sessionId = pick.seller?.sessionId ?? null;
      if (!can(pick.seller, 'correct_sale')) {
        authorizationId = await authorize('correct_sale', 'corregir el ticket');
        if (!authorizationId) return;
      }
    }
    const result = await correctSale({ saleId: sale.id, changes, reason: reason.trim(), sellerSessionId: sessionId, authorizationId });
    if ('error' in result) {
      if (sessionId && isSellerSessionError(result.error)) dropSession(sessionId);
      toast.error(result.error);
      return;
    }
    if (result.count === 0) {
      toast.info('No había nada que cambiar');
      return;
    }
    toast.success(`Ticket ${sale.sale_number} corregido`);
    setDone(true);
    onCorrected?.();
  };

  const methodButton = (value: CorrectablePayment, label: string, Icon: typeof Banknote) => (
    <Button
      type="button"
      variant={method === value ? 'default' : 'outline'}
      size="sm"
      disabled={!!blocker || loading}
      onClick={() => {
        setMethod(value);
        if (value === 'mixed' && !cashPart) setCashPart('');
      }}
    >
      <Icon className="w-4 h-4 mr-2" />
      {label}
    </Button>
  );

  return (
    <Dialog open={open} onOpenChange={(v) => !v && onClose()}>
      <DialogContent className="max-w-xl max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <PencilLine className="w-5 h-5" />
            Corregir ticket {sale?.sale_number ?? ''}
          </DialogTitle>
          <DialogDescription>
            Forma de pago, vendedor, cliente y notas. Solo se guarda lo que cambia, con el motivo y el PIN de un encargado.
          </DialogDescription>
        </DialogHeader>

        {done ? (
          <div className="space-y-4">
            <p className="rounded-md bg-muted px-3 py-3 text-sm">
              Corrección guardada. El ticket reimpreso sale con los datos corregidos y la línea «Corregido el …».
            </p>
            <DialogFooter className="gap-2 sm:gap-2">
              <Button variant="outline" onClick={onClose}>Cerrar</Button>
              {sale && onReprint && (
                <Button onClick={() => onReprint(sale.id)} autoFocus>
                  <Printer className="w-4 h-4 mr-2" />
                  Reimprimir ticket
                </Button>
              )}
            </DialogFooter>
          </div>
        ) : (
          <div className="space-y-5">
            <div className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:border-amber-700 dark:bg-amber-950/40 dark:text-amber-100">
              <p>¿El error es de importe, artículo o talla? Eso no se corrige aquí.</p>
              <div className="mt-2 flex flex-wrap gap-2">
                {onReturn && (
                  <Button size="sm" variant="outline" onClick={onReturn} disabled={invoiced}>
                    <RotateCcw className="w-4 h-4 mr-2" />
                    Devolver
                  </Button>
                )}
                {onExchange && (
                  <Button size="sm" variant="outline" onClick={onExchange} disabled={invoiced}>
                    <ArrowLeftRight className="w-4 h-4 mr-2" />
                    Cambiar talla
                  </Button>
                )}
              </div>
            </div>

            <section className="space-y-2">
              <Label>Forma de pago · {eur(due)}</Label>
              {loading ? (
                <div className="flex items-center gap-2 text-sm text-muted-foreground">
                  <Loader2 className="w-4 h-4 animate-spin" /> Cargando…
                </div>
              ) : blocker ? (
                <p className="flex items-center gap-2 text-sm text-muted-foreground">
                  <Lock className="w-4 h-4 shrink-0" />
                  {blocker}
                </p>
              ) : (
                <>
                  <div className="flex flex-wrap gap-2">
                    {methodButton('cash', 'Efectivo', Banknote)}
                    {methodButton('card', 'Tarjeta', CreditCard)}
                    {methodButton('mixed', 'Mixto', SplitSquareHorizontal)}
                  </div>
                  {method === 'mixed' && (
                    <div className="grid grid-cols-2 gap-3">
                      <div className="space-y-1">
                        <Label htmlFor="correct-cash-part" className="text-xs">Efectivo</Label>
                        <Input id="correct-cash-part" inputMode="decimal" value={cashPart} onChange={(e) => setCashPart(e.target.value)} />
                      </div>
                      <div className="space-y-1">
                        <Label className="text-xs">Tarjeta</Label>
                        <Input value={built.change ? eur(built.change.parts.find((p) => p.method === 'card')?.amount ?? 0) : '—'} readOnly tabIndex={-1} />
                      </div>
                    </div>
                  )}
                  {cashAmount > 0 && (
                    <div className="space-y-1">
                      <Label htmlFor="correct-cash-received" className="text-xs">
                        Entregado en efectivo (opcional, para el cambio)
                      </Label>
                      <Input
                        id="correct-cash-received"
                        inputMode="decimal"
                        value={cashReceived}
                        onChange={(e) => setCashReceived(e.target.value)}
                      />
                    </div>
                  )}
                  {paymentError && <p className="text-sm text-destructive">{paymentError}</p>}
                </>
              )}
            </section>

            <section className="space-y-2">
              <Label>Vendedor</Label>
              <Select value={sellerId} onValueChange={setSellerId}>
                <SelectTrigger aria-label="Vendedor">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={NONE}>Sin vendedor</SelectItem>
                  {employees.map((e) => (
                    <SelectItem key={e.id} value={e.id}>
                      {e.name}
                      {!e.is_active ? ' (inactivo)' : ''}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </section>

            <section className="space-y-2">
              <Label>Cliente</Label>
              {invoiced ? (
                <p className="flex items-center gap-2 text-sm text-muted-foreground">
                  <Lock className="w-4 h-4 shrink-0" />
                  {sale?.client_name ?? 'Sin cliente'} · Está facturada: el cliente se corrige en la factura.
                </p>
              ) : (
                <PosClientPicker value={client} onChange={setClient} />
              )}
            </section>

            <section className="space-y-2">
              <Label htmlFor="correct-notes">Notas</Label>
              <Textarea id="correct-notes" value={notes} onChange={(e) => setNotes(e.target.value)} rows={2} maxLength={500} />
            </section>

            <section className="space-y-2">
              <Label htmlFor="correct-reason">Motivo</Label>
              <div className="flex flex-wrap gap-2">
                {CORRECTION_REASONS.map((r) => (
                  <Button key={r} type="button" size="sm" variant={reason === r ? 'secondary' : 'outline'} onClick={() => setReason(r)}>
                    {r}
                  </Button>
                ))}
              </div>
              <Textarea
                id="correct-reason"
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                rows={2}
                maxLength={300}
                placeholder="Qué pasó (obligatorio)"
              />
            </section>

            {adminOnly && (
              <p className="text-sm text-destructive">Solo un administrador puede corregir un ticket.</p>
            )}

            {history.length > 0 && (
              <section className="space-y-2">
                <Label className="flex items-center gap-2">
                  <History className="w-4 h-4" />
                  Correcciones de este ticket
                </Label>
                <ul className="space-y-2 text-sm">
                  {history.map((h) => (
                    <li key={h.id} className="rounded-md border px-3 py-2">
                      <div className="font-medium">{describeCorrection(h)}</div>
                      <div className="text-xs text-muted-foreground">
                        {format(new Date(h.created_at), "dd/MM/yyyy HH:mm", { locale: es })}
                        {h.authorized_by ? ` · autoriza ${h.authorized_by}` : ''}
                        {h.seller && h.seller !== h.authorized_by ? ` · atendía ${h.seller}` : ''}
                        {shopifyNoteLabel(h.shopify_note_status) ? ` · ${shopifyNoteLabel(h.shopify_note_status)}` : ''}
                      </div>
                      <div className="text-xs">Motivo: {h.reason}</div>
                    </li>
                  ))}
                </ul>
              </section>
            )}

            <DialogFooter className="gap-2 sm:gap-2">
              <Button variant="outline" onClick={onClose}>Cancelar</Button>
              <Button onClick={() => void save()} disabled={!canSave}>
                {isSaving && <Loader2 className="w-4 h-4 mr-2 animate-spin" />}
                Guardar corrección
              </Button>
            </DialogFooter>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
