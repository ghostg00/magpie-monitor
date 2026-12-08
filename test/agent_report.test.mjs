import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import { buildAgentDiagnosis, buildAgentTelemetry } from "../lib/agent_report.mjs";
import { GatewayTelemetryClient } from "../lib/gateway_client.mjs";
import { TelemetryCollector, createMonitorApp } from "../server.mjs";

const MiB = 1024 * 1024;
const GiB = 1024 * MiB;

function makeMockSnapshot(overrides = {}) {
  const base = {
    ts: Date.now(),
    version: "0.3.0",
    build: "abc123",
    sampleMs: 2.8,
    health: "healthy",
    alerts: [],
    meta: {
      platform: "linux",
      hostname: "magpie-agy-pod-0",
      kernel: "6.6.0",
      arch: "x64",
      uptimeSec: 36000,
      cgroupVersion: "v2",
      isLinuxContainer: true,
    },
    host: {
      cpuCores: 8,
      cpuPct: 12,
      load: { load1: 0.8, load5: 0.6, load15: 0.5 },
      memory: { totalBytes: 32 * GiB, availableBytes: 24 * GiB, usedBytes: 8 * GiB, cachedBytes: 2 * GiB },
    },
    pod: {
      cpuPct: 4.5,
      cpuCoresUsed: 0.18,
      cpuLimitCores: 4,
      cpuThrottleDeltaPct: 0,
      cpuNrThrottled: 0,
      cpuNrPeriods: 100,
      memory: {
        workingSetBytes: 400 * MiB,
        limitBytes: 20 * GiB,
        anonBytes: 350 * MiB,
        inactiveFileBytes: 120 * MiB,
        oomKillCount: 0,
      },
      pids: { current: 8, max: 4096 },
    },
    limits: { processMaxFdsSoft: 65536, ptyCurrent: 1, ptyMax: 4096 },
    network: { rxBytesPerSec: 12000, txBytesPerSec: 8000 },
    tcp: { total: 14, states: { ESTABLISHED: 8, TIME_WAIT: 4, CLOSE_WAIT: 0, LISTEN: 2 }, breakdown: { inboundGateway: 2, inboundWeb: 1, outboundHttps: 5, outboundOther: 0 } },
    disks: [{ label: "配置盘 (/config)", path: "/config", totalBytes: 50 * GiB, usedBytes: 12 * GiB, availBytes: 38 * GiB, usedPct: 24 }],
    agyStorage: { tmpDir: "/tmp", tmpAgyDirCount: 2, tmpAgyBytes: 8192, accountCount: 5, brainSessionCount: 10, stateBytes: 4 * MiB, stateTruncated: false, usageLogBytes: 200 * 1024 },
    processes: {
      totalProcesses: 4,
      totalZombies: 0,
      totalOpenFds: 56,
      memorySplit: { magpieBytes: 150 * MiB, bunBytes: 80 * MiB, agyBytes: 0, otherBytes: 0, totalRssBytes: 230 * MiB },
      core: {
        magpie: { pid: 1, rssBytes: 150 * MiB, cpuPct: 0.3, threads: 18, fdCount: 38, uptimeSec: 36000 },
        bunHosts: [{ pid: 42, comm: "magpie-bun", runsMonitor: true, rssBytes: 80 * MiB, cpuPct: 0.2, childCount: 0, fdCount: 14, uptimeSec: 35000 }],
        monitor: null,
      },
      agy: {
        sessionCount: 0,
        processCount: 0,
        totalRssBytes: 0,
        totalCpuPct: 0,
        longestSessionSec: 0,
        byStatus: { active: 0, tools: 0, spare: 0, zombie: 0 },
        completedObservedCount: 3,
        liveMemoryStats: { count: 0, avg: 0, median: 0, p90: 0, min: 0, max: 0 },
        historicalPeakStats: { count: 3, avg: 316 * MiB, median: 317 * MiB, p90: 319 * MiB, min: 312 * MiB, max: 319 * MiB },
        sessions: [],
        leaderboard: [
          { sessionKey: "tui:100:1", rootPid: 100, agyPid: 101, mode: "agy-tui", alive: false, initialRssBytes: 280 * MiB, peakRssBytes: 319 * MiB, growthBytes: 39 * MiB, growthRateBytesPerMin: 39 * MiB, durationSec: 60, maxProcs: 2, isLong: false },
        ],
      },
      topProcesses: [],
    },
    capacity: {
      safeMemoryPct: 85,
      effectiveLimitBytes: 20 * GiB,
      currentWorkingSetBytes: 400 * MiB,
      baseOverheadBytes: 400 * MiB,
      basisSource: "recent",
      sampleCount: 3,
      basisAvgBytes: 316 * MiB,
      basisP90Bytes: 319 * MiB,
      additionalAvg: 53,
      additionalP90: 53,
      theoreticalTotalAvg: 53,
      theoreticalTotalP90: 53,
      limitingFactor: "memory",
    },
    gateway: {
      reachable: true,
      gatewayUrl: "http://127.0.0.1:3425",
      info: { name: "magpie", version: "0.1.5948", modelsCount: 240, mcpHub: true, draining: false, capabilities: ["/v1/chat/completions"] },
      plugins: [{ spec: "github:ghostg00/magpie-monitor", enabled: true }],
      accounts: { total: 5, enabled: 5, disabled: 0, byProvider: [{ provider: "agy-tui", providerName: "Antigravity (agy TUI)", total: 5, enabled: 5 }], list: [] },
      routing: { cursor: "c1", activeCount: 0, routes: [] },
      recentLedger: { totalToday: 20, sampledCount: 20, failedCount: 0, retriedCount: 1, statusCounts: { "200": 20 }, recent: [], modelSpeeds: [] },
      requests: 0,
      waiting: 0,
      toolsParked: 0,
      active: [],
      lanes: [],
      keyLanes: [],
      today: { requests: 20, failed: 0, retried: 1, canceled: 0, loops: 0, errorRatePct: 0, inputTokens: 120000, outputTokens: 25000, cacheReadTokens: 80000, cacheWriteTokens: 10000, reasoningTokens: 0, cacheHitPct: 38.1, costUsd: 0.42, meanTtftMs: 420, outputTps: 185, outputTpsIsFloor: true, byModel: [], byProvider: [], byAccount: [], byAgent: [], byCallerKey: [] },
      quotas: [
        { provider: "agy-tui", name: "Antigravity (agy TUI)", user: "a@example.com", minRemaining: 85, error: "", windows: [] },
        { provider: "agy-tui", name: "Antigravity (agy TUI)", user: "b@example.com", minRemaining: 12, error: "", windows: [] },
      ],
    },
  };
  return { ...base, ...overrides };
}

test("buildAgentTelemetry produces schema-versioned summary & scoped outputs", () => {
  const snap = makeMockSnapshot();
  const summary = buildAgentTelemetry(snap, [{ ts: snap.ts, podMemWs: 400 * MiB }], { scope: "summary", includeHistory: true });
  assert.equal(summary.schemaVersion, "magpie-monitor.v1");
  assert.equal(summary.scope, "summary");
  assert.equal(summary.service.info.version, "0.1.5948");
  assert.equal(summary.service.quotasSummary.criticalCount, 1);
  assert.equal(summary.agy.capacity.additionalAvg, 53);
  assert.equal(summary.history.length, 1);

  const agyOnly = buildAgentTelemetry(snap, [], { scope: "agy" });
  assert.equal(agyOnly.scope, "agy");
  assert.ok(Array.isArray(agyOnly.agy.leaderboard));
  assert.equal(agyOnly.infra, undefined);
});

test("buildAgentDiagnosis flags critical quotas, draining gateway, and high memory growth", () => {
  const snap = makeMockSnapshot();
  snap.gateway.info.draining = true;
  snap.processes.agy.leaderboard[0].growthBytes = 250 * MiB;
  const diag = buildAgentDiagnosis(snap, { safeMemoryPct: 80 });
  assert.equal(diag.verdict, "critical");
  assert.ok(diag.healthScore < 70);
  const codes = new Set(diag.findings.map((f) => f.code));
  assert.ok(codes.has("gateway_draining"));
  assert.ok(codes.has("quota_accounts_critical"));
  assert.ok(codes.has("agy_high_mem_growth"));
  assert.equal(diag.capacity.safeMemoryPct, 80);
});

test("GatewayTelemetryClient.verifyGatewayKey follows Magpie main-process key rules strictly", async () => {
  const mockGw = createServer((req, res) => {
    const auth = String(req.headers.authorization || "");
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/v1/magpie/limit") {
      if (auth === "Bearer mp_valid_full_key") {
        res.writeHead(200);
        return res.end(JSON.stringify({ limited: false, key: "PrismAdmin", full: true }));
      }
      if (auth === "Bearer mp_valid_ro_key") {
        res.writeHead(200);
        return res.end(JSON.stringify({ limited: false, key: "PrismReadOnly" }));
      }
      if (auth === "Bearer mp_held_guest_key") {
        res.writeHead(200);
        return res.end(JSON.stringify({ limited: true, key: "GuestBudget", heldTo: ["budget"] }));
      }
      if (auth === "Bearer mp_expired_key") {
        res.writeHead(401);
        return res.end(JSON.stringify({ error: { message: "expired" } }));
      }
      // Loopback unknown key returns 200 with empty key=""
      res.writeHead(200);
      return res.end(JSON.stringify({ limited: false, key: "", full: true }));
    }
    res.writeHead(404);
    res.end("{}");
  });

  await new Promise((r) => mockGw.listen(0, "127.0.0.1", r));
  const port = mockGw.address().port;

  try {
    const client = new GatewayTelemetryClient({ gatewayUrl: `http://127.0.0.1:${port}` });
    const full = await client.verifyGatewayKey("mp_valid_full_key");
    assert.equal(full.ok, true);
    assert.equal(full.keyName, "PrismAdmin");
    assert.equal(full.full, true);

    const ro = await client.verifyGatewayKey("mp_valid_ro_key");
    assert.equal(ro.ok, true);
    assert.equal(ro.readOnly, true);

    const held = await client.verifyGatewayKey("mp_held_guest_key");
    assert.equal(held.ok, false, "budget-restricted gateway key must not access node telemetry");

    const unknown = await client.verifyGatewayKey("mp_totally_fake_key");
    assert.equal(unknown.ok, false, "unknown key returning empty key name on loopback must be rejected");

    const expired = await client.verifyGatewayKey("mp_expired_key");
    assert.equal(expired.ok, false);

    // Verify /api/agent/telemetry & /api/agent/diagnose accept verified Bearer key and reject bad Bearer key
    const collector = new TelemetryCollector({ gatewayClient: client });
    const { server, setBoundPort } = createMonitorApp({ collector, pageKey: "internal-page-key" });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const mPort = server.address().port;
    setBoundPort(mPort);

    try {
      const denied = await fetch(`http://127.0.0.1:${mPort}/api/agent/telemetry`, {
        headers: { Authorization: "Bearer mp_totally_fake_key" },
      });
      assert.equal(denied.status, 401);
      await denied.text();

      const allowed = await fetch(`http://127.0.0.1:${mPort}/api/agent/telemetry?scope=summary`, {
        headers: { Authorization: "Bearer mp_valid_ro_key" },
      });
      assert.equal(allowed.status, 200);
      const body = await allowed.json();
      assert.equal(body.schemaVersion, "magpie-monitor.v1");
      assert.equal(body.scope, "summary");

      const diagRes = await fetch(`http://127.0.0.1:${mPort}/api/agent/diagnose?safePct=80`, {
        headers: { Authorization: "Bearer mp_valid_full_key" },
      });
      assert.equal(diagRes.status, 200);
      const diag = await diagRes.json();
      assert.equal(diag.capacity.safeMemoryPct, 80);
      assert.ok(typeof diag.healthScore === "number");
    } finally {
      await new Promise((r) => server.close(r));
    }
  } finally {
    await new Promise((r) => mockGw.close(r));
  }
});
