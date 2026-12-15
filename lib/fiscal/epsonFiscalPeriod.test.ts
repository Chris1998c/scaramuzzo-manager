import { describe, expect, it } from "vitest";
import {
  EPSON_FISCAL_PERIOD_INACTIVE_MESSAGE,
  EPSON_STATUS_UNVERIFIABLE_MESSAGE,
  epsonFiscalPeriodGateAppliesToSalon,
  parseEpsonFiscalPeriodFromBridgeBody,
  resolvePrintBridgeEpsonStatusUrl,
} from "./epsonFiscalPeriod";

describe("parseEpsonFiscalPeriodFromBridgeBody", () => {
  it("rileva inactive da rt_no_working_period=1", () => {
    const p = parseEpsonFiscalPeriodFromBridgeBody({
      ok: false,
      fiscal_period: "inactive",
      rt_no_working_period: 1,
    });
    expect(p?.kind).toBe("inactive");
    expect(p?.message).toBe(EPSON_FISCAL_PERIOD_INACTIVE_MESSAGE);
  });

  it("rileva active da rt_no_working_period=0", () => {
    const p = parseEpsonFiscalPeriodFromBridgeBody({
      ok: true,
      fiscal_period: "active",
      rt_no_working_period: 0,
      epson: { fiscal_period: "active", rt_no_working_period: 0 },
    });
    expect(p?.kind).toBe("active");
  });

  it("rileva inactive dal testo periodo inattivo", () => {
    const p = parseEpsonFiscalPeriodFromBridgeBody({
      message: "Periodo inattivo eseguire chiusura",
    });
    expect(p?.kind).toBe("inactive");
  });

  it("null se body senza indizi (compat bridge vecchio)", () => {
    expect(
      parseEpsonFiscalPeriodFromBridgeBody({
        ok: true,
        version: "1.2.0",
        bridge_id: "roma",
      }),
    ).toBeNull();
  });
});

describe("resolvePrintBridgeEpsonStatusUrl", () => {
  it("deriva /epson/status da /health", () => {
    expect(resolvePrintBridgeEpsonStatusUrl("http://127.0.0.1:7777/health")).toBe(
      "http://127.0.0.1:7777/epson/status",
    );
  });
});

describe("messaggi", () => {
  it("distingue inattivo da non verificabile", () => {
    expect(EPSON_FISCAL_PERIOD_INACTIVE_MESSAGE).not.toBe(
      EPSON_STATUS_UNVERIFIABLE_MESSAGE,
    );
    expect(EPSON_STATUS_UNVERIFIABLE_MESSAGE).toMatch(/non verificabile/i);
  });
});

describe("epsonFiscalPeriodGateAppliesToSalon", () => {
  it("solo Roma (1)", () => {
    expect(epsonFiscalPeriodGateAppliesToSalon(1)).toBe(true);
    expect(epsonFiscalPeriodGateAppliesToSalon(2)).toBe(false);
    expect(epsonFiscalPeriodGateAppliesToSalon(3)).toBe(false);
    expect(epsonFiscalPeriodGateAppliesToSalon(4)).toBe(false);
    expect(epsonFiscalPeriodGateAppliesToSalon(null)).toBe(false);
  });
});
