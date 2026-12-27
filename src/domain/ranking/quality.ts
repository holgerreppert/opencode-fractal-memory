import type { MemoryNode } from "../ports/MemoryStore";
import { isDumpNode } from "../node-class";

// Type/label-based quality multiplier. Storedcontext "session-log" dumps (raw
// [reasoning] transcripts with key_errors summaries) are low knowledge-density
// and chronically pollute retrieval with strong cosine matches on generic
// phrasing, crowding out curated knowledge. Curated nodes (knowledge:/rule:/
// skill/playbook) carry the durable signal we actually want — they get a modest
// boost. Applied multiplicatively to the final RRF importance before it flows
// to pressure-aware injection (≥0.6/≥0.8), drilldown weights, and the UI.
export function computeQualityMultiplier(node: MemoryNode): number {
  const t = node.type;
  if (isDumpNode(node)) return t === "storedcontext" || t === "contexthistory" ? 0.5 : 0.6;
  const label = (node.label ?? "").toLowerCase();
  // Purpose-centric labels — the highest-value content for a coding agent
  // (ArcticMem Tier-2, Metis, LME-V2): distilled lessons, decisions with
  // rationale, confirmed conventions, and durable codebase facts.
  if (label.startsWith("lesson:") || label.startsWith("decision:") || label.startsWith("convention:") || label.startsWith("fact:") || label.startsWith("workflow:")) return 1.3;
  if (label.startsWith("knowledge:") || label.startsWith("rule:") || label.startsWith("skill:") || label.startsWith("dot:")) return 1.25;
  if (label.startsWith("plan:") || label.startsWith("task:")) return 1.1;
  if (t === "skill" || t === "playbook" || t === "core") return 1.15;
  return 1.0;
}
