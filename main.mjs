import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  collectConversationMetrics,
  listAllConversations,
} from "./metrics_collector.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));

const STATIC_FILES = {
  "/styles.css": ["styles.css", "text/css; charset=utf-8"],
  "/app.js": ["app.js", "application/javascript; charset=utf-8"],
};

function readStatic(filename) {
  return readFileSync(join(__dirname, filename), "utf-8");
}

function parseContextLimit(raw) {
  if (!raw) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

async function handleMetrics(data, defaultConversationId) {
  const convId =
    (typeof data.conversationId === "string" && data.conversationId.trim()) ||
    defaultConversationId ||
    "";
  const contextLimitOverride = parseContextLimit(data.contextLimit);
  return collectConversationMetrics(convId, { contextLimitOverride });
}

async function startWithSidecarSdk() {
  const { SidecarApp, Response } = await import("sidecar_sdk");
  const app = new SidecarApp();

  app.page("/", () => readStatic("index.html"));

  for (const [route, [file, contentType]] of Object.entries(STATIC_FILES)) {
    app.api(
      route,
      () => new Response(readStatic(file), { contentType }),
      "GET",
    );
  }

  app.api(
    "/api/metrics",
    async (data) => {
      return handleMetrics(data, app.config?.conversationId || "");
    },
    "GET",
  );

  app.api(
    "/api/conversations",
    async () => {
      return listAllConversations();
    },
    "GET",
  );

  app.run();
}

function startStandaloneServer() {
  const port = Number(process.env.PORT) || 43210;
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url || "/", `http://127.0.0.1:${port}`);
      if (url.pathname === "/" || url.pathname === "/index.html") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(readStatic("index.html"));
        return;
      }
      if (url.pathname === "/preload.js") {
        res.writeHead(200, {
          "Content-Type": "application/javascript; charset=utf-8",
        });
        res.end("window.sidecar = window.sidecar || {};\n");
        return;
      }
      if (STATIC_FILES[url.pathname]) {
        const [file, contentType] = STATIC_FILES[url.pathname];
        res.writeHead(200, { "Content-Type": contentType });
        res.end(readStatic(file));
        return;
      }
      if (url.pathname === "/api/metrics") {
        const data = Object.fromEntries(url.searchParams.entries());
        const payload = await handleMetrics(
          data,
          process.env.ANTIGRAVITY_CONVERSATION_ID || "",
        );
        res.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
        });
        res.end(JSON.stringify(payload));
        return;
      }
      if (url.pathname === "/api/conversations") {
        const payload = await listAllConversations();
        res.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
        });
        res.end(JSON.stringify(payload));
        return;
      }
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not found");
    } catch (err) {
      res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
      res.end(
        JSON.stringify({
          error: err instanceof Error ? err.message : String(err),
        }),
      );
    }
  });

  server.listen(port, "127.0.0.1", () => {
    console.log(
      `[gravity-metrics] standalone server listening on http://127.0.0.1:${port}`,
    );
  });
}

if (process.argv.includes("--standalone")) {
  startStandaloneServer();
} else {
  try {
    await startWithSidecarSdk();
  } catch (err) {
    if (err && typeof err === "object" && err.code === "ERR_MODULE_NOT_FOUND") {
      console.warn(
        "[gravity-metrics] sidecar_sdk not found, starting standalone HTTP server",
      );
      startStandaloneServer();
    } else {
      throw err;
    }
  }
}
