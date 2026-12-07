import { netBalances } from "@/lib/balances";
import { MAX_MINOR } from "@/lib/money";
import { squareLimit, type SquareExpense, type SquareInput, type SquareResult } from "@/lib/rebase";

// A FROZEN copy of keepSquareAtZero as it was at 5d991235 (one unit at a time). Do not edit: tests/review4-regressions.test.ts
// proves the faster version gives exactly the same answers as this one.

type Edge = { t: "e"; u: string; v: string } | { t: "r"; u: string; v: string } | { t: "p+"; p: string } | { t: "p-"; p: string };

// rowLimit: no row may end further than squareLimit(its plain amount) from where plain converting put it, so a settled person's gap
// is spread over every row that has room (shared expenses oldest first, then payments) instead of piled onto the first one.
// It returns null when no row has room; the caller then looks at the unlimited answer to say how far a row would have had to move.
export function keepSquareAtZeroReference(input: SquareInput, opts: { rowLimit?: boolean } = {}): SquareResult | null {
  const ids = input.members.map((m) => m.id);
  const netBefore = netBalances(ids, input.before.expenses, input.before.payments);
  const shares: Record<string, number> = {};
  const payments: Record<string, number> = {};
  for (const e of input.after.expenses) for (const s of e.shares) shares[s.id] = s.amount;
  for (const p of input.after.payments) payments[p.id] = p.amount;
  const net = netBalances(ids, input.after.expenses, input.after.payments);
  const movedBy = (): SquareResult["moved"] => {
    const out: SquareResult["moved"] = { shares: {}, payments: {} };
    for (const e of input.after.expenses) for (const s of e.shares) out.shares[s.id] = shares[s.id] - s.amount;
    for (const p of input.after.payments) out.payments[p.id] = payments[p.id] - p.amount;
    return out;
  };

  const targets: Record<string, number> = {};
  const need: Record<string, number> = {};
  for (const m of input.members) {
    const b = netBefore[m.id] ?? 0;
    if (b === 0) targets[m.id] = 0;
    else if (m.left) {
      const c = input.convert(Math.abs(b));
      if (c === null) return null;
      targets[m.id] = b < 0 ? -c : c;
    } else continue; // free
    need[m.id] = targets[m.id] - (net[m.id] ?? 0);
  }
  if (Object.values(need).every((n) => n === 0)) return { shares, payments, targets, moved: movedBy() };

  // Which rows could carry a unit from u to v, in the order to try them.
  const edges = new Map<string, Edge[]>();
  const add = (u: string, v: string, e: Edge) => {
    const k = `${u}|${v}`;
    const list = edges.get(k);
    if (list) list.push(e);
    else edges.set(k, [e]);
  };
  const byAge = <T extends { id: string; createdAt: number }>(a: T, b: T) => a.createdAt - b.createdAt || a.id.localeCompare(b.id);
  const live = input.after.expenses.filter((e) => e.kind !== "pot");
  const rowOf = new Map<string, Map<string, string>>(); // expense id -> member id -> share row id
  for (const e of live) {
    const m = new Map<string, string>();
    for (const s of e.shares) if (!m.has(s.memberId)) m.set(s.memberId, s.id);
    rowOf.set(e.id, m);
  }
  const addExpenses = (list: SquareExpense[]) => {
    for (const e of [...list].sort(byAge)) {
      const members = [...rowOf.get(e.id)!.keys()];
      for (const u of members) for (const v of members) if (u !== v) add(u, v, { t: e.kind === "refund" ? "r" : "e", u: rowOf.get(e.id)!.get(u)!, v: rowOf.get(e.id)!.get(v)! });
    }
  };
  addExpenses(live.filter((e) => !e.itemSplit));
  for (const p of [...input.after.payments].sort(byAge)) {
    add(p.fromId, p.toId, { t: "p+", p: p.id });
    add(p.toId, p.fromId, { t: "p-", p: p.id });
  }
  addExpenses(live.filter((e) => e.itemSplit));

  // Is the move u -> v possible on this one row right now? (Returns a function that does it.)
  const plainShare: Record<string, number> = {};
  const plainPay: Record<string, number> = {};
  for (const e of input.after.expenses) for (const s of e.shares) plainShare[s.id] = s.amount;
  for (const p of input.after.payments) plainPay[p.id] = p.amount;
  // Would this row still be within its limit after moving by `d`? (Always yes when no limit is asked for.)
  const roomS = (id: string, d: number) => !opts.rowLimit || Math.abs(shares[id] + d - plainShare[id]) <= squareLimit(plainShare[id]);
  const roomP = (id: string, d: number) => !opts.rowLimit || Math.abs(payments[id] + d - plainPay[id]) <= squareLimit(plainPay[id]);
  const usable = (e: Edge): (() => void) | null => {
    if (e.t === "e") return shares[e.u] >= 2 && roomS(e.u, -1) && roomS(e.v, 1) ? () => { shares[e.u] -= 1; shares[e.v] += 1; } : null;
    if (e.t === "r") return shares[e.v] >= 2 && roomS(e.v, -1) && roomS(e.u, 1) ? () => { shares[e.v] -= 1; shares[e.u] += 1; } : null;
    if (e.t === "p+") return payments[e.p] < MAX_MINOR && roomP(e.p, 1) ? () => { payments[e.p] += 1; } : null;
    return payments[e.p] >= 2 && roomP(e.p, -1) ? () => { payments[e.p] -= 1; } : null;
  };
  const move = (u: string, v: string): (() => void) | null => {
    for (const e of edges.get(`${u}|${v}`) ?? []) {
      const f = usable(e);
      if (f) return f;
    }
    return null;
  };

  for (const m of input.members) {
    if (!(m.id in need)) continue;
    while (need[m.id] !== 0) {
      const up = need[m.id] > 0; // up: m must gain, so a chain runs from m to someone who can give
      // Breadth first. prev[x] = the person before x on the chain.
      const prev = new Map<string, string>([[m.id, ""]]);
      let queue = [m.id];
      let end: string | null = null;
      while (queue.length && end === null) {
        const next: string[] = [];
        for (const x of queue) {
          for (const y of ids) {
            if (prev.has(y)) continue;
            if (!(up ? move(x, y) : move(y, x))) continue;
            prev.set(y, x);
            if (!(y in need) || (up ? need[y] < 0 : need[y] > 0)) { end = y; break; }
            next.push(y);
          }
          if (end !== null) break;
        }
        queue = next;
      }
      if (end === null) return null;
      // Walk back from the end, doing each move.
      let y = end;
      while (prev.get(y)) {
        const x = prev.get(y)!;
        const f = up ? move(x, y) : move(y, x);
        if (!f) return null;
        f();
        y = x;
      }
      need[m.id] += up ? -1 : 1;
      if (end in need) need[end] += up ? 1 : -1;
    }
  }

  // The proof: re-add everything.
  const check = netBalances(
    ids,
    input.after.expenses.map((e) => ({ ...e, shares: e.shares.map((s) => ({ memberId: s.memberId, amount: shares[s.id] })) })),
    input.after.payments.map((p) => ({ ...p, amount: payments[p.id] })),
  );
  for (const id of Object.keys(targets)) if ((check[id] ?? 0) !== targets[id]) return null;
  return { shares, payments, targets, moved: movedBy() };
}
