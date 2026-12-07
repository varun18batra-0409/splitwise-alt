import { headers } from "next/headers";
import { db } from "@/lib/db";
import { allow, clientIp } from "@/lib/rate-limit";
import { jobsReport, readJobHealth } from "@/lib/job-health";

// Did the daily job run, and did its bills part get through? Hours and a count only: no names, no groups, no data about anyone.
// A watchdog (.github/workflows/watchdog.yml) calls it every few hours: 200 when all is well, 503 when not.
export const dynamic = "force-dynamic";

export async function GET() {
  const noStore = { "Cache-Control": "no-store" };
  if (!(await allow(`health-jobs:${clientIp(await headers())}`, 60, 3600))) return Response.json({ error: "Too many checks" }, { status: 429, headers: noStore });
  const report = jobsReport(await readJobHealth(db), new Date());
  return Response.json(report, { status: report.ok ? 200 : 503, headers: noStore });
}
