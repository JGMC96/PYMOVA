import { describe, expect, it } from 'vitest';
import { dateEs, invoiceLineNet, invoiceTitle, parseInvoiceDocument, renderInvoiceBody } from './invoiceDoc';

const raw = {
  id: 'f1',
  invoice_number: 'FAC-000001',
  invoice_kind: 'canje_ticket',
  aeat_type: 'F3',
  status: 'paid',
  issue_date: '2026-12-17',
  operation_date: '2026-12-15',
  due_date: null,
  tax_rate: '21.00',
  subtotal: '82.64',
  tax: '17.36',
  total: '100.00',
  notes: null,
  payment_note: 'Pagada en tienda el 15/12/2026 (tarjeta).',
  issuer: { legal_name: 'Zapatos del Turia SL', trade_name: 'Zapatería', tax_id: 'B12345674', address: 'C/ Colón 10', postal_code: '46004', city: 'Valencia' },
  recipient: { name: 'Lucía <b>Pérez</b>', tax_id: '12345678Z', address: 'C/ Mayor 1', postal_code: '46001', city: 'Valencia' },
  source_sale: { id: 's1', sale_number: 'VTA-000042', created_at: '2026-12-15T10:00:00Z' },
  items: [{ description: 'Botín', quantity: '2', unit_price: '60', discount: '20', total: '100', tax_rate: '21' }],
};

describe('factura en A4', () => {
  it('convierte los números que llegan como texto', () => {
    const d = parseInvoiceDocument(raw);
    expect(d.total).toBe(100);
    expect(d.items[0]).toEqual({ description: 'Botín', quantity: 2, unit_price: 60, discount: 20, total: 100, tax_rate: 21 });
  });

  it('enseña la línea sin IVA', () => {
    const d = parseInvoiceDocument(raw);
    expect(invoiceLineNet(d.items[0])).toEqual({ unitPrice: 49.59, discount: 16.53, base: 82.64 });
  });

  it('título, fechas, canje del ticket, COPIA y texto escapado', () => {
    const d = parseInvoiceDocument(raw);
    expect(dateEs('2026-12-05')).toBe('05/12/2026');
    expect(invoiceTitle(d)).toBe('Factura');
    expect(invoiceTitle({ ...d, invoice_number: null })).toBe('Factura (borrador)');
    const html = renderInvoiceBody(d, { copy: true });
    expect(html).toContain('COPIA');
    expect(html).toContain('Sustituye a la factura simplificada (ticket) <b>VTA-000042</b> del 15/12/2026');
    expect(html).toContain('Fecha de la operación');
    expect(html).toContain('Lucía &lt;b&gt;Pérez&lt;/b&gt;');
    expect(html).toContain('82,64 €');
    expect(html).toContain('IVA 21 %');
    expect(renderInvoiceBody(d)).not.toContain('COPIA');
  });
});
