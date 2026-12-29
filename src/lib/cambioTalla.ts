// Cambio de talla en un paso (0070): los mismos importes que calcula create_size_exchange, para
// enseñarlos en el TPV antes de confirmar. El servidor vuelve a calcularlos y rechaza el cambio
// si la diferencia no coincide con la que vio el dependiente.
// Desde la 0072 la talla nueva sale al precio pagado por el par devuelto: la diferencia es siempre 0.
// 0075 («Cambiar artículo»): otro artículo sale al precio de hoy, menos el descuento a mano de la
// línea, y la diferencia se cobra o se devuelve en el mismo paso (create_exchange).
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

export interface ExchangePart {
  /** Línea del ticket (tienda). En un pedido web, el valor viene ya calculado en `credit`. */
  line?: ExchangeSaleLine;
  /** Valor de los pares devueltos, si ya está calculado (pedidos web). */
  credit?: number;
  qty: number;
  /** Precio de hoy de la talla o del artículo nuevo. */
  newPrice: number;
  /** Ya no se usa (0072: la talla nueva sale siempre al precio pagado). */
  keepPrice?: boolean;
  /** 0075: otro artículo (no otra talla del mismo modelo): al precio de hoy. */
  other?: boolean;
  /** 0075: descuento a mano de la línea, en euros (solo con otro artículo). */
  discount?: number;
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
  /** Siempre false desde la 0072 (ya no hay que elegir «dejar el precio pagado»). */
  kept: boolean;
  /** Siempre false desde la 0072. */
  dearer: boolean;
  /** 0075: precio y descuento a mano de las líneas de otro artículo (para el PIN de descuento). */
  otherGross: number;
  otherDiscount: number;
  /** ¿Algún par se cambia por otro artículo? */
  anyOther: boolean;
}

export function exchangeTotals(parts: ExchangePart[]): ExchangeTotals {
  let oldTotal = 0;
  let newTotal = 0;
  let newGross = 0;
  let otherGross = 0;
  let otherDiscount = 0;
  let anyOther = false;
  const kept = false;
  const dearer = false;
  for (const p of parts) {
    if (p.qty <= 0) continue;
    const credit = p.credit ?? (p.line ? exchangeCredit(p.line, p.qty) : 0);
    let gross: number;
    let net: number;
    if (p.other) {
      // 0075: otro artículo, al precio de hoy menos el descuento de la línea (sin pasar del precio).
      gross = round2(p.qty * (Number(p.newPrice) || 0));
      const disc = Math.min(Math.max(round2(Number(p.discount) || 0), 0), gross);
      net = round2(gross - disc);
      otherGross += gross;
      otherDiscount += disc;
      anyOther = true;
    } else {
      // 0072: al precio pagado. La línea va al precio de hoy (o a lo pagado por unidad, si hoy cuesta
      // menos) y la diferencia con lo pagado es descuento.
      const unit = Math.max(Number(p.newPrice) || 0, Math.ceil(round2((credit / p.qty) * 100)) / 100);
      gross = round2(p.qty * unit);
      net = credit;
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
    otherGross: round2(otherGross),
    otherDiscount: round2(otherDiscount),
    anyOther,
  };
}

/** 0075: las tarjetas regalo no son artículos y no se dan en un cambio (la RPC mira lo mismo). */
export function isGiftCardName(name: string | null | undefined): boolean {
  return /tarjeta\s+regalo|gift\s*card/i.test(name ?? '');
}

/** 0075: cómo se cobra la diferencia que paga el cliente. */
export interface ExchangeCharge {
  /** Vale de tienda aplicado (el importe ya va limitado al saldo y a la diferencia). */
  voucher: { code: string; amount: number } | null;
  /** El resto: efectivo, tarjeta o los dos. */
  mode: 'cash' | 'card' | 'mixed';
  /** En un pago mixto, lo que se paga en efectivo; el resto, con tarjeta. */
  cashPart: number | null;
  /** Efectivo entregado (opcional), para el cambio. */
  cashReceived: number | null;
}

export interface ExchangeChargePlan {
  voucherCode: string | null;
  voucherAmount: number;
  payments: { method: 'cash' | 'card'; amount: number }[];
  /** Parte en efectivo, cambio y lo entregado que se manda (solo con efectivo). */
  cashDue: number;
  cashReceived: number | null;
  change: number | null;
  error: string | null;
}

/** Cobros de la diferencia, como los comprueba pos_check_payments. */
export function exchangeChargePlan(due: number, c: ExchangeCharge): ExchangeChargePlan {
  const total = round2(Math.max(Number(due) || 0, 0));
  const voucherAmount = c.voucher ? Math.min(round2(c.voucher.amount), total) : 0;
  const rest = round2(total - voucherAmount);
  let payments: ExchangeChargePlan['payments'] = [];
  let error: string | null = null;
  if (rest > 0) {
    if (c.mode === 'mixed') {
      const cashPart = round2(Number(c.cashPart) || 0);
      if (!(cashPart > 0 && cashPart < rest)) {
        error = `En un pago mixto, el efectivo tiene que ser más de 0 y menos de ${rest.toFixed(2)} €`;
      } else {
        payments = [{ method: 'cash', amount: cashPart }, { method: 'card', amount: round2(rest - cashPart) }];
      }
    } else {
      payments = [{ method: c.mode, amount: rest }];
    }
  }
  const cashDue = payments.find((p) => p.method === 'cash')?.amount ?? 0;
  let cashReceived: number | null = null;
  let change: number | null = null;
  if (cashDue > 0 && c.cashReceived != null && Number.isFinite(c.cashReceived)) {
    if (c.cashReceived < cashDue) error = error ?? 'El efectivo entregado es menos que la parte en efectivo';
    else {
      cashReceived = round2(c.cashReceived);
      change = round2(cashReceived - cashDue);
    }
  }
  return {
    voucherCode: voucherAmount > 0 ? c.voucher!.code : null,
    voucherAmount, payments, cashDue, cashReceived, change, error,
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
