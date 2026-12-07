import { describe, expect, it } from "vitest";
import { nextAttendancePunchType } from "@/lib/mobile/mobileAttendanceClockInsert";

describe("reception clock expected type alignment", () => {
  it("UI next_action matches toggle rules (no out without in)", () => {
    expect(nextAttendancePunchType(null)).toBe("in");
    expect(nextAttendancePunchType("out")).toBe("in");
    expect(nextAttendancePunchType("in")).toBe("out");
  });
});
