import type { MiddlewareHandler } from "hono";
import { and, eq } from "drizzle-orm";
import type { AppContext } from "../env";
import { CodedError } from "../errors/catalog";
import { getDb } from "../db/client";
import { client_min_versions } from "../db/schema/client-versions";
import { isVersionAtLeast } from "../services/version-cmp";

const SUPPORTED_PLATFORMS = new Set(["ios", "android", "web"]);

/**
 * Mindestversion je (Tenant, Plattform) für 30 s je Isolat merken: vorher lief
 * diese Abfrage vor JEDEM Kunden-Aufruf und war im Lasttest die häufigste auf
 * D1 (docs/lasttest-2026-11.md). Eine neu gesetzte Mindestversion greift damit
 * spätestens nach 30 s — sie ist ohnehin ein Ausrollschritt, kein Sofortriegel.
 */
const MIN_VERSION_TTL_MS = 30_000;
type MinVersion = typeof client_min_versions.$inferSelect | null;
const minVersionCache = new Map<string, { at: number; cfg: MinVersion }>();
export function resetMinVersionCache(): void { minVersionCache.clear(); }

// Gleichzeitige Fehlgriffe teilen sich EINE Abfrage: Nach Ablauf fragten sonst
// alle laufenden Anfragen des Isolats D1 (Lasttest 29.11., 40 Clients).
const minVersionLoading = new Map<string, Promise<MinVersion>>();

async function minVersion(db: ReturnType<typeof getDb>, tenant_id: string, platform: string): Promise<MinVersion> {
  const key = `${tenant_id}|${platform}`;
  const hit = minVersionCache.get(key);
  if (hit && Date.now() - hit.at < MIN_VERSION_TTL_MS) return hit.cfg;
  const running = minVersionLoading.get(key);
  if (running) return running;
  const p = loadMinVersion(db, tenant_id, platform, key).finally(() => minVersionLoading.delete(key));
  minVersionLoading.set(key, p);
  return p;
}

async function loadMinVersion(db: ReturnType<typeof getDb>, tenant_id: string, platform: string, key: string): Promise<MinVersion> {
  const rows = await db.select().from(client_min_versions).where(and(eq(client_min_versions.tenant_id, tenant_id), eq(client_min_versions.platform, platform))).limit(1);
  const cfg = rows[0] ?? null;
  if (minVersionCache.size > 1000) minVersionCache.clear();
  minVersionCache.set(key, { at: Date.now(), cfg });
  return cfg;
}

/**
 * Pflicht für Customer-Routes:
 *   X-Client-Version: SemVer
 *   X-Client-Platform: ios|android|web
 * Vergleicht gegen `client_min_versions[tenant, platform]`. < min → 426 Upgrade Required.
 */
export const clientVersionGuard = (): MiddlewareHandler<AppContext> => async (c, next) => {
  const tenant_id = c.var.tenant_id;
  const version = c.req.header("X-Client-Version");
  const platform = c.req.header("X-Client-Platform")?.toLowerCase();
  if (!version || !platform) throw new CodedError("GH-INPUT-001", { reason: "X-Client-Version + X-Client-Platform required" });
  if (!SUPPORTED_PLATFORMS.has(platform)) throw new CodedError("GH-INPUT-001", { reason: "unsupported platform" });
  if (!tenant_id) throw new CodedError("GH-AUTH-001");

  const db = getDb(c.env.DB);
  const cfg = await minVersion(db, tenant_id, platform);
  if (!cfg) {
    // Kein min_version konfiguriert → durchlassen
    await next();
    return;
  }
  if (!isVersionAtLeast(version, cfg.min_version)) {
    throw new CodedError("GH-CLIENT-001", { min_version: cfg.min_version, actual: version, platform });
  }

  // Soft-Sunset-Hinweis (30d vor Hard-Cutoff)
  if (cfg.hard_cutoff_at && new Date(cfg.hard_cutoff_at).getTime() - Date.now() < 30 * 86_400_000) {
    c.res.headers.set("X-Client-Status", "deprecated");
    c.res.headers.set("Sunset", cfg.hard_cutoff_at);
  }
  await next();
};
