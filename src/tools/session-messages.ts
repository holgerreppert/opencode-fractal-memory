import { tool } from "../tools/define-tool";
import { memLog } from "../logging";
import {
  messageTokens,
  partPayloadText,
  partTypeChars,
  type SizableMessage,
} from "../application/context-compression/message-size";
import type { SessionApi } from "../domain/ports/SessionApi";
import { TOOL_INSTRUCTIONS } from "./tool-instructions";

const SNIPPET_MAX = 200;

// List session messages ordered by context cost and search their content.
// Bug 8 (2026-12-17 report): make it programmatically usable — one tokenizer
// shared with the digest/tool floors (messageTokens: stable, complete part
// payload; the old real/est mix drifted and filtered on a different quantity
// than it displayed), plus offset paging and messageId direct-fetch.
export function createSessionMessagesTool(session: SessionApi) {
  return tool({
    description: TOOL_INSTRUCTIONS.memory_session_messages.description,
    args: {
      limit: tool.schema.number().optional().describe(TOOL_INSTRUCTIONS.memory_session_messages.args.limit),
      pattern: tool.schema.string().optional().describe(TOOL_INSTRUCTIONS.memory_session_messages.args.pattern),
      minTokens: tool.schema.number().optional().describe(TOOL_INSTRUCTIONS.memory_session_messages.args.minTokens),
      offset: tool.schema.number().optional().describe(TOOL_INSTRUCTIONS.memory_session_messages.args.offset),
      messageId: tool.schema.string().optional().describe(TOOL_INSTRUCTIONS.memory_session_messages.args.messageId),
    },
    async execute(args, toolCtx) {
      const sessionId = toolCtx.sessionID;
      if (!sessionId) {
        return "No session ID available — run within a session.";
      }

      let messages: SizableMessage[] = [];
      try {
        messages = (await session.messages({ sessionID: sessionId })) as unknown as SizableMessage[];
      } catch (err) {
        memLog("warn", "session-messages", "session.messages() failed", { error: String(err) });
        return `Error: session.messages() failed: ${String(err)}`;
      }

      // Direct-fetch mode (Bug 8): return exactly one message by id — no
      // prose-scraping needed to verify "does this id still exist / what is
      // its exact size now".
      if (args.messageId) {
        const found = messages.find((m) => m.id === args.messageId);
        if (!found) {
          return `Message ${args.messageId} not found in the current view (${messages.length} messages — it may have been archived, deleted, or dropped by compaction).`;
        }
        const tokens = messageTokens(found);
        const text = found.parts?.map((p) => partPayloadText(p)).join("\n") ?? "";
        const types = Object.entries(partTypeChars(found))
          .filter(([, chars]) => chars > 0)
          .map(([t, chars]) => `${t}:${(chars / 1024).toFixed(0)}KB`)
          .join(" ");
        return [
          `## [message ${found.id}] (${found.role ?? "?"}) ~${tokens.toLocaleString()} tok${types ? ` | ${types}` : ""}`,
          "",
          text || "(no text payload)",
        ].join("\n");
      }

      const pattern = args.pattern;
      const minTokens = args.minTokens ?? 0;
      const limit = Math.max(1, Math.min(args.limit ?? 10, 50));
      const offset = Math.max(0, Math.floor(args.offset ?? 0));

      const sized = messages
        .map((msg) => {
          // ONE tokenizer: the same number the digest flags and archivecontext
          // floors on — minTokens now filters exactly what the line displays.
          const tokens = messageTokens(msg);
          const text = msg.parts?.map((p) => partPayloadText(p)).join("\n") ?? "";
          return { msg, tokens, text };
        })
        .filter((m) => m.tokens >= minTokens)
        .filter((m) => !pattern || m.text.includes(pattern))
        .sort((a, b) => b.tokens - a.tokens);
      const totalMatches = sized.length;
      const page = sized.slice(offset, offset + limit);

      if (page.length === 0) {
        return `No messages match (pattern${pattern ? ` "${pattern}"` : ""}${minTokens ? `, min ${minTokens} tok` : ""}${offset > 0 ? `, offset ${offset}` : ""}${totalMatches > 0 ? ` — ${totalMatches} match(es) exist before this offset` : ""}).`;
      }

      const total = page.reduce((acc, m) => acc + m.tokens, 0);
      const lines = [
        `## Session messages by context cost (${offset + 1}–${offset + page.length} of ${totalMatches} matching / ${messages.length} total, ~${total.toLocaleString()} tok on this page)`,
        "",
      ];
      for (const m of page) {
        const id = m.msg.id ?? "?";
        const role = m.msg.role ?? "?";
        const types = Object.entries(partTypeChars(m.msg))
          .filter(([, chars]) => chars > 0)
          .map(([t, chars]) => `${t}:${(chars / 1024).toFixed(0)}KB`)
          .join(" ");
        lines.push(`- [message ${id}] (${role}) ~${m.tokens.toLocaleString()} tok ${types ? `| ${types}` : ""}`);
        const snippet = m.text.replace(/\s+/g, " ").trim().slice(0, SNIPPET_MAX);
        if (snippet) lines.push(`    ${snippet}${m.text.length > SNIPPET_MAX ? "…" : ""}`);
      }
      if (offset + page.length < totalMatches) {
        lines.push("", `Next page: memory_session_messages(offset=${offset + limit}${pattern ? `, pattern="${pattern}"` : ""}${minTokens ? `, minTokens=${minTokens}` : ""}).`);
      }
      lines.push("", "Fetch one directly with memory_session_messages(messageId=\"…\") or compress with archivecontext(messageId=…). Originals are preserved.");
      return lines.join("\n");
    },
  });
}