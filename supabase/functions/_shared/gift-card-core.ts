// Núcleo puro de las tarjetas regalo de Shopify en el TPV (0067): sin Deno, para probarlo con
// Vitest. El código completo de una tarjeta es como dinero: aquí solo se normaliza para buscarla
// y nunca se devuelve, se guarda ni se escribe en los logs; de la tarjeta se usa su id de
// Shopify y los últimos caracteres.

/** Búsquedas fallidas permitidas antes de bloquear un rato (contra probar códigos a ciegas). */
export const LOOKUP_LIMITS = {
  userFails: 5,
  userWindowMinutes: 10,
  businessFails: 20,
  businessWindowMinutes: 60,
} as const;

export const BLOCKED_MESSAGE = 'Demasiados códigos sin encontrar: espera un poco y vuelve a intentarlo.';

/** ¿Bloqueado por el límite de búsquedas fallidas? Devuelve el mensaje o null. */
export function lookupBlocked(fails: { user: number; business: number }): string | null {
  return fails.user >= LOOKUP_LIMITS.userFails || fails.business >= LOOKUP_LIMITS.businessFails
    ? BLOCKED_MESSAGE
    : null;
}

/** Código tal como se busca: sin espacios ni guiones y en minúsculas. null si no lo parece. */
export function normalizeGiftCardCode(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const code = raw.replace(/[\s-]/g, '').toLowerCase();
  return /^[a-z0-9]{8,32}$/.test(code) ? code : null;
}

export interface ShopifyMoney {
  amount: string | number;
  currencyCode: string;
}

export interface GiftCardNode {
  id: string;
  lastCharacters: string | null;
  enabled: boolean;
  expiresOn: string | null;
  balance: ShopifyMoney;
}

export interface GiftCardTransactionNode {
  id: string;
  note: string | null;
  amount?: ShopifyMoney | null;
}

/**
 * La tarjeta de la búsqueda que corresponde de verdad al código: la búsqueda de Shopify mira en
 * varios campos, así que solo vale la que termina con los mismos caracteres. 'ambiguous' si hay
 * más de una.
 */
export function pickGiftCard(nodes: GiftCardNode[], code: string): GiftCardNode | 'ambiguous' | null {
  const hits = nodes.filter((n) => n.lastCharacters && code.endsWith(n.lastCharacters.toLowerCase()));
  if (hits.length > 1) return 'ambiguous';
  return hits[0] ?? null;
}

/** Por qué no se puede usar la tarjeta (desactivada o caducada), o null. `today` en AAAA-MM-DD. */
export function giftCardProblem(card: Pick<GiftCardNode, 'enabled' | 'expiresOn'>, today: string): string | null {
  if (!card.enabled) return 'Esta tarjeta regalo está desactivada';
  if (card.expiresOn && card.expiresOn < today) return `Esta tarjeta regalo caducó el ${card.expiresOn.split('-').reverse().join('/')}`;
  return null;
}

export const round2 = (n: number) => Math.round(n * 100) / 100;

/** Importe válido para descontar o devolver: mayor que 0 y con dos decimales como mucho. */
export function validAmount(v: unknown): number | null {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 && n < 100000 && round2(n) === n ? n : null;
}

export const isGiftCardGid = (v: unknown): v is string =>
  typeof v === 'string' && /^gid:\/\/shopify\/GiftCard\/\d+$/.test(v);

export const isUuid = (v: unknown): v is string =>
  typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);

/** Notas de los movimientos en Shopify: llevan la clave, para encontrarlos si se corta la conexión. */
export const debitNote = (key: string) => `PYMOVA TPV ${key}`;
export const voidNote = (key: string) => `PYMOVA ANULA ${key}`;
export const returnNote = (returnNumber: string, key: string) => `PYMOVA ${returnNumber} ${key}`;

/** El movimiento de la tarjeta con esa nota (el que se hizo con esa clave), o null. */
export function findTransactionByNote(nodes: GiftCardTransactionNode[], note: string): GiftCardTransactionNode | null {
  return nodes.find((t) => (t.note ?? '').trim() === note) ?? null;
}

export const moneyInput = (amount: number, currencyCode: string) => ({ amount: amount.toFixed(2), currencyCode });

export const GIFT_CARD_SEARCH = /* GraphQL */ `
  query GiftCardSearch($q: String!) {
    giftCards(first: 5, query: $q) {
      nodes { id lastCharacters enabled expiresOn balance { amount currencyCode } }
    }
  }
`;

export const GIFT_CARD_BY_ID = /* GraphQL */ `
  query GiftCardById($id: ID!) {
    giftCard(id: $id) {
      id lastCharacters enabled expiresOn balance { amount currencyCode }
      transactions(first: 50, reverse: true) { nodes { id note amount { amount currencyCode } } }
    }
  }
`;

export const GIFT_CARD_DEBIT = /* GraphQL */ `
  mutation GiftCardDebit($id: ID!, $input: GiftCardDebitInput!) {
    giftCardDebit(id: $id, debitInput: $input) {
      giftCardDebitTransaction { id giftCard { id balance { amount currencyCode } } }
      userErrors { field message code }
    }
  }
`;

export const GIFT_CARD_CREDIT = /* GraphQL */ `
  mutation GiftCardCredit($id: ID!, $input: GiftCardCreditInput!) {
    giftCardCredit(id: $id, creditInput: $input) {
      giftCardCreditTransaction { id giftCard { id balance { amount currencyCode } } }
      userErrors { field message code }
    }
  }
`;

/** Mensaje en español de los errores más habituales de Shopify al descontar o devolver. */
export function userErrorMessage(errors: { message?: string | null; code?: string | null }[]): string {
  const first = errors[0];
  switch (first?.code) {
    case 'INSUFFICIENT_FUNDS':
      return 'La tarjeta regalo no tiene saldo suficiente';
    case 'EXPIRED':
      return 'Esta tarjeta regalo ha caducado';
    case 'GIFT_CARD_DEACTIVATED':
      return 'Esta tarjeta regalo está desactivada';
    case 'MISMATCHING_CURRENCY':
      return 'La moneda no es la de la tarjeta regalo';
    case 'GIFT_CARD_LIMIT_EXCEEDED':
      return 'La tarjeta regalo superaría su límite de saldo';
    default:
      return first?.message ? `Shopify: ${first.message}` : 'Shopify no aceptó el movimiento';
  }
}
