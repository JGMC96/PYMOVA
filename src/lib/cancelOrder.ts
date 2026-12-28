// Cancelar un pedido web: qué se puede cancelar y qué pasa al hacerlo (texto del aviso).
// La comprobación de verdad está en la edge function shopify-orders (_shared/shopify-cancel.ts).

export interface CancellableOrder {
  source: string;
  status: string;
  payment_status: string;
  total: number | string;
}

const euros = (n: number | string) => `${(Number(n) || 0).toFixed(2).replace('.', ',')} €`;

/** Un pedido de Shopify ya enviado no se cancela: se registra una devolución. */
export function canCancelOrder(order: CancellableOrder): boolean {
  if (order.status === 'cancelled' || order.status === 'returned') return false;
  return order.source !== 'shopify' || !['shipped', 'delivered'].includes(order.status);
}

/** ¿Cancelarlo devuelve el dinero? Solo en los pedidos de Shopify pagados del todo. */
export function cancelRefunds(order: CancellableOrder): boolean {
  return order.source === 'shopify' && order.payment_status === 'paid';
}

export function cancelConsequences(order: CancellableOrder): string[] {
  if (order.source !== 'shopify') {
    return ['Se cancela solo en PYMOVA y sus artículos vuelven al stock.', 'No se devuelve dinero desde aquí.'];
  }
  const partial = ['partial', 'refunded'].includes(order.payment_status);
  return [
    'El pedido se cancela en Shopify.',
    cancelRefunds(order)
      ? `Se devuelven ${euros(order.total)} por la misma forma de pago.`
      : partial
        ? 'No se devuelve dinero: tiene un pago o una devolución parcial. Revísalo en Shopify.'
        : 'No se devuelve dinero, porque no consta como pagado.',
    'Los artículos vuelven al stock.',
    'Shopify avisa por email de la cancelación.',
  ];
}

export function cancelButtonLabel(order: CancellableOrder): string {
  return cancelRefunds(order) ? `Cancelar y devolver ${euros(order.total)}` : 'Cancelar el pedido';
}
