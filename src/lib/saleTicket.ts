// Ticket de una venta ya guardada, para reimprimirlo desde el historial. Sale igual que el
// del TPV en el momento de cobrar (SaleTicketDialog → toTicketDoc).
import type { TicketDoc } from '@/lib/ticket';
import { normalizeSearch } from '@/lib/search';
import { promoListPrice } from './promoPrice';

const round2 = (n: number) => Math.round(n * 100) / 100;

export interface StoredSaleRow {
  sale_number: string;
  created_at: string;
  payment_method: string | null;
  total: number | string;
  tip: number | string | null;
  cash_received: number | string | null;
  change_given: number | string | null;
  notes: string | null;
  voucher_amount: number | string | null;
  clients: { name: string | null } | null;
  store_vouchers: { code: string } | null;
  /**
   * Formas de pago (sale_payments): solo se piden en un pago mixto (0065) o con tarjeta regalo
   * (0067), que trae de su cobro los últimos caracteres y el saldo que quedó.
   */
  payments?: { method: string; amount: number | string; last?: string | null; balanceLeft?: number | string | null }[] | null;
  sale_items: {
    product_name: string;
    quantity: number | string;
    unit_price: number | string;
    total: number | string | null;
    /** Precio anterior de una rebaja de Shopify (0061). */
    compare_at_price?: number | string | null;
  }[];
}

export interface StoredStockagileSaleRow {
  number: string | null;
  sold_at: string;
  total: number | string;
  is_return: boolean;
  payment_methods: string | null;
  customer_name: string | null;
  clients: { name: string | null } | null;
  stockagile_sale_items: {
    product_name: string;
    quantity: number | string;
    unit_price: number | string | null;
    total: number | string | null;
  }[];
}

export const STOCKAGILE_DUPLICATE_LABEL = 'DUPLICADO · Ticket de Stockagile';

const STOCKAGILE_PAYMENTS: Record<string, string> = { metalico: 'Efectivo', tarjeta: 'Tarjeta' };

/** «Metálico · Tarjeta» de Stockagile → «Efectivo · Tarjeta», como en los tickets de PYMOVA. */
export function stockagilePaymentLabel(methods: string | null): string | undefined {
  const parts = (methods ?? '')
    .split(/[·,/]/)
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => STOCKAGILE_PAYMENTS[normalizeSearch(p)] ?? p);
  return parts.length ? parts.join(' · ') : undefined;
}

/**
 * Ticket de Stockagile copiado en PYMOVA (0046) → duplicado para reimprimir. Una devolución
 * (importe ≤ 0) sale como abono; un cambio, como venta con las líneas devueltas en negativo.
 */
export function stockagileTicketDoc(
  row: StoredStockagileSaleRow,
  taxRate: number,
  originalNumber: string | null = null,
): TicketDoc {
  const total = Number(row.total);
  const refund = row.is_return && total <= 0;
  return {
    kind: refund ? 'refund' : 'sale',
    number: row.number ?? '—',
    createdAt: new Date(row.sold_at),
    taxRate,
    total: Math.abs(total),
    paymentMethod: stockagilePaymentLabel(row.payment_methods),
    clientName: row.clients?.name ?? row.customer_name ?? null,
    originalNumber: row.is_return ? originalNumber : null,
    duplicateLabel: STOCKAGILE_DUPLICATE_LABEL,
    lines: row.stockagile_sale_items.map((i) => {
      const quantity = Number(i.quantity);
      const lineTotal = i.total != null ? Number(i.total) : round2(quantity * Number(i.unit_price ?? 0));
      const unitPrice = i.unit_price != null ? Number(i.unit_price) : quantity ? Math.abs(lineTotal / quantity) : 0;
      // En un abono todo va en positivo (el ticket ya le pone el signo); en un cambio, con su signo.
      const q = refund ? Math.abs(quantity) : quantity;
      const t = refund ? Math.abs(lineTotal) : lineTotal;
      return {
        name: i.product_name,
        quantity: q,
        unitPrice,
        total: t,
        discount: q > 0 ? Math.max(0, round2(q * unitPrice - t)) : 0,
      };
    }),
  };
}

/** Línea bajo el título de un ticket corregido (0071): «Corregido el dd/mm/aaaa». */
export function correctedLabel(correctedAt: string | Date): string {
  const d = typeof correctedAt === 'string' ? new Date(correctedAt) : correctedAt;
  const date = new Intl.DateTimeFormat('es-ES', { timeZone: 'Europe/Madrid', day: '2-digit', month: '2-digit', year: 'numeric' }).format(d);
  return `Corregido el ${date}`;
}

/** Venta leída de la base de datos → ticket. */
const PAY_ORDER = ['gift_card', 'card', 'cash'];

export function saleTicketDoc(row: StoredSaleRow, taxRate: number, cashier: string | null): TicketDoc {
  const voucherAmount = Number(row.voucher_amount ?? 0);
  return {
    kind: 'sale',
    number: row.sale_number,
    createdAt: new Date(row.created_at),
    taxRate,
    // Como en el TPV: lo que se pagó aparte del vale, sin la propina.
    total: round2(Number(row.total) - voucherAmount),
    tip: Number(row.tip ?? 0),
    paymentMethod: row.payment_method ?? undefined,
    cashReceived: row.cash_received != null ? Number(row.cash_received) : null,
    change: row.change_given != null ? Number(row.change_given) : null,
    notes: row.notes,
    cashier,
    clientName: row.clients?.name ?? null,
    voucherPaid:
      voucherAmount > 0 && row.store_vouchers
        ? { code: row.store_vouchers.code, amount: voucherAmount, balanceLeft: null }
        : null,
    payments: row.payments?.length
      ? [...row.payments]
        .map((p) => ({
          method: p.method,
          amount: Number(p.amount),
          ...(p.method === 'gift_card'
            ? { last: p.last ?? null, balanceLeft: p.balanceLeft == null ? null : Number(p.balanceLeft) }
            : {}),
        }))
        // Como en el TPV: la tarjeta regalo, la tarjeta y el efectivo, en ese orden.
        .sort((a, b) => PAY_ORDER.indexOf(a.method) - PAY_ORDER.indexOf(b.method))
      : null,
    lines: row.sale_items.map((i) => {
      const quantity = Number(i.quantity);
      const unitPrice = Number(i.unit_price);
      const total = i.total != null ? Number(i.total) : round2(quantity * unitPrice);
      return {
        name: i.product_name,
        quantity,
        unitPrice,
        total,
        discount: Math.max(0, round2(quantity * unitPrice - total)),
        ...(promoListPrice(unitPrice, i.compare_at_price) ? { listPrice: promoListPrice(unitPrice, i.compare_at_price) } : {}),
      };
    }),
  };
}

/** Devolución de un cambio de talla (0070), leída de la base de datos. */
export interface StoredExchangeReturn {
  return_number: string;
  total: number | string;
  refund_method: string | null;
  /** Venta original (la que se cambia). */
  sales: { sale_number: string } | null;
  /** 0073: o el pedido web del que viene el par. */
  online_orders?: { order_number: string } | null;
  sale_return_items: { product_name: string; quantity: number | string; unit_price: number | string; total: number | string | null }[];
  /** Vale creado con la diferencia, si se devolvió en vale. */
  store_vouchers?: { code: string; initial_amount: number | string; expires_at: string | null }[] | null;
}

/**
 * Venta de un cambio de talla y su devolución → «TICKET DE CAMBIO»: lo que devuelve el cliente,
 * lo que se lleva (la venta nueva) y la diferencia, cobrada o devuelta.
 */
export function exchangeTicketDoc(row: StoredSaleRow, ret: StoredExchangeReturn, taxRate: number, cashier: string | null): TicketDoc {
  const sale = saleTicketDoc({ ...row, payments: null, voucher_amount: 0 }, taxRate, cashier);
  const newTotal = round2(Number(row.total));
  const returnedTotal = round2(Number(ret.total));
  const difference = round2(newTotal - returnedTotal);
  // 0075: la diferencia se puede cobrar con vale (en la venta), efectivo y tarjeta a la vez.
  const voucherPaid = round2(Number(row.voucher_amount ?? 0));
  const differencePayments = [
    ...(voucherPaid > 0 ? [{ method: 'store_credit', amount: voucherPaid }] : []),
    ...(row.payments ?? []).filter((p) => p.method !== 'exchange').map((p) => ({ method: p.method, amount: round2(Number(p.amount)) })),
  ];
  const charged = differencePayments[0];
  const voucher = ret.store_vouchers?.[0];
  return {
    ...sale,
    kind: 'exchange',
    total: newTotal,
    notes: null,
    voucherPaid: null,
    payments: null,
    originalNumber: ret.sales?.sale_number ?? (ret.online_orders ? `pedido web ${ret.online_orders.order_number}` : null),
    voucherIssued: voucher
      ? { code: voucher.code, amount: Number(voucher.initial_amount), expiresAt: voucher.expires_at ? new Date(voucher.expires_at) : null }
      : null,
    exchange: {
      returnNumber: ret.return_number,
      returnedTotal,
      difference,
      differenceMethod: difference > 0 ? charged?.method ?? null : difference < 0 ? ret.refund_method : null,
      differencePayments: difference > 0 && differencePayments.length > 1 ? differencePayments : null,
      webOrder: ret.online_orders?.order_number ?? null,
      returned: ret.sale_return_items.map((i) => {
        const quantity = Number(i.quantity);
        const unitPrice = Number(i.unit_price);
        const total = i.total != null ? Number(i.total) : round2(quantity * unitPrice);
        return { name: i.product_name, quantity, unitPrice, total, discount: Math.max(0, round2(quantity * unitPrice - total)) };
      }),
    },
  };
}
