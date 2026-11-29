import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  resolveBridgeTokenFromRequestMock,
  authenticateBridgeBearerMock,
  finalizeBridgeFiscalJobMock,
  rpcMock,
  maybeSingleMock,
} = vi.hoisted(() => ({
  resolveBridgeTokenFromRequestMock: vi.fn(),
  authenticateBridgeBearerMock: vi.fn(),
  finalizeBridgeFiscalJobMock: vi.fn(),
  rpcMock: vi.fn(),
  maybeSingleMock: vi.fn(),
}));

vi.mock("@/lib/bridge/auth", () => ({
  resolveBridgeTokenFromRequest: resolveBridgeTokenFromRequestMock,
  authenticateBridgeBearer: authenticateBridgeBearerMock,
}));

vi.mock("@/lib/bridge/bridgeFiscalJobs", () => ({
  finalizeBridgeFiscalJob: finalizeBridgeFiscalJobMock,
}));

vi.mock("@/lib/supabaseAdmin", () => ({
  supabaseAdmin: {
    from: vi.fn(() => ({
      select: vi.fn(() => ({
        eq: vi.fn(() => ({
          maybeSingle: maybeSingleMock,
        })),
      })),
    })),
    rpc: rpcMock,
  },
}));

describe("POST /api/fiscal/bridge-callback", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.FISCAL_BRIDGE_CALLBACK_SECRET;
  });

  it("riusa auth bridge + finalize corrente quando arriva un bearer token", async () => {
    resolveBridgeTokenFromRequestMock.mockReturnValue("bridge-token");
    authenticateBridgeBearerMock.mockResolvedValue({
      ok: true,
      auth: {
        token_id: "tok",
        installation: { id: "inst", bridge_id: "roma_1", salon_id: 1, revoked_at: null },
      },
    });
    finalizeBridgeFiscalJobMock.mockResolvedValue({
      ok: true,
      already_finalized: false,
      sale_updated: true,
      new_job_status: "completed",
      new_sale_status: "completed",
      skipped: null,
    });

    const { POST } = await import("@/app/api/fiscal/bridge-callback/route");
    const req = new Request("http://localhost/api/fiscal/bridge-callback", {
      method: "POST",
      headers: {
        Authorization: "Bearer bridge-token",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        job_id: 42,
        status: "completed",
        response_xml: "<response success='true' />",
      }),
    });

    const res = await POST(req);
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(authenticateBridgeBearerMock).toHaveBeenCalledWith("bridge-token");
    expect(finalizeBridgeFiscalJobMock).toHaveBeenCalledWith(
      expect.objectContaining({
        installation: expect.objectContaining({ bridge_id: "roma_1", salon_id: 1 }),
      }),
      expect.objectContaining({
        job_id: 42,
        success: true,
        response_xml: "<response success='true' />",
        result_input: expect.objectContaining({ job_id: 42, status: "completed" }),
      }),
    );
    expect(json).toMatchObject({
      ok: true,
      sale_updated: true,
      new_job_status: "completed",
      new_sale_status: "completed",
    });
    expect(maybeSingleMock).not.toHaveBeenCalled();
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it("mantiene il fallback legacy con secret se non c'è bearer", async () => {
    process.env.FISCAL_BRIDGE_CALLBACK_SECRET = "legacy-secret";
    resolveBridgeTokenFromRequestMock.mockReturnValue(null);
    maybeSingleMock.mockResolvedValue({
      data: {
        id: 42,
        salon_id: 1,
        kind: "sale_receipt",
        payload: {},
        status: "processing",
      },
      error: null,
    });
    rpcMock.mockResolvedValue({
      data: [
        {
          ok: true,
          already_finalized: false,
          sale_updated: true,
          new_job_status: "completed",
          new_sale_status: "completed",
          skipped_reason: null,
        },
      ],
      error: null,
    });

    const { POST } = await import("@/app/api/fiscal/bridge-callback/route");
    const req = new Request("http://localhost/api/fiscal/bridge-callback", {
      method: "POST",
      headers: {
        "x-fiscal-callback-secret": "legacy-secret",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        job_id: 42,
        status: "completed",
        bridge_id: "legacy_bridge",
      }),
    });

    const res = await POST(req);
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(finalizeBridgeFiscalJobMock).not.toHaveBeenCalled();
    expect(rpcMock).toHaveBeenCalledWith(
      "finalize_fiscal_job_atomic",
      expect.objectContaining({
        p_job_id: 42,
        p_bridge_id: "legacy_bridge",
      }),
    );
    expect(json).toMatchObject({ ok: true, sale_updated: true });
  });
});
