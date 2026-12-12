import { useEffect, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { useBusiness } from '@/contexts/BusinessContext';
import { lookupGiftCard } from '@/hooks/useGiftCards';
import { giftCardApplied, maskedGiftCard, type AppliedGiftCard, type FoundGiftCard } from '@/lib/giftCards';
import { parseVoucherAmount } from '@/lib/vales';

/**
 * Pagar con una tarjeta regalo de Shopify (0067): se escribe el código del email, se ve el saldo y
 * se elige cuánto usar. El saldo se descuenta en Shopify al cobrar, no aquí. El código no se guarda:
 * en cuanto se encuentra la tarjeta, el campo se vacía.
 */
export function GiftCardDialog({
  open,
  onOpenChange,
  total,
  onApply,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Total de la venta (IVA incluido, sin propina): la tarjeta no paga más. */
  total: number;
  onApply: (card: AppliedGiftCard) => void;
}) {
  const { activeBusiness } = useBusiness();
  const [code, setCode] = useState('');
  const [card, setCard] = useState<FoundGiftCard | null>(null);
  const [amount, setAmount] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [searching, setSearching] = useState(false);

  useEffect(() => {
    if (open) {
      setCode('');
      setCard(null);
      setAmount('');
      setError(null);
    }
  }, [open]);

  const search = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!code.trim() || !activeBusiness?.id) return;
    setSearching(true);
    setError(null);
    setCard(null);
    try {
      const found = await lookupGiftCard(activeBusiness.id, code);
      setCode('');
      setCard(found);
      if (found.problem) setError(found.problem);
      else setAmount(giftCardApplied(found.balance, found.balance, total).toFixed(2).replace('.', ','));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudo consultar la tarjeta regalo');
    } finally {
      setSearching(false);
    }
  };

  const apply = () => {
    if (!card || card.problem) return;
    const requested = parseVoucherAmount(amount);
    if (requested == null) {
      setError('Escribe el importe que se paga con la tarjeta regalo');
      return;
    }
    if (requested > card.balance) {
      setError(`La tarjeta solo tiene ${card.balance.toFixed(2)} € de saldo`);
      return;
    }
    if (requested > total) {
      setError(`La tarjeta no puede pagar más que el total (${total.toFixed(2)} €)`);
      return;
    }
    onApply({ id: card.id, last: card.last_characters, balance: card.balance, currency: card.currency, amount: requested });
    onOpenChange(false);
  };

  const usable = card && !card.problem && card.balance > 0;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-sm">
        <DialogHeader>
          <DialogTitle>Pagar con tarjeta regalo</DialogTitle>
          <DialogDescription>Escribe el código de la tarjeta regalo de la web (viene en el correo).</DialogDescription>
        </DialogHeader>
        <form onSubmit={search} className="flex gap-2">
          <Input
            aria-label="Código de la tarjeta regalo"
            value={code}
            onChange={(e) => setCode(e.target.value)}
            placeholder="Código de 16 caracteres"
            autoComplete="off"
            spellCheck={false}
            className="uppercase"
            autoFocus
          />
          <Button type="submit" variant="outline" disabled={searching || !code.trim()}>
            {searching ? <Loader2 className="h-4 w-4 animate-spin" /> : 'Buscar'}
          </Button>
        </form>

        {card && (
          <div className="space-y-1 rounded-lg border p-3 text-sm">
            <div className="flex justify-between"><span className="text-muted-foreground">Tarjeta</span><span className="font-medium">{maskedGiftCard(card.last_characters)}</span></div>
            <div className="flex justify-between"><span className="text-muted-foreground">Saldo</span><span className="font-semibold">{card.balance.toFixed(2)} €</span></div>
            {card.expires_on && (
              <div className="flex justify-between">
                <span className="text-muted-foreground">Válida hasta</span>
                <span>{new Date(card.expires_on).toLocaleDateString('es-ES')}</span>
              </div>
            )}
          </div>
        )}

        {usable && (
          <div className="space-y-1.5">
            <Label htmlFor="gift-card-amount">Importe a pagar con la tarjeta regalo</Label>
            <Input
              id="gift-card-amount"
              inputMode="decimal"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  apply();
                }
              }}
            />
            <p className="text-xs text-muted-foreground">Se descuenta en Shopify al cobrar. Lo que no se use se queda en la tarjeta.</p>
          </div>
        )}

        {card && !card.problem && card.balance <= 0 && <p className="text-sm text-destructive">Esta tarjeta regalo no tiene saldo</p>}
        {error && <p className="text-sm text-destructive">{error}</p>}

        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
            Cancelar
          </Button>
          <Button type="button" onClick={apply} disabled={!usable}>
            Aplicar tarjeta regalo
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
