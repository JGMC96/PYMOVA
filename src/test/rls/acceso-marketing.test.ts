// @vitest-environment node
// Acceso «Solo Marketing» (0074): quien entra así gestiona Marketing y no ve nada más del negocio.
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { asUser, asUserAal, createTestDb, createUser, RLS_DB_URL, type Sql, type TestDb } from './harness';

const PERMISO_DENEGADO = { code: '42501' };
const NO_CUMPLE_CHECK = { code: '23514' };

const nuevoNegocio = async (sql: Sql, user: string, nombre: string) => {
  const [b] = await asUser(sql, user, (tx) => tx<{ id: string }[]>`SELECT public.create_business(${nombre}, null) AS id`);
  return b.id;
};

const activarMarketing = (sql: Sql, biz: string, activo = true) => sql`
  INSERT INTO business_modules (business_id, module_id, is_enabled)
  SELECT ${biz}, id, ${activo} FROM modules WHERE key = 'marketing'
  ON CONFLICT (business_id, module_id) DO UPDATE SET is_enabled = ${activo}`;

describe.skipIf(!RLS_DB_URL)('RLS · acceso solo a Marketing', () => {
  let db: TestDb;
  let sql: Sql;
  let negocio: string;
  let otroNegocio: string;
  let owner: string;
  let admin: string;
  let personal: string;
  let marketing: string;
  let ajeno: string;

  const invitar = (quien: string, email: string, role = 'staff', scope = 'marketing') =>
    asUser(sql, quien, (tx) => tx<{ id: string; token: string }[]>`
      INSERT INTO business_invitations (business_id, email, role, access_scope, invited_by)
      VALUES (${negocio}, ${email}, ${role}, ${scope}, ${quien}) RETURNING id, token`);
  const aceptar = (quien: string, token: string) =>
    asUser(sql, quien, (tx) => tx`SELECT public.accept_business_invitation(${token})`);
  const miembro = async (user: string) => {
    const [m] = await sql`
      SELECT role, access_scope, is_active FROM business_members WHERE business_id = ${negocio} AND user_id = ${user}`;
    return m;
  };

  beforeAll(async () => {
    db = await createTestDb();
    sql = db.sql;
    owner = await createUser(sql, 'owner@ejemplo.test');
    admin = await createUser(sql, 'admin@ejemplo.test');
    personal = await createUser(sql, 'personal@ejemplo.test');
    marketing = await createUser(sql, 'marketing@ejemplo.test');
    ajeno = await createUser(sql, 'ajeno@ejemplo.test');
    negocio = await nuevoNegocio(sql, owner, 'Zapatería');
    otroNegocio = await nuevoNegocio(sql, ajeno, 'Otra tienda');
    await sql`
      INSERT INTO business_members (business_id, user_id, role, is_active)
      VALUES (${negocio}, ${admin}, 'admin', true), (${negocio}, ${personal}, 'staff', true)`;
    await activarMarketing(sql, negocio);
    await activarMarketing(sql, otroNegocio);
    await sql`UPDATE profiles SET full_name = 'Olga Propietaria' WHERE id = ${owner}`;
    const [inv] = await invitar(admin, 'marketing@ejemplo.test');
    await aceptar(marketing, inv.token);
  }, 120_000);

  afterAll(async () => {
    await db?.drop();
  });

  describe('invitación', () => {
    it('al aceptar, el miembro queda con el acceso de la invitación', async () => {
      expect(await miembro(marketing)).toEqual({ role: 'staff', access_scope: 'marketing', is_active: true });
    });

    it('sin indicarlo, el acceso es completo, como siempre', async () => {
      const otra = await createUser(sql, 'normal@ejemplo.test');
      const [inv] = await asUser(sql, owner, (tx) => tx<{ token: string }[]>`
        INSERT INTO business_invitations (business_id, email, role, invited_by)
        VALUES (${negocio}, 'normal@ejemplo.test', 'staff', ${owner}) RETURNING token`);
      await aceptar(otra, inv.token);
      expect(await miembro(otra)).toEqual({ role: 'staff', access_scope: 'full', is_active: true });
      expect(await asUser(sql, otra, (tx) => tx`SELECT public.is_member_of_business(${negocio}) AS si`)).toEqual([{ si: true }]);
    });

    it('el acceso limitado solo va con el rol de personal y con valores conocidos', async () => {
      await expect(invitar(owner, 'x1@ejemplo.test', 'admin')).rejects.toMatchObject(NO_CUMPLE_CHECK);
      await expect(invitar(owner, 'x2@ejemplo.test', 'owner')).rejects.toMatchObject(NO_CUMPLE_CHECK);
      await expect(invitar(owner, 'x3@ejemplo.test', 'staff', 'tpv')).rejects.toMatchObject(NO_CUMPLE_CHECK);
    });

    it('una invitación limitada no se amplía después', async () => {
      const [inv] = await invitar(owner, 'pendiente@ejemplo.test');
      await expect(
        asUser(sql, admin, (tx) => tx`UPDATE business_invitations SET access_scope = 'full' WHERE id = ${inv.id}`),
      ).rejects.toMatchObject(PERMISO_DENEGADO);
    });

    it('ni el personal ni quien solo tiene Marketing invitan', async () => {
      await expect(invitar(personal, 'y1@ejemplo.test')).rejects.toMatchObject(PERMISO_DENEGADO);
      await expect(invitar(marketing, 'y2@ejemplo.test')).rejects.toMatchObject(PERMISO_DENEGADO);
    });

    it('quien vuelve con otra invitación entra con el acceso nuevo', async () => {
      const vuelve = await createUser(sql, 'vuelve@ejemplo.test');
      const [antes] = await invitar(owner, 'vuelve@ejemplo.test', 'staff', 'full');
      await aceptar(vuelve, antes.token);
      await asUser(sql, vuelve, (tx) => tx`SELECT public.ensure_hr_employee(${negocio})`);
      await asUser(sql, owner, (tx) => tx`SELECT public.remove_member(${negocio}, ${vuelve})`);
      const [despues] = await invitar(owner, 'vuelve@ejemplo.test');
      await aceptar(vuelve, despues.token);
      expect(await miembro(vuelve)).toMatchObject({ access_scope: 'marketing' });
      expect(await asUser(sql, vuelve, (tx) => tx`SELECT public.can_see_sales(${negocio}) AS si`)).toEqual([{ si: false }]);
    });
  });

  describe('no se salta el límite', () => {
    it('no cambia su acceso ni su rol', async () => {
      for (const cambio of [{ access_scope: 'full' }, { role: 'owner' }]) {
        const filas = await asUser(sql, marketing, (tx) => tx`
          UPDATE business_members SET ${tx(cambio)} WHERE business_id = ${negocio} AND user_id = ${marketing} RETURNING id`);
        expect(filas).toHaveLength(0);
      }
      expect(await miembro(marketing)).toMatchObject({ role: 'staff', access_scope: 'marketing' });
    });

    it('nadie lo cambia en caliente: se quita y se invita otra vez', async () => {
      for (const cambio of [{ access_scope: 'full' }, { role: 'admin' }, { role: 'admin', access_scope: 'full' }]) {
        await expect(
          asUser(sql, owner, (tx) => tx`
            UPDATE business_members SET ${tx(cambio)} WHERE business_id = ${negocio} AND user_id = ${marketing}`),
        ).rejects.toThrow(/invítala de nuevo/);
      }
      await expect(
        asUser(sql, owner, (tx) => tx`
          UPDATE business_members SET access_scope = 'marketing' WHERE business_id = ${negocio} AND user_id = ${personal}`),
      ).rejects.toThrow(/invítala de nuevo/);
    });

    it('no puede recibir la propiedad', async () => {
      await expect(
        asUser(sql, owner, (tx) => tx`SELECT public.transfer_ownership(${negocio}, ${marketing}, true)`),
      ).rejects.toThrow(/solo tiene acceso a Marketing/);
    });

    it('no ve a los demás miembros ni sus perfiles', async () => {
      const miembros = await asUser(sql, marketing, (tx) => tx`SELECT user_id FROM business_members`);
      expect(miembros).toEqual([{ user_id: marketing }]);
      const perfiles = await asUser(sql, marketing, (tx) => tx`SELECT id FROM profiles`);
      expect(perfiles).toEqual([{ id: marketing }]);
      await expect(
        asUser(sql, marketing, (tx) => tx`SELECT * FROM public.get_business_team(${negocio})`),
      ).rejects.toThrow(/No tienes permiso/);
    });
  });

  describe('lo que sí puede', () => {
    it('entrar: ve su negocio y sus módulos, y lo deja activo', async () => {
      const negocios = await asUser(sql, marketing, (tx) => tx`SELECT id FROM businesses`);
      expect(negocios).toEqual([{ id: negocio }]);
      const modulos = await asUser(sql, marketing, (tx) => tx<{ key: string }[]>`
        SELECT m.key FROM business_modules bm JOIN modules m ON m.id = bm.module_id WHERE bm.is_enabled`);
      expect(modulos.map((m) => m.key)).toContain('marketing');
      await asUser(sql, marketing, (tx) => tx`SELECT public.set_active_business(${negocio})`);
      await expect(
        asUser(sql, marketing, (tx) => tx`SELECT public.set_active_business(${otroNegocio})`),
      ).rejects.toThrow(/No eres miembro/);
    });

    it('gestionar publicaciones, campañas, objetivos y tareas', async () => {
      const [c] = await asUser(sql, marketing, (tx) => tx<{ id: string }[]>`
        INSERT INTO marketing_campaigns (business_id, name, kind, starts_on, ends_on)
        VALUES (${negocio}, 'Rebajas', 'campaign', '2027-01-07', '2027-02-28') RETURNING id`);
      const [p] = await asUser(sql, marketing, (tx) => tx<{ id: string }[]>`
        INSERT INTO marketing_posts (business_id, title, content_type, channels, status, created_by, campaign_id)
        VALUES (${negocio}, 'Reel', 'reel', ARRAY['instagram'], 'scheduled', ${marketing}, ${c.id}) RETURNING id`);
      const [t] = await asUser(sql, marketing, (tx) => tx<{ id: string }[]>`
        INSERT INTO marketing_tasks (business_id, title, assignee_id) VALUES (${negocio}, 'Fotos', ${personal}) RETURNING id`);

      expect(await asUser(sql, marketing, (tx) => tx`
        UPDATE marketing_campaigns SET name = 'Rebajas de enero' WHERE id = ${c.id} RETURNING name`)).toHaveLength(1);
      // Marca como hecha una tarea que no es suya: la gestiona.
      await asUser(sql, marketing, (tx) => tx`SELECT public.set_marketing_task_done(${t.id}, true)`);
      expect(await sql`SELECT done_by FROM marketing_tasks WHERE id = ${t.id}`).toEqual([{ done_by: marketing }]);
      expect(await asUser(sql, marketing, (tx) => tx`DELETE FROM marketing_tasks WHERE id = ${t.id} RETURNING id`)).toHaveLength(1);
      expect(await asUser(sql, marketing, (tx) => tx`DELETE FROM marketing_posts WHERE id = ${p.id} RETURNING id`)).toHaveLength(1);
      expect(await asUser(sql, marketing, (tx) => tx`DELETE FROM marketing_campaigns WHERE id = ${c.id} RETURNING id`)).toHaveLength(1);
    });

    it('ver los nombres del equipo para asignar, sin correos ni roles', async () => {
      const equipo = await asUser(sql, marketing, (tx) => tx`SELECT * FROM public.get_marketing_team(${negocio})`);
      expect(equipo).toContainEqual({ user_id: owner, full_name: 'Olga Propietaria' });
      expect(Object.keys(equipo[0]).sort()).toEqual(['full_name', 'user_id']);
      const delPersonal = await asUser(sql, personal, (tx) => tx`SELECT * FROM public.get_marketing_team(${negocio})`);
      expect(delPersonal).toHaveLength(equipo.length);
      await expect(
        asUser(sql, ajeno, (tx) => tx`SELECT * FROM public.get_marketing_team(${negocio})`),
      ).rejects.toMatchObject(PERMISO_DENEGADO);
    });

    it('nada en el Marketing de otro negocio', async () => {
      await expect(
        asUser(sql, marketing, (tx) => tx`INSERT INTO marketing_tasks (business_id, title) VALUES (${otroNegocio}, 'Fuera')`),
      ).rejects.toMatchObject(PERMISO_DENEGADO);
      await asUser(sql, ajeno, (tx) => tx`INSERT INTO marketing_tasks (business_id, title) VALUES (${otroNegocio}, 'Suya')`);
      expect(await asUser(sql, marketing, (tx) => tx`SELECT id FROM marketing_tasks WHERE business_id = ${otroNegocio}`)).toHaveLength(0);
    });
  });

  describe('cuándo deja de entrar', () => {
    it('sin el módulo de Marketing en el negocio, no ve ni crea nada', async () => {
      await activarMarketing(sql, negocio, false);
      try {
        await expect(
          asUser(sql, marketing, (tx) => tx`INSERT INTO marketing_tasks (business_id, title) VALUES (${negocio}, 'Sin módulo')`),
        ).rejects.toMatchObject(PERMISO_DENEGADO);
        expect(await asUser(sql, marketing, (tx) => tx`SELECT public.can_use_marketing(${negocio}) AS si`)).toEqual([{ si: false }]);
      } finally {
        await activarMarketing(sql, negocio, true);
      }
    });

    it('con la verificación en dos pasos sin completar, tampoco', async () => {
      const conDos = await createUser(sql, 'dospasos@ejemplo.test');
      const [inv] = await invitar(owner, 'dospasos@ejemplo.test');
      await aceptar(conDos, inv.token);
      await sql`INSERT INTO auth.mfa_factors (user_id, status) VALUES (${conDos}, 'verified')`;
      const ve = (aal: 'aal1' | 'aal2') =>
        asUserAal(sql, conDos, aal, (tx) => tx`
          SELECT public.belongs_to_business(${negocio}) AS negocio, public.can_manage_marketing(${negocio}) AS marketing`);
      expect(await ve('aal1')).toEqual([{ negocio: false, marketing: false }]);
      expect(await ve('aal2')).toEqual([{ negocio: true, marketing: true }]);
    });

    it('al salir o al quitarla del equipo, pierde Marketing', async () => {
      const temporal = await createUser(sql, 'temporal@ejemplo.test');
      const [inv] = await invitar(owner, 'temporal@ejemplo.test');
      await aceptar(temporal, inv.token);
      const puede = () => asUser(sql, temporal, (tx) => tx`SELECT public.can_use_marketing(${negocio}) AS si`);
      expect(await puede()).toEqual([{ si: true }]);
      await asUser(sql, admin, (tx) => tx`SELECT public.remove_member(${negocio}, ${temporal})`);
      expect(await puede()).toEqual([{ si: false }]);

      const [otra] = await invitar(owner, 'temporal@ejemplo.test');
      await aceptar(temporal, otra.token);
      await asUser(sql, temporal, (tx) => tx`SELECT public.leave_business(${negocio})`);
      expect(await puede()).toEqual([{ si: false }]);
    });
  });

  it('los demás siguen igual: propietario, administrador y personal', async () => {
    const permisos = (user: string) => asUser(sql, user, (tx) => tx`
      SELECT public.is_member_of_business(${negocio}) AS miembro, public.has_min_role(${negocio}, 'admin') AS admin,
             public.has_business_role(${negocio}, 'owner') AS propietario, public.can_use_marketing(${negocio}) AS ve,
             public.can_manage_marketing(${negocio}) AS gestiona, public.member_can(${negocio}, 'see_costs') AS costes`);
    expect(await permisos(owner)).toEqual([{ miembro: true, admin: true, propietario: true, ve: true, gestiona: true, costes: true }]);
    expect(await permisos(admin)).toEqual([{ miembro: true, admin: true, propietario: false, ve: true, gestiona: true, costes: true }]);
    expect(await permisos(personal)).toEqual([{ miembro: true, admin: false, propietario: false, ve: true, gestiona: false, costes: false }]);
    expect(await permisos(marketing)).toEqual([{ miembro: false, admin: false, propietario: false, ve: true, gestiona: true, costes: false }]);
    expect(await permisos(ajeno)).toEqual([{ miembro: false, admin: false, propietario: false, ve: false, gestiona: false, costes: false }]);
  });

  it('la migración se puede aplicar dos veces', async () => {
    const dir = resolve(__dirname, '../../../drizzle/migrations');
    const file = readdirSync(dir).find((f) => f.endsWith('acceso_solo_marketing.sql'))!;
    await sql.unsafe(readFileSync(resolve(dir, file), 'utf8').replace(/\r\n/g, '\n'));
    expect(await miembro(marketing)).toEqual({ role: 'staff', access_scope: 'marketing', is_active: true });
  });
});

/**
 * Barrido de todo el esquema: una fila en cada tabla y una llamada a cada función del negocio. Si
 * una tabla o una función nueva deja pasar a quien solo tiene Marketing, falla aquí.
 */
describe.skipIf(!RLS_DB_URL)('RLS · solo Marketing, barrido de tablas y funciones', () => {
  /** Lo único que ve de un negocio. */
  const TABLAS_PERMITIDAS = [
    'business_members', // solo su fila
    'business_modules',
    'businesses',
    'marketing_campaigns',
    'marketing_goals',
    'marketing_posts',
    'marketing_tasks',
    'plan_modules', // qué módulos tiene el plan; sin datos del negocio
  ];
  /** Funciones que le responden distinto que a alguien de fuera. */
  const FUNCIONES_PERMITIDAS = [
    'belongs_to_business',
    'can_manage_marketing',
    'can_use_marketing',
    'get_marketing_team',
    'has_marketing_scope',
    'leave_business',
    'set_active_business',
    'set_marketing_task_done',
  ];
  /** Argumentos que apuntan a una fila del negocio. */
  const TABLA_DEL_ARGUMENTO: Record<string, string> = {
    _sale_id: 'sales',
    _client_id: 'clients',
    _employee_id: 'hr_employees',
    _product_id: 'products',
    _variant_id: 'product_variants',
    _invoice_id: 'invoices',
    _order_id: 'online_orders',
    _return_id: 'sale_returns',
    _task_id: 'marketing_tasks',
  };

  let db: TestDb;
  let sql: Sql;
  let negocio: string;
  let owner: string;
  let marketing: string;
  let ajeno: string;

  beforeAll(async () => {
    db = await createTestDb();
    sql = db.sql;
    owner = await createUser(sql, 'owner@ejemplo.test');
    marketing = await createUser(sql, 'marketing@ejemplo.test');
    ajeno = await createUser(sql, 'ajeno@ejemplo.test');
    negocio = await nuevoNegocio(sql, owner, 'Zapatería');
    await activarMarketing(sql, negocio);
    await sql`
      INSERT INTO business_members (business_id, user_id, role, access_scope, is_active)
      VALUES (${negocio}, ${marketing}, 'staff', 'marketing', true)`;
  }, 120_000);

  afterAll(async () => {
    await db?.drop();
  });

  type Columna = { tabla: string; columna: string; tipo: string; categoria: string; obligatoria: boolean; refiere: string | null };

  /** Una fila de relleno por tabla, sin disparadores ni CHECK: solo importa a qué negocio pertenece. */
  async function rellenar(): Promise<string[]> {
    const columnas = await sql<Columna[]>`
      SELECT c.relname AS tabla, a.attname AS columna, format_type(a.atttypid, a.atttypmod) AS tipo,
             CASE WHEN ty.typtype = 'e' THEN 'enum' WHEN ty.typcategory = 'A' THEN 'array' ELSE ty.typname END AS categoria,
             a.attnotnull AND NOT a.atthasdef AS obligatoria,
             (SELECT k.confrelid::regclass::text FROM pg_constraint k
              WHERE k.conrelid = c.oid AND k.contype = 'f' AND a.attnum = ANY (k.conkey)
                AND k.confkey[array_position(k.conkey, a.attnum)] = (
                  SELECT x.attnum FROM pg_attribute x WHERE x.attrelid = k.confrelid AND x.attname = 'id')
              LIMIT 1) AS refiere
      FROM pg_attribute a
      JOIN pg_class c ON c.oid = a.attrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_type ty ON ty.oid = a.atttypid
      WHERE n.nspname = 'public' AND c.relkind = 'r' AND a.attnum > 0 AND NOT a.attisdropped
        AND a.attgenerated = '' AND a.attidentity = ''
      ORDER BY c.relname, a.attnum`;
    const tablas = [...new Set(columnas.map((c) => c.tabla))];
    const idDe = new Map<string, string>();
    for (const t of tablas) {
      const [{ id }] = await sql<{ id: string }[]>`SELECT gen_random_uuid() AS id`;
      idDe.set(t, id);
    }
    idDe.set('businesses', negocio);

    await sql.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = 'replica'`;
      const checks = await tx<{ tabla: string; nombre: string }[]>`
        SELECT conrelid::regclass::text AS tabla, conname AS nombre FROM pg_constraint
        WHERE contype = 'c' AND connamespace = 'public'::regnamespace AND conrelid <> 0`;
      for (const k of checks) await tx.unsafe(`ALTER TABLE public.${k.tabla} DROP CONSTRAINT "${k.nombre}"`);

      for (const t of tablas) {
        if (t === 'businesses') continue;
        const valores = new Map<string, string>();
        for (const c of columnas.filter((x) => x.tabla === t)) {
          const texto = (v: string) => `'${v}'::${c.tipo}`;
          if (c.columna === 'id' && c.categoria === 'uuid') valores.set('id', texto(idDe.get(t)!));
          else if (c.columna === 'business_id') valores.set(c.columna, texto(negocio));
          else if (c.refiere === 'profiles' || c.refiere === 'auth.users' || /(^|_)user_id$/.test(c.columna)) valores.set(c.columna, texto(owner));
          else if (c.refiere && idDe.has(c.refiere)) valores.set(c.columna, texto(idDe.get(c.refiere)!));
          else if (!c.obligatoria) continue;
          else if (c.categoria === 'uuid') valores.set(c.columna, 'gen_random_uuid()');
          else if (c.categoria === 'enum') valores.set(c.columna, `(enum_range(NULL::${c.tipo}))[1]`);
          else if (c.categoria === 'array') valores.set(c.columna, `'{}'::${c.tipo}`);
          else if (/^(int|float|numeric)/.test(c.categoria)) valores.set(c.columna, '1');
          else if (c.categoria === 'bool') valores.set(c.columna, 'true');
          else if (/^json/.test(c.categoria)) valores.set(c.columna, texto('{}'));
          else if (/^(timestamp|date|time)/.test(c.categoria)) valores.set(c.columna, `now()::${c.tipo}`);
          else valores.set(c.columna, texto('x'));
        }
        const nombres = [...valores.keys()].map((n) => `"${n}"`).join(', ');
        const fila = valores.size ? `(${nombres}) VALUES (${[...valores.values()].join(', ')})` : 'DEFAULT VALUES';
        await tx.unsafe(`INSERT INTO public.${t} ${fila} ON CONFLICT DO NOTHING`);
      }
    });
    return tablas;
  }

  /** Tablas en las que ese usuario lee alguna fila que no sea suya. */
  async function tablasQueVe(user: string, tablas: string[]): Promise<string[]> {
    const ve: string[] = [];
    for (const t of tablas) {
      const n = await asUser(sql, user, (tx) => tx.unsafe(`SELECT 1 FROM public.${t} LIMIT 1`)).then(
        (r) => r.length,
        () => 0,
      );
      if (n > 0) ve.push(t);
    }
    return ve;
  }

  it('de todas las tablas, solo lee las de Marketing y las de entrada', async () => {
    const tablas = await rellenar();
    const delPropietario = await tablasQueVe(owner, tablas);
    const deFuera = await tablasQueVe(ajeno, tablas);
    const suyas = await tablasQueVe(marketing, tablas);

    // El relleno sirve: el propietario ve ventas, clientes, caja, facturas, fichajes…
    expect(delPropietario).toEqual(
      expect.arrayContaining(['sales', 'sale_items', 'clients', 'cash_register_sessions', 'invoices', 'products',
        'online_orders', 'hr_employees', 'stock_movements', 'business_settings', 'subscriptions', 'store_vouchers']),
    );
    expect(delPropietario.length).toBeGreaterThan(40);
    // Lo que ve cualquiera con cuenta (planes, módulos, su perfil) no cuenta.
    expect(suyas.filter((t) => !deFuera.includes(t)).sort()).toEqual(
      TABLAS_PERMITIDAS.filter((t) => !deFuera.includes(t)),
    );
  }, 120_000);

  it('las funciones del negocio le contestan lo mismo que a alguien de fuera', async () => {
    const funciones = await sql<{ nombre: string; args: { nombre: string; tipo: string }[] }[]>`
      SELECT p.proname AS nombre,
             (SELECT jsonb_agg(jsonb_build_object('nombre', p.proargnames[i], 'tipo', format_type(p.proargtypes[i - 1], NULL)) ORDER BY i)
              FROM generate_series(1, p.pronargs) AS i) AS args
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public' AND p.prokind = 'f' AND p.prorettype <> 'trigger'::regtype
        AND has_function_privilege('authenticated', p.oid, 'EXECUTE')
        AND EXISTS (
          SELECT 1 FROM generate_series(1, p.pronargs) AS i
          WHERE p.proargnames[i] = '_business_id' OR p.proargnames[i] = ANY (${Object.keys(TABLA_DEL_ARGUMENTO)}))
      ORDER BY 1`;
    expect(funciones.length).toBeGreaterThan(75);

    // Filas del relleno, para las funciones que reciben una venta, un cliente, un empleado…
    const ids = new Map<string, string>([['_business_id', negocio]]);
    for (const [arg, tabla] of Object.entries(TABLA_DEL_ARGUMENTO)) {
      const [fila] = await sql.unsafe<{ id: string }[]>(`SELECT id FROM public.${tabla} WHERE business_id = '${negocio}' LIMIT 1`);
      ids.set(arg, fila.id);
    }

    const llamar = async (user: string, f: (typeof funciones)[number]) => {
      const args = f.args
        .map((a) => `"${a.nombre}" => ${ids.has(a.nombre) ? `'${ids.get(a.nombre)}'` : 'NULL'}::${a.tipo}`)
        .join(', ');
      let respuesta = '';
      // Se deshace siempre: solo importa qué contesta.
      await asUser(sql, user, async (tx) => {
        const filas = await tx.unsafe(`SELECT * FROM public.${f.nombre}(${args})`);
        respuesta = JSON.stringify(filas);
        throw new Error('deshacer');
      }).catch((e: Error & { code?: string }) => {
        if (e.message !== 'deshacer') respuesta = `error ${e.code}: ${e.message}`;
      });
      return respuesta;
    };

    const distintas = { marketing: new Set<string>(), propietario: new Set<string>() };
    for (const f of funciones) {
      const deFuera = await llamar(ajeno, f);
      if ((await llamar(marketing, f)) !== deFuera) distintas.marketing.add(f.nombre);
      if ((await llamar(owner, f)) !== deFuera) distintas.propietario.add(f.nombre);
    }
    // El barrido sirve: a un propietario sí le contestan otra cosa.
    expect(distintas.propietario.size).toBeGreaterThan(50);
    expect([...distintas.marketing]).toEqual(FUNCIONES_PERMITIDAS);
  }, 120_000);
});
