-- 0073 · TPV: «Cambiar talla» de un pedido web de Shopify desde el Historial (plan
-- 2026-12-28_plan_cambio_talla_pedidos_web.md, §9 y §11, aprobado por el usuario el 28/12/2026 con
-- sus 7 recomendaciones: «Sí, apruébalo»). Opción B: sin reembolso en Shopify.
--
-- · El cambio es una devolución de PYMOVA (DEV-…) cuyo origen es el pedido web
--   (sale_returns.online_order_id), igual que la 0060 hizo con los tickets de Stockagile, más una
--   venta de la talla nueva enlazada (sales.exchange_return_id). Así sirven sin tocarlos la caja, el
--   cierre, los informes (el par cuenta una vez: la venta web sigue en el canal web y, en la tienda,
--   venta «exchange» menos devolución con crédito = 0) y las colas de stock de siempre.
-- · Stock (docs/STOCK.md): el par devuelto, +1 en PYMOVA al guardar y, por los triggers de
--   sale_return_items, +1 en la cola de Shopify (Tienda Valencia) y movimiento a Stockagile. La talla
--   nueva, −1 por los triggers de sale_items. El pedido web no se reembolsa: conserva su total y su IVA.
-- · Pedido web en Shopify: solo la etiqueta «Cambio en tienda» y una línea en la nota (cola
--   web_note_* en sale_returns, la manda shopify-pos-order como los avisos de «Corregir ticket»).
-- · Venta nueva en Shopify: pedido pymova-tpv de 0 € con un descuento «Cambio del pedido web #…».
--   El reparto guardado es [{method: 'web_order'}]: «pagado en la web».
-- · Lo que se puede cambiar sale de una foto del pedido leída en vivo en Shopify
--   (online_order_line_refs, la escribe solo shopify-web-order con el rol de servicio), de menos de
--   2 minutos. Cada línea se empareja por su id de Shopify, nunca por talla.
-- · Después del cambio: la talla nueva no se devuelve con dinero en la tienda (trigger nuevo); sí
--   se puede volver a cambiar. create_online_order_return rechaza los pedidos de Shopify.
-- · Si después se reembolsa en Shopify con «Reponer» un par que ya se cambió en tienda,
--   apply_refund_after_exchange quita el par de más en Shopify (−N en la cola de envíos, una vez por
--   línea de reembolso) y lo avisa en «Problemas de Shopify».
-- Aditiva e idempotente.

-- 1. Columnas ---------------------------------------------------------------------------------
-- Sin borrado en cascada: un pedido web con cambios no se puede borrar por accidente.
ALTER TABLE public.sale_returns ADD COLUMN IF NOT EXISTS online_order_id uuid REFERENCES public.online_orders(id);
ALTER TABLE public.sale_returns DROP CONSTRAINT IF EXISTS sale_returns_one_origin;
ALTER TABLE public.sale_returns ADD CONSTRAINT sale_returns_one_origin
  CHECK (num_nonnulls(sale_id, stockagile_sale_id, online_order_id) = 1);
CREATE INDEX IF NOT EXISTS sale_returns_online_order_idx
  ON public.sale_returns (online_order_id) WHERE online_order_id IS NOT NULL;

-- Aviso en el pedido web (etiqueta y nota). NULL: no aplica.
ALTER TABLE public.sale_returns ADD COLUMN IF NOT EXISTS web_note_status text
  CHECK (web_note_status IN ('pending', 'sending', 'done', 'failed'));
ALTER TABLE public.sale_returns ADD COLUMN IF NOT EXISTS web_note_attempts integer NOT NULL DEFAULT 0;
ALTER TABLE public.sale_returns ADD COLUMN IF NOT EXISTS web_note_error text;
ALTER TABLE public.sale_returns ADD COLUMN IF NOT EXISTS web_note_claimed_at timestamptz;
CREATE INDEX IF NOT EXISTS sale_returns_web_note_idx ON public.sale_returns (business_id, web_note_status)
  WHERE web_note_status IN ('pending', 'sending', 'failed');

-- Línea del pedido web devuelta (id de Shopify, gid://shopify/LineItem/…).
ALTER TABLE public.sale_return_items ADD COLUMN IF NOT EXISTS online_line_id text;
GRANT SELECT (online_line_id) ON public.sale_return_items TO authenticated, anon;
CREATE INDEX IF NOT EXISTS sale_return_items_online_line_idx
  ON public.sale_return_items (online_line_id) WHERE online_line_id IS NOT NULL;

-- 2. Foto de las líneas leída en Shopify ---------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.online_order_line_refs (
  business_id uuid NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  order_id uuid NOT NULL REFERENCES public.online_orders(id) ON DELETE CASCADE,
  line_gid text NOT NULL,
  variant_gid text,
  variant_id uuid,
  product_id uuid,
  product_name text NOT NULL,
  quantity integer NOT NULL CHECK (quantity >= 0),
  refundable_quantity integer NOT NULL CHECK (refundable_quantity >= 0),
  unfulfilled_quantity integer NOT NULL DEFAULT 0,
  -- Lo pagado por las unidades que se pueden devolver (suggestedRefund), y cuántas son.
  paid_total numeric(12,2) NOT NULL DEFAULT 0 CHECK (paid_total >= 0),
  paid_quantity integer NOT NULL DEFAULT 0 CHECK (paid_quantity >= 0),
  -- Motivo por el que no se puede cambiar (pedido o línea); NULL si se puede.
  blocked_reason text,
  order_created_at timestamptz NOT NULL,
  refreshed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (order_id, line_gid)
);
CREATE INDEX IF NOT EXISTS online_order_line_refs_business_idx ON public.online_order_line_refs (business_id, refreshed_at DESC);
ALTER TABLE public.online_order_line_refs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.online_order_line_refs FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.online_order_line_refs TO authenticated;
GRANT ALL ON public.online_order_line_refs TO service_role;
DROP POLICY IF EXISTS "Members view online order line refs" ON public.online_order_line_refs;
CREATE POLICY "Members view online order line refs" ON public.online_order_line_refs
  FOR SELECT TO authenticated USING (public.is_member_of_business(business_id));

-- Guarda la foto de un pedido (solo shopify-web-order, con el rol de servicio). Reemplaza la anterior.
-- _lines: [{line_gid, variant_gid, product_name, quantity, refundable_quantity, unfulfilled_quantity,
--           paid_total, paid_quantity, blocked_reason}]. La talla se empareja aquí por external_id.
CREATE OR REPLACE FUNCTION public.save_online_order_line_refs(
  _business_id uuid, _order_id uuid, _order_created_at timestamptz, _lines jsonb
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  _n integer;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM online_orders o WHERE o.id = _order_id AND o.business_id = _business_id AND o.source = 'shopify'
  ) THEN
    RAISE EXCEPTION 'Pedido web no encontrado' USING ERRCODE = '42501';
  END IF;
  IF _lines IS NULL OR jsonb_typeof(_lines) <> 'array' THEN
    RAISE EXCEPTION 'Líneas no válidas' USING ERRCODE = '22023';
  END IF;

  DELETE FROM online_order_line_refs r WHERE r.order_id = _order_id;
  INSERT INTO online_order_line_refs (
    business_id, order_id, line_gid, variant_gid, variant_id, product_id, product_name, quantity,
    refundable_quantity, unfulfilled_quantity, paid_total, paid_quantity, blocked_reason, order_created_at
  )
  SELECT _business_id, _order_id, l->>'line_gid', NULLIF(l->>'variant_gid', ''), v.id, v.product_id,
         COALESCE(NULLIF(l->>'product_name', ''), 'Artículo'),
         GREATEST(COALESCE((l->>'quantity')::integer, 0), 0),
         GREATEST(COALESCE((l->>'refundable_quantity')::integer, 0), 0),
         GREATEST(COALESCE((l->>'unfulfilled_quantity')::integer, 0), 0),
         GREATEST(COALESCE((l->>'paid_total')::numeric, 0), 0),
         GREATEST(COALESCE((l->>'paid_quantity')::integer, 0), 0),
         NULLIF(l->>'blocked_reason', ''), _order_created_at
  FROM jsonb_array_elements(_lines) l
  LEFT JOIN LATERAL (
    SELECT pv.id, pv.product_id FROM product_variants pv
    WHERE pv.business_id = _business_id AND pv.external_id = NULLIF(l->>'variant_gid', '')
    ORDER BY pv.is_active DESC, pv.created_at
    LIMIT 1
  ) v ON true
  WHERE NULLIF(l->>'line_gid', '') IS NOT NULL;
  GET DIAGNOSTICS _n = ROW_COUNT;
  RETURN _n;
END;
$$;
REVOKE ALL ON FUNCTION public.save_online_order_line_refs(uuid, uuid, timestamptz, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.save_online_order_line_refs(uuid, uuid, timestamptz, jsonb) TO service_role;

-- Pares de una línea web ya cambiados en PYMOVA (todos, enviados o no: con B Shopify la sigue
-- viendo reembolsable). Interna.
CREATE OR REPLACE FUNCTION public.web_line_exchanged(_order_id uuid, _line_gid text)
RETURNS numeric
LANGUAGE sql
STABLE
SET search_path TO 'public'
AS $$
  SELECT COALESCE(SUM(ri.quantity), 0)
  FROM sale_return_items ri
  JOIN sale_returns r ON r.id = ri.return_id
  WHERE r.online_order_id = _order_id AND ri.online_line_id = _line_gid;
$$;
REVOKE ALL ON FUNCTION public.web_line_exchanged(uuid, text) FROM PUBLIC, anon, authenticated;

-- 3. Cambiar talla de un pedido web -----------------------------------------------------------
-- _lines: [{line_gid, quantity, new_variant_id}]. La talla nueva sale al precio pagado en la web
-- (como la 0072): sin diferencia, sin dinero en el cajón. Siempre se repone el par devuelto.
CREATE OR REPLACE FUNCTION public.create_web_size_exchange(
  _business_id uuid,
  _order_id uuid,
  _lines jsonb,
  _seller_session_id uuid DEFAULT NULL,
  _authorization_id uuid DEFAULT NULL,
  _late_authorization_id uuid DEFAULT NULL,
  _reason text DEFAULT NULL
)
RETURNS TABLE(return_id uuid, return_number text, sale_id uuid, sale_number text, total numeric)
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
  _days integer;
  _authorizer uuid;
  _late_authorizer uuid;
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
  _new_price numeric;
  _new_name text;
  _new_product uuid;
  _new_active boolean;
  _new_cost numeric;
  _old_cost numeric;
  _gross numeric;
  _total numeric := 0;
  _discount numeric := 0;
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

  -- Igual que «Cambiar talla» de un ticket: a nombre de quien lo hace, con su PIN.
  IF _seller_session_id IS NOT NULL THEN
    _seller := seller_from_session(_business_id, _seller_session_id);
  ELSE
    _seller := default_seller_employee(_business_id);
  END IF;
  _requires := _seller IS NOT NULL AND business_requires_seller(_business_id);
  IF _requires THEN
    SELECT p.can_return, p.can_close_register INTO _can_return, _can_close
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

  -- El par devuelto va a la ubicación de la tienda en Shopify: tiene que existir allí.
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

    -- Lo pagado por unidad en la web, sobre lo acumulado: varios cambios suman lo pagado exacto.
    _unit_net := CASE WHEN _ref.paid_quantity > 0 THEN _ref.paid_total / _ref.paid_quantity ELSE 0 END;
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
    IF _new_product <> _ref.product_id THEN
      RAISE EXCEPTION 'Solo se puede cambiar por otra talla del mismo modelo' USING ERRCODE = '22023';
    END IF;
    IF _new_vid = _ref.variant_id THEN
      RAISE EXCEPTION 'Es la misma talla' USING ERRCODE = '22023';
    END IF;
    SELECT COALESCE(pv.cost_price, p.cost_price) INTO _old_cost
    FROM product_variants pv JOIN products p ON p.id = pv.product_id WHERE pv.id = _ref.variant_id;

    -- Precio pagado (0072): el de hoy o lo pagado por unidad si hoy cuesta menos; el resto, descuento.
    _new_price := GREATEST(COALESCE(_new_price, 0), CEIL(_credit_line / _qty * 100) / 100);
    _gross := ROUND(_qty * _new_price, 2);
    _total := _total + _credit_line;
    _discount := _discount + (_gross - _credit_line);
    _oldest := LEAST(COALESCE(_oldest, _ref.order_created_at), _ref.order_created_at);

    _ret_lines := _ret_lines || jsonb_build_object(
      'line_gid', _ref.line_gid, 'product_id', _ref.product_id, 'variant_id', _ref.variant_id,
      'product_name', _ref.product_name, 'quantity', _qty, 'unit_price', ROUND(_unit_net, 2),
      'total', _credit_line, 'unit_cost', _old_cost);
    _sale_lines := _sale_lines || jsonb_build_object(
      'product_id', _new_product, 'variant_id', _new_vid, 'product_name', _new_name, 'quantity', _qty,
      'unit_price', _new_price, 'discount', _gross - _credit_line, 'total', _credit_line, 'unit_cost', _new_cost);
  END LOOP;
  _total := ROUND(_total, 2);
  _discount := ROUND(_discount, 2);

  -- Plazo desde la fecha del pedido web: pasado, PIN de un encargado. No bloquea.
  SELECT bs.pos_exchange_days INTO _days FROM business_settings bs WHERE bs.business_id = _business_id;
  _days := COALESCE(_days, 30);
  IF _requires AND _oldest < now() - make_interval(days => _days) AND NOT COALESCE(_can_close, false) THEN
    IF _late_authorization_id IS NULL THEN
      RAISE EXCEPTION 'Necesita autorización: el pedido tiene más de % días', _days USING ERRCODE = '42501';
    END IF;
    _late_authorizer := consume_authorization(_business_id, _late_authorization_id, 'late_exchange', NULL);
  END IF;

  -- Devolución del par de la web. Sin reembolso en Shopify: solo el aviso en el pedido.
  _return_number := 'DEV-' || LPAD(next_document_number(_business_id, 'return')::text, 6, '0');
  INSERT INTO sale_returns (
    business_id, online_order_id, return_number, reason, refund_method, restock, created_by, register_session_id,
    seller_employee_id, authorized_by_employee_id, exchange_credit, shopify_refund_status, web_note_status
  ) VALUES (
    _business_id, _order_id, _return_number,
    COALESCE(NULLIF(btrim(COALESCE(_reason, '')), ''), 'Cambio de talla del pedido web ' || _order.order_number),
    'exchange', true, auth.uid(), _register_id, _seller, COALESCE(_late_authorizer, _authorizer), _total,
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
    -- +1 del par devuelto; la cola de Shopify y Stockagile los ponen los triggers de sale_return_items.
    UPDATE product_variants pv SET stock_quantity = pv.stock_quantity + (_line->>'quantity')::numeric::integer, updated_at = now()
    WHERE pv.id = (_line->>'variant_id')::uuid;
  END LOOP;
  PERFORM set_config('app.stock_source', '', true);
  PERFORM set_config('app.stock_ref', '', true);
  UPDATE sale_returns sr SET total = _total WHERE sr.id = _return_id;

  -- Venta de la talla nueva, pagada entera con el valor de la web.
  SELECT COALESCE(bs.tax_rate, 21) INTO _tax_rate FROM business_settings bs WHERE bs.business_id = _business_id;
  _tax_rate := COALESCE(_tax_rate, 21);
  _subtotal := ROUND(_total / (1 + _tax_rate / 100), 2);
  _tax := ROUND(_total - _subtotal, 2);
  _new_number := generate_sale_number(_business_id);
  INSERT INTO sales (
    business_id, sale_number, client_id, subtotal, tax, total, discount, tip, register_session_id,
    payment_method, notes, created_by, seller_employee_id, voucher_amount, exchange_return_id
  ) VALUES (
    _business_id, _new_number, _order.client_id, _subtotal, _tax, _total, _discount, 0, _register_id,
    'exchange', 'Cambio del pedido web ' || _order.order_number, auth.uid(), _seller, 0, _return_id
  )
  RETURNING id INTO _new_sale_id;
  IF _total > 0 THEN
    INSERT INTO sale_payments (business_id, sale_id, method, amount)
    VALUES (_business_id, _new_sale_id, 'exchange', _total);
  END IF;

  -- El −1 de la talla nueva (y su comprobación de stock) lo ponen los triggers de sale_items.
  INSERT INTO sale_items (sale_id, product_id, variant_id, product_name, quantity, unit_price, discount, total, unit_cost)
  SELECT _new_sale_id, (l->>'product_id')::uuid, (l->>'variant_id')::uuid, l->>'product_name',
         (l->>'quantity')::numeric, (l->>'unit_price')::numeric, (l->>'discount')::numeric,
         (l->>'total')::numeric, NULLIF(l->>'unit_cost', '')::numeric
  FROM jsonb_array_elements(_sale_lines) AS l;

  -- Pagado en la web: sirve para volver a cambiar, nunca para devolver dinero en la tienda.
  _plan := CASE WHEN _total > 0 THEN jsonb_build_array(jsonb_build_object('method', 'web_order', 'amount', _total))
                ELSE '[]'::jsonb END;
  UPDATE sale_returns sr SET exchange_sale_id = _new_sale_id, exchange_allocation = _plan WHERE sr.id = _return_id;
  UPDATE sales s SET exchange_allocation = _plan WHERE s.id = _new_sale_id;

  RETURN QUERY SELECT _return_id, _return_number, _new_sale_id, _new_number, _total;
END;
$$;
REVOKE ALL ON FUNCTION public.create_web_size_exchange(uuid, uuid, jsonb, uuid, uuid, uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_web_size_exchange(uuid, uuid, jsonb, uuid, uuid, uuid, text) TO authenticated, service_role;

-- 4. Lo pagado en la web no se devuelve con dinero en la tienda ------------------------------
-- Vale para la venta del cambio y para las que vengan de volver a cambiarla (heredan el reparto).
CREATE OR REPLACE FUNCTION public.block_money_return_of_web_paid_sale()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  _alloc jsonb;
  _order_number text;
BEGIN
  IF NEW.sale_id IS NULL OR NEW.refund_method IS NOT DISTINCT FROM 'exchange' THEN RETURN NEW; END IF;
  SELECT s.exchange_allocation INTO _alloc FROM sales s WHERE s.id = NEW.sale_id;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(_alloc, '[]'::jsonb)) e WHERE e->>'method' = 'web_order') THEN
    -- El pedido web de origen, siguiendo la cadena de cambios.
    WITH RECURSIVE chain(sale_id, depth) AS (
      SELECT NEW.sale_id, 0
      UNION ALL
      SELECT r.sale_id, c.depth + 1
      FROM chain c JOIN sales s ON s.id = c.sale_id JOIN sale_returns r ON r.id = s.exchange_return_id
      WHERE c.depth < 20 AND r.sale_id IS NOT NULL
    )
    SELECT o.order_number INTO _order_number
    FROM chain c JOIN sales s ON s.id = c.sale_id JOIN sale_returns r ON r.id = s.exchange_return_id
    JOIN online_orders o ON o.id = r.online_order_id
    LIMIT 1;
    RAISE EXCEPTION 'Pagado en la web: el dinero se devuelve en el pedido %', COALESCE(_order_number, 'de Shopify')
      USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.block_money_return_of_web_paid_sale() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS trg_block_money_return_of_web_paid_sale ON public.sale_returns;
CREATE TRIGGER trg_block_money_return_of_web_paid_sale
  BEFORE INSERT ON public.sale_returns
  FOR EACH ROW EXECUTE FUNCTION public.block_money_return_of_web_paid_sale();

-- 5. El botón viejo «Cambio o devolución» ya no sirve para pedidos de Shopify ------------------
-- Cuerpo de la 0024 más el rechazo de Shopify: encolaba un +1 por línea sin saber si Shopify ya
-- lo había repuesto (plan, §1 y §7). Las devoluciones web se hacen en Shopify.
CREATE OR REPLACE FUNCTION public.create_online_order_return(
  _order_id uuid, _kind text DEFAULT 'return', _reason text DEFAULT NULL,
  _refund_method text DEFAULT NULL, _total numeric DEFAULT 0, _restock boolean DEFAULT true)
RETURNS TABLE(return_id uuid, return_number text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  _o record;
  _id uuid;
  _num text;
  _n integer;
BEGIN
  SELECT * INTO _o FROM public.online_orders WHERE id = _order_id FOR UPDATE;
  IF _o IS NULL THEN RAISE EXCEPTION 'Pedido no encontrado'; END IF;
  IF NOT (public.has_min_role(_o.business_id, 'staff') OR public.is_super_admin()) THEN
    RAISE EXCEPTION 'No tienes permisos para registrar devoluciones';
  END IF;
  IF _o.source = 'shopify' THEN
    RAISE EXCEPTION 'Los pedidos de Shopify se devuelven en Shopify; un cambio de talla en tienda, con «Cambiar talla» en el Historial'
      USING ERRCODE = '22023';
  END IF;

  SELECT COALESCE(MAX(NULLIF(regexp_replace(r.return_number, '\D', '', 'g'), '')::integer), 0) + 1
    INTO _n FROM public.online_order_returns r WHERE r.business_id = _o.business_id;
  _num := 'DEVW-' || LPAD(_n::text, 6, '0');

  INSERT INTO public.online_order_returns(business_id, order_id, return_number, kind, reason, refund_method, total, restock, created_by)
  VALUES (_o.business_id, _order_id, _num, COALESCE(_kind,'return'), _reason, _refund_method, COALESCE(_total,0), COALESCE(_restock,true), auth.uid())
  RETURNING id INTO _id;

  IF COALESCE(_restock, true) AND _o.stock_applied THEN
    PERFORM public.apply_online_order_stock(_order_id, 1);
    UPDATE public.online_orders SET stock_applied = false WHERE id = _order_id;
  END IF;

  UPDATE public.online_orders SET status = 'returned' WHERE id = _order_id;

  RETURN QUERY SELECT _id, _num;
END;
$$;
REVOKE ALL ON FUNCTION public.create_online_order_return(uuid, text, text, text, numeric, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_online_order_return(uuid, text, text, text, numeric, boolean) TO authenticated, service_role;

-- 6. Aviso en el pedido web (etiqueta «Cambio en tienda» y nota) --------------------------------
CREATE OR REPLACE FUNCTION public.claim_web_exchange_notes(_business_id uuid, _limit integer DEFAULT 20)
RETURNS TABLE(
  id uuid,
  return_number text,
  order_gid text,
  order_number text,
  sale_number text,
  lines jsonb,
  created_at timestamptz,
  attempts integer
)
LANGUAGE sql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
  WITH c AS (
    SELECT r.id
    FROM sale_returns r
    JOIN online_orders o ON o.id = r.online_order_id
    WHERE r.business_id = _business_id
      AND o.external_id IS NOT NULL
      AND r.web_note_attempts < 5
      AND (
        r.web_note_status = 'pending'
        OR (r.web_note_status = 'sending' AND r.web_note_claimed_at < now() - interval '10 minutes')
      )
    ORDER BY r.created_at
    LIMIT GREATEST(LEAST(COALESCE(_limit, 20), 50), 1)
    FOR UPDATE OF r SKIP LOCKED
  ), u AS (
    UPDATE sale_returns r
    SET web_note_status = 'sending', web_note_claimed_at = now()
    FROM c
    WHERE r.id = c.id
    RETURNING r.id, r.return_number, r.online_order_id, r.exchange_sale_id, r.created_at, r.web_note_attempts
  )
  SELECT u.id, u.return_number, o.external_id, o.order_number, s.sale_number,
         COALESCE((
           SELECT jsonb_agg(jsonb_build_object('old', ri.product_name, 'quantity', ri.quantity) ORDER BY ri.product_name)
           FROM sale_return_items ri WHERE ri.return_id = u.id
         ), '[]'::jsonb)
         || COALESCE((
           SELECT jsonb_agg(jsonb_build_object('new', si.product_name, 'quantity', si.quantity) ORDER BY si.product_name)
           FROM sale_items si WHERE si.sale_id = u.exchange_sale_id
         ), '[]'::jsonb),
         u.created_at, u.web_note_attempts
  FROM u
  JOIN online_orders o ON o.id = u.online_order_id
  LEFT JOIN sales s ON s.id = u.exchange_sale_id
  ORDER BY u.created_at;
$$;
REVOKE ALL ON FUNCTION public.claim_web_exchange_notes(uuid, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_web_exchange_notes(uuid, integer) TO service_role;

-- 7. Reembolso en Shopify con «Reponer» de un par ya cambiado en tienda ---------------------------
-- Una fila por línea de reembolso con pares de más (idempotencia y aviso en «Problemas de Shopify»).
CREATE TABLE IF NOT EXISTS public.shopify_refund_exchange_overlaps (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  order_id uuid NOT NULL REFERENCES public.online_orders(id) ON DELETE CASCADE,
  refund_line_source uuid NOT NULL UNIQUE,
  line_gid text NOT NULL,
  location_gid text,
  local_product_id uuid,
  local_variant_id uuid,
  quantity integer NOT NULL CHECK (quantity > 0),
  push_id uuid,
  return_numbers text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS shopify_refund_exchange_overlaps_business_idx
  ON public.shopify_refund_exchange_overlaps (business_id, created_at DESC);
ALTER TABLE public.shopify_refund_exchange_overlaps ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.shopify_refund_exchange_overlaps FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.shopify_refund_exchange_overlaps TO authenticated;
GRANT ALL ON public.shopify_refund_exchange_overlaps TO service_role;
DROP POLICY IF EXISTS "Admins view refund exchange overlaps" ON public.shopify_refund_exchange_overlaps;
CREATE POLICY "Admins view refund exchange overlaps" ON public.shopify_refund_exchange_overlaps
  FOR SELECT TO authenticated USING (public.has_min_role(business_id, 'admin'));

-- _lines: [{refund_line_source, line_gid, location_gid, quantity, refundable_now}] de las líneas que
-- el reembolso repone. Pares de más de una línea = cambiados en PYMOVA − los que Shopify aún deja
-- reembolsar − los ya quitados antes. Devuelve, por línea, cuántos de sus pares sobran (para no
-- mandarlos a Stockagile). Solo el servidor (aviso refunds/create).
CREATE OR REPLACE FUNCTION public.apply_refund_after_exchange(_business_id uuid, _order_gid text, _lines jsonb)
RETURNS TABLE(refund_line_source uuid, excess integer)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
#variable_conflict use_column
DECLARE
  _order_id uuid;
  _l jsonb;
  _src uuid;
  _qty integer;
  _exchanged numeric;
  _done numeric;
  _excess integer;
  _existing integer;
  _variant uuid;
  _product uuid;
  _numbers text;
  _push uuid;
  _overlap uuid;
BEGIN
  -- Bloquea el pedido: dos avisos a la vez (el vaciado de la cola no los reclama) esperan su turno,
  -- y así el mismo aviso repetido devuelve lo apuntado y dos reembolsos de la misma línea no restan
  -- dos veces. create_web_size_exchange bloquea la misma fila (revisión de Shopify de la #122).
  SELECT o.id INTO _order_id FROM online_orders o
  WHERE o.business_id = _business_id AND o.source = 'shopify' AND o.external_id = _order_gid
  FOR UPDATE;
  IF _order_id IS NULL OR _lines IS NULL OR jsonb_typeof(_lines) <> 'array' THEN RETURN; END IF;
  IF NOT EXISTS (SELECT 1 FROM sale_returns r WHERE r.online_order_id = _order_id) THEN RETURN; END IF;

  FOR _l IN SELECT * FROM jsonb_array_elements(_lines) LOOP
    _src := NULLIF(_l->>'refund_line_source', '')::uuid;
    _qty := COALESCE((_l->>'quantity')::integer, 0);
    CONTINUE WHEN _src IS NULL OR _qty <= 0 OR NULLIF(_l->>'line_gid', '') IS NULL;

    -- El mismo aviso otra vez: lo que ya se apuntó.
    SELECT ov.quantity INTO _existing FROM shopify_refund_exchange_overlaps ov WHERE ov.refund_line_source = _src;
    IF FOUND THEN
      refund_line_source := _src; excess := _existing; RETURN NEXT;
      CONTINUE;
    END IF;

    _exchanged := web_line_exchanged(_order_id, _l->>'line_gid');
    CONTINUE WHEN _exchanged <= 0;
    SELECT COALESCE(SUM(ov.quantity), 0) INTO _done FROM shopify_refund_exchange_overlaps ov
    WHERE ov.order_id = _order_id AND ov.line_gid = _l->>'line_gid';
    _excess := LEAST(_qty, GREATEST(0, _exchanged - COALESCE((_l->>'refundable_now')::integer, 0) - _done))::integer;
    CONTINUE WHEN _excess <= 0;

    SELECT ri.variant_id, ri.product_id INTO _variant, _product
    FROM sale_return_items ri JOIN sale_returns r ON r.id = ri.return_id
    WHERE r.online_order_id = _order_id AND ri.online_line_id = _l->>'line_gid'
    ORDER BY r.created_at LIMIT 1;
    SELECT string_agg(DISTINCT r.return_number, ', ') INTO _numbers
    FROM sale_return_items ri JOIN sale_returns r ON r.id = ri.return_id
    WHERE r.online_order_id = _order_id AND ri.online_line_id = _l->>'line_gid';

    INSERT INTO shopify_refund_exchange_overlaps (
      business_id, order_id, refund_line_source, line_gid, location_gid, local_product_id, local_variant_id,
      quantity, return_numbers
    ) VALUES (
      _business_id, _order_id, _src, _l->>'line_gid', NULLIF(_l->>'location_gid', ''), _product, _variant,
      _excess, _numbers
    )
    ON CONFLICT ON CONSTRAINT shopify_refund_exchange_overlaps_refund_line_source_key DO NOTHING
    RETURNING id INTO _overlap;
    IF _overlap IS NULL THEN
      -- Ya apuntado entre medias: lo apuntado, nunca 0 (si no, iría el +1 a Stockagile).
      SELECT ov.quantity INTO _existing FROM shopify_refund_exchange_overlaps ov WHERE ov.refund_line_source = _src;
      refund_line_source := _src; excess := COALESCE(_existing, _excess); RETURN NEXT;
      CONTINUE;
    END IF;

    -- −N en la ubicación del reembolso: Shopify sumó un par que ya estaba contado.
    INSERT INTO shopify_inventory_pushes (
      business_id, local_product_id, local_variant_id, delta, reason, source_table, source_id, location_gid
    ) VALUES (
      _business_id, _product, _variant, -_excess, 'refund_after_exchange', 'shopify_refund_exchange_overlaps',
      _overlap, NULLIF(_l->>'location_gid', '')
    )
    RETURNING id INTO _push;
    UPDATE shopify_refund_exchange_overlaps ov SET push_id = _push WHERE ov.id = _overlap;
    PERFORM recompute_local_stock(_business_id, _product, _variant, 'shopify');

    refund_line_source := _src; excess := _excess; RETURN NEXT;
  END LOOP;
END;
$$;
REVOKE ALL ON FUNCTION public.apply_refund_after_exchange(uuid, text, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.apply_refund_after_exchange(uuid, text, jsonb) TO service_role;

-- 8. ¿Hay trabajo del TPV para Shopify? (cuerpo de la 0071 más los avisos en pedidos web) -------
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
    ) OR EXISTS (
      SELECT 1 FROM sale_returns r
      JOIN shopify_connections sc ON sc.business_id = r.business_id
      WHERE sc.pos_orders_enabled AND r.online_order_id IS NOT NULL AND r.web_note_attempts < 5
        AND (
          r.web_note_status = 'pending'
          OR (r.web_note_status = 'sending' AND r.web_note_claimed_at < now() - interval '10 minutes')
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

-- 9. Fallos visibles y reintento ---------------------------------------------------------------
-- get_shopify_problems (cuerpo de la 0071) más:
--   · 'cambio_web': el aviso en el pedido web de un cambio de talla;
--   · 'reembolso_cambiado' (estado 'notice', 30 días): un par cambiado en tienda que luego se
--     reembolsó en Shopify con «Reponer». No se reintenta: es para que alguien lo mire.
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
  ORDER BY 7 DESC
  LIMIT 200;
END;
$$;
REVOKE ALL ON FUNCTION public.get_shopify_problems(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_shopify_problems(uuid) TO authenticated, service_role;

-- retry_shopify_problems (cuerpo de la 0071) más los avisos en pedidos web (cuentan como ventas).
CREATE OR REPLACE FUNCTION public.retry_shopify_problems(_business_id uuid)
RETURNS TABLE(sales_count integer, returns_count integer, stock_count integer, webhooks_count integer)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  _s integer;
  _c integer;
  _x integer;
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
  SET web_note_status = 'pending', web_note_attempts = 0, web_note_claimed_at = NULL
  WHERE business_id = _business_id AND web_note_status = 'failed';
  GET DIAGNOSTICS _x = ROW_COUNT;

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

  RETURN QUERY SELECT _s + _c + _x, _r, _q + _m, _w;
END;
$$;
REVOKE ALL ON FUNCTION public.retry_shopify_problems(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.retry_shopify_problems(uuid) TO authenticated, service_role;
