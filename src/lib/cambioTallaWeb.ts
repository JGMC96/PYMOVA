// Cambiar talla de un pedido web desde el TPV (0073). Lógica pura del TPV; la que manda es la de
// create_web_size_exchange (precio, cantidades y PIN), esto solo prepara la pantalla.
import { pymovaTicketCode } from './ticketCode';

/** Una línea del pedido web tal como la devuelve shopify-web-order («read»). */
export interface WebOrderLine {
  line_gid: string;
  product_name: string;
  quantity: number;
  exchanged: number;
  available: number;
  unit_paid: number;
  /** 0075: lo pagado por la línea y las unidades pagadas (como la RPC). Faltan si la función es anterior. */
  paid_total?: number;
  paid_quantity?: number;
  variant_id: string | null;
  product_id: string | null;
  blocked_reason: string | null;
}

export interface WebOrderSnapshot {
  order: { id: string; order_number: string; customer_name: string | null; created_at: string; blocked: string | null };
  lines: WebOrderLine[];
}

/**
 * Números de pedido web que probar para lo escrito en el buscador del Historial: con y sin «#», en
 * mayúsculas («1t6560es» → «#1T6560ES», «1T6560ES»).
 */
export function webOrderNumberCandidates(query: string): string[] {
  const q = query.trim().toUpperCase().replace(/\s+/g, '');
  const bare = q.replace(/^#+/, '');
  if (!/^[0-9A-Z-]{3,30}$/.test(bare) || !/\d/.test(bare)) return [];
  // Con «#» delante es un pedido seguro; sin él, si parece un ticket (VTA-…, o solo números), se
  // busca primero como ticket y aquí no se prueba.
  if (!q.startsWith('#') && pymovaTicketCode(q)) return [];
  return [`#${bare}`, bare];
}

/** Lo que vale el cambio en pantalla: lo pagado por cada par elegido (la RPC redondea por línea). */
export function webExchangeTotal(parts: { unitPaid: number; qty: number }[]): number {
  return Math.round(parts.reduce((sum, p) => sum + Math.round(p.unitPaid * p.qty * 100), 0)) / 100;
}

/**
 * 0075: lo que vale en el cambio cada par devuelto, igual que create_web_exchange: lo pagado por
 * unidad, redondeado por línea según los ya cambiados.
 */
export function webExchangeCredit(line: WebOrderLine, qty: number): number {
  if (qty <= 0) return 0;
  const unit = line.paid_quantity && line.paid_quantity > 0 ? Number(line.paid_total ?? 0) / line.paid_quantity : line.unit_paid;
  const r = (n: number) => Math.round(n * 100) / 100;
  return r(r((line.exchanged + qty) * unit) - r(line.exchanged * unit));
}
