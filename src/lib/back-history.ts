// Swipe back without repeats (founder, 25 Dec 2026: "back repeats pages").
//
// Each history entry carries a few small marks next to Next.js's own state:
//   __lpIdx      how far into this visit the entry is (0 = the screen the app opened on)
//   __lpPrev     true when the entry before it is a Loopin screen from this visit
//   __lpPrevPath the screen it was opened from
//   __lpDup      this entry stands in for the screen before it (see "back to the screen before")
//
// Two things used to add pages that swipe back then walked through again:
//   1. Going to the screen you're already on (a form coming back with an error, a tab, "?saved"):
//      that now updates the entry instead of adding one.
//   2. Going back by going forward (Save on Add expense opens the group again; Home from a group
//      you opened from Home): the form's entry is swapped for the screen, marked __lpDup, so the
//      next swipe back skips the older copy of the same screen.
// The on-screen Back arrow goes back in history when the screen before is a Loopin screen.
// Opened straight from a link (WhatsApp), it still opens the screen above.

export type BackMarks = { __lpIdx?: number; __lpPrev?: boolean; __lpPrevPath?: string; __lpDup?: boolean };

export type PushPlan =
  | { kind: "push"; marks: Required<BackMarks> }
  | { kind: "replace"; marks: BackMarks };

// What a push from `curPath` (whose entry has `cur` marks) to `to` should become.
// `to` is null when the push has no address (an overlay such as a story: Back closes it).
export function planPush(cur: BackMarks | null | undefined, curPath: string, to: string | null): PushPlan {
  const c = cur ?? {};
  const idx = c.__lpIdx ?? 0;
  if (to !== null && to === curPath) {
    return { kind: "replace", marks: { __lpIdx: idx, __lpPrev: c.__lpPrev ?? false, __lpPrevPath: c.__lpPrevPath, __lpDup: c.__lpDup ?? false } };
  }
  if (to !== null && c.__lpPrev && c.__lpPrevPath === to) {
    return { kind: "replace", marks: { __lpIdx: idx, __lpPrev: true, __lpPrevPath: to, __lpDup: true } };
  }
  return { kind: "push", marks: { __lpIdx: idx + 1, __lpPrev: true, __lpPrevPath: curPath, __lpDup: false } };
}

// After a swipe back: should it carry on one more step? Only when leaving a stand-in for the screen
// before (__lpDup) lands on that same screen, moving backwards. On the screen the app opened on, that
// extra step leaves Loopin, which is what the swipe meant.
export function skipAfterPop(left: { idx: number; path: string; dup: boolean }, landed: BackMarks | null | undefined, landedPath: string): boolean {
  const l = landed ?? {};
  return left.dup && l.__lpIdx !== undefined && l.__lpIdx < left.idx && landedPath === left.path;
}

// The marks of the current entry, to copy onto a replace that would otherwise drop them.
export function keepMarks(cur: BackMarks | null | undefined): BackMarks {
  const c = cur ?? {};
  const out: BackMarks = {};
  if (c.__lpIdx !== undefined) out.__lpIdx = c.__lpIdx;
  if (c.__lpPrev !== undefined) out.__lpPrev = c.__lpPrev;
  if (c.__lpPrevPath !== undefined) out.__lpPrevPath = c.__lpPrevPath;
  if (c.__lpDup !== undefined) out.__lpDup = c.__lpDup;
  return out;
}
