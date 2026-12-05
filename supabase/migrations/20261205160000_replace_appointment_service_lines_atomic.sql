-- Replace atomico delle righe servizio Agenda sullo stesso appointment_id.
-- Preserva id delle righe mantenute (UPDATE in-place); DELETE solo le orfane; INSERT le nuove.
-- GUC app.allow_staff_slot_overlap attivo per la TX.

BEGIN;

CREATE OR REPLACE FUNCTION public.replace_appointment_service_lines_atomic(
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
  v_updated int;
  v_n int := 0;
  v_line_id bigint;
  v_kept bigint[] := ARRAY[]::bigint[];
  v_new_id bigint;
BEGIN
  PERFORM set_config('app.allow_staff_slot_overlap', 'on', true);

  IF p_appointment_id IS NULL OR p_appointment_id <= 0 THEN
    RAISE EXCEPTION 'replace_appointment_service_lines_atomic: appointment_id non valido';
  END IF;

  IF p_lines IS NULL OR jsonb_typeof(p_lines) <> 'array' OR jsonb_array_length(p_lines) = 0 THEN
    RAISE EXCEPTION 'replace_appointment_service_lines_atomic: p_lines deve essere un array non vuoto';
  END IF;

  PERFORM 1
  FROM public.appointments a
  WHERE a.id = p_appointment_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'replace_appointment_service_lines_atomic: appuntamento % non trovato',
      p_appointment_id;
  END IF;

  FOR r IN SELECT value FROM jsonb_array_elements(p_lines)
  LOOP
    IF jsonb_typeof(r) <> 'object' THEN
      RAISE EXCEPTION 'replace_appointment_service_lines_atomic: elemento p_lines non oggetto';
    END IF;

    IF NULLIF(r->>'service_id', '') IS NULL
       OR NULLIF(r->>'start_time', '') IS NULL
       OR NULLIF(r->>'duration_minutes', '') IS NULL THEN
      RAISE EXCEPTION 'replace_appointment_service_lines_atomic: service_id/start_time/duration obbligatori';
    END IF;

    v_line_id := NULLIF(r->>'id', '')::bigint;

    IF v_line_id IS NOT NULL AND v_line_id > 0 THEN
      UPDATE public.appointment_services AS s
      SET
        service_id = NULLIF(r->>'service_id', '')::integer,
        staff_id = CASE
          WHEN r->'staff_id' IS NULL OR jsonb_typeof(r->'staff_id') = 'null' THEN NULL
          ELSE NULLIF(r->>'staff_id', '')::integer
        END,
        start_time = NULLIF(r->>'start_time', '')::timestamp without time zone,
        duration_minutes = NULLIF(r->>'duration_minutes', '')::integer,
        duration_active = CASE
          WHEN r ? 'duration_active' AND jsonb_typeof(r->'duration_active') <> 'null'
            THEN NULLIF(r->>'duration_active', '')::integer
          ELSE NULL
        END,
        duration_processing = CASE
          WHEN r ? 'duration_processing' AND jsonb_typeof(r->'duration_processing') <> 'null'
            THEN NULLIF(r->>'duration_processing', '')::integer
          ELSE NULL
        END,
        need_processing = CASE
          WHEN r ? 'need_processing' AND jsonb_typeof(r->'need_processing') <> 'null'
            THEN (r->>'need_processing')::boolean
          ELSE NULL
        END,
        price = CASE
          WHEN r ? 'price' AND jsonb_typeof(r->'price') <> 'null'
            THEN NULLIF(r->>'price', '')::numeric
          ELSE NULL
        END,
        vat_rate = CASE
          WHEN r ? 'vat_rate' AND jsonb_typeof(r->'vat_rate') <> 'null'
            THEN NULLIF(r->>'vat_rate', '')::numeric
          ELSE NULL
        END
      WHERE s.id = v_line_id
        AND s.appointment_id = p_appointment_id;

      GET DIAGNOSTICS v_updated = ROW_COUNT;
      IF v_updated = 1 THEN
        v_kept := array_append(v_kept, v_line_id);
        v_n := v_n + 1;
        CONTINUE;
      END IF;
      -- id non appartenente a questo appuntamento → INSERT come nuova riga
    END IF;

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
      p_appointment_id,
      NULLIF(r->>'service_id', '')::integer,
      CASE
        WHEN r->'staff_id' IS NULL OR jsonb_typeof(r->'staff_id') = 'null' THEN NULL
        ELSE NULLIF(r->>'staff_id', '')::integer
      END,
      NULLIF(r->>'start_time', '')::timestamp without time zone,
      NULLIF(r->>'duration_minutes', '')::integer,
      CASE
        WHEN r ? 'duration_active' AND jsonb_typeof(r->'duration_active') <> 'null'
          THEN NULLIF(r->>'duration_active', '')::integer
        ELSE NULL
      END,
      CASE
        WHEN r ? 'duration_processing' AND jsonb_typeof(r->'duration_processing') <> 'null'
          THEN NULLIF(r->>'duration_processing', '')::integer
        ELSE NULL
      END,
      CASE
        WHEN r ? 'need_processing' AND jsonb_typeof(r->'need_processing') <> 'null'
          THEN (r->>'need_processing')::boolean
        ELSE NULL
      END,
      CASE
        WHEN r ? 'price' AND jsonb_typeof(r->'price') <> 'null'
          THEN NULLIF(r->>'price', '')::numeric
        ELSE NULL
      END,
      CASE
        WHEN r ? 'vat_rate' AND jsonb_typeof(r->'vat_rate') <> 'null'
          THEN NULLIF(r->>'vat_rate', '')::numeric
        ELSE NULL
      END
    )
    RETURNING id INTO v_new_id;

    v_kept := array_append(v_kept, v_new_id);
    v_n := v_n + 1;
  END LOOP;

  IF v_n = 0 THEN
    RAISE EXCEPTION 'replace_appointment_service_lines_atomic: nessuna riga inserita';
  END IF;

  DELETE FROM public.appointment_services
  WHERE appointment_id = p_appointment_id
    AND NOT (id = ANY (v_kept));

  IF p_header IS NOT NULL THEN
    IF jsonb_typeof(p_header) <> 'object' THEN
      RAISE EXCEPTION 'replace_appointment_service_lines_atomic: p_header deve essere un oggetto';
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
        'replace_appointment_service_lines_atomic: header appuntamento % non aggiornato',
        p_appointment_id;
    END IF;
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.replace_appointment_service_lines_atomic(bigint, jsonb, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.replace_appointment_service_lines_atomic(bigint, jsonb, jsonb) FROM anon;
REVOKE ALL ON FUNCTION public.replace_appointment_service_lines_atomic(bigint, jsonb, jsonb) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.replace_appointment_service_lines_atomic(bigint, jsonb, jsonb) TO service_role;

COMMENT ON FUNCTION public.replace_appointment_service_lines_atomic(bigint, jsonb, jsonb) IS
  'Sostituisce appointment_services preservando id delle righe riusate (Agenda); EXECUTE solo service_role.';

COMMIT;
