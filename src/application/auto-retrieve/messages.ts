import type { MessagePart, MessageView } from "../../domain/ports/Messages";

/** A message part as the plugin's analysis helpers see it. */
export type Part = MessagePart;

/** A message as the plugin's analysis helpers see it. */
export type Message = MessageView;

export type MessagesHook = (event: {
  messages: Message[];
  model?: { providerID: string; id: string } | undefined;
}) => Promise<void>;

export interface MemorySearchResult {
  part: Part;
  msgIdx: number;
  partIdx: number;
}

/** Content-free user turns (injection-quality decision 2026-12-24): acks,
 * thanks, emoji-only and meta-continue phrases carry no retrieval signal —
 * searching/injecting on them only produces off-topic picks. Normalizes
 * case/punctuation/emoji/whitespace, then matches a whole phrase or an
 * all-words ack ("okay great thanks"). Fails open: anything unrecognized
 * is treated as substantive. */
const CONTENT_FREE_PHRASES = new Set([
  "ok", "okay", "k", "kk", "y", "n", "yes", "no", "yep", "nope", "sure",
  "thanks", "thank you", "thank", "you", "so", "a", "lot", "much",
  "appreciated", "appreciate", "very", "thx", "ty", "cheers", "nice",
  "cool", "great", "good", "fine", "done", "understood", "got it",
  "makes sense", "i see", "lgtm", "go on", "continue", "keep going",
  "proceed", "go ahead", "carry on", "please continue", "please proceed",
  "please go on", "next", "hmm", "mm", "lol", "idk", "please", "welcome",
  "np", "anytime", "always", "well", "job",
]);

export function isSubstantiveQuery(text: string): boolean {
  const normalized = text.toLowerCase().replace(/[\p{P}\p{S}\s]+/gu, " ").trim();
  if (!normalized) return false;
  if (CONTENT_FREE_PHRASES.has(normalized)) return false;
  const words = normalized.split(" ");
  if (words.length <= 4 && words.every(w => CONTENT_FREE_PHRASES.has(w))) return false;
  return true;
}

export function findMemorySearchResult(messages: Message[]): MemorySearchResult | null {
  for (let mi = 0; mi < messages.length; mi++) {
    const msg = messages[mi];
    if (!msg?.parts) continue;
    for (let pi = 0; pi < msg.parts.length; pi++) {
      const part = msg.parts[pi];
      if (part && part.type === "tool-result" && part.name === "memory_search") {
        return { part, msgIdx: mi, partIdx: pi };
      }
    }
  }
  return null;
}

export function extractLastAgentQuery(messages: Message[]): string | null {
  for (let i = messages.length - 2; i >= 0; i--) {
    const msg = messages[i];
    if (!msg?.parts) continue;
    for (const part of msg.parts) {
      if (part.type === "tool-call" && part.name === "memory_search" && part.input) {
        const input = part.input as Record<string, unknown>;
        return typeof input.query === "string" ? input.query : null;
      }
    }
  }
  return null;
}

export function extractLastAgentReasoning(messages: Message[]): string {
  for (let i = messages.length - 2; i >= 0; i--) {
    const msg = messages[i];
    if (!msg?.parts || msg.role !== "assistant") continue;
    const texts: string[] = [];
    for (const part of msg.parts) {
      if (part.type === "reasoning" && part.text) {
        texts.push(part.text);
      }
    }
    if (texts.length > 0) return texts.join("\n").trim();
    for (const part of msg.parts) {
      if (part.type === "text" && part.text) {
        texts.push(part.text);
      }
    }
    const combined = texts.join("\n").trim();
    if (combined) return combined;
  }
  return "";
}

export function extractFooterLines(text: string): string[] {
  const footerLines: string[] = [];
  let inFooter = false;
  for (const line of text.split("\n")) {
    if (line.startsWith("Use memory_drilldown(") || line.startsWith("Use memory_temporal_edges(") || line.startsWith("**Self-Reflection**:") || line.startsWith("  `memory_rate")) {
      inFooter = true;
    }
    if (inFooter) {
      footerLines.push(line);
    }
  }
  return footerLines;
}
