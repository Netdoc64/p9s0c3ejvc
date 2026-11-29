/**
 * Lese-Cache für die Kunden-Lesewege (Katalog, Suche, Artikel, Preisvorschau).
 *
 * WARUM: Ab ~150 Anfragen/s auf einen Leseweg meldet D1 „DB is overloaded“
 * (docs/lasttest-2026-11.md). Die Limits gelten je Datenbank; jede gesparte
 * Abfrage schützt also auch alle anderen Wege.
 *
 * WIE: Speicher je Isolat mit kurzer TTL. Die Cache API wäre der nächste
 * Kandidat, ist auf workers.dev (Staging) aber wirkungslos; KV als Speicher
 * verträgt nur einen Schreibvorgang je Schlüssel und Sekunde. Gezielt
 * ungültig gemacht wird über eine GENERATION je Tenant in KV: Sie steckt in
 * jedem Cache-Schlüssel, und jede Änderung an Artikeln, Preisen, Kunden-
 * zuordnungen oder Sourcing setzt eine neue (bumpGeneration). Alte Einträge
 * werden dann nie wieder gelesen.
 *
 * GRENZEN, bewusst:
 * - KV-Lesen ist am Rand bis zu 60 s zwischengespeichert (cacheTtl). Eine neue
 *   Generation ist im Rechenzentrum des Schreibers sofort sichtbar, anderswo
 *   spätestens nach cacheTtl + TTL des Eintrags (≤ 90 s). Die TTL ist zugleich
 *   die Rückfallgrenze für Schreiber, die keine Generation setzen.
 * - Bestand (available_quantity) hat eine eigene, sehr kurze TTL
 *   (AVAILABILITY_TTL_MS). Zu hoch kann die Zahl damit höchstens so lange
 *   sein; die Bestellung prüft weiter hart (reserve_stock).
 * - Kein Eintrag gilt über Tenants hinweg; kundenspezifische Daten tragen den
 *   Kunden bzw. die Preisliste im Schlüssel (services/pricing-cache.ts).
 *
 * Gleichzeitige Fehlgriffe auf denselben Schlüssel teilen sich EINE Ladung
 * (single flight): sonst schlagen 40 Clients nach Ablauf gleichzeitig auf D1.
 */
import type { Env } from "../env";

export const CATALOG_TTL_MS = 30_000;
export const AVAILABILITY_TTL_MS = 5_000;
const GEN_CACHE_TTL_S = 60; // KV-Standard und das Minimum, das Miniflare annimmt
const MAX_ENTRIES = 2_000;

type Entry = { exp: number; value: unknown };
const mem = new Map<string, Entry>();
const inflight = new Map<string, Promise<unknown>>();

const SWITCH_KEY = "readcache:enabled";
/**
 * An in Staging und Production. Sonst (lokal, Tests) nur, wenn in KV der
 * Schalter `readcache:enabled` = "1" steht: Tests, die D1 direkt beschreiben,
 * sähen sonst alte Stände. Der Schalter liegt in KV, weil der Test-Worker in
 * einem anderen Isolat läuft als die Testdatei.
 */
async function enabled(env: Env): Promise<boolean> {
  if (env.ENVIRONMENT === "staging" || env.ENVIRONMENT === "production") return true;
  try { return (await env.KV.get(SWITCH_KEY)) === "1"; } catch { return false; }
}

/** Nur für Tests und lokale Versuche (ohne Wirkung in Staging/Production). */
export async function setReadCacheForTests(env: Env, on: boolean): Promise<void> {
  if (on) await env.KV.put(SWITCH_KEY, "1"); else await env.KV.delete(SWITCH_KEY);
}

const genKey = (tenantId: string) => `readcache:gen:${tenantId}`;
const FIRST_GEN = "g0";
const newGen = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

/** Aktuelle Generation des Tenants; null = Cache für diese Anfrage meiden (KV gestört). */
export async function generation(env: Env, tenantId: string): Promise<string | null> {
  if (!(await enabled(env))) return null;
  try {
    const gen = await env.KV.get(genKey(tenantId), { cacheTtl: GEN_CACHE_TTL_S });
    if (gen) return gen;
    // Noch keine: eine FESTE Anfangsgeneration, die jeder gleich schreibt. Eine
    // zufällige wäre falsch: KV hält am Rand auch das „nicht da“ bis zu cacheTtl
    // fest, und jede Anfrage würde in der Zeit eine eigene Generation erfinden —
    // der Cache träfe nie (Lasttest 29.11., 40 Clients).
    await env.KV.put(genKey(tenantId), FIRST_GEN).catch(() => undefined);
    return FIRST_GEN;
  } catch {
    return null;
  }
}

/** Nach jeder Änderung an Artikeln, Preisen, Zuordnungen oder Sourcing eines Tenants. Nie werfend. */
export async function bumpGeneration(env: Env, tenantId: string): Promise<void> {
  const prefix = `${tenantId}|`;
  for (const k of mem.keys()) if (k.startsWith(prefix)) mem.delete(k);
  try {
    await env.KV.put(genKey(tenantId), newGen());
  } catch {
    // KV lehnt mehr als einen Schreibvorgang je Schlüssel und Sekunde ab. Dann
    // greift die TTL der Einträge als Grenze; ein Fehler darf den Schreibweg nicht kippen.
  }
}

/**
 * Wert aus dem Cache oder frisch geladen. `gen === null` heißt: nicht cachen.
 * Schlüssel beginnt immer mit dem Tenant, damit bumpGeneration lokal aufräumen kann.
 */
/** Zähler je Anfrage, landet im Antwort-Header X-Read-Cache (Diagnose unter Last). */
export type CacheStat = { hit: number; miss: number };
export const statHeader = (gen: string | null, s: CacheStat) => (gen === null ? "off" : `hit=${s.hit} miss=${s.miss}`);

export async function cached<T>(gen: string | null, tenantId: string, key: string, ttlMs: number, load: () => Promise<T>, stat?: CacheStat): Promise<T> {
  if (gen === null) return load();
  const k = `${tenantId}|${gen}|${key}`;
  const now = Date.now();
  const hit = mem.get(k);
  if (hit && hit.exp > now) { if (stat) stat.hit += 1; return hit.value as T; }
  if (stat) stat.miss += 1;
  const running = inflight.get(k);
  if (running) return running as Promise<T>;
  const p = load().then((value) => {
    if (mem.size >= MAX_ENTRIES) {
      for (const [key2, e] of mem) if (e.exp <= now) mem.delete(key2);
      // Immer noch voll: die ältesten (zuerst eingefügten) gehen.
      for (const key2 of mem.keys()) { if (mem.size < MAX_ENTRIES) break; mem.delete(key2); }
    }
    mem.set(k, { exp: Date.now() + ttlMs, value });
    return value;
  }).finally(() => inflight.delete(k));
  inflight.set(k, p);
  return p;
}

/**
 * Wie `cached`, aber je Einzelschlüssel (z. B. je Artikel): Treffer kommen aus
 * dem Speicher, alle Fehlgriffe werden in EINER Ladung geholt.
 */
export async function cachedMany<T>(
  gen: string | null, tenantId: string, prefix: string, ids: string[], ttlMs: number,
  load: (missing: string[]) => Promise<Record<string, T>>, stat?: CacheStat,
): Promise<Record<string, T>> {
  if (gen === null || ids.length === 0) return load(ids);
  const now = Date.now();
  const out: Record<string, T> = {};
  const missing: string[] = [];
  for (const id of ids) {
    const hit = mem.get(`${tenantId}|${gen}|${prefix}:${id}`);
    if (hit && hit.exp > now) out[id] = hit.value as T; else missing.push(id);
  }
  if (missing.length === 0) { if (stat) stat.hit += 1; return out; }
  const loaded = await cached(gen, tenantId, `${prefix}*${missing.join(",")}`, ttlMs, () => load(missing), stat);
  const exp = Date.now() + ttlMs;
  for (const id of missing) {
    if (!(id in loaded)) continue;
    out[id] = loaded[id] as T;
    // null = „gerade nicht ermittelbar“: nicht festhalten, nächster Aufruf fragt neu.
    if (loaded[id] !== null) mem.set(`${tenantId}|${gen}|${prefix}:${id}`, { exp, value: loaded[id] });
  }
  return out;
}

/**
 * D1-Sitzung für einen reinen Leseweg (Lesereplikate). Mit Bookmark aus dem
 * Request liest die Sitzung mindestens diesen Stand („lies deine eigene
 * Schreiboperation“), ohne: irgendein Replikat. Ohne aktivierte Replikation
 * geht alles an die Primärinstanz — der Code ist dann gleichwertig.
 */
export function readSession(env: Env, bookmark: string | undefined): { db: D1Database; bookmark: () => string | null } {
  const d1 = env.DB as D1Database & { withSession?: D1Database["withSession"] };
  if (typeof d1.withSession !== "function") return { db: env.DB, bookmark: () => null };
  const valid = bookmark && bookmark.length <= 200 && /^[A-Za-z0-9_-]+$/.test(bookmark) ? bookmark : undefined;
  let session: D1DatabaseSession;
  try {
    session = d1.withSession(valid ?? "first-unconstrained");
  } catch {
    session = d1.withSession("first-unconstrained");
  }
  // Drizzle und unsere Helfer nutzen nur prepare/batch, die hat die Sitzung auch.
  return { db: session as unknown as D1Database, bookmark: () => session.getBookmark() };
}
