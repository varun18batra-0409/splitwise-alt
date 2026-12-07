import type { Db } from "./events";
import { netBalancesDb } from "./balances-db";
import { settlingIn } from "./settling-db";

// Who is the "someone still settling up" on a covering payment? The people settling up only in this group who are on the other side of the
// leaver now: for a "from" cover (the leaver is owed) those who owe money (net below 0); for "to" (the leaver owed) those who are owed (above 0).
// Oldest member first. Empty when nobody can be named any more (they paid, or were moved out again): the screen then says "someone".
export async function coverSettlerNames(client: Db, groupId: string, side: "from" | "to"): Promise<string[]> {
  const settling = await settlingIn(client, groupId);
  if (!settling.size) return [];
  const net = (await netBalancesDb([groupId])).get(groupId)?.net ?? {};
  const rows = await client.member.findMany({ where: { groupId, id: { in: [...settling.keys()] } }, select: { id: true, name: true }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
  return rows.filter((m) => (side === "from" ? (net[m.id] ?? 0) < 0 : (net[m.id] ?? 0) > 0)).map((m) => m.name);
}
