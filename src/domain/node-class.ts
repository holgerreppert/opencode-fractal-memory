import type { MemoryNode } from "./ports/MemoryStore";

// Session-dump artifacts: storedcontext/contexthistory "session-log" dumps
// (raw [reasoning] transcripts with key_errors summaries) and
// middle-term/history snapshot blobs. They are low knowledge-density,
// chronically pollute retrieval with strong cosine matches on generic
// phrasing, and their content can be huge (up to hundreds of MB) — so they
// are excluded completely from search and context-pressure accounting. They
// remain reachable via the dedicated accessors: memory(mode=list) (metadata
// view), memory(mode=recall_context), and context(mode=middle_term).
// Kept in domain: the ranking quality multiplier and the storage search
// filters both classify nodes this way, and domain must not import storage.
export function isDumpNode(node: Pick<MemoryNode, "type" | "label">): boolean {
  if (node.type === "storedcontext" || node.type === "contexthistory") return true;
  const label = (node.label ?? "").toLowerCase();
  return label.startsWith("middle-term:") || label.startsWith("[history]");
}
