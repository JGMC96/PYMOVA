-- 0075 · TPV: «Cambiar artículo», parte 1. Cambiar por otro modelo en un paso (plan
-- 2026-12-29_plan_cambiar_articulo.md con la revisión de Shopify del §12, aprobado por el usuario el
-- 29/12/2026 con las 9 recomendaciones: «Sí, apruébalo»).
--
-- «Cambiar talla» pasa a ser «Cambiar»: en cada par se elige otra talla del mismo modelo (como hasta
-- ahora: al precio pagado y sin diferencia, 0072 y 0073) u otro artículo con talla del catálogo, al
-- precio de hoy y con descuento a mano si hace falta (con el PIN por encima del máximo de quien
-- atiende). La diferencia va en el mismo paso:
-- · tickets de la tienda (create_exchange): si el nuevo cuesta más, se cobra en caja con efectivo,
--   tarjeta, pago mixto o vale; si cuesta menos, se devuelve dentro de la misma devolución (como la
--   0070: efectivo, tarjeta o vale; por defecto, como se pagó);
-- · pedidos web (create_web_exchange): solo si el nuevo cuesta lo mismo o más. Lo pagado en la web
--   sigue siendo la forma «exchange» con el reparto [{web_order}] y la diferencia se cobra en caja.
--   Si cuesta menos se rechaza: hasta la parte 2 se hace como antes (reembolso en Shopify con
--   «Reponer» y venta nueva).
--
-- Stock, Shopify y Stockagile: los mismos caminos que «Cambiar talla» (docs/STOCK.md). No hay ningún
-- trigger nuevo. create_size_exchange y create_web_size_exchange no cambian (la app deja de usarlas);
-- create_sale_with_items tampoco.
-- Aditiva e idempotente.

-- 1. Comprobar los cobros de la diferencia ----------------------------------------------------
-- Las mismas comprobaciones que create_sale_with_items para el vale y el pago mixto, sobre lo que
-- hay que cobrar (_due). Formas: vale de tienda (de PYMOVA o convertido de Stockagile, 0063),
-- efectivo y tarjeta. La tarjeta regalo de Shopify queda para la parte 2.
-- Devuelve {voucher_id, voucher_amount, voucher_balance, lines: [{method, amount}], cash,
-- cash_received, change, method}. Bloquea el vale (FOR UPDATE) hasta el final de la transacción.
CREATE OR REPLACE FUNCTION public.pos_check_payments(
  _business_id uuid,
  _due numeric,
  _voucher_code text,
  _voucher_amount numeric,
  _payments jsonb,
  _cash_received numeric
)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path TO 'public'
AS $$
DECLARE
  _v store_vouchers%ROWTYPE;
  _code text := NULLIF(btrim(COALESCE(_voucher_code, '')), '');
  _vamt numeric := ROUND(COALESCE(_voucher_amount, 0), 2);
  _has_payments boolean := _payments IS NOT NULL AND jsonb_typeof(_payments) = 'array' AND jsonb_array_length(_payments) > 0;
  _rest numeric;
  _pay jsonb;
  _m text;
  _a numeric;
  _lines jsonb := '[]'::jsonb;
  _sum numeric := 0;
  _cash numeric := 0;
  _count integer := 0;
  _change numeric;
BEGIN
  _due := ROUND(COALESCE(_due, 0), 2);
  IF _due <= 0 THEN
    IF _code IS NOT NULL OR _vamt <> 0 OR _has_payments THEN
      RAISE EXCEPTION 'No hay ninguna diferencia que cobrar' USING ERRCODE = '22023';
    END IF;
    RETURN jsonb_build_object('voucher_id', NULL, 'voucher_amount', 0, 'voucher_balance', NULL, 'lines', '[]'::jsonb,
      'cash', 0, 'cash_received', NULL, 'change', NULL, 'method', NULL);
  END IF;

  IF _code IS NOT NULL OR _vamt <> 0 THEN
    IF _code IS NULL OR _vamt <= 0 THEN
      RAISE EXCEPTION 'Indica el vale y el importe que se paga con él' USING ERRCODE = '22023';
    END IF;
    SELECT * INTO _v FROM store_vouchers v
    WHERE v.business_id = _business_id AND upper(v.code) = upper(_code)
    FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'No hay ningún vale con el código %', _code USING ERRCODE = '22023';
    END IF;
    IF _v.status = 'void' THEN
      RAISE EXCEPTION 'El vale % está anulado', _v.code USING ERRCODE = '22023';
    END IF;
    IF _v.expires_at IS NOT NULL AND _v.expires_at < now() THEN
      RAISE EXCEPTION 'El vale % caducó el %', _v.code, to_char(_v.expires_at AT TIME ZONE 'Europe/Madrid', 'DD/MM/YYYY') USING ERRCODE = '22023';
    END IF;
    IF _vamt > _v.balance THEN
      RAISE EXCEPTION 'El vale % solo tiene % € de saldo', _v.code, _v.balance USING ERRCODE = '22023';
    END IF;
    IF _vamt > _due THEN
      RAISE EXCEPTION 'El vale no puede pagar más que la diferencia (% €)', _due USING ERRCODE = '22023';
    END IF;
  END IF;

  _rest := ROUND(_due - _vamt, 2);
  IF _has_payments THEN
    FOR _pay IN SELECT * FROM jsonb_array_elements(_payments) LOOP
      _m := btrim(COALESCE(_pay->>'method', ''));
      _a := ROUND(NULLIF(_pay->>'amount', '')::numeric, 2);
      IF _m NOT IN ('cash', 'card') THEN
        RAISE EXCEPTION 'La diferencia se cobra con efectivo, tarjeta o vale' USING ERRCODE = '22023';
      END IF;
      IF _a IS NULL OR _a <= 0 THEN
        RAISE EXCEPTION 'Cada forma de pago tiene que llevar un importe mayor que 0' USING ERRCODE = '22023';
      END IF;
      IF _lines @> jsonb_build_array(jsonb_build_object('method', _m)) THEN
        RAISE EXCEPTION 'Cada forma de pago solo puede salir una vez' USING ERRCODE = '22023';
      END IF;
      _lines := _lines || jsonb_build_object('method', _m, 'amount', _a);
      _sum := _sum + _a;
      _count := _count + 1;
      IF _m = 'cash' THEN _cash := _a; END IF;
    END LOOP;
  END IF;
  IF ROUND(_sum, 2) <> _rest THEN
    IF _rest > 0 AND NOT _has_payments THEN
      RAISE EXCEPTION 'Indica cómo se cobra la diferencia: faltan % €', _rest USING ERRCODE = '22023';
    END IF;
    RAISE EXCEPTION 'Las formas de pago suman % € y hay que cobrar % €', ROUND(_sum + _vamt, 2), _due USING ERRCODE = '22023';
  END IF;
  IF _cash_received IS NOT NULL THEN
    IF _cash = 0 OR _cash_received < _cash THEN
      RAISE EXCEPTION 'El efectivo recibido es menor que la parte en efectivo' USING ERRCODE = '22023';
    END IF;
    _change := ROUND(_cash_received - _cash, 2);
  END IF;

  RETURN jsonb_build_object(
    'voucher_id', CASE WHEN _vamt > 0 THEN _v.id END,
    'voucher_amount', _vamt,
    'voucher_balance', CASE WHEN _vamt > 0 THEN _v.balance END,
    'lines', _lines,
    'cash', _cash,
    'cash_received', CASE WHEN _cash > 0 THEN _cash_received END,
    'change', CASE WHEN _cash > 0 THEN _change END,
    'method', CASE WHEN _count = 0 THEN 'store_credit' WHEN _count = 1 AND _vamt = 0 THEN _lines->0->>'method' ELSE 'mixed' END
  );
END;
$$;
REVOKE ALL ON FUNCTION public.pos_check_payments(uuid, numeric, text, numeric, jsonb, numeric) FROM PUBLIC, anon, authenticated;

-- Apunta los cobros comprobados en una venta: gasta el vale y escribe sale_payments (sin el vale,
-- como create_sale_with_items).
CREATE OR REPLACE FUNCTION public.pos_record_payments(_business_id uuid, _sale_id uuid, _check jsonb, _seller uuid)
RETURNS void
LANGUAGE plpgsql
SET search_path TO 'public'
AS $$
DECLARE
  _vamt numeric := COALESCE((_check->>'voucher_amount')::numeric, 0);
  _vid uuid := NULLIF(_check->>'voucher_id', '')::uuid;
  _balance numeric := (_check->>'voucher_balance')::numeric;
BEGIN
  IF _vamt > 0 AND _vid IS NOT NULL THEN
    UPDATE store_vouchers v
    SET balance = v.balance - _vamt,
        status = CASE WHEN v.balance - _vamt = 0 THEN 'used' ELSE 'active' END,
        updated_at = now()
    WHERE v.id = _vid AND v.business_id = _business_id;
    INSERT INTO store_voucher_movements (business_id, voucher_id, kind, amount, balance_after, sale_id, employee_id, created_by)
    VALUES (_business_id, _vid, 'redeem', -_vamt, _balance - _vamt, _sale_id, _seller, auth.uid());
  END IF;
  INSERT INTO sale_payments (business_id, sale_id, method, amount, cash_received, change_given)
  SELECT _business_id, _sale_id, p->>'method', (p->>'amount')::numeric,
         CASE WHEN p->>'method' = 'cash' THEN NULLIF(_check->>'cash_received', '')::numeric END,
         CASE WHEN p->>'method' = 'cash' THEN NULLIF(_check->>'change', '')::numeric END
  FROM jsonb_array_elements(COALESCE(_check->'lines', '[]'::jsonb)) AS p;
END;
$$;
REVOKE ALL ON FUNCTION public.pos_record_payments(uuid, uuid, jsonb, uuid) FROM PUBLIC, anon, authenticated;

-- 2. Precio del artículo nuevo de un par -------------------------------------------------------
-- · Otra talla del mismo modelo: al precio pagado (0072). Sin descuento a mano.
-- · Otro artículo: al precio de hoy, menos el descuento a mano de la línea (_discount, en euros).
-- Devuelve {product_id, variant_id, product_name, unit_price, gross, discount, total, unit_cost, other}.
CREATE OR REPLACE FUNCTION public.exchange_price_line(
  _business_id uuid,
  _new_vid uuid,
  _qty numeric,
  _credit numeric,
  _old_product uuid,
  _discount numeric
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SET search_path TO 'public'
AS $$
DECLARE
  _price numeric;
  _name text;
  _product uuid;
  _active boolean;
  _cost numeric;
  _gross numeric;
  _disc numeric := ROUND(COALESCE(_discount, 0), 2);
BEGIN
  SELECT pv.price, p.name || ' · ' || pv.name, pv.product_id, pv.is_active, COALESCE(pv.cost_price, p.cost_price)
  INTO _price, _name, _product, _active, _cost
  FROM product_variants pv
  JOIN products p ON p.id = pv.product_id
  WHERE pv.id = _new_vid AND pv.business_id = _business_id AND p.business_id = _business_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'El artículo nuevo no pertenece a este negocio' USING ERRCODE = '42501';
  END IF;
  -- Como create_size_exchange: la talla activa. Un producto inactivo en Shopify con stock se vende
  -- en el TPV (0053) y también se puede dar en un cambio.
  IF NOT COALESCE(_active, false) THEN
    RAISE EXCEPTION 'El artículo "%" no está activo', _name USING ERRCODE = '22023';
  END IF;
  -- Las tarjetas regalo no son artículos: no se dan en un cambio (revisión de Shopify, §12.1).
  IF _name ILIKE '%tarjeta regalo%' OR _name ILIKE '%gift card%' THEN
    RAISE EXCEPTION 'Las tarjetas regalo no se pueden dar en un cambio' USING ERRCODE = '22023';
  END IF;
  IF _disc < 0 THEN
    RAISE EXCEPTION 'El descuento no puede ser negativo' USING ERRCODE = '22023';
  END IF;

  IF _product = _old_product THEN
    IF _disc > 0 THEN
      RAISE EXCEPTION 'Otra talla del mismo modelo ya va al precio pagado: sin descuento' USING ERRCODE = '22023';
    END IF;
    -- 0072: el precio de hoy, o lo pagado por unidad si hoy cuesta menos; la diferencia es descuento.
    _price := GREATEST(COALESCE(_price, 0), CEIL(_credit / _qty * 100) / 100);
    _gross := ROUND(_qty * _price, 2);
    RETURN jsonb_build_object('product_id', _product, 'variant_id', _new_vid, 'product_name', _name,
      'unit_price', _price, 'gross', _gross, 'discount', _gross - _credit, 'total', _credit, 'unit_cost', _cost, 'other', false);
  END IF;

  IF COALESCE(_price, 0) <= 0 THEN
    RAISE EXCEPTION 'El artículo "%" no tiene precio', _name USING ERRCODE = '22023';
  END IF;
  _gross := ROUND(_qty * _price, 2);
  IF _disc > _gross THEN
    RAISE EXCEPTION 'El descuento de "%" es mayor que su precio', _name USING ERRCODE = '22023';
  END IF;
  RETURN jsonb_build_object('product_id', _product, 'variant_id', _new_vid, 'product_name', _name,
    'unit_price', _price, 'gross', _gross, 'discount', _disc, 'total', _gross - _disc, 'unit_cost', _cost, 'other', true);
END;
$$;
REVOKE ALL ON FUNCTION public.exchange_price_line(uuid, uuid, numeric, numeric, uuid, numeric) FROM PUBLIC, anon, authenticated;

-- 3. Cambiar un ticket de la tienda ------------------------------------------------------------
-- _lines: [{sale_item_id, quantity, new_variant_id, discount}]. discount: euros de descuento a mano
-- de la línea, solo si es otro artículo.
-- Si el nuevo cuesta más: la diferencia se cobra con _voucher_code/_voucher_amount y _payments
-- ([{method: cash|card, amount}]); _cash_received es lo entregado en efectivo.
-- Si cuesta menos: _difference_method dice cómo se devuelve (cash, card o store_credit).
-- _expected_difference: la que enseña el TPV (si no coincide, no se guarda nada).
CREATE OR REPLACE FUNCTION public.create_exchange(
  _business_id uuid,
  _sale_id uuid,
  _lines jsonb,
  _restock boolean DEFAULT true,
  _difference_method text DEFAULT NULL,
  _expected_difference numeric DEFAULT NULL,
  _voucher_code text DEFAULT NULL,
  _voucher_amount numeric DEFAULT NULL,
  _payments jsonb DEFAULT NULL,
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
  _priced jsonb;
  _any_other boolean := false;
  _other_gross numeric := 0;
  _other_discount numeric := 0;
  _pct numeric;
  _old_total numeric := 0;
  _new_total numeric := 0;
  _new_discount numeric := 0;
  _ret_lines jsonb := '[]'::jsonb;
  _sale_lines jsonb := '[]'::jsonb;
  _diff numeric;
  _owed numeric := 0;
  _charge numeric := 0;
  _check jsonb;
  _credit numeric;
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

  -- Como «Cambiar talla»: a nombre de quien lo hace (PIN), con su permiso de devoluciones o el de otro.
  IF _seller_session_id IS NOT NULL THEN
    _seller := seller_from_session(_business_id, _seller_session_id);
  ELSE
    _seller := default_seller_employee(_business_id);
  END IF;
  _requires := _seller IS NOT NULL AND business_requires_seller(_business_id);
  IF _requires THEN
    SELECT p.can_return, p.can_close_register, p.max_discount_pct INTO _can_return, _can_close, _max_pct
    FROM employee_effective_permissions(_seller) p;
    IF NOT COALESCE(_can_return, false) THEN
      IF _authorization_id IS NULL THEN
        RAISE EXCEPTION 'Necesita autorización: esta persona no puede hacer devoluciones' USING ERRCODE = '42501';
      END IF;
      _authorizer := consume_authorization(_business_id, _authorization_id, 'return', NULL);
    END IF;
  END IF;

  -- Plazo: pasado, el PIN de un encargado. No bloquea.
  SELECT bs.pos_exchange_days INTO _days FROM business_settings bs WHERE bs.business_id = _business_id;
  _days := COALESCE(_days, 30);
  IF _requires AND _sale.created_at < now() - make_interval(days => _days) AND NOT COALESCE(_can_close, false) THEN
    IF _late_authorization_id IS NULL THEN
      RAISE EXCEPTION 'Necesita autorización: el ticket tiene más de % días', _days USING ERRCODE = '42501';
    END IF;
    _late_authorizer := consume_authorization(_business_id, _late_authorization_id, 'late_exchange', NULL);
  END IF;

  -- Un cambio es una venta: siempre con la caja abierta (0069).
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
    -- La misma talla solo si el par vuelve defectuoso (no se repone).
    IF _new_vid = _si.variant_id AND _restock THEN
      RAISE EXCEPTION 'Es la misma talla: si el par está defectuoso, márcalo como no repuesto' USING ERRCODE = '22023';
    END IF;
    _priced := exchange_price_line(_business_id, _new_vid, _qty, _credit_line, _si.product_id,
      NULLIF(_line->>'discount', '')::numeric);
    IF (_priced->>'other')::boolean THEN
      _any_other := true;
      _other_gross := _other_gross + (_priced->>'gross')::numeric;
      _other_discount := _other_discount + (_priced->>'discount')::numeric;
    END IF;

    _old_total := _old_total + _credit_line;
    _new_total := _new_total + (_priced->>'total')::numeric;
    _new_discount := _new_discount + (_priced->>'discount')::numeric;
    _ret_lines := _ret_lines || jsonb_build_object(
      'sale_item_id', _si.id, 'product_id', _si.product_id, 'variant_id', _si.variant_id,
      'product_name', _si.product_name, 'quantity', _qty, 'unit_price', _si.unit_price,
      'total', _credit_line, 'unit_cost', _si.unit_cost);
    _sale_lines := _sale_lines || jsonb_build_object(
      'product_id', _priced->'product_id', 'variant_id', _priced->'variant_id', 'product_name', _priced->>'product_name',
      'quantity', _qty, 'unit_price', _priced->'unit_price', 'discount', _priced->'discount', 'total', _priced->'total',
      'unit_cost', _priced->'unit_cost');
  END LOOP;

  _old_total := ROUND(_old_total, 2);
  _new_total := ROUND(_new_total, 2);
  _new_discount := ROUND(_new_discount, 2);
  _diff := ROUND(_new_total - _old_total, 2);
  IF _expected_difference IS NOT NULL AND abs(_diff - _expected_difference) > 0.01 THEN
    RAISE EXCEPTION 'La diferencia ha cambiado: ahora es de % €. Revisa el cambio', _diff USING ERRCODE = '22023';
  END IF;

  -- Descuento a mano en otro artículo: por encima del máximo de quien atiende, con PIN.
  IF _requires AND _other_discount > 0 AND _other_gross > 0 THEN
    _pct := ROUND(_other_discount / _other_gross * 100, 2);
    IF _pct > COALESCE(_max_pct, 0) THEN
      IF _price_authorization_id IS NULL THEN
        RAISE EXCEPTION 'Necesita autorización: el descuento es del % %% y el máximo de esta persona es del % %%',
          _pct, COALESCE(_max_pct, 0) USING ERRCODE = '42501';
      END IF;
      _price_authorizer := consume_authorization(_business_id, _price_authorization_id, 'discount', _pct);
    END IF;
  END IF;

  IF _diff > 0 THEN
    _charge := _diff;
    -- Atajo de la 0070: una sola forma sin repartir.
    IF (_payments IS NULL OR jsonb_typeof(_payments) <> 'array' OR jsonb_array_length(_payments) = 0)
       AND NULLIF(btrim(COALESCE(_voucher_code, '')), '') IS NULL AND _difference_method IN ('cash', 'card') THEN
      _payments := jsonb_build_array(jsonb_build_object('method', _difference_method, 'amount', _charge));
    END IF;
    _check := pos_check_payments(_business_id, _charge, _voucher_code, _voucher_amount, _payments, _cash_received);
  ELSE
    _check := pos_check_payments(_business_id, 0, _voucher_code, _voucher_amount, _payments, NULL);
    IF _diff < 0 THEN
      -- La diferencia a favor del cliente va dentro de la misma devolución (revisión de Shopify del
      -- 27/12, punto 2), nunca a la tarjeta regalo (punto 4).
      _owed := -_diff;
      IF _difference_method IS NULL OR _difference_method NOT IN ('cash', 'card', 'store_credit') THEN
        RAISE EXCEPTION 'Indica cómo se devuelve la diferencia: efectivo, tarjeta o vale' USING ERRCODE = '22023';
      END IF;
    END IF;
  END IF;
  _credit := LEAST(_old_total, _new_total);

  -- Devolución del par viejo (como create_sale_return).
  _return_number := 'DEV-' || LPAD(next_document_number(_business_id, 'return')::text, 6, '0');
  INSERT INTO sale_returns (
    business_id, sale_id, return_number, reason, refund_method, restock, created_by, register_session_id,
    seller_employee_id, authorized_by_employee_id, exchange_credit
  ) VALUES (
    _business_id, _sale_id, _return_number,
    COALESCE(NULLIF(btrim(COALESCE(_reason, '')), ''), CASE WHEN _any_other THEN 'Cambio de artículo' ELSE 'Cambio de talla' END),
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
    -- +1 del par devuelto solo si se repone; la cola de Shopify y Stockagile los ponen los triggers.
    IF _restock THEN
      UPDATE product_variants pv SET stock_quantity = pv.stock_quantity + (_line->>'quantity')::numeric::integer, updated_at = now()
      WHERE pv.id = (_line->>'variant_id')::uuid;
    END IF;
  END LOOP;
  PERFORM set_config('app.stock_source', '', true);
  PERFORM set_config('app.stock_ref', '', true);
  UPDATE sale_returns sr SET total = _old_total WHERE sr.id = _return_id;

  -- Diferencia devuelta en vale: un vale por esa diferencia, con caducidad de un año.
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

  -- Venta del artículo nuevo (IVA incluido, como create_sale_with_items).
  SELECT COALESCE(bs.tax_rate, 21) INTO _tax_rate FROM business_settings bs WHERE bs.business_id = _business_id;
  _tax_rate := COALESCE(_tax_rate, 21);
  _subtotal := ROUND(_new_total / (1 + _tax_rate / 100), 2);
  _tax := ROUND(_new_total - _subtotal, 2);
  _new_number := generate_sale_number(_business_id);
  INSERT INTO sales (
    business_id, sale_number, client_id, subtotal, tax, total, discount, tip, cash_received, change_given,
    register_session_id, payment_method, notes, created_by, seller_employee_id, authorized_by_employee_id,
    voucher_id, voucher_amount, exchange_return_id
  ) VALUES (
    _business_id, _new_number, _sale.client_id, _subtotal, _tax, _new_total, _new_discount, 0,
    NULLIF(_check->>'cash_received', '')::numeric, NULLIF(_check->>'change', '')::numeric,
    _register_id, CASE WHEN _charge > 0 THEN 'mixed' ELSE 'exchange' END,
    'Cambio del ticket ' || _sale.sale_number, auth.uid(), _seller, _price_authorizer,
    NULLIF(_check->>'voucher_id', '')::uuid, COALESCE((_check->>'voucher_amount')::numeric, 0), _return_id
  )
  RETURNING id INTO _new_sale_id;

  IF _credit > 0 THEN
    INSERT INTO sale_payments (business_id, sale_id, method, amount)
    VALUES (_business_id, _new_sale_id, 'exchange', _credit);
  END IF;
  PERFORM pos_record_payments(_business_id, _new_sale_id, _check, _seller);

  -- El −1 del artículo nuevo (con su comprobación de stock) y su envío a Shopify los ponen los
  -- triggers de sale_items. Si no queda stock, falla aquí y no se guarda nada.
  INSERT INTO sale_items (sale_id, product_id, variant_id, product_name, quantity, unit_price, discount, total, unit_cost)
  SELECT _new_sale_id, (l->>'product_id')::uuid, (l->>'variant_id')::uuid, l->>'product_name',
         (l->>'quantity')::numeric, (l->>'unit_price')::numeric, (l->>'discount')::numeric,
         (l->>'total')::numeric, NULLIF(l->>'unit_cost', '')::numeric
  FROM jsonb_array_elements(_sale_lines) AS l;

  -- Reparto por forma de pago, una sola vez (como la 0070).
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
REVOKE ALL ON FUNCTION public.create_exchange(uuid, uuid, jsonb, boolean, text, numeric, text, numeric, jsonb, numeric, uuid, uuid, uuid, uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_exchange(uuid, uuid, jsonb, boolean, text, numeric, text, numeric, jsonb, numeric, uuid, uuid, uuid, uuid, text) TO authenticated, service_role;

-- 4. Cambiar un pedido web ---------------------------------------------------------------------
-- _lines: [{line_gid, quantity, new_variant_id, discount}]. Como create_web_size_exchange (foto de
-- 2 minutos, emparejado, fila en la tienda, plazo desde el pedido), más otro artículo y el cobro de
-- la diferencia en caja si el nuevo cuesta más. Si cuesta menos, se rechaza (parte 2).
CREATE OR REPLACE FUNCTION public.create_web_exchange(
  _business_id uuid,
  _order_id uuid,
  _lines jsonb,
  _expected_difference numeric DEFAULT NULL,
  _voucher_code text DEFAULT NULL,
  _voucher_amount numeric DEFAULT NULL,
  _payments jsonb DEFAULT NULL,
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
  _order online_orders%ROWTYPE;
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
  _location text;
  _line jsonb;
  _ref online_order_line_refs%ROWTYPE;
  _seen text[] := '{}';
  _qty numeric;
  _already numeric;
  _unit_net numeric;
  _credit_line numeric;
  _new_vid uuid;
  _priced jsonb;
  _any_other boolean := false;
  _other_gross numeric := 0;
  _other_discount numeric := 0;
  _pct numeric;
  _old_cost numeric;
  _credit numeric := 0;
  _new_total numeric := 0;
  _discount numeric := 0;
  _diff numeric;
  _check jsonb;
  _oldest timestamptz;
  _ret_lines jsonb := '[]'::jsonb;
  _sale_lines jsonb := '[]'::jsonb;
  _return_id uuid;
  _return_number text;
  _new_sale_id uuid;
  _new_number text;
  _tax_rate numeric;
  _subtotal numeric;
  _tax numeric;
  _plan jsonb;
  _has_shopify boolean;
BEGIN
  IF NOT is_member_of_business(_business_id) THEN
    RAISE EXCEPTION 'No tienes permiso para registrar cambios en este negocio' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO _order FROM online_orders o WHERE o.id = _order_id AND o.business_id = _business_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Pedido web no encontrado' USING ERRCODE = '42501';
  END IF;
  IF _order.source <> 'shopify' THEN
    RAISE EXCEPTION 'Solo se pueden cambiar aquí los pedidos de Shopify' USING ERRCODE = '22023';
  END IF;
  IF _order.status = 'cancelled' THEN
    RAISE EXCEPTION 'El pedido está cancelado' USING ERRCODE = '22023';
  END IF;
  IF _lines IS NULL OR jsonb_typeof(_lines) <> 'array' OR jsonb_array_length(_lines) = 0 THEN
    RAISE EXCEPTION 'Elige al menos un par para cambiar' USING ERRCODE = '22023';
  END IF;

  IF _seller_session_id IS NOT NULL THEN
    _seller := seller_from_session(_business_id, _seller_session_id);
  ELSE
    _seller := default_seller_employee(_business_id);
  END IF;
  _requires := _seller IS NOT NULL AND business_requires_seller(_business_id);
  IF _requires THEN
    SELECT p.can_return, p.can_close_register, p.max_discount_pct INTO _can_return, _can_close, _max_pct
    FROM employee_effective_permissions(_seller) p;
    IF NOT COALESCE(_can_return, false) THEN
      IF _authorization_id IS NULL THEN
        RAISE EXCEPTION 'Necesita autorización: esta persona no puede hacer devoluciones' USING ERRCODE = '42501';
      END IF;
      _authorizer := consume_authorization(_business_id, _authorization_id, 'return', NULL);
    END IF;
  END IF;

  SELECT c.id INTO _register_id
  FROM cash_register_sessions c
  WHERE c.business_id = _business_id AND c.status = 'open'
  LIMIT 1;
  IF _register_id IS NULL THEN
    RAISE EXCEPTION 'La caja está cerrada: ábrela para hacer el cambio' USING ERRCODE = '22023';
  END IF;

  SELECT sc.default_location_gid INTO _location FROM shopify_connections sc WHERE sc.business_id = _business_id;
  _has_shopify := FOUND;

  FOR _line IN SELECT * FROM jsonb_array_elements(_lines) LOOP
    _qty := NULLIF(_line->>'quantity', '')::numeric;
    IF _qty IS NULL OR _qty <= 0 OR _qty <> trunc(_qty) THEN
      RAISE EXCEPTION 'Indica cuántos pares se cambian' USING ERRCODE = '22023';
    END IF;
    SELECT * INTO _ref FROM online_order_line_refs r
    WHERE r.order_id = _order_id AND r.business_id = _business_id AND r.line_gid = _line->>'line_gid';
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Esa línea no está en el pedido: vuelve a abrirlo' USING ERRCODE = '22023';
    END IF;
    IF _ref.refreshed_at < now() - interval '2 minutes' THEN
      RAISE EXCEPTION 'Los datos del pedido han caducado: vuelve a abrirlo' USING ERRCODE = '22023';
    END IF;
    IF _ref.line_gid = ANY (_seen) THEN
      RAISE EXCEPTION 'Cada línea del pedido solo puede aparecer una vez en el cambio' USING ERRCODE = '22023';
    END IF;
    _seen := _seen || _ref.line_gid;
    IF _ref.blocked_reason IS NOT NULL THEN
      RAISE EXCEPTION '%', _ref.blocked_reason USING ERRCODE = '22023';
    END IF;
    IF _ref.variant_id IS NULL OR _ref.product_id IS NULL THEN
      RAISE EXCEPTION 'La talla de "%" no está emparejada en PYMOVA', _ref.product_name USING ERRCODE = '22023';
    END IF;
    IF _has_shopify AND (_location IS NULL OR NOT EXISTS (
      SELECT 1 FROM shopify_inventory_levels l
      WHERE l.business_id = _business_id AND l.local_variant_id = _ref.variant_id AND l.location_gid = _location
    )) THEN
      RAISE EXCEPTION 'La talla de "%" no está en la tienda en Shopify: no se puede reponer aquí', _ref.product_name
        USING ERRCODE = '22023';
    END IF;

    _already := web_line_exchanged(_order_id, _ref.line_gid);
    IF _already + _qty > _ref.refundable_quantity THEN
      RAISE EXCEPTION 'No puedes cambiar más pares de "%" de los que quedan (%)',
        _ref.product_name, GREATEST(_ref.refundable_quantity - _already, 0) USING ERRCODE = '22023';
    END IF;

    _unit_net := CASE WHEN _ref.paid_quantity > 0 THEN _ref.paid_total / _ref.paid_quantity ELSE 0 END;
    _credit_line := ROUND((_already + _qty) * _unit_net, 2) - ROUND(_already * _unit_net, 2);

    _new_vid := NULLIF(_line->>'new_variant_id', '')::uuid;
    IF _new_vid = _ref.variant_id THEN
      RAISE EXCEPTION 'Es la misma talla' USING ERRCODE = '22023';
    END IF;
    _priced := exchange_price_line(_business_id, _new_vid, _qty, _credit_line, _ref.product_id,
      NULLIF(_line->>'discount', '')::numeric);
    IF (_priced->>'other')::boolean THEN
      _any_other := true;
      _other_gross := _other_gross + (_priced->>'gross')::numeric;
      _other_discount := _other_discount + (_priced->>'discount')::numeric;
    END IF;
    SELECT COALESCE(pv.cost_price, p.cost_price) INTO _old_cost
    FROM product_variants pv JOIN products p ON p.id = pv.product_id WHERE pv.id = _ref.variant_id;

    _credit := _credit + _credit_line;
    _new_total := _new_total + (_priced->>'total')::numeric;
    _discount := _discount + (_priced->>'discount')::numeric;
    _oldest := LEAST(COALESCE(_oldest, _ref.order_created_at), _ref.order_created_at);

    _ret_lines := _ret_lines || jsonb_build_object(
      'line_gid', _ref.line_gid, 'product_id', _ref.product_id, 'variant_id', _ref.variant_id,
      'product_name', _ref.product_name, 'quantity', _qty, 'unit_price', ROUND(_unit_net, 2),
      'total', _credit_line, 'unit_cost', _old_cost);
    _sale_lines := _sale_lines || jsonb_build_object(
      'product_id', _priced->'product_id', 'variant_id', _priced->'variant_id', 'product_name', _priced->>'product_name',
      'quantity', _qty, 'unit_price', _priced->'unit_price', 'discount', _priced->'discount', 'total', _priced->'total',
      'unit_cost', _priced->'unit_cost');
  END LOOP;
  _credit := ROUND(_credit, 2);
  _new_total := ROUND(_new_total, 2);
  _discount := ROUND(_discount, 2);
  _diff := ROUND(_new_total - _credit, 2);
  IF _expected_difference IS NOT NULL AND abs(_diff - _expected_difference) > 0.01 THEN
    RAISE EXCEPTION 'La diferencia ha cambiado: ahora es de % €. Revisa el cambio', _diff USING ERRCODE = '22023';
  END IF;
  -- Parte 2: devolver la diferencia en el pedido web. Hasta entonces, como antes.
  IF _diff < 0 THEN
    RAISE EXCEPTION 'El artículo nuevo cuesta % € menos: por ahora, hazlo con un reembolso en Shopify (con «Reponer») y una venta nueva', -_diff
      USING ERRCODE = '22023';
  END IF;

  SELECT bs.pos_exchange_days INTO _days FROM business_settings bs WHERE bs.business_id = _business_id;
  _days := COALESCE(_days, 30);
  IF _requires AND _oldest < now() - make_interval(days => _days) AND NOT COALESCE(_can_close, false) THEN
    IF _late_authorization_id IS NULL THEN
      RAISE EXCEPTION 'Necesita autorización: el pedido tiene más de % días', _days USING ERRCODE = '42501';
    END IF;
    _late_authorizer := consume_authorization(_business_id, _late_authorization_id, 'late_exchange', NULL);
  END IF;

  IF _requires AND _other_discount > 0 AND _other_gross > 0 THEN
    _pct := ROUND(_other_discount / _other_gross * 100, 2);
    IF _pct > COALESCE(_max_pct, 0) THEN
      IF _price_authorization_id IS NULL THEN
        RAISE EXCEPTION 'Necesita autorización: el descuento es del % %% y el máximo de esta persona es del % %%',
          _pct, COALESCE(_max_pct, 0) USING ERRCODE = '42501';
      END IF;
      _price_authorizer := consume_authorization(_business_id, _price_authorization_id, 'discount', _pct);
    END IF;
  END IF;

  _check := pos_check_payments(_business_id, _diff, _voucher_code, _voucher_amount, _payments, _cash_received);

  -- Devolución del par de la web. Sin reembolso en Shopify: solo el aviso en el pedido (0073).
  _return_number := 'DEV-' || LPAD(next_document_number(_business_id, 'return')::text, 6, '0');
  INSERT INTO sale_returns (
    business_id, online_order_id, return_number, reason, refund_method, restock, created_by, register_session_id,
    seller_employee_id, authorized_by_employee_id, exchange_credit, shopify_refund_status, web_note_status
  ) VALUES (
    _business_id, _order_id, _return_number,
    COALESCE(NULLIF(btrim(COALESCE(_reason, '')), ''),
      CASE WHEN _any_other THEN 'Cambio de artículo' ELSE 'Cambio de talla' END || ' del pedido web ' || _order.order_number),
    'exchange', true, auth.uid(), _register_id, _seller, COALESCE(_late_authorizer, _authorizer), _credit,
    'not_applicable', CASE WHEN _has_shopify THEN 'pending' END
  )
  RETURNING id INTO _return_id;

  PERFORM set_config('app.stock_source', 'return', true);
  PERFORM set_config('app.stock_ref', _return_id::text, true);
  FOR _line IN SELECT * FROM jsonb_array_elements(_ret_lines) LOOP
    INSERT INTO sale_return_items (
      return_id, product_id, variant_id, product_name, quantity, unit_price, total, unit_cost, online_line_id
    ) VALUES (
      _return_id, (_line->>'product_id')::uuid, (_line->>'variant_id')::uuid, _line->>'product_name',
      (_line->>'quantity')::numeric, (_line->>'unit_price')::numeric, (_line->>'total')::numeric,
      NULLIF(_line->>'unit_cost', '')::numeric, _line->>'line_gid'
    );
    UPDATE product_variants pv SET stock_quantity = pv.stock_quantity + (_line->>'quantity')::numeric::integer, updated_at = now()
    WHERE pv.id = (_line->>'variant_id')::uuid;
  END LOOP;
  PERFORM set_config('app.stock_source', '', true);
  PERFORM set_config('app.stock_ref', '', true);
  UPDATE sale_returns sr SET total = _credit WHERE sr.id = _return_id;

  -- Venta del artículo nuevo: lo pagado en la web (forma «exchange») más la diferencia cobrada.
  SELECT COALESCE(bs.tax_rate, 21) INTO _tax_rate FROM business_settings bs WHERE bs.business_id = _business_id;
  _tax_rate := COALESCE(_tax_rate, 21);
  _subtotal := ROUND(_new_total / (1 + _tax_rate / 100), 2);
  _tax := ROUND(_new_total - _subtotal, 2);
  _new_number := generate_sale_number(_business_id);
  INSERT INTO sales (
    business_id, sale_number, client_id, subtotal, tax, total, discount, tip, cash_received, change_given,
    register_session_id, payment_method, notes, created_by, seller_employee_id, authorized_by_employee_id,
    voucher_id, voucher_amount, exchange_return_id
  ) VALUES (
    _business_id, _new_number, _order.client_id, _subtotal, _tax, _new_total, _discount, 0,
    NULLIF(_check->>'cash_received', '')::numeric, NULLIF(_check->>'change', '')::numeric, _register_id,
    CASE WHEN _diff > 0 THEN 'mixed' ELSE 'exchange' END, 'Cambio del pedido web ' || _order.order_number,
    auth.uid(), _seller, _price_authorizer,
    NULLIF(_check->>'voucher_id', '')::uuid, COALESCE((_check->>'voucher_amount')::numeric, 0), _return_id
  )
  RETURNING id INTO _new_sale_id;
  IF _credit > 0 THEN
    INSERT INTO sale_payments (business_id, sale_id, method, amount)
    VALUES (_business_id, _new_sale_id, 'exchange', _credit);
  END IF;
  PERFORM pos_record_payments(_business_id, _new_sale_id, _check, _seller);

  INSERT INTO sale_items (sale_id, product_id, variant_id, product_name, quantity, unit_price, discount, total, unit_cost)
  SELECT _new_sale_id, (l->>'product_id')::uuid, (l->>'variant_id')::uuid, l->>'product_name',
         (l->>'quantity')::numeric, (l->>'unit_price')::numeric, (l->>'discount')::numeric,
         (l->>'total')::numeric, NULLIF(l->>'unit_cost', '')::numeric
  FROM jsonb_array_elements(_sale_lines) AS l;

  -- Pagado en la web: el reparto de la parte «exchange» es [{web_order}]. Sirve para volver a
  -- cambiar, nunca para devolver dinero en la tienda (trigger de la 0073).
  _plan := CASE WHEN _credit > 0 THEN jsonb_build_array(jsonb_build_object('method', 'web_order', 'amount', _credit))
                ELSE '[]'::jsonb END;
  UPDATE sale_returns sr SET exchange_sale_id = _new_sale_id, exchange_allocation = _plan WHERE sr.id = _return_id;
  UPDATE sales s SET exchange_allocation = _plan WHERE s.id = _new_sale_id;

  RETURN QUERY SELECT _return_id, _return_number, _new_sale_id, _new_number, _diff;
END;
$$;
REVOKE ALL ON FUNCTION public.create_web_exchange(uuid, uuid, jsonb, numeric, text, numeric, jsonb, numeric, uuid, uuid, uuid, uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_web_exchange(uuid, uuid, jsonb, numeric, text, numeric, jsonb, numeric, uuid, uuid, uuid, uuid, text) TO authenticated, service_role;

-- 5. Aviso del total del pedido en «Problemas de Shopify» -----------------------------------------
-- Revisión de Shopify del 29/12, punto 2. shopify-pos-order comprueba que el pedido de un cambio con
-- parte web queda en lo cobrado en caja (totalPriceSet). Si no, el pedido ya existe y no se crea
-- otro: deja el aviso en sales.shopify_order_error con el pedido enlazado (markDone borra el error
-- antes; nadie más lo escribe con el pedido ya creado). get_shopify_problems (cuerpo de la 0073, que
-- la 0074 no toca) añade 'total_pedido' en estado 'notice' durante 30 días: no se reintenta, porque
-- el pedido ya existe (retry_shopify_problems solo toca ventas sin pedido y no cambia).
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
  UNION ALL
  SELECT 'cambio_web'::text,
         CASE WHEN r.web_note_status = 'failed' THEN 'failed' ELSE 'retrying' END,
         r.id, r.return_number || ' · ' || o.order_number, r.web_note_error, r.web_note_attempts, r.created_at
  FROM sale_returns r
  JOIN online_orders o ON o.id = r.online_order_id
  WHERE r.business_id = _business_id
    AND (r.web_note_status = 'failed'
         OR (r.web_note_status IN ('pending', 'sending') AND r.web_note_attempts > 0 AND r.web_note_error IS NOT NULL))
  UNION ALL
  SELECT 'reembolso_cambiado'::text, 'notice', ov.id,
         o.order_number || ' · ' || COALESCE(p.name || COALESCE(' · ' || v.name, ''), 'Artículo'),
         'Este par ya se cambió en tienda (' || COALESCE(ov.return_numbers, 'DEV-…') || ') y se ha reembolsado con «Reponer»: '
           || CASE
                WHEN q.status = 'done' THEN 'se han quitado ' || ov.quantity || ' de más en Shopify.'
                WHEN q.status IN ('failed', 'skipped') THEN 'no se han podido quitar ' || ov.quantity
                  || ' de más en Shopify: revísalo en Shopify.'
                ELSE 'se van a quitar ' || ov.quantity || ' de más en Shopify (pendiente de envío).'
              END
           || ' Si se devolvió el par nuevo, dalo de alta a mano en Stockagile.',
         0, ov.created_at
  FROM shopify_refund_exchange_overlaps ov
  JOIN online_orders o ON o.id = ov.order_id
  LEFT JOIN shopify_inventory_pushes q ON q.id = ov.push_id
  LEFT JOIN products p ON p.id = ov.local_product_id
  LEFT JOIN product_variants v ON v.id = ov.local_variant_id
  WHERE ov.business_id = _business_id AND ov.created_at > now() - interval '30 days'
  UNION ALL
  SELECT 'total_pedido'::text, 'notice', s.id,
         s.sale_number || COALESCE(' · ' || s.shopify_order_name, ''),
         s.shopify_order_error, s.shopify_order_attempts, s.created_at
  FROM sales s
  WHERE s.business_id = _business_id AND s.shopify_order_gid IS NOT NULL
    AND s.shopify_order_error IS NOT NULL AND s.created_at > now() - interval '30 days'
  ORDER BY 7 DESC
  LIMIT 200;
END;
$$;
REVOKE ALL ON FUNCTION public.get_shopify_problems(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_shopify_problems(uuid) TO authenticated, service_role;
