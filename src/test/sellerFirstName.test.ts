import { describe, expect, it } from 'vitest';
import { sellerFirstName } from '../../supabase/functions/_shared/seller-name';
import { renderTicketBody, type TicketDoc } from '@/lib/ticket';

describe('nombre de quien vende en lo que ve el cliente: solo el nombre de pila', () => {
  it.each([
    ['Lucía', 'Lucía'],
    ['Ana García', 'Ana'],
    ['Ana García López', 'Ana'],
    ['  lucía   martín  ', 'lucía'],
    ['María José', 'María José'],
    ['María José García', 'María José'],
    ['Maria Jose Garcia Lopez', 'Maria Jose'],
    ['José Luis Pérez Gil', 'José Luis'],
    ['María del Mar', 'María del Mar'],
    ['María del Mar García', 'María del Mar'],
    ['María del Mar Ruiz Gil', 'María del Mar'],
    ['Juan de la Fuente', 'Juan'],
    ['Juan Pérez de la Fuente', 'Juan'],
    ['Pedro de la Torre Ruiz', 'Pedro'],
  ])('«%s» → «%s»', (full, first) => {
    expect(sellerFirstName(full)).toBe(first);
  });

  it('sin nombre no sale nada', () => {
    expect(sellerFirstName(null)).toBeNull();
    expect(sellerFirstName(undefined)).toBeNull();
    expect(sellerFirstName('   ')).toBeNull();
    expect(sellerFirstName('Sin nombre')).toBeNull();
  });

  const venta: TicketDoc = {
    kind: 'sale', number: 'VTA-000300', createdAt: new Date(2026, 11, 17), taxRate: 21, total: 50,
    paymentMethod: 'card', cashier: 'Lucía Martín Pérez',
    lines: [{ name: 'Sandalia', quantity: 1, unitPrice: 50, total: 50 }],
  };

  it('el ticket impreso (venta, reimpresión y abono) no saca los apellidos', () => {
    for (const kind of ['sale', 'refund'] as const) {
      const html = renderTicketBody({ name: 'Tienda' }, { ...venta, kind });
      expect(html).toMatch(/Atendido por<\/span><span>Lucía<\/span>/);
      expect(html).not.toMatch(/Martín|Pérez/);
    }
  });

  it('el ticket sin dependiente no saca la línea', () => {
    expect(renderTicketBody({ name: 'Tienda' }, { ...venta, cashier: null })).not.toMatch(/Atendido por/);
  });
});
