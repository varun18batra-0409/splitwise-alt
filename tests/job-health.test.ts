import { describe, expect, it } from "vitest";
import { BILLS_MAX_HOURS, jobsReport, parseJobHealth, recordRun, watchedFailures, type JobHealth } from "../src/lib/job-health";

// The health decision for /api/health/jobs, as a pure function. Hand-worked, with "now" = 10 Dec 2026, 12:00 UTC.
const now = new Date("2026-12-10T12:00:00Z");
const ago = (h: number) => new Date(now.getTime() - h * 3_600_000).toISOString();
const health = (billsAgo: number | null, runAgo: number, failed: string[] = []): JobHealth => ({
  parts: billsAgo === null ? {} : { bills: ago(billsAgo) },
  lastRunAt: ago(runAgo),
  lastRunFailed: failed,
});

describe("jobsReport", () => {
  it("bills 5 hours ago, run 5 hours ago, nothing failed: ok", () => {
    expect(jobsReport(health(5, 5), now)).toEqual({ billsHoursAgo: 5, dailyHoursAgo: 5, lastRunFailedParts: 0, ok: true });
  });
  it("exactly 26 hours is still ok; 26.5 is not", () => {
    expect(BILLS_MAX_HOURS).toBe(26);
    expect(jobsReport(health(26, 26), now).ok).toBe(true);
    expect(jobsReport(health(26.5, 26.5), now).ok).toBe(false);
  });
  it("bills 27 hours ago: not ok", () => {
    expect(jobsReport(health(27, 3), now)).toEqual({ billsHoursAgo: 27, dailyHoursAgo: 3, lastRunFailedParts: 0, ok: false });
  });
  it("a failed part in the latest run: not ok, and it says how many", () => {
    expect(jobsReport(health(5, 5, ["reminders", "cleanup"]), now)).toEqual({ billsHoursAgo: 5, dailyHoursAgo: 5, lastRunFailedParts: 2, ok: false });
  });
  it("nothing written down yet: not ok, and no invented hours", () => {
    expect(jobsReport(null, now)).toEqual({ billsHoursAgo: null, dailyHoursAgo: null, lastRunFailedParts: 0, ok: false });
    expect(jobsReport(health(null, 5), now).ok).toBe(false); // ran, but bills never got through
  });
  it("a time in the future (clock difference) reads as 0 hours, not negative", () => {
    expect(jobsReport(health(-1, -1), now)).toMatchObject({ billsHoursAgo: 0, dailyHoursAgo: 0, ok: true });
  });
});

describe("recordRun", () => {
  it("a morning run replaces the failed list and stamps the parts that got through", () => {
    const before = health(30, 30, ["bills"]);
    const after = recordRun(before, now, ["bills", "reminders"], ["countdowns"], true);
    expect(after.parts).toEqual({ bills: now.toISOString(), reminders: now.toISOString() });
    expect(after.lastRunFailed).toEqual(["countdowns"]);
    expect(after.lastRunAt).toBe(now.toISOString());
  });
  it("an evening catch-up crosses off the parts it mended and keeps the rest", () => {
    const before = health(30, 12, ["bills", "reminders"]);
    const after = recordRun(before, now, ["bills"], [], false);
    expect(after.lastRunFailed).toEqual(["reminders"]);
    expect(after.parts.bills).toBe(now.toISOString());
    expect(jobsReport(after, now).ok).toBe(false); // reminders still failed
    expect(jobsReport(recordRun(after, now, ["reminders"], [], false), now).ok).toBe(true);
  });
  it("a part that fails again in the catch-up is listed once", () => {
    const after = recordRun(health(5, 12, ["bills"]), now, [], ["bills"], false);
    expect(after.lastRunFailed).toEqual(["bills"]);
  });
});

describe("parseJobHealth", () => {
  it("reads what was written, and gives null for anything else", () => {
    const h = health(5, 5, ["x"]);
    expect(parseJobHealth(JSON.stringify(h))).toEqual(h);
    expect(parseJobHealth(null)).toBeNull();
    expect(parseJobHealth("not json")).toBeNull();
    expect(parseJobHealth("{}")).toBeNull();
  });
});

describe("watchedFailures", () => {
  const MAIN = ["bills", "bill-asks", "reminders", "countdowns", "budgets", "summaries", "memories", "postcards", "blob-trash"];
  it("counts the main parts and the erase of deleted groups, not clean-ups or the day pulse", () => {
    expect(watchedFailures(["cleanup", "day-pulse", "cleanup-keys", "move-photos"], MAIN)).toEqual([]);
    expect(watchedFailures(["reminders", "cleanup", "bills"], MAIN)).toEqual(["reminders", "bills"]);
  });
  it("'erase-deleted-groups (stopped early)' counts as the erase, once", () => {
    expect(watchedFailures(["erase-deleted-groups", "erase-deleted-groups (stopped early)"], MAIN)).toEqual(["erase-deleted-groups"]);
  });
  it("a failed clean-up does not turn the watchdog red; the evening run mending a main part does clear it", () => {
    const morning = recordRun(null, now, ["bills"], watchedFailures(["cleanup", "reminders"], MAIN), true);
    expect(morning.lastRunFailed).toEqual(["reminders"]);
    const evening = recordRun(morning, now, ["reminders"], watchedFailures([], MAIN), false);
    expect(evening.lastRunFailed).toEqual([]);
    expect(jobsReport(evening, now).ok).toBe(true);
  });
});
