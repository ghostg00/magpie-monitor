#!/usr/bin/env node
// Magpie Pod Monitor — zero-dependency read-only Pod/node + agy-tui session telemetry server.
// Runs on 127.0.0.1 only; proxied securely by `magpie web` via /_magpie/plugin/<tok>/_magpie/service/.

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { SessionTracker, analyzeProcesses, estimateConcurrency, evaluateAlerts } from "./lib/agy_analyzer.mjs";
import { buildAgentDiagnosis, buildAgentTelemetry } from "./lib/agent_report.mjs";
import { readCgroup } from "./lib/cgroup.mjs";
import { collectDarwinSnapshot } from "./lib/darwin_fallback.mjs";
import { clamp, parsePositiveInt, round } from "./lib/format.mjs";
import { GatewayTelemetryClient, extractPortFromUrl, resolveConfigDir } from "./lib/gateway_client.mjs";
import {
  readDiskMounts,
  readLoadAvg,
  readMemInfo,
  readNetDev,
  readProcStat,
  readSystemLimits,
  readTcpConnections,
  readUptime,
  scanProcesses,
} from "./lib/linux_proc.mjs";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const STATIC_DIR = path.join(ROOT, "static");
const PKG = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
const VERSION = PKG.version || "0.1.0";
const BUILD_ID = createHash("sha1")
  .update(VERSION + "|" + ROOT)
  .digest("hex")
  .slice(0, 10);

const DEFAULT_PORT = 3458;
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
};

export class TelemetryCollector {
  constructor(opts = {}) {
    this.procRoot = opts.procRoot || "/proc";
    this.cgroupRoot = opts.cgroupRoot || "/sys/fs/cgroup";
    this.platform = opts.platform || process.platform;
    this.env = opts.env || process.env;
    this.safeMemoryPct = clamp(opts.safeMemoryPct ?? 85, 50, 95);
    this.fallbackSessionBytes = parsePositiveInt(opts.fallbackSessionMb ?? 512, 512, 64, 16384) * 1024 * 1024;
    this.historyLimit = parsePositiveInt(opts.historyPoints ?? 180, 180, 30, 720);
    this.gatewayPort = opts.gatewayPort || 3425;
    this.webPort = opts.webPort || 3430;
    this.gatewayClient = opts.gatewayClient || new GatewayTelemetryClient({ env: this.env });
    this.tracker = new SessionTracker();

    // Previous deltas for rate calculations
    this.prevAtMs = 0;
    this.prevHostCpu = null;
    this.prevCgroupCpuUsec = null;
    this.prevCgroupThrottle = null;
    this.prevNet = null;
    this.prevProcTicks = new Map(); // pid:startTicks -> cpuTicks
    this.procDetailCache = new Map(); // pid:startTicks -> { at, pssBytes, fdCount, ... }

    // Bounded in-memory ring buffer (< 1MB total)
    this.history = [];
    this.lastSnapshot = null;
    this.lastFullAtMs = 0;
    this._inFlightSample = null;
  }

  diskTargets() {
    const targets = [];
    const cfgDir = resolveConfigDir(this.env);
    const configMount = fs.existsSync("/config") ? "/config" : cfgDir;
    targets.push({ label: fs.existsSync("/config") ? "配置盘 (/config)" : "配置目录", path: configMount });
    const tmpDir = os.tmpdir();
    if (tmpDir !== configMount) targets.push({ label: "临时盘 (/tmp)", path: tmpDir });
    if (configMount !== "/" && tmpDir !== "/") targets.push({ label: "根文件系统 (/)", path: "/" });
    return targets;
  }

  collectLinux(nowMs, { detailed = true } = {}) {
    const stat = readProcStat(this.procRoot);
    const mem = readMemInfo(this.procRoot) || {
      totalBytes: os.totalmem(),
      freeBytes: os.freemem(),
      availableBytes: os.freemem(),
      usedBytes: Math.max(0, os.totalmem() - os.freemem()),
      buffersBytes: 0,
      cachedBytes: 0,
      swapTotalBytes: 0,
      swapFreeBytes: 0,
      swapUsedBytes: 0,
      dirtyBytes: 0,
    };
    const load = readLoadAvg(this.procRoot);
    const uptimeSec = readUptime(this.procRoot);
    const cgroup = readCgroup({
      cgroupRoot: this.cgroupRoot,
      procRoot: this.procRoot,
      hostTotalBytes: mem.totalBytes,
    });
    const limits = readSystemLimits(this.procRoot);
    const net = readNetDev(this.procRoot);
    const tcp = readTcpConnections(this.procRoot, {
      gatewayPort: this.gatewayPort,
      webPort: this.webPort,
    });
    const disks = readDiskMounts(this.diskTargets());
    const processes = scanProcesses(this.procRoot, {
      clkTck: 100,
      pageSize: 4096,
      nowSec: nowMs / 1000,
      nowMs,
      bootTimeSec: stat?.btime || 0,
      detailed,
      maxDetailPids: 72,
      detailCache: this.procDetailCache,
      detailCacheTtlMs: 2500,
    });

    const elapsedSec = this.prevAtMs > 0 ? Math.max(0.2, (nowMs - this.prevAtMs) / 1000) : 0;

    // Host CPU%
    let hostCpuPct = 0;
    if (stat?.total && this.prevHostCpu) {
      const dAll = stat.total.all - this.prevHostCpu.all;
      const dBusy = stat.total.busy - this.prevHostCpu.busy;
      if (dAll > 0) hostCpuPct = clamp((dBusy / dAll) * 100, 0, 100);
    }

    // Pod Cgroup CPU% & throttling delta
    const hostCores = stat?.coreCount || os.cpus().length || 1;
    const effectiveCores = cgroup.cpu.limitCores || hostCores;
    let podCpuCoresUsed = 0;
    let podCpuPct = hostCpuPct;
    let cpuThrottleDeltaPct = 0;
    if (cgroup.cpu.usageUsec != null && this.prevCgroupCpuUsec != null && elapsedSec > 0) {
      const dUsec = Math.max(0, cgroup.cpu.usageUsec - this.prevCgroupCpuUsec);
      podCpuCoresUsed = dUsec / (elapsedSec * 1_000_000);
      podCpuPct = clamp((podCpuCoresUsed / effectiveCores) * 100, 0, 100);
    } else if (hostCpuPct > 0) {
      podCpuCoresUsed = (hostCpuPct / 100) * hostCores;
    }

    if (this.prevCgroupThrottle && cgroup.cpu.nrPeriods >= this.prevCgroupThrottle.nrPeriods) {
      const dPeriods = cgroup.cpu.nrPeriods - this.prevCgroupThrottle.nrPeriods;
      const dThrottled = cgroup.cpu.nrThrottled - this.prevCgroupThrottle.nrThrottled;
      if (dPeriods > 0) cpuThrottleDeltaPct = clamp((dThrottled / dPeriods) * 100, 0, 100);
    }

    // Per-process CPU% (100% = 1 full core, same convention as top/ps)
    const nextProcTicks = new Map();
    for (const p of processes) {
      const key = `${p.pid}:${p.startTicks}`;
      nextProcTicks.set(key, p.cpuTicks);
      if (elapsedSec > 0 && this.prevProcTicks.has(key)) {
        const dTicks = Math.max(0, p.cpuTicks - this.prevProcTicks.get(key));
        p.cpuPct = clamp((dTicks / 100 / elapsedSec) * 100, 0, hostCores * 100);
      } else {
        p.cpuPct = 0;
      }
    }

    // Network rate (bytes/sec)
    let rxBytesPerSec = 0;
    let txBytesPerSec = 0;
    if (net.external && this.prevNet && elapsedSec > 0) {
      rxBytesPerSec = Math.max(0, (net.external.rxBytes - this.prevNet.rxBytes) / elapsedSec);
      txBytesPerSec = Math.max(0, (net.external.txBytes - this.prevNet.txBytes) / elapsedSec);
    }

    // Advance delta baselines
    this.prevAtMs = nowMs;
    if (stat?.total) this.prevHostCpu = stat.total;
    if (cgroup.cpu.usageUsec != null) this.prevCgroupCpuUsec = cgroup.cpu.usageUsec;
    this.prevCgroupThrottle = { nrPeriods: cgroup.cpu.nrPeriods, nrThrottled: cgroup.cpu.nrThrottled };
    if (net.external) this.prevNet = { rxBytes: net.external.rxBytes, txBytes: net.external.txBytes };
    this.prevProcTicks = nextProcTicks;

    return {
      platform: "linux",
      hostname: os.hostname(),
      kernel: os.release(),
      arch: os.arch(),
      uptimeSec,
      host: {
        cpuCores: hostCores,
        cpuPct: round(hostCpuPct, 1),
        load,
        memory: mem,
      },
      cgroup,
      podCpuPct: round(podCpuPct, 1),
      podCpuCoresUsed: round(podCpuCoresUsed, 2),
      cpuThrottleDeltaPct: round(cpuThrottleDeltaPct, 1),
      limits,
      network: {
        rxBytesPerSec: Math.round(rxBytesPerSec),
        txBytesPerSec: Math.round(txBytesPerSec),
        totalRxBytes: net.external?.rxBytes || 0,
        totalTxBytes: net.external?.txBytes || 0,
        rxErrors: net.external?.rxErrors || 0,
        txErrors: net.external?.txErrors || 0,
        rxDrops: net.external?.rxDrops || 0,
        txDrops: net.external?.txDrops || 0,
        interfaces: net.interfaces,
      },
      tcp,
      disks,
      processes,
    };
  }

  async sample({ detailed = true, recordHistory = true, includeGateway = true } = {}) {
    if (this._inFlightSample) return this._inFlightSample;
    const run = this._runSample({ detailed, recordHistory, includeGateway }).finally(() => {
      if (this._inFlightSample === run) this._inFlightSample = null;
    });
    this._inFlightSample = run;
    return run;
  }

  async _runSample({ detailed = true, recordHistory = true, includeGateway = true } = {}) {
    const nowMs = Date.now();
    const t0 = performance.now();

    const sys =
      this.platform === "linux"
        ? this.collectLinux(nowMs, { detailed })
        : collectDarwinSnapshot({ diskTargets: this.diskTargets(), detailed });

    const procAnalysis = analyzeProcesses(sys.processes, {
      selfPid: process.pid,
      tracker: this.tracker,
      nowMs,
    });

    const agyStorage = this.gatewayClient.readAgyStorage({ nowMs });
    const gateway = includeGateway
      ? await this.gatewayClient.readRuntime({ nowMs, includeUsage: detailed })
      : this.lastSnapshot?.gateway || { reachable: false, requests: 0, waiting: 0, toolsParked: 0, active: [], lanes: [], keyLanes: [], today: null, quotas: [] };

    const capacity = estimateConcurrency({
      cgroup: sys.cgroup,
      host: sys.host,
      limits: sys.limits,
      procAnalysis,
      safeMemoryPct: this.safeMemoryPct,
      fallbackSessionBytes: this.fallbackSessionBytes,
    });

    const { health, alerts } = evaluateAlerts({
      cgroup: sys.cgroup,
      host: sys.host,
      tcp: sys.tcp,
      disks: sys.disks,
      procAnalysis,
      agyStorage,
      cpuThrottleDeltaPct: sys.cpuThrottleDeltaPct || 0,
    });

    const sampleMs = round(performance.now() - t0, 1);

    const snapshot = {
      ts: nowMs,
      version: VERSION,
      build: BUILD_ID,
      sampleMs,
      health,
      alerts,
      meta: {
        platform: sys.platform,
        hostname: sys.hostname,
        kernel: sys.kernel,
        arch: sys.arch,
        uptimeSec: Math.round(sys.uptimeSec || 0),
        cgroupVersion: sys.cgroup.version,
        isLinuxContainer: sys.platform === "linux" && sys.cgroup.version !== "none",
      },
      host: sys.host,
      pod: {
        cpuPct: sys.podCpuPct,
        cpuCoresUsed: sys.podCpuCoresUsed,
        cpuLimitCores: sys.cgroup.cpu.limitCores,
        cpuThrottleDeltaPct: sys.cpuThrottleDeltaPct || 0,
        cpuNrThrottled: sys.cgroup.cpu.nrThrottled || 0,
        cpuNrPeriods: sys.cgroup.cpu.nrPeriods || 0,
        memory: sys.cgroup.memory,
        pids: sys.cgroup.pids,
      },
      limits: sys.limits,
      network: sys.network,
      tcp: sys.tcp,
      disks: sys.disks,
      agyStorage,
      processes: procAnalysis,
      capacity,
      gateway,
    };

    if (recordHistory) {
      const point = {
        ts: nowMs,
        podMemWs: capacity.currentWorkingSetBytes,
        podMemLimit: capacity.effectiveLimitBytes,
        agyMem: procAnalysis.agy.totalRssBytes,
        baseMem: capacity.baseOverheadBytes,
        podCpuPct: sys.podCpuPct,
        hostCpuPct: sys.host.cpuPct,
        load1: sys.host.load.load1,
        agySessions: procAnalysis.agy.sessionCount,
        agyProcs: procAnalysis.agy.processCount,
        gwActive: gateway.requests || 0,
        gwTools: gateway.toolsParked || 0,
        rxBps: sys.network.rxBytesPerSec,
        txBps: sys.network.txBytesPerSec,
        tcpEst: sys.tcp.states.ESTABLISHED || 0,
        tcpTw: sys.tcp.states.TIME_WAIT || 0,
        tcpCw: sys.tcp.states.CLOSE_WAIT || 0,
      };
      this.history.push(point);
      if (this.history.length > this.historyLimit) {
        this.history.shift();
      }
    }

    this.lastSnapshot = snapshot;
    if (detailed) this.lastFullAtMs = nowMs;
    return snapshot;
  }
}

export function createMonitorApp(opts = {}) {
  const pageKey = opts.pageKey !== undefined ? String(opts.pageKey) : process.env.PAGE_KEY || randomBytes(24).toString("hex");
  const collector = opts.collector || new TelemetryCollector(opts);
  const minStreamIntervalMs = clamp(opts.minStreamIntervalMs ?? 1000, 50, 5000);
  const maxStreamClients = clamp(opts.maxStreamClients ?? 16, 1, 64);
  const allowedHosts = (process.env.ALLOWED_HOSTS || "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

  let boundPort = 0;

  // Shared real-time SSE hub: single sampler regardless of how many browser tabs watch,
  // and immediately stops high-frequency sampling when the last viewer disconnects.
  const streamClients = new Set();
  let hubTimer = null;
  let hubIntervalMs = 0;
  let hubSampling = false;

  const removeStreamClient = (client) => {
    if (client.closed) return;
    client.closed = true;
    streamClients.delete(client);
    rescheduleStreamHub();
  };

  const broadcastTick = async () => {
    if (streamClients.size === 0 || hubSampling) return;
    hubSampling = true;
    try {
      const now = Date.now();
      const due = [];
      for (const c of streamClients) {
        if (c.closed || c.res.writableEnded || c.res.destroyed) {
          removeStreamClient(c);
          continue;
        }
        const jitter = Math.min(150, c.intervalMs * 0.25);
        if (now - c.lastSentAt >= c.intervalMs - jitter) {
          due.push(c);
        } else if (now - c.lastWriteAt >= 15_000) {
          try {
            c.res.write(": ping\n\n");
            c.lastWriteAt = now;
          } catch {
            removeStreamClient(c);
          }
        }
      }
      if (due.length === 0) return;

      const snap = await collector.sample({ detailed: true, recordHistory: true, includeGateway: true });
      const point = collector.history[collector.history.length - 1] || null;
      const frame = `event: tick\ndata: ${JSON.stringify({ snapshot: snap, point })}\n\n`;
      const sentAt = Date.now();

      for (const c of due) {
        if (c.closed || c.res.writableEnded || c.res.destroyed) {
          removeStreamClient(c);
          continue;
        }
        // Backpressure protection: skip slow consumers instead of buffering unbounded RAM
        if (c.res.writableNeedDrain) continue;
        try {
          c.res.write(frame);
          c.lastSentAt = sentAt;
          c.lastWriteAt = sentAt;
        } catch {
          removeStreamClient(c);
        }
      }
    } catch {
      // Transient collector failure; next scheduled tick will recover
    } finally {
      hubSampling = false;
    }
  };

  const rescheduleStreamHub = () => {
    if (streamClients.size === 0) {
      if (hubTimer) clearInterval(hubTimer);
      hubTimer = null;
      hubIntervalMs = 0;
      return;
    }
    let minMs = 30_000;
    for (const c of streamClients) {
      if (c.intervalMs < minMs) minMs = c.intervalMs;
    }
    minMs = clamp(minMs, minStreamIntervalMs, 30_000);
    if (hubTimer && hubIntervalMs === minMs) return;
    if (hubTimer) clearInterval(hubTimer);
    hubIntervalMs = minMs;
    hubTimer = setInterval(() => {
      broadcastTick().catch(() => {});
    }, minMs);
    hubTimer.unref?.();
  };

  const closeStreams = () => {
    if (hubTimer) clearInterval(hubTimer);
    hubTimer = null;
    hubIntervalMs = 0;
    for (const c of [...streamClients]) {
      c.closed = true;
      streamClients.delete(c);
      try {
        if (!c.res.writableEnded && !c.res.destroyed) c.res.end();
      } catch {
        // Ignore already-closed stream
      }
    }
  };

  const sameKey = (given) => {
    if (!pageKey) return true;
    if (typeof given !== "string" || Buffer.byteLength(given) !== Buffer.byteLength(pageKey)) return false;
    return timingSafeEqual(Buffer.from(given), Buffer.from(pageKey));
  };

  // Authorize read-only API requests using EITHER:
  // 1. The page's per-run x-mon-key (used by the embedded UI iframe), OR
  // 2. A valid, enabled, non-restricted Magpie Gateway Key (Authorization: Bearer / x-api-key)
  //    verified live against Magpie's main process (/v1/magpie/limit) — following main-process permissions.
  const authorizeApi = async (req) => {
    const monKey = String(req.headers["x-mon-key"] || "");
    if (monKey && sameKey(monKey)) return { ok: true, via: "page-key" };
    if (!pageKey) return { ok: true, via: "open" };

    let bearer = "";
    const authHdr = String(req.headers.authorization || "");
    if (/^bearer\s+/i.test(authHdr)) {
      bearer = authHdr.replace(/^bearer\s+/i, "").trim();
    } else if (req.headers["x-api-key"]) {
      bearer = String(req.headers["x-api-key"]).trim();
    }
    if (bearer && typeof collector.gatewayClient?.verifyGatewayKey === "function") {
      const check = await collector.gatewayClient.verifyGatewayKey(bearer);
      if (check?.ok) return { ok: true, via: "magpie-gateway-key", keyName: check.keyName };
      return { ok: false, error: check?.reason || "unauthorized gateway key" };
    }
    return { ok: false, error: "unauthorized: send x-mon-key or Authorization: Bearer <magpie-gateway-key>" };
  };

  const hostAllowed = (req) => {
    const raw = String(req.headers.host || "").toLowerCase();
    const hostName = (raw.match(/^(\[[^\]]+\]|[^:]+)/) || [])[1] || "";
    if (hostName === "127.0.0.1" || hostName === "localhost" || hostName === "[::1]") return true;
    return allowedHosts.includes(hostName);
  };

  const originAllowed = (req) => {
    const o = req.headers.origin;
    if (!o || o === "null") return true;
    if (!boundPort) return false;
    return (
      o === `http://127.0.0.1:${boundPort}` ||
      o === `http://localhost:${boundPort}` ||
      o === `http://[::1]:${boundPort}`
    );
  };

  const setCors = (req, res) => {
    const o = req.headers.origin;
    if (o === undefined || o === "null") {
      res.setHeader("Access-Control-Allow-Origin", "null");
      res.setHeader("Vary", "Origin");
      return true;
    }
    if (originAllowed(req)) {
      res.setHeader("Access-Control-Allow-Origin", o);
      res.setHeader("Vary", "Origin");
      return true;
    }
    return false;
  };

  const sendJson = (res, code, obj) => {
    res.writeHead(code, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    });
    res.end(JSON.stringify(obj));
  };

  const handler = async (req, res) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");

    let url;
    try {
      url = new URL(req.url || "/", "http://127.0.0.1");
    } catch {
      res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
      return res.end("bad request");
    }

    if (!hostAllowed(req)) {
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
      return res.end("invalid host");
    }

    const pathname = url.pathname;

    if (pathname.startsWith("/api/")) {
      if (pathname === "/api/ping") {
        return sendJson(res, 200, { service: "magpie-monitor", ok: true, version: VERSION, build: BUILD_ID });
      }
      if (req.method === "OPTIONS") {
        if (!setCors(req, res)) {
          res.writeHead(403);
          return res.end();
        }
        res.writeHead(204, {
          "Access-Control-Allow-Methods": "GET, OPTIONS",
          "Access-Control-Allow-Headers": "x-mon-key, authorization, x-api-key, content-type, accept, cache-control",
          "Access-Control-Max-Age": "86400",
        });
        return res.end();
      }
      if (req.method !== "GET") {
        return sendJson(res, 405, { error: "read-only monitor: only GET is allowed" });
      }
      if (!setCors(req, res)) {
        res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
        return res.end("cross-origin reads not allowed");
      }
      if (pathname === "/api/health") {
        return sendJson(res, 200, { ok: true, version: VERSION, platform: collector.platform });
      }
      const auth = await authorizeApi(req);
      if (!auth.ok) {
        return sendJson(res, 401, { error: auth.error });
      }
      try {
        if (pathname === "/api/agent/telemetry") {
          const scope = String(url.searchParams.get("scope") || "summary").toLowerCase();
          const includeHistory = url.searchParams.get("history") === "1" || url.searchParams.get("history") === "true";
          const force = url.searchParams.get("force") === "1";
          const nowMs = Date.now();
          const snap =
            !force && collector.lastSnapshot && nowMs - collector.lastFullAtMs < 800
              ? collector.lastSnapshot
              : await collector.sample({ detailed: true, recordHistory: true, includeGateway: true });
          return sendJson(res, 200, buildAgentTelemetry(snap, collector.history, { scope, includeHistory }));
        }
        if (pathname === "/api/agent/diagnose") {
          const safePct = Number(url.searchParams.get("safePct"));
          const force = url.searchParams.get("force") === "1";
          const nowMs = Date.now();
          const snap =
            !force && collector.lastSnapshot && nowMs - collector.lastFullAtMs < 800
              ? collector.lastSnapshot
              : await collector.sample({ detailed: true, recordHistory: true, includeGateway: true });
          return sendJson(res, 200, buildAgentDiagnosis(snap, { safeMemoryPct: Number.isFinite(safePct) ? safePct : undefined }));
        }
        if (pathname === "/api/stream") {
          if (streamClients.size >= maxStreamClients) {
            return sendJson(res, 429, { error: "too many concurrent monitor streams" });
          }
          const reqInterval = Number(url.searchParams.get("interval"));
          const intervalMs = clamp(Number.isFinite(reqInterval) && reqInterval > 0 ? reqInterval : 2000, minStreamIntervalMs, 30_000);
          res.writeHead(200, {
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-cache, no-store, no-transform",
            Connection: "keep-alive",
            "X-Accel-Buffering": "no",
          });
          res.flushHeaders?.();
          res.write(": connected\n\n");

          const client = {
            res,
            intervalMs,
            lastSentAt: 0,
            lastWriteAt: Date.now(),
            closed: false,
          };
          streamClients.add(client);
          const cleanup = () => removeStreamClient(client);
          req.on("close", cleanup);
          res.on("close", cleanup);
          res.on("error", cleanup);

          const nowMs = Date.now();
          const snap =
            collector.lastSnapshot && nowMs - collector.lastFullAtMs < 800
              ? collector.lastSnapshot
              : await collector.sample({ detailed: true, recordHistory: true, includeGateway: true });
          if (client.closed || res.writableEnded || res.destroyed) {
            cleanup();
            return;
          }
          const initFrame = `event: init\ndata: ${JSON.stringify({ snapshot: snap, history: collector.history, intervalMs })}\n\n`;
          res.write(initFrame);
          const sentAt = Date.now();
          client.lastSentAt = sentAt;
          client.lastWriteAt = sentAt;
          rescheduleStreamHub();
          return;
        }
        if (pathname === "/api/snapshot") {
          const force = url.searchParams.get("force") === "1";
          const nowMs = Date.now();
          // Debounce rapid burst requests within 800ms unless forced
          const snap =
            !force && collector.lastSnapshot && nowMs - collector.lastFullAtMs < 800
              ? collector.lastSnapshot
              : await collector.sample({ detailed: true, recordHistory: true, includeGateway: true });
          return sendJson(res, 200, { snapshot: snap, history: collector.history });
        }
        if (pathname === "/api/history") {
          return sendJson(res, 200, { history: collector.history });
        }
        return sendJson(res, 404, { error: "not found" });
      } catch (err) {
        return sendJson(res, 500, { error: String(err?.message || err) });
      }
    }

    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8" });
      return res.end("method not allowed");
    }

    const reqFile = pathname === "/" ? "/index.html" : pathname;
    const resolved = path.resolve(STATIC_DIR, "." + reqFile);
    const rel = path.relative(STATIC_DIR, resolved);
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      return res.end("not found");
    }

    let isFile = false;
    try {
      isFile = fs.statSync(resolved).isFile();
    } catch {
      isFile = false;
    }
    if (!isFile) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      return res.end("not found");
    }

    if (reqFile === "/index.html") {
      if (!originAllowed(req)) {
        res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
        return res.end("cross-origin page read not allowed");
      }
      const hostName = (String(req.headers.host || "").toLowerCase().match(/^(\[[^\]]+\]|[^:]+)/) || [])[1] || "";
      if (!["127.0.0.1", "localhost", "[::1]"].includes(hostName)) {
        res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
        return res.end("the monitor page answers loopback hosts only");
      }

      let html = await readFile(resolved, "utf8");
      const nowMs = Date.now();
      const snap =
        collector.lastSnapshot && nowMs - collector.lastFullAtMs < 2500
          ? collector.lastSnapshot
          : await collector.sample({ detailed: true, recordHistory: true, includeGateway: true });
      const initPayload = JSON.stringify({ snapshot: snap, history: collector.history }).replace(/</g, "\\u003c");
      const keyScript = pageKey ? `<script>window.__KEY__=${JSON.stringify(pageKey).replace(/</g, "\\u003c")};</script>` : "";
      const initScript = `<script>window.__INIT__=${initPayload};window.__BUILD__=${JSON.stringify(`${VERSION}/${BUILD_ID}`)};</script>`;
      html = html.replace("<head>", () => "<head>" + keyScript + initScript);

      const loop = boundPort ? `http://127.0.0.1:${boundPort} http://localhost:${boundPort}` : "";
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        // Compatible with both magpie web reverse proxy (serviceSelf rewrites 'self') and desktop Wails WebKit (wails:).
        "Content-Security-Policy": `default-src 'self' data:; script-src 'self' 'unsafe-inline' ${loop}; style-src 'self' 'unsafe-inline' ${loop}; img-src 'self' data: ${loop}; font-src 'self' data: ${loop}; connect-src 'self' ${loop}; object-src 'none'; base-uri 'none'; frame-ancestors * wails:`,
      });
      return res.end(html);
    }

    const ext = path.extname(resolved).toLowerCase();
    const headers = {
      "Content-Type": MIME[ext] || "application/octet-stream",
      "Cache-Control": "no-store",
    };
    if (ext === ".svg") headers["Content-Security-Policy"] = "sandbox";
    res.writeHead(200, headers);
    return res.end(await readFile(resolved));
  };

  const server = createServer((req, res) => {
    Promise.resolve(handler(req, res)).catch((err) => {
      if (!res.headersSent) {
        res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("internal error: " + String(err?.message || err));
      } else {
        res.end();
      }
    });
  });

  const origClose = server.close.bind(server);
  server.close = (cb) => {
    closeStreams();
    server.closeIdleConnections?.();
    return origClose(cb);
  };

  const setBoundPort = (p) => {
    boundPort = p;
  };

  const hasActiveStreams = () => streamClients.size > 0;

  return { server, collector, setBoundPort, pageKey, closeStreams, hasActiveStreams };
}

let runningPromise = null;
let sharedCollector = null;

export function getSharedCollector() {
  return sharedCollector;
}

async function reuseExistingServer(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/ping`, { signal: AbortSignal.timeout(1200) });
    if (!res.ok) return false;
    const j = await res.json();
    return j && j.service === "magpie-monitor" && j.ok === true;
  } catch {
    return false;
  }
}

async function tryListenOnce(server, port) {
  return await new Promise((resolve, reject) => {
    const onErr = (err) => {
      server.removeListener("listening", onListen);
      reject(err);
    };
    const onListen = () => {
      server.removeListener("error", onErr);
      const addr = server.address();
      const p = typeof addr === "object" && addr ? addr.port : port;
      resolve(p);
    };
    server.once("error", onErr);
    server.once("listening", onListen);
    server.listen(port, "127.0.0.1");
  });
}

/**
 * Bind 127.0.0.1:<port> with automatic takeover when an older Magpie plugin-host
 * is draining during memory recycling (`EADDRINUSE` + healthy existing `/api/ping`).
 * Once the older host exits and releases the port, the new host binds it within
 * `retryIntervalMs` so the monitor page never gets stuck on 502.
 */
export async function bindWithTakeover({
  createApp,
  port,
  reuseCheck = reuseExistingServer,
  onBound,
  retryIntervalMs = 2000,
}) {
  let activeApp = null;
  let takeoverTimer = null;
  let stopped = false;

  const stop = async () => {
    stopped = true;
    if (takeoverTimer) {
      clearInterval(takeoverTimer);
      takeoverTimer = null;
    }
    if (activeApp?.server?.listening) {
      activeApp.closeStreams?.();
      await new Promise((resolve) => activeApp.server.close(resolve));
    }
  };

  const attemptBind = async () => {
    const app = createApp();
    try {
      const boundPort = await tryListenOnce(app.server, port);
      app.setBoundPort?.(boundPort);
      activeApp = app;
      onBound?.(boundPort, app);
      return { ok: true, port: boundPort, app };
    } catch (err) {
      try {
        app.closeStreams?.();
        app.server?.close?.();
      } catch {}
      return { ok: false, err };
    }
  };

  const first = await attemptBind();
  if (first.ok) {
    return { port: first.port, takingOver: false, stop };
  }

  if (first.err && first.err.code === "EADDRINUSE" && port > 0 && (await reuseCheck(port))) {
    let busy = false;
    takeoverTimer = setInterval(async () => {
      if (stopped || busy || activeApp?.server?.listening) return;
      busy = true;
      try {
        if (await reuseCheck(port)) return;
        const res = await attemptBind();
        if (res.ok && takeoverTimer) {
          clearInterval(takeoverTimer);
          takeoverTimer = null;
        }
      } catch {
        // Keep watching until the draining host releases the port.
      } finally {
        busy = false;
      }
    }, retryIntervalMs);
    takeoverTimer.unref?.();
    return { port, takingOver: true, stop };
  }

  throw first.err;
}

export async function startServer(options = {}) {
  if (runningPromise) return runningPromise;

  const rawPort = options.port ?? process.env.PORT;
  const port = rawPort === undefined || rawPort === null || rawPort === "" ? DEFAULT_PORT : parsePositiveInt(rawPort, DEFAULT_PORT, 0, 65535);
  const sampleIntervalSec = parsePositiveInt(
    options.sampleIntervalSec ?? process.env.MONITOR_SAMPLE_SEC,
    10,
    3,
    120
  );

  runningPromise = (async () => {
    const gatewayClient = new GatewayTelemetryClient();
    const gwUrl = await gatewayClient.resolveActiveGateway(options.gateway);
    const collector = new TelemetryCollector({
      sampleIntervalSec,
      historyPoints: options.historyPoints ?? process.env.MONITOR_HISTORY_POINTS,
      safeMemoryPct: options.safeMemoryPct ?? process.env.MONITOR_SAFE_MEM_PCT,
      fallbackSessionMb: options.fallbackSessionMb ?? process.env.MONITOR_FALLBACK_SESSION_MB,
      gatewayPort: extractPortFromUrl(gwUrl, 3425),
      gatewayClient,
    });
    sharedCollector = collector;

    // Warm up two quick samples 250ms apart so the very first render has real delta CPU/Net rates.
    await collector.sample({ detailed: true, recordHistory: false, includeGateway: false });
    await new Promise((r) => setTimeout(r, 250));
    await collector.sample({ detailed: true, recordHistory: true, includeGateway: true });

    let samplerTimer = null;
    const startBackgroundSampler = (hasActiveStreams) => {
      if (samplerTimer) return;
      samplerTimer = setInterval(() => {
        if (hasActiveStreams()) return;
        const nowMs = Date.now();
        if (nowMs - collector.lastFullAtMs < sampleIntervalSec * 700) return;
        collector.sample({ detailed: false, recordHistory: true, includeGateway: true }).catch(() => {});
      }, sampleIntervalSec * 1000);
      samplerTimer.unref?.();
    };

    const { port: actualPort } = await bindWithTakeover({
      createApp: () => createMonitorApp({ collector }),
      port,
      onBound: (_boundPort, app) => {
        startBackgroundSampler(app.hasActiveStreams);
      },
    });

    return actualPort;
  })().catch((err) => {
    runningPromise = null;
    throw err;
  });

  return runningPromise;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  startServer()
    .then((port) => {
      console.log(`[magpie-monitor] listening on http://127.0.0.1:${port}/`);
    })
    .catch((err) => {
      console.error(`[magpie-monitor] fatal: ${err?.message || err}`);
      process.exit(1);
    });
}
