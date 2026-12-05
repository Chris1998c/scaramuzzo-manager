-- Bozza Cassa cloud: una per (salon_id, appointment_id). DML solo service_role via API.

BEGIN;

CREATE TABLE IF NOT EXISTS public.cassa_checkout_drafts (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  salon_id bigint NOT NULL REFERENCES public.salons (id) ON DELETE CASCADE,
  appointment_id bigint NOT NULL REFERENCES public.appointments (id) ON DELETE CASCADE,
  updated_by uuid NULL,
  payload jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT cassa_checkout_drafts_salon_appointment_unique
    UNIQUE (salon_id, appointment_id),
  CONSTRAINT cassa_checkout_drafts_payload_object_check
    CHECK (jsonb_typeof(payload) = 'object')
);

CREATE INDEX IF NOT EXISTS cassa_checkout_drafts_appointment_id_idx
  ON public.cassa_checkout_drafts (appointment_id);

COMMENT ON TABLE public.cassa_checkout_drafts IS
  'Bozza checkout Cassa per salone+appuntamento (condivisa operatori sede). DML via API/service_role.';

DROP TRIGGER IF EXISTS trg_cassa_checkout_drafts_updated_at ON public.cassa_checkout_drafts;
CREATE TRIGGER trg_cassa_checkout_drafts_updated_at
  BEFORE UPDATE ON public.cassa_checkout_drafts
  FOR EACH ROW
  EXECUTE FUNCTION public.set_updated_at();

REVOKE ALL ON public.cassa_checkout_drafts FROM PUBLIC;
REVOKE ALL ON public.cassa_checkout_drafts FROM anon;
REVOKE ALL ON public.cassa_checkout_drafts FROM authenticated;

ALTER TABLE public.cassa_checkout_drafts ENABLE ROW LEVEL SECURITY;

-- Nessuna policy client: accesso solo service_role (API Next).
GRANT SELECT, INSERT, UPDATE, DELETE ON public.cassa_checkout_drafts TO service_role;
GRANT USAGE, SELECT ON SEQUENCE public.cassa_checkout_drafts_id_seq TO service_role;

COMMIT;
