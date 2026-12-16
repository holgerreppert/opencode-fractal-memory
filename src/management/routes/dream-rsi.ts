import { Router } from "../router";
import type { MemoryStore } from "../../domain/ports/MemoryStore";
import { getDreamRsiDashboard } from "../../application/dream-rsi";
import { DreamRsiSchema } from "../../infrastructure/config/config";
import { readProjectConfig } from "../helpers";
import { jsonResponse } from "./common";

export function registerDreamRsiRoutes(router: Router, store: MemoryStore): void {
  router.get(/^\/api\/dream-rsi$/, () => handleDreamRsiDashboard(store));
}

/** Effective Dream-RSI config: user overrides from opencode-mem.json
 *  merged over schema defaults (missing file / missing block → defaults). */
function effectiveDreamRsiConfig(): ReturnType<typeof DreamRsiSchema.parse> {
  try {
    const raw = readProjectConfig();
    return DreamRsiSchema.parse((raw.dreamRsi as Record<string, unknown>) ?? {});
  } catch {
    return DreamRsiSchema.parse({});
  }
}

async function handleDreamRsiDashboard(store: MemoryStore): Promise<Response> {
  try {
    const data = await getDreamRsiDashboard(store);
    return jsonResponse({ ...data, config: effectiveDreamRsiConfig() });
  } catch (err) {
    return jsonResponse({ error: String(err) }, 500);
  }
}
