import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/supabaseAdmin", () => ({
  supabaseAdmin: {
    from: vi.fn(),
  },
}));

vi.mock("@/lib/mobile/mobileLiveStaffGate", () => ({
  loadMobileLiveStaff: vi.fn(),
}));

vi.mock("@/lib/mobileSession", async () => {
  const actual = await vi.importActual<typeof import("@/lib/mobileSession")>("@/lib/mobileSession");
  return {
    ...actual,
    resolveMobileStaffId: vi.fn(),
  };
});

import { supabaseAdmin } from "@/lib/supabaseAdmin";
import { loadMobileLiveStaff } from "@/lib/mobile/mobileLiveStaffGate";
import { resolveMobileStaffId } from "@/lib/mobileSession";
import { POST } from "@/app/api/mobile/dashboard/stats/route";

describe("POST /api/mobile/dashboard/stats legacy", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("403 if valid session staff has mobile disabled and does not start stats queries", async () => {
    vi.mocked(resolveMobileStaffId).mockReturnValue({
      ok: true,
      staffId: 77,
      token: { sid: 77, salon_id: 1, salon_ids: [1] },
    });
    vi.mocked(loadMobileLiveStaff).mockResolvedValue({
      ok: false,
      reason: "mobile_disabled",
    });

    const req = new Request("http://localhost/api/mobile/dashboard/stats", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer valid" },
      body: JSON.stringify({}),
    });

    const res = await POST(req);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "Mobile access disabled" });
    expect(res.headers.get("X-SM-API-Class")).toBe("mobile-legacy-dashboard-stats");
    expect(res.headers.get("X-SM-Preferred-Replacement")).toBe("POST /api/mobile/stats");
    expect(vi.mocked(loadMobileLiveStaff)).toHaveBeenCalledWith(supabaseAdmin, 77);
    expect(vi.mocked(supabaseAdmin.from)).not.toHaveBeenCalled();
  });
});
