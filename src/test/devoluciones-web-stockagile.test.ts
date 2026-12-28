import { describe, expect, it } from 'vitest';
import { refundLineSourceId, restockedRefundLines } from '../../supabase/functions/_shared/shopify-core';

// Forma del aviso refunds/create de Shopify (REST), con lo que se usa.
const linea = (o: { id: number; tipo: string; cantidad?: number; ubicacion?: number | null; variante?: number | null }) => ({
  id: o.id,
  quantity: o.cantidad ?? 1,
  restock_type: o.tipo,
  location_id: o.ubicacion === undefined ? 68634837246 : o.ubicacion,
  line_item: { variant_id: o.variante === undefined ? 52314490208599 : o.variante },
});

describe('restockedRefundLines', () => {
  it('una devolución repuesta en Tienda Valencia da un +1 en esa ubicación y esa talla', () => {
    expect(restockedRefundLines({ refund_line_items: [linea({ id: 1173725315415, tipo: 'return' })] })).toEqual([
      {
        refundLineId: '1173725315415',
        variantGid: 'gid://shopify/ProductVariant/52314490208599',
        locationGid: 'gid://shopify/Location/68634837246',
        quantity: 1,
        // 0073: sin line_item_id en el aviso, sin línea del pedido.
        lineItemGid: null,
      },
    ]);
  });

  it('las cancelaciones repuestas también cuentan', () => {
    expect(restockedRefundLines({ refund_line_items: [linea({ id: 2, tipo: 'cancel' })] })).toHaveLength(1);
  });

  it('sin reposición no hay nada que mandar (así son también los reembolsos de la caja)', () => {
    expect(restockedRefundLines({ refund_line_items: [linea({ id: 3, tipo: 'no_restock', ubicacion: null })] })).toEqual([]);
    expect(restockedRefundLines({ refund_line_items: [linea({ id: 4, tipo: 'legacy_restock' })] })).toEqual([]);
  });

  it('parcial: cada línea con su cantidad; y la de Almacén Madrid, en Madrid', () => {
    const lines = restockedRefundLines({
      refund_line_items: [
        linea({ id: 5, tipo: 'return', cantidad: 2 }),
        linea({ id: 6, tipo: 'return', ubicacion: 68978999550, variante: 1 }),
        linea({ id: 7, tipo: 'no_restock' }),
      ],
    });
    expect(lines.map((l) => [l.refundLineId, l.quantity, l.locationGid])).toEqual([
      ['5', 2, 'gid://shopify/Location/68634837246'],
      ['6', 1, 'gid://shopify/Location/68978999550'],
    ]);
  });

  it('sin ubicación, sin talla o sin cantidad no cuenta', () => {
    expect(restockedRefundLines({
      refund_line_items: [
        linea({ id: 8, tipo: 'return', ubicacion: null }),
        linea({ id: 9, tipo: 'return', variante: null }),
        linea({ id: 10, tipo: 'return', cantidad: 0 }),
      ],
    })).toEqual([]);
  });

  it('un aviso sin líneas, o que no es un reembolso, no da nada', () => {
    expect(restockedRefundLines({})).toEqual([]);
    expect(restockedRefundLines(null)).toEqual([]);
    expect(restockedRefundLines({ refund_line_items: 'x' })).toEqual([]);
  });
});

describe('refundLineSourceId', () => {
  it('el mismo aviso repetido da el mismo id (la cola no lo encola dos veces)', async () => {
    const a = await refundLineSourceId('1173725315415');
    expect(await refundLineSourceId('1173725315415')).toBe(a);
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it('otra línea da otro id', async () => {
    expect(await refundLineSourceId('1173725315416')).not.toBe(await refundLineSourceId('1173725315415'));
  });
});
