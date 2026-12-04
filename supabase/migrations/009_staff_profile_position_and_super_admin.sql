-- ============================================================================
-- Migration 009: Staff Profile Position (Chức vụ) & System Root Admin Edit
-- Safe, additive & idempotent — preserves all existing operational data & RLS.
-- ============================================================================

-- 1. Add position (Chức vụ: Giám sát, Trưởng ca, Nhân viên) to public.user_profiles
ALTER TABLE public.user_profiles
  ADD COLUMN IF NOT EXISTS position TEXT NOT NULL DEFAULT '';

-- 2. Pre-login / override storage for staff profiles edited by system root admin
--    before a staff member's first Supabase Auth login
CREATE TABLE IF NOT EXISTS public.staff_profile_overrides (
  email TEXT PRIMARY KEY,
  display_name TEXT NOT NULL DEFAULT '',
  position TEXT NOT NULL DEFAULT '',
  birth_date TEXT NOT NULL DEFAULT '',
  gender TEXT NOT NULL DEFAULT '',
  phone TEXT NOT NULL DEFAULT '',
  updated_by TEXT NOT NULL DEFAULT '',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.staff_profile_overrides ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Overrides read active team" ON public.staff_profile_overrides;
DROP POLICY IF EXISTS "Overrides write super admin only" ON public.staff_profile_overrides;

CREATE POLICY "Overrides read active team"
  ON public.staff_profile_overrides FOR SELECT
  TO authenticated
  USING ((SELECT public.has_active_access()));

CREATE POLICY "Overrides write super admin only"
  ON public.staff_profile_overrides FOR ALL
  TO authenticated
  USING ((SELECT public.is_super_admin()))
  WITH CHECK ((SELECT public.is_super_admin()));

-- 3. Auto-merge any super-admin pre-filled profile override when user_profiles is inserted
CREATE OR REPLACE FUNCTION public.apply_staff_profile_override_on_insert()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_override RECORD;
BEGIN
  IF NEW.email IS NOT NULL AND TRIM(NEW.email) <> '' THEN
    SELECT *
    INTO v_override
    FROM public.staff_profile_overrides
    WHERE LOWER(TRIM(email)) = LOWER(TRIM(NEW.email))
    LIMIT 1;

    IF FOUND THEN
      IF NULLIF(TRIM(v_override.display_name), '') IS NOT NULL THEN
        NEW.display_name := TRIM(v_override.display_name);
      END IF;
      IF NULLIF(TRIM(v_override.position), '') IS NOT NULL THEN
        NEW.position := TRIM(v_override.position);
      END IF;
      IF NULLIF(TRIM(v_override.birth_date), '') IS NOT NULL THEN
        NEW.birth_date := TRIM(v_override.birth_date);
      END IF;
      IF NULLIF(TRIM(v_override.gender), '') IS NOT NULL THEN
        NEW.gender := TRIM(v_override.gender);
      END IF;
      IF NULLIF(TRIM(v_override.phone), '') IS NOT NULL THEN
        NEW.phone := TRIM(v_override.phone);
      END IF;

      DELETE FROM public.staff_profile_overrides
      WHERE LOWER(TRIM(email)) = LOWER(TRIM(NEW.email));
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_user_profiles_apply_override ON public.user_profiles;
CREATE TRIGGER trg_user_profiles_apply_override
  BEFORE INSERT ON public.user_profiles
  FOR EACH ROW
  EXECUTE FUNCTION public.apply_staff_profile_override_on_insert();

-- 4. Allow system root admin (is_super_admin) to insert/update any user_profiles row
DROP POLICY IF EXISTS "Profiles super admin insert" ON public.user_profiles;
DROP POLICY IF EXISTS "Profiles super admin update" ON public.user_profiles;

CREATE POLICY "Profiles super admin insert"
  ON public.user_profiles FOR INSERT
  TO authenticated
  WITH CHECK ((SELECT public.is_super_admin()));

CREATE POLICY "Profiles super admin update"
  ON public.user_profiles FOR UPDATE
  TO authenticated
  USING ((SELECT public.is_super_admin()))
  WITH CHECK ((SELECT public.is_super_admin()));

-- 5. Security-definer RPC for system root admin to edit any staff member's profile
CREATE OR REPLACE FUNCTION public.admin_upsert_staff_profile(
  p_email TEXT,
  p_display_name TEXT,
  p_position TEXT DEFAULT '',
  p_birth_date TEXT DEFAULT '',
  p_gender TEXT DEFAULT '',
  p_phone TEXT DEFAULT ''
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth
AS $$
DECLARE
  v_email TEXT;
  v_name TEXT;
  v_position TEXT;
  v_birth_date TEXT;
  v_gender TEXT;
  v_phone TEXT;
  v_uid UUID;
BEGIN
  IF NOT public.is_super_admin() THEN
    RAISE EXCEPTION 'Chỉ tài khoản quản trị gốc hệ thống mới có quyền điều chỉnh hồ sơ nhân sự khác.';
  END IF;

  v_email := LOWER(TRIM(COALESCE(p_email, '')));
  IF v_email = '' THEN
    RAISE EXCEPTION 'Email nhân sự không hợp lệ.';
  END IF;

  v_name := LEFT(TRIM(COALESCE(p_display_name, '')), 120);
  IF v_name = '' THEN
    RAISE EXCEPTION 'Họ và tên nhân sự không được để trống.';
  END IF;

  v_position := LEFT(TRIM(COALESCE(p_position, '')), 60);
  v_birth_date := LEFT(TRIM(COALESCE(p_birth_date, '')), 20);
  v_gender := LEFT(TRIM(COALESCE(p_gender, '')), 20);
  v_phone := LEFT(TRIM(COALESCE(p_phone, '')), 30);

  SELECT up.id
  INTO v_uid
  FROM public.user_profiles up
  WHERE LOWER(TRIM(up.email)) = v_email
  LIMIT 1;

  IF v_uid IS NULL THEN
    SELECT au.id
    INTO v_uid
    FROM auth.users au
    WHERE LOWER(TRIM(au.email)) = v_email
    LIMIT 1;
  END IF;

  IF v_uid IS NOT NULL THEN
    INSERT INTO public.user_profiles (
      id, email, display_name, position, birth_date, gender, phone, updated_at
    )
    VALUES (
      v_uid, v_email, v_name, v_position, v_birth_date, v_gender, v_phone, NOW()
    )
    ON CONFLICT (id) DO UPDATE
    SET email = EXCLUDED.email,
        display_name = EXCLUDED.display_name,
        position = EXCLUDED.position,
        birth_date = EXCLUDED.birth_date,
        gender = EXCLUDED.gender,
        phone = EXCLUDED.phone,
        updated_at = NOW();

    DELETE FROM public.staff_profile_overrides
    WHERE LOWER(TRIM(email)) = v_email;
  ELSE
    INSERT INTO public.staff_profile_overrides (
      email, display_name, position, birth_date, gender, phone, updated_by, updated_at
    )
    VALUES (
      v_email, v_name, v_position, v_birth_date, v_gender, v_phone, public.current_user_email(), NOW()
    )
    ON CONFLICT (email) DO UPDATE
    SET display_name = EXCLUDED.display_name,
        position = EXCLUDED.position,
        birth_date = EXCLUDED.birth_date,
        gender = EXCLUDED.gender,
        phone = EXCLUDED.phone,
        updated_by = EXCLUDED.updated_by,
        updated_at = NOW();
  END IF;

  UPDATE public.user_access
  SET display_name = v_name,
      updated_at = NOW()
  WHERE LOWER(TRIM(email)) = v_email;

  RETURN jsonb_build_object(
    'email', v_email,
    'display_name', v_name,
    'position', v_position,
    'has_profile', v_uid IS NOT NULL
  );
END;
$$;

REVOKE ALL ON FUNCTION public.admin_upsert_staff_profile(TEXT, TEXT, TEXT, TEXT, TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.admin_upsert_staff_profile(TEXT, TEXT, TEXT, TEXT, TEXT, TEXT) TO authenticated;

-- 6. Extend get_authorized_staff_directory() to also return profile position (Chức vụ)
DROP FUNCTION IF EXISTS public.get_authorized_staff_directory();
CREATE FUNCTION public.get_authorized_staff_directory()
RETURNS TABLE (
  email TEXT,
  display_name TEXT,
  role TEXT,
  "position" TEXT
)
LANGUAGE SQL
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT
    LOWER(TRIM(ua.email)) AS email,
    COALESCE(
      NULLIF(TRIM(up.display_name), ''),
      NULLIF(TRIM(spo.display_name), ''),
      NULLIF(TRIM(ua.display_name), ''),
      SPLIT_PART(LOWER(TRIM(ua.email)), '@', 1)
    ) AS display_name,
    ua.role,
    COALESCE(
      NULLIF(TRIM(up.position), ''),
      NULLIF(TRIM(spo.position), ''),
      ''
    ) AS "position"
  FROM public.user_access ua
  LEFT JOIN public.user_profiles up
    ON LOWER(TRIM(up.email)) = LOWER(TRIM(ua.email))
  LEFT JOIN public.staff_profile_overrides spo
    ON LOWER(TRIM(spo.email)) = LOWER(TRIM(ua.email))
  WHERE ua.active = true
    AND (SELECT public.has_active_access())
  ORDER BY display_name ASC;
$$;

REVOKE ALL ON FUNCTION public.get_authorized_staff_directory() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_authorized_staff_directory() TO authenticated;

-- 7. Include staff_profile_overrides in supabase_realtime publication when available
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime') THEN
    IF NOT EXISTS (
      SELECT 1 FROM pg_publication_tables
      WHERE pubname = 'supabase_realtime'
        AND schemaname = 'public'
        AND tablename = 'staff_profile_overrides'
    ) THEN
      ALTER PUBLICATION supabase_realtime ADD TABLE public.staff_profile_overrides;
    END IF;
  END IF;
END
$$;

ANALYZE public.user_profiles;
ANALYZE public.staff_profile_overrides;
ANALYZE public.user_access;

NOTIFY pgrst, 'reload schema';
