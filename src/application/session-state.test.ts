import { describe, expect, test } from "bun:test";
import { registerSessionCleanup, forgetSession } from "./session-state";

describe("session-state registry", () => {
  test("forgetSession runs registered cleanups for the session only", () => {
    const seen: string[] = [];
    registerSessionCleanup("test:teardown", (sid) => seen.push(sid));
    forgetSession("ses_a");
    forgetSession("ses_b");
    expect(seen).toEqual(["ses_a", "ses_b"]);
  });

  test("one throwing cleanup does not skip the rest", () => {
    const seen: string[] = [];
    registerSessionCleanup("test:thrower", () => { throw new Error("boom"); });
    registerSessionCleanup("test:after-thrower", (sid) => seen.push(sid));
    expect(() => forgetSession("ses_c")).not.toThrow();
    expect(seen).toEqual(["ses_c"]);
  });
});
