import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { confirmMovedBack, coverFromSegs, coverFromSr, coverText, coverToSegs, coverToSr, joinNames, movedBackButton, movePaymentsLine } from "../src/lib/settling";

// "Clearer money words (no look change)": the covering cards on Settle, the line above the move-out button, and the People button.
// Every sentence is worked from the ledger as moveOut writes it (moving-db.ts): the leaver is owed by a person settling up, so Loopin records the
// covering flatmate paying the leaver; it counts at once; Loopin moves no money.

describe("covering card, the leaver is owed (cover from)", () => {
  it("one settling person: names them, says it is recorded and already counts", () => {
    const t = coverText(coverFromSegs({ leaver: "Varu", settlers: ["Riya"], amount: "₹6,200" }));
    expect(t).toBe("Varu moved out. Riya still owed Varu ₹6,200, so Loopin recorded you paying Varu ₹6,200 for Riya. It already counts: Riya now owes you ₹6,200. Loopin doesn’t move money, so pay Varu yourself.");
  });
  it("two settling people: 'and', and 'owe'", () => {
    const t = coverText(coverFromSegs({ leaver: "Varu", settlers: ["Riya", "Dev"], amount: "₹6,200" }));
    expect(t).toContain("Riya and Dev still owed Varu ₹6,200");
    expect(t).toContain("for Riya and Dev. It already counts: Riya and Dev now owe you ₹6,200.");
  });
  it("nobody can be named any more: 'someone still settling up' and 'they', never a wrong name", () => {
    const t = coverText(coverFromSegs({ leaver: "Varu", settlers: [], amount: "₹6,200" }));
    expect(t).toBe("Varu moved out. Someone still settling up still owed Varu ₹6,200, so Loopin recorded you paying Varu ₹6,200 for them. It already counts: they now owe you ₹6,200. Loopin doesn’t move money, so pay Varu yourself.");
  });
  it("the leaver's name and the three amounts are the styled pieces", () => {
    const segs = coverFromSegs({ leaver: "Varu", settlers: ["Riya"], amount: "₹6,200" });
    expect(segs.filter((s) => s.k === "amount").map((s) => s.t)).toEqual(["₹6,200", "₹6,200", "₹6,200"]);
    expect(segs.filter((s) => s.k === "name").every((s) => s.t === "Varu")).toBe(true);
  });
  it("the screen-reader name", () => {
    expect(coverFromSr({ leaver: "Varu", settlers: ["Riya"], amount: "₹6,200" })).toBe("You pay Varu ₹6,200 to cover what Riya owed");
    expect(coverFromSr({ leaver: "Varu", settlers: [], amount: "₹6,200" })).toBe("You pay Varu ₹6,200 to cover what someone still settling up owed");
  });
});

describe("covering card, the leaver owed a settling person (cover to)", () => {
  it("mirrors it: the leaver pays you, and you then owe the settling person", () => {
    const t = coverText(coverToSegs({ leaver: "Varu", settlers: ["Riya"], amount: "₹6,200" }));
    expect(t).toBe("Varu moved out. Varu still owed Riya ₹6,200, so Loopin recorded Varu paying you ₹6,200 for Riya. It already counts: you now owe Riya ₹6,200. Loopin doesn’t move money, so Varu has to pay you themselves.");
  });
  it("nobody named: 'someone still settling up' and 'them'", () => {
    const t = coverText(coverToSegs({ leaver: "Varu", settlers: [], amount: "₹6,200" }));
    expect(t).toBe("Varu moved out. Varu still owed someone still settling up ₹6,200, so Loopin recorded Varu paying you ₹6,200 for them. It already counts: you now owe them ₹6,200. Loopin doesn’t move money, so Varu has to pay you themselves.");
  });
  it("the screen-reader name", () => {
    expect(coverToSr({ leaver: "Varu", settlers: ["Riya", "Dev"], amount: "₹6,200" })).toBe("Varu pays you ₹6,200 for what they owed Riya and Dev");
  });
});

describe("joinNames", () => {
  it("one, two, three", () => {
    expect(joinNames([])).toBe("");
    expect(joinNames(["C"])).toBe("C");
    expect(joinNames(["C", "D"])).toBe("C and D");
    expect(joinNames(["C", "D", "E"])).toBe("C, D and E");
  });
});

describe("the line above the move-out button", () => {
  const money = (n: number) => `₹${(n / 100).toLocaleString("en-IN")}`;
  it("one payment is singular; several are added up", () => {
    expect(movePaymentsLine([62_000], money)).toBe("This records 1 payment as paid: ₹620. Loopin doesn’t move money.");
    expect(movePaymentsLine([62_000, 45_000, 5_000], money)).toBe("This records 3 payments as paid: ₹1,120. Loopin doesn’t move money.");
  });
  it("no payments: no line", () => {
    expect(movePaymentsLine([], money)).toBeNull();
  });
  it("the move-out page shows it above the button, in the same small style as the line under it", () => {
    const src = readFileSync("src/app/groups/[id]/people/[memberId]/move/page.tsx", "utf8");
    const above = src.indexOf("movePaymentsLine(");
    expect(above).toBeGreaterThan(-1);
    expect(above).toBeLessThan(src.indexOf("<MoveOutButton"));
    expect(src).toContain("mb-3 text-center text-xs leading-relaxed text-gray-500");
  });
});

describe("People: marking someone as moved back in", () => {
  it("the button and the question", () => {
    expect(movedBackButton("Riya")).toBe("Mark Riya as moved back in");
    expect(confirmMovedBack("Riya")).toBe("Mark Riya as moved back in from today? Riya shares new bills again from today. What Riya already owes stays as it is.");
  });
  it("the People page uses them (and offers the button only to full members)", () => {
    const src = readFileSync("src/app/groups/[id]/people/page.tsx", "utf8");
    expect(src).toContain("{movedBackButton(m.name)}");
    expect(src).toContain("!settling.has(myId)");
    expect(src).not.toContain("has moved back in\n");
  });
});

describe("the Settle page names the people instead of 'someone'", () => {
  it("uses the shared words and no longer has the old fixed sentences", () => {
    const src = readFileSync("src/app/groups/[id]/settle/page.tsx", "utf8");
    expect(src).toContain("coverFromSegs(");
    expect(src).toContain("coverToSegs(");
    expect(src).not.toContain("and someone still settling up owes them");
    expect(src).not.toContain("owed someone still settling up <strong");
  });
});
