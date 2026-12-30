// Renderizado de tickets térmicos (factura simplificada) para el TPV.
import { round2, taxBreakdown } from './tax';
import { code128Svg } from './barcode';
import { promoSavings } from './promoPrice';
import type { ClosingDoc } from './cierreCaja';
import { sellerFirstName } from '../../supabase/functions/_shared/seller-name.ts';

export type PaperWidth = '80' | '58';

export interface TerminalTicketPrefs {
  paperWidth: PaperWidth;
  autoPrint: boolean;
  feedLines: number;
  copies: number;
}

const PREFS_KEY = 'pymova_ticket_terminal_prefs';
export const DEFAULT_PREFS: TerminalTicketPrefs = { paperWidth: '80', autoPrint: false, feedLines: 3, copies: 1 };

export function loadTerminalPrefs(): TerminalTicketPrefs {
  try {
    const raw = localStorage.getItem(PREFS_KEY);
    return raw ? { ...DEFAULT_PREFS, ...JSON.parse(raw) } : DEFAULT_PREFS;
  } catch {
    return DEFAULT_PREFS;
  }
}

export function saveTerminalPrefs(p: TerminalTicketPrefs) {
  localStorage.setItem(PREFS_KEY, JSON.stringify(p));
}

export interface TicketBusiness {
  name: string;
  legalName?: string | null;
  taxId?: string | null;
  logoUrl?: string | null;
  showLogo?: boolean;
  address?: string | null;
  phone?: string | null;
  website?: string | null;
  header?: string | null;
  footer?: string | null;
  returnPolicy?: string | null;
  fontSize?: TicketFontSize;
  lineSpacing?: TicketLineSpacing;
  boldItems?: boolean;
}

export type TicketFontSize = 'small' | 'normal' | 'large' | 'xlarge';
export type TicketLineSpacing = 'compact' | 'normal' | 'relaxed';
export const FONT_SCALE: Record<TicketFontSize, number> = { small: 0.9, normal: 1, large: 1.2, xlarge: 1.4 };
export const LINE_HEIGHT: Record<TicketLineSpacing, number> = { compact: 1.15, normal: 1.35, relaxed: 1.6 };

export interface TicketLine {
  name: string;
  quantity: number;
  unitPrice: number;
  /** Total de la línea ya con descuento */
  total: number;
  /** Importe descontado en la línea */
  discount?: number;
  /** Precio anterior por unidad de una rebaja de Shopify (0061). */
  listPrice?: number | null;
}

/** Cambio de talla (0070): el par devuelto y la diferencia; la talla nueva va en `lines`. */
export interface TicketExchange {
  /** Número de la devolución del par viejo (DEV-…). */
  returnNumber: string;
  returned: TicketLine[];
  /** Valor del par devuelto (lo cobrado por él). */
  returnedTotal: number;
  /** Talla nueva menos valor devuelto: positiva, la paga el cliente; negativa, se le devuelve. */
  difference: number;
  /** Forma en que se cobra o se devuelve la diferencia. */
  differenceMethod?: string | null;
  /** 0075: la diferencia cobrada con más de una forma (vale, efectivo, tarjeta), con su importe. */
  differencePayments?: { method: string; amount: number }[] | null;
  /** 0073: el par devuelto venía de este pedido web (#1T…): lo pagado está en la web. */
  webOrder?: string | null;
}

export interface TicketDoc {
  kind: 'sale' | 'refund' | 'test' | 'gift' | 'exchange';
  number: string;
  createdAt: Date;
  lines: TicketLine[];
  taxRate: number;
  /** Total con IVA (sin propina) */
  total: number;
  tip?: number;
  paymentMethod?: string;
  cashReceived?: number | null;
  change?: number | null;
  notes?: string | null;
  cashier?: string | null;
  /** Abono: número de la venta que rectifica. */
  originalNumber?: string | null;
  /** Cliente de la venta, si se eligió en el TPV. */
  clientName?: string | null;
  /**
   * Formas de pago con su importe (sin el vale): pago mixto (0065) y tarjeta regalo de Shopify
   * (0067), que lleva sus últimos caracteres y el saldo que le queda. Nunca el código entero.
   */
  payments?: { method: string; amount: number; last?: string | null; balanceLeft?: number | null }[] | null;
  /** Venta: parte pagada con un vale de tienda (el resto, con paymentMethod). */
  voucherPaid?: { code: string; amount: number; balanceLeft?: number | null } | null;
  /** Abono: vale de tienda creado con lo devuelto. */
  voucherIssued?: { code: string; amount: number; expiresAt: Date | null } | null;
  /** Copia de un ticket ya emitido (p. ej. «DUPLICADO · Ticket de Stockagile»), bajo el título. */
  duplicateLabel?: string | null;
  /** Ticket de cambio de talla (kind 'exchange'). */
  exchange?: TicketExchange | null;
}

export const paymentLabels: Record<string, string> = {
  cash: 'Efectivo',
  card: 'Tarjeta',
  transfer: 'Transferencia',
  bizum: 'Bizum',
  store_credit: 'Vale',
  mixed: 'Mixto',
  gift_card: 'Tarjeta regalo',
  exchange: 'Cambio',
};

const esc = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const eur = (n: number) =>
  `${n.toLocaleString('es-ES', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} €`;
// El desglose vive en lib/tax.ts; se reexporta para no romper importaciones.
export { taxBreakdown };

/** Código de barras del número de ticket (vacío si no se puede codificar). */
const ticketBarcode = (number: string) => {
  try {
    return `<div class="barcode">${code128Svg(number)}</div>`;
  } catch {
    return '';
  }
};

/** Vale creado en un abono: código con su código de barras, importe y caducidad. */
const voucherBlock = (v: NonNullable<TicketDoc['voucherIssued']>) => {
  const until = v.expiresAt
    ? v.expiresAt.toLocaleDateString('es-ES', { day: '2-digit', month: '2-digit', year: 'numeric' })
    : null;
  return `<hr/><div class="center bold">VALE DE TIENDA</div>
  ${ticketBarcode(v.code)}
  <div class="center ref">${esc(v.code)}</div>
  <div class="row"><span>Importe</span><span class="bold">${eur(v.amount)}</span></div>
  ${until ? `<div class="row"><span>Válido hasta</span><span>${until}</span></div>` : ''}
  <div class="center small">Canjeable solo en tienda</div>`;
};

const multiline = (s?: string | null) =>
  s ? s.split('\n').map((l) => `<div>${esc(l)}</div>`).join('') : '';

/** HTML interno del ticket (sin <html>), usado en vista previa e impresión. */
/** Cabecera común: logo y datos del negocio. */
const ticketHeader = (biz: TicketBusiness) => `
  <div class="center">
    ${biz.showLogo && biz.logoUrl ? `<img class="logo" src="${esc(biz.logoUrl)}" alt="" />` : ''}
    <div class="xl bold">${esc(biz.name)}</div>
    ${biz.legalName ? `<div>${esc(biz.legalName)}</div>` : ''}
    ${biz.taxId ? `<div>NIF: ${esc(biz.taxId)}</div>` : ''}
    ${multiline(biz.address)}
    ${biz.phone ? `<div>Tel. ${esc(biz.phone)}</div>` : ''}
    ${biz.website ? `<div>${esc(biz.website)}</div>` : ''}
    ${biz.header ? `<div class="sp">${multiline(biz.header)}</div>` : ''}
  </div>`;

const ticketDate = (date: Date) => date.toLocaleString('es-ES', {
  day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit',
});

/**
 * Ticket regalo de una venta: solo número, fecha y artículos. Importes, pago, cliente, vendedor y
 * notas se quitan aquí, antes de dibujar, para que ninguno pueda acabar en el papel.
 */
export function giftTicketDoc(doc: TicketDoc): TicketDoc {
  return {
    kind: 'gift',
    number: doc.number,
    createdAt: doc.createdAt,
    taxRate: 0,
    total: 0,
    lines: doc.lines.map((l) => ({ name: l.name, quantity: l.quantity, unitPrice: 0, total: 0 })),
  };
}

function renderGiftBody(biz: TicketBusiness, doc: TicketDoc): string {
  const lines = doc.lines
    .map((l) => `<div class="item"><div class="iname">${esc(l.name)}</div><div>Cantidad: ${l.quantity}</div></div>`)
    .join('');
  return `${ticketHeader(biz)}
  <hr/>
  <div class="center bold xl">TICKET REGALO</div>
  <div class="row"><span>Nº</span><span class="bold">${esc(doc.number)}</span></div>
  <div class="row"><span>Fecha</span><span>${ticketDate(doc.createdAt)}</span></div>
  <hr/>
  ${lines}
  <hr/>
  ${ticketBarcode(doc.number)}
  <div class="center ref">${esc(doc.number)}</div>
  <div class="center small sp">${biz.returnPolicy ? multiline(biz.returnPolicy) : 'Para hacer un cambio, presenta este ticket.'}</div>
  <div class="center sp">${multiline(biz.footer || '¡Que lo disfrutes!')}</div>`;
}

/** Línea de artículo con su cantidad, precio, total (con signo) y descuento. */
const itemRow = (l: TicketLine, sign: number) => {
  const disc = l.discount && l.discount > 0
    ? `<div class="row muted"><span>&nbsp;&nbsp;Descuento</span><span>-${eur(l.discount)}</span></div>`
    : '';
  return `<div class="item"><div class="iname">${esc(l.name)}</div>
    <div class="row"><span>${l.quantity} x ${eur(l.unitPrice)}</span><span>${eur(sign * l.total)}</span></div>${disc}</div>`;
};

/**
 * Ticket de cambio de talla (0070): un solo papel con lo que devuelve el cliente, lo que se lleva
 * y la diferencia. La factura simplificada es la de la talla nueva (base e IVA de su total).
 */
function renderExchangeBody(biz: TicketBusiness, doc: TicketDoc): string {
  const ex = doc.exchange!;
  const { base, tax } = taxBreakdown(doc.total, doc.taxRate);
  const cashier = sellerFirstName(doc.cashier);
  const diff = round2(ex.difference);
  const diffLabel = diff > 0 ? 'A PAGAR' : diff < 0 ? 'A DEVOLVER' : 'SIN DIFERENCIA';
  const method = ex.differenceMethod ? paymentLabels[ex.differenceMethod] ?? ex.differenceMethod : null;
  return `${ticketHeader(biz)}
  <hr/>
  <div class="center bold">TICKET DE CAMBIO</div>
  ${doc.duplicateLabel ? `<div class="center bold">${esc(doc.duplicateLabel)}</div>` : ''}
  <div class="row"><span>Nº</span><span class="bold">${esc(doc.number)}</span></div>
  <div class="row"><span>Fecha</span><span>${ticketDate(doc.createdAt)}</span></div>
  ${doc.originalNumber ? `<div class="row"><span>Cambio de</span><span>${esc(doc.originalNumber)}</span></div>` : ''}
  <div class="row"><span>Devolución</span><span>${esc(ex.returnNumber)}</span></div>
  ${doc.clientName ? `<div class="row"><span>Cliente</span><span>${esc(doc.clientName)}</span></div>` : ''}
  ${cashier ? `<div class="row"><span>Atendido por</span><span>${esc(cashier)}</span></div>` : ''}
  <hr/>
  <div class="bold">Devuelve</div>
  ${ex.returned.map((l) => itemRow(l, -1)).join('')}
  <div class="row"><span>Valor devuelto</span><span>${eur(-ex.returnedTotal)}</span></div>
  <hr/>
  <div class="bold">Se lleva</div>
  ${doc.lines.map((l) => itemRow(l, 1)).join('')}
  <div class="row"><span>Base imponible</span><span>${eur(base)}</span></div>
  <div class="row"><span>IVA ${doc.taxRate}%</span><span>${eur(tax)}</span></div>
  <div class="row bold"><span>Total artículo nuevo</span><span>${eur(doc.total)}</span></div>
  <div class="row xl bold total"><span>${diffLabel}</span><span>${diff === 0 ? '' : eur(Math.abs(diff))}</span></div>
  ${diff > 0 && (ex.differencePayments?.length ?? 0) > 1
    ? ex.differencePayments!.map((p) => `<div class="row"><span>Pago ${esc((paymentLabels[p.method] ?? p.method).toLowerCase())}</span><span>${eur(p.amount)}</span></div>`).join('')
    : diff !== 0 && method ? `<div class="row"><span>${diff > 0 ? 'Pago' : 'Reembolso'}</span><span>${esc(method)}</span></div>` : ''}
  ${doc.cashReceived != null ? `<div class="row"><span>Entregado</span><span>${eur(doc.cashReceived)}</span></div>` : ''}
  ${doc.change != null && doc.change > 0 ? `<div class="row"><span>Cambio</span><span>${eur(doc.change)}</span></div>` : ''}
  <div class="muted small">IVA incluido</div>
  ${ex.webOrder ? `<div class="small sp">Pagado en el pedido web ${esc(ex.webOrder)}: se puede volver a cambiar; el dinero solo se devuelve en la web.</div>` : ''}
  ${doc.voucherIssued ? voucherBlock(doc.voucherIssued) : ''}
  <hr/>
  ${ticketBarcode(doc.number)}
  <div class="center ref">${esc(doc.number)}</div>
  ${biz.returnPolicy ? `<div class="center small sp">${multiline(biz.returnPolicy)}</div>` : ''}
  <div class="center sp">${multiline(biz.footer || '¡Gracias por su compra!')}</div>`;
}

export function renderTicketBody(biz: TicketBusiness, doc: TicketDoc): string {
  if (doc.kind === 'gift') return renderGiftBody(biz, doc);
  if (doc.kind === 'exchange' && doc.exchange) return renderExchangeBody(biz, doc);
  const sign = doc.kind === 'refund' ? -1 : 1;
  const { base, tax } = taxBreakdown(doc.total, doc.taxRate);
  const title =
    doc.kind === 'refund' ? 'TICKET DE ABONO' : doc.kind === 'test' ? 'TICKET DE PRUEBA' : 'FACTURA SIMPLIFICADA';
  const date = ticketDate(doc.createdAt);
  // Al cliente, solo el nombre de pila de quien vende.
  const cashier = sellerFirstName(doc.cashier);

  const lines = doc.lines
    .map((l) => {
      const disc = l.discount && l.discount > 0
        ? `<div class="row muted"><span>&nbsp;&nbsp;Descuento</span><span>-${eur(l.discount)}</span></div>`
        : '';
      const saved = promoSavings(l);
      const promo = saved > 0
        ? `<div class="row muted"><span>&nbsp;&nbsp;Antes ${eur(l.listPrice ?? 0)}</span><span>Ahorras ${eur(saved)}</span></div>`
        : '';
      return `<div class="item"><div class="iname">${esc(l.name)}</div>
        <div class="row"><span>${l.quantity} x ${eur(l.unitPrice)}</span><span>${eur(sign * l.total)}</span></div>${promo}${disc}</div>`;
    })
    .join('');
  // Rebajas de Shopify y descuentos del TPV, solo en las ventas.
  const totalSaved = doc.kind === 'refund' ? 0 : round2(doc.lines.reduce((sum, l) => sum + promoSavings(l) + (l.discount ?? 0), 0));

  const tip = doc.tip && doc.tip > 0 ? doc.tip : 0;
  const grand = round2(doc.total + tip);

  return `${ticketHeader(biz)}
  <hr/>
  <div class="center bold">${title}</div>
  ${doc.duplicateLabel ? `<div class="center bold">${esc(doc.duplicateLabel)}</div>` : ''}
  <div class="row"><span>Nº</span><span class="bold">${esc(doc.number)}</span></div>
  <div class="row"><span>Fecha</span><span>${date}</span></div>
  ${doc.originalNumber ? `<div class="row"><span>Rectifica</span><span>${esc(doc.originalNumber)}</span></div>` : ''}
  ${doc.clientName ? `<div class="row"><span>Cliente</span><span>${esc(doc.clientName)}</span></div>` : ''}
  ${cashier ? `<div class="row"><span>Atendido por</span><span>${esc(cashier)}</span></div>` : ''}
  <hr/>
  ${lines}
  <hr/>
  <div class="row"><span>Base imponible</span><span>${eur(sign * base)}</span></div>
  <div class="row"><span>IVA ${doc.taxRate}%</span><span>${eur(sign * tax)}</span></div>
  ${tip ? `<div class="row"><span>Propina</span><span>${eur(tip)}</span></div>` : ''}
  <div class="row xl bold total"><span>TOTAL</span><span>${eur(sign * grand)}</span></div>
  ${totalSaved > 0 ? `<div class="row bold"><span>Has ahorrado</span><span>${eur(totalSaved)}</span></div>` : ''}
  ${doc.voucherPaid ? `<div class="row"><span>Vale ${esc(doc.voucherPaid.code)}</span><span>${eur(doc.voucherPaid.amount)}</span></div>` : ''}
  ${doc.voucherPaid && doc.voucherPaid.balanceLeft != null ? `<div class="row muted"><span>&nbsp;&nbsp;Saldo que queda</span><span>${eur(doc.voucherPaid.balanceLeft)}</span></div>` : ''}
  ${doc.payments && (doc.payments.length > 1 || doc.payments.some((p) => p.method === 'gift_card'))
    ? doc.payments.map((p) => {
      const label = p.method === 'gift_card'
        ? `Tarjeta regalo${p.last ? ` ····${p.last.toUpperCase()}` : ''}`
        : paymentLabels[p.method] ?? p.method;
      const left = p.method === 'gift_card' && p.balanceLeft != null
        ? `<div class="row muted"><span>&nbsp;&nbsp;Saldo que queda</span><span>${eur(p.balanceLeft)}</span></div>`
        : '';
      return `<div class="row"><span>${esc(label)}</span><span>${eur(p.amount)}</span></div>${left}`;
    }).join('')
    : doc.paymentMethod && !(doc.voucherPaid && doc.paymentMethod === 'store_credit') ? `<div class="row"><span>${doc.kind === 'refund' ? 'Reembolso' : 'Pago'}</span><span>${esc(paymentLabels[doc.paymentMethod] ?? doc.paymentMethod)}</span></div>` : ''}
  ${doc.cashReceived != null ? `<div class="row"><span>Entregado</span><span>${eur(doc.cashReceived)}</span></div>` : ''}
  ${doc.change != null && doc.change > 0 ? `<div class="row"><span>Cambio</span><span>${eur(doc.change)}</span></div>` : ''}
  <div class="muted small">IVA incluido</div>
  ${doc.voucherIssued ? voucherBlock(doc.voucherIssued) : ''}
  ${doc.notes ? `<hr/><div class="small">${multiline(doc.notes)}</div>` : ''}
  <hr/>
  ${ticketBarcode(doc.number)}
  <div class="center ref">${esc(doc.number)}</div>
  ${biz.returnPolicy ? `<div class="center small sp">${multiline(biz.returnPolicy)}</div>` : ''}
  <div class="center sp">${multiline(biz.footer || '¡Gracias por su compra!')}</div>`;
}

export function ticketStyles(width: PaperWidth, feedLines: number, style: Pick<TicketBusiness, 'fontSize' | 'lineSpacing' | 'boldItems'> = {}) {
  const base = (width === '58' ? 10 : 12) * FONT_SCALE[style.fontSize ?? 'normal'];
  const lh = LINE_HEIGHT[style.lineSpacing ?? 'normal'];
  const mm = width === '58' ? 48 : 72; // área imprimible real
  return `
  *{box-sizing:border-box;margin:0;padding:0}
  @page{size:${width}mm auto;margin:0}
  html,body{background:#fff;color:#000}
  body{font-family:'Courier New',ui-monospace,monospace;font-size:${base}px;line-height:${lh}}
  .iname{font-weight:${style.boldItems === false ? 400 : 700}}
  .ticket{width:${mm}mm;margin:0 auto;padding:3mm 0 ${feedLines * 5}mm}
  .center{text-align:center}.bold{font-weight:700}.xl{font-size:1.3em}.small{font-size:.85em}
  .muted{opacity:.75}.sp{margin-top:4px}
  .row{display:flex;justify-content:space-between;gap:6px}
  .item{margin-bottom:3px}
  .total{margin:4px 0;padding:2px 0;border-top:1px solid #000;border-bottom:1px solid #000}
  .ref{font-size:1.1em;letter-spacing:2px;font-weight:700}
  .barcode svg{display:block;margin:2px auto 1px;width:${Math.min(mm, 60)}mm;height:12mm}
  .logo{max-width:60%;max-height:20mm;margin:0 auto 4px;display:block;filter:grayscale(1)}
  hr{border:none;border-top:1px dashed #000;margin:5px 0}`;
}

/** Imprime el ticket en un iframe oculto (sin ventanas emergentes). */
export function printTicket(biz: TicketBusiness, doc: TicketDoc, prefs: TerminalTicketPrefs) {
  printTicketHtml(biz, doc.number, renderTicketBody(biz, doc), prefs);
}

/** Imprime un cuerpo de ticket ya dibujado (venta, abono o cierre de caja) en un iframe oculto. */
function printTicketHtml(biz: TicketBusiness, title: string, body: string, prefs: TerminalTicketPrefs) {
  const copies = Math.max(1, Math.min(prefs.copies, 3));
  const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${esc(title)}</title>
    <style>${ticketStyles(prefs.paperWidth, prefs.feedLines, biz)} .ticket+.ticket{page-break-before:always}</style></head>
    <body>${Array.from({ length: copies }, () => `<div class="ticket">${body}</div>`).join('')}</body></html>`;

  const iframe = document.createElement('iframe');
  iframe.setAttribute('aria-hidden', 'true');
  Object.assign(iframe.style, { position: 'fixed', right: '0', bottom: '0', width: '0', height: '0', border: '0' });
  document.body.appendChild(iframe);
  const d = iframe.contentDocument!;
  d.open();
  d.write(html);
  d.close();
  const go = () => {
    iframe.contentWindow?.focus();
    iframe.contentWindow?.print();
    setTimeout(() => iframe.remove(), 1000);
  };
  const imgs = Array.from(d.images);
  if (imgs.length === 0) setTimeout(go, 50);
  else Promise.all(imgs.map((i) => (i.complete ? null : new Promise((r) => { i.onload = i.onerror = r; })))).then(go);
}

/**
 * Resumen del cierre de caja para la impresora de tickets: fondo, ventas por forma de pago,
 * movimientos, esperado, contado, diferencia, lo retirado y lo que queda para mañana.
 */
export function renderClosingBody(biz: TicketBusiness, c: ClosingDoc): string {
  const row = (label: string, value: string, cls = '') => `<div class="row ${cls}"><span>${esc(label)}</span><span>${value}</span></div>`;
  const money = (n: number | null) => (n === null ? '—' : eur(n));
  const neg = (n: number | null) => (n === null ? '—' : n > 0 ? `−${eur(n)}` : eur(0));
  const date = (iso: string) => ticketDate(new Date(iso));
  const payments = c.payments.length
    ? c.payments.map((p) => row(`${p.label} (${p.count})`, money(p.amount))
      // Lo devuelto con esa forma de pago (con tarjeta, el datáfono marca lo cobrado menos esto).
      + (p.refunded ? row(`  Devuelto con ${p.label.toLowerCase()}`, neg(p.refunded), 'small') : '')).join('')
    : '<div class="muted small">Sin ventas en el turno</div>';
  const diff = c.difference === null
    ? '—'
    : Math.abs(c.difference) < 0.005
      ? 'Cuadra'
      : `${c.difference < 0 ? 'Faltan' : 'Sobran'} ${eur(Math.abs(c.difference))}`;
  return `${ticketHeader(biz)}
  <hr/>
  <div class="center bold">CIERRE DE CAJA</div>
  ${row('Apertura', esc(date(c.openedAt)))}
  ${row('Cierre', esc(date(c.closedAt)))}
  ${c.openedBy ? row('Abrió', esc(c.openedBy)) : ''}
  ${c.closedBy ? row('Cerró', esc(c.closedBy)) : ''}
  <hr/>
  <div class="bold">Ventas</div>
  ${payments}
  <hr/>
  <div class="bold">Efectivo</div>
  ${row('Fondo al abrir', eur(c.opening))}
  ${c.cashRefunds ? row('Devoluciones', neg(c.cashRefunds)) : ''}
  ${c.cashIn ? row('Entradas de cambio', money(c.cashIn)) : ''}
  ${c.expenses ? row('Gastos', neg(c.expenses)) : ''}
  ${c.withdrawalsBefore ? row('Retiradas en el turno', neg(c.withdrawalsBefore)) : ''}
  ${row('Esperado en el cajón', money(c.expected), 'bold')}
  ${row('Contado', eur(c.countedTotal), 'bold')}
  ${row('Diferencia', esc(diff), 'bold')}
  <hr/>
  ${row('Retirado al banco', eur(c.withdrawal))}
  ${row('Queda en caja', eur(c.keep), 'total bold')}
  ${c.cardTerminal !== null ? row('Datáfono', eur(c.cardTerminal)) : ''}
  ${c.cardTerminal !== null && c.cardExpected != null ? row('Tarjeta en PYMOVA', eur(c.cardExpected)) : ''}
  ${c.notes ? `<hr/><div class="small">${multiline(c.notes)}</div>` : ''}`;
}

/** Imprime el resumen del cierre de caja (una copia). */
export function printClosing(biz: TicketBusiness, c: ClosingDoc, prefs: TerminalTicketPrefs) {
  printTicketHtml(biz, 'Cierre de caja', renderClosingBody(biz, c), { ...prefs, copies: 1 });
}

/** Ticket regalo de una venta: siempre una sola copia, aunque el equipo imprima varias. */
export function printGiftTicket(biz: TicketBusiness, doc: TicketDoc, prefs: TerminalTicketPrefs) {
  printTicket(biz, giftTicketDoc(doc), { ...prefs, copies: 1 });
}
