import type { CompressConfig } from "./config";
import { compressLs } from "./strategies/ls";
import { compressTestOutput } from "./strategies/test";
import { compressGrep } from "./strategies/grep";
import { compressGitStatus, compressGitLog, compressGitDiff, compressGitPush, compressGitCommit, compressGitAdd, compressGitPull } from "./strategies/git";
import { compressGeneric } from "./strategies/generic";
import { getCommandPrefix } from "./utils/text";

const TEST_PREFIX = /^(npm test|bun test|pnpm test|yarn test|vitest|jest|pytest|go test|cargo test)/;
const TRUNCATE_FAMILIES = /^(cat |head |tail |find |docker)/;
const RUN_PREFIX = /^(npm run|bun run|pnpm run|yarn)\s/;

export interface StrategyContext {
  cmd: string;
  raw: string;
  lines: string[];
  config: CompressConfig;
  keepMatches: number;
  keepNames: number;
  keepRows: number;
  exceedsTier3: boolean;
  essentialColumns?: string[] | undefined;
}

export interface CompressStrategy {
  readonly id: string;
  readonly matches: (prefix: string, ctx: StrategyContext) => boolean;
  readonly compress: (ctx: StrategyContext) => string | null;
}

// git push/commit/add/pull share ONE registry entry ("git-quick" — the metrics
// label they've always reported under). They used to be four separate entries
// with the same id; matches() and compress() now dispatch off this table
// instead (prefix semantics identical — getCommandPrefix is what pipeline
// passes to matches, so re-deriving it here sees the same string).
const GIT_QUICK: Array<[RegExp, (raw: string) => string | null]> = [
  [/^git push\b/, compressGitPush],
  [/^git commit\b/, compressGitCommit],
  [/^git add\b/, compressGitAdd],
  [/^git pull\b/, compressGitPull],
];

/** NOTE: `generic` is NOT a registry id — it is the pipeline's fallback label
 * (pipeline.ts applies compressGeneric when no entry accepts or the match is
 * rejected for net loss). The registry holds the entry-specific strategies. */
export function createStrategyRegistry(): CompressStrategy[] {
  return [
    {
      id: "ls",
      matches: (prefix) => prefix.startsWith("ls") || prefix.startsWith("tree "),
      compress: (ctx) => compressLs(ctx.raw, ctx.keepNames),
    },
    {
      id: "test",
      matches: (prefix) => TEST_PREFIX.test(prefix),
      compress: (ctx) => compressTestOutput(ctx.raw),
    },
    {
      id: "grep",
      matches: (prefix) => /^(?:rg|grep)\s/.test(prefix),
      compress: (ctx) => compressGrep(ctx.raw, ctx.keepMatches),
    },
    {
      id: "git-status",
      matches: (prefix) => prefix.startsWith("git status"),
      compress: (ctx) => compressGitStatus(ctx.raw),
    },
    {
      id: "git-log",
      matches: (prefix) => prefix.startsWith("git log"),
      compress: (ctx) => compressGitLog(ctx.raw),
    },
    {
      id: "git-diff",
      matches: (prefix) => prefix.startsWith("git diff"),
      compress: (ctx) => compressGitDiff(ctx.raw),
    },
    {
      id: "git-quick",
      matches: (prefix) => GIT_QUICK.some(([re]) => re.test(prefix)),
      compress: (ctx) => {
        const prefix = getCommandPrefix(ctx.cmd);
        const hit = GIT_QUICK.find(([re]) => re.test(prefix));
        return hit ? hit[1](ctx.raw) : null;
      },
    },
    {
      id: "truncate",
      matches: (prefix) => TRUNCATE_FAMILIES.test(prefix) || RUN_PREFIX.test(prefix),
      compress: (ctx) => (ctx.exceedsTier3 ? compressGeneric(ctx.raw, ctx.config.maxLines) : null),
    },
  ];
}
