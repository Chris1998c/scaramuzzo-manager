-- Minimal schema for isolated create_appointment_with_services_atomic tests.
CREATE EXTENSION IF NOT EXISTS pgcrypto;

DO $$ BEGIN CREATE ROLE anon NOLOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE ROLE authenticated NOLOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE ROLE service_role NOLOGIN BYPASSRLS; EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE TABLE public.appointments (
  id bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
  salon_id integer NOT NULL,
  customer_id uuid NOT NULL,
  staff_id integer,
  start_time timestamp without time zone NOT NULL,
  end_time timestamp without time zone,
  status text DEFAULT 'scheduled',
  source text NOT NULL DEFAULT 'booking' CHECK (source IN ('booking', 'walk_in', 'customer_app')),
  notes text
);

CREATE TABLE public.appointment_services (
  id bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
  appointment_id bigint NOT NULL REFERENCES public.appointments(id) ON DELETE CASCADE,
  service_id bigint NOT NULL,
  staff_id bigint,
  start_time timestamp without time zone NOT NULL,
  duration_minutes integer NOT NULL CHECK (duration_minutes > 0),
  price numeric NOT NULL DEFAULT 0,
  vat_rate numeric NOT NULL DEFAULT 22,
  duration_active integer NULL,
  duration_processing integer NULL,
  need_processing boolean NULL
);

CREATE INDEX appointment_services_appointment_id_idx
  ON public.appointment_services (appointment_id);

-- Simplified overlap guard (same operator message as production trigger).
CREATE OR REPLACE FUNCTION public.enforce_appointment_service_staff_slot()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  v_salon_id integer;
  v_conflict boolean;
BEGIN
  IF NEW.staff_id IS NULL OR NEW.start_time IS NULL OR NEW.duration_minutes IS NULL THEN
    RETURN NEW;
  END IF;

  SELECT a.salon_id INTO v_salon_id
  FROM public.appointments a
  WHERE a.id = NEW.appointment_id;

  SELECT EXISTS (
    SELECT 1
    FROM public.appointment_services aps
    JOIN public.appointments a ON a.id = aps.appointment_id
    WHERE aps.staff_id = NEW.staff_id
      AND a.salon_id = v_salon_id
      AND aps.id IS DISTINCT FROM NEW.id
      AND lower(trim(coalesce(a.status, ''))) NOT IN ('cancelled', 'no_show', 'noshow', 'done')
      AND aps.start_time < (NEW.start_time + (NEW.duration_minutes || ' minutes')::interval)
      AND NEW.start_time < (aps.start_time + (aps.duration_minutes || ' minutes')::interval)
  ) INTO v_conflict;

  IF v_conflict THEN
    RAISE EXCEPTION 'Collaboratore già impegnato in questa fascia oraria';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_enforce_appointment_service_staff_slot
  BEFORE INSERT OR UPDATE OF staff_id, start_time, duration_minutes
  ON public.appointment_services
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_appointment_service_staff_slot();

GRANT SELECT, INSERT, UPDATE, DELETE ON public.appointments TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.appointment_services TO service_role;
GRANT USAGE, SELECT ON SEQUENCE public.appointments_id_seq TO service_role;
GRANT USAGE, SELECT ON SEQUENCE public.appointment_services_id_seq TO service_role;
