// @vitest-environment node
// Devoluciones y cancelaciones web repuestas en Shopify: PYMOVA encola un +1 para Stockagile
// (source_table shopify_refund_line_items). El mismo aviso dos veces deja un solo +1, la cifra
// de PYMOVA sigue a Shopify (no lo cuenta como pendiente) y la tarea de Stockagile lo recoge.
// La cuenta del usuario no puede escribir en la cola.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { asService, asUser, createTestDb, createUser, RLS_DB_URL, type Sql, type TestDb } from './harness';

const TIENDA = 'gid://shopify/Location/68634837246';
const ITEM = 'gid://shopify/InventoryItem/201';
const ORIGEN = 'shopify_refund_line_items';
// Lo que calcula refundLineSourceId para una línea; aquí basta con que sea fijo.
const LINEA = '6f1d7c2a-1b3e-5c4d-8e9f-0a1b2c3d4e5f';

describe.skipIf(!RLS_DB_URL)('RLS · devoluciones web repuestas en Shopify, hacia Stockagile', () => {
  let db: TestDb;
  let sql: Sql;
  let negocio: string;
  let owner: string;
  let producto: string;
  let talla: string;

  const encolar = () => asService(sql, (tx) => tx`
    INSERT INTO stockagile_stock_moves (business_id, local_product_id, local_variant_id, quantity, reason, source_table, source_id, location_gid)
    VALUES (${negocio}, ${producto}, ${talla}, 1, 'web_return', ${ORIGEN}, ${LINEA}, ${TIENDA})
    ON CONFLICT (source_table, source_id) DO NOTHING`);

  const stock = async () => {
    const [r] = await sql<{ stock_quantity: number }[]>`SELECT stock_quantity FROM product_variants WHERE id = ${talla}`;
    return r.stock_quantity;
  };

  beforeAll(async () => {
    db = await createTestDb();
    sql = db.sql;
    owner = await createUser(sql, 'owner@ejemplo.test');
    const [b] = await asUser(sql, owner, (tx) => tx<{ id: string }[]>`SELECT public.create_business('Tienda', null) AS id`);
    negocio = b.id;
    await sql`
      INSERT INTO shopify_connections (business_id, shop_domain, default_location_gid, stock_push_enabled)
      VALUES (${negocio}, 'prueba.myshopify.com', ${TIENDA}, true)`;
    await sql`INSERT INTO stockagile_connections (business_id) VALUES (${negocio})`;
    const [p] = await sql<{ id: string }[]>`
      INSERT INTO products (business_id, name, price, track_inventory) VALUES (${negocio}, 'Botín Cannes Piel Cuero', 179, true) RETURNING id`;
    producto = p.id;
    const [v] = await sql<{ id: string }[]>`
      INSERT INTO product_variants (business_id, product_id, name, price, stock_quantity) VALUES (${negocio}, ${producto}, '37', 179, 2) RETURNING id`;
    talla = v.id;
    await sql`
      INSERT INTO shopify_inventory_levels (business_id, local_product_id, local_variant_id, variant_external_id, inventory_item_gid, location_gid, available)
      VALUES (${negocio}, ${producto}, ${talla}, 'gid://shopify/ProductVariant/301', ${ITEM}, ${TIENDA}, 2)`;
  }, 120_000);

  afterAll(async () => {
    await db?.drop();
  });

  it('el mismo aviso dos veces deja un solo +1 en la cola', async () => {
    await encolar();
    await encolar();
    const filas = await sql<{ quantity: number; status: string; location_gid: string }[]>`
      SELECT quantity, status, location_gid FROM stockagile_stock_moves WHERE source_table = ${ORIGEN}`;
    expect(filas).toEqual([{ quantity: 1, status: 'pending', location_gid: TIENDA }]);
  });

  it('la cifra de PYMOVA sigue a Shopify: el +1 de Stockagile no cuenta como pendiente', async () => {
    // Shopify repone al reembolsar: 2 → 3. PYMOVA tiene que quedarse en 3, no en 4.
    await sql`
      SELECT * FROM public.apply_shopify_inventory_levels(${negocio},
        ${sql.json([{ inventory_item_gid: ITEM, location_gid: TIENDA, available: 3, updated_at: '2026-12-10T12:00:00Z' }] as never)}::jsonb, 'shopify')`;
    expect(await stock()).toBe(3);
  });

  it('la tarea de Stockagile lo recoge como cualquier otro movimiento', async () => {
    const recogidos = await asService(sql, (tx) => tx<{ source_table: string; quantity: number }[]>`
      SELECT source_table, quantity FROM public.claim_stockagile_moves(${negocio}, 20)`);
    expect(recogidos).toEqual([{ source_table: ORIGEN, quantity: 1 }]);
  });

  it('la cuenta del usuario no puede escribir en la cola', async () => {
    await expect(asUser(sql, owner, (tx) => tx`
      INSERT INTO stockagile_stock_moves (business_id, quantity, reason, source_table, source_id)
      VALUES (${negocio}, 1, 'web_return', ${ORIGEN}, gen_random_uuid())`)).rejects.toMatchObject({ code: '42501' });
  });
});
