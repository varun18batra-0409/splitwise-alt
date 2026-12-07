import type { Db } from "./events";
import { GroupChanged, groupChangedText } from "./money-guard";
import { SettlingStopped, settlingIn } from "./settling-db";
import type { Settling } from "./settling";

// "Is this person still allowed to do this?", asked INSIDE the write that saves the change.
//
// Most screens check the person (still in the group? settling up only?) before they save, then write in a separate step. Someone can be
// removed, or brought back as "settling up only", in that gap. Call this as the first thing in the transaction that writes:
// it throws, the transaction rolls back, and nothing at all is saved (no history line, no request key, no bill or run change).
//
// hold (default true): write first. A write that matches nothing real (deletedAt stays null) takes SQLite's single write lock from that moment,
// so everything read afterwards is current (the same house pattern as guardGroup in money-guard.ts). Pass hold:false where guardGroup, or another
// write on the group, already ran earlier in the same transaction.
// settling "refuse": someone settling up only is refused (SettlingStopped). "allow": only membership is checked.
// known: the settling people as already read inside this transaction (saves a second read).
export async function requireActorNow(
  tx: Db,
  groupId: string,
  actorId: string,
  o: { settling: "refuse" | "allow"; hold?: boolean; known?: ReadonlyMap<string, Settling> },
): Promise<void> {
  if (o.hold !== false) {
    const held = await tx.group.updateMany({ where: { id: groupId, deletedAt: null }, data: { deletedAt: null } });
    if (held.count !== 1) throw new GroupChanged("gone");
  }
  const me = await tx.member.findFirst({ where: { id: actorId, groupId }, select: { leftAt: true, removedAt: true } });
  if (!me || me.leftAt || me.removedAt) throw new GroupChanged("actor_left");
  if (o.settling === "refuse") {
    const settling = o.known ?? (await settlingIn(tx, groupId));
    if (settling.has(actorId)) throw new SettlingStopped();
  }
}

// The words for a refusal thrown by requireActorNow (existing texts only); null when it is some other error.
export function capabilityRefusal(err: unknown): string | null {
  if (err instanceof GroupChanged) return groupChangedText(err);
  if (err instanceof SettlingStopped) return err.message;
  return null;
}
