import "server-only";

import { supabaseAdmin } from "@/lib/supabaseAdmin";
import {
  EPSON_STATUS_UNVERIFIABLE_MESSAGE,
  epsonFiscalPeriodGateAppliesToSalon,
  parseEpsonFiscalPeriodFromBridgeBody,
  resolvePrintBridgeEpsonStatusUrl,
  type EpsonFiscalPeriodProbe,
} from "@/lib/fiscal/epsonFiscalPeriod";

const DEFAULT_TIMEOUT_MS = 4500;
/** Heartbeat più vecchio di questo → stato non affidabile per il gate. */
const HEARTBEAT_MAX_AGE_MS = 3 * 60 * 1000;

async function fetchJson(
  url: string,
  timeoutMs: number,
): Promise<
  | { ok: true; status: number; body: unknown }
  | { ok: false; status: number | null; error: string }
> {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: "GET",
      signal: ac.signal,
      cache: "no-store",
      headers: { Accept: "application/json" },
    });
    clearTimeout(t);
    const text = await res.text();
    let body: unknown = null;
    if (text.trim()) {
      try {
        body = JSON.parse(text) as unknown;
      } catch {
        body = { raw: text.slice(0, 500) };
      }
    }
    return { ok: true, status: res.status, body };
  } catch (e) {
    clearTimeout(t);
    const msg =
      e instanceof Error && e.name === "AbortError"
        ? `Timeout dopo ${timeoutMs}ms`
        : "Bridge/Epson non raggiungibile dalla rete del server";
    return { ok: false, status: null, error: msg };
  }
}

function unverifiable(
  source: EpsonFiscalPeriodProbe["source"],
): EpsonFiscalPeriodProbe {
  return {
    kind: "unverifiable",
    message: EPSON_STATUS_UNVERIFIABLE_MESSAGE,
    fiscal_period: "unknown",
    rt_no_working_period: null,
    source,
  };
}

/** Sedi fuori rollout: nessun blocco (flusso storico invariato). */
function skippedForSalon(): EpsonFiscalPeriodProbe {
  return {
    kind: "active",
    message: "",
    fiscal_period: null,
    rt_no_working_period: null,
    source: "compat",
  };
}

function parseFromHeartbeatHealth(
  lastHealth: unknown,
): Omit<EpsonFiscalPeriodProbe, "source"> | null {
  const root =
    lastHealth && typeof lastHealth === "object" && !Array.isArray(lastHealth)
      ? (lastHealth as Record<string, unknown>)
      : null;
  if (!root) return null;

  // Preferisci blocco `epson` inviato dal Bridge ≥1.3.6
  if (root.epson && typeof root.epson === "object") {
    const fromEpson = parseEpsonFiscalPeriodFromBridgeBody(root.epson);
    if (fromEpson) return fromEpson;
  }

  return parseEpsonFiscalPeriodFromBridgeBody(root);
}

async function probeFromRomaBridgeHeartbeat(
  salonId: number,
): Promise<EpsonFiscalPeriodProbe | null> {
  const { data, error } = await supabaseAdmin
    .from("bridge_installations")
    .select("last_health, last_seen_at, bridge_id, version")
    .eq("salon_id", salonId)
    .is("revoked_at", null)
    .order("last_seen_at", { ascending: false })
    .limit(3);

  if (error || !data?.length) return null;

  const now = Date.now();
  for (const row of data) {
    const seenRaw = row.last_seen_at ? String(row.last_seen_at) : "";
    const seenMs = seenRaw ? Date.parse(seenRaw) : NaN;
    if (!Number.isFinite(seenMs) || now - seenMs > HEARTBEAT_MAX_AGE_MS) {
      continue;
    }
    const parsed = parseFromHeartbeatHealth(row.last_health);
    if (parsed) {
      return { ...parsed, source: "health_body" };
    }
  }
  return null;
}

async function probeFromPrintBridgeUrl(
  timeoutMs: number,
): Promise<EpsonFiscalPeriodProbe | null> {
  const healthUrl = process.env.PRINT_BRIDGE_HEALTH_URL?.trim();
  if (!healthUrl) return null;

  const statusUrl = resolvePrintBridgeEpsonStatusUrl(healthUrl);
  const statusRes = await fetchJson(statusUrl, timeoutMs);

  if (statusRes.ok && statusRes.status === 200) {
    const parsed = parseEpsonFiscalPeriodFromBridgeBody(statusRes.body);
    if (parsed) {
      return { ...parsed, source: "epson_status" };
    }
    const root = statusRes.body as { ok?: unknown } | null;
    if (root && root.ok === false) {
      return unverifiable("epson_status");
    }
  }

  if (statusRes.ok && statusRes.status >= 500) {
    const parsed = parseEpsonFiscalPeriodFromBridgeBody(statusRes.body);
    if (parsed?.kind === "inactive") {
      return { ...parsed, source: "epson_status" };
    }
    return unverifiable("epson_status");
  }

  if (
    !statusRes.ok ||
    statusRes.status === 404 ||
    statusRes.status === 405
  ) {
    const healthRes = await fetchJson(healthUrl, timeoutMs);
    if (!healthRes.ok || healthRes.status == null || healthRes.status >= 400) {
      return null;
    }
    const parsedHealth = parseEpsonFiscalPeriodFromBridgeBody(healthRes.body);
    if (parsedHealth) {
      return { ...parsedHealth, source: "health_body" };
    }
    return {
      kind: "active",
      message: "",
      fiscal_period: null,
      rt_no_working_period: null,
      source: "compat",
    };
  }

  if (!statusRes.ok) {
    return null;
  }

  return unverifiable("epson_status");
}

/**
 * Stato reale Epson per una sede.
 * - Fuori Roma → skip (active/compat, nessun blocco)
 * - Roma → URL Print Bridge (se configurato) oppure ultimo heartbeat Bridge
 */
export async function probeEpsonFiscalPeriodViaBridge(
  salonId?: number | null,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<EpsonFiscalPeriodProbe> {
  if (!epsonFiscalPeriodGateAppliesToSalon(salonId ?? null)) {
    return skippedForSalon();
  }

  const fromUrl = await probeFromPrintBridgeUrl(timeoutMs);
  if (fromUrl && fromUrl.kind !== "unverifiable") {
    return fromUrl;
  }

  const fromHb = await probeFromRomaBridgeHeartbeat(Number(salonId));
  if (fromHb) return fromHb;

  if (fromUrl) return fromUrl;
  return unverifiable("error");
}

/** Hard-block solo se periodo inattivo confermato (e sede in rollout). */
export function epsonPeriodBlocksFiscalPrint(
  probe: EpsonFiscalPeriodProbe,
): boolean {
  return probe.kind === "inactive";
}
