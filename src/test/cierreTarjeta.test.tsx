import { describe, expect, it, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import {
  cardExpected, closingDocFromHistory, closingPayments, methodTotals, registerSalesTotal,
} from '@/lib/cierreCaja';
import { PAYMENT_LABELS } from '@/lib/storeProfiles';
import { renderClosingBody } from '@/lib/ticket';

// Cadena de consultas de supabase que siempre acaba en { data: [] } (ventas fuera de la caja).
const chain: Record<string, unknown> = {};
for (const k of ['select', 'eq', 'is', 'gte', 'order', 'limit']) chain[k] = () => chain;
let sessionsData: unknown[] = [];
chain.then = (ok: (v: unknown) => unknown) => Promise.resolve({ data: sessionsData, error: null }).then(ok);
const rpc = vi.fn(async (_name: string, _args?: unknown) => ({ data: [] as unknown[], error: null as null | { message: string } }));
vi.mock('@/integrations/supabase/client', () => ({ supabase: { from: () => chain, rpc: (n: string, a: unknown) => rpc(n, a) } }));
vi.mock('@/hooks/useSaleCorrections', () => ({ useRegisterCorrectionsCount: () => ({ data: 0 }) }));
vi.mock('@/contexts/BusinessContext', () => ({ useBusiness: () => ({ activeBusiness: { id: 'b1' } }) }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));

import { CloseRegisterDialog } from '@/components/retail/CloseRegisterDialog';
import { useCashRegister } from '@/hooks/useCashRegister';

// La caja del 30/12: VTA-000157 (155 con tarjeta) y DEV-000013, cambio de un ticket de 155 por un
// artículo de 139 con los 16 de diferencia devueltos a tarjeta. Así lo da get_register_summary.
const caso30 = [
  { payment_method: 'card', sales_count: '1', total_amount: '155.00', refunds_count: '1', refunds_amount: '16.00' },
  { payment_method: 'exchange', sales_count: '1', total_amount: '139.00', refunds_count: '1', refunds_amount: '139.00' },
];

describe('tarjeta del cierre: lo cobrado menos lo devuelto con tarjeta', () => {
  it('cambio más barato devuelto a tarjeta (caso del 30/12): el datáfono debe marcar 139', () => {
    expect(cardExpected(caso30)).toMatchObject({ sold: 155, refunded: 16, net: 139 });
  });

  it('devolución normal a tarjeta: resta', () => {
    const s = [{ payment_method: 'card', sales_count: 3, total_amount: 420, refunds_count: 1, refunds_amount: 50 }];
    expect(cardExpected(s)?.net).toBe(370);
  });

  it('cambio más caro con la diferencia pagada con tarjeta: la diferencia suma', () => {
    // El nuevo (120) se paga con el crédito (79) y 41 con tarjeta: la venta es mixta y el resumen
    // pone 41 en «Tarjeta» y 79 en «Cambio».
    const s = [
      { payment_method: 'card', sales_count: 2, total_amount: 141, refunds_count: 0, refunds_amount: 0 },
      { payment_method: 'exchange', sales_count: 1, total_amount: 79, refunds_count: 1, refunds_amount: 79 },
    ];
    expect(cardExpected(s)).toMatchObject({ sold: 141, refunded: 0, net: 141 });
  });

  it('sin devoluciones, como siempre; sin tarjeta o a ciegas, no hay cifra', () => {
    expect(cardExpected([{ payment_method: 'card', sales_count: 1, total_amount: 79, refunds_amount: null }])?.net).toBe(79);
    expect(cardExpected([{ payment_method: 'cash', sales_count: 1, total_amount: 50, refunds_amount: 0 }])).toBeNull();
    expect(cardExpected([{ payment_method: 'card', sales_count: 1, total_amount: null, refunds_amount: null }])).toBeNull();
  });

  it('el total de la tabla de Caja no suma «Cambio», que no es dinero', () => {
    expect(registerSalesTotal(caso30)).toBe(155);
    expect(methodTotals(caso30).map((m) => [m.method, m.sold, m.refunded, m.net])).toEqual([
      ['card', 155, 16, 139],
      ['exchange', 139, 139, 0],
    ]);
  });

  it('en el cierre salen también las formas de pago con solo devoluciones; en «Cambio» no se repite lo devuelto', () => {
    const s = [
      ...caso30,
      { payment_method: 'cash', sales_count: '0', total_amount: '0', refunds_count: '1', refunds_amount: '20.00' },
    ];
    expect(closingPayments(s, PAYMENT_LABELS)).toEqual([
      { method: 'card', label: 'Tarjeta', count: 1, amount: 155, refunded: 16 },
      { method: 'exchange', label: PAYMENT_LABELS.exchange ?? 'exchange', count: 1, amount: 139, refunded: 0 },
      { method: 'cash', label: 'Efectivo', count: 0, amount: 0, refunded: 20 },
    ]);
  });

  it('el ticket del cierre (y su reimpresión) dice lo devuelto con tarjeta', () => {
    const doc = closingDocFromHistory({
      session: {
        opened_at: '2026-12-30T09:48:00Z', closed_at: '2026-12-30T18:34:00Z', opening_amount: '45.00',
        expected_amount: '45.00', counted_amount: '45.00', difference: '0.00', notes: '155-16 139',
      },
      summary: caso30, movements: [], personName: () => null, labels: PAYMENT_LABELS,
    });
    const html = renderClosingBody({ name: 'Tienda' }, doc);
    expect(html).toMatch(/Tarjeta \(1\)<\/span><span>155,00 €/);
    expect(html).toMatch(/Devuelto con tarjeta<\/span><span>−16,00 €/);
    expect(html).not.toMatch(/Devuelto con cambio/i);
    // Con el datáfono escrito (pantalla final), sale lo que debía marcar.
    const conDatafono = renderClosingBody({ name: 'Tienda' }, { ...doc, cardTerminal: 139, cardExpected: 139 });
    expect(conDatafono).toMatch(/Datáfono<\/span><span>139,00 €/);
    expect(conDatafono).toMatch(/Tarjeta en PYMOVA<\/span><span>139,00 €/);
  });
});

describe('ventana del cierre', () => {
  const session = {
    id: 'r1', business_id: 'b1', status: 'open', opened_at: '2026-12-30T09:48:00Z', opening_amount: 45,
  } as never;
  const baseProps = {
    open: true, onOpenChange: vi.fn(), isBlind: false, cashRefunds: 0,
    movements: { cashIn: 0, expenses: 0, withdrawals: 0 }, defaultKeep: 45, isWorking: false,
    closedSession: null, personName: () => 'Lucía', onPrint: vi.fn(),
  };

  const hastaElPaso3 = () => {
    fireEvent.click(screen.getByRole('button', { name: /Siguiente: contar el efectivo/ }));
    fireEvent.change(screen.getByLabelText('Efectivo contado en el cajón'), { target: { value: '45' } });
    fireEvent.change(screen.getByLabelText(/Total del datáfono/), { target: { value: '139' } });
  };

  it('con una devolución a tarjeta, el datáfono de 139 cuadra y se explica la cuenta', () => {
    render(<CloseRegisterDialog {...baseProps} session={session} summary={caso30 as never} onConfirm={vi.fn()} />);
    expect(screen.getByText('devuelto con tarjeta')).toBeInTheDocument();
    hastaElPaso3();
    expect(screen.getByText(/Tarjeta en PYMOVA 139,00 €/)).toHaveTextContent(
      'Tarjeta en PYMOVA 139,00 € (155,00 € cobrado − 16,00 € devuelto): cuadra con el datáfono.',
    );
  });

  it('«Cerrar caja» se pulsa una vez; al cerrarse la caja la ventana sigue y llega al resumen', async () => {
    let resolve: (ok: boolean) => void = () => {};
    const onConfirm = vi.fn(() => new Promise<boolean>((r) => { resolve = r; }));
    const { rerender } = render(
      <CloseRegisterDialog {...baseProps} session={session} summary={caso30 as never} onConfirm={onConfirm} />,
    );
    hastaElPaso3();
    fireEvent.click(screen.getByRole('button', { name: 'Siguiente' }));
    const cerrar = screen.getByRole('button', { name: /Cerrar caja/ });
    fireEvent.click(cerrar);
    fireEvent.click(cerrar);
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(cerrar).toBeDisabled();
    // La caja se cierra y la pantalla recarga: ya no hay caja abierta ni resumen del turno.
    rerender(<CloseRegisterDialog {...baseProps} session={null} summary={[]} onConfirm={onConfirm} />);
    expect(screen.queryByText(/ya está cerrada/)).not.toBeInTheDocument();
    await act(async () => { resolve(true); });
    expect(await screen.findByRole('button', { name: 'Hecho' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Imprimir cierre/ })).toBeInTheDocument();
    expect(screen.queryByText(/ya está cerrada/)).not.toBeInTheDocument();
  });

  it('si la caja ya está cerrada, lo dice en vez de no hacer nada', () => {
    const onOpenChange = vi.fn();
    render(<CloseRegisterDialog {...baseProps} onOpenChange={onOpenChange} session={null} summary={[]} onConfirm={vi.fn()} />);
    expect(screen.getByRole('status')).toHaveTextContent('Esta caja ya está cerrada');
    expect(screen.queryByRole('button', { name: /Cerrar caja/ })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Cerrar' }));
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });
});

describe('recargar la caja no quita la pantalla', () => {
  beforeEach(() => {
    rpc.mockClear();
    sessionsData = [{ id: 'r1', business_id: 'b1', status: 'open', opened_at: '2026-12-30T09:48:00Z', opening_amount: 45 }];
  });

  it('isLoading solo en la primera carga: al cerrar la caja y recargar, sigue en false', async () => {
    const renders: boolean[] = [];
    const { result } = renderHook(() => {
      const r = useCashRegister();
      renders.push(r.isLoading);
      return r;
    });
    await waitFor(() => expect(result.current.openSession?.id).toBe('r1'));
    expect(renders).toContain(true);
    const from = renders.length;
    sessionsData = [{ id: 'r1', business_id: 'b1', status: 'closed', opened_at: '2026-12-30T09:48:00Z', opening_amount: 45 }];
    let ok = false;
    await act(async () => { ok = await result.current.closeRegister(45, 'nota'); });
    await waitFor(() => expect(result.current.openSession).toBeNull());
    expect(ok).toBe(true);
    // Ningún render desde el cierre con isLoading: la pantalla de Caja (y su ventana) no se quita.
    expect(renders.slice(from).every((v) => v === false)).toBe(true);
  });

  it('si otro equipo ya la cerró, avisa y recarga en vez de dar error', async () => {
    const { toast } = await import('sonner');
    const { result } = renderHook(() => useCashRegister());
    await waitFor(() => expect(result.current.openSession?.id).toBe('r1'));
    rpc.mockImplementationOnce(async () => ({ data: null, error: { message: 'La caja ya está cerrada' } }));
    sessionsData = [];
    let ok = true;
    await act(async () => { ok = await result.current.closeRegister(45); });
    expect(ok).toBe(false);
    expect(toast.info).toHaveBeenCalledWith('Esta caja ya estaba cerrada');
    expect(toast.error).not.toHaveBeenCalled();
    expect(result.current.openSession).toBeNull();
  });
});
