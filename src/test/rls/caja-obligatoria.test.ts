// @vitest-environment node
// 0069: sin caja abierta no se cobra ni se devuelve dinero. Parte 3 del plan
// 2026-12-23_plan_tpv_cobrar_sin_caja.md (el 23/12 se guardaron 2 ventas con tarjeta sin caja).
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { asUser, createTestDb, createUser, RLS_DB_URL, type Sql, type TestDb } from './harness';

const NO_VALIDO = { code: '22023' };
const IVA = 21;
const r2 = (n: number) => Math.round(n * 100) / 100;

describe.skipIf(!RLS_DB_URL)('RLS · caja obligatoria para cobrar y devolver (0069)', () => {
  let db: TestDb;
  let sql: Sql;
  let owner: string;
  let staff: string;
  let negocio: string;
  let otroNegocio: string;
  let producto: string;
  let caja: string;
  let ventaConTarjeta: string;
  let otraVenta: string;

  const vender = (opts: {
    metodo: string; caja?: string | null; pagos?: { method: string; amount: number }[];
    vale?: string; importeVale?: number; entregado?: number;
  }) => {
    const items = [{ product_id: producto, variant_id: null, product_name: 'Botín', quantity: 1, unit_price: 100, total: 100 }];
    const base = r2(100 / (1 + IVA / 100));
    return asUser(sql, staff, (tx) => tx<{ sale_id: string }[]>`
      SELECT * FROM public.create_sale_with_items(
        _business_id => ${negocio}, _items => ${sql.json(items as never)}::jsonb, _payment_method => ${opts.metodo},
        _subtotal => ${base}, _tax => ${r2(100 - base)}, _total => 100, _discount => 0,
        _cash_received => ${opts.entregado ?? null}, _register_session_id => ${opts.caja ?? null},
        _voucher_code => ${opts.vale ?? null}, _voucher_amount => ${opts.importeVale ?? null},
        _payments => ${opts.pagos ? sql.json(opts.pagos as never) : null}::jsonb)`).then((r) => r[0].sale_id);
  };
  const devolver = async (venta: string, metodo: string | null) => {
    const [item] = await sql<{ id: string }[]>`SELECT id FROM sale_items WHERE sale_id = ${venta}`;
    return asUser(sql, staff, (tx) => tx<{ return_id: string }[]>`
      SELECT * FROM public.create_sale_return(${negocio}, ${venta}, ${sql.json([{ sale_item_id: item.id, quantity: 1 }])}::jsonb,
        'Talla', ${metodo}, true)`).then((r) => r[0].return_id);
  };
  const contar = async () => {
    const [r] = await sql<{ ventas: number; devoluciones: number }[]>`
      SELECT (SELECT count(*)::int FROM sales WHERE business_id = ${negocio}) AS ventas,
             (SELECT count(*)::int FROM sale_returns WHERE business_id = ${negocio}) AS devoluciones`;
    return r;
  };
  const cajaDe = async (tabla: 'sales' | 'sale_returns', id: string) =>
    (await sql<{ c: string | null }[]>`SELECT register_session_id AS c FROM ${sql(tabla)} WHERE id = ${id}`)[0].c;
  const cerrarCaja = () => sql`UPDATE cash_register_sessions SET status = 'closed', closed_at = now() WHERE id = ${caja}`;

  beforeAll(async () => {
    db = await createTestDb();
    sql = db.sql;
    owner = await createUser(sql, 'owner@ejemplo.test');
    staff = await createUser(sql, 'tienda@ejemplo.test');
    const ajeno = await createUser(sql, 'ajeno@ejemplo.test');
    const [b] = await asUser(sql, owner, (tx) => tx<{ id: string }[]>`SELECT public.create_business('Tienda', null) AS id`);
    negocio = b.id;
    const [o] = await asUser(sql, ajeno, (tx) => tx<{ id: string }[]>`SELECT public.create_business('Otra', null) AS id`);
    otroNegocio = o.id;
    await sql`INSERT INTO business_members (business_id, user_id, role, is_active) VALUES (${negocio}, ${staff}, 'staff', true)`;
    const [p] = await sql<{ id: string }[]>`
      INSERT INTO products (business_id, name, price, stock_quantity, track_inventory) VALUES (${negocio}, 'Botín', 100, 100, true) RETURNING id`;
    producto = p.id;
    await sql`INSERT INTO store_vouchers (business_id, code, initial_amount, balance, origin) VALUES (${negocio}, 'VALE-CAJA69', 100, 100, 'import')`;
  }, 120_000);

  afterAll(async () => {
    await db?.drop();
  });

  it('sin caja abierta no se vende con ninguna forma de pago, y no se toca nada', async () => {
    const antes = await contar();
    const casos: Parameters<typeof vender>[0][] = [
      { metodo: 'cash', entregado: 100 },
      { metodo: 'card' },
      { metodo: 'mixed', pagos: [{ method: 'card', amount: 60 }, { method: 'cash', amount: 40 }], entregado: 40 },
      { metodo: 'store_credit', vale: 'VALE-CAJA69', importeVale: 100 },
      // La comprobación va antes de mirar el cargo de la tarjeta regalo: con la caja cerrada no se usa.
      { metodo: 'gift_card' },
    ];
    for (const caso of casos) {
      await expect(vender(caso), caso.metodo).rejects.toMatchObject({ ...NO_VALIDO, message: 'La caja está cerrada: ábrela para cobrar' });
    }
    expect(await contar()).toEqual(antes);
    const [vale] = await sql<{ b: number }[]>`SELECT balance::float AS b FROM store_vouchers WHERE code = 'VALE-CAJA69'`;
    expect(vale.b).toBe(100);
    const [stock] = await sql<{ s: number }[]>`SELECT stock_quantity::float AS s FROM products WHERE id = ${producto}`;
    expect(stock.s).toBe(100);
  });

  it('con la caja de otro negocio abierta, tampoco', async () => {
    await sql`INSERT INTO cash_register_sessions (business_id, status, opening_amount) VALUES (${otroNegocio}, 'open', 0)`;
    await expect(vender({ metodo: 'card' })).rejects.toMatchObject({ ...NO_VALIDO, message: expect.stringContaining('La caja está cerrada') });
  });

  it('con la caja abierta se vende con tarjeta y la venta va a esa caja, se indique o no', async () => {
    const [c] = await asUser(sql, owner, (tx) => tx<{ id: string }[]>`SELECT public.open_register_session(${negocio}, 50) AS id`);
    caja = c.id;
    ventaConTarjeta = await vender({ metodo: 'card' });
    expect(await cajaDe('sales', ventaConTarjeta)).toBe(caja);
    otraVenta = await vender({ metodo: 'card', caja });
    expect(await cajaDe('sales', otraVenta)).toBe(caja);
    const enEfectivo = await vender({ metodo: 'cash', entregado: 100 });
    expect(await cajaDe('sales', enEfectivo)).toBe(caja);
  });

  it('si el TPV manda una caja que ya se cerró (otro equipo), se rechaza aunque se abra otra', async () => {
    const vieja = caja;
    await cerrarCaja();
    const [c] = await asUser(sql, owner, (tx) => tx<{ id: string }[]>`SELECT public.open_register_session(${negocio}, 50) AS id`);
    caja = c.id;
    await expect(vender({ metodo: 'card', caja: vieja })).rejects.toMatchObject({ ...NO_VALIDO, message: 'La caja está cerrada' });
  });

  it('sin caja abierta no se devuelve en efectivo, a tarjeta ni a la tarjeta regalo', async () => {
    await cerrarCaja();
    const antes = await contar();
    await expect(devolver(ventaConTarjeta, 'cash')).rejects.toMatchObject({ ...NO_VALIDO, message: 'La caja está cerrada: ábrela para devolver en efectivo' });
    await expect(devolver(ventaConTarjeta, 'card')).rejects.toMatchObject({ ...NO_VALIDO, message: 'La caja está cerrada: ábrela para devolver a tarjeta' });
    await expect(devolver(ventaConTarjeta, 'gift_card')).rejects.toMatchObject({ ...NO_VALIDO, message: 'La caja está cerrada: ábrela para devolver a la tarjeta regalo' });
    expect(await contar()).toEqual(antes);
  });

  it('un vale de tienda o una transferencia no necesitan caja: no pasan por el cajón ni por el datáfono', async () => {
    const conVale = await devolver(ventaConTarjeta, 'store_credit');
    expect(await cajaDe('sale_returns', conVale)).toBeNull();
    const porTransferencia = await devolver(otraVenta, 'transfer');
    expect(await cajaDe('sale_returns', porTransferencia)).toBeNull();
    const [v] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM store_vouchers WHERE business_id = ${negocio} AND origin <> 'import'`;
    expect(v.n).toBe(1);
  });

  it('con la caja abierta, la devolución a tarjeta va a esa caja', async () => {
    const [c] = await asUser(sql, owner, (tx) => tx<{ id: string }[]>`SELECT public.open_register_session(${negocio}, 50) AS id`);
    caja = c.id;
    const venta = await vender({ metodo: 'card' });
    const dev = await devolver(venta, 'card');
    expect(await cajaDe('sale_returns', dev)).toBe(caja);
    const [r] = await asUser(sql, owner, (tx) => tx<{ n: number }[]>`
      SELECT refunds_count::int AS n FROM public.get_register_summary(${caja}) WHERE payment_method = 'card'`);
    expect(r.n).toBe(1);
  });

  it('permisos, search_path y una sola versión de cada función; la migración se puede aplicar otra vez', async () => {
    const migracion = readFileSync(resolve(process.cwd(), 'drizzle/migrations/0069_caja_obligatoria.sql'), 'utf8');
    await sql.unsafe(migracion);
    await sql.unsafe(migracion);
    const filas = await sql<{ proname: string; n: number; anon: boolean; auth: boolean; path: boolean; definer: boolean }[]>`
      SELECT p.proname, count(*) OVER (PARTITION BY p.proname)::int AS n,
             has_function_privilege('anon', p.oid, 'EXECUTE') AS anon,
             has_function_privilege('authenticated', p.oid, 'EXECUTE') AS auth,
             COALESCE('search_path=public' = ANY (p.proconfig), false) AS path, p.prosecdef AS definer
      FROM pg_proc p WHERE p.proname IN ('create_sale_with_items', 'create_sale_return') ORDER BY 1`;
    expect(filas.map(({ proname, ...r }) => [proname, r])).toEqual([
      ['create_sale_return', { n: 1, anon: false, auth: true, path: true, definer: true }],
      ['create_sale_with_items', { n: 1, anon: false, auth: true, path: true, definer: true }],
    ]);
    // Después de aplicarla otra vez, sigue rechazando la venta con tarjeta sin caja.
    await cerrarCaja();
    await expect(vender({ metodo: 'card' })).rejects.toMatchObject({ ...NO_VALIDO, message: expect.stringContaining('La caja está cerrada') });
  });
});
