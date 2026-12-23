import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import {
  isRegisterClosedError, refundNeedsRegister, refundRegisterClosedMessage, salesOutsideRegisterWarning,
} from '@/lib/cobro';
import { OpenRegisterDialog } from '@/components/retail/OpenRegisterDialog';

describe('no cobrar con la caja cerrada', () => {
  it('reconoce los errores de caja cerrada de la RPC de ventas', () => {
    expect(isRegisterClosedError('La caja está cerrada')).toBe(true);
    expect(isRegisterClosedError('Abre la caja para cobrar en efectivo')).toBe(true);
    expect(isRegisterClosedError('Abre la caja para cobrar')).toBe(true);
    // Mensajes de la 0069 (ventas y devoluciones).
    expect(isRegisterClosedError('La caja está cerrada: ábrela para cobrar')).toBe(true);
    expect(isRegisterClosedError('La caja está cerrada: ábrela para devolver a tarjeta')).toBe(true);
    expect(isRegisterClosedError('Stock insuficiente')).toBe(false);
    expect(isRegisterClosedError(null)).toBe(false);
  });

  it('al cerrar, avisa de las ventas de hoy fuera de la caja', () => {
    expect(salesOutsideRegisterWarning([])).toBeNull();
    expect(salesOutsideRegisterWarning([{ total: 129 }])).toBe(
      'Hay 1 venta de hoy fuera de la caja (129,00 €). No entra en este cierre: la tienes en el Historial.',
    );
    expect(salesOutsideRegisterWarning([{ total: '105.00' }, { total: 129 }])).toMatch(
      /^Hay 2 ventas de hoy fuera de la caja \(234,00 €\)\. No entran en este cierre/,
    );
    // Arqueo a ciegas: cuántas, sin importe.
    expect(salesOutsideRegisterWarning([{ total: 105 }, { total: 129 }], { showAmount: false })).toBe(
      'Hay 2 ventas de hoy fuera de la caja. No entran en este cierre: las tienes en el Historial.',
    );
  });
});

describe('devoluciones con la caja cerrada (0069)', () => {
  it('efectivo, tarjeta y tarjeta regalo necesitan caja; el vale de tienda y la transferencia, no', () => {
    expect(['cash', 'card', 'gift_card'].map(refundNeedsRegister)).toEqual([true, true, true]);
    expect(['store_credit', 'transfer', null, ''].map(refundNeedsRegister)).toEqual([false, false, false, false]);
    expect(refundRegisterClosedMessage('card')).toBe('Para devolver a tarjeta hay que abrir la caja.');
    expect(refundRegisterClosedMessage('gift_card')).toBe('Para devolver a la tarjeta regalo hay que abrir la caja.');
  });
});

describe('abrir la caja desde el TPV', () => {
  const renderDialog = (props: Partial<Parameters<typeof OpenRegisterDialog>[0]> = {}) => {
    const onConfirm = vi.fn();
    const onOpenChange = vi.fn();
    render(<OpenRegisterDialog open onOpenChange={onOpenChange} lastKeep={60} onConfirm={onConfirm} {...props} />);
    return { onConfirm, onOpenChange };
  };

  it('propone lo que quedó en el último cierre y, al abrir, se cierra y sigue con el cobro', () => {
    const { onConfirm, onOpenChange } = renderDialog();
    expect(screen.getByText('La caja está cerrada')).toBeInTheDocument();
    expect(screen.getByLabelText(/Fondo inicial/)).toHaveValue('60,00');
    fireEvent.click(screen.getByRole('button', { name: /Abrir caja y cobrar/ }));
    // Primero se cierra (el PIN de quien abre sale después, en su propio diálogo).
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(onConfirm).toHaveBeenCalledWith(60);
  });

  it('con otro fondo, avisa y abre con ese importe', () => {
    const { onConfirm } = renderDialog();
    fireEvent.change(screen.getByLabelText(/Fondo inicial/), { target: { value: '45,50' } });
    expect(screen.getByText(/Ojo: en el último cierre quedaron 60,00 €/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Abrir caja y cobrar/ }));
    expect(onConfirm).toHaveBeenCalledWith(45.5);
  });

  it('sin un importe válido no abre; «Cancelar» no abre nada', () => {
    const { onConfirm, onOpenChange } = renderDialog({ lastKeep: null });
    fireEvent.change(screen.getByLabelText(/Fondo inicial/), { target: { value: 'abc' } });
    expect(screen.getByRole('button', { name: /Abrir caja y cobrar/ })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Cancelar' }));
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('al devolver, con su texto y su botón', () => {
    const { onConfirm } = renderDialog({ description: 'Para devolver a tarjeta hay que abrirla.', confirmLabel: 'Abrir caja y devolver' });
    expect(screen.getByText('Para devolver a tarjeta hay que abrirla.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Abrir caja y devolver/ }));
    expect(onConfirm).toHaveBeenCalledWith(60);
  });

  it('desde el aviso, el botón solo abre la caja', () => {
    renderDialog({ forCheckout: false });
    expect(screen.getByRole('button', { name: 'Abrir caja' })).toBeInTheDocument();
  });
});
