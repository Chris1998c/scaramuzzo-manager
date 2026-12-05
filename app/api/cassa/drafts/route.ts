import { NextResponse } from "next/server";
import { createServerSupabase } from "@/lib/supabaseServer";
import { supabaseAdmin } from "@/lib/supabaseAdmin";
import { getUserAccess } from "@/lib/getUserAccess";
import { assertCassaSalonAccess } from "@/lib/cassa/assertCassaSalonAccess";
import { normalizeCassaDraftCloudPayload } from "@/lib/cassa/cassaCheckoutDraft";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function toInt(v: unknown): number | null {
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : null;
}

function errMsg(e: unknown): string {
  if (!e) return "unknown";
  if (typeof e === "string") return e;
  if (typeof e === "object" && "message" in e) {
    return String((e as { message?: unknown }).message);
  }
  try {
    return JSON.stringify(e);
  } catch {
    return "unknown";
  }
}

async function requireAuth() {
  const supabase = await createServerSupabase();
  const { data: authData, error: authErr } = await supabase.auth.getUser();
  if (authErr || !authData?.user) {
    return { error: NextResponse.json({ error: "Non autenticato" }, { status: 401 }) };
  }
  return { userId: authData.user.id, access: await getUserAccess() };
}

async function loadAppointmentSalon(appointmentId: number) {
  const { data, error } = await supabaseAdmin
    .from("appointments")
    .select("id, salon_id, sale_id")
    .eq("id", appointmentId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  return data as { id: number; salon_id: number; sale_id: number | null } | null;
}

function mapDraftRow(row: Record<string, unknown> | null | undefined) {
  if (!row) return null;
  const payload = normalizeCassaDraftCloudPayload(row.payload);
  if (!payload) return null;
  return {
    salon_id: Number(row.salon_id),
    appointment_id: Number(row.appointment_id),
    updated_at: String(row.updated_at),
    updated_by: row.updated_by == null ? null : String(row.updated_by),
    payload,
  };
}

export async function GET(req: Request) {
  try {
    const auth = await requireAuth();
    if ("error" in auth) return auth.error;

    const url = new URL(req.url);
    const appointmentId = toInt(url.searchParams.get("appointment_id"));
    const salonIdParam = toInt(url.searchParams.get("salon_id"));
    if (!appointmentId || appointmentId <= 0) {
      return NextResponse.json({ error: "appointment_id non valido" }, { status: 400 });
    }

    const appt = await loadAppointmentSalon(appointmentId);
    if (!appt) {
      return NextResponse.json({ error: "Appuntamento non trovato" }, { status: 404 });
    }
    const apptSalonId = toInt(appt.salon_id);
    if (!apptSalonId) {
      return NextResponse.json({ error: "salon_id appuntamento non valido" }, { status: 500 });
    }

    const gate = assertCassaSalonAccess(auth.access, salonIdParam ?? apptSalonId);
    if (!gate.ok) {
      return NextResponse.json({ error: gate.error }, { status: gate.status });
    }
    if (gate.salonId !== apptSalonId) {
      return NextResponse.json({ error: "salon_id non consentito" }, { status: 403 });
    }

    const { data, error } = await supabaseAdmin
      .from("cassa_checkout_drafts")
      .select("salon_id, appointment_id, updated_at, updated_by, payload")
      .eq("salon_id", gate.salonId)
      .eq("appointment_id", appointmentId)
      .maybeSingle();
    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500 });
    }
    if (!data) {
      return NextResponse.json({ draft: null });
    }
    const draft = mapDraftRow(data as Record<string, unknown>);
    if (!draft) {
      return NextResponse.json({ error: "Bozza corrotta" }, { status: 500 });
    }
    return NextResponse.json({ draft });
  } catch (e) {
    console.error("GET /api/cassa/drafts", e);
    return NextResponse.json({ error: errMsg(e) }, { status: 500 });
  }
}

export async function PUT(req: Request) {
  try {
    const auth = await requireAuth();
    if ("error" in auth) return auth.error;

    const body = (await req.json().catch(() => ({}))) as {
      appointment_id?: unknown;
      salon_id?: unknown;
      payload?: unknown;
      base_updated_at?: unknown;
    };
    const appointmentId = toInt(body.appointment_id);
    const salonIdParam = toInt(body.salon_id);
    if (!appointmentId || appointmentId <= 0) {
      return NextResponse.json({ error: "appointment_id non valido" }, { status: 400 });
    }
    const payload = normalizeCassaDraftCloudPayload(body.payload);
    if (!payload) {
      return NextResponse.json({ error: "payload bozza non valido" }, { status: 400 });
    }

    const appt = await loadAppointmentSalon(appointmentId);
    if (!appt) {
      return NextResponse.json({ error: "Appuntamento non trovato" }, { status: 404 });
    }
    const apptSalonId = toInt(appt.salon_id);
    if (!apptSalonId) {
      return NextResponse.json({ error: "salon_id appuntamento non valido" }, { status: 500 });
    }

    const gate = assertCassaSalonAccess(auth.access, salonIdParam ?? apptSalonId);
    if (!gate.ok) {
      return NextResponse.json({ error: gate.error }, { status: gate.status });
    }
    if (gate.salonId !== apptSalonId) {
      return NextResponse.json({ error: "salon_id non consentito" }, { status: 403 });
    }

    const saleId = toInt(appt.sale_id);
    if (saleId && saleId > 0) {
      return NextResponse.json(
        { error: "Appuntamento già venduto: bozza non modificabile" },
        { status: 409 },
      );
    }

    const baseUpdatedAt =
      body.base_updated_at == null || String(body.base_updated_at).trim() === ""
        ? null
        : String(body.base_updated_at);

    const { data: existing, error: exErr } = await supabaseAdmin
      .from("cassa_checkout_drafts")
      .select("salon_id, appointment_id, updated_at, updated_by, payload")
      .eq("salon_id", gate.salonId)
      .eq("appointment_id", appointmentId)
      .maybeSingle();
    if (exErr) {
      return NextResponse.json({ error: exErr.message }, { status: 500 });
    }

    if (existing) {
      const serverUpdatedAt = String(
        (existing as { updated_at?: unknown }).updated_at ?? "",
      );
      // Confronto esatto sull'updated_at visto dal client (anti-overwrite silenzioso).
      const stale = !baseUpdatedAt || baseUpdatedAt !== serverUpdatedAt;
      if (stale) {
        const draft = mapDraftRow(existing as Record<string, unknown>);
        if (!draft) {
          return NextResponse.json({ error: "Bozza corrotta" }, { status: 500 });
        }
        return NextResponse.json(
          {
            ok: false,
            conflict: true,
            error: "Bozza aggiornata da un'altra postazione",
            draft,
          },
          { status: 409 },
        );
      }

      const { data: updated, error: upErr } = await supabaseAdmin
        .from("cassa_checkout_drafts")
        .update({
          payload,
          updated_by: auth.userId,
        })
        .eq("salon_id", gate.salonId)
        .eq("appointment_id", appointmentId)
        .eq("updated_at", serverUpdatedAt)
        .select("salon_id, appointment_id, updated_at, updated_by, payload")
        .maybeSingle();
      if (upErr) {
        return NextResponse.json({ error: upErr.message }, { status: 500 });
      }
      if (!updated) {
        // Race: qualcuno ha scritto tra SELECT e UPDATE
        const { data: again } = await supabaseAdmin
          .from("cassa_checkout_drafts")
          .select("salon_id, appointment_id, updated_at, updated_by, payload")
          .eq("salon_id", gate.salonId)
          .eq("appointment_id", appointmentId)
          .maybeSingle();
        const draft = again
          ? mapDraftRow(again as Record<string, unknown>)
          : null;
        if (!draft) {
          return NextResponse.json({ error: "Conflitto bozza" }, { status: 409 });
        }
        return NextResponse.json(
          {
            ok: false,
            conflict: true,
            error: "Bozza aggiornata da un'altra postazione",
            draft,
          },
          { status: 409 },
        );
      }
      const draft = mapDraftRow(updated as Record<string, unknown>);
      if (!draft) {
        return NextResponse.json({ error: "Bozza corrotta" }, { status: 500 });
      }
      return NextResponse.json({ ok: true, draft });
    }

    // Create: se un altro client ha già creato → 409
    if (baseUpdatedAt) {
      // client pensa di avere una base ma riga assente (cancellata) → ricrea ok
    }
    const { data: inserted, error: inErr } = await supabaseAdmin
      .from("cassa_checkout_drafts")
      .insert({
        salon_id: gate.salonId,
        appointment_id: appointmentId,
        updated_by: auth.userId,
        payload,
      })
      .select("salon_id, appointment_id, updated_at, updated_by, payload")
      .maybeSingle();
    if (inErr) {
      // unique violation → conflict
      if (String(inErr.code) === "23505" || /duplicate|unique/i.test(inErr.message)) {
        const { data: again } = await supabaseAdmin
          .from("cassa_checkout_drafts")
          .select("salon_id, appointment_id, updated_at, updated_by, payload")
          .eq("salon_id", gate.salonId)
          .eq("appointment_id", appointmentId)
          .maybeSingle();
        const draft = again
          ? mapDraftRow(again as Record<string, unknown>)
          : null;
        if (draft) {
          return NextResponse.json(
            {
              ok: false,
              conflict: true,
              error: "Bozza aggiornata da un'altra postazione",
              draft,
            },
            { status: 409 },
          );
        }
      }
      return NextResponse.json({ error: inErr.message }, { status: 500 });
    }
    if (!inserted) {
      return NextResponse.json({ error: "Creazione bozza fallita" }, { status: 500 });
    }
    const draft = mapDraftRow(inserted as Record<string, unknown>);
    if (!draft) {
      return NextResponse.json({ error: "Bozza corrotta" }, { status: 500 });
    }
    return NextResponse.json({ ok: true, draft });
  } catch (e) {
    console.error("PUT /api/cassa/drafts", e);
    return NextResponse.json({ error: errMsg(e) }, { status: 500 });
  }
}

export async function DELETE(req: Request) {
  try {
    const auth = await requireAuth();
    if ("error" in auth) return auth.error;

    const url = new URL(req.url);
    const appointmentId = toInt(url.searchParams.get("appointment_id"));
    const salonIdParam = toInt(url.searchParams.get("salon_id"));
    if (!appointmentId || appointmentId <= 0) {
      return NextResponse.json({ error: "appointment_id non valido" }, { status: 400 });
    }

    const appt = await loadAppointmentSalon(appointmentId);
    if (!appt) {
      return NextResponse.json({ error: "Appuntamento non trovato" }, { status: 404 });
    }
    const apptSalonId = toInt(appt.salon_id);
    if (!apptSalonId) {
      return NextResponse.json({ error: "salon_id appuntamento non valido" }, { status: 500 });
    }

    const gate = assertCassaSalonAccess(auth.access, salonIdParam ?? apptSalonId);
    if (!gate.ok) {
      return NextResponse.json({ error: gate.error }, { status: gate.status });
    }
    if (gate.salonId !== apptSalonId) {
      return NextResponse.json({ error: "salon_id non consentito" }, { status: 403 });
    }

    const { error } = await supabaseAdmin
      .from("cassa_checkout_drafts")
      .delete()
      .eq("salon_id", gate.salonId)
      .eq("appointment_id", appointmentId);
    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500 });
    }
    return NextResponse.json({ ok: true });
  } catch (e) {
    console.error("DELETE /api/cassa/drafts", e);
    return NextResponse.json({ error: errMsg(e) }, { status: 500 });
  }
}
