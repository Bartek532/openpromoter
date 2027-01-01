import { safeEqual } from "@/lib/crypto";
import { env } from "@/server/env";
import { runWorkerOnce } from "@/server/worker";

export const maxDuration = 300;

export async function GET(req: Request) {
  if (!env.CRON_SECRET || !safeEqual(req.headers.get("authorization") ?? "", `Bearer ${env.CRON_SECRET}`))
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  await runWorkerOnce();
  return Response.json({ ok: true });
}
