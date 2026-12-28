// 0071: lógica del diálogo «Corregir ticket».
import { describe, expect, it } from 'vitest';
import {
  buildPaymentChange, describeCorrection, initialPayment, paymentBlocker, paymentChanged, shopifyNoteLabel,
  type SalePaymentState,
} from '@/lib/corregirTicket';

const base: SalePaymentState = {
  paymentMethod: 'cash', exchangeReturnId: null, voucherAmount: 0, voucherId: null,
  payments: [{ method: 'cash', amount: 50 }], hasReturns: false, invoiced: false, registerOpen: true,
};

describe('¿se puede corregir la forma de pago?', () => {
  it('sí, con la caja abierta, sin devoluciones, sin factura y solo efectivo o tarjeta', () => {
    expect(paymentBlocker(base)).toBeNull();
    expect(paymentBlocker({ ...base, registerOpen: null })).toBeNull();
  });

  it('no, y dice por qué', () => {
    expect(paymentBlocker({ ...base, registerOpen: false })).toMatch(/caja de esta venta ya está cerrada/);
    expect(paymentBlocker({ ...base, hasReturns: true })).toMatch(/devoluciones/);
    expect(paymentBlocker({ ...base, invoiced: true })).toMatch(/corrige la factura/);
    expect(paymentBlocker({ ...base, voucherAmount: 10 })).toMatch(/vale/);
    expect(paymentBlocker({ ...base, paymentMethod: 'gift_card' })).toMatch(/tarjeta regalo/);
    expect(paymentBlocker({ ...base, paymentMethod: 'exchange' })).toMatch(/cambio de talla/);
    expect(paymentBlocker({ ...base, exchangeReturnId: 'x' })).toMatch(/cambio de talla/);
  });
});

describe('forma de pago nueva', () => {
  it('parte de lo guardado', () => {
    expect(initialPayment('cash', [{ method: 'cash', amount: 50 }], 50)).toEqual({ method: 'cash', cashPart: 50 });
    expect(initialPayment('mixed', [{ method: 'card', amount: 70 }, { method: 'cash', amount: 50 }], 120)).toEqual({ method: 'mixed', cashPart: 50 });
    expect(initialPayment('card', [{ method: 'card', amount: 50 }], 50)).toEqual({ method: 'card', cashPart: 0 });
  });

  it('arma las partes: tarjeta, efectivo con entregado y mixto', () => {
    expect(buildPaymentChange('card', 50, 0, 100)).toEqual({ change: { parts: [{ method: 'card', amount: 50 }], cash_received: null }, error: null });
    expect(buildPaymentChange('cash', 50, 0, 60)).toEqual({ change: { parts: [{ method: 'cash', amount: 50 }], cash_received: 60 }, error: null });
    expect(buildPaymentChange('mixed', 120, 20, 50).change).toEqual({
      parts: [{ method: 'card', amount: 100 }, { method: 'cash', amount: 20 }], cash_received: 50,
    });
  });

  it('avisa si el reparto no vale', () => {
    expect(buildPaymentChange('mixed', 120, 0, null).error).toMatch(/entre 0 y 120.00/);
    expect(buildPaymentChange('mixed', 120, 120, null).error).toMatch(/entre 0/);
    expect(buildPaymentChange('cash', 50, 0, 40).error).toMatch(/menor que la parte en efectivo/);
  });

  it('solo cuenta como cambio si cambian las partes o el entregado', () => {
    const same = buildPaymentChange('cash', 50, 0, null).change!;
    expect(paymentChanged([{ method: 'cash', amount: 50 }], null, same)).toBe(false);
    expect(paymentChanged([{ method: 'cash', amount: 50 }], 60, same)).toBe(true);
    expect(paymentChanged([{ method: 'cash', amount: 50 }], null, buildPaymentChange('card', 50, 0, null).change!)).toBe(true);
  });
});

describe('historial de correcciones', () => {
  it('describe cada cambio', () => {
    expect(describeCorrection({
      field: 'payment',
      old_value: { method: 'cash', parts: [{ method: 'cash', amount: 50 }] },
      new_value: { method: 'mixed', parts: [{ method: 'cash', amount: 20 }, { method: 'card', amount: 30 }] },
    })).toBe('Forma de pago: Efectivo → Tarjeta 30,00 € + Efectivo 20,00 €');
    expect(describeCorrection({ field: 'seller', old_value: { name: null }, new_value: { name: 'Ana' } })).toBe('Vendedor: sin vendedor → Ana');
    expect(describeCorrection({ field: 'client', old_value: { name: 'Lucía' }, new_value: { name: null } })).toBe('Cliente: Lucía → sin cliente');
    expect(describeCorrection({ field: 'notes', old_value: { text: 'a' }, new_value: { text: null } })).toBe('Notas borradas');
    expect(shopifyNoteLabel('not_needed')).toBe('Shopify ya cuadra');
    expect(shopifyNoteLabel(null)).toBeNull();
  });
});
