# Datenschutz: Löschfristen

Speicherbegrenzung nach DSGVO Art. 5 Abs. 1 lit. e. Der Cron-Job `dsgvo-retention`
(täglich `30 3 * * *`, `src/cron/jobs/dsgvo-retention.ts`) löscht, was seinen Zweck
erfüllt hat. Die Fristen stehen als Konstanten in
[`src/services/dsgvo-retention.ts`](../src/services/dsgvo-retention.ts) (`RETENTION_DAYS`);
ein Test vergleicht sie mit der Tabelle unten. Ändert sich eine Frist, dann an beiden Stellen.

Jede Frist zählt ab dem Zeitpunkt, an dem der Eintrag nutzlos wurde (Ablauf, Zustellung,
Laufende), nicht ab Anlage.

## Vom Job gelöscht

<!-- fristen:start -->
| Daten | Tabelle | Schlüssel | Frist (Tage) | Ab | Grund |
|---|---|---|---|---|---|
| Kunden-Anmelde-Codes | `auth_magic_link_tokens` | `customer_login_codes` | 7 | Ablauf | Code gilt 10 Minuten; eine Woche reicht, um Fehlversuche/Missbrauch nachzuvollziehen |
| Mitarbeiter-Anmelde-Codes | `staff_login_codes` | `staff_login_codes` | 7 | Ablauf | wie Kunden-Codes; Ratenbegrenzung braucht nur 15 Minuten |
| OAuth-Autorisierungscodes | `auth_authorization_codes` | `authorization_codes` | 1 | Ablauf | einmalig, Minuten gültig; ein Tag für Fehlersuche |
| Refresh-Token-Familien | `auth_refresh_tokens` | `refresh_token_families` | 30 | Ablauf des jüngsten Tokens der Familie | Replay-Erkennung braucht alte Glieder, solange ein Glied lebt |
| Cron-Protokoll | `cron_runs` | `cron_runs` | 90 | Laufbeginn | Betriebsdaten ohne Personenbezug; Fehlersuche und Trends |
| Zugestellte Outbox-Ereignisse samt Zustellprotokoll | `outbox_events` (status `delivered`), `webhook_deliveries` | `delivered_outbox_events` | 30 | Zustellung | Nutzlast kann Bestelldaten tragen; Empfänger können Ausfälle noch nachfragen |
<!-- fristen:end -->

## Anderswo geregelt

| Daten | Frist | Wo | Grund |
|---|---|---|---|
| Idempotenz-Sperren (`idempotency_locks`, enthalten Antworten) | 25 Stunden | Job `idempotency-cleanup` | Wiederholschutz gilt 24 Stunden |
| Vorherige Geheimnisse nach Rotation | Karenzfrist der Rotation | Job `secret-rotation-cleanup` | nur für den Übergang nötig |
| R2-Backups der D1 | 30 Tage | Job `backup-daily` (`BACKUP_RETENTION_DAYS`) | pseudonymisierte PII soll nicht in alten Backups überdauern |

## Bewusst nicht gelöscht

| Daten | Tabelle | Grund |
|---|---|---|
| Bestellungen, Positionen, Kunden-Snapshot zum Bestellzeitpunkt | `orders`, `order_lines` | Handels- und Buchungsbeleg (§ 147 AO, § 257 HGB, GoBD: 10 Jahre); Kunde wird stattdessen pseudonymisiert |
| Rechnungen, Rechnungsnummernkreis | `invoices`, `invoice_number_seq` | GoBD: 10 Jahre, lückenlose Nummern |
| Kundenstamm | `customers` | löscht der Händler (Soft-Delete) oder pseudonymisiert ihn auf Antrag (`POST /v1/dsgvo/pseudonymize-customer`) |
| Einkaufsanforderungen | `supplier_purchase_requests` | tragen keine personenbezogenen Daten (SKU, Menge, Lieferant), buchungsrelevant |
| Unzustellbare Outbox-Ereignisse | `outbox_events` (status `dead_letter`) | brauchen manuelle Bearbeitung; Frist offen (siehe unten) |

## Offene Fragen an den Betreiber

Diese Fristen sind technisch begründet, nicht rechtlich geprüft:

- Reichen die Fristen oben, oder verlangt das Verarbeitungsverzeichnis andere?
- Wie lange dürfen `dead_letter`-Ereignisse liegen bleiben?
- Retouren (Durable Object je Bestellung) können Freitext des Kunden tragen. Sie gelten hier als Teil des Bestellbelegs und werden weder gelöscht noch pseudonymisiert — ist das so gewollt?
- `orders.customer_snapshot` bleibt bei Pseudonymisierung im Klartext (Rechnungsempfänger). Muss das in der Auskunft an Betroffene ausdrücklich stehen? (Der Export nennt es in `notes`.)
