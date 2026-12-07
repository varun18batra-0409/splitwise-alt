import type { Db } from "./events";

// "Did the daily jobs really run?" Written down after each run and read by /api/health/jobs (which a watchdog calls every few hours).
// Stored in the existing AppSetting table (key "job-health"): no schema change. Times and part names only, never anything about people.

export const JOB_HEALTH_KEY = "job-health";
// The bills part runs every morning. 26 hours = a day plus a little slack for a late start.
export const BILLS_MAX_HOURS = 26;

export type JobHealth = {
  parts: Record<string, string>; // part name -> when it last got through (ISO time)
  lastRunAt: string; // when the daily job last finished
  lastRunFailed: string[]; // the parts that failed in the latest run (or in a catch-up since, until they get through)
};

// Which failures the watchdog counts: the main parts (the ones the evening run tries again) and the 30-day erase of deleted groups.
// A failed clean-up or a missed day-end pulse is for the daily email, not an alarm. "erase-deleted-groups (stopped early)" counts as the erase.
export function watchedFailures(failed: string[], mainParts: readonly string[]): string[] {
  const kept = failed.map((f) => (f.startsWith("erase-deleted-groups") ? "erase-deleted-groups" : f)).filter((f) => f === "erase-deleted-groups" || mainParts.includes(f));
  return [...new Set(kept)];
}

// Fold one run into what was written before.
// `full`: the morning run (every part was tried), so its list of failures is the whole truth. A catch-up run (the evening) only tried
// some parts: a part that got through is crossed off the old list, a part that failed again is added.
export function recordRun(prev: JobHealth | null, now: Date, succeeded: string[], failed: string[], full: boolean): JobHealth {
  const parts = { ...(prev?.parts ?? {}) };
  for (const p of succeeded) parts[p] = now.toISOString();
  const kept = full ? [] : (prev?.lastRunFailed ?? []).filter((p) => !succeeded.includes(p));
  return { parts, lastRunAt: now.toISOString(), lastRunFailed: [...new Set([...kept, ...failed])] };
}

export type JobsReport = { billsHoursAgo: number | null; dailyHoursAgo: number | null; lastRunFailedParts: number; ok: boolean };

const hoursSince = (iso: string | undefined, now: Date): number | null => {
  const t = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(t) ? Math.max(0, Math.round(((now.getTime() - t) / 3_600_000) * 10) / 10) : null;
};

// The decision, as a pure function. Not ok when the bills part has not got through for more than 26 hours (or never has been written down),
// or when the latest run had a failed part. Hand-worked: bills 5 hours ago, no failures -> ok. Bills 27 hours ago -> not ok.
export function jobsReport(h: JobHealth | null, now: Date): JobsReport {
  const billsHoursAgo = hoursSince(h?.parts.bills, now);
  const dailyHoursAgo = hoursSince(h?.lastRunAt, now);
  const lastRunFailedParts = h?.lastRunFailed.length ?? 0;
  const ok = billsHoursAgo !== null && billsHoursAgo <= BILLS_MAX_HOURS && lastRunFailedParts === 0;
  return { billsHoursAgo, dailyHoursAgo, lastRunFailedParts, ok };
}

export function parseJobHealth(value: string | null | undefined): JobHealth | null {
  if (!value) return null;
  try {
    const v = JSON.parse(value) as Partial<JobHealth>;
    if (!v || typeof v !== "object" || typeof v.lastRunAt !== "string") return null;
    const parts: Record<string, string> = {};
    for (const [k, t] of Object.entries(v.parts ?? {})) if (typeof t === "string") parts[k] = t;
    return { parts, lastRunAt: v.lastRunAt, lastRunFailed: Array.isArray(v.lastRunFailed) ? v.lastRunFailed.map(String) : [] };
  } catch {
    return null;
  }
}

export async function readJobHealth(client: Db): Promise<JobHealth | null> {
  const row = await client.appSetting.findUnique({ where: { key: JOB_HEALTH_KEY } });
  return parseJobHealth(row?.value);
}

// Written after a run. Never throws (a note that could not be written must not fail the job).
export async function writeJobRun(client: Db, now: Date, succeeded: string[], failed: string[], full: boolean): Promise<void> {
  try {
    const next = recordRun(await readJobHealth(client), now, succeeded, failed, full);
    const value = JSON.stringify(next);
    await client.appSetting.upsert({ where: { key: JOB_HEALTH_KEY }, create: { key: JOB_HEALTH_KEY, value }, update: { value } });
  } catch {
    /* the job's own work is done; only the note is missing */
  }
}
