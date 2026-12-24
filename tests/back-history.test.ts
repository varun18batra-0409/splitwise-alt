import { describe, expect, it } from "vitest";
import { keepMarks, planPush, skipAfterPop } from "@/lib/back-history";

// Swipe back without repeats (25 Dec 2026). A small history simulator: entries with a path and marks,
// driven only through planPush / skipAfterPop, the same as BackHistory.tsx.
type Entry = { path: string; m: ReturnType<typeof planPush>["marks"] };
function browser(start: string) {
  const list: Entry[] = [{ path: start, m: { __lpIdx: 0, __lpPrev: false, __lpDup: false } }];
  let at = 0;
  const cur = () => list[at];
  return {
    // `to` is the screen's path; `_url` (the full address with its ?query) is only there to read the tests.
    go(to: string | null, _url?: string) {
      const path = to ?? cur().path;
      const plan = planPush(cur().m, cur().path, to);
      if (plan.kind === "push") {
        list.splice(at + 1);
        list.push({ path, m: plan.marks });
        at++;
      } else list[at] = { path, m: plan.marks };
    },
    // One swipe back, plus any automatic extra step.
    back() {
      if (at === 0) return "left the app";
      let left = { idx: cur().m.__lpIdx ?? 0, path: cur().path, dup: !!cur().m.__lpDup };
      at--;
      while (skipAfterPop(left, cur().m, cur().path)) {
        if (at === 0) return "left the app";
        left = { idx: cur().m.__lpIdx ?? 0, path: cur().path, dup: !!cur().m.__lpDup };
        at--;
      }
      return cur().path;
    },
    canArrowGoBack: () => cur().m.__lpPrev === true,
    get length() {
      return list.length;
    },
    path: () => cur().path,
  };
}

describe("swipe back", () => {
  it("Home → group → Add expense → Save (opens the group) → back goes to Home, not the form", () => {
    const b = browser("/");
    b.go("/groups/g");
    b.go("/groups/g/add");
    b.go("/groups/g", "/groups/g?tab=activity"); // the save
    expect(b.back()).toBe("/");
  });

  it("the form coming back with an error is one page, not two", () => {
    const b = browser("/groups/g");
    b.go("/groups/g/add");
    b.go("/groups/g/add", "/groups/g/add?error=amount");
    b.go("/groups/g/add", "/groups/g/add?error=name");
    expect(b.length).toBe(2);
    expect(b.back()).toBe("/groups/g");
  });

  it("the Back arrow goes back when the screen before is ours, so swipe then never revisits the screen just left", () => {
    const b = browser("/");
    b.go("/groups/g");
    b.go("/groups/g/people");
    expect(b.canArrowGoBack()).toBe(true);
    expect(b.back()).toBe("/groups/g"); // the arrow
    expect(b.back()).toBe("/"); // then a swipe
  });

  it("opened from a WhatsApp link: nothing of ours behind, so the arrow opens the screen above (a link)", () => {
    const b = browser("/groups/g/people");
    expect(b.canArrowGoBack()).toBe(false);
  });

  it("Home button from a group opened from Home: one Home, and back then leaves", () => {
    const b = browser("/");
    b.go("/groups/g");
    b.go("/");
    expect(b.back()).toBe("left the app");
  });

  it("an overlay with no address (a story) still adds a step that Back closes", () => {
    const b = browser("/");
    b.go(null);
    expect(b.length).toBe(2);
    expect(b.back()).toBe("/");
  });

  it("an ordinary forward trail is untouched", () => {
    const b = browser("/");
    b.go("/groups/g");
    b.go("/groups/g/settle");
    b.go("/people/p");
    expect(b.back()).toBe("/groups/g/settle");
    expect(b.back()).toBe("/groups/g");
    expect(b.back()).toBe("/");
  });

  it("opened from a link, Add expense, Save: back leaves, with no second copy of the group", () => {
    const b = browser("/groups/g"); // opened from a link
    b.go("/groups/g/add");
    b.go("/groups/g"); // the save
    expect(b.back()).toBe("left the app");
  });

  it("an older copy that is not a stand-in is never skipped", () => {
    const b = browser("/");
    b.go("/groups/g");
    b.go("/groups/g/settle");
    b.go("/groups/h");
    b.go("/groups/g"); // a different way back to g: an ordinary new page
    expect(b.back()).toBe("/groups/h");
    expect(b.back()).toBe("/groups/g/settle");
  });

  it("keepMarks copies only the marks", () => {
    expect(keepMarks({ __lpIdx: 3, __lpPrev: true, __lpPrevPath: "/x", __lpDup: false, ...({ other: 1 } as object) })).toEqual({ __lpIdx: 3, __lpPrev: true, __lpPrevPath: "/x", __lpDup: false });
    expect(keepMarks(null)).toEqual({});
  });
});
