// @vitest-environment node
// 0071: «Corregir ticket» (plan 2026-12-27_plan_corregir_ticket.md, aprobado el 27/12).
// Lo principal: una venta cobrada con tarjeta que quedó en efectivo (o al revés) se corrige con
// la caja abierta, motivo y PIN de un encargado; la caja y los informes cuadran solos y cada
// corrección queda registrada (solo inserción). Shopify: el aviso queda pendiente por corrección.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { asAnon, asUser, createTestDb, createUser, RLS_DB_URL, type Sql, type TestDb } from './harness';

const NO_VALIDO = { code: '22023' };
const PERMISO_DENEGADO = { code: '42501' };
const IVA = 21;
const r2 = (n: number) => Math.round(n * 100) / 100;

describe.skipIf(!RLS_DB_URL)('RLS · corregir ticket (0071)', () => {
  let db: TestDb;
  let sql: Sql;
  let owner: string;
  let ajeno: string;
  let staff: string;
  let negocio: string;
  let otro: string;
  let caja: string;
  let producto: string;
  let variante: string;
  let cliente: string;
  let otroCliente: string;
  let clienteAjeno: string;
  let empleadoAjeno: string;
  let sesionVenta: string | null = null;

  /** Venta de tienda de `total` € (por defecto, en efectivo). */
  const vender = async (total: number, opts: { metodo?: string; pagos?: { method: string; amount: number }[]; entregado?: number } = {}) => {
    const items = [{ product_id: producto, variant_id: variante, product_name: 'Bota · 38', quantity: 1, unit_price: total, total }];
    const base = r2(total / (1 + IVA / 100));
    // El precio de catálogo manda en la venta: se ajusta al importe de cada prueba.
    await sql`UPDATE product_variants SET price = ${total} WHERE id = ${variante}`;
    const [r] = await asUser(sql, owner, (tx) => tx<{ sale_id: string }[]>`
      SELECT * FROM public.create_sale_with_items(
        _business_id => ${negocio}, _items => ${sql.json(items as never)}::jsonb, _payment_method => ${opts.metodo ?? 'cash'},
        _subtotal => ${base}, _tax => ${r2(total - base)}, _total => ${total}, _discount => 0,
        _cash_received => ${opts.entregado ?? null}, _change_given => ${opts.entregado != null ? r2(opts.entregado - total) : null},
        _payments => ${opts.pagos ? sql.json(opts.pagos as never) : null}::jsonb, _seller_session_id => ${sesionVenta})`);
    return r.sale_id;
  };

  type Correccion = {
    venta: string;
    cambios: Record<string, unknown>;
    motivo?: string;
    usuario?: string;
    sesion?: string | null;
    autorizacion?: string | null;
  };
  const corregir = async (c: Correccion) => {
    const [r] = await asUser(sql, c.usuario ?? owner, (tx) => tx<{ n: number }[]>`
      SELECT public.correct_sale(
        _business_id => ${negocio}, _sale_id => ${c.venta}, _changes => ${sql.json(c.cambios as never)}::jsonb,
        _reason => ${c.motivo ?? 'Se marcó mal la forma de pago'}, _seller_session_id => ${c.sesion ?? null},
        _authorization_id => ${c.autorizacion ?? null}) AS n`);
    return r.n;
  };
  const pago = (parts: { method: string; amount: number }[], entregado: number | null = null) => ({ payment: { parts, cash_received: entregado } });

  const pagos = async (venta: string) => sql<{ method: string; amount: number; entregado: number | null; cambio: number | null }[]>`
    SELECT method, amount::float AS amount, cash_received::float AS entregado, change_given::float AS cambio
    FROM sale_payments WHERE sale_id = ${venta} ORDER BY method`;
  const venta = async (id: string) => (await sql<{ metodo: string; entregado: number | null; cambio: number | null; vendedor: string | null; cliente: string | null; notas: string | null }[]>`
    SELECT payment_method AS metodo, cash_received::float AS entregado, change_given::float AS cambio,
           seller_employee_id AS vendedor, client_id AS cliente, notes AS notas
    FROM sales WHERE id = ${id}`)[0];
  const correcciones = async (id: string) => sql<{
    field: string; old_value: Record<string, unknown>; new_value: Record<string, unknown>; reason: string;
    autoriza: string | null; sesion: string | null; cuenta: string; caja: string | null; aviso: string | null;
  }[]>`
    SELECT field, old_value, new_value, reason, authorized_by_employee_id AS autoriza, seller_session_employee_id AS sesion,
           changed_by AS cuenta, register_session_id AS caja, shopify_note_status AS aviso
    FROM sale_corrections WHERE sale_id = ${id} ORDER BY created_at, field`;
  const esperado = async () => (await sql<{ e: number }[]>`SELECT public.register_expected_cash(${caja})::float AS e`)[0].e;
  const resumen = async () => {
    const rows = await asUser(sql, owner, (tx) => tx<{ payment_method: string; total_amount: number }[]>`
      SELECT payment_method, total_amount::float AS total_amount FROM public.get_register_summary(${caja})`);
    return Object.fromEntries(rows.map((r) => [r.payment_method, r.total_amount]));
  };

  beforeAll(async () => {
    db = await createTestDb();
    sql = db.sql;
    owner = await createUser(sql, 'owner@ejemplo.test');
    ajeno = await createUser(sql, 'ajeno@ejemplo.test');
    staff = await createUser(sql, 'staff@ejemplo.test');
    const [b] = await asUser(sql, owner, (tx) => tx<{ id: string }[]>`SELECT public.create_business('Tienda', null) AS id`);
    negocio = b.id;
    await sql`INSERT INTO business_members (business_id, user_id, role, is_active) VALUES (${negocio}, ${staff}, 'staff', true)`;
    const [o] = await asUser(sql, ajeno, (tx) => tx<{ id: string }[]>`SELECT public.create_business('Otra', null) AS id`);
    otro = o.id;
    await sql`
      INSERT INTO shopify_connections (business_id, shop_domain, pos_orders_enabled, pos_orders_since)
      VALUES (${negocio}, 'prueba.myshopify.com', true, now() - interval '1 day')`;
    const [p] = await sql<{ id: string }[]>`
      INSERT INTO products (business_id, name, price, stock_quantity, track_inventory) VALUES (${negocio}, 'Bota', 100, 0, true) RETURNING id`;
    producto = p.id;
    const [v] = await sql<{ id: string }[]>`
      INSERT INTO product_variants (business_id, product_id, name, price, stock_quantity) VALUES (${negocio}, ${producto}, '38', 100, 500) RETURNING id`;
    variante = v.id;
    const [c1] = await sql<{ id: string }[]>`INSERT INTO clients (business_id, name) VALUES (${negocio}, 'Lucía') RETURNING id`;
    cliente = c1.id;
    const [c2] = await sql<{ id: string }[]>`INSERT INTO clients (business_id, name) VALUES (${negocio}, 'Marta') RETURNING id`;
    otroCliente = c2.id;
    const [c3] = await sql<{ id: string }[]>`INSERT INTO clients (business_id, name) VALUES (${otro}, 'Ajena') RETURNING id`;
    clienteAjeno = c3.id;
    const [e] = await asUser(sql, ajeno, (tx) => tx<{ id: string }[]>`SELECT public.upsert_pos_employee(${otro}, null, 'Pepe') AS id`);
    empleadoAjeno = e.id;
    const [c] = await asUser(sql, owner, (tx) => tx<{ id: string }[]>`SELECT public.open_register_session(${negocio}, 50) AS id`);
    caja = c.id;
  });

  afterAll(async () => {
    await db?.drop();
  });

  it('efectivo → tarjeta con la caja abierta: el esperado baja, el resumen cuadra y queda registrado', async () => {
    const id = await vender(100, { entregado: 100 });
    const antes = await esperado();
    expect(await corregir({ venta: id, cambios: pago([{ method: 'card', amount: 100 }]) })).toBe(1);

    expect(await esperado()).toBe(r2(antes - 100));
    expect(await pagos(id)).toEqual([{ method: 'card', amount: 100, entregado: null, cambio: null }]);
    expect(await venta(id)).toMatchObject({ metodo: 'card', entregado: null, cambio: null });
    const [c] = await correcciones(id);
    expect(c).toMatchObject({
      field: 'payment',
      reason: 'Se marcó mal la forma de pago',
      cuenta: owner,
      caja,
      aviso: 'pending',
      old_value: { method: 'cash', parts: [{ method: 'cash', amount: 100 }], cash_received: 100, change_given: 0 },
      new_value: { method: 'card', parts: [{ method: 'card', amount: 100 }], cash_received: null, change_given: null },
    });
    expect((await resumen()).card).toBeGreaterThanOrEqual(100);
  });

  it('mixto 70/50 → tarjeta 100 + efectivo 20 con entregado, y mixto → solo tarjeta', async () => {
    const id = await vender(120, { metodo: 'mixed', pagos: [{ method: 'card', amount: 70 }, { method: 'cash', amount: 50 }] });
    const antes = await esperado();
    await corregir({ venta: id, cambios: pago([{ method: 'card', amount: 100 }, { method: 'cash', amount: 20 }], 50) });
    expect(await pagos(id)).toEqual([
      { method: 'card', amount: 100, entregado: null, cambio: null },
      { method: 'cash', amount: 20, entregado: 50, cambio: 30 },
    ]);
    expect(await venta(id)).toMatchObject({ metodo: 'mixed', entregado: 50, cambio: 30 });
    expect(await esperado()).toBe(r2(antes - 30));

    await corregir({ venta: id, cambios: pago([{ method: 'card', amount: 120 }]) });
    expect(await pagos(id)).toEqual([{ method: 'card', amount: 120, entregado: null, cambio: null }]);
    expect(await esperado()).toBe(r2(antes - 50));
    expect((await correcciones(id)).map((c) => c.field)).toEqual(['payment', 'payment']);
  });

  it('sin cambios reales no escribe nada', async () => {
    const id = await vender(30, { metodo: 'card' });
    expect(await corregir({ venta: id, cambios: pago([{ method: 'card', amount: 30 }]) })).toBe(0);
    expect(await corregir({ venta: id, cambios: { notes: { text: '  ' } } })).toBe(0);
    expect(await correcciones(id)).toEqual([]);
  });

  it('pide un motivo', async () => {
    const id = await vender(30);
    await expect(corregir({ venta: id, cambios: pago([{ method: 'card', amount: 30 }]), motivo: ' x ' }))
      .rejects.toMatchObject({ ...NO_VALIDO, message: expect.stringContaining('motivo') });
  });

  it('el importe no se corrige: las partes tienen que sumar el total', async () => {
    const id = await vender(40);
    await expect(corregir({ venta: id, cambios: pago([{ method: 'card', amount: 35 }]) }))
      .rejects.toMatchObject({ ...NO_VALIDO, message: expect.stringContaining('el importe no se corrige aquí') });
    await expect(corregir({ venta: id, cambios: pago([{ method: 'card', amount: 20 }, { method: 'card', amount: 20 }]) }))
      .rejects.toMatchObject({ ...NO_VALIDO, message: expect.stringContaining('solo puede salir una vez') });
    for (const metodo of ['store_credit', 'gift_card', 'transfer', 'bizum', 'exchange']) {
      await expect(corregir({ venta: id, cambios: pago([{ method: metodo, amount: 40 }]) }))
        .rejects.toMatchObject({ ...NO_VALIDO, message: expect.stringContaining('efectivo, tarjeta o mixto') });
    }
    await expect(corregir({ venta: id, cambios: pago([{ method: 'cash', amount: 40 }], 30) }))
      .rejects.toMatchObject({ ...NO_VALIDO, message: expect.stringContaining('entregado es menor') });
    expect(await correcciones(id)).toEqual([]);
  });

  it('no se corrige la forma de pago con devolución, factura, vale, cambio de talla o mientras se envía a Shopify', async () => {
    const tarjeta = pago([{ method: 'card', amount: 50 }]);

    const devuelta = await vender(50);
    const [linea] = await sql<{ id: string }[]>`SELECT id FROM sale_items WHERE sale_id = ${devuelta}`;
    await asUser(sql, owner, (tx) => tx`
      SELECT * FROM public.create_sale_return(${negocio}, ${devuelta}, ${sql.json([{ sale_item_id: linea.id, quantity: 1 }])}::jsonb, 'x', 'cash', true)`);
    await expect(corregir({ venta: devuelta, cambios: tarjeta }))
      .rejects.toMatchObject({ ...NO_VALIDO, message: expect.stringContaining('tiene devoluciones') });

    const facturada = await vender(50);
    await sql`
      INSERT INTO invoices (business_id, invoice_number, issue_date, invoice_kind, source_sale_id)
      VALUES (${negocio}, 'F-000001', current_date, 'canje_ticket', ${facturada})`;
    await expect(corregir({ venta: facturada, cambios: tarjeta }))
      .rejects.toMatchObject({ ...NO_VALIDO, message: expect.stringContaining('corrige la factura') });
    // El cliente de un ticket facturado también se corrige en la factura; el vendedor y las notas, no.
    await expect(corregir({ venta: facturada, cambios: { client: { client_id: cliente } }, motivo: 'Cliente equivocado' }))
      .rejects.toMatchObject({ ...NO_VALIDO, message: expect.stringContaining('en la factura') });
    expect(await corregir({ venta: facturada, cambios: { notes: { text: 'Pidió factura' } }, motivo: 'Nota' })).toBe(1);

    const conVale = await vender(50);
    await sql`UPDATE sales SET voucher_amount = 10 WHERE id = ${conVale}`;
    await expect(corregir({ venta: conVale, cambios: tarjeta }))
      .rejects.toMatchObject({ ...NO_VALIDO, message: expect.stringContaining('vale o tarjeta regalo') });

    const regalo = await vender(50);
    await sql`UPDATE sales SET payment_method = 'gift_card' WHERE id = ${regalo}`;
    await expect(corregir({ venta: regalo, cambios: tarjeta }))
      .rejects.toMatchObject({ ...NO_VALIDO, message: expect.stringContaining('vale o tarjeta regalo') });

    const cambio = await vender(50);
    await sql`UPDATE sales SET payment_method = 'exchange' WHERE id = ${cambio}`;
    await expect(corregir({ venta: cambio, cambios: tarjeta }))
      .rejects.toMatchObject({ ...NO_VALIDO, message: expect.stringContaining('cambio de talla') });

    const enviando = await vender(50);
    await sql`UPDATE sales SET shopify_order_status = 'sending', shopify_order_claimed_at = now() WHERE id = ${enviando}`;
    await expect(corregir({ venta: enviando, cambios: tarjeta }))
      .rejects.toMatchObject({ code: '55P03', message: expect.stringContaining('Se está enviando a Shopify') });
  });

  it('vendedor, cliente y notas: cada uno su fila; el vendedor también en sale_seller_changes', async () => {
    const [e] = await asUser(sql, owner, (tx) => tx<{ id: string }[]>`SELECT public.upsert_pos_employee(${negocio}, null, 'Lola') AS id`);
    const id = await vender(60);
    // Poner el cliente cuando no hay ninguno no corrige nada, pero queda registrado.
    expect(await corregir({ venta: id, cambios: { client: { client_id: cliente } }, motivo: 'Faltaba el cliente' })).toBe(1);
    expect(await corregir({
      venta: id,
      cambios: { seller: { employee_id: e.id }, client: { client_id: otroCliente }, notes: { text: 'Talla pedida por teléfono' } },
      motivo: 'Datos equivocados',
    })).toBe(3);
    expect(await venta(id)).toMatchObject({ vendedor: e.id, cliente: otroCliente, notas: 'Talla pedida por teléfono' });
    const filas = await correcciones(id);
    expect(filas.map((f) => f.field).sort()).toEqual(['client', 'client', 'notes', 'seller']);
    expect(filas.find((f) => f.field === 'seller')).toMatchObject({ new_value: { employee_id: e.id, name: 'Lola' }, aviso: null });
    expect(filas.filter((f) => f.field === 'client').map((f) => f.new_value.name)).toEqual(['Lucía', 'Marta']);
    const [cambio] = await sql<{ a: string; motivo: string }[]>`
      SELECT to_employee_id AS a, reason AS motivo FROM sale_seller_changes WHERE sale_id = ${id}`;
    expect(cambio).toEqual({ a: e.id, motivo: 'Datos equivocados' });
  });

  it('ids de otro negocio: rechazados', async () => {
    const id = await vender(20);
    await expect(corregir({ venta: id, cambios: { seller: { employee_id: empleadoAjeno } }, motivo: 'Vendedor' }))
      .rejects.toMatchObject(PERMISO_DENEGADO);
    await expect(corregir({ venta: id, cambios: { client: { client_id: clienteAjeno } }, motivo: 'Cliente' }))
      .rejects.toMatchObject(PERMISO_DENEGADO);
    const [ventaAjena] = await sql<{ id: string }[]>`
      INSERT INTO sales (business_id, sale_number, total, subtotal, tax, payment_method) VALUES (${otro}, 'VTA-9', 10, 8.26, 1.74, 'cash') RETURNING id`;
    await expect(corregir({ venta: ventaAjena.id, cambios: pago([{ method: 'card', amount: 10 }]) }))
      .rejects.toMatchObject(PERMISO_DENEGADO);
  });

  it('sin dependientes con PIN, solo una cuenta admin corrige; un miembro staff no', async () => {
    const id = await vender(20);
    await expect(corregir({ venta: id, cambios: pago([{ method: 'card', amount: 20 }]), usuario: staff }))
      .rejects.toMatchObject({ ...PERMISO_DENEGADO, message: expect.stringContaining('Solo un administrador') });
  });

  it('el registro solo lo escribe la RPC; lo ven los miembros y no otros negocios', async () => {
    const id = await vender(15);
    await corregir({ venta: id, cambios: pago([{ method: 'card', amount: 15 }]) });
    await expect(asUser(sql, owner, (tx) => tx`UPDATE sale_corrections SET reason = 'otra' WHERE sale_id = ${id}`)).rejects.toMatchObject(PERMISO_DENEGADO);
    await expect(asUser(sql, owner, (tx) => tx`DELETE FROM sale_corrections WHERE sale_id = ${id}`)).rejects.toMatchObject(PERMISO_DENEGADO);
    await expect(asUser(sql, owner, (tx) => tx`
      INSERT INTO sale_corrections (business_id, sale_id, field, reason, changed_by) VALUES (${negocio}, ${id}, 'notes', 'xxx', ${owner})`))
      .rejects.toMatchObject(PERMISO_DENEGADO);
    const vistas = await asUser(sql, staff, (tx) => tx<{ id: string }[]>`SELECT id FROM sale_corrections WHERE sale_id = ${id}`);
    expect(vistas).toHaveLength(1);
    expect(await asUser(sql, ajeno, (tx) => tx`SELECT id FROM sale_corrections WHERE sale_id = ${id}`)).toHaveLength(0);
    await expect(asAnon(sql, (tx) => tx`SELECT id FROM sale_corrections`)).rejects.toMatchObject(PERMISO_DENEGADO);
    await expect(asUser(sql, ajeno, (tx) => tx`SELECT * FROM public.get_sale_corrections(${negocio})`)).rejects.toMatchObject(PERMISO_DENEGADO);
    await expect(asUser(sql, ajeno, (tx) => tx`
      SELECT public.correct_sale(${negocio}, ${id}, ${sql.json(pago([{ method: 'cash', amount: 15 }]) as never)}::jsonb, 'motivo', null, null)`))
      .rejects.toMatchObject(PERMISO_DENEGADO);
    await expect(asAnon(sql, (tx) => tx`SELECT * FROM public.get_sale_corrections(${negocio})`)).rejects.toMatchObject(PERMISO_DENEGADO);

    const porVenta = await asUser(sql, staff, (tx) => tx<{ field: string; sale_number: string; authorized_by: string | null }[]>`
      SELECT field, sale_number, authorized_by FROM public.get_sale_corrections(${negocio}, ${id})`);
    expect(porVenta).toEqual([expect.objectContaining({ field: 'payment', sale_number: expect.stringMatching(/^VTA-/) })]);
    const porCaja = await asUser(sql, staff, (tx) => tx`SELECT id FROM public.get_sale_corrections(${negocio}, null, ${caja})`);
    expect(porCaja.length).toBeGreaterThan(1);
  });

  describe('aviso a Shopify', () => {
    it('solo se reclama con el pedido creado; la tarea programada lo ve; la app no puede reclamar', async () => {
      const id = await vender(45);
      await corregir({ venta: id, cambios: pago([{ method: 'card', amount: 45 }]) });
      await expect(asUser(sql, owner, (tx) => tx`SELECT * FROM public.claim_sale_correction_notes(${negocio}, 20)`))
        .rejects.toMatchObject(PERMISO_DENEGADO);

      const sinPedido = await sql`SELECT * FROM public.claim_sale_correction_notes(${negocio}, 50)`;
      expect(sinPedido.map((r) => r.sale_id)).not.toContain(id);

      await sql`UPDATE sales SET shopify_order_gid = 'gid://shopify/Order/1', shopify_order_status = 'done' WHERE id = ${id}`;
      const [{ pending_orders }] = await sql<{ pending_orders: boolean }[]>`SELECT * FROM public.shopify_pending_pos_work()`;
      expect(pending_orders).toBe(true);
      const reclamadas = await sql<{ sale_id: string; order_gid: string; new_value: { method: string } }[]>`
        SELECT * FROM public.claim_sale_correction_notes(${negocio}, 50)`;
      expect(reclamadas.find((r) => r.sale_id === id)).toMatchObject({ order_gid: 'gid://shopify/Order/1', new_value: { method: 'card' } });
      const [c] = await correcciones(id);
      expect(c.aviso).toBe('sending');
      // Reclamada, no se vuelve a coger hasta pasados 10 minutos.
      expect((await sql`SELECT * FROM public.claim_sale_correction_notes(${negocio}, 50)`).map((r) => r.sale_id)).not.toContain(id);
    });

    it('un aviso fallido sale en los problemas de Shopify y se reintenta', async () => {
      const id = await vender(35);
      await corregir({ venta: id, cambios: pago([{ method: 'card', amount: 35 }]) });
      await sql`
        UPDATE sale_corrections SET shopify_note_status = 'failed', shopify_note_attempts = 5, shopify_note_error = 'Shopify caído'
        WHERE sale_id = ${id}`;
      const problemas = await asUser(sql, owner, (tx) => tx<{ kind: string; state: string; error: string }[]>`
        SELECT kind, state, error FROM public.get_shopify_problems(${negocio})`);
      expect(problemas).toContainEqual({ kind: 'correccion', state: 'failed', error: 'Shopify caído' });
      const [r] = await asUser(sql, owner, (tx) => tx<{ sales_count: number }[]>`SELECT * FROM public.retry_shopify_problems(${negocio})`);
      expect(r.sales_count).toBeGreaterThanOrEqual(1);
      const [c] = await correcciones(id);
      expect(c.aviso).toBe('pending');
    });

    it('sin pedidos de tienda en Shopify, la corrección no deja aviso', async () => {
      await sql`UPDATE shopify_connections SET pos_orders_enabled = false WHERE business_id = ${negocio}`;
      try {
        const id = await vender(12);
        await corregir({ venta: id, cambios: pago([{ method: 'card', amount: 12 }]) });
        const [c] = await correcciones(id);
        expect(c.aviso).toBeNull();
      } finally {
        await sql`UPDATE shopify_connections SET pos_orders_enabled = true WHERE business_id = ${negocio}`;
      }
    });
  });

  describe('con dependientes con PIN', () => {
    let tpv: string;
    let ana: string;
    let empOwner: string;
    let sesionAna: string;
    let sesionOwner: string;

    const autorizar = async (employee: string, pin: string) => {
      const [r] = await asUser(sql, tpv, (tx) => tx<{ ok: boolean; error: string | null; authorization_id: string | null }[]>`
        SELECT * FROM public.authorize_action(${negocio}, ${employee}, ${pin}, 'correct_sale', null)`);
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
      const [s] = await asUser(sql, tpv, (tx) => tx<{ session_id: string }[]>`SELECT * FROM public.start_seller_session(${negocio}, ${ana}, '1111')`);
      sesionAna = s.session_id;
      const [so] = await asUser(sql, owner, (tx) => tx<{ session_id: string }[]>`SELECT * FROM public.start_seller_session(${negocio}, ${empOwner}, '9999')`);
      sesionVenta = so.session_id;
      const [st] = await asUser(sql, tpv, (tx) => tx<{ session_id: string }[]>`SELECT * FROM public.start_seller_session(${negocio}, ${empOwner}, '9999')`);
      sesionOwner = st.session_id;
    });

    it('sin «Cerrar caja» hace falta el PIN de un encargado; queda quién autorizó y quién atendía', async () => {
      const id = await vender(80);
      const cambios = pago([{ method: 'card', amount: 80 }]);
      await expect(corregir({ venta: id, cambios, usuario: tpv, sesion: sesionAna }))
        .rejects.toMatchObject({ ...PERMISO_DENEGADO, message: expect.stringContaining('lo autoriza un encargado') });
      const deAna = await autorizar(ana, '1111');
      expect(deAna.ok).toBe(false);
      const auth = await autorizar(empOwner, '9999');
      expect(auth.ok).toBe(true);
      expect(await corregir({ venta: id, cambios, usuario: tpv, sesion: sesionAna, autorizacion: auth.authorization_id })).toBe(1);
      const [c] = await correcciones(id);
      expect(c).toMatchObject({ autoriza: empOwner, sesion: ana, cuenta: tpv });
      // La autorización no se reutiliza.
      const otra = await vender(80);
      await expect(corregir({ venta: otra, cambios, usuario: tpv, sesion: sesionAna, autorizacion: auth.authorization_id }))
        .rejects.toMatchObject({ ...PERMISO_DENEGADO, message: expect.stringContaining('no es válida o ha caducado') });
    });

    it('quien puede cerrar la caja corrige con su sesión, sin otro PIN', async () => {
      const id = await vender(18);
      expect(await corregir({ venta: id, cambios: pago([{ method: 'card', amount: 18 }]), usuario: tpv, sesion: sesionOwner })).toBe(1);
      const [c] = await correcciones(id);
      expect(c).toMatchObject({ autoriza: empOwner, sesion: empOwner });
    });

    it('sin sesión de vendedor, no', async () => {
      const id = await vender(22);
      await expect(corregir({ venta: id, cambios: pago([{ method: 'card', amount: 22 }]), usuario: tpv }))
        .rejects.toMatchObject({ ...PERMISO_DENEGADO, message: expect.stringContaining('Falta la sesión de vendedor') });
    });

    it('sin cambios reales no gasta el PIN', async () => {
      const id = await vender(14, { metodo: 'card' });
      const auth = await autorizar(empOwner, '9999');
      expect(await corregir({ venta: id, cambios: pago([{ method: 'card', amount: 14 }]), usuario: tpv, sesion: sesionAna, autorizacion: auth.authorization_id })).toBe(0);
      expect(await corregir({ venta: id, cambios: { notes: { text: 'Nota' } }, motivo: 'Nota interna', usuario: tpv, sesion: sesionAna, autorizacion: auth.authorization_id })).toBe(1);
    });

    it('con la caja cerrada ya no se corrige la forma de pago (el vendedor sí)', async () => {
      const id = await vender(16);
      await sql`UPDATE cash_register_sessions SET status = 'closed', closed_at = now() WHERE id = ${caja}`;
      await expect(corregir({ venta: id, cambios: pago([{ method: 'card', amount: 16 }]), usuario: tpv, sesion: sesionOwner }))
        .rejects.toMatchObject({ ...NO_VALIDO, message: expect.stringContaining('ya está cerrada') });
      expect(await corregir({ venta: id, cambios: { seller: { employee_id: ana } }, motivo: 'La atendió Ana', usuario: tpv, sesion: sesionOwner })).toBe(1);
    });
  });

  it('la migración se puede aplicar dos veces', async () => {
    const file = readFileSync(resolve(__dirname, '../../../drizzle/migrations/0071_corregir_ticket.sql'), 'utf8');
    await sql.unsafe(file);
    await sql.unsafe(file);
  });
});
