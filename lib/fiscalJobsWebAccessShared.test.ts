import { describe, expect, it } from "vitest";
import {
  canAccessFiscalJobsWeb,
  canActOnFiscalJobsWeb,
} from "./fiscalJobsWebAccessShared";

describe("fiscalJobsWebAccessShared", () => {
  it("pagine Job fiscali: solo coordinator e magazzino", () => {
    expect(canAccessFiscalJobsWeb("coordinator")).toBe(true);
    expect(canAccessFiscalJobsWeb("magazzino")).toBe(true);
    expect(canAccessFiscalJobsWeb("reception")).toBe(false);
    expect(canAccessFiscalJobsWeb("cliente")).toBe(false);
  });

  it("azioni job fiscali: reception esclusa (invariato)", () => {
    expect(canActOnFiscalJobsWeb("coordinator")).toBe(true);
    expect(canActOnFiscalJobsWeb("magazzino")).toBe(true);
    expect(canActOnFiscalJobsWeb("reception")).toBe(false);
  });
});
