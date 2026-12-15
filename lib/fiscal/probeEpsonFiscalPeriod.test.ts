import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/supabaseAdmin", () => ({
  supabaseAdmin: {
    from: () => ({
      select: () => ({
        eq: () => ({
          is: () => ({
            order: () => ({
              limit: async () => ({ data: [], error: null }),
            }),
          }),
        }),
      }),
    }),
  },
}));

describe("probeEpsonFiscalPeriodViaBridge", () => {
  const originalHealth = process.env.PRINT_BRIDGE_HEALTH_URL;
  const originalStatus = process.env.PRINT_BRIDGE_EPSON_STATUS_URL;
  const ROMA = 1;

  beforeEach(() => {
    process.env.PRINT_BRIDGE_HEALTH_URL = "http://bridge.test/health";
    delete process.env.PRINT_BRIDGE_EPSON_STATUS_URL;
    vi.resetModules();
  });

  afterEach(() => {
    if (originalHealth == null) delete process.env.PRINT_BRIDGE_HEALTH_URL;
    else process.env.PRINT_BRIDGE_HEALTH_URL = originalHealth;
    if (originalStatus == null) delete process.env.PRINT_BRIDGE_EPSON_STATUS_URL;
    else process.env.PRINT_BRIDGE_EPSON_STATUS_URL = originalStatus;
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it("sedi non-Roma → skip senza chiamare Bridge", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const { probeEpsonFiscalPeriodViaBridge, epsonPeriodBlocksFiscalPrint } =
      await import("./probeEpsonFiscalPeriod");
    const probe = await probeEpsonFiscalPeriodViaBridge(2);
    expect(probe.kind).toBe("active");
    expect(probe.source).toBe("compat");
    expect(epsonPeriodBlocksFiscalPrint(probe)).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("attivo → kind active (flusso consentito)", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        expect(String(url)).toContain("/epson/status");
        return new Response(
          JSON.stringify({
            ok: true,
            fiscal_period: "active",
            rt_no_working_period: 0,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }),
    );
    const { probeEpsonFiscalPeriodViaBridge, epsonPeriodBlocksFiscalPrint } =
      await import("./probeEpsonFiscalPeriod");
    const probe = await probeEpsonFiscalPeriodViaBridge(ROMA);
    expect(probe.kind).toBe("active");
    expect(epsonPeriodBlocksFiscalPrint(probe)).toBe(false);
  });

  it("inattivo → blocca stampa, messaggio chiusura fiscale", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        return new Response(
          JSON.stringify({
            ok: false,
            fiscal_period: "inactive",
            rt_no_working_period: 1,
            message: "periodo inattivo",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }),
    );
    const {
      probeEpsonFiscalPeriodViaBridge,
      epsonPeriodBlocksFiscalPrint,
    } = await import("./probeEpsonFiscalPeriod");
    const { EPSON_FISCAL_PERIOD_INACTIVE_MESSAGE } = await import(
      "./epsonFiscalPeriod"
    );
    const probe = await probeEpsonFiscalPeriodViaBridge(ROMA);
    expect(probe.kind).toBe("inactive");
    expect(probe.message).toBe(EPSON_FISCAL_PERIOD_INACTIVE_MESSAGE);
    expect(epsonPeriodBlocksFiscalPrint(probe)).toBe(true);
  });

  it("Epson irraggiungibile → non verificabile (mai periodo inattivo)", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        return new Response(
          JSON.stringify({
            ok: false,
            fiscal_period: "unknown",
            error: "timeout",
          }),
          { status: 503, headers: { "Content-Type": "application/json" } },
        );
      }),
    );
    const { probeEpsonFiscalPeriodViaBridge, epsonPeriodBlocksFiscalPrint } =
      await import("./probeEpsonFiscalPeriod");
    const { EPSON_STATUS_UNVERIFIABLE_MESSAGE } = await import(
      "./epsonFiscalPeriod"
    );
    const probe = await probeEpsonFiscalPeriodViaBridge(ROMA);
    expect(probe.kind).toBe("unverifiable");
    expect(probe.message).toBe(EPSON_STATUS_UNVERIFIABLE_MESSAGE);
    expect(epsonPeriodBlocksFiscalPrint(probe)).toBe(false);
  });

  it("Z già fatta (Boss): inactive → active sblocca senza duplicare Z", async () => {
    let inactive = true;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        return new Response(
          JSON.stringify(
            inactive
              ? { fiscal_period: "inactive", rt_no_working_period: 1 }
              : { fiscal_period: "active", rt_no_working_period: 0 },
          ),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }),
    );
    const { probeEpsonFiscalPeriodViaBridge, epsonPeriodBlocksFiscalPrint } =
      await import("./probeEpsonFiscalPeriod");

    const before = await probeEpsonFiscalPeriodViaBridge(ROMA);
    expect(epsonPeriodBlocksFiscalPrint(before)).toBe(true);

    inactive = false;
    const after = await probeEpsonFiscalPeriodViaBridge(ROMA);
    expect(after.kind).toBe("active");
    expect(epsonPeriodBlocksFiscalPrint(after)).toBe(false);
  });

  it("bridge vecchio senza /epson/status → compat active", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (String(url).includes("/epson/status")) {
          return new Response("Not found", { status: 404 });
        }
        return new Response(
          JSON.stringify({ ok: true, version: "1.1.0", bridge_id: "roma" }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }),
    );
    const { probeEpsonFiscalPeriodViaBridge, epsonPeriodBlocksFiscalPrint } =
      await import("./probeEpsonFiscalPeriod");
    const probe = await probeEpsonFiscalPeriodViaBridge(ROMA);
    expect(probe.kind).toBe("active");
    expect(probe.source).toBe("compat");
    expect(epsonPeriodBlocksFiscalPrint(probe)).toBe(false);
  });
});
