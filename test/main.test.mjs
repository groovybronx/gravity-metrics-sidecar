import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import {
  HttpError,
  createStandaloneServer,
  handleMetrics,
  parseContextLimit,
} from "../sidecars/context_metrics/main.mjs";
import { resetCachesForTest } from "../sidecars/context_metrics/metrics_collector.mjs";

function invokeServer(server, method, url, headersOverride = {}) {
  return new Promise((resolve) => {
    const req = new EventEmitter();
    req.method = method;
    req.url = url;
    req.headers = { host: "127.0.0.1:43210", ...headersOverride };

    const headers = new Map();
    const chunks = [];
    const res = {
      statusCode: 200,
      writeHead(code, hdrs = {}) {
        this.statusCode = code;
        for (const [k, v] of Object.entries(hdrs)) {
          headers.set(k.toLowerCase(), String(v));
        }
      },
      end(chunk = "") {
        if (chunk) chunks.push(Buffer.from(String(chunk)));
        resolve({
          status: this.statusCode,
          headers: {
            get: (name) => headers.get(name.toLowerCase()) ?? null,
          },
          text: () => Buffer.concat(chunks).toString("utf-8"),
          json: () => JSON.parse(Buffer.concat(chunks).toString("utf-8")),
        });
      },
    };

    server.emit("request", req, res);
  });
}

test("parseContextLimit accepts positive finite numbers and rejects invalid values", () => {
  assert.equal(parseContextLimit("200000"), 200000);
  assert.equal(parseContextLimit(128000), 128000);
  assert.equal(parseContextLimit("0"), undefined);
  assert.equal(parseContextLimit("-10"), undefined);
  assert.equal(parseContextLimit("abc"), undefined);
  assert.equal(parseContextLimit(""), undefined);
  assert.equal(parseContextLimit(undefined), undefined);
});

test("handleMetrics rejects invalid non-empty conversationId with HttpError 400", async () => {
  await assert.rejects(
    () => handleMetrics({ conversationId: "not-valid!" }),
    (err) =>
      err instanceof HttpError &&
      err.statusCode === 400 &&
      err.message === "Invalid conversationId",
  );
});

test("createStandaloneServer enforces GET-only, validates conversationId, and sets security/cache headers", async () => {
  resetCachesForTest();
  const server = createStandaloneServer();

  // Static HTML
  const htmlRes = await invokeServer(server, "GET", "/");
  assert.equal(htmlRes.status, 200);
  assert.equal(htmlRes.headers.get("x-content-type-options"), "nosniff");

  // Static JS & CSS
  const cssRes = await invokeServer(server, "GET", "/styles.css");
  assert.equal(cssRes.status, 200);
  assert.equal(cssRes.headers.get("x-content-type-options"), "nosniff");

  const jsRes = await invokeServer(server, "GET", "/app.js");
  assert.equal(jsRes.status, 200);
  assert.equal(jsRes.headers.get("x-content-type-options"), "nosniff");

  // 404
  const notFoundRes = await invokeServer(server, "GET", "/does-not-exist");
  assert.equal(notFoundRes.status, 404);
  assert.equal(notFoundRes.headers.get("x-content-type-options"), "nosniff");

  // 405 on POST /api/metrics
  const postRes = await invokeServer(server, "POST", "/api/metrics");
  assert.equal(postRes.status, 405);
  assert.equal(postRes.headers.get("allow"), "GET");
  assert.equal(postRes.headers.get("cache-control"), "no-store");
  assert.equal(postRes.headers.get("x-content-type-options"), "nosniff");

  // 400 on invalid conversationId
  const badIdRes = await invokeServer(
    server,
    "GET",
    "/api/metrics?conversationId=invalid_id!",
  );
  assert.equal(badIdRes.status, 400);
  assert.equal(badIdRes.headers.get("cache-control"), "no-store");
  assert.equal(badIdRes.headers.get("x-content-type-options"), "nosniff");
  assert.deepEqual(badIdRes.json(), {
    error: "Invalid conversationId",
  });

  // 200 on empty conversationId with refresh=1
  const prevConvId = process.env.ANTIGRAVITY_CONVERSATION_ID;
  delete process.env.ANTIGRAVITY_CONVERSATION_ID;
  try {
    const okMetricsRes = await invokeServer(
      server,
      "GET",
      "/api/metrics?refresh=1",
    );
    assert.equal(okMetricsRes.status, 200);
    assert.equal(okMetricsRes.headers.get("cache-control"), "no-store");
    assert.equal(okMetricsRes.headers.get("x-content-type-options"), "nosniff");
    const metricsJson = okMetricsRes.json();
    assert.equal(metricsJson.conversationId, null);
    assert.equal(metricsJson.transcriptAvailable, false);
    assert.ok(Array.isArray(metricsJson.contextSources.warnings));
  } finally {
    if (prevConvId !== undefined) {
      process.env.ANTIGRAVITY_CONVERSATION_ID = prevConvId;
    }
  }

  // 200 on /api/conversations
  const convsRes = await invokeServer(server, "GET", "/api/conversations");
  assert.equal(convsRes.status, 200);
  assert.equal(convsRes.headers.get("cache-control"), "no-store");
  assert.equal(convsRes.headers.get("x-content-type-options"), "nosniff");
  const convsJson = convsRes.json();
  assert.ok(Array.isArray(convsJson.conversations));
});

test("createStandaloneServer rejects non-local Host and Origin headers with 403", async () => {
  const server = createStandaloneServer();

  const badHost = await invokeServer(server, "GET", "/api/conversations", {
    host: "evil.example:43210",
  });
  assert.equal(badHost.status, 403);
  assert.deepEqual(badHost.json(), { error: "Forbidden" });

  const missingHost = await invokeServer(server, "GET", "/api/conversations", {
    host: undefined,
  });
  assert.equal(missingHost.status, 403);

  const badOrigin = await invokeServer(server, "GET", "/api/conversations", {
    host: "127.0.0.1:43210",
    origin: "https://evil.example",
  });
  assert.equal(badOrigin.status, 403);

  const validLocalhost = await invokeServer(server, "GET", "/styles.css", {
    host: "localhost:43210",
    origin: "http://localhost:43210",
  });
  assert.equal(validLocalhost.status, 200);
});
