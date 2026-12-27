import * as path from "node:path";
import * as os from "node:os";
import { Database } from "bun:sqlite";

const DB_PATH = path.join(os.homedir(), ".config", "opencode", "memory.db");
const DRY_RUN = process.argv.includes("--dry-run");
const FORCE = process.argv.includes("--force");

// Stickify structural memory — one-time backfill (audit 2026-12-27).
//
// Rules, the project hub root, arch branches and convention branches form the
// retrieval skeleton, but were created mostly non-sticky (ensureSeedRules'
// create path set no `sticky`), so:
//   - the dream-rsi round-end sweep (sweepNodeRatings) only spared them via
//     access_count luck,
//   - the prune tool only via its importance >= 0.9 guard,
//   - rule:mandatory:intent even carried a 30-day TTL (note → episodic
//     default in queryCreateNode) and was on track to be deleted by the
//     history sweep.
//
// This script sets sticky = 1 and clears any TTL clock on existing rows. The
// code-side guards (node-sweep isProtected prefixes, expiration
// STRUCTURAL_EXEMPT, sticky+ttlDays:null seed creation) prevent recurrence —
// this only fixes data that already exists.
//
// Usage: bun run scripts/stickify-structural.ts --dry-run   (preview)
//        bun run scripts/stickify-structural.ts --force     (apply)

function log(msg: string): void {
  console.log(`[${DRY_RUN ? "DRY-RUN" : "APPLY"}] ${msg}`);
}

interface Row {
  id: string;
  label: string | null;
  scope: string;
  sticky: number | null;
  ttl_days: number | null;
  expires_at: number | null;
}

function family(label: string | null): string {
  const l = label ?? "";
  if (l === "fact:opencode-fractal-memory-hub") return "hub-root";
  for (const p of ["rule:", "arch:", "convention:"]) {
    if (l.startsWith(p)) return p.slice(0, -1);
  }
  return "other";
}

async function main(): Promise<void> {
  if (!DRY_RUN && !FORCE) {
    console.log("Pass --dry-run (preview only) or --force (apply changes).");
    process.exit(1);
  }

  const db = Database.open(DB_PATH);
  db.run("PRAGMA journal_mode=WAL");
  db.run("PRAGMA busy_timeout=5000");

  const hub = db
    .query("SELECT id FROM memory_nodes WHERE label = 'fact:opencode-fractal-memory-hub'")
    .get() as { id: string } | undefined;
  if (!hub) {
    console.error("Hub node fact:opencode-fractal-memory-hub not found — aborting.");
    process.exit(1);
  }

  // Structural families: rules, arch branches, the hub root, convention
  // branches (all conventions are isProtected in node-sweep after fix 3).
  // Needs work = not sticky OR carrying a TTL clock.
  const rows = db
    .query(
      `SELECT id, label, scope, sticky, ttl_days, expires_at
       FROM memory_nodes
       WHERE (label LIKE 'rule:%'
           OR label LIKE 'arch:%'
           OR label = 'fact:opencode-fractal-memory-hub'
           OR label LIKE 'convention:%')
         AND (COALESCE(sticky, 0) = 0 OR ttl_days IS NOT NULL OR expires_at IS NOT NULL)
       ORDER BY label`,
    )
    .all() as Row[];

  const byFamily: Record<string, number> = {};
  let withTtl = 0;
  let alreadySticky = 0;
  for (const r of rows) {
    byFamily[family(r.label)] = (byFamily[family(r.label)] ?? 0) + 1;
    if (r.expires_at !== null || r.ttl_days !== null) withTtl++;
    if (r.sticky) alreadySticky++;
  }

  log(`Structural nodes needing stickify: ${rows.length}`);
  for (const [f, c] of Object.entries(byFamily).sort((a, b) => b[1] - a[1])) {
    log(`  ${f}: ${c}`);
  }
  log(`  with TTL clock (also cleared): ${withTtl}`);
  log(`  already sticky (TTL-only fix): ${alreadySticky}`);

  for (const r of rows) {
    const flags: string[] = [];
    if (!r.sticky) flags.push("sticky=0");
    if (r.ttl_days !== null) flags.push(`ttl=${r.ttl_days}d`);
    if (r.expires_at !== null) flags.push(`expires=${new Date(r.expires_at).toISOString().slice(0, 10)}`);
    log(`  ${r.scope.padEnd(7)} ${r.label}  (${flags.join(", ")})`);
  }

  if (!DRY_RUN && rows.length > 0) {
    const stmt = db.prepare(
      "UPDATE memory_nodes SET sticky = 1, ttl_days = NULL, expires_at = NULL WHERE id = ?",
    );
    const txn = db.transaction(() => {
      for (const r of rows) stmt.run(r.id);
    });
    txn();
    log(`Done — ${rows.length} structural nodes stickified, TTL clocks cleared`);
  }

  db.close();
}

main().catch((err) => {
  console.error("Backfill failed:", err);
  process.exit(1);
});
