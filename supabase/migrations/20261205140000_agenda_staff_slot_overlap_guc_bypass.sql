-- Stato finale unico: overlap staff consentito solo nel flusso Agenda (GUC in TX),
-- App Clienti protetta da trigger + advisory lock (+ assertStaffSlotFree in TS).
-- Accorpa 20261205120000 (soft) + 20261205140000 (GUC bypass); remote non aveva né l'una né l'altra.

BEGIN;

CREATE OR REPLACE FUNCTION public.enforce_appointment_service_staff_slot()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  v_salon_id integer;
  v_new_start timestamp;
  v_new_end timestamp;
  v_window_start timestamp;
  v_window_end timestamp;
  v_day_key integer;
  v_staff_int integer;
  v_conflict boolean;
BEGIN
  IF NEW.staff_id IS NULL THEN
    RETURN NEW;
  END IF;

  IF NEW.start_time IS NULL
     OR NEW.duration_minutes IS NULL
     OR NEW.duration_minutes <= 0 THEN
    RETURN NEW;
  END IF;

  -- Bypass solo flusso Agenda (stessa TX delle RPC agenda_* / patch atomic).
  IF lower(coalesce(current_setting('app.allow_staff_slot_overlap', true), '')) = 'on' THEN
    RETURN NEW;
  END IF;

  SELECT a.salon_id
  INTO v_salon_id
  FROM public.appointments a
  WHERE a.id = NEW.appointment_id;

  IF v_salon_id IS NULL THEN
    RETURN NEW;
  END IF;

  v_new_start := NEW.start_time;
  v_new_end := v_new_start + (NEW.duration_minutes || ' minutes')::interval;

  IF v_new_end <= v_new_start THEN
    RAISE EXCEPTION 'Intervallo orario non valido';
  END IF;

  v_staff_int := NEW.staff_id::integer;
  v_day_key := (
    EXTRACT(YEAR FROM v_new_start)::integer * 10000
    + EXTRACT(MONTH FROM v_new_start)::integer * 100
    + EXTRACT(DAY FROM v_new_start)::integer
  );

  PERFORM pg_advisory_xact_lock(v_staff_int, v_day_key);

  v_window_start := date_trunc('day', v_new_start) - interval '1 day';
  v_window_end := date_trunc('day', v_new_end) + time '23:59:59.999';

  SELECT EXISTS (
    SELECT 1
    FROM public.appointment_services aps
    INNER JOIN public.appointments a ON a.id = aps.appointment_id
    CROSS JOIN LATERAL public.appointment_service_busy_ranges(
      NEW.start_time,
      NEW.duration_minutes,
      NEW.duration_active,
      NEW.duration_processing,
      NEW.need_processing
    ) AS nb
    CROSS JOIN LATERAL public.appointment_service_busy_ranges(
      aps.start_time,
      aps.duration_minutes,
      aps.duration_active,
      aps.duration_processing,
      aps.need_processing
    ) AS ob
    WHERE aps.staff_id = NEW.staff_id
      AND a.salon_id = v_salon_id
      AND aps.start_time >= v_window_start
      AND aps.start_time <= v_window_end
      AND aps.id IS DISTINCT FROM NEW.id
      AND lower(trim(coalesce(a.status, ''))) NOT IN (
        'cancelled',
        'no_show',
        'noshow',
        'done'
      )
      AND nb.seg_start < ob.seg_end
      AND ob.seg_start < nb.seg_end
  ) INTO v_conflict;

  IF v_conflict THEN
    RAISE EXCEPTION 'Collaboratore già impegnato in questa fascia oraria';
  END IF;

  RETURN NEW;
END;
$$;

COMMENT ON FUNCTION public.enforce_appointment_service_staff_slot() IS
  'Blocca overlap busy staff/salone salvo app.allow_staff_slot_overlap=on (Agenda TX).';

DROP TRIGGER IF EXISTS trg_enforce_appointment_service_staff_slot ON public.appointment_services;

CREATE TRIGGER trg_enforce_appointment_service_staff_slot
  BEFORE INSERT OR UPDATE OF staff_id, start_time, duration_minutes,
    duration_active, duration_processing, need_processing
  ON public.appointment_services
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_appointment_service_staff_slot();

-- Patch atomic Agenda: consente overlap nella stessa TX.
CREATE OR REPLACE FUNCTION public.patch_appointment_service_lines_atomic(
  p_appointment_id bigint,
  p_lines jsonb,
  p_header jsonb DEFAULT NULL
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  r jsonb;
  v_line_id bigint;
  v_updated int;
  v_has_start boolean;
  v_has_staff boolean;
BEGIN
  PERFORM set_config('app.allow_staff_slot_overlap', 'on', true);

  IF p_appointment_id IS NULL OR p_appointment_id <= 0 THEN
    RAISE EXCEPTION 'patch_appointment_service_lines_atomic: appointment_id non valido';
  END IF;

  IF p_lines IS NULL OR jsonb_typeof(p_lines) <> 'array' OR jsonb_array_length(p_lines) = 0 THEN
    RAISE EXCEPTION 'patch_appointment_service_lines_atomic: p_lines deve essere un array non vuoto';
  END IF;

  PERFORM 1
  FROM public.appointments a
  WHERE a.id = p_appointment_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'patch_appointment_service_lines_atomic: appuntamento % non trovato',
      p_appointment_id;
  END IF;

  FOR r IN SELECT value FROM jsonb_array_elements(p_lines)
  LOOP
    IF jsonb_typeof(r) <> 'object' THEN
      RAISE EXCEPTION 'patch_appointment_service_lines_atomic: elemento p_lines non oggetto';
    END IF;

    v_line_id := NULLIF(r->>'id', '')::bigint;
    IF v_line_id IS NULL OR v_line_id <= 0 THEN
      RAISE EXCEPTION 'patch_appointment_service_lines_atomic: id riga non valido';
    END IF;

    v_has_start := (r ? 'start_time');
    v_has_staff := (r ? 'staff_id');

    IF NOT v_has_start AND NOT v_has_staff THEN
      RAISE EXCEPTION
        'patch_appointment_service_lines_atomic: riga % senza start_time né staff_id',
        v_line_id;
    END IF;

    UPDATE public.appointment_services AS s
    SET
      start_time = CASE
        WHEN v_has_start THEN NULLIF(r->>'start_time', '')::timestamp without time zone
        ELSE s.start_time
      END,
      staff_id = CASE
        WHEN NOT v_has_staff THEN s.staff_id
        WHEN r->'staff_id' IS NULL OR jsonb_typeof(r->'staff_id') = 'null' THEN NULL
        ELSE NULLIF(r->>'staff_id', '')::bigint
      END
    WHERE s.id = v_line_id
      AND s.appointment_id = p_appointment_id;

    GET DIAGNOSTICS v_updated = ROW_COUNT;
    IF v_updated <> 1 THEN
      RAISE EXCEPTION
        'patch_appointment_service_lines_atomic: riga % non trovata sull''appuntamento %',
        v_line_id,
        p_appointment_id;
    END IF;
  END LOOP;

  IF p_header IS NOT NULL THEN
    IF jsonb_typeof(p_header) <> 'object' THEN
      RAISE EXCEPTION 'patch_appointment_service_lines_atomic: p_header deve essere un oggetto';
    END IF;

    UPDATE public.appointments AS a
    SET
      customer_id = CASE
        WHEN p_header ? 'customer_id' THEN NULLIF(p_header->>'customer_id', '')::uuid
        ELSE a.customer_id
      END,
      notes = CASE
        WHEN NOT (p_header ? 'notes') THEN a.notes
        WHEN p_header->'notes' IS NULL OR jsonb_typeof(p_header->'notes') = 'null' THEN NULL
        WHEN NULLIF(p_header->>'notes', '') IS NULL THEN NULL
        ELSE p_header->>'notes'
      END,
      start_time = CASE
        WHEN p_header ? 'start_time' THEN NULLIF(p_header->>'start_time', '')::timestamp without time zone
        ELSE a.start_time
      END,
      end_time = CASE
        WHEN p_header ? 'end_time' THEN NULLIF(p_header->>'end_time', '')::timestamp without time zone
        ELSE a.end_time
      END,
      staff_id = CASE
        WHEN NOT (p_header ? 'staff_id') THEN a.staff_id
        WHEN p_header->'staff_id' IS NULL OR jsonb_typeof(p_header->'staff_id') = 'null' THEN NULL
        ELSE NULLIF(p_header->>'staff_id', '')::integer
      END
    WHERE a.id = p_appointment_id;

    GET DIAGNOSTICS v_updated = ROW_COUNT;
    IF v_updated <> 1 THEN
      RAISE EXCEPTION
        'patch_appointment_service_lines_atomic: header appuntamento % non aggiornato',
        p_appointment_id;
    END IF;
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.patch_appointment_service_lines_atomic(bigint, jsonb, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.patch_appointment_service_lines_atomic(bigint, jsonb, jsonb) FROM anon;
REVOKE ALL ON FUNCTION public.patch_appointment_service_lines_atomic(bigint, jsonb, jsonb) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.patch_appointment_service_lines_atomic(bigint, jsonb, jsonb) TO service_role;

COMMENT ON FUNCTION public.patch_appointment_service_lines_atomic(bigint, jsonb, jsonb) IS
  'Aggiorna appointment_services (+ optional header) con allow_staff_slot_overlap; EXECUTE solo service_role.';

CREATE OR REPLACE FUNCTION public.agenda_insert_appointment_service(p_row jsonb)
RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_id bigint;
BEGIN
  IF p_row IS NULL OR jsonb_typeof(p_row) <> 'object' THEN
    RAISE EXCEPTION 'agenda_insert_appointment_service: p_row non valido';
  END IF;

  PERFORM set_config('app.allow_staff_slot_overlap', 'on', true);

  INSERT INTO public.appointment_services (
    appointment_id,
    service_id,
    staff_id,
    start_time,
    duration_minutes,
    duration_active,
    duration_processing,
    need_processing,
    price,
    vat_rate
  ) VALUES (
    NULLIF(p_row->>'appointment_id', '')::bigint,
    NULLIF(p_row->>'service_id', '')::integer,
    CASE
      WHEN p_row->'staff_id' IS NULL OR jsonb_typeof(p_row->'staff_id') = 'null' THEN NULL
      ELSE NULLIF(p_row->>'staff_id', '')::integer
    END,
    NULLIF(p_row->>'start_time', '')::timestamp without time zone,
    NULLIF(p_row->>'duration_minutes', '')::integer,
    CASE
      WHEN p_row ? 'duration_active' AND jsonb_typeof(p_row->'duration_active') <> 'null'
        THEN NULLIF(p_row->>'duration_active', '')::integer
      ELSE NULL
    END,
    CASE
      WHEN p_row ? 'duration_processing' AND jsonb_typeof(p_row->'duration_processing') <> 'null'
        THEN NULLIF(p_row->>'duration_processing', '')::integer
      ELSE NULL
    END,
    CASE
      WHEN p_row ? 'need_processing' AND jsonb_typeof(p_row->'need_processing') <> 'null'
        THEN (p_row->>'need_processing')::boolean
      ELSE NULL
    END,
    CASE
      WHEN p_row ? 'price' AND jsonb_typeof(p_row->'price') <> 'null'
        THEN NULLIF(p_row->>'price', '')::numeric
      ELSE NULL
    END,
    CASE
      WHEN p_row ? 'vat_rate' AND jsonb_typeof(p_row->'vat_rate') <> 'null'
        THEN NULLIF(p_row->>'vat_rate', '')::numeric
      ELSE NULL
    END
  )
  RETURNING id INTO v_id;

  RETURN v_id;
END;
$$;

REVOKE ALL ON FUNCTION public.agenda_insert_appointment_service(jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.agenda_insert_appointment_service(jsonb) FROM anon;
REVOKE ALL ON FUNCTION public.agenda_insert_appointment_service(jsonb) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.agenda_insert_appointment_service(jsonb) TO service_role;

COMMENT ON FUNCTION public.agenda_insert_appointment_service(jsonb) IS
  'Insert appointment_services con allow_staff_slot_overlap (solo service_role / Agenda).';

CREATE OR REPLACE FUNCTION public.agenda_update_appointment_service(
  p_id bigint,
  p_patch jsonb
)
RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_updated int;
BEGIN
  IF p_id IS NULL OR p_id <= 0 THEN
    RAISE EXCEPTION 'agenda_update_appointment_service: id non valido';
  END IF;
  IF p_patch IS NULL OR jsonb_typeof(p_patch) <> 'object' THEN
    RAISE EXCEPTION 'agenda_update_appointment_service: p_patch non valido';
  END IF;

  PERFORM set_config('app.allow_staff_slot_overlap', 'on', true);

  UPDATE public.appointment_services AS s
  SET
    start_time = CASE
      WHEN p_patch ? 'start_time' THEN NULLIF(p_patch->>'start_time', '')::timestamp without time zone
      ELSE s.start_time
    END,
    duration_minutes = CASE
      WHEN p_patch ? 'duration_minutes' THEN NULLIF(p_patch->>'duration_minutes', '')::integer
      ELSE s.duration_minutes
    END,
    staff_id = CASE
      WHEN NOT (p_patch ? 'staff_id') THEN s.staff_id
      WHEN p_patch->'staff_id' IS NULL OR jsonb_typeof(p_patch->'staff_id') = 'null' THEN NULL
      ELSE NULLIF(p_patch->>'staff_id', '')::integer
    END
  WHERE s.id = p_id;

  GET DIAGNOSTICS v_updated = ROW_COUNT;
  IF v_updated <> 1 THEN
    RAISE EXCEPTION 'agenda_update_appointment_service: riga % non aggiornata', p_id;
  END IF;

  RETURN p_id;
END;
$$;

REVOKE ALL ON FUNCTION public.agenda_update_appointment_service(bigint, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.agenda_update_appointment_service(bigint, jsonb) FROM anon;
REVOKE ALL ON FUNCTION public.agenda_update_appointment_service(bigint, jsonb) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.agenda_update_appointment_service(bigint, jsonb) TO service_role;

COMMENT ON FUNCTION public.agenda_update_appointment_service(bigint, jsonb) IS
  'Update appointment_services con allow_staff_slot_overlap (solo service_role / Agenda).';

COMMIT;
