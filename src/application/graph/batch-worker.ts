import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { CodeGraph, type GraphJSON } from "./graph";
import { extractFile, wrapWasmModule, type RawWasmModule } from "./extract";
import { memLog } from "../../logging";

interface BatchWorkerOutput {
  graph: GraphJSON;
  stats: { processed: number; extractErrors: number };
}

/** Count symbol nodes defined in a file (for zero-symbol diagnostics). */
function countSymbolsForFile(graph: CodeGraph, filePath: string): number {
  let n = 0;
  const prefix = `${filePath}::`;
  graph.graph.forEachNode((id) => {
    if (id.startsWith(prefix)) n++;
  });
  return n;
}

function main(): void {
  const batch = JSON.parse(process.argv[2] ?? "[]") as string[];
  if (batch.length === 0) {
    console.log(JSON.stringify({ graph: { nodes: [], edges: [] }, stats: { processed: 0, extractErrors: 0 } }));
    return;
  }
  const req = createRequire(import.meta.url);
  const mod = wrapWasmModule(req("@xberg-io/tree-sitter-language-pack-wasm") as RawWasmModule);
  const graph = new CodeGraph();
  let processed = 0;
  let extractErrors = 0;
  let emptyResult = 0;
  const failedFiles: string[] = [];
  const emptyFiles: string[] = [];
  for (const file of batch) {
    let content: string;
    try {
      content = readFileSync(file, "utf-8");
    } catch {
      continue;
    }
    if (content.length < 100) continue;
    processed++;
    try {
      extractFile(file, content, mod, graph);
      graph.markExtracted(file, content);
    } catch (err) {
      extractErrors++;
      if (failedFiles.length < 10) {
        failedFiles.push(`${file} :: ${err instanceof Error ? err.message : String(err)}`.slice(0, 300));
      }
    }
    // Files whose extraction produced file-node-only output (no symbols) —
    // either legitimately empty (configs) or a silent WASM failure.
    const symCount = countSymbolsForFile(graph, file);
    if (symCount === 0) {
      emptyResult++;
      if (emptyFiles.length < 20) emptyFiles.push(file);
    }
  }
  const out: BatchWorkerOutput = { graph: graph.toJSON(), stats: { processed, extractErrors } };
  console.log(JSON.stringify(out));
  memLog("info", "graph-batch-worker", "batch complete", {
    batchStart: batch[0]?.split("/").slice(-3).join("/") ?? "",
    processed,
    extractErrors,
    emptyResult,
    failedFiles,
    emptyFiles,
  });
}

// Only run as a script (spawned subprocess); no-op when imported.
if (process.argv[1] && process.argv[2]) {
  try {
    main();
  } catch (e) {
    memLog("error", "graph-batch-worker", "batch failed", { error: e instanceof Error ? e.message : String(e) });
    process.exit(1);
  }
}