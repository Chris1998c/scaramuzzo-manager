-- Atomic create: appointments header + appointment_services lines in one transaction.
-- Mirrors patch_appointment_service_lines_atomic (service_role only).
-- Callers must already enforce role/salon/availability; this RPC only persists.

CREATE OR REPLACE FUNCTION public.create_appointment_with_services_atomic(
  p_header jsonb,
  p_lines jsonb
) RETURNS bigint
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  r jsonb;
  v_id bigint;
  v_salon_id integer;
  v_customer_id uuid;
  v_staff_id integer;
  v_start timestamp without time zone;
  v_end timestamp without time zone;
  v_status text;
  v_source text;
  v_notes text;
  v_line_count int := 0;
  v_min_start timestamp without time zone;
  v_max_end timestamp without time zone;
  v_first_staff integer;
BEGIN
  IF p_header IS NULL OR jsonb_typeof(p_header) <> 'object' THEN
    RAISE EXCEPTION 'create_appointment_with_services_atomic: p_header deve essere un oggetto';
  END IF;

  IF p_lines IS NULL OR jsonb_typeof(p_lines) <> 'array' OR jsonb_array_length(p_lines) = 0 THEN
    RAISE EXCEPTION 'create_appointment_with_services_atomic: p_lines deve essere un array non vuoto';
  END IF;

  v_salon_id := NULLIF(p_header->>'salon_id', '')::integer;
  IF v_salon_id IS NULL OR v_salon_id <= 0 THEN
    RAISE EXCEPTION 'create_appointment_with_services_atomic: salon_id non valido';
  END IF;

  v_customer_id := NULLIF(p_header->>'customer_id', '')::uuid;
  IF v_customer_id IS NULL THEN
    RAISE EXCEPTION 'create_appointment_with_services_atomic: customer_id non valido';
  END IF;

  v_start := NULLIF(p_header->>'start_time', '')::timestamp without time zone;
  IF v_start IS NULL THEN
    RAISE EXCEPTION 'create_appointment_with_services_atomic: start_time non valido';
  END IF;

  IF p_header ? 'staff_id' AND p_header->'staff_id' IS NOT NULL
     AND jsonb_typeof(p_header->'staff_id') <> 'null' THEN
    v_staff_id := NULLIF(p_header->>'staff_id', '')::integer;
  ELSE
    v_staff_id := NULL;
  END IF;

  v_status := coalesce(NULLIF(p_header->>'status', ''), 'scheduled');
  v_source := coalesce(NULLIF(p_header->>'source', ''), 'booking');
  IF p_header ? 'notes'
     AND p_header->'notes' IS NOT NULL
     AND jsonb_typeof(p_header->'notes') <> 'null'
     AND NULLIF(p_header->>'notes', '') IS NOT NULL THEN
    v_notes := p_header->>'notes';
  ELSE
    v_notes := NULL;
  END IF;

  -- Placeholder end_time; synced from lines below in the same transaction.
  v_end := coalesce(
    NULLIF(p_header->>'end_time', '')::timestamp without time zone,
    v_start
  );

  INSERT INTO public.appointments (
    salon_id,
    customer_id,
    staff_id,
    start_time,
    end_time,
    status,
    source,
    notes
  ) VALUES (
    v_salon_id,
    v_customer_id,
    v_staff_id,
    v_start,
    v_end,
    v_status,
    v_source,
    v_notes
  )
  RETURNING id INTO v_id;

  FOR r IN SELECT value FROM jsonb_array_elements(p_lines)
  LOOP
    IF jsonb_typeof(r) <> 'object' THEN
      RAISE EXCEPTION 'create_appointment_with_services_atomic: elemento p_lines non oggetto';
    END IF;

    IF NULLIF(r->>'service_id', '')::bigint IS NULL
       OR NULLIF(r->>'service_id', '')::bigint <= 0 THEN
      RAISE EXCEPTION 'create_appointment_with_services_atomic: service_id non valido';
    END IF;

    IF NULLIF(r->>'start_time', '') IS NULL THEN
      RAISE EXCEPTION 'create_appointment_with_services_atomic: start_time riga non valido';
    END IF;

    IF NULLIF(r->>'duration_minutes', '')::integer IS NULL
       OR NULLIF(r->>'duration_minutes', '')::integer <= 0 THEN
      RAISE EXCEPTION 'create_appointment_with_services_atomic: duration_minutes non valido';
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
      v_id,
      NULLIF(r->>'service_id', '')::bigint,
      CASE
        WHEN r->'staff_id' IS NULL OR jsonb_typeof(r->'staff_id') = 'null' THEN NULL
        ELSE NULLIF(r->>'staff_id', '')::bigint
      END,
      NULLIF(r->>'start_time', '')::timestamp without time zone,
      NULLIF(r->>'duration_minutes', '')::integer,
      CASE
        WHEN r ? 'duration_active' AND r->'duration_active' IS NOT NULL
             AND jsonb_typeof(r->'duration_active') <> 'null'
          THEN NULLIF(r->>'duration_active', '')::integer
        ELSE NULL
      END,
      CASE
        WHEN r ? 'duration_processing' AND r->'duration_processing' IS NOT NULL
             AND jsonb_typeof(r->'duration_processing') <> 'null'
          THEN NULLIF(r->>'duration_processing', '')::integer
        ELSE NULL
      END,
      CASE
        WHEN r ? 'need_processing' AND r->'need_processing' IS NOT NULL
             AND jsonb_typeof(r->'need_processing') <> 'null'
          THEN (r->>'need_processing')::boolean
        ELSE NULL
      END,
      coalesce(NULLIF(r->>'price', '')::numeric, 0),
      coalesce(NULLIF(r->>'vat_rate', '')::numeric, 22)
    );

    v_line_count := v_line_count + 1;
  END LOOP;

  IF v_line_count = 0 THEN
    RAISE EXCEPTION 'create_appointment_with_services_atomic: nessuna riga servizio inserita';
  END IF;

  SELECT
    min(s.start_time),
    max(s.start_time + (s.duration_minutes || ' minutes')::interval),
    (
      SELECT s2.staff_id
      FROM public.appointment_services s2
      WHERE s2.appointment_id = v_id
      ORDER BY s2.start_time ASC, s2.id ASC
      LIMIT 1
    )
  INTO v_min_start, v_max_end, v_first_staff
  FROM public.appointment_services s
  WHERE s.appointment_id = v_id;

  UPDATE public.appointments
  SET
    start_time = v_min_start,
    end_time = v_max_end,
    staff_id = v_first_staff
  WHERE id = v_id;

  RETURN v_id;
END;
$$;

REVOKE ALL ON FUNCTION public.create_appointment_with_services_atomic(jsonb, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.create_appointment_with_services_atomic(jsonb, jsonb) FROM anon;
REVOKE ALL ON FUNCTION public.create_appointment_with_services_atomic(jsonb, jsonb) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.create_appointment_with_services_atomic(jsonb, jsonb) TO service_role;

COMMENT ON FUNCTION public.create_appointment_with_services_atomic(jsonb, jsonb) IS
  'Inserisce appointments + appointment_services in una transazione con i permessi del chiamante; EXECUTE solo service_role. Controlli sede/ruolo/disponibilità restano sul caller.';
