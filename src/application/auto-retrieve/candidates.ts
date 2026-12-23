import type { MemoryStore, MemoryNode } from "../../storage/sqlite";
import type { Candidate } from "./scoring";

// Up to 2 bracket tags (category + domain) may follow the level tag.
const MEMORY_SEARCH_HEADER = /^### \[L(\d+)\](?: \[[^\]]+\])*\s+(.+?)\s*-\s*(\d+)%/;
/** Structured index emitted by memory_search (new format) — id+label, parsed first. */
const MEMORY_SEARCH_INDEX = /<!--memory-search-index:(\[.*?\])-->/;

interface SearchIndexEntry {
  id: string;
  label?: string;
}

function toCandidate(node: MemoryNode, fallbackLabel: string): Candidate {
  return {
    id: node.id,
    label: node.label ?? fallbackLabel,
    content: node.content ?? "",
    importance: node.importance,
    confidence: node.confidence,
    usefulnessScore: node.usefulnessScore,
    accessCount: node.accessCount,
    updatedAt: node.updatedAt,
    type: node.type,
    level: node.level,
  };
}

function syntheticCandidate(label: string): Candidate {
  return {
    id: label,
    label,
    content: "",
    importance: 0.5,
    confidence: 0.5,
    usefulnessScore: 0.5,
    accessCount: 0,
    updatedAt: null,
  };
}

export async function parseCandidates(
  text: string,
  store: MemoryStore,
): Promise<Candidate[]> {
  // 1) Structured pass-through: ids straight from the memory_search index — one batch fetch.
  const idxMatch = text.match(MEMORY_SEARCH_INDEX);
  if (idxMatch) {
    try {
      const entries = JSON.parse(idxMatch[1]!) as SearchIndexEntry[];
      if (Array.isArray(entries) && entries.length > 0) {
        const ids = entries.map(e => e.id).filter((id): id is string => typeof id === "string" && id.length > 0);
        if (ids.length > 0) {
          const nodes = await store.getNodesByIds(ids).catch(() => [] as MemoryNode[]);
          const byId = new Map(nodes.map(n => [n.id, n]));
          return entries.map(e => {
            const node = typeof e.id === "string" ? byId.get(e.id) : undefined;
            return node ? toCandidate(node, e.label ?? e.id) : syntheticCandidate(e.label ?? String(e.id));
          });
        }
      }
    } catch {
      // Malformed/truncated index — fall through to legacy label parsing.
    }
  }

  // 2) Legacy format (old results still in transcripts): header regex + ONE batch label fetch.
  const labels: string[] = [];
  for (const line of text.split("\n")) {
    const m = line.match(MEMORY_SEARCH_HEADER);
    if (m) {
      const label = m[2]!.trim();
      if (label) labels.push(label);
    }
  }

  if (labels.length === 0) return [];

  const nodes = await store.getNodesByLabels(labels).catch(() => [] as MemoryNode[]);
  const byLabel = new Map<string, MemoryNode>();
  for (const node of nodes) {
    if (node.label && !byLabel.has(node.label)) byLabel.set(node.label, node);
  }

  return labels.map(label => {
    const node = byLabel.get(label);
    return node ? toCandidate(node, label) : syntheticCandidate(label);
  });
}
