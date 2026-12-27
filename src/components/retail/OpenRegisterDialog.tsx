import { useEffect, useState } from 'react';
import { Lock, Unlock } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog';
import { parseCash } from '@/lib/cierreCaja';
import { cn } from '@/lib/utils';

const fmt = (n: number) => `${n.toFixed(2).replace('.', ',')} €`;

/**
 * Con la caja cerrada no se cobra: el TPV pide abrirla en ese momento, con el fondo inicial, y
 * sigue con el cobro donde estaba. `lastKeep`: lo que quedó en el cajón en el último cierre.
 */
export function OpenRegisterDialog({
  open,
  onOpenChange,
  lastKeep,
  onConfirm,
  forCheckout = true,
  isWorking = false,
  description,
  confirmLabel,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  lastKeep: number | null;
  /** Abre la caja con este fondo (el diálogo ya se ha cerrado: el PIN sale después). */
  onConfirm: (openingAmount: number) => void;
  /** true si se abre al pulsar «Cobrar» (sigue con el cobro); false desde el aviso. */
  forCheckout?: boolean;
  isWorking?: boolean;
  /** Texto y botón a medida (p. ej. al devolver); si no, los del cobro. */
  description?: string;
  confirmLabel?: string;
}) {
  const [amount, setAmount] = useState('');

  useEffect(() => {
    if (open) setAmount(lastKeep !== null ? lastKeep.toFixed(2).replace('.', ',') : '');
  }, [open, lastKeep]);

  const value = parseCash(amount);
  const differs = lastKeep !== null && value !== null && Math.abs(value - lastKeep) >= 0.005;

  const confirm = () => {
    if (value === null) return;
    onOpenChange(false);
    onConfirm(value);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Lock className="w-5 h-5 text-amber-600" />
            La caja está cerrada
          </DialogTitle>
          <DialogDescription>
            {description ?? (forCheckout
              ? 'Para cobrar hay que abrir la caja, con cualquier forma de pago. La venta sigue donde estaba.'
              : 'Ábrela para poder cobrar, con cualquier forma de pago.')}
          </DialogDescription>
        </DialogHeader>
        <form
          className="space-y-1"
          onSubmit={(e) => {
            e.preventDefault();
            confirm();
          }}
        >
          <Label htmlFor="pos-opening">Fondo inicial: el efectivo que hay ahora en el cajón</Label>
          <Input
            id="pos-opening"
            inputMode="decimal"
            placeholder="0,00"
            autoFocus
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
          />
          {lastKeep !== null && (
            <p className={cn('text-xs', differs ? 'text-amber-700 dark:text-amber-400' : 'text-muted-foreground')}>
              {differs
                ? `Ojo: en el último cierre quedaron ${fmt(lastKeep)} en el cajón. Si ahora hay otra cantidad, cuéntala bien antes de abrir.`
                : `Es lo que quedó en el cajón en el último cierre (${fmt(lastKeep)}).`}
            </p>
          )}
        </form>
        <DialogFooter className="gap-2 sm:gap-0">
          <Button variant="outline" onClick={() => onOpenChange(false)}>Cancelar</Button>
          <Button onClick={confirm} disabled={isWorking || value === null}>
            <Unlock className="w-4 h-4 mr-2" />
            {confirmLabel ?? (forCheckout ? 'Abrir caja y cobrar' : 'Abrir caja')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
