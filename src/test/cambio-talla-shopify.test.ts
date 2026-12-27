// 0070: el cambio de talla en Shopify. El reembolso del par devuelto va en el pedido original y el
// pedido nuevo cobra con las mismas pasarelas (reparto guardado en la base de datos). Ninguna línea
// del reembolso repone stock: lo mueve la cola de envíos.
import { describe, expect, it } from 'vitest';
import {
  EXCHANGE_TAG, exchangeSaleTransactions, planExchangeRefundTransactions, posRefundInput, type ShopifyOrderTransaction, exchangePartsMatch} from '../../supabase/functions/_shared/shopify-core';
import { sellerFirstName } from '../../supabase/functions/_shared/seller-name';

const cobro = (id: string, gateway: string, amount: number): ShopifyOrderTransaction => ({
  id, kind: 'SALE', status: 'SUCCESS', gateway, amountSet: { shopMoney: { amount: amount.toFixed(2) } },
});
const reembolso = (parent: string, gateway: string, amount: number): ShopifyOrderTransaction => ({
  id: `r-${parent}-${amount}`, kind: 'REFUND', status: 'SUCCESS', gateway, amountSet: { shopMoney: { amount: amount.toFixed(2) } },
  parentTransaction: { id: parent },
});

describe('cobros del pedido de una venta de cambio', () => {
  it('sin diferencia: el valor devuelto con la pasarela del ticket original', () => {
    expect(exchangeSaleTransactions([{ method: 'card', amount: 100 }], [{ method: 'exchange', amount: 100 }]))
      .toEqual([{ gateway: 'Tarjeta', amount: 100 }]);
  });

  it('con diferencia cobrada: la del ticket original y la diferencia con su forma; nunca «exchange»', () => {
    expect(exchangeSaleTransactions(
      [{ method: 'card', amount: 100 }],
      [{ method: 'exchange', amount: 100 }, { method: 'cash', amount: 20 }],
    )).toEqual([{ gateway: 'Tarjeta', amount: 100 }, { gateway: 'Efectivo', amount: 20 }]);
  });

  it('junta la misma pasarela y respeta el vale y la tarjeta regalo del ticket original', () => {
    expect(exchangeSaleTransactions(
      [{ method: 'card', amount: 60 }, { method: 'store_credit', amount: '40.00' }],
      [{ method: 'exchange', amount: 100 }, { method: 'card', amount: 16 }],
    )).toEqual([{ gateway: 'Tarjeta', amount: 76 }, { gateway: 'Vale de tienda', amount: 40 }]);
    expect(exchangeSaleTransactions([{ method: 'gift_card', amount: 80 }], [])).toEqual([{ gateway: 'Tarjeta regalo', amount: 80 }]);
  });

  it('sin reparto ni cobros (venta de 0 €), sin transacciones', () => {
    expect(exchangeSaleTransactions(null, [{ method: 'exchange', amount: 0 }])).toEqual([]);
  });
});

describe('reembolso de la devolución de un cambio', () => {
  it('cada parte del reparto va a su pasarela', () => {
    const tx = [cobro('t', 'Tarjeta', 70), cobro('e', 'Efectivo', 50)];
    expect(planExchangeRefundTransactions(tx, [{ method: 'cash', amount: 50 }, { method: 'card', amount: 70 }]))
      .toEqual([{ parentId: 't', gateway: 'Tarjeta', amount: 70 }, { parentId: 'e', gateway: 'Efectivo', amount: 50 }]);
  });

  it('descuenta lo ya reembolsado y usa varios cobros de la misma pasarela', () => {
    const tx = [cobro('t1', 'Tarjeta', 50), cobro('t2', 'Tarjeta', 50), reembolso('t1', 'Tarjeta', 30)];
    expect(planExchangeRefundTransactions(tx, [{ method: 'card', amount: 60 }]))
      .toEqual([{ parentId: 't1', gateway: 'Tarjeta', amount: 20 }, { parentId: 't2', gateway: 'Tarjeta', amount: 40 }]);
  });

  it('si una parte no cabe en su pasarela, falla con un error claro y no reparte de otra forma', () => {
    const tx = [cobro('t', 'Tarjeta', 100), cobro('v', 'Vale de tienda', 50), reembolso('t', 'Tarjeta', 80)];
    expect(() => planExchangeRefundTransactions(tx, [{ method: 'card', amount: 60 }]))
      .toThrow('El pedido original no tiene cobro de «Tarjeta» para reembolsar 40.00 € del cambio');
  });

  it('ticket con tarjeta regalo: el reembolso va contra el cobro manual «Tarjeta regalo»', () => {
    const tx = [cobro('g', 'Tarjeta regalo', 120)];
    expect(planExchangeRefundTransactions(tx, [{ method: 'gift_card', amount: 120 }]))
      .toEqual([{ parentId: 'g', gateway: 'Tarjeta regalo', amount: 120 }]);
  });

  it('ignora los cobros fallidos', () => {
    const tx = [{ ...cobro('x', 'Tarjeta', 100), status: 'FAILURE' }, cobro('t', 'Tarjeta', 100)];
    expect(planExchangeRefundTransactions(tx, [{ method: 'card', amount: 100 }])).toEqual([{ parentId: 't', gateway: 'Tarjeta', amount: 100 }]);
  });
});

describe('comprobación de las partes de un cambio', () => {
  it('acepta las partes que suman el total, con un céntimo de margen', () => {
    expect(exchangePartsMatch([{ amount: 70 }, { amount: '50.00' }], 120)).toBe(true);
    expect(exchangePartsMatch([{ amount: 33.33 }, { amount: 33.33 }, { amount: 33.33 }], 100)).toBe(true);
  });

  it('rechaza las partes que no suman el total', () => {
    expect(exchangePartsMatch([{ amount: 70 }], 120)).toBe(false);
    expect(exchangePartsMatch([{ amount: 100 }, { amount: 30 }], 120)).toBe(false);
    expect(exchangePartsMatch(null, 20)).toBe(false);
    expect(exchangePartsMatch([], 0)).toBe(true);
  });
});

describe('entrada de refundCreate', () => {
  it('un cambio: todas las líneas NO_RESTOCK, nota con el ticket nuevo y solo el nombre de pila', () => {
    const input = posRefundInput({
      orderGid: 'gid://shopify/Order/1',
      returnNumber: 'DEV-000123',
      sellerFirstName: sellerFirstName('María José García López'),
      reason: EXCHANGE_TAG,
      lines: [{ lineItemId: 'l1', quantity: 1 }, { lineItemId: 'l2', quantity: 2 }],
      transactions: [{ parentId: 't', gateway: 'Tarjeta', amount: 100 }],
      exchangeSaleNumber: 'VTA-000456',
    });
    const conDiferencia = posRefundInput({
      orderGid: 'gid://shopify/Order/1', returnNumber: 'DEV-000125', sellerFirstName: null, reason: EXCHANGE_TAG,
      lines: [{ lineItemId: 'l1', quantity: 1 }], transactions: [], exchangeSaleNumber: 'VTA-000457',
      exchangeDifference: { amount: 20, method: 'cash' },
    });
    expect(conDiferencia.note).toBe('Cambio de talla en tienda Pymova DEV-000125 → VTA-000457 — Diferencia de 20.00 € devuelta en efectivo');
    expect(input.refundLineItems).toEqual([
      { lineItemId: 'l1', quantity: 1, restockType: 'NO_RESTOCK' },
      { lineItemId: 'l2', quantity: 2, restockType: 'NO_RESTOCK' },
    ]);
    expect(input.note).toBe('Cambio de talla en tienda Pymova DEV-000123 → VTA-000456 — Atendido por María José');
    expect(input.notify).toBe(false);
    expect(input.transactions).toEqual([
      { orderId: 'gid://shopify/Order/1', parentId: 't', kind: 'REFUND', gateway: 'Tarjeta', amount: '100.00' },
    ]);
    expect(JSON.stringify(input)).not.toContain('López');
  });

  it('una devolución normal sigue igual, con su motivo', () => {
    const input = posRefundInput({
      orderGid: 'gid://shopify/Order/1', returnNumber: 'DEV-000124', sellerFirstName: 'Ana', reason: 'Talla',
      lines: [{ lineItemId: 'l1', quantity: 1 }], transactions: [],
    });
    expect(input.note).toBe('Devolución en tienda Pymova DEV-000124 — Atendido por Ana — Talla');
    expect(input).not.toHaveProperty('transactions');
    expect((input.refundLineItems as { restockType: string }[]).every((l) => l.restockType === 'NO_RESTOCK')).toBe(true);
  });
});
