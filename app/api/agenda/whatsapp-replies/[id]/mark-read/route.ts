import { NextResponse } from "next/server";

import { getUserAccess } from "@/lib/getUserAccess";
import { supabaseAdmin } from "@/lib/supabaseAdmin";
import { canViewWhatsAppInboundReply } from "@/lib/whatsapp/whatsappInboundAssociation";
import type { WhatsAppInboundAssociationStatus } from "@/lib/whatsapp/whatsappInboundAssociation";

export const runtime = "nodejs";

type Ctx = { params: Promise<{ id: string }> };

export async function POST(req: Request, ctx: Ctx) {
  try {
    const access = await getUserAccess(req);
    if (access.role !== "coordinator" && access.role !== "reception") {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }

    const { id: idRaw } = await ctx.params;
    const id = Number(idRaw);
    if (!Number.isFinite(id) || id <= 0) {
      return NextResponse.json({ error: "Invalid id" }, { status: 400 });
    }

    const { data: row, error } = await supabaseAdmin
      .from("whatsapp_inbound_replies")
      .select("id, association_status, salon_id, read_at")
      .eq("id", id)
      .maybeSingle();

    if (error) throw error;
    if (!row) return NextResponse.json({ error: "Not found" }, { status: 404 });

    const url = new URL(req.url);
    const salonRaw = url.searchParams.get("salonId");
    const activeSalonId =
      access.role === "reception"
        ? (access.staffSalonId ?? access.defaultSalonId)
        : salonRaw && /^\d+$/.test(salonRaw)
          ? Number(salonRaw)
          : access.defaultSalonId;

    const allowed = canViewWhatsAppInboundReply({
      role: access.role,
      receptionSalonId: access.staffSalonId ?? access.defaultSalonId,
      activeSalonId,
      associationStatus: row.association_status as WhatsAppInboundAssociationStatus,
      salonId: row.salon_id == null ? null : Number(row.salon_id),
    });
    if (!allowed) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }

    if (!row.read_at) {
      const now = new Date().toISOString();
      const { error: upErr } = await supabaseAdmin
        .from("whatsapp_inbound_replies")
        .update({
          read_at: now,
          // Segnare letto chiude anche l'avviso.
          alert_dismissed_at: now,
        })
        .eq("id", id);
      if (upErr) throw upErr;
    }

    return NextResponse.json({ ok: true });
  } catch (e) {
    const msg = e instanceof Error ? e.message : "Errore";
    if (msg === "Not authenticated") {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    console.error("[whatsapp-replies] mark-read", e);
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
