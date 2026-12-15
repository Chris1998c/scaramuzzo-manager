/**
 * Stato periodo fiscale Epson (RT) letto tramite Print Bridge / heartbeat.
 * rtNoWorkingPeriod=1 → «periodo inattivo» (serve chiusura fiscale, non vendita).
 *
 * Rollout: gate attivo solo per Roma (salon_id=1). Altre sedi invariate.
 */

/** Roma — unica sede con blocco periodo Epson in questa fase. */
export const EPSON_FISCAL_PERIOD_GATE_SALON_ID = 1 as const;

export function epsonFiscalPeriodGateAppliesToSalon(
  salonId: number | null | undefined,
): boolean {
  const n = Number(salonId);
  return Number.isFinite(n) && n === EPSON_FISCAL_PERIOD_GATE_SALON_ID;
}

export const EPSON_FISCAL_PERIOD_INACTIVE_CODE = "epson_fiscal_period_inactive" as const;

export const EPSON_FISCAL_PERIOD_INACTIVE_MESSAGE =
  "Prima esegui la chiusura fiscale" as const;

export const EPSON_STATUS_UNVERIFIABLE_MESSAGE =
  "Stato stampante non verificabile" as const;

export type EpsonFiscalPeriodKind = "active" | "inactive" | "unverifiable";

export type EpsonFiscalPeriodProbe = {
  kind: EpsonFiscalPeriodKind;
  /** Messaggio UI/API (mai confondere unreachable con inattivo). */
  message: string;
  /** Valore grezzo se presente. */
  fiscal_period: "active" | "inactive" | "unknown" | null;
  rt_no_working_period: number | null;
  source: "epson_status" | "health_body" | "compat" | "error";
};

function asRecord(v: unknown): Record<string, unknown> | null {
  if (v && typeof v === "object" && !Array.isArray(v)) {
    return v as Record<string, unknown>;
  }
  return null;
}

function pickPeriodToken(raw: unknown): "active" | "inactive" | null {
  const s = String(raw ?? "")
    .trim()
    .toLowerCase();
  if (!s) return null;
  if (
    s === "inactive" ||
    s === "inattivo" ||
    s === "no_working" ||
    s === "periodo_inattivo"
  ) {
    return "inactive";
  }
  if (s === "active" || s === "attivo" || s === "open" || s === "working") {
    return "active";
  }
  return null;
}

function pickRtNoWorking(raw: unknown): number | null {
  if (raw == null || raw === "") return null;
  const n = Number(raw);
  if (!Number.isFinite(n)) return null;
  return n === 1 ? 1 : n === 0 ? 0 : Math.trunc(n);
}

/**
 * Interpreta il JSON Bridge (`/epson/status` o body `/health` esteso).
 */
export function parseEpsonFiscalPeriodFromBridgeBody(
  body: unknown,
): Omit<EpsonFiscalPeriodProbe, "source"> | null {
  const root = asRecord(body);
  if (!root) return null;

  const epson = asRecord(root.epson);
  const fpmate = asRecord(root.fpmate);

  const rt =
    pickRtNoWorking(root.rt_no_working_period) ??
    pickRtNoWorking(root.rtNoWorkingPeriod) ??
    pickRtNoWorking(epson?.rt_no_working_period) ??
    pickRtNoWorking(epson?.rtNoWorkingPeriod) ??
    pickRtNoWorking(fpmate?.rt_no_working_period) ??
    pickRtNoWorking(fpmate?.rtNoWorkingPeriod);

  const periodToken =
    pickPeriodToken(root.fiscal_period) ??
    pickPeriodToken(root.epson_fiscal_period) ??
    pickPeriodToken(epson?.fiscal_period) ??
    pickPeriodToken(fpmate?.fiscal_period);

  const blob = JSON.stringify(root);
  const textInactive = /periodo\s+inattiv/i.test(blob);

  if (rt === 1 || periodToken === "inactive" || textInactive) {
    return {
      kind: "inactive",
      message: EPSON_FISCAL_PERIOD_INACTIVE_MESSAGE,
      fiscal_period: "inactive",
      rt_no_working_period: rt === 1 ? 1 : rt,
    };
  }

  if (rt === 0 || periodToken === "active") {
    return {
      kind: "active",
      message: "",
      fiscal_period: "active",
      rt_no_working_period: rt === 0 ? 0 : rt,
    };
  }

  // Body senza campi periodo: non classificabile qui (il caller decide compat vs unverifiable).
  return null;
}

/** URL status Epson da HEALTH_URL (`…/health` → `…/epson/status`). */
export function resolvePrintBridgeEpsonStatusUrl(healthUrl: string): string {
  const override = process.env.PRINT_BRIDGE_EPSON_STATUS_URL?.trim();
  if (override) return override;
  const base = healthUrl.trim().replace(/\/+$/, "");
  if (/\/health$/i.test(base)) {
    return base.replace(/\/health$/i, "/epson/status");
  }
  return `${base}/epson/status`;
}

export function epsonFiscalPeriodInactiveResponse(probe: EpsonFiscalPeriodProbe) {
  return {
    error: EPSON_FISCAL_PERIOD_INACTIVE_MESSAGE,
    code: EPSON_FISCAL_PERIOD_INACTIVE_CODE,
    epson_fiscal_period: "inactive" as const,
    rt_no_working_period: probe.rt_no_working_period,
    hint: "Esegui la chiusura fiscale sull’Epson (anche da Boss), poi Ricontrolla stampante. Nessuna Z automatica dal gestionale.",
  };
}
