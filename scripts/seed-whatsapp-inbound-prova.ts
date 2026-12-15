/**
 * Inserisce una risposta WhatsApp di prova ("Non vengo") senza toccare reminder/appuntamenti.
 * Uso: npx tsx scripts/seed-whatsapp-inbound-prova.ts --salonId=1 [--appointmentId=123] [--from=39333...]
 *
 * Richiede SUPABASE_SERVICE_ROLE_KEY + NEXT_PUBLIC_SUPABASE_URL (o equivalenti progetto).
 */
import { createClient } from "@supabase/supabase-js";

function arg(name: string): string | null {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : null;
}

async function main() {
  const url =
    process.env.NEXT_PUBLIC_SUPABASE_URL?.trim() ||
    process.env.SUPABASE_URL?.trim();
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (!url || !key) {
    console.error("Missing SUPABASE URL / SERVICE_ROLE_KEY");
    process.exit(1);
  }

  const salonId = Number(arg("salonId") ?? "1");
  const appointmentIdRaw = arg("appointmentId");
  const appointmentId = appointmentIdRaw ? Number(appointmentIdRaw) : null;
  const fromPhone = arg("from") ?? "393399990001";
  const wamid = `wamid.prova.${Date.now()}`;

  const supabase = createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  const status =
    appointmentId != null && Number.isFinite(appointmentId)
      ? "matched"
      : "salon_known";

  const { data, error } = await supabase
    .from("whatsapp_inbound_replies")
    .insert({
      provider_message_id: wamid,
      phone_number_id: "prova",
      from_phone: fromPhone,
      body_text: "Non vengo",
      provider_timestamp: new Date().toISOString(),
      association_status: status,
      salon_id: salonId,
      appointment_id: status === "matched" ? appointmentId : null,
      customer_id: null,
      reminder_id: null,
    })
    .select("id, association_status, salon_id, appointment_id, body_text")
    .single();

  if (error) {
    console.error(error);
    process.exit(1);
  }

  console.log("ok", data);
  console.log(
    "Verifica in Agenda (Reception sede",
    salonId,
    "): avviso + lista. Appuntamento invariato. Ripeti lo stesso wamid → duplicate.",
  );
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
