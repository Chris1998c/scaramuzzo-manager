-- Customer app booking fixes:
-- 1. create_appointment_with_services_atomic persists source in the same TX.
-- 2. cancel_appointment_with_audit can require scheduled status under the row lock
--    for the customer-app self-cancel flow, without changing reception behavior.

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
      vat_rate,
      is_customer_composition_companion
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
      coalesce(NULLIF(r->>'vat_rate', '')::numeric, 22),
      CASE
        WHEN r ? 'is_customer_composition_companion'
             AND r->'is_customer_composition_companion' IS NOT NULL
             AND jsonb_typeof(r->'is_customer_composition_companion') <> 'null'
          THEN (r->>'is_customer_composition_companion')::boolean
        ELSE false
      END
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
  'Inserisce appointments + appointment_services in una transazione con i permessi del chiamante; persiste anche source; EXECUTE solo service_role. Controlli sede/ruolo/disponibilità restano sul caller.';

CREATE OR REPLACE FUNCTION public.cancel_appointment_with_audit(
  p_appointment_id bigint,
  p_actor_id uuid,
  p_reason text DEFAULT 'staff_cancel',
  p_require_scheduled boolean DEFAULT false
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_appt public.appointments%ROWTYPE;
  v_actor uuid;
  v_status text;
BEGIN
  IF p_appointment_id IS NULL OR p_appointment_id <= 0 THEN
    RAISE EXCEPTION 'appointment_id non valido';
  END IF;

  SELECT * INTO v_appt
  FROM public.appointments
  WHERE id = p_appointment_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'not_found');
  END IF;

  IF v_appt.sale_id IS NOT NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'sale_locked');
  END IF;

  v_status := lower(coalesce(v_appt.status, ''));
  IF p_require_scheduled AND v_status <> 'scheduled' THEN
    RETURN jsonb_build_object(
      'ok', false,
      'error', 'scheduled_required',
      'status', v_appt.status
    );
  END IF;

  IF v_status IN ('done', 'cancelled', 'no_show', 'noshow') THEN
    RETURN jsonb_build_object(
      'ok', false,
      'error', 'terminal_status',
      'status', v_appt.status
    );
  END IF;

  UPDATE public.appointments
  SET status = 'cancelled'
  WHERE id = p_appointment_id;

  SELECT u.id INTO v_actor
  FROM public.users u
  WHERE u.id = p_actor_id;

  INSERT INTO public.system_log (
    user_id,
    salon_id,
    action,
    table_name,
    reference_id,
    payload,
    created_at
  ) VALUES (
    v_actor,
    v_appt.salon_id,
    'appointment_cancel',
    'appointments',
    p_appointment_id::text,
    jsonb_build_object(
      'reason', coalesce(nullif(btrim(p_reason), ''), 'staff_cancel'),
      'source', v_appt.source,
      'previous_status', v_appt.status,
      'actor_id', p_actor_id
    ),
    timezone('UTC', now())::timestamp
  );

  RETURN jsonb_build_object(
    'ok', true,
    'appointment_id', p_appointment_id,
    'status', 'cancelled'
  );
END;
$$;

COMMENT ON FUNCTION public.cancel_appointment_with_audit(bigint, uuid, text, boolean) IS
  'Soft-cancel appointment + system_log in one transaction; optional scheduled-only guard under the same row lock for customer app.';

REVOKE ALL ON FUNCTION public.cancel_appointment_with_audit(bigint, uuid, text, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.cancel_appointment_with_audit(bigint, uuid, text, boolean) TO service_role;
