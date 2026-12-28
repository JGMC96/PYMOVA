// 0070: importes del cambio de talla en el TPV (los mismos que create_size_exchange) y su ticket.
import { describe, expect, it } from 'vitest';
import {
  defaultDifferenceMethod, exchangeCredit, exchangeTotals, isLateExchange, sortSizes,
} from '@/lib/cambioTalla';
import { exchangeTicketDoc, type StoredSaleRow } from '@/lib/saleTicket';
import { renderTicketBody, giftTicketDoc } from '@/lib/ticket';

const linea = (o: Partial<{ quantity: number; unit_price: number; total: number; returned_quantity: number }> = {}) => ({
  quantity: 1, unit_price: 100, total: 100, returned_quantity: 0, ...o,
});

describe('importes del cambio', () => {
  it('mismo precio: sin diferencia', () => {
    expect(exchangeTotals([{ line: linea(), qty: 1, newPrice: 100 }])).toMatchObject({ oldTotal: 100, newTotal: 100, difference: 0 });
  });

  it('0072: la talla más cara sale al precio pagado; el resto es descuento', () => {
    const t = exchangeTotals([{ line: linea({ total: 80 }), qty: 1, newPrice: 120 }]);
    expect(t).toMatchObject({ oldTotal: 80, newTotal: 80, difference: 0, dearer: false, kept: false, newGross: 120, newDiscount: 40 });
  });

  it('0072: si hoy cuesta menos (rebajas), la línea va a lo pagado y no se devuelve nada', () => {
    const t = exchangeTotals([{ line: linea({ unit_price: 120, total: 120 }), qty: 1, newPrice: 100 }]);
    expect(t).toMatchObject({ oldTotal: 120, newTotal: 120, difference: 0, newGross: 120, newDiscount: 0 });
  });

  it('0072: varias unidades con céntimos: el precio por unidad redondea hacia arriba y el descuento cubre el céntimo', () => {
    const t = exchangeTotals([{ line: linea({ quantity: 2, unit_price: 140, total: 263.51 }), qty: 2, newPrice: 100 }]);
    expect(t).toMatchObject({ oldTotal: 263.51, newTotal: 263.51, difference: 0, newGross: 263.52, newDiscount: 0.01 });
  });

  it('el valor devuelto reparte los céntimos como una devolución', () => {
    const l = linea({ quantity: 3, unit_price: 33.34, total: 100 });
    expect(exchangeCredit(l, 1)).toBe(33.33);
    expect(exchangeCredit({ ...l, returned_quantity: 1 }, 1)).toBe(33.34);
    expect(exchangeCredit({ ...l, returned_quantity: 2 }, 1)).toBe(33.33);
  });

  it('plazo y orden de tallas', () => {
    const hoy = new Date('2026-12-27T12:00:00Z');
    expect(isLateExchange('2026-11-20T12:00:00Z', 30, hoy)).toBe(true);
    expect(isLateExchange('2026-12-01T12:00:00Z', 30, hoy)).toBe(false);
    expect(sortSizes([{ name: '40' }, { name: '38,5' }, { name: '9' }, { name: '38' }]).map((s) => s.name)).toEqual(['9', '38', '38,5', '40']);
  });

  it('la forma de la diferencia: la del ticket si vale; con tarjeta regalo, efectivo', () => {
    expect(defaultDifferenceMethod('charge', 'card', null)).toBe('card');
    expect(defaultDifferenceMethod('refund', 'store_credit', null)).toBe('store_credit');
    expect(defaultDifferenceMethod('charge', 'store_credit', null)).toBe('cash');
    expect(defaultDifferenceMethod('refund', 'mixed', [{ method: 'card', amount: 70 }, { method: 'cash', amount: 50 }])).toBe('card');
    expect(defaultDifferenceMethod('refund', 'gift_card', [{ method: 'gift_card', amount: 120 }])).toBe('cash');
  });
});

describe('TICKET DE CAMBIO', () => {
  const venta: StoredSaleRow = {
    sale_number: 'VTA-000200', created_at: '2026-12-27T10:00:00Z', payment_method: 'mixed', total: 120, tip: 0,
    cash_received: 50, change_given: 30, notes: 'Cambio de talla del ticket VTA-000100', voucher_amount: 0, clients: null,
    store_vouchers: null,
    payments: [{ method: 'exchange', amount: 100 }, { method: 'cash', amount: 20 }],
    sale_items: [{ product_name: 'Bota · 41', quantity: 1, unit_price: 120, total: 120 }],
  };
  const devolucion = {
    return_number: 'DEV-000050', total: 100, refund_method: 'exchange', sales: { sale_number: 'VTA-000100' },
    sale_return_items: [{ product_name: 'Bota · 38', quantity: 1, unit_price: 100, total: 100 }],
  };

  it('un solo papel: lo devuelto, lo que se lleva y la diferencia cobrada', () => {
    const doc = exchangeTicketDoc(venta, devolucion, 21, 'Lucía Pérez Gil');
    expect(doc.kind).toBe('exchange');
    expect(doc.exchange).toMatchObject({ returnNumber: 'DEV-000050', returnedTotal: 100, difference: 20, differenceMethod: 'cash' });
    const html = renderTicketBody({ name: 'Tienda' }, doc);
    expect(html).toContain('TICKET DE CAMBIO');
    expect(html).toContain('VTA-000100');
    expect(html).toContain('Bota · 38');
    expect(html).toContain('Bota · 41');
    expect(html).toContain('A PAGAR');
    expect(html).toContain('Lucía');
    expect(html).not.toContain('Pérez');
  });

  it('diferencia devuelta en vale: sale el vale', () => {
    const doc = exchangeTicketDoc(
      { ...venta, total: 100, payment_method: 'exchange', payments: [{ method: 'exchange', amount: 100 }], cash_received: null, change_given: null },
      { ...devolucion, total: 120, refund_method: 'store_credit', store_vouchers: [{ code: 'VALE-1', initial_amount: 20, expires_at: null }] },
      21, null,
    );
    expect(doc.exchange).toMatchObject({ difference: -20, differenceMethod: 'store_credit' });
    const html = renderTicketBody({ name: 'Tienda' }, doc);
    expect(html).toContain('A DEVOLVER');
    expect(html).toContain('VALE DE TIENDA');
  });

  it('el ticket regalo de un cambio solo lleva la talla nueva, sin importes', () => {
    const regalo = giftTicketDoc(exchangeTicketDoc(venta, devolucion, 21, null));
    expect(regalo.lines).toEqual([{ name: 'Bota · 41', quantity: 1, unitPrice: 0, total: 0 }]);
  });
});
