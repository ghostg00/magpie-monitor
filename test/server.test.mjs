import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { TelemetryCollector, createMonitorApp } from "../server.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("HTTP server enforces loopback host, read-only methods, x-mon-key auth, CSP, and serves live snapshot", async () => {
  const collector = new TelemetryCollector({
    gatewayClient: {
      readRuntime: async () => ({
        reachable: true,
        gatewayUrl: "http://127.0.0.1:3425",
        requests: 2,
        waiting: 0,
        toolsParked: 1,
        active: [{ id: 1, agent: "agy", session: "s1", phase: "stream", model: "gemini-4-neon", provider: "agy-tui", millis: 3200 }],
        lanes: [],
        keyLanes: [],
        today: { requests: 120, failed: 1, retried: 2, inputTokens: 500000, outputTokens: 80000, cacheReadTokens: 400000, cacheWriteTokens: 50000, cacheHitPct: 42.1, costUsd: 0, outputTps: 68.4 },
        quotas: [
          {
            provider: "agy-tui",
            name: "Antigravity (agy TUI)",
            kind: "subscription",
            plan: "Pro",
            user: "demo@example.com",
            alias: "",
            from: "",
            balance: "",
            error: "",
            asOf: new Date().toISOString(),
            lastServedAt: new Date().toISOString(),
            minRemaining: 62,
            windows: [{ name: "5h", used: 38, remaining: 62, unlimited: false, resetsAt: new Date(Date.now() + 3600_000).toISOString(), display: "", text: false, pool: "", balance: null, unit: "" }],
          },
        ],
      }),
      readAgyStorage: () => ({
        tmpDir: "/tmp",
        tmpAgyDirCount: 3,
        tmpAgyBytes: 4096,
        tuiAccountsDir: "/config/state/magpie-agy-tui/accounts",
        accountCount: 1,
        brainSessionCount: 4,
        stateBytes: 1024 * 1024,
        stateTruncated: false,
        usageLogBytes: 512 * 1024,
      }),
    },
  });

  const { server, setBoundPort, pageKey } = createMonitorApp({ collector, pageKey: "test-secret-key" });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  setBoundPort(port);
  const base = `http://127.0.0.1:${port}`;

  try {
    // 1. /api/ping is anonymous and returns plugin identity
    const ping = await fetch(`${base}/api/ping`);
    assert.equal(ping.status, 200);
    const pingBody = await ping.json();
    assert.equal(pingBody.service, "magpie-monitor");
    assert.equal(pingBody.ok, true);

    // 2. /api/snapshot rejects missing key
    const unauth = await fetch(`${base}/api/snapshot`);
    assert.equal(unauth.status, 401);

    // 3. /api/snapshot rejects non-GET (strict read-only)
    const postAttempt = await fetch(`${base}/api/snapshot`, { method: "POST", headers: { "x-mon-key": pageKey } });
    assert.equal(postAttempt.status, 405);

    // 4. /api/snapshot succeeds with x-mon-key & Origin: null (sandboxed iframe CORS)
    const snapRes = await fetch(`${base}/api/snapshot`, {
      headers: { "x-mon-key": pageKey, Origin: "null" },
    });
    assert.equal(snapRes.status, 200);
    assert.equal(snapRes.headers.get("access-control-allow-origin"), "null");
    const snapBody = await snapRes.json();
    assert.ok(snapBody.snapshot);
    assert.ok(snapBody.snapshot.capacity);
    assert.equal(snapBody.snapshot.gateway.requests, 2);
    assert.equal(snapBody.snapshot.gateway.quotas.length, 1);
    assert.equal(snapBody.snapshot.gateway.quotas[0].provider, "agy-tui");
    assert.ok(Array.isArray(snapBody.history));

    // 5. Index HTML injects __INIT__ & __KEY__ and sets Magpie/Wails-compatible CSP
    const htmlRes = await fetch(`${base}/`);
    assert.equal(htmlRes.status, 200);
    const csp = htmlRes.headers.get("content-security-policy") || "";
    assert.ok(csp.includes("frame-ancestors * wails:"), "must allow both web proxy and desktop wails frame");
    assert.ok(csp.includes("connect-src 'self'"), "must include 'self' for Magpie serviceSelf proxy rewrite");
    const html = await htmlRes.text();
    assert.ok(html.includes("window.__INIT__="));
    assert.ok(html.includes("window.__KEY__="));
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("package.json and index.mjs satisfy Magpie page+service plugin manifest contract", async () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  assert.equal(pkg.name, "magpie-monitor");
  assert.ok(pkg.keywords.includes("magpie-page"));
  assert.equal(pkg.magpie.page.file, "page/index.html");
  assert.equal(pkg.magpie.page.icon, "page/icon.svg");
  assert.equal(pkg.magpie.page.service.port, 3458);
  assert.equal(pkg.magpie.page.service.option, "port");
  assert.ok(fs.existsSync(path.join(ROOT, pkg.magpie.page.file)));
  assert.ok(fs.existsSync(path.join(ROOT, pkg.magpie.page.icon)));

  // Importing index.mjs must have zero side effects (no server listening on import)
  const mod = await import(path.join(ROOT, "index.mjs"));
  assert.equal(typeof mod.default?.server, "function");
  assert.equal(mod.default.id, "magpie-monitor");
});
