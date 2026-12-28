import * as path from "node:path";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import { memLog } from "./logging";
import { Router } from "./management/router";
import { registerRoutes } from "./management/routes";
import { serveFile } from "./management/helpers";
import { createSqliteMemoryStore } from "./storage/sqlite";

interface ManagementConfig {
  enabled: boolean;
  port: number;
  publicDir?: string;
  /** Non-default global DB path — passed to the child so the dashboard opens
   * the SAME database the plugin writes (audit #11 latent divergence). */
  globalDbPath?: string;
}

let activeProcess: import("bun").Subprocess | null = null;
let activeServer: http.Server | null = null;
// True while the port-free wait + spawn sequence is in flight (up to ~3s).
// Without it a second startManagementServer call during the wait window would
// pass the activeProcess guard and queue a duplicate spawn.
let spawnPending = false;
let serverStore: ReturnType<typeof createSqliteMemoryStore> | null = null;

let mgmtConfig: { enabled: boolean; port: number; directory: string; publicDir?: string } | null = null;

try {
  memLog("info", "management", "Module loaded, runtime check", {
    bunType: typeof Bun,
    nodeVersion: process.versions.node,
    runtime: typeof Bun !== "undefined" ? "bun" : "node",
  });
} catch {
  // module-level logging should never throw
}

const PID_FILE = path.join(os.homedir(), ".config", "opencode", "management-server.pid");

function killOrphanedServer(_port: number): void {
  if (!fs.existsSync(PID_FILE)) return;
  try {
    const oldPid = parseInt(fs.readFileSync(PID_FILE, "utf-8").trim(), 10);
    if (oldPid > 0) {
      try {
        process.kill(oldPid, 0);
        process.kill(oldPid, "SIGKILL");
        memLog("info", "management", `Killed orphaned management server (pid: ${oldPid})`);
      } catch {
        memLog("debug", "management", "Orphaned process already exited or inaccessible");
      }
    }
  } catch (e) {
    memLog("warn", "management", "Failed to read PID file", { error: String(e) });
  }
}

function findBunBinary(): string | null {
  // 1. Standard PATH check
  const fromPath = Bun.which("bun");
  if (fromPath) return fromPath;

  // 2. On Linux, /proc/self/exe may point to bun or a bun-adjacent binary
  try {
    if (process.platform === "linux") {
      const selfExe = fs.readlinkSync("/proc/self/exe");
      // If process IS bun, use it directly
      if (selfExe.endsWith("/bun")) return selfExe;
      // If it's another binary (e.g. opencode), look for bun alongside it
      const dir = path.dirname(selfExe);
      const sideBySide = path.join(dir, "bun");
      if (fs.existsSync(sideBySide)) return sideBySide;
      // Check parent bin directory
      const parentBin = path.join(path.resolve(dir, ".."), "bin", "bun");
      if (fs.existsSync(parentBin)) return parentBin;
    }
  } catch {
    // /proc/self/exe unavailable
  }

  // 3. Check common installation paths
  const commonPaths = [
    "/usr/local/bin/bun",
    "/usr/bin/bun",
    path.join(os.homedir(), ".bun", "bin", "bun"),
    path.join(os.homedir(), ".opencode", "bin", "bun"),
    path.join(os.homedir(), ".nvm", "versions", "node", process.versions.node || "", "bin", "bun"),
  ];
  for (const p of commonPaths) {
    if (fs.existsSync(p)) return p;
  }

  return null;
}

function findNodeBinary(): string | null {
  const fromPath = Bun.which("node");
  if (fromPath) return fromPath;

  const commonPaths = [
    "/usr/local/bin/node",
    "/usr/bin/node",
    path.join(os.homedir(), ".nvm", "versions", "node", process.versions.node || "", "bin", "node"),
  ];
  for (const p of commonPaths) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

async function toWebRequest(req: http.IncomingMessage): Promise<Request> {
  const host = req.headers.host || "localhost";
  const url = new URL(req.url || "/", `http://${host}`);
  const method = req.method || "GET";
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (value) {
      if (Array.isArray(value)) {
        for (const v of value) headers.append(key, v);
      } else {
        headers.set(key, value);
      }
    }
  }

  let body: Buffer | undefined;
  if (method !== "GET" && method !== "HEAD") {
    body = await new Promise<Buffer>((resolve, reject) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => resolve(Buffer.concat(chunks)));
      req.on("error", reject);
    });
  }

  return new Request(url.toString(), {
    method,
    headers,
    body: body?.length ? body : undefined,
  });
}

async function sendWebResponse(res: http.ServerResponse, webRes: Response): Promise<void> {
  res.statusCode = webRes.status;
  webRes.headers.forEach((value, key) => {
    if (key.toLowerCase() !== "content-length") {
      res.setHeader(key, value);
    }
  });

  if (webRes.body) {
    try {
      const reader = webRes.body.getReader();
      const pump = async () => {
        while (true) {
          const { done, value } = await reader.read();
          if (done) {
            res.end();
            return;
          }
          res.write(value);
        }
      };
      await pump();
    } catch (err) {
      if (!res.destroyed) res.destroy(err instanceof Error ? err : new Error(String(err)));
    }
  } else {
    res.end();
  }
}

function startInProcess(directory: string, port: number, publicDirOverride?: string): void {
  try {
    // Same DB file as the plugin (WAL-shared); only reached when neither bun
    // nor node binaries are spawnable. See startManagementServer's note (audit #11).
    const store = createSqliteMemoryStore(directory);
    serverStore = store;

    const router = new Router();
    registerRoutes(router, store);

    const publicDir = publicDirOverride ?? path.join(__dirname, "..", "frontend", "build");

    const server = http.createServer(async (req, res) => {
      try {
        const webReq = await toWebRequest(req);
        const result = await router.handle(webReq);
        if (result) {
          await sendWebResponse(res, result);
          return;
        }

        const url = new URL(webReq.url);
        const pathname = url.pathname;

        if (pathname === "/") {
          const fileRes = serveFile(path.join(publicDir, "index.html"));
          await sendWebResponse(res, fileRes);
          return;
        }

        const filePath = path.join(publicDir, pathname);
        if (filePath.startsWith(publicDir)) {
          const fileRes = serveFile(filePath);
          await sendWebResponse(res, fileRes);
          return;
        }

        res.statusCode = 404;
        res.end("Not found");
      } catch (err) {
        memLog("error", "management", "Request error", { error: err instanceof Error ? err.message : String(err) });
        res.statusCode = 500;
        res.end("Internal server error");
      }
    });

    server.listen(port, "127.0.0.1", () => {
      memLog("info", "management", `Management server started in-process on http://localhost:${port}`);
    });

    activeServer = server;
  } catch (err) {
    memLog("error", "management", "Failed to start in-process management server", {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

function trySpawnSubprocess(interpreterPath: string, standalonePath: string, directory: string, port: number, label: string, publicDir?: string, globalDbPath?: string): boolean {
  try {
    memLog("info", "management", `Spawning with ${label}`, { interpreter: interpreterPath, script: standalonePath });
    const proc = Bun.spawn([interpreterPath, standalonePath], {
      env: {
        ...process.env,
        MGMT_PORT: String(port),
        MGMT_PROJECT_DIR: directory,
        MGMT_PID_FILE: PID_FILE,
        // Marks the child as the standalone dashboard: /api/shutdown may only
        // process.exit() in THIS process (audit #11 — the same endpoint served
        // from the in-process fallback would kill the host opencode).
        MGMT_STANDALONE: "1",
        ...(publicDir ? { MGMT_PUBLIC_DIR: publicDir } : {}),
        ...(globalDbPath ? { MGMT_GLOBAL_DB_PATH: globalDbPath } : {}),
      },
      cwd: directory,
      stdio: ["ignore", "pipe", "pipe"],
      deathSignal: "SIGKILL" as any,
    } as any);

    activeProcess = proc;

    memLog("info", "management", `${label} spawn succeeded`, { pid: proc.pid });

    proc.exited.then((code: number) => {
      memLog("info", "management", `Management server (${label}) exited (code: ${code})`);
      if (activeProcess === proc) activeProcess = null;
    });

    memLog("info", "management", `Management server started on http://localhost:${port} (pid: ${proc.pid}, ${label})`);
    return true;
  } catch (err) {
    memLog("warn", "management", `Failed to spawn with ${label}`, {
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

export function ensureManagementServer(): void {
  memLog("info", "management", "ensureManagementServer called", { hasConfig: !!mgmtConfig, enabled: mgmtConfig?.enabled });
  if (mgmtConfig && mgmtConfig.enabled) {
    startManagementServer(mgmtConfig.directory, {
      enabled: true,
      port: mgmtConfig.port,
      ...(mgmtConfig.publicDir ? { publicDir: mgmtConfig.publicDir } : {}),
    });
  }
}

// NOTE (audit #11): the dashboard is a SEPARATE process (or an in-process
// fallback), so it constructs its own SQLite connection — a bun:sqlite handle
// cannot cross a process boundary. That is NOT a second database: both sides
// open the same file via scopeDbPath (~/.config/opencode/memory.db), made
// safe for concurrent access by WAL + busy_timeout (storage/DbProvider.ts).
// The plugin initializes/migrates/seeds before spawning.
export function startManagementServer(
  directory: string,
  config: ManagementConfig,
): void {
  memLog("info", "management", "startManagementServer called", { port: config.port, dir: directory });

  // The server is process-global (one dashboard, one port). A second location
  // hosted by the same process must reuse the running instance instead of
  // killing it and spawning another one on the same port.
  if (activeProcess || activeServer || spawnPending) {
    if (mgmtConfig?.port === config.port) {
      memLog("info", "management", "Management server already running on port — reusing", {
        port: config.port,
        pid: activeProcess?.pid,
      });
      return;
    }
    memLog("warn", "management", "Management server running on a different port, stopping old instance");
    stopManagementServer();
  }

  killOrphanedServer(config.port);
  try {
    fetch(`http://127.0.0.1:${config.port}/api/shutdown`).catch(() => {
      memLog("debug", "management", "Shutdown endpoint unreachable (expected if server not running)");
    });
  } catch (e) {
    memLog("debug", "management", "Shutdown request failed", { error: String(e) });
  }

  // Record the config BEFORE setting spawnPending: the reuse guard above
  // reads mgmtConfig, and spawnManagement only assigns it after
  // waitForPortFree resolves — during that window a concurrent start saw
  // mgmtConfig === null, took the "different port" branch and queued a
  // SECOND spawn that raced the first (audit #11).
  mgmtConfig = { enabled: config.enabled, port: config.port, directory, ...(config.publicDir ? { publicDir: config.publicDir } : {}) };

  // Wait for the port to actually free before spawning. Two opencode
  // processes (the background service + a direct run) can boot the plugin
  // for the same directory at the same moment; without this gate the second
  // spawn raced the first, crashed with EADDRINUSE — and, worse, its exit
  // handler used to delete the WINNER's PID file, which made the TUI
  // sidebar read "stopped" forever. A first spawn sees a dead port and
  // proceeds immediately.
  spawnPending = true;
  void waitForPortFree(config.port, 3000)
    .then(() => spawnManagement(directory, config))
    .catch((err: unknown) => {
      memLog("error", "management", "Spawn sequence failed", { error: String(err) });
    })
    .finally(() => {
      spawnPending = false;
    });
}

async function waitForPortFree(port: number, deadlineMs: number): Promise<void> {
  const deadline = Date.now() + deadlineMs;
  for (;;) {
    const alive = await probeHttpPort(port);
    if (!alive) return;
    if (Date.now() >= deadline) {
      memLog("warn", "management", "Port still busy after shutdown window — spawning anyway", { port });
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
}

function probeHttpPort(port: number): Promise<boolean> {
  return fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(800) })
    .then(() => true)
    .catch(() => false);
}

function spawnManagement(directory: string, config: ManagementConfig): void {
  const standalonePath = path.join(__dirname, "management-standalone.js");
  memLog("info", "management", "Resolved standalone path", { standalonePath });

  const exists = fs.existsSync(standalonePath);
  memLog("info", "management", "Standalone file exists check", { exists, dirname: __dirname });

  mgmtConfig = { enabled: config.enabled, port: config.port, directory, ...(config.publicDir ? { publicDir: config.publicDir } : {}) };

  // Spawn chain: bun → node → in-process
  const bunPath = findBunBinary();
  if (bunPath) {
    if (trySpawnSubprocess(bunPath, standalonePath, directory, config.port, "bun", config.publicDir, config.globalDbPath)) return;
  }

  const nodePath = findNodeBinary();
  if (nodePath) {
    memLog("info", "management", "bun not available, trying node", { nodePath });
    if (trySpawnSubprocess(nodePath, standalonePath, directory, config.port, "node", config.publicDir, config.globalDbPath)) return;
  }

  memLog("info", "management", "Neither bun nor node available as subprocess, starting in-process");
  startInProcess(directory, config.port, config.publicDir);
}

export function stopManagementServer(): void {
  if (activeProcess) {
    try {
      activeProcess.kill("SIGKILL");
      memLog("info", "management", `Management server process ${activeProcess.pid} killed`);
    } catch (err) {
      memLog("warn", "management", "Error killing management server", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    activeProcess = null;
  }
  if (activeServer) {
    try {
      activeServer.close();
      memLog("info", "management", "In-process management server stopped");
    } catch (err) {
      memLog("warn", "management", "Error stopping in-process management server", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    activeServer = null;
  }
  if (serverStore) {
    try {
      serverStore = null;
    } catch {
      // best-effort
    }
  }
}

process.on("exit", stopManagementServer);
process.on("SIGINT", stopManagementServer);
process.on("SIGTERM", stopManagementServer);
