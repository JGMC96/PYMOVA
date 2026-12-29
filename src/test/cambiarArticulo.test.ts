// 0075: «Cambiar artículo» en el TPV: importes con otro artículo (los mismos que create_exchange),
// cobro de la diferencia (como pos_check_payments), lo pagado en la web y el TICKET DE CAMBIO.
import { describe, expect, it } from 'vitest';
import { exchangeChargePlan, exchangeTotals, isGiftCardName } from '@/lib/cambioTalla';
import { webExchangeCredit, type WebOrderLine } from '@/lib/cambioTallaWeb';
import { exchangeTicketDoc, type StoredSaleRow } from '@/lib/saleTicket';
import { renderTicketBody } from '@/lib/ticket';

const linea = (o: Partial<{ quantity: number; unit_price: number; total: number; returned_quantity: number }> = {}) => ({
  quantity: 1, unit_price: 100, total: 100, returned_quantity: 0, ...o,
});

describe('importes con otro artículo', () => {
  it('más caro: al precio de hoy y la diferencia a pagar', () => {
    expect(exchangeTotals([{ line: linea(), qty: 1, newPrice: 120, other: true }]))
      .toMatchObject({ oldTotal: 100, newTotal: 120, difference: 20, otherGross: 120, otherDiscount: 0, anyOther: true });
  });

  it('más barato: la diferencia a devolver', () => {
    expect(exchangeTotals([{ line: linea(), qty: 1, newPrice: 80, other: true }])).toMatchObject({ difference: -20 });
  });

  it('con descuento a mano: baja la diferencia y cuenta para el PIN', () => {
    expect(exchangeTotals([{ line: linea(), qty: 1, newPrice: 120, other: true, discount: 15 }]))
      .toMatchObject({ newTotal: 105, difference: 5, otherGross: 120, otherDiscount: 15, newDiscount: 15 });
  });

  it('otra talla y otro artículo a la vez: la talla, al precio pagado', () => {
    const t = exchangeTotals([
      { line: linea({ total: 90 }), qty: 1, newPrice: 100 },
      { line: linea(), qty: 1, newPrice: 120, other: true },
    ]);
    expect(t).toMatchObject({ oldTotal: 190, newTotal: 210, difference: 20, otherGross: 120 });
  });

  it('pedido web: el valor del par viene ya calculado', () => {
    expect(exchangeTotals([{ credit: 100, qty: 1, newPrice: 120, other: true }])).toMatchObject({ oldTotal: 100, difference: 20 });
  });

  it('las tarjetas regalo no se dan en un cambio', () => {
    expect(isGiftCardName('Tarjeta regalo 50 €')).toBe(true);
    expect(isGiftCardName('GIFT CARD')).toBe(true);
    expect(isGiftCardName('Bota Denia')).toBe(false);
  });
});

describe('cobro de la diferencia', () => {
  const sin = { voucher: null, mode: 'card' as const, cashPart: null, cashReceived: null };

  it('una sola forma', () => {
    expect(exchangeChargePlan(20, sin)).toMatchObject({ payments: [{ method: 'card', amount: 20 }], voucherAmount: 0, error: null });
  });

  it('vale y el resto en efectivo, con lo entregado y el cambio', () => {
    const p = exchangeChargePlan(20, { voucher: { code: 'VALE-1', amount: 5 }, mode: 'cash', cashPart: null, cashReceived: 20 });
    expect(p).toMatchObject({
      voucherCode: 'VALE-1', voucherAmount: 5, payments: [{ method: 'cash', amount: 15 }], cashDue: 15, cashReceived: 20, change: 5, error: null,
    });
  });

  it('el vale lo paga todo: sin más formas de pago', () => {
    expect(exchangeChargePlan(20, { ...sin, voucher: { code: 'VALE-1', amount: 30 } })).toMatchObject({ voucherAmount: 20, payments: [] });
  });

  it('pago mixto: efectivo y el resto con tarjeta; si no cuadra, error', () => {
    expect(exchangeChargePlan(20, { ...sin, mode: 'mixed', cashPart: 8 })).toMatchObject({
      payments: [{ method: 'cash', amount: 8 }, { method: 'card', amount: 12 }], error: null,
    });
    expect(exchangeChargePlan(20, { ...sin, mode: 'mixed', cashPart: 20 }).error).toMatch(/pago mixto/);
  });

  it('entregado menos que la parte en efectivo: error', () => {
    expect(exchangeChargePlan(20, { ...sin, mode: 'cash', cashReceived: 10 }).error).toMatch(/entregado/);
  });
});

describe('lo pagado en la web', () => {
  const l: WebOrderLine = {
    line_gid: 'gid://shopify/LineItem/1', product_name: 'Bota · 38', quantity: 3, exchanged: 0, available: 3,
    unit_paid: 33.33, paid_total: 100, paid_quantity: 3, variant_id: 'v', product_id: 'p', blocked_reason: null,
  };

  it('igual que la RPC: con lo pagado exacto, no con el precio redondeado', () => {
    expect(webExchangeCredit(l, 2)).toBe(66.67);
    expect(webExchangeCredit({ ...l, exchanged: 2 }, 1)).toBe(33.33);
    // Sin el dato nuevo (función anterior), con el precio por unidad.
    expect(webExchangeCredit({ ...l, paid_total: undefined, paid_quantity: undefined }, 2)).toBe(66.66);
  });
});

describe('TICKET DE CAMBIO con otro artículo', () => {
  const venta: StoredSaleRow = {
    sale_number: 'VTA-000300', created_at: '2026-12-29T10:00:00Z', payment_method: 'mixed', total: 120, tip: 0,
    cash_received: 20, change_given: 10, notes: 'Cambio del ticket VTA-000100', voucher_amount: 5, clients: null,
    store_vouchers: { code: 'VALE-1' },
    payments: [{ method: 'exchange', amount: 100 }, { method: 'cash', amount: 10 }, { method: 'card', amount: 5 }],
    sale_items: [{ product_name: 'Sandalia · 38', quantity: 1, unit_price: 120, total: 120 }],
  };
  const devolucion = {
    return_number: 'DEV-000060', total: 100, refund_method: 'exchange', sales: { sale_number: 'VTA-000100' },
    sale_return_items: [{ product_name: 'Bota · 38', quantity: 1, unit_price: 100, total: 100 }],
  };

  it('la diferencia pagada con vale, efectivo y tarjeta sale desglosada', () => {
    const doc = exchangeTicketDoc(venta, devolucion, 21, null);
    expect(doc.exchange?.differencePayments).toEqual([
      { method: 'store_credit', amount: 5 }, { method: 'cash', amount: 10 }, { method: 'card', amount: 5 },
    ]);
    const html = renderTicketBody({ name: 'Tienda' }, doc);
    expect(html).toContain('Sandalia · 38');
    expect(html).toContain('Total artículo nuevo');
    expect(html).toContain('Pago vale');
    expect(html).toContain('Pago efectivo');
    expect(html).toContain('Pago tarjeta');
  });

  it('con una sola forma, como antes', () => {
    const doc = exchangeTicketDoc(
      { ...venta, voucher_amount: 0, store_vouchers: null, payments: [{ method: 'exchange', amount: 100 }, { method: 'card', amount: 20 }] },
      devolucion, 21, null,
    );
    expect(doc.exchange).toMatchObject({ differenceMethod: 'card', differencePayments: null });
  });
});
