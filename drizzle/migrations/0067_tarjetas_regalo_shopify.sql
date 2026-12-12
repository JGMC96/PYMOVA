-- 0067 · Cobrar en el TPV con las tarjetas regalo de Shopify (tuilus.com), y S11.
--
-- Plan aprobado por el usuario el 12/12/2026 (nota 2026-12-11_plan_tpv_tarjetas_regalo_shopify.md).
-- · El saldo se descuenta en Shopify al cobrar, desde la edge function pos-gift-card
--   (giftCardDebit), con una clave por intento para no descontar dos veces. Cada movimiento queda
--   en gift_card_charges; la venta enlaza su cobro (create_sale_with_items, línea 'gift_card' de
--   _payments) y una devolución a la tarjeta (create_sale_return, reembolso 'gift_card') se
--   devuelve con giftCardCredit. El código completo de la tarjeta no se guarda nunca: solo su id
--   de Shopify y los últimos caracteres.
-- · gift_card_lookups limita las búsquedas fallidas de códigos (lo escribe y lo lee el servidor).
-- · En la primera versión, una tarjeta regalo no se combina con un vale de PYMOVA.
-- · S11 (auditoría del 10/12): la forma de pago de una venta tiene que ser una conocida (al
--   principio de la RPC y con CHECK en sales.payment_method y sale_payments.method).
-- · La caja no cambia: register_expected_cash (0065) solo suma la parte en efectivo.
--
-- Aditiva e idempotente.

-- 1. Movimientos de tarjetas regalo de Shopify ---------------------------------------------
CREATE TABLE IF NOT EXISTS public.gift_card_charges (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('debit', 'credit')),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'done', 'failed', 'refunded')),
  idempotency_key uuid NOT NULL,
  shopify_gift_card_id text NOT NULL CHECK (shopify_gift_card_id ~ '^gid://shopify/GiftCard/[0-9]+$'),
  last_characters text CHECK (last_characters IS NULL OR length(last_characters) BETWEEN 1 AND 8),
  amount numeric(12,2) NOT NULL CHECK (amount > 0),
  currency text,
  shopify_transaction_id text,
  balance_after numeric(12,2),
  sale_id uuid REFERENCES public.sales(id) ON DELETE SET NULL,
  return_id uuid REFERENCES public.sale_returns(id) ON DELETE SET NULL,
  debit_id uuid REFERENCES public.gift_card_charges(id) ON DELETE SET NULL,
  error text,
  created_by uuid,
  employee_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS gift_card_charges_sale_idx ON public.gift_card_charges (sale_id) WHERE sale_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS gift_card_charges_return_idx ON public.gift_card_charges (return_id) WHERE return_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS gift_card_charges_open_idx ON public.gift_card_charges (business_id, created_at)
  WHERE kind = 'debit' AND status = 'done' AND sale_id IS NULL;

ALTER TABLE public.gift_card_charges ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.gift_card_charges FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.gift_card_charges TO authenticated;
GRANT ALL ON public.gift_card_charges TO service_role;
DROP POLICY IF EXISTS "Members view gift card charges" ON public.gift_card_charges;
CREATE POLICY "Members view gift card charges" ON public.gift_card_charges
  FOR SELECT TO authenticated USING (public.is_member_of_business(business_id));

-- 2. Búsquedas de códigos (sin el código) ----------------------------------------------------
-- Límite de búsquedas fallidas, y prueba de que quien descuenta ha escrito el código: solo se
-- descuenta de una tarjeta que esa cuenta encontró por su código hace poco (gift_card_id).
CREATE TABLE IF NOT EXISTS public.gift_card_lookups (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  user_id uuid NOT NULL,
  found boolean NOT NULL,
  gift_card_id text CHECK (gift_card_id IS NULL OR gift_card_id ~ '^gid://shopify/GiftCard/[0-9]+$'),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS gift_card_lookups_user_idx ON public.gift_card_lookups (user_id, created_at);
CREATE INDEX IF NOT EXISTS gift_card_lookups_card_idx ON public.gift_card_lookups (user_id, gift_card_id, created_at)
  WHERE gift_card_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS gift_card_lookups_business_idx ON public.gift_card_lookups (business_id, created_at);
ALTER TABLE public.gift_card_lookups ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.gift_card_lookups FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.gift_card_lookups TO service_role;

-- 3. La línea de tarjeta regalo de una venta lleva su cobro ---------------------------------
ALTER TABLE public.sale_payments ADD COLUMN IF NOT EXISTS gift_card_charge_id uuid
  REFERENCES public.gift_card_charges(id) ON DELETE SET NULL;

-- 4. S11: solo formas de pago conocidas -----------------------------------------------------
-- 'transfer' queda para las ventas antiguas: el TPV ya no la ofrece (PR #96).
ALTER TABLE public.sales DROP CONSTRAINT IF EXISTS sales_payment_method_check;
ALTER TABLE public.sales ADD CONSTRAINT sales_payment_method_check
  CHECK (payment_method IN ('cash', 'card', 'transfer', 'store_credit', 'mixed', 'gift_card'));
ALTER TABLE public.sale_payments DROP CONSTRAINT IF EXISTS sale_payments_method_check;
ALTER TABLE public.sale_payments ADD CONSTRAINT sale_payments_method_check
  CHECK (method IN ('cash', 'card', 'transfer', 'gift_card'));
ALTER TABLE public.sale_payments DROP CONSTRAINT IF EXISTS sale_payments_gift_card_charge_check;
ALTER TABLE public.sale_payments ADD CONSTRAINT sale_payments_gift_card_charge_check
  CHECK ((method = 'gift_card') = (gift_card_charge_id IS NOT NULL));

-- 5. Registrar una venta: la tarjeta regalo y la forma de pago válida ------------------------
CREATE OR REPLACE FUNCTION public.create_sale_with_items(
  _business_id uuid,
  _items jsonb,
  _payment_method text DEFAULT 'cash',
  _client_id uuid DEFAULT NULL,
  _notes text DEFAULT NULL,
  _subtotal numeric DEFAULT 0,
  _tax numeric DEFAULT 0,
  _total numeric DEFAULT 0,
  _discount numeric DEFAULT 0,
  _tip numeric DEFAULT 0,
  _cash_received numeric DEFAULT NULL,
  _change_given numeric DEFAULT NULL,
  _register_session_id uuid DEFAULT NULL,
  _seller_session_id uuid DEFAULT NULL,
  _authorization_id uuid DEFAULT NULL,
  _voucher_code text DEFAULT NULL,
  _voucher_amount numeric DEFAULT NULL,
  _payments jsonb DEFAULT NULL
)
RETURNS TABLE(sale_id uuid, sale_number text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
#variable_conflict use_column
DECLARE
  _sale_id uuid;
  _number text;
  _tax_rate numeric;
  _register_status text;
  _item jsonb;
  _pid uuid;
  _vid uuid;
  _variant_product uuid;
  _qty numeric;
  _price numeric;
  _cost numeric;
  _catalog_name text;
  _line_name text;
  _gross numeric;
  _net numeric;
  _line_discount numeric;
  _net_sum numeric := 0;
  _discount_calc numeric := 0;
  _subtotal_calc numeric;
  _tax_calc numeric;
  _total_calc numeric;
  _lines jsonb := '[]'::jsonb;
  _seller uuid;
  _discount_pct numeric;
  _max_pct numeric;
  _authorizer uuid;
  _custom boolean;
  _voucher store_vouchers%ROWTYPE;
  _voucher_amt numeric := 0;
  _due numeric;
  _pay jsonb;
  _pay_method text;
  _pay_amount numeric;
  _pay_sum numeric := 0;
  _pay_count integer := 0;
  _pay_cash numeric := 0;
  _pay_lines jsonb := '[]'::jsonb;
  _pay_charge uuid;
  _gift_charge uuid;
  _gift_amount numeric;
BEGIN
  IF NOT is_member_of_business(_business_id) THEN
    RAISE EXCEPTION 'No tienes permiso para registrar ventas en este negocio' USING ERRCODE = '42501';
  END IF;

  -- S11 (auditoría 10/12): la forma de pago tiene que ser una conocida; si no, la venta no
  -- contaría en el arqueo ni en los informes.
  IF _payment_method IS NULL OR _payment_method NOT IN ('cash', 'card', 'store_credit', 'mixed', 'gift_card') THEN
    RAISE EXCEPTION 'Forma de pago no válida: %', COALESCE(_payment_method, '(vacía)') USING ERRCODE = '22023';
  END IF;

  -- Vendedor: el de la sesión de vendedor (PIN) o, sin ella, el empleado de la cuenta.
  IF _seller_session_id IS NOT NULL THEN
    _seller := seller_from_session(_business_id, _seller_session_id);
  ELSE
    _seller := default_seller_employee(_business_id);
  END IF;

  IF _items IS NULL OR jsonb_typeof(_items) <> 'array' OR jsonb_array_length(_items) = 0 THEN
    RAISE EXCEPTION 'La venta debe tener al menos una línea' USING ERRCODE = '22023';
  END IF;

  IF _client_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM clients c WHERE c.id = _client_id AND c.business_id = _business_id
  ) THEN
    RAISE EXCEPTION 'El cliente no pertenece a este negocio' USING ERRCODE = '42501';
  END IF;

  IF _register_session_id IS NOT NULL THEN
    SELECT s.status INTO _register_status
    FROM cash_register_sessions s
    WHERE s.id = _register_session_id AND s.business_id = _business_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'La caja no pertenece a este negocio' USING ERRCODE = '42501';
    END IF;
    IF _register_status <> 'open' THEN
      RAISE EXCEPTION 'La caja está cerrada' USING ERRCODE = '22023';
    END IF;
  ELSE
    -- Sin caja indicada: la venta va a la caja abierta del negocio, si la hay.
    SELECT s.id INTO _register_session_id
    FROM cash_register_sessions s
    WHERE s.business_id = _business_id AND s.status = 'open'
    LIMIT 1;
  END IF;

  IF _register_session_id IS NULL AND COALESCE(_payment_method, 'cash') = 'cash' THEN
    RAISE EXCEPTION 'Abre la caja para cobrar en efectivo' USING ERRCODE = '22023';
  END IF;

  IF COALESCE(_tip, 0) < 0 THEN
    RAISE EXCEPTION 'La propina no puede ser negativa' USING ERRCODE = '22023';
  END IF;

  -- Mismo tipo de IVA que usa el TPV (business_settings.tax_rate; 21 si no hay fila)
  SELECT COALESCE(bs.tax_rate, 21) INTO _tax_rate FROM business_settings bs WHERE bs.business_id = _business_id;
  IF NOT FOUND THEN _tax_rate := 21; END IF;

  FOR _item IN SELECT * FROM jsonb_array_elements(_items) LOOP
    _pid := NULLIF(NULLIF(_item->>'product_id', ''), 'null')::uuid;
    _vid := NULLIF(NULLIF(_item->>'variant_id', ''), 'null')::uuid;
    _qty := COALESCE((_item->>'quantity')::numeric, 1);
    _line_name := NULLIF(btrim(COALESCE(_item->>'product_name', '')), '');
    _custom := _pid IS NULL AND _vid IS NULL AND COALESCE(_item->>'custom', '') = 'true';

    IF _qty <= 0 THEN
      RAISE EXCEPTION 'La cantidad de "%" debe ser mayor que 0', COALESCE(_line_name, 'la línea') USING ERRCODE = '22023';
    END IF;

    IF _vid IS NOT NULL THEN
      SELECT pv.price, COALESCE(pv.cost_price, p.cost_price), p.name || ' · ' || pv.name, pv.product_id
      INTO _price, _cost, _catalog_name, _variant_product
      FROM product_variants pv
      JOIN products p ON p.id = pv.product_id
      WHERE pv.id = _vid AND pv.business_id = _business_id AND p.business_id = _business_id
        AND pv.is_active;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'La variante "%" no pertenece a este negocio o no está activa', COALESCE(_line_name, _vid::text) USING ERRCODE = '42501';
      END IF;
      IF _pid IS NOT NULL AND _pid <> _variant_product THEN
        RAISE EXCEPTION 'La variante "%" no corresponde al producto indicado', COALESCE(_line_name, _vid::text) USING ERRCODE = '22023';
      END IF;
      _pid := _variant_product;
    ELSIF _pid IS NOT NULL THEN
      SELECT p.price, p.cost_price, p.name
      INTO _price, _cost, _catalog_name
      FROM products p
      WHERE p.id = _pid AND p.business_id = _business_id;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'El producto "%" no pertenece a este negocio', COALESCE(_line_name, _pid::text) USING ERRCODE = '42501';
      END IF;
    ELSIF _custom THEN
      -- «Varios»: línea libre (outlet, artículos sin subir). Descripción y precio los pone
      -- quien vende; sin coste ni stock, y sin producto, para que no toque inventario.
      -- El TPV ya manda el nombre con «Varios · » delante: se quita para no repetirlo.
      _line_name := NULLIF(btrim(regexp_replace(COALESCE(_line_name, ''), '^Varios\s*·\s*', '', 'i')), '');
      IF _line_name IS NULL THEN
        RAISE EXCEPTION 'Escribe qué se vende en la línea de Varios' USING ERRCODE = '22023';
      END IF;
      IF length(_line_name) > 120 THEN
        RAISE EXCEPTION 'La descripción de Varios no puede pasar de 120 caracteres' USING ERRCODE = '22023';
      END IF;
      _price := ROUND(NULLIF(_item->>'unit_price', '')::numeric, 2);
      IF _price IS NULL OR _price <= 0 OR _price >= 100000 THEN
        RAISE EXCEPTION 'El precio de "%" debe estar entre 0,01 y 99.999,99 €', _line_name USING ERRCODE = '22023';
      END IF;
      _cost := NULL;
      _catalog_name := 'Varios · ' || _line_name;
      _line_name := _catalog_name;
    ELSE
      RAISE EXCEPTION 'Cada línea debe tener un producto del catálogo' USING ERRCODE = '22023';
    END IF;

    -- Precio del catálogo (IVA incluido); el total de la línea que manda el TPV es el neto (bruto − descuento).
    _gross := ROUND(_qty * COALESCE(_price, 0), 2);
    _net := ROUND(COALESCE((_item->>'total')::numeric, _gross), 2);
    _line_discount := ROUND(_gross - _net, 2);
    IF _line_discount < 0 OR _line_discount > _gross THEN
      RAISE EXCEPTION 'El descuento de "%" no cuadra: bruto %, neto %', COALESCE(_line_name, _catalog_name), _gross, _net USING ERRCODE = '22023';
    END IF;

    _net_sum := _net_sum + _net;
    _discount_calc := _discount_calc + _line_discount;
    _lines := _lines || jsonb_build_object(
      'product_id', _pid,
      'variant_id', _vid,
      'product_name', COALESCE(_line_name, _catalog_name),
      'quantity', _qty,
      'unit_price', _price,
      'discount', _line_discount,
      'total', _net,
      'unit_cost', _cost
    );
  END LOOP;

  -- IVA incluido: el total es lo que paga el cliente; base y cuota se deducen de él.
  _total_calc := ROUND(_net_sum, 2);
  _subtotal_calc := ROUND(_total_calc / (1 + _tax_rate / 100), 2);
  _tax_calc := ROUND(_total_calc - _subtotal_calc, 2);

  IF abs(_subtotal_calc - COALESCE(_subtotal, 0)) > 0.02
     OR abs(_discount_calc - COALESCE(_discount, 0)) > 0.02
     OR abs(_tax_calc - COALESCE(_tax, 0)) > 0.02
     OR abs(_total_calc - COALESCE(_total, 0)) > 0.02 THEN
    RAISE EXCEPTION 'Los importes no cuadran. Calculado: base %, descuento %, IVA %, total %. Recibido: %, %, %, %',
      _subtotal_calc, _discount_calc, _tax_calc, _total_calc,
      COALESCE(_subtotal, 0), COALESCE(_discount, 0), COALESCE(_tax, 0), COALESCE(_total, 0)
      USING ERRCODE = '22023';
  END IF;

  -- Pago con vale de tienda: una parte (o todo) del total sale del saldo del vale; el resto
  -- (más la propina) se cobra con el método indicado. Sin resto, el método es el vale.
  _voucher_amt := ROUND(COALESCE(_voucher_amount, 0), 2);
  IF NULLIF(btrim(COALESCE(_voucher_code, '')), '') IS NOT NULL OR _voucher_amt <> 0 THEN
    IF NULLIF(btrim(COALESCE(_voucher_code, '')), '') IS NULL OR _voucher_amt <= 0 THEN
      RAISE EXCEPTION 'Indica el vale y el importe que se paga con él' USING ERRCODE = '22023';
    END IF;
    SELECT * INTO _voucher FROM store_vouchers v
    WHERE v.business_id = _business_id AND upper(v.code) = upper(btrim(_voucher_code))
    FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'No hay ningún vale con el código %', btrim(_voucher_code) USING ERRCODE = '22023';
    END IF;
    IF _voucher.status = 'void' THEN
      RAISE EXCEPTION 'El vale % está anulado', _voucher.code USING ERRCODE = '22023';
    END IF;
    IF _voucher.expires_at IS NOT NULL AND _voucher.expires_at < now() THEN
      RAISE EXCEPTION 'El vale % caducó el %', _voucher.code, to_char(_voucher.expires_at AT TIME ZONE 'Europe/Madrid', 'DD/MM/YYYY') USING ERRCODE = '22023';
    END IF;
    IF _voucher_amt > _voucher.balance THEN
      RAISE EXCEPTION 'El vale % solo tiene % € de saldo', _voucher.code, _voucher.balance USING ERRCODE = '22023';
    END IF;
    IF _voucher_amt > _total_calc THEN
      RAISE EXCEPTION 'El vale no puede pagar más que el total de la venta (% €)', _total_calc USING ERRCODE = '22023';
    END IF;
  END IF;

  _due := ROUND(_total_calc + COALESCE(_tip, 0) - _voucher_amt, 2);
  IF _voucher_amt > 0 AND _due = 0 THEN
    _payment_method := 'store_credit';
  ELSIF _payment_method = 'store_credit' THEN
    RAISE EXCEPTION 'Faltan % € por cobrar con otro método', _due USING ERRCODE = '22023';
  END IF;

  -- Pago mixto (0065): lo que queda por cobrar (total + propina − vale) se reparte entre
  -- efectivo y tarjeta. El entregado y el cambio son solo de la parte en efectivo.
  IF _payments IS NOT NULL AND jsonb_typeof(_payments) = 'array' AND jsonb_array_length(_payments) > 0 THEN
    IF _due <= 0 THEN
      RAISE EXCEPTION 'No queda nada por cobrar: no hace falta repartir el pago' USING ERRCODE = '22023';
    END IF;
    FOR _pay IN SELECT * FROM jsonb_array_elements(_payments) LOOP
      _pay_method := btrim(COALESCE(_pay->>'method', ''));
      _pay_amount := ROUND(NULLIF(_pay->>'amount', '')::numeric, 2);
      _pay_charge := NULL;
      IF _pay_method NOT IN ('cash', 'card', 'gift_card') THEN
        RAISE EXCEPTION 'Solo se puede pagar con efectivo y tarjeta, o con tarjeta regalo' USING ERRCODE = '22023';
      END IF;
      -- Tarjeta regalo de Shopify (0067): el saldo ya se descontó en Shopify (pos-gift-card);
      -- aquí se comprueba ese cobro y se enlaza a la venta, una sola vez.
      IF _pay_method = 'gift_card' THEN
        IF _voucher_amt > 0 THEN
          RAISE EXCEPTION 'En una misma venta no se pueden usar un vale y una tarjeta regalo' USING ERRCODE = '22023';
        END IF;
        _pay_charge := NULLIF(_pay->>'charge_id', '')::uuid;
        SELECT c.id, c.amount INTO _gift_charge, _gift_amount
        FROM gift_card_charges c
        WHERE c.id = _pay_charge AND c.business_id = _business_id AND c.kind = 'debit'
          AND c.status = 'done' AND c.sale_id IS NULL
        FOR UPDATE;
        IF _gift_charge IS NULL THEN
          RAISE EXCEPTION 'El cobro de la tarjeta regalo no es válido o ya se usó' USING ERRCODE = '22023';
        END IF;
        IF _pay_amount IS DISTINCT FROM _gift_amount THEN
          RAISE EXCEPTION 'El importe de la tarjeta regalo (% €) no es el que se descontó (% €)', _pay_amount, _gift_amount
            USING ERRCODE = '22023';
        END IF;
      END IF;
      IF _pay_amount IS NULL OR _pay_amount <= 0 THEN
        RAISE EXCEPTION 'Cada forma de pago tiene que llevar un importe mayor que 0' USING ERRCODE = '22023';
      END IF;
      IF _pay_lines @> jsonb_build_array(jsonb_build_object('method', _pay_method)) THEN
        RAISE EXCEPTION 'Cada forma de pago solo puede salir una vez' USING ERRCODE = '22023';
      END IF;
      _pay_lines := _pay_lines || jsonb_build_object('method', _pay_method, 'amount', _pay_amount, 'charge_id', _pay_charge);
      _pay_sum := _pay_sum + _pay_amount;
      _pay_count := _pay_count + 1;
      IF _pay_method = 'cash' THEN _pay_cash := _pay_amount; END IF;
    END LOOP;
    IF ROUND(_pay_sum, 2) <> _due THEN
      RAISE EXCEPTION 'Las formas de pago suman % € y hay que cobrar % €', ROUND(_pay_sum, 2), _due USING ERRCODE = '22023';
    END IF;
    IF _pay_cash > 0 AND _register_session_id IS NULL THEN
      RAISE EXCEPTION 'Abre la caja para cobrar en efectivo' USING ERRCODE = '22023';
    END IF;
    IF _cash_received IS NOT NULL AND (_pay_cash = 0 OR _cash_received < _pay_cash) THEN
      RAISE EXCEPTION 'El efectivo recibido es menor que la parte en efectivo' USING ERRCODE = '22023';
    END IF;
    _payment_method := CASE WHEN _pay_count = 1 THEN _pay_lines->0->>'method' ELSE 'mixed' END;
  ELSE
    IF _payment_method IN ('mixed', 'gift_card') THEN
      RAISE EXCEPTION 'Indica cuánto se cobra con cada forma de pago' USING ERRCODE = '22023';
    END IF;
    IF _cash_received IS NOT NULL AND _cash_received < _due THEN
      RAISE EXCEPTION 'El efectivo recibido es menor que el total' USING ERRCODE = '22023';
    END IF;
    IF _due > 0 THEN
      _pay_lines := jsonb_build_array(jsonb_build_object('method', COALESCE(_payment_method, 'cash'), 'amount', _due));
      IF COALESCE(_payment_method, 'cash') = 'cash' THEN _pay_cash := _due; END IF;
    END IF;
  END IF;

  -- Descuento por encima del máximo de quien vende: hace falta la autorización (PIN) de
  -- alguien con un máximo suficiente. Solo en negocios con dependientes con PIN.
  IF _seller IS NOT NULL AND _discount_calc > 0 AND business_requires_seller(_business_id) THEN
    _discount_pct := ROUND(_discount_calc / NULLIF(_net_sum + _discount_calc, 0) * 100, 2);
    SELECT p.max_discount_pct INTO _max_pct FROM employee_effective_permissions(_seller) p;
    IF _discount_pct > COALESCE(_max_pct, 0) THEN
      IF _authorization_id IS NULL THEN
        RAISE EXCEPTION 'Necesita autorización: el descuento es del % %% y el máximo de esta persona es del % %%',
          _discount_pct, COALESCE(_max_pct, 0) USING ERRCODE = '42501';
      END IF;
      _authorizer := consume_authorization(_business_id, _authorization_id, 'discount', _discount_pct);
    END IF;
  END IF;

  _number := generate_sale_number(_business_id);

  INSERT INTO sales (
    business_id, sale_number, client_id, subtotal, tax, total,
    discount, tip, cash_received, change_given, register_session_id,
    payment_method, notes, created_by, seller_employee_id, authorized_by_employee_id,
    voucher_id, voucher_amount
  ) VALUES (
    _business_id, _number, _client_id, _subtotal_calc, _tax_calc, _total_calc,
    _discount_calc, COALESCE(_tip, 0), _cash_received, _change_given,
    _register_session_id, _payment_method, _notes, auth.uid(), _seller, _authorizer,
    CASE WHEN _voucher_amt > 0 THEN _voucher.id END, _voucher_amt
  )
  RETURNING id INTO _sale_id;

  IF _voucher_amt > 0 THEN
    UPDATE store_vouchers v
    SET balance = v.balance - _voucher_amt,
        status = CASE WHEN v.balance - _voucher_amt = 0 THEN 'used' ELSE 'active' END,
        updated_at = now()
    WHERE v.id = _voucher.id;
    INSERT INTO store_voucher_movements (business_id, voucher_id, kind, amount, balance_after, sale_id, employee_id, created_by)
    VALUES (_business_id, _voucher.id, 'redeem', -_voucher_amt, _voucher.balance - _voucher_amt, _sale_id, _seller, auth.uid());
  END IF;

  -- Formas de pago de la venta (0065): una línea por forma de pago, sin el vale. La de tarjeta
  -- regalo lleva su cobro de Shopify (0067), que queda enlazado a esta venta.
  INSERT INTO sale_payments (business_id, sale_id, method, amount, cash_received, change_given, gift_card_charge_id)
  SELECT _business_id, _sale_id, p->>'method', (p->>'amount')::numeric,
         CASE WHEN p->>'method' = 'cash' THEN _cash_received END,
         CASE WHEN p->>'method' = 'cash' THEN _change_given END,
         NULLIF(p->>'charge_id', '')::uuid
  FROM jsonb_array_elements(_pay_lines) AS p;
  UPDATE gift_card_charges c SET sale_id = _sale_id, updated_at = now()
  WHERE c.id IN (SELECT NULLIF(p->>'charge_id', '')::uuid FROM jsonb_array_elements(_pay_lines) AS p)
    AND c.business_id = _business_id;

  INSERT INTO sale_items (sale_id, product_id, variant_id, product_name, quantity, unit_price, discount, total, unit_cost)
  SELECT
    _sale_id,
    NULLIF(l->>'product_id', '')::uuid,
    NULLIF(l->>'variant_id', '')::uuid,
    l->>'product_name',
    (l->>'quantity')::numeric,
    (l->>'unit_price')::numeric,
    (l->>'discount')::numeric,
    (l->>'total')::numeric,
    NULLIF(l->>'unit_cost', '')::numeric
  FROM jsonb_array_elements(_lines) AS l;

  RETURN QUERY SELECT _sale_id, _number;
END;
$$;
REVOKE ALL ON FUNCTION public.create_sale_with_items(uuid, jsonb, text, uuid, text, numeric, numeric, numeric, numeric, numeric, numeric, numeric, uuid, uuid, uuid, text, numeric, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_sale_with_items(uuid, jsonb, text, uuid, text, numeric, numeric, numeric, numeric, numeric, numeric, numeric, uuid, uuid, uuid, text, numeric, jsonb) TO authenticated, service_role;

-- 6. Devolver: el reembolso a la tarjeta regalo --------------------------------------------
CREATE OR REPLACE FUNCTION public.create_sale_return(
  _business_id uuid,
  _sale_id uuid,
  _items jsonb,
  _reason text DEFAULT NULL,
  _refund_method text DEFAULT NULL,
  _restock boolean DEFAULT true,
  _seller_session_id uuid DEFAULT NULL,
  _authorization_id uuid DEFAULT NULL
)
RETURNS TABLE(return_id uuid, return_number text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
#variable_conflict use_column
DECLARE
  _return_id uuid;
  _number text;
  _item jsonb;
  _sale_item sale_items%ROWTYPE;
  _qty numeric;
  _already numeric;
  _line_total numeric;
  _unit_net numeric;
  _total numeric := 0;
  _register_id uuid;
  _seller uuid;
  _can_return boolean;
  _authorizer uuid;
  _client uuid;
  _voucher_id uuid;
  _gift_paid numeric;
  _gift_back numeric;
BEGIN
  IF NOT is_member_of_business(_business_id) THEN
    RAISE EXCEPTION 'No tienes permiso para registrar devoluciones en este negocio' USING ERRCODE = '42501';
  END IF;
  IF _seller_session_id IS NOT NULL THEN
    _seller := seller_from_session(_business_id, _seller_session_id);
  ELSE
    _seller := default_seller_employee(_business_id);
  END IF;
  -- Sin permiso de devoluciones, hace falta la autorización (PIN) de alguien que lo tenga.
  IF _seller IS NOT NULL AND business_requires_seller(_business_id) THEN
    SELECT p.can_return INTO _can_return FROM employee_effective_permissions(_seller) p;
    IF NOT COALESCE(_can_return, false) THEN
      IF _authorization_id IS NULL THEN
        RAISE EXCEPTION 'Necesita autorización: esta persona no puede hacer devoluciones' USING ERRCODE = '42501';
      END IF;
      _authorizer := consume_authorization(_business_id, _authorization_id, 'return', NULL);
    END IF;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM sales s WHERE s.id = _sale_id AND s.business_id = _business_id) THEN
    RAISE EXCEPTION 'Venta no encontrada';
  END IF;
  IF _items IS NULL OR jsonb_typeof(_items) <> 'array' OR jsonb_array_length(_items) = 0 THEN
    RAISE EXCEPTION 'Selecciona al menos una línea a devolver';
  END IF;
  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(_items) e
    GROUP BY e->>'sale_item_id'
    HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION 'Cada línea de la venta solo puede aparecer una vez en la devolución' USING ERRCODE = '22023';
  END IF;
  IF _refund_method IS NOT NULL AND _refund_method NOT IN ('cash', 'card', 'transfer', 'store_credit', 'gift_card') THEN
    RAISE EXCEPTION 'Método de reembolso no válido: %', _refund_method USING ERRCODE = '22023';
  END IF;

  -- El dinero sale de la caja abierta; en efectivo, hace falta una.
  SELECT c.id INTO _register_id
  FROM cash_register_sessions c
  WHERE c.business_id = _business_id AND c.status = 'open'
  LIMIT 1;
  IF _refund_method = 'cash' AND _register_id IS NULL THEN
    RAISE EXCEPTION 'Abre la caja para devolver en efectivo' USING ERRCODE = '22023';
  END IF;

  _number := 'DEV-' || LPAD(next_document_number(_business_id, 'return')::text, 6, '0');

  INSERT INTO sale_returns (business_id, sale_id, return_number, reason, refund_method, restock, created_by, register_session_id, seller_employee_id, authorized_by_employee_id)
  VALUES (_business_id, _sale_id, _number, _reason, _refund_method, COALESCE(_restock, true), auth.uid(), _register_id, _seller, _authorizer)
  RETURNING id INTO _return_id;

  PERFORM set_config('app.stock_source', 'return', true);
  PERFORM set_config('app.stock_ref', _return_id::text, true);

  FOR _item IN SELECT * FROM jsonb_array_elements(_items)
  LOOP
    _qty := COALESCE((_item->>'quantity')::numeric, 0);
    IF _qty <= 0 THEN CONTINUE; END IF;
    SELECT * INTO _sale_item FROM sale_items si
    WHERE si.id = (_item->>'sale_item_id')::uuid AND si.sale_id = _sale_id
    FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Línea de venta no encontrada';
    END IF;
    -- Todo lo ya devuelto de esta línea, incluida esta misma devolución.
    SELECT COALESCE(SUM(ri.quantity), 0) INTO _already
    FROM sale_return_items ri
    WHERE ri.sale_item_id = _sale_item.id;
    IF _already + _qty > _sale_item.quantity THEN
      RAISE EXCEPTION 'No puedes devolver más unidades de "%" de las vendidas (% pendientes)',
        _sale_item.product_name, _sale_item.quantity - _already;
    END IF;

    -- Lo cobrado por unidad en esa línea (con su descuento). Se calcula sobre lo acumulado
    -- para que varias devoluciones parciales sumen exactamente el total de la línea.
    _unit_net := COALESCE(_sale_item.total, _sale_item.quantity * _sale_item.unit_price) / _sale_item.quantity;
    _line_total := ROUND((_already + _qty) * _unit_net, 2) - ROUND(_already * _unit_net, 2);

    INSERT INTO sale_return_items (
      return_id, sale_item_id, product_id, variant_id, product_name, quantity, unit_price, total, unit_cost
    ) VALUES (
      _return_id, _sale_item.id, _sale_item.product_id, _sale_item.variant_id,
      _sale_item.product_name, _qty, _sale_item.unit_price,
      _line_total, _sale_item.unit_cost
    );
    _total := _total + _line_total;
    IF COALESCE(_restock, true) THEN
      IF _sale_item.variant_id IS NOT NULL THEN
        UPDATE product_variants pv SET stock_quantity = pv.stock_quantity + _qty::integer, updated_at = now()
        WHERE pv.id = _sale_item.variant_id;
      ELSIF _sale_item.product_id IS NOT NULL THEN
        UPDATE products p SET stock_quantity = COALESCE(p.stock_quantity, 0) + _qty::integer
        WHERE p.id = _sale_item.product_id AND p.track_inventory = true;
      END IF;
    END IF;
  END LOOP;

  PERFORM set_config('app.stock_source', '', true);
  PERFORM set_config('app.stock_ref', '', true);

  UPDATE sale_returns sr SET total = _total WHERE sr.id = _return_id;

  -- A la tarjeta regalo (0067): solo si la venta se pagó con una, y como mucho lo pagado con
  -- ella menos lo ya devuelto a la tarjeta. El saldo lo devuelve después pos-gift-card.
  IF _refund_method = 'gift_card' THEN
    SELECT COALESCE(SUM(sp.amount), 0) INTO _gift_paid
    FROM sale_payments sp WHERE sp.sale_id = _sale_id AND sp.method = 'gift_card';
    IF _gift_paid <= 0 THEN
      RAISE EXCEPTION 'Esta venta no se pagó con tarjeta regalo' USING ERRCODE = '22023';
    END IF;
    SELECT COALESCE(SUM(r.total), 0) INTO _gift_back
    FROM sale_returns r
    WHERE r.sale_id = _sale_id AND r.refund_method = 'gift_card' AND r.id <> _return_id;
    IF _total > _gift_paid - _gift_back THEN
      RAISE EXCEPTION 'A la tarjeta regalo solo se pueden devolver % €', ROUND(_gift_paid - _gift_back, 2)
        USING ERRCODE = '22023';
    END IF;
  END IF;

  -- Reembolso con vale de tienda: se crea el vale por lo devuelto, con caducidad de un año.
  IF _refund_method = 'store_credit' AND _total > 0 THEN
    SELECT s.client_id INTO _client FROM sales s WHERE s.id = _sale_id;
    INSERT INTO store_vouchers (
      business_id, code, initial_amount, balance, expires_at, client_id, source_return_id,
      origin, created_by, created_by_employee_id
    ) VALUES (
      _business_id, generate_store_voucher_code(_business_id), _total, _total, now() + interval '1 year',
      _client, _return_id, 'return', auth.uid(), _seller
    )
    RETURNING id INTO _voucher_id;
    INSERT INTO store_voucher_movements (business_id, voucher_id, kind, amount, balance_after, return_id, employee_id, created_by)
    VALUES (_business_id, _voucher_id, 'issue', _total, _total, _return_id, _seller, auth.uid());
  END IF;
  RETURN QUERY SELECT _return_id, _number;
END;
$$;
REVOKE ALL ON FUNCTION public.create_sale_return(uuid, uuid, jsonb, text, text, boolean, uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_sale_return(uuid, uuid, jsonb, text, text, boolean, uuid, uuid) TO authenticated, service_role;

-- 7. Pendientes de tarjeta regalo (administradores) ------------------------------------------
-- · Cobros descontados en Shopify que no llegaron a una venta (de hace más de 2 minutos).
-- · Devoluciones a la tarjeta regalo cuyo saldo aún no se ha devuelto en Shopify.
CREATE OR REPLACE FUNCTION public.get_gift_card_pending(_business_id uuid)
RETURNS TABLE(
  kind text,
  id uuid,
  last_characters text,
  amount numeric,
  created_at timestamptz,
  reference text,
  error text
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'public'
AS $$
BEGIN
  IF NOT has_min_role(_business_id, 'admin') THEN
    RAISE EXCEPTION 'Solo los administradores ven los pendientes de tarjetas regalo' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT 'unsold_debit'::text, c.id, c.last_characters, c.amount, c.created_at, NULL::text, c.error
  FROM gift_card_charges c
  WHERE c.business_id = _business_id AND c.kind = 'debit' AND c.status = 'done' AND c.sale_id IS NULL
    AND c.created_at < now() - interval '2 minutes'
  UNION ALL
  SELECT 'return_credit'::text, r.id, g.last_characters, r.total, r.created_at, r.return_number,
         (SELECT cr.error FROM gift_card_charges cr
          WHERE cr.return_id = r.id AND cr.kind = 'credit' ORDER BY cr.updated_at DESC LIMIT 1)
  FROM sale_returns r
  LEFT JOIN LATERAL (
    SELECT gc.last_characters FROM sale_payments sp JOIN gift_card_charges gc ON gc.id = sp.gift_card_charge_id
    WHERE sp.sale_id = r.sale_id AND sp.method = 'gift_card' LIMIT 1
  ) g ON true
  WHERE r.business_id = _business_id AND r.refund_method = 'gift_card' AND r.total > 0
    AND NOT EXISTS (
      SELECT 1 FROM gift_card_charges cr
      WHERE cr.return_id = r.id AND cr.kind = 'credit' AND cr.status = 'done')
  ORDER BY 5;
END;
$$;
REVOKE ALL ON FUNCTION public.get_gift_card_pending(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_gift_card_pending(uuid) TO authenticated, service_role;
