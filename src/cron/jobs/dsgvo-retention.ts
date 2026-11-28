import { purgeExpired } from "../../services/dsgvo-retention";
import type { CronJob } from "../registry";

/**
 * DSGVO-Speicherbegrenzung: löscht abgelaufene Anmelde-Codes, tote Sitzungen,
 * alte Cron-Protokolle und zugestellte Outbox-Ereignisse nach ihren Fristen
 * (`src/services/dsgvo-retention.ts`). Rechnungs- und Buchungsdaten nie.
 *
 * Teilt sich den Ausdruck `30 3 * * *` mit secret-rotation-cleanup — der
 * Scheduler startet alle Jobs eines Ausdrucks nacheinander.
 */
export const dsgvoRetentionJob: CronJob = {
  id: "dsgvo-retention",
  cron: "30 3 * * *",
  description: "Löscht abgelaufene Anmelde-Codes, Sitzungen, Cron-Protokolle und zugestellte Outbox-Ereignisse nach Frist.",
  pause_after_failures: 5,
  handler: async ({ env }) => {
    const counts = await purgeExpired(env.DB);
    console.log(JSON.stringify({ level: "info", event: "dsgvo.retention", deleted: counts }));
  },
};
