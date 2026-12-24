"use client";

import { useEffect } from "react";
import { keepMarks, planPush, skipAfterPop, type BackMarks } from "@/lib/back-history";

// Swipe back without repeats: see src/lib/back-history.ts.
// Installed before Next.js's own history handling (a child's effect runs before its parent's), so Next.js
// keeps calling through these. Nothing here changes how any screen looks.
export function BackHistory() {
  useEffect(() => {
    const h = window.history;
    const push0 = h.pushState.bind(h);
    const replace0 = h.replaceState.bind(h);
    const marks = (): BackMarks => ((h.state ?? {}) as BackMarks);
    const pathOf = (url: string | URL) => new URL(url, location.href).pathname;

    // The screen the app opened on: the first of this visit unless it already carries marks (a reload).
    if (marks().__lpIdx === undefined) replace0({ ...(h.state ?? {}), __lpIdx: 0, __lpPrev: false, __lpDup: false }, "");
    let here = { idx: marks().__lpIdx ?? 0, path: location.pathname, dup: !!marks().__lpDup };
    const note = () => {
      here = { idx: marks().__lpIdx ?? 0, path: location.pathname, dup: !!marks().__lpDup };
    };

    h.pushState = function pushState(data: unknown, unused: string, url?: string | URL | null) {
      const plan = planPush(marks(), location.pathname, url == null ? null : pathOf(url));
      const next = { ...((data ?? {}) as object), ...plan.marks };
      if (plan.kind === "push") push0(next, unused, url);
      else replace0(next, unused, url);
      note();
    };
    h.replaceState = function replaceState(data: unknown, unused: string, url?: string | URL | null) {
      // Next.js writes a fresh state object on every screen: keep this entry's marks on it.
      replace0({ ...((data ?? {}) as object), ...keepMarks(marks()), ...keepMarks(data as BackMarks) }, unused, url);
      note();
    };

    const onPop = () => {
      const left = here;
      note();
      if (skipAfterPop(left, marks(), location.pathname)) h.back();
    };
    window.addEventListener("popstate", onPop);

    // Every on-screen Back arrow (aria-label "Back"): back in history when the screen before is ours,
    // so it does what a swipe does. Opened from a link (nothing of ours behind), the link opens the screen above.
    const onClick = (e: MouseEvent) => {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      const a = (e.target as Element | null)?.closest?.('a[aria-label="Back"]');
      if (!a || !marks().__lpPrev) return;
      e.preventDefault();
      e.stopPropagation();
      h.back();
    };
    document.addEventListener("click", onClick, true);

    return () => {
      h.pushState = push0;
      h.replaceState = replace0;
      window.removeEventListener("popstate", onPop);
      document.removeEventListener("click", onClick, true);
    };
  }, []);
  return null;
}
