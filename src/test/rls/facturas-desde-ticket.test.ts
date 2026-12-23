// @vitest-environment node
// Facturas, Parte 1 (0068): datos fiscales, factura emitida que no cambia, permiso «Facturar
// tickets» y factura desde un ticket del TPV (canje de la factura simplificada).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { asAnon, asUser, createTestDb, createUser, openRegister, RLS_DB_URL, type Sql, type TestDb } from './harness';

const PERMISO_DENEGADO = { code: '42501' };
const NO_VALIDO = { code: '22023' };

/** Lo que devuelve get_invoice_document, con lo que miran estos casos. */
type Documento = Record<string, unknown> & { items: unknown[]; source_sale: { id: string }; recipient: { city: string } };

const CLIENTE = {
  client_type: 'particular',
  name: 'Lucía Pérez',
  tax_id: '12345678-z',
  address: 'C/ Mayor 1',
  postal_code: '46001',
  city: 'Valencia',
  province: 'Valencia',
};

describe.skipIf(!RLS_DB_URL)('RLS · facturas desde un ticket', () => {
  let db: TestDb;
  let sql: Sql;
  let owner: string;
  let admin: string;
  let tpv: string; // cuenta compartida del TPV (rol personal)
  let ajeno: string;
  let negocio: string;
  let producto: string;
  let ana: string; // dependienta con PIN
  let sesionAna: string;

  const vender = async (cantidad = 2, precio = 50) => {
    const total = cantidad * precio;
    const base = Math.round((total / 1.21) * 100) / 100;
    const items = [
      { product_id: producto, variant_id: null, product_name: 'Botín', quantity: cantidad, unit_price: precio, total },
    ];
    await sql`UPDATE products SET price = ${precio} WHERE id = ${producto}`;
    const [r] = await asUser(sql, owner, (tx) => tx<{ sale_id: string }[]>`
      SELECT * FROM public.create_sale_with_items(
        _business_id => ${negocio}, _items => ${sql.json(items as never)}::jsonb, _payment_method => 'card',
        _subtotal => ${base}, _tax => ${Math.round((total - base) * 100) / 100}, _total => ${total})`);
    return r.sale_id;
  };

  const facturarTicket = (
    user: string,
    venta: string,
    opts: { cliente?: Record<string, unknown> | null; clienteId?: string | null; sesion?: string | null } = {},
  ) =>
    asUser(sql, user, (tx) => tx<{ invoice_id: string; invoice_number: string }[]>`
      SELECT * FROM public.create_invoice_from_sale(
        _business_id => ${negocio}, _sale_id => ${venta}, _client_id => ${opts.clienteId ?? null},
        _client => ${opts.cliente === undefined ? sql.json(CLIENTE) : opts.cliente === null ? null : sql.json(opts.cliente as never)}::jsonb,
        _notes => NULL, _seller_session_id => ${opts.sesion ?? null})`).then((r) => r[0]);

  const devolver = async (venta: string, cantidad: number) => {
    const [item] = await sql`SELECT id FROM sale_items WHERE sale_id = ${venta}`;
    return asUser(sql, owner, (tx) => tx`
      SELECT * FROM public.create_sale_return(_business_id => ${negocio}, _sale_id => ${venta},
        _items => ${sql.json([{ sale_item_id: item.id, quantity: cantidad }])}::jsonb,
        _reason => 'Talla', _refund_method => 'card', _restock => true)`);
  };

  const documento = (user: string, factura: string, sesion: string | null = null) =>
    asUser(sql, user, (tx) => tx<{ d: Documento }[]>`
      SELECT public.get_invoice_document(${negocio}, ${factura}, ${sesion}) AS d`).then((r) => r[0].d);

  beforeAll(async () => {
    db = await createTestDb();
    sql = db.sql;
    owner = await createUser(sql, 'owner@ejemplo.test');
    admin = await createUser(sql, 'admin@ejemplo.test');
    tpv = await createUser(sql, 'tienda@ejemplo.test');
    ajeno = await createUser(sql, 'ajeno@ejemplo.test');
    const [b] = await asUser(sql, owner, (tx) => tx<{ id: string }[]>`SELECT public.create_business('Zapatería', null) AS id`);
    negocio = b.id;
    await sql`
      INSERT INTO business_members (business_id, user_id, role, is_active)
      VALUES (${negocio}, ${admin}, 'admin', true), (${negocio}, ${tpv}, 'staff', true)`;
    const [p] = await sql<{ id: string }[]>`
      INSERT INTO products (business_id, name, price, stock_quantity, track_inventory)
      VALUES (${negocio}, 'Botín', 50, 100, true) RETURNING id`;
    producto = p.id;
    const [a] = await asUser(sql, owner, (tx) => tx<{ id: string }[]>`SELECT public.upsert_pos_employee(${negocio}, null, 'Ana') AS id`);
    ana = a.id;
    await openRegister(sql, negocio);
  }, 120_000);

  afterAll(async () => {
    await db?.drop();
  });

  it('NIF, NIE y CIF: se normalizan y se comprueba el control', async () => {
    const [r] = await sql`
      SELECT public.normalize_tax_id(' es-b12.345.674 ') AS n,
             public.is_valid_es_tax_id('12345678Z') AS dni, public.is_valid_es_tax_id('12345678A') AS dni_mal,
             public.is_valid_es_tax_id('X1234567L') AS nie, public.is_valid_es_tax_id('B12345674') AS cif,
             public.is_valid_es_tax_id('A58818501') AS cif2, public.is_valid_es_tax_id('B12345675') AS cif_mal,
             public.is_valid_es_tax_id('') AS vacio`;
    expect(r).toEqual({ n: 'B12345674', dni: true, dni_mal: false, nie: true, cif: true, cif2: true, cif_mal: false, vacio: false });
  });

  it('sin los datos fiscales del negocio no se factura, y no se toca el cliente', async () => {
    const venta = await vender();
    await expect(facturarTicket(owner, venta)).rejects.toMatchObject({ ...NO_VALIDO, message: expect.stringContaining('Mi negocio') });
    const [n] = await sql`SELECT count(*)::int AS n FROM clients WHERE business_id = ${negocio}`;
    expect(n.n).toBe(0);

    // El administrador completa el bloque fiscal en «Mi negocio».
    await asUser(sql, admin, (tx) => tx`
      UPDATE businesses SET legal_name = 'Zapatos del Turia SL', tax_id = 'B12345674', fiscal_address = 'C/ Colón 10',
        fiscal_postal_code = '46004', fiscal_city = 'Valencia', fiscal_province = 'Valencia'
      WHERE id = ${negocio}`);
  });

  it('factura de un ticket: las líneas menos lo devuelto, pagada, sin cobro ni stock, y una sola vez', async () => {
    const venta = await vender(3, 50);
    await devolver(venta, 1);
    const [stockAntes] = await sql`SELECT stock_quantity FROM products WHERE id = ${producto}`;

    const f = await facturarTicket(owner, venta);
    expect(f.invoice_number).toBe('FAC-000001');

    const [inv] = await sql`
      SELECT status::text, total::float, subtotal::float, tax::float, invoice_kind, aeat_type, tax_rate::float,
             issue_date IS NOT NULL AS fecha, paid_at IS NOT NULL AS pagada, payment_note,
             issuer_snapshot->>'tax_id' AS emisor, recipient_snapshot->>'tax_id' AS destinatario,
             recipient_snapshot->>'name' AS nombre, client_id
      FROM invoices WHERE id = ${f.invoice_id}`;
    expect(inv).toMatchObject({
      status: 'paid', total: 100, subtotal: 82.64, tax: 17.36, invoice_kind: 'canje_ticket', aeat_type: 'F3',
      tax_rate: 21, fecha: true, pagada: true, emisor: 'B12345674', destinatario: '12345678Z', nombre: 'Lucía Pérez',
    });
    const [venta0] = await sql`SELECT sale_number, client_id FROM sales WHERE id = ${venta}`;
    expect(inv.payment_note).toMatch(/^Pagada en tienda el \d{2}\/\d{2}\/\d{4} \(tarjeta\)\.$/);
    const doc = await documento(owner, f.invoice_id);
    expect(doc.source_sale).toMatchObject({ id: venta, sale_number: venta0.sale_number });
    // El cliente nuevo queda en la ficha con sus datos fiscales y en la venta.
    expect(venta0.client_id).toBe(inv.client_id);
    const [cli] = await sql`SELECT tax_id, postal_code, client_type FROM clients WHERE id = ${inv.client_id}`;
    expect(cli).toEqual({ tax_id: '12345678Z', postal_code: '46001', client_type: 'particular' });

    const lineas = await sql`SELECT quantity::float, unit_price::float, total::float, sale_item_id IS NOT NULL AS enlazada FROM invoice_items WHERE invoice_id = ${f.invoice_id}`;
    expect(lineas).toEqual([{ quantity: 2, unit_price: 50, total: 100, enlazada: true }]);

    const [cobros] = await sql`SELECT count(*)::int AS n FROM payments WHERE invoice_id = ${f.invoice_id}`;
    expect(cobros.n).toBe(0);
    const [stockDespues] = await sql`SELECT stock_quantity FROM products WHERE id = ${producto}`;
    expect(stockDespues.stock_quantity).toBe(stockAntes.stock_quantity);

    // Una sola factura por venta.
    await expect(facturarTicket(owner, venta)).rejects.toMatchObject({ ...NO_VALIDO, message: expect.stringContaining('FAC-000001') });
    // No admite cobros: ya está pagada.
    await expect(asUser(sql, owner, (tx) => tx`
      SELECT public.create_payment_and_recalc_invoice(${negocio}, ${f.invoice_id}, 10)`)).rejects.toMatchObject(NO_VALIDO);
    // No se anula: se rectifica.
    await expect(asUser(sql, owner, (tx) => tx`
      SELECT public.set_invoice_status(${negocio}, ${f.invoice_id}, 'cancelled')`)).rejects.toMatchObject(NO_VALIDO);

    // El historial ve el número (cualquier miembro).
    const enHistorial = await asUser(sql, tpv, (tx) => tx`SELECT * FROM public.get_sale_invoices(${negocio}, ${[venta]}::uuid[])`);
    expect(enHistorial).toEqual([{ sale_id: venta, invoice_id: f.invoice_id, invoice_number: 'FAC-000001' }]);
  });

  it('una venta facturada no se puede devolver; una devuelta entera no se factura', async () => {
    const facturada = await vender(1, 80);
    await facturarTicket(owner, facturada);
    await expect(devolver(facturada, 1)).rejects.toMatchObject({ ...NO_VALIDO, message: expect.stringContaining('rectificativa') });
    const [n] = await sql`SELECT count(*)::int AS n FROM sale_returns WHERE sale_id = ${facturada}`;
    expect(n.n).toBe(0);

    const devuelta = await vender(1, 80);
    await devolver(devuelta, 1);
    await expect(facturarTicket(owner, devuelta)).rejects.toMatchObject({ ...NO_VALIDO, message: expect.stringContaining('devuelto') });
  });

  it('datos del cliente: NIF válido, domicilio completo y, si ya existe ese NIF, la misma ficha', async () => {
    const venta = await vender(1, 30);
    await expect(facturarTicket(owner, venta, { cliente: { ...CLIENTE, tax_id: '12345678A' } })).rejects.toMatchObject(NO_VALIDO);
    await expect(facturarTicket(owner, venta, { cliente: { ...CLIENTE, postal_code: '460' } })).rejects.toMatchObject(NO_VALIDO);
    await expect(facturarTicket(owner, venta, { cliente: { ...CLIENTE, address: '' } })).rejects.toMatchObject(NO_VALIDO);
    // Sin datos y sin cliente en la venta, tampoco.
    await expect(facturarTicket(owner, venta, { cliente: null })).rejects.toMatchObject(NO_VALIDO);

    const f = await facturarTicket(owner, venta, { cliente: { ...CLIENTE, city: 'València' } });
    const [n] = await sql`SELECT count(*)::int AS n FROM clients WHERE business_id = ${negocio} AND tax_id = '12345678Z'`;
    expect(n.n).toBe(1);
    const [c] = await sql`SELECT recipient_snapshot->>'city' AS ciudad FROM invoices WHERE id = ${f.invoice_id}`;
    expect(c.ciudad).toBe('València');

    // Una empresa: razón social en la factura.
    const otra = await vender(1, 30);
    const e = await facturarTicket(owner, otra, {
      cliente: { client_type: 'empresa', name: 'Calzados Sur', legal_name: 'Calzados del Sur SA', tax_id: 'A58818501',
        address: 'Av. Puerto 3', postal_code: '46021', city: 'Valencia' },
    });
    const [emp] = await sql`SELECT recipient_snapshot->>'name' AS nombre FROM invoices WHERE id = ${e.invoice_id}`;
    expect(emp.nombre).toBe('Calzados del Sur SA');
  });

  it('personal: solo con el permiso «Facturar tickets», y sin ver la lista de facturas', async () => {
    const venta = await vender(1, 60);
    await expect(facturarTicket(tpv, venta)).rejects.toMatchObject(PERMISO_DENEGADO);

    // Ana tiene PIN: el TPV factura con su sesión.
    await asUser(sql, owner, (tx) => tx`SELECT public.set_employee_pin(${negocio}, ${ana}, '2222')`);
    const [s] = await asUser(sql, tpv, (tx) => tx<{ session_id: string }[]>`
      SELECT * FROM public.start_seller_session(${negocio}, ${ana}, '2222')`);
    sesionAna = s.session_id;
    await expect(facturarTicket(tpv, venta, { sesion: sesionAna })).rejects.toMatchObject(PERMISO_DENEGADO);

    // Solo el propietario concede el permiso.
    await expect(asUser(sql, admin, (tx) => tx`SELECT public.set_invoice_ticket_access(${negocio}, ${ana}, true)`))
      .rejects.toMatchObject(PERMISO_DENEGADO);
    await asUser(sql, owner, (tx) => tx`SELECT public.set_invoice_ticket_access(${negocio}, ${ana}, true)`);
    expect(await asUser(sql, tpv, (tx) => tx`SELECT * FROM public.get_invoice_ticket_access(${negocio})`)).toEqual([{ employee_id: ana }]);

    const f = await facturarTicket(tpv, venta, { sesion: sesionAna });
    const doc = await documento(tpv, f.invoice_id, sesionAna);
    expect(doc).toMatchObject({ invoice_number: f.invoice_number, total: 60, invoice_kind: 'canje_ticket' });
    expect(doc.items).toHaveLength(1);
    expect(doc.source_sale.id).toBe(venta);
    // Sin sesión, la cuenta del TPV no tiene el permiso.
    await expect(documento(tpv, f.invoice_id)).rejects.toMatchObject(PERMISO_DENEGADO);
    // La lista y las tablas, no.
    expect(await asUser(sql, tpv, (tx) => tx`SELECT id FROM invoices`)).toHaveLength(0);
    expect(await asUser(sql, tpv, (tx) => tx`SELECT id FROM invoice_items`)).toHaveLength(0);
    await expect(asUser(sql, tpv, (tx) => tx`SELECT * FROM invoice_ticket_access`)).rejects.toMatchObject(PERMISO_DENEGADO);

    // Una factura que no es de ticket, no la ve.
    const [cli] = await sql<{ id: string }[]>`SELECT id FROM clients WHERE business_id = ${negocio} AND tax_id = '12345678Z'`;
    const [ord] = await asUser(sql, admin, (tx) => tx<{ invoice_id: string }[]>`
      SELECT * FROM public.create_invoice_with_items(${negocio}, ${cli.id},
        ${sql.json([{ description: 'Arreglo', quantity: 1, unit_price: 20 }])}::jsonb)`);
    await expect(documento(tpv, ord.invoice_id, sesionAna)).rejects.toMatchObject(PERMISO_DENEGADO);

    // Al dar de baja a Ana, pierde el permiso.
    await sql`UPDATE hr_employees SET is_active = false WHERE id = ${ana}`;
    expect(await asUser(sql, owner, (tx) => tx`SELECT * FROM public.get_invoice_ticket_access(${negocio})`)).toEqual([]);
    await sql`UPDATE hr_employees SET is_active = true WHERE id = ${ana}`;
    expect(await asUser(sql, owner, (tx) => tx`SELECT * FROM public.get_invoice_ticket_access(${negocio})`)).toEqual([]);

    // De fuera del negocio, nada.
    await expect(asUser(sql, ajeno, (tx) => tx`SELECT * FROM public.get_sale_invoices(${negocio}, ${[venta]}::uuid[])`))
      .rejects.toMatchObject(PERMISO_DENEGADO);
    await expect(facturarTicket(ajeno, venta)).rejects.toMatchObject(PERMISO_DENEGADO);
  });

  it('borrador sin número; al emitir recibe número y datos congelados; solo se anulan borradores', async () => {
    const [cli] = await sql<{ id: string }[]>`SELECT id FROM clients WHERE business_id = ${negocio} AND tax_id = '12345678Z'`;
    const crear = (clienteId: string | null) =>
      asUser(sql, admin, (tx) => tx<{ invoice_id: string; invoice_number: string | null }[]>`
        SELECT * FROM public.create_invoice_with_items(${negocio}, ${clienteId},
          ${sql.json([{ description: 'Plantillas', quantity: 2, unit_price: 15 }])}::jsonb)`).then((r) => r[0]);
    const estado = (factura: string, s: string) =>
      asUser(sql, admin, (tx) => tx<{ s: string }[]>`SELECT public.set_invoice_status(${negocio}, ${factura}, ${s}::invoice_status) AS s`)
        .then((r) => r[0].s);

    const b = await crear(cli.id);
    expect(b.invoice_number).toBeNull();
    const [antes] = await sql`SELECT next_invoice_number FROM business_settings WHERE business_id = ${negocio}`;

    // Un borrador sin cliente no se emite.
    const sinCliente = await crear(null);
    await expect(estado(sinCliente.invoice_id, 'sent')).rejects.toMatchObject(NO_VALIDO);
    expect(await estado(sinCliente.invoice_id, 'cancelled')).toBe('cancelled');

    expect(await estado(b.invoice_id, 'sent')).toBe('sent');
    const [f] = await sql`
      SELECT invoice_number, aeat_type, issue_date IS NOT NULL AS fecha, recipient_snapshot->>'tax_id' AS nif
      FROM invoices WHERE id = ${b.invoice_id}`;
    expect(f).toEqual({ invoice_number: `FAC-${String(antes.next_invoice_number).padStart(6, '0')}`, aeat_type: 'F1', fecha: true, nif: '12345678Z' });
    // La anulada no gastó número.
    const [despues] = await sql`SELECT next_invoice_number FROM business_settings WHERE business_id = ${negocio}`;
    expect(despues.next_invoice_number).toBe(antes.next_invoice_number + 1);

    await expect(estado(b.invoice_id, 'cancelled')).rejects.toMatchObject(NO_VALIDO);

    // Cambiar la ficha del cliente no cambia la factura emitida.
    await sql`UPDATE clients SET city = 'Alicante' WHERE id = ${cli.id}`;
    const doc = await documento(admin, b.invoice_id);
    expect(doc.recipient.city).not.toBe('Alicante');
  });

  it('lo emitido no cambia ni se borra, ni desde el servidor; las líneas quedan auditadas', async () => {
    const venta = await vender(1, 40);
    const f = await facturarTicket(owner, venta);
    // Como superusuario (sin RLS), los triggers siguen mandando.
    await expect(sql`UPDATE invoices SET total = 1 WHERE id = ${f.invoice_id}`).rejects.toMatchObject(PERMISO_DENEGADO);
    await expect(sql`UPDATE invoices SET invoice_number = 'FAC-999999' WHERE id = ${f.invoice_id}`).rejects.toMatchObject(PERMISO_DENEGADO);
    await expect(sql`UPDATE invoices SET recipient_snapshot = '{}'::jsonb WHERE id = ${f.invoice_id}`).rejects.toMatchObject(PERMISO_DENEGADO);
    await expect(sql`UPDATE invoices SET status = 'draft' WHERE id = ${f.invoice_id}`).rejects.toMatchObject(PERMISO_DENEGADO);
    await expect(sql`DELETE FROM invoices WHERE id = ${f.invoice_id}`).rejects.toMatchObject(PERMISO_DENEGADO);
    await expect(sql`UPDATE invoice_items SET total = 1 WHERE invoice_id = ${f.invoice_id}`).rejects.toMatchObject(PERMISO_DENEGADO);
    await expect(sql`DELETE FROM invoice_items WHERE invoice_id = ${f.invoice_id}`).rejects.toMatchObject(PERMISO_DENEGADO);
    await expect(sql`
      INSERT INTO invoice_items (invoice_id, description, quantity, unit_price, total) VALUES (${f.invoice_id}, 'x', 1, 1, 1)`)
      .rejects.toMatchObject(PERMISO_DENEGADO);
    // Que se quede sin el enlace al producto (si se borra), sí.
    await sql`UPDATE invoice_items SET product_id = NULL WHERE invoice_id = ${f.invoice_id}`;

    const [log] = await sql`
      SELECT count(*)::int AS n FROM audit_logs WHERE table_name = 'invoice_items' AND business_id = ${negocio}`;
    expect(log.n).toBeGreaterThan(0);

    // Un cliente con facturas no se borra: se desactiva.
    const [inv] = await sql`SELECT client_id FROM invoices WHERE id = ${f.invoice_id}`;
    await expect(asUser(sql, owner, (tx) => tx`DELETE FROM clients WHERE id = ${inv.client_id}`)).rejects.toMatchObject({ code: '23503' });
  });

  it('permisos de las funciones: nada para anon', async () => {
    const venta = await vender(1, 10);
    await expect(asAnon(sql, (tx) => tx`
      SELECT * FROM public.create_invoice_from_sale(${negocio}, ${venta})`)).rejects.toMatchObject(PERMISO_DENEGADO);
    const [r] = await sql`
      SELECT has_function_privilege('anon', 'public.get_invoice_document(uuid, uuid, uuid)', 'EXECUTE') AS doc,
             has_function_privilege('authenticated', 'public.invoice_ticket_actor(uuid, uuid)', 'EXECUTE') AS actor,
             has_function_privilege('authenticated', 'public.next_invoice_number_text(uuid)', 'EXECUTE') AS numero,
             has_table_privilege('authenticated', 'public.invoice_ticket_access', 'SELECT') AS tabla`;
    expect(r).toEqual({ doc: false, actor: false, numero: false, tabla: false });
  });

  it('borrar el negocio sigue llevándose sus facturas de ticket, ventas y clientes', async () => {
    const [b] = await asUser(sql, owner, (tx) => tx<{ id: string }[]>`SELECT public.create_business('Para borrar', null) AS id`);
    await sql`
      UPDATE businesses SET legal_name = 'Borrar SL', tax_id = 'B12345674', fiscal_address = 'C/ A 1',
        fiscal_postal_code = '46001', fiscal_city = 'Valencia' WHERE id = ${b.id}`;
    await openRegister(sql, b.id);
    const items = [{ product_id: null, variant_id: null, product_name: 'Varios', quantity: 1, unit_price: 10, total: 10, custom: true }];
    const [v] = await asUser(sql, owner, (tx) => tx<{ sale_id: string }[]>`
      SELECT * FROM public.create_sale_with_items(_business_id => ${b.id}, _items => ${sql.json(items as never)}::jsonb,
        _payment_method => 'card', _subtotal => 8.26, _tax => 1.74, _total => 10)`);
    await asUser(sql, owner, (tx) => tx`
      SELECT * FROM public.create_invoice_from_sale(_business_id => ${b.id}, _sale_id => ${v.sale_id}, _client => ${sql.json(CLIENTE)}::jsonb)`);

    const borrados = await asUser(sql, owner, (tx) => tx`DELETE FROM businesses WHERE id = ${b.id}`);
    expect(borrados.count).toBe(1);
    const [r] = await sql`
      SELECT (SELECT count(*)::int FROM invoices WHERE business_id = ${b.id}) AS facturas,
             (SELECT count(*)::int FROM sales WHERE business_id = ${b.id}) AS ventas,
             (SELECT count(*)::int FROM clients WHERE business_id = ${b.id}) AS clientes`;
    expect(r).toEqual({ facturas: 0, ventas: 0, clientes: 0 });
  });
});
