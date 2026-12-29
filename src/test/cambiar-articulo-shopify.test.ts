// 0075: «Cambiar artículo» hacia Shopify (revisión del chat de Shopify, 29/12). Lo pagado en la web
// va siempre como descuento y nunca como cobro; el pedido queda en lo cobrado en caja, con el IVA
// solo de eso; lo pagado con vale cuenta en los cobros del cambio; y el reembolso de un reparto
// mixto solo devuelve la parte de dinero.
import { describe, expect, it } from 'vitest';
import {
  exchangePartsMatch, exchangeSaleTransactions, moneyAllocation, planExchangeRefundTransactions, posSaleTransactions,
  webExchangeOrderPricing, webOrderPart, type ShopifyOrderTransaction,
} from '../../supabase/functions/_shared/shopify-core';

const r2 = (n: number) => Math.round(n * 100) / 100;

describe('parte pagada en la web', () => {
  it('se separa del dinero en cualquier orden del reparto', () => {
    const reparto = [{ method: 'card', amount: 20 }, { method: 'web_order', amount: 100 }];
    expect(webOrderPart(reparto)).toBe(100);
    expect(moneyAllocation(reparto)).toEqual([{ method: 'card', amount: 20 }]);
    expect(webOrderPart([{ method: 'card', amount: 100 }])).toBe(0);
    expect(webOrderPart(null)).toBe(0);
    expect(moneyAllocation([{ method: 'web_order', amount: 90 }])).toEqual([]);
  });
});

describe('pedido de un cambio con parte web', () => {
  it('web 100 → 120: descuento fijo de 100, pedido de 20 y el IVA solo de los 20 (3,47 €)', () => {
    const r = webExchangeOrderPricing({ orderNumber: '#1T7000ES', lines: [{ total: 120, quantity: 1 }], charged: 20, ratePercent: 21 });
    expect(r.discount).toEqual({ itemFixedDiscountCode: { code: 'Cambio del pedido web #1T7000ES', amount: 100 } });
    expect(r.taxes).toEqual([3.47]);
  });

  it('sin cobro en caja: el 100 % de la 0073 y sin IVA', () => {
    const r = webExchangeOrderPricing({ orderNumber: '#1T7000ES', lines: [{ total: 100, quantity: 1 }], charged: 0, ratePercent: 21 });
    expect(r.discount).toEqual({ itemPercentageDiscountCode: { code: 'Cambio del pedido web #1T7000ES', percentage: 100 } });
    expect(r.taxes).toEqual([0]);
  });

  it('varias líneas y unidades con céntimos: el total del pedido es siempre lo cobrado', () => {
    // 2 × 50,005 se manda a 50,01 por unidad: 100,02 de bruto; más una línea de 45,50.
    const lines = [{ total: 100.01, quantity: 2 }, { total: 45.5, quantity: 1 }];
    const charged = 30.33;
    const r = webExchangeOrderPricing({ orderNumber: '#1', lines, charged, ratePercent: 21 });
    const bruto = 50.01 * 2 + 45.5;
    const d = r.discount as { itemFixedDiscountCode: { amount: number } };
    expect(r2(bruto - d.itemFixedDiscountCode.amount)).toBe(charged);
    // El IVA suma el de lo cobrado.
    expect(r2(r.taxes.reduce((a, b) => a + b, 0))).toBe(r2(charged - r2(charged / 1.21)));
    expect(r.taxes.every((t) => t >= 0)).toBe(true);
  });
});

describe('cobros de un cambio con vale', () => {
  it('diferencia pagada con vale: el reparto y el vale suman el total', () => {
    const partes = exchangeSaleTransactions([{ method: 'card', amount: 100 }], [{ method: 'exchange', amount: 100 }]);
    expect(exchangePartsMatch(partes, 120)).toBe(false);
    expect(exchangePartsMatch(partes, 120, 20)).toBe(true);
    expect(posSaleTransactions(120, 20, partes)).toEqual([
      { gateway: 'Vale de tienda', amount: 20 },
      { gateway: 'Tarjeta', amount: 100 },
    ]);
  });

  it('vale y tarjeta a la vez', () => {
    const partes = exchangeSaleTransactions(
      [{ method: 'cash', amount: 100 }],
      [{ method: 'exchange', amount: 100 }, { method: 'card', amount: 15 }],
    );
    expect(exchangePartsMatch(partes, 120, 5)).toBe(true);
    expect(posSaleTransactions(120, 5, partes)).toEqual([
      { gateway: 'Vale de tienda', amount: 5 },
      { gateway: 'Efectivo', amount: 100 },
      { gateway: 'Tarjeta', amount: 15 },
    ]);
  });

  it('cambio web con 20 cobrados con tarjeta: solo la tarjeta va como cobro', () => {
    const reparto = [{ method: 'web_order', amount: 100 }];
    const partes = exchangeSaleTransactions(moneyAllocation(reparto), [{ method: 'exchange', amount: 100 }, { method: 'card', amount: 20 }]);
    const cobrado = 120 - webOrderPart(reparto);
    expect(exchangePartsMatch(partes, cobrado)).toBe(true);
    expect(posSaleTransactions(cobrado, 0, partes)).toEqual([{ gateway: 'Tarjeta', amount: 20 }]);
  });
});

describe('reembolso de un reparto mixto', () => {
  const tx = (id: string, gateway: string, amount: string): ShopifyOrderTransaction => ({
    id, kind: 'SALE', status: 'SUCCESS', gateway, amountSet: { shopMoney: { amount } }, parentTransaction: null,
  });

  it('al volver a cambiar el par de un cambio web, solo se reembolsa la parte de caja', () => {
    // Pedido de la venta: 20 con tarjeta (los 100 de la web fueron descuento).
    const reparto = [{ method: 'card', amount: 20 }, { method: 'web_order', amount: 100 }];
    expect(planExchangeRefundTransactions([tx('t1', 'Tarjeta', '20.00')], moneyAllocation(reparto))).toEqual([
      { parentId: 't1', gateway: 'Tarjeta', amount: 20 },
    ]);
    // Con el reparto entero buscaría un cobro «web_order» que no existe.
    expect(() => planExchangeRefundTransactions([tx('t1', 'Tarjeta', '20.00')], reparto)).toThrow(/web_order/);
  });
});
