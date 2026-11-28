import type { Env } from "../env";
import { allJobs, getJobByCron, getJobsByCron, registerJob } from "./registry";
import { runJob } from "./runner";
import { supplierSyncJob } from "./jobs/supplier-sync";
import { opsWatchJob } from "./jobs/ops-watch";
import { heartbeatJob } from "./jobs/heartbeat";
import { fefoRecheckJob } from "./jobs/fefo-recheck";
import { secretRotationCleanupJob } from "./jobs/secret-rotation-cleanup";
import { pricingFeedPullJob } from "./jobs/pricing-feed-pull";
import { outboxSweepJob } from "./jobs/outbox-sweep";
import { backupDailyJob } from "./jobs/backup-daily";
import { idempotencyCleanupJob } from "./jobs/idempotency-cleanup";
import { dsgvoRetentionJob } from "./jobs/dsgvo-retention";

let bootstrapped = false;

export function bootstrapCronRegistry(): void {
  if (bootstrapped) return;
  registerJob(heartbeatJob);
  registerJob(supplierSyncJob);
  registerJob(opsWatchJob);
  registerJob(fefoRecheckJob);
  registerJob(secretRotationCleanupJob);
  registerJob(pricingFeedPullJob);
  registerJob(outboxSweepJob);
  registerJob(backupDailyJob);
  registerJob(idempotencyCleanupJob);
  registerJob(dsgvoRetentionJob);
  bootstrapped = true;
}

bootstrapCronRegistry();

export async function scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
  bootstrapCronRegistry();
  const jobs = getJobsByCron(controller.cron);
  if (jobs.length === 0) {
    console.error(JSON.stringify({ level: "error", error_code: "GH-CRON-001", detail: "no_job_for_cron", cron: controller.cron }));
    return;
  }
  // Nacheinander: jeder Job hat sein eigenes Lock und seinen eigenen cron_runs-Eintrag;
  // ein Fehler im einen hält den nächsten nicht auf (runJob fängt ihn).
  for (const job of jobs) {
    try {
      const result = await runJob(job, env, ctx, "cron");
      console.log(JSON.stringify({ level: result.status === "failed" ? "error" : "info", event: "cron.run", ...result }));
    } catch (err) {
      console.error(JSON.stringify({ level: "error", error_code: "GH-CRON-001", event: "cron.run", job_id: job.id, detail: err instanceof Error ? err.message : String(err) }));
    }
  }
}

export { allJobs, getJobByCron, getJobsByCron, registerJob };
export { runJob };
