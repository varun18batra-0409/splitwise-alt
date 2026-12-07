import { afterAll, describe, expect, it, vi } from "vitest";

// Review 4 (December): the outside reviewer's reproductions (R01-R09), turned from "this is what goes wrong" into "this is what must happen".
// Every number is worked by hand (paise). After every money step checkBooks runs: each expense's shares add up to its amount, the balances
// add up to 0, and everyone who has left is at exactly 0. R02, R04 and R05 are todo: they belong to decisions not made yet (L04, L07).
//
// The story (A, B, C with accounts; A pays the rent, B pays the milk) is the one in tests/settling-only-db.test.ts:
//   Start of Nov: A +2,000,000, B -1,000,000, C -1,000,000. C moves out 10 Nov and pays A 620,000; A says "Not received":
//   A +1,800,000, B -1,180,000, C -620,000 and C is settling up only.

const state = vi.hoisted(() => ({ cookie: "" }));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (n: string) => (n === "sw_me" && state.cookie ? { value: state.cookie } : undefined), set: () => undefined, delete: () => undefined }),
  headers: async () => new Headers({ host: "loopin.test", "x-forwarded-for": "10.98.4.1" }),
}));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`NEXT_REDIRECT ${url}`);
  },
  RedirectType: { replace: "replace", push: "push" },
  notFound: () => {
    throw new Error("NEXT_NOT_FOUND");
  },
}));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined, revalidateTag: () => undefined }));
vi.mock("next/server", async (orig) => ({ ...(await orig<typeof import("next/server")>()), after: () => undefined }));
vi.mock("react", async (orig) => ({ ...(await orig<typeof import("react")>()), cache: <T,>(f: T) => f }));

const { db } = await import("@/lib/db");
const { eraseGroups } = await import("@/lib/purge");
const { moveOut, moveBackInFor } = await import("@/lib/home/moving-db");
const { saveBillFor } = await import("@/lib/home/bill-setup");
const { saveBudgetsFor } = await import("@/lib/home/budgets-db");
const { BUDGET_CATEGORIES } = await import("@/lib/home/budgets");
const { setTripDates, updateSharing } = await import("@/lib/group-setup");
const { saveAllSettings } = await import("@/lib/settings-save");
const { runBillsForGroup } = await import("@/lib/home/bills-db");
const { billCommand, setMissedDayFor, saveSettleRulesFor, latestMonthNow } = await import("@/lib/home/bill-setup");
const { parseMissedChoice, setMissed } = await import("@/lib/home/bills");
const { rejectPayment } = await import("@/lib/payment-ok");
const { recordPaymentCore } = await import("@/lib/pay-record");
const { settlingIn } = await import("@/lib/settling-db");
const { SETTLING_SELF } = await import("@/lib/settling");
const { changeGroupCurrency, updateGroupBasics } = await import("@/lib/group-changes");
const { keepSquareAtZero } = await import("@/lib/rebase");
const { keepSquareAtZeroReference } = await import("./helpers/rebase-reference");
const { allocateByWeights } = await import("@/lib/split");
const { payersJson } = await import("@/lib/payers");
const { checkBooks } = await import("./helpers/money-invariants");

const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
const groupIds: string[] = [];
const accountIds: string[] = [];
let n = 0;
afterAll(async () => {
  await eraseGroups(groupIds);
  await db.account.deleteMany({ where: { id: { in: accountIds } } });
});
const at = (day: string) => new Date(`${day}T06:00:00Z`); // 11:30 in India that day
const key = () => `r4-${stamp}-${++n}-abcdefgh`;
const LAST = "2026-11-10T12:00:00.000Z";
const shareMap = (e: { shares: { memberId: string; amount: number }[] }) => Object.fromEntries(e.shares.map((s) => [s.memberId, s.amount]));
const GONE = "You're no longer in this group, so nothing was saved.";
const DEC = at("2026-12-10"); // "today" for the December calendar tests (a month can only be marked up to this month)

type Opts = { milk?: boolean; rent?: boolean };
// A flat of A, B and C. Start of Nov as in the story. `rent` / `milk` switch the two bills on.
async function flat(label: string, o: Opts = {}) {
  const tag = `${label}-${Math.random().toString(36).slice(2, 7)}`;
  const accs = await Promise.all(["A", "B", "C"].map((nm) => db.account.create({ data: { email: `r4-${nm}-${tag}-${stamp}@example.test`, name: nm } })));
  accountIds.push(...accs.map((x) => x.id));
  const g = await db.group.create({
    data: {
      name: `Flat ${tag}`, type: "home", currency: "INR", inviteCode: `r4-${tag}-${stamp}`,
      members: { create: accs.map((x, i) => ({ name: x.name, accountId: x.id, splitWeight: 100, createdAt: new Date(2026, 0, i + 1), claimedAt: new Date(2026, 0, i + 1) })) },
    },
    include: { members: true },
  });
  groupIds.push(g.id);
  const id = (nm: string) => g.members.find((m) => m.name === nm)!.id;
  const [a, b, c] = [id("A"), id("B"), id("C")];
  const spend = (description: string, amount: number, paidById: string, spentAt: string, category = "other") =>
    db.expense.create({
      data: {
        groupId: g.id, description, category, amount, paidById, createdById: paidById, splitType: "equal", forMode: "everyone",
        originalAmount: amount, originalCurrency: "INR", baseCurrency: "INR", convertedAmount: amount, spentAt: new Date(`${spentAt}T12:00:00Z`),
        shares: { create: [a, b, c].map((m) => ({ memberId: m, amount: amount / 3 })) },
      },
    });
  await spend("Groceries", 1_200_000, a, "2026-10-20");
  let rentBillId = "";
  if (o.rent !== false) {
    const rentExpense = await spend("Rent", 1_800_000, a, "2026-11-01");
    const rent = await db.bill.create({ data: { groupId: g.id, name: "Rent", category: "other", nature: "fixed", amount: 1_800_000, day: 1, startMonth: "2026-11", payer: a, split: JSON.stringify({ mode: "group" }), tz: "Asia/Kolkata" } });
    await db.billRun.create({ data: { billId: rent.id, period: "2026-11", status: "added", expenseId: rentExpense.id } });
    rentBillId = rent.id;
  }
  let milkBillId = "";
  if (o.milk !== false) {
    milkBillId = (await db.bill.create({ data: { groupId: g.id, name: "Milk", category: "groceries", nature: "daily", amount: 6000, startMonth: "2026-11", payer: b, split: JSON.stringify({ mode: "equal" }), tz: "Asia/Kolkata" } })).id;
  }
  const rows = (kind: string) => db.groupEvent.findMany({ where: { groupId: g.id, kind }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
  const events = () => db.groupEvent.count({ where: { groupId: g.id } });
  const live = () => db.expense.findMany({ where: { groupId: g.id, deletedAt: null }, include: { shares: true }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
  const nets = async () => {
    const x = await checkBooks(g.id);
    return [x[a], x[b], x[c]];
  };
  const row = (m: string) => db.member.findUniqueOrThrow({ where: { id: m } });
  const group = () => db.group.findUniqueOrThrow({ where: { id: g.id } });
  const bill = (billId: string) => db.bill.findUniqueOrThrow({ where: { id: billId } });
  return { gid: g.id, name: g.name, a, b, c, rentBillId, milkBillId, rows, events, live, nets, row, group, bill };
}
type Flat = Awaited<ReturnType<typeof flat>>;

// 10 Nov: B marks C as moved out; C pays A 620,000 and A is asked. 22 Nov: A says "Not received", so C is back, settling up only.
async function toSettling(f: Flat) {
  expect(await f.nets()).toEqual([2_000_000, -1_000_000, -1_000_000]);
  const out = await moveOut(f.gid, f.b, { leaverId: f.c, lastDay: "2026-11-10", addDaily: true, requestKey: key() }, at("2026-11-10"));
  expect(out).toMatchObject({ ok: true });
  expect(await f.nets()).toEqual([1_180_000, -1_180_000, 0]);
  const pay = await db.payment.findFirstOrThrow({ where: { groupId: f.gid, fromId: f.c, toId: f.a, deletedAt: null } });
  expect([pay.amount, pay.needsOk]).toEqual([620_000, true]);
  const rent = (await f.live()).find((e) => e.description === "Rent")!;
  expect(shareMap(rent)).toEqual({ [f.a]: 800_000, [f.b]: 800_000, [f.c]: 200_000 });
  expect((await rejectPayment(pay.id, f.a)).ok).toBe(true);
  expect((await f.row(f.c)).leftAt).toBeNull();
  expect(await f.nets()).toEqual([1_800_000, -1_180_000, -620_000]);
  return pay;
}

// Seeds `who` as settling up only (the way the app writes it: a move-out line, then a bring-back line with the hidden flag).
async function seedSettling(gid: string, actor: string, who: string) {
  await db.groupEvent.create({ data: { groupId: gid, actorId: actor, kind: "member_left", text: "moved out", createdAt: at("2026-11-10"), undo: JSON.stringify({ type: "member_set", memberId: who, data: { leftAt: null }, moveOut: {} }) } });
  await db.groupEvent.create({ data: { groupId: gid, actorId: actor, kind: "member_rejoined", text: "brought back", createdAt: at("2026-11-22"), undo: JSON.stringify({ type: "member_set", memberId: who, settling: true, data: { leftAt: LAST } }) } });
}
// The gap between a check and the write: this person is removed.
const removeInGap = (f: Flat, who: string) => async () => {
  await db.member.update({ where: { id: who }, data: { leftAt: at("2026-12-02"), removedAt: at("2026-12-02"), removedById: f.a } });
};
// The gap: this person is brought back as "settling up only".
const settleInGap = (f: Flat, who: string) => async () => {
  await seedSettling(f.gid, f.a, who);
};

describe("L01: someone settling up only can't mark another person as moved back in", () => {
  it("R01 two settling people can't restore one another; a full member can, once", async () => {
    const f = await flat("mutual");
    await toSettling(f);
    await seedSettling(f.gid, f.a, f.b);
    expect([...(await settlingIn(db, f.gid)).keys()].sort()).toEqual([f.b, f.c].sort());
    const joinedB = (await f.row(f.b)).joinedFrom;
    const joinedC = (await f.row(f.c)).joinedFrom;
    const lines = (await f.rows("member_rejoined")).length;
    expect(await moveBackInFor(f.gid, f.c, f.b, at("2026-12-02"))).toEqual({ ok: false, error: SETTLING_SELF });
    expect(await moveBackInFor(f.gid, f.b, f.c, at("2026-12-02"))).toEqual({ ok: false, error: SETTLING_SELF });
    expect([...(await settlingIn(db, f.gid)).keys()].sort()).toEqual([f.b, f.c].sort());
    expect((await f.row(f.b)).joinedFrom).toEqual(joinedB);
    expect((await f.row(f.c)).joinedFrom).toEqual(joinedC);
    expect((await f.rows("member_rejoined")).length).toBe(lines);
    // A is a full member: A marks C, once.
    const first = await moveBackInFor(f.gid, f.a, f.c, at("2026-12-02"));
    expect(first).toMatchObject({ ok: true });
    expect((await f.rows("member_rejoined")).length).toBe(lines + 1);
    expect([...(await settlingIn(db, f.gid)).keys()]).toEqual([f.b]);
    // A's second tap is a quiet success: no second line.
    expect(await moveBackInFor(f.gid, f.a, f.c, at("2026-12-02"))).toEqual({ ok: true });
    expect((await f.rows("member_rejoined")).length).toBe(lines + 1);
    // Nothing about money moved: only B is seeded as settling, balances are as in the story.
    expect(await f.nets()).toEqual([1_800_000, -1_180_000, -620_000]);
  });

  it("a settling person who is brought back between the look and the write is refused, nothing written", async () => {
    const f = await flat("l01-gap");
    await toSettling(f);
    const lines = (await f.rows("member_rejoined")).length;
    // B was a full member when B looked; B becomes settling in the gap (C is the settling person being marked).
    const r = await moveBackInFor(f.gid, f.b, f.c, at("2026-12-02"), { afterRead: settleInGap(f, f.b) });
    expect(r).toEqual({ ok: false, error: SETTLING_SELF });
    expect((await f.rows("member_rejoined")).length).toBe(lines + 1); // only the seeded bring-back line of B
    expect([...(await settlingIn(db, f.gid)).keys()].sort()).toEqual([f.b, f.c].sort());
  });
});

describe("L02: the person is checked again inside the save", () => {
  it("R03 removed while a currency change is saving: refused, nothing changed", async () => {
    const f = await flat("currency-race", { rent: false, milk: false });
    // C's fixture share is made zero first, so removing C is a valid zero-balance state.
    await db.expenseShare.updateMany({ where: { expense: { groupId: f.gid }, memberId: f.c }, data: { amount: 0 } });
    await db.expenseShare.updateMany({ where: { expense: { groupId: f.gid }, memberId: f.b }, data: { amount: 800_000 } });
    const events = await f.events();
    const r = await changeGroupCurrency(f.gid, f.c, "USD", "0.01", { afterRead: removeInGap(f, f.c) });
    expect(r).toEqual({ ok: false, error: GONE });
    expect((await f.group()).currency).toBe("INR");
    expect((await f.rows("currency_changed")).length).toBe(0);
    expect(await f.events()).toBe(events);
    const groceries = (await f.live())[0];
    expect(shareMap(groceries)).toEqual({ [f.a]: 400_000, [f.b]: 800_000, [f.c]: 0 });
    expect(Object.values(await checkBooks(f.gid, { legacy: [f.c] })).reduce((x, y) => x + y, 0)).toBe(0);
  });

  it("R06 removed while Skip is saving: refused, no run row, no line", async () => {
    const f = await flat("skip-race");
    for (const e of await f.live()) {
      const c = e.shares.find((s) => s.memberId === f.c)!;
      await db.expenseShare.updateMany({ where: { expenseId: e.id, memberId: f.b }, data: { amount: { increment: c.amount } } });
      await db.expenseShare.updateMany({ where: { expenseId: e.id, memberId: f.c }, data: { amount: 0 } });
    }
    await checkBooks(f.gid);
    const events = await f.events();
    const r = await billCommand(f.gid, f.c, f.rentBillId, "skip", at("2026-11-25"), { period: "2026-12", afterRead: removeInGap(f, f.c) });
    expect(r).toEqual({ ok: false, error: GONE });
    expect(await db.billRun.findUnique({ where: { billId_period: { billId: f.rentBillId, period: "2026-12" } } })).toBeNull();
    expect(await db.groupEvent.count({ where: { groupId: f.gid, text: { contains: "skipped Rent" } } })).toBe(0);
    expect(await f.events()).toBe(events);
  });

  it("removed while Pause, Start again or Stop is saving: refused, the bill and the history are as they were", async () => {
    const f = await flat("pause-race");
    const before = await f.bill(f.milkBillId);
    const events = await f.events();
    expect(await billCommand(f.gid, f.c, f.milkBillId, "pause", at("2026-11-25"), { afterRead: removeInGap(f, f.c) })).toEqual({ ok: false, error: GONE });
    let now = await f.bill(f.milkBillId);
    expect([now.paused, now.pausedAt, now.endMonth, now.missed]).toEqual([before.paused, before.pausedAt, before.endMonth, before.missed]);
    expect(await f.events()).toBe(events);

    const g = await flat("stop-race");
    const gBefore = await g.bill(g.milkBillId);
    const gEvents = await g.events();
    expect(await billCommand(g.gid, g.c, g.milkBillId, "stop", at("2026-11-25"), { afterRead: removeInGap(g, g.c) })).toEqual({ ok: false, error: GONE });
    now = await g.bill(g.milkBillId);
    expect([now.paused, now.pausedAt, now.endMonth]).toEqual([gBefore.paused, gBefore.pausedAt, gBefore.endMonth]);
    expect(await g.events()).toBe(gEvents);

    const h = await flat("resume-race");
    await db.bill.update({ where: { id: h.milkBillId }, data: { paused: true, pausedAt: at("2026-11-20") } });
    const hBefore = await h.bill(h.milkBillId);
    const hEvents = await h.events();
    expect(await billCommand(h.gid, h.c, h.milkBillId, "resume", at("2026-11-25"), { afterRead: removeInGap(h, h.c) })).toEqual({ ok: false, error: GONE });
    now = await h.bill(h.milkBillId);
    expect([now.paused, now.pausedAt, now.missed, now.endMonth]).toEqual([hBefore.paused, hBefore.pausedAt, hBefore.missed, hBefore.endMonth]);
    expect(await h.events()).toBe(hEvents);
  });

  it("removed while a missed day, the settle rules or the group's name and markup are saving: refused, nothing changed", async () => {
    const f = await flat("rest-race");
    const events = await f.events();
    const bill = await f.bill(f.milkBillId);
    expect(await setMissedDayFor(f.gid, f.c, f.milkBillId, "2026-12", 2, true, { afterRead: removeInGap(f, f.c), now: DEC })).toEqual({ ok: false, error: GONE });
    expect((await f.bill(f.milkBillId)).missed).toBe(bill.missed);

    const g = await flat("rules-race");
    const gBefore = await g.group();
    const gEvents = await g.events();
    const rules = await saveSettleRulesFor(g.gid, g.c, { reminders: true, settleDay: 5, settleMin: "50" }, { afterRead: removeInGap(g, g.c) });
    expect(rules).toEqual({ ok: false, error: GONE });
    const gNow = await g.group();
    expect([gNow.settleDay, gNow.settleMin, gNow.reminders]).toEqual([gBefore.settleDay, gBefore.settleMin, gBefore.reminders]);
    expect(await g.events()).toBe(gEvents);

    const h = await flat("basics-race");
    const hBefore = await h.group();
    const hEvents = await h.events();
    const basics = await updateGroupBasics(h.gid, h.c, { name: "A new name", markupBp: hBefore.cardMarkupBp + 100 }, { afterRead: removeInGap(h, h.c) });
    expect(basics).toEqual({ ok: false, error: GONE });
    const hNow = await h.group();
    expect([hNow.name, hNow.cardMarkupBp]).toEqual([hBefore.name, hBefore.cardMarkupBp]);
    expect(await h.events()).toBe(hEvents);
    expect(await f.events()).toBe(events);
  });

  it("brought back as settling up only in the gap: currency, Skip and a missed day are refused", async () => {
    const f = await flat("settle-gap", { rent: true });
    const events = await f.events();
    const cur = await changeGroupCurrency(f.gid, f.b, "USD", "0.01", { afterRead: settleInGap(f, f.b) });
    expect(cur).toEqual({ ok: false, error: SETTLING_SELF });
    expect((await f.group()).currency).toBe("INR");

    const g = await flat("settle-gap-skip");
    expect(await billCommand(g.gid, g.b, g.rentBillId, "skip", at("2026-11-25"), { period: "2026-12", afterRead: settleInGap(g, g.b) })).toEqual({ ok: false, error: SETTLING_SELF });
    expect(await db.billRun.findUnique({ where: { billId_period: { billId: g.rentBillId, period: "2026-12" } } })).toBeNull();

    const h = await flat("settle-gap-missed");
    const missed = (await h.bill(h.milkBillId)).missed;
    expect(await setMissedDayFor(h.gid, h.b, h.milkBillId, "2026-12", 2, true, { afterRead: settleInGap(h, h.b), now: DEC })).toEqual({ ok: false, error: SETTLING_SELF });
    expect((await h.bill(h.milkBillId)).missed).toBe(missed);
    expect(await f.events()).toBe(events + 2); // only the two seeded lines of the first group
  });
});

describe("L03: the calendar saves an explicit choice", () => {
  it("R07 the same missed request twice: both succeed and the day stays missed", async () => {
    const f = await flat("missed-replay");
    expect((await f.bill(f.milkBillId)).missed).toBe("{}");
    expect((await setMissedDayFor(f.gid, f.a, f.milkBillId, "2026-12", 2, true, { now: DEC })).ok).toBe(true);
    expect((await f.bill(f.milkBillId)).missed).toBe(JSON.stringify({ "2026-12": [2] }));
    expect((await setMissedDayFor(f.gid, f.a, f.milkBillId, "2026-12", 2, true, { now: DEC })).ok).toBe(true);
    expect(JSON.parse((await f.bill(f.milkBillId)).missed)).toEqual({ "2026-12": [2] });
  });

  it("R08 two people at once: the same day stays missed; different days both stay; a later 'came' clears one", async () => {
    const f = await flat("same-day-two-people");
    const out = await Promise.all([setMissedDayFor(f.gid, f.a, f.milkBillId, "2026-12", 2, true, { now: DEC }), setMissedDayFor(f.gid, f.b, f.milkBillId, "2026-12", 2, true, { now: DEC })]);
    expect(out.every((x) => x.ok)).toBe(true);
    expect(JSON.parse((await f.bill(f.milkBillId)).missed)["2026-12"]).toEqual([2]);
    const two = await Promise.all([setMissedDayFor(f.gid, f.a, f.milkBillId, "2026-12", 2, true, { now: DEC }), setMissedDayFor(f.gid, f.b, f.milkBillId, "2026-12", 3, true, { now: DEC })]);
    expect(two.every((x) => x.ok)).toBe(true);
    expect(JSON.parse((await f.bill(f.milkBillId)).missed)["2026-12"]).toEqual([2, 3]);
    expect((await setMissedDayFor(f.gid, f.a, f.milkBillId, "2026-12", 2, false, { now: DEC })).ok).toBe(true);
    expect(JSON.parse((await f.bill(f.milkBillId)).missed)["2026-12"]).toEqual([3]);
  });

  it("the locks stay: an added month, and a day outside the month", async () => {
    const f = await flat("locks");
    expect(await setMissedDayFor(f.gid, f.a, f.milkBillId, "2026-12", 32, true, { now: DEC })).toEqual({ ok: false, error: "That day isn’t valid." });
    expect(await setMissedDayFor(f.gid, f.a, f.milkBillId, "2026-12", 0, true, { now: DEC })).toEqual({ ok: false, error: "That day isn’t valid." });
    await db.billRun.create({ data: { billId: f.milkBillId, period: "2026-12", status: "added" } });
    expect(await setMissedDayFor(f.gid, f.a, f.milkBillId, "2026-12", 2, true, { now: DEC })).toEqual({ ok: false, error: "That month has already been added." });
    expect((await f.bill(f.milkBillId)).missed).toBe("{}");
  });

  it("an old form (no 'missed') is not guessed at; the pure helpers", () => {
    expect(parseMissedChoice(null)).toBeNull();
    expect(parseMissedChoice(undefined)).toBeNull();
    expect(parseMissedChoice("yes")).toBeNull();
    expect(parseMissedChoice("1")).toBe(true);
    expect(parseMissedChoice("0")).toBe(false);
    // setMissed: exactly the asked state, input returned unchanged when it is already so.
    expect(setMissed("{}", "2026-12", 2, true)).toBe(JSON.stringify({ "2026-12": [2] }));
    const once = setMissed("{}", "2026-12", 2, true);
    expect(setMissed(once, "2026-12", 2, true)).toBe(once);
    expect(setMissed("{}", "2026-12", 2, false)).toBe("{}");
    expect(JSON.parse(setMissed(once, "2026-12", 2, false))).toEqual({ "2026-12": [] });
  });

  it("milk money: the same Dec day marked twice counts once (hand-worked)", async () => {
    const f = await flat("milk-money", { rent: false });
    // Start: groceries 1,200,000 paid by A, a third each: A +800,000, B -400,000, C -400,000.
    expect(await f.nets()).toEqual([800_000, -400_000, -400_000]);
    // 1 Dec: Nov milk 30 x 6,000 = 180,000 (B pays), 60,000 each: A -60,000, B +120,000, C -60,000.
    await runBillsForGroup(f.gid, at("2026-12-01"));
    expect(await f.nets()).toEqual([740_000, -280_000, -460_000]);
    // Mark Dec day 2 twice (a double tap). 1 Jan: Dec milk 30 x 6,000 = 180,000, 60,000 each.
    await setMissedDayFor(f.gid, f.a, f.milkBillId, "2026-12", 2, true, { now: DEC });
    await setMissedDayFor(f.gid, f.a, f.milkBillId, "2026-12", 2, true, { now: DEC });
    await runBillsForGroup(f.gid, at("2027-01-01"));
    expect(await f.nets()).toEqual([680_000, -160_000, -520_000]);
    // B pays A 160,000 and C pays A 520,000: everyone at 0.
    const pay = (from: string, amount: number) => recordPaymentCore({ groupId: f.gid, myId: from, fromId: from, toId: f.a, amount, currency: "INR", fp: key(), key: key(), warnOver: true, guestRules: true });
    expect((await pay(f.b, 160_000)).kind).toBe("done");
    expect((await pay(f.c, 520_000)).kind).toBe("done");
    expect(await f.nets()).toEqual([0, 0, 0]);
  });

  it("milk money, days 2 and 3 missed: Dec 29 x 6,000 = 174,000, 58,000 each", async () => {
    const f = await flat("milk-money-two", { rent: false });
    await runBillsForGroup(f.gid, at("2026-12-01"));
    expect(await f.nets()).toEqual([740_000, -280_000, -460_000]);
    await setMissedDayFor(f.gid, f.a, f.milkBillId, "2026-12", 2, true, { now: DEC });
    await setMissedDayFor(f.gid, f.b, f.milkBillId, "2026-12", 3, true, { now: DEC });
    await runBillsForGroup(f.gid, at("2027-01-01"));
    // A 740,000 - 58,000 = 682,000; B -280,000 + 116,000 = -164,000; C -460,000 - 58,000 = -518,000; sum 0.
    expect(await f.nets()).toEqual([682_000, -164_000, -518_000]);
  });
});

describe("R09 repeating month-end bill runs", () => {
  it("leaves one posted expense per bill and month", async () => {
    const f = await flat("month-replay");
    await toSettling(f);
    await runBillsForGroup(f.gid, at("2026-12-01"));
    const before = await f.nets();
    const count = (await f.live()).length;
    await runBillsForGroup(f.gid, at("2026-12-01"));
    expect(await f.nets()).toEqual(before);
    expect((await f.live()).length).toBe(count);
    expect(before).toEqual([2_620_000, -2_000_000, -620_000]);
  });
});

// Not in this batch: they wait for the founder's decision on what a settling person may see (L04) and do (L07).
describe("decisions pending", () => {
  it.todo("R02 (L04) a settling person does not see later unrelated expenses and notes");
  it.todo("R04 (L07) a settling person can't record a payment unrelated to their own old debt");
  it.todo("R05 (L07) a settling person can't mark another resident's whole payment paid");
});

// ---------- L06: the currency refusal no longer takes longer the bigger the gap ----------

type SqExpense = Parameters<typeof keepSquareAtZero>[0]["before"]["expenses"][number];
type SqPayment = Parameters<typeof keepSquareAtZero>[0]["before"]["payments"][number];
const e1 = (amount: number): SqExpense => ({ id: "e", createdAt: 1, kind: null, paidById: "A", payers: "", amount, shares: [{ id: "s", memberId: "B", amount }] });
const p1 = (amount: number): SqPayment => ({ id: "p", createdAt: 2, fromId: "B", toId: "A", amount });
const gapInput = (gap: number) => ({
  members: [{ id: "A", left: false }, { id: "B", left: false }],
  before: { expenses: [e1(gap * 2)], payments: [p1(gap * 2)] },
  after: { expenses: [e1(gap * 2)], payments: [p1(gap)] },
  convert: (x: number) => x,
});

describe("L06: keepSquareAtZero with a huge gap", () => {
  it("the reviewer's input with a gap of 10,000,000: limited gives null, unlimited moves the payment to 20,000,000; both fast", () => {
    const input = gapInput(10_000_000);
    const t = performance.now();
    const limited = keepSquareAtZero(input, { rowLimit: true });
    const unlimited = keepSquareAtZero(input);
    const ms = performance.now() - t;
    expect(limited).toBeNull();
    expect(unlimited?.payments.p).toBe(20_000_000);
    expect(unlimited?.moved.payments.p).toBe(10_000_000);
    expect(ms).toBeLessThan(2000);
  });

  it("gives exactly the answers of the one-unit-at-a-time original, for gaps from 1 to 5,000, in both modes", () => {
    for (const gap of [1, 2, 3, 4, 5, 7, 10, 33, 99, 100, 101, 250, 999, 1000, 2500, 4999, 5000]) {
      const input = gapInput(gap);
      expect(keepSquareAtZero(input, { rowLimit: true })).toEqual(keepSquareAtZeroReference(input, { rowLimit: true }));
      expect(keepSquareAtZero(input)).toEqual(keepSquareAtZeroReference(input));
    }
  });

  it("300 seeded random groups (refunds, several payers, item splits, a x0.012 conversion) give the same answers as the original, in both modes", () => {
    const rng = (seed: number) => {
      let a = seed >>> 0;
      return () => {
        a = (a + 0x6d2b79f5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };
    };
    let answered = 0;
    for (let seed = 1; seed <= 300; seed++) {
      const r = rng(seed);
      const int = (k: number) => Math.floor(r() * k);
      const people = 2 + int(3);
      const ids = Array.from({ length: people }, (_, i) => `m${i}`);
      const members = ids.map((id) => ({ id, left: r() < 0.3 }));
      const G = [2, 30, 600, 5000][int(4)];
      // Half the groups convert at x0.012 (every amount rounds, as a real currency change does); the rest keep the amounts.
      const factor = r() < 0.5 ? 1 : 0.012;
      const scale = (x: number) => Math.max(1, Math.round(x * factor));
      const before: { expenses: SqExpense[]; payments: SqPayment[] } = { expenses: [], payments: [] };
      const after: { expenses: SqExpense[]; payments: SqPayment[] } = { expenses: [], payments: [] };
      const exCount = 1 + int(4);
      for (let i = 0; i < exCount; i++) {
        const amount = 1000 + int(300_000);
        const weights = ids.filter(() => r() < 0.7).map((memberId) => ({ memberId, weight: 1 + int(5) }));
        if (!weights.length) weights.push({ memberId: ids[0], weight: 1 });
        const paidById = ids[int(people)];
        const after$ = Math.max(1, scale(amount) + (r() < 0.5 ? 0 : int(2 * G + 1) - G));
        const kind = r() < 0.15 ? "refund" : null; // money back: its shares are credits
        const itemSplit = r() < 0.2; // split by item: tried last
        const second = ids[(ids.indexOf(paidById) + 1) % people];
        const severalPayers = r() < 0.25 ? [1 + int(3), 1 + int(3)] : null; // two people paid together
        const mk = (total: number): SqExpense => ({
          id: `e${i}`, createdAt: i + 1, kind, paidById, itemSplit, amount: total,
          payers: severalPayers ? payersJson(allocateByWeights(total, [{ memberId: paidById, weight: severalPayers[0] }, { memberId: second, weight: severalPayers[1] }]).map((x) => ({ memberId: x.memberId, amount: x.amount }))) : "",
          shares: allocateByWeights(total, weights).map((s, j) => ({ id: `e${i}s${j}`, memberId: s.memberId, amount: s.amount })),
        });
        before.expenses.push(mk(amount));
        after.expenses.push(mk(after$));
      }
      const payCount = int(4);
      for (let i = 0; i < payCount; i++) {
        const fromId = ids[int(people)];
        const toId = ids[(ids.indexOf(fromId) + 1 + int(people - 1)) % people];
        const amount = 500 + int(100_000);
        before.payments.push({ id: `p${i}`, createdAt: 100 + i, fromId, toId, amount });
        after.payments.push({ id: `p${i}`, createdAt: 100 + i, fromId, toId, amount: Math.max(1, scale(amount) + int(2 * G + 1) - G) });
      }
      const input = { members, before, after, convert: (x: number) => (factor === 1 ? x : Math.round(x * factor)) };
      for (const opts of [{ rowLimit: true }, {}]) {
        const fast = keepSquareAtZero(input, opts);
        const slow = keepSquareAtZeroReference(input, opts);
        expect(fast).toEqual(slow);
        if (slow) answered++;
      }
    }
    expect(answered).toBeGreaterThan(0); // some of the groups really needed nudging and were solved, so the comparison is not only nulls
  });
});

describe("L06: a big jump is refused in words, and nothing is written", () => {
  it("Hotel $100,000 entered at 80, Ravi paid Asha 80,00,000: at 0.01 the payment would have to become $100,000", async () => {
    const tag = Math.random().toString(36).slice(2, 7);
    const g = await db.group.create({
      data: { name: `Jump ${tag}`, type: "trip", currency: "INR", inviteCode: `r4-jump-${tag}-${stamp}`, members: { create: [{ name: "Asha", createdAt: new Date(2026, 0, 1) }, { name: "Ravi", createdAt: new Date(2026, 0, 2) }] } },
      include: { members: true },
    });
    groupIds.push(g.id);
    const asha = g.members.find((m) => m.name === "Asha")!.id;
    const ravi = g.members.find((m) => m.name === "Ravi")!.id;
    await db.expense.create({
      data: {
        groupId: g.id, description: "Hotel", category: "other", amount: 800_000_000, paidById: asha, createdById: asha, splitType: "equal", forMode: "one",
        originalAmount: 10_000_000, originalCurrency: "USD", exchangeRate: "80", baseCurrency: "INR", convertedAmount: 800_000_000, spentAt: new Date("2026-11-20T12:00:00Z"),
        shares: { create: [{ memberId: ravi, amount: 800_000_000 }] }, // the hotel is for Ravi only, paid by Asha
      },
    });
    await db.payment.create({ data: { groupId: g.id, fromId: ravi, toId: asha, amount: 800_000_000, createdById: ravi } });
    const events = await db.groupEvent.count({ where: { groupId: g.id } });
    const r = await changeGroupCurrency(g.id, asha, "USD", "0.01");
    expect(r.ok).toBe(false);
    const text = (r as { error: string }).error;
    expect(text).toMatch(/^At this rate, Ravi’s .*80,00,000 payment to Asha would have to become .*100,000 \(not .*80,000\) to keep everyone settled\./);
    // Nothing was written.
    expect((await db.group.findUniqueOrThrow({ where: { id: g.id } })).currency).toBe("INR");
    expect((await db.payment.findFirstOrThrow({ where: { groupId: g.id } })).amount).toBe(800_000_000);
    expect(await db.groupEvent.count({ where: { groupId: g.id } })).toBe(events);
  });

  it("the same input as plain numbers: the faster function and the frozen original refuse the same way (limited null, unlimited moves the payment past its limit)", () => {
    const ex = (amount: number): SqExpense => ({ id: "e", createdAt: 1, kind: null, paidById: "Asha", payers: "", amount, shares: [{ id: "s", memberId: "Ravi", amount }] });
    const pay = (amount: number): SqPayment => ({ id: "p", createdAt: 2, fromId: "Ravi", toId: "Asha", amount });
    const input = {
      members: [{ id: "Asha", left: false }, { id: "Ravi", left: false }],
      before: { expenses: [ex(800_000_000)], payments: [pay(800_000_000)] },
      after: { expenses: [ex(10_000_000)], payments: [pay(8_000_000)] },
      convert: (x: number) => x,
    };
    const fast = keepSquareAtZero(input, { rowLimit: true });
    const slow = keepSquareAtZeroReference(input, { rowLimit: true });
    expect(fast).toBeNull();
    expect(slow).toBeNull();
    const fastFree = keepSquareAtZero(input);
    expect(fastFree).toEqual(keepSquareAtZeroReference(input));
    expect(fastFree?.moved.payments.p).toBe(2_000_000); // 8,000,000 -> 10,000,000, against a limit of 80,000
  });
});

// ---------- Audit findings ----------

describe("A1: a settling person can't change the type or the shares", () => {
  it("C (settling) posts type=other: refused in every path, type still home, C still settling; a full member can", async () => {
    const f = await flat("sharing-settling", { rent: false, milk: false });
    await toSettlingNoRent(f);
    const text = { ok: false as const, error: SETTLING_SELF };
    expect(await updateSharing(f.gid, f.c, { type: "other", weights: {} })).toEqual(text);
    expect(await updateSharing(f.gid, f.c, { type: "other", weights: {} }, { dryRun: true })).toEqual(text);
    expect(await saveAllSettings(f.gid, f.c, { sharing: { type: "other", weights: {} } }, "2026-12-07")).toMatchObject(text);
    // Shares too (a weight changed, type kept).
    expect(await updateSharing(f.gid, f.c, { type: "home", weights: { [f.a]: "2" } })).toEqual(text);
    expect((await f.group()).type).toBe("home");
    expect([...(await settlingIn(db, f.gid)).keys()]).toEqual([f.c]);
    // Brought back as settling in the gap: refused inside the write.
    const g = await flat("sharing-gap", { rent: false, milk: false });
    const gap = await updateSharing(g.gid, g.b, { type: "other", weights: {} }, { afterRead: settleInGap(g, g.b) });
    expect(gap).toEqual(text);
    expect((await g.group()).type).toBe("home");
    // A full member can still change it.
    expect(await updateSharing(f.gid, f.a, { type: "other", weights: {} })).toMatchObject({ ok: true });
    expect((await f.group()).type).toBe("other");
  });
});
// C settling up only, without the rent/milk of the full story (a seeded bring-back line, the way the app writes it).
async function toSettlingNoRent(f: Flat) {
  await seedSettling(f.gid, f.a, f.c);
  expect([...(await settlingIn(db, f.gid)).keys()]).toEqual([f.c]);
}

describe("A2/A3: Pause, Start again and Stop are one step, and a repeat is quiet", () => {
  const lines = (f: Flat, word: string) => db.groupEvent.count({ where: { groupId: f.gid, kind: "bill_changed", text: { contains: word } } });
  it("a second Pause writes nothing: one 'paused Milk' line", async () => {
    const f = await flat("pause-twice");
    expect(await billCommand(f.gid, f.a, f.milkBillId, "pause", at("2026-11-20"))).toEqual({ ok: true, id: f.milkBillId });
    const events = await f.events();
    const pausedAt = (await f.bill(f.milkBillId)).pausedAt;
    expect(await billCommand(f.gid, f.b, f.milkBillId, "pause", at("2026-11-22"))).toEqual({ ok: true, id: f.milkBillId });
    expect(await f.events()).toBe(events);
    expect((await f.bill(f.milkBillId)).pausedAt).toEqual(pausedAt);
    expect(await lines(f, "paused Milk")).toBe(1);
  });
  it("a second Start again is a quiet success, not 'changed just now'", async () => {
    const f = await flat("resume-twice");
    await billCommand(f.gid, f.a, f.milkBillId, "pause", at("2026-11-20"));
    expect((await billCommand(f.gid, f.a, f.milkBillId, "resume", at("2026-11-25"))).ok).toBe(true);
    const events = await f.events();
    const missed = (await f.bill(f.milkBillId)).missed;
    expect(await billCommand(f.gid, f.b, f.milkBillId, "resume", at("2026-11-25"))).toEqual({ ok: true, id: f.milkBillId });
    expect(await f.events()).toBe(events);
    expect((await f.bill(f.milkBillId)).missed).toBe(missed);
    expect(await lines(f, "started Milk again")).toBe(1);
    // Start again on a bill that never was paused: also quiet.
    expect(await billCommand(f.gid, f.a, f.milkBillId, "resume", at("2026-11-26"))).toEqual({ ok: true, id: f.milkBillId });
    expect(await lines(f, "started Milk again")).toBe(1);
  });
  it("a second Stop writes nothing; the line is written with the change (one 'stopped Milk')", async () => {
    const f = await flat("stop-twice");
    expect((await billCommand(f.gid, f.a, f.milkBillId, "stop", at("2026-11-20"))).ok).toBe(true);
    const events = await f.events();
    expect(await billCommand(f.gid, f.b, f.milkBillId, "stop", at("2026-11-21"))).toEqual({ ok: true, id: f.milkBillId });
    expect(await f.events()).toBe(events);
    expect(await lines(f, "stopped Milk")).toBe(1);
  });
  it("a Pause that finds the bill paused in the gap is quiet and writes no second line", async () => {
    const f = await flat("pause-gap");
    const r = await billCommand(f.gid, f.a, f.milkBillId, "pause", at("2026-11-20"), { afterRead: async () => void (await billCommand(f.gid, f.b, f.milkBillId, "pause", at("2026-11-20"))) });
    expect(r).toEqual({ ok: true, id: f.milkBillId });
    expect(await lines(f, "paused Milk")).toBe(1);
  });
});

describe("A4: a missed day can only be marked in a month the bill can have", () => {
  it("2099-01 and a month before the bill started are refused; December's marks stay; Dec milk is 29 x 6,000 = 174,000", async () => {
    const f = await flat("period-limit", { rent: false });
    await runBillsForGroup(f.gid, at("2026-12-01")); // Nov milk: A +740,000, B -280,000, C -460,000
    expect(await f.nets()).toEqual([740_000, -280_000, -460_000]);
    expect((await setMissedDayFor(f.gid, f.a, f.milkBillId, "2026-12", 2, true, { now: DEC })).ok).toBe(true);
    expect((await setMissedDayFor(f.gid, f.a, f.milkBillId, "2026-12", 3, true, { now: DEC })).ok).toBe(true);
    const invalid = { ok: false, error: "That day isn’t valid." };
    for (const period of ["2099-01", "2099-02", "2099-03", "2027-01", "2026-10"]) {
      expect(await setMissedDayFor(f.gid, f.a, f.milkBillId, period, 5, true, { now: DEC })).toEqual(invalid);
    }
    expect(JSON.parse((await f.bill(f.milkBillId)).missed)).toEqual({ "2026-12": [2, 3] });
    await runBillsForGroup(f.gid, at("2027-01-01"));
    // A 740,000 - 58,000, B -280,000 + 116,000, C -460,000 - 58,000.
    expect(await f.nets()).toEqual([682_000, -164_000, -518_000]);
  });
});

describe("A4b: a flatmate east of India who already sees the new month isn't refused", () => {
  it("latestMonthNow is the month it already is at UTC+14", () => {
    expect(latestMonthNow(new Date("2026-12-31T09:59:00Z"))).toBe("2026-12"); // 23:59 on 31 Dec at UTC+14
    expect(latestMonthNow(new Date("2026-12-31T10:00:00Z"))).toBe("2027-01"); // midnight on 1 Jan at UTC+14
    expect(latestMonthNow(new Date("2027-02-28T10:00:00Z"))).toBe("2027-03");
  });
  it("17:30 India time on 31 Dec (00:30 on 1 Jan in Kiritimati): 2 Jan can be marked; Feb 2027 can't", async () => {
    const f = await flat("east-of-india", { rent: false });
    const lateDec = new Date("2026-12-31T12:00:00Z");
    expect((await setMissedDayFor(f.gid, f.a, f.milkBillId, "2027-01", 2, true, { now: lateDec })).ok).toBe(true);
    expect(await setMissedDayFor(f.gid, f.a, f.milkBillId, "2027-02", 2, true, { now: lateDec })).toEqual({ ok: false, error: "That day isn’t valid." });
    expect(JSON.parse((await f.bill(f.milkBillId)).missed)["2027-01"]).toEqual([2]);
  });
});

describe("A5: removed in the gap, for the other saves", () => {
  it("saveBillFor (edit and new, with a request key): refused, no bill change, no key used", async () => {
    const f = await flat("bill-gap");
    const input = { template: "other", name: "Gas", nature: "fixed", amount: "500", day: "5", payer: f.a, split: "group", ids: [] as string[] };
    const bills = await db.bill.count({ where: { groupId: f.gid } });
    const events = await f.events();
    const k = key();
    const added = await saveBillFor(f.gid, f.c, { ...input, key: k }, at("2026-12-02"), { afterRead: removeInGap(f, f.c) });
    expect(added).toEqual({ ok: false, error: GONE });
    expect(await db.bill.count({ where: { groupId: f.gid } })).toBe(bills);
    expect(await db.requestKey.count({ where: { key: k } })).toBe(0);
    expect(await f.events()).toBe(events);

    const g = await flat("bill-gap-edit");
    const before = await g.bill(g.rentBillId);
    const edited = await saveBillFor(g.gid, g.c, { ...input, billId: g.rentBillId, name: "Rent", amount: "20000", day: "1", payer: g.a }, at("2026-12-02"), { afterRead: removeInGap(g, g.c) });
    expect(edited).toEqual({ ok: false, error: GONE });
    expect((await g.bill(g.rentBillId)).amount).toBe(before.amount);
  });

  it("saveBudgetsFor: refused, nothing saved", async () => {
    const f = await flat("budget-gap");
    const events = await f.events();
    const r = await saveBudgetsFor(f.gid, f.c, { [BUDGET_CATEGORIES[0]]: "5000" }, { afterRead: removeInGap(f, f.c) });
    expect(r).toEqual({ ok: false, error: GONE });
    expect(await db.budget.count({ where: { groupId: f.gid } })).toBe(0);
    expect(await f.events()).toBe(events);
  });

  it("setTripDates and updateSharing: refused, group unchanged", async () => {
    const tag = Math.random().toString(36).slice(2, 7);
    const trip = await db.group.create({ data: { name: `Trip ${tag}`, type: "trip", currency: "INR", inviteCode: `r4-trip-${tag}-${stamp}`, members: { create: [{ name: "Asha", createdAt: new Date(2026, 0, 1) }, { name: "Ravi", createdAt: new Date(2026, 0, 2) }] } }, include: { members: true } });
    groupIds.push(trip.id);
    const [asha, ravi] = [trip.members.find((m) => m.name === "Asha")!.id, trip.members.find((m) => m.name === "Ravi")!.id];
    const removeRavi = async () => void (await db.member.update({ where: { id: ravi }, data: { leftAt: at("2026-12-02"), removedAt: at("2026-12-02"), removedById: asha } }));
    expect(await setTripDates(trip.id, ravi, "2026-12-20", "2026-12-25", "2026-12-07", { afterRead: removeRavi })).toEqual({ ok: false, error: GONE });
    expect((await db.group.findUniqueOrThrow({ where: { id: trip.id } })).tripStart).toBe("");
    const f = await flat("sharing-removed", { rent: false, milk: false });
    expect(await updateSharing(f.gid, f.c, { type: "other", weights: {} }, { afterRead: removeInGap(f, f.c) })).toEqual({ ok: false, error: GONE });
    expect((await f.group()).type).toBe("home");
  });

  it("the one Settings save: removed (a row with removedAt only) as the write begins: refused, nothing changed", async () => {
    const f = await flat("settings-gap", { rent: false, milk: false });
    const before = await f.group();
    const r = await saveAllSettings(f.gid, f.c, { name: "Renamed in a hurry" }, "2026-12-07", { afterRead: async () => void (await db.member.update({ where: { id: f.c }, data: { removedAt: at("2026-12-02"), removedById: f.a } })) });
    expect(r).toMatchObject({ ok: false, error: GONE });
    expect((await f.group()).name).toBe(before.name);
  });
});
