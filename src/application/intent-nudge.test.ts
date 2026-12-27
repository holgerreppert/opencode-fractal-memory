import { describe, test, expect } from "bun:test";
import { markIntentNudgePending, consumeIntentNudge, clearIntentNudge } from "./intent-nudge";

describe("intent nudge flag", () => {
  test("consume is false when nothing was marked", () => {
    expect(consumeIntentNudge("ses_x1")).toBe(false);
  });

  test("mark → consume fires exactly once", () => {
    markIntentNudgePending("ses_x2");
    expect(consumeIntentNudge("ses_x2")).toBe(true);
    expect(consumeIntentNudge("ses_x2")).toBe(false);
  });

  test("marking twice still fires once", () => {
    markIntentNudgePending("ses_x6");
    markIntentNudgePending("ses_x6");
    expect(consumeIntentNudge("ses_x6")).toBe(true);
    expect(consumeIntentNudge("ses_x6")).toBe(false);
  });

  test("sessions are independent", () => {
    markIntentNudgePending("ses_x3");
    expect(consumeIntentNudge("ses_x4")).toBe(false);
    expect(consumeIntentNudge("ses_x3")).toBe(true);
  });

  test("clear drops a pending nudge", () => {
    markIntentNudgePending("ses_x5");
    clearIntentNudge("ses_x5");
    expect(consumeIntentNudge("ses_x5")).toBe(false);
  });
});
