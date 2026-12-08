import assert from "node:assert/strict";
import test from "node:test";
import { SessionTracker, analyzeProcesses, estimateConcurrency, evaluateAlerts } from "../lib/agy_analyzer.mjs";

const MiB = 1024 * 1024;
const GiB = 1024 * MiB;

function makeSampleProcs() {
  return [
    { pid: 1, ppid: 0, comm: "magpie", state: "S", threads: 16, rssBytes: 180 * MiB, pssBytes: 170 * MiB, cpuPct: 1.5, fdCount: 40, ptyCount: 0, uptimeSec: 86400, startTicks: 100, cmdline: "/magpie web --gateway", args: ["/magpie", "web", "--gateway"] },
    { pid: 20, ppid: 1, comm: "bun", state: "S", threads: 10, rssBytes: 240 * MiB, pssBytes: 230 * MiB, cpuPct: 0.8, fdCount: 65, ptyCount: 0, uptimeSec: 86390, startTicks: 200, cmdline: "/config/magpie/runtimes/bun host.js", args: ["/config/magpie/runtimes/bun", "host.js"] },

    // Session 1: active agy-tui with mcp-helper + language_server (long session = 12m, total 700 MiB)
    { pid: 100, ppid: 20, comm: "magpie", state: "S", threads: 6, rssBytes: 40 * MiB, pssBytes: 35 * MiB, cpuPct: 0.4, fdCount: 14, ptyCount: 1, uptimeSec: 720, startTicks: 1000, cmdline: "/magpie tui-helper", args: ["/magpie", "tui-helper"] },
    { pid: 101, ppid: 100, comm: "agy", state: "S", threads: 22, rssBytes: 510 * MiB, pssBytes: 480 * MiB, cpuPct: 14.2, fdCount: 82, ptyCount: 1, uptimeSec: 719, startTicks: 1010, cwd: "/tmp/agy-tui-abc123", cmdline: "/usr/local/bin/agy --model gemini-4-neon", args: ["/usr/local/bin/agy", "--model", "gemini-4-neon"] },
    { pid: 102, ppid: 101, comm: "language_server", state: "S", threads: 8, rssBytes: 120 * MiB, pssBytes: 110 * MiB, cpuPct: 2.1, fdCount: 25, ptyCount: 0, uptimeSec: 715, startTicks: 1020, cmdline: "language_server_linux_x64", args: ["language_server_linux_x64"] },
    { pid: 103, ppid: 100, comm: "magpie", state: "S", threads: 4, rssBytes: 30 * MiB, pssBytes: 26 * MiB, cpuPct: 0.1, fdCount: 12, ptyCount: 0, uptimeSec: 718, startTicks: 1030, cmdline: "/magpie mcp-helper /tmp/cb /tmp/tools /tmp/listed", args: ["/magpie", "mcp-helper"] },

    // Session 2: warm spare agy-tui (2 processes, 400 MiB)
    { pid: 200, ppid: 20, comm: "magpie", state: "S", threads: 5, rssBytes: 35 * MiB, pssBytes: 30 * MiB, cpuPct: 0.0, fdCount: 10, ptyCount: 1, uptimeSec: 90, startTicks: 2000, cmdline: "/magpie tui-helper", args: ["/magpie", "tui-helper"] },
    { pid: 201, ppid: 200, comm: "agy", state: "S", threads: 14, rssBytes: 365 * MiB, pssBytes: 340 * MiB, cpuPct: 0.1, fdCount: 48, ptyCount: 1, uptimeSec: 89, startTicks: 2010, cwd: "/tmp/agy-tui-xyz789", cmdline: "/usr/local/bin/agy", args: ["/usr/local/bin/agy"] },
  ];
}

test("groups agy-tui subtrees accurately, tracks lifetime peak/growth, and calibrates 20GiB capacity estimator", () => {
  const tracker = new SessionTracker();
  const procs = makeSampleProcs();

  const res1 = analyzeProcesses(procs, { selfPid: 999, tracker, nowMs: 1_000_000 });
  assert.equal(res1.agy.sessionCount, 2);
  assert.equal(res1.agy.processCount, 6); // 4 in session 1 + 2 in session 2
  assert.equal(res1.agy.avgProcsPerSession, 3);
  assert.equal(res1.agy.totalRssBytes, 1100 * MiB);

  const s1 = res1.agy.sessions.find((s) => s.rootPid === 100);
  const s2 = res1.agy.sessions.find((s) => s.rootPid === 200);
  assert.ok(s1 && s2);
  assert.equal(s1.mode, "agy-tui");
  assert.equal(s1.status, "tools"); // has mcp-helper
  assert.equal(s1.isLong, true);
  assert.equal(s1.totalRssBytes, 700 * MiB);
  assert.equal(s1.workspace, "agy-tui-abc123");
  assert.equal(s1.modelHint, "gemini-4-neon");
  assert.equal(s2.status, "spare");
  assert.equal(s2.totalRssBytes, 400 * MiB);

  // Simulate session 1 growing by +100 MiB on second tick, while session 2 exits
  const procs2 = makeSampleProcs()
    .filter((p) => p.pid !== 200 && p.pid !== 201)
    .map((p) => (p.pid === 101 ? { ...p, rssBytes: 610 * MiB } : p));

  const res2 = analyzeProcesses(procs2, { selfPid: 999, tracker, nowMs: 1_060_000 });
  assert.equal(res2.agy.sessionCount, 1);
  assert.equal(res2.agy.completedObservedCount, 1);
  const s1After = res2.agy.sessions[0];
  assert.equal(s1After.totalRssBytes, 800 * MiB);
  assert.equal(s1After.peakRssBytes, 800 * MiB);
  assert.equal(s1After.growthBytes, 100 * MiB);
  // Leaderboard includes both active growing session and completed session, sorted by growth descending
  assert.equal(res2.agy.leaderboard.length, 2);
  assert.equal(res2.agy.leaderboard[0].rootPid, 100);
  assert.equal(res2.agy.leaderboard[0].alive, true);
  assert.equal(res2.agy.leaderboard[0].growthBytes, 100 * MiB);
  assert.ok(res2.agy.leaderboard[0].growthRateBytesPerMin > 0);
  assert.equal(res2.agy.leaderboard[1].rootPid, 200);
  assert.equal(res2.agy.leaderboard[1].alive, false);

  // Estimate concurrency on a 20GiB Pod (85% safe limit = 17GiB)
  const cap = estimateConcurrency({
    cgroup: { memory: { limitBytes: 20 * GiB, workingSetBytes: 2 * GiB }, cpu: { limitCores: 4 }, pids: { current: 10, max: 4096 } },
    host: { cpuCores: 16, memory: { totalBytes: 32 * GiB, usedBytes: 8 * GiB } },
    limits: { ptyCurrent: 2, ptyMax: 4096 },
    procAnalysis: res2,
    safeMemoryPct: 85,
  });

  assert.equal(cap.calibration, "live");
  assert.equal(cap.limitSource, "cgroup");
  assert.equal(cap.safeLimitBytes, 17 * GiB);
  assert.equal(cap.remainingSafeBytes, 15 * GiB);
  // 15 GiB / 800 MiB = floor(15360 / 800) = 19 additional sessions
  assert.equal(cap.additionalAvg, 19);
  assert.equal(cap.limitingFactor, "memory");
});

test("evaluates OOM, high memory, orphan agy, zombie, CLOSE_WAIT, and tmp leak alerts", () => {
  const procs = [
    { pid: 500, ppid: 1, comm: "agy", state: "S", threads: 4, rssBytes: 200 * MiB, cpuPct: 0, uptimeSec: 500, startTicks: 500, cmdline: "/usr/local/bin/agy", args: ["/usr/local/bin/agy"] },
    { pid: 501, ppid: 500, comm: "defunct", state: "Z", threads: 1, rssBytes: 0, cpuPct: 0, uptimeSec: 10, startTicks: 501, cmdline: "defunct", args: ["defunct"] },
  ];
  const procAnalysis = analyzeProcesses(procs, { selfPid: 999 });
  const { health, alerts } = evaluateAlerts({
    cgroup: { memory: { limitBytes: 20 * GiB, workingSetBytes: 18.5 * GiB, oomKillCount: 2 } },
    host: { memory: { totalBytes: 32 * GiB, usedBytes: 18.5 * GiB } },
    tcp: { states: { CLOSE_WAIT: 65 } },
    disks: [{ label: "/config", path: "/config", usedPct: 88 }],
    procAnalysis,
    agyStorage: { tmpAgyDirCount: 45 },
    cpuThrottleDeltaPct: 30,
  });

  assert.equal(health, "critical");
  const codes = new Set(alerts.map((a) => a.code));
  assert.ok(codes.has("oom_kill"));
  assert.ok(codes.has("mem_critical"));
  assert.ok(codes.has("agy_orphan"));
  assert.ok(codes.has("zombie"));
  assert.ok(codes.has("close_wait_warn"));
  assert.ok(codes.has("tmp_agy_leak"));
  assert.ok(codes.has("cpu_throttle"));
});

test("recognizes magpie-bun hosting the monitor itself as bun-host with runsMonitor=true", () => {
  const procs = [
    { pid: 1, ppid: 0, comm: "magpie", state: "S", threads: 20, rssBytes: 150 * MiB, cpuPct: 0, uptimeSec: 28000, startTicks: 100, cmdline: "/magpie web --addr 0.0.0.0:3430 --no-open --gateway", args: ["/magpie", "web"] },
    { pid: 91489, ppid: 1, comm: "magpie-bun", state: "R", threads: 13, rssBytes: 78 * MiB, cpuPct: 0.2, uptimeSec: 117, startTicks: 9000, cmdline: "/config/magpie/runtimes/bun/1.4.5/magpie-bun run --preload ...", args: ["/config/magpie/runtimes/bun/1.4.5/magpie-bun", "run"] },
  ];
  const res = analyzeProcesses(procs, { selfPid: 91489 });
  assert.equal(res.core.bunHosts.length, 1);
  assert.equal(res.core.bunHosts[0].pid, 91489);
  assert.equal(res.core.bunHosts[0].runsMonitor, true);
  assert.equal(res.core.monitor, null);
  assert.equal(res.memorySplit.bunBytes, 78 * MiB);
  assert.equal(res.memorySplit.otherBytes, 0);
});
