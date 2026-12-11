import { describe, expect, it } from "vitest";
import {
  formatServiceBoxCustomerName,
  formatServiceBoxCustomerTooltip,
} from "./serviceBoxCustomerTooltip";

describe("formatServiceBoxCustomerTooltip", () => {
  it("solo nome se manca telefono", () => {
    expect(
      formatServiceBoxCustomerTooltip({ first_name: "Mario", last_name: "Rossi" }),
    ).toBe("Mario Rossi");
    expect(
      formatServiceBoxCustomerTooltip({
        first_name: "Mario",
        last_name: "Rossi",
        phone: "  ",
      }),
    ).toBe("Mario Rossi");
  });

  it("nome e telefono se presente", () => {
    expect(
      formatServiceBoxCustomerTooltip({
        first_name: "Mario",
        last_name: "Rossi",
        phone: "3331234567",
      }),
    ).toBe("Mario Rossi · 3331234567");
  });

  it("fallback Cliente", () => {
    expect(formatServiceBoxCustomerName({})).toBe("Cliente");
    expect(formatServiceBoxCustomerTooltip({ phone: "333" })).toBe("Cliente · 333");
  });
});
