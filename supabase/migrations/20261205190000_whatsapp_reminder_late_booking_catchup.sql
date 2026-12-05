-- Catch-up: appuntamenti futuri già fuori dalla finestra 23–25h (prenotati tardi)
-- restano eleggibili al cron finché non hanno un log reminder e non sono iniziati.
-- L'invio immediato resta su create (Reception / App Clienti); questa RPC è rete di sicurezza.

BEGIN;

CREATE OR REPLACE FUNCTION public.appointments_for_whatsapp_reminder_v1()
RETURNS TABLE (
  appointment_id integer,
  salon_id integer,
  customer_id uuid,
  customer_phone text,
  customer_first_name text,
  appointment_starts_at timestamptz,
  salon_name text,
  wa_phone_number_id text,
  wa_is_enabled boolean,
  wa_display_name text,
  appointment_reminder_template_name text,
  appointment_reminder_template_lang text
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT
    a.id,
    a.salon_id,
    a.customer_id,
    c.phone,
    c.first_name,
    (a.start_time AT TIME ZONE 'Europe/Rome'),
    s.name,
    COALESCE(ws.phone_number_id, ''),
    COALESCE(ws.is_enabled, false),
    COALESCE(ws.display_name, ''),
    ws.appointment_reminder_template_name,
    ws.appointment_reminder_template_lang
  FROM public.appointments a
  INNER JOIN public.customers c ON c.id = a.customer_id
  INNER JOIN public.salons s ON s.id = a.salon_id
  INNER JOIN public.salon_whatsapp_settings ws ON ws.salon_id = a.salon_id
  WHERE a.status = 'scheduled'
    AND ws.is_enabled = true
    AND btrim(ws.phone_number_id) <> ''
    AND COALESCE(ws.appointment_reminder_enabled, true) = true
    AND c.phone IS NOT NULL
    AND btrim(c.phone) <> ''
    AND (a.start_time AT TIME ZONE 'Europe/Rome') > now()
    AND (
      -- Finestra classica ~24h prima
      (
        (a.start_time AT TIME ZONE 'Europe/Rome') >= now() + interval '23 hours'
        AND (a.start_time AT TIME ZONE 'Europe/Rome') <= now() + interval '25 hours'
      )
      OR
      -- Prenotazione dopo la chiusura della finestra: ancora futuro, <23h
      (
        (a.start_time AT TIME ZONE 'Europe/Rome') < now() + interval '23 hours'
      )
    )
    AND NOT EXISTS (
      SELECT 1
      FROM public.appointment_whatsapp_reminders r
      WHERE r.appointment_id = a.id
    );
$$;

COMMENT ON FUNCTION public.appointments_for_whatsapp_reminder_v1 IS
  'Reminder WhatsApp: finestra 23–25h oppure catch-up futuri <23h senza log; salone WA on; status scheduled.';

REVOKE ALL ON FUNCTION public.appointments_for_whatsapp_reminder_v1() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.appointments_for_whatsapp_reminder_v1() TO service_role;

COMMIT;
