import type {
  CassaCheckoutDraftCloudPayload,
  CassaDraftPaymentMethod,
  CassaDraftLine,
} from "@/lib/cassa/cassaCheckoutDraft";
import { toCassaDraftCloudPayload } from "@/lib/cassa/cassaCheckoutDraft";

export type CassaDraftRemoteRow = {
  salon_id: number;
  appointment_id: number;
  updated_at: string;
  updated_by: string | null;
  payload: CassaCheckoutDraftCloudPayload;
};

export type CassaDraftGetResponse = {
  draft: CassaDraftRemoteRow | null;
};

export type CassaDraftPutOk = {
  ok: true;
  draft: CassaDraftRemoteRow;
};

export type CassaDraftPutConflict = {
  ok: false;
  conflict: true;
  draft: CassaDraftRemoteRow;
  error?: string;
};

export async function fetchCassaCheckoutDraft(args: {
  appointmentId: number;
  salonId: number;
  signal?: AbortSignal;
}): Promise<CassaDraftGetResponse> {
  const qs = new URLSearchParams({
    appointment_id: String(args.appointmentId),
    salon_id: String(args.salonId),
  });
  const res = await fetch(`/api/cassa/drafts?${qs}`, {
    method: "GET",
    cache: "no-store",
    signal: args.signal,
  });
  const json = (await res.json().catch(() => ({}))) as {
    draft?: CassaDraftRemoteRow | null;
    error?: string;
  };
  if (!res.ok) {
    throw new Error(json.error || `Errore lettura bozza (${res.status})`);
  }
  return { draft: json.draft ?? null };
}

export async function putCassaCheckoutDraft(args: {
  appointmentId: number;
  salonId: number;
  items: CassaDraftLine[];
  paymentMethod: CassaDraftPaymentMethod;
  globalDiscountEur: number;
  globalDiscountPct: number | null;
  agendaLinkedServiceIds?: number[] | null;
  baseUpdatedAt: string | null;
  keepalive?: boolean;
  signal?: AbortSignal;
}): Promise<CassaDraftPutOk | CassaDraftPutConflict> {
  const payload = toCassaDraftCloudPayload({
    items: args.items,
    paymentMethod: args.paymentMethod,
    globalDiscountEur: args.globalDiscountEur,
    globalDiscountPct: args.globalDiscountPct,
    agendaLinkedServiceIds: args.agendaLinkedServiceIds,
  });
  const res = await fetch("/api/cassa/drafts", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      appointment_id: args.appointmentId,
      salon_id: args.salonId,
      payload,
      base_updated_at: args.baseUpdatedAt,
    }),
    keepalive: args.keepalive === true,
    signal: args.signal,
  });
  const json = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    conflict?: boolean;
    draft?: CassaDraftRemoteRow;
    error?: string;
  };
  if (res.status === 409 && json.draft) {
    return {
      ok: false,
      conflict: true,
      draft: json.draft,
      error: json.error,
    };
  }
  if (!res.ok || !json.draft) {
    throw new Error(json.error || `Errore salvataggio bozza (${res.status})`);
  }
  return { ok: true, draft: json.draft };
}

export async function deleteCassaCheckoutDraft(args: {
  appointmentId: number;
  salonId: number;
  keepalive?: boolean;
}): Promise<void> {
  const qs = new URLSearchParams({
    appointment_id: String(args.appointmentId),
    salon_id: String(args.salonId),
  });
  const res = await fetch(`/api/cassa/drafts?${qs}`, {
    method: "DELETE",
    keepalive: args.keepalive === true,
  });
  if (!res.ok && res.status !== 404) {
    const json = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(json.error || `Errore eliminazione bozza (${res.status})`);
  }
}
