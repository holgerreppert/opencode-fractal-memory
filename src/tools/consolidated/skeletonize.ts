import { tool } from "../../tools/define-tool";
import { readFile } from "node:fs/promises";
import { extractSkeleton } from "../../application/skeletonize";
import { TOOL_INSTRUCTIONS } from "../tool-instructions";

export function createSkeletonizeTool() {
  const t = tool({
    description: TOOL_INSTRUCTIONS.skeletonize.description,
    args: {
      path: tool.schema.string().describe(TOOL_INSTRUCTIONS.skeletonize.args.path),
    },
    async execute(args) {
      const path = args.path as string;
      if (!path) {
        return "Error: 'path' argument is required. Usage: skeletonize(path=\"/absolute/path/to/file.ts\")";
      }

      let content: string;
      try {
        content = await readFile(path, "utf-8");
      } catch {
        return `Error: Cannot read file at "${path}". File not found or permission denied.`;
      }

      try {
        const skeleton = extractSkeleton(path, content);
        if (!skeleton) {
          return `No skeleton produced for "${path}" — file may be too small (<100 chars), have no recognizable symbols, or use an unsupported language.`;
        }
        return skeleton;
      } catch (err) {
        return `Error generating skeleton: ${err instanceof Error ? err.message : String(err)}`;
      }
    },
  });

  return t;
}
