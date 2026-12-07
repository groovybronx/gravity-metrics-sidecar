import { readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ID_RE,
  collectConversationMetrics,
  listAllConversations,
} from "./metrics_collector.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));

const STATIC_FILES = {
  "/styles.css": ["styles.css", "text/css; charset=utf-8"],
  "/app.js": ["app.js", "application/javascript; charset=utf-8"],
};

const staticFileCache = new Map();

/**
 * Read a static file from the sidecar directory, cached by mtimeMs and size.
 * @param {string} filename
 * @returns {string}
 */
function readStatic(filename) {
  const filePath = join(__dirname, filename);
  const st = statSync(filePath);
  const cached = staticFileCache.get(filePath);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
    return cached.content;
  }
  const content = readFileSync(filePath, "utf-8");
  staticFileCache.set(filePath, {
    mtimeMs: st.mtimeMs,
    size: st.size,
    content,
  });
  return content;
}

/**
 * Parse a positive finite context limit override from query parameters.
 * @param {unknown} raw
 * @returns {number | undefined}
 */
export function parseContextLimit(raw) {
  if (raw === undefined || raw === null || raw === "") return undefined;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

export class HttpError extends Error {
  /**
   * @param {number} statusCode
   * @param {string} message
   */
  constructor(statusCode, message) {
    super(message);
    this.statusCode = statusCode;
  }
}

/**
 * Handle /api/metrics requests with conversationId validation and refresh support.
 * @param {Record<string, unknown>} data
 * @param {string} [defaultConversationId]
 * @returns {Promise<object>}
 */
export async function handleMetrics(data = {}, defaultConversationId = "") {
  const rawId =
    typeof data.conversationId === "string" ? data.conversationId.trim() : "";
  const convId = rawId || defaultConversationId || "";
  if (convId && !ID_RE.test(convId)) {
    throw new HttpError(400, "Invalid conversationId");
  }
  const contextLimitOverride = parseContextLimit(data.contextLimit);
  return collectConversationMetrics(convId, {
    contextLimitOverride,
    forceRefresh: data.refresh === "1",
  });
}

/**
 * Send a response with X-Content-Type-Options: nosniff and Cache-Control: no-store for /api/*.
 * @param {import("node:http").ServerResponse} res
 * @param {number} statusCode
 * @param {string} contentType
 * @param {string} body
 * @param {boolean} isApi
 * @param {Record<string, string>} [extraHeaders]
 */
function sendResponse(
  res,
  statusCode,
  contentType,
  body,
  isApi,
  extraHeaders = {},
) {
  const headers = {
    "Content-Type": contentType,
    "X-Content-Type-Options": "nosniff",
    ...extraHeaders,
  };
  if (isApi) {
    headers["Cache-Control"] = "no-store";
  }
  res.writeHead(statusCode, headers);
  res.end(body);
}

/**
 * Validate that the HTTP Host header targets loopback only (DNS rebinding guard).
 * @param {string | string[] | undefined} hostHeader
 * @returns {boolean}
 */
export function isAllowedLocalHost(hostHeader) {
  if (typeof hostHeader !== "string" || !hostHeader.trim()) return false;
  return /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i.test(
    hostHeader.trim(),
  );
}

/**
 * Validate that an Origin header, if present, is a local HTTP origin.
 * @param {string | string[] | undefined} originHeader
 * @returns {boolean}
 */
export function isAllowedLocalOrigin(originHeader) {
  if (originHeader === undefined) return true;
  if (typeof originHeader !== "string" || !originHeader.trim()) return false;
  try {
    const parsed = new URL(originHeader);
    return (
      parsed.protocol === "http:" &&
      (parsed.hostname === "127.0.0.1" ||
        parsed.hostname === "localhost" ||
        parsed.hostname === "::1" ||
        parsed.hostname === "[::1]")
    );
  } catch {
    return false;
  }
}

/**
 * Create the standalone HTTP server without binding to a port.
 * @returns {import("node:http").Server}
 */
export function createStandaloneServer() {
  return createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const isApi = url.pathname.startsWith("/api/");

    try {
      if (
        !isAllowedLocalHost(req.headers?.host) ||
        !isAllowedLocalOrigin(req.headers?.origin)
      ) {
        sendResponse(
          res,
          403,
          "application/json; charset=utf-8",
          JSON.stringify({ error: "Forbidden" }),
          isApi,
        );
        return;
      }

      if (req.method !== "GET") {
        sendResponse(
          res,
          405,
          "application/json; charset=utf-8",
          JSON.stringify({ error: "Method not allowed" }),
          isApi,
          { Allow: "GET" },
        );
        return;
      }

      if (url.pathname === "/" || url.pathname === "/index.html") {
        sendResponse(
          res,
          200,
          "text/html; charset=utf-8",
          readStatic("index.html"),
          false,
        );
        return;
      }
      if (url.pathname === "/preload.js") {
        sendResponse(
          res,
          200,
          "application/javascript; charset=utf-8",
          "window.sidecar = window.sidecar || {};\n",
          false,
        );
        return;
      }
      if (STATIC_FILES[url.pathname]) {
        const [file, contentType] = STATIC_FILES[url.pathname];
        sendResponse(res, 200, contentType, readStatic(file), false);
        return;
      }
      if (url.pathname === "/api/metrics") {
        const data = Object.fromEntries(url.searchParams.entries());
        const payload = await handleMetrics(
          data,
          process.env.ANTIGRAVITY_CONVERSATION_ID || "",
        );
        sendResponse(
          res,
          200,
          "application/json; charset=utf-8",
          JSON.stringify(payload),
          true,
        );
        return;
      }
      if (url.pathname === "/api/conversations") {
        const payload = await listAllConversations();
        sendResponse(
          res,
          200,
          "application/json; charset=utf-8",
          JSON.stringify(payload),
          true,
        );
        return;
      }
      sendResponse(res, 404, "text/plain; charset=utf-8", "Not found", isApi);
    } catch (err) {
      const statusCode =
        err && typeof err === "object" && Number.isInteger(err.statusCode)
          ? err.statusCode
          : 500;
      sendResponse(
        res,
        statusCode,
        "application/json; charset=utf-8",
        JSON.stringify({
          error: err instanceof Error ? err.message : String(err),
        }),
        isApi,
      );
    }
  });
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
  const server = createStandaloneServer();
  server.listen(port, "127.0.0.1", () => {
    console.log(
      `[gravity-metrics] standalone server listening on http://127.0.0.1:${port}`,
    );
  });
}

const isExecutedDirectly =
  Boolean(process.argv[1]) &&
  fileURLToPath(import.meta.url) === resolve(process.argv[1]);

if (isExecutedDirectly) {
  if (process.argv.includes("--standalone")) {
    startStandaloneServer();
  } else {
    try {
      await startWithSidecarSdk();
    } catch (err) {
      if (
        err &&
        typeof err === "object" &&
        err.code === "ERR_MODULE_NOT_FOUND" &&
        String(err.message).includes("sidecar_sdk")
      ) {
        console.warn(
          "[gravity-metrics] sidecar_sdk not found, starting standalone HTTP server",
        );
        startStandaloneServer();
      } else {
        throw err;
      }
    }
  }
}
