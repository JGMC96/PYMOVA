// @vitest-environment node
// 0075: «Cambiar artículo», parte 1 (plan 2026-12-29_plan_cambiar_articulo.md con el §12, aprobado el
// 29/12). Cambiar por otro modelo en un paso: el nuevo al precio de hoy y la diferencia en el mismo
// paso. Lo imprescindible: el par devuelto vuelve una vez, el nuevo sale una vez, la diferencia cuenta
// con su forma de pago (y el cambio en sí, cero), y lo pagado en la web nunca sale en dinero de la caja.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { asAnon, asUser, createTestDb, createUser, RLS_DB_URL, type Sql, type TestDb } from './harness';

const NO_VALIDO = { code: '22023' };
const PERMISO_DENEGADO = { code: '42501' };
const IVA = 21;
const TIENDA = 'gid://shopify/Location/1';
const r2 = (n: number) => Math.round(n * 100) / 100;

describe.skipIf(!RLS_DB_URL)('RLS · cambiar artículo (0075)', () => {
  let db: TestDb;
  let sql: Sql;
  let owner: string;
  let ajeno: string;
  let negocio: string;
  let caja: string;
  let bota: string;
  const talla: Record<string, string> = {};
  /** Otro modelo: Sandalia (120 €) y Zapatilla (80 €). */
  const sandalia: Record<string, string> = {};
  let zapatilla: string;
  let tarjetaRegalo: string;
  let inactivo: string;
  let ajenaVariante: string;
  let sesionVenta: string | null = null;
  let numero = 7000;
  let vales = 0;

  /** Venta de tienda de una Bota (por defecto, con tarjeta). */
  const vender = async (variante: string, precio = 100, metodo = 'card') => {
    const items = [{ product_id: bota, variant_id: variante, product_name: 'Bota', quantity: 1, unit_price: precio, total: precio }];
    const base = r2(precio / (1 + IVA / 100));
    const [r] = await asUser(sql, owner, (tx) => tx<{ sale_id: string }[]>`
      SELECT * FROM public.create_sale_with_items(
        _business_id => ${negocio}, _items => ${sql.json(items as never)}::jsonb, _payment_method => ${metodo},
        _subtotal => ${base}, _tax => ${r2(precio - base)}, _total => ${precio}, _discount => 0, _seller_session_id => ${sesionVenta})`);
    return r.sale_id;
  };
  const lineaDe = async (venta: string) =>
    (await sql<{ id: string }[]>`SELECT id FROM sale_items WHERE sale_id = ${venta} ORDER BY id LIMIT 1`)[0].id;

  type Cambio = {
    venta: string;
    lineas: { sale_item_id: string; quantity: number; new_variant_id: string; discount?: number }[];
    reponer?: boolean;
    metodo?: string | null;
    esperada?: number | null;
    vale?: string | null;
    importeVale?: number | null;
    pagos?: { method: string; amount: number }[] | null;
    entregado?: number | null;
    usuario?: string;
    vendedor?: string | null;
    autorizacion?: string | null;
    autorizacionPrecio?: string | null;
  };
  type Resultado = { return_id: string; return_number: string; sale_id: string; sale_number: string; difference: number };
  const cambiar = async (c: Cambio) => {
    const [r] = await asUser(sql, c.usuario ?? owner, (tx) => tx<Resultado[]>`
      SELECT return_id, return_number, sale_id, sale_number, difference::float AS difference
      FROM public.create_exchange(
        _business_id => ${negocio}, _sale_id => ${c.venta}, _lines => ${sql.json(c.lineas as never)}::jsonb,
        _restock => ${c.reponer ?? true}, _difference_method => ${c.metodo ?? null}, _expected_difference => ${c.esperada ?? null},
        _voucher_code => ${c.vale ?? null}, _voucher_amount => ${c.importeVale ?? null},
        _payments => ${c.pagos ? sql.json(c.pagos as never) : null}::jsonb, _cash_received => ${c.entregado ?? null},
        _seller_session_id => ${c.vendedor ?? null}, _authorization_id => ${c.autorizacion ?? null},
        _price_authorization_id => ${c.autorizacionPrecio ?? null})`);
    return r;
  };

  /** Pedido web de Shopify ya sincronizado, con su foto recién leída. */
  const pedidoWeb = async (lineas: { line_gid: string; talla: string; pagado: number }[]) => {
    numero += 1;
    const gid = `gid://shopify/Order/${numero}`;
    const [o] = await sql<{ id: string }[]>`
      INSERT INTO online_orders (business_id, order_number, external_id, source, customer_name, status, payment_status, total, tax, created_at)
      VALUES (${negocio}, ${'#1T' + numero + 'ES'}, ${gid}, 'shopify', 'Cliente', 'shipped', 'paid', 131.75, 22.87, now() - interval '2 days')
      RETURNING id`;
    const json = lineas.map((l) => ({
      line_gid: l.line_gid, variant_gid: `gid://shopify/ProductVariant/${l.talla}`, product_name: `Bota · ${l.talla}`,
      quantity: 1, refundable_quantity: 1, unfulfilled_quantity: 0, paid_total: l.pagado, paid_quantity: 1, blocked_reason: null,
    }));
    await sql`SELECT public.save_online_order_line_refs(${negocio}, ${o.id}, now() - interval '2 days', ${sql.json(json as never)}::jsonb)`;
    return { id: o.id, numero: '#1T' + numero + 'ES' };
  };
  type CambioWeb = Omit<Cambio, 'venta' | 'lineas' | 'reponer' | 'metodo'> & {
    pedido: string;
    lineas: { line_gid: string; quantity: number; new_variant_id: string; discount?: number }[];
  };
  const cambiarWeb = async (c: CambioWeb) => {
    const [r] = await asUser(sql, c.usuario ?? owner, (tx) => tx<Resultado[]>`
      SELECT return_id, return_number, sale_id, sale_number, difference::float AS difference
      FROM public.create_web_exchange(
        _business_id => ${negocio}, _order_id => ${c.pedido}, _lines => ${sql.json(c.lineas as never)}::jsonb,
        _expected_difference => ${c.esperada ?? null}, _voucher_code => ${c.vale ?? null}, _voucher_amount => ${c.importeVale ?? null},
        _payments => ${c.pagos ? sql.json(c.pagos as never) : null}::jsonb, _cash_received => ${c.entregado ?? null})`);
    return r;
  };

  const nuevoVale = async (saldo: number) => {
    vales += 1;
    const code = `VALE-ART${vales}`;
    await sql`INSERT INTO store_vouchers (business_id, code, initial_amount, balance, origin) VALUES (${negocio}, ${code}, ${saldo}, ${saldo}, 'import')`;
    return code;
  };
  const stock = async (variante: string) =>
    (await sql<{ s: number }[]>`SELECT stock_quantity::float AS s FROM product_variants WHERE id = ${variante}`)[0].s;
  const ahora = async () => (await sql<{ t: Date }[]>`SELECT clock_timestamp() AS t`)[0].t;
  const envios = async (desde: Date) => sql<{ variante: string; delta: number; origen: string }[]>`
    SELECT local_variant_id AS variante, delta::float AS delta, source_table AS origen
    FROM shopify_inventory_pushes WHERE business_id = ${negocio} AND created_at >= ${desde} ORDER BY delta DESC`;
  const movimientos = async (desde: Date) => sql<{ variante: string; cantidad: number }[]>`
    SELECT local_variant_id AS variante, quantity::float AS cantidad
    FROM stockagile_stock_moves WHERE business_id = ${negocio} AND created_at >= ${desde}`;
  const pagosDe = async (venta: string) => sql<{ method: string; amount: number }[]>`
    SELECT method, amount::float AS amount FROM sale_payments WHERE sale_id = ${venta} ORDER BY method`;
  const contar = async () => {
    const [r] = await sql<{ ventas: number; devoluciones: number; envios: number; vales: number }[]>`
      SELECT (SELECT count(*)::int FROM sales WHERE business_id = ${negocio}) AS ventas,
             (SELECT count(*)::int FROM sale_returns WHERE business_id = ${negocio}) AS devoluciones,
             (SELECT count(*)::int FROM shopify_inventory_pushes WHERE business_id = ${negocio}) AS envios,
             (SELECT count(*)::int FROM store_voucher_movements WHERE business_id = ${negocio}) AS vales`;
    return r;
  };
  const efectivoEsperado = async () =>
    (await sql<{ e: number }[]>`SELECT public.register_expected_cash(${caja})::float AS e`)[0].e;
  const resumen = async () => {
    const rows = await asUser(sql, owner, (tx) => tx<{ payment_method: string; total_amount: number; refunds_amount: number }[]>`
      SELECT payment_method, total_amount::float AS total_amount, refunds_amount::float AS refunds_amount
      FROM public.get_register_summary(${caja})`);
    return Object.fromEntries(rows.map((r) => [r.payment_method, { ventas: r.total_amount, devoluciones: r.refunds_amount }]));
  };

  beforeAll(async () => {
    db = await createTestDb();
    sql = db.sql;
    owner = await createUser(sql, 'owner@ejemplo.test');
    ajeno = await createUser(sql, 'ajeno@ejemplo.test');
    const [b] = await asUser(sql, owner, (tx) => tx<{ id: string }[]>`SELECT public.create_business('Tienda', null) AS id`);
    negocio = b.id;
    const [o] = await asUser(sql, ajeno, (tx) => tx<{ id: string }[]>`SELECT public.create_business('Otra', null) AS id`);
    await sql`
      INSERT INTO shopify_connections (business_id, shop_domain, default_location_gid, stock_push_enabled, pos_orders_enabled)
      VALUES (${negocio}, 'prueba.myshopify.com', ${TIENDA}, true, true)`;
    await sql`INSERT INTO stockagile_connections (business_id) VALUES (${negocio})`;

    const producto = async (nombre: string, activo = true) =>
      (await sql<{ id: string }[]>`
        INSERT INTO products (business_id, name, price, stock_quantity, track_inventory, is_active)
        VALUES (${negocio}, ${nombre}, 100, 0, true, ${activo}) RETURNING id`)[0].id;
    const variante = async (producto: string, nombre: string, precio: number, unidades = 20) => {
      const [v] = await sql<{ id: string }[]>`
        INSERT INTO product_variants (business_id, product_id, name, price, cost_price, stock_quantity, external_id)
        VALUES (${negocio}, ${producto}, ${nombre}, ${precio}, 30, ${unidades}, ${'gid://shopify/ProductVariant/' + producto.slice(0, 4) + nombre}) RETURNING id`;
      await sql`
        INSERT INTO shopify_inventory_levels (business_id, inventory_item_gid, location_gid, available, variant_external_id, local_product_id, local_variant_id)
        VALUES (${negocio}, ${'gid://shopify/InventoryItem/' + v.id}, ${TIENDA}, ${unidades},
                ${'gid://shopify/ProductVariant/' + producto.slice(0, 4) + nombre}, ${producto}, ${v.id})`;
      return v.id;
    };
    bota = await producto('Bota');
    for (const t of ['37', '38', '39']) talla[t] = await variante(bota, t, 100);
    // La foto de los pedidos web empareja la talla por external_id «…/ProductVariant/37».
    await sql`UPDATE product_variants SET external_id = 'gid://shopify/ProductVariant/37' WHERE id = ${talla['37']}`;
    await sql`UPDATE shopify_inventory_levels SET variant_external_id = 'gid://shopify/ProductVariant/37' WHERE local_variant_id = ${talla['37']}`;
    const s = await producto('Sandalia');
    for (const t of ['38', '39']) sandalia[t] = await variante(s, t, 120);
    zapatilla = await variante(await producto('Zapatilla'), '38', 80);
    tarjetaRegalo = await variante(await producto('Tarjeta regalo'), '50 €', 50);
    inactivo = await variante(await producto('Retirado'), '38', 100);
    await sql`UPDATE product_variants SET is_active = false WHERE id = ${inactivo}`;
    const [ap] = await sql<{ id: string }[]>`
      INSERT INTO products (business_id, name, price, stock_quantity, track_inventory) VALUES (${o.id}, 'Bota', 100, 0, true) RETURNING id`;
    const [av] = await sql<{ id: string }[]>`
      INSERT INTO product_variants (business_id, product_id, name, price, stock_quantity) VALUES (${o.id}, ${ap.id}, '39', 100, 5) RETURNING id`;
    ajenaVariante = av.id;
    const [c] = await asUser(sql, owner, (tx) => tx<{ id: string }[]>`SELECT public.open_register_session(${negocio}, 50) AS id`);
    caja = c.id;
  }, 120_000);

  afterAll(async () => {
    await db?.drop();
  });

  describe('tickets de la tienda', () => {
    it('Bota de 100 → Sandalia de 120 con tarjeta: se cobran 20, +1 de la bota y −1 de la sandalia una vez', async () => {
      const venta = await vender(talla['38']);
      const s38 = await stock(talla['38']);
      const sS = await stock(sandalia['38']);
      const efectivo = await efectivoEsperado();
      const desde = await ahora();
      const r = await cambiar({
        venta, lineas: [{ sale_item_id: await lineaDe(venta), quantity: 1, new_variant_id: sandalia['38'] }],
        esperada: 20, pagos: [{ method: 'card', amount: 20 }],
      });
      expect(r.difference).toBe(20);

      expect(await stock(talla['38'])).toBe(s38 + 1);
      expect(await stock(sandalia['38'])).toBe(sS - 1);
      expect(await envios(desde)).toEqual([
        { variante: talla['38'], delta: 1, origen: 'sale_return_items' },
        { variante: sandalia['38'], delta: -1, origen: 'sale_items' },
      ]);
      expect(await movimientos(desde)).toEqual([{ variante: talla['38'], cantidad: 1 }]);

      const [dev] = await sql<{ metodo: string; total: number; credito: number; motivo: string; reparto: unknown }[]>`
        SELECT refund_method AS metodo, total::float AS total, exchange_credit::float AS credito, reason AS motivo, exchange_allocation AS reparto
        FROM sale_returns WHERE id = ${r.return_id}`;
      expect(dev).toEqual({ metodo: 'exchange', total: 100, credito: 100, motivo: 'Cambio de artículo', reparto: [{ method: 'card', amount: 100 }] });
      const [nueva] = await sql<{ metodo: string; total: number; descuento: number; reparto: unknown; notas: string }[]>`
        SELECT payment_method AS metodo, total::float AS total, discount::float AS descuento, exchange_allocation AS reparto, notes AS notas
        FROM sales WHERE id = ${r.sale_id}`;
      expect(nueva).toMatchObject({ metodo: 'mixed', total: 120, descuento: 0, reparto: [{ method: 'card', amount: 100 }] });
      expect(nueva.notas).toContain('Cambio del ticket');
      expect(await pagosDe(r.sale_id)).toEqual([{ method: 'card', amount: 20 }, { method: 'exchange', amount: 100 }]);
      const [item] = await sql<{ variante: string; precio: number; total: number }[]>`
        SELECT variant_id AS variante, unit_price::float AS precio, total::float AS total FROM sale_items WHERE sale_id = ${r.sale_id}`;
      expect(item).toEqual({ variante: sandalia['38'], precio: 120, total: 120 });
      expect(await efectivoEsperado()).toBe(efectivo);
    });

    it('la diferencia con vale, efectivo y tarjeta a la vez: el vale baja, el cajón suma solo lo de efectivo y da el cambio', async () => {
      const venta = await vender(talla['38']);
      const vale = await nuevoVale(30);
      const efectivo = await efectivoEsperado();
      const r = await cambiar({
        venta, lineas: [{ sale_item_id: await lineaDe(venta), quantity: 1, new_variant_id: sandalia['39'] }], esperada: 20,
        vale, importeVale: 5, pagos: [{ method: 'cash', amount: 10 }, { method: 'card', amount: 5 }], entregado: 20,
      });
      const [nueva] = await sql<{ vale: number; entregado: number; cambio: number }[]>`
        SELECT voucher_amount::float AS vale, cash_received::float AS entregado, change_given::float AS cambio FROM sales WHERE id = ${r.sale_id}`;
      expect(nueva).toEqual({ vale: 5, entregado: 20, cambio: 10 });
      expect(await pagosDe(r.sale_id)).toEqual([
        { method: 'card', amount: 5 }, { method: 'cash', amount: 10 }, { method: 'exchange', amount: 100 },
      ]);
      const [v] = await sql<{ saldo: number; mov: number }[]>`
        SELECT v.balance::float AS saldo, (SELECT m.amount::float FROM store_voucher_movements m WHERE m.voucher_id = v.id AND m.sale_id = ${r.sale_id}) AS mov
        FROM store_vouchers v WHERE v.code = ${vale}`;
      expect(v).toEqual({ saldo: 25, mov: -5 });
      expect(await efectivoEsperado()).toBe(efectivo + 10);
    });

    it('Bota de 100 → Zapatilla de 80: se devuelven 20 en efectivo dentro de la misma devolución', async () => {
      const venta = await vender(talla['38']);
      const efectivo = await efectivoEsperado();
      const r = await cambiar({
        venta, lineas: [{ sale_item_id: await lineaDe(venta), quantity: 1, new_variant_id: zapatilla }], esperada: -20, metodo: 'cash',
      });
      expect(r.difference).toBe(-20);
      const [dev] = await sql<{ metodo: string; total: number; credito: number }[]>`
        SELECT refund_method AS metodo, total::float AS total, exchange_credit::float AS credito FROM sale_returns WHERE id = ${r.return_id}`;
      expect(dev).toEqual({ metodo: 'cash', total: 100, credito: 80 });
      expect(await pagosDe(r.sale_id)).toEqual([{ method: 'exchange', amount: 80 }]);
      expect(await efectivoEsperado()).toBe(efectivo - 20);
    });

    it('cierre de caja: lo devuelto a tarjeta en un cambio sale en «Tarjeta» devuelto, y lo cobrado con tarjeta, en vendido', async () => {
      // El cierre compara el datáfono con tarjeta vendida − tarjeta devuelta (cardExpected).
      const tarjeta = async () => {
        const r = (await resumen()).card ?? { ventas: 0, devoluciones: 0 };
        return { ventas: r.ventas ?? 0, devoluciones: r.devoluciones ?? 0 };
      };
      const antes = await tarjeta();
      // Caso del 30/12: más barato y la diferencia (20) devuelta a tarjeta.
      const barata = await vender(talla['38']);
      await cambiar({
        venta: barata, lineas: [{ sale_item_id: await lineaDe(barata), quantity: 1, new_variant_id: zapatilla }], esperada: -20, metodo: 'card',
      });
      const trasBarata = await tarjeta();
      expect(r2(trasBarata.ventas - antes.ventas)).toBe(100);
      expect(r2(trasBarata.devoluciones - antes.devoluciones)).toBe(20);
      // Más caro y la diferencia (20) cobrada con tarjeta: suma en vendido, no en devuelto.
      const cara = await vender(talla['38']);
      await cambiar({
        venta: cara, lineas: [{ sale_item_id: await lineaDe(cara), quantity: 1, new_variant_id: sandalia['38'] }],
        esperada: 20, pagos: [{ method: 'card', amount: 20 }],
      });
      const trasCara = await tarjeta();
      expect(r2(trasCara.ventas - trasBarata.ventas)).toBe(120);
      expect(r2(trasCara.devoluciones - trasBarata.devoluciones)).toBe(0);
    });

    it('más barata y devuelta en vale: un vale por la diferencia', async () => {
      const venta = await vender(talla['38']);
      const r = await cambiar({
        venta, lineas: [{ sale_item_id: await lineaDe(venta), quantity: 1, new_variant_id: zapatilla }], metodo: 'store_credit',
      });
      const [v] = await sql<{ saldo: number }[]>`SELECT balance::float AS saldo FROM store_vouchers WHERE source_return_id = ${r.return_id}`;
      expect(v.saldo).toBe(20);
    });

    it('otra talla y otro artículo en el mismo cambio: la talla va al precio pagado y solo el otro artículo da diferencia', async () => {
      const items = [
        { product_id: bota, variant_id: talla['37'], product_name: 'Bota · 37', quantity: 1, unit_price: 100, total: 90 },
        { product_id: bota, variant_id: talla['38'], product_name: 'Bota · 38', quantity: 1, unit_price: 100, total: 100 },
      ];
      const [v] = await asUser(sql, owner, (tx) => tx<{ sale_id: string }[]>`
        SELECT * FROM public.create_sale_with_items(
          _business_id => ${negocio}, _items => ${sql.json(items as never)}::jsonb, _payment_method => 'card',
          _subtotal => ${r2(190 / 1.21)}, _tax => ${r2(190 - r2(190 / 1.21))}, _total => 190, _discount => 10)`);
      const lineas = await sql<{ id: string; variante: string }[]>`SELECT id, variant_id AS variante FROM sale_items WHERE sale_id = ${v.sale_id}`;
      const de = (t: string) => lineas.find((l) => l.variante === talla[t])!.id;
      const r = await cambiar({
        venta: v.sale_id, esperada: 20, pagos: [{ method: 'card', amount: 20 }],
        lineas: [
          { sale_item_id: de('37'), quantity: 1, new_variant_id: talla['39'] },
          { sale_item_id: de('38'), quantity: 1, new_variant_id: sandalia['38'] },
        ],
      });
      const nuevos = await sql<{ variante: string; total: number }[]>`
        SELECT variant_id AS variante, total::float AS total FROM sale_items WHERE sale_id = ${r.sale_id} ORDER BY total`;
      expect(nuevos).toEqual([{ variante: talla['39'], total: 90 }, { variante: sandalia['38'], total: 120 }]);
    });

    it('descuento a mano en otro artículo: baja la diferencia; en otra talla del mismo modelo no se puede', async () => {
      const venta = await vender(talla['38']);
      const linea = await lineaDe(venta);
      const r = await cambiar({
        venta, lineas: [{ sale_item_id: linea, quantity: 1, new_variant_id: sandalia['38'], discount: 15 }], esperada: 5, pagos: [{ method: 'cash', amount: 5 }],
      });
      const [nueva] = await sql<{ total: number; descuento: number }[]>`
        SELECT total::float AS total, discount::float AS descuento FROM sales WHERE id = ${r.sale_id}`;
      expect(nueva).toEqual({ total: 105, descuento: 15 });

      const otra = await vender(talla['38']);
      await expect(cambiar({ venta: otra, lineas: [{ sale_item_id: await lineaDe(otra), quantity: 1, new_variant_id: talla['39'], discount: 5 }] }))
        .rejects.toMatchObject({ ...NO_VALIDO, message: expect.stringContaining('ya va al precio pagado') });
    });

    it('rechazos sin tocar nada: sin cobro, cobro que no suma, vale que no existe, diferencia que cambió, tarjeta regalo, inactivo u otro negocio', async () => {
      const venta = await vender(talla['38']);
      const linea = await lineaDe(venta);
      const a = (new_variant_id: string) => [{ sale_item_id: linea, quantity: 1, new_variant_id }];
      const antes = await contar();
      const s38 = await stock(talla['38']);
      await expect(cambiar({ venta, lineas: a(sandalia['38']) }))
        .rejects.toMatchObject({ ...NO_VALIDO, message: 'Indica cómo se cobra la diferencia: faltan 20.00 €' });
      await expect(cambiar({ venta, lineas: a(sandalia['38']), pagos: [{ method: 'card', amount: 15 }] }))
        .rejects.toMatchObject({ ...NO_VALIDO, message: expect.stringContaining('Las formas de pago suman 15.00 €') });
      await expect(cambiar({ venta, lineas: a(sandalia['38']), pagos: [{ method: 'gift_card', amount: 20 }] }))
        .rejects.toMatchObject({ ...NO_VALIDO, message: 'La diferencia se cobra con efectivo, tarjeta o vale' });
      await expect(cambiar({ venta, lineas: a(sandalia['38']), vale: 'NO-EXISTE', importeVale: 20 }))
        .rejects.toMatchObject({ ...NO_VALIDO, message: expect.stringContaining('No hay ningún vale') });
      await expect(cambiar({ venta, lineas: a(sandalia['38']), esperada: 0, pagos: [{ method: 'card', amount: 20 }] }))
        .rejects.toMatchObject({ ...NO_VALIDO, message: expect.stringContaining('La diferencia ha cambiado') });
      await expect(cambiar({ venta, lineas: a(talla['39']), pagos: [{ method: 'card', amount: 5 }] }))
        .rejects.toMatchObject({ ...NO_VALIDO, message: 'No hay ninguna diferencia que cobrar' });
      await expect(cambiar({ venta, lineas: a(tarjetaRegalo), metodo: 'cash' }))
        .rejects.toMatchObject({ ...NO_VALIDO, message: 'Las tarjetas regalo no se pueden dar en un cambio' });
      await expect(cambiar({ venta, lineas: a(inactivo) }))
        .rejects.toMatchObject({ ...NO_VALIDO, message: expect.stringContaining('no está activo') });
      await expect(cambiar({ venta, lineas: a(ajenaVariante) })).rejects.toMatchObject(PERMISO_DENEGADO);
      await expect(cambiar({ venta, lineas: [{ sale_item_id: linea, quantity: 1, new_variant_id: sandalia['38'], discount: 200 }], metodo: 'cash' }))
        .rejects.toMatchObject({ ...NO_VALIDO, message: expect.stringContaining('mayor que su precio') });
      expect(await contar()).toEqual(antes);
      expect(await stock(talla['38'])).toBe(s38);
    });

    it('en los informes y en la caja, el cambio en sí suma cero y la diferencia cuenta con su forma de pago', async () => {
      const [rep] = await asUser(sql, owner, (tx) => tx<{ r: { current: { net_total: number }; by_payment: { m: string; cur_net: number }[] } }[]>`
        SELECT public.get_sales_report_v2(${negocio}, current_date - 1, current_date + 1) AS r`);
      const porForma = Object.fromEntries(rep.r.by_payment.map((p) => [p.m, Number(p.cur_net)]));
      expect(porForma.exchange ?? 0).toBeCloseTo(0, 2);
      expect(rep.r.by_payment.reduce((s, p) => s + Number(p.cur_net), 0)).toBeCloseTo(Number(rep.r.current.net_total), 2);
      const res = await resumen();
      expect(res.exchange.ventas).toBeCloseTo(res.exchange.devoluciones, 2);
    });

    it('quien no es del negocio no cambia nada; anon no llama a las funciones; las internas no se llaman desde fuera', async () => {
      const venta = await vender(talla['38']);
      await expect(cambiar({ venta, usuario: ajeno, lineas: [{ sale_item_id: await lineaDe(venta), quantity: 1, new_variant_id: sandalia['38'] }], metodo: 'card' }))
        .rejects.toMatchObject(PERMISO_DENEGADO);
      await expect(asAnon(sql, (tx) => tx`SELECT * FROM public.create_exchange(${negocio}, ${venta}, '[]'::jsonb)`)).rejects.toThrow(/permission denied/);
      await expect(asAnon(sql, (tx) => tx`SELECT * FROM public.create_web_exchange(${negocio}, ${venta}, '[]'::jsonb)`)).rejects.toThrow(/permission denied/);
      await expect(asUser(sql, owner, (tx) => tx`SELECT public.pos_check_payments(${negocio}, 1, null, null, null, null)`)).rejects.toThrow(/permission denied/);
      await expect(asUser(sql, owner, (tx) => tx`SELECT public.exchange_price_line(${negocio}, ${zapatilla}, 1, 1, ${bota}, 0)`)).rejects.toThrow(/permission denied/);
      await expect(asUser(sql, owner, (tx) => tx`SELECT public.pos_record_payments(${negocio}, ${venta}, '{}'::jsonb, null)`)).rejects.toThrow(/permission denied/);
    });
  });

  describe('pedidos web', () => {
    it('par de 100 de la web → Sandalia de 120: se cobran 20 en caja, el pedido web no cambia y el stock se mueve una vez', async () => {
      const pedido = await pedidoWeb([{ line_gid: 'gid://shopify/LineItem/1', talla: '37', pagado: 100 }]);
      const s37 = await stock(talla['37']);
      const sS = await stock(sandalia['38']);
      const desde = await ahora();
      const r = await cambiarWeb({
        pedido: pedido.id, lineas: [{ line_gid: 'gid://shopify/LineItem/1', quantity: 1, new_variant_id: sandalia['38'] }],
        esperada: 20, pagos: [{ method: 'card', amount: 20 }],
      });
      expect(r.difference).toBe(20);
      expect(await stock(talla['37'])).toBe(s37 + 1);
      expect(await stock(sandalia['38'])).toBe(sS - 1);
      expect(await envios(desde)).toEqual([
        { variante: talla['37'], delta: 1, origen: 'sale_return_items' },
        { variante: sandalia['38'], delta: -1, origen: 'sale_items' },
      ]);
      const [web] = await sql<{ total: number; tax: number }[]>`SELECT total::float AS total, tax::float AS tax FROM online_orders WHERE id = ${pedido.id}`;
      expect(web).toEqual({ total: 131.75, tax: 22.87 });
      const [dev] = await sql<{ metodo: string; total: number; motivo: string; reparto: unknown; aviso: string }[]>`
        SELECT refund_method AS metodo, total::float AS total, reason AS motivo, exchange_allocation AS reparto, web_note_status AS aviso
        FROM sale_returns WHERE id = ${r.return_id}`;
      expect(dev).toEqual({
        metodo: 'exchange', total: 100, motivo: `Cambio de artículo del pedido web ${pedido.numero}`,
        reparto: [{ method: 'web_order', amount: 100 }], aviso: 'pending',
      });
      const [nueva] = await sql<{ metodo: string; total: number; reparto: unknown }[]>`
        SELECT payment_method AS metodo, total::float AS total, exchange_allocation AS reparto FROM sales WHERE id = ${r.sale_id}`;
      expect(nueva).toEqual({ metodo: 'mixed', total: 120, reparto: [{ method: 'web_order', amount: 100 }] });
      expect(await pagosDe(r.sale_id)).toEqual([{ method: 'card', amount: 20 }, { method: 'exchange', amount: 100 }]);
    });

    it('si el nuevo cuesta menos, se rechaza (parte 2) sin tocar nada; si cuesta lo mismo, no se cobra nada', async () => {
      const pedido = await pedidoWeb([{ line_gid: 'gid://shopify/LineItem/2', talla: '37', pagado: 100 }]);
      const antes = await contar();
      await expect(cambiarWeb({ pedido: pedido.id, lineas: [{ line_gid: 'gid://shopify/LineItem/2', quantity: 1, new_variant_id: zapatilla }] }))
        .rejects.toMatchObject({ ...NO_VALIDO, message: expect.stringContaining('cuesta 20.00 € menos') });
      expect(await contar()).toEqual(antes);

      const r = await cambiarWeb({ pedido: pedido.id, lineas: [{ line_gid: 'gid://shopify/LineItem/2', quantity: 1, new_variant_id: sandalia['39'], discount: 20 }], esperada: 0 });
      expect(r.difference).toBe(0);
      expect(await pagosDe(r.sale_id)).toEqual([{ method: 'exchange', amount: 100 }]);
    });

    it('volver a cambiar en la tienda la sandalia pagada en parte en la web: otra talla, sí; por menos dinero, no', async () => {
      const pedido = await pedidoWeb([{ line_gid: 'gid://shopify/LineItem/3', talla: '37', pagado: 100 }]);
      const primero = await cambiarWeb({
        pedido: pedido.id, lineas: [{ line_gid: 'gid://shopify/LineItem/3', quantity: 1, new_variant_id: sandalia['38'] }],
        pagos: [{ method: 'card', amount: 20 }],
      });
      const linea = await lineaDe(primero.sale_id);
      await expect(cambiar({ venta: primero.sale_id, lineas: [{ sale_item_id: linea, quantity: 1, new_variant_id: zapatilla }], metodo: 'cash' }))
        .rejects.toMatchObject({ ...NO_VALIDO, message: `Pagado en la web: el dinero se devuelve en el pedido ${pedido.numero}` });
      const segundo = await cambiar({ venta: primero.sale_id, lineas: [{ sale_item_id: linea, quantity: 1, new_variant_id: sandalia['39'] }], esperada: 0 });
      const [dev] = await sql<{ reparto: { method: string; amount: number }[] }[]>`
        SELECT exchange_allocation AS reparto FROM sale_returns WHERE id = ${segundo.return_id}`;
      expect(dev.reparto).toEqual(expect.arrayContaining([{ method: 'web_order', amount: 100 }, { method: 'card', amount: 20 }]));
    });
  });

  describe('con dependientes con PIN', () => {
    let tpv: string;
    let empOwner: string;
    let sesionAna: string;

    const autorizar = async (employee: string, pin: string, accion: string, pct: number | null = null) => {
      const [r] = await asUser(sql, tpv, (tx) => tx<{ ok: boolean; authorization_id: string | null }[]>`
        SELECT * FROM public.authorize_action(${negocio}, ${employee}, ${pin}, ${accion}, ${pct})`);
      return r;
    };

    beforeAll(async () => {
      tpv = await createUser(sql, 'tpv@ejemplo.test');
      await sql`INSERT INTO business_members (business_id, user_id, role, is_active) VALUES (${negocio}, ${tpv}, 'staff', true)`;
      const [eo] = await asUser(sql, owner, (tx) => tx<{ id: string }[]>`SELECT public.ensure_hr_employee(${negocio}) AS id`);
      empOwner = eo.id;
      await asUser(sql, owner, (tx) => tx`SELECT public.set_employee_pin(${negocio}, ${empOwner}, '9999')`);
      const [a] = await asUser(sql, owner, (tx) => tx<{ id: string }[]>`SELECT public.upsert_pos_employee(${negocio}, null, 'Ana') AS id`);
      await asUser(sql, owner, (tx) => tx`SELECT public.set_employee_pin(${negocio}, ${a.id}, '1111')`);
      // Ana: con devoluciones, sin cerrar caja y con un descuento máximo del 5 %.
      await asUser(sql, owner, (tx) => tx`SELECT public.set_employee_permissions(${negocio}, ${a.id}, 5, true, false)`);
      const [s] = await asUser(sql, tpv, (tx) => tx<{ session_id: string }[]>`SELECT * FROM public.start_seller_session(${negocio}, ${a.id}, '1111')`);
      sesionAna = s.session_id;
      const [so] = await asUser(sql, owner, (tx) => tx<{ session_id: string }[]>`SELECT * FROM public.start_seller_session(${negocio}, ${empOwner}, '9999')`);
      sesionVenta = so.session_id;
    });

    it('un descuento por encima del máximo de quien atiende pide el PIN de descuento; con él, se hace', async () => {
      const venta = await vender(talla['38']);
      const lineas = [{ sale_item_id: await lineaDe(venta), quantity: 1, new_variant_id: sandalia['38'], discount: 12 }];
      await expect(cambiar({ venta, lineas, usuario: tpv, vendedor: sesionAna, pagos: [{ method: 'card', amount: 8 }] }))
        .rejects.toMatchObject({ ...PERMISO_DENEGADO, message: expect.stringContaining('el descuento es del 10.00 %') });
      const auth = await autorizar(empOwner, '9999', 'discount', 10);
      const r = await cambiar({ venta, lineas, usuario: tpv, vendedor: sesionAna, pagos: [{ method: 'card', amount: 8 }], autorizacionPrecio: auth.authorization_id });
      const [nueva] = await sql<{ autoriza: string }[]>`SELECT authorized_by_employee_id AS autoriza FROM sales WHERE id = ${r.sale_id}`;
      expect(nueva.autoriza).toBe(empOwner);
    });

    it('dentro del máximo no pide nada', async () => {
      const venta = await vender(talla['38']);
      const r = await cambiar({
        venta, lineas: [{ sale_item_id: await lineaDe(venta), quantity: 1, new_variant_id: sandalia['38'], discount: 6 }],
        usuario: tpv, vendedor: sesionAna, pagos: [{ method: 'card', amount: 14 }],
      });
      expect(r.difference).toBe(14);
    });
  });

  it('«Problemas de Shopify»: el total del pedido de un cambio que no cuadra sale como aviso, sin reintento', async () => {
    const venta = await vender(talla['38']);
    const aviso = 'Pedido #9001: Shopify da 19,98 € y se cobraron 20,00 € en tienda: revisa el descuento del pedido';
    await sql`UPDATE sales SET shopify_order_gid = 'gid://shopify/Order/9001', shopify_order_name = '#9001',
      shopify_order_status = 'done', shopify_order_attempts = 1, shopify_order_error = ${aviso} WHERE id = ${venta}`;
    const ver = () => asUser(sql, owner, (tx) => tx<{ kind: string; state: string; reference: string; error: string }[]>`
      SELECT kind, state, reference, error FROM public.get_shopify_problems(${negocio}) WHERE record_id = ${venta}`);
    expect(await ver()).toEqual([expect.objectContaining({ kind: 'total_pedido', state: 'notice', error: aviso })]);
    expect((await ver())[0].reference).toContain('#9001');
    // Reintentar no la toca: el pedido ya existe.
    await asUser(sql, owner, (tx) => tx`SELECT * FROM public.retry_shopify_problems(${negocio})`);
    const [s] = await sql<{ shopify_order_status: string; shopify_order_gid: string }[]>`
      SELECT shopify_order_status, shopify_order_gid FROM sales WHERE id = ${venta}`;
    expect(s).toEqual({ shopify_order_status: 'done', shopify_order_gid: 'gid://shopify/Order/9001' });
    // Una venta enviada sin aviso no sale; pasados 30 días, el aviso tampoco.
    await sql`UPDATE sales SET created_at = now() - interval '31 days' WHERE id = ${venta}`;
    expect(await ver()).toEqual([]);
    // Solo administradores, como el resto de la lista.
    await expect(asUser(sql, ajeno, (tx) => tx`SELECT * FROM public.get_shopify_problems(${negocio})`)).rejects.toMatchObject(PERMISO_DENEGADO);
  });

  it('la migración se puede aplicar dos veces', async () => {
    const file = readFileSync(resolve(__dirname, '../../../drizzle/migrations/0075_cambiar_articulo.sql'), 'utf8');
    await sql.unsafe(file);
    await sql.unsafe(file);
  });
});
