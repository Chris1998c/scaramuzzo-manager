import { describe, expect, it } from "vitest";
import {
  buildSelectedServiceCompositionKey,
  buildServiceCompositionKey,
  isServiceCompositionUnchanged,
} from "./appointmentModalForm";

describe("service composition keys", () => {
  it("ignora duplicati service_id e usa ordine start_time", () => {
    expect(
      buildServiceCompositionKey([
        { service_id: 2, staff_id: 9, start_time: "2026-12-11T11:00:00" },
        { service_id: 1, staff_id: 8, start_time: "2026-12-11T10:00:00" },
        { service_id: 1, staff_id: 99, start_time: "2026-12-11T10:30:00" },
      ]),
    ).toBe("1:8|2:9");
  });

  it("selected key allineato", () => {
    expect(
      buildSelectedServiceCompositionKey([1, 2], { 1: "8", 2: null }),
    ).toBe("1:8|2:null");
  });

  it("unchanged vs changed", () => {
    const lines = [
      { service_id: 1, staff_id: 8, start_time: "2026-12-11T10:00:00" },
      { service_id: 2, staff_id: 9, start_time: "2026-12-11T10:30:00" },
    ];
    expect(isServiceCompositionUnchanged(lines, [1, 2], { 1: "8", 2: "9" })).toBe(
      true,
    );
    expect(isServiceCompositionUnchanged(lines, [1, 2], { 1: "8", 2: "10" })).toBe(
      false,
    );
    expect(isServiceCompositionUnchanged(lines, [2, 1], { 1: "8", 2: "9" })).toBe(
      false,
    );
  });
});
