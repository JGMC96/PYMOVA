import { useCallback, useEffect, useMemo, useState } from 'react';
import { AlertTriangle, ArrowLeftRight, Clock, Loader2, Lock } from 'lucide-react';
import { toast } from 'sonner';
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Checkbox } from '@/components/ui/checkbox';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { supabase } from '@/integrations/supabase/client';
import { useBusiness } from '@/contexts/BusinessContext';
import { useSellerSession } from '@/contexts/SellerSessionContext';
import { useCashRegister } from '@/hooks/useCashRegister';
import { useSaleReturns, type SaleDetailLine } from '@/hooks/useSaleReturns';
import { useSizeExchange } from '@/hooks/useSizeExchange';
import type { ProductWithStock } from '@/hooks/useInventory';
import { VARIANT_COLUMNS } from '@/lib/catalogCosts';
import { suggestedOpening } from '@/lib/cierreCaja';
import { discountPct } from '@/lib/sellerSession';
import { REFUND_LABELS } from '@/lib/storeProfiles';
import {
  defaultDifferenceMethod, EXCHANGE_REFUND_METHODS, exchangeChargePlan, exchangeCredit, exchangeTotals,
  isLateExchange, sortSizes, type ExchangeCharge,
} from '@/lib/cambioTalla';
import { OpenRegisterDialog } from './OpenRegisterDialog';
import { ExchangeCatalogLoader, ExchangeItemPicker, type ExchangeChoice } from './ExchangeItemPicker';
import { ExchangeChargeFields } from './ExchangeChargeFields';

interface Size {
  id: string;
  product_id: string;
  name: string;
  price: number;
  stock_quantity: number;
  is_active: boolean;
}

const eur = (n: number) => `${n.toLocaleString('es-ES', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} €`;
const METHOD_LABEL: Record<string, string> = { cash: 'Efectivo', card: 'Tarjeta', store_credit: REFUND_LABELS.store_credit ?? 'Vale de tienda' };

interface ExchangeDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  saleId: string | null;
  saleNumber?: string;
  onCompleted?: () => void;
  /** Cambio hecho: el padre abre el «TICKET DE CAMBIO» de la venta nueva. */
  onExchanged?: (newSaleId: string) => void;
}

const NO_CHARGE: ExchangeCharge = { voucher: null, mode: 'cash', cashPart: null, cashReceived: null };

/**
 * Cambiar en un paso (0070; 0075 «Cambiar artículo»). Por cada par: otra talla del mismo modelo, al
 * precio pagado y sin diferencia (0072), u otro artículo con talla, al precio de hoy y con descuento
 * a mano si hace falta. La diferencia se cobra (vale, efectivo, tarjeta o mixto) o se devuelve en el
 * mismo paso. Siempre con la caja abierta.
 */
export function ExchangeDialog({ open, onOpenChange, saleId, saleNumber, onCompleted, onExchanged }: ExchangeDialogProps) {
  const { activeBusiness } = useBusiness();
  const { fetchSaleDetail, isLoading } = useSaleReturns();
  const { createExchange, isSubmitting } = useSizeExchange();
  const { chooseSeller, dropSession, can, authorize } = useSellerSession();
  const {
    openSession, history: registerHistory, isWorking: registerWorking, openRegister, refresh: refreshRegister,
  } = useCashRegister();

  const [lines, setLines] = useState<SaleDetailLine[]>([]);
  const [sizes, setSizes] = useState<Size[]>([]);
  const [qty, setQty] = useState<Record<string, number>>({});
  const [target, setTarget] = useState<Record<string, string>>({});
  /** 0075: por cada línea, otra talla del mismo modelo u otro artículo. */
  const [kind, setKind] = useState<Record<string, 'size' | 'other'>>({});
  const [pick, setPick] = useState<Record<string, ExchangeChoice>>({});
  const [disc, setDisc] = useState<Record<string, string>>({});
  const [catalog, setCatalog] = useState<ProductWithStock[] | null>(null);
  const onCatalog = useCallback((p: ProductWithStock[] | null) => setCatalog(p), []);
  const [restock, setRestock] = useState(true);
  const [method, setMethod] = useState<string>('cash');
  const [methodTouched, setMethodTouched] = useState(false);
  const [charge, setCharge] = useState<ExchangeCharge>(NO_CHARGE);
  const [chargeTouched, setChargeTouched] = useState(false);
  const [sale, setSale] = useState<{ payment_method: string | null; created_at: string } | null>(null);
  const [pays, setPays] = useState<{ method: string; amount: number }[] | null>(null);
  const [days, setDays] = useState(30);
  const [openAsk, setOpenAsk] = useState(false);

  useEffect(() => {
    if (!open || !saleId) return;
    let cancelled = false;
    setQty({});
    setTarget({});
    setKind({});
    setPick({});
    setDisc({});
    setCatalog(null);
    setRestock(true);
    setMethodTouched(false);
    setCharge(NO_CHARGE);
    setChargeTouched(false);
    setSizes([]);
    setSale(null);
    setPays(null);
    void (async () => {
      const detail = await fetchSaleDetail(saleId);
      if (cancelled) return;
      setLines(detail);
      const productIds = [...new Set(detail.filter((l) => l.variant_id && l.product_id).map((l) => l.product_id as string))];
      if (productIds.length && activeBusiness?.id) {
        const { data } = await supabase
          .from('product_variants')
          .select(VARIANT_COLUMNS)
          .eq('business_id', activeBusiness.id)
          .in('product_id', productIds);
        if (!cancelled) {
          setSizes(((data ?? []) as unknown as Size[]).map((v) => ({
            ...v, price: Number(v.price ?? 0), stock_quantity: Number(v.stock_quantity ?? 0),
          })));
        }
      }
    })();
    void (async () => {
      const { data: s } = await supabase.from('sales').select('payment_method, created_at').eq('id', saleId).maybeSingle();
      if (cancelled || !s) return;
      setSale(s as { payment_method: string | null; created_at: string });
      if (s.payment_method === 'mixed' || s.payment_method === 'gift_card') {
        const { data: p } = await supabase.from('sale_payments' as never).select('method, amount').eq('sale_id', saleId);
        if (!cancelled) {
          setPays(((p ?? []) as unknown as { method: string; amount: number | string }[]).map((x) => ({ method: x.method, amount: Number(x.amount) })));
        }
      }
    })();
    if (activeBusiness?.id) {
      void (async () => {
        const { data: st } = await supabase
          .from('business_settings')
          .select('pos_exchange_days' as never)
          .eq('business_id', activeBusiness.id)
          .maybeSingle();
        const d = Number((st as unknown as { pos_exchange_days?: number } | null)?.pos_exchange_days ?? 30);
        if (!cancelled) setDays(d > 0 ? d : 30);
      })();
    }
    return () => {
      cancelled = true;
    };
  }, [open, saleId, fetchSaleDetail, activeBusiness?.id]);

  const remaining = (l: SaleDetailLine) => Number(l.quantity) - Number(l.returned_quantity);
  const sizesOf = (productId: string | null) => sortSizes(sizes.filter((s) => s.product_id === productId && s.is_active));
  const sizeById = useMemo(() => new Map(sizes.map((s) => [s.id, s])), [sizes]);

  const kindOf = (l: SaleDetailLine) => kind[l.sale_item_id] ?? (sizesOf(l.product_id).length > 0 ? 'size' : 'other');
  const euros = (v: string | undefined) => Math.max(Number((v ?? '').replace(',', '.')) || 0, 0);
  const parts = lines
    .filter((l) => (qty[l.sale_item_id] ?? 0) > 0)
    .flatMap((l) => {
      const q = qty[l.sale_item_id];
      if (kindOf(l) === 'other') {
        const p = pick[l.sale_item_id];
        if (!p) return [];
        return [{
          line: l, saleItemId: l.sale_item_id, qty: q, variantId: p.variantId, newPrice: p.price,
          other: true, discount: euros(disc[l.sale_item_id]), choice: p as ExchangeChoice | null,
        }];
      }
      if (!target[l.sale_item_id]) return [];
      return [{
        line: l, saleItemId: l.sale_item_id, qty: q, variantId: target[l.sale_item_id],
        newPrice: sizeById.get(target[l.sale_item_id])?.price ?? 0, other: false, discount: 0, choice: null as ExchangeChoice | null,
      }];
    });
  const needCatalog = lines.some((l) => (qty[l.sale_item_id] ?? 0) > 0 && kindOf(l) === 'other');
  const totals = exchangeTotals(parts);
  const direction = totals.difference > 0 ? 'charge' : totals.difference < 0 ? 'refund' : null;
  const methods: readonly string[] = EXCHANGE_REFUND_METHODS;
  const plan = exchangeChargePlan(direction === 'charge' ? totals.difference : 0, charge);
  const late = sale ? isLateExchange(sale.created_at, days) : false;
  // Shopify solo reembolsa por los cobros del ticket: devolver la diferencia de otra forma se puede,
  // pero en Shopify constará con la forma del ticket (queda apuntado en la nota del reembolso).
  const ticketMethods = pays?.length ? pays.map((p) => p.method) : sale?.payment_method ? [sale.payment_method] : [];
  const otherRefundForm = direction === 'refund' && ticketMethods.length > 0 && !ticketMethods.includes(method);

  // La forma propuesta para la diferencia: la del ticket, mientras no se cambie a mano.
  useEffect(() => {
    if (direction === 'refund' && !(methodTouched && methods.includes(method))) {
      setMethod(defaultDifferenceMethod('refund', sale?.payment_method, pays));
    }
    if (direction === 'charge' && !chargeTouched) {
      setCharge((c) => ({ ...c, mode: defaultDifferenceMethod('charge', sale?.payment_method, pays) as ExchangeCharge['mode'] }));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [direction, sale?.payment_method, pays]);

  // Una talla sin unidades no se puede elegir. La misma talla solo vale si el par no se repone.
  const problems = parts.flatMap((p) => {
    const out: string[] = [];
    if (p.choice) {
      if (p.choice.stock < p.qty) out.push(`${p.choice.label}: no quedan unidades suficientes.`);
      if (p.discount > p.qty * p.newPrice) out.push(`${p.choice.label}: el descuento es mayor que su precio.`);
      return out;
    }
    const size = sizeById.get(p.variantId);
    if (p.variantId === p.line.variant_id && restock) out.push(`${p.line.product_name}: es la misma talla. Si el par está defectuoso, desmarca «Vuelve a la tienda».`);
    if (size && size.stock_quantity < p.qty) out.push(`${size.name}: no quedan unidades suficientes.`);
    return out;
  });
  // Un artículo sin enlazar con Shopify se puede dar, pero Shopify no lo restará (revisión del 29/12).
  const unlinked = parts.filter((p) => p.choice && !p.choice.linked).map((p) => p.choice!.label);
  const canSubmit = parts.length > 0 && problems.length === 0 && !(direction === 'charge' && plan.error) && !isSubmitting;

  const handleSubmit = async (opts: { registerReady?: boolean } = {}) => {
    if (!saleId || !canSubmit) return;
    // Un cambio siempre necesita la caja abierta; si no consta, se comprueba de nuevo y se ofrece abrirla.
    if (!openSession && !opts.registerReady) {
      const current = await refreshRegister();
      if (!current) {
        setOpenAsk(true);
        return;
      }
    }
    const pick = await chooseSeller('el cambio');
    if (pick.cancelled) return;
    let authorizationId: string | null = null;
    if (!can(pick.seller, 'return')) {
      authorizationId = await authorize('return', 'el cambio');
      if (!authorizationId) return;
    }
    let lateAuthorizationId: string | null = null;
    if (late && !can(pick.seller, 'late_exchange')) {
      lateAuthorizationId = await authorize('late_exchange', `el cambio de un ticket de más de ${days} días`);
      if (!lateAuthorizationId) return;
    }
    // 0075: el descuento a mano del artículo nuevo, por encima del máximo de quien atiende, con PIN.
    let priceAuthorizationId: string | null = null;
    if (totals.otherDiscount > 0) {
      const pct = discountPct(totals.otherDiscount, totals.otherGross - totals.otherDiscount);
      if (!can(pick.seller, 'discount', pct)) {
        priceAuthorizationId = await authorize('discount', 'el descuento del artículo nuevo', pct);
        if (!priceAuthorizationId) return;
      }
    }
    const charging = direction === 'charge';
    const result = await createExchange({
      saleId,
      lines: parts.map((p) => ({ sale_item_id: p.saleItemId, quantity: p.qty, new_variant_id: p.variantId, discount: p.discount })),
      restock,
      differenceMethod: direction === 'refund' ? method : null,
      expectedDifference: totals.difference,
      voucherCode: charging ? plan.voucherCode : null,
      voucherAmount: charging && plan.voucherAmount > 0 ? plan.voucherAmount : null,
      payments: charging ? plan.payments : null,
      cashReceived: charging ? plan.cashReceived : null,
      sellerSessionId: pick.seller?.sessionId ?? null,
      authorizationId,
      lateAuthorizationId,
      priceAuthorizationId,
    });
    if (!result) {
      if (pick.seller) dropSession(pick.seller.sessionId);
      if (!(await refreshRegister())) setOpenAsk(true);
      return;
    }
    onOpenChange(false);
    onCompleted?.();
    onExchanged?.(result.saleId);
  };

  /** Abre la caja (con el PIN de quien abre) y sigue con el cambio, sin perder lo elegido. */
  const openRegisterAndExchange = async (amount: number) => {
    const pick = await chooseSeller('la apertura de caja');
    if (pick.cancelled) return;
    const ok = await openRegister(amount, { sellerSessionId: pick.seller?.sessionId ?? null, okIfAlreadyOpen: true });
    if (!ok) {
      if (pick.seller) dropSession(pick.seller.sessionId);
      return;
    }
    if (parts.length > 0) await handleSubmit({ registerReady: true });
    else toast.success('Caja abierta');
  };

  return (
    <>
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent className="max-w-2xl max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <ArrowLeftRight className="w-5 h-5" />
              Cambiar {saleNumber ? `· ${saleNumber}` : ''}
            </DialogTitle>
            <DialogDescription>
              Elige los pares que se cambian y, para cada uno, otra talla del mismo modelo (al precio pagado, sin
              diferencia) u otro artículo (al precio de hoy: la diferencia se cobra o se devuelve ahora). El stock se
              actualiza en PYMOVA, Shopify y Stockagile.
            </DialogDescription>
          </DialogHeader>

          {isLoading ? (
            <div className="flex justify-center py-10">
              <Loader2 className="w-6 h-6 animate-spin text-muted-foreground" />
            </div>
          ) : (
            <div className="space-y-4">
              {late && (
                <div role="status" className="flex items-center gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-sm text-amber-700 dark:text-amber-400">
                  <Clock className="w-4 h-4 shrink-0" />
                  El ticket tiene más de {days} días. Se puede cambiar con el PIN de un encargado.
                </div>
              )}

              <div className="space-y-2 max-h-72 overflow-y-auto pr-1">
                {lines.map((l) => {
                  const max = remaining(l);
                  const options = sizesOf(l.product_id);
                  const exchangeable = !!l.variant_id && max > 0;
                  const q = qty[l.sale_item_id] ?? 0;
                  const k = kindOf(l);
                  const chosen = pick[l.sale_item_id];
                  return (
                    <div key={l.sale_item_id} className="rounded-lg border p-3 space-y-2">
                      <div className="flex items-center justify-between gap-3">
                        <div className="min-w-0">
                          <p className="font-medium truncate">{l.product_name}</p>
                          <p className="text-xs text-muted-foreground">
                            {Number(l.quantity)} vendidas · {Number(l.returned_quantity)} devueltas · pagado{' '}
                            {eur(Number(l.total) / Math.max(Number(l.quantity), 1))}/ud
                          </p>
                        </div>
                        {exchangeable ? (
                          <Input
                            type="number"
                            min={0}
                            max={max}
                            step={1}
                            className="w-20"
                            aria-label={`Pares de ${l.product_name} que se cambian`}
                            value={qty[l.sale_item_id] ?? ''}
                            placeholder="0"
                            onChange={(e) => {
                              const v = Math.max(0, Math.min(max, Math.trunc(Number(e.target.value) || 0)));
                              setQty((prev) => ({ ...prev, [l.sale_item_id]: v }));
                            }}
                          />
                        ) : (
                          <span className="text-xs text-muted-foreground text-right">
                            {!l.variant_id ? 'Sin tallas' : 'Ya devuelto'}
                          </span>
                        )}
                      </div>
                      {exchangeable && q > 0 && (
                        <div className="flex gap-1" role="group" aria-label={`Qué se lleva a cambio de ${l.product_name}`}>
                          <Button
                            type="button" size="sm" className="h-7"
                            variant={k === 'size' ? 'default' : 'outline'}
                            disabled={options.length === 0}
                            onClick={() => setKind((prev) => ({ ...prev, [l.sale_item_id]: 'size' }))}
                          >
                            Otra talla
                          </Button>
                          <Button
                            type="button" size="sm" className="h-7"
                            variant={k === 'other' ? 'default' : 'outline'}
                            onClick={() => setKind((prev) => ({ ...prev, [l.sale_item_id]: 'other' }))}
                          >
                            Otro artículo
                          </Button>
                        </div>
                      )}
                      {exchangeable && q > 0 && k === 'other' && (
                        chosen ? (
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="text-sm font-medium">{chosen.label}</span>
                            <span className="text-xs text-muted-foreground">{eur(chosen.price)}/ud · {chosen.stock} uds</span>
                            <Button
                              type="button" size="sm" variant="ghost" className="h-7"
                              onClick={() => setPick((prev) => { const n = { ...prev }; delete n[l.sale_item_id]; return n; })}
                            >
                              Elegir otro
                            </Button>
                            <div className="flex items-center gap-1 ml-auto">
                              <Label htmlFor={`disc-${l.sale_item_id}`} className="text-xs shrink-0">Descuento €</Label>
                              <Input
                                id={`disc-${l.sale_item_id}`}
                                inputMode="decimal"
                                className="h-8 w-24"
                                placeholder="0,00"
                                value={disc[l.sale_item_id] ?? ''}
                                onChange={(e) => setDisc((prev) => ({ ...prev, [l.sale_item_id]: e.target.value }))}
                              />
                            </div>
                            <span className="text-xs text-muted-foreground w-full">devuelve {eur(exchangeCredit(l, q))}</span>
                          </div>
                        ) : (
                          <ExchangeItemPicker
                            products={catalog}
                            qty={q}
                            excludeProductId={l.product_id}
                            onPick={(c) => setPick((prev) => ({ ...prev, [l.sale_item_id]: c }))}
                          />
                        )
                      )}
                      {exchangeable && q > 0 && k === 'size' && (
                        <div className="flex items-center gap-2">
                          <Label className="text-sm shrink-0">Talla nueva</Label>
                          <Select
                            value={target[l.sale_item_id] ?? ''}
                            onValueChange={(v) => setTarget((prev) => ({ ...prev, [l.sale_item_id]: v }))}
                          >
                            <SelectTrigger className="h-9">
                              <SelectValue placeholder="Elige la talla" />
                            </SelectTrigger>
                            <SelectContent>
                              {options.map((s) => (
                                <SelectItem key={s.id} value={s.id} disabled={s.stock_quantity < q && s.id !== l.variant_id}>
                                  {s.name}
                                  {s.id === l.variant_id ? ' (la misma)' : ''} · {s.stock_quantity} uds · {eur(s.price)}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                          {target[l.sale_item_id] && (
                            <span className="text-xs text-muted-foreground shrink-0">
                              devuelve {eur(exchangeCredit(l, q))}
                            </span>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
                {lines.length === 0 && (
                  <p className="text-sm text-muted-foreground text-center py-6">Esta venta no tiene líneas.</p>
                )}
              </div>

              <div className="space-y-2">
                <label className="flex items-center gap-2 text-sm">
                  <Checkbox checked={restock} onCheckedChange={(v) => setRestock(v === true)} />
                  El par devuelto vuelve a la tienda (se repone el stock)
                </label>
              </div>

              {unlinked.length > 0 && (
                <div role="status" className="flex items-start gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-sm text-amber-700 dark:text-amber-400">
                  <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                  <span>
                    {unlinked.join(', ')} no {unlinked.length > 1 ? 'están enlazados' : 'está enlazado'} con Shopify: Shopify no
                    restará {unlinked.length > 1 ? 'esos artículos' : 'ese artículo'}. Se puede seguir.
                  </span>
                </div>
              )}

              {problems.length > 0 && (
                <ul className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive space-y-1">
                  {problems.map((p) => <li key={p}>{p}</li>)}
                </ul>
              )}

              <div className="rounded-lg bg-muted px-4 py-3 space-y-1 text-sm">
                <div className="flex justify-between"><span className="text-muted-foreground">Valor devuelto</span><span>{eur(totals.oldTotal)}</span></div>
                <div className="flex justify-between">
                  <span className="text-muted-foreground">{totals.anyOther ? 'Artículo nuevo' : 'Talla nueva (al precio pagado)'}</span>
                  <span>{eur(totals.newTotal)}</span>
                </div>
                {totals.otherDiscount > 0 && (
                  <div className="flex justify-between text-xs text-muted-foreground"><span>Descuento a mano incluido</span><span>{eur(totals.otherDiscount)}</span></div>
                )}
                <div className="flex justify-between text-base font-semibold pt-1">
                  <span>{direction === 'charge' ? 'A pagar' : direction === 'refund' ? 'A devolver' : 'Diferencia'}</span>
                  <span>{direction ? eur(Math.abs(totals.difference)) : 'Sin diferencia'}</span>
                </div>
              </div>

              {direction === 'charge' && (
                <ExchangeChargeFields
                  due={totals.difference}
                  charge={charge}
                  plan={plan}
                  onChange={(c) => { setCharge(c); setChargeTouched(true); }}
                />
              )}

              {direction === 'refund' && (
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="space-y-2">
                    <Label htmlFor="exchange-method">Devolver con</Label>
                    <Select value={method} onValueChange={(v) => { setMethod(v); setMethodTouched(true); }}>
                      <SelectTrigger id="exchange-method"><SelectValue /></SelectTrigger>
                      <SelectContent>
                        {methods.map((m) => <SelectItem key={m} value={m}>{METHOD_LABEL[m] ?? m}</SelectItem>)}
                      </SelectContent>
                    </Select>
                    {otherRefundForm && (
                      <p className="text-xs text-amber-700 dark:text-amber-400">
                        El ticket no se pagó así: en Shopify el reembolso constará con la forma de pago del ticket y la
                        nota dirá cómo se devolvió.
                      </p>
                    )}
                  </div>
                </div>
              )}

              {!openSession && (
                <div
                  role="status"
                  className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-sm text-amber-700 dark:text-amber-400"
                >
                  <span className="flex items-center gap-2">
                    <Lock className="w-4 h-4 shrink-0" />
                    La caja está cerrada. Un cambio necesita la caja abierta, aunque no haya diferencia.
                  </span>
                  <Button size="sm" variant="outline" className="h-8" onClick={() => setOpenAsk(true)}>
                    Abrir caja
                  </Button>
                </div>
              )}
            </div>
          )}

          <DialogFooter>
            <Button variant="outline" onClick={() => onOpenChange(false)}>Cancelar</Button>
            <Button onClick={() => void handleSubmit()} disabled={!canSubmit}>
              {isSubmitting && <Loader2 className="w-4 h-4 mr-2 animate-spin" />}
              Hacer el cambio
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      {open && needCatalog && <ExchangeCatalogLoader onLoaded={onCatalog} />}
      <OpenRegisterDialog
        open={openAsk}
        onOpenChange={setOpenAsk}
        lastKeep={suggestedOpening(registerHistory[0])}
        isWorking={registerWorking}
        description="Un cambio necesita la caja abierta. El cambio sigue donde estaba."
        confirmLabel={parts.length > 0 ? 'Abrir caja y hacer el cambio' : 'Abrir caja'}
        onConfirm={(amount) => void openRegisterAndExchange(amount)}
      />
    </>
  );
}
