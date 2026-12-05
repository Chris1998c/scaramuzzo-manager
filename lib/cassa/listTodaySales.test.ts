import { describe, expect, it } from "vitest";
import { todaySaleReceiptLabel } from "@/lib/cassa/todaySaleReceiptLabel";

describe("todaySaleReceiptLabel", () => {
  it("mappa gli stati fiscali già presenti", () => {
    expect(todaySaleReceiptLabel("printed")).toEqual({
      label: "Emesso",
      tone: "ok",
    });
    expect(todaySaleReceiptLabel("not_required")).toEqual({
      label: "Stampa non richiesta",
      tone: "muted",
    });
    expect(todaySaleReceiptLabel("pending")).toEqual({
      label: "In attesa",
      tone: "wait",
    });
    expect(todaySaleReceiptLabel("queued")).toEqual({
      label: "In attesa",
      tone: "wait",
    });
    expect(todaySaleReceiptLabel("error")).toEqual({
      label: "Errore di stampa",
      tone: "error",
    });
  });
});
