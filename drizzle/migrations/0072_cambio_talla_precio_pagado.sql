-- 0072 · TPV: «Cambiar talla» al precio pagado (aprobado por el usuario el 28/12/2026 con el plan
-- 2026-12-28_plan_cambio_talla_pedidos_web.md, recomendación 1: «Sí, apruébalo»).
--
-- Hasta ahora create_size_exchange ponía la talla nueva al precio de hoy con el mismo descuento (%)
-- que tenía el par devuelto, y la diferencia se cobraba o se devolvía. En rebajas, cambiar de talla un
-- par comprado a precio entero devolvía dinero. Desde esta migración la talla nueva sale siempre a lo
-- que se pagó por el par devuelto: la diferencia es 0, no entra ni sale dinero y no hace falta el PIN
-- de descuento de «dejar el precio pagado».
--
-- Solo cambia el cálculo del precio de cada línea (marcado con «0072» en el cuerpo); el resto es el
-- cuerpo de la 0070 tal cual: misma firma, mismos permisos, mismos caminos de stock y de Shopify. Las
-- ramas de cobro y devolución de la diferencia quedan en el cuerpo, pero ya no se usan.
-- Aditiva e idempotente.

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

    -- 0072: la talla nueva sale al precio pagado por el par devuelto (aprobado por el usuario el
    -- 28/12/2026: un cambio de talla no es una compra nueva, tampoco en rebajas). Precio de la línea:
    -- el de hoy, o lo pagado por unidad si hoy cuesta menos; la diferencia con lo pagado es descuento.
    -- La diferencia del cambio es siempre 0; «keep_price» ya no hace falta y se ignora.
    _new_price := GREATEST(COALESCE(_new_price, 0), CEIL(_credit_line / _qty * 100) / 100);
    _gross := ROUND(_qty * _new_price, 2);
    _net := _credit_line;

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
