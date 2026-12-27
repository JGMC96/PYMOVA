// @vitest-environment node
// 0070: «Cambiar talla» en un solo paso (plan 2026-12-27_plan_cambio_talla.md, aprobado el 27/12).
// Lo imprescindible para el usuario: que el stock de las dos tallas llegue a Shopify y a Stockagile
// una sola vez. La devolución del par viejo y la venta del nuevo van en una transacción y disparan
// los triggers de siempre: +1 de la talla devuelta (si se repone) y −1 de la nueva.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { asAnon, asUser, createTestDb, createUser, RLS_DB_URL, type Sql, type TestDb } from './harness';

const NO_VALIDO = { code: '22023' };
const PERMISO_DENEGADO = { code: '42501' };
const IVA = 21;
const TIENDA = 'gid://shopify/Location/1';
const r2 = (n: number) => Math.round(n * 100) / 100;

describe.skipIf(!RLS_DB_URL)('RLS · cambiar talla en un paso (0070)', () => {
  let db: TestDb;
  let sql: Sql;
  let owner: string;
  let ajeno: string;
  let negocio: string;
  let caja: string | null = null;
  let bota: string;
  const talla: Record<string, string> = {};
  let zueco: string;
  let ajenaVariante: string;
  /** Con dependientes con PIN, las ventas de preparación van con la sesión de la propietaria. */
  let sesionVenta: string | null = null;

  type Linea = { variante: string; nombre: string; precio: number; neto?: number; cantidad?: number };
  /** Venta de tienda (por defecto, con tarjeta). */
  const vender = async (lineas: Linea[], opts: { metodo?: string; pagos?: { method: string; amount: number }[]; vale?: string; importeVale?: number } = {}) => {
    const items = lineas.map((l) => ({
      product_id: bota, variant_id: l.variante, product_name: l.nombre, quantity: l.cantidad ?? 1,
      unit_price: l.precio, total: l.neto ?? r2(l.precio * (l.cantidad ?? 1)),
    }));
    const total = r2(items.reduce((s, i) => s + i.total, 0));
    const descuento = r2(items.reduce((s, i) => s + i.unit_price * i.quantity - i.total, 0));
    const base = r2(total / (1 + IVA / 100));
    const [r] = await asUser(sql, owner, (tx) => tx<{ sale_id: string }[]>`
      SELECT * FROM public.create_sale_with_items(
        _business_id => ${negocio}, _items => ${sql.json(items as never)}::jsonb, _payment_method => ${opts.metodo ?? 'card'},
        _subtotal => ${base}, _tax => ${r2(total - base)}, _total => ${total}, _discount => ${descuento},
        _voucher_code => ${opts.vale ?? null}, _voucher_amount => ${opts.importeVale ?? null},
        _payments => ${opts.pagos ? sql.json(opts.pagos as never) : null}::jsonb, _seller_session_id => ${sesionVenta})`);
    return r.sale_id;
  };

  const lineaDe = async (venta: string, variante?: string) => {
    const rows = await sql<{ id: string }[]>`
      SELECT id FROM sale_items WHERE sale_id = ${venta} AND (${variante ?? null}::uuid IS NULL OR variant_id = ${variante ?? null}::uuid)`;
    return rows[0].id;
  };

  type Cambio = {
    venta: string;
    lineas: { sale_item_id: string; quantity: number; new_variant_id: string; keep_price?: boolean }[];
    reponer?: boolean;
    metodo?: string | null;
    esperada?: number | null;
    entregado?: number | null;
    usuario?: string;
    vendedor?: string | null;
    autorizacion?: string | null;
    autorizacionPlazo?: string | null;
    autorizacionPrecio?: string | null;
  };
  type Resultado = { return_id: string; return_number: string; sale_id: string; sale_number: string; difference: number };
  const cambiar = async (c: Cambio) => {
    const [r] = await asUser(sql, c.usuario ?? owner, (tx) => tx<Resultado[]>`
      SELECT return_id, return_number, sale_id, sale_number, difference::float AS difference
      FROM public.create_size_exchange(
        _business_id => ${negocio}, _sale_id => ${c.venta}, _lines => ${sql.json(c.lineas as never)}::jsonb,
        _restock => ${c.reponer ?? true}, _difference_method => ${c.metodo ?? null}, _expected_difference => ${c.esperada ?? null},
        _cash_received => ${c.entregado ?? null}, _seller_session_id => ${c.vendedor ?? null},
        _authorization_id => ${c.autorizacion ?? null}, _late_authorization_id => ${c.autorizacionPlazo ?? null},
        _price_authorization_id => ${c.autorizacionPrecio ?? null})`);
    return r;
  };

  const stock = async (variante: string) =>
    (await sql<{ s: number }[]>`SELECT stock_quantity::float AS s FROM product_variants WHERE id = ${variante}`)[0].s;
  const envios = async (desde: Date) => sql<{ variante: string; delta: number; origen: string }[]>`
    SELECT local_variant_id AS variante, delta::float AS delta, source_table AS origen
    FROM shopify_inventory_pushes WHERE business_id = ${negocio} AND created_at >= ${desde} ORDER BY delta DESC`;
  const movimientos = async (desde: Date) => sql<{ variante: string; cantidad: number; motivo: string }[]>`
    SELECT local_variant_id AS variante, quantity::float AS cantidad, reason AS motivo
    FROM stockagile_stock_moves WHERE business_id = ${negocio} AND created_at >= ${desde}`;
  const contar = async () => {
    const [r] = await sql<{ ventas: number; devoluciones: number; envios: number; movimientos: number }[]>`
      SELECT (SELECT count(*)::int FROM sales WHERE business_id = ${negocio}) AS ventas,
             (SELECT count(*)::int FROM sale_returns WHERE business_id = ${negocio}) AS devoluciones,
             (SELECT count(*)::int FROM shopify_inventory_pushes WHERE business_id = ${negocio}) AS envios,
             (SELECT count(*)::int FROM stockagile_stock_moves WHERE business_id = ${negocio}) AS movimientos`;
    return r;
  };
  const ahora = async () => (await sql<{ t: Date }[]>`SELECT clock_timestamp() AS t`)[0].t;
  const abrirCaja = async () => {
    const [c] = await asUser(sql, owner, (tx) => tx<{ id: string }[]>`SELECT public.open_register_session(${negocio}, 50) AS id`);
    caja = c.id;
  };
  const resumen = async () => {
    const rows = await asUser(sql, owner, (tx) => tx<{ payment_method: string; total_amount: number; refunds_amount: number }[]>`
      SELECT payment_method, total_amount::float AS total_amount, refunds_amount::float AS refunds_amount
      FROM public.get_register_summary(${caja})`);
    return Object.fromEntries(rows.map((r) => [r.payment_method, { ventas: r.total_amount, devoluciones: r.refunds_amount }]));
  };
  const efectivoEsperado = async () =>
    (await sql<{ e: number }[]>`SELECT public.register_expected_cash(${caja})::float AS e`)[0].e;

  beforeAll(async () => {
    db = await createTestDb();
    sql = db.sql;
    owner = await createUser(sql, 'owner@ejemplo.test');
    ajeno = await createUser(sql, 'ajeno@ejemplo.test');
    const [b] = await asUser(sql, owner, (tx) => tx<{ id: string }[]>`SELECT public.create_business('Tienda', null) AS id`);
    negocio = b.id;
    const [o] = await asUser(sql, ajeno, (tx) => tx<{ id: string }[]>`SELECT public.create_business('Otra', null) AS id`);
    await sql`
      INSERT INTO shopify_connections (business_id, shop_domain, default_location_gid, stock_push_enabled)
      VALUES (${negocio}, 'prueba.myshopify.com', ${TIENDA}, true)`;
    await sql`INSERT INTO stockagile_connections (business_id) VALUES (${negocio})`;
    const [p] = await sql<{ id: string }[]>`
      INSERT INTO products (business_id, name, price, stock_quantity, track_inventory) VALUES (${negocio}, 'Bota', 100, 0, true) RETURNING id`;
    bota = p.id;
    for (const [nombre, precio, unidades] of [['38', 100, 50], ['39', 100, 50], ['40', 100, 0], ['41', 120, 50]] as const) {
      const [v] = await sql<{ id: string }[]>`
        INSERT INTO product_variants (business_id, product_id, name, price, cost_price, stock_quantity)
        VALUES (${negocio}, ${bota}, ${nombre}, ${precio}, 30, ${unidades}) RETURNING id`;
      talla[nombre] = v.id;
    }
    const [z] = await sql<{ id: string }[]>`
      INSERT INTO products (business_id, name, price, stock_quantity, track_inventory) VALUES (${negocio}, 'Zueco', 100, 0, true) RETURNING id`;
    const [zv] = await sql<{ id: string }[]>`
      INSERT INTO product_variants (business_id, product_id, name, price, stock_quantity) VALUES (${negocio}, ${z.id}, '38', 100, 5) RETURNING id`;
    zueco = zv.id;
    const [ap] = await sql<{ id: string }[]>`
      INSERT INTO products (business_id, name, price, stock_quantity, track_inventory) VALUES (${o.id}, 'Bota', 100, 0, true) RETURNING id`;
    const [av] = await sql<{ id: string }[]>`
      INSERT INTO product_variants (business_id, product_id, name, price, stock_quantity) VALUES (${o.id}, ${ap.id}, '39', 100, 5) RETURNING id`;
    ajenaVariante = av.id;
  }, 120_000);

  afterAll(async () => {
    await db?.drop();
  });

  it('sin caja abierta no se hace el cambio, tampoco sin diferencia, y no se toca nada', async () => {
    await abrirCaja();
    const venta = await vender([{ variante: talla['38'], nombre: 'Bota · 38', precio: 100 }]);
    await sql`UPDATE cash_register_sessions SET status = 'closed', closed_at = now() WHERE id = ${caja}`;
    const antes = await contar();
    const s38 = await stock(talla['38']);
    await expect(cambiar({ venta, lineas: [{ sale_item_id: await lineaDe(venta), quantity: 1, new_variant_id: talla['39'] }] }))
      .rejects.toMatchObject({ ...NO_VALIDO, message: 'La caja está cerrada: ábrela para hacer el cambio' });
    expect(await contar()).toEqual(antes);
    expect(await stock(talla['38'])).toBe(s38);
    await abrirCaja();
  });

  it('38 → 39 con reposición: +1 de la 38 y −1 de la 39, un envío de cada una y un solo movimiento de Stockagile', async () => {
    const venta = await vender([{ variante: talla['38'], nombre: 'Bota · 38', precio: 100 }]);
    const s38 = await stock(talla['38']);
    const s39 = await stock(talla['39']);
    const desde = await ahora();
    const r = await cambiar({ venta, lineas: [{ sale_item_id: await lineaDe(venta), quantity: 1, new_variant_id: talla['39'] }], esperada: 0 });
    expect(r.difference).toBe(0);
    expect(r.return_number).toMatch(/^DEV-/);

    expect(await stock(talla['38'])).toBe(s38 + 1);
    expect(await stock(talla['39'])).toBe(s39 - 1);
    expect(await envios(desde)).toEqual([
      { variante: talla['38'], delta: 1, origen: 'sale_return_items' },
      { variante: talla['39'], delta: -1, origen: 'sale_items' },
    ]);
    expect(await movimientos(desde)).toEqual([{ variante: talla['38'], cantidad: 1, motivo: 'return' }]);

    const [dev] = await sql<{ metodo: string; total: number; credito: number; venta: string; reparto: unknown; caja: string }[]>`
      SELECT refund_method AS metodo, total::float AS total, exchange_credit::float AS credito, exchange_sale_id AS venta,
             exchange_allocation AS reparto, register_session_id AS caja
      FROM sale_returns WHERE id = ${r.return_id}`;
    expect(dev).toMatchObject({ metodo: 'exchange', total: 100, credito: 100, venta: r.sale_id, caja });
    expect(dev.reparto).toEqual([{ method: 'card', amount: 100 }]);
    const [nueva] = await sql<{ metodo: string; total: number; devolucion: string; reparto: unknown; notas: string; caja: string }[]>`
      SELECT payment_method AS metodo, total::float AS total, exchange_return_id AS devolucion, exchange_allocation AS reparto,
             notes AS notas, register_session_id AS caja
      FROM sales WHERE id = ${r.sale_id}`;
    expect(nueva).toMatchObject({ metodo: 'exchange', total: 100, devolucion: r.return_id, caja });
    expect(nueva.notas).toContain('Cambio de talla del ticket');
    expect(nueva.reparto).toEqual([{ method: 'card', amount: 100 }]);
    const pagos = await sql<{ method: string; amount: number }[]>`SELECT method, amount::float AS amount FROM sale_payments WHERE sale_id = ${r.sale_id}`;
    expect(pagos).toEqual([{ method: 'exchange', amount: 100 }]);

    // En la caja, el cambio no es dinero: va en «Cambio» y suma y resta lo mismo.
    const res = await resumen();
    expect(res.exchange).toEqual({ ventas: 100, devoluciones: 100 });
    expect(await efectivoEsperado()).toBe(50);
  });

  it('sin reponer (par defectuoso): la 38 no sube en ningún sitio y la 39 baja igual', async () => {
    const venta = await vender([{ variante: talla['38'], nombre: 'Bota · 38', precio: 100 }]);
    const s38 = await stock(talla['38']);
    const s39 = await stock(talla['39']);
    const desde = await ahora();
    await cambiar({ venta, lineas: [{ sale_item_id: await lineaDe(venta), quantity: 1, new_variant_id: talla['39'] }], reponer: false });
    expect(await stock(talla['38'])).toBe(s38);
    expect(await stock(talla['39'])).toBe(s39 - 1);
    expect(await envios(desde)).toEqual([{ variante: talla['39'], delta: -1, origen: 'sale_items' }]);
    expect(await movimientos(desde)).toEqual([]);
  });

  it('la misma talla: con reposición se rechaza; sin reponer (defectuoso) se acepta con un solo envío −1', async () => {
    const venta = await vender([{ variante: talla['38'], nombre: 'Bota · 38', precio: 100 }]);
    const linea = await lineaDe(venta);
    await expect(cambiar({ venta, lineas: [{ sale_item_id: linea, quantity: 1, new_variant_id: talla['38'] }] }))
      .rejects.toMatchObject({ ...NO_VALIDO, message: expect.stringContaining('Es la misma talla') });
    const s38 = await stock(talla['38']);
    const desde = await ahora();
    await cambiar({ venta, lineas: [{ sale_item_id: linea, quantity: 1, new_variant_id: talla['38'] }], reponer: false });
    expect(await stock(talla['38'])).toBe(s38 - 1);
    expect(await envios(desde)).toEqual([{ variante: talla['38'], delta: -1, origen: 'sale_items' }]);
    expect(await movimientos(desde)).toEqual([]);
  });

  it('otro modelo, una talla de otro negocio o una talla sin stock: rechazado y sin tocar nada', async () => {
    const venta = await vender([{ variante: talla['38'], nombre: 'Bota · 38', precio: 100 }]);
    const linea = await lineaDe(venta);
    const antes = await contar();
    await expect(cambiar({ venta, lineas: [{ sale_item_id: linea, quantity: 1, new_variant_id: zueco }] }))
      .rejects.toMatchObject({ ...NO_VALIDO, message: 'Solo se puede cambiar por otra talla del mismo modelo' });
    await expect(cambiar({ venta, lineas: [{ sale_item_id: linea, quantity: 1, new_variant_id: ajenaVariante }] }))
      .rejects.toMatchObject(PERMISO_DENEGADO);
    await expect(cambiar({ venta, lineas: [{ sale_item_id: linea, quantity: 1, new_variant_id: talla['40'] }] }))
      .rejects.toThrow(/Stock insuficiente/);
    await expect(cambiar({ venta, lineas: [{ sale_item_id: linea, quantity: 2, new_variant_id: talla['39'] }] }))
      .rejects.toMatchObject({ ...NO_VALIDO, message: expect.stringContaining('No puedes cambiar más unidades') });
    expect(await contar()).toEqual(antes);
  });

  it('la talla nueva cuesta más: la diferencia se cobra (efectivo con cambio) y entra en el cajón', async () => {
    const venta = await vender([{ variante: talla['38'], nombre: 'Bota · 38', precio: 100 }]);
    const linea = await lineaDe(venta);
    await expect(cambiar({ venta, lineas: [{ sale_item_id: linea, quantity: 1, new_variant_id: talla['41'] }] }))
      .rejects.toMatchObject({ ...NO_VALIDO, message: 'Indica cómo se cobra la diferencia: efectivo o tarjeta' });
    await expect(cambiar({ venta, lineas: [{ sale_item_id: linea, quantity: 1, new_variant_id: talla['41'] }], metodo: 'cash', esperada: 0 }))
      .rejects.toMatchObject({ ...NO_VALIDO, message: expect.stringContaining('La diferencia ha cambiado') });
    const efectivo = await efectivoEsperado();
    const r = await cambiar({ venta, lineas: [{ sale_item_id: linea, quantity: 1, new_variant_id: talla['41'] }], metodo: 'cash', esperada: 20, entregado: 50 });
    expect(r.difference).toBe(20);
    const [nueva] = await sql<{ metodo: string; total: number; entregado: number; cambio: number }[]>`
      SELECT payment_method AS metodo, total::float AS total, cash_received::float AS entregado, change_given::float AS cambio
      FROM sales WHERE id = ${r.sale_id}`;
    expect(nueva).toEqual({ metodo: 'mixed', total: 120, entregado: 50, cambio: 30 });
    const pagos = await sql<{ method: string; amount: number }[]>`
      SELECT method, amount::float AS amount FROM sale_payments WHERE sale_id = ${r.sale_id} ORDER BY method DESC`;
    expect(pagos).toEqual([{ method: 'exchange', amount: 100 }, { method: 'cash', amount: 20 }]);
    const [dev] = await sql<{ metodo: string; credito: number; reparto: unknown }[]>`
      SELECT refund_method AS metodo, exchange_credit::float AS credito, exchange_allocation AS reparto FROM sale_returns WHERE id = ${r.return_id}`;
    expect(dev).toEqual({ metodo: 'exchange', credito: 100, reparto: [{ method: 'card', amount: 100 }] });
    expect(await efectivoEsperado()).toBe(efectivo + 20);
  });

  it('la talla nueva cuesta menos: una sola devolución con la diferencia, y el reparto guardado cuadra con el pago mixto', async () => {
    const venta = await vender([{ variante: talla['41'], nombre: 'Bota · 41', precio: 120 }], {
      metodo: 'mixed', pagos: [{ method: 'card', amount: 70 }, { method: 'cash', amount: 50 }],
    });
    const efectivo = await efectivoEsperado();
    const devolucionesAntes = (await contar()).devoluciones;
    const r = await cambiar({ venta, lineas: [{ sale_item_id: await lineaDe(venta), quantity: 1, new_variant_id: talla['38'] }], metodo: 'cash', esperada: -20 });
    expect(r.difference).toBe(-20);
    expect((await contar()).devoluciones).toBe(devolucionesAntes + 1);
    const [dev] = await sql<{ metodo: string; total: number; credito: number; reparto: unknown }[]>`
      SELECT refund_method AS metodo, total::float AS total, exchange_credit::float AS credito, exchange_allocation AS reparto
      FROM sale_returns WHERE id = ${r.return_id}`;
    // Shopify reembolsa los 120 en el pedido original (primero el efectivo, que es como se devuelve la
    // diferencia) y el pedido nuevo apunta 100 con las mismas pasarelas menos los 20 devueltos.
    expect(dev).toEqual({ metodo: 'cash', total: 120, credito: 100, reparto: [{ method: 'cash', amount: 50 }, { method: 'card', amount: 70 }] });
    const [nueva] = await sql<{ metodo: string; reparto: unknown }[]>`
      SELECT payment_method AS metodo, exchange_allocation AS reparto FROM sales WHERE id = ${r.sale_id}`;
    expect(nueva).toEqual({ metodo: 'exchange', reparto: [{ method: 'cash', amount: 30 }, { method: 'card', amount: 70 }] });
    // Del cajón solo salen los 20 de la diferencia.
    expect(await efectivoEsperado()).toBe(efectivo - 20);
  });

  it('la diferencia en vale: el vale es de la diferencia; y nunca a la tarjeta regalo', async () => {
    const venta = await vender([{ variante: talla['41'], nombre: 'Bota · 41', precio: 120 }]);
    const linea = await lineaDe(venta);
    await expect(cambiar({ venta, lineas: [{ sale_item_id: linea, quantity: 1, new_variant_id: talla['39'] }], metodo: 'gift_card' }))
      .rejects.toMatchObject({ ...NO_VALIDO, message: 'Indica cómo se devuelve la diferencia: efectivo, tarjeta o vale' });
    const r = await cambiar({ venta, lineas: [{ sale_item_id: linea, quantity: 1, new_variant_id: talla['39'] }], metodo: 'store_credit' });
    const vales = await sql<{ inicial: number; saldo: number }[]>`
      SELECT initial_amount::float AS inicial, balance::float AS saldo FROM store_vouchers WHERE source_return_id = ${r.return_id}`;
    expect(vales).toEqual([{ inicial: 20, saldo: 20 }]);
  });

  it('varios pares del mismo ticket en un cambio, con el descuento del ticket heredado', async () => {
    const venta = await vender([
      { variante: talla['38'], nombre: 'Bota · 38', precio: 100, neto: 80 },
      { variante: talla['39'], nombre: 'Bota · 39', precio: 100, neto: 80 },
    ]);
    const s41 = await stock(talla['41']);
    const r = await cambiar({
      venta,
      lineas: [
        { sale_item_id: await lineaDe(venta, talla['38']), quantity: 1, new_variant_id: talla['39'] },
        { sale_item_id: await lineaDe(venta, talla['39']), quantity: 1, new_variant_id: talla['41'] },
      ],
      metodo: 'card',
    });
    // 39 a 100 con un 20 % = 80; 41 a 120 con un 20 % = 96. Devuelve 160 y se lleva 176.
    expect(r.difference).toBe(16);
    expect(await stock(talla['41'])).toBe(s41 - 1);
    const lineas = await sql<{ total: number; descuento: number }[]>`
      SELECT total::float AS total, discount::float AS descuento FROM sale_items WHERE sale_id = ${r.sale_id} ORDER BY total`;
    expect(lineas).toEqual([{ total: 80, descuento: 20 }, { total: 96, descuento: 24 }]);
  });

  it('dejar el precio pagado: la talla más cara sale al precio del par devuelto, sin diferencia', async () => {
    const venta = await vender([{ variante: talla['38'], nombre: 'Bota · 38', precio: 100 }]);
    const r = await cambiar({ venta, lineas: [{ sale_item_id: await lineaDe(venta), quantity: 1, new_variant_id: talla['41'], keep_price: true }] });
    expect(r.difference).toBe(0);
    const [l] = await sql<{ total: number; descuento: number }[]>`
      SELECT total::float AS total, discount::float AS descuento FROM sale_items WHERE sale_id = ${r.sale_id}`;
    expect(l).toEqual({ total: 100, descuento: 20 });
  });

  it('ticket pagado con tarjeta regalo: la diferencia a favor va en efectivo y la tarjeta no recibe saldo', async () => {
    const [c] = await sql<{ id: string }[]>`
      INSERT INTO gift_card_charges (business_id, kind, status, idempotency_key, shopify_gift_card_id, last_characters, amount, currency, balance_after)
      VALUES (${negocio}, 'debit', 'done', gen_random_uuid(), 'gid://shopify/GiftCard/1', 'ab12', 120, 'EUR', 0) RETURNING id`;
    const venta = await vender([{ variante: talla['41'], nombre: 'Bota · 41', precio: 120 }], {
      metodo: 'mixed', pagos: [{ method: 'gift_card', amount: 120, charge_id: c.id } as never],
    });
    const cobros = (await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM gift_card_charges WHERE business_id = ${negocio}`)[0].n;
    const r = await cambiar({ venta, lineas: [{ sale_item_id: await lineaDe(venta), quantity: 1, new_variant_id: talla['39'] }], metodo: 'cash' });
    const [dev] = await sql<{ metodo: string; reparto: unknown }[]>`
      SELECT refund_method AS metodo, exchange_allocation AS reparto FROM sale_returns WHERE id = ${r.return_id}`;
    // En Shopify el reembolso va contra el cobro manual «Tarjeta regalo»; nunca a pos-gift-card.
    expect(dev).toEqual({ metodo: 'cash', reparto: [{ method: 'gift_card', amount: 120 }] });
    expect((await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM gift_card_charges WHERE business_id = ${negocio}`)[0].n).toBe(cobros);
    const pagos = await sql<{ method: string }[]>`SELECT method FROM sale_payments WHERE sale_id = ${r.sale_id}`;
    expect(pagos.map((p) => p.method)).toEqual(['exchange']);
  });

  it('en los informes, «Cambio» suma y resta lo mismo y el desglose por forma de pago cuadra con el total', async () => {
    const [rep] = await asUser(sql, owner, (tx) => tx<{ r: { current: { net_total: number }; by_payment: { m: string; cur_net: number }[] } }[]>`
      SELECT public.get_sales_report_v2(${negocio}, current_date - 1, current_date + 1) AS r`);
    const porForma = Object.fromEntries(rep.r.by_payment.map((p) => [p.m, Number(p.cur_net)]));
    expect(porForma.exchange ?? 0).toBeCloseTo(0, 2);
    const suma = rep.r.by_payment.reduce((s, p) => s + Number(p.cur_net), 0);
    expect(suma).toBeCloseTo(Number(rep.r.current.net_total), 2);
    const [v1] = await asUser(sql, owner, (tx) => tx<{ r: { by_payment: { method?: string; m?: string; net?: number; cur_net?: number }[] } }[]>`
      SELECT public.get_sales_report(${negocio}, current_date - 1, current_date + 1) AS r`);
    expect(v1.r).toBeTruthy();
  });

  it('«exchange» no entra por las RPC de siempre', async () => {
    const venta = await vender([{ variante: talla['38'], nombre: 'Bota · 38', precio: 100 }]);
    const linea = await lineaDe(venta);
    await expect(asUser(sql, owner, (tx) => tx`
      SELECT * FROM public.create_sale_return(${negocio}, ${venta},
        ${sql.json([{ sale_item_id: linea, quantity: 1 }])}::jsonb, 'x', 'exchange', true)`))
      .rejects.toMatchObject({ ...NO_VALIDO, message: expect.stringContaining('Método de reembolso no válido') });
    await expect(vender([{ variante: talla['38'], nombre: 'Bota · 38', precio: 100 }], { metodo: 'exchange' }))
      .rejects.toMatchObject({ ...NO_VALIDO, message: expect.stringContaining('Forma de pago no válida') });
  });

  it('quien no es del negocio no cambia nada, y anon no puede llamar a la función', async () => {
    const venta = await vender([{ variante: talla['38'], nombre: 'Bota · 38', precio: 100 }]);
    const linea = await lineaDe(venta);
    await expect(cambiar({ venta, usuario: ajeno, lineas: [{ sale_item_id: linea, quantity: 1, new_variant_id: talla['39'] }] }))
      .rejects.toMatchObject(PERMISO_DENEGADO);
    await expect(asAnon(sql, (tx) => tx`
      SELECT * FROM public.create_size_exchange(${negocio}, ${venta}, '[]'::jsonb)`)).rejects.toThrow(/permission denied/);
    await expect(asUser(sql, owner, (tx) => tx`SELECT public.exchange_split('{}'::jsonb, 1, null)`)).rejects.toThrow(/permission denied/);
    await expect(asUser(sql, owner, (tx) => tx`SELECT public.sale_refund_capacity(${venta}, null)`)).rejects.toThrow(/permission denied/);
  });

  describe('con dependientes con PIN', () => {
    let tpv: string;
    let ana: string;
    let empOwner: string;
    let sesionAna: string;

    const autorizar = async (employee: string, pin: string, accion: string) => {
      const [r] = await asUser(sql, tpv, (tx) => tx<{ ok: boolean; error: string | null; authorization_id: string | null }[]>`
        SELECT * FROM public.authorize_action(${negocio}, ${employee}, ${pin}, ${accion}, null)`);
      return r;
    };

    beforeAll(async () => {
      tpv = await createUser(sql, 'tpv@ejemplo.test');
      await sql`INSERT INTO business_members (business_id, user_id, role, is_active) VALUES (${negocio}, ${tpv}, 'staff', true)`;
      const [eo] = await asUser(sql, owner, (tx) => tx<{ id: string }[]>`SELECT public.ensure_hr_employee(${negocio}) AS id`);
      empOwner = eo.id;
      await asUser(sql, owner, (tx) => tx`SELECT public.set_employee_pin(${negocio}, ${empOwner}, '9999')`);
      const [a] = await asUser(sql, owner, (tx) => tx<{ id: string }[]>`SELECT public.upsert_pos_employee(${negocio}, null, 'Ana') AS id`);
      ana = a.id;
      await asUser(sql, owner, (tx) => tx`SELECT public.set_employee_pin(${negocio}, ${ana}, '1111')`);
      // Ana: sin devoluciones, sin cerrar caja y sin descuentos.
      await asUser(sql, owner, (tx) => tx`SELECT public.set_employee_permissions(${negocio}, ${ana}, 0, false, false)`);
      const [s] = await asUser(sql, tpv, (tx) => tx<{ ok: boolean; session_id: string }[]>`
        SELECT * FROM public.start_seller_session(${negocio}, ${ana}, '1111')`);
      sesionAna = s.session_id;
      const [so] = await asUser(sql, owner, (tx) => tx<{ ok: boolean; session_id: string }[]>`
        SELECT * FROM public.start_seller_session(${negocio}, ${empOwner}, '9999')`);
      sesionVenta = so.session_id;
    });

    it('sin permiso de devoluciones hace falta la autorización de quien lo tenga', async () => {
      const venta = await vender([{ variante: talla['38'], nombre: 'Bota · 38', precio: 100 }]);
      const lineas = [{ sale_item_id: await lineaDe(venta), quantity: 1, new_variant_id: talla['39'] }];
      await expect(cambiar({ venta, lineas, usuario: tpv, vendedor: sesionAna }))
        .rejects.toMatchObject({ ...PERMISO_DENEGADO, message: expect.stringContaining('no puede hacer devoluciones') });
      const auth = await autorizar(empOwner, '9999', 'return');
      const r = await cambiar({ venta, lineas, usuario: tpv, vendedor: sesionAna, autorizacion: auth.authorization_id });
      const [dev] = await sql<{ vendedor: string; autoriza: string }[]>`
        SELECT seller_employee_id AS vendedor, authorized_by_employee_id AS autoriza FROM sale_returns WHERE id = ${r.return_id}`;
      expect(dev).toEqual({ vendedor: ana, autoriza: empOwner });
    });

    it('fuera de plazo (30 días) avisa y pide el PIN de un encargado; con él, se hace', async () => {
      const venta = await vender([{ variante: talla['38'], nombre: 'Bota · 38', precio: 100 }]);
      await sql`UPDATE sales SET created_at = now() - interval '40 days' WHERE id = ${venta}`;
      const lineas = [{ sale_item_id: await lineaDe(venta), quantity: 1, new_variant_id: talla['39'] }];
      const devolucion = (await autorizar(empOwner, '9999', 'return')).authorization_id;
      await expect(cambiar({ venta, lineas, usuario: tpv, vendedor: sesionAna, autorizacion: devolucion }))
        .rejects.toMatchObject({ ...PERMISO_DENEGADO, message: 'Necesita autorización: el ticket tiene más de 30 días' });
      // Ana no puede autorizarlo: no puede cerrar la caja.
      expect((await autorizar(ana, '1111', 'late_exchange')).ok).toBe(false);
      const plazo = (await autorizar(empOwner, '9999', 'late_exchange')).authorization_id;
      const otraDevolucion = (await autorizar(empOwner, '9999', 'return')).authorization_id;
      const r = await cambiar({ venta, lineas, usuario: tpv, vendedor: sesionAna, autorizacion: otraDevolucion, autorizacionPlazo: plazo });
      expect(r.sale_number).toBeTruthy();
    });

    it('el plazo se configura por negocio', async () => {
      await sql`UPDATE business_settings SET pos_exchange_days = 60 WHERE business_id = ${negocio}`;
      await sql`INSERT INTO business_settings (business_id, pos_exchange_days) VALUES (${negocio}, 60) ON CONFLICT (business_id) DO NOTHING`;
      const venta = await vender([{ variante: talla['38'], nombre: 'Bota · 38', precio: 100 }]);
      await sql`UPDATE sales SET created_at = now() - interval '40 days' WHERE id = ${venta}`;
      const auth = (await autorizar(empOwner, '9999', 'return')).authorization_id;
      const r = await cambiar({ venta, lineas: [{ sale_item_id: await lineaDe(venta), quantity: 1, new_variant_id: talla['39'] }], usuario: tpv, vendedor: sesionAna, autorizacion: auth });
      expect(r.return_id).toBeTruthy();
    });

    it('dejar el precio pagado por encima del máximo de quien atiende pide el PIN de descuento', async () => {
      const venta = await vender([{ variante: talla['38'], nombre: 'Bota · 38', precio: 100 }]);
      const lineas = [{ sale_item_id: await lineaDe(venta), quantity: 1, new_variant_id: talla['41'], keep_price: true }];
      const devolucion = (await autorizar(empOwner, '9999', 'return')).authorization_id;
      await expect(cambiar({ venta, lineas, usuario: tpv, vendedor: sesionAna, autorizacion: devolucion }))
        .rejects.toMatchObject({ ...PERMISO_DENEGADO, message: expect.stringContaining('dejar el precio pagado') });
      const [d] = await asUser(sql, tpv, (tx) => tx<{ authorization_id: string }[]>`
        SELECT * FROM public.authorize_action(${negocio}, ${empOwner}, '9999', 'discount', 16.67)`);
      const otra = (await autorizar(empOwner, '9999', 'return')).authorization_id;
      const r = await cambiar({ venta, lineas, usuario: tpv, vendedor: sesionAna, autorizacion: otra, autorizacionPrecio: d.authorization_id });
      const [nueva] = await sql<{ autoriza: string }[]>`SELECT authorized_by_employee_id AS autoriza FROM sales WHERE id = ${r.sale_id}`;
      expect(nueva.autoriza).toBe(empOwner);
    });
  });

  it('la migración se puede aplicar dos veces', async () => {
    const file = readFileSync(resolve(__dirname, '../../../drizzle/migrations/0070_cambiar_talla.sql'), 'utf8');
    await sql.unsafe(file);
    await sql.unsafe(file);
  });
});
