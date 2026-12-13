// Tarjetas regalo de Shopify en el TPV (0067). El código completo nunca se guarda ni se enseña:
// de la tarjeta solo se usan su id de Shopify y los últimos caracteres.
import { round2 } from './tax';

export interface FoundGiftCard {
  id: string;
  last_characters: string | null;
  balance: number;
  currency: string;
  expires_on: string | null;
  enabled: boolean;
  /** Por qué no se puede usar (desactivada o caducada), o null. */
  problem: string | null;
}

/** Tarjeta regalo aplicada a la venta: lo que se paga con ella (aún sin descontar en Shopify). */
export interface AppliedGiftCard {
  id: string;
  last: string | null;
  balance: number;
  currency: string;
  amount: number;
}

/** «····AB12»: así se enseña una tarjeta regalo en pantalla, ticket y correo. */
export const maskedGiftCard = (last: string | null | undefined) => `····${(last ?? '').toUpperCase()}`;

/** Lo que se paga con la tarjeta: lo pedido, sin pasar del saldo ni del total de la venta. */
export function giftCardApplied(requested: number, balance: number, total: number): number {
  if (!(requested > 0) || !(balance > 0) || !(total > 0)) return 0;
  return round2(Math.min(requested, balance, total));
}

/** Clave nueva para un intento de cobro con tarjeta regalo (no descontar dos veces). */
export function newGiftCardKey(): string {
  return crypto.randomUUID();
}
