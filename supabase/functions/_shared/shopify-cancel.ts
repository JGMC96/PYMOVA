// Cancelar un pedido web desde PYMOVA. Cancelar no se puede deshacer y, si el pedido está pagado,
// devuelve el dinero: por eso hace falta la autorización con PIN de alguien que pueda hacer
// devoluciones (authorize_action, acción «return»), y se gasta justo antes de cancelar.
// Sin red ni Deno: las llamadas llegan como parámetros, para poder probarlo.

export class CancelOrderError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

export interface CancelOrderDeps {
  graphql: <T>(query: string, variables: Record<string, unknown>) => Promise<T>;
  /** Gasta la autorización (un solo uso, 2 minutos). Devuelve quién autoriza, o null si no vale. */
  consumeAuthorization: () => Promise<{ name: string | null } | null>;
  wait: (ms: number) => Promise<void>;
}

interface OrderState {
  cancelledAt: string | null;
  displayFinancialStatus: string | null;
  displayFulfillmentStatus: string | null;
}

export const CANCEL_STATE_QUERY = `
  query CancelState($id: ID!) {
    order(id: $id) { cancelledAt displayFinancialStatus displayFulfillmentStatus }
  }`;

export const CANCEL_MUTATION = `
  mutation Cancel($orderId: ID!, $refundMethod: OrderCancelRefundMethodInput!, $staffNote: String) {
    orderCancel(
      orderId: $orderId, reason: OTHER, refundMethod: $refundMethod,
      restock: true, notifyCustomer: true, staffNote: $staffNote
    ) {
      orderCancelUserErrors { message }
    }
  }`;

const CONFIRM_TRIES = 6;
const CONFIRM_WAIT_MS = 1000;

/**
 * `refund`: lo que se le dijo a la persona en el aviso (¿se devuelve el dinero?). Si en Shopify ya
 * no es así, no se cancela. Shopify cancela en segundo plano: `confirmed` dice si ya consta.
 */
export async function cancelShopifyOrder(
  { orderId, refund }: { orderId: string; refund: boolean },
  { graphql, consumeAuthorization, wait }: CancelOrderDeps,
): Promise<{ confirmed: boolean }> {
  const readState = async () =>
    (await graphql<{ order: OrderState | null }>(CANCEL_STATE_QUERY, { id: orderId })).order;

  const state = await readState();
  if (!state) throw new CancelOrderError('El pedido ya no existe en Shopify', 404);
  if (state.cancelledAt) return { confirmed: true };
  if (['FULFILLED', 'PARTIALLY_FULFILLED'].includes(state.displayFulfillmentStatus ?? '')) {
    throw new CancelOrderError('El pedido ya está enviado en Shopify: no se puede cancelar. Registra una devolución.', 409);
  }
  if ((state.displayFinancialStatus === 'PAID') !== refund) {
    throw new CancelOrderError('El pago del pedido ha cambiado en Shopify. Pulsa «Sincronizar Shopify» y vuelve a intentarlo.', 409);
  }

  const authorizer = await consumeAuthorization();
  if (!authorizer) {
    throw new CancelOrderError('Necesita autorización: el PIN no se ha pedido o ha caducado. Vuelve a intentarlo.', 403);
  }

  const result = await graphql<{ orderCancel: { orderCancelUserErrors: Array<{ message: string }> } | null }>(
    CANCEL_MUTATION,
    {
      orderId,
      refundMethod: { originalPaymentMethodsRefund: refund },
      staffNote: `Cancelado desde PYMOVA${authorizer.name ? ` · Autoriza: ${authorizer.name}` : ''}`.slice(0, 255),
    },
  );
  const errors = result.orderCancel?.orderCancelUserErrors ?? [];
  if (errors.length) throw new CancelOrderError(errors.map((e) => e.message).join(', '), 422);

  // Desde aquí Shopify ya lo tiene: un fallo al comprobarlo no es un fallo al cancelar.
  for (let i = 0; i < CONFIRM_TRIES; i++) {
    await wait(CONFIRM_WAIT_MS);
    try {
      if ((await readState())?.cancelledAt) return { confirmed: true };
    } catch {
      // Se vuelve a mirar; si no, lo trae el aviso orders/cancelled.
    }
  }
  return { confirmed: false };
}
