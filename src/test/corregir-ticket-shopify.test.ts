// 0071: «Corregir ticket» en Shopify. El pedido no cambia sus cobros: lleva la etiqueta «Pago
// corregido» y una línea en la nota con una marca, para que un reintento no la repita. Si los
// cobros del pedido ya cuadran con la forma de pago actual, no hace falta aviso.
import { describe, expect, it } from 'vitest';
import {
  appendCorrectionNote, correctionMarker, expectedSaleTransactions, orderPaymentsMatch, paymentCorrectionNoteLine,
  paymentSummary, planRefundTransactions, posRefundInput, type ShopifyOrderTransaction,
} from '../../supabase/functions/_shared/shopify-core';

const cobro = (id: string, gateway: string, amount: number): ShopifyOrderTransaction => ({
  id, kind: 'SALE', status: 'SUCCESS', gateway, amountSet: { shopMoney: { amount: amount.toFixed(2) } },
});
const ID = '1a2b3c4d-5e6f-7a8b-9c0d-112233445566';

describe('nota del pedido para un pago corregido', () => {
  it('resume la forma de pago, con la tarjeta primero', () => {
    expect(paymentSummary({ method: 'cash', parts: [{ method: 'cash', amount: 100 }] })).toBe('efectivo 100,00 €');
    expect(paymentSummary({ method: 'mixed', parts: [{ method: 'cash', amount: 20 }, { method: 'card', amount: '100' }] }))
      .toBe('tarjeta 100,00 € + efectivo 20,00 €');
    expect(paymentSummary({ method: 'card', parts: [] })).toBe('tarjeta');
  });

  it('la línea lleva marca, fecha de Madrid, ticket, antes y después y el motivo', () => {
    const line = paymentCorrectionNoteLine({
      correctionId: ID,
      saleNumber: 'VTA-000123',
      oldValue: { method: 'cash', parts: [{ method: 'cash', amount: 100 }] },
      newValue: { method: 'card', parts: [{ method: 'card', amount: 100 }] },
      // 23:30 UTC del 27/12 ya es 28/12 en Madrid
      correctedAt: '2026-12-27T23:30:00Z',
      reason: '  Se marcó   efectivo\ny era tarjeta ',
    });
    expect(line).toBe(
      '[C-1a2b3c4d] Pago corregido en PYMOVA el 28/12/2026 (VTA-000123): de efectivo 100,00 € a tarjeta 100,00 €. '
      + 'Motivo: Se marcó efectivo y era tarjeta. Los cobros de este pedido no cambian.',
    );
    expect(correctionMarker(ID)).toBe('[C-1a2b3c4d]');
  });

  it('se añade al final de la nota y no se repite en un reintento', () => {
    const marker = correctionMarker(ID);
    const line = `${marker} Pago corregido`;
    expect(appendCorrectionNote(null, line, marker)).toBe(line);
    expect(appendCorrectionNote('Venta en tienda Pymova VTA-1  ', line, marker)).toBe(`Venta en tienda Pymova VTA-1\n${line}`);
    expect(appendCorrectionNote(`Venta\n${line}`, line, marker)).toBeNull();
  });
});

describe('¿hace falta avisar?', () => {
  it('no, si los cobros del pedido ya son los de la forma de pago actual', () => {
    expect(orderPaymentsMatch([cobro('1', 'Tarjeta', 100)], expectedSaleTransactions(100, 0, [{ method: 'card', amount: 100 }]))).toBe(true);
    // Dos cobros de la misma pasarela cuentan juntos; los reembolsos y los fallidos no cuentan.
    expect(orderPaymentsMatch(
      [cobro('1', 'Tarjeta', 70), cobro('2', 'Tarjeta', 30), { ...cobro('3', 'Efectivo', 5), status: 'FAILURE' }],
      expectedSaleTransactions(100, 0, [{ method: 'card', amount: 100 }]),
    )).toBe(true);
    expect(orderPaymentsMatch(
      [cobro('1', 'Tarjeta', 100), cobro('2', 'Efectivo', 20)],
      expectedSaleTransactions(120, 0, [{ method: 'cash', amount: 20 }, { method: 'card', amount: 100 }]),
    )).toBe(true);
  });

  it('sí, si el pedido cobró con otra pasarela u otro reparto', () => {
    expect(orderPaymentsMatch([cobro('1', 'Efectivo', 100)], expectedSaleTransactions(100, 0, [{ method: 'card', amount: 100 }]))).toBe(false);
    expect(orderPaymentsMatch(
      [cobro('1', 'Tarjeta', 70), cobro('2', 'Efectivo', 50)],
      expectedSaleTransactions(120, 0, [{ method: 'card', amount: 100 }, { method: 'cash', amount: 20 }]),
    )).toBe(false);
    expect(orderPaymentsMatch(
      [cobro('1', 'Tarjeta', 100), cobro('2', 'Efectivo', 20)],
      expectedSaleTransactions(120, 0, [{ method: 'card', amount: 120 }]),
    )).toBe(false);
  });
});

describe('reembolso después de un pago corregido', () => {
  it('el reparto flexible va contra los cobros que tiene el pedido, y la nota lo dice', () => {
    // Pedido cobrado en efectivo; en PYMOVA se corrigió a tarjeta y luego se devolvió con tarjeta.
    const plan = planRefundTransactions([cobro('1', 'Efectivo', 100)], 100, 'Tarjeta');
    expect(plan).toEqual([{ parentId: '1', gateway: 'Efectivo', amount: 100 }]);
    const input = posRefundInput({
      orderGid: 'gid://shopify/Order/1', returnNumber: 'DEV-1', sellerFirstName: null, reason: 'Cambio de talla',
      lines: [], transactions: plan, exchangeSaleNumber: 'VTA-2', paymentCorrectedAt: '2026-12-27T10:00:00Z',
    });
    expect(input.note).toBe('Cambio de talla en tienda Pymova DEV-1 → VTA-2 — Reparto según los cobros del pedido (pago corregido el 27/12)');
  });
});
