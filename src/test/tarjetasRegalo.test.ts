import { describe, expect, it } from 'vitest';
import {
  BLOCKED_MESSAGE, debitNote, findTransactionByNote, giftCardProblem, isGiftCardGid, lookupBlocked, moneyInput,
  normalizeGiftCardCode, pickGiftCard, returnNote, userErrorMessage, validAmount, voidNote, type GiftCardNode,
} from '../../supabase/functions/_shared/gift-card-core';
import { giftCardApplied, maskedGiftCard } from '@/lib/giftCards';
import { renderTicketBody, type TicketDoc } from '@/lib/ticket';
import { saleTicketDoc, type StoredSaleRow } from '@/lib/saleTicket';

const tarjeta = (over: Partial<GiftCardNode> = {}): GiftCardNode => ({
  id: 'gid://shopify/GiftCard/1', lastCharacters: 'b329', enabled: true, expiresOn: null,
  balance: { amount: '50.00', currencyCode: 'EUR' }, ...over,
});

describe('tarjetas regalo de Shopify: el código', () => {
  it('se busca sin espacios ni guiones y en minúsculas', () => {
    expect(normalizeGiftCardCode('A5BH 6H64 B329 J4K7')).toBe('a5bh6h64b329j4k7');
    expect(normalizeGiftCardCode('a5bh-6h64-b329-j4k7')).toBe('a5bh6h64b329j4k7');
  });

  it('lo que no parece un código no se busca', () => {
    expect(normalizeGiftCardCode('abc')).toBeNull();
    expect(normalizeGiftCardCode('código con tildes ñ')).toBeNull();
    expect(normalizeGiftCardCode(undefined)).toBeNull();
    expect(normalizeGiftCardCode(1234567890)).toBeNull();
  });

  it('de la búsqueda solo vale la tarjeta que acaba igual que el código', () => {
    const code = 'a5bh6h64b329j4k7';
    expect(pickGiftCard([tarjeta({ lastCharacters: 'j4k7' })], code)).toMatchObject({ lastCharacters: 'j4k7' });
    expect(pickGiftCard([tarjeta({ lastCharacters: 'zzzz' })], code)).toBeNull();
    expect(pickGiftCard([], code)).toBeNull();
    expect(pickGiftCard([tarjeta({ lastCharacters: 'J4K7', id: 'a' }), tarjeta({ lastCharacters: 'j4k7', id: 'b' })], code)).toBe('ambiguous');
  });

  it('desactivada o caducada no se puede usar', () => {
    expect(giftCardProblem(tarjeta(), '2026-12-12')).toBeNull();
    expect(giftCardProblem(tarjeta({ enabled: false }), '2026-12-12')).toMatch(/desactivada/);
    expect(giftCardProblem(tarjeta({ expiresOn: '2026-12-01' }), '2026-12-12')).toMatch(/caducó el 01\/12\/2026/);
    expect(giftCardProblem(tarjeta({ expiresOn: '2026-12-12' }), '2026-12-12')).toBeNull();
  });
});

describe('tarjetas regalo de Shopify: límite de búsquedas', () => {
  it('5 fallidas por cuenta en 10 minutos o 20 por negocio en una hora bloquean', () => {
    expect(lookupBlocked({ user: 4, business: 19 })).toBeNull();
    expect(lookupBlocked({ user: 5, business: 0 })).toBe(BLOCKED_MESSAGE);
    expect(lookupBlocked({ user: 0, business: 20 })).toBe(BLOCKED_MESSAGE);
  });
});

describe('tarjetas regalo de Shopify: descontar y devolver', () => {
  it('importes válidos: mayores que 0 y con dos decimales como mucho', () => {
    expect(validAmount(40)).toBe(40);
    expect(validAmount('12.5')).toBe(12.5);
    expect(validAmount(0)).toBeNull();
    expect(validAmount(-3)).toBeNull();
    expect(validAmount(1.234)).toBeNull();
    expect(validAmount('abc')).toBeNull();
  });

  it('solo ids de tarjeta regalo de Shopify', () => {
    expect(isGiftCardGid('gid://shopify/GiftCard/123')).toBe(true);
    expect(isGiftCardGid('gid://shopify/Order/123')).toBe(false);
    expect(isGiftCardGid('123')).toBe(false);
  });

  it('cada movimiento lleva su clave en la nota, y se encuentra por ella', () => {
    const k = '0b6f3c8e-1d2a-4f5b-9c7d-8e9f0a1b2c3d';
    expect(debitNote(k)).toBe(`PYMOVA TPV ${k}`);
    expect(voidNote(k)).toBe(`PYMOVA ANULA ${k}`);
    expect(returnNote('DEV-000012', k)).toBe(`PYMOVA DEV-000012 ${k}`);
    const movs = [{ id: 't1', note: 'Otra cosa' }, { id: 't2', note: ` ${debitNote(k)} ` }];
    expect(findTransactionByNote(movs, debitNote(k))?.id).toBe('t2');
    expect(findTransactionByNote(movs, voidNote(k))).toBeNull();
  });

  it('el importe va como dinero de Shopify', () => {
    expect(moneyInput(40, 'EUR')).toEqual({ amount: '40.00', currencyCode: 'EUR' });
  });

  it('los errores de Shopify, en español', () => {
    expect(userErrorMessage([{ code: 'INSUFFICIENT_FUNDS', message: 'x' }])).toMatch(/saldo suficiente/);
    expect(userErrorMessage([{ code: 'EXPIRED' }])).toMatch(/caducado/);
    expect(userErrorMessage([{ code: null, message: 'Algo raro' }])).toBe('Shopify: Algo raro');
    expect(userErrorMessage([])).toMatch(/no aceptó/);
  });
});

describe('tarjetas regalo en el TPV', () => {
  it('paga como mucho su saldo y el total', () => {
    expect(giftCardApplied(50, 50, 129)).toBe(50);
    expect(giftCardApplied(200, 50, 129)).toBe(50);
    expect(giftCardApplied(129, 200, 129)).toBe(129);
    expect(giftCardApplied(0, 50, 129)).toBe(0);
  });

  it('se enseña con los últimos caracteres, nunca el código', () => {
    expect(maskedGiftCard('ab12')).toBe('····AB12');
    expect(maskedGiftCard(null)).toBe('····');
  });

  const venta = (payments: TicketDoc['payments']): TicketDoc => ({
    kind: 'sale', number: 'VTA-000200', createdAt: new Date(2026, 11, 12), taxRate: 21, total: 129,
    paymentMethod: 'mixed', payments, lines: [{ name: 'Botín', quantity: 1, unitPrice: 129, total: 129 }],
  });

  it('el ticket dice la tarjeta, lo pagado con ella y el saldo que queda', () => {
    const html = renderTicketBody({ name: 'Tienda' }, venta([
      { method: 'gift_card', amount: 40, last: 'ab12', balanceLeft: 10 },
      { method: 'cash', amount: 89 },
    ]));
    expect(html).toMatch(/Tarjeta regalo ····AB12<\/span><span>40,00 €/);
    expect(html).toMatch(/Saldo que queda<\/span><span>10,00 €/);
    expect(html).toMatch(/Efectivo<\/span><span>89,00 €/);
  });

  it('pagada entera con la tarjeta, también sale como tarjeta regalo', () => {
    const html = renderTicketBody({ name: 'Tienda' }, { ...venta([{ method: 'gift_card', amount: 129, last: 'ab12', balanceLeft: 0 }]), paymentMethod: 'gift_card' });
    expect(html).toMatch(/Tarjeta regalo ····AB12<\/span><span>129,00 €/);
    expect(html).not.toMatch(/Pago<\/span>/);
  });

  it('la reimpresión trae la tarjeta primero, con su final y su saldo', () => {
    const row = {
      sale_number: 'VTA-000200', created_at: '2026-12-12T10:00:00Z', payment_method: 'mixed', total: 129, tip: 0,
      cash_received: 100, change_given: 11, notes: null, voucher_amount: 0, clients: null, store_vouchers: null,
      payments: [{ method: 'cash', amount: '89.00' }, { method: 'gift_card', amount: '40.00', last: 'ab12', balanceLeft: '10.00' }],
      sale_items: [{ product_name: 'Botín', quantity: 1, unit_price: 129, total: 129, compare_at_price: null }],
    } as StoredSaleRow;
    expect(saleTicketDoc(row, 21, null).payments).toEqual([
      { method: 'gift_card', amount: 40, last: 'ab12', balanceLeft: 10 },
      { method: 'cash', amount: 89 },
    ]);
  });
});
