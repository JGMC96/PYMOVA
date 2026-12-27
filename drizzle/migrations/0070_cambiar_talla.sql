-- 0070 · TPV: «Cambiar talla» en un solo paso desde el Historial (plan
-- 2026-12-27_plan_cambio_talla.md, aprobado por el usuario el 27/12/2026: «Sí, apruébalo»).
--
-- Hoy un cambio de talla son dos pasos (devolver a vale y cobrar la talla nueva con el vale). Con
-- create_size_exchange es uno: en una sola transacción, una devolución del par viejo y una venta
-- del nuevo, enlazadas.
--
-- · Stock: por los mismos caminos que una devolución y una venta del TPV (docs/STOCK.md). La RPC
--   inserta en sale_return_items y en sale_items, y disparan los triggers de siempre: +1 de la
--   talla devuelta (si se repone) en PYMOVA, en la cola de Shopify y en Stockagile; −1 de la nueva
--   en PYMOVA y en la cola de Shopify (Stockagile lo resta al leer el pedido). Ningún trigger nuevo.
-- · Dinero: lo que paga la talla nueva con el valor del par devuelto es la forma de pago
--   «exchange» (no es dinero: no cuenta en el cajón ni en el datáfono). La diferencia va con su
--   forma de pago (si la talla nueva cuesta más) o, dentro de la misma devolución, con su forma de
--   reembolso (si cuesta menos). sale_returns.exchange_credit guarda la parte de la devolución que
--   es crédito; el efectivo esperado, el resumen del cierre y los informes la restan.
-- · Shopify (revisión del chat de Shopify, punto 1): el reparto del valor devuelto por forma de pago
--   se calcula aquí una sola vez y se guarda (sale_returns.exchange_allocation, sales.exchange_allocation);
--   shopify-pos-refund y shopify-pos-order lo usan tal cual.
-- · Las columnas de enlace no llevan clave foránea a propósito: una segunda relación entre sales y
--   sale_returns haría ambiguas las lecturas con «sales(...)» y «sale_returns(...)» de la app y de las
--   funciones. Las rellena solo esta RPC.
-- · Plazo: business_settings.pos_exchange_days (30 por defecto). Pasado, hace falta el PIN de un
--   encargado (acción nueva 'late_exchange', con el permiso «Cerrar caja»). No bloquea.
--
-- create_sale_with_items y create_sale_return no cambian: siguen rechazando «exchange».
-- Aditiva e idempotente.

-- 1. Columnas ---------------------------------------------------------------------------------
ALTER TABLE public.business_settings ADD COLUMN IF NOT EXISTS pos_exchange_days integer NOT NULL DEFAULT 30;
ALTER TABLE public.business_settings DROP CONSTRAINT IF EXISTS business_settings_pos_exchange_days_check;
ALTER TABLE public.business_settings ADD CONSTRAINT business_settings_pos_exchange_days_check
  CHECK (pos_exchange_days BETWEEN 1 AND 365);

ALTER TABLE public.sales ADD COLUMN IF NOT EXISTS exchange_return_id uuid;
ALTER TABLE public.sales ADD COLUMN IF NOT EXISTS exchange_allocation jsonb;
ALTER TABLE public.sale_returns ADD COLUMN IF NOT EXISTS exchange_sale_id uuid;
ALTER TABLE public.sale_returns ADD COLUMN IF NOT EXISTS exchange_credit numeric(12,2) NOT NULL DEFAULT 0;
ALTER TABLE public.sale_returns ADD COLUMN IF NOT EXISTS exchange_allocation jsonb;
CREATE INDEX IF NOT EXISTS sales_exchange_return_idx ON public.sales (exchange_return_id) WHERE exchange_return_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS sale_returns_exchange_sale_idx ON public.sale_returns (exchange_sale_id) WHERE exchange_sale_id IS NOT NULL;

-- 2. «exchange» como forma de pago (solo la escribe create_size_exchange) ----------------------
ALTER TABLE public.sales DROP CONSTRAINT IF EXISTS sales_payment_method_check;
ALTER TABLE public.sales ADD CONSTRAINT sales_payment_method_check
  CHECK (payment_method IN ('cash', 'card', 'transfer', 'store_credit', 'mixed', 'gift_card', 'exchange'));
ALTER TABLE public.sale_payments DROP CONSTRAINT IF EXISTS sale_payments_method_check;
ALTER TABLE public.sale_payments ADD CONSTRAINT sale_payments_method_check
  CHECK (method IN ('cash', 'card', 'transfer', 'gift_card', 'exchange'));

-- 3. PIN de encargado para un cambio fuera de plazo ---------------------------------------------
ALTER TABLE public.pos_authorizations DROP CONSTRAINT IF EXISTS pos_authorizations_action_check;
ALTER TABLE public.pos_authorizations ADD CONSTRAINT pos_authorizations_action_check
  CHECK (action IN ('discount', 'return', 'close_register', 'adjust_stock', 'cash_movement', 'late_exchange'));

-- authorize_action (cuerpo de la 0059 más 'late_exchange')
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
  IF _action IS NULL OR _action NOT IN ('discount', 'return', 'close_register', 'adjust_stock', 'cash_movement', 'late_exchange') THEN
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

-- 4. Reparto del valor devuelto por forma de pago ------------------------------------------------
-- Mismo orden que el reparto de reembolsos de Shopify (planRefundTransactions): primero la forma
-- preferida, el dinero antes que el vale y, a igualdad, la tarjeta antes que el efectivo.

-- Suma un importe a una forma de pago en un objeto {forma: importe}.
CREATE OR REPLACE FUNCTION public.exchange_cap_add(_cap jsonb, _method text, _amount numeric)
RETURNS jsonb
LANGUAGE sql
IMMUTABLE
SET search_path TO 'public'
AS $$
  SELECT jsonb_set(COALESCE(_cap, '{}'::jsonb), ARRAY[_method],
    to_jsonb(ROUND(COALESCE((_cap->>_method)::numeric, 0) + COALESCE(_amount, 0), 2)));
$$;
REVOKE ALL ON FUNCTION public.exchange_cap_add(jsonb, text, numeric) FROM PUBLIC, anon, authenticated;

-- Reparte un importe entre las formas de pago de _cap ({forma: disponible}) → [{method, amount}].
-- Si no llega, lo que falta va a la forma preferida o, sin ella, a la primera (Shopify lo
-- repartirá entre los cobros que tenga el pedido).
CREATE OR REPLACE FUNCTION public.exchange_split(_cap jsonb, _amount numeric, _preferred text)
RETURNS jsonb
LANGUAGE plpgsql
IMMUTABLE
SET search_path TO 'public'
AS $$
DECLARE
  _left numeric := ROUND(COALESCE(_amount, 0), 2);
  _out jsonb := '{}'::jsonb;
  _order text[] := '{}';
  _r record;
  _take numeric;
  _first text;
BEGIN
  FOR _r IN
    SELECT e.key AS m, ROUND(e.value::numeric, 2) AS a
    FROM jsonb_each_text(COALESCE(_cap, '{}'::jsonb)) e
    ORDER BY (e.key = 'store_credit'), (e.key = COALESCE(_preferred, '')) DESC, (e.key = 'card') DESC, e.key
  LOOP
    _first := COALESCE(_first, _r.m);
    EXIT WHEN _left <= 0;
    _take := LEAST(GREATEST(_r.a, 0), _left);
    IF _take > 0 THEN
      _out := exchange_cap_add(_out, _r.m, _take);
      _order := _order || _r.m;
      _left := _left - _take;
    END IF;
  END LOOP;
  IF _left > 0 THEN
    _first := COALESCE(_preferred, _first, 'cash');
    _out := exchange_cap_add(_out, _first, _left);
    IF NOT _first = ANY (_order) THEN _order := _order || _first; END IF;
  END IF;
  RETURN COALESCE((
    SELECT jsonb_agg(jsonb_build_object('method', o.m, 'amount', (_out->>o.m)::numeric) ORDER BY o.i)
    FROM unnest(_order) WITH ORDINALITY AS o(m, i)
  ), '[]'::jsonb);
END;
$$;
REVOKE ALL ON FUNCTION public.exchange_split(jsonb, numeric, text) FROM PUBLIC, anon, authenticated;

-- Lista [{method, amount}] → objeto {forma: importe}.
CREATE OR REPLACE FUNCTION public.exchange_plan_cap(_plan jsonb)
RETURNS jsonb
LANGUAGE sql
IMMUTABLE
SET search_path TO 'public'
AS $$
  SELECT COALESCE(jsonb_object_agg(t.m, t.a), '{}'::jsonb)
  FROM (
    SELECT e->>'method' AS m, ROUND(SUM((e->>'amount')::numeric), 2) AS a
    FROM jsonb_array_elements(COALESCE(_plan, '[]'::jsonb)) e
    GROUP BY 1
  ) t;
$$;
REVOKE ALL ON FUNCTION public.exchange_plan_cap(jsonb) FROM PUBLIC, anon, authenticated;

-- Lo que queda por reembolsar de una venta en cada forma de pago: lo cobrado (las formas de pago,
-- el vale y, si la venta fue un cambio, su reparto) menos lo de sus devoluciones anteriores.
CREATE OR REPLACE FUNCTION public.sale_refund_capacity(_sale_id uuid, _exclude_return uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SET search_path TO 'public'
AS $$
DECLARE
  _cap jsonb := '{}'::jsonb;
  _s sales%ROWTYPE;
  _r record;
  _e jsonb;
  _plan jsonb;
BEGIN
  SELECT * INTO _s FROM sales s WHERE s.id = _sale_id;
  IF NOT FOUND THEN RETURN _cap; END IF;
  FOR _e IN SELECT * FROM jsonb_array_elements(COALESCE(_s.exchange_allocation, '[]'::jsonb)) LOOP
    _cap := exchange_cap_add(_cap, _e->>'method', (_e->>'amount')::numeric);
  END LOOP;
  FOR _r IN SELECT sp.method, sp.amount FROM sale_payments sp WHERE sp.sale_id = _sale_id AND sp.method <> 'exchange' LOOP
    _cap := exchange_cap_add(_cap, _r.method, _r.amount);
  END LOOP;
  IF COALESCE(_s.voucher_amount, 0) > 0 THEN
    _cap := exchange_cap_add(_cap, 'store_credit', _s.voucher_amount);
  END IF;
  FOR _r IN
    SELECT r.refund_method, r.total, r.exchange_allocation
    FROM sale_returns r
    WHERE r.sale_id = _sale_id AND r.id IS DISTINCT FROM _exclude_return
    ORDER BY r.created_at, r.id
  LOOP
    _plan := COALESCE(_r.exchange_allocation, exchange_split(_cap, _r.total, _r.refund_method));
    FOR _e IN SELECT * FROM jsonb_array_elements(_plan) LOOP
      _cap := jsonb_set(_cap, ARRAY[_e->>'method'],
        to_jsonb(GREATEST(ROUND(COALESCE((_cap->>(_e->>'method'))::numeric, 0) - (_e->>'amount')::numeric, 2), 0)));
    END LOOP;
  END LOOP;
  RETURN _cap;
END;
$$;
REVOKE ALL ON FUNCTION public.sale_refund_capacity(uuid, uuid) FROM PUBLIC, anon, authenticated;

-- 5. Cambiar talla ------------------------------------------------------------------------------
-- _lines: [{sale_item_id, quantity, new_variant_id, keep_price}]. keep_price: el encargado deja la
-- talla nueva al precio pagado si sale más cara (descuento, con su PIN si hace falta).
-- _difference_method: si la talla nueva cuesta más, cómo se cobra (cash o card); si cuesta menos,
-- cómo se devuelve (cash, card o store_credit). _expected_difference: la que enseña el TPV.
CREATE OR REPLACE FUNCTION public.create_size_exchange(
  _business_id uuid,
  _sale_id uuid,
  _lines jsonb,
  _restock boolean DEFAULT true,
  _difference_method text DEFAULT NULL,
  _expected_difference numeric DEFAULT NULL,
  _cash_received numeric DEFAULT NULL,
  _seller_session_id uuid DEFAULT NULL,
  _authorization_id uuid DEFAULT NULL,
  _late_authorization_id uuid DEFAULT NULL,
  _price_authorization_id uuid DEFAULT NULL,
  _reason text DEFAULT NULL
)
RETURNS TABLE(return_id uuid, return_number text, sale_id uuid, sale_number text, difference numeric)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
#variable_conflict use_column
DECLARE
  _sale sales%ROWTYPE;
  _seller uuid;
  _requires boolean;
  _can_return boolean;
  _can_close boolean;
  _max_pct numeric;
  _days integer;
  _authorizer uuid;
  _late_authorizer uuid;
  _price_authorizer uuid;
  _register_id uuid;
  _line jsonb;
  _si sale_items%ROWTYPE;
  _seen uuid[] := '{}';
  _qty numeric;
  _already numeric;
  _unit_net numeric;
  _credit_line numeric;
  _new_vid uuid;
  _new_price numeric;
  _new_name text;
  _new_product uuid;
  _new_active boolean;
  _new_cost numeric;
  _pct numeric;
  _gross numeric;
  _net numeric;
  _kept boolean := false;
  _old_total numeric := 0;
  _new_total numeric := 0;
  _new_gross numeric := 0;
  _new_discount numeric := 0;
  _ret_lines jsonb := '[]'::jsonb;
  _sale_lines jsonb := '[]'::jsonb;
  _diff numeric;
  _owed numeric := 0;
  _charge numeric := 0;
  _credit numeric;
  _change numeric;
  _return_id uuid;
  _return_number text;
  _new_sale_id uuid;
  _new_number text;
  _tax_rate numeric;
  _subtotal numeric;
  _tax numeric;
  _voucher_id uuid;
  _refund_plan jsonb;
  _credit_plan jsonb;
  _taken jsonb;
BEGIN
  IF NOT is_member_of_business(_business_id) THEN
    RAISE EXCEPTION 'No tienes permiso para registrar cambios en este negocio' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO _sale FROM sales s WHERE s.id = _sale_id AND s.business_id = _business_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Venta no encontrada' USING ERRCODE = '42501';
  END IF;
  IF _lines IS NULL OR jsonb_typeof(_lines) <> 'array' OR jsonb_array_length(_lines) = 0 THEN
    RAISE EXCEPTION 'Elige al menos un par para cambiar' USING ERRCODE = '22023';
  END IF;
  _restock := COALESCE(_restock, true);

  -- El cambio va a nombre de quien lo hace (PIN), como una devolución.
  IF _seller_session_id IS NOT NULL THEN
    _seller := seller_from_session(_business_id, _seller_session_id);
  ELSE
    _seller := default_seller_employee(_business_id);
  END IF;
  _requires := _seller IS NOT NULL AND business_requires_seller(_business_id);
  IF _requires THEN
    SELECT p.can_return, p.can_close_register, p.max_discount_pct INTO _can_return, _can_close, _max_pct
    FROM employee_effective_permissions(_seller) p;
    -- Sin permiso de devoluciones, lo autoriza alguien que lo tenga.
    IF NOT COALESCE(_can_return, false) THEN
      IF _authorization_id IS NULL THEN
        RAISE EXCEPTION 'Necesita autorización: esta persona no puede hacer devoluciones' USING ERRCODE = '42501';
      END IF;
      _authorizer := consume_authorization(_business_id, _authorization_id, 'return', NULL);
    END IF;
  END IF;

  -- Plazo: pasado, avisa y pide el PIN de un encargado. No bloquea.
  SELECT bs.pos_exchange_days INTO _days FROM business_settings bs WHERE bs.business_id = _business_id;
  _days := COALESCE(_days, 30);
  IF _requires AND _sale.created_at < now() - make_interval(days => _days) AND NOT COALESCE(_can_close, false) THEN
    IF _late_authorization_id IS NULL THEN
      RAISE EXCEPTION 'Necesita autorización: el ticket tiene más de % días', _days USING ERRCODE = '42501';
    END IF;
    _late_authorizer := consume_authorization(_business_id, _late_authorization_id, 'late_exchange', NULL);
  END IF;

  -- Un cambio es una venta: siempre con la caja abierta (0069), también sin diferencia.
  SELECT c.id INTO _register_id
  FROM cash_register_sessions c
  WHERE c.business_id = _business_id AND c.status = 'open'
  LIMIT 1;
  IF _register_id IS NULL THEN
    RAISE EXCEPTION 'La caja está cerrada: ábrela para hacer el cambio' USING ERRCODE = '22023';
  END IF;

  FOR _line IN SELECT * FROM jsonb_array_elements(_lines) LOOP
    _qty := NULLIF(_line->>'quantity', '')::numeric;
    IF _qty IS NULL OR _qty <= 0 OR _qty <> trunc(_qty) THEN
      RAISE EXCEPTION 'Indica cuántos pares se cambian' USING ERRCODE = '22023';
    END IF;
    SELECT * INTO _si FROM sale_items si
    WHERE si.id = NULLIF(_line->>'sale_item_id', '')::uuid AND si.sale_id = _sale_id
    FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Línea de venta no encontrada' USING ERRCODE = '22023';
    END IF;
    IF _si.id = ANY (_seen) THEN
      RAISE EXCEPTION 'Cada línea de la venta solo puede aparecer una vez en el cambio' USING ERRCODE = '22023';
    END IF;
    _seen := _seen || _si.id;
    IF _si.variant_id IS NULL OR _si.product_id IS NULL THEN
      RAISE EXCEPTION 'Solo se pueden cambiar artículos con talla: "%"', _si.product_name USING ERRCODE = '22023';
    END IF;
    SELECT COALESCE(SUM(ri.quantity), 0) INTO _already FROM sale_return_items ri WHERE ri.sale_item_id = _si.id;
    IF _already + _qty > _si.quantity THEN
      RAISE EXCEPTION 'No puedes cambiar más unidades de "%" de las vendidas (% pendientes)',
        _si.product_name, _si.quantity - _already USING ERRCODE = '22023';
    END IF;

    -- Valor del par devuelto: lo cobrado por unidad, igual que create_sale_return.
    _unit_net := COALESCE(_si.total, _si.quantity * _si.unit_price) / _si.quantity;
    _credit_line := ROUND((_already + _qty) * _unit_net, 2) - ROUND(_already * _unit_net, 2);

    _new_vid := NULLIF(_line->>'new_variant_id', '')::uuid;
    SELECT pv.price, p.name || ' · ' || pv.name, pv.product_id, pv.is_active, COALESCE(pv.cost_price, p.cost_price)
    INTO _new_price, _new_name, _new_product, _new_active, _new_cost
    FROM product_variants pv
    JOIN products p ON p.id = pv.product_id
    WHERE pv.id = _new_vid AND pv.business_id = _business_id AND p.business_id = _business_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'La talla nueva no pertenece a este negocio' USING ERRCODE = '42501';
    END IF;
    IF NOT COALESCE(_new_active, false) THEN
      RAISE EXCEPTION 'La talla "%" no está activa', _new_name USING ERRCODE = '22023';
    END IF;
    IF _new_product <> _si.product_id THEN
      RAISE EXCEPTION 'Solo se puede cambiar por otra talla del mismo modelo' USING ERRCODE = '22023';
    END IF;
    -- La misma talla solo si el par vuelve defectuoso (no se repone): con reposición sumaría y
    -- restaría lo mismo (revisión de Shopify, punto 3).
    IF _new_vid = _si.variant_id AND _restock THEN
      RAISE EXCEPTION 'Es la misma talla: si el par está defectuoso, márcalo como no repuesto' USING ERRCODE = '22023';
    END IF;

    -- Precio de hoy de la talla nueva, con el mismo descuento (%) que tenía el par devuelto.
    _pct := CASE WHEN _si.quantity * _si.unit_price > 0
      THEN LEAST(GREATEST(COALESCE(_si.discount, 0) / (_si.quantity * _si.unit_price), 0), 1) ELSE 0 END;
    _gross := ROUND(_qty * COALESCE(_new_price, 0), 2);
    _net := ROUND(_gross * (1 - _pct), 2);
    -- El encargado puede dejarla al precio pagado si sale más cara.
    IF COALESCE((_line->>'keep_price')::boolean, false) AND _net > _credit_line THEN
      _net := _credit_line;
      _kept := true;
    END IF;

    _old_total := _old_total + _credit_line;
    _new_total := _new_total + _net;
    _new_gross := _new_gross + _gross;
    _new_discount := _new_discount + (_gross - _net);
    _ret_lines := _ret_lines || jsonb_build_object(
      'sale_item_id', _si.id, 'product_id', _si.product_id, 'variant_id', _si.variant_id,
      'product_name', _si.product_name, 'quantity', _qty, 'unit_price', _si.unit_price,
      'total', _credit_line, 'unit_cost', _si.unit_cost);
    _sale_lines := _sale_lines || jsonb_build_object(
      'product_id', _new_product, 'variant_id', _new_vid, 'product_name', _new_name, 'quantity', _qty,
      'unit_price', _new_price, 'discount', _gross - _net, 'total', _net, 'unit_cost', _new_cost);
  END LOOP;

  _old_total := ROUND(_old_total, 2);
  _new_total := ROUND(_new_total, 2);
  _new_discount := ROUND(_new_discount, 2);
  _diff := ROUND(_new_total - _old_total, 2);
  IF _expected_difference IS NOT NULL AND abs(_diff - _expected_difference) > 0.01 THEN
    RAISE EXCEPTION 'La diferencia ha cambiado: ahora es de % €. Revisa el cambio', _diff USING ERRCODE = '22023';
  END IF;

  -- Dejar el precio pagado es un descuento: por encima del máximo de quien atiende, con PIN.
  IF _kept AND _requires AND _new_gross > 0 THEN
    IF ROUND(_new_discount / _new_gross * 100, 2) > COALESCE(_max_pct, 0) THEN
      IF _price_authorization_id IS NULL THEN
        RAISE EXCEPTION 'Necesita autorización: dejar el precio pagado es un descuento del % %%',
          ROUND(_new_discount / _new_gross * 100, 2) USING ERRCODE = '42501';
      END IF;
      _price_authorizer := consume_authorization(_business_id, _price_authorization_id, 'discount',
        ROUND(_new_discount / _new_gross * 100, 2));
    END IF;
  END IF;

  IF _diff > 0 THEN
    _charge := _diff;
    IF _difference_method IS NULL OR _difference_method NOT IN ('cash', 'card') THEN
      RAISE EXCEPTION 'Indica cómo se cobra la diferencia: efectivo o tarjeta' USING ERRCODE = '22023';
    END IF;
    IF _difference_method = 'cash' AND _cash_received IS NOT NULL THEN
      IF _cash_received < _charge THEN
        RAISE EXCEPTION 'El efectivo recibido es menor que la diferencia' USING ERRCODE = '22023';
      END IF;
      _change := ROUND(_cash_received - _charge, 2);
    END IF;
  ELSIF _diff < 0 THEN
    -- La diferencia a favor del cliente va dentro de la misma devolución (revisión de Shopify,
    -- punto 2), nunca a la tarjeta regalo (punto 4).
    _owed := -_diff;
    IF _difference_method IS NULL OR _difference_method NOT IN ('cash', 'card', 'store_credit') THEN
      RAISE EXCEPTION 'Indica cómo se devuelve la diferencia: efectivo, tarjeta o vale' USING ERRCODE = '22023';
    END IF;
  END IF;
  _credit := LEAST(_old_total, _new_total);

  -- Devolución del par viejo (como create_sale_return).
  _return_number := 'DEV-' || LPAD(next_document_number(_business_id, 'return')::text, 6, '0');
  INSERT INTO sale_returns (
    business_id, sale_id, return_number, reason, refund_method, restock, created_by, register_session_id,
    seller_employee_id, authorized_by_employee_id, exchange_credit
  ) VALUES (
    _business_id, _sale_id, _return_number, COALESCE(NULLIF(btrim(COALESCE(_reason, '')), ''), 'Cambio de talla'),
    CASE WHEN _owed > 0 THEN _difference_method ELSE 'exchange' END, _restock, auth.uid(), _register_id,
    _seller, COALESCE(_late_authorizer, _authorizer), _credit
  )
  RETURNING id INTO _return_id;

  PERFORM set_config('app.stock_source', 'return', true);
  PERFORM set_config('app.stock_ref', _return_id::text, true);
  FOR _line IN SELECT * FROM jsonb_array_elements(_ret_lines) LOOP
    INSERT INTO sale_return_items (
      return_id, sale_item_id, product_id, variant_id, product_name, quantity, unit_price, total, unit_cost
    ) VALUES (
      _return_id, (_line->>'sale_item_id')::uuid, (_line->>'product_id')::uuid, (_line->>'variant_id')::uuid,
      _line->>'product_name', (_line->>'quantity')::numeric, (_line->>'unit_price')::numeric,
      (_line->>'total')::numeric, NULLIF(_line->>'unit_cost', '')::numeric
    );
    -- +1 de la talla devuelta solo si se repone (revisión de Shopify, punto 3). La cola de Shopify
    -- y el movimiento de Stockagile los ponen los triggers de sale_return_items.
    IF _restock THEN
      UPDATE product_variants pv SET stock_quantity = pv.stock_quantity + (_line->>'quantity')::numeric::integer, updated_at = now()
      WHERE pv.id = (_line->>'variant_id')::uuid;
    END IF;
  END LOOP;
  PERFORM set_config('app.stock_source', '', true);
  PERFORM set_config('app.stock_ref', '', true);
  UPDATE sale_returns sr SET total = _old_total WHERE sr.id = _return_id;

  -- Diferencia devuelta en vale de tienda: un vale por esa diferencia, con caducidad de un año.
  IF _owed > 0 AND _difference_method = 'store_credit' THEN
    INSERT INTO store_vouchers (
      business_id, code, initial_amount, balance, expires_at, client_id, source_return_id,
      origin, created_by, created_by_employee_id
    ) VALUES (
      _business_id, generate_store_voucher_code(_business_id), _owed, _owed, now() + interval '1 year',
      _sale.client_id, _return_id, 'return', auth.uid(), _seller
    )
    RETURNING id INTO _voucher_id;
    INSERT INTO store_voucher_movements (business_id, voucher_id, kind, amount, balance_after, return_id, employee_id, created_by)
    VALUES (_business_id, _voucher_id, 'issue', _owed, _owed, _return_id, _seller, auth.uid());
  END IF;

  -- Venta de la talla nueva (IVA incluido, como create_sale_with_items).
  SELECT COALESCE(bs.tax_rate, 21) INTO _tax_rate FROM business_settings bs WHERE bs.business_id = _business_id;
  _tax_rate := COALESCE(_tax_rate, 21);
  _subtotal := ROUND(_new_total / (1 + _tax_rate / 100), 2);
  _tax := ROUND(_new_total - _subtotal, 2);
  _new_number := generate_sale_number(_business_id);
  INSERT INTO sales (
    business_id, sale_number, client_id, subtotal, tax, total, discount, tip, cash_received, change_given,
    register_session_id, payment_method, notes, created_by, seller_employee_id, authorized_by_employee_id,
    voucher_amount, exchange_return_id
  ) VALUES (
    _business_id, _new_number, _sale.client_id, _subtotal, _tax, _new_total, _new_discount, 0,
    CASE WHEN _charge > 0 AND _difference_method = 'cash' THEN _cash_received END,
    CASE WHEN _charge > 0 AND _difference_method = 'cash' THEN _change END,
    _register_id, CASE WHEN _charge > 0 THEN 'mixed' ELSE 'exchange' END,
    'Cambio de talla del ticket ' || _sale.sale_number, auth.uid(), _seller, _price_authorizer, 0, _return_id
  )
  RETURNING id INTO _new_sale_id;

  IF _credit > 0 THEN
    INSERT INTO sale_payments (business_id, sale_id, method, amount)
    VALUES (_business_id, _new_sale_id, 'exchange', _credit);
  END IF;
  IF _charge > 0 THEN
    INSERT INTO sale_payments (business_id, sale_id, method, amount, cash_received, change_given)
    VALUES (_business_id, _new_sale_id, _difference_method, _charge,
      CASE WHEN _difference_method = 'cash' THEN _cash_received END,
      CASE WHEN _difference_method = 'cash' THEN _change END);
  END IF;

  -- El −1 de la talla nueva (con su comprobación de stock) y su envío a Shopify los ponen los
  -- triggers de sale_items. Si no queda stock, falla aquí y no se guarda nada.
  INSERT INTO sale_items (sale_id, product_id, variant_id, product_name, quantity, unit_price, discount, total, unit_cost)
  SELECT _new_sale_id, (l->>'product_id')::uuid, (l->>'variant_id')::uuid, l->>'product_name',
         (l->>'quantity')::numeric, (l->>'unit_price')::numeric, (l->>'discount')::numeric,
         (l->>'total')::numeric, NULLIF(l->>'unit_cost', '')::numeric
  FROM jsonb_array_elements(_sale_lines) AS l;

  -- Reparto por forma de pago, una sola vez (revisión de Shopify, punto 1):
  -- · devolución: el valor devuelto entre las formas de pago del ticket (lo que reembolsa Shopify);
  -- · venta: la parte que paga la talla nueva (lo mismo menos la diferencia devuelta).
  _refund_plan := exchange_split(sale_refund_capacity(_sale_id, _return_id), _old_total,
    CASE WHEN _owed > 0 THEN _difference_method END);
  IF _owed > 0 THEN
    _taken := exchange_split(exchange_plan_cap(_refund_plan), _owed, _difference_method);
    SELECT COALESCE(jsonb_agg(jsonb_build_object('method', e->>'method',
             'amount', ROUND((e->>'amount')::numeric - COALESCE((exchange_plan_cap(_taken)->>(e->>'method'))::numeric, 0), 2))
             ORDER BY n), '[]'::jsonb)
    INTO _credit_plan
    FROM jsonb_array_elements(_refund_plan) WITH ORDINALITY AS t(e, n)
    WHERE ROUND((e->>'amount')::numeric - COALESCE((exchange_plan_cap(_taken)->>(e->>'method'))::numeric, 0), 2) > 0;
  ELSE
    _credit_plan := exchange_split(exchange_plan_cap(_refund_plan), _credit, NULL);
  END IF;

  UPDATE sale_returns sr SET exchange_sale_id = _new_sale_id, exchange_allocation = _refund_plan WHERE sr.id = _return_id;
  UPDATE sales s SET exchange_allocation = _credit_plan WHERE s.id = _new_sale_id;

  RETURN QUERY SELECT _return_id, _return_number, _new_sale_id, _new_number, _diff;
END;
$$;
REVOKE ALL ON FUNCTION public.create_size_exchange(uuid, uuid, jsonb, boolean, text, numeric, numeric, uuid, uuid, uuid, uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_size_exchange(uuid, uuid, jsonb, boolean, text, numeric, numeric, uuid, uuid, uuid, uuid, text) TO authenticated, service_role;

-- 6. Efectivo esperado en la caja (cuerpo de la 0065 menos el crédito de los cambios) ----------
CREATE OR REPLACE FUNCTION public.register_expected_cash(_session_id uuid)
RETURNS numeric
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  _opening numeric;
  _cash_sales numeric;
  _cash_refunds numeric;
  _movements numeric;
BEGIN
  SELECT c.opening_amount INTO _opening FROM cash_register_sessions c WHERE c.id = _session_id;

  -- Lo pagado con vale no entra en el cajón; de una venta mixta, solo su parte en efectivo.
  SELECT COALESCE(SUM(sale_method_amount(s, 'cash')), 0) INTO _cash_sales
  FROM sales s
  WHERE s.register_session_id = _session_id AND s.payment_method IN ('cash', 'mixed');

  -- 0070: de un cambio de talla, solo sale del cajón la diferencia devuelta (total − crédito).
  SELECT COALESCE(SUM(r.total - COALESCE(r.exchange_credit, 0)), 0) INTO _cash_refunds
  FROM sale_returns r
  WHERE r.register_session_id = _session_id AND r.refund_method = 'cash';

  SELECT COALESCE(SUM(CASE WHEN m.movement_type = 'cash_in' THEN m.amount ELSE -m.amount END), 0) INTO _movements
  FROM cash_movements m
  WHERE m.register_session_id = _session_id AND m.voided_at IS NULL;

  RETURN ROUND(_opening + _cash_sales - _cash_refunds + _movements, 2);
END;
$$;
REVOKE ALL ON FUNCTION public.register_expected_cash(uuid) FROM PUBLIC, anon, authenticated;

-- 7. Resumen del cierre (cuerpo de la 0065; el crédito de los cambios, en «Cambio») ------------
CREATE OR REPLACE FUNCTION public.get_register_summary(_session_id uuid, _seller_session_ids uuid[] DEFAULT NULL)
RETURNS TABLE(
  payment_method text,
  sales_count bigint,
  total_amount numeric,
  refunds_count bigint,
  refunds_amount numeric
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  _business_id uuid;
  _status text;
  _visible boolean;
BEGIN
  SELECT c.business_id, c.status INTO _business_id, _status FROM cash_register_sessions c WHERE c.id = _session_id;
  IF _business_id IS NULL OR NOT is_member_of_business(_business_id) THEN
    RAISE EXCEPTION 'No tienes permiso para ver esta caja' USING ERRCODE = '42501';
  END IF;

  _visible := _status <> 'open' OR NOT business_requires_seller(_business_id) OR EXISTS (
    SELECT 1 FROM pos_seller_sessions ps
    CROSS JOIN LATERAL employee_effective_permissions(ps.employee_id) ep
    WHERE ps.id = ANY (COALESCE(_seller_session_ids, '{}'::uuid[]))
      AND ps.business_id = _business_id AND ps.opened_by = auth.uid() AND ps.expires_at > now()
      AND ep.can_close_register
  );

  RETURN QUERY
  -- Cada venta cuenta en su método por lo cobrado fuera del vale, y en «Vale» por lo que
  -- pagó con él (una venta pagada entera con vale solo cuenta en «Vale»).
  WITH p AS (
    SELECT COALESCE(s.payment_method, 'other')::text AS m, s.total + COALESCE(s.tip, 0) - COALESCE(s.voucher_amount, 0) AS t
    FROM sales s
    WHERE s.register_session_id = _session_id AND s.payment_method IS DISTINCT FROM 'mixed'
      AND (COALESCE(s.voucher_amount, 0) = 0 OR s.total + COALESCE(s.tip, 0) - s.voucher_amount > 0)
    UNION ALL
    -- Venta mixta (0065): cuenta en cada forma de pago por su parte.
    SELECT sp.method, sp.amount
    FROM sales s JOIN sale_payments sp ON sp.sale_id = s.id
    WHERE s.register_session_id = _session_id AND s.payment_method = 'mixed'
    UNION ALL
    SELECT 'store_credit', s.voucher_amount
    FROM sales s
    WHERE s.register_session_id = _session_id AND COALESCE(s.voucher_amount, 0) > 0
  ), v AS (
    SELECT p.m, COUNT(*) AS c, SUM(p.t) AS t FROM p GROUP BY 1
  ), d AS (
    -- 0070: de un cambio de talla, lo que paga la talla nueva cuenta en «Cambio» (exchange); en su
    -- forma de reembolso solo la diferencia devuelta. Las demás devoluciones, como antes.
    SELECT x.m, COUNT(*) AS c, SUM(x.t) AS t
    FROM sale_returns r
    CROSS JOIN LATERAL (VALUES
      (COALESCE(r.refund_method, 'other')::text, r.total - COALESCE(r.exchange_credit, 0)),
      ('exchange'::text, COALESCE(r.exchange_credit, 0))
    ) x(m, t)
    WHERE r.register_session_id = _session_id
      AND ((x.m = 'exchange' AND x.t > 0)
        OR (x.m <> 'exchange' AND (x.t <> 0 OR COALESCE(r.exchange_credit, 0) = 0)))
    GROUP BY 1
  )
  SELECT COALESCE(v.m, d.m),
         COALESCE(v.c, 0)::bigint,
         CASE WHEN _visible THEN COALESCE(v.t, 0)::numeric END,
         COALESCE(d.c, 0)::bigint,
         CASE WHEN _visible THEN COALESCE(d.t, 0)::numeric END
  FROM v FULL JOIN d ON d.m = v.m
  ORDER BY 1;
END;
$$;
REVOKE ALL ON FUNCTION public.get_register_summary(uuid, uuid[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_register_summary(uuid, uuid[]) TO authenticated, service_role;

-- 8. Informes de ventas (cuerpo de la 0065; el crédito de los cambios, como forma de pago) -----
CREATE OR REPLACE FUNCTION public.get_sales_report(_business_id uuid, _from date, _to date)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  _tz text;
  _pf date;
  _pt date;
  _result jsonb;
BEGIN
  IF NOT has_business_role(_business_id, 'owner') THEN
    RAISE EXCEPTION 'Solo el propietario puede ver los informes' USING ERRCODE = '42501';
  END IF;
  IF _from IS NULL OR _to IS NULL OR _from > _to THEN
    RAISE EXCEPTION 'Periodo no válido' USING ERRCODE = '22023';
  END IF;
  IF _to - _from > 400 THEN
    RAISE EXCEPTION 'El periodo no puede pasar de 400 días' USING ERRCODE = '22023';
  END IF;

  SELECT COALESCE(NULLIF(b.timezone, ''), 'Europe/Madrid') INTO _tz FROM businesses b WHERE b.id = _business_id;
  BEGIN
    PERFORM now() AT TIME ZONE _tz;
  EXCEPTION WHEN invalid_parameter_value THEN
    _tz := 'Europe/Madrid';
  END;

  -- Mismo periodo un año antes (el 29 de febrero cae en el 28).
  _pf := (_from - interval '1 year')::date;
  _pt := (_to - interval '1 year')::date;

  WITH rng AS (
    SELECT 'cur'::text AS per, _from::timestamp AT TIME ZONE _tz AS a, (_to + 1)::timestamp AT TIME ZONE _tz AS b
    UNION ALL
    SELECT 'prev', _pf::timestamp AT TIME ZONE _tz, (_pt + 1)::timestamp AT TIME ZONE _tz
  ),
  lines AS (
    -- Ventas de PYMOVA
    SELECT r.per, 'pymova'::text AS src, (s.created_at AT TIME ZONE _tz)::date AS d, 'sale'::text AS kind,
           s.total::numeric AS amount, COALESCE(s.seller_employee_id::text, 'none') AS seller_key,
           COALESCE(s.payment_method, 'other')::text AS pay, COALESCE(s.voucher_amount, 0)::numeric AS voucher,
           s.id AS sid
    FROM rng r JOIN sales s ON s.business_id = _business_id AND s.created_at >= r.a AND s.created_at < r.b
    UNION ALL
    -- Devoluciones de PYMOVA (a quien las hizo, por la forma en que se reembolsó)
    SELECT r.per, 'pymova', (x.created_at AT TIME ZONE _tz)::date, 'return',
           -x.total::numeric, COALESCE(x.seller_employee_id::text, 'none'),
           COALESCE(x.refund_method, 'other')::text, -COALESCE(x.exchange_credit, 0)::numeric, NULL::uuid
    FROM rng r JOIN sale_returns x ON x.business_id = _business_id AND x.created_at >= r.a AND x.created_at < r.b
    UNION ALL
    -- Tickets de Stockagile
    SELECT r.per, 'stockagile', (k.sold_at AT TIME ZONE _tz)::date,
           CASE WHEN NOT k.is_return THEN 'sale' WHEN k.total <= 0 THEN 'return' ELSE 'exchange' END,
           k.total::numeric, 'stockagile',
           CASE
             WHEN k.payment_methods IS NULL OR btrim(k.payment_methods) = '' THEN 'none'
             WHEN lower(k.payment_methods) ~ '(metálico|metalico|efectivo|cash)'
              AND lower(k.payment_methods) ~ '(tarjeta|card)' THEN 'cash_card'
             WHEN lower(k.payment_methods) ~ '(metálico|metalico|efectivo|cash)' THEN 'cash'
             WHEN lower(k.payment_methods) ~ '(tarjeta|card)' THEN 'card'
             ELSE 'other'
           END,
           0::numeric, NULL::uuid
    FROM rng r JOIN stockagile_sales k ON k.business_id = _business_id AND NOT k.deleted
      AND k.sold_at >= r.a AND k.sold_at < r.b
  ),
  paylines AS (
    SELECT l.per, l.kind, v.m, v.a
    FROM lines l
    -- 0070: en una devolución de cambio de talla, voucher lleva el crédito en negativo: va a «Cambio».
    CROSS JOIN LATERAL (VALUES (l.pay, l.amount - l.voucher),
      (CASE WHEN l.voucher < 0 THEN 'exchange' ELSE 'store_credit' END, l.voucher)) v(m, a)
    WHERE l.pay <> 'mixed'
      AND ((v.m = l.pay AND (l.voucher = 0 OR v.a > 0 OR (l.voucher < 0 AND v.a <> 0)))
        OR (v.m = 'store_credit' AND l.voucher > 0) OR (v.m = 'exchange' AND l.voucher < 0))
    UNION ALL
    -- Venta mixta (0065): cada forma de pago con su parte; el vale, aparte.
    SELECT l.per, l.kind, sp.method, sp.amount
    FROM lines l JOIN sale_payments sp ON sp.sale_id = l.sid
    WHERE l.pay = 'mixed'
    UNION ALL
    SELECT l.per, l.kind, 'store_credit', l.voucher
    FROM lines l
    WHERE l.pay = 'mixed' AND l.voucher > 0
  ),
  kpi AS (
    SELECT l.per,
           count(*) FILTER (WHERE l.kind = 'sale') AS sales_count,
           COALESCE(sum(l.amount) FILTER (WHERE l.kind = 'sale'), 0) AS sales_total,
           count(*) FILTER (WHERE l.kind = 'return') AS returns_count,
           -COALESCE(sum(l.amount) FILTER (WHERE l.kind = 'return'), 0) AS returns_total,
           count(*) FILTER (WHERE l.kind = 'exchange') AS exchanges_count,
           COALESCE(sum(l.amount) FILTER (WHERE l.kind = 'exchange'), 0) AS exchanges_total,
           COALESCE(sum(l.amount), 0) AS net_total
    FROM lines l GROUP BY l.per
  ),
  kpi_src AS (
    SELECT l.per, l.src,
           count(*) FILTER (WHERE l.kind = 'sale') AS sales_count,
           COALESCE(sum(l.amount) FILTER (WHERE l.kind = 'sale'), 0) AS sales_total,
           COALESCE(sum(l.amount), 0) AS net_total
    FROM lines l GROUP BY l.per, l.src
  ),
  pay AS (
    SELECT p.m,
           count(*) FILTER (WHERE p.per = 'cur' AND p.kind = 'sale') AS cur_count,
           COALESCE(sum(p.a) FILTER (WHERE p.per = 'cur' AND p.kind = 'sale'), 0) AS cur_sales,
           COALESCE(sum(p.a) FILTER (WHERE p.per = 'cur'), 0) AS cur_net,
           count(*) FILTER (WHERE p.per = 'prev' AND p.kind = 'sale') AS prev_count,
           COALESCE(sum(p.a) FILTER (WHERE p.per = 'prev' AND p.kind = 'sale'), 0) AS prev_sales,
           COALESCE(sum(p.a) FILTER (WHERE p.per = 'prev'), 0) AS prev_net
    FROM paylines p GROUP BY p.m
  ),
  sel AS (
    SELECT l.seller_key,
           count(*) FILTER (WHERE l.per = 'cur' AND l.kind = 'sale') AS cur_count,
           COALESCE(sum(l.amount) FILTER (WHERE l.per = 'cur' AND l.kind = 'sale'), 0) AS cur_sales,
           COALESCE(sum(l.amount) FILTER (WHERE l.per = 'cur'), 0) AS cur_net,
           count(*) FILTER (WHERE l.per = 'prev' AND l.kind = 'sale') AS prev_count,
           COALESCE(sum(l.amount) FILTER (WHERE l.per = 'prev' AND l.kind = 'sale'), 0) AS prev_sales,
           COALESCE(sum(l.amount) FILTER (WHERE l.per = 'prev'), 0) AS prev_net
    FROM lines l GROUP BY l.seller_key
  ),
  dayagg AS (
    SELECT CASE WHEN l.per = 'cur' THEN l.d ELSE (l.d + interval '1 year')::date END AS d,
           count(*) FILTER (WHERE l.per = 'cur' AND l.kind = 'sale') AS cur_count,
           COALESCE(sum(l.amount) FILTER (WHERE l.per = 'cur'), 0) AS cur_net,
           count(*) FILTER (WHERE l.per = 'prev' AND l.kind = 'sale') AS prev_count,
           COALESCE(sum(l.amount) FILTER (WHERE l.per = 'prev'), 0) AS prev_net
    FROM lines l GROUP BY 1
  )
  SELECT jsonb_build_object(
    'period', jsonb_build_object('from', _from, 'to', _to),
    'previous', jsonb_build_object('from', _pf, 'to', _pt),
    'current', COALESCE((SELECT to_jsonb(k) - 'per' FROM kpi k WHERE k.per = 'cur'),
      jsonb_build_object('sales_count', 0, 'sales_total', 0, 'returns_count', 0, 'returns_total', 0,
                         'exchanges_count', 0, 'exchanges_total', 0, 'net_total', 0)),
    'prior', COALESCE((SELECT to_jsonb(k) - 'per' FROM kpi k WHERE k.per = 'prev'),
      jsonb_build_object('sales_count', 0, 'sales_total', 0, 'returns_count', 0, 'returns_total', 0,
                         'exchanges_count', 0, 'exchanges_total', 0, 'net_total', 0)),
    'by_source', COALESCE((
      SELECT jsonb_agg(to_jsonb(k) ORDER BY k.src, k.per) FROM kpi_src k), '[]'::jsonb),
    'by_payment', COALESCE((
      SELECT jsonb_agg(to_jsonb(p) ORDER BY p.cur_net DESC, p.prev_net DESC, p.m) FROM pay p), '[]'::jsonb),
    'by_seller', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'seller_key', s.seller_key,
        'name', CASE s.seller_key
                  WHEN 'none' THEN 'Sin vendedor'
                  WHEN 'stockagile' THEN 'Stockagile (sin vendedor)'
                  ELSE public.employee_display_name(s.seller_key::uuid) END,
        'cur_count', s.cur_count, 'cur_sales', s.cur_sales, 'cur_net', s.cur_net,
        'prev_count', s.prev_count, 'prev_sales', s.prev_sales, 'prev_net', s.prev_net)
        ORDER BY s.cur_net DESC, s.prev_net DESC, s.seller_key)
      FROM sel s), '[]'::jsonb),
    'by_day', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'date', g.d::date, 'cur_count', COALESCE(a.cur_count, 0), 'cur_net', COALESCE(a.cur_net, 0),
        'prev_count', COALESCE(a.prev_count, 0), 'prev_net', COALESCE(a.prev_net, 0)) ORDER BY g.d)
      FROM generate_series(_from::timestamp, _to::timestamp, interval '1 day') g(d)
      LEFT JOIN dayagg a ON a.d = g.d::date), '[]'::jsonb)
  ) INTO _result;

  RETURN _result;
END;
$$;
REVOKE ALL ON FUNCTION public.get_sales_report(uuid, date, date) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_sales_report(uuid, date, date) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.get_sales_report_v2(_business_id uuid, _from date, _to date, _channel text DEFAULT 'all')
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  _tz text;
  _pf date;
  _pt date;
  _local_now timestamp;
  _prev_end timestamptz;
  _cut text;
  _see_sellers boolean;
  _result jsonb;
BEGIN
  IF NOT can_see_sales(_business_id) THEN
    RAISE EXCEPTION 'No tienes permiso para ver las ventas' USING ERRCODE = '42501';
  END IF;
  IF _from IS NULL OR _to IS NULL OR _from > _to THEN
    RAISE EXCEPTION 'Periodo no válido' USING ERRCODE = '22023';
  END IF;
  IF _to - _from > 1096 THEN
    RAISE EXCEPTION 'El periodo no puede pasar de 3 años' USING ERRCODE = '22023';
  END IF;
  IF _channel IS NULL OR _channel NOT IN ('all', 'store', 'online') THEN
    RAISE EXCEPTION 'Canal no válido' USING ERRCODE = '22023';
  END IF;
  _see_sellers := has_business_role(_business_id, 'owner');

  SELECT COALESCE(NULLIF(b.timezone, ''), 'Europe/Madrid') INTO _tz FROM businesses b WHERE b.id = _business_id;
  BEGIN
    PERFORM now() AT TIME ZONE _tz;
  EXCEPTION WHEN invalid_parameter_value THEN
    _tz := 'Europe/Madrid';
  END;

  -- Mismo periodo un año antes (el 29 de febrero cae en el 28).
  _pf := (_from - interval '1 year')::date;
  _pt := (_to - interval '1 year')::date;
  _prev_end := (_pt + 1)::timestamp AT TIME ZONE _tz;
  -- «Hoy»: el año anterior solo hasta la misma hora.
  _local_now := now() AT TIME ZONE _tz;
  IF _from = _to AND _to = _local_now::date THEN
    _prev_end := (_pt + _local_now::time) AT TIME ZONE _tz;
    _cut := to_char(_local_now, 'HH24:MI');
  END IF;

  WITH rng AS (
    SELECT 'cur'::text AS per, _from::timestamp AT TIME ZONE _tz AS a, (_to + 1)::timestamp AT TIME ZONE _tz AS b
    UNION ALL
    SELECT 'prev', _pf::timestamp AT TIME ZONE _tz, _prev_end
  ),
  lines AS (
    -- Caja de PYMOVA: ventas
    SELECT r.per, 'store'::text AS ch, 'pymova'::text AS src, (s.created_at AT TIME ZONE _tz)::date AS d,
           'sale'::text AS kind, s.total::numeric AS amount,
           COALESCE(s.seller_employee_id::text, 'none') AS seller_key,
           COALESCE(s.payment_method, 'other')::text AS pay, COALESCE(s.voucher_amount, 0)::numeric AS voucher,
           0::numeric AS shipping, s.id AS sid
    FROM rng r JOIN sales s ON s.business_id = _business_id AND s.created_at >= r.a AND s.created_at < r.b
    UNION ALL
    -- Caja de PYMOVA: devoluciones (a quien las hizo, por la forma en que se reembolsó)
    SELECT r.per, 'store', 'pymova', (x.created_at AT TIME ZONE _tz)::date, 'return', -x.total::numeric,
           COALESCE(x.seller_employee_id::text, 'none'), COALESCE(x.refund_method, 'other')::text,
           -COALESCE(x.exchange_credit, 0)::numeric, 0, NULL::uuid
    FROM rng r JOIN sale_returns x ON x.business_id = _business_id AND x.created_at >= r.a AND x.created_at < r.b
    UNION ALL
    -- Tickets de Stockagile
    SELECT r.per, 'store', 'stockagile', (k.sold_at AT TIME ZONE _tz)::date,
           CASE WHEN NOT k.is_return THEN 'sale' WHEN k.total <= 0 THEN 'return' ELSE 'exchange' END,
           k.total::numeric, 'stockagile',
           CASE
             WHEN k.payment_methods IS NULL OR btrim(k.payment_methods) = '' THEN 'none'
             WHEN lower(k.payment_methods) ~ '(metálico|metalico|efectivo|cash)'
              AND lower(k.payment_methods) ~ '(tarjeta|card)' THEN 'cash_card'
             WHEN lower(k.payment_methods) ~ '(metálico|metalico|efectivo|cash)' THEN 'cash'
             WHEN lower(k.payment_methods) ~ '(tarjeta|card)' THEN 'card'
             ELSE 'other'
           END,
           0, 0, NULL::uuid
    FROM rng r JOIN stockagile_sales k ON k.business_id = _business_id AND NOT k.deleted
      AND k.sold_at >= r.a AND k.sold_at < r.b
    UNION ALL
    -- Pedidos de la web (los que son ventas de la caja de PYMOVA ya están arriba)
    SELECT r.per, 'online', 'shopify', (o.created_at AT TIME ZONE _tz)::date,
           CASE WHEN g.returned THEN 'online_returned' ELSE 'sale' END,
           CASE WHEN g.returned THEN 0 ELSE o.total END::numeric, NULL, 'web', 0,
           CASE WHEN g.returned THEN 0 ELSE o.shipping_cost END::numeric, NULL::uuid
    FROM rng r
    JOIN online_orders o ON o.business_id = _business_id AND o.created_at >= r.a AND o.created_at < r.b
    CROSS JOIN LATERAL (
      SELECT o.status::text = 'returned' OR (o.payment_status = 'refunded' AND o.total <= 0) AS returned
    ) g
    WHERE o.source = 'shopify' AND o.status::text <> 'cancelled' AND o.payment_status IS DISTINCT FROM 'voided'
      AND NOT EXISTS (SELECT 1 FROM sales s WHERE s.business_id = _business_id AND s.shopify_order_gid = o.external_id)
  ),
  f AS (
    SELECT * FROM lines l WHERE _channel = 'all' OR l.ch = _channel
  ),
  kpi AS (
    SELECT p.per,
           count(*) FILTER (WHERE f.kind = 'sale') AS sales_count,
           COALESCE(sum(f.amount) FILTER (WHERE f.kind = 'sale'), 0) AS sales_total,
           count(*) FILTER (WHERE f.kind = 'return') AS returns_count,
           -COALESCE(sum(f.amount) FILTER (WHERE f.kind = 'return'), 0) AS returns_total,
           count(*) FILTER (WHERE f.kind = 'exchange') AS exchanges_count,
           COALESCE(sum(f.amount) FILTER (WHERE f.kind = 'exchange'), 0) AS exchanges_total,
           count(*) FILTER (WHERE f.kind = 'online_returned') AS online_returned_count,
           COALESCE(sum(f.shipping), 0) AS shipping_total,
           COALESCE(sum(f.amount), 0) AS net_total
    FROM (VALUES ('cur'), ('prev')) p(per) LEFT JOIN f ON f.per = p.per
    GROUP BY p.per
  ),
  -- Tienda y online por separado, siempre, aunque se filtre por uno.
  chan AS (
    SELECT c.ch AS channel,
           count(*) FILTER (WHERE l.per = 'cur' AND l.kind = 'sale') AS cur_count,
           COALESCE(sum(l.amount) FILTER (WHERE l.per = 'cur'), 0) AS cur_net,
           COALESCE(sum(l.shipping) FILTER (WHERE l.per = 'cur'), 0) AS cur_shipping,
           count(*) FILTER (WHERE l.per = 'cur' AND l.kind = 'online_returned') AS cur_returned,
           count(*) FILTER (WHERE l.per = 'prev' AND l.kind = 'sale') AS prev_count,
           COALESCE(sum(l.amount) FILTER (WHERE l.per = 'prev'), 0) AS prev_net
    FROM (VALUES ('store'), ('online')) c(ch) LEFT JOIN lines l ON l.ch = c.ch
    GROUP BY c.ch
  ),
  kpi_src AS (
    SELECT f.per, f.src,
           count(*) FILTER (WHERE f.kind = 'sale') AS sales_count,
           COALESCE(sum(f.amount) FILTER (WHERE f.kind = 'sale'), 0) AS sales_total,
           COALESCE(sum(f.amount), 0) AS net_total
    FROM f GROUP BY f.per, f.src
  ),
  paylines AS (
    SELECT l.per, l.kind, v.m, v.a
    FROM f l
    -- 0070: en una devolución de cambio de talla, voucher lleva el crédito en negativo: va a «Cambio».
    CROSS JOIN LATERAL (VALUES (l.pay, l.amount - l.voucher),
      (CASE WHEN l.voucher < 0 THEN 'exchange' ELSE 'store_credit' END, l.voucher)) v(m, a)
    WHERE l.kind <> 'online_returned' AND l.pay <> 'mixed'
      AND ((v.m = l.pay AND (l.voucher = 0 OR v.a > 0 OR (l.voucher < 0 AND v.a <> 0)))
        OR (v.m = 'store_credit' AND l.voucher > 0) OR (v.m = 'exchange' AND l.voucher < 0))
    UNION ALL
    -- Venta mixta (0065): cada forma de pago con su parte; el vale, aparte. En los KPI sigue
    -- contando como una sola venta (una línea en «lines»).
    SELECT l.per, l.kind, sp.method, sp.amount
    FROM f l JOIN sale_payments sp ON sp.sale_id = l.sid
    WHERE l.pay = 'mixed'
    UNION ALL
    SELECT l.per, l.kind, 'store_credit', l.voucher
    FROM f l
    WHERE l.pay = 'mixed' AND l.voucher > 0
  ),
  pay AS (
    SELECT p.m,
           count(*) FILTER (WHERE p.per = 'cur' AND p.kind = 'sale') AS cur_count,
           COALESCE(sum(p.a) FILTER (WHERE p.per = 'cur' AND p.kind = 'sale'), 0) AS cur_sales,
           COALESCE(sum(p.a) FILTER (WHERE p.per = 'cur'), 0) AS cur_net,
           count(*) FILTER (WHERE p.per = 'prev' AND p.kind = 'sale') AS prev_count,
           COALESCE(sum(p.a) FILTER (WHERE p.per = 'prev' AND p.kind = 'sale'), 0) AS prev_sales,
           COALESCE(sum(p.a) FILTER (WHERE p.per = 'prev'), 0) AS prev_net
    FROM paylines p GROUP BY p.m
  ),
  sel AS (
    SELECT f.seller_key,
           count(*) FILTER (WHERE f.per = 'cur' AND f.kind = 'sale') AS cur_count,
           COALESCE(sum(f.amount) FILTER (WHERE f.per = 'cur' AND f.kind = 'sale'), 0) AS cur_sales,
           COALESCE(sum(f.amount) FILTER (WHERE f.per = 'cur'), 0) AS cur_net,
           count(*) FILTER (WHERE f.per = 'prev' AND f.kind = 'sale') AS prev_count,
           COALESCE(sum(f.amount) FILTER (WHERE f.per = 'prev' AND f.kind = 'sale'), 0) AS prev_sales,
           COALESCE(sum(f.amount) FILTER (WHERE f.per = 'prev'), 0) AS prev_net
    FROM f WHERE _see_sellers AND f.ch = 'store'
    GROUP BY f.seller_key
  ),
  -- Cada fila del año anterior se coloca en su día un año después.
  dayagg AS (
    SELECT CASE WHEN f.per = 'cur' THEN f.d ELSE (f.d + interval '1 year')::date END AS d,
           count(*) FILTER (WHERE f.per = 'cur' AND f.kind = 'sale') AS cur_count,
           COALESCE(sum(f.amount) FILTER (WHERE f.per = 'cur' AND f.ch = 'store'), 0) AS cur_store,
           COALESCE(sum(f.amount) FILTER (WHERE f.per = 'cur' AND f.ch = 'online'), 0) AS cur_online,
           count(*) FILTER (WHERE f.per = 'prev' AND f.kind = 'sale') AS prev_count,
           COALESCE(sum(f.amount) FILTER (WHERE f.per = 'prev' AND f.ch = 'store'), 0) AS prev_store,
           COALESCE(sum(f.amount) FILTER (WHERE f.per = 'prev' AND f.ch = 'online'), 0) AS prev_online
    FROM f GROUP BY 1
  ),
  monthagg AS (
    SELECT date_trunc('month', a.d::timestamp)::date AS m,
           sum(a.cur_count) AS cur_count, sum(a.cur_store) AS cur_store, sum(a.cur_online) AS cur_online,
           sum(a.prev_count) AS prev_count, sum(a.prev_store) AS prev_store, sum(a.prev_online) AS prev_online
    FROM dayagg a
    WHERE a.d BETWEEN _from AND _to
    GROUP BY 1
  ),
  -- Las 10 ventas más recientes (sin datos de clientas), sea cual sea el periodo.
  latest AS (
    SELECT u.at, u.ch, u.amount
    FROM (
      (SELECT s.created_at AS at, 'store'::text AS ch, s.total::numeric AS amount FROM sales s
       WHERE s.business_id = _business_id AND _channel <> 'online'
       ORDER BY s.created_at DESC LIMIT 10)
      UNION ALL
      (SELECT k.sold_at, 'store', k.total::numeric FROM stockagile_sales k
       WHERE k.business_id = _business_id AND _channel <> 'online' AND NOT k.deleted AND NOT k.is_return
       ORDER BY k.sold_at DESC LIMIT 10)
      UNION ALL
      (SELECT o.created_at, 'online', o.total::numeric FROM online_orders o
       WHERE o.business_id = _business_id AND _channel <> 'store' AND o.source = 'shopify'
         AND o.status::text NOT IN ('cancelled', 'returned') AND o.payment_status IS DISTINCT FROM 'voided'
         AND NOT (o.payment_status = 'refunded' AND o.total <= 0)
         AND NOT EXISTS (SELECT 1 FROM sales s WHERE s.business_id = _business_id AND s.shopify_order_gid = o.external_id)
       ORDER BY o.created_at DESC LIMIT 10)
    ) u
    ORDER BY u.at DESC LIMIT 10
  )
  SELECT jsonb_build_object(
    'period', jsonb_build_object('from', _from, 'to', _to),
    'previous', jsonb_build_object('from', _pf, 'to', _pt),
    'prior_until', _cut,
    'channel', _channel,
    'can_see_sellers', _see_sellers,
    'generated_at', now(),
    'current', (SELECT to_jsonb(k) - 'per' FROM kpi k WHERE k.per = 'cur'),
    'prior', (SELECT to_jsonb(k) - 'per' FROM kpi k WHERE k.per = 'prev'),
    'by_channel', (SELECT jsonb_agg(to_jsonb(c) ORDER BY c.channel DESC) FROM chan c),
    'by_source', COALESCE((
      SELECT jsonb_agg(to_jsonb(k) ORDER BY k.src, k.per) FROM kpi_src k), '[]'::jsonb),
    'by_payment', COALESCE((
      SELECT jsonb_agg(to_jsonb(p) ORDER BY p.cur_net DESC, p.prev_net DESC, p.m) FROM pay p), '[]'::jsonb),
    'by_seller', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'seller_key', s.seller_key,
        'name', CASE s.seller_key
                  WHEN 'none' THEN 'Sin vendedor'
                  WHEN 'stockagile' THEN 'Stockagile (sin vendedor)'
                  ELSE public.employee_display_name(s.seller_key::uuid) END,
        'cur_count', s.cur_count, 'cur_sales', s.cur_sales, 'cur_net', s.cur_net,
        'prev_count', s.prev_count, 'prev_sales', s.prev_sales, 'prev_net', s.prev_net)
        ORDER BY s.cur_net DESC, s.prev_net DESC, s.seller_key)
      FROM sel s), '[]'::jsonb),
    'by_month', (
      SELECT jsonb_agg(jsonb_build_object(
        'month', to_char(g.m, 'YYYY-MM'),
        'cur_count', COALESCE(a.cur_count, 0), 'cur_store', COALESCE(a.cur_store, 0),
        'cur_online', COALESCE(a.cur_online, 0),
        'prev_count', COALESCE(a.prev_count, 0), 'prev_store', COALESCE(a.prev_store, 0),
        'prev_online', COALESCE(a.prev_online, 0)) ORDER BY g.m)
      FROM generate_series(date_trunc('month', _from::timestamp), date_trunc('month', _to::timestamp), interval '1 month') g(m)
      LEFT JOIN monthagg a ON a.m = g.m::date),
    'by_day', CASE WHEN _to - _from > 92 THEN '[]'::jsonb ELSE (
      SELECT jsonb_agg(jsonb_build_object(
        'date', g.d::date,
        'cur_count', COALESCE(a.cur_count, 0), 'cur_store', COALESCE(a.cur_store, 0),
        'cur_online', COALESCE(a.cur_online, 0),
        'prev_count', COALESCE(a.prev_count, 0), 'prev_store', COALESCE(a.prev_store, 0),
        'prev_online', COALESCE(a.prev_online, 0)) ORDER BY g.d)
      FROM generate_series(_from::timestamp, _to::timestamp, interval '1 day') g(d)
      LEFT JOIN dayagg a ON a.d = g.d::date) END,
    'latest', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('at', l.at, 'channel', l.ch, 'amount', l.amount) ORDER BY l.at DESC)
      FROM latest l), '[]'::jsonb)
  ) INTO _result;

  RETURN _result;
END;
$$;
REVOKE ALL ON FUNCTION public.get_sales_report_v2(uuid, date, date, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_sales_report_v2(uuid, date, date, text) TO authenticated, service_role;
