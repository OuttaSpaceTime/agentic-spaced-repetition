import { describe, it, expect } from "vitest";
import "../setup.js";
import { createHandlers } from "../../src/app/handlers.js";

// The app's `loadCheck`: a thin call into core/load (load-check.test.ts has
// the rules). An empty deck keeps the forecast quick.
describe("app handler loadCheck", () => {
  const h = createHandlers();

  it("returns the load check with the target it was asked for", async () => {
    const r = (await h.loadCheck({ target: 20 })) as { rules: { targetReviewsPerDay: number }; advice: { verdict: string }; forecasts: unknown[] };
    expect(r.rules.targetReviewsPerDay).toBe(20);
    expect(["raise", "hold", "ease"]).toContain(r.advice.verdict);
    expect(r.forecasts.length).toBeGreaterThan(0);
  }, 60_000);

  it("refuses a target that is not a sensible number", async () => {
    await expect(h.loadCheck({ target: "30" })).rejects.toThrow("parameter target must be a number");
    await expect(h.loadCheck({ target: 0 })).rejects.toThrow("between 1 and 1000");
  });
});
