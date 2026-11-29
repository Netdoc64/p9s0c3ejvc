/**
 * Löschfristen (DSGVO Art. 5 Abs. 1 lit. e — Speicherbegrenzung).
 *
 * Gelöscht wird nur, was seinen Zweck erfüllt hat: Anmelde-Codes, Sitzungen,
 * Autorisierungscodes, Betriebsprotokolle, zugestellte Ereignisse. Bestellungen,
 * Rechnungen, Positionen, Gutschriften und alles Buchungsrelevante bleiben
 * unberührt (§ 147 AO, § 257 HGB, GoBD: 10 Jahre) — dafür gibt es die
 * Pseudonymisierung, nicht diesen Job.
 *
 * Jede Frist zählt ab dem Zeitpunkt, an dem der Eintrag NUTZLOS wurde (Ablauf,
 * Zustellung, Laufende), nicht ab Anlage. Die Tabelle dazu steht in
 * `docs/datenschutz-fristen.md`; ändert sich eine Frist, dann hier UND dort
 * (ein Test vergleicht beide).
 */

const DAY_MS = 24 * 60 * 60 * 1000;

export const RETENTION_DAYS = {
  /**
   * Kunden-Anmelde-Codes (`auth_magic_link_tokens`): gültig 10 Minuten. Sieben
   * Tage nach Ablauf reichen, um Missbrauch (viele Fehlversuche) nachzuvollziehen.
   */
  customer_login_codes: 7,
  /** Mitarbeiter-Anmelde-Codes (`staff_login_codes`): wie bei Kunden. */
  staff_login_codes: 7,
  /**
   * OAuth-Autorisierungscodes (`auth_authorization_codes`): einmalig, Minuten
   * gültig. Ein Tag nach Ablauf genügt für Fehlersuche.
   */
  authorization_codes: 1,
  /**
   * Refresh-Tokens (`auth_refresh_tokens`): eine ganze Rotations-Familie wird
   * erst gelöscht, wenn ihr JÜNGSTES Token seit 30 Tagen abgelaufen ist. Solange
   * ein Glied lebt, braucht die Replay-Erkennung die alten Glieder.
   */
  refresh_token_families: 30,
  /** Cron-Protokoll (`cron_runs`): Betriebsdaten ohne Personenbezug, 90 Tage für Fehlersuche und Trends. */
  cron_runs: 90,
  /**
   * Zugestellte Outbox-Ereignisse (`outbox_events` status=delivered, samt ihrer
   * `webhook_deliveries`): Nutzlast kann Bestelldaten tragen. 30 Tage nach
   * Zustellung, damit ein Empfänger Ausfälle noch nachfragen kann.
   */
  delivered_outbox_events: 30,
  /**
   * Unzustellbare Outbox-Ereignisse (status=dead_letter, samt Zustellprotokoll):
   * 90 Tage ab Anlage — Zeit genug, eine kaputte Händler-Anbindung zu reparieren
   * und nachzuliefern. Entscheidung des Betreibers vom 29.11.2026. Ab Anlage, weil
   * dead_letter keinen eigenen Zeitstempel trägt; die Zustellversuche enden lange
   * vor Ablauf der Frist.
   */
  dead_letter_outbox_events: 90,
} as const;

export type RetentionKey = keyof typeof RETENTION_DAYS;
export type PurgeCounts = Record<RetentionKey, number>;

function cutoff(now: Date, key: RetentionKey): string {
  return new Date(now.getTime() - RETENTION_DAYS[key] * DAY_MS).toISOString();
}

/**
 * Löscht alles, dessen Frist abgelaufen ist. Läuft als ein D1-Batch (eine
 * Transaktion): entweder alle Fristen greifen oder keine.
 */
export async function purgeExpired(d1: D1Database, now = new Date()): Promise<PurgeCounts> {
  const deliveredCut = cutoff(now, "delivered_outbox_events");
  const deadCut = cutoff(now, "dead_letter_outbox_events");
  const results = await d1.batch([
    d1.prepare("DELETE FROM auth_magic_link_tokens WHERE expires_at < ?").bind(cutoff(now, "customer_login_codes")),
    d1.prepare("DELETE FROM staff_login_codes WHERE expires_at < ?").bind(cutoff(now, "staff_login_codes")),
    d1.prepare("DELETE FROM auth_authorization_codes WHERE expires_at < ?").bind(cutoff(now, "authorization_codes")),
    d1.prepare(
      "DELETE FROM auth_refresh_tokens WHERE family_id IN (SELECT family_id FROM auth_refresh_tokens GROUP BY family_id HAVING MAX(expires_at) < ?)",
    ).bind(cutoff(now, "refresh_token_families")),
    d1.prepare("DELETE FROM cron_runs WHERE started_at < ? AND status != 'running'").bind(cutoff(now, "cron_runs")),
    // Zustellprotokolle zuerst — sie verweisen per Fremdschlüssel auf das Ereignis.
    d1.prepare(
      "DELETE FROM webhook_deliveries WHERE event_id IN (SELECT id FROM outbox_events WHERE status = 'delivered' AND delivered_at < ?)",
    ).bind(deliveredCut),
    d1.prepare("DELETE FROM outbox_events WHERE status = 'delivered' AND delivered_at < ?").bind(deliveredCut),
    d1.prepare(
      "DELETE FROM webhook_deliveries WHERE event_id IN (SELECT id FROM outbox_events WHERE status = 'dead_letter' AND created_at < ?)",
    ).bind(deadCut),
    d1.prepare("DELETE FROM outbox_events WHERE status = 'dead_letter' AND created_at < ?").bind(deadCut),
  ]);
  const n = (i: number) => results[i]?.meta.changes ?? 0;
  return {
    customer_login_codes: n(0),
    staff_login_codes: n(1),
    authorization_codes: n(2),
    refresh_token_families: n(3),
    cron_runs: n(4),
    delivered_outbox_events: n(6),
    dead_letter_outbox_events: n(8),
  };
}
