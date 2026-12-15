-- Inbound WhatsApp (risposte al numero promemoria). Nessun invio automatico / nessun side-effect su reminder o appuntamenti.
BEGIN;

CREATE TABLE IF NOT EXISTS public.whatsapp_inbound_replies (
  id bigserial PRIMARY KEY,
  provider_message_id text NOT NULL,
  phone_number_id text NOT NULL DEFAULT '',
  from_phone text NOT NULL,
  body_text text NOT NULL DEFAULT '',
  provider_timestamp timestamptz NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  -- matched: sede + appuntamento certi; salon_known: sede certa, appuntamento no; needs_salon: sede ambigua (solo Coordinator)
  association_status text NOT NULL,
  salon_id integer NULL REFERENCES public.salons (id) ON DELETE SET NULL,
  appointment_id integer NULL REFERENCES public.appointments (id) ON DELETE SET NULL,
  customer_id uuid NULL REFERENCES public.customers (id) ON DELETE SET NULL,
  reminder_id bigint NULL REFERENCES public.appointment_whatsapp_reminders (id) ON DELETE SET NULL,
  -- Lista non letti indipendente dall'avviso in-app
  read_at timestamptz NULL,
  alert_dismissed_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT whatsapp_inbound_replies_provider_message_id_key UNIQUE (provider_message_id),
  CONSTRAINT whatsapp_inbound_replies_association_status_check
    CHECK (association_status IN ('matched', 'salon_known', 'needs_salon')),
  CONSTRAINT whatsapp_inbound_replies_matched_requires_ids CHECK (
    association_status <> 'matched'
    OR (salon_id IS NOT NULL AND appointment_id IS NOT NULL)
  ),
  CONSTRAINT whatsapp_inbound_replies_salon_known_requires_salon CHECK (
    association_status <> 'salon_known'
    OR (salon_id IS NOT NULL AND appointment_id IS NULL)
  ),
  CONSTRAINT whatsapp_inbound_replies_needs_salon_nulls CHECK (
    association_status <> 'needs_salon'
    OR (salon_id IS NULL AND appointment_id IS NULL)
  )
);

COMMENT ON TABLE public.whatsapp_inbound_replies IS
  'Risposte WhatsApp inbound sul numero promemoria; dedupe su provider_message_id; nessun auto-reply.';

CREATE INDEX IF NOT EXISTS whatsapp_inbound_replies_salon_received_idx
  ON public.whatsapp_inbound_replies (salon_id, received_at DESC)
  WHERE salon_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS whatsapp_inbound_replies_needs_salon_idx
  ON public.whatsapp_inbound_replies (received_at DESC)
  WHERE association_status = 'needs_salon';

CREATE INDEX IF NOT EXISTS whatsapp_inbound_replies_unread_idx
  ON public.whatsapp_inbound_replies (received_at DESC)
  WHERE read_at IS NULL;

ALTER TABLE public.whatsapp_inbound_replies ENABLE ROW LEVEL SECURITY;

-- Solo service_role (webhook + API Manager con admin). Nessuna policy authenticated.
GRANT SELECT, INSERT, UPDATE ON public.whatsapp_inbound_replies TO service_role;
GRANT USAGE, SELECT ON SEQUENCE public.whatsapp_inbound_replies_id_seq TO service_role;

COMMIT;
