// Cancelar un pedido web: aviso con lo que va a pasar, PIN y Shopify primero.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import {
  CANCEL_MUTATION, cancelShopifyOrder, type CancelOrderDeps,
} from '../../supabase/functions/_shared/shopify-cancel';
import { canCancelOrder, cancelConsequences, cancelRefunds } from '@/lib/cancelOrder';

const mocks = vi.hoisted(() => ({
  rpc: vi.fn(),
  invoke: vi.fn(),
  authorize: vi.fn(),
  orders: [] as unknown[],
  requiresSeller: true,
}));

vi.mock('@/integrations/supabase/client', () => {
  const query = {
    select: () => query, eq: () => query, order: () => query, limit: () => query, maybeSingle: async () => ({ data: null, error: null }),
    then: (resolve: (v: unknown) => void) => resolve({ data: mocks.orders, error: null }),
  };
  return { supabase: { from: () => query, rpc: mocks.rpc, functions: { invoke: mocks.invoke } } };
});
vi.mock('@/contexts/BusinessContext', () => ({ useBusiness: () => ({ activeBusinessId: 'negocio' }) }));
vi.mock('@/contexts/SellerSessionContext', () => ({
  useSellerSession: () => ({ authorize: mocks.authorize, requiresSeller: mocks.requiresSeller }),
}));
vi.mock('@/hooks/useSalesAccess', () => ({ useCanSeeSales: () => ({ canSeeSales: false }) }));
vi.mock('@/lib/shopifyStockPush', () => ({ pushShopifyStock: vi.fn() }));

import { EcommercePanel } from '@/components/retail/EcommercePanel';

const pedido = (extra: Record<string, unknown> = {}) => ({
  id: 'p1', order_number: '#1T1', source: 'shopify', customer_name: 'Ana', customer_email: null, status: 'accepted',
  payment_status: 'paid', total: 88.2, created_at: '2026-12-28T10:00:00Z', online_order_items: [], ...extra,
});

describe('cancelar en Shopify (servidor)', () => {
  const estado = (extra: Record<string, unknown> = {}) => ({
    cancelledAt: null, displayFinancialStatus: 'PAID', displayFulfillmentStatus: 'UNFULFILLED', ...extra,
  });
  const montar = (estados: unknown[], opts: { pin?: { name: string | null } | null; errores?: string[] } = {}) => {
    const pasos: string[] = [];
    const variables: Record<string, unknown>[] = [];
    let i = 0;
    const deps: CancelOrderDeps = {
      graphql: async <T,>(query: string, vars: Record<string, unknown>) => {
        if (query === CANCEL_MUTATION) {
          pasos.push('cancelar');
          variables.push(vars);
          return { orderCancel: { orderCancelUserErrors: (opts.errores ?? []).map((message) => ({ message })) } } as T;
        }
        pasos.push('leer');
        const order = estados[Math.min(i++, estados.length - 1)];
        if (order instanceof Error) throw order;
        return { order } as T;
      },
      consumeAuthorization: async () => {
        pasos.push('pin');
        return opts.pin === undefined ? { name: 'Luis' } : opts.pin;
      },
      wait: async () => {},
    };
    return { deps, pasos, variables };
  };

  it('gasta el PIN antes de cancelar, reembolsa y deja escrito quién autoriza', async () => {
    const m = montar([estado(), estado(), estado({ cancelledAt: '2026-12-28T10:00:00Z' })]);
    expect(await cancelShopifyOrder({ orderId: 'o', refund: true }, m.deps)).toEqual({ confirmed: true });
    expect(m.pasos).toEqual(['leer', 'pin', 'cancelar', 'leer', 'leer']);
    expect(m.variables[0]).toEqual({
      orderId: 'o', refundMethod: { originalPaymentMethodsRefund: true }, staffNote: 'Cancelado desde PYMOVA · Autoriza: Luis',
    });
  });

  it('sin PIN válido no cancela ni devuelve nada', async () => {
    const m = montar([estado()], { pin: null });
    await expect(cancelShopifyOrder({ orderId: 'o', refund: true }, m.deps)).rejects.toMatchObject({ status: 403 });
    expect(m.pasos).not.toContain('cancelar');
  });

  it('no cancela lo ya enviado, ni si el pago no es el que decía el aviso; y no gasta el PIN', async () => {
    for (const [o, refund] of [
      [estado({ displayFulfillmentStatus: 'FULFILLED' }), true],
      [estado({ displayFulfillmentStatus: 'PARTIALLY_FULFILLED' }), true],
      [estado({ displayFinancialStatus: 'PARTIALLY_REFUNDED' }), true],
      [estado(), false],
    ] as const) {
      const m = montar([o]);
      await expect(cancelShopifyOrder({ orderId: 'o', refund }, m.deps)).rejects.toMatchObject({ status: 409 });
      expect(m.pasos).toEqual(['leer']);
    }
  });

  it('si ya estaba cancelado no vuelve a cancelar; si Shopify lo rechaza, lo dice', async () => {
    const ya = montar([estado({ cancelledAt: '2026-12-28T10:00:00Z' })]);
    expect(await cancelShopifyOrder({ orderId: 'o', refund: true }, ya.deps)).toEqual({ confirmed: true });
    expect(ya.pasos).toEqual(['leer']);
    const no = montar([estado()], { errores: ['Order has active returns'] });
    await expect(cancelShopifyOrder({ orderId: 'o', refund: true }, no.deps)).rejects.toThrow('Order has active returns');
  });

  it('si Shopify tarda o falla la comprobación, no lo da por fallido', async () => {
    const lento = montar([estado()]);
    expect(await cancelShopifyOrder({ orderId: 'o', refund: true }, lento.deps)).toEqual({ confirmed: false });
    const corte = montar([estado(), new Error('red')]);
    expect(await cancelShopifyOrder({ orderId: 'o', refund: true }, corte.deps)).toEqual({ confirmed: false });
    expect(corte.pasos.filter((p) => p === 'cancelar')).toHaveLength(1);
  });
});

describe('qué dice el aviso', () => {
  it('solo promete devolver el dinero en los pedidos pagados de Shopify', () => {
    expect(cancelRefunds(pedido())).toBe(true);
    expect(cancelConsequences(pedido()).join(' ')).toContain('Se devuelven 88,20 €');
    for (const payment_status of ['pending', 'partial', 'refunded', 'voided']) {
      expect(cancelRefunds(pedido({ payment_status }))).toBe(false);
      expect(cancelConsequences(pedido({ payment_status })).join(' ')).toContain('No se devuelve dinero');
    }
    expect(cancelRefunds(pedido({ source: 'manual' }))).toBe(false);
  });

  it('un pedido de Shopify ya enviado no se cancela', () => {
    expect(canCancelOrder(pedido())).toBe(true);
    expect(canCancelOrder(pedido({ status: 'shipped' }))).toBe(false);
    expect(canCancelOrder(pedido({ status: 'shipped', source: 'manual' }))).toBe(true);
    expect(canCancelOrder(pedido({ status: 'cancelled', source: 'manual' }))).toBe(false);
  });
});

describe('el círculo rojo de Pedidos web', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requiresSeller = true;
    mocks.orders = [pedido()];
    mocks.rpc.mockResolvedValue({ data: null, error: null });
    mocks.invoke.mockResolvedValue({ data: { ok: true, confirmed: true }, error: null });
    mocks.authorize.mockResolvedValue('aut-1');
  });

  const abrir = async () => {
    render(<MemoryRouter><EcommercePanel /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'Cancelar el pedido #1T1' }));
    return screen.findByRole('alertdialog');
  };
  const cancelaciones = () => mocks.invoke.mock.calls.filter(([, o]) => o.body.status === 'cancelled');

  it('pulsarlo solo abre el aviso; «No cancelar» lo deja todo igual', async () => {
    expect((await abrir()).textContent).toContain('Se devuelven 88,20 €');
    fireEvent.click(screen.getByRole('button', { name: 'No cancelar' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(mocks.authorize).not.toHaveBeenCalled();
    expect(cancelaciones()).toHaveLength(0);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it('sin PIN no se cancela en ningún sitio', async () => {
    mocks.authorize.mockResolvedValue(null);
    await abrir();
    fireEvent.click(screen.getByRole('button', { name: 'Cancelar y devolver 88,20 €' }));
    await waitFor(() => expect(mocks.authorize).toHaveBeenCalled());
    expect(cancelaciones()).toHaveLength(0);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it('con PIN, primero Shopify con la autorización y después PYMOVA', async () => {
    await abrir();
    fireEvent.click(screen.getByRole('button', { name: 'Cancelar y devolver 88,20 €' }));
    await waitFor(() => expect(mocks.rpc).toHaveBeenCalledWith('set_online_order_status', expect.objectContaining({ _status: 'cancelled' })));
    expect(mocks.authorize).toHaveBeenCalledWith('return', expect.stringContaining('88,20'), undefined, expect.any(String));
    expect(cancelaciones()[0][1].body).toMatchObject({ order_id: 'p1', refund: true, authorization_id: 'aut-1' });
    expect(mocks.invoke.mock.invocationCallOrder.at(-1)!).toBeLessThan(mocks.rpc.mock.invocationCallOrder[0]);
  });

  it('si Shopify falla o aún no ha terminado, PYMOVA no lo marca como cancelado', async () => {
    for (const respuesta of [
      { data: null, error: Object.assign(new Error('non-2xx'), { context: new Response(JSON.stringify({ error: 'Ya enviado' }), { status: 409 }) }) },
      { data: { ok: true, confirmed: false }, error: null },
    ]) {
      mocks.invoke.mockResolvedValue(respuesta);
      const { unmount } = render(<MemoryRouter><EcommercePanel /></MemoryRouter>);
      fireEvent.click(await screen.findByRole('button', { name: 'Cancelar el pedido #1T1' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Cancelar y devolver 88,20 €' }));
      await waitFor(() => expect(cancelaciones().length).toBeGreaterThan(0));
      await waitFor(() => expect(screen.getByRole('button', { name: 'Cancelar el pedido #1T1' })).toBeEnabled());
      expect(mocks.rpc).not.toHaveBeenCalled();
      unmount();
      mocks.invoke.mockClear();
    }
  });
});
