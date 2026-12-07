import { memberOfChange } from "./left-view";
import { dayKey, DEFAULT_TIME_ZONE } from "./dates";

// "Settling up only" (pure rules).
//
// Someone who moved out and was brought back so they can settle (the person paid said "Not received", their square-up payment was
// deleted, or "Mark all paid" was undone) keeps their old balance and can record payments, but is NOT a member again: they are left out of
// every new bill month and new expense, bill payers, other people's move-outs, forecasts and people counts. For all of those they count
// as moved out from their ORIGINAL last day. Nothing is stored for this: it is read from the group's history, where the latest line
// about someone going out or coming back decides.
//   - latest line is a bring-back                              -> settling up only
//   - latest is a rejoin, an accepted invitation, an Undo of the move-out, or "moved back in" -> a full member
//   - latest is a move-out (or the automatic one when they are square again) -> not in the group (the row says so too)
// Only a MOVE-OUT can be followed by "settling": someone who left a trip, left on their own, or was removed by an admin and was later brought
// back is an ordinary member again (the line before the bring-back has to be a move-out). Only home groups use this at all (settling-db.ts).

// `since` / `flagged` (set by settlingFrom): when they were brought back, and whether the line carries the hidden flag. A line found only by its
// old wording (flagged false) is double-checked against what happened since (settling-db.ts): someone brought back months ago by the old wording
// who has been in expenses since is a full member, not settling.
export type Settling = { leftAt: Date; removedAt: Date | null; removedById: string; since?: Date; flagged?: boolean };

// One line of the group's history about a person going out or coming back (kind "member_left" / "member_rejoined").
export type HistoryLine = { id?: string; kind: string; text: string; undo: string; details?: string | null; createdAt: Date; undoneAt?: Date | null };

// The wording of a bring-back line, for lines written before the hidden flag existed:
//   "brought Asha back into Goa until the ₹400 is sorted" / "came back into Goa until the ₹400 is sorted".
const BRING_BACK_WORDS = /\bback into .+ until the .+ is sorted$/;

type MemberSetUndo = { type?: string; memberId?: string; settling?: boolean; moveOut?: unknown; data?: { leftAt?: string | null; removedAt?: string | null; removedById?: string } };

function undoOf(json: string): MemberSetUndo | null {
  try {
    const v = JSON.parse(json);
    return v && typeof v === "object" ? (v as MemberSetUndo) : null;
  } catch {
    return null;
  }
}

// Is this line the bring-back of someone who had left? The hidden flag first, then the old wording.
export function isBringBackLine(l: Pick<HistoryLine, "kind" | "text" | "undo">): boolean {
  if (l.kind !== "member_rejoined") return false;
  const u = undoOf(l.undo);
  if (u?.type === "member_set" && u.settling === true) return true;
  return BRING_BACK_WORDS.test(l.text);
}

// A move-out line: the move-out flow's own line (its undo carries `moveOut`), or the automatic "moved out again" line written when they were square.
const SQUARE_AGAIN_WORDS = /\bis square again, so .+ is moved out again \(last day /;
function isMoveOutLine(l: Pick<HistoryLine, "kind" | "text" | "undo">): boolean {
  if (l.kind !== "member_left") return false;
  if (SQUARE_AGAIN_WORDS.test(l.text)) return true;
  return Boolean(undoOf(l.undo)?.moveOut);
}

// The day they moved out and how they stood, as the bring-back line kept it (its undo puts them back exactly like this).
function originalOf(l: HistoryLine): Settling | null {
  const d = undoOf(l.undo)?.data;
  const left = d?.leftAt ?? d?.removedAt ?? null;
  if (!left) return null;
  const leftAt = new Date(left);
  if (Number.isNaN(leftAt.getTime())) return null;
  const removedAt = d?.removedAt ? new Date(d.removedAt) : null;
  return { leftAt, removedAt: removedAt && !Number.isNaN(removedAt.getTime()) ? removedAt : null, removedById: d?.removedById ?? "" };
}

// Who is settling up only, from the group's history lines (oldest first is not required) and who is in the group now (not left, not removed).
// A line that was undone does not count. Someone whose latest line is not a bring-back is not settling.
export function settlingFrom(lines: HistoryLine[], inGroupNow: Iterable<string>): Map<string, Settling> {
  const here = new Set(inGroupNow);
  const ordered = lines
    .map((l, i) => ({ l, i }))
    .filter(({ l }) => !l.undoneAt && (l.kind === "member_left" || l.kind === "member_rejoined"))
    .sort((a, b) => a.l.createdAt.getTime() - b.l.createdAt.getTime() || (a.l.id ?? "").localeCompare(b.l.id ?? "") || a.i - b.i);
  const latest = new Map<string, { l: HistoryLine; prev: HistoryLine | null }>();
  for (const { l } of ordered) {
    const who = memberOfChange(l.undo, l.details);
    if (who) latest.set(who, { l, prev: latest.get(who)?.l ?? null });
  }
  const out = new Map<string, Settling>();
  for (const [who, { l, prev }] of latest) {
    if (!here.has(who) || !isBringBackLine(l)) continue;
    if (!prev || !isMoveOutLine(prev)) continue; // a trip leaver, someone who left on their own, or a removal is simply a member again
    const was = originalOf(l);
    if (was) out.set(who, { ...was, since: l.createdAt, flagged: undoOf(l.undo)?.settling === true });
  }
  return out;
}

// The members with settling people put back as moved out (their original last day), for bills, expenses and counts.
// `dailyMonth` ("2026-11"): in a person's own move-out month a daily bill keeps the rule it had before this change (their days up to the
// last day are written on the bill, see dailyMonthShares / withChargeDays in home/moving.ts), so they are left as they are for that month.
export function withSettlingLeft<M extends { id: string; leftAt: Date | null }>(members: M[], settling: ReadonlyMap<string, Settling>, o: { dailyMonth?: string } = {}): M[] {
  if (!settling.size) return members;
  return members.map((m) => {
    const s = settling.get(m.id);
    if (!s || m.leftAt) return m;
    if (o.dailyMonth && dayKey(s.leftAt, DEFAULT_TIME_ZONE).slice(0, 7) === o.dailyMonth) return m;
    return { ...m, leftAt: s.leftAt };
  });
}

// The words used when someone settling up only is stopped.
export const SETTLING_SELF = "You moved out, so you can only settle up here.";
export const settlingNamed = (who: string) => `${who} moved out and is only settling up, so they can’t be in new expenses. If ${who} has moved back in, mark that on People first.`;

// "Settling up only · moved out 10 Nov" (the People tag). `day` is "2026-11-10".
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
export function shortDay(d: Date): string {
  const iso = dayKey(d, DEFAULT_TIME_ZONE); // the group's (India) day, so a late-evening time can't show the wrong date
  return `${Number(iso.slice(8, 10))} ${MONTHS[Number(iso.slice(5, 7)) - 1]}`;
}
export const settlingTag = (s: Settling) => `Settling up only · moved out ${shortDay(s.leftAt)}`;
export const squareAgainText = (who: string, s: Settling) => `is square again, so ${who} is moved out again (last day ${shortDay(s.leftAt)})`;
// The confirm question and the button on People. True to moveBackInFor: it sets their moving-in date to today (bills are shared again from
// today) and writes nothing to the ledger, so what they already owe stays exactly as it is.
export const confirmMovedBack = (who: string) => `Mark ${who} as moved back in from today? ${who} shares new bills again from today. What ${who} already owes stays as it is.`;
export const movedBackButton = (who: string) => `Mark ${who} as moved back in`;
export const SETTLING_SELF_MOVED_BACK = "Someone else in the flat needs to mark that you’ve moved back in.";
export const settlingNoManualMoveOut = (who: string) => `${who} is settling up after moving out, and is moved out again as soon as they’re square.`;

// N1 (the move-out screen): the leaver's balance has a part that sits with someone settling up only, so a flatmate who stays covers it now.
//   leaver is owed:  "C still owes A ₹6,200. B pays it now, and C then owes B."
//   leaver owes:     "A still owes C ₹6,200. A pays B now, and B then owes C."
// With several settling people: "C and D still owe A ₹6,200. B pays it now, and they then owe B."
export function coverLine(o: { settling: string[]; leaver: string; amount: string; cover: string; leaverOwed: boolean }): string {
  const one = o.settling.length <= 1;
  const who = one ? o.settling[0] ?? "Someone" : `${o.settling.slice(0, -1).join(", ")} and ${o.settling[o.settling.length - 1]}`;
  return o.leaverOwed
    ? `${who} still ${one ? "owes" : "owe"} ${o.leaver} ${o.amount}. ${o.cover} pays it now, and ${one ? who : "they"} then ${one ? "owes" : "owe"} ${o.cover}.`
    : `${o.leaver} still owes ${who} ${o.amount}. ${o.leaver} pays ${o.cover} now, and ${o.cover} then owes ${one ? who : "them"}.`;
}
export const COVER_PICK_LABEL = "Who covers it";

// The heading over the payments waiting for the viewer's answer on Settle. `sides`: for each, undefined = an ordinary "Did you get this?",
// "from" = asked to cover what someone settling up owes the leaver, "to" = asked to take on what the leaver owed someone settling up.
export function waitingHeading(sides: (undefined | "from" | "to")[]): string {
  const one = sides.length === 1;
  if (sides.every((s) => s === "from")) return one ? "Can you cover this?" : "Can you cover these?";
  if (sides.every((s) => s === "to")) return one ? "Can you take this on?" : "Can you take these on?";
  if (sides.some((s) => s)) return "Waiting for you";
  return `Did you get ${one ? "this" : "these"}?`;
}

// "C", "C and D", "C, D and E".
export function joinNames(names: string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

// The words on a covering payment's card (Settle). They say what the ledger says, in order: who moved out, who they were owed by or owed,
// that Loopin already recorded the payment (so it counts), and that Loopin moves no money. `settlers` = the people still settling up on
// the other side (empty if none can be named any more: then it says "someone still settling up" / "they").
// Pieces, so the screen can set the leaver's name and the amounts in their usual styles; coverText() joins them into plain words.
export type CoverSeg = { t: string; k?: "name" | "amount" };
export const coverText = (segs: CoverSeg[]) => segs.map((x) => x.t).join("");
const nm = (t: string): CoverSeg => ({ t, k: "name" });
const am = (t: string): CoverSeg => ({ t, k: "amount" });
// "from": the leaver is owed; Loopin recorded the viewer paying the leaver.
//   "A moved out. C still owed A ₹6,200, so Loopin recorded you paying A ₹6,200 for C. It already counts: C now owes you ₹6,200. Loopin doesn’t move money, so pay A yourself."
export function coverFromSegs(o: { leaver: string; settlers: string[]; amount: string }): CoverSeg[] {
  const named = o.settlers.length > 0;
  const who = named ? joinNames(o.settlers) : "Someone still settling up";
  const ref = named ? joinNames(o.settlers) : "them";
  const subj = named ? joinNames(o.settlers) : "they";
  const verb = !named || o.settlers.length > 1 ? "owe" : "owes";
  return [
    nm(o.leaver), { t: ` moved out. ${who} still owed ` }, nm(o.leaver), { t: " " }, am(o.amount),
    { t: ", so Loopin recorded you paying " }, nm(o.leaver), { t: " " }, am(o.amount), { t: ` for ${ref}. It already counts: ${subj} now ${verb} you ` }, am(o.amount),
    { t: ". Loopin doesn’t move money, so pay " }, nm(o.leaver), { t: " yourself." },
  ];
}
// "to": the leaver owed someone settling up; Loopin recorded the leaver paying the viewer, who takes it on.
//   "A moved out. A still owed C ₹6,200, so Loopin recorded A paying you ₹6,200 for C. It already counts: you now owe C ₹6,200. Loopin doesn’t move money, so A has to pay you themselves."
export function coverToSegs(o: { leaver: string; settlers: string[]; amount: string }): CoverSeg[] {
  const who = o.settlers.length ? joinNames(o.settlers) : "someone still settling up";
  const ref = o.settlers.length ? joinNames(o.settlers) : "them";
  return [
    nm(o.leaver), { t: " moved out. " }, nm(o.leaver), { t: ` still owed ${who} ` }, am(o.amount),
    { t: ", so Loopin recorded " }, nm(o.leaver), { t: " paying you " }, am(o.amount), { t: ` for ${ref}. It already counts: you now owe ${ref} ` }, am(o.amount),
    { t: ". Loopin doesn’t move money, so " }, nm(o.leaver), { t: " has to pay you themselves." },
  ];
}
// The screen-reader names of the two cards.
export const coverFromSr = (o: { leaver: string; settlers: string[]; amount: string }) => `You pay ${o.leaver} ${o.amount} to cover what ${o.settlers.length ? joinNames(o.settlers) : "someone still settling up"} owed`;
export const coverToSr = (o: { leaver: string; settlers: string[]; amount: string }) => `${o.leaver} pays you ${o.amount} for what they owed ${o.settlers.length ? joinNames(o.settlers) : "someone still settling up"}`;

// The move-out page, above the main button: what pressing it records. null when there are no payments (the line is not shown).
export function movePaymentsLine(amounts: number[], money: (n: number) => string): string | null {
  if (!amounts.length) return null;
  return `This records ${amounts.length} ${amounts.length === 1 ? "payment" : "payments"} as paid: ${money(amounts.reduce((x, y) => x + y, 0))}. Loopin doesn’t move money.`;
}
