import { describe, expect, it } from 'vitest';
import { webExchangeTotal, webOrderNumberCandidates } from '@/lib/cambioTallaWeb';
import { failedCount, problemsSummary, type ShopifyProblem } from '@/lib/shopifyProblems';
import { exchangeTicketDoc, type StoredSaleRow } from '@/lib/saleTicket';

describe('0073 · buscar un pedido web en el Historial', () => {
  it('con o sin «#», en cualquier mayúscula', () => {
    expect(webOrderNumberCandidates('1t6560es')).toEqual(['#1T6560ES', '1T6560ES']);
    expect(webOrderNumberCandidates(' #1T6560ES ')).toEqual(['#1T6560ES', '1T6560ES']);
    expect(webOrderNumberCandidates('#1001')).toEqual(['#1001', '1001']);
  });

  it('un ticket de PYMOVA o un texto sin números no es un pedido', () => {
    expect(webOrderNumberCandidates('VTA-000123')).toEqual([]);
    expect(webOrderNumberCandidates('botas')).toEqual([]);
    expect(webOrderNumberCandidates('')).toEqual([]);
  });

  it('el valor en pantalla suma lo pagado por par, en céntimos', () => {
    expect(webExchangeTotal([{ unitPaid: 89.9, qty: 1 }, { unitPaid: 100.01, qty: 2 }])).toBe(289.92);
  });
});

describe('0073 · «Problemas de Shopify»', () => {
  const p = (kind: ShopifyProblem['kind'], state: ShopifyProblem['state']): ShopifyProblem => ({
    kind, state, record_id: kind, reference: null, error: null, attempts: 0, happened_at: '2026-12-28T10:00:00Z',
  });
  it('el aviso de un reembolso de un par cambiado no cuenta como fallo; la nota del pedido web sí', () => {
    const list = [p('reembolso_cambiado', 'notice'), p('cambio_web', 'failed')];
    expect(failedCount(list)).toBe(1);
    expect(problemsSummary(list)).toBe('1 cambio de pedido web no se ha procesado en Shopify');
  });
});

describe('0073 · ticket de cambio de un pedido web', () => {
  it('dice de qué pedido viene y que el dinero solo se devuelve en la web', () => {
    const venta = {
      sale_number: 'VTA-000200', created_at: '2026-12-28T11:00:00Z', payment_method: 'exchange', total: 90, tip: 0,
      cash_received: null, change_given: null, notes: null, voucher_amount: 0, clients: null, store_vouchers: null,
      sale_items: [{ product_name: 'Bota · 41', quantity: 1, unit_price: 120, total: 90, compare_at_price: null }],
      payments: [{ method: 'exchange', amount: 90 }],
    } as unknown as StoredSaleRow;
    const doc = exchangeTicketDoc(venta, {
      return_number: 'DEV-000050', total: 90, refund_method: 'exchange', sales: null, online_orders: { order_number: '#1T7000ES' },
      sale_return_items: [{ product_name: 'Bota · 37', quantity: 1, unit_price: 90, total: 90 }],
    }, 21, null);
    expect(doc.originalNumber).toBe('pedido web #1T7000ES');
    expect(doc.exchange?.webOrder).toBe('#1T7000ES');
    expect(doc.exchange?.difference).toBe(0);
  });
});
