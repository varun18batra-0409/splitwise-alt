import { db } from "../db";
import { logEvent, type Db } from "../events";
import { claimKey, fingerprintOf, isDuplicateKey, keyState, STALE_KEY_ERROR, withRetry } from "../once";
import { GroupChanged, groupChangedText, guardGroup } from "../money-guard";
import { formatMoney, formatPercent, parseAmount, parsePercent } from "../money";
import { typedZero } from "../zero-amount";
import { BILL_TEMPLATES, addMissed, daysBefore, daysInRange, firstMonth, isStopped, monthsBetween, ordinalDay, pausedDays, periodsDue, setMissed, skipTarget } from "./bills";
import { addMonths, daysInMonth, dueKey } from "./month";
import { parsePrepaid } from "./moving";
import type { Prisma } from "@prisma/client";
import { cutAt, finishStoppedBill, parseSplit, stopWordsFor } from "./bills-db";
import { DEFAULT_TIME_ZONE, dayKey } from "../dates";
import { squareSettlersNow } from "../settling-run";
import { settlingIn, settlingSelfRefusal } from "../settling-db";
import { SETTLING_SELF } from "../settling";
import { capabilityRefusal, requireActorNow } from "../capability";

// Setting bills up and changing them (database side, checked here).

type Result = { ok: true; id: string } | { ok: false; error: string };

const SHORT_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
// A move-out share of a daily bill's month was charged at the bill's price (and for the days it came): until that month is added, these can't change.
const PRICE_LOCKED = (bill: string) => `A move-out share of this month’s ${bill} was charged at the current price, so the price, type and split can’t change until this month is added.`;
const SKIP_LOCKED = (bill: string) => `A move-out share of this month’s ${bill} was already charged, so this month can’t be skipped.`;
const STOPPED_CHANGE = (bill: string) => `${bill} has been stopped, so it can’t be changed.`;
const STOPPED_RESUME = (bill: string) => `${bill} has been stopped, so it can’t start again. Set it up again from Add a bill.`;
const PAUSED_TYPE = (bill: string) => `${bill} is paused, so its type can’t change. Start it again first.`;
const CHANGED_NOW = (bill: string) => `${bill} changed just now. Check it and try again.`;
const dayLabel = (day: string) => `${Number(day.slice(8, 10))} ${SHORT_MONTHS[Number(day.slice(5, 7)) - 1] ?? ""}`;
class BillLocked extends Error {}
class SkipRefused extends Error {}
// A refusal from requireActorNow (removed, or settling up only, as the write began): the words to show, nothing was saved.
const refusal = (err: unknown): Result | null => {
  const text = capabilityRefusal(err);
  return text ? { ok: false, error: text } : null;
};
// The split as people, not as text: the same people and amounts compare equal whatever order or spacing the JSON has.
const splitKey = (json: string) => {
  const v = parseSplit(json);
  return JSON.stringify([v.mode, [...v.ids].sort(), Object.entries(v.pct).sort(([a], [b]) => a.localeCompare(b)), Object.entries(v.amt).sort(([a], [b]) => a.localeCompare(b))]);
};

// What an edit form showed of a bill (the bill has no "changed at" time): the fields the form edits that money depends on.
// The form posts this back; the save refuses if the bill is different by then.
// Readable fields (so a refusal can say whether only the amount changed), the split as a short fingerprint.
export function billVersion(b: { nature: string; amount: number; day: number; every: number; payer: string; split: string }): string {
  return [b.nature, b.amount, b.day, b.every, b.payer || "turns", fingerprintOf("split", splitKey(b.split))].join("|");
}
// "Rent changed to ₹9,000 since…" when only the amount differs; otherwise just "changed" (type, day, payer or split).
function billMovedText(name: string, was: string, cur: string, currency: string): string {
  const [w, c] = [was.split("|"), cur.split("|")];
  const onlyAmount = w.length === 6 && c.length === 6 && w.every((x, i) => i === 1 || x === c[i]);
  // A cleared usual amount (0) is not "changed to ₹0": just "changed".
  const what = onlyAmount && /^\d{1,12}$/.test(c[1]) && Number(c[1]) > 0 ? ` to ${formatMoney(Number(c[1]), currency)}` : "";
  return `${name} changed${what} since you opened this page, so nothing was saved. Look again and save once more.`;
}

export type BillInput = {
  billId?: string; // editing
  template: string;
  name: string;
  nature: string; // fixed | varies | daily
  amount: string; // typed; for varies, optional ("usually")
  day: string; // 1–28, or 31 = last day
  payer: string; // memberId, or "turns"
  split: string; // group | equal | some | percent | amounts
  ids: string[]; // when split = some
  pct?: Record<string, string>; // when split = percent: "50" per person
  amt?: Record<string, string>; // when split = amounts: "18000" per person
  was?: string; // editing: billVersion of the bill as the form showed it (a different bill by now is refused)
  key?: string; // a new bill: the form's one-time key (a retry or double tap gives back the same bill, never a second one)
  currency?: string; // the currency the page was drawn in: the write refuses if the group's currency changed meanwhile
};

export async function saveBillFor(groupId: string, actorId: string, input: BillInput, now = new Date(), opts: { afterRead?: () => Promise<void> } = {}): Promise<Result> { // opts.afterRead: tests only
  const group = await db.group.findUnique({ where: { id: groupId }, include: { members: { orderBy: [{ createdAt: "asc" }, { id: "asc" }] } } });
  if (!group || group.deletedAt) return { ok: false, error: "This group no longer exists." };
  if (group.type === "direct") return { ok: false, error: "This is just between two people, so it has none of these extras." };
  const actor = group.members.find((m) => m.id === actorId && !m.leftAt);
  if (!actor) return { ok: false, error: "Only people in this group can set up bills." };
  // Someone settling up only can't set bills up, and is not offered as a payer or in a split (settling.ts).
  const settling = await settlingIn(db, groupId);
  if (settling.has(actorId)) return { ok: false, error: SETTLING_SELF };
  const active = group.members.filter((m) => !m.leftAt && !settling.has(m.id));

  const tpl = BILL_TEMPLATES.find((t) => t.id === input.template) ?? BILL_TEMPLATES[BILL_TEMPLATES.length - 1];
  const name = input.name.trim().replace(/\s+/g, " ").slice(0, 40) || tpl.name;
  const nature = (["fixed", "varies", "daily"] as const).find((n) => n === input.nature) ?? tpl.nature;
  const amount = input.amount.trim() ? parseAmount(input.amount, group.currency) : null;
  if (input.amount.trim() && amount === null) return { ok: false, error: "Enter the amount as a number, like 4000." };
  if (nature !== "varies" && !(amount && amount > 0)) return { ok: false, error: nature === "daily" ? "Enter the price per day." : "Enter the amount." };
  const day = Number(input.day);
  if (nature !== "daily" && !(Number.isInteger(day) && ((day >= 1 && day <= 28) || day === 31))) return { ok: false, error: "Pick the day it’s due." };
  const turns = input.payer === "turns";
  if (!turns && !active.some((m) => m.id === input.payer)) return { ok: false, error: "Pick who pays." };
  const split = (["group", "equal", "some", "percent", "amounts"] as const).find((s) => s === input.split) ?? "group";
  const ids = split === "some" ? active.filter((m) => input.ids.includes(m.id)).map((m) => m.id) : [];
  if (split === "some" && ids.length === 0) return { ok: false, error: "Pick who shares it." };
  // Unequal: a percentage or a fixed amount for each person (blank = nothing).
  const pct: Record<string, number> = {};
  const amt: Record<string, number> = {};
  if (split === "percent") {
    for (const m of active) {
      const bp = parsePercent(input.pct?.[m.id] ?? "");
      if (bp === null) return { ok: false, error: `${m.name}’s percentage isn’t a number.` };
      if (bp > 0) pct[m.id] = bp;
    }
    const sum = Object.values(pct).reduce((x, y) => x + y, 0);
    if (sum !== 10000) return { ok: false, error: `The percentages add up to ${formatPercent(sum)}. They need to add up to 100%.` };
  }
  if (split === "amounts") {
    if (nature !== "fixed") return { ok: false, error: "Fixed amounts only work for a bill that’s the same each month. Use percentages instead." };
    for (const m of active) {
      const raw = (input.amt?.[m.id] ?? "").trim();
      if (!raw || typedZero(raw)) continue; // blank or a typed zero: this person is skipped
      const v = parseAmount(raw, group.currency);
      if (v === null || v < 0) return { ok: false, error: `${m.name}’s amount isn’t a number.` };
      if (v > 0) amt[m.id] = v;
    }
    const sum = Object.values(amt).reduce((x, y) => x + y, 0);
    if (sum !== (amount ?? 0)) return { ok: false, error: `The amounts add up to ${formatMoney(sum, group.currency)}. They need to add up to ${formatMoney(amount ?? 0, group.currency)}.` };
  }

  const data = {
    name,
    category: tpl.category,
    icon: tpl.id,
    nature,
    amount: amount ?? 0,
    day: nature === "daily" ? 31 : day,
    every: tpl.every ?? 1,
    payer: turns ? "" : input.payer,
    rotation: turns ? JSON.stringify(active.map((m) => m.id)) : "[]",
    split: JSON.stringify(split === "percent" ? { mode: split, pct } : split === "amounts" ? { mode: split, amt } : { mode: split, ids }),
  };
  const money = (n: number) => formatMoney(n, group.currency);
  const when = nature === "daily" ? "added up at month end" : `on the ${ordinalDay(data.day)}`;
  const what = nature === "varies" ? "amount entered each time" : nature === "daily" ? `${money(data.amount)} a day` : money(data.amount);

  if (input.billId) {
    const existing = await db.bill.findFirst({ where: { id: input.billId, groupId, deletedAt: null } });
    if (!existing) return { ok: false, error: "That bill no longer exists." };
    if (isStopped(existing)) return { ok: false, error: STOPPED_CHANGE(existing.name) };
    await opts.afterRead?.();
    try {
      await db.$transaction(async (tx) => {
        // First: the group is still in the currency the amount was typed in (a closed group could always have its bills edited), and this person still in it.
        await guardGroup(tx, groupId, { currency: input.currency ?? group.currency, actorId, allowClosed: true });
        await requireActorNow(tx, groupId, actorId, { settling: "refuse", hold: false }); // not settling up only by now either
        // A daily bill with a move-out share charged for a month that isn't added yet: the share was worked out at today's price, type
        // and split, so those can't change until the month is added (the name and who pays still can). Read again here, in the write.
        const cur = await tx.bill.findFirst({ where: { id: existing.id, groupId, deletedAt: null } });
        if (!cur) throw new BillLocked("That bill no longer exists.");
        if (isStopped(cur)) throw new BillLocked(STOPPED_CHANGE(cur.name));
        // The bill is still exactly as the form showed it (someone else may have changed the amount, day, payer or split since).
        if (input.was !== undefined) {
          // Already exactly as this form asks (a resend of a save that went through): nothing to write, not a conflict.
          // Every stored field must match: a plain re-save also refreshes "Take turns" with people who joined since, and that must still be written.
          if (billVersion(cur) === billVersion(data) && cur.name === data.name && cur.icon === data.icon && cur.category === data.category && cur.rotation === data.rotation) return;
          if (billVersion(cur) !== input.was) throw new BillLocked(billMovedText(cur.name, input.was, billVersion(cur), group.currency));
        }
        // A paused daily bill keeps its days from the pause worked out from the pause day: turning it into another kind would lose them.
        if (cur.paused && cur.nature === "daily" && data.nature !== "daily") throw new BillLocked(PAUSED_TYPE(cur.name));
        if (cur.nature === "daily" && (data.amount !== cur.amount || data.nature !== cur.nature || splitKey(data.split) !== splitKey(cur.split))) {
          const periods = Object.entries(parsePrepaid(cur.prepaid)).filter(([, list]) => list.length);
          if (periods.length) {
            const runs = await tx.billRun.findMany({ where: { billId: cur.id }, select: { period: true, status: true } });
            if (periods.some(([period]) => { const run = runs.find((r) => r.period === period); return !run || run.status === "waiting"; })) throw new BillLocked(PRICE_LOCKED(cur.name));
          }
        }
        await tx.bill.update({ where: { id: existing.id }, data });
        await logEvent(tx, { groupId, actorId, kind: "bill_changed", text: `changed the bill ${name} (${what}, ${when})` });
      });
    } catch (err) {
      if (err instanceof BillLocked) return { ok: false, error: err.message };
      if (err instanceof GroupChanged) return { ok: false, error: groupChangedText(err) };
      const refused = refusal(err);
      if (refused) return refused;
      throw err;
    }
    return { ok: true, id: existing.id };
  }

  const tz = DEFAULT_TIME_ZONE;
  const startMonth = firstMonth(data.day, nature, now, tz);
  // The same form sent twice (a double tap, or a retry after a lost reply) is one bill: the key is claimed in the same write as the bill.
  const fp = fingerprintOf("bill-new", groupId, data.name, data.nature, data.amount, data.day, data.payer, data.split);
  const ks = await keyState(input.key, fp);
  if (ks.state === "stale") return { ok: false, error: STALE_KEY_ERROR };
  if (ks.state === "done") return { ok: true, id: ks.result };
  await opts.afterRead?.();
  try {
    const bill = await withRetry(() => db.$transaction(async (tx) => {
      await guardGroup(tx, groupId, { currency: input.currency ?? group.currency, actorId, allowClosed: true });
      await requireActorNow(tx, groupId, actorId, { settling: "refuse", hold: false });
      // A daily bill set up mid-month counts only from today: earlier days are marked as not come.
      const missed = nature === "daily" ? daysBefore(startMonth, dayKey(now, tz)) : "{}";
      const b = await tx.bill.create({ data: { ...data, groupId, startMonth, tz, createdById: actorId, missed } });
      await claimKey(tx, input.key, b.id, fp); // a second request with this key fails here and rolls the whole bill back
      await logEvent(tx, { groupId, actorId, kind: "bill_added", text: `set up ${name} (${what}, ${when})` });
      return b;
    }));
    return { ok: true, id: bill.id };
  } catch (err) {
    if (err instanceof GroupChanged) return { ok: false, error: groupChangedText(err) };
    const refused = refusal(err);
    if (refused) return refused;
    if (isDuplicateKey(err)) {
      // Another request with this key won the race: give back its bill.
      const again = await keyState(input.key, fp);
      if (again.state === "done") return { ok: true, id: again.result };
      return { ok: false, error: STALE_KEY_ERROR };
    }
    throw err;
  }
}

// Skip this month, pause, resume or stop a bill.
export async function billCommand(groupId: string, actorId: string, billId: string, command: string, now = new Date(), opts: { afterRead?: () => Promise<void>; period?: string } = {}): Promise<Result> {
  const r = await billCommandOnce(groupId, actorId, billId, command, now, opts);
  // Skipping or stopping a month can end the reason to keep someone settling at exactly 0 (an unbilled month that was to charge them).
  if (r.ok) await squareSettlersNow(groupId).catch(() => undefined);
  return r;
}

async function billCommandOnce(groupId: string, actorId: string, billId: string, command: string, now = new Date(), opts: { afterRead?: () => Promise<void>; period?: string } = {}): Promise<Result> {
  const bill = await db.bill.findFirst({ where: { id: billId, groupId, deletedAt: null }, include: { group: { include: { members: true } } } });
  if (!bill) return { ok: false, error: "That bill no longer exists." };
  if (!bill.group.members.some((m) => m.id === actorId && !m.leftAt)) return { ok: false, error: "Only people in this group can change bills." };
  const noSettling = await settlingSelfRefusal(db, groupId, actorId);
  if (noSettling) return { ok: false, error: noSettling };
  if (command === "skip") {
    // Skip exactly the month the form named (the oldest waiting month, else the next coming one, as the page showed). Called without a
    // month (older callers), it works out the same month itself.
    const target = opts.period !== undefined ? opts.period : skipTarget(bill, await db.billRun.findMany({ where: { billId }, select: { period: true, status: true, reason: true } }), now);
    if (!target || !/^\d{4}-(0[1-9]|1[0-2])$/.test(target)) return { ok: false, error: "There’s no coming month to skip." };
    const period: string = target;
    // A daily bill's month that already has a move-out share charged can't be skipped (the share would be left with no month-end bill).
    // Read again inside the write (a move-out can commit a charge in the gap), never from the first look.
    const charged = async (tx: Prisma.TransactionClient) => {
      const now2 = await tx.bill.findUnique({ where: { id: billId }, select: { nature: true, prepaid: true } });
      return Boolean(now2 && now2.nature === "daily" && (parsePrepaid(now2.prepaid)[period] ?? []).length > 0);
    };
    // The first month from this one that the bill comes round in (a bill every 2 months comes in its own months).
    const comesIn = (p: string) => p >= bill.startMonth && monthsBetween(bill.startMonth, p) % Math.max(1, bill.every) === 0 && (!bill.endMonth || p <= bill.endMonth);
    await opts.afterRead?.();
    // Only that month, and only if it is still as it was: waiting becomes skipped; a month with no row gets a skipped row; anything else
    // (added, being added, already skipped, taken by the daily job in the gap) is refused and nothing is logged.
    let done: "ok" | "quiet" | "charged" | "added" | "none";
    try {
      done = await withRetry(() => db.$transaction(async (tx) => {
        await requireActorNow(tx, groupId, actorId, { settling: "refuse" }); // first: still in the group, not settling up only
        if (await charged(tx)) return "charged" as const;
        const row = await tx.billRun.findUnique({ where: { billId_period: { billId, period } } });
        if (row) {
          if (row.status === "waiting" && row.reason === "deleted") return "none" as const; // waiting because its expense was deleted: not skipped here
          // Already skipped by a person (a double tap or a resend): nothing more to write or tell. A month skipped by the job itself
          // (paused, no days…) is not a person's skip: it goes on as before.
          if (row.status === "skipped" && row.reason === "skipped") return "quiet" as const;
          // "covered" keeps a move-out charge locked for that month: never rewrite it (a repeat Skip there is simply quiet).
          if (row.status === "skipped" && row.reason === "covered") return "quiet" as const;
          if (row.status !== "waiting" && row.status !== "skipped") return "added" as const;
          if (row.status === "waiting") {
            const c = await tx.billRun.updateMany({ where: { id: row.id, status: "waiting" }, data: { status: "skipped", reason: "skipped" } });
            if (c.count !== 1) return "added" as const;
          } else {
            // Skipped by the job itself (paused, no days, covered): now a person's skip too, so a second tap is quiet.
            await tx.billRun.updateMany({ where: { id: row.id, status: "skipped" }, data: { reason: "skipped" } });
          }
        } else {
          // A stopped bill only has a waiting month left to skip: its last month must not be skipped away. A paused daily bill still has the
          // month it was paused in to add: skipping it would lose the days used before the pause.
          if (isStopped(bill) || (bill.paused && bill.nature === "daily")) return "none" as const;
          if (!comesIn(period) || period < dayKey(now, bill.tz || DEFAULT_TIME_ZONE).slice(0, 7)) return "none" as const;
          try {
            await tx.billRun.create({ data: { billId, period, status: "skipped", reason: "skipped" } });
          } catch (err) {
            if (isDuplicateKey(err)) throw new SkipRefused(); // the daily job took this month in the gap
            throw err;
          }
        }
        // Read it back: only a month that now says "skipped" counts (nothing is rolled forward on a guess).
        const back = await tx.billRun.findUnique({ where: { billId_period: { billId, period } }, select: { status: true } });
        if (back?.status !== "skipped") throw new SkipRefused();
        // The Activity line is written in this same step (a busy-retry after the save can't lose it, and a refusal writes none).
        await logEvent(tx, { groupId, actorId, kind: "bill_changed", text: `skipped ${bill.name} this time` });
        return "ok" as const;
      }));
    } catch (err) {
      const refused = refusal(err);
      if (refused) return refused;
      if (!(err instanceof SkipRefused)) throw err;
      done = "added";
    }
    if (done === "charged") return { ok: false, error: SKIP_LOCKED(bill.name) };
    if (done === "quiet") return { ok: true, id: billId };
    if (done === "none") return { ok: false, error: "There’s no coming month to skip." };
    if (done === "added") return { ok: false, error: `${bill.name} was just added, so it wasn’t skipped. You’ll find it in Activity.` };
    await finishStoppedBill(billId, now).catch(() => false); // skipping the last waiting month of a stopped bill finishes it
    return { ok: true, id: billId }; // (its Activity line was written above)
  } else if (command === "pause") {
    // Nothing is charged now: the days so far are added with the monthly bill on the 1st (see periodsDue).
    // Already paused (a double tap, or a second phone): nothing to change and nothing to write.
    if (bill.paused) return { ok: true, id: billId };
    const from = await cutAt(bill, now);
    const words = bill.nature === "daily" ? await stopWordsFor(billId, now) : null; // worked out as the pause would cut it
    await opts.afterRead?.();
    try {
      const claimed = await db.$transaction(async (tx) => {
        await requireActorNow(tx, groupId, actorId, { settling: "refuse" });
        const done = await tx.bill.updateMany({ where: { id: billId, deletedAt: null, paused: false, prepaid: bill.prepaid }, data: { paused: true, pausedAt: from } });
        if (done.count !== 1) {
          // Someone paused it (or stopped it) in the gap: paused already is a quiet success; anything else changed under us.
          const now2 = await tx.bill.findFirst({ where: { id: billId, deletedAt: null }, select: { paused: true } });
          return now2?.paused ? ("already" as const) : ("changed" as const);
        }
        // The history line is written in this same step (a refusal writes none).
        await logEvent(tx, { groupId, actorId, kind: "bill_changed", text: `paused ${bill.name}`, ...(words ? { details: [words.words.pausedNote] } : {}) });
        return "ok" as const;
      });
      if (claimed === "changed") return { ok: false, error: CHANGED_NOW(bill.name) };
    } catch (err) {
      const refused = refusal(err);
      if (refused) return refused;
      throw err;
    }
    return { ok: true, id: billId };
  } else if (command === "resume") {
    if (isStopped(bill)) return { ok: false, error: STOPPED_RESUME(bill.name) };
    // Already running (a double tap, or a second phone): nothing to change and nothing to write.
    if (!bill.paused) return { ok: true, id: billId };
    // What came round while it was paused isn't charged afterwards: a monthly
    // bill skips the months it fell due in; a daily one counts those days as not come.
    const today = dayKey(now, bill.tz);
    const from = bill.pausedAt ? dayKey(bill.pausedAt, bill.tz) : "";
    await opts.afterRead?.();
    let claimed: "ok" | "already" | "changed";
    try {
      claimed = await db.$transaction(async (tx) => {
        await requireActorNow(tx, groupId, actorId, { settling: "refuse" }); // first: nothing below is written for someone removed or settling
        // Only if the bill is still exactly as it was read (a stop or a second start-again in the gap changes it once).
        const mine = await tx.bill.updateMany({ where: { id: billId, deletedAt: null, paused: true, pausedAt: bill.pausedAt, endMonth: "" }, data: { paused: false, pausedAt: null } });
        if (mine.count !== 1) {
          const now2 = await tx.bill.findFirst({ where: { id: billId, deletedAt: null }, select: { paused: true, endMonth: true } });
          return now2 && !now2.paused && !now2.endMonth ? ("already" as const) : ("changed" as const); // someone started it again first: quiet
        }
        let missed = (await tx.bill.findUnique({ where: { id: billId }, select: { missed: true } }))?.missed ?? bill.missed;
        if (bill.nature === "daily") {
          // The days from the pause to today count as not come, for last month and this month; and for the pause month too if its bill is
          // still waiting (the pause cut those days from it, and with the pause day gone they have to be written down).
          const months = [addMonths(today.slice(0, 7), -1), today.slice(0, 7)];
          const pauseMonth = from.slice(0, 7);
          if (from && !months.includes(pauseMonth) && (await tx.billRun.findUnique({ where: { billId_period: { billId, period: pauseMonth } }, select: { status: true } }))?.status === "waiting") months.unshift(pauseMonth);
          if (from) for (const p of months) missed = addMissed(missed, p, daysInRange(p, from, today));
        } else {
          for (const period of periodsDue({ ...bill, paused: false }, now)) {
            if (from && dueKey(period, bill.day >= 31 ? "last" : bill.day) < from) continue;
            await tx.billRun.upsert({ where: { billId_period: { billId, period } }, create: { billId, period, status: "skipped", reason: "paused" }, update: {} });
          }
        }
        await tx.bill.update({ where: { id: billId }, data: { missed } });
        await logEvent(tx, { groupId, actorId, kind: "bill_changed", text: `started ${bill.name} again` });
        return "ok" as const;
      });
    } catch (err) {
      const refused = refusal(err);
      if (refused) return refused;
      throw err;
    }
    if (claimed === "changed") return { ok: false, error: CHANGED_NOW(bill.name) };
    return { ok: true, id: billId };
  } else if (command === "stop") {
    // A stop is a pause with an end month: nothing is charged now, and the bill goes once nothing is left to add (finishStoppedBill).
    // Already stopped (a double tap, or a second phone): nothing to change and nothing to write.
    if (isStopped(bill)) return { ok: true, id: billId };
    // A paused daily bill with no pause day has no days to add (writing "now" would make the paused days chargeable). It becomes stopped
    // as it is, and goes at once unless an earlier month is still waiting: then it stays until that month is added or skipped.
    const noDay = bill.paused && !bill.pausedAt && bill.nature === "daily";
    const at = bill.pausedAt ?? (await cutAt(bill, now));
    const words = !noDay && bill.nature === "daily" ? await stopWordsFor(billId, now) : null;
    await opts.afterRead?.();
    try {
      const claimed = await db.$transaction(async (tx) => {
        await requireActorNow(tx, groupId, actorId, { settling: "refuse" });
        const done = noDay
          ? await tx.bill.updateMany({ where: { id: billId, deletedAt: null, paused: true, pausedAt: null, endMonth: "" }, data: { endMonth: dayKey(now, bill.tz || DEFAULT_TIME_ZONE).slice(0, 7) } })
          : await tx.bill.updateMany({
              where: { id: billId, deletedAt: null, paused: bill.paused, pausedAt: bill.pausedAt, endMonth: "", prepaid: bill.prepaid },
              data: { paused: true, pausedAt: at, endMonth: dayKey(at, bill.tz || DEFAULT_TIME_ZONE).slice(0, 7) },
            });
        if (done.count !== 1) {
          const now2 = await tx.bill.findFirst({ where: { id: billId, deletedAt: null }, select: { endMonth: true } });
          return now2?.endMonth ? ("already" as const) : ("changed" as const); // someone stopped it first: quiet
        }
        await logEvent(tx, { groupId, actorId, kind: "bill_changed", text: `stopped ${bill.name}`, ...(words ? { details: [words.words.stoppedNote] } : {}) });
        return "ok" as const;
      });
      if (claimed === "changed") return { ok: false, error: CHANGED_NOW(bill.name) };
      if (claimed === "ok") await finishStoppedBill(billId, now);
    } catch (err) {
      const refused = refusal(err);
      if (refused) return refused;
      throw err;
    }
    return { ok: true, id: billId };
  } else return { ok: false, error: "Unknown action." };
}

// Daily bill calendar: set a day to "didn't come" (missed: true) or "came after all" (missed: false). The request says what it wants, not
// "flip it", so the same request sent twice (a double tap, a resend) gives the same answer. A day already in that state saves nothing.
// The month it already is somewhere on earth: UTC+14 (Kiritimati) is the furthest ahead of UTC.
export function latestMonthNow(now: Date): string {
  return new Date(now.getTime() + 14 * 3_600_000).toISOString().slice(0, 7);
}

export async function setMissedDayFor(groupId: string, actorId: string, billId: string, period: string, day: number, missed: boolean, opts: { afterRead?: () => Promise<void>; now?: Date } = {}): Promise<Result> {
  const bill = await db.bill.findFirst({ where: { id: billId, groupId, deletedAt: null, nature: "daily" }, include: { group: { include: { members: true } } } });
  if (!bill) return { ok: false, error: "That bill no longer exists." };
  if (!bill.group.members.some((m) => m.id === actorId && !m.leftAt)) return { ok: false, error: "Only people in this group can change bills." };
  const noSettling = await settlingSelfRefusal(db, groupId, actorId);
  if (noSettling) return { ok: false, error: noSettling };
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(period) || !Number.isInteger(day) || day < 1 || day > daysInMonth(period)) return { ok: false, error: "That day isn’t valid." };
  // Only a month the bill can have: from the month it started up to this month. "This month" is the latest month anywhere on earth
  // right now (UTC+14), so a flatmate east of the bill's time zone who already sees the new month on their calendar isn't refused;
  // a made-up month further ahead would push real months out of the three kept.
  if (period < bill.startMonth || period > latestMonthNow(opts.now ?? new Date())) return { ok: false, error: "That day isn’t valid." };
  await opts.afterRead?.();
  // Compare and set: the new list is written only if the bill's list is still the one it was worked out from, and the
  // month still isn't added. If another tap got in first (a second phone, a double tap), read again and apply this
  // request on top of theirs, so neither day is lost.
  for (let tries = 0; tries < 6; tries++) {
    let done: "added" | "saved" | "moved" | { locked: string };
    try {
      done = await withRetry(() => db.$transaction(async (tx) => {
        // First: this person is still in the group and not settling up only (nothing below is written otherwise).
        await requireActorNow(tx, groupId, actorId, { settling: "refuse" });
        // Only months not added yet can change.
        if (await tx.billRun.findUnique({ where: { billId_period: { billId, period } } })) return "added" as const;
        // The days up to a leaver's last day were charged to them when they moved out: those days can't change (read again here, in the write).
        const now = await tx.bill.findFirst({ where: { id: billId, groupId, deletedAt: null, nature: "daily" }, select: { name: true, prepaid: true, paused: true, pausedAt: true, endMonth: true, tz: true, nature: true, missed: true } });
        if (!now) return "moved" as const;
        // The days a pause or stop cuts off are not counted: tapping one would change nothing.
        if (pausedDays(now, period).includes(day) && now.pausedAt) {
          const from = dayLabel(dayKey(now.pausedAt, now.tz || DEFAULT_TIME_ZONE));
          return { locked: now.endMonth ? `${now.name} stopped on ${from}, so days from then aren’t counted.` : `${now.name} is paused from ${from}, so days from then aren’t counted.` };
        }
        for (const x of parsePrepaid(now.prepaid)[period] ?? []) {
          if (x.d && day > Number(x.d.slice(8, 10))) continue;
          const who = (await tx.member.findUnique({ where: { id: x.m }, select: { name: true } }))?.name ?? "Someone";
          return { locked: x.d ? `${who}’s share of ${now.name} up to ${Number(x.d.slice(8, 10))} ${SHORT_MONTHS[Number(x.d.slice(5, 7)) - 1] ?? ""} was charged when they moved out, so those days can’t change.` : `${who}’s share of ${now.name} was charged when they moved out, so those days can’t change.` };
        }
        // Already as asked (a resend, or someone else marked the same day): saved, nothing to write.
        const next = setMissed(now.missed, period, day, missed);
        if (next === now.missed) return "saved" as const;
        const set = await tx.bill.updateMany({ where: { id: billId, deletedAt: null, missed: now.missed, prepaid: now.prepaid, paused: now.paused, pausedAt: now.pausedAt }, data: { missed: next } });
        return set.count === 1 ? ("saved" as const) : ("moved" as const);
      }));
    } catch (err) {
      const refused = refusal(err);
      if (refused) return refused;
      throw err;
    }
    if (typeof done === "object") return { ok: false, error: done.locked };
    if (done === "added") return { ok: false, error: "That month has already been added." };
    if (done === "saved") return { ok: true, id: billId };
    const fresh = await db.bill.findFirst({ where: { id: billId, groupId, deletedAt: null, nature: "daily" }, select: { id: true } });
    if (!fresh) return { ok: false, error: "That bill no longer exists." };
  }
  return { ok: false, error: "That bill is changing right now. Try again in a moment." };
}

// Settings → "Reminders and settling up".
export async function saveSettleRulesFor(
  groupId: string,
  actorId: string,
  input: { reminders: boolean; settleDay: number; settleMin: string },
  opts?: { dryRun?: boolean; tx?: Db; afterRead?: () => Promise<void> },
): Promise<{ ok: true } | { ok: false; error: string }> {
  const c = opts?.tx ?? db;
  const group = await c.group.findUnique({ where: { id: groupId }, include: { members: true } });
  if (!group || group.deletedAt) return { ok: false, error: "This group no longer exists." };
  if (!group.members.some((m) => m.id === actorId && !m.leftAt)) return { ok: false, error: "Only people in this group can change this." };
  const noSettling = await settlingSelfRefusal(c, groupId, actorId);
  if (noSettling) return { ok: false, error: noSettling };
  const day = Number.isInteger(input.settleDay) && ((input.settleDay >= 1 && input.settleDay <= 28) || input.settleDay === 31) ? input.settleDay : 0;
  const min = input.settleMin.trim() ? parseAmount(input.settleMin, group.currency) : 0;
  if (min === null || min < 0) return { ok: false, error: "Enter the smallest amount as a number, like 50." };
  const reminders = group.type === "home" ? input.reminders : false;
  const changes: string[] = [];
  if (reminders !== group.reminders) changes.push(reminders ? "Reminders on" : "Reminders off");
  if (day !== group.settleDay) changes.push(day ? `Settle-up day: the ${ordinalDay(day)}` : "No settle-up day");
  if (min !== group.settleMin) changes.push(min ? `Leave out payments under ${formatMoney(min, group.currency)}` : "Show every payment");
  if (!changes.length || opts?.dryRun) return { ok: true };
  const write = async (tx: Db) => {
    await requireActorNow(tx, groupId, actorId, { settling: "refuse" }); // first: still in the group, not settling up only
    await tx.group.update({ where: { id: groupId }, data: { reminders, settleDay: day, settleMin: min } });
    await logEvent(tx, { groupId, actorId, kind: "bill_changed", text: "changed how the group settles up", details: changes });
  };
  await opts?.afterRead?.();
  try {
    if (opts?.tx) await write(opts.tx);
    else await db.$transaction(write);
  } catch (err) {
    // Inside the one Save the answer goes back to it (it stops and everything rolls back); on its own nothing was written.
    const text = capabilityRefusal(err);
    if (text) return { ok: false, error: text };
    throw err;
  }
  return { ok: true };
}
