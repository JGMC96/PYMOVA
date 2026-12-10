// @vitest-environment node
// 0066: las ventas de la caja que el aviso de reembolso de Shopify copió como pedidos web se
// borran (con sus líneas y envíos). Los pedidos web de verdad, los de otro negocio y uno con una
// devolución web se quedan. La migración se vuelve a ejecutar con los datos ya puestos.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { asUser, createTestDb, createUser, RLS_DB_URL, type Sql, type TestDb } from './harness';

const MIGRACION = resolve(process.cwd(), 'drizzle/migrations/0066_quitar_copias_ventas_caja.sql');

describe.skipIf(!RLS_DB_URL)('RLS · 0066 quitar las copias de ventas de la caja en pedidos web', () => {
  let db: TestDb;
  let sql: Sql;
  let negocio: string;
  let ajeno: string;
  const ids: Record<string, string> = {};

  const venta = (business: string, n: number, gid: string | null) => sql`
    INSERT INTO sales (business_id, sale_number, total, payment_method, shopify_order_gid)
    VALUES (${business}, ${'VTA-' + String(n).padStart(6, '0')}, 124, 'cash', ${gid})`;

  const pedido = async (clave: string, business: string, gid: string, devolucionWeb = false) => {
    const [o] = await sql<{ id: string }[]>`
      INSERT INTO online_orders (business_id, order_number, external_id, source, customer_name, status, payment_status, total)
      VALUES (${business}, ${'#' + clave}, ${gid}, 'shopify', 'Cliente Shopify', 'returned', 'refunded', 0)
      RETURNING id`;
    ids[clave] = o.id;
    await sql`
      INSERT INTO online_order_items (order_id, product_name, quantity, unit_price, total)
      VALUES (${o.id}, 'Sandalia París Beige · 39', 1, 124, 0)`;
    await sql`
      INSERT INTO shopify_fulfillments (business_id, order_id, order_external_id, external_id, status)
      VALUES (${business}, ${o.id}, ${gid}, ${gid + '/F'}, 'success')`;
    if (devolucionWeb) {
      await sql`
        INSERT INTO online_order_returns (business_id, order_id, return_number, kind, total)
        VALUES (${business}, ${o.id}, ${'DEVW-' + clave}, 'return', 0)`;
    }
  };

  const queda = async (clave: string) => {
    const [r] = await sql<{ pedidos: number; lineas: number; envios: number }[]>`
      SELECT (SELECT count(*)::int FROM online_orders WHERE id = ${ids[clave]}) AS pedidos,
             (SELECT count(*)::int FROM online_order_items WHERE order_id = ${ids[clave]}) AS lineas,
             (SELECT count(*)::int FROM shopify_fulfillments WHERE order_id = ${ids[clave]}) AS envios`;
    return r;
  };

  beforeAll(async () => {
    db = await createTestDb();
    sql = db.sql;
    const owner = await createUser(sql, 'owner@ejemplo.test');
    const otro = await createUser(sql, 'otro@ejemplo.test');
    const [b] = await asUser(sql, owner, (tx) => tx<{ id: string }[]>`SELECT public.create_business('Tienda', null) AS id`);
    negocio = b.id;
    const [x] = await asUser(sql, otro, (tx) => tx<{ id: string }[]>`SELECT public.create_business('Ajena', null) AS id`);
    ajeno = x.id;

    // Copia de una venta de la caja: se borra.
    await venta(negocio, 1, 'gid://shopify/Order/1');
    await pedido('copia', negocio, 'gid://shopify/Order/1');
    // Pedido web de verdad (ninguna venta lo enlaza): se queda.
    await pedido('web', negocio, 'gid://shopify/Order/2');
    // Mismo pedido de Shopify en otro negocio, sin venta allí: se queda.
    await pedido('ajeno', ajeno, 'gid://shopify/Order/1');
    // Copia con una devolución web: no se borra, se mira a mano.
    await venta(negocio, 3, 'gid://shopify/Order/3');
    await pedido('conDevolucion', negocio, 'gid://shopify/Order/3', true);

    await sql.unsafe(readFileSync(MIGRACION, 'utf8').replace(/\r\n/g, '\n'));
  });

  afterAll(async () => {
    await db?.drop();
  });

  it('borra la copia de la venta de la caja, con sus líneas y envíos', async () => {
    expect(await queda('copia')).toEqual({ pedidos: 0, lineas: 0, envios: 0 });
  });

  it('no toca los pedidos web de verdad ni los de otro negocio', async () => {
    expect(await queda('web')).toEqual({ pedidos: 1, lineas: 1, envios: 1 });
    expect(await queda('ajeno')).toEqual({ pedidos: 1, lineas: 1, envios: 1 });
  });

  it('deja una copia que tiene una devolución web', async () => {
    expect(await queda('conDevolucion')).toEqual({ pedidos: 1, lineas: 1, envios: 1 });
  });

  it('las ventas de la caja siguen ahí', async () => {
    const [r] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM sales WHERE business_id = ${negocio}`;
    expect(r.n).toBe(2);
  });

  it('se puede volver a aplicar sin cambiar nada', async () => {
    await sql.unsafe(readFileSync(MIGRACION, 'utf8').replace(/\r\n/g, '\n'));
    const [r] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM online_orders`;
    expect(r.n).toBe(3);
  });
});
