import { notFound, redirect } from "next/navigation";
import { bounceIfDirect } from "@/lib/direct-db";
import { db } from "@/lib/db";
import { getMyMemberId, privatePath } from "@/lib/identity";
import { ErrorNote, PageHeader, primaryButtonClass } from "@/components/ui";
import { moveOutAction } from "@/app/bill-actions";
import { moveOutPreview, waitKey } from "@/lib/home/moving-db";
import { formatMoney } from "@/lib/money";
import { niceDate } from "@/lib/format";
import { dayKey } from "@/lib/dates";
import { getTimeZone } from "@/lib/tz";
import { FreshKey } from "@/components/FreshKey";
import { addMonths } from "@/lib/home/month";
import { leaverOf } from "@/lib/left-view-db";
import { MoveOutButton } from "@/components/MoveOutButton";
import { moveOutConfirm } from "@/lib/move-confirm";
import { DateField } from "@/components/DateField";
import { readNotes } from "@/lib/flash";
import { pickAdmin } from "@/lib/group-admin";
import { SelectField } from "@/components/SelectField";
import { COVER_PICK_LABEL, movePaymentsLine } from "@/lib/settling";

const monthLabel = (period: string) => new Date(`${period}-15T12:00:00Z`).toLocaleDateString("en-IN", { month: "short", timeZone: "UTC" });

// Someone moving out of the flat: their share for the days they stayed, their
// deposit, and the exact final payments — then they're marked as moved out.
export default async function MoveOutPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string; memberId: string }>;
  searchParams: Promise<{ day?: string; cover?: string; error?: string }>;
}) {
  const { id, memberId } = await params;
  await bounceIfDirect(id); // a pair of two people has no group screens: its person page instead
  const sp = await searchParams;
  const notes = await readNotes(sp, `/groups/${id}/people/${memberId}/move`);
  const group = await db.group.findUnique({ where: { id }, include: { members: { orderBy: [{ createdAt: "asc" }, { id: "asc" }] } } });
  if (!group || group.deletedAt) notFound();
  const myId = await getMyMemberId(group.id);
  if (!myId || !group.members.some((m) => m.id === myId)) redirect(await privatePath(id));
  // Someone who left (or was removed) reads the group only on its main screen, up to the day they left.
  if (await leaverOf(myId)) redirect(`/groups/${group.id}`);
  const leaver = group.members.find((m) => m.id === memberId && !m.leftAt);
  if (!leaver) notFound();

  const tz = await getTimeZone();
  const today = dayKey(new Date(), tz);
  const lastDay = /^\d{4}-\d{2}-\d{2}$/.test(sp.day ?? "") ? sp.day! : today;
  const p = await moveOutPreview(group.id, leaver.id, lastDay, new Date(), myId, tz, String(sp.cover ?? "").slice(0, 60));
  const money = (n: number) => formatMoney(n, group.currency);
  const name = (mid: string) => (mid === myId ? "you" : group.members.find((m) => m.id === mid)?.name ?? "someone");
  const Name = (mid: string) => (mid === myId ? "You" : group.members.find((m) => m.id === mid)?.name ?? "Someone");
  const others = group.members.filter((m) => !m.leftAt && m.id !== leaver.id);
  const memberName = (mid: string) => group.members.find((m) => m.id === mid)?.name ?? "someone";
  const handovers = p.ok ? p.handovers.map((h) => ({ amount: h.amount, sharerName: memberName(h.sharerId), billName: h.billName, toName: memberName(h.to) })) : [];
  // A covering payment says who it is for, so it doesn't read as a repeat of the person's own square-up: "Nupur pays you · covering Riya" (the leaver is
  // owed), "You pay Nupur · for Riya" (the leaver owes).
  const settlingNames = p.ok && p.cover ? p.cover.settling.join(" and ") : "";
  const payList = (list: { from: string; to: string; amount: number; cover?: "from" | "to" }[]) =>
    list.length === 0 ? (
      <p className="text-sm text-gray-500">
        Nothing to pay: {name(leaver.id)} {leaver.id === myId ? "are" : "is"} square.
      </p>
    ) : (
      <ul className="space-y-2">
        {list.map((t) => (
          <li key={`${t.from}-${t.to}${t.cover ? "-cover" : ""}`} className="flex items-center justify-between border border-line px-4 py-3 text-sm rounded-2xl">
            <span>
              <strong className="font-semibold">{Name(t.from)}</strong> <span className="text-gray-500">{t.from === myId ? "pay" : "pays"}</span>{" "}
              <strong className="font-semibold">{name(t.to)}</strong>
              {t.cover && settlingNames && <span className="text-gray-500" data-cover-for> · {t.cover === "from" ? "covering" : "for"} {settlingNames}</span>}
            </span>
            <span className={`money text-[17px] tabular-nums ${t.to === myId ? "text-owed" : t.from === myId ? "text-owe" : ""}`}>{money(t.amount)}</span>
          </li>
        ))}
      </ul>
    );
  // Short, so it stays on one line (no lone "out" on line 2); a long name wraps evenly.
  const title = leaver.id === myId ? "You’re moving out" : `${leaver.name} moves out`;

  // Only the person moving out, or whoever looks after the flat, can confirm a move-out (the server refuses everyone else).
  // Anyone else in the flat sees the numbers, read-only, with a line saying who can do it.
  const admin = pickAdmin(group.members);
  const canConfirm = leaver.id === myId || admin?.id === myId;

  const squaring = p.ok ? (
    <section>
      <h2 className="mb-3 font-display text-[19px] font-semibold">Squaring up</h2>
      <dl className="space-y-2.5 text-sm">
        <div className="flex justify-between">
          <dt>Balance today</dt>
          <dd className="money shrink-0 tabular-nums">{p.balanceToday > 0 ? `gets ${money(p.balanceToday)}` : p.balanceToday < 0 ? `owes ${money(-p.balanceToday)}` : "square"}</dd>
        </div>
        {p.bills.map((b) => (
          <div key={`${b.name}-${b.period}`} className="flex justify-between">
            <dt>
              {b.name}{" "}
              <span className="text-gray-500">
                · {monthLabel(b.period)}, {b.days} of {b.monthDays} days
              </span>
            </dt>
            {/* A deduction is neither good nor bad news: plain text, no green, no minus sign. */}
            <dd className="money shrink-0 tabular-nums text-fg/80" data-deduction>less {money(b.before - b.after)}</dd>
          </div>
        ))}
        {/* Daily bills (milk ...) added with "Add it now" are in the final payments, so they are in this list too (it follows the tick). */}
        {p.daily
          .filter((d) => !d.unsupported && d.amount > 0)
          .map((d) => (
            <div key={`daily-${d.billId}`} className="hidden justify-between group-has-[input[name=addDaily]:checked]/mv:flex" data-daily-line>
              <dt>
                {d.name} <span className="text-gray-500">({d.days} {d.days === 1 ? "day" : "days"})</span>
              </dt>
              <dd className="money shrink-0 tabular-nums text-fg/80">+ {money(d.amount)}</dd>
            </div>
          ))}
        {!canConfirm && p.deposit && (
          <div className="flex justify-between" data-deposit-line>
            <dt>Deposit {money(p.deposit.amount)}</dt>
            <dd className="shrink-0 text-gray-500">not chosen yet</dd>
          </div>
        )}
      </dl>
      {/* A flatmate who stays covers the part that a person still settling up owes (or is owed): a real payment, already in the list below. */}
      {p.cover && !p.needsPick && (
        // (Follows the "Add it now" tick like the payments below, so the amount shown is the one recorded.)
        p.coverWithDaily && p.coverWithDaily.text !== p.cover.text ? (
          <>
            <p className="mt-3 hidden rounded-2xl bg-mist px-4 py-3 text-sm group-has-[input[name=addDaily]:checked]/mv:block" data-cover-line>
              {p.coverWithDaily.text}
            </p>
            <p className="mt-3 rounded-2xl bg-mist px-4 py-3 text-sm group-has-[input[name=addDaily]:checked]/mv:hidden" data-cover-line>
              {p.cover.text}
            </p>
          </>
        ) : (
          <p className="mt-3 rounded-2xl bg-mist px-4 py-3 text-sm" data-cover-line>
            {p.cover.text}
          </p>
        )
      )}
      {p.bills.length > 0 && (
        <p className="mt-2 text-xs text-gray-500">Bills are re-split: {name(leaver.id)} keep{leaver.id === myId ? "" : "s"} a share only for the days there; the rest goes to the others.</p>
      )}
    </section>
  ) : null;

  return (
    <>
      <PageHeader title={title} back={`/groups/${group.id}/people`} />
      {notes.error && <ErrorNote>{notes.error.slice(0, 160)}</ErrorNote>}

      {/* Changing the day reloads the numbers below. */}
      {canConfirm && !(p.ok && p.settlingSquare) && (
      <form method="get" className="mb-7 flex flex-wrap items-end gap-x-2 gap-y-3 border-y border-line py-3.5" data-allow-repeat="1">
        <label className="min-w-[9rem] flex-1">
          <span className="block text-sm text-gray-500">Last day in the flat</span>
          <DateField name="day" defaultValue={lastDay} max={today} min={`${addMonths(today.slice(0, 7), -1)}-01`} className="mt-1" clearable={false} />
        </label>
        {p.ok && p.cover && (p.cover.options.length > 1 || p.needsPick) && (
          <label className="min-w-[9rem] flex-1" data-cover-pick>
            <span className="block text-sm text-gray-500">{COVER_PICK_LABEL}</span>
            <SelectField name="cover" defaultValue={p.cover.coverId} className="mt-1">
              {p.needsPick && <option value="">Pick someone</option>}
              {p.cover.options.map((o) => (
                <option key={o.id} value={o.id}>
                  {o.name}
                </option>
              ))}
            </SelectField>
          </label>
        )}
        <button type="submit" className="shrink-0 whitespace-nowrap border border-line px-4 py-2.5 text-sm font-medium active:bg-mist rounded-full">
          Update
        </button>
      </form>
      )}

      {!p.ok ? (
        <ErrorNote>{p.error}</ErrorNote>
      ) : !canConfirm ? (
        <div className="space-y-6" data-move-out-readonly>
          {squaring}
          <p className="flex items-start gap-3 rounded-2xl bg-mist px-4 py-3 text-sm text-gray-500" data-move-out-who>
            <svg aria-hidden width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" className="mt-0.5 shrink-0">
              <circle cx="12" cy="12" r="9" />
              <path d="M12 11v5M12 8h.01" />
            </svg>
            <span>
              Only <strong className="font-medium text-fg">{leaver.name}</strong>
              {admin && admin.id !== leaver.id && (
                <>
                  {" "}or <strong className="font-medium text-fg">{admin.name}</strong> (admin)
                </>
              )}{" "}
              can confirm this move-out. You’ll get a note when they do.
            </span>
          </p>
        </div>
      ) : p.needsPick ? (
        // Nobody staying has joined Loopin, so no one is chosen for the person confirming: pick who covers it (above), and the payments appear.
        <p className="rounded-2xl bg-mist px-4 py-3 text-sm" data-cover-needed>
          Nobody staying has joined Loopin, so pick who covers it.
        </p>
      ) : (
        <form action={moveOutAction} className="group/mv space-y-8">
          <input type="hidden" name="groupId" value={group.id} />
          <input type="hidden" name="leaverId" value={leaver.id} />
          <input type="hidden" name="lastDay" value={lastDay} />
          {/* What this page worked out: the move-out refuses if the final payments are different by the time it is confirmed. */}
          <input type="hidden" name="expectKey" value={p.expectKey} />
          <input type="hidden" name="expectKeyDaily" value={p.expectKeyDaily} />
          {/* The deposit this person holds, as shown: the move-out refuses if it is different by then. */}
          {p.cover && <input type="hidden" name="coverId" value={p.cover.coverId} />}
          <input type="hidden" name="expectDeposit" value={p.deposit ? String(p.deposit.amount) : ""} />
          <FreshKey name="rid" />

          {squaring}

          {p.daily.length > 0 && (
            <section data-daily-bills>
              <h2 className="mb-1 font-display text-[19px] font-semibold">Daily bills this month</h2>
              <p className="mb-3 text-sm text-gray-500">
                These are added once the month is over, and then only for the people still here. {leaver.id === myId ? "Your" : `${leaver.name}’s`} share for the days there:
              </p>
              <ul className="space-y-2">
                {p.daily.map((d) => (
                  <li key={d.billId} className="rounded-2xl border border-line px-4 py-3 text-sm">
                    <span className="flex items-baseline justify-between gap-3">
                      <span>
                        {d.name}
                        <span className="text-gray-500">
                          {" "}
                          · {d.days} {d.days === 1 ? "day" : "days"}
                          {d.missed.length > 0 && ` (didn’t come ${d.missed.map((x) => `${x} ${monthLabel(lastDay.slice(0, 7))}`).join(", ")})`}
                        </span>
                      </span>
                      {!d.unsupported && <span className="money tabular-nums">{money(d.amount)}</span>}
                    </span>
                    {d.unsupported && <span className="mt-1 block text-xs text-gray-500">This one is shared by fixed amounts: work this one out by hand.</span>}
                  </li>
                ))}
              </ul>
              {p.daily.some((d) => !d.unsupported && d.amount > 0) && (
                <label className="mt-3 flex items-start gap-3 rounded-2xl border border-fg/15 px-4 py-3 has-[:checked]:border-fg has-[:checked]:bg-accent-soft has-[:checked]:shadow-[inset_0_0_0_0.5px_var(--color-fg)]">
                  <input type="checkbox" name="addDaily" value="1" defaultChecked className="mt-0.5 h-5 w-5 shrink-0" />
                  <span>
                    <span className="block font-medium">Add it now</span>
                    <span className="block text-xs text-gray-500">
                      Adds {leaver.id === myId ? "your" : "their"} share as an expense, and the month-end bill takes it off. Leave it off and nothing is charged after {leaver.id === myId ? "you leave" : "they leave"}.
                    </span>
                  </span>
                </label>
              )}
            </section>
          )}

          {p.deposit && (
            <section>
              <h2 className="mb-1 font-display text-[19px] font-semibold">Their deposit · {money(p.deposit.amount)}</h2>
              <p className="mb-3 text-sm text-gray-500">Held by {p.deposit.heldBy}. Who gives it back?</p>
              <div className="space-y-2">
                {others.map((m) => (
                  <label key={m.id} className="flex items-start gap-3 rounded-2xl border border-fg/15 px-4 py-3 has-[:checked]:border-fg has-[:checked]:bg-accent-soft has-[:checked]:shadow-[inset_0_0_0_0.5px_var(--color-fg)]">
                    <input type="radio" name="depositTo" value={m.id} className="mt-0.5 h-5 w-5 shrink-0" />
                    <span>
                      <span className="block font-medium">{Name(m.id)}, taking over the room</span>
                      <span className="block text-xs text-gray-500">
                        Pays {name(leaver.id)} {money(p.deposit!.amount)} directly; the deposit is then theirs
                      </span>
                    </span>
                  </label>
                ))}
                <label className="flex items-start gap-3 rounded-2xl border border-fg/15 px-4 py-3 has-[:checked]:border-fg has-[:checked]:bg-accent-soft has-[:checked]:shadow-[inset_0_0_0_0.5px_var(--color-fg)]">
                  <input type="radio" name="depositTo" value="" defaultChecked className="mt-0.5 h-5 w-5 shrink-0" />
                  <span>
                    <span className="block font-medium">{p.deposit.heldBy}, when the lease ends</span>
                    <span className="block text-xs text-gray-500">Kept on record until then, with any deductions</span>
                  </span>
                </label>
              </div>
            </section>
          )}

          <section>
            <h2 className="mb-3 font-display text-[19px] font-semibold">Final payments</h2>
            {p.daily.length > 0 && p.paymentsWithDaily !== p.payments ? (
              <>
                {/* Follows the "Add it now" tick, without any script. */}
                <div className="hidden group-has-[input[name=addDaily]:checked]/mv:block">{payList(p.paymentsWithDaily)}</div>
                <div className="group-has-[input[name=addDaily]:checked]/mv:hidden">{payList(p.payments)}</div>
              </>
            ) : (
              payList(p.payments)
            )}
          </section>

          <div>
            {/* What the button records, in the same small style as the line under it. It follows the "Add it now" tick like the list above. */}
            {p.daily.length > 0 && p.paymentsWithDaily !== p.payments ? (
              <>
                {movePaymentsLine(p.paymentsWithDaily.map((t) => t.amount), money) && (
                  <p className="mb-3 hidden text-center text-xs leading-relaxed text-gray-500 group-has-[input[name=addDaily]:checked]/mv:block">{movePaymentsLine(p.paymentsWithDaily.map((t) => t.amount), money)}</p>
                )}
                {movePaymentsLine(p.payments.map((t) => t.amount), money) && (
                  <p className="mb-3 text-center text-xs leading-relaxed text-gray-500 group-has-[input[name=addDaily]:checked]/mv:hidden">{movePaymentsLine(p.payments.map((t) => t.amount), money)}</p>
                )}
              </>
            ) : (
              movePaymentsLine(p.payments.map((t) => t.amount), money) && <p className="mb-3 text-center text-xs leading-relaxed text-gray-500">{movePaymentsLine(p.payments.map((t) => t.amount), money)}</p>
            )}
            <MoveOutButton
              className={primaryButtonClass}
              plain={moveOutConfirm({ leaverName: name(leaver.id), payments: p.payments.map((t) => ({ ...t, waits: p.waits.includes(waitKey(t)), cover: t.cover })), nameOf: Name, money, handovers })}
              withDaily={p.daily.length > 0 ? moveOutConfirm({ leaverName: name(leaver.id), payments: p.paymentsWithDaily.map((t) => ({ ...t, waits: p.waitsWithDaily.includes(waitKey(t)), cover: t.cover })), nameOf: Name, money, handovers }) : undefined}
            >
              Settle {leaver.id === myId ? "up" : leaver.name} &amp; mark as moved out
            </MoveOutButton>
            <p className="mt-3 text-center text-xs leading-relaxed text-gray-500">
              {Name(leaver.id)} stay{leaver.id === myId ? "" : "s"} in the history and leave{leaver.id === myId ? "" : "s"} the bills after {niceDate(p.lastDay)}.
              <br />
              {p.waits.length > 0 || p.waitsWithDaily.length > 0
                ? `The payments above are recorded as paid. Anyone paid who is on Loopin is asked to confirm; if they say it wasn’t received, ${leaver.id === myId ? "you are" : `${leaver.name} is`} back in the flat until it’s sorted. Everyone is told.`
                : "The payments above are recorded as paid. Everyone is told."}
            </p>
          </div>
        </form>
      )}
    </>
  );
}
