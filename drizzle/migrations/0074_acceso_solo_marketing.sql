-- 0074 · Acceso «Solo Marketing» (plan 2026-12-29_plan_acceso_solo_marketing.md, aprobado por el
-- usuario el 29/12/2026: «Sí, prográmalo»).
--
-- Hasta ahora una invitación daba acceso a todo el negocio según el rol. Con access_scope se puede
-- invitar a alguien solo a Marketing: lo gestiona entero y no ve nada más (ni TPV, ventas, clientes,
-- stock, facturas, RR. HH. o ajustes).
--
-- · Cerrado por defecto: las funciones por las que pasan los permisos (is_member_of_business,
--   has_min_role, has_business_role, member_can, can_see_sales, get_user_role_in_business) contestan
--   «no» a quien tiene el acceso limitado. Lo que se programe después también le queda cerrado.
-- · Se abre a mano solo lo de Marketing y lo imprescindible para entrar: el negocio, sus módulos, su
--   propia fila de miembro, set_active_business y los nombres del equipo (get_marketing_team).
-- · Los miembros actuales quedan en 'full' y no notan ningún cambio.
-- · Las funciones parten de su última definición (0018, 0030, 0035, 0049, 0058 y 0064).
-- Aditiva e idempotente.

-- 1. Columnas ---------------------------------------------------------------------------------
ALTER TABLE public.business_members ADD COLUMN IF NOT EXISTS access_scope text NOT NULL DEFAULT 'full';
ALTER TABLE public.business_invitations ADD COLUMN IF NOT EXISTS access_scope text NOT NULL DEFAULT 'full';

-- El acceso limitado va siempre con el rol de personal: nunca un propietario o administrador limitado.
ALTER TABLE public.business_members DROP CONSTRAINT IF EXISTS business_members_access_scope_check;
ALTER TABLE public.business_members ADD CONSTRAINT business_members_access_scope_check
  CHECK (access_scope = 'full' OR (access_scope = 'marketing' AND role = 'staff'));
ALTER TABLE public.business_invitations DROP CONSTRAINT IF EXISTS business_invitations_access_scope_check;
ALTER TABLE public.business_invitations ADD CONSTRAINT business_invitations_access_scope_check
  CHECK (access_scope = 'full' OR (access_scope = 'marketing' AND role = 'staff'));

COMMENT ON COLUMN public.business_members.access_scope IS
  'full: acceso según el rol. marketing: solo el módulo de Marketing (0074).';
COMMENT ON COLUMN public.business_invitations.access_scope IS
  'Acceso que tendrá la persona al aceptar: full o marketing (0074).';

-- 2. Funciones centrales: exigen acceso completo ----------------------------------------------
CREATE OR REPLACE FUNCTION public.is_member_of_business(_business_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE SECURITY DEFINER
SET search_path TO 'public'
AS $$
  SELECT EXISTS (
    SELECT 1 FROM business_members
    WHERE business_id = _business_id
      AND user_id = auth.uid()
      AND is_active = true
      AND access_scope = 'full'
  ) AND public.mfa_satisfied()
$$;

CREATE OR REPLACE FUNCTION public.has_business_role(_business_id uuid, _role app_role)
RETURNS boolean
LANGUAGE sql
STABLE SECURITY DEFINER
SET search_path TO 'public'
AS $$
  SELECT EXISTS (
    SELECT 1 FROM business_members
    WHERE business_id = _business_id
      AND user_id = auth.uid()
      AND role = _role
      AND is_active = true
      AND access_scope = 'full'
  ) AND public.mfa_satisfied()
$$;

CREATE OR REPLACE FUNCTION public.has_min_role(_business_id uuid, _min_role app_role)
RETURNS boolean
LANGUAGE sql
STABLE SECURITY DEFINER
SET search_path TO 'public'
AS $$
  SELECT EXISTS (
    SELECT 1 FROM business_members
    WHERE business_id = _business_id
      AND user_id = auth.uid()
      AND is_active = true
      AND access_scope = 'full'
      AND (
        role = 'owner'
        OR (role = 'admin' AND _min_role IN ('admin', 'staff'))
        OR (role = 'staff' AND _min_role = 'staff')
      )
  ) AND public.mfa_satisfied()
$$;

CREATE OR REPLACE FUNCTION public.get_user_role_in_business(_business_id uuid)
RETURNS app_role
LANGUAGE sql
STABLE SECURITY DEFINER
SET search_path TO 'public'
AS $$
  SELECT role FROM business_members
  WHERE business_id = _business_id
    AND user_id = auth.uid()
    AND is_active = true
    AND access_scope = 'full'
  LIMIT 1
$$;

CREATE OR REPLACE FUNCTION public.member_can(_business_id uuid, _perm text)
RETURNS boolean
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  _role app_role;
  _employee_id uuid;
  _p record;
BEGIN
  -- Sin el segundo paso (si lo tiene activado), nada (0049).
  IF NOT public.mfa_satisfied() THEN
    RETURN false;
  END IF;
  IF is_super_admin() THEN
    RETURN true;
  END IF;
  SELECT m.role INTO _role FROM business_members m
  WHERE m.business_id = _business_id AND m.user_id = auth.uid() AND m.is_active AND m.access_scope = 'full';
  IF _role IS NULL THEN
    RETURN false;
  END IF;
  IF _role = 'owner' THEN
    RETURN true;
  END IF;
  SELECT e.id INTO _employee_id FROM hr_employees e
  WHERE e.business_id = _business_id AND e.user_id = auth.uid()
  LIMIT 1;
  IF _employee_id IS NULL THEN
    RETURN _role = 'admin';
  END IF;
  SELECT * INTO _p FROM employee_effective_permissions(_employee_id);
  RETURN COALESCE(CASE _perm
    WHEN 'edit_catalog' THEN _p.can_edit_catalog
    WHEN 'see_costs' THEN _p.can_see_costs
    WHEN 'adjust_stock' THEN _p.can_adjust_stock
  END, false);
END;
$$;

CREATE OR REPLACE FUNCTION public.can_see_sales(_business_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE SECURITY DEFINER
SET search_path TO 'public'
AS $$
  SELECT public.has_business_role(_business_id, 'owner')
    OR (public.mfa_satisfied() AND EXISTS (
      SELECT 1
      FROM sales_report_access a
      JOIN hr_employees e ON e.id = a.employee_id AND e.business_id = a.business_id
        AND e.user_id = a.user_id AND e.is_active
      JOIN business_members m ON m.business_id = a.business_id AND m.user_id = a.user_id AND m.is_active
        AND m.access_scope = 'full'
      WHERE a.business_id = _business_id AND a.user_id = auth.uid()
    ));
$$;

-- 3. Funciones nuevas -------------------------------------------------------------------------
-- Cualquier miembro activo, también el limitado. Solo para lo imprescindible para entrar en la app:
-- en lo demás se usa is_member_of_business.
CREATE OR REPLACE FUNCTION public.belongs_to_business(_business_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE SECURITY DEFINER
SET search_path TO 'public'
AS $$
  SELECT EXISTS (
    SELECT 1 FROM business_members
    WHERE business_id = _business_id
      AND user_id = auth.uid()
      AND is_active = true
  ) AND public.mfa_satisfied()
$$;

-- Persona invitada solo a Marketing, mientras el negocio tenga el módulo.
CREATE OR REPLACE FUNCTION public.has_marketing_scope(_business_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE SECURITY DEFINER
SET search_path TO 'public'
AS $$
  SELECT EXISTS (
    SELECT 1 FROM business_members m
    WHERE m.business_id = _business_id
      AND m.user_id = auth.uid()
      AND m.is_active = true
      AND m.access_scope = 'marketing'
  ) AND EXISTS (
    SELECT 1 FROM business_modules bm
    JOIN modules mo ON mo.id = bm.module_id
    WHERE bm.business_id = _business_id AND bm.is_enabled AND mo.key = 'marketing'
  ) AND public.mfa_satisfied()
$$;

CREATE OR REPLACE FUNCTION public.can_use_marketing(_business_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE SECURITY DEFINER
SET search_path TO 'public'
AS $$
  SELECT public.is_member_of_business(_business_id) OR public.has_marketing_scope(_business_id)
$$;

CREATE OR REPLACE FUNCTION public.can_manage_marketing(_business_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE SECURITY DEFINER
SET search_path TO 'public'
AS $$
  SELECT public.has_min_role(_business_id, 'admin') OR public.has_marketing_scope(_business_id)
$$;

-- Nombres del equipo para asignar publicaciones y tareas: sin correos ni roles.
CREATE OR REPLACE FUNCTION public.get_marketing_team(_business_id uuid)
RETURNS TABLE(user_id uuid, full_name text)
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path TO 'public'
AS $$
BEGIN
  IF NOT public.can_use_marketing(_business_id) THEN
    RAISE EXCEPTION 'No tienes acceso a Marketing en este negocio' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT m.user_id, p.full_name
  FROM business_members m
  LEFT JOIN profiles p ON p.id = m.user_id
  WHERE m.business_id = _business_id AND m.is_active
  ORDER BY p.full_name NULLS LAST, m.user_id;
END;
$$;

REVOKE ALL ON FUNCTION public.belongs_to_business(uuid) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.has_marketing_scope(uuid) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.can_use_marketing(uuid) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.can_manage_marketing(uuid) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.get_marketing_team(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.belongs_to_business(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.has_marketing_scope(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.can_use_marketing(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.can_manage_marketing(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.get_marketing_team(uuid) TO authenticated;

-- 4. Lo imprescindible para entrar ------------------------------------------------------------
DROP POLICY IF EXISTS "Members can view their businesses" ON public.businesses;
CREATE POLICY "Members can view their businesses" ON public.businesses FOR SELECT TO authenticated
  USING (public.belongs_to_business(id));

DROP POLICY IF EXISTS "Members can view modules" ON public.business_modules;
CREATE POLICY "Members can view modules" ON public.business_modules FOR SELECT TO authenticated
  USING (public.belongs_to_business(business_id));

-- La política de siempre (ver a todo el equipo) sigue pidiendo acceso completo.
DROP POLICY IF EXISTS "Members view own membership" ON public.business_members;
CREATE POLICY "Members view own membership" ON public.business_members FOR SELECT TO authenticated
  USING (user_id = auth.uid() AND public.belongs_to_business(business_id));

-- Los perfiles de los compañeros, solo con acceso completo.
DROP POLICY IF EXISTS "Members can view profiles of business teammates" ON public.profiles;
CREATE POLICY "Members can view profiles of business teammates" ON public.profiles FOR SELECT TO authenticated
  USING (EXISTS (
    SELECT 1
    FROM public.business_members bm_self
    JOIN public.business_members bm_other ON bm_other.business_id = bm_self.business_id
    WHERE bm_self.user_id = auth.uid()
      AND bm_self.is_active = true
      AND bm_self.access_scope = 'full'
      AND bm_other.user_id = profiles.id
      AND bm_other.is_active = true
  ));

CREATE OR REPLACE FUNCTION public.set_active_business(_business_id uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
BEGIN
  IF NOT belongs_to_business(_business_id) THEN
    RAISE EXCEPTION 'No eres miembro de este negocio';
  END IF;

  UPDATE profiles
  SET active_business_id = _business_id,
      updated_at = now()
  WHERE id = auth.uid();

  RETURN true;
END;
$$;

-- 5. Marketing --------------------------------------------------------------------------------
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['marketing_campaigns', 'marketing_goals', 'marketing_tasks'] LOOP
    EXECUTE format('DROP POLICY IF EXISTS "Members view %1$s" ON public.%1$I', t);
    EXECUTE format('CREATE POLICY "Members view %1$s" ON public.%1$I FOR SELECT TO authenticated
      USING (public.can_use_marketing(business_id))', t);
    EXECUTE format('DROP POLICY IF EXISTS "Admins insert %1$s" ON public.%1$I', t);
    EXECUTE format('CREATE POLICY "Admins insert %1$s" ON public.%1$I FOR INSERT TO authenticated
      WITH CHECK (public.can_manage_marketing(business_id))', t);
    EXECUTE format('DROP POLICY IF EXISTS "Admins update %1$s" ON public.%1$I', t);
    EXECUTE format('CREATE POLICY "Admins update %1$s" ON public.%1$I FOR UPDATE TO authenticated
      USING (public.can_manage_marketing(business_id))
      WITH CHECK (public.can_manage_marketing(business_id))', t);
    EXECUTE format('DROP POLICY IF EXISTS "Admins delete %1$s" ON public.%1$I', t);
    EXECUTE format('CREATE POLICY "Admins delete %1$s" ON public.%1$I FOR DELETE TO authenticated
      USING (public.can_manage_marketing(business_id))', t);
  END LOOP;
END $$;

DROP POLICY IF EXISTS "Members can view marketing posts" ON public.marketing_posts;
CREATE POLICY "Members can view marketing posts" ON public.marketing_posts FOR SELECT TO authenticated
  USING (public.can_use_marketing(business_id));
DROP POLICY IF EXISTS "Admins can insert marketing posts" ON public.marketing_posts;
CREATE POLICY "Admins can insert marketing posts" ON public.marketing_posts FOR INSERT TO authenticated
  WITH CHECK (public.can_manage_marketing(business_id));
DROP POLICY IF EXISTS "Admins can update marketing posts" ON public.marketing_posts;
CREATE POLICY "Admins can update marketing posts" ON public.marketing_posts FOR UPDATE TO authenticated
  USING (public.can_manage_marketing(business_id))
  WITH CHECK (public.can_manage_marketing(business_id));
DROP POLICY IF EXISTS "Admins can delete marketing posts" ON public.marketing_posts;
CREATE POLICY "Admins can delete marketing posts" ON public.marketing_posts FOR DELETE TO authenticated
  USING (public.can_manage_marketing(business_id));
-- Las políticas de ideas propias (0058) no cambian: quien solo tiene Marketing ya lo gestiona todo.

CREATE OR REPLACE FUNCTION public.set_marketing_task_done(_task_id uuid, _done boolean)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  _business uuid;
  _assignee uuid;
BEGIN
  SELECT business_id, assignee_id INTO _business, _assignee
  FROM marketing_tasks WHERE id = _task_id;

  IF _business IS NULL OR NOT public.can_use_marketing(_business) THEN
    RAISE EXCEPTION 'Tarea no encontrada' USING ERRCODE = '42501';
  END IF;
  IF _assignee IS DISTINCT FROM auth.uid() AND NOT public.can_manage_marketing(_business) THEN
    RAISE EXCEPTION 'Solo la persona responsable o un administrador puede marcar esta tarea'
      USING ERRCODE = '42501';
  END IF;

  UPDATE marketing_tasks
  SET done_at = CASE WHEN _done THEN now() END,
      done_by = CASE WHEN _done THEN auth.uid() END
  WHERE id = _task_id;
END;
$$;

-- 6. Invitaciones y miembros ------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.accept_business_invitation(_token text)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  _inv business_invitations%ROWTYPE;
  _email text;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Debes iniciar sesión para aceptar la invitación';
  END IF;

  SELECT lower(u.email) INTO _email FROM auth.users u WHERE u.id = auth.uid();

  SELECT * INTO _inv
  FROM public.business_invitations
  WHERE token = _token
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Invitación no encontrada';
  END IF;

  -- Idempotent: already accepted by this same user (double click / re-open link)
  IF _inv.status = 'accepted' AND _inv.accepted_by = auth.uid() THEN
    RETURN _inv.business_id;
  END IF;

  -- Already a member of that business: nothing to do
  IF EXISTS (
    SELECT 1 FROM public.business_members bm
    WHERE bm.business_id = _inv.business_id AND bm.user_id = auth.uid() AND bm.is_active
  ) AND lower(_inv.email) = _email THEN
    RETURN _inv.business_id;
  END IF;

  IF _inv.status <> 'pending' THEN
    RAISE EXCEPTION 'Esta invitación ya no está disponible';
  END IF;

  IF _inv.expires_at < now() THEN
    RAISE EXCEPTION 'La invitación ha caducado';
  END IF;

  IF lower(_inv.email) <> _email THEN
    RAISE EXCEPTION 'Esta invitación pertenece a otro correo electrónico';
  END IF;

  -- Una invitación como owner solo vale si la hizo un owner del negocio o el super admin.
  IF _inv.role = 'owner'::app_role AND NOT (
    EXISTS (
      SELECT 1 FROM public.business_members bm
      WHERE bm.business_id = _inv.business_id AND bm.user_id = _inv.invited_by
        AND bm.role = 'owner'::app_role AND bm.is_active
    )
    OR EXISTS (
      SELECT 1 FROM public.platform_roles pr
      WHERE pr.user_id = _inv.invited_by AND pr.role = 'super_admin'::platform_role
    )
  ) THEN
    RAISE EXCEPTION 'Esta invitación no es válida: solo un propietario puede invitar como propietario' USING ERRCODE = '42501';
  END IF;

  -- El acceso (completo o solo Marketing) es el de la invitación (0074).
  INSERT INTO public.business_members (business_id, user_id, role, access_scope, is_active, joined_at)
  VALUES (_inv.business_id, auth.uid(), _inv.role, _inv.access_scope, true, now())
  ON CONFLICT (business_id, user_id) DO UPDATE
    SET role = EXCLUDED.role, access_scope = EXCLUDED.access_scope, is_active = true,
        joined_at = COALESCE(business_members.joined_at, now());

  UPDATE public.business_invitations
  SET status = 'accepted', accepted_by = auth.uid(), accepted_at = now(), updated_at = now()
  WHERE id = _inv.id;

  RETURN _inv.business_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.protect_invitation_role()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO 'public'
AS $$
BEGIN
  -- Subir una invitación a owner solo lo puede hacer un owner (o el super admin).
  IF NEW.role = 'owner'::app_role AND OLD.role IS DISTINCT FROM 'owner'::app_role
     AND NOT (public.has_business_role(NEW.business_id, 'owner'::app_role) OR public.is_super_admin()) THEN
    RAISE EXCEPTION 'Solo un propietario puede invitar como propietario' USING ERRCODE = '42501';
  END IF;

  -- Desde el cliente, lo único que se puede hacer con una invitación es revocarla.
  IF current_user IN ('authenticated', 'anon') THEN
    IF (NEW.id, NEW.business_id, NEW.email, NEW.role, NEW.access_scope, NEW.invited_by, NEW.token,
        NEW.expires_at, NEW.accepted_by, NEW.accepted_at, NEW.created_at)
        IS DISTINCT FROM
       (OLD.id, OLD.business_id, OLD.email, OLD.role, OLD.access_scope, OLD.invited_by, OLD.token,
        OLD.expires_at, OLD.accepted_by, OLD.accepted_at, OLD.created_at)
       OR (NEW.status IS DISTINCT FROM OLD.status
           AND NOT (OLD.status = 'pending' AND NEW.status = 'revoked')) THEN
      RAISE EXCEPTION 'Una invitación solo se puede revocar' USING ERRCODE = '42501';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.protect_member_identity()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO 'public'
AS $$
BEGIN
  IF current_user IN ('authenticated', 'anon')
     AND (NEW.user_id IS DISTINCT FROM OLD.user_id OR NEW.business_id IS DISTINCT FROM OLD.business_id) THEN
    RAISE EXCEPTION 'No se puede cambiar la persona ni el negocio de un miembro' USING ERRCODE = '42501';
  END IF;
  -- El acceso no se cambia en caliente: se quita a la persona y se la invita otra vez (0074).
  IF current_user IN ('authenticated', 'anon')
     AND (NEW.access_scope IS DISTINCT FROM OLD.access_scope
          OR (OLD.access_scope <> 'full' AND NEW.role IS DISTINCT FROM OLD.role)) THEN
    RAISE EXCEPTION 'Para cambiar su acceso, quita a la persona del equipo e invítala de nuevo' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.transfer_ownership(_business_id uuid, _new_owner uuid, _keep_owner boolean DEFAULT false)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
BEGIN
  IF NOT has_business_role(_business_id, 'owner') THEN
    RAISE EXCEPTION 'Solo un propietario puede transferir la propiedad' USING ERRCODE = '42501';
  END IF;
  IF _new_owner IS NULL OR _new_owner = auth.uid() THEN
    RAISE EXCEPTION 'Elige a otra persona del equipo' USING ERRCODE = '22023';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM business_members m
    WHERE m.business_id = _business_id AND m.user_id = _new_owner AND m.is_active
  ) THEN
    RAISE EXCEPTION 'La persona tiene que ser un miembro activo del negocio' USING ERRCODE = '22023';
  END IF;
  IF EXISTS (
    SELECT 1 FROM business_members m
    WHERE m.business_id = _business_id AND m.user_id = _new_owner AND m.access_scope <> 'full'
  ) THEN
    RAISE EXCEPTION 'Esa persona solo tiene acceso a Marketing: no puede ser propietaria' USING ERRCODE = '22023';
  END IF;

  -- Primero el nuevo propietario; después, si no se queda, el actual pasa a administrador.
  UPDATE business_members SET role = 'owner'
  WHERE business_id = _business_id AND user_id = _new_owner;
  IF NOT COALESCE(_keep_owner, false) THEN
    UPDATE business_members SET role = 'admin'
    WHERE business_id = _business_id AND user_id = auth.uid();
  END IF;
END;
$$;
