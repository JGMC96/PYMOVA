// Factura completa en A4 (HTML), a partir de get_invoice_document (0068). Se imprime como los
// tickets: iframe oculto y diálogo de impresión del navegador, desde el que se guarda en PDF.
// Los importes se guardan con IVA incluido; la factura enseña precios y bases sin IVA (art. 6
// del Reglamento de facturación). La base y la cuota del pie son las de la factura.
import { round2 } from './tax';

export interface InvoiceParty {
  client_type?: string | null;
  legal_name?: string | null;
  trade_name?: string | null;
  name?: string | null;
  tax_id?: string | null;
  address?: string | null;
  postal_code?: string | null;
  city?: string | null;
  province?: string | null;
  country?: string | null;
}

export interface InvoiceDocLine {
  description: string;
  quantity: number;
  /** Precio unitario con IVA, antes de descuento. */
  unit_price: number;
  /** Descuento de la línea, con IVA. */
  discount: number;
  /** Total de la línea con IVA y con descuento. */
  total: number;
  tax_rate: number;
}

export interface InvoiceDocument {
  id: string;
  invoice_number: string | null;
  invoice_kind: 'ordinaria' | 'canje_ticket' | 'rectificativa';
  aeat_type: string | null;
  status: string;
  issue_date: string | null;
  operation_date: string | null;
  due_date: string | null;
  tax_rate: number;
  subtotal: number;
  tax: number;
  total: number;
  notes: string | null;
  payment_note: string | null;
  issuer: InvoiceParty | null;
  recipient: InvoiceParty | null;
  source_sale: { id: string; sale_number: string; created_at: string } | null;
  items: InvoiceDocLine[];
}

/** Convierte la respuesta de la RPC (números que pueden venir como texto) en un documento. */
export function parseInvoiceDocument(raw: unknown): InvoiceDocument {
  const d = (raw ?? {}) as Record<string, unknown>;
  const n = (v: unknown) => Number(v ?? 0);
  return {
    ...(d as unknown as InvoiceDocument),
    tax_rate: n(d.tax_rate ?? 21),
    subtotal: n(d.subtotal),
    tax: n(d.tax),
    total: n(d.total),
    items: ((d.items ?? []) as Record<string, unknown>[]).map((i) => ({
      description: String(i.description ?? ''),
      quantity: n(i.quantity),
      unit_price: n(i.unit_price),
      discount: n(i.discount),
      total: n(i.total),
      tax_rate: n(i.tax_rate ?? d.tax_rate ?? 21),
    })),
  };
}

const sinIva = (n: number, rate: number) => n / (1 + rate / 100);

/** Línea con los importes sin IVA, como se enseñan en la factura. */
export function invoiceLineNet(line: InvoiceDocLine) {
  return {
    unitPrice: round2(sinIva(line.unit_price, line.tax_rate)),
    discount: round2(sinIva(line.discount, line.tax_rate)),
    base: round2(sinIva(line.total, line.tax_rate)),
  };
}

const esc = (s: string | null | undefined) =>
  (s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

export const money = (n: number) =>
  `${n.toLocaleString('es-ES', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} €`;

const qty = (n: number) => n.toLocaleString('es-ES', { maximumFractionDigits: 2 });

/** 2026-12-17 → 17/12/2026 (sin pasar por zonas horarias). */
export const dateEs = (iso: string | null | undefined) => {
  if (!iso) return '';
  const [y, m, d] = iso.slice(0, 10).split('-');
  return `${d}/${m}/${y}`;
};

function partyHtml(title: string, p: InvoiceParty | null) {
  if (!p) return `<div class="party"><div class="label">${title}</div><div class="muted">Sin datos</div></div>`;
  const name = p.legal_name || p.name || '';
  const place = [p.postal_code, p.city].filter(Boolean).join(' ');
  const region = p.province && p.province !== p.city ? p.province : '';
  return `<div class="party">
    <div class="label">${title}</div>
    <div class="strong">${esc(name)}</div>
    ${p.trade_name && p.trade_name !== name ? `<div>${esc(p.trade_name)}</div>` : ''}
    <div>NIF: ${esc(p.tax_id)}</div>
    <div>${esc(p.address)}</div>
    <div>${esc(place)}${region ? ` (${esc(region)})` : ''}</div>
  </div>`;
}

export function invoiceTitle(doc: InvoiceDocument) {
  if (!doc.invoice_number) return 'Factura (borrador)';
  return doc.invoice_kind === 'rectificativa' ? 'Factura rectificativa' : 'Factura';
}

/** Cuerpo de la factura (sin <html>). */
export function renderInvoiceBody(doc: InvoiceDocument, opts: { copy?: boolean } = {}) {
  const lines = doc.items
    .map((l) => {
      const net = invoiceLineNet(l);
      return `<tr>
        <td>${esc(l.description)}</td>
        <td class="num">${qty(l.quantity)}</td>
        <td class="num">${money(net.unitPrice)}</td>
        <td class="num">${net.discount ? money(net.discount) : ''}</td>
        <td class="num">${qty(l.tax_rate)} %</td>
        <td class="num">${money(net.base)}</td>
      </tr>`;
    })
    .join('');
  const sameDay = !doc.operation_date || doc.operation_date === doc.issue_date;
  return `
  <header>
    <div>
      <h1>${invoiceTitle(doc)}${opts.copy ? ' <span class="copy">COPIA</span>' : ''}</h1>
      <div class="meta">
        <div><span class="label">Número</span> ${esc(doc.invoice_number ?? '—')}</div>
        <div><span class="label">Fecha de expedición</span> ${esc(dateEs(doc.issue_date) || '—')}</div>
        ${sameDay ? '' : `<div><span class="label">Fecha de la operación</span> ${esc(dateEs(doc.operation_date))}</div>`}
        ${doc.due_date ? `<div><span class="label">Vencimiento</span> ${esc(dateEs(doc.due_date))}</div>` : ''}
      </div>
    </div>
  </header>
  ${doc.source_sale ? `<p class="ref">Sustituye a la factura simplificada (ticket) <b>${esc(doc.source_sale.sale_number)}</b> del ${esc(dateEs(doc.operation_date))}.</p>` : ''}
  <section class="parties">
    ${partyHtml('Emisor', doc.issuer)}
    ${partyHtml('Cliente', doc.recipient)}
  </section>
  <table class="lines">
    <thead><tr><th>Descripción</th><th class="num">Cant.</th><th class="num">Precio sin IVA</th><th class="num">Dto.</th><th class="num">IVA</th><th class="num">Base</th></tr></thead>
    <tbody>${lines}</tbody>
  </table>
  <table class="totals">
    <tr><td>Base imponible</td><td class="num">${money(doc.subtotal)}</td></tr>
    <tr><td>IVA ${qty(doc.tax_rate)} %</td><td class="num">${money(doc.tax)}</td></tr>
    <tr class="grand"><td>Total</td><td class="num">${money(doc.total)}</td></tr>
  </table>
  ${doc.payment_note ? `<p class="note">${esc(doc.payment_note)}</p>` : ''}
  ${doc.notes ? `<p class="note">${esc(doc.notes)}</p>` : ''}`;
}

export const invoiceStyles = `
  *{box-sizing:border-box;margin:0;padding:0}
  @page{size:A4;margin:16mm 14mm}
  body{font-family:Arial,Helvetica,sans-serif;font-size:10.5pt;color:#111;line-height:1.4}
  h1{font-size:18pt;margin-bottom:6px}
  .copy{font-size:10pt;border:1px solid #111;padding:1px 6px;margin-left:8px;vertical-align:middle}
  .meta div{margin:1px 0}
  .label{color:#555;font-size:9pt;text-transform:uppercase;letter-spacing:.03em;margin-right:6px}
  .ref{margin:10px 0;padding:6px 8px;background:#f3f3f3}
  .parties{display:flex;gap:24px;margin:14px 0}
  .party{flex:1;border:1px solid #ccc;padding:8px 10px}
  .party .label{display:block;margin-bottom:4px}
  .strong{font-weight:700}
  .muted{color:#777}
  table{width:100%;border-collapse:collapse}
  .lines th{text-align:left;border-bottom:1.5px solid #111;padding:5px 4px;font-size:9pt}
  .lines td{border-bottom:1px solid #ddd;padding:5px 4px;vertical-align:top}
  .num{text-align:right;white-space:nowrap}
  .totals{width:45%;margin:12px 0 0 auto}
  .totals td{padding:3px 4px}
  .grand td{border-top:1.5px solid #111;font-weight:700;font-size:12pt;padding-top:6px}
  .note{margin-top:12px}`;

/** Documento HTML completo de la factura. */
export function invoiceHtml(doc: InvoiceDocument, opts: { copy?: boolean } = {}) {
  return `<!DOCTYPE html><html lang="es"><head><meta charset="utf-8"><title>${esc(doc.invoice_number ?? 'Factura')}</title>
    <style>${invoiceStyles}</style></head><body>${renderInvoiceBody(doc, opts)}</body></html>`;
}

/** Imprime la factura en un iframe oculto (desde el diálogo se puede guardar como PDF). */
export function printInvoice(doc: InvoiceDocument, opts: { copy?: boolean } = {}) {
  const iframe = document.createElement('iframe');
  iframe.setAttribute('aria-hidden', 'true');
  Object.assign(iframe.style, { position: 'fixed', right: '0', bottom: '0', width: '0', height: '0', border: '0' });
  document.body.appendChild(iframe);
  const d = iframe.contentDocument!;
  d.open();
  d.write(invoiceHtml(doc, opts));
  d.close();
  setTimeout(() => {
    iframe.contentWindow?.focus();
    iframe.contentWindow?.print();
    setTimeout(() => iframe.remove(), 1000);
  }, 50);
}
