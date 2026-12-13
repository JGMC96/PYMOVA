import { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, Gift, Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { useBusiness } from '@/contexts/BusinessContext';
import {
  creditGiftCardReturn, fetchGiftCardPending, voidGiftCardDebit, type GiftCardPending,
} from '@/hooks/useGiftCards';
import { maskedGiftCard } from '@/lib/giftCards';

const fmtDate = (iso: string) => new Date(iso).toLocaleString('es-ES', { dateStyle: 'short', timeStyle: 'short' });

/**
 * Pendientes de tarjetas regalo de Shopify (0067), para administradores: cobros que se
 * descontaron pero no llegaron a una venta, y devoluciones a la tarjeta que aún no se han
 * devuelto en Shopify. Cada uno se resuelve con un botón. Sin pendientes, no se ve.
 */
export function GiftCardPendingCard() {
  const { activeBusiness } = useBusiness();
  const [items, setItems] = useState<GiftCardPending[]>([]);
  const [working, setWorking] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!activeBusiness?.id) return;
    try {
      setItems(await fetchGiftCardPending(activeBusiness.id));
    } catch {
      setItems([]);
    }
  }, [activeBusiness?.id]);

  useEffect(() => {
    void load();
  }, [load]);

  const resolve = async (p: GiftCardPending) => {
    if (!activeBusiness?.id) return;
    setWorking(p.id);
    try {
      if (p.kind === 'unsold_debit') await voidGiftCardDebit(activeBusiness.id, p.id);
      else await creditGiftCardReturn(activeBusiness.id, p.id);
      toast.success('Saldo devuelto a la tarjeta regalo');
      await load();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'No se pudo devolver a la tarjeta regalo');
    } finally {
      setWorking(null);
    }
  };

  if (items.length === 0) return null;

  return (
    <div className="mb-4 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-sm">
      <p className="mb-2 flex items-center gap-1.5 font-medium text-amber-700 dark:text-amber-400">
        <AlertTriangle className="h-4 w-4" />
        Tarjetas regalo pendientes de devolver el saldo
      </p>
      <ul className="space-y-2">
        {items.map((p) => (
          <li key={`${p.kind}-${p.id}`} className="flex flex-wrap items-center justify-between gap-2">
            <span className="flex items-center gap-1.5">
              <Gift className="h-4 w-4 shrink-0" />
              <span>
                {p.kind === 'unsold_debit'
                  ? `Cobro sin venta del ${fmtDate(p.created_at)}`
                  : `Devolución ${p.reference ?? ''} del ${fmtDate(p.created_at)}`}
                {' · '}{maskedGiftCard(p.last_characters)} · {p.amount.toFixed(2)} €
                {p.error && <span className="block text-xs text-muted-foreground">{p.error}</span>}
              </span>
            </span>
            <Button size="sm" variant="outline" onClick={() => void resolve(p)} disabled={working !== null}>
              {working === p.id ? <Loader2 className="h-4 w-4 animate-spin" /> : 'Devolver a la tarjeta'}
            </Button>
          </li>
        ))}
      </ul>
    </div>
  );
}
