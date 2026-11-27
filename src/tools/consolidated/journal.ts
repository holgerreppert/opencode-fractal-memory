import { tool } from "../../tools/define-tool";
import type { MemoryStore } from "../../storage/sqlite";
import type { JournalStore, JournalContext } from "../../application/journal";
import { JournalWrite, JournalRead, JournalSearch } from "../journal";
import { migrateJournalFiles } from "./journal-migrate";
import type { ToolDefinition } from "../define-tool";
import { TOOL_INSTRUCTIONS } from "../tool-instructions";

export function createJournalTool(store: JournalStore | null, ctx: JournalContext, memoryStore?: MemoryStore | undefined) {
  if (!store) {
    const t = tool({
      description: TOOL_INSTRUCTIONS.journalDisabled.description,
      args: { mode: tool.schema.enum(["write", "read", "search", "migrate"]) },
      async execute() {
        return "Journal is not enabled. Enable `journal.enabled` in opencode-mem.json config.";
      },
    });
    return t;
  }

  const migrateFn = memoryStore
    ? async () => {
        const result = await migrateJournalFiles(memoryStore);
        const lines = [`Imported ${result.imported} journal entries, skipped ${result.skipped}.`];
        if (result.errors.length > 0) {
          lines.push(`Errors: ${result.errors.length}`);
          for (const e of result.errors.slice(0, 10)) {
            lines.push(`  ${e.file}: ${e.error}`);
          }
        }
        return lines.join("\n");
      }
    : undefined;

  const handlers: Record<string, ToolDefinition> = {
    write: JournalWrite(store, ctx),
    read: JournalRead(store),
    search: JournalSearch(store),
    migrate: {
      description: "Migrate existing file-based journal entries into memory nodes",
      args: {},
      execute: migrateFn ?? (async () => "Migration requires memory store access."),
    } as ToolDefinition,
  };

  const t = tool({
    description: TOOL_INSTRUCTIONS.journal.description,
    args: {
      mode: tool.schema.enum(["write", "read", "search", "migrate"]).describe(TOOL_INSTRUCTIONS.journal.args.mode),
      title: tool.schema.string().optional().describe(TOOL_INSTRUCTIONS.journal.args.title),
      body: tool.schema.string().optional().describe(TOOL_INSTRUCTIONS.journal.args.body),
      tags: tool.schema.string().optional().describe(TOOL_INSTRUCTIONS.journal.args.tags),
      id: tool.schema.string().optional().describe(TOOL_INSTRUCTIONS.journal.args.id),
      text: tool.schema.string().optional().describe(TOOL_INSTRUCTIONS.journal.args.text),
      project: tool.schema.string().optional().describe(TOOL_INSTRUCTIONS.journal.args.project),
      limit: tool.schema.number().int().positive().optional().describe(TOOL_INSTRUCTIONS.journal.args.limit),
      offset: tool.schema.number().int().nonnegative().optional().describe(TOOL_INSTRUCTIONS.journal.args.offset),
    },
    async execute(args, toolCtx) {
      const mode = args.mode as string;
      if (mode === "migrate" && migrateFn) {
        return migrateFn();
      }
      const handler = handlers[mode];
      if (!handler) {
        return `Unknown mode: ${mode}. Available modes: ${Object.keys(handlers).join(", ")}`;
      }
      return handler.execute(args, toolCtx);
    },
  });

  return t;
}
