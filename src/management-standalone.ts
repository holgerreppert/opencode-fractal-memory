#!/usr/bin/env node
import * as path from "node:path";
import * as fs from "node:fs";
import * as http from "node:http";
import { memLog, setLogLevel } from "./logging";
import { Router } from "./management/router";
import { registerRoutes } from "./management/routes";
import { serveFile } from "./management/helpers";
import { createSqliteMemoryStore } from "./storage/sqlite";
import { loadMemConfig } from "./infrastructure/config/config";

const port = parseInt(process.env.MGMT_PORT || "8788");
const projectDir = process.env.MGMT_PROJECT_DIR || process.cwd();
const publicDir = process.env.MGMT_PUBLIC_DIR
  ? path.resolve(process.env.MGMT_PUBLIC_DIR)
  : path.join(__dirname, "..", "frontend", "build");

// Apply the configured log level (defaults to "info" when unset).
loadMemConfig(projectDir).then((cfg) => setLogLevel(cfg.logLevel ?? "info")).catch(() => { /* keep default */ });

// PID file lifecycle: written ONLY after the port is bound (see server.listen
// below) and unlinked on exit ONLY if it still holds our own pid.
// Why: two spawns racing for the port used to clobber each other — the loser
// overwrote the winner's file at startup, then unlinked it on its way out
// (exit code 1, EADDRINUSE), leaving a LIVE server with NO pid file. The TUI
// sidebar read that as "stopped" forever.
const pidFile = process.env.MGMT_PID_FILE || "";

function writePidFile(): void {
  if (!pidFile) return;
  try {
    fs.writeFileSync(pidFile, String(process.pid));
  } catch (e) {
    memLog("warn", "management", "Failed to write PID file", { error: e instanceof Error ? e.message : e });
  }
}

function unlinkOwnPidFile(): void {
  if (!pidFile) return;
  try {
    if (fs.readFileSync(pidFile, "utf-8").trim() === String(process.pid)) {
      fs.unlinkSync(pidFile);
    }
  } catch { /* best-effort — a missing or replaced file must be left alone */ }
}

process.on("exit", unlinkOwnPidFile);

// Separate process/connection, SAME database file as the plugin: scopeDbPath
// ignores the project dir and returns the global memory.db (WAL + busy_timeout
// make the concurrent handles safe). MGMT_GLOBAL_DB_PATH threads a non-default
// path from the spawner so both sides can never diverge (audit #11).
const store = createSqliteMemoryStore(projectDir, process.env.MGMT_GLOBAL_DB_PATH || undefined);

const router = new Router();
registerRoutes(router, store);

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

const server = http.createServer(async (req, res) => {
  // CORS headers kept for the vite dev server origin (proxied in production, direct in dev)
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,PUT,DELETE,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type,Authorization");
  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }
  try {
    // favicon.ico fallback -> favicon.svg (static build has only svg)
    const rawUrl = req.url || "/";
    if (rawUrl === "/favicon.ico" || rawUrl.startsWith("/favicon.ico?")) {
      const svgRes = serveFile(path.join(publicDir, "favicon.svg"));
      // serve as svg but browser accepts it for ico request
      await sendWebResponse(res, svgRes);
      return;
    }
    const webReq = await toWebRequest(req);
    const result = await router.handle(webReq);
    if (result) {
      // ensure CORS on API responses (router handlers may overwrite)
      result.headers.set("Access-Control-Allow-Origin", "*");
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
      // directory → <dir>/index.html (prerendered trailingSlash:'always' output)
      if (fs.existsSync(filePath) && fs.statSync(filePath).isDirectory()) {
        const dirRes = serveFile(path.join(filePath, "index.html"));
        await sendWebResponse(res, dirRes);
        return;
      }
      const fileRes = serveFile(filePath);
      // SPA fallback: extensionless navigation requests (e.g. reloading
      // /context) get the SvelteKit fallback page (build/index.html) so the
      // in-browser router takes over. Paths with a file extension keep the
      // 404 so missing assets don't come back as HTML (wrong MIME type).
      if (fileRes.status === 404 && req.method === "GET" && !path.extname(pathname)) {
        const fallbackRes = serveFile(path.join(publicDir, "index.html"));
        await sendWebResponse(res, fallbackRes);
        return;
      }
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
  writePidFile();
  console.log(`Management UI running at http://localhost:${port}`);
  memLog("info", "management", `Management UI started on http://localhost:${port}`);
});
