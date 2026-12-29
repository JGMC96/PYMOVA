// Envíos a Shopify que no han salido (get_shopify_problems): textos y recuentos para la UI.

/**
 * correccion (0071): la nota «Pago corregido» de un ticket corregido, en su pedido de Shopify.
 * cambio_web (0073): la nota «Cambio en tienda» en el pedido web de un cambio de talla.
 * reembolso_cambiado (0073, estado «notice»): un par ya cambiado en tienda que se reembolsó en la
 * web con «Reponer»; ya se ha corregido el stock de Shopify, es solo un aviso.
 * total_pedido (0075, estado «notice»): el pedido de un cambio con parte web no quedó en lo cobrado
 * en caja; el pedido ya existe, no se reintenta: hay que revisar su descuento en Shopify.
 */
export type ShopifyProblemKind =
  | 'venta' | 'devolucion' | 'stock' | 'aviso' | 'stockagile' | 'correccion' | 'cambio_web' | 'reembolso_cambiado'
  | 'total_pedido';
export type ShopifyProblemState = 'failed' | 'retrying' | 'waiting' | 'notice';

export interface ShopifyProblem {
  kind: ShopifyProblemKind;
  state: ShopifyProblemState;
  record_id: string;
  reference: string | null;
  error: string | null;
  attempts: number;
  happened_at: string;
}

export const KIND_LABEL: Record<ShopifyProblemKind, string> = {
  venta: 'Venta',
  devolucion: 'Devolución',
  stock: 'Stock',
  aviso: 'Aviso de Shopify',
  stockagile: 'Stock en Stockagile',
  correccion: 'Pago corregido',
  cambio_web: 'Cambio de pedido web',
  reembolso_cambiado: 'Reembolso de un par cambiado',
  total_pedido: 'Total del pedido de un cambio',
};

export const STATE_LABEL: Record<ShopifyProblemState, string> = {
  failed: 'No se ha enviado',
  retrying: 'Reintentando',
  waiting: 'Esperando a su venta',
  notice: 'Aviso',
};

/** Solo los fallos definitivos piden atención; lo que se está reintentando se avisa aparte. */
export function failedCount(problems: ShopifyProblem[]): number {
  return problems.filter((p) => p.state === 'failed').length;
}

/** Resumen corto para la franja de aviso: «2 ventas y 1 devolución no se han enviado a Shopify». */
export function problemsSummary(problems: ShopifyProblem[]): string | null {
  const failed = problems.filter((p) => p.state === 'failed');
  if (failed.length === 0) return null;
  const count = (k: ShopifyProblemKind) => failed.filter((p) => p.kind === k).length;
  const parts = [
    [count('venta'), 'venta', 'ventas'],
    [count('devolucion'), 'devolución', 'devoluciones'],
    [count('stock'), 'cambio de stock', 'cambios de stock'],
    [count('aviso'), 'aviso de Shopify', 'avisos de Shopify'],
    [count('correccion'), 'pago corregido', 'pagos corregidos'],
    [count('cambio_web'), 'cambio de pedido web', 'cambios de pedidos web'],
  ]
    .filter(([n]) => (n as number) > 0)
    .map(([n, one, many]) => `${n} ${(n as number) === 1 ? one : many}`);
  const inShopify = failed.length - count('stockagile');
  const shopify = parts.length
    ? `${parts.length > 1 ? `${parts.slice(0, -1).join(', ')} y ${parts[parts.length - 1]}` : parts[0]} ${
        inShopify === 1 ? 'no se ha procesado' : 'no se han procesado'
      } en Shopify`
    : null;
  const s = count('stockagile');
  const stockagile = s ? `${s} ${s === 1 ? 'devolución' : 'devoluciones'} sin sumar en Stockagile` : null;
  return [shopify, stockagile].filter(Boolean).join('; ');
}
