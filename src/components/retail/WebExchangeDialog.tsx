import { useCallback, useEffect, useMemo, useState } from 'react';
import { AlertTriangle, ArrowLeftRight, Clock, Globe, Loader2, Lock, RefreshCw } from 'lucide-react';
import { toast } from 'sonner';
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { supabase } from '@/integrations/supabase/client';
import { useBusiness } from '@/contexts/BusinessContext';
import { useSellerSession } from '@/contexts/SellerSessionContext';
import { useCashRegister } from '@/hooks/useCashRegister';
import { useWebSizeExchange } from '@/hooks/useWebSizeExchange';
import type { ProductWithStock } from '@/hooks/useInventory';
import { VARIANT_COLUMNS } from '@/lib/catalogCosts';
import { suggestedOpening } from '@/lib/cierreCaja';
import { discountPct } from '@/lib/sellerSession';
import { exchangeChargePlan, exchangeTotals, isLateExchange, sortSizes, type ExchangeCharge } from '@/lib/cambioTalla';
import { webExchangeCredit, type WebOrderSnapshot } from '@/lib/cambioTallaWeb';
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

interface WebExchangeDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  orderId: string | null;
  orderNumber?: string;
  /** Cambio hecho: el padre abre el «TICKET DE CAMBIO» de la venta nueva. */
  onExchanged?: (newSaleId: string) => void;
}

const NO_CHARGE: ExchangeCharge = { voucher: null, mode: 'card', cashPart: null, cashReceived: null };

/**
 * Cambiar un pedido web (0073, opción B; 0075 «Cambiar artículo»): otra talla del mismo modelo, al
 * precio pagado en la web y sin diferencia, u otro artículo con talla al precio de hoy. Si cuesta
 * más, la diferencia se cobra en caja; si cuesta menos, por ahora no (parte 2): reembolso en Shopify
 * y venta nueva. El pedido web no se reembolsa: se le añade una nota. El par devuelto vuelve a la
 * tienda. Lo nuevo no se devuelve con dinero en la tienda (sí se puede volver a cambiar). Siempre
 * con la caja abierta.
 */
export function WebExchangeDialog({ open, onOpenChange, orderId, orderNumber, onExchanged }: WebExchangeDialogProps) {
  const { activeBusiness } = useBusiness();
  const { readOrder, createExchange, isReading, isSubmitting } = useWebSizeExchange();
  const { chooseSeller, dropSession, can, authorize } = useSellerSession();
  const {
    openSession, history: registerHistory, isWorking: registerWorking, openRegister, refresh: refreshRegister,
  } = useCashRegister();

  const [snapshot, setSnapshot] = useState<WebOrderSnapshot | null>(null);
  const [sizes, setSizes] = useState<Size[]>([]);
  const [qty, setQty] = useState<Record<string, number>>({});
  const [target, setTarget] = useState<Record<string, string>>({});
  const [kind, setKind] = useState<Record<string, 'size' | 'other'>>({});
  const [pick, setPick] = useState<Record<string, ExchangeChoice>>({});
  const [disc, setDisc] = useState<Record<string, string>>({});
  const [catalog, setCatalog] = useState<ProductWithStock[] | null>(null);
  const onCatalog = useCallback((p: ProductWithStock[] | null) => setCatalog(p), []);
  const [charge, setCharge] = useState<ExchangeCharge>(NO_CHARGE);
  const [days, setDays] = useState(30);
  const [openAsk, setOpenAsk] = useState(false);

  const load = async (id: string, cancelled: () => boolean) => {
    const snap = await readOrder(id);
    if (cancelled()) return;
    setSnapshot(snap);
    const productIds = [...new Set((snap?.lines ?? []).map((l) => l.product_id).filter((p): p is string => !!p))];
    if (productIds.length && activeBusiness?.id) {
      const { data } = await supabase
        .from('product_variants')
        .select(VARIANT_COLUMNS)
        .eq('business_id', activeBusiness.id)
        .in('product_id', productIds);
      if (!cancelled()) {
        setSizes(((data ?? []) as unknown as Size[]).map((v) => ({
          ...v, price: Number(v.price ?? 0), stock_quantity: Number(v.stock_quantity ?? 0),
        })));
      }
    }
  };

  useEffect(() => {
    if (!open || !orderId) return;
    let cancelled = false;
    setQty({});
    setTarget({});
    setKind({});
    setPick({});
    setDisc({});
    setCatalog(null);
    setCharge(NO_CHARGE);
    setSizes([]);
    setSnapshot(null);
    void load(orderId, () => cancelled);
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
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, orderId, activeBusiness?.id]);

  const lines = snapshot?.lines ?? [];
  const sizesOf = (productId: string | null) => sortSizes(sizes.filter((s) => s.product_id === productId && s.is_active));
  const sizeById = useMemo(() => new Map(sizes.map((s) => [s.id, s])), [sizes]);
  const otherSizes = (l: (typeof lines)[number]) => sizesOf(l.product_id).filter((s) => s.id !== l.variant_id);
  const kindOf = (l: (typeof lines)[number]) => kind[l.line_gid] ?? (otherSizes(l).length > 0 ? 'size' : 'other');
  const euros = (v: string | undefined) => Math.max(Number((v ?? '').replace(',', '.')) || 0, 0);
  const parts = lines
    .filter((l) => (qty[l.line_gid] ?? 0) > 0)
    .flatMap((l) => {
      const q = qty[l.line_gid];
      const credit = webExchangeCredit(l, q);
      if (kindOf(l) === 'other') {
        const p = pick[l.line_gid];
        if (!p) return [];
        return [{ line: l, qty: q, credit, variantId: p.variantId, newPrice: p.price, other: true, discount: euros(disc[l.line_gid]), choice: p as ExchangeChoice | null }];
      }
      if (!target[l.line_gid]) return [];
      return [{
        line: l, qty: q, credit, variantId: target[l.line_gid], newPrice: sizeById.get(target[l.line_gid])?.price ?? 0,
        other: false, discount: 0, choice: null as ExchangeChoice | null,
      }];
    });
  const needCatalog = lines.some((l) => (qty[l.line_gid] ?? 0) > 0 && kindOf(l) === 'other');
  // El valor de cada par ya va en `credit` (lo pagado en la web), sin la línea del ticket.
  const totals = exchangeTotals(parts.map(({ line: _line, ...p }) => p));
  const direction = totals.difference > 0 ? 'charge' : totals.difference < 0 ? 'refund' : null;
  const plan = exchangeChargePlan(direction === 'charge' ? totals.difference : 0, charge);
  const late = snapshot ? isLateExchange(snapshot.order.created_at, days) : false;
  const problems = parts.flatMap((p) => {
    const out: string[] = [];
    if (p.choice) {
      if (p.choice.stock < p.qty) out.push(`${p.choice.label}: no quedan unidades suficientes.`);
      if (p.discount > p.qty * p.newPrice) out.push(`${p.choice.label}: el descuento es mayor que su precio.`);
      return out;
    }
    const size = sizeById.get(p.variantId);
    if (p.variantId === p.line.variant_id) out.push(`${p.line.product_name}: es la misma talla.`);
    if (size && size.stock_quantity < p.qty) out.push(`${size.name}: no quedan unidades suficientes.`);
    return out;
  });
  const unlinked = parts.filter((p) => p.choice && !p.choice.linked).map((p) => p.choice!.label);
  const canSubmit = !!snapshot && !snapshot.order.blocked && parts.length > 0 && problems.length === 0
    && direction !== 'refund' && !(direction === 'charge' && plan.error) && !isSubmitting;

  const handleSubmit = async (opts: { registerReady?: boolean } = {}) => {
    if (!orderId || !canSubmit) return;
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
      lateAuthorizationId = await authorize('late_exchange', `el cambio de un pedido de más de ${days} días`);
      if (!lateAuthorizationId) return;
    }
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
      orderId,
      lines: parts.map((p) => ({ line_gid: p.line.line_gid, quantity: p.qty, new_variant_id: p.variantId, discount: p.discount })),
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
      // Puede que el pedido haya cambiado en la web: se vuelve a leer.
      void load(orderId, () => false);
      if (!(await refreshRegister())) setOpenAsk(true);
      return;
    }
    onOpenChange(false);
    onExchanged?.(result.saleId);
  };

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
              Cambiar · pedido web {snapshot?.order.order_number ?? orderNumber ?? ''}
            </DialogTitle>
            <DialogDescription>
              Elige los pares que se cambian y, para cada uno, otra talla del mismo modelo (al precio pagado en la web)
              u otro artículo (al precio de hoy: si cuesta más, la diferencia se cobra en caja). El pedido web no se
              reembolsa: se le añade una nota. El par devuelto vuelve a la tienda.
            </DialogDescription>
          </DialogHeader>

          {isReading && !snapshot ? (
            <div className="flex flex-col items-center gap-2 py-10 text-sm text-muted-foreground">
              <Loader2 className="w-6 h-6 animate-spin" />
              Leyendo el pedido en Shopify…
            </div>
          ) : !snapshot ? (
            <p className="py-6 text-center text-sm text-muted-foreground">No se ha podido leer el pedido.</p>
          ) : (
            <div className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2 text-sm text-muted-foreground">
                <span className="flex items-center gap-2">
                  <Globe className="w-4 h-4" />
                  {snapshot.order.customer_name || 'Cliente sin nombre'} · {new Date(snapshot.order.created_at).toLocaleDateString('es-ES')}
                </span>
                <Button size="sm" variant="ghost" className="h-8" disabled={isReading} onClick={() => orderId && void load(orderId, () => false)}>
                  <RefreshCw className={`w-4 h-4 mr-1 ${isReading ? 'animate-spin' : ''}`} />
                  Volver a leer
                </Button>
              </div>

              {snapshot.order.blocked && (
                <div role="alert" className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
                  {snapshot.order.blocked}
                </div>
              )}
              {late && !snapshot.order.blocked && (
                <div role="status" className="flex items-center gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-sm text-amber-700 dark:text-amber-400">
                  <Clock className="w-4 h-4 shrink-0" />
                  El pedido tiene más de {days} días. Se puede cambiar con el PIN de un encargado.
                </div>
              )}

              <div className="space-y-2 max-h-72 overflow-y-auto pr-1">
                {lines.map((l) => {
                  const options = otherSizes(l);
                  const exchangeable = !l.blocked_reason && l.available > 0;
                  const q = qty[l.line_gid] ?? 0;
                  const k = kindOf(l);
                  const chosen = pick[l.line_gid];
                  return (
                    <div key={l.line_gid} className="rounded-lg border p-3 space-y-2">
                      <div className="flex items-center justify-between gap-3">
                        <div className="min-w-0">
                          <p className="font-medium truncate">{l.product_name}</p>
                          <p className="text-xs text-muted-foreground">
                            {l.quantity} en el pedido · {l.exchanged} ya cambiadas · pagado {eur(l.unit_paid)}/ud
                          </p>
                        </div>
                        {exchangeable ? (
                          <Input
                            type="number"
                            min={0}
                            max={l.available}
                            step={1}
                            className="w-20"
                            aria-label={`Pares de ${l.product_name} que se cambian`}
                            value={qty[l.line_gid] ?? ''}
                            placeholder="0"
                            onChange={(e) => {
                              const v = Math.max(0, Math.min(l.available, Math.trunc(Number(e.target.value) || 0)));
                              setQty((prev) => ({ ...prev, [l.line_gid]: v }));
                            }}
                          />
                        ) : (
                          <span className="text-xs text-muted-foreground text-right max-w-[45%]">
                            {l.blocked_reason ?? 'Ya cambiado'}
                          </span>
                        )}
                      </div>
                      {exchangeable && q > 0 && (
                        <div className="flex gap-1" role="group" aria-label={`Qué se lleva a cambio de ${l.product_name}`}>
                          <Button
                            type="button" size="sm" className="h-7"
                            variant={k === 'size' ? 'default' : 'outline'}
                            disabled={options.length === 0}
                            onClick={() => setKind((prev) => ({ ...prev, [l.line_gid]: 'size' }))}
                          >
                            Otra talla
                          </Button>
                          <Button
                            type="button" size="sm" className="h-7"
                            variant={k === 'other' ? 'default' : 'outline'}
                            onClick={() => setKind((prev) => ({ ...prev, [l.line_gid]: 'other' }))}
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
                              onClick={() => setPick((prev) => { const n = { ...prev }; delete n[l.line_gid]; return n; })}
                            >
                              Elegir otro
                            </Button>
                            <div className="flex items-center gap-1 ml-auto">
                              <Label htmlFor={`disc-${l.line_gid}`} className="text-xs shrink-0">Descuento €</Label>
                              <Input
                                id={`disc-${l.line_gid}`}
                                inputMode="decimal"
                                className="h-8 w-24"
                                placeholder="0,00"
                                value={disc[l.line_gid] ?? ''}
                                onChange={(e) => setDisc((prev) => ({ ...prev, [l.line_gid]: e.target.value }))}
                              />
                            </div>
                          </div>
                        ) : (
                          <ExchangeItemPicker
                            products={catalog}
                            qty={q}
                            excludeProductId={l.product_id}
                            onPick={(c) => setPick((prev) => ({ ...prev, [l.line_gid]: c }))}
                          />
                        )
                      )}
                      {exchangeable && q > 0 && k === 'size' && (
                        <div className="flex items-center gap-2">
                          <Label className="text-sm shrink-0">Talla nueva</Label>
                          <Select
                            value={target[l.line_gid] ?? ''}
                            onValueChange={(v) => setTarget((prev) => ({ ...prev, [l.line_gid]: v }))}
                          >
                            <SelectTrigger className="h-9">
                              <SelectValue placeholder="Elige la talla" />
                            </SelectTrigger>
                            <SelectContent>
                              {options.map((s) => (
                                <SelectItem key={s.id} value={s.id} disabled={s.stock_quantity < q}>
                                  {s.name} · {s.stock_quantity} uds
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        </div>
                      )}
                    </div>
                  );
                })}
                {lines.length === 0 && (
                  <p className="text-sm text-muted-foreground text-center py-6">Este pedido no tiene líneas.</p>
                )}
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
                <div className="flex justify-between"><span className="text-muted-foreground">Pagado en la web</span><span>{eur(totals.oldTotal)}</span></div>
                <div className="flex justify-between">
                  <span className="text-muted-foreground">{totals.anyOther ? 'Artículo nuevo' : 'Talla nueva (al precio pagado)'}</span>
                  <span>{eur(totals.newTotal)}</span>
                </div>
                {totals.otherDiscount > 0 && (
                  <div className="flex justify-between text-xs text-muted-foreground"><span>Descuento a mano incluido</span><span>{eur(totals.otherDiscount)}</span></div>
                )}
                <div className="flex justify-between text-base font-semibold pt-1">
                  <span>{direction === 'charge' ? 'A pagar en caja' : 'Diferencia'}</span>
                  <span>{direction === 'charge' ? eur(totals.difference) : direction === 'refund' ? eur(totals.difference) : 'Sin diferencia'}</span>
                </div>
                <p className="text-xs text-muted-foreground pt-1">
                  Lo nuevo se puede volver a cambiar, pero el dinero pagado en la web solo se devuelve en la web.
                </p>
              </div>

              {direction === 'refund' && (
                <div role="alert" className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
                  El artículo nuevo cuesta {eur(-totals.difference)} menos. Por ahora no se puede devolver la diferencia de
                  un pedido web: hazlo con un reembolso en Shopify (con «Reponer») y una venta nueva en el TPV.
                </div>
              )}

              {direction === 'charge' && (
                <ExchangeChargeFields due={totals.difference} charge={charge} plan={plan} onChange={setCharge} />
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
