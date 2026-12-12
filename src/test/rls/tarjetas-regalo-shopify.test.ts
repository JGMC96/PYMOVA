// @vitest-environment node
// 0067: cobrar en el TPV con tarjetas regalo de Shopify. El saldo se descuenta en Shopify desde
// pos-gift-card (aquí se simula su apunte en gift_card_charges); la venta enlaza ese cobro una
// sola vez, la caja no lo cuenta como efectivo, se puede devolver a la tarjeta como mucho lo
// pagado con ella, y S11: la forma de pago tiene que ser una conocida.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { asAnon, asUser, createTestDb, createUser, RLS_DB_URL, type Sql, type TestDb } from './harness';

const DENEGADO = { code: '42501' };
const NO_VALIDO = { code: '22023' };
const CHECK = { code: '23514' };
const IVA = 21;
const r2 = (n: number) => Math.round(n * 100) / 100;
const TARJETA = 'gid://shopify/GiftCard/111';

interface Pago { method: string; amount: number; charge_id?: string; cash_received?: number }

describe.skipIf(!RLS_DB_URL)('RLS · tarjetas regalo de Shopify en el TPV', () => {
  let db: TestDb;
  let sql: Sql;
  let owner: string;
  let admin: string;
  let staff: string;
  let ajeno: string;
  let negocio: string;
  let otroNegocio: string;
  let producto: string;
  let caja: string;

  /** Lo que apunta pos-gift-card al descontar en Shopify. */
  const cobro = async (importe: number, opts: { negocio?: string; status?: string; hace?: number } = {}) => {
    const [c] = await sql<{ id: string }[]>`
      INSERT INTO gift_card_charges (business_id, kind, status, idempotency_key, shopify_gift_card_id, last_characters, amount, currency, balance_after, created_at)
      VALUES (${opts.negocio ?? negocio}, 'debit', ${opts.status ?? 'done'}, gen_random_uuid(), ${TARJETA}, 'ab12', ${importe}, 'EUR', 10,
              now() - make_interval(mins => ${opts.hace ?? 0}))
      RETURNING id`;
    return c.id;
  };

  const vender = async (opts: {
    total?: number; metodo?: string | null; pagos?: Pago[] | null; entregado?: number | null; vale?: string; importeVale?: number;
  } = {}) => {
    const total = opts.total ?? 129;
    const base = r2(total / (1 + IVA / 100));
    await sql`UPDATE products SET price = ${total} WHERE id = ${producto}`;
    const items = [{ product_id: producto, variant_id: null, product_name: 'Botín', quantity: 1, unit_price: total, total }];
    const [r] = await asUser(sql, staff, (tx) => tx<{ sale_id: string }[]>`
      SELECT * FROM public.create_sale_with_items(
        _business_id => ${negocio}, _items => ${sql.json(items as never)}::jsonb,
        _payment_method => ${opts.metodo === undefined ? 'mixed' : opts.metodo},
        _subtotal => ${base}, _tax => ${r2(total - base)}, _total => ${total}, _discount => 0,
        _cash_received => ${opts.entregado ?? null}, _register_session_id => ${caja},
        _voucher_code => ${opts.vale ?? null}, _voucher_amount => ${opts.importeVale ?? null},
        _payments => ${opts.pagos ? sql.json(opts.pagos as never) : null}::jsonb)`);
    return r.sale_id;
  };

  const devolver = async (venta: string, metodo: string) => {
    const [item] = await sql<{ id: string }[]>`SELECT id FROM sale_items WHERE sale_id = ${venta}`;
    const [r] = await asUser(sql, staff, (tx) => tx<{ return_id: string }[]>`
      SELECT * FROM public.create_sale_return(_business_id => ${negocio}, _sale_id => ${venta},
        _items => ${sql.json([{ sale_item_id: item.id, quantity: 1 }])}::jsonb, _reason => 'Talla', _refund_method => ${metodo}, _restock => true)`);
    return r.return_id;
  };

  beforeAll(async () => {
    db = await createTestDb();
    sql = db.sql;
    owner = await createUser(sql, 'owner@ejemplo.test');
    admin = await createUser(sql, 'admin@ejemplo.test');
    staff = await createUser(sql, 'tienda@ejemplo.test');
    ajeno = await createUser(sql, 'ajeno@ejemplo.test');
    const [b] = await asUser(sql, owner, (tx) => tx<{ id: string }[]>`SELECT public.create_business('Tienda', null) AS id`);
    negocio = b.id;
    const [o] = await asUser(sql, ajeno, (tx) => tx<{ id: string }[]>`SELECT public.create_business('Otra', null) AS id`);
    otroNegocio = o.id;
    await sql`INSERT INTO business_members (business_id, user_id, role, is_active)
              VALUES (${negocio}, ${admin}, 'admin', true), (${negocio}, ${staff}, 'staff', true)`;
    const [p] = await sql<{ id: string }[]>`
      INSERT INTO products (business_id, name, price, stock_quantity, track_inventory) VALUES (${negocio}, 'Botín', 129, 500, true) RETURNING id`;
    producto = p.id;
    const [c] = await asUser(sql, owner, (tx) => tx<{ id: string }[]>`SELECT public.open_register_session(${negocio}, 100) AS id`);
    caja = c.id;
  }, 120_000);

  afterAll(async () => {
    await db?.drop();
  });

  it('la migración se puede aplicar otra vez', async () => {
    await sql.unsafe(readFileSync(resolve(process.cwd(), 'drizzle/migrations/0067_tarjetas_regalo_shopify.sql'), 'utf8'));
    const [t] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM pg_tables WHERE tablename IN ('gift_card_charges', 'gift_card_lookups')`;
    expect(t.n).toBe(2);
  });

  it('tarjeta regalo y el resto en efectivo: la venta enlaza el cobro', async () => {
    const c = await cobro(40);
    const v = await vender({ pagos: [{ method: 'gift_card', amount: 40, charge_id: c }, { method: 'cash', amount: 89 }], entregado: 100 });
    const [s] = await sql<{ payment_method: string }[]>`SELECT payment_method FROM sales WHERE id = ${v}`;
    expect(s.payment_method).toBe('mixed');
    const pagos = await sql<{ method: string; amount: number; charge: string | null }[]>`
      SELECT method, amount::float AS amount, gift_card_charge_id AS charge FROM sale_payments WHERE sale_id = ${v} ORDER BY method`;
    expect(pagos).toEqual([{ method: 'cash', amount: 89, charge: null }, { method: 'gift_card', amount: 40, charge: c }]);
    const [g] = await sql<{ sale_id: string }[]>`SELECT sale_id FROM gift_card_charges WHERE id = ${c}`;
    expect(g.sale_id).toBe(v);
  });

  it('toda la venta con la tarjeta regalo', async () => {
    const c = await cobro(129);
    const v = await vender({ metodo: 'gift_card', pagos: [{ method: 'gift_card', amount: 129, charge_id: c }] });
    const [s] = await sql<{ payment_method: string }[]>`SELECT payment_method FROM sales WHERE id = ${v}`;
    expect(s.payment_method).toBe('gift_card');
  });

  it('un cobro no vale dos veces, ni el de otro negocio, ni uno sin descontar, ni con otro importe', async () => {
    const usado = (await sql<{ id: string }[]>`SELECT id FROM gift_card_charges WHERE sale_id IS NOT NULL LIMIT 1`)[0].id;
    const ajenoCobro = await cobro(40, { negocio: otroNegocio });
    const pendiente = await cobro(40, { status: 'pending' });
    const devuelto = await cobro(40, { status: 'refunded' });
    for (const c of [usado, ajenoCobro, pendiente, devuelto]) {
      await expect(vender({ pagos: [{ method: 'gift_card', amount: 40, charge_id: c }, { method: 'card', amount: 89 }] }))
        .rejects.toMatchObject({ ...NO_VALIDO, message: expect.stringContaining('no es válido o ya se usó') });
    }
    const bueno = await cobro(40);
    await expect(vender({ pagos: [{ method: 'gift_card', amount: 30, charge_id: bueno }, { method: 'card', amount: 99 }] }))
      .rejects.toMatchObject({ ...NO_VALIDO, message: expect.stringContaining('no es el que se descontó') });
    await expect(vender({ pagos: [{ method: 'gift_card', amount: 40 }, { method: 'card', amount: 89 }] }))
      .rejects.toMatchObject({ ...NO_VALIDO, message: expect.stringContaining('no es válido') });
    const [g] = await sql<{ sale_id: string | null }[]>`SELECT sale_id FROM gift_card_charges WHERE id = ${bueno}`;
    expect(g.sale_id).toBeNull();
  });

  it('no se combina con un vale de PYMOVA', async () => {
    await sql`INSERT INTO store_vouchers (business_id, code, initial_amount, balance, origin) VALUES (${negocio}, 'VALE-REGALO22', 50, 50, 'import')`;
    const c = await cobro(40);
    await expect(vender({ vale: 'VALE-REGALO22', importeVale: 20, pagos: [{ method: 'gift_card', amount: 40, charge_id: c }, { method: 'card', amount: 69 }] }))
      .rejects.toMatchObject({ ...NO_VALIDO, message: expect.stringContaining('un vale y una tarjeta regalo') });
  });

  it('S11: la forma de pago tiene que ser una conocida, en la RPC y en las tablas', async () => {
    for (const metodo of ['transfer', 'bizum', null]) {
      await expect(vender({ metodo, pagos: null })).rejects.toMatchObject({ ...NO_VALIDO, message: expect.stringContaining('Forma de pago no válida') });
    }
    await expect(vender({ metodo: 'gift_card', pagos: null })).rejects.toMatchObject({ ...NO_VALIDO, message: expect.stringContaining('cada forma de pago') });
    await expect(sql`INSERT INTO sales (business_id, sale_number, subtotal, tax, total, payment_method) VALUES (${negocio}, 'X-1', 1, 0, 1, 'bizum')`)
      .rejects.toMatchObject(CHECK);
    const [v] = await sql<{ id: string }[]>`SELECT id FROM sales WHERE business_id = ${negocio} LIMIT 1`;
    await expect(sql`INSERT INTO sale_payments (business_id, sale_id, method, amount) VALUES (${negocio}, ${v.id}, 'other', 1)`).rejects.toMatchObject(CHECK);
    await expect(sql`INSERT INTO sale_payments (business_id, sale_id, method, amount) VALUES (${negocio}, ${v.id}, 'gift_card', 1)`).rejects.toMatchObject(CHECK);
  });

  it('la caja no cuenta la tarjeta regalo como efectivo', async () => {
    const resumen = await asUser(sql, owner, (tx) => tx<{ payment_method: string; total_amount: number }[]>`
      SELECT payment_method, total_amount::float AS total_amount FROM public.get_register_summary(${caja}) ORDER BY 1`);
    expect(Object.fromEntries(resumen.map((r) => [r.payment_method, r.total_amount]))).toEqual({ cash: 89, gift_card: 40 + 129 });
    const [e] = await sql<{ e: number }[]>`SELECT public.register_expected_cash(${caja})::float AS e`;
    expect(e.e).toBe(100 + 89);
  });

  it('devolver a la tarjeta regalo: solo si se pagó con ella y como mucho lo pagado con ella', async () => {
    const c = await cobro(40);
    const v = await vender({ pagos: [{ method: 'gift_card', amount: 40, charge_id: c }, { method: 'card', amount: 89 }] });
    // La venta entera es 129 y con la tarjeta solo se pagaron 40.
    await expect(devolver(v, 'gift_card')).rejects.toMatchObject({ ...NO_VALIDO, message: expect.stringContaining('solo se pueden devolver 40') });
    const sinTarjeta = await vender({ metodo: 'card', pagos: null });
    await expect(devolver(sinTarjeta, 'gift_card')).rejects.toMatchObject({ ...NO_VALIDO, message: expect.stringContaining('no se pagó con tarjeta regalo') });
    const toda = await cobro(129);
    const t = await vender({ metodo: 'gift_card', pagos: [{ method: 'gift_card', amount: 129, charge_id: toda }] });
    const dev = await devolver(t, 'gift_card');
    const [r] = await sql<{ refund_method: string; total: number }[]>`SELECT refund_method, total::float AS total FROM sale_returns WHERE id = ${dev}`;
    expect(r).toEqual({ refund_method: 'gift_card', total: 129 });
    // La devolución a la tarjeta no toca el cajón.
    const [e] = await sql<{ e: number }[]>`SELECT public.register_expected_cash(${caja})::float AS e`;
    expect(e.e).toBe(100 + 89);
  });

  it('pendientes: cobros sin venta y devoluciones sin devolver, solo para administradores', async () => {
    const huerfano = await cobro(15, { hace: 5 });
    await cobro(15); // recién hecho: aún puede llegar su venta
    const lista = await asUser(sql, admin, (tx) => tx<{ kind: string; id: string; last_characters: string; amount: number }[]>`
      SELECT kind, id, last_characters, amount::float AS amount FROM public.get_gift_card_pending(${negocio})`);
    expect(lista.filter((p) => p.kind === 'unsold_debit').map((p) => p.id)).toContain(huerfano);
    expect(lista.filter((p) => p.kind === 'unsold_debit').some((p) => p.amount === 15 && p.id !== huerfano)).toBe(false);
    const devoluciones = lista.filter((p) => p.kind === 'return_credit');
    expect(devoluciones).toHaveLength(1);
    expect(devoluciones[0]).toMatchObject({ last_characters: 'ab12', amount: 129 });
    // Devuelta en Shopify (lo apunta pos-gift-card): deja de estar pendiente.
    await sql`INSERT INTO gift_card_charges (business_id, kind, status, idempotency_key, shopify_gift_card_id, amount, return_id)
              VALUES (${negocio}, 'credit', 'done', ${devoluciones[0].id}, ${TARJETA}, 129, ${devoluciones[0].id})`;
    const despues = await asUser(sql, admin, (tx) => tx<{ kind: string }[]>`SELECT kind FROM public.get_gift_card_pending(${negocio})`);
    expect(despues.filter((p) => p.kind === 'return_credit')).toHaveLength(0);
    await expect(asUser(sql, staff, (tx) => tx`SELECT * FROM public.get_gift_card_pending(${negocio})`)).rejects.toMatchObject(DENEGADO);
  });

  it('los cobros se leen en el negocio; nadie los escribe a mano, y las búsquedas no se leen', async () => {
    const propios = await asUser(sql, staff, (tx) => tx`SELECT id FROM gift_card_charges`);
    expect(propios.length).toBeGreaterThan(0);
    await expect(asUser(sql, ajeno, (tx) => tx`SELECT id FROM gift_card_charges WHERE business_id = ${negocio}`)).resolves.toHaveLength(0);
    await expect(asAnon(sql, (tx) => tx`SELECT id FROM gift_card_charges`)).rejects.toMatchObject(DENEGADO);
    await expect(asUser(sql, owner, (tx) => tx`
      INSERT INTO gift_card_charges (business_id, kind, idempotency_key, shopify_gift_card_id, amount)
      VALUES (${negocio}, 'debit', gen_random_uuid(), ${TARJETA}, 5)`)).rejects.toMatchObject(DENEGADO);
    await expect(asUser(sql, owner, (tx) => tx`UPDATE gift_card_charges SET sale_id = NULL WHERE business_id = ${negocio}`)).rejects.toMatchObject(DENEGADO);
    await sql`INSERT INTO gift_card_lookups (business_id, user_id, found) VALUES (${negocio}, ${staff}, false)`;
    // De una búsqueda solo se guarda el id de la tarjeta encontrada, nunca un código.
    await sql`INSERT INTO gift_card_lookups (business_id, user_id, found, gift_card_id) VALUES (${negocio}, ${staff}, true, ${TARJETA})`;
    await expect(sql`INSERT INTO gift_card_lookups (business_id, user_id, found, gift_card_id) VALUES (${negocio}, ${staff}, true, 'a5bh6h64b329j4k7')`)
      .rejects.toMatchObject(CHECK);
    await expect(asUser(sql, owner, (tx) => tx`SELECT * FROM gift_card_lookups`)).rejects.toMatchObject(DENEGADO);
    const [f] = await sql<{ anon: boolean; auth: boolean }[]>`
      SELECT has_function_privilege('anon', 'public.get_gift_card_pending(uuid)', 'EXECUTE') AS anon,
             has_function_privilege('authenticated', 'public.get_gift_card_pending(uuid)', 'EXECUTE') AS auth`;
    expect(f).toEqual({ anon: false, auth: true });
  });
});
