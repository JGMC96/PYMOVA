-- 0071 · «Corregir ticket» en el Historial del TPV (plan aprobado por el usuario el 27/12/2026).
--
-- Se corrigen la forma de pago, el vendedor, el cliente y las notas de una venta, siempre con
-- motivo y con el PIN de un encargado (quien puede cerrar la caja), y cada corrección queda
-- registrada en sale_corrections (solo inserción). Importes, artículos y tallas no se corrigen:
-- eso va por devolución o «Cambiar talla».
--
-- La forma de pago solo se corrige con la caja de la venta abierta, sin devoluciones, sin
-- factura y solo entre efectivo, tarjeta y mixto de los dos (Bizum no es una forma de pago de
-- venta: create_sale_with_items no la admite). La caja, el cierre y los
-- informes se ponen al día solos porque leen sale_payments, que aquí se reescribe.
--
-- Shopify: el pedido ya creado no cambia sus cobros; se le añade la etiqueta «Pago corregido» y
-- una línea en la nota (fase nueva de shopify-pos-order). El estado de ese aviso va en cada fila
-- de corrección de pago, con 5 intentos, y sale en get_shopify_problems.
--
-- Aditiva e idempotente: se puede aplicar dos veces.

-- 1. Registro de correcciones ---------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.sale_corrections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  sale_id uuid NOT NULL REFERENCES public.sales(id) ON DELETE CASCADE,
  register_session_id uuid,
  field text NOT NULL CHECK (field IN ('payment', 'seller', 'client', 'notes')),
  old_value jsonb NOT NULL DEFAULT '{}'::jsonb,
  new_value jsonb NOT NULL DEFAULT '{}'::jsonb,
  reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 3 AND 300),
  authorized_by_employee_id uuid REFERENCES public.hr_employees(id) ON DELETE SET NULL,
  seller_session_employee_id uuid REFERENCES public.hr_employees(id) ON DELETE SET NULL,
  changed_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  -- Aviso a Shopify (solo en las de forma de pago; NULL si no hay pedidos de tienda en Shopify)
  shopify_note_status text CHECK (shopify_note_status IN ('pending', 'sending', 'done', 'not_needed', 'failed')),
  shopify_note_attempts integer NOT NULL DEFAULT 0,
  shopify_note_error text,
  shopify_note_claimed_at timestamptz
);
CREATE INDEX IF NOT EXISTS sale_corrections_sale_idx ON public.sale_corrections (sale_id, created_at DESC);
CREATE INDEX IF NOT EXISTS sale_corrections_session_idx ON public.sale_corrections (register_session_id)
  WHERE register_session_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS sale_corrections_business_idx ON public.sale_corrections (business_id, created_at DESC);
CREATE INDEX IF NOT EXISTS sale_corrections_note_idx ON public.sale_corrections (business_id, shopify_note_status)
  WHERE shopify_note_status IN ('pending', 'sending', 'failed');

ALTER TABLE public.sale_corrections ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.sale_corrections FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.sale_corrections TO authenticated;
GRANT ALL ON public.sale_corrections TO service_role;
-- Lo ve cualquier miembro (el encargado suele entrar con la cuenta del TPV); nadie lo edita ni lo
-- borra desde la app: solo escribe correct_sale.
DROP POLICY IF EXISTS "Members view sale corrections" ON public.sale_corrections;
CREATE POLICY "Members view sale corrections" ON public.sale_corrections
  FOR SELECT TO authenticated USING (public.is_member_of_business(business_id));

-- 2. PIN de encargado para corregir un ticket ----------------------------------------------
ALTER TABLE public.pos_authorizations DROP CONSTRAINT IF EXISTS pos_authorizations_action_check;
ALTER TABLE public.pos_authorizations ADD CONSTRAINT pos_authorizations_action_check
  CHECK (action IN ('discount', 'return', 'close_register', 'adjust_stock', 'cash_movement', 'late_exchange', 'correct_sale'));

-- authorize_action (cuerpo de la 0070 más 'correct_sale')
CREATE OR REPLACE FUNCTION public.authorize_action(
  _business_id uuid,
  _employee_id uuid,
  _pin text,
  _action text,
  _amount numeric DEFAULT NULL
)
RETURNS TABLE(ok boolean, error text, locked_seconds integer, authorization_id uuid, name text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  _check record;
  _perm record;
  _allowed boolean;
  _id uuid;
BEGIN
  IF NOT is_member_of_business(_business_id) THEN
    RAISE EXCEPTION 'No tienes acceso a este negocio' USING ERRCODE = '42501';
  END IF;
  IF _action IS NULL OR _action NOT IN ('discount', 'return', 'close_register', 'adjust_stock', 'cash_movement', 'late_exchange', 'correct_sale') THEN
    RAISE EXCEPTION 'Acción no válida' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO _check FROM verify_employee_pin(_business_id, _employee_id, _pin);
  IF NOT _check.ok THEN
    RETURN QUERY SELECT false, _check.error, _check.locked_seconds, NULL::uuid, NULL::text;
    RETURN;
  END IF;

  SELECT * INTO _perm FROM employee_effective_permissions(_employee_id);
  _allowed := CASE _action
    WHEN 'discount' THEN COALESCE(_perm.max_discount_pct, 0) >= COALESCE(_amount, 100)
    WHEN 'return' THEN COALESCE(_perm.can_return, false)
    WHEN 'close_register' THEN COALESCE(_perm.can_close_register, false)
    WHEN 'adjust_stock' THEN COALESCE(_perm.can_adjust_stock, false)
    WHEN 'cash_movement' THEN COALESCE(_perm.can_close_register, false)
    -- 0070: cambio de talla fuera de plazo, con el PIN de un encargado (quien puede cerrar la caja).
    WHEN 'late_exchange' THEN COALESCE(_perm.can_close_register, false)
    -- 0071: corregir un ticket, también con el PIN de un encargado.
    WHEN 'correct_sale' THEN COALESCE(_perm.can_close_register, false)
  END;
  IF NOT _allowed THEN
    RETURN QUERY SELECT false, public.employee_display_name(_employee_id) || ' no tiene permiso para autorizarlo', 0, NULL::uuid, NULL::text;
    RETURN;
  END IF;

  DELETE FROM pos_authorizations a WHERE a.business_id = _business_id AND a.expires_at < now() - interval '1 day';
  INSERT INTO pos_authorizations (business_id, action, employee_id, max_amount, requested_by)
  VALUES (_business_id, _action, _employee_id, _amount, auth.uid())
  RETURNING id INTO _id;

  RETURN QUERY SELECT true, NULL::text, 0, _id, public.employee_display_name(_employee_id);
END;
$$;
REVOKE ALL ON FUNCTION public.authorize_action(uuid, uuid, text, text, numeric) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.authorize_action(uuid, uuid, text, text, numeric) TO authenticated, service_role;

-- 3. Corregir un ticket ---------------------------------------------------------------------
-- _changes (solo las claves que cambian):
--   payment: {"parts": [{"method": "cash"|"card", "amount": n}, ...], "cash_received": n|null}
--   seller:  {"employee_id": uuid|null}
--   client:  {"client_id": uuid|null}
--   notes:   {"text": "..."}
-- Devuelve cuántas correcciones se registraron (0 si no cambia nada: entonces no gasta el PIN).
CREATE OR REPLACE FUNCTION public.correct_sale(
  _business_id uuid,
  _sale_id uuid,
  _changes jsonb,
  _reason text,
  _seller_session_id uuid DEFAULT NULL,
  _authorization_id uuid DEFAULT NULL
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
#variable_conflict use_column
DECLARE
  _sale sales%ROWTYPE;
  _reason_t text := btrim(COALESCE(_reason, ''));
  _session_employee uuid;
  _authorizer uuid;
  _requires boolean;
  _can_close boolean;
  _needs_auth boolean := false;
  _count integer := 0;
  _shopify_status text;
  -- forma de pago
  _do_payment boolean := false;
  _parts jsonb;
  _part jsonb;
  _p_method text;
  _p_amount numeric;
  _new_lines jsonb := '[]'::jsonb;
  _old_lines jsonb;
  _sum numeric := 0;
  _due numeric;
  _cash_part numeric := 0;
  _cash_received numeric;
  _change numeric;
  _new_method text;
  _methods text[] := '{}';
  _register_status text;
  -- vendedor, cliente, notas
  _do_seller boolean := false;
  _new_seller uuid;
  _do_client boolean := false;
  _new_client uuid;
  _do_notes boolean := false;
  _new_notes text;
BEGIN
  IF NOT is_member_of_business(_business_id) THEN
    RAISE EXCEPTION 'No tienes permiso para corregir tickets en este negocio' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO _sale FROM sales s WHERE s.id = _sale_id AND s.business_id = _business_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Venta no encontrada' USING ERRCODE = '42501';
  END IF;
  IF _changes IS NULL OR jsonb_typeof(_changes) <> 'object' THEN
    RAISE EXCEPTION 'No hay nada que corregir' USING ERRCODE = '22023';
  END IF;

  -- Forma de pago ---------------------------------------------------------------------------
  IF _changes ? 'payment' THEN
    _parts := _changes->'payment'->'parts';
    IF _parts IS NULL OR jsonb_typeof(_parts) <> 'array' OR jsonb_array_length(_parts) NOT BETWEEN 1 AND 2 THEN
      RAISE EXCEPTION 'Indica la forma de pago correcta' USING ERRCODE = '22023';
    END IF;
    FOR _part IN SELECT * FROM jsonb_array_elements(_parts) LOOP
      _p_method := btrim(COALESCE(_part->>'method', ''));
      _p_amount := ROUND(NULLIF(_part->>'amount', '')::numeric, 2);
      IF _p_method NOT IN ('cash', 'card') THEN
        RAISE EXCEPTION 'Solo se puede corregir a efectivo, tarjeta o mixto' USING ERRCODE = '22023';
      END IF;
      IF _p_amount IS NULL OR _p_amount <= 0 THEN
        RAISE EXCEPTION 'Cada forma de pago tiene que llevar un importe mayor que 0' USING ERRCODE = '22023';
      END IF;
      IF _p_method = ANY(_methods) THEN
        RAISE EXCEPTION 'Cada forma de pago solo puede salir una vez' USING ERRCODE = '22023';
      END IF;
      _methods := _methods || _p_method;
      _sum := _sum + _p_amount;
      IF _p_method = 'cash' THEN _cash_part := _p_amount; END IF;
      _new_lines := _new_lines || jsonb_build_object('method', _p_method, 'amount', _p_amount);
    END LOOP;
    _cash_received := ROUND(NULLIF(_changes->'payment'->>'cash_received', '')::numeric, 2);
    IF _cash_received IS NOT NULL AND (_cash_part = 0 OR _cash_received < _cash_part) THEN
      RAISE EXCEPTION 'El efectivo entregado es menor que la parte en efectivo' USING ERRCODE = '22023';
    END IF;
    _change := CASE WHEN _cash_received IS NOT NULL THEN _cash_received - _cash_part END;
    _new_method := CASE WHEN array_length(_methods, 1) = 1 THEN _methods[1] ELSE 'mixed' END;

    SELECT COALESCE(jsonb_agg(jsonb_build_object('method', sp.method, 'amount', sp.amount) ORDER BY sp.method), '[]'::jsonb)
    INTO _old_lines
    FROM sale_payments sp WHERE sp.sale_id = _sale_id;
    SELECT COALESCE(jsonb_agg(x ORDER BY x->>'method'), '[]'::jsonb) INTO _new_lines
    FROM jsonb_array_elements(_new_lines) x;

    IF _new_lines IS DISTINCT FROM _old_lines
       OR _cash_received IS DISTINCT FROM (SELECT sp.cash_received FROM sale_payments sp WHERE sp.sale_id = _sale_id AND sp.method = 'cash') THEN
      _do_payment := true;
      -- Qué ventas no se corrigen, y por qué.
      IF _sale.exchange_return_id IS NOT NULL OR _sale.payment_method = 'exchange' THEN
        RAISE EXCEPTION 'Es la venta de un cambio de talla: su forma de pago no se corrige' USING ERRCODE = '22023';
      END IF;
      IF COALESCE(_sale.voucher_amount, 0) > 0 OR _sale.voucher_id IS NOT NULL
         OR _sale.payment_method IN ('store_credit', 'gift_card')
         OR EXISTS (SELECT 1 FROM sale_payments sp WHERE sp.sale_id = _sale_id AND sp.method NOT IN ('cash', 'card')) THEN
        RAISE EXCEPTION 'Se pagó con vale o tarjeta regalo: su forma de pago no se corrige' USING ERRCODE = '22023';
      END IF;
      IF EXISTS (SELECT 1 FROM sale_returns r WHERE r.sale_id = _sale_id) THEN
        RAISE EXCEPTION 'La venta tiene devoluciones: su forma de pago ya no se corrige' USING ERRCODE = '22023';
      END IF;
      IF EXISTS (SELECT 1 FROM invoices i WHERE i.source_sale_id = _sale_id AND i.invoice_kind = 'canje_ticket') THEN
        RAISE EXCEPTION 'Está facturada: corrige la factura' USING ERRCODE = '22023';
      END IF;
      SELECT c.status INTO _register_status FROM cash_register_sessions c
      WHERE c.id = _sale.register_session_id AND c.business_id = _business_id;
      IF _register_status IS DISTINCT FROM 'open' THEN
        RAISE EXCEPTION 'La caja de esta venta ya está cerrada: la forma de pago no se corrige' USING ERRCODE = '22023';
      END IF;
      IF _sale.shopify_order_status = 'sending' AND _sale.shopify_order_claimed_at > now() - interval '10 minutes' THEN
        RAISE EXCEPTION 'Se está enviando a Shopify: prueba dentro de un minuto' USING ERRCODE = '55P03';
      END IF;
      _due := ROUND(_sale.total + COALESCE(_sale.tip, 0), 2);
      IF ROUND(_sum, 2) <> _due THEN
        RAISE EXCEPTION 'Las formas de pago suman % € y la venta es de % €: el importe no se corrige aquí', ROUND(_sum, 2), _due
          USING ERRCODE = '22023';
      END IF;
      _needs_auth := true;
    END IF;
  END IF;

  -- Vendedor ----------------------------------------------------------------------------------
  IF _changes ? 'seller' THEN
    _new_seller := NULLIF(_changes->'seller'->>'employee_id', '')::uuid;
    IF _new_seller IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM hr_employees e WHERE e.id = _new_seller AND e.business_id = _business_id
    ) THEN
      RAISE EXCEPTION 'El dependiente no pertenece a este negocio' USING ERRCODE = '42501';
    END IF;
    IF _new_seller IS DISTINCT FROM _sale.seller_employee_id THEN
      _do_seller := true;
      _needs_auth := true;
    END IF;
  END IF;

  -- Cliente -----------------------------------------------------------------------------------
  IF _changes ? 'client' THEN
    _new_client := NULLIF(_changes->'client'->>'client_id', '')::uuid;
    IF _new_client IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM clients c WHERE c.id = _new_client AND c.business_id = _business_id
    ) THEN
      RAISE EXCEPTION 'Cliente no encontrado' USING ERRCODE = '42501';
    END IF;
    IF _new_client IS DISTINCT FROM _sale.client_id THEN
      IF EXISTS (SELECT 1 FROM invoices i WHERE i.source_sale_id = _sale_id AND i.invoice_kind = 'canje_ticket') THEN
        RAISE EXCEPTION 'Está facturada: el cliente se corrige en la factura' USING ERRCODE = '22023';
      END IF;
      _do_client := true;
      -- Poner el cliente cuando no hay ninguno no corrige nada: no pide PIN.
      IF _sale.client_id IS NOT NULL THEN _needs_auth := true; END IF;
    END IF;
  END IF;

  -- Notas -------------------------------------------------------------------------------------
  IF _changes ? 'notes' THEN
    _new_notes := NULLIF(btrim(COALESCE(_changes->'notes'->>'text', '')), '');
    IF length(_new_notes) > 500 THEN
      RAISE EXCEPTION 'Las notas no pueden pasar de 500 caracteres' USING ERRCODE = '22023';
    END IF;
    IF _new_notes IS DISTINCT FROM NULLIF(btrim(COALESCE(_sale.notes, '')), '') THEN
      _do_notes := true;
      _needs_auth := true;
    END IF;
  END IF;

  IF NOT (_do_payment OR _do_seller OR _do_client OR _do_notes) THEN
    RETURN 0;
  END IF;
  IF length(_reason_t) < 3 THEN
    RAISE EXCEPTION 'Indica el motivo de la corrección' USING ERRCODE = '22023';
  END IF;
  IF length(_reason_t) > 300 THEN
    RAISE EXCEPTION 'El motivo no puede pasar de 300 caracteres' USING ERRCODE = '22023';
  END IF;

  -- Quién corrige y quién autoriza ----------------------------------------------------------------
  _requires := business_requires_seller(_business_id);
  IF _seller_session_id IS NOT NULL THEN
    _session_employee := seller_from_session(_business_id, _seller_session_id);
  ELSIF _requires AND _needs_auth THEN
    RAISE EXCEPTION 'Falta la sesión de vendedor: identifícate con tu PIN en el TPV' USING ERRCODE = '42501';
  END IF;
  IF _needs_auth THEN
    IF _requires THEN
      SELECT p.can_close_register INTO _can_close FROM employee_effective_permissions(_session_employee) p;
      IF COALESCE(_can_close, false) THEN
        _authorizer := _session_employee;
      ELSIF _authorization_id IS NULL THEN
        RAISE EXCEPTION 'Necesita autorización: corregir un ticket lo autoriza un encargado' USING ERRCODE = '42501';
      ELSE
        _authorizer := consume_authorization(_business_id, _authorization_id, 'correct_sale', NULL);
      END IF;
    ELSIF NOT has_min_role(_business_id, 'admin') THEN
      RAISE EXCEPTION 'Solo un administrador puede corregir un ticket' USING ERRCODE = '42501';
    END IF;
  END IF;

  -- Cambios y registro ---------------------------------------------------------------------------
  IF _do_payment THEN
    SELECT CASE WHEN EXISTS (
      SELECT 1 FROM shopify_connections sc WHERE sc.business_id = _business_id AND sc.pos_orders_enabled
    ) THEN 'pending' END INTO _shopify_status;

    INSERT INTO sale_corrections (business_id, sale_id, register_session_id, field, old_value, new_value, reason,
                                  authorized_by_employee_id, seller_session_employee_id, changed_by, shopify_note_status)
    VALUES (_business_id, _sale_id, _sale.register_session_id, 'payment',
            jsonb_build_object('method', _sale.payment_method, 'parts', _old_lines,
                               'cash_received', _sale.cash_received, 'change_given', _sale.change_given),
            jsonb_build_object('method', _new_method, 'parts', _new_lines,
                               'cash_received', _cash_received, 'change_given', _change),
            _reason_t, _authorizer, _session_employee, auth.uid(), _shopify_status);

    DELETE FROM sale_payments sp WHERE sp.sale_id = _sale_id;
    INSERT INTO sale_payments (business_id, sale_id, method, amount, cash_received, change_given)
    SELECT _business_id, _sale_id, x->>'method', (x->>'amount')::numeric,
           CASE WHEN x->>'method' = 'cash' THEN _cash_received END,
           CASE WHEN x->>'method' = 'cash' THEN _change END
    FROM jsonb_array_elements(_new_lines) x;
    UPDATE sales s SET payment_method = _new_method, cash_received = _cash_received, change_given = _change
    WHERE s.id = _sale_id;
    _count := _count + 1;
  END IF;

  IF _do_seller THEN
    INSERT INTO sale_corrections (business_id, sale_id, register_session_id, field, old_value, new_value, reason,
                                  authorized_by_employee_id, seller_session_employee_id, changed_by)
    VALUES (_business_id, _sale_id, _sale.register_session_id, 'seller',
            jsonb_build_object('employee_id', _sale.seller_employee_id,
                               'name', CASE WHEN _sale.seller_employee_id IS NOT NULL THEN employee_display_name(_sale.seller_employee_id) END),
            jsonb_build_object('employee_id', _new_seller,
                               'name', CASE WHEN _new_seller IS NOT NULL THEN employee_display_name(_new_seller) END),
            _reason_t, _authorizer, _session_employee, auth.uid());
    -- El registro de siempre (0027) también, para que lo que ya lo lee siga igual.
    INSERT INTO sale_seller_changes (business_id, sale_id, from_employee_id, to_employee_id, changed_by, reason)
    VALUES (_business_id, _sale_id, _sale.seller_employee_id, _new_seller, auth.uid(), _reason_t);
    UPDATE sales s SET seller_employee_id = _new_seller WHERE s.id = _sale_id;
    _count := _count + 1;
  END IF;

  IF _do_client THEN
    INSERT INTO sale_corrections (business_id, sale_id, register_session_id, field, old_value, new_value, reason,
                                  authorized_by_employee_id, seller_session_employee_id, changed_by)
    VALUES (_business_id, _sale_id, _sale.register_session_id, 'client',
            jsonb_build_object('client_id', _sale.client_id,
                               'name', (SELECT c.name FROM clients c WHERE c.id = _sale.client_id)),
            jsonb_build_object('client_id', _new_client,
                               'name', (SELECT c.name FROM clients c WHERE c.id = _new_client)),
            _reason_t, _authorizer, _session_employee, auth.uid());
    UPDATE sales s SET client_id = _new_client WHERE s.id = _sale_id;
    _count := _count + 1;
  END IF;

  IF _do_notes THEN
    INSERT INTO sale_corrections (business_id, sale_id, register_session_id, field, old_value, new_value, reason,
                                  authorized_by_employee_id, seller_session_employee_id, changed_by)
    VALUES (_business_id, _sale_id, _sale.register_session_id, 'notes',
            jsonb_build_object('text', _sale.notes), jsonb_build_object('text', _new_notes),
            _reason_t, _authorizer, _session_employee, auth.uid());
    UPDATE sales s SET notes = _new_notes WHERE s.id = _sale_id;
    _count := _count + 1;
  END IF;

  RETURN _count;
END;
$$;
REVOKE ALL ON FUNCTION public.correct_sale(uuid, uuid, jsonb, text, uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.correct_sale(uuid, uuid, jsonb, text, uuid, uuid) TO authenticated, service_role;

-- 4. Consultar las correcciones (Historial, detalle del ticket y cierre de caja) ---------------
CREATE OR REPLACE FUNCTION public.get_sale_corrections(
  _business_id uuid,
  _sale_id uuid DEFAULT NULL,
  _session_id uuid DEFAULT NULL,
  _limit integer DEFAULT 200
)
RETURNS TABLE(
  id uuid,
  sale_id uuid,
  sale_number text,
  field text,
  old_value jsonb,
  new_value jsonb,
  reason text,
  authorized_by text,
  seller text,
  created_at timestamptz,
  shopify_note_status text
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'public'
AS $$
BEGIN
  IF NOT (is_member_of_business(_business_id) OR is_super_admin()) THEN
    RAISE EXCEPTION 'No tienes acceso a este negocio' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT c.id, c.sale_id, s.sale_number, c.field, c.old_value, c.new_value, c.reason,
         CASE WHEN c.authorized_by_employee_id IS NOT NULL THEN employee_display_name(c.authorized_by_employee_id) END,
         CASE WHEN c.seller_session_employee_id IS NOT NULL THEN employee_display_name(c.seller_session_employee_id) END,
         c.created_at, c.shopify_note_status
  FROM sale_corrections c
  JOIN sales s ON s.id = c.sale_id
  WHERE c.business_id = _business_id
    AND (_sale_id IS NULL OR c.sale_id = _sale_id)
    AND (_session_id IS NULL OR c.register_session_id = _session_id)
  ORDER BY c.created_at DESC
  LIMIT GREATEST(LEAST(COALESCE(_limit, 200), 500), 1);
END;
$$;
REVOKE ALL ON FUNCTION public.get_sale_corrections(uuid, uuid, uuid, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_sale_corrections(uuid, uuid, uuid, integer) TO authenticated, service_role;

-- 5. Aviso a Shopify: reclamar las correcciones de pago pendientes (shopify-pos-order) ----------
-- Solo las de ventas que ya tienen pedido; dos ejecuciones a la vez nunca cogen la misma.
CREATE OR REPLACE FUNCTION public.claim_sale_correction_notes(_business_id uuid, _limit integer DEFAULT 20)
RETURNS TABLE(
  id uuid,
  sale_id uuid,
  sale_number text,
  order_gid text,
  old_value jsonb,
  new_value jsonb,
  reason text,
  created_at timestamptz,
  attempts integer
)
LANGUAGE sql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
  WITH c AS (
    SELECT sc.id
    FROM sale_corrections sc
    JOIN sales s ON s.id = sc.sale_id
    WHERE sc.business_id = _business_id
      AND sc.field = 'payment'
      AND s.shopify_order_gid IS NOT NULL
      AND sc.shopify_note_attempts < 5
      AND (
        sc.shopify_note_status = 'pending'
        OR (sc.shopify_note_status = 'sending' AND sc.shopify_note_claimed_at < now() - interval '10 minutes')
      )
    ORDER BY sc.created_at
    LIMIT GREATEST(LEAST(COALESCE(_limit, 20), 50), 1)
    FOR UPDATE OF sc SKIP LOCKED
  ), u AS (
    UPDATE sale_corrections sc
    SET shopify_note_status = 'sending', shopify_note_claimed_at = now()
    FROM c
    WHERE sc.id = c.id
    RETURNING sc.id, sc.sale_id, sc.old_value, sc.new_value, sc.reason, sc.created_at, sc.shopify_note_attempts
  )
  SELECT u.id, u.sale_id, s.sale_number, s.shopify_order_gid, u.old_value, u.new_value, u.reason, u.created_at,
         u.shopify_note_attempts
  FROM u JOIN sales s ON s.id = u.sale_id
  ORDER BY u.created_at;
$$;
REVOKE ALL ON FUNCTION public.claim_sale_correction_notes(uuid, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_sale_correction_notes(uuid, integer) TO service_role;

-- 6. ¿Hay trabajo del TPV para Shopify? (tarea programada «shopify-tpv») --------------------------
-- Cuerpo de la 0032 más los avisos de pago corregido, que manda la misma función de pedidos.
CREATE OR REPLACE FUNCTION public.shopify_pending_pos_work()
RETURNS TABLE(pending_orders boolean, pending_refunds boolean)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'public'
AS $$
  SELECT
    EXISTS (
      SELECT 1 FROM sales s
      JOIN shopify_connections sc ON sc.business_id = s.business_id
      WHERE sc.pos_orders_enabled AND s.created_at >= sc.pos_orders_since
        AND s.shopify_order_gid IS NULL AND s.shopify_order_attempts < 5
        AND (
          COALESCE(s.shopify_order_status, 'pending') = 'pending'
          OR (s.shopify_order_status = 'sending' AND s.shopify_order_claimed_at < now() - interval '10 minutes')
        )
    ) OR EXISTS (
      SELECT 1 FROM sale_corrections c
      JOIN sales s ON s.id = c.sale_id
      JOIN shopify_connections sc ON sc.business_id = c.business_id
      WHERE sc.pos_orders_enabled AND c.field = 'payment'
        AND s.shopify_order_gid IS NOT NULL AND c.shopify_note_attempts < 5
        AND (
          c.shopify_note_status = 'pending'
          OR (c.shopify_note_status = 'sending' AND c.shopify_note_claimed_at < now() - interval '10 minutes')
        )
    ),
    EXISTS (
      SELECT 1 FROM sale_returns r
      JOIN sales s ON s.id = r.sale_id
      JOIN shopify_connections sc ON sc.business_id = r.business_id
      WHERE sc.pos_orders_enabled
        AND r.shopify_refund_gid IS NULL AND r.shopify_refund_attempts < 5
        AND r.shopify_refund_status = 'pending'
        AND s.shopify_order_gid IS NOT NULL
    );
$$;
REVOKE ALL ON FUNCTION public.shopify_pending_pos_work() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.shopify_pending_pos_work() TO service_role;

-- 7. Fallos visibles y reintento --------------------------------------------------------------
-- get_shopify_problems (cuerpo de la 0057) más kind 'correccion': el aviso de un pago corregido.
CREATE OR REPLACE FUNCTION public.get_shopify_problems(_business_id uuid)
RETURNS TABLE(kind text, state text, record_id uuid, reference text, error text, attempts integer, happened_at timestamptz)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'public'
AS $$
BEGIN
  IF NOT (has_min_role(_business_id, 'admin') OR is_super_admin()) THEN
    RAISE EXCEPTION 'Solo un administrador puede ver los envíos a Shopify' USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  SELECT 'venta'::text,
         CASE WHEN s.shopify_order_status = 'failed' THEN 'failed' ELSE 'retrying' END,
         s.id, s.sale_number, s.shopify_order_error, s.shopify_order_attempts, s.created_at
  FROM sales s
  WHERE s.business_id = _business_id AND s.shopify_order_gid IS NULL
    AND (s.shopify_order_status = 'failed' OR (s.shopify_order_attempts > 0 AND s.shopify_order_error IS NOT NULL))
  UNION ALL
  SELECT 'devolucion'::text,
         CASE WHEN r.shopify_refund_status = 'failed' THEN 'failed'
              WHEN s.shopify_order_gid IS NULL AND s.shopify_order_status = 'failed' THEN 'waiting'
              ELSE 'retrying' END,
         r.id, r.return_number,
         CASE WHEN s.shopify_order_gid IS NULL AND s.shopify_order_status = 'failed'
              THEN 'Esperando a que se envíe su venta ' || s.sale_number
              ELSE r.shopify_refund_error END,
         r.shopify_refund_attempts, r.created_at
  FROM sale_returns r
  JOIN sales s ON s.id = r.sale_id
  WHERE r.business_id = _business_id AND r.shopify_refund_gid IS NULL
    AND (r.shopify_refund_status = 'failed'
         OR (r.shopify_refund_attempts > 0 AND r.shopify_refund_error IS NOT NULL)
         OR (s.shopify_order_gid IS NULL AND s.shopify_order_status = 'failed'))
  UNION ALL
  SELECT 'stock'::text, 'failed', q.id,
         COALESCE(p.name || COALESCE(' · ' || v.name, ''), 'Artículo'),
         q.last_error, q.attempts, q.created_at
  FROM shopify_inventory_pushes q
  LEFT JOIN products p ON p.id = q.local_product_id
  LEFT JOIN product_variants v ON v.id = q.local_variant_id
  WHERE q.business_id = _business_id AND q.status = 'failed'
  UNION ALL
  SELECT 'aviso'::text, 'failed', e.id, e.topic, e.message, e.attempts, e.created_at
  FROM integration_webhook_events e
  WHERE e.business_id = _business_id AND e.integration_key = 'shopify' AND e.status = 'error'
  UNION ALL
  SELECT 'stockagile'::text, 'failed', m.id,
         COALESCE(p.name || COALESCE(' · ' || v.name, ''), 'Artículo')
           || ' (' || CASE WHEN m.quantity > 0 THEN '+' ELSE '' END || m.quantity || ')',
         m.last_error, m.attempts, m.created_at
  FROM stockagile_stock_moves m
  LEFT JOIN products p ON p.id = m.local_product_id
  LEFT JOIN product_variants v ON v.id = m.local_variant_id
  WHERE m.business_id = _business_id AND m.status IN ('failed', 'review')
  UNION ALL
  SELECT 'correccion'::text,
         CASE WHEN c.shopify_note_status = 'failed' THEN 'failed' ELSE 'retrying' END,
         c.id, s.sale_number, c.shopify_note_error, c.shopify_note_attempts, c.created_at
  FROM sale_corrections c
  JOIN sales s ON s.id = c.sale_id
  WHERE c.business_id = _business_id AND c.field = 'payment'
    AND (c.shopify_note_status = 'failed'
         OR (c.shopify_note_status IN ('pending', 'sending') AND c.shopify_note_attempts > 0 AND c.shopify_note_error IS NOT NULL))
  ORDER BY 7 DESC
  LIMIT 200;
END;
$$;
REVOKE ALL ON FUNCTION public.get_shopify_problems(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_shopify_problems(uuid) TO authenticated, service_role;

-- retry_shopify_problems (cuerpo de la 0037) más los avisos de pago corregido (cuentan como ventas).
CREATE OR REPLACE FUNCTION public.retry_shopify_problems(_business_id uuid)
RETURNS TABLE(sales_count integer, returns_count integer, stock_count integer, webhooks_count integer)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  _s integer;
  _c integer;
  _r integer;
  _q integer;
  _m integer;
  _w integer;
BEGIN
  IF NOT (has_min_role(_business_id, 'admin') OR is_super_admin()) THEN
    RAISE EXCEPTION 'Solo un administrador puede reintentar los envíos a Shopify' USING ERRCODE = '42501';
  END IF;

  UPDATE sales
  SET shopify_order_status = 'pending', shopify_order_attempts = 0, shopify_order_claimed_at = NULL
  WHERE business_id = _business_id AND shopify_order_gid IS NULL AND shopify_order_status = 'failed';
  GET DIAGNOSTICS _s = ROW_COUNT;

  UPDATE sale_corrections
  SET shopify_note_status = 'pending', shopify_note_attempts = 0, shopify_note_claimed_at = NULL
  WHERE business_id = _business_id AND field = 'payment' AND shopify_note_status = 'failed';
  GET DIAGNOSTICS _c = ROW_COUNT;

  UPDATE sale_returns
  SET shopify_refund_status = 'pending', shopify_refund_attempts = 0
  WHERE business_id = _business_id AND shopify_refund_gid IS NULL AND shopify_refund_status = 'failed';
  GET DIAGNOSTICS _r = ROW_COUNT;

  UPDATE shopify_inventory_pushes
  SET status = 'pending', attempts = 0
  WHERE business_id = _business_id AND status = 'failed';
  GET DIAGNOSTICS _q = ROW_COUNT;

  UPDATE stockagile_stock_moves
  SET status = 'pending', attempts = 0, claimed_at = NULL
  WHERE business_id = _business_id AND status = 'failed';
  GET DIAGNOSTICS _m = ROW_COUNT;

  UPDATE integration_webhook_events
  SET status = 'retrying', attempts = 0, next_attempt_at = now()
  WHERE business_id = _business_id AND integration_key = 'shopify' AND status = 'error';
  GET DIAGNOSTICS _w = ROW_COUNT;

  RETURN QUERY SELECT _s + _c, _r, _q + _m, _w;
END;
$$;
REVOKE ALL ON FUNCTION public.retry_shopify_problems(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.retry_shopify_problems(uuid) TO authenticated, service_role;
