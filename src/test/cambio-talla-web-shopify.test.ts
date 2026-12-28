import { describe, expect, it } from 'vitest';
import {
  isWebPaidAllocation, restockedRefundLines, suggestedPaidByLine, webExchangeLineRefs, webExchangeMarker, webExchangeNoteLine,
  webExchangeOrderDiscount, type WebExchangeOrder,
} from '../../supabase/functions/_shared/shopify-core';

const money = (amount: string) => ({ shopMoney: { amount } });
const pedido = (over: Partial<WebExchangeOrder> = {}): WebExchangeOrder => ({
  id: 'gid://shopify/Order/1',
  name: '#1T7000ES',
  createdAt: '2026-12-20T10:00:00Z',
  cancelledAt: null,
  tags: [],
  taxesIncluded: true,
  currentTotalTaxSet: money('22.87'),
  lineItems: {
    nodes: [
      { id: 'gid://shopify/LineItem/1', name: 'Bota - 37', quantity: 1, refundableQuantity: 1, unfulfilledQuantity: 0, isGiftCard: false, variant: { id: 'gid://shopify/ProductVariant/37' } },
      { id: 'gid://shopify/LineItem/2', name: 'Tarjeta regalo', quantity: 1, refundableQuantity: 1, unfulfilledQuantity: 0, isGiftCard: true, variant: { id: 'gid://shopify/ProductVariant/9' } },
      { id: 'gid://shopify/LineItem/3', name: 'Bota - 38', quantity: 2, refundableQuantity: 2, unfulfilledQuantity: 1, isGiftCard: false, variant: { id: 'gid://shopify/ProductVariant/38' } },
      { id: 'gid://shopify/LineItem/4', name: 'Bota - 39', quantity: 1, refundableQuantity: 0, unfulfilledQuantity: 0, isGiftCard: false, variant: { id: 'gid://shopify/ProductVariant/39' } },
    ],
  },
  refunds: [],
  ...over,
});

describe('0073 · qué se puede cambiar de un pedido web', () => {
  it('bloquea por línea: tarjeta regalo, sin entregar y ya devuelta; lo pagado sale de suggestedRefund', () => {
    const r = webExchangeLineRefs(pedido(), new Map([['gid://shopify/LineItem/1', 89.9]]));
    expect(r.blocked).toBeNull();
    expect(r.lines.map((l) => l.blocked_reason)).toEqual([
      null,
      'Es una tarjeta regalo: no se cambia',
      'Aún no se ha entregado: no se puede cambiar en la tienda',
      'Ya está devuelto en la web',
    ]);
    expect(r.lines[0]).toMatchObject({ paid_total: 89.9, paid_quantity: 1, variant_gid: 'gid://shopify/ProductVariant/37' });
  });

  it('si Shopify no da lo pagado de una línea, no se cambia (iría a 0 €)', () => {
    const r = webExchangeLineRefs(pedido(), new Map());
    expect(r.lines[0].blocked_reason).toBe('No se ha podido leer lo pagado: vuelve a abrirlo');
    // Lo pagado de verdad a 0 € sí llega como línea: se puede cambiar.
    expect(webExchangeLineRefs(pedido(), new Map([['gid://shopify/LineItem/1', 0]])).lines[0].blocked_reason).toBeNull();
  });

  it('bloquea el pedido entero: cancelado, venta del TPV, sin IVA o con un reembolso solo de dinero', () => {
    expect(webExchangeLineRefs(pedido({ cancelledAt: '2026-12-21T00:00:00Z' }), new Map()).blocked).toBe('El pedido está cancelado');
    expect(webExchangeLineRefs(pedido({ tags: ['pymova-tpv'] }), new Map()).blocked).toContain('venta de la tienda');
    expect(webExchangeLineRefs(pedido({ currentTotalTaxSet: money('0.00') }), new Map()).blocked).toContain('sin IVA');
    const soloDinero = pedido({ refunds: [{ totalRefundedSet: money('10.00'), refundLineItems: { nodes: [] }, refundShippingLines: { nodes: [] } }] });
    expect(webExchangeLineRefs(soloDinero, new Map()).blocked).toContain('reembolso de dinero');
    expect(webExchangeLineRefs(soloDinero, new Map()).lines.every((l) => l.blocked_reason)).toBe(true);
  });

  it('el reembolso del envío o el de pares no bloquea el pedido', () => {
    const envio = pedido({ refunds: [{ totalRefundedSet: money('4.95'), refundLineItems: { nodes: [] }, refundShippingLines: { nodes: [{ subtotalAmountSet: money('4.09'), taxAmountSet: money('0.86') }] } }] });
    expect(webExchangeLineRefs(envio, new Map()).blocked).toBeNull();
    const pares = pedido({ refunds: [{ totalRefundedSet: money('89.90'), refundLineItems: { nodes: [{ quantity: 1 }] } }] });
    expect(webExchangeLineRefs(pares, new Map()).blocked).toBeNull();
  });

  it('lo pagado por línea: subtotal de suggestedRefund, más el IVA si los precios no lo incluyen', () => {
    const s = { refundLineItems: [{ lineItem: { id: 'L1' }, subtotalSet: money('82.64'), totalTaxSet: money('17.36') }] };
    expect(suggestedPaidByLine(s, true).get('L1')).toBe(82.64);
    expect(suggestedPaidByLine(s, false).get('L1')).toBe(100);
  });
});

describe('0073 · pedido de 0 € y nota del pedido web', () => {
  it('solo un reparto todo «web_order» cuenta como pagado en la web', () => {
    expect(isWebPaidAllocation([{ method: 'web_order', amount: 90 }])).toBe(true);
    expect(isWebPaidAllocation([{ method: 'web_order', amount: 50 }, { method: 'card', amount: 40 }])).toBe(false);
    expect(isWebPaidAllocation([])).toBe(false);
    expect(isWebPaidAllocation(null)).toBe(false);
  });

  it('el pedido de 0 € lleva un descuento del 100 %, con el número del pedido web (sin céntimos sueltos)', () => {
    expect(webExchangeOrderDiscount('#1T7000ES', [100.02, '45.5'])).toEqual({
      itemPercentageDiscountCode: { code: 'Cambio del pedido web #1T7000ES', percentage: 100 },
    });
    expect(webExchangeOrderDiscount('#1T7000ES', [0])).toBeNull();
  });

  it('la línea de la nota lleva su marca, las tallas y qué hacer si devuelve el par nuevo', () => {
    const id = '1234abcd-0000-4000-8000-000000000000';
    const linea = webExchangeNoteLine({
      returnId: id, returnNumber: 'DEV-0042', saleNumber: 'TPV-0100',
      lines: [{ old: 'Bota · 37', quantity: 1 }, { new: 'Bota · 41', quantity: 1 }], exchangedAt: '2026-12-28T11:00:00Z',
    });
    expect(webExchangeMarker(id)).toBe('[X-1234abcd]');
    expect(linea).toContain('[X-1234abcd] Cambiado en tienda el 28/12/2026');
    expect(linea).toContain('Bota · 37 por Bota · 41');
    expect(linea).toContain('sin «Reponer»');
  });

  it('el aviso de reembolso trae la línea del pedido para ver si ese par ya se cambió', () => {
    const l = restockedRefundLines({
      refund_line_items: [{ id: 5, line_item_id: 777, quantity: 1, restock_type: 'return', location_id: 1, line_item: { variant_id: 37 } }],
    });
    expect(l[0]?.lineItemGid).toBe('gid://shopify/LineItem/777');
  });
});
