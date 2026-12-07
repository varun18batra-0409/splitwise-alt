"use client";

import { useFormStatus } from "react-dom";

// One day of a daily bill's calendar. While the save is on its way the button is off, so a second tap can't send it twice.
// (The request also says exactly what it wants, "missed" or "came", so a resend can't flip the day back.)
export function MissedDayButton({ day, off, blocked }: { day: number; off: boolean; blocked: boolean }) {
  const { pending } = useFormStatus();
  return (
    <button
      type="submit"
      disabled={pending || blocked}
      aria-busy={pending}
      aria-label={`${day}: ${off ? "didn’t come" : "came"}`}
      aria-pressed={off}
      className={`h-9 w-full rounded-lg text-xs tabular-nums ${off ? "border border-dashed border-gray-400 text-gray-500 line-through" : "bg-mist text-fg"}`}
    >
      {day}
    </button>
  );
}
