import { timingSafeEqual } from "node:crypto";
import { headers } from "next/headers";
import { db } from "@/lib/db";
import { allow, clientIp } from "@/lib/rate-limit";
import { safeErrorNote } from "@/lib/scrub";
import { cronRefusedWithoutSecret } from "@/lib/cron-auth";
import { eraseExpiredGroups } from "@/lib/purge";
import { pruneUnknownPlaces } from "@/lib/unknown-places";
import { cleanOldNotifyLog } from "@/lib/notify-cleanup";
import { cleanOldKeys } from "@/lib/offline/key-cleanup";
import { watchedFailures, writeJobRun } from "@/lib/job-health";
import { PART_NAMES, makeStop, finishDailyRun, markDailyStarted, runClaimedParts } from "@/lib/daily-job";

// The daily job (Vercel Cron, 06:00 India time): adds the bills that are due.
// Safe to run more than once — every bill month is added at most once, and every
// group's nudge is claimed before it is sent. It stops starting new work after 50
// seconds and says what it left ("deferred"); the evening job picks up any
// unfinished sending and bills (it is the second run of the day).
// When CRON_SECRET is set (Vercel sends it), only that caller may run it; on a live server with none set it refuses (401).
export const dynamic = "force-dynamic";
export const maxDuration = 60;

function sameSecret(given: string | null, secret: string) {
  const a = Buffer.from(given ?? "");
  const b = Buffer.from(`Bearer ${secret}`);
  return a.length === b.length && timingSafeEqual(a, b);
}

// Each part runs on its own: one failing doesn't stop the rest (failures go in the admin's daily check).
// (Kept inside the request, so one run can never add to another's list.)
function makePart(failed: string[], deferred: string[], stop: () => boolean, done: string[]) {
  return async function part<T>(name: string, fn: () => Promise<T>): Promise<T | { error: string } | { deferred: true }> {
    if (stop()) {
      deferred.push(name);
      return { deferred: true };
    }
    try {
      const r = await fn();
      done.push(name);
      return r;
    } catch (err) {
      console.error(`daily job: ${name} failed`, safeErrorNote(err));
      failed.push(name);
      return { error: "failed" };
    }
  };
}

export async function GET(req: Request) {
  const secret = process.env.CRON_SECRET;
  // Live server with no secret set: refuse (fail closed), never run open.
  if (cronRefusedWithoutSecret(secret)) return Response.json({ error: "Not allowed" }, { status: 401 });
  if (secret && !sameSecret(req.headers.get("authorization"), secret)) {
    return Response.json({ error: "Not allowed" }, { status: 401 });
  }
  // No secret set: anyone may run it (it only adds what's due anyway), but not often.
  if (!secret && !(await allow(`cron:${clientIp(await headers())}`, 12, 3600))) {
    return Response.json({ error: "Too many runs" }, { status: 429 });
  }
  const now = new Date();
  const stop = makeStop();
  const failed: string[] = [];
  const deferred: string[] = [];
  const done: string[] = []; // the parts of this route that got through (the main parts are added below)
  const part = makePart(failed, deferred, stop, done);
  // Written down first, so the evening can tell a morning that crashed from one that finished.
  await markDailyStarted(now).catch(() => undefined);
  // Bills, reminders, countdowns, budgets, summaries, memories, postcards, photo-file clean-up.
  const main = await runClaimedParts(now, stop, failed);
  deferred.push(...main.deferred);
  // The main parts that really got through (not failed, not left for the evening).
  const mainDone = Object.keys(main.results).filter((p) => !failed.includes(p) && !main.deferred.includes(p));
  // Write down what is left (ran out of time, failed, or waiting for the day) for the evening catch-up.
  // If writing the list down failed, the day is NOT marked finished: the evening then runs every part (each claims its work first).
  await finishDailyRun(now, [...main.deferred, ...failed.filter((f) => (PART_NAMES as readonly string[]).includes(f))]);
  // The day-end trip message for people whose morning it is (they were past their evening when it was sent). Never fails the job.
  const pulse = await part("day-pulse", async () => (await import("@/lib/countdown-db")).sendDayPulse(now, stop, { run: "morning" }));
  // Speed numbers are kept two weeks.
  const speedLogsRemoved = await part("cleanup", async () => (await db.speedLog.deleteMany({ where: { at: { lt: new Date(now.getTime() - 14 * 86_400_000) } } })).count);
  // Error records are kept 30 days, as the privacy page says.
  await part("cleanup-errors", async () => (await db.errorLog.deleteMany({ where: { createdAt: { lt: new Date(now.getTime() - 30 * 86_400_000) } } })).count);
  await part("cleanup-move", async () => (await db.requestKey.deleteMany({ where: { key: { startsWith: "move:" }, createdAt: { lt: new Date(now.getTime() - 86_400_000) } } })).count);
  // Housekeeping, so these small tables never grow without end: used-up sign-in
  // codes, finished rate-limit windows, unused passkey challenges, and the
  // one-time keys that make saves retry-safe (a retry comes within minutes).
  await part("cleanup-codes", async () => (await db.loginCode.deleteMany({ where: { expiresAt: { lt: new Date(now.getTime() - 86_400_000) } } })).count);
  await part("cleanup-limits", async () => (await db.rateLimit.deleteMany({ where: { resetAt: { lt: new Date(now.getTime() - 86_400_000) } } })).count);
  await part("cleanup-passkey", async () => (await db.requestKey.deleteMany({ where: { key: { startsWith: "pk:" }, createdAt: { lt: new Date(now.getTime() - 86_400_000) } } })).count);
  // Ordinary keys go after 30 days; keys of expenses added offline ("off-") are kept 400 days (src/lib/offline/key-cleanup.ts).
  await part("cleanup-keys", async () => {
    const r = await cleanOldKeys(now);
    return r.ordinary + r.offline;
  });
  // Deleted collections: gone for good after 30 days.
  await part("cleanup-collections", async () => (await db.collection.deleteMany({ where: { deletedAt: { lt: new Date(now.getTime() - 30 * 86_400_000) } } })).count);
  await part("cleanup-notes", async () => (await db.accountNote.deleteMany({ where: { createdAt: { lt: new Date(now.getTime() - 90 * 86_400_000) } } })).count);
  await part("cleanup-mail", async () => (await db.notifyLog.deleteMany({ where: { key: { startsWith: "mail-failed:" }, createdAt: { lt: new Date(now.getTime() - 30 * 86_400_000) } } })).count);
  // "Already sent" notes for one day or one month go after 60 days; one-time markers stay (src/lib/notify-cleanup.ts).
  await part("cleanup-notify", () => cleanOldNotifyLog(now));
  // Places without a photo: forgotten after a year, or once a photo exists (the privacy page says so).
  await part("cleanup-places", pruneUnknownPlaces);
  // Kept emails (only written in preview/test mode): gone after a day.
  await part("cleanup-outbox", async () => (await db.outbox.deleteMany({ where: { createdAt: { lt: new Date(now.getTime() - 86_400_000) } } })).count);
  await part("cleanup-deferred", async () => (await db.notifyLog.deleteMany({ where: { OR: [{ key: { startsWith: "daily-deferred:" } }, { key: { startsWith: "daily-started:" } }, { key: { startsWith: "daily-finished:" } }], createdAt: { lt: new Date(now.getTime() - 7 * 86_400_000) } } })).count);
  // The scrambled removal notes (no emails) go once their group is gone. Block notes never expire.
  await part("cleanup-marks", async () => (await (await import("@/lib/mark-cleanup")).cleanMarks()).removed);
  // Bill photos taken while adding an expense that was never saved: gone after a day.
  await part("cleanup-receipts", async () => (await import("@/lib/photo-store")).cleanUnsentReceipts(now));
  // Photos saved before file storage was connected move over, a few each day.
  await part("move-photos", async () => (await import("@/lib/photo-store")).movePhotosToBlob(60));
  // Groups deleted more than 30 days ago (past their restore window) are erased for good.
  // One group at a time; a group that fails is reported (the daily email) and tried again tomorrow.
  const erasedRun = await part("erase-deleted-groups", async () => {
    const r = await eraseExpiredGroups(now, 100, stop);
    if (r.failed > 0) failed.push("erase-deleted-groups");
    // Stopped for time with groups still due: listed as deferred and in the daily email, so the 30-day promise can't slip unseen.
    else if (r.stopped) { deferred.push("erase-deleted-groups"); failed.push("erase-deleted-groups (stopped early)"); }
    return r;
  });
  const groupsErased = "erased" in erasedRun ? erasedRun.erased : erasedRun;
  // The admin's email when something needs a look (failed parts, errors, emails not sent, orphan rows).
  const { sendOpsDigest } = await import("@/lib/ops-digest");
  const check = await sendOpsDigest(now, failed).catch(() => ({ sent: false, reason: "digest failed" }));
  // Written down last: when each part last got through and whether any failed (read by /api/health/jobs, the watchdog's check).
  await writeJobRun(db, now, [...mainDone, ...done.filter((p) => !failed.includes(p))], watchedFailures(failed, PART_NAMES), true);
  return Response.json({ ok: true, ...main.results, pulse, speedLogsRemoved, groupsErased, deferred, check });
}
