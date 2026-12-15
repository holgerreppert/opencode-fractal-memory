/**
 * Safety wrapper for mutating refactor operations (Phase 2).
 *
 * Guarantees, in order:
 *   1. dryRun defaults to TRUE — nothing is written without an explicit
 *      dryRun:false, and a preview (unified diff) is always returned first.
 *   2. Before any write, every touched file is copied to a backup dir
 *      (`.refactor-backup/<timestamp>/`), so `undo` can restore byte-exact.
 *   3. Optional post-apply verification (run a command like `bun test`); on
 *      failure the backup is restored automatically and reported.
 *
 * All file writes for the refactor tool go through here — never elsewhere.
 */

import { mkdirSync, readFileSync, writeFileSync, copyFileSync, existsSync, readdirSync, rmSync } from "node:fs";
import { join, relative, resolve, dirname } from "node:path";

/** One atomic file replacement: `find` must occur exactly `count` times. */
export interface EditOp {
  /** Project-relative file path. */
  file: string;
  /** Literal (not regex) search string. */
  find: string;
  /** Replacement for each occurrence of `find`. */
  replace: string;
  /**
   * Expected number of occurrences. When set, apply() aborts if the live
   * count differs — the plan was computed against a possibly-stale read.
   * When omitted, at least 1 occurrence is required.
   */
  count?: number;
}

export interface FileChange {
  file: string;
  occurrences: number;
  before: string;
  after: string;
}

export interface PreviewResult {
  changes: FileChange[];
  /** Unified diff across all changes (empty string when no-op). */
  diff: string;
  errors: string[];
}

export interface ApplyResult {
  applied: boolean;
  backupDir: string | null;
  files: string[];
  verify: { ran: boolean; ok: boolean; output: string } | null;
  errors: string[];
}

export interface UndoResult {
  restored: string[];
  errors: string[];
}

const BACKUP_DIR_NAME = ".refactor-backup";

/** Normalize to project-relative, forward-slash, no leading `./`. */
export function toProjectRelative(root: string, p: string): string {
  const abs = resolve(root, p);
  return relative(resolve(root), abs).split("\\").join("/");
}

/** Reject anything that escapes the project root (path traversal). */
export function isInsideRoot(root: string, p: string): boolean {
  const abs = resolve(root, p);
  const rel = relative(resolve(root), abs);
  return rel !== "" && !rel.startsWith("..") && !resolve(abs).startsWith("..");
}

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let idx = haystack.indexOf(needle);
  while (idx !== -1) {
    count++;
    idx = haystack.indexOf(needle, idx + needle.length);
  }
  return count;
}

/**
 * Compute the new content for each op. Validates occurrence counts against
 * the LIVE file content (the staleness guard) before producing anything.
 * Returns changes + errors; on any error nothing should be written.
 */
export function computeChanges(root: string, ops: EditOp[]): { changes: FileChange[]; errors: string[] } {
  const changes: FileChange[] = [];
  const errors: string[] = [];
  const seen = new Set<string>();

  for (const op of ops) {
    const rel = toProjectRelative(root, op.file);
    if (!isInsideRoot(root, op.file)) {
      errors.push(`refused: ${op.file} is outside the project root`);
      continue;
    }
    if (seen.has(rel)) {
      errors.push(`duplicate op for ${rel} — merge into one op (all occurrences of a string change together)`);
      continue;
    }
    seen.add(rel);

    let before: string;
    try {
      before = readFileSync(resolve(root, rel), "utf-8");
    } catch {
      errors.push(`cannot read ${rel} — file missing or unreadable`);
      continue;
    }
    if (op.find === op.replace) continue; // no-op, silently skip
    const occurrences = countOccurrences(before, op.find);
    if (occurrences === 0) {
      errors.push(`${rel}: find-string not found (0 occurrences) — plan is stale or the string was already changed`);
      continue;
    }
    if (op.count !== undefined && occurrences !== op.count) {
      errors.push(`${rel}: expected ${op.count} occurrences, found ${occurrences} — refusing to guess; re-plan`);
      continue;
    }
    const after = before.split(op.find).join(op.replace);
    if (after !== before) changes.push({ file: rel, occurrences, before, after });
  }
  // All-or-nothing: any error (stale, traversal, duplicate) discards the
  // whole batch — a partial plan is how accidental half-renames happen.
  if (errors.length > 0) return { changes: [], errors };
  return { changes, errors };
}

/**
 * Minimal unified diff (common prefix/suffix trimming). No external dep;
 * good enough for previewing multi-line replacements. Lines are 1-based.
 */
export function unifiedDiff(changes: FileChange[], contextLines = 3): string {
  const out: string[] = [];
  for (const c of changes) {
    const a = c.before.split("\n");
    const b = c.after.split("\n");
    let start = 0;
    while (start < a.length && start < b.length && a[start] === b[start]) start++;
    let endA = a.length - 1;
    let endB = b.length - 1;
    while (endA >= start && endB >= start && a[endA] === b[endB]) {
      endA--;
      endB--;
    }
    const from = Math.max(0, start - contextLines);
    const toA = Math.min(a.length - 1, endA + contextLines);
    const toB = Math.min(b.length - 1, endB + contextLines);

    out.push(`--- a/${c.file}`);
    out.push(`+++ b/${c.file}`);
    out.push(`@@ -${from + 1},${toA - from + 1} +${from + 1},${toB - from + 1} @@`);
    // Leading context (space), then removed lines (-), added lines (+),
    // then trailing context (space) — each region emitted exactly once.
    for (let i = from; i < start; i++) out.push(` ${a[i]}`);
    for (let i = start; i <= endA; i++) out.push(`-${a[i]}`);
    for (let i = start; i <= endB; i++) out.push(`+${b[i]}`);
    for (let i = endA + 1; i <= toA; i++) out.push(` ${a[i]}`);
  }
  return out.join("\n");
}

/** Dry-run: compute changes + diff, touch nothing. */
export function preview(root: string, ops: EditOp[]): PreviewResult {
  const { changes, errors } = computeChanges(root, ops);
  return { changes, diff: changes.length > 0 ? unifiedDiff(changes) : "", errors };
}

/** Copy every to-be-changed file into a fresh backup dir; returns its path. */
function backupFiles(root: string, files: string[]): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  let backupDir = join(root, BACKUP_DIR_NAME, stamp);
  // Same-millisecond applies must not share a dir (ISO stamps lack sub-ms
  // uniqueness) — suffix until unique.
  let n = 1;
  while (existsSync(backupDir)) {
    backupDir = join(root, BACKUP_DIR_NAME, `${stamp}-${n++}`);
  }
  mkdirSync(backupDir, { recursive: true });
  for (const rel of files) {
    const dest = join(backupDir, rel);
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(resolve(root, rel), dest);
  }
  return backupDir;
}

/**
 * Apply with dryRun semantics:
 *   - dryRun (default true): preview only, guaranteed no writes.
 *   - dryRun=false: backup → write → optional verify; verify failure
 *     triggers automatic restore from the backup just taken.
 */
export async function apply(
  root: string,
  ops: EditOp[],
  opts: { dryRun?: boolean; verifyCommand?: string | undefined; signal?: AbortSignal } = {},
): Promise<ApplyResult> {
  const dryRun = opts.dryRun !== false;
  const { changes, errors } = computeChanges(root, ops);
  const base: ApplyResult = { applied: false, backupDir: null, files: [], verify: null, errors };

  if (errors.length > 0) return base; // all-or-nothing: stale/invalid op aborts the batch
  if (dryRun) {
    return { ...base, files: changes.map(c => c.file) };
  }
  if (changes.length === 0) {
    return { ...base, errors: ["nothing to apply — no change produced a different file"] };
  }

  const backupDir = backupFiles(root, changes.map(c => c.file));
  const written: string[] = [];
  try {
    for (const c of changes) {
      writeFileSync(resolve(root, c.file), c.after, "utf-8");
      written.push(c.file);
    }
  } catch (e) {
    // Partial write: roll back everything we managed to write.
    const rollbackErrors = restoreFrom(root, backupDir, written);
    return {
      ...base,
      backupDir,
      files: written,
      errors: [`write failed (${e instanceof Error ? e.message : String(e)}) — rolled back`, ...rollbackErrors],
    };
  }

  let verify: ApplyResult["verify"] = null;
  if (opts.verifyCommand) {
    verify = await runVerify(root, opts.verifyCommand, opts.signal);
    if (!verify.ok) {
      const rollbackErrors = restoreFrom(root, backupDir, written);
      return {
        applied: false,
        backupDir,
        files: [],
        verify,
        errors: [
          `verification FAILED (${opts.verifyCommand}) — automatically restored ${written.length} file(s) from backup`,
          ...rollbackErrors,
        ],
      };
    }
  }

  return { applied: true, backupDir, files: written, verify, errors: [] };
}

/** Run the verification command in the project root; non-zero exit = failure. */
export async function runVerify(root: string, command: string, signal?: AbortSignal): Promise<{ ran: boolean; ok: boolean; output: string }> {
  try {
    const proc = Bun.spawn(["sh", "-c", command], {
      cwd: root,
      stdout: "pipe",
      stderr: "pipe",
      ...(signal ? { signal } : {}),
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    const output = `${stdout}${stderr}`.trim();
    return { ran: true, ok: code === 0, output: output.length > 4000 ? `…${output.slice(-4000)}` : output };
  } catch (e) {
    return { ran: true, ok: false, output: `verify command failed to run: ${e instanceof Error ? e.message : String(e)}` };
  }
}

/** Restore specific files from a backup dir (byte-exact copy back). */
function restoreFrom(root: string, backupDir: string, files: string[]): string[] {
  const errors: string[] = [];
  for (const rel of files) {
    const src = join(backupDir, rel);
    try {
      if (existsSync(src)) copyFileSync(src, resolve(root, rel));
      else errors.push(`backup missing for ${rel}`);
    } catch (e) {
      errors.push(`restore failed for ${rel}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return errors;
}

/**
 * Undo: restore the newest backup (or a named one). Restores every file in
 * the backup manifest (the dir structure mirrors the project).
 */
export function undo(root: string, backupName?: string): UndoResult {
  const root0 = join(root, BACKUP_DIR_NAME);
  if (!existsSync(root0)) return { restored: [], errors: [`no backups found in ${BACKUP_DIR_NAME}/`] };

  let name = backupName;
  if (!name) {
    const entries = readdirSync(root0).filter(e => existsSync(join(root0, e))).sort();
    if (entries.length === 0) return { restored: [], errors: ["backup dir is empty"] };
    name = entries[entries.length - 1] ?? "";
    if (!name) return { restored: [], errors: ["backup dir is empty"] };
  }
  const backupDir = join(root0, name);
  if (!existsSync(backupDir)) return { restored: [], errors: [`backup not found: ${name}`] };

  const restored: string[] = [];
  const errors: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else {
        const rel = relative(backupDir, full).split("\\").join("/");
        try {
          copyFileSync(full, resolve(root, rel));
          restored.push(rel);
        } catch (e) {
          errors.push(`restore failed for ${rel}: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
    }
  };
  walk(backupDir);
  return { restored, errors };
}

/** List available backups, newest last. */
export function listBackups(root: string): string[] {
  const dir = join(root, BACKUP_DIR_NAME);
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter(e => existsSync(join(dir, e))).sort();
}

/** Remove the backup dir entirely (after the user is happy with the change). */
export function clearBackups(root: string): void {
  rmSync(join(root, BACKUP_DIR_NAME), { recursive: true, force: true });
}
