import { beforeEach, describe, expect, it } from "vitest";
import {
  EPSON_FISCAL_PERIOD_INACTIVE_CODE,
  EPSON_FISCAL_PERIOD_INACTIVE_MESSAGE,
  epsonFiscalPeriodInactiveResponse,
  type EpsonFiscalPeriodProbe,
} from "./epsonFiscalPeriod";

/**
 * Simula il gate close/emit: inactive → zero side-effect (nessun incasso/job);
 * active dopo Z Boss → sblocca senza creare Z Manager.
 */
describe("epson fiscal period gate (simulated bridge)", () => {
  const sales: number[] = [];
  const jobs: number[] = [];
  let draftIntact = true;

  function attemptClose(probe: EpsonFiscalPeriodProbe) {
    if (probe.kind === "inactive") {
      return {
        ok: false as const,
        status: 409,
        body: epsonFiscalPeriodInactiveResponse(probe),
        saleCreated: false,
        jobCreated: false,
        draftIntact: true,
      };
    }
    sales.push(sales.length + 1);
    jobs.push(jobs.length + 1);
    draftIntact = false;
    return {
      ok: true as const,
      status: 200,
      saleCreated: true,
      jobCreated: true,
      draftIntact: false,
      zReportEnqueued: false,
    };
  }

  beforeEach(() => {
    sales.length = 0;
    jobs.length = 0;
    draftIntact = true;
  });

  it("attivo → flusso invariato (incasso + job, no Z auto)", () => {
    const res = attemptClose({
      kind: "active",
      message: "",
      fiscal_period: "active",
      rt_no_working_period: 0,
      source: "epson_status",
    });
    expect(res.ok).toBe(true);
    expect(sales).toHaveLength(1);
    expect(jobs).toHaveLength(1);
    expect(res.zReportEnqueued).toBe(false);
  });

  it("inattivo → zero incassi/job e bozza intatta", () => {
    const res = attemptClose({
      kind: "inactive",
      message: EPSON_FISCAL_PERIOD_INACTIVE_MESSAGE,
      fiscal_period: "inactive",
      rt_no_working_period: 1,
      source: "epson_status",
    });
    expect(res.ok).toBe(false);
    expect(res.status).toBe(409);
    expect(res.body?.code).toBe(EPSON_FISCAL_PERIOD_INACTIVE_CODE);
    expect(res.body?.error).toBe(EPSON_FISCAL_PERIOD_INACTIVE_MESSAGE);
    expect(sales).toHaveLength(0);
    expect(jobs).toHaveLength(0);
    expect(res.draftIntact).toBe(true);
    expect(draftIntact).toBe(true);
  });

  it("Z già fatta da Boss → riparte senza duplicati", () => {
    const blocked = attemptClose({
      kind: "inactive",
      message: EPSON_FISCAL_PERIOD_INACTIVE_MESSAGE,
      fiscal_period: "inactive",
      rt_no_working_period: 1,
      source: "epson_status",
    });
    expect(blocked.ok).toBe(false);
    expect(sales).toHaveLength(0);

    // Boss esegue Z sull’Epson → bridge rilegge active
    const resumed = attemptClose({
      kind: "active",
      message: "",
      fiscal_period: "active",
      rt_no_working_period: 0,
      source: "epson_status",
    });
    expect(resumed.ok).toBe(true);
    expect(sales).toHaveLength(1);
    expect(jobs).toHaveLength(1);
    expect(resumed.zReportEnqueued).toBe(false);
  });
});
