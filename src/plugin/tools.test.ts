import { describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";

import type { MemConfig } from "../infrastructure/config/config";
import { ToastService } from "../infrastructure/toast-service";
import { createMemoryStore } from "../memory";
import type { ToolContext } from "../tools/define-tool";
import type { SessionApi } from "./session-api";
import { createToolMap } from "./tools";

/**
 * memory_set is a thin alias over memory(mode="set"): the runtime validates
 * args against the ALIAS schema, then execute spreads them into the unified
 * handler. A key missing from the alias schema is therefore silently dropped
 * while the set still reports success — that is exactly how parent_ids and
 * keywords were lost (hub positioning no-opped for weeks). These tests pin
 * the alias schema to the set-relevant args MemorySet (src/tools/core.ts)
 * actually reads, so the two definitions cannot drift apart again.
 */
const SET_ARGS = [
  "scope",
  "label",
  "content",
  "summary",
  "keywords",
  "level",
  "parent_ids",
  "importance",
  "type",
  "ttl_days",
  "no_embedding",
  "sticky",
  "usefulness_score",
  "metadata",
] as const;

async function makeMap(): Promise<{
  map: ReturnType<typeof createToolMap>;
  store: ReturnType<typeof createMemoryStore>;
  ctx: ToolContext;
}> {
  const dir = await fs.mkdtemp(path.join("/tmp/", "opencode-toolmap-"));
  const store = createMemoryStore(dir, path.join(dir, "global.db"));
  const session = {} as unknown as SessionApi;
  const map = createToolMap(
    store,
    {},
    session,
    null,
    { directory: dir, model: "test-model", provider: "test" },
    { ollama: {} } as unknown as MemConfig,
    new ToastService(session, { enabled: false }),
    dir,
  );
  const ctx: ToolContext = {
    sessionID: "ses_test",
    agent: "build",
    messageID: "msg_test",
    id: "call_test",
    signal: new AbortController().signal,
    progress: async () => {},
    directory: dir,
  };
  return { map, store, ctx };
}

describe("memory_set alias schema parity", () => {
  test("declares every set arg MemorySet reads", async () => {
    const { map } = await makeMap();
    const aliasArgs = Object.keys(map.memory_set.args);
    for (const key of SET_ARGS) {
      expect(aliasArgs).toContain(key);
    }
  });

  test("declares no arg the unified memory tool lacks", async () => {
    const { map } = await makeMap();
    const unifiedArgs = Object.keys(map.memory.args);
    for (const key of Object.keys(map.memory_set.args)) {
      expect(unifiedArgs).toContain(key);
    }
  });

  test("parent_ids + keywords persist through memory_set (create and update)", async () => {
    const { map, store, ctx } = await makeMap();
    // no_embedding keeps the test off the ONNX embedding model.
    await map.memory_set.execute(
      {
        label: "test:alias-parity",
        content: "body",
        type: "fact",
        keywords: "alpha,beta",
        parent_ids: "arch:ranking-system",
        no_embedding: true,
      },
      ctx,
    );

    const created = await store.getNodeByLabel("project", "test:alias-parity");
    expect(created.keywords).toBe("alpha,beta");
    expect(created.parentIds).toEqual(["arch:ranking-system"]);
    // AGENTS.md: source set on ALL node creation — the memory tool (primary
    // agent write path) must stamp it; it stayed NULL until 2026-12-30.
    expect(created.source).toBe("manual");

    // Update path — the one hub relinking uses. New parent_ids must replace
    // the old vector; explicit keywords must win over the store's
    // content-derived regeneration (nodes.ts queryUpdateNode).
    await map.memory_set.execute(
      {
        label: "test:alias-parity",
        content: "body updated",
        type: "fact",
        keywords: "alpha,beta,gamma",
        parent_ids: "arch:auto-retrieve-pipeline,arch:ranking-system",
        no_embedding: true,
      },
      ctx,
    );

    const updated = await store.getNodeByLabel("project", "test:alias-parity");
    expect(updated.parentIds).toEqual(["arch:auto-retrieve-pipeline", "arch:ranking-system"]);
    expect(updated.keywords).toBe("alpha,beta,gamma");
    expect(updated.content).toBe("body updated");
  });
});

/**
 * The verb aliases validate args against their OWN schema before execute
 * spreads them into the unified handler — a key the alias schema omits is
 * silently dropped while the call still reports success (the exact failure
 * memory_set hit with parent_ids/keywords). These lists pin each alias to
 * the args its handler actually reads, in both directions: the handler's
 * reads must be declared, and nothing declared may be missing upstream.
 */
const SEARCH_ARGS = [
  "query",
  "limit",
  "rerank",
  "rerank_mode",
  "scope",
  "subtask",
  "task_intent",
  "min_level",
  "max_level",
  "min_usefulness",
  "project_name",
  "category_filter",
  "domain_filter",
  "type_filter",
  "type",
  "tagsFilter",
  "temporal_hops",
  "expand_links",
  "expand_temporal",
] as const;

const FETCH_ARGS = ["label", "scope", "slice"] as const;
const GET_ARGS = ["id", "label", "scope"] as const;

describe("verb-alias schema parity (search/fetch/get)", () => {
  test("memory_search declares every arg MemorySearch reads", async () => {
    const { map } = await makeMap();
    const aliasArgs = Object.keys(map.memory_search.args);
    for (const key of SEARCH_ARGS) {
      expect(aliasArgs).toContain(key);
    }
  });

  test("memory_search declares no arg the unified memory tool lacks", async () => {
    const { map } = await makeMap();
    const unifiedArgs = Object.keys(map.memory.args);
    for (const key of Object.keys(map.memory_search.args)) {
      expect(unifiedArgs).toContain(key);
    }
  });

  test("memory_fetch declares every arg MemoryFetch reads", async () => {
    const { map } = await makeMap();
    const aliasArgs = Object.keys(map.memory_fetch.args);
    for (const key of FETCH_ARGS) {
      expect(aliasArgs).toContain(key);
    }
  });

  test("memory_get declares every arg MemoryGet reads", async () => {
    const { map } = await makeMap();
    const aliasArgs = Object.keys(map.memory_get.args);
    for (const key of GET_ARGS) {
      expect(aliasArgs).toContain(key);
    }
  });

  test("fetch/get declare no arg the unified memory tool lacks", async () => {
    const { map } = await makeMap();
    const unifiedArgs = Object.keys(map.memory.args);
    const aliasArgs = [
      ...Object.keys(map.memory_fetch.args),
      ...Object.keys(map.memory_get.args),
    ];
    for (const key of aliasArgs) {
      expect(unifiedArgs).toContain(key);
    }
  });
});
