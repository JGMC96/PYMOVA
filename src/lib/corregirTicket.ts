// «Corregir ticket» (0071): lógica pura del diálogo. La regla de verdad está en la RPC
// correct_sale; aquí solo se avisa antes y se arma lo que se le manda.

const round2 = (n: number) => Math.round(n * 100) / 100;

/** Atajos para el motivo, que es obligatorio. */
export const CORRECTION_REASONS = [
  'Se marcó mal la forma de pago',
  'Vendedor equivocado',
  'Cliente equivocado',
] as const;

export type CorrectablePayment = 'cash' | 'card' | 'mixed';

export interface SalePaymentState {
  paymentMethod: string | null;
  exchangeReturnId: string | null;
  voucherAmount: number;
  voucherId: string | null;
  payments: { method: string; amount: number }[];
  hasReturns: boolean;
  invoiced: boolean;
  /** La caja de la venta sigue abierta (null: aún no se sabe). */
  registerOpen: boolean | null;
}

/** Por qué no se puede corregir la forma de pago de esta venta (null si se puede). */
export function paymentBlocker(s: SalePaymentState): string | null {
  if (s.exchangeReturnId || s.paymentMethod === 'exchange') return 'Es la venta de un cambio de talla: su forma de pago no se corrige.';
  if (s.voucherAmount > 0 || s.voucherId || s.paymentMethod === 'store_credit') return 'Se pagó con un vale: su forma de pago no se corrige.';
  if (s.paymentMethod === 'gift_card' || s.payments.some((p) => p.method !== 'cash' && p.method !== 'card')) {
    return 'Se pagó con tarjeta regalo: su forma de pago no se corrige.';
  }
  if (s.hasReturns) return 'Tiene devoluciones: su forma de pago ya no se corrige.';
  if (s.invoiced) return 'Está facturada: corrige la factura.';
  if (s.registerOpen === false) return 'La caja de esta venta ya está cerrada: la forma de pago no se corrige.';
  return null;
}

/** Forma de pago de partida del diálogo, a partir de lo guardado. */
export function initialPayment(paymentMethod: string | null, payments: { method: string; amount: number }[], due: number) {
  const cash = round2(payments.filter((p) => p.method === 'cash').reduce((s, p) => s + p.amount, 0));
  const method: CorrectablePayment = paymentMethod === 'mixed' ? 'mixed' : paymentMethod === 'card' ? 'card' : 'cash';
  return { method, cashPart: method === 'mixed' ? cash : method === 'cash' ? due : 0 };
}

export interface PaymentChange {
  parts: { method: 'cash' | 'card'; amount: number }[];
  cash_received: number | null;
}

/**
 * Lo que se manda a correct_sale para la forma de pago. `due` es lo cobrado (total + propina).
 * Devuelve el error a enseñar si el reparto no vale.
 */
export function buildPaymentChange(
  method: CorrectablePayment,
  due: number,
  cashPart: number,
  cashReceived: number | null,
): { change: PaymentChange | null; error: string | null } {
  const total = round2(due);
  let parts: PaymentChange['parts'];
  if (method === 'cash') parts = [{ method: 'cash', amount: total }];
  else if (method === 'card') parts = [{ method: 'card', amount: total }];
  else {
    const cash = round2(cashPart);
    if (!(cash > 0) || !(cash < total)) {
      return { change: null, error: `En un pago mixto, el efectivo tiene que estar entre 0 y ${total.toFixed(2)} €.` };
    }
    parts = [{ method: 'card', amount: round2(total - cash) }, { method: 'cash', amount: cash }];
  }
  const cashAmount = parts.find((p) => p.method === 'cash')?.amount ?? 0;
  const received = cashAmount > 0 && cashReceived != null && cashReceived > 0 ? round2(cashReceived) : null;
  if (received != null && received < cashAmount) {
    return { change: null, error: 'El efectivo entregado es menor que la parte en efectivo.' };
  }
  return { change: { parts, cash_received: received }, error: null };
}

/** ¿Cambia la forma de pago respecto a lo guardado? */
export function paymentChanged(
  saved: { method: string; amount: number }[],
  savedCashReceived: number | null,
  next: PaymentChange,
): boolean {
  const key = (ps: { method: string; amount: number }[]) =>
    [...ps].sort((a, b) => a.method.localeCompare(b.method)).map((p) => `${p.method}:${round2(p.amount).toFixed(2)}`).join('|');
  return key(saved) !== key(next.parts) || (savedCashReceived ?? null) !== (next.cash_received ?? null);
}

const LABEL: Record<string, string> = { cash: 'Efectivo', card: 'Tarjeta', mixed: 'Mixto', bizum: 'Bizum', gift_card: 'Tarjeta regalo', store_credit: 'Vale' };
const eur = (n: number | string) => `${Number(n).toLocaleString('es-ES', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} €`;

export interface CorrectionRow {
  id: string;
  field: 'payment' | 'seller' | 'client' | 'notes';
  old_value: Record<string, unknown> | null;
  new_value: Record<string, unknown> | null;
  reason: string;
  authorized_by: string | null;
  seller: string | null;
  created_at: string;
  shopify_note_status: string | null;
}

function paymentText(v: Record<string, unknown> | null): string {
  const parts = (v?.parts as { method: string; amount: number }[] | undefined) ?? [];
  if (parts.length > 1) {
    return [...parts]
      .sort((a, b) => Number(b.method === 'card') - Number(a.method === 'card'))
      .map((p) => `${LABEL[p.method] ?? p.method} ${eur(p.amount)}`)
      .join(' + ');
  }
  const m = (v?.method as string | undefined) ?? parts[0]?.method ?? '';
  return LABEL[m] ?? (m || '—');
}

/** «Forma de pago: Efectivo → Tarjeta» y similares, para el historial de correcciones. */
export function describeCorrection(c: Pick<CorrectionRow, 'field' | 'old_value' | 'new_value'>): string {
  switch (c.field) {
    case 'payment':
      return `Forma de pago: ${paymentText(c.old_value)} → ${paymentText(c.new_value)}`;
    case 'seller':
      return `Vendedor: ${(c.old_value?.name as string) || 'sin vendedor'} → ${(c.new_value?.name as string) || 'sin vendedor'}`;
    case 'client':
      return `Cliente: ${(c.old_value?.name as string) || 'sin cliente'} → ${(c.new_value?.name as string) || 'sin cliente'}`;
    case 'notes':
      return (c.new_value?.text as string) ? 'Notas cambiadas' : 'Notas borradas';
    default:
      return 'Corrección';
  }
}

/** Estado del aviso a Shopify de una corrección de pago, en palabras. */
export function shopifyNoteLabel(status: string | null): string | null {
  switch (status) {
    case 'pending':
    case 'sending':
      return 'Aviso a Shopify pendiente';
    case 'done':
      return 'Anotado en Shopify';
    case 'not_needed':
      return 'Shopify ya cuadra';
    case 'failed':
      return 'No se pudo anotar en Shopify';
    default:
      return null;
  }
}
