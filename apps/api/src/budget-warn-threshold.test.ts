/**
 * A budget's warnThresholdPct is the fraction of the limit at which it warns (0.8 warns at 80%). The routes refuse a
 * value outside (0, 1]: a percentage such as 80 never warned, and 0 or less warned at once.
 */
import { afterEach, describe, expect, it } from "vitest";
import { BUDGET_WARN_THRESHOLD_ERROR } from "@ai-orchestrator/shared";
import { callAs, closeReleaseTestContext, createReleaseTestContext, loginAs, type ReleaseTestContext } from "./test-support/release.test-helper.js";

const contexts: ReleaseTestContext[] = [];

afterEach(async () => {
  while (contexts.length > 0) await closeReleaseTestContext(contexts.pop()!);
});

const base = { name: "Cap", scopeType: "global", period: "month", limitType: "tokens", limitValue: 100, action: "warn" };

describe("budget warnThresholdPct", () => {
  it("is refused outside (0, 1] on create and update, and accepted inside it", async () => {
    const context = await createReleaseTestContext();
    contexts.push(context);
    const admin = await loginAs(context, "admin");

    for (const value of [80, -1, 0, "0.8"]) {
      const created = await callAs(context, "POST", "/api/budgets", admin.cookie, { ...base, warnThresholdPct: value });
      expect(created.statusCode, `${JSON.stringify(value)}: ${created.body}`).toBe(400);
      expect(created.json<{ error: string }>().error).toBe(BUDGET_WARN_THRESHOLD_ERROR);
    }
    expect((await context.store.listBudgets()).length).toBe(0);

    const ids: string[] = [];
    for (const value of [0.8, 1]) {
      const created = await callAs(context, "POST", "/api/budgets", admin.cookie, { ...base, warnThresholdPct: value });
      expect(created.statusCode, created.body).toBe(200);
      const budget = created.json<{ budget: { id: string; warnThresholdPct: number } }>().budget;
      expect(budget.warnThresholdPct).toBe(value);
      ids.push(budget.id);
    }
    // Left out, the default applies.
    const defaulted = await callAs(context, "POST", "/api/budgets", admin.cookie, base);
    expect(defaulted.statusCode, defaulted.body).toBe(200);
    expect(defaulted.json<{ budget: { warnThresholdPct: number } }>().budget.warnThresholdPct).toBe(0.8);

    const id = ids[0]!;
    for (const value of [80, -1, 0, "0.8"]) {
      const updated = await callAs(context, "PUT", `/api/budgets/${id}`, admin.cookie, { warnThresholdPct: value });
      expect(updated.statusCode, `${JSON.stringify(value)}: ${updated.body}`).toBe(400);
      expect(updated.json<{ error: string }>().error).toBe(BUDGET_WARN_THRESHOLD_ERROR);
    }
    expect((await context.store.getBudget(id))?.warnThresholdPct).toBe(0.8);

    for (const value of [1, 0.8]) {
      const updated = await callAs(context, "PUT", `/api/budgets/${id}`, admin.cookie, { warnThresholdPct: value });
      expect(updated.statusCode, updated.body).toBe(200);
      expect(updated.json<{ budget: { warnThresholdPct: number } }>().budget.warnThresholdPct).toBe(value);
    }
    // An update without the field still works.
    const renamed = await callAs(context, "PUT", `/api/budgets/${id}`, admin.cookie, { name: "Renamed" });
    expect(renamed.statusCode, renamed.body).toBe(200);
  });
});
