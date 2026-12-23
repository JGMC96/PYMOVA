-- Facturas, Parte 1 (plan 2026-12-17, aprobado por el usuario el 17/12): datos fiscales, factura
-- emitida que ya no cambia y factura desde un ticket del TPV.
--
-- 1. Datos fiscales del cliente (tipo, NIF, razón social, domicilio) y del negocio (domicilio
--    fiscal). El bloque del negocio se rellena al principio con los datos del ticket, solo donde
--    esté vacío.
-- 2. Factura emitida: el número se pone al emitir (no en el borrador), con fecha de expedición,
--    tipo de IVA y los datos del emisor y del destinatario congelados. Desde que se emite, ni la
--    factura ni sus líneas cambian ni se borran, aunque lo intente una RPC: lo que esté mal se
--    corrige con una rectificativa (Parte 2). Solo se anulan borradores. Las líneas pasan a la
--    auditoría. Un cliente con facturas ya no se borra (se desactiva).
-- 3. Permiso «Facturar tickets» por persona, apagado por defecto. Los administradores siempre
--    pueden. Quien lo tiene emite e imprime facturas de tickets, pero no ve la lista de facturas
--    ni los cobros.
-- 4. create_invoice_from_sale: canje de un ticket (factura simplificada) por una factura completa.
--    Una sola factura por venta, con las líneas menos lo ya devuelto. Nace pagada, sin fila en
--    payments, y no toca stock, caja, Shopify ni Stockagile. El ticket no cambia.
-- 5. Hasta la Parte 2 (rectificativas), una venta facturada no se puede devolver.
-- 6. Un cobro no entra en una factura ya pagada.
-- Migración aditiva e idempotente, sin secretos.

-- 1. Datos fiscales -----------------------------------------------------------------------------
ALTER TABLE public.clients
  ADD COLUMN IF NOT EXISTS client_type text NOT NULL DEFAULT 'particular',
  ADD COLUMN IF NOT EXISTS tax_id text,
  ADD COLUMN IF NOT EXISTS legal_name text,
  ADD COLUMN IF NOT EXISTS address text,
  ADD COLUMN IF NOT EXISTS postal_code text,
  ADD COLUMN IF NOT EXISTS city text,
  ADD COLUMN IF NOT EXISTS province text,
  ADD COLUMN IF NOT EXISTS country text NOT NULL DEFAULT 'ES';
ALTER TABLE public.clients DROP CONSTRAINT IF EXISTS clients_client_type_check;
ALTER TABLE public.clients ADD CONSTRAINT clients_client_type_check
  CHECK (client_type IN ('particular', 'empresa'));
CREATE INDEX IF NOT EXISTS idx_clients_business_tax_id
  ON public.clients (business_id, tax_id) WHERE tax_id IS NOT NULL;

ALTER TABLE public.businesses
  ADD COLUMN IF NOT EXISTS fiscal_address text,
  ADD COLUMN IF NOT EXISTS fiscal_postal_code text,
  ADD COLUMN IF NOT EXISTS fiscal_city text,
  ADD COLUMN IF NOT EXISTS fiscal_province text,
  ADD COLUMN IF NOT EXISTS fiscal_country text NOT NULL DEFAULT 'ES';

-- Al principio, con lo del ticket (solo donde el negocio no tiene nada).
UPDATE public.businesses b
SET legal_name = COALESCE(NULLIF(btrim(b.legal_name), ''), NULLIF(btrim(bs.ticket_legal_name), '')),
    tax_id = COALESCE(NULLIF(btrim(b.tax_id), ''), NULLIF(upper(btrim(bs.ticket_tax_id)), '')),
    fiscal_address = COALESCE(NULLIF(btrim(b.fiscal_address), ''), NULLIF(btrim(bs.ticket_address), ''))
FROM public.business_settings bs
WHERE bs.business_id = b.id
  AND (
    (NULLIF(btrim(b.legal_name), '') IS NULL AND NULLIF(btrim(bs.ticket_legal_name), '') IS NOT NULL)
    OR (NULLIF(btrim(b.tax_id), '') IS NULL AND NULLIF(btrim(bs.ticket_tax_id), '') IS NOT NULL)
    OR (NULLIF(btrim(b.fiscal_address), '') IS NULL AND NULLIF(btrim(bs.ticket_address), '') IS NOT NULL)
  );

-- NIF, NIE o CIF español: sin espacios, puntos ni guiones, en mayúsculas y sin el «ES» delante.
CREATE OR REPLACE FUNCTION public.normalize_tax_id(_v text)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path TO 'public'
AS $$
  SELECT NULLIF(regexp_replace(regexp_replace(upper(COALESCE(_v, '')), '[^A-Z0-9]', '', 'g'), '^ES(?=[A-Z0-9]{9}$)', ''), '');
$$;
GRANT EXECUTE ON FUNCTION public.normalize_tax_id(text) TO authenticated, service_role;

-- ¿Es válido el dígito o la letra de control? (DNI, NIE, NIF K/L/M y CIF)
CREATE OR REPLACE FUNCTION public.is_valid_es_tax_id(_v text)
RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
SET search_path TO 'public'
AS $$
DECLARE
  _s text := public.normalize_tax_id(_v);
  _letters constant text := 'TRWAGMYFPDXBNJZSQVHLCKE';
  _sum int := 0;
  _d int;
  _ctrl int;
BEGIN
  IF _s IS NULL THEN
    RETURN false;
  END IF;
  IF _s ~ '^[0-9]{8}[A-Z]$' THEN
    RETURN substr(_letters, (substr(_s, 1, 8)::bigint % 23)::int + 1, 1) = substr(_s, 9, 1);
  END IF;
  IF _s ~ '^[XYZ][0-9]{7}[A-Z]$' THEN
    RETURN substr(_letters, ((translate(substr(_s, 1, 1), 'XYZ', '012') || substr(_s, 2, 7))::bigint % 23)::int + 1, 1)
      = substr(_s, 9, 1);
  END IF;
  IF _s ~ '^[KLM][0-9]{7}[A-Z]$' THEN
    RETURN substr(_letters, (substr(_s, 2, 7)::bigint % 23)::int + 1, 1) = substr(_s, 9, 1);
  END IF;
  IF _s ~ '^[ABCDEFGHJNPQRSUVW][0-9]{7}[0-9A-J]$' THEN
    FOR _i IN 1..7 LOOP
      _d := substr(_s, _i + 1, 1)::int;
      IF _i % 2 = 1 THEN
        _d := _d * 2;
        _d := _d / 10 + _d % 10;
      END IF;
      _sum := _sum + _d;
    END LOOP;
    _ctrl := (10 - _sum % 10) % 10;
    RETURN substr(_s, 9, 1) = _ctrl::text OR substr(_s, 9, 1) = substr('JABCDEFGHI', _ctrl + 1, 1);
  END IF;
  RETURN false;
END;
$$;
GRANT EXECUTE ON FUNCTION public.is_valid_es_tax_id(text) TO authenticated, service_role;

-- 2. Factura emitida ------------------------------------------------------------------------
ALTER TABLE public.invoices
  ADD COLUMN IF NOT EXISTS invoice_kind text NOT NULL DEFAULT 'ordinaria',
  ADD COLUMN IF NOT EXISTS aeat_type text,
  ADD COLUMN IF NOT EXISTS issue_date date,
  ADD COLUMN IF NOT EXISTS operation_date date,
  ADD COLUMN IF NOT EXISTS issued_at timestamptz,
  ADD COLUMN IF NOT EXISTS tax_rate numeric(5,2),
  ADD COLUMN IF NOT EXISTS source_sale_id uuid REFERENCES public.sales(id),
  ADD COLUMN IF NOT EXISTS rectifies_invoice_id uuid REFERENCES public.invoices(id),
  ADD COLUMN IF NOT EXISTS issuer_snapshot jsonb,
  ADD COLUMN IF NOT EXISTS recipient_snapshot jsonb,
  ADD COLUMN IF NOT EXISTS payment_note text;

-- El borrador no tiene número: lo recibe al emitirse.
ALTER TABLE public.invoices ALTER COLUMN invoice_number DROP NOT NULL;

-- Facturas antiguas ya emitidas (si las hay): su fecha de expedición es la de creación.
UPDATE public.invoices
SET issue_date = (created_at AT TIME ZONE 'Europe/Madrid')::date,
    issued_at = created_at
WHERE issue_date IS NULL AND status NOT IN ('draft', 'cancelled');

ALTER TABLE public.invoices DROP CONSTRAINT IF EXISTS invoices_invoice_kind_check;
ALTER TABLE public.invoices ADD CONSTRAINT invoices_invoice_kind_check
  CHECK (invoice_kind IN ('ordinaria', 'canje_ticket', 'rectificativa'));
-- Tipo de factura de la AEAT (Veri*factu): F1 completa, F3 en sustitución de simplificadas,
-- R1 a R5 rectificativas.
ALTER TABLE public.invoices DROP CONSTRAINT IF EXISTS invoices_aeat_type_check;
ALTER TABLE public.invoices ADD CONSTRAINT invoices_aeat_type_check
  CHECK (aeat_type IS NULL OR aeat_type IN ('F1', 'F3', 'R1', 'R2', 'R3', 'R4', 'R5'));
ALTER TABLE public.invoices DROP CONSTRAINT IF EXISTS invoices_issued_has_number_check;
ALTER TABLE public.invoices ADD CONSTRAINT invoices_issued_has_number_check
  CHECK (status IN ('draft', 'cancelled') OR (invoice_number IS NOT NULL AND issue_date IS NOT NULL));

-- Un ticket se canjea una sola vez.
CREATE UNIQUE INDEX IF NOT EXISTS invoices_one_per_sale
  ON public.invoices (source_sale_id) WHERE source_sale_id IS NOT NULL AND invoice_kind = 'canje_ticket';

-- Un cliente con facturas ya no se borra (se desactiva). Antes se quedaba la factura sin cliente.
ALTER TABLE public.invoices DROP CONSTRAINT IF EXISTS invoices_client_id_fkey;
ALTER TABLE public.invoices ADD CONSTRAINT invoices_client_id_fkey
  FOREIGN KEY (client_id) REFERENCES public.clients(id);

ALTER TABLE public.invoice_items
  ADD COLUMN IF NOT EXISTS variant_id uuid REFERENCES public.product_variants(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS sale_item_id uuid REFERENCES public.sale_items(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS discount numeric(12,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS tax_rate numeric(5,2);

-- El número pasa de vacío a su valor una sola vez (al emitir); después no cambia.
CREATE OR REPLACE FUNCTION public.protect_document_number()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  _col text := CASE TG_TABLE_NAME
    WHEN 'sales' THEN 'sale_number'
    WHEN 'invoices' THEN 'invoice_number'
    WHEN 'sale_returns' THEN 'return_number'
  END;
BEGIN
  IF to_jsonb(NEW)->>_col IS DISTINCT FROM to_jsonb(OLD)->>_col
     AND to_jsonb(OLD)->>_col IS NOT NULL THEN
    RAISE EXCEPTION 'El número de documento no se puede modificar' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;

-- Una factura emitida no cambia: solo su estado de cobro (enviada, vencida, pagada).
CREATE OR REPLACE FUNCTION public.protect_issued_invoice()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    -- Al borrar el negocio entero, la cascada sí se lleva sus facturas.
    IF OLD.status <> 'draft' AND EXISTS (SELECT 1 FROM businesses b WHERE b.id = OLD.business_id) THEN
      RAISE EXCEPTION 'Una factura emitida o anulada no se puede borrar' USING ERRCODE = '42501';
    END IF;
    RETURN OLD;
  END IF;

  IF OLD.status = 'draft' THEN
    RETURN NEW;
  END IF;
  IF NEW.status = 'draft' OR (OLD.status = 'cancelled' AND NEW.status <> 'cancelled') THEN
    RAISE EXCEPTION 'Cambio de estado no permitido' USING ERRCODE = '42501';
  END IF;
  IF (NEW.business_id, NEW.client_id, NEW.invoice_number, NEW.subtotal, NEW.tax, NEW.total, NEW.due_date,
      NEW.notes, NEW.invoice_kind, NEW.aeat_type, NEW.issue_date, NEW.operation_date, NEW.issued_at,
      NEW.tax_rate, NEW.source_sale_id, NEW.rectifies_invoice_id, NEW.issuer_snapshot,
      NEW.recipient_snapshot, NEW.payment_note, NEW.created_by, NEW.created_at)
     IS DISTINCT FROM
     (OLD.business_id, OLD.client_id, OLD.invoice_number, OLD.subtotal, OLD.tax, OLD.total, OLD.due_date,
      OLD.notes, OLD.invoice_kind, OLD.aeat_type, OLD.issue_date, OLD.operation_date, OLD.issued_at,
      OLD.tax_rate, OLD.source_sale_id, OLD.rectifies_invoice_id, OLD.issuer_snapshot,
      OLD.recipient_snapshot, OLD.payment_note, OLD.created_by, OLD.created_at) THEN
    RAISE EXCEPTION 'Una factura emitida no se puede modificar: se corrige con una factura rectificativa'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.protect_issued_invoice() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_protect_issued_invoice ON public.invoices;
CREATE TRIGGER trg_protect_issued_invoice
BEFORE UPDATE OR DELETE ON public.invoices
FOR EACH ROW EXECUTE FUNCTION public.protect_issued_invoice();

-- Las líneas de una factura emitida tampoco cambian. Solo se acepta que se queden sin el
-- enlace al producto, la talla o la línea del ticket (si se borran, ON DELETE SET NULL).
CREATE OR REPLACE FUNCTION public.protect_issued_invoice_items()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  _status invoice_status;
BEGIN
  SELECT i.status INTO _status FROM invoices i WHERE i.id = COALESCE(NEW.invoice_id, OLD.invoice_id);
  -- Sin factura (se está borrando en cascada) o en borrador: libre.
  IF _status IS NULL OR _status = 'draft' THEN
    RETURN COALESCE(NEW, OLD);
  END IF;
  IF TG_OP = 'UPDATE'
     AND (NEW.id, NEW.invoice_id, NEW.description, NEW.quantity, NEW.unit_price, NEW.total, NEW.discount, NEW.tax_rate)
         IS NOT DISTINCT FROM
         (OLD.id, OLD.invoice_id, OLD.description, OLD.quantity, OLD.unit_price, OLD.total, OLD.discount, OLD.tax_rate)
     AND (NEW.product_id IS NULL OR NEW.product_id IS NOT DISTINCT FROM OLD.product_id)
     AND (NEW.variant_id IS NULL OR NEW.variant_id IS NOT DISTINCT FROM OLD.variant_id)
     AND (NEW.sale_item_id IS NULL OR NEW.sale_item_id IS NOT DISTINCT FROM OLD.sale_item_id) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'Las líneas de una factura emitida no se pueden cambiar' USING ERRCODE = '42501';
END;
$$;
REVOKE ALL ON FUNCTION public.protect_issued_invoice_items() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_protect_issued_invoice_items ON public.invoice_items;
CREATE TRIGGER trg_protect_issued_invoice_items
BEFORE INSERT OR UPDATE OR DELETE ON public.invoice_items
FOR EACH ROW EXECUTE FUNCTION public.protect_issued_invoice_items();

-- Auditoría de las líneas (la tabla no tiene business_id: se toma de la factura).
CREATE OR REPLACE FUNCTION public.audit_invoice_item_changes()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  _business_id uuid;
  _actor_id uuid;
BEGIN
  BEGIN
    _actor_id := current_setting('app.actor_user_id', true)::uuid;
  EXCEPTION WHEN OTHERS THEN
    _actor_id := NULL;
  END;
  SELECT i.business_id INTO _business_id FROM invoices i WHERE i.id = COALESCE(NEW.invoice_id, OLD.invoice_id);
  IF _business_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM businesses b WHERE b.id = _business_id) THEN
    _business_id := NULL;
  END IF;
  INSERT INTO audit_logs (
    business_id, user_id, actor_user_id, action, table_name, record_id, old_data, new_data, actor_is_super_admin, reason
  ) VALUES (
    _business_id, auth.uid(), COALESCE(_actor_id, auth.uid()), TG_OP, TG_TABLE_NAME, COALESCE(NEW.id, OLD.id),
    CASE WHEN TG_OP IN ('UPDATE', 'DELETE') THEN to_jsonb(OLD) END,
    CASE WHEN TG_OP IN ('INSERT', 'UPDATE') THEN to_jsonb(NEW) END,
    is_super_admin(), NULLIF(current_setting('app.audit_reason', true), '')
  );
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION public.audit_invoice_item_changes() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS audit_invoice_items_changes ON public.invoice_items;
CREATE TRIGGER audit_invoice_items_changes
AFTER INSERT OR UPDATE OR DELETE ON public.invoice_items
FOR EACH ROW EXECUTE FUNCTION public.audit_invoice_item_changes();

-- Ayudantes internos (sin GRANT) ------------------------------------------------------------
-- La fecha local del negocio la da business_local_date (0020), que ya comprueba la pertenencia.

-- Siguiente número de factura (sin comprobar el rol: lo hace quien llama).
CREATE OR REPLACE FUNCTION public.next_invoice_number_text(_business_id uuid)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  _prefix text;
BEGIN
  INSERT INTO business_settings (business_id) VALUES (_business_id) ON CONFLICT (business_id) DO NOTHING;
  SELECT COALESCE(NULLIF(invoice_prefix, ''), 'FAC-') INTO _prefix FROM business_settings WHERE business_id = _business_id;
  RETURN _prefix || LPAD(next_document_number(_business_id, 'invoice')::text, 6, '0');
END;
$$;
REVOKE ALL ON FUNCTION public.next_invoice_number_text(uuid) FROM PUBLIC, anon, authenticated;

-- Datos del emisor para la factura (o error si faltan).
CREATE OR REPLACE FUNCTION public.invoice_issuer_snapshot(_business_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  _b businesses%ROWTYPE;
BEGIN
  SELECT * INTO _b FROM businesses WHERE id = _business_id;
  IF NULLIF(btrim(_b.legal_name), '') IS NULL OR NOT is_valid_es_tax_id(_b.tax_id)
     OR NULLIF(btrim(_b.fiscal_address), '') IS NULL OR NULLIF(btrim(_b.fiscal_postal_code), '') IS NULL
     OR NULLIF(btrim(_b.fiscal_city), '') IS NULL THEN
    RAISE EXCEPTION 'Faltan los datos fiscales del negocio (razón social, NIF válido y domicilio fiscal completo): complétalos en Configuración › Mi negocio'
      USING ERRCODE = '22023';
  END IF;
  RETURN jsonb_build_object(
    'legal_name', btrim(_b.legal_name),
    'trade_name', NULLIF(btrim(COALESCE(_b.trade_name, _b.name)), ''),
    'tax_id', normalize_tax_id(_b.tax_id),
    'address', btrim(_b.fiscal_address),
    'postal_code', btrim(_b.fiscal_postal_code),
    'city', btrim(_b.fiscal_city),
    'province', NULLIF(btrim(_b.fiscal_province), ''),
    'country', COALESCE(NULLIF(btrim(_b.fiscal_country), ''), 'ES')
  );
END;
$$;
REVOKE ALL ON FUNCTION public.invoice_issuer_snapshot(uuid) FROM PUBLIC, anon, authenticated;

-- Datos del destinatario para la factura (o error si faltan).
CREATE OR REPLACE FUNCTION public.invoice_recipient_snapshot(_business_id uuid, _client_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  _c clients%ROWTYPE;
  _name text;
BEGIN
  SELECT * INTO _c FROM clients WHERE id = _client_id AND business_id = _business_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'La factura necesita un cliente con sus datos fiscales' USING ERRCODE = '22023';
  END IF;
  _name := CASE WHEN _c.client_type = 'empresa' THEN NULLIF(btrim(_c.legal_name), '') ELSE NULLIF(btrim(_c.name), '') END;
  IF _name IS NULL OR NOT is_valid_es_tax_id(_c.tax_id) OR NULLIF(btrim(_c.address), '') IS NULL
     OR NULLIF(btrim(_c.postal_code), '') IS NULL OR NULLIF(btrim(_c.city), '') IS NULL THEN
    RAISE EXCEPTION 'Faltan datos fiscales del cliente: %, NIF válido y domicilio completo',
      CASE WHEN _c.client_type = 'empresa' THEN 'razón social' ELSE 'nombre' END
      USING ERRCODE = '22023';
  END IF;
  IF COALESCE(NULLIF(btrim(_c.country), ''), 'ES') <> 'ES' THEN
    RAISE EXCEPTION 'Por ahora solo se facturan clientes de España' USING ERRCODE = '22023';
  END IF;
  RETURN jsonb_build_object(
    'client_type', _c.client_type,
    'name', _name,
    'tax_id', normalize_tax_id(_c.tax_id),
    'address', btrim(_c.address),
    'postal_code', btrim(_c.postal_code),
    'city', btrim(_c.city),
    'province', NULLIF(btrim(_c.province), ''),
    'country', 'ES'
  );
END;
$$;
REVOKE ALL ON FUNCTION public.invoice_recipient_snapshot(uuid, uuid) FROM PUBLIC, anon, authenticated;

-- Crear factura (borrador): como en la 0050, pero sin número (se pone al emitir).
CREATE OR REPLACE FUNCTION public.create_invoice_with_items(
  _business_id uuid,
  _client_id uuid,
  _items jsonb,
  _due_date date DEFAULT NULL,
  _notes text DEFAULT NULL
)
RETURNS TABLE(invoice_id uuid, invoice_number text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  _invoice_id uuid;
  _tax_rate numeric;
  _subtotal numeric;
  _tax numeric;
  _total numeric := 0;
  _item jsonb;
  _product_id uuid;
BEGIN
  IF NOT has_min_role(_business_id, 'admin') THEN
    RAISE EXCEPTION 'Solo un administrador puede crear facturas' USING ERRCODE = '42501';
  END IF;

  IF _items IS NULL OR jsonb_typeof(_items) <> 'array' OR jsonb_array_length(_items) = 0 THEN
    RAISE EXCEPTION 'La factura debe tener al menos una línea' USING ERRCODE = '22023';
  END IF;

  IF _client_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM clients
    WHERE id = _client_id AND business_id = _business_id AND is_active = true
  ) THEN
    RAISE EXCEPTION 'Cliente no encontrado o inactivo' USING ERRCODE = '42501';
  END IF;

  FOR _item IN SELECT * FROM jsonb_array_elements(_items) LOOP
    IF btrim(COALESCE(_item->>'description', '')) = '' THEN
      RAISE EXCEPTION 'Cada línea necesita una descripción' USING ERRCODE = '22023';
    END IF;
    IF COALESCE((_item->>'quantity')::numeric, 0) <= 0 THEN
      RAISE EXCEPTION 'La cantidad de cada línea debe ser mayor que 0' USING ERRCODE = '22023';
    END IF;
    IF COALESCE((_item->>'unit_price')::numeric, 0) < 0 THEN
      RAISE EXCEPTION 'El precio de una línea no puede ser negativo' USING ERRCODE = '22023';
    END IF;
    _product_id := NULLIF(NULLIF(_item->>'product_id', ''), 'null')::uuid;
    IF _product_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM products WHERE id = _product_id AND business_id = _business_id
    ) THEN
      RAISE EXCEPTION 'Producto no encontrado' USING ERRCODE = '42501';
    END IF;
    _total := _total + ROUND((_item->>'quantity')::numeric * COALESCE((_item->>'unit_price')::numeric, 0), 2);
  END LOOP;

  SELECT COALESCE(bs.tax_rate, 21) INTO _tax_rate FROM business_settings bs WHERE bs.business_id = _business_id;
  IF NOT FOUND THEN _tax_rate := 21; END IF;

  -- IVA incluido: el total es la suma de las líneas; base y cuota se deducen de él.
  _total := ROUND(_total, 2);
  _subtotal := ROUND(_total / (1 + _tax_rate / 100), 2);
  _tax := ROUND(_total - _subtotal, 2);

  INSERT INTO invoices (
    business_id, client_id, invoice_number, status, subtotal, tax, total, due_date, notes, created_by,
    invoice_kind, tax_rate
  ) VALUES (
    _business_id, _client_id, NULL, 'draft', _subtotal, _tax, _total, _due_date, _notes, auth.uid(),
    'ordinaria', _tax_rate
  )
  RETURNING id INTO _invoice_id;

  INSERT INTO invoice_items (invoice_id, product_id, description, quantity, unit_price, total, tax_rate)
  SELECT
    _invoice_id,
    NULLIF(NULLIF(item->>'product_id', ''), 'null')::uuid,
    btrim(item->>'description'),
    (item->>'quantity')::numeric,
    COALESCE((item->>'unit_price')::numeric, 0),
    ROUND((item->>'quantity')::numeric * COALESCE((item->>'unit_price')::numeric, 0), 2),
    _tax_rate
  FROM jsonb_array_elements(_items) AS item;

  RETURN QUERY SELECT _invoice_id, NULL::text;
END;
$$;
REVOKE ALL ON FUNCTION public.create_invoice_with_items(uuid, uuid, jsonb, date, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_invoice_with_items(uuid, uuid, jsonb, date, text) TO authenticated, service_role;

-- Emitir (con número, fecha y datos congelados) o anular un borrador.
CREATE OR REPLACE FUNCTION public.set_invoice_status(
  _business_id uuid,
  _invoice_id uuid,
  _status invoice_status
)
RETURNS invoice_status
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  _invoice invoices%ROWTYPE;
  _new invoice_status := _status;
  _issuer jsonb;
  _recipient jsonb;
  _today date;
BEGIN
  IF NOT has_min_role(_business_id, 'admin') THEN
    RAISE EXCEPTION 'Solo un administrador puede cambiar el estado de una factura' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO _invoice FROM invoices
  WHERE id = _invoice_id AND business_id = _business_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Factura no encontrada' USING ERRCODE = '22023';
  END IF;

  IF _status IN ('paid', 'overdue') THEN
    RAISE EXCEPTION '«Pagada» y «vencida» no se ponen a mano: salen de los cobros' USING ERRCODE = '22023';
  END IF;

  IF _invoice.status = _status THEN
    RETURN _invoice.status;
  END IF;

  IF _status = 'sent' THEN
    IF _invoice.status <> 'draft' THEN
      RAISE EXCEPTION 'Solo se emite una factura en borrador' USING ERRCODE = '22023';
    END IF;
    _issuer := invoice_issuer_snapshot(_business_id);
    _recipient := invoice_recipient_snapshot(_business_id, _invoice.client_id);
    _today := business_local_date(_business_id);
    IF _invoice.due_date IS NOT NULL AND _invoice.due_date < _today THEN
      _new := 'overdue';
    END IF;
    UPDATE invoices
    SET status = _new,
        invoice_number = COALESCE(invoice_number, next_invoice_number_text(_business_id)),
        issue_date = _today,
        operation_date = COALESCE(operation_date, _today),
        issued_at = now(),
        aeat_type = COALESCE(aeat_type, 'F1'),
        tax_rate = COALESCE(tax_rate, (SELECT COALESCE(bs.tax_rate, 21) FROM business_settings bs WHERE bs.business_id = _business_id), 21),
        issuer_snapshot = _issuer,
        recipient_snapshot = _recipient,
        updated_at = now()
    WHERE id = _invoice_id AND business_id = _business_id;
    RETURN _new;
  ELSIF _status = 'cancelled' THEN
    -- Lo emitido no se anula: se rectifica.
    IF _invoice.status <> 'draft' THEN
      RAISE EXCEPTION 'Una factura emitida no se anula: se corrige con una factura rectificativa' USING ERRCODE = '22023';
    END IF;
  ELSE
    RAISE EXCEPTION 'Cambio de estado no permitido' USING ERRCODE = '22023';
  END IF;

  UPDATE invoices SET status = _new, updated_at = now()
  WHERE id = _invoice_id AND business_id = _business_id;
  RETURN _new;
END;
$$;
REVOKE ALL ON FUNCTION public.set_invoice_status(uuid, uuid, invoice_status) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_invoice_status(uuid, uuid, invoice_status) TO authenticated, service_role;

-- Registrar un cobro: como en la 0050, y además nunca en una factura ya pagada.
CREATE OR REPLACE FUNCTION public.create_payment_and_recalc_invoice(
  _business_id uuid,
  _invoice_id uuid,
  _amount numeric,
  _payment_method text DEFAULT NULL,
  _payment_date date DEFAULT CURRENT_DATE,
  _notes text DEFAULT NULL
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  _payment_id uuid;
  _invoice invoices%ROWTYPE;
  _already_paid numeric;
  _total_paid numeric;
BEGIN
  IF NOT has_min_role(_business_id, 'admin') THEN
    RAISE EXCEPTION 'Solo un administrador puede registrar cobros' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO _invoice FROM invoices
  WHERE id = _invoice_id AND business_id = _business_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Factura no encontrada' USING ERRCODE = '22023';
  END IF;

  IF _invoice.status IN ('draft', 'cancelled') THEN
    RAISE EXCEPTION 'No se pueden registrar pagos en facturas borrador o canceladas' USING ERRCODE = '22023';
  END IF;
  IF _invoice.status = 'paid' THEN
    RAISE EXCEPTION 'La factura ya está pagada' USING ERRCODE = '22023';
  END IF;

  _amount := ROUND(_amount, 2);
  IF _amount IS NULL OR _amount <= 0 THEN
    RAISE EXCEPTION 'El monto debe ser mayor a 0' USING ERRCODE = '22023';
  END IF;

  SELECT COALESCE(SUM(amount), 0) INTO _already_paid
  FROM payments WHERE invoice_id = _invoice_id AND business_id = _business_id;
  IF _already_paid + _amount > _invoice.total THEN
    RAISE EXCEPTION 'El cobro supera lo pendiente de la factura (%)', GREATEST(_invoice.total - _already_paid, 0)
      USING ERRCODE = '22023';
  END IF;

  INSERT INTO payments (business_id, invoice_id, amount, payment_method, payment_date, notes, created_by)
  VALUES (_business_id, _invoice_id, _amount, _payment_method, COALESCE(_payment_date, CURRENT_DATE), _notes, auth.uid())
  RETURNING id INTO _payment_id;

  _total_paid := _already_paid + _amount;

  IF _total_paid >= _invoice.total THEN
    UPDATE invoices SET status = 'paid', paid_at = now(), updated_at = now()
    WHERE id = _invoice_id AND business_id = _business_id AND status <> 'paid';
  ELSIF _invoice.status = 'overdue' THEN
    NULL;
  ELSIF _invoice.due_date IS NOT NULL AND _invoice.due_date < CURRENT_DATE THEN
    UPDATE invoices SET status = 'overdue', updated_at = now()
    WHERE id = _invoice_id AND business_id = _business_id;
  END IF;

  RETURN _payment_id;
END;
$$;
REVOKE ALL ON FUNCTION public.create_payment_and_recalc_invoice(uuid, uuid, numeric, text, date, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_payment_and_recalc_invoice(uuid, uuid, numeric, text, date, text) TO authenticated, service_role;

-- 3. Permiso «Facturar tickets» ---------------------------------------------------------------
-- Por persona del TPV (con o sin cuenta propia). Tabla aparte para no tocar los permisos de la 0030.
CREATE TABLE IF NOT EXISTS public.invoice_ticket_access (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  employee_id uuid NOT NULL UNIQUE REFERENCES public.hr_employees(id) ON DELETE CASCADE,
  granted_by uuid,
  granted_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS invoice_ticket_access_business_idx ON public.invoice_ticket_access (business_id);
ALTER TABLE public.invoice_ticket_access ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.invoice_ticket_access FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.invoice_ticket_access TO service_role;

DROP TRIGGER IF EXISTS trg_invoice_ticket_access_audit ON public.invoice_ticket_access;
CREATE TRIGGER trg_invoice_ticket_access_audit
AFTER INSERT OR UPDATE OR DELETE ON public.invoice_ticket_access
FOR EACH ROW EXECUTE FUNCTION public.audit_log_changes();

-- Quién factura (interna): administrador, o la persona de la sesión del TPV (o de la cuenta)
-- con el permiso. Devuelve el empleado que factura (null si es un administrador sin ficha).
CREATE OR REPLACE FUNCTION public.invoice_ticket_actor(_business_id uuid, _seller_session_id uuid)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  _employee uuid;
BEGIN
  IF _seller_session_id IS NOT NULL THEN
    IF NOT is_member_of_business(_business_id) THEN
      RAISE EXCEPTION 'No perteneces a este negocio' USING ERRCODE = '42501';
    END IF;
    _employee := seller_from_session(_business_id, _seller_session_id);
  ELSE
    SELECT e.id INTO _employee FROM hr_employees e
    WHERE e.business_id = _business_id AND e.user_id = auth.uid() AND e.is_active
    LIMIT 1;
  END IF;

  IF has_min_role(_business_id, 'admin') THEN
    RETURN _employee;
  END IF;
  IF NOT is_member_of_business(_business_id) THEN
    RAISE EXCEPTION 'No perteneces a este negocio' USING ERRCODE = '42501';
  END IF;
  IF _employee IS NULL OR NOT EXISTS (
    SELECT 1 FROM invoice_ticket_access a
    JOIN hr_employees e ON e.id = a.employee_id AND e.business_id = a.business_id AND e.is_active
    WHERE a.business_id = _business_id AND a.employee_id = _employee
  ) THEN
    RAISE EXCEPTION 'No tienes permiso para facturar tickets' USING ERRCODE = '42501';
  END IF;
  RETURN _employee;
END;
$$;
REVOKE ALL ON FUNCTION public.invoice_ticket_actor(uuid, uuid) FROM PUBLIC, anon, authenticated;

-- Personas con el permiso (para enseñar el botón y el panel de permisos). Cualquier miembro.
CREATE OR REPLACE FUNCTION public.get_invoice_ticket_access(_business_id uuid)
RETURNS TABLE(employee_id uuid)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'public'
AS $$
BEGIN
  IF NOT is_member_of_business(_business_id) THEN
    RAISE EXCEPTION 'No perteneces a este negocio' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT a.employee_id
  FROM invoice_ticket_access a
  JOIN hr_employees e ON e.id = a.employee_id AND e.business_id = a.business_id AND e.is_active
  WHERE a.business_id = _business_id;
END;
$$;
REVOKE ALL ON FUNCTION public.get_invoice_ticket_access(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_invoice_ticket_access(uuid) TO authenticated, service_role;

-- Conceder o quitar «Facturar tickets» (solo el propietario, como el resto de permisos).
CREATE OR REPLACE FUNCTION public.set_invoice_ticket_access(_business_id uuid, _employee_id uuid, _allowed boolean)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
BEGIN
  IF NOT has_business_role(_business_id, 'owner') THEN
    RAISE EXCEPTION 'Solo el propietario puede decidir quién factura tickets' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM hr_employees e WHERE e.id = _employee_id AND e.business_id = _business_id) THEN
    RAISE EXCEPTION 'La persona no pertenece a este negocio' USING ERRCODE = '42501';
  END IF;

  IF NOT COALESCE(_allowed, false) THEN
    DELETE FROM invoice_ticket_access a WHERE a.business_id = _business_id AND a.employee_id = _employee_id;
    RETURN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM hr_employees e WHERE e.id = _employee_id AND e.is_active) THEN
    RAISE EXCEPTION 'La persona está dada de baja' USING ERRCODE = '22023';
  END IF;
  INSERT INTO invoice_ticket_access (business_id, employee_id, granted_by)
  VALUES (_business_id, _employee_id, auth.uid())
  ON CONFLICT (employee_id) DO UPDATE SET granted_by = EXCLUDED.granted_by, granted_at = now();
END;
$$;
REVOKE ALL ON FUNCTION public.set_invoice_ticket_access(uuid, uuid, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_invoice_ticket_access(uuid, uuid, boolean) TO authenticated, service_role;

-- Al dar de baja a la persona, el permiso se borra: no revive al volver.
CREATE OR REPLACE FUNCTION public.revoke_invoice_ticket_access_on_employee()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
BEGIN
  IF NOT NEW.is_active THEN
    DELETE FROM invoice_ticket_access a WHERE a.employee_id = NEW.id;
  END IF;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION public.revoke_invoice_ticket_access_on_employee() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS trg_hr_employees_invoice_ticket_access ON public.hr_employees;
CREATE TRIGGER trg_hr_employees_invoice_ticket_access
AFTER UPDATE OF is_active ON public.hr_employees
FOR EACH ROW EXECUTE FUNCTION public.revoke_invoice_ticket_access_on_employee();

-- 4. Factura desde un ticket -------------------------------------------------------------------
-- _client: datos fiscales que se guardan en la ficha (client_type, name, legal_name, tax_id,
-- address, postal_code, city, province, country, email, phone). Con _client_id, en ese cliente;
-- sin él, en el cliente con ese NIF, en el de la venta o en uno nuevo. Sin _client, el cliente
-- de la venta (o _client_id) tal como está.
CREATE OR REPLACE FUNCTION public.create_invoice_from_sale(
  _business_id uuid,
  _sale_id uuid,
  _client_id uuid DEFAULT NULL,
  _client jsonb DEFAULT NULL,
  _notes text DEFAULT NULL,
  _seller_session_id uuid DEFAULT NULL
)
RETURNS TABLE(invoice_id uuid, invoice_number text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
#variable_conflict use_column
DECLARE
  _sale sales%ROWTYPE;
  _client_row uuid := _client_id;
  _tax_id text;
  _type text;
  _postal text;
  _issuer jsonb;
  _recipient jsonb;
  _tax_rate numeric;
  _total numeric;
  _subtotal numeric;
  _tax numeric;
  _invoice_id uuid;
  _number text;
  _sale_date date;
  _methods text;
BEGIN
  PERFORM invoice_ticket_actor(_business_id, _seller_session_id);

  SELECT * INTO _sale FROM sales s WHERE s.id = _sale_id AND s.business_id = _business_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Venta no encontrada' USING ERRCODE = '22023';
  END IF;

  IF EXISTS (SELECT 1 FROM invoices i WHERE i.source_sale_id = _sale_id AND i.invoice_kind = 'canje_ticket') THEN
    RAISE EXCEPTION 'Este ticket ya tiene factura (%)',
      (SELECT i.invoice_number FROM invoices i WHERE i.source_sale_id = _sale_id AND i.invoice_kind = 'canje_ticket' LIMIT 1)
      USING ERRCODE = '22023';
  END IF;

  -- Emisor primero: si faltan sus datos, no se toca el cliente.
  _issuer := invoice_issuer_snapshot(_business_id);

  IF _client_row IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM clients c WHERE c.id = _client_row AND c.business_id = _business_id AND c.is_active
  ) THEN
    RAISE EXCEPTION 'Cliente no encontrado o inactivo' USING ERRCODE = '42501';
  END IF;

  -- Datos fiscales nuevos: a la ficha del cliente.
  IF _client IS NOT NULL AND jsonb_typeof(_client) = 'object' THEN
    _tax_id := normalize_tax_id(_client->>'tax_id');
    IF NOT is_valid_es_tax_id(_tax_id) THEN
      RAISE EXCEPTION 'El NIF no es válido' USING ERRCODE = '22023';
    END IF;
    _type := COALESCE(NULLIF(_client->>'client_type', ''), 'particular');
    IF _type NOT IN ('particular', 'empresa') THEN
      RAISE EXCEPTION 'Tipo de cliente no válido' USING ERRCODE = '22023';
    END IF;
    _postal := NULLIF(btrim(COALESCE(_client->>'postal_code', '')), '');
    IF _postal IS NOT NULL AND _postal !~ '^[0-9]{5}$' THEN
      RAISE EXCEPTION 'El código postal debe tener 5 cifras' USING ERRCODE = '22023';
    END IF;

    IF _client_row IS NULL THEN
      SELECT c.id INTO _client_row FROM clients c
      WHERE c.business_id = _business_id AND c.is_active AND c.tax_id = _tax_id
      ORDER BY c.created_at
      LIMIT 1;
    END IF;
    IF _client_row IS NULL AND _sale.client_id IS NOT NULL
       AND EXISTS (SELECT 1 FROM clients c WHERE c.id = _sale.client_id AND c.is_active
                   AND (c.tax_id IS NULL OR c.tax_id = _tax_id)) THEN
      _client_row := _sale.client_id;
    END IF;

    IF _client_row IS NULL THEN
      INSERT INTO clients (business_id, name, email, phone, notes, created_by, client_type, tax_id, legal_name,
                           address, postal_code, city, province, country)
      VALUES (
        _business_id,
        COALESCE(NULLIF(btrim(_client->>'name'), ''), NULLIF(btrim(_client->>'legal_name'), '')),
        pos_normalize_email(_client->>'email'),
        NULLIF(btrim(COALESCE(_client->>'phone', '')), ''),
        'Alta al facturar un ticket',
        auth.uid(), _type, _tax_id, NULLIF(btrim(COALESCE(_client->>'legal_name', '')), ''),
        NULLIF(btrim(COALESCE(_client->>'address', '')), ''), _postal,
        NULLIF(btrim(COALESCE(_client->>'city', '')), ''), NULLIF(btrim(COALESCE(_client->>'province', '')), ''),
        COALESCE(NULLIF(upper(btrim(COALESCE(_client->>'country', ''))), ''), 'ES')
      )
      RETURNING id INTO _client_row;
    ELSE
      UPDATE clients c SET
        name = COALESCE(NULLIF(btrim(_client->>'name'), ''), c.name),
        client_type = _type,
        tax_id = _tax_id,
        legal_name = CASE WHEN _client ? 'legal_name' THEN NULLIF(btrim(COALESCE(_client->>'legal_name', '')), '') ELSE c.legal_name END,
        address = NULLIF(btrim(COALESCE(_client->>'address', '')), ''),
        postal_code = _postal,
        city = NULLIF(btrim(COALESCE(_client->>'city', '')), ''),
        province = NULLIF(btrim(COALESCE(_client->>'province', '')), ''),
        country = COALESCE(NULLIF(upper(btrim(COALESCE(_client->>'country', ''))), ''), 'ES'),
        updated_at = now()
      WHERE c.id = _client_row;
    END IF;
  END IF;

  _client_row := COALESCE(_client_row, _sale.client_id);
  _recipient := invoice_recipient_snapshot(_business_id, _client_row);

  -- La venta sin cliente se queda con este.
  IF _sale.client_id IS NULL THEN
    UPDATE sales s SET client_id = _client_row WHERE s.id = _sale_id;
  END IF;

  SELECT COALESCE(bs.tax_rate, 21) INTO _tax_rate FROM business_settings bs WHERE bs.business_id = _business_id;
  _tax_rate := COALESCE(_tax_rate, 21);
  _sale_date := business_local_date(_business_id, _sale.created_at);

  INSERT INTO invoices (
    business_id, client_id, invoice_number, status, subtotal, tax, total, notes, created_by,
    invoice_kind, tax_rate, source_sale_id, operation_date
  ) VALUES (
    _business_id, _client_row, NULL, 'draft', 0, 0, 0, NULLIF(btrim(COALESCE(_notes, '')), ''), auth.uid(),
    'canje_ticket', _tax_rate, _sale_id, _sale_date
  )
  RETURNING id INTO _invoice_id;

  -- Las líneas del ticket, menos lo ya devuelto (con su parte del descuento).
  INSERT INTO invoice_items (invoice_id, product_id, variant_id, sale_item_id, description, quantity, unit_price, discount, total, tax_rate)
  SELECT _invoice_id, si.product_id, si.variant_id, si.id, si.product_name, q.left_qty, si.unit_price,
         ROUND(COALESCE(si.discount, 0) * q.left_qty / si.quantity, 2),
         ROUND(si.total * q.left_qty / si.quantity, 2),
         _tax_rate
  FROM sale_items si
  CROSS JOIN LATERAL (
    SELECT si.quantity - COALESCE((SELECT SUM(ri.quantity) FROM sale_return_items ri WHERE ri.sale_item_id = si.id), 0) AS left_qty
  ) q
  WHERE si.sale_id = _sale_id AND si.quantity > 0 AND q.left_qty > 0
  ORDER BY si.id;

  SELECT COALESCE(SUM(ii.total), 0) INTO _total FROM invoice_items ii WHERE ii.invoice_id = _invoice_id;
  IF _total <= 0 THEN
    RAISE EXCEPTION 'No queda nada que facturar: el ticket está devuelto' USING ERRCODE = '22023';
  END IF;
  _total := ROUND(_total, 2);
  _subtotal := ROUND(_total / (1 + _tax_rate / 100), 2);
  _tax := ROUND(_total - _subtotal, 2);

  -- Forma de pago, para la factura.
  SELECT string_agg(m.label, ', ' ORDER BY m.ord) INTO _methods FROM (
    SELECT DISTINCT ON (x.label) x.label, x.ord FROM (
      SELECT CASE sp.method WHEN 'cash' THEN 'efectivo' WHEN 'card' THEN 'tarjeta' WHEN 'transfer' THEN 'transferencia'
                            WHEN 'gift_card' THEN 'tarjeta regalo' ELSE sp.method END AS label, 1 AS ord
      FROM sale_payments sp WHERE sp.sale_id = _sale_id
      UNION ALL
      SELECT CASE _sale.payment_method WHEN 'cash' THEN 'efectivo' WHEN 'card' THEN 'tarjeta' WHEN 'transfer' THEN 'transferencia'
                                       WHEN 'gift_card' THEN 'tarjeta regalo' WHEN 'store_credit' THEN 'vale' ELSE NULL END, 1
      WHERE NOT EXISTS (SELECT 1 FROM sale_payments sp WHERE sp.sale_id = _sale_id)
      UNION ALL
      SELECT 'vale', 2 WHERE COALESCE(_sale.voucher_amount, 0) > 0
    ) x WHERE x.label IS NOT NULL
  ) m;

  _number := next_invoice_number_text(_business_id);
  UPDATE invoices i SET
    invoice_number = _number,
    status = 'paid',
    paid_at = _sale.created_at,
    subtotal = _subtotal,
    tax = _tax,
    total = _total,
    issue_date = business_local_date(_business_id),
    issued_at = now(),
    aeat_type = 'F3',
    issuer_snapshot = _issuer,
    recipient_snapshot = _recipient,
    payment_note = 'Pagada en tienda el ' || to_char(_sale_date, 'DD/MM/YYYY')
      || CASE WHEN _methods IS NOT NULL THEN ' (' || _methods || ')' ELSE '' END || '.',
    updated_at = now()
  WHERE i.id = _invoice_id;

  RETURN QUERY SELECT _invoice_id, _number;
END;
$$;
REVOKE ALL ON FUNCTION public.create_invoice_from_sale(uuid, uuid, uuid, jsonb, text, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_invoice_from_sale(uuid, uuid, uuid, jsonb, text, uuid) TO authenticated, service_role;

-- Facturas de unas ventas (para el historial del TPV). Cualquier miembro: solo número.
CREATE OR REPLACE FUNCTION public.get_sale_invoices(_business_id uuid, _sale_ids uuid[])
RETURNS TABLE(sale_id uuid, invoice_id uuid, invoice_number text)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'public'
AS $$
BEGIN
  IF NOT is_member_of_business(_business_id) THEN
    RAISE EXCEPTION 'No perteneces a este negocio' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT i.source_sale_id, i.id, i.invoice_number
  FROM invoices i
  WHERE i.business_id = _business_id AND i.invoice_kind = 'canje_ticket'
    AND i.source_sale_id = ANY(COALESCE(_sale_ids, ARRAY[]::uuid[]));
END;
$$;
REVOKE ALL ON FUNCTION public.get_sale_invoices(uuid, uuid[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_sale_invoices(uuid, uuid[]) TO authenticated, service_role;

-- Todo lo necesario para ver o imprimir una factura. Los administradores, cualquiera; quien
-- factura tickets, solo las de ticket. En borrador, con los datos de hoy del negocio y del cliente.
CREATE OR REPLACE FUNCTION public.get_invoice_document(
  _business_id uuid,
  _invoice_id uuid,
  _seller_session_id uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  _i invoices%ROWTYPE;
  _b businesses%ROWTYPE;
  _c clients%ROWTYPE;
  _issuer jsonb;
  _recipient jsonb;
BEGIN
  SELECT * INTO _i FROM invoices WHERE id = _invoice_id AND business_id = _business_id;
  IF NOT has_min_role(_business_id, 'admin') THEN
    PERFORM invoice_ticket_actor(_business_id, _seller_session_id);
    IF _i.id IS NULL OR _i.invoice_kind <> 'canje_ticket' THEN
      RAISE EXCEPTION 'No tienes permiso para ver esta factura' USING ERRCODE = '42501';
    END IF;
  END IF;
  IF _i.id IS NULL THEN
    RAISE EXCEPTION 'Factura no encontrada' USING ERRCODE = '22023';
  END IF;

  _issuer := _i.issuer_snapshot;
  IF _issuer IS NULL THEN
    SELECT * INTO _b FROM businesses WHERE id = _business_id;
    _issuer := jsonb_build_object(
      'legal_name', NULLIF(btrim(_b.legal_name), ''), 'trade_name', NULLIF(btrim(COALESCE(_b.trade_name, _b.name)), ''),
      'tax_id', normalize_tax_id(_b.tax_id), 'address', NULLIF(btrim(_b.fiscal_address), ''),
      'postal_code', NULLIF(btrim(_b.fiscal_postal_code), ''), 'city', NULLIF(btrim(_b.fiscal_city), ''),
      'province', NULLIF(btrim(_b.fiscal_province), ''), 'country', COALESCE(NULLIF(btrim(_b.fiscal_country), ''), 'ES'));
  END IF;
  _recipient := _i.recipient_snapshot;
  IF _recipient IS NULL AND _i.client_id IS NOT NULL THEN
    SELECT * INTO _c FROM clients WHERE id = _i.client_id;
    _recipient := jsonb_build_object(
      'client_type', _c.client_type,
      'name', CASE WHEN _c.client_type = 'empresa' THEN COALESCE(NULLIF(btrim(_c.legal_name), ''), _c.name) ELSE _c.name END,
      'tax_id', normalize_tax_id(_c.tax_id), 'address', NULLIF(btrim(_c.address), ''),
      'postal_code', NULLIF(btrim(_c.postal_code), ''), 'city', NULLIF(btrim(_c.city), ''),
      'province', NULLIF(btrim(_c.province), ''), 'country', COALESCE(NULLIF(btrim(_c.country), ''), 'ES'));
  END IF;

  RETURN jsonb_build_object(
    'id', _i.id,
    'invoice_number', _i.invoice_number,
    'invoice_kind', _i.invoice_kind,
    'aeat_type', _i.aeat_type,
    'status', _i.status,
    'issue_date', _i.issue_date,
    'operation_date', _i.operation_date,
    'due_date', _i.due_date,
    'tax_rate', COALESCE(_i.tax_rate, 21),
    'subtotal', _i.subtotal,
    'tax', _i.tax,
    'total', _i.total,
    'notes', _i.notes,
    'payment_note', _i.payment_note,
    'issuer', _issuer,
    'recipient', _recipient,
    'source_sale', (SELECT jsonb_build_object('id', s.id, 'sale_number', s.sale_number, 'created_at', s.created_at)
                    FROM sales s WHERE s.id = _i.source_sale_id),
    'items', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'description', ii.description, 'quantity', ii.quantity, 'unit_price', ii.unit_price,
        'discount', ii.discount, 'total', ii.total, 'tax_rate', COALESCE(ii.tax_rate, _i.tax_rate, 21)
      ) ORDER BY ii.sale_item_id NULLS LAST, ii.id)
      FROM invoice_items ii WHERE ii.invoice_id = _i.id), '[]'::jsonb)
  );
END;
$$;
REVOKE ALL ON FUNCTION public.get_invoice_document(uuid, uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_invoice_document(uuid, uuid, uuid) TO authenticated, service_role;

-- 5. Una venta facturada no se devuelve (hasta la Parte 2, rectificativas) -----------------------
CREATE OR REPLACE FUNCTION public.block_return_of_invoiced_sale()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  _number text;
BEGIN
  IF NEW.sale_id IS NOT NULL THEN
    SELECT i.invoice_number INTO _number FROM invoices i
    WHERE i.source_sale_id = NEW.sale_id AND i.invoice_kind = 'canje_ticket'
    LIMIT 1;
    IF FOUND THEN
      RAISE EXCEPTION 'Esta venta tiene la factura %: la devolución necesita una factura rectificativa, que aún no se puede hacer desde PYMOVA', _number
        USING ERRCODE = '22023';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.block_return_of_invoiced_sale() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_block_return_of_invoiced_sale ON public.sale_returns;
CREATE TRIGGER trg_block_return_of_invoiced_sale
BEFORE INSERT ON public.sale_returns
FOR EACH ROW EXECUTE FUNCTION public.block_return_of_invoiced_sale();
