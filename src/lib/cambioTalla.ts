// Cambio de talla en un paso (0070): los mismos importes que calcula create_size_exchange, para
// enseñarlos en el TPV antes de confirmar. El servidor vuelve a calcularlos y rechaza el cambio
// si la diferencia no coincide con la que vio el dependiente.
import { round2 } from './tax';

export interface ExchangeSaleLine {
  quantity: number | string;
  unit_price: number | string;
  total: number | string;
  returned_quantity: number | string;
}

/** Valor de las unidades devueltas: lo cobrado por ellas, igual que una devolución. */
export function exchangeCredit(line: ExchangeSaleLine, qty: number): number {
  if (qty <= 0 || Number(line.quantity) <= 0) return 0;
  const unit = Number(line.total) / Number(line.quantity);
  const already = Number(line.returned_quantity);
  return round2(round2((already + qty) * unit) - round2(already * unit));
}

/** Descuento (en tanto por uno) que tenía la línea vendida; la talla nueva lo hereda. */
export function inheritedDiscount(line: ExchangeSaleLine): number {
  const gross = Number(line.quantity) * Number(line.unit_price);
  if (gross <= 0) return 0;
  return Math.min(Math.max((gross - Number(line.total)) / gross, 0), 1);
}

export interface ExchangePart {
  line: ExchangeSaleLine;
  qty: number;
  /** Precio de hoy de la talla nueva. */
  newPrice: number;
  /** Dejar la talla nueva al precio pagado, si sale más cara (con permiso de descuento). */
  keepPrice?: boolean;
}

export interface ExchangeTotals {
  /** Valor de lo devuelto. */
  oldTotal: number;
  /** Lo que cuesta la talla nueva. */
  newTotal: number;
  /** newTotal − oldTotal: positiva, paga el cliente; negativa, se le devuelve. */
  difference: number;
  /** Precio de la talla nueva sin descuentos y descuento aplicado (heredado o por dejar el precio). */
  newGross: number;
  newDiscount: number;
  /** ¿Alguna línea queda al precio pagado? */
  kept: boolean;
  /** ¿Alguna talla nueva sale más cara que lo pagado (se puede dejar al precio pagado)? */
  dearer: boolean;
}

export function exchangeTotals(parts: ExchangePart[]): ExchangeTotals {
  let oldTotal = 0;
  let newTotal = 0;
  let newGross = 0;
  let kept = false;
  let dearer = false;
  for (const p of parts) {
    if (p.qty <= 0) continue;
    const credit = exchangeCredit(p.line, p.qty);
    const gross = round2(p.qty * p.newPrice);
    let net = round2(gross * (1 - inheritedDiscount(p.line)));
    if (net > credit) {
      dearer = true;
      if (p.keepPrice) {
        net = credit;
        kept = true;
      }
    }
    oldTotal += credit;
    newTotal += net;
    newGross += gross;
  }
  oldTotal = round2(oldTotal);
  newTotal = round2(newTotal);
  newGross = round2(newGross);
  return {
    oldTotal, newTotal, newGross, kept, dearer,
    difference: round2(newTotal - oldTotal),
    newDiscount: round2(newGross - newTotal),
  };
}

/** ¿El ticket está fuera del plazo de cambio? */
export function isLateExchange(saleCreatedAt: string | Date, days: number, now: Date = new Date()): boolean {
  const sold = new Date(saleCreatedAt).getTime();
  return now.getTime() - sold > Math.max(Number(days) || 30, 1) * 24 * 60 * 60 * 1000;
}

/** Formas de cobrar la diferencia (la talla nueva cuesta más) y de devolverla (cuesta menos). */
export const EXCHANGE_CHARGE_METHODS = ['cash', 'card'] as const;
export const EXCHANGE_REFUND_METHODS = ['cash', 'card', 'store_credit'] as const;

/**
 * Forma propuesta para la diferencia: la del ticket si vale (en un pago mixto, la que más pagó);
 * si no (tarjeta regalo, transferencia…), efectivo.
 */
export function defaultDifferenceMethod(
  direction: 'charge' | 'refund',
  salePaymentMethod: string | null | undefined,
  payments: { method: string; amount: number }[] | null | undefined,
): string {
  const allowed: readonly string[] = direction === 'charge' ? EXCHANGE_CHARGE_METHODS : EXCHANGE_REFUND_METHODS;
  if (salePaymentMethod && allowed.includes(salePaymentMethod)) return salePaymentMethod;
  const best = [...(payments ?? [])]
    .filter((p) => allowed.includes(p.method))
    .sort((a, b) => b.amount - a.amount)[0];
  return best?.method ?? 'cash';
}

/** Tallas en orden natural («36», «37», «38,5», «40»…). */
export function sortSizes<T extends { name: string }>(variants: T[]): T[] {
  return [...variants].sort((a, b) => a.name.localeCompare(b.name, 'es', { numeric: true, sensitivity: 'base' }));
}
