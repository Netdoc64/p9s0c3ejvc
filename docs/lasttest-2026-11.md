# Lasttest der heißen Wege (Staging, 28.11.2026)

Ziel: Belastbarkeit vor echten Kunden nachweisen. Vorgabe: bei der Ziel-Last kein heißer Weg über **1 s p95**.

## Aufbau

- **Test-Tenant** `t_loadtest` auf Staging (`scripts/seed-load.ts`): 500 Artikel, 50 Kunden, ein Datei-Lieferant mit 500 Angeboten (jeder Artikel verknüpft), Preisliste mit Mengenstaffel (300 Artikel von Hand bepreist, 200 aus dem Quellenmix), 250 Kundensonderpreise, Quellenmix-Regel (Aufschlag 35 %, Rundung 5 ct). 300 Artikel haben Eigenbestand als Charge mit MHD, 200 nur den Lieferanten.
- **Lastskript** `scripts/load-hot-paths.ts`: misst jeden Weg einzeln, 30 s lang, und verteilt die Kunden-Wege auf alle 50 Kunden. Gemessen wird vom Client aus (Rheinland → Cloudflare DUS), die Zahlen enthalten also den Netzweg. Ein `201` mit `on_hold` zählt als Fehler, damit wirklich der gewollte Weg gemessen wird.
- **Zwei Profile:**
  - **Ziel:** 20 gleichzeitige Kunden mit je 1 s Denkpause (±50 %). So bedient ein Mensch die App.
  - **Stress:** 20 Kunden ohne Pause, also 70–200 Anfragen/s auf **einen** Weg. Das zeigt die Kapazitätsgrenze, kein reales Nutzerverhalten.
- **Vorher** ist der Stand von `main` (c495f67), **nachher** dieser Zweig, beide auf denselben Daten. Ausnahme: Der neue Katalog-Index (Migration 0032) war im Vorher-Lauf schon angelegt. Auf dem geteilten Staging habe ich ihn nicht wieder gelöscht. Seinen Effekt zeigen die D1-Insights: **1001 → 20 gelesene Zeilen** je Katalogseite. Im allerersten Lauf ohne Index lag die Katalog-Fehlerquote im Stress-Profil bei 51 %.

## Ergebnis: Ziel-Last (20 Kunden, 1 s Pause)

| Weg | Last | p50 vorher → nachher | p95 vorher | p95 nachher | p99 nachher | Fehler vorher | Fehler nachher |
|---|---|---|---|---|---|---|---|
| Katalog-Seite (20 Artikel, `available_quantity`) | 20 Kunden | 154 → 96 ms | 417 ms | **248 ms** | 463 ms | 0 % | 0 % |
| Katalog-Suche | 20 Kunden | 204 → 140 ms | 425 ms | **309 ms** | 469 ms | 0 % | 0 % |
| Preisvorschau | 20 Kunden | 273 → 243 ms | 351 ms | **316 ms** | 507 ms | 0 % | 0 % |
| Bestellung anlegen (3 Lagerpositionen) | 20 Kunden | 1.968 → 1.135 ms | 2.584 ms | **1.562 ms** | 1.681 ms | 0 % | 0 % |
| Bestellung bestätigen (inkl. Rechnung) | 20 Kunden | 1.698 → 1.138 ms | 2.032 ms | **1.474 ms** | 1.691 ms | 0 % | 0 % |
| Bestellung mit Lieferanten-Position anlegen | 20 Kunden | 1.559 → 1.150 ms | 1.872 ms | **1.415 ms** | 1.669 ms | 4,32 % | 0 % |
| … bestätigen | 20 Kunden | 1.537 → 1.190 ms | 1.803 ms | **1.401 ms** | 1.648 ms | 3,87 % | 0 % |
| `/v1/sourcing/offers` | 20 Kunden | 141 → 135 ms | 230 ms | **218 ms** | 330 ms | 0 % | 0 % |
| `/v1/sourcing/recompute` (500 Artikel) | 2 Inhaber | 11.150 → 913 ms | 11.233 ms | **1.322 ms** | 1.428 ms | 0 % | 0 % |
| `/v1/stock/overview` (50 Zeilen) | 20 Kunden | 190 → 174 ms | 442 ms | **418 ms** | 473 ms | 0 % | 0 % |

`recompute` ist ein Händlerweg und läuft hier mit 2 parallel (Inhaber klicken „neu rechnen“). In der Praxis läuft er per Zeitplan.

## Ergebnis: Stress (20 parallel, ohne Pause)

| Weg | Last | p50 vorher → nachher | p95 vorher | p95 nachher | p99 nachher | Fehler vorher | Fehler nachher |
|---|---|---|---|---|---|---|---|
| Katalog-Seite | 20 parallel | 192 → 110 ms | 271 ms | **153 ms** | 377 ms | 52,96 % | 27,77 % |
| Katalog-Suche | 20 parallel | 224 → 149 ms | 312 ms | **270 ms** | 403 ms | 50,09 % | 0 % |
| Preisvorschau | 20 parallel | 276 → 258 ms | 341 ms | **334 ms** | 441 ms | 0 % | 0 % |
| Bestellung anlegen | 20 parallel | 2.335 → 1.402 ms | 2.849 ms | **1.594 ms** | 1.713 ms | 98,26 % | 71,51 % |
| Bestellung bestätigen | 20 parallel | 1.721 → 1.241 ms | 2.137 ms | **1.484 ms** | 1.542 ms | 6,98 % | 33,56 % |
| Bestellung mit Lieferanten-Position anlegen | 20 parallel | – → 1.266 ms | – | **1.519 ms** | 1.995 ms | 100 % | 49,46 % |
| … bestätigen | 20 parallel | – → 1.251 ms | – | **1.451 ms** | 1.639 ms | – | 19,15 % |
| `/v1/sourcing/offers` | 20 parallel | 169 → 178 ms | 334 ms | **261 ms** | 412 ms | 62,38 % | 53,6 % |
| `/v1/sourcing/recompute` | 2 parallel | 11.008 → 869 ms | 11.081 ms | **1.029 ms** | 1.089 ms | 0 % | 0 % |
| `/v1/stock/overview` | 20 parallel | 191 → 166 ms | 295 ms | **282 ms** | 452 ms | 0 % | 0 % |

Fehler im Stress-Profil sind fast ausschließlich `D1 DB is overloaded. Too many resources consumed within a 10 second window`. Ab etwa 150 Anfragen/s auf die Katalogseite oder die Angebotsliste ist **die eine D1-Datenbank** am Ende. Jede Anfrage braucht 4–6 D1-Aufrufe, das sind 700–900 Abfragen/s. Dann scheitern auch andere Wege, denn das Limit gilt je Datenbank, nicht je Route. Die Latenzen der Stress-Tabelle gelten nur für die erfolgreichen Anfragen. Bestätigen hat nachher mehr Fehler, weil mehr Bestellungen überhaupt bis zum Bestätigen kommen (vorher scheiterten 98 % schon beim Anlegen).

## Was geändert wurde (je mit Messung)

| Engpass | Messung vorher | Änderung | Messung nachher |
|---|---|---|---|
| Katalogliste ohne passenden Index | 1001 gelesene Zeilen für 20 Treffer; Stress 51 % Fehler | Migration `0032`: Index `products(tenant_id, created_at) WHERE deleted_at IS NULL` | 20 Zeilen; Suche im Stress 50 % → 0 % Fehler |
| `getAvailable` schrieb bei jedem Lesen (`/scope` + `storage.put`) | 2 DO-Aufrufe je Artikel, Katalogseite = 40 | Lesen ohne `ensureScope`; bei Schreibwegen merkt sich jedes Isolat gesetzte Scopes | 1 DO-Aufruf je Artikel; Katalog p95 417 → 248 ms |
| Verfügbarkeit: 3 D1-Abfragen nacheinander | 3 Rundreisen | Standardlager per Unterabfrage, Bewegungen und Lieferantenmenge in einem `batch` | 1 Rundreise (in der Katalog-Zeile oben enthalten) |
| Mindest-Client-Version vor **jeder** Kunden-Anfrage aus D1 | häufigste Abfrage auf D1 | 30 s je Isolat gemerkt | eine Abfrage weniger je Kunden-Anfrage |
| `recompute`: je Artikel eine `price_list_items`-Abfrage, nacheinander | p95 11.233 ms | alle Preise der Liste in einer Abfrage | **p95 1.322 ms** |
| `listOffers` las und parste den ganzen Datei-Schnappschuss je Aufruf | ~75 KB JSON je Anfrage | erst nur die Revision lesen; Schnappschuss je Isolat und Revision gecacht | p95 230 → 218 ms (Ziel), 334 → 261 ms (Stress) |
| Bestellung: Reservieren und Buchen Zeile für Zeile | je Zeile ~4 Rundreisen nacheinander | alle Zeilen parallel; alles oder nichts bleibt (jede erfolgte Reservierung wird freigegeben) | anlegen p95 2.584 → 1.562 ms |
| `resolve` lud Kunde und Tenant je Zeile | 2 Abfragen je Position | einmal je Auftrag | (in der Zeile oben enthalten) |
| FEFO: 3 Abfragen je Zeile, Zeilen nacheinander | 3 Rundreisen × Zeilen | ein `batch` je Zeile, Zeilen parallel | (in der Zeile oben enthalten) |
| `ordersRepo.findById`: erst Auftrag, dann Positionen | 2 Rundreisen, beim Bestätigen ~9× | ein `batch` (zugleich ein konsistenter Stand) | bestätigen p95 2.032 → 1.474 ms |
| Rechnung: 3 unabhängige Lesezugriffe nacheinander | 3 Rundreisen | parallel, Auswertung in der alten Reihenfolge | (in der Zeile oben enthalten) |
| D1-Fehlerursache verschluckt | `cause` zeigte nur das SQL | außerhalb Production zusätzlich `err.cause` | Überlast wurde erst damit sichtbar |

Nicht angefasst: Auth, Rollen, Preis- und Steuerlogik, Rechnungsinhalt, Idempotenz.

## Was noch über 1 s liegt, und warum

**Bestellung anlegen und bestätigen liegen bei der Ziel-Last bei 1,4–1,6 s p95.** Das ist kein Lastproblem: Schon bei einem einzelnen Kunden dauert es 0,9–1,0 s. Eine temporäre Zeitmessung im Worker (nicht im Code) ergab:

- Jeder D1-Aufruf kostet **15–30 ms** (Rundreise vom Worker zur D1-Primärinstanz). Smart Placement hat das nicht verkürzt (`cf-placement: local-DUS`), D1 ist also schon nah.
- Anlegen braucht ~38 D1- und 6 DO-Aufrufe, Bestätigen ~25 D1- und 6 DO-Aufrufe plus PDF und R2. Ein großer Teil davon läuft zwangsläufig nacheinander.
- Kritischer Pfad beim Bestätigen (≈ 950 ms im Leerlauf):

| Abschnitt | ca. ms |
|---|---|
| Tenant aus KV, Idempotenz-Lock | 60 |
| Auftrag mehrfach lesen (Route, `confirm`, `update`, `runNextStep`) | 135 |
| Buchen (jetzt parallel) | 90 |
| Persistenz **je Orchestrator-Schritt** (lesen + Batch) | 165 |
| **PDF erzeugen + R2-Upload** | 240 |
| Rechnung speichern, Schluss-Ansicht, Idempotenz-Abschluss | 170 |

Unter 1 s p95 bringen das nur Umbauten im Bestell- und Geldweg. Die gehören in eine eigene, geprüfte PR:

1. **Eine Persistenz je Anfrage statt je Schritt:** die internen Schritte im Speicher verketten und einmal schreiben. Spart 3–4 × (lesen + Batch), ≈ 200–300 ms.
2. **Rechnungs-PDF asynchron:** Nummer und Rechnungszeile sofort vergeben, PDF über die Queue erzeugen. Spart ≈ 240 ms beim Bestätigen. Das ändert den Vertrag mit der App (die PDF ist nicht sofort abrufbar) und muss deshalb mit ihr abgestimmt werden.
3. **Gefundener Fehler, Voraussetzung für 1:** In `ordersRepo.update` ist nur das `UPDATE orders` per ETag abgesichert. `DELETE/INSERT order_lines` und die Outbox-Inserts im selben Batch laufen **auch dann**, wenn der ETag nicht mehr passt. Wer bei gleichzeitigen Änderungen verliert, überschreibt also die Positionen und legt Outbox-Events an, bevor `GH-ORDER-002` fliegt. Das Vorab-Lesen hält dieses Fenster heute klein. Der Versuch, das Vorab-Lesen zu sparen, ließ `customer-checkout.spec.ts › zwei parallele Bestätigungen` sofort rot werden; die Änderung ist deshalb nicht in dieser PR.

**Kapazität (Stress-Profil):** Mehr als ~150 Anfragen/s auf einen Lese-Weg überlasten die eine D1-Datenbank. Das entspricht grob einigen hundert gleichzeitig aktiven App-Nutzern. Darüber helfen D1-Lesereplikate (Sessions-API) für Katalog und Angebote, ein Edge-Cache für die Katalogseite und am Ende eine Datenbank je Tenant.

## Nachtrag 29.11.2026: Lesekapazität der Kunden-Lesewege

Ziel: Katalog, Suche und Preisvorschau halten **40 Clients ohne Pause** (doppelte Stress-Last) unter 1 % Fehlern. Gemessen auf Staging mit `scripts/load-hot-paths.ts run catalog catalog_search quote` auf einem frischen `seed-load`-Tenant (danach `--drop`). `scripts/load-test.ts` passt nicht dazu: Es misst die Händler-API mit festen Demo-Kunden, die der Last-Tenant nicht hat. **Vorher** ist `main` (c04f81c), **nachher** dieser Zweig.

| Weg | Last | Fehler vorher | Fehler nachher | Anfragen/s vorher → nachher | p50 vorher → nachher | p95 nachher | p99 nachher |
|---|---|---|---|---|---|---|---|
| Katalog-Seite | 20 ohne Pause | 32,3 % | **0 %** | 213 → 659 | 105 → 24 ms | 43 ms | 266 ms |
| Katalog-Suche | 20 ohne Pause | 14,85 % | **0 %** | 166 → 434 | 128 → 25 ms | 128 ms | 166 ms |
| Preisvorschau | 20 ohne Pause | 0 % | **0 %** | 83 → 594 | 238 → 24 ms | 79 ms | 136 ms |
| Katalog-Seite | 40 ohne Pause | 71,76 % | **0 %** (zwei Läufe) | 506 → 1.322–1.393 | 179 → 25 ms | 46–48 ms | 76–119 ms |
| Katalog-Suche | 40 ohne Pause | 74,49 % | **0 %** (zwei Läufe) | 529 → 951–974 | 198 → 24 ms | 110–115 ms | 191–199 ms |
| Preisvorschau | 40 ohne Pause | 61,58 % | **0–2,13 %** (drei Läufe: 2,13 / 0 / 0,65) | 130 → 969–1.232 | 273 → 24–35 ms | 65–77 ms | 111–133 ms |

Die Vorher-Zahlen bei 20 liegen über denen vom 28.11. (Katalog 32 % statt 28 %). Bei der Preisvorschau schickt das Lastskript einen `X-Idempotency-Key` mit, die App tut das nicht. Vorher kostete das je Vorschau zwei D1-Schreibzugriffe (siehe unten).

### Was geändert wurde

| Engpass | Änderung | Wirkung |
|---|---|---|
| Jede Katalogseite: Liste, Bilder, Verfügbarkeit aus D1 (3 Aufrufe) | **Lesecache** (`src/lib/read-cache.ts`): Speicher je Isolat, Katalogseite/Suche/Artikel 30 s, `available_quantity` eigene TTL **5 s** | Katalog 40 Clients 72 % → 0 % Fehler |
| Invalidierung | **Generation je Tenant** in KV, Teil jedes Schlüssels. Neue Generation nach erfolgreichen Änderungen unter `/v1/products`, `/pricing`, `/customers`, `/suppliers`, `/sourcing`, `/modules`, nach `recompute` und nach dem Preis-Feed | Änderung sofort sichtbar im Rechenzentrum des Schreibers, anderswo nach ≤ 90 s (KV-Randcache 60 s + TTL 30 s) |
| Preisvorschau: Artikel + 2 Preis-Batches je Anfrage | Preisdaten **je Kunde** (Zuweisung, Sonderpreise) und **je Preisliste** (Einträge, Staffeln), Artikelverzeichnis je Tenant (`src/services/pricing-cache.ts`). Die Preis-Engine ist unverändert, Bestellungen rechnen weiter direkt gegen D1 | Vorschau 40 Clients 62 % → < 1 % |
| Preisvorschau lief durch die Idempotenz-Sperre (D1-INSERT + UPDATE je Anfrage) | `POST /v1/customer/quotes` ist von der Sperre ausgenommen: reiner Leseweg, ohne Nebenwirkung | zwei D1-Schreibzugriffe weniger je Vorschau |
| Nach Ablauf des KV-Tenant-Eintrags fragte jede Anfrage D1 (KV hält am Rand auch „nicht da“ fest) | `getTenantById`: 10 s je Isolat und eine gemeinsame Ladung (nur Staging/Production) | Vorschau 40 Clients 7 % → < 1 % |
| Mindestversion: gleichzeitige Fehlgriffe je Isolat | eine gemeinsame Ladung je (Tenant, Plattform) | – |
| Viele Anfragen verfehlen gleichzeitig denselben Schlüssel | gemeinsame Ladung je Schlüssel (single flight) | eine D1-Abfrage statt einer je wartender Anfrage |

Warum nicht die Cache API: Auf `workers.dev` (Staging) ist sie wirkungslos, und sie gilt nur je Rechenzentrum. KV als Speicher verträgt nur einen Schreibvorgang je Schlüssel und Sekunde. Der Diagnose-Header `X-Read-Cache: hit=… miss=…` (oder `off`) zeigt je Antwort, was aus dem Cache kam.

**Konsistenz:**
- `available_quantity` kann höchstens 5 s zu hoch sein. Die Bestellung prüft weiter hart (`reserve_stock`).
- Der Katalog enthält keine Preise, deshalb gilt sein Schlüssel je Tenant. Kommen je Preise in die Katalogansicht, muss die Preisliste in den Schlüssel.
- Die Preisvorschau trägt Kunde bzw. Preisliste im Schlüssel. Kein Kunde sieht den Preis eines anderen (Test `tests/routes/read-cache.spec.ts`).
- Der Cache ist lokal und in Tests aus. Tests schalten ihn über den KV-Schalter `readcache:enabled` ein.

### D1-Lesereplikate (Sessions API)

Eingebaut für die Fehlgriffe der Kunden-Lesewege: `env.DB.withSession(…)` (`readSession` in `src/lib/read-cache.ts`). Ohne Bookmark startet die Sitzung `first-unconstrained`. Bringt der Client `x-d1-bookmark` mit, liest sie mindestens diesen Stand („lies deine eigene Schreiboperation“), und die Antwort gibt das neue Bookmark zurück. Die Kunden schreiben auf diesen Wegen nichts selbst. Händler-Schreibwege und der Bestellweg lesen weiter von der Primärinstanz. wrangler 4.86 und `@cloudflare/workers-types` kennen `withSession`. Ohne aktivierte Replikation geht alles an die Primärinstanz, gleichwertig zu vorher.

**Die Replikation ist auf Staging und Production aus** (`wrangler d1 info grosshandel-staging` → `read_replication.mode: disabled`). Einschalten ist eine Einstellung der Datenbank im Konto. Sie ist hier nicht ausgeführt worden. Im Dashboard: D1 → Datenbank → Settings → Enable Read Replication. Oder per REST mit einem API-Token mit `D1:Edit`:

```powershell
$h = @{ Authorization = "Bearer $env:CLOUDFLARE_API_TOKEN"; "Content-Type" = "application/json" }
Invoke-RestMethod -Method Put -Headers $h -Body '{"read_replication":{"mode":"auto"}}' "https://api.cloudflare.com/client/v4/accounts/<konto-id>/d1/database/<database-id>"
```

**Was noch offen ist:** Die restlichen Fehler der Preisvorschau bei 40 Clients (bis 2 %, je nach Lauf) entstehen, wenn Isolate ihre Preisdaten je Kunde zum ersten Mal laden (`db.batch`, „D1 DB is overloaded“). Genau diese Lesezugriffe würden die Replikate abfangen. Ohne Replikation bleibt als Hebel, die Preisdaten je Tenant statt je Kunde zu laden. Das wird bei Tenants mit vielen Sonderpreisen groß.

## Wiederholen

```
tsx scripts/seed-load.ts --remote --env staging --out <außerhalb-des-repos>/load-tenant.json
GROSSHANDEL_BASE_URL=<staging> LOAD_TENANT_JSON="$(cat <…>/load-tenant.json)" tsx scripts/load-hot-paths.ts prepare
LOAD_THINK_MS=1000 … tsx scripts/load-hot-paths.ts run          # Ziel-Profil
LOAD_THINK_MS=0    … tsx scripts/load-hot-paths.ts run          # Stress-Profil
tsx scripts/seed-load.ts --remote --env staging --drop           # D1 aufräumen
```

Die Rechnungs-PDFs liegen unter `t_loadtest/invoices/` im Staging-Bucket und werden einzeln gelöscht; die Schlüssel stehen vor dem `--drop` in `invoices.pdf_r2_key`. Die Bestandsobjekte (DOs) des Test-Tenants bleiben verwaist zurück; ohne Tenant ist keines davon erreichbar.
