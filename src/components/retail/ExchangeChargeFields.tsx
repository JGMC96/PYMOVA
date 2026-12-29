import { useState } from 'react';
import { Ticket, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import type { ExchangeCharge, ExchangeChargePlan } from '@/lib/cambioTalla';
import { VoucherDialog } from './VoucherDialog';

const eur = (n: number) => `${n.toLocaleString('es-ES', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} €`;
const num = (s: string) => (s.trim() === '' ? null : Number(s.replace(',', '.')));

/**
 * Cobro de la diferencia de un cambio (0075): vale de tienda (de PYMOVA o de Stockagile), efectivo,
 * tarjeta o efectivo y tarjeta. La tarjeta regalo de Shopify llega en la parte 2.
 */
export function ExchangeChargeFields({
  due,
  charge,
  plan,
  onChange,
}: {
  /** Diferencia que paga el cliente. */
  due: number;
  charge: ExchangeCharge;
  plan: ExchangeChargePlan;
  onChange: (charge: ExchangeCharge) => void;
}) {
  const [voucherOpen, setVoucherOpen] = useState(false);
  const [cashPart, setCashPart] = useState('');
  const [cashReceived, setCashReceived] = useState('');
  const rest = Math.round((due - plan.voucherAmount) * 100) / 100;

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        {charge.voucher ? (
          <span className="inline-flex items-center gap-2 rounded-md border px-2 py-1 text-sm">
            <Ticket className="w-4 h-4" />
            Vale {charge.voucher.code}: {eur(plan.voucherAmount)}
            <button
              type="button"
              aria-label="Quitar el vale"
              className="text-muted-foreground hover:text-foreground"
              onClick={() => onChange({ ...charge, voucher: null })}
            >
              <X className="w-4 h-4" />
            </button>
          </span>
        ) : (
          <Button type="button" size="sm" variant="outline" className="h-8" onClick={() => setVoucherOpen(true)}>
            <Ticket className="w-4 h-4 mr-1" />
            Pagar con vale
          </Button>
        )}
      </div>

      {rest > 0 && (
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-2">
            <Label htmlFor="exchange-charge-mode">{charge.voucher ? `Resto (${eur(rest)}) con` : 'Cobrar con'}</Label>
            <Select value={charge.mode} onValueChange={(v) => onChange({ ...charge, mode: v as ExchangeCharge['mode'] })}>
              <SelectTrigger id="exchange-charge-mode"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="cash">Efectivo</SelectItem>
                <SelectItem value="card">Tarjeta</SelectItem>
                <SelectItem value="mixed">Efectivo y tarjeta</SelectItem>
              </SelectContent>
            </Select>
          </div>
          {charge.mode === 'mixed' && (
            <div className="space-y-2">
              <Label htmlFor="exchange-cash-part">En efectivo</Label>
              <Input
                id="exchange-cash-part"
                inputMode="decimal"
                value={cashPart}
                onChange={(e) => {
                  setCashPart(e.target.value);
                  onChange({ ...charge, cashPart: num(e.target.value) });
                }}
                placeholder="0,00"
              />
              {plan.payments.length === 2 && (
                <p className="text-xs text-muted-foreground">Con tarjeta: {eur(plan.payments[1].amount)}</p>
              )}
            </div>
          )}
          {plan.cashDue > 0 && (
            <div className="space-y-2">
              <Label htmlFor="exchange-cash">Entregado (opcional)</Label>
              <Input
                id="exchange-cash"
                inputMode="decimal"
                value={cashReceived}
                onChange={(e) => {
                  setCashReceived(e.target.value);
                  onChange({ ...charge, cashReceived: num(e.target.value) });
                }}
                placeholder={plan.cashDue.toFixed(2)}
              />
              {plan.change != null && <p className="text-xs text-muted-foreground">Cambio: {eur(plan.change)}</p>}
            </div>
          )}
        </div>
      )}
      {plan.error && <p className="text-xs text-destructive">{plan.error}</p>}

      <VoucherDialog
        open={voucherOpen}
        onOpenChange={setVoucherOpen}
        total={due}
        onApply={(v) => {
          onChange({ ...charge, voucher: { code: v.code, amount: v.amount } });
          setVoucherOpen(false);
        }}
      />
    </div>
  );
}
