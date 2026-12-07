-- Timbratura manuale Reception sullo stesso registro Team App (attendance_logs).
-- source / recorded_by_user_id per audit; RPC con stesso advisory lock della mobile.

BEGIN;

ALTER TABLE public.attendance_logs
  ADD COLUMN IF NOT EXISTS source text NOT NULL DEFAULT 'team_app',
  ADD COLUMN IF NOT EXISTS recorded_by_user_id uuid NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'attendance_logs_source_check'
  ) THEN
    ALTER TABLE public.attendance_logs
      ADD CONSTRAINT attendance_logs_source_check
      CHECK (source = ANY (ARRAY['team_app'::text, 'reception'::text]));
  END IF;
END $$;

COMMENT ON COLUMN public.attendance_logs.source IS
  'Provenienza timbratura: team_app (GPS) o reception (Manager web).';
COMMENT ON COLUMN public.attendance_logs.recorded_by_user_id IS
  'Utente Manager che ha effettuato la timbratura manuale (solo source=reception).';

-- Backfill implicito: DEFAULT team_app sulle righe nuove; esistenti restano team_app via DEFAULT NOT NULL.

CREATE OR REPLACE FUNCTION public.reception_attendance_clock_insert(
  p_staff_id integer,
  p_salon_id integer,
  p_expected_type text,
  p_recorded_by_user_id uuid,
  p_min_interval_seconds integer DEFAULT 15
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_last_type text;
  v_last_at timestamptz;
  v_next_type text;
  v_log_id bigint;
  v_min_interval integer;
  v_expected text;
BEGIN
  IF p_staff_id IS NULL OR p_staff_id <= 0 THEN
    RAISE EXCEPTION 'reception_attendance_clock_insert: staff_id non valido';
  END IF;
  IF p_salon_id IS NULL OR p_salon_id <= 0 THEN
    RAISE EXCEPTION 'reception_attendance_clock_insert: salon_id non valido';
  END IF;
  IF p_recorded_by_user_id IS NULL THEN
    RAISE EXCEPTION 'reception_attendance_clock_insert: recorded_by_user_id obbligatorio';
  END IF;

  v_expected := lower(btrim(COALESCE(p_expected_type, '')));
  IF v_expected IS DISTINCT FROM 'in' AND v_expected IS DISTINCT FROM 'out' THEN
    RAISE EXCEPTION 'reception_attendance_clock_insert: expected_type non valido'
      USING ERRCODE = '22023';
  END IF;

  v_min_interval := COALESCE(p_min_interval_seconds, 15);
  IF v_min_interval < 0 THEN
    v_min_interval := 0;
  END IF;

  -- Stesso namespace della Team App: serializza app + reception sullo stesso staff.
  PERFORM pg_advisory_xact_lock(87231401, p_staff_id);

  SELECT l.type, l.created_at
  INTO v_last_type, v_last_at
  FROM public.attendance_logs AS l
  WHERE l.staff_id = p_staff_id
  ORDER BY l.created_at DESC, l.id DESC
  LIMIT 1;

  IF v_last_at IS NOT NULL
     AND v_min_interval > 0
     AND v_last_at > (now() - make_interval(secs => v_min_interval)) THEN
    RAISE EXCEPTION 'reception_attendance_clock_insert: troppo presto (too_soon)'
      USING ERRCODE = 'P0001';
  END IF;

  v_next_type := CASE WHEN v_last_type = 'in' THEN 'out' ELSE 'in' END;

  IF v_expected IS DISTINCT FROM v_next_type THEN
    RAISE EXCEPTION 'reception_attendance_clock_insert: stato non coerente (wrong_state)'
      USING ERRCODE = 'P0001';
  END IF;

  INSERT INTO public.attendance_logs (
    staff_id,
    salon_id,
    type,
    latitude,
    longitude,
    accuracy_m,
    is_mocked,
    device_id,
    app_version,
    source,
    recorded_by_user_id
  ) VALUES (
    p_staff_id,
    p_salon_id,
    v_next_type,
    NULL,
    NULL,
    NULL,
    false,
    NULL,
    NULL,
    'reception',
    p_recorded_by_user_id
  )
  RETURNING id INTO v_log_id;

  RETURN jsonb_build_object(
    'new_status', v_next_type,
    'log_id', v_log_id,
    'source', 'reception'
  );
END;
$$;

REVOKE ALL ON FUNCTION public.reception_attendance_clock_insert(
  integer, integer, text, uuid, integer
) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.reception_attendance_clock_insert(
  integer, integer, text, uuid, integer
) FROM anon;
REVOKE ALL ON FUNCTION public.reception_attendance_clock_insert(
  integer, integer, text, uuid, integer
) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.reception_attendance_clock_insert(
  integer, integer, text, uuid, integer
) TO service_role;

COMMENT ON FUNCTION public.reception_attendance_clock_insert(
  integer, integer, text, uuid, integer
) IS
  'Timbratura Reception su attendance_logs; stesso lock della mobile; rifiuta wrong_state/too_soon.';

COMMIT;
