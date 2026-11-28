# Runbook — Disaster Restore (D1)

**Backup-Quelle:** R2 (Binding `ASSETS`) unter `backups/d1/<YYYY-MM-DD>/<YYYY-MM-DD>-<HH>/`:
je Tabelle `<tabelle>.jsonl` plus `_manifest.json` (Zeilen und sha256 je Tabelle).
Cron-Job `backup-snapshot` (`src/cron/jobs/backup-daily.ts`), stündlich zur vollen Stunde, 30 Tage Aufbewahrung.
**RTO-Ziel:** 4h, **RPO-Ziel:** 1h.

## Was gesichert wird — und was nicht

Die Liste steht in `src/services/backup.ts` (`BACKUP_TABLES`, Eltern vor Kindern,
weil der Restore in dieser Reihenfolge einspielt). Jede Tabelle aus `migrations/`
muss dort stehen oder in `BACKUP_EXCLUDED` mit Grund; `tests/services/backup-tables.spec.ts`
lässt die CI sonst rot werden. Bewusst ausgenommen:

| Tabelle | Grund |
|---|---|
| `_migrations_meta` | schreibt jede Migration beim Einspielen des Schemas selbst |
| `idempotency_locks` | kurzlebige Sperren; der Antwort-Body liegt nur 24h in KV, ein zurückgespielter `in_flight`-Lock blockierte Wiederholungen mit 409 |

Außerhalb der D1-Sicherung: Bestand in den Durable Objects (siehe unten), KV (regenerierbar),
die R2-Objekte selbst (Bilder, Rechnungs-PDFs).

**`tenant_module_credentials` ist nur Chiffrat** (AES-GCM, Schlüssel aus dem Worker-Secret
`MODULE_KEK`, Generation in `kek_version`). Nach einem Restore sind die Zeilen nur lesbar,
wenn der Ziel-Worker dasselbe `MODULE_KEK` in derselben Generation hat. Das Secret steht
nicht im Backup; es kommt aus dem Schlüsselspeicher des Business Managers. Ist es verloren,
müssen die Tenants ihre Modul-Zugänge neu eingeben.

## Läuft die Sicherung? (nur lesend)

```powershell
npx wrangler d1 execute DB --remote --env production --json --command "SELECT status, COUNT(*) AS n, MAX(started_at) AS last FROM cron_runs WHERE job_id = 'backup-snapshot' AND started_at > datetime('now', '-2 days') GROUP BY status"
```

```powershell
npx wrangler r2 object get grosshandel-assets-prod/backups/d1/<datum>/<datum>-<HH>/_manifest.json --remote --file manifest.json
```

Im Manifest darf kein `counts`-Wert `-1` sein (Tabelle gescheitert). Der Job meldet das
zusätzlich als Log-Ereignis `backup.incomplete` und Zähler `backup.table_failed`.
`wrangler r2 object` kennt kein `list`; den letzten Stand zeigt `cron_runs`, die Liste der
Objekte das Dashboard (R2 → Bucket → Präfix `backups/d1/`).

## Vor-Schritte (immer)

1. Incident anrufen, kommunizieren.
2. Schreibzugriff stoppen (Worker auf maintenance mode = Plan-Revision-Kandidat).
3. Backup-Hash verifizieren (`customMetadata.hash`).

## Restore in eine fresh D1-Instance

```bash
# 1. Neue D1-DB anlegen (Region wie Production)
wrangler d1 create grosshandel-restore --location weur

# 2. Schema einspielen (die DB steht noch in keiner wrangler.toml → je Datei)
for f in migrations/*.sql; do wrangler d1 execute grosshandel-restore --remote --yes --file "$f"; done
# PowerShell: Get-ChildItem migrations/*.sql | Sort-Object Name | ForEach-Object { npx wrangler d1 execute grosshandel-restore --remote --yes --file $_.FullName }

# 3. Stand wählen: Präfix backups/d1/<datum>/<datum>-<stunde> (stündlich, 30 Tage)
#    und zurückspielen. Das Skript lädt Manifest + Tabellen aus R2, prüft JEDEN
#    Hash gegen das Manifest, BEVOR es schreibt, spielt je Tabelle eine SQL-Datei
#    ein und zählt am Ende nach.
pnpm tsx scripts/restore-d1.ts --bucket grosshandel-assets-prod   --prefix backups/d1/2026-11-17/2026-11-17-21 --target grosshandel-restore --remote
```

## DO-Bestand nach D1-Restore neu aufbauen

**Nicht im D1-Backup: der Bestand in den Durable Objects** (StockDO). Bei einem
reinen D1-Schaden bleiben die DOs intakt und nichts ist zu tun. Gehen sie
verloren (oder wird D1 auf einen älteren Stand zurückgespielt und die DOs
weichen ab), wird `available` je tenant/warehouse/sku aus `stock_movements`
neu berechnet (Summe `qty_delta`; reserve/release/auto_release tragen 0).

1. **Plan ansehen** (nur lesend, nichts wird geschrieben). Standard ist die
   lokale D1; `--remote` liest die D1 per SELECT:

   ```bash
   pnpm tsx scripts/rebuild-stock.ts --db grosshandel-restore --remote --out plan.json
   ```

   Die Ausgabe nennt je DO-Schlüssel `available`, Anzahl Bewegungen und die
   Summe aktiver Chargen (`stock_batches`). Ein Hinweis „Chargen weichen ab"
   oder „negativer Bestand" vor dem Einspielen klären — der Zielwert kommt
   immer aus den Bewegungen.
2. **Einspielen** über den internen Queue-Auftrag `stock_rebuild`. Eine
   HTTP-Route gibt es bewusst nicht. Auslösen kann nur, wer an die Queue senden
   darf (Cloudflare-Konto bzw. Binding).

   | Feld | Bedeutung |
   |---|---|
   | `kind` | immer `"stock_rebuild"` |
   | `force` | `true` überschreibt einen abweichenden DO-Zustand. Ohne `force` bleibt er stehen (Ergebnis `exists`). |
   | `targets` | optional: der geprüfte Plan aus Schritt 1 (`plan.json`). Fehlt er, berechnet der Worker den Plan selbst aus D1. |

   Die Nachricht geht an die Outbox-Queue der Umgebung (`grosshandel-outbox`
   bzw. `grosshandel-outbox-staging`, siehe `wrangler.toml`):

   - **Dashboard:** Queues → Queue der Umgebung → Nachricht senden, Inhalt als JSON.
   - **API:** `POST https://api.cloudflare.com/client/v4/accounts/<ACCOUNT_ID>/queues/<QUEUE_ID>/messages`
     mit `{"body": {"kind": "stock_rebuild"}}`. Das Token kommt aus dem
     Schlüsselspeicher, nie aus einer Datei im Repo.

   Reihenfolge in der Praxis:
   1. Erst **ohne** `force` senden: `{"kind": "stock_rebuild"}`. Leere oder
      gleiche DOs werden aufgebaut bzw. bleiben `unchanged`.
   2. Das Ergebnis steht im Worker-Log als Ereignis `stock.rebuild` mit den
      Zählern `total`, `rebuilt`, `unchanged`, `exists` und `source` (`d1` oder
      `plan`).
   3. Nur wenn `exists > 0` und der Plan aus Schritt 1 geprüft ist: erneut mit
      `"force": true` senden, am besten mit `targets` aus `plan.json`.
      Nachrichten über 128 KB passen nicht in die Queue: bei großen Plänen
      `targets` weglassen, dann rechnet der Worker selbst aus D1.

   Fehler: Die Queue wiederholt den Auftrag (`msg.retry()`, höchstens
   `max_retries`, danach die Dead-Letter-Queue). Das ist gefahrlos, weil ein
   Wiederholen ohne `force` nichts überschreibt. Im Log stehen `queue.error`
   bzw. `queue.hard_fail` mit Code.

   Intern ruft der Auftrag `rebuildStockDO(env, targets, { force })` aus
   `src/services/stock-rebuild.ts` auf (DO-Aktion `/rebuild` per Stub).
3. **Was verloren geht:** offene Reservierungen (Warenkörbe, TTL ≤ 15 min) und
   noch nicht nach D1 gedrainte `pending_movements`. Bewegungen, die ein
   fehlgeschlagener Flush nur in KV (`stock:movements:lost:*`, 14 Tage) ablegte,
   vorher nach `stock_movements` einspielen, sonst fehlen sie im Bestand.
4. **Prüfen:** `GET` des Bestands je SKU über die Admin-API gegen `plan.json`
   stichprobenartig vergleichen; danach die Maintenance-Sperre aufheben.

## Cutover

1. `wrangler d1 list` zeigt beide DBs.
2. `wrangler.toml` bindings auf `grosshandel-restore` umstellen.
3. `wrangler deploy` mit neuer Binding.
4. Smoke-Test: `pnpm smoke` gegen Prod-URL.
5. Alte DB als `archived` markieren (nicht löschen — Plan-Revision Daten-Aufbewahrungsfrist).

## Probe-Wiederherstellung (Nachweis)

Immer in eine eigens angelegte Wegwerf-D1, nie in eine laufende Datenbank. Ablauf wie oben
(anlegen → Schema → `restore-d1.ts`), danach exakt nachzählen und die D1 löschen:

```powershell
npx wrangler d1 delete grosshandel-restore-probe --skip-confirmation
```

`restore-d1.ts` prüft am Ende nur „mindestens so viele Zeilen wie im Manifest". Für den
Nachweis zusätzlich je Tabelle exakt zählen, in EINER Abfrage mit Unterabfragen
(`SELECT (SELECT COUNT(*) FROM t1) AS t1, …`; ein `UNION ALL` über alle Tabellen bricht
mit „too many terms in compound SELECT" ab).

| Datum | Quelle | Stand | Tabellen | Zeilen | Abweichung | Dauer Anlegen / Schema / Restore |
|---|---|---|---|---|---|---|
| 2026-11-28 | Staging (`grosshandel-assets-staging`) | `backups/d1/2026-11-28/2026-11-28-18` | 31 | 5.364 | 0 | 7 s / 279 s (30 Migrationen) / 215 s |

Befund 2026-11-28: Die Sicherung damals umfasste 31 Tabellen; 17 Tabellen aus den
Migrationen 0019–0030 fehlten (u. a. `staff_users`, `tenant_modules`,
`tenant_module_credentials`, `sourcing_rules`, `supplier_*`, `api_key_issuances`,
`customer_order_operations`). Seit diesem Stand stehen sie in `BACKUP_TABLES`; die erste
Sicherung mit allen Tabellen entsteht nach dem nächsten Deploy der jeweiligen Umgebung.
Rechenwert für die RTO: rund 8 Minuten bei ~5.000 Zeilen, Hauptanteil Schema und je ein
wrangler-Aufruf je Tabelle — bei echten Datenmengen erneut messen.

## DR-Drill (jährlich)

`.github/workflows/dr-drill.yml` triggered Yearly: Restore in Staging-D1, Smoke-Test, Report. Plan-Revision-Kandidat (initial leer).
