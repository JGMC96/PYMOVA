// @vitest-environment node
// 0073: «Cambiar talla» de un pedido web de Shopify (plan 2026-12-28_plan_cambio_talla_pedidos_web.md,
// opción B, aprobado el 28/12). Lo imprescindible: el pedido web no se toca (total e IVA), el par
// devuelto vuelve al stock una vez por el camino del TPV, la talla nueva sale una vez, y lo pagado en
// la web nunca sale en dinero de la caja.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { asAnon, asUser, createTestDb, createUser, RLS_DB_URL, type Sql, type TestDb } from './harness';

const NO_VALIDO = { code: '22023' };
const PERMISO_DENEGADO = { code: '42501' };
const TIENDA = 'gid://shopify/Location/1';
const MADRID = 'gid://shopify/Location/2';

describe.skipIf(!RLS_DB_URL)('RLS · cambiar talla de un pedido web (0073)', () => {
  let db: TestDb;
  let sql: Sql;
  let owner: string;
  let ajeno: string;
  let negocio: string;
  let otroNegocio: string;
  let caja: string;
  let bota: string;
  const talla: Record<string, string> = {};
  let ajenaVariante: string;
  let numero = 6000;

  type LineaWeb = {
    line_gid: string; talla: string | null; cantidad?: number; reembolsable?: number; pagado: number;
    sinEnviar?: number; bloqueo?: string | null;
  };
  /** Pedido web de Shopify ya sincronizado, con su foto recién leída. */
  const pedidoWeb = async (lineas: LineaWeb[], opts: { dias?: number; total?: number } = {}) => {
    numero += 1;
    const gid = `gid://shopify/Order/${numero}`;
    const [o] = await sql<{ id: string }[]>`
      INSERT INTO online_orders (business_id, order_number, external_id, source, customer_name, status, payment_status, total, tax, created_at)
      VALUES (${negocio}, ${'#1T' + numero + 'ES'}, ${gid}, 'shopify', 'Cliente', 'shipped', 'paid', ${opts.total ?? 131.75}, 22.87,
              now() - make_interval(days => ${opts.dias ?? 2}))
      RETURNING id`;
    await foto(o.id, lineas, opts.dias ?? 2);
    return { id: o.id, gid, numero: '#1T' + numero + 'ES' };
  };
  const foto = async (pedido: string, lineas: LineaWeb[], dias = 2) => {
    const json = lineas.map((l) => ({
      line_gid: l.line_gid,
      variant_gid: l.talla ? `gid://shopify/ProductVariant/${l.talla}` : null,
      product_name: `Bota · ${l.talla ?? '?'}`,
      quantity: l.cantidad ?? 1,
      refundable_quantity: l.reembolsable ?? l.cantidad ?? 1,
      unfulfilled_quantity: l.sinEnviar ?? 0,
      paid_total: l.pagado,
      paid_quantity: l.reembolsable ?? l.cantidad ?? 1,
      blocked_reason: l.bloqueo ?? null,
    }));
    await sql`SELECT public.save_online_order_line_refs(${negocio}, ${pedido}, now() - make_interval(days => ${dias}), ${sql.json(json as never)}::jsonb)`;
  };

  type Resultado = { return_id: string; return_number: string; sale_id: string; sale_number: string; total: number };
  const cambiar = async (pedido: string, lineas: { line_gid: string; quantity: number; new_variant_id: string }[], usuario = owner) => {
    const [r] = await asUser(sql, usuario, (tx) => tx<Resultado[]>`
      SELECT return_id, return_number, sale_id, sale_number, total::float AS total
      FROM public.create_web_size_exchange(_business_id => ${negocio}, _order_id => ${pedido}, _lines => ${sql.json(lineas as never)}::jsonb)`);
    return r;
  };
  const stock = async (variante: string) =>
    (await sql<{ s: number }[]>`SELECT stock_quantity::float AS s FROM product_variants WHERE id = ${variante}`)[0].s;
  const ahora = async () => (await sql<{ t: Date }[]>`SELECT clock_timestamp() AS t`)[0].t;
  const envios = async (desde: Date) => sql<{ variante: string; delta: number; origen: string; ubicacion: string | null }[]>`
    SELECT local_variant_id AS variante, delta::float AS delta, source_table AS origen, location_gid AS ubicacion
    FROM shopify_inventory_pushes WHERE business_id = ${negocio} AND created_at >= ${desde} ORDER BY delta DESC`;
  const movimientos = async (desde: Date) => sql<{ variante: string; cantidad: number; origen: string }[]>`
    SELECT local_variant_id AS variante, quantity::float AS cantidad, source_table AS origen
    FROM stockagile_stock_moves WHERE business_id = ${negocio} AND created_at >= ${desde}`;
  const contar = async () => {
    const [r] = await sql<{ ventas: number; devoluciones: number; envios: number }[]>`
      SELECT (SELECT count(*)::int FROM sales WHERE business_id = ${negocio}) AS ventas,
             (SELECT count(*)::int FROM sale_returns WHERE business_id = ${negocio}) AS devoluciones,
             (SELECT count(*)::int FROM shopify_inventory_pushes WHERE business_id = ${negocio}) AS envios`;
    return r;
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
    otroNegocio = o.id;
    await sql`
      INSERT INTO shopify_connections (business_id, shop_domain, default_location_gid, stock_push_enabled, pos_orders_enabled)
      VALUES (${negocio}, 'prueba.myshopify.com', ${TIENDA}, true, true)`;
    await sql`INSERT INTO stockagile_connections (business_id) VALUES (${negocio})`;
    const [p] = await sql<{ id: string }[]>`
      INSERT INTO products (business_id, name, price, stock_quantity, track_inventory) VALUES (${negocio}, 'Bota', 100, 0, true) RETURNING id`;
    bota = p.id;
    for (const [nombre, precio, unidades] of [['37', 100, 10], ['38', 100, 10], ['39', 100, 10], ['41', 120, 10], ['42', 100, 10]] as const) {
      const [v] = await sql<{ id: string }[]>`
        INSERT INTO product_variants (business_id, product_id, name, price, cost_price, stock_quantity, external_id)
        VALUES (${negocio}, ${bota}, ${nombre}, ${precio}, 30, ${unidades}, ${'gid://shopify/ProductVariant/' + nombre}) RETURNING id`;
      talla[nombre] = v.id;
      // La 42 no está en la tienda en Shopify (solo en el almacén).
      await sql`
        INSERT INTO shopify_inventory_levels (business_id, inventory_item_gid, location_gid, available, variant_external_id, local_product_id, local_variant_id)
        VALUES (${negocio}, ${'gid://shopify/InventoryItem/' + nombre}, ${nombre === '42' ? MADRID : TIENDA}, ${unidades},
                ${'gid://shopify/ProductVariant/' + nombre}, ${bota}, ${v.id})`;
    }
    const [ap] = await sql<{ id: string }[]>`
      INSERT INTO products (business_id, name, price, stock_quantity, track_inventory) VALUES (${otroNegocio}, 'Bota', 100, 0, true) RETURNING id`;
    const [av] = await sql<{ id: string }[]>`
      INSERT INTO product_variants (business_id, product_id, name, price, stock_quantity) VALUES (${otroNegocio}, ${ap.id}, '39', 100, 5) RETURNING id`;
    ajenaVariante = av.id;
    const [c] = await asUser(sql, owner, (tx) => tx<{ id: string }[]>`SELECT public.open_register_session(${negocio}, 50) AS id`);
    caja = c.id;
  }, 120_000);

  afterAll(async () => {
    await db?.drop();
  });

  it('37 → 41: el pedido web no cambia; +1 de la 37 y −1 de la 41 por los caminos del TPV, una vez cada uno', async () => {
    const pedido = await pedidoWeb([{ line_gid: 'gid://shopify/LineItem/1', talla: '37', pagado: 90 }]);
    const s37 = await stock(talla['37']);
    const s41 = await stock(talla['41']);
    const desde = await ahora();
    const r = await cambiar(pedido.id, [{ line_gid: 'gid://shopify/LineItem/1', quantity: 1, new_variant_id: talla['41'] }]);
    expect(r.total).toBe(90);
    expect(r.return_number).toMatch(/^DEV-/);

    expect(await stock(talla['37'])).toBe(s37 + 1);
    expect(await stock(talla['41'])).toBe(s41 - 1);
    expect(await envios(desde)).toEqual([
      { variante: talla['37'], delta: 1, origen: 'sale_return_items', ubicacion: null },
      { variante: talla['41'], delta: -1, origen: 'sale_items', ubicacion: null },
    ]);
    // Stockagile: el +1 de origen TPV (no de reembolso de Shopify); el −1 lo resta al leer el pedido.
    expect(await movimientos(desde)).toEqual([{ variante: talla['37'], cantidad: 1, origen: 'sale_return_items' }]);

    const [dev] = await sql<{ pedido: string; venta_origen: string | null; metodo: string; credito: number; reembolso: string; aviso: string; reparto: unknown }[]>`
      SELECT online_order_id AS pedido, sale_id AS venta_origen, refund_method AS metodo, exchange_credit::float AS credito,
             shopify_refund_status AS reembolso, web_note_status AS aviso, exchange_allocation AS reparto
      FROM sale_returns WHERE id = ${r.return_id}`;
    expect(dev).toEqual({ pedido: pedido.id, venta_origen: null, metodo: 'exchange', credito: 90, reembolso: 'not_applicable', aviso: 'pending',
      reparto: [{ method: 'web_order', amount: 90 }] });
    const [linea] = await sql<{ linea: string; total: number }[]>`
      SELECT online_line_id AS linea, total::float AS total FROM sale_return_items WHERE return_id = ${r.return_id}`;
    expect(linea).toEqual({ linea: 'gid://shopify/LineItem/1', total: 90 });

    const [nueva] = await sql<{ metodo: string; total: number; descuento: number; devolucion: string; notas: string }[]>`
      SELECT payment_method AS metodo, total::float AS total, discount::float AS descuento, exchange_return_id AS devolucion, notes AS notas
      FROM sales WHERE id = ${r.sale_id}`;
    expect(nueva).toEqual({ metodo: 'exchange', total: 90, descuento: 30, devolucion: r.return_id, notas: `Cambio del pedido web ${pedido.numero}` });
    const pagos = await sql<{ method: string; amount: number }[]>`SELECT method, amount::float AS amount FROM sale_payments WHERE sale_id = ${r.sale_id}`;
    expect(pagos).toEqual([{ method: 'exchange', amount: 90 }]);

    // El pedido web conserva su total y su IVA; la caja no mueve efectivo.
    const [web] = await sql<{ total: number; tax: number; status: string }[]>`
      SELECT total::float AS total, tax::float AS tax, status::text AS status FROM online_orders WHERE id = ${pedido.id}`;
    expect(web).toEqual({ total: 131.75, tax: 22.87, status: 'shipped' });
    expect(await efectivoEsperado()).toBe(50);
  });

  it('en los informes, el par cuenta una vez: la venta y la devolución del cambio se anulan en la tienda', async () => {
    const [rep] = await asUser(sql, owner, (tx) => tx<{ r: { by_payment: { m: string; cur_net: number }[] } }[]>`
      SELECT public.get_sales_report_v2(${negocio}, current_date - 1, current_date + 1) AS r`);
    const porForma = Object.fromEntries(rep.r.by_payment.map((p) => [p.m, Number(p.cur_net)]));
    expect(porForma.exchange ?? 0).toBeCloseTo(0, 2);
  });

  it('no se cambia dos veces el mismo par de la web; con dos pares, el segundo sí, y el importe suma lo pagado exacto', async () => {
    const uno = await pedidoWeb([{ line_gid: 'gid://shopify/LineItem/2', talla: '37', pagado: 100 }]);
    await cambiar(uno.id, [{ line_gid: 'gid://shopify/LineItem/2', quantity: 1, new_variant_id: talla['38'] }]);
    await foto(uno.id, [{ line_gid: 'gid://shopify/LineItem/2', talla: '37', pagado: 100 }]);
    await expect(cambiar(uno.id, [{ line_gid: 'gid://shopify/LineItem/2', quantity: 1, new_variant_id: talla['39'] }]))
      .rejects.toMatchObject({ ...NO_VALIDO, message: expect.stringContaining('No puedes cambiar más pares') });

    const dos = await pedidoWeb([{ line_gid: 'gid://shopify/LineItem/3', talla: '37', cantidad: 2, pagado: 200.01 }]);
    const a = await cambiar(dos.id, [{ line_gid: 'gid://shopify/LineItem/3', quantity: 1, new_variant_id: talla['38'] }]);
    await foto(dos.id, [{ line_gid: 'gid://shopify/LineItem/3', talla: '37', cantidad: 2, pagado: 200.01 }]);
    const b = await cambiar(dos.id, [{ line_gid: 'gid://shopify/LineItem/3', quantity: 1, new_variant_id: talla['39'] }]);
    expect(Math.round((a.total + b.total) * 100) / 100).toBe(200.01);
  });

  it('foto caducada, línea bloqueada, talla sin emparejar o sin fila en la tienda: rechazado sin tocar nada', async () => {
    const pedido = await pedidoWeb([
      { line_gid: 'gid://shopify/LineItem/10', talla: '37', pagado: 100 },
      { line_gid: 'gid://shopify/LineItem/11', talla: '37', pagado: 100, bloqueo: 'Ya está devuelto en la web' },
      { line_gid: 'gid://shopify/LineItem/12', talla: null, pagado: 100 },
      { line_gid: 'gid://shopify/LineItem/13', talla: '42', pagado: 100 },
    ]);
    const antes = await contar();
    await expect(cambiar(pedido.id, [{ line_gid: 'gid://shopify/LineItem/11', quantity: 1, new_variant_id: talla['38'] }]))
      .rejects.toMatchObject({ ...NO_VALIDO, message: 'Ya está devuelto en la web' });
    await expect(cambiar(pedido.id, [{ line_gid: 'gid://shopify/LineItem/12', quantity: 1, new_variant_id: talla['38'] }]))
      .rejects.toMatchObject({ ...NO_VALIDO, message: expect.stringContaining('no está emparejada') });
    await expect(cambiar(pedido.id, [{ line_gid: 'gid://shopify/LineItem/13', quantity: 1, new_variant_id: talla['38'] }]))
      .rejects.toMatchObject({ ...NO_VALIDO, message: expect.stringContaining('no está en la tienda en Shopify') });
    await expect(cambiar(pedido.id, [{ line_gid: 'gid://shopify/LineItem/99', quantity: 1, new_variant_id: talla['38'] }]))
      .rejects.toMatchObject({ ...NO_VALIDO, message: expect.stringContaining('vuelve a abrirlo') });
    await sql`UPDATE online_order_line_refs SET refreshed_at = now() - interval '3 minutes' WHERE order_id = ${pedido.id}`;
    await expect(cambiar(pedido.id, [{ line_gid: 'gid://shopify/LineItem/10', quantity: 1, new_variant_id: talla['38'] }]))
      .rejects.toMatchObject({ ...NO_VALIDO, message: 'Los datos del pedido han caducado: vuelve a abrirlo' });
    expect(await contar()).toEqual(antes);
  });

  it('pedido cancelado, talla de otro modelo o de otro negocio, o quien no es del negocio: rechazado', async () => {
    const pedido = await pedidoWeb([{ line_gid: 'gid://shopify/LineItem/20', talla: '37', pagado: 100 }]);
    await expect(cambiar(pedido.id, [{ line_gid: 'gid://shopify/LineItem/20', quantity: 1, new_variant_id: ajenaVariante }]))
      .rejects.toMatchObject(PERMISO_DENEGADO);
    await expect(cambiar(pedido.id, [{ line_gid: 'gid://shopify/LineItem/20', quantity: 1, new_variant_id: talla['37'] }]))
      .rejects.toMatchObject({ ...NO_VALIDO, message: 'Es la misma talla' });
    await expect(cambiar(pedido.id, [{ line_gid: 'gid://shopify/LineItem/20', quantity: 1, new_variant_id: talla['38'] }], ajeno))
      .rejects.toMatchObject(PERMISO_DENEGADO);
    await sql`UPDATE online_orders SET status = 'cancelled' WHERE id = ${pedido.id}`;
    await expect(cambiar(pedido.id, [{ line_gid: 'gid://shopify/LineItem/20', quantity: 1, new_variant_id: talla['38'] }]))
      .rejects.toMatchObject({ ...NO_VALIDO, message: 'El pedido está cancelado' });
  });

  it('la foto solo la guarda el servidor; anon no llama a nada', async () => {
    const pedido = await pedidoWeb([{ line_gid: 'gid://shopify/LineItem/30', talla: '37', pagado: 100 }]);
    await expect(asUser(sql, owner, (tx) => tx`
      SELECT public.save_online_order_line_refs(${negocio}, ${pedido.id}, now(), '[]'::jsonb)`)).rejects.toThrow(/permission denied/);
    await expect(asUser(sql, owner, (tx) => tx`
      SELECT * FROM public.apply_refund_after_exchange(${negocio}, ${pedido.gid}, '[]'::jsonb)`)).rejects.toThrow(/permission denied/);
    await expect(asUser(sql, owner, (tx) => tx`SELECT * FROM public.claim_web_exchange_notes(${negocio}, 5)`)).rejects.toThrow(/permission denied/);
    await expect(asAnon(sql, (tx) => tx`
      SELECT * FROM public.create_web_size_exchange(${negocio}, ${pedido.id}, '[]'::jsonb)`)).rejects.toThrow(/permission denied/);
    // La foto la ven los miembros del negocio, no los de otro.
    const mias = await asUser(sql, owner, (tx) => tx`SELECT 1 FROM online_order_line_refs WHERE order_id = ${pedido.id}`);
    const ajenas = await asUser(sql, ajeno, (tx) => tx`SELECT 1 FROM online_order_line_refs WHERE order_id = ${pedido.id}`);
    expect(mias.length).toBe(1);
    expect(ajenas.length).toBe(0);
  });

  it('la talla nueva no se devuelve con dinero; sí se puede volver a cambiar, y esa tampoco se devuelve con dinero', async () => {
    const pedido = await pedidoWeb([{ line_gid: 'gid://shopify/LineItem/40', talla: '37', pagado: 100 }]);
    const r = await cambiar(pedido.id, [{ line_gid: 'gid://shopify/LineItem/40', quantity: 1, new_variant_id: talla['38'] }]);
    const [linea] = await sql<{ id: string }[]>`SELECT id FROM sale_items WHERE sale_id = ${r.sale_id}`;
    await expect(asUser(sql, owner, (tx) => tx`
      SELECT * FROM public.create_sale_return(${negocio}, ${r.sale_id}, ${sql.json([{ sale_item_id: linea.id, quantity: 1 }])}::jsonb, 'x', 'cash', true)`))
      .rejects.toMatchObject({ ...NO_VALIDO, message: `Pagado en la web: el dinero se devuelve en el pedido ${pedido.numero}` });

    const [otra] = await asUser(sql, owner, (tx) => tx<{ sale_id: string; difference: number }[]>`
      SELECT sale_id, difference::float AS difference FROM public.create_size_exchange(
        _business_id => ${negocio}, _sale_id => ${r.sale_id},
        _lines => ${sql.json([{ sale_item_id: linea.id, quantity: 1, new_variant_id: talla['39'] }])}::jsonb)`);
    expect(otra.difference).toBe(0);
    const [segunda] = await sql<{ reparto: unknown }[]>`SELECT exchange_allocation AS reparto FROM sales WHERE id = ${otra.sale_id}`;
    expect(segunda.reparto).toEqual([{ method: 'web_order', amount: 100 }]);
    const [l2] = await sql<{ id: string }[]>`SELECT id FROM sale_items WHERE sale_id = ${otra.sale_id}`;
    await expect(asUser(sql, owner, (tx) => tx`
      SELECT * FROM public.create_sale_return(${negocio}, ${otra.sale_id}, ${sql.json([{ sale_item_id: l2.id, quantity: 1 }])}::jsonb, 'x', 'store_credit', true)`))
      .rejects.toMatchObject({ ...NO_VALIDO, message: `Pagado en la web: el dinero se devuelve en el pedido ${pedido.numero}` });
  });

  it('el botón viejo ya no devuelve pedidos de Shopify', async () => {
    const pedido = await pedidoWeb([{ line_gid: 'gid://shopify/LineItem/50', talla: '37', pagado: 100 }]);
    await expect(asUser(sql, owner, (tx) => tx`SELECT * FROM public.create_online_order_return(${pedido.id})`))
      .rejects.toMatchObject({ ...NO_VALIDO, message: expect.stringContaining('se devuelven en Shopify') });
  });

  it('reembolso posterior con «Reponer» del par ya cambiado: −1 en la ubicación del reembolso, una sola vez, y aviso', async () => {
    const pedido = await pedidoWeb([
      { line_gid: 'gid://shopify/LineItem/60', talla: '37', pagado: 100 },
      { line_gid: 'gid://shopify/LineItem/61', talla: '37', cantidad: 2, pagado: 200 },
    ]);
    await cambiar(pedido.id, [
      { line_gid: 'gid://shopify/LineItem/60', quantity: 1, new_variant_id: talla['38'] },
      { line_gid: 'gid://shopify/LineItem/61', quantity: 1, new_variant_id: talla['38'] },
    ]);
    const desde = await ahora();
    const aplicar = (lineas: unknown[]) => sql<{ refund_line_source: string; excess: number }[]>`
      SELECT * FROM public.apply_refund_after_exchange(${negocio}, ${pedido.gid}, ${sql.json(lineas as never)}::jsonb)`;
    const r1 = '00000000-0000-5000-8000-000000000001';
    const r2 = '00000000-0000-5000-8000-000000000002';
    // Línea 60: su único par ya se cambió → sobra. Línea 61: dos pares, uno cambiado; se reembolsa
    // el otro (queda 1 reembolsable) → no sobra nada.
    const res = await aplicar([
      { refund_line_source: r1, line_gid: 'gid://shopify/LineItem/60', location_gid: MADRID, quantity: 1, refundable_now: 0 },
      { refund_line_source: r2, line_gid: 'gid://shopify/LineItem/61', location_gid: TIENDA, quantity: 1, refundable_now: 1 },
    ]);
    expect(res).toEqual([{ refund_line_source: r1, excess: 1 }]);
    expect(await envios(desde)).toEqual([
      { variante: talla['37'], delta: -1, origen: 'shopify_refund_exchange_overlaps', ubicacion: MADRID },
    ]);
    // El mismo aviso otra vez: devuelve lo mismo y no encola otro.
    const otraVez = await aplicar([
      { refund_line_source: r1, line_gid: 'gid://shopify/LineItem/60', location_gid: MADRID, quantity: 1, refundable_now: 0 },
    ]);
    expect(otraVez).toEqual([{ refund_line_source: r1, excess: 1 }]);
    expect((await envios(desde)).length).toBe(1);

    const problemas = await asUser(sql, owner, (tx) => tx<{ kind: string; state: string; error: string }[]>`
      SELECT kind, state, error FROM public.get_shopify_problems(${negocio}) WHERE kind = 'reembolso_cambiado'`);
    expect(problemas).toHaveLength(1);
    expect(problemas[0].state).toBe('notice');
    expect(problemas[0].error).toContain('Stockagile');
    // El −1 aún está en la cola: el aviso no dice que ya se ha quitado.
    expect(problemas[0].error).toContain('se van a quitar 1 de más en Shopify (pendiente de envío)');
  });

  // Revisión de Shopify de la #122: el vaciado de la cola de avisos no los reclama, así que dos
  // ejecuciones pueden coincidir. La primera tiene el pedido bloqueado; la segunda espera.
  const aLaVez = async <T,>(primera: (t: Sql) => Promise<T>, segunda: () => Promise<T>) => {
    let soltar!: () => void;
    const puerta = new Promise<void>((r) => { soltar = r; });
    const uno = sql.begin(async (t) => {
      const r = await primera(t as unknown as Sql);
      await puerta;
      return r;
    });
    await new Promise((r) => setTimeout(r, 300));
    const dos = segunda();
    await new Promise((r) => setTimeout(r, 300));
    soltar();
    return Promise.all([uno, dos]);
  };

  it('a la vez · el mismo aviso dos veces: los dos dicen que sobra 1 (nada a Stockagile) y sale un solo −1', async () => {
    const pedido = await pedidoWeb([{ line_gid: 'gid://shopify/LineItem/70', talla: '37', pagado: 100 }]);
    await cambiar(pedido.id, [{ line_gid: 'gid://shopify/LineItem/70', quantity: 1, new_variant_id: talla['38'] }]);
    const desde = await ahora();
    const lineas = sql.json([{
      refund_line_source: '00000000-0000-5000-8000-000000000070', line_gid: 'gid://shopify/LineItem/70',
      location_gid: TIENDA, quantity: 1, refundable_now: 0,
    }] as never);
    const llamar = (t: Sql) => t<{ excess: number }[]>`
      SELECT excess FROM public.apply_refund_after_exchange(${negocio}, ${pedido.gid}, ${lineas}::jsonb)`;
    const [a, b] = await aLaVez(llamar, () => llamar(sql));
    expect(a).toEqual([{ excess: 1 }]);
    expect(b).toEqual([{ excess: 1 }]);
    expect((await envios(desde)).filter((e) => e.origen === 'shopify_refund_exchange_overlaps')).toHaveLength(1);
  });

  it('a la vez · dos reembolsos de la misma línea (2 pares, 1 cambiado): un solo −1', async () => {
    const pedido = await pedidoWeb([{ line_gid: 'gid://shopify/LineItem/71', talla: '37', cantidad: 2, pagado: 200 }]);
    await cambiar(pedido.id, [{ line_gid: 'gid://shopify/LineItem/71', quantity: 1, new_variant_id: talla['38'] }]);
    const desde = await ahora();
    const llamar = (t: Sql, n: string) => t<{ excess: number }[]>`
      SELECT excess FROM public.apply_refund_after_exchange(${negocio}, ${pedido.gid}, ${sql.json([{
        refund_line_source: `00000000-0000-5000-8000-00000000007${n}`, line_gid: 'gid://shopify/LineItem/71',
        location_gid: TIENDA, quantity: 1, refundable_now: 0,
      }] as never)}::jsonb)`;
    const [a, b] = await aLaVez((t) => llamar(t, '2'), () => llamar(sql, '3'));
    expect([...a, ...b].reduce((n, r) => n + r.excess, 0)).toBe(1);
    expect((await envios(desde)).filter((e) => e.origen === 'shopify_refund_exchange_overlaps')).toEqual([
      { variante: talla['37'], delta: -1, origen: 'shopify_refund_exchange_overlaps', ubicacion: TIENDA },
    ]);
  });

  it('aviso en el pedido web: se reclama una vez, y si falla sale en «Problemas de Shopify» y se reintenta', async () => {
    const [w] = await sql<{ pending: boolean }[]>`SELECT pending_orders AS pending FROM public.shopify_pending_pos_work()`;
    expect(w.pending).toBe(true);
    const reclamados = await sql<{ id: string; order_gid: string; lines: { old?: string; new?: string }[] }[]>`
      SELECT id, order_gid, lines FROM public.claim_web_exchange_notes(${negocio}, 50)`;
    expect(reclamados.length).toBeGreaterThan(0);
    expect(reclamados[0].order_gid).toMatch(/^gid:\/\/shopify\/Order\//);
    expect(reclamados[0].lines.some((l) => l.old) && reclamados[0].lines.some((l) => l.new)).toBe(true);
    expect(await sql`SELECT 1 FROM public.claim_web_exchange_notes(${negocio}, 50)`).toHaveLength(0);

    await sql`UPDATE sale_returns SET web_note_status = 'failed', web_note_attempts = 5, web_note_error = 'Sin permiso' WHERE id = ${reclamados[0].id}`;
    const problemas = await asUser(sql, owner, (tx) => tx<{ kind: string; state: string }[]>`
      SELECT kind, state FROM public.get_shopify_problems(${negocio}) WHERE kind = 'cambio_web'`);
    expect(problemas).toEqual([{ kind: 'cambio_web', state: 'failed' }]);
    await asUser(sql, owner, (tx) => tx`SELECT * FROM public.retry_shopify_problems(${negocio})`);
    const [fila] = await sql<{ estado: string }[]>`SELECT web_note_status AS estado FROM sale_returns WHERE id = ${reclamados[0].id}`;
    expect(fila.estado).toBe('pending');
  });

  it('la migración se puede aplicar dos veces', async () => {
    const file = readFileSync(resolve(__dirname, '../../../drizzle/migrations/0073_cambio_talla_pedidos_web.sql'), 'utf8');
    await sql.unsafe(file);
    await sql.unsafe(file);
  });
});
