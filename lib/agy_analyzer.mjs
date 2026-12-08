// Deep agy-tui / agy-cli process tree analyzer, per-session RAM profiler,
// concurrency capacity estimator, and alert engine (zero dependencies).

import path from "node:path";
import { clamp, round, summarizeNumbers } from "./format.mjs";

const MAX_COMPLETED_SAMPLES = 200;
const LONG_SESSION_SEC = 300; // >= 5 minutes considered a long-lived session

function cmdBase(proc) {
  const first = (proc.args && proc.args[0]) || proc.comm || "";
  return path.basename(first).toLowerCase();
}

export function isTuiHelper(proc) {
  const cmd = proc.cmdline || "";
  return /\btui-helper\b/.test(cmd);
}

export function isMcpHelper(proc) {
  const cmd = proc.cmdline || "";
  return /\bmcp-helper\b/.test(cmd);
}

export function isAgyProcess(proc) {
  const base = cmdBase(proc);
  const comm = (proc.comm || "").toLowerCase();
  if (/magpie|pod-monitor|only-agy/.test(base) || /magpie/.test(comm)) return false;
  if (comm === "agy" || base === "agy" || base === "agy-cli") return true;
  if (Array.isArray(proc.args)) {
    for (let i = 0; i < Math.min(proc.args.length, 3); i++) {
      const token = String(proc.args[i] || "");
      if (/(^|\/)agy(\.exe)?$/i.test(token)) return true;
    }
  }
  return false;
}

export function isMagpieMain(proc) {
  const base = cmdBase(proc);
  const comm = (proc.comm || "").toLowerCase();
  if (!(base === "magpie" || comm === "magpie")) return false;
  return !isTuiHelper(proc) && !isMcpHelper(proc) && !/\bhealthcheck\b/.test(proc.cmdline || "");
}

export function isBunHost(proc) {
  const base = cmdBase(proc);
  const comm = (proc.comm || "").toLowerCase();
  if (!(base === "bun" || base === "magpie-bun" || comm === "bun" || comm === "magpie-bun")) return false;
  return /host\.js|plugin|magpie-bun/i.test(proc.cmdline || "") || proc.ppid > 0;
}

function classifyProcRole(proc, selfPid) {
  if (isTuiHelper(proc)) return "tui-helper";
  if (isMcpHelper(proc)) return "mcp-helper";
  if (isAgyProcess(proc)) return "agy";
  if (isMagpieMain(proc)) return "magpie";
  if (isBunHost(proc)) return "bun-host";
  if (proc.pid === selfPid) return "monitor";
  const base = cmdBase(proc);
  if (/language_server|antigravity/i.test(base) || /language_server/i.test(proc.cmdline || "")) return "agy-sidecar";
  if (/^(node|python|python3|uv|uvx)$/.test(base)) return "runtime";
  return "other";
}

function extractWorkspaceHint(procs) {
  for (const p of procs) {
    for (const src of [p.cwd || "", p.cmdline || ""]) {
      const m = /(agy-(?:tui|cli)-[A-Za-z0-9_-]{4,24})/.exec(src);
      if (m) return m[1];
    }
  }
  return "";
}

function extractModelHint(procs) {
  for (const p of procs) {
    const args = p.args || [];
    for (let i = 0; i < args.length; i++) {
      if ((args[i] === "--model" || args[i] === "-m") && args[i + 1]) {
        return String(args[i + 1]).slice(0, 64);
      }
      const m = /^--model=(.+)$/.exec(args[i]);
      if (m) return m[1].slice(0, 64);
    }
  }
  return "";
}

export class SessionTracker {
  constructor() {
    this.activeMap = new Map(); // sessionKey -> { firstSeenAt, initialRssBytes, peakRssBytes, peakProcs, mode, samples, lastSeenAt, lastRssBytes, lastUptimeSec }
    this.completedSamples = []; // [{ peakRssBytes, finalRssBytes, durationSec, maxProcs, mode, endedAt }]
  }

  update(sessions, nowMs = Date.now()) {
    const liveKeys = new Set();
    for (const s of sessions) {
      liveKeys.add(s.sessionKey);
      let rec = this.activeMap.get(s.sessionKey);
      if (!rec) {
        rec = {
          sessionKey: s.sessionKey,
          rootPid: s.rootPid,
          agyPid: s.agyPid,
          mode: s.mode,
          workspace: s.workspace || "",
          modelHint: s.modelHint || "",
          hasMcpTools: !!s.hasMcpTools,
          firstSeenAt: nowMs,
          initialRssBytes: s.totalRssBytes,
          peakRssBytes: s.totalRssBytes,
          peakProcs: s.processCount,
          samples: 1,
          lastSeenAt: nowMs,
          lastRssBytes: s.totalRssBytes,
          lastUptimeSec: s.uptimeSec,
        };
        this.activeMap.set(s.sessionKey, rec);
      } else {
        rec.samples++;
        rec.lastSeenAt = nowMs;
        rec.lastRssBytes = s.totalRssBytes;
        rec.lastUptimeSec = s.uptimeSec;
        if (s.agyPid && !rec.agyPid) rec.agyPid = s.agyPid;
        if (s.workspace && !rec.workspace) rec.workspace = s.workspace;
        if (s.modelHint && !rec.modelHint) rec.modelHint = s.modelHint;
        if (s.hasMcpTools) rec.hasMcpTools = true;
        if (s.totalRssBytes > rec.peakRssBytes) rec.peakRssBytes = s.totalRssBytes;
        if (s.processCount > rec.peakProcs) rec.peakProcs = s.processCount;
      }
      s.initialRssBytes = rec.initialRssBytes;
      s.peakRssBytes = rec.peakRssBytes;
      s.growthBytes = s.totalRssBytes - rec.initialRssBytes;
      s.peakGrowthBytes = rec.peakRssBytes - rec.initialRssBytes;
      const observedMin = Math.max((nowMs - rec.firstSeenAt) / 60_000, 0);
      s.growthRateBytesPerMin = observedMin >= 0.25 ? Math.round(s.growthBytes / observedMin) : 0;
      s.observedSamples = rec.samples;
    }

    // Archive sessions that exited since last sample so estimator & leaderboard keep calibrated memory history.
    for (const [key, rec] of this.activeMap.entries()) {
      if (!liveKeys.has(key)) {
        this.activeMap.delete(key);
        if (rec.peakRssBytes > 0) {
          const observedMin = Math.max((rec.lastSeenAt - rec.firstSeenAt) / 60_000, 0);
          const growthBytes = rec.peakRssBytes - rec.initialRssBytes;
          this.completedSamples.push({
            sessionKey: rec.sessionKey,
            rootPid: rec.rootPid,
            agyPid: rec.agyPid,
            mode: rec.mode,
            workspace: rec.workspace,
            modelHint: rec.modelHint,
            hasMcpTools: rec.hasMcpTools,
            initialRssBytes: rec.initialRssBytes,
            peakRssBytes: rec.peakRssBytes,
            finalRssBytes: rec.lastRssBytes,
            growthBytes,
            growthRateBytesPerMin: observedMin >= 0.25 ? Math.round(growthBytes / observedMin) : 0,
            durationSec: Math.max(rec.lastUptimeSec, Math.round((rec.lastSeenAt - rec.firstSeenAt) / 1000)),
            maxProcs: rec.peakProcs,
            samples: rec.samples,
            startedAt: rec.firstSeenAt,
            endedAt: nowMs,
            alive: false,
          });
          if (this.completedSamples.length > MAX_COMPLETED_SAMPLES) {
            this.completedSamples.shift();
          }
        }
      }
    }
  }

  getCompletedPeaks() {
    return this.completedSamples.map((x) => x.peakRssBytes);
  }

  getCompletedCount() {
    return this.completedSamples.length;
  }

  buildLeaderboard(liveSessions, limit = 30) {
    const entries = [];
    for (const s of liveSessions) {
      entries.push({
        sessionKey: s.sessionKey,
        rootPid: s.rootPid,
        agyPid: s.agyPid,
        mode: s.mode,
        status: s.status,
        alive: true,
        isLong: s.isLong,
        hasMcpTools: s.hasMcpTools,
        workspace: s.workspace || "",
        modelHint: s.modelHint || "",
        initialRssBytes: s.initialRssBytes,
        currentRssBytes: s.totalRssBytes,
        peakRssBytes: s.peakRssBytes,
        growthBytes: s.peakGrowthBytes ?? s.growthBytes ?? 0,
        growthRateBytesPerMin: s.growthRateBytesPerMin || 0,
        durationSec: s.uptimeSec,
        maxProcs: s.processCount,
        endedAt: null,
      });
    }
    for (const c of this.completedSamples) {
      entries.push({
        sessionKey: c.sessionKey,
        rootPid: c.rootPid,
        agyPid: c.agyPid,
        mode: c.mode,
        status: "ended",
        alive: false,
        isLong: c.durationSec >= LONG_SESSION_SEC,
        hasMcpTools: !!c.hasMcpTools,
        workspace: c.workspace || "",
        modelHint: c.modelHint || "",
        initialRssBytes: c.initialRssBytes,
        currentRssBytes: c.finalRssBytes,
        peakRssBytes: c.peakRssBytes,
        growthBytes: c.growthBytes || 0,
        growthRateBytesPerMin: c.growthRateBytesPerMin || 0,
        durationSec: c.durationSec,
        maxProcs: c.maxProcs,
        endedAt: c.endedAt,
      });
    }
    // Default order: highest memory growth first, tie-break by peak RSS, then duration.
    entries.sort((a, b) => {
      if (b.growthBytes !== a.growthBytes) return b.growthBytes - a.growthBytes;
      if (b.peakRssBytes !== a.peakRssBytes) return b.peakRssBytes - a.peakRssBytes;
      return b.durationSec - a.durationSec;
    });
    return entries.slice(0, limit);
  }
}

export function analyzeProcesses(processes, { selfPid = process.pid, tracker = null, nowMs = Date.now() } = {}) {
  const byPid = new Map();
  const childrenMap = new Map();
  for (const p of processes) {
    const role = classifyProcRole(p, selfPid);
    const enriched = { ...p, role };
    byPid.set(p.pid, enriched);
    if (!childrenMap.has(p.ppid)) childrenMap.set(p.ppid, []);
    childrenMap.get(p.ppid).push(enriched);
  }

  const collectSubtree = (rootPid) => {
    const out = [];
    const stack = [byPid.get(rootPid)];
    const visited = new Set();
    while (stack.length > 0) {
      const cur = stack.pop();
      if (!cur || visited.has(cur.pid)) continue;
      visited.add(cur.pid);
      out.push(cur);
      const kids = childrenMap.get(cur.pid) || [];
      for (const k of kids) stack.push(k);
    }
    return out;
  };

  const hasAncestorMatching = (proc, pred) => {
    let cur = byPid.get(proc.ppid);
    const seen = new Set([proc.pid]);
    while (cur && !seen.has(cur.pid)) {
      seen.add(cur.pid);
      if (pred(cur)) return true;
      cur = byPid.get(cur.ppid);
    }
    return false;
  };

  const claimedPids = new Set();
  const sessionRoots = [];

  // 1. Primary agy-tui session roots: each `magpie tui-helper` spawns a PTY + `agy` (+ optional `mcp-helper`).
  for (const p of byPid.values()) {
    if (p.role === "tui-helper" && !hasAncestorMatching(p, (a) => a.role === "tui-helper")) {
      sessionRoots.push({ root: p, mode: "agy-tui" });
    }
  }
  for (const sr of sessionRoots) {
    for (const member of collectSubtree(sr.root.pid)) {
      claimedPids.add(member.pid);
    }
  }

  // 2. Secondary agy roots: agy-cli (`agy acp`), standalone agy, or orphaned agy (ppid <= 1).
  for (const p of byPid.values()) {
    if (claimedPids.has(p.pid)) continue;
    if (p.role === "agy" && !hasAncestorMatching(p, (a) => a.role === "agy" || a.role === "tui-helper")) {
      const isAcp = /\bacp\b/.test(p.cmdline || "");
      const isOrphan = p.ppid <= 1;
      const mode = isOrphan ? "agy-orphan" : isAcp ? "agy-cli" : "agy-standalone";
      sessionRoots.push({ root: p, mode });
      for (const member of collectSubtree(p.pid)) {
        claimedPids.add(member.pid);
      }
    }
  }

  const sessions = [];
  for (const { root, mode } of sessionRoots) {
    const members = collectSubtree(root.pid);
    let totalRssBytes = 0;
    let totalPssBytes = 0;
    let hasPss = false;
    let totalCpuPct = 0;
    let totalThreads = 0;
    let totalFds = 0;
    let hasFds = false;
    let totalPtyFds = 0;
    let zombieCount = 0;
    let agyPid = null;
    let hasMcpTools = false;

    for (const m of members) {
      totalRssBytes += m.rssBytes || 0;
      if (m.pssBytes != null) {
        totalPssBytes += m.pssBytes;
        hasPss = true;
      } else {
        totalPssBytes += m.rssBytes || 0;
      }
      totalCpuPct += m.cpuPct || 0;
      totalThreads += m.threads || 1;
      if (m.fdCount != null) {
        totalFds += m.fdCount;
        hasFds = true;
      }
      totalPtyFds += m.ptyCount || 0;
      if (m.state === "Z") zombieCount++;
      if (m.role === "agy" && agyPid == null) agyPid = m.pid;
      if (m.role === "mcp-helper") hasMcpTools = true;
    }

    const uptimeSec = Math.round(root.uptimeSec || 0);
    const isLong = uptimeSec >= LONG_SESSION_SEC;
    let status = "spare";
    if (zombieCount > 0) status = "zombie";
    else if (mode === "agy-orphan") status = "orphan";
    else if (hasMcpTools) status = "tools";
    else if (totalCpuPct >= 0.8) status = "active";
    else if (isLong) status = "long";

    // Build clean sorted child list (root first, then agy, then mcp-helper/others by RSS)
    const sortedMembers = [...members].sort((a, b) => {
      if (a.pid === root.pid) return -1;
      if (b.pid === root.pid) return 1;
      if (a.role === "agy" && b.role !== "agy") return -1;
      if (b.role === "agy" && a.role !== "agy") return 1;
      return (b.rssBytes || 0) - (a.rssBytes || 0);
    });

    sessions.push({
      sessionKey: `${root.pid}:${root.startTicks || 0}`,
      rootPid: root.pid,
      agyPid,
      mode,
      status,
      isLong,
      hasMcpTools,
      workspace: extractWorkspaceHint(members),
      modelHint: extractModelHint(members),
      processCount: members.length,
      zombieCount,
      uptimeSec,
      totalRssBytes,
      totalPssBytes: hasPss ? totalPssBytes : null,
      totalCpuPct: round(totalCpuPct, 1),
      totalThreads,
      totalFds: hasFds ? totalFds : null,
      totalPtyFds,
      initialRssBytes: totalRssBytes,
      peakRssBytes: totalRssBytes,
      growthBytes: 0,
      observedSamples: 1,
      processes: sortedMembers.map((m) => ({
        pid: m.pid,
        ppid: m.ppid,
        comm: m.comm,
        role: m.role,
        state: m.state,
        rssBytes: m.rssBytes || 0,
        pssBytes: m.pssBytes,
        cpuPct: round(m.cpuPct || 0, 1),
        threads: m.threads || 1,
        fdCount: m.fdCount,
        ptyCount: m.ptyCount || 0,
        uptimeSec: Math.round(m.uptimeSec || 0),
        cmdline: m.cmdline,
      })),
    });
  }

  sessions.sort((a, b) => b.totalRssBytes - a.totalRssBytes);

  if (tracker) {
    tracker.update(sessions, nowMs);
  }

  // Categorize non-agy core processes (Magpie main, Bun host, Monitor self, Others)
  let magpieMain = null;
  const bunHosts = [];
  let monitorSelf = null;
  let totalContainerRss = 0;
  let agyTotalRss = 0;
  let agyTotalPss = 0;
  let agyTotalCpu = 0;
  let agyTotalProcs = 0;
  let agyTotalFds = 0;
  let agyTotalPtys = 0;
  let totalZombies = 0;
  let totalOpenFds = 0;
  let hasAnyFd = false;

  for (const s of sessions) {
    agyTotalRss += s.totalRssBytes;
    agyTotalPss += s.totalPssBytes ?? s.totalRssBytes;
    agyTotalCpu += s.totalCpuPct;
    agyTotalProcs += s.processCount;
    if (s.totalFds != null) agyTotalFds += s.totalFds;
    agyTotalPtys += s.totalPtyFds;
  }

  let magpieRss = 0;
  let bunRss = 0;
  let otherRss = 0;

  for (const p of byPid.values()) {
    totalContainerRss += p.rssBytes || 0;
    if (p.state === "Z") totalZombies++;
    if (p.fdCount != null) {
      totalOpenFds += p.fdCount;
      hasAnyFd = true;
    }

    if (p.role === "magpie" && !claimedPids.has(p.pid)) {
      if (!magpieMain || p.pid < magpieMain.pid) magpieMain = p;
      magpieRss += p.rssBytes || 0;
    } else if (p.role === "bun-host" && !claimedPids.has(p.pid)) {
      bunHosts.push(p);
      bunRss += p.rssBytes || 0;
    } else if (p.role === "monitor") {
      monitorSelf = p;
      otherRss += p.rssBytes || 0;
    } else if (!claimedPids.has(p.pid)) {
      otherRss += p.rssBytes || 0;
    }
  }

  const liveMemStats = summarizeNumbers(sessions.map((s) => s.totalRssBytes));
  const liveProcStats = summarizeNumbers(sessions.map((s) => s.processCount));
  const completedPeaks = tracker ? tracker.getCompletedPeaks() : [];
  const allPeaks = [...sessions.map((s) => s.peakRssBytes), ...completedPeaks];
  const peakMemStats = summarizeNumbers(allPeaks);

  const longestSessionSec = sessions.reduce((m, s) => Math.max(m, s.uptimeSec), 0);
  const byStatus = { active: 0, tools: 0, spare: 0, long: 0, zombie: 0, orphan: 0 };
  for (const s of sessions) {
    byStatus[s.status] = (byStatus[s.status] || 0) + 1;
  }

  const topProcesses = [...byPid.values()]
    .sort((a, b) => (b.rssBytes || 0) - (a.rssBytes || 0))
    .slice(0, 40)
    .map((p) => ({
      pid: p.pid,
      ppid: p.ppid,
      comm: p.comm,
      role: p.role,
      inAgySession: claimedPids.has(p.pid),
      state: p.state,
      rssBytes: p.rssBytes || 0,
      pssBytes: p.pssBytes,
      cpuPct: round(p.cpuPct || 0, 1),
      threads: p.threads || 1,
      fdCount: p.fdCount,
      ptyCount: p.ptyCount || 0,
      uptimeSec: Math.round(p.uptimeSec || 0),
      cmdline: p.cmdline,
    }));

  return {
    totalProcesses: byPid.size,
    totalZombies,
    totalOpenFds: hasAnyFd ? totalOpenFds : null,
    memorySplit: {
      magpieBytes: magpieRss,
      bunBytes: bunRss,
      agyBytes: agyTotalRss,
      otherBytes: otherRss,
      totalRssBytes: totalContainerRss,
    },
    core: {
      magpie: magpieMain
        ? {
            pid: magpieMain.pid,
            rssBytes: magpieMain.rssBytes || 0,
            pssBytes: magpieMain.pssBytes,
            cpuPct: round(magpieMain.cpuPct || 0, 1),
            threads: magpieMain.threads || 1,
            fdCount: magpieMain.fdCount,
            uptimeSec: Math.round(magpieMain.uptimeSec || 0),
            cmdline: magpieMain.cmdline,
          }
        : null,
      bunHosts: bunHosts.map((b) => ({
        pid: b.pid,
        ppid: b.ppid,
        comm: b.comm,
        runsMonitor: b.pid === selfPid,
        rssBytes: b.rssBytes || 0,
        pssBytes: b.pssBytes,
        cpuPct: round(b.cpuPct || 0, 1),
        threads: b.threads || 1,
        fdCount: b.fdCount,
        uptimeSec: Math.round(b.uptimeSec || 0),
        childCount: (childrenMap.get(b.pid) || []).length,
      })),
      monitor: monitorSelf
        ? {
            pid: monitorSelf.pid,
            rssBytes: monitorSelf.rssBytes || 0,
            cpuPct: round(monitorSelf.cpuPct || 0, 1),
            fdCount: monitorSelf.fdCount,
            uptimeSec: Math.round(monitorSelf.uptimeSec || 0),
          }
        : null,
    },
    agy: {
      sessionCount: sessions.length,
      processCount: agyTotalProcs,
      avgProcsPerSession: sessions.length > 0 ? round(agyTotalProcs / sessions.length, 2) : 0,
      totalRssBytes: agyTotalRss,
      totalPssBytes: agyTotalPss,
      totalCpuPct: round(agyTotalCpu, 1),
      totalFds: agyTotalFds,
      totalPtyFds: agyTotalPtys,
      longestSessionSec,
      byStatus,
      poolReference: {
        tuiMaxSpares: 3,
        tuiMaxParked: 32,
        cliMaxProcsDefault: 16,
      },
      liveMemoryStats: liveMemStats,
      liveProcStats,
      historicalPeakStats: peakMemStats,
      completedObservedCount: tracker ? tracker.getCompletedCount() : 0,
      leaderboard: tracker ? tracker.buildLeaderboard(sessions, 30) : sessions.map((s) => ({
        sessionKey: s.sessionKey,
        rootPid: s.rootPid,
        agyPid: s.agyPid,
        mode: s.mode,
        status: s.status,
        alive: true,
        isLong: s.isLong,
        hasMcpTools: s.hasMcpTools,
        workspace: s.workspace || "",
        modelHint: s.modelHint || "",
        initialRssBytes: s.initialRssBytes,
        currentRssBytes: s.totalRssBytes,
        peakRssBytes: s.peakRssBytes,
        growthBytes: s.growthBytes || 0,
        growthRateBytesPerMin: 0,
        durationSec: s.uptimeSec,
        maxProcs: s.processCount,
        endedAt: null,
      })),
      sessions,
    },
    topProcesses,
  };
}

export function estimateConcurrency({
  cgroup,
  host,
  limits,
  procAnalysis,
  safeMemoryPct = 85,
  fallbackSessionBytes = 512 * 1024 * 1024,
}) {
  const safePct = clamp(safeMemoryPct, 50, 95);
  const hasCgroupMemLimit = cgroup?.memory?.limitBytes != null && cgroup.memory.limitBytes > 0;
  const effectiveLimitBytes = hasCgroupMemLimit ? cgroup.memory.limitBytes : host?.memory?.totalBytes || 0;
  const limitSource = hasCgroupMemLimit ? "cgroup" : "host";

  const currentWorkingSetBytes =
    cgroup?.memory?.workingSetBytes != null
      ? cgroup.memory.workingSetBytes
      : procAnalysis.memorySplit.totalRssBytes || host?.memory?.usedBytes || 0;

  const agyTotalBytes = procAnalysis.agy.totalRssBytes || 0;
  const nonAgyRssBytes =
    (procAnalysis.memorySplit.magpieBytes || 0) +
    (procAnalysis.memorySplit.bunBytes || 0) +
    (procAnalysis.memorySplit.otherBytes || 0);
  // Base overhead is whichever is larger: measured non-agy working set or explicit non-agy RSS.
  const baseOverheadBytes = Math.max(nonAgyRssBytes, Math.max(0, currentWorkingSetBytes - agyTotalBytes));

  const safeLimitBytes = effectiveLimitBytes * (safePct / 100);
  const remainingSafeBytes = Math.max(0, safeLimitBytes - currentWorkingSetBytes);
  const totalBudgetForAgyBytes = Math.max(0, safeLimitBytes - baseOverheadBytes);

  const liveStats = procAnalysis.agy.liveMemoryStats;
  const peakStats = procAnalysis.agy.historicalPeakStats;

  let calibration = "baseline";
  let basisAvgBytes = fallbackSessionBytes;
  let basisP90Bytes = Math.round(fallbackSessionBytes * 1.5);
  let sampleCount = 0;

  if (liveStats.count > 0) {
    calibration = "live";
    sampleCount = liveStats.count + procAnalysis.agy.completedObservedCount;
    basisAvgBytes = Math.max(64 * 1024 * 1024, liveStats.avg);
    basisP90Bytes = Math.max(
      basisAvgBytes,
      peakStats.count >= 2 ? peakStats.p90 : Math.max(liveStats.max, liveStats.avg * 1.25)
    );
  } else if (peakStats.count > 0) {
    calibration = "recent";
    sampleCount = peakStats.count;
    basisAvgBytes = Math.max(64 * 1024 * 1024, peakStats.avg);
    basisP90Bytes = Math.max(basisAvgBytes, peakStats.p90 || peakStats.max);
  }

  const memAdditionalAvg = basisAvgBytes > 0 ? Math.floor(remainingSafeBytes / basisAvgBytes) : 0;
  const memAdditionalP90 = basisP90Bytes > 0 ? Math.floor(remainingSafeBytes / basisP90Bytes) : 0;
  const memTotalAvg = basisAvgBytes > 0 ? Math.floor(totalBudgetForAgyBytes / basisAvgBytes) : 0;
  const memTotalP90 = basisP90Bytes > 0 ? Math.floor(totalBudgetForAgyBytes / basisP90Bytes) : 0;

  // Check PTY & PIDs limits as secondary guardrails (agy-tui uses 1 PTY + ~2-3 processes per session)
  const procsPerSession = Math.max(2, Math.ceil(procAnalysis.agy.avgProcsPerSession || 2));
  let ptyAdditional = null;
  if (limits?.ptyMax != null && limits?.ptyCurrent != null) {
    ptyAdditional = Math.max(0, limits.ptyMax - limits.ptyCurrent - 4);
  }
  let pidsAdditional = null;
  if (cgroup?.pids?.max != null && cgroup?.pids?.current != null) {
    pidsAdditional = Math.max(0, Math.floor((cgroup.pids.max - cgroup.pids.current - 16) / procsPerSession));
  }

  let effectiveAdditionalAvg = memAdditionalAvg;
  let effectiveAdditionalP90 = memAdditionalP90;
  let limitingFactor = "memory";

  if (ptyAdditional != null && ptyAdditional < effectiveAdditionalAvg) {
    effectiveAdditionalAvg = ptyAdditional;
    limitingFactor = "pty";
  }
  if (pidsAdditional != null && pidsAdditional < effectiveAdditionalAvg) {
    effectiveAdditionalAvg = pidsAdditional;
    limitingFactor = "pids";
  }
  if (ptyAdditional != null && ptyAdditional < effectiveAdditionalP90) effectiveAdditionalP90 = ptyAdditional;
  if (pidsAdditional != null && pidsAdditional < effectiveAdditionalP90) effectiveAdditionalP90 = pidsAdditional;

  const cpuCoresAvailable = cgroup?.cpu?.limitCores || host?.cpuCores || 1;

  return {
    calibration, // "live" | "recent" | "baseline"
    sampleCount,
    safeMemoryPct: safePct,
    limitSource,
    effectiveLimitBytes,
    safeLimitBytes,
    currentWorkingSetBytes,
    baseOverheadBytes,
    agyTotalBytes,
    remainingSafeBytes,
    totalBudgetForAgyBytes,
    basisAvgBytes,
    basisP90Bytes,
    fallbackSessionBytes,
    currentSessions: procAnalysis.agy.sessionCount,
    additionalAvg: effectiveAdditionalAvg,
    additionalP90: effectiveAdditionalP90,
    totalCapacityAvg: memTotalAvg,
    totalCapacityP90: memTotalP90,
    memAdditionalAvg,
    memAdditionalP90,
    ptyAdditional,
    pidsAdditional,
    cpuCoresAvailable,
    limitingFactor,
  };
}

export function evaluateAlerts({ cgroup, host, tcp, disks, procAnalysis, agyStorage, cpuThrottleDeltaPct = 0 }) {
  const alerts = [];
  const isContainer = cgroup?.memory?.limitBytes != null && cgroup.memory.limitBytes > 0;
  const scopeLabel = isContainer ? "容器" : "系统";
  const limitBytes = cgroup?.memory?.limitBytes || host?.memory?.totalBytes || 0;
  const wsBytes = cgroup?.memory?.workingSetBytes ?? host?.memory?.usedBytes ?? 0;
  const memPct = limitBytes > 0 ? (wsBytes / limitBytes) * 100 : 0;

  if ((cgroup?.memory?.oomKillCount || 0) > 0) {
    alerts.push({
      level: "critical",
      code: "oom_kill",
      title: `检测到已发生 ${cgroup.memory.oomKillCount} 次 OOMKill`,
      detail: "已触及内存硬上限并被内核强杀子进程，请检查长会话内存或控制并发数。",
    });
  }
  if (memPct >= 90) {
    alerts.push({
      level: "critical",
      code: "mem_critical",
      title: `${scopeLabel}内存水位危险 (${round(memPct, 1)}%)`,
      detail: "当前内存占用已超过 90%，随时可能触发 OOMKill，建议暂停新增并发。",
    });
  } else if (memPct >= 80) {
    alerts.push({
      level: "warn",
      code: "mem_warn",
      title: `${scopeLabel}内存水位偏高 (${round(memPct, 1)}%)`,
      detail: "已超过 80% 预警线，请关注 agy 会话群内存增长趋势。",
    });
  }

  const orphanCount = procAnalysis.agy.sessions.filter((s) => s.mode === "agy-orphan").length;
  if (orphanCount > 0) {
    alerts.push({
      level: "warn",
      code: "agy_orphan",
      title: `发现 ${orphanCount} 个孤儿 agy 进程`,
      detail: "父进程 tui-helper 已退出但 agy 仍挂在 PID 1 下占内存，存在会话进程泄漏风险。",
    });
  }

  if (procAnalysis.totalZombies > 0) {
    alerts.push({
      level: "warn",
      code: "zombie",
      title: `存在 ${procAnalysis.totalZombies} 个僵尸进程 (Z 状态)`,
      detail: "子进程退出后未被及时回收，若持续增长会占用 PID 槽位。",
    });
  }

  const closeWait = tcp?.states?.CLOSE_WAIT || 0;
  if (closeWait >= 200) {
    alerts.push({
      level: "critical",
      code: "close_wait_high",
      title: `TCP CLOSE_WAIT 严重堆积 (${closeWait})`,
      detail: "存在大量对端已关闭但本端未释放的 Socket，可能导致连接/FD 耗尽。",
    });
  } else if (closeWait >= 50) {
    alerts.push({
      level: "warn",
      code: "close_wait_warn",
      title: `TCP CLOSE_WAIT 偏多 (${closeWait})`,
      detail: "建议持续观察是否自动回落，排查上游长连接关闭情况。",
    });
  }

  for (const d of disks || []) {
    if (d.usedPct >= 93) {
      alerts.push({
        level: "critical",
        code: `disk_${d.path}`,
        title: `磁盘 ${d.label} (${d.path}) 空间即将耗尽 (${round(d.usedPct, 1)}%)`,
        detail: "磁盘写满会导致 agy 会话记录、日志及插件异常，请及时清理或扩容。",
      });
    } else if (d.usedPct >= 85) {
      alerts.push({
        level: "warn",
        code: `disk_${d.path}`,
        title: `磁盘 ${d.label} (${d.path}) 使用率偏高 (${round(d.usedPct, 1)}%)`,
        detail: "建议检查会话缓存或历史日志体积。",
      });
    }
  }

  if ((agyStorage?.tmpAgyDirCount || 0) >= 40) {
    alerts.push({
      level: "warn",
      code: "tmp_agy_leak",
      title: `/tmp 下残留 ${agyStorage.tmpAgyDirCount} 个 agy-tui 临时工作目录`,
      detail: "正常会话结束会清理临时目录，大量残留说明历史会话可能异常中断。",
    });
  }

  if (cpuThrottleDeltaPct >= 25) {
    alerts.push({
      level: "warn",
      code: "cpu_throttle",
      title: `CPU 正在被限流 (${round(cpuThrottleDeltaPct, 1)}% 周期受限)`,
      detail: "CPU 配额偏紧会导致 agy 启动与并发响应变慢。",
    });
  }

  const health = alerts.some((a) => a.level === "critical")
    ? "critical"
    : alerts.some((a) => a.level === "warn")
      ? "warn"
      : "healthy";

  return { health, alerts };
}
