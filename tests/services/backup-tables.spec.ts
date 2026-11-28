import { env as testEnv } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { Env } from "../../src/env";
import { BACKUP_EXCLUDED, BACKUP_TABLES, dailyBackup } from "../../src/services/backup";

declare global {
  interface ImportMeta { glob(pattern: string, opts: object): unknown }
}

const env = testEnv as unknown as Env;
const files = import.meta.glob("/migrations/*.sql", { query: "?raw", import: "default", eager: true }) as Record<string, string>;

/** Tabellen, die nach allen Migrationen existieren (CREATE minus DROP). */
export function tabellenAusMigrationen(sqls: string[]): string[] {
  const tables = new Set<string>();
  for (const sql of sqls) {
    const text = sql.replace(/--[^\n]*/g, "");
    // In Reihenfolge der Anweisungen, sonst kippt das Rename-und-neu-Muster (0020).
    const re = /CREATE\s+(?:VIRTUAL\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?["`]?(\w+)|ALTER\s+TABLE\s+["`]?(\w+)["`]?\s+RENAME\s+TO\s+["`]?(\w+)|DROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?["`]?(\w+)/gi;
    for (const m of text.matchAll(re)) {
      if (m[1]) tables.add(m[1]);
      else if (m[2] && m[3]) { tables.delete(m[2]); tables.add(m[3]); }
      else if (m[4]) tables.delete(m[4]);
    }
  }
  return [...tables].sort();
}

const ordered = Object.keys(files).sort().map((k) => files[k]!);
const fromMigrations = tabellenAusMigrationen(ordered);

describe("Backup deckt jede Tabelle ab", () => {
  it("findet Tabellen in den Migrationen (Parser lebt)", () => {
    expect(fromMigrations).toContain("tenants");
    expect(fromMigrations).toContain("supplier_purchase_requests");
    expect(fromMigrations).not.toContain("_cpla_old");
  });

  it("jede Migrations-Tabelle ist gesichert oder mit Grund ausgenommen", () => {
    const covered = new Set<string>([...BACKUP_TABLES, ...Object.keys(BACKUP_EXCLUDED)]);
    const missing = fromMigrations.filter((t) => !covered.has(t));
    expect(missing, "in src/services/backup.ts in BACKUP_TABLES (Eltern vor Kindern) oder BACKUP_EXCLUDED eintragen").toEqual([]);
  });

  it("keine Leichen: gesichert/ausgenommen nur, was es gibt; nichts doppelt", () => {
    const known = new Set(fromMigrations);
    expect([...BACKUP_TABLES, ...Object.keys(BACKUP_EXCLUDED)].filter((t) => !known.has(t))).toEqual([]);
    expect(new Set(BACKUP_TABLES).size).toBe(BACKUP_TABLES.length);
    expect(BACKUP_TABLES.filter((t) => t in BACKUP_EXCLUDED)).toEqual([]);
    for (const [t, why] of Object.entries(BACKUP_EXCLUDED)) expect(why.length, `Grund für ${t}`).toBeGreaterThan(20);
  });

  it("Eltern vor Kindern: jede REFERENCES-Tabelle steht vor der verweisenden", () => {
    const pos = new Map<string, number>(BACKUP_TABLES.map((t, i) => [t, i]));
    const wrong: string[] = [];
    for (const sql of ordered) {
      const text = sql.replace(/--[^\n]*/g, "");
      for (const block of text.matchAll(/CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(\w+)\s*\(([\s\S]*?)\n\);/gi)) {
        const child = block[1]!;
        for (const ref of block[2]!.matchAll(/REFERENCES\s+(\w+)/gi)) {
          const parent = ref[1]!;
          if (parent === child || !pos.has(child) || !pos.has(parent)) continue;
          if (pos.get(parent)! > pos.get(child)!) wrong.push(`${parent} muss vor ${child}`);
        }
      }
    }
    expect(wrong).toEqual([]);
  });

  it("dailyBackup sichert jede Tabelle ohne Fehler und schreibt sie ins Manifest", async () => {
    const result = await dailyBackup(env);
    expect(result.failed_tables).toEqual([]);
    expect(Object.keys(result.table_counts).sort()).toEqual([...BACKUP_TABLES].sort());
    const manifest = (await (await env.ASSETS.get(result.r2_key))!.json()) as { tables: string[] };
    expect(manifest.tables).toEqual([...BACKUP_TABLES]);
    const prefix = result.r2_key.replace(/\/_manifest\.json$/, "");
    const listed = await env.ASSETS.list({ prefix: `${prefix}/` });
    expect(listed.objects.length).toBe(BACKUP_TABLES.length + 1);
  });
});
