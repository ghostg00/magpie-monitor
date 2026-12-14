import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { TelemetryCollector, bindWithTakeover, createMonitorApp } from "../server.mjs";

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

test("SSE /api/stream enforces auth, emits init + incremental tick events, and stops sampling on disconnect", async () => {
  const collector = new TelemetryCollector({
    gatewayClient: {
      readRuntime: async () => ({
        reachable: true,
        gatewayUrl: "http://127.0.0.1:3425",
        requests: 1,
        waiting: 0,
        toolsParked: 0,
        active: [],
        lanes: [],
        keyLanes: [],
        today: null,
        quotas: [],
      }),
      readAgyStorage: () => ({
        tmpDir: "/tmp",
        tmpAgyDirCount: 0,
        tmpAgyBytes: 0,
        tuiAccountsDir: "/tmp/none",
        accountCount: 0,
        brainSessionCount: 0,
        stateBytes: 0,
        stateTruncated: false,
        usageLogBytes: 0,
      }),
    },
  });

  const { server, setBoundPort, pageKey, hasActiveStreams } = createMonitorApp({
    collector,
    pageKey: "sse-secret",
    minStreamIntervalMs: 80,
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  setBoundPort(port);
  const base = `http://127.0.0.1:${port}`;

  try {
    // Unauthorized stream request rejected
    const unauth = await fetch(`${base}/api/stream`);
    assert.equal(unauth.status, 401);
    await unauth.text();

    const ac = new AbortController();
    const res = await fetch(`${base}/api/stream?interval=100`, {
      headers: { "x-mon-key": pageKey, Origin: "null", Accept: "text/event-stream" },
      signal: ac.signal,
    });
    assert.equal(res.status, 200);
    assert.ok((res.headers.get("content-type") || "").startsWith("text/event-stream"));
    assert.equal(res.headers.get("x-accel-buffering"), "no");
    assert.equal(res.headers.get("access-control-allow-origin"), "null");

    const reader = res.body.getReader();
    const decoder = new TextDecoder("utf-8");
    let buf = "";
    const events = [];

    const deadline = Date.now() + 3000;
    while (events.length < 2 && Date.now() < deadline) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf("\n\n")) !== -1) {
        const block = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        let ev = "";
        let data = "";
        for (const line of block.split("\n")) {
          if (line.startsWith("event:")) ev = line.slice(6).trim();
          else if (line.startsWith("data:")) data += line.slice(5).trimStart();
        }
        if (ev && data) events.push({ ev, data: JSON.parse(data) });
      }
    }

    assert.equal(hasActiveStreams(), true);
    assert.equal(events[0]?.ev, "init");
    assert.ok(events[0]?.data?.snapshot);
    assert.ok(Array.isArray(events[0]?.data?.history));
    assert.equal(events[1]?.ev, "tick");
    assert.ok(events[1]?.data?.snapshot);
    assert.ok(events[1]?.data?.point, "tick event should send incremental history point");

    ac.abort();
    await reader.cancel().catch(() => {});
    // Give socket close event a tick to propagate
    for (let i = 0; i < 20 && hasActiveStreams(); i++) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(hasActiveStreams(), false, "SSE hub must stop when last client disconnects");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("bindWithTakeover seamlessly takes over port after old plugin-host exits during recycle", async () => {
  const mkCollector = () =>
    new TelemetryCollector({
      gatewayClient: {
        readRuntime: async () => ({ reachable: false, gatewayUrl: "http://127.0.0.1:3425" }),
        readTodayUsage: async () => null,
      },
    });

  // 1. Simulate the older Magpie plugin-host holding the port while draining.
  const oldApp = createMonitorApp({ collector: mkCollector() });
  await new Promise((resolve) => oldApp.server.listen(0, "127.0.0.1", resolve));
  const port = oldApp.server.address().port;
  oldApp.setBoundPort(port);

  let takeoverBoundPort = null;
  let takeoverHandle = null;
  try {
    // 2. New plugin-host starts while old host still listens -> hits EADDRINUSE + reuseCheck, enters takeover mode.
    takeoverHandle = await bindWithTakeover({
      createApp: () => createMonitorApp({ collector: mkCollector() }),
      port,
      retryIntervalMs: 40,
      onBound: (p) => {
        takeoverBoundPort = p;
      },
    });
    assert.equal(takeoverHandle.port, port);
    assert.equal(takeoverHandle.takingOver, true);
    assert.equal(takeoverBoundPort, null);

    // 3. Old plugin-host finishes draining and exits, releasing the port.
    await new Promise((resolve) => oldApp.server.close(resolve));

    // 4. New plugin-host automatically binds the port within a few ticks.
    const deadline = Date.now() + 2500;
    while (takeoverBoundPort === null && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.equal(takeoverBoundPort, port, "new plugin-host must take over the port after old host exits");

    const pingRes = await fetch(`http://127.0.0.1:${port}/api/ping`);
    assert.equal(pingRes.status, 200);
    const ping = await pingRes.json();
    assert.equal(ping.service, "magpie-monitor");
    assert.equal(ping.ok, true);
  } finally {
    if (oldApp.server.listening) {
      await new Promise((resolve) => oldApp.server.close(resolve));
    }
    if (takeoverHandle) {
      await takeoverHandle.stop();
    }
  }
});
