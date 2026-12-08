// Lightweight loopback client for Magpie's read-only runtime endpoints
// + bounded, TTL-cached disk telemetry for agy-tui temp/state directories.

import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const MAX_DIR_WALK_FILES = 1500;

export function resolveConfigDir(env = process.env) {
  if (env.XDG_CONFIG_HOME && path.isAbsolute(env.XDG_CONFIG_HOME)) {
    return path.join(env.XDG_CONFIG_HOME, "magpie");
  }
  return path.join(os.homedir(), ".config", "magpie");
}

export function resolveStateDir(env = process.env) {
  if (env.XDG_STATE_HOME && path.isAbsolute(env.XDG_STATE_HOME)) {
    return env.XDG_STATE_HOME;
  }
  return path.join(os.homedir(), ".local", "state");
}

export function gatewayCandidates(optionsGateway, env = process.env) {
  const out = [];
  const push = (v) => {
    const s = String(v || "").trim().replace(/\/+$/, "");
    if (s && /^https?:\/\//i.test(s) && !out.includes(s)) out.push(s);
  };
  push(optionsGateway);
  push(env.GATEWAY);
  push(env.MAGPIE_GATEWAY);
  const addr = env.MAGPIE_ADDR;
  if (addr) {
    const norm = String(addr).trim().replace(/^(0\.0\.0\.0|\[::\])(:|$)/, "127.0.0.1$2");
    if (/^(\[[0-9a-f:.]+\]|[\w.-]+):\d+$/i.test(norm)) push("http://" + norm);
  }
  // Try gateway.json written by running magpie in configDir
  try {
    const gwFile = path.join(resolveConfigDir(env), "gateway.json");
    const j = JSON.parse(fs.readFileSync(gwFile, "utf8"));
    if (j && j.addr) {
      const norm = String(j.addr).trim().replace(/^(0\.0\.0\.0|\[::\])(:|$)/, "127.0.0.1$2");
      if (/^(\[[0-9a-f:.]+\]|[\w.-]+):\d+$/i.test(norm)) push("http://" + norm);
    }
  } catch {
    // Ignore missing gateway.json
  }
  push("http://127.0.0.1:3425");
  return out;
}

export function extractPortFromUrl(urlStr, fallback = 3425) {
  try {
    const u = new URL(urlStr);
    return Number(u.port) || (u.protocol === "https:" ? 443 : 80);
  } catch {
    return fallback;
  }
}

async function fetchJson(url, { timeoutMs = 2500, key = "" } = {}) {
  try {
    const headers = key ? { Authorization: `Bearer ${key}` } : {};
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return { ok: false, status: res.status, data: null };
    const data = await res.json();
    return { ok: true, status: res.status, data };
  } catch (e) {
    return { ok: false, status: 0, data: null, error: String(e?.message || e) };
  }
}

function boundedDirSize(rootDir, maxEntries = MAX_DIR_WALK_FILES) {
  let bytes = 0;
  let files = 0;
  let dirs = 0;
  let truncated = false;
  if (!fs.existsSync(rootDir)) return { exists: false, bytes: 0, files: 0, dirs: 0, truncated: false };
  const stack = [rootDir];
  while (stack.length > 0) {
    const cur = stack.pop();
    let list;
    try {
      list = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of list) {
      if (files + dirs >= maxEntries) {
        truncated = true;
        return { exists: true, bytes, files, dirs, truncated };
      }
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) {
        dirs++;
        stack.push(full);
      } else if (ent.isFile()) {
        files++;
        try {
          bytes += fs.statSync(full).size || 0;
        } catch {
          // Ignore disappeared file
        }
      }
    }
  }
  return { exists: true, bytes, files, dirs, truncated };
}

function normalizeQuotas(rawList) {
  if (!Array.isArray(rawList)) return [];
  return rawList.slice(0, 80).map((q) => {
    const windows = Array.isArray(q?.windows)
      ? q.windows.slice(0, 10).map((w) => ({
          name: String(w?.name || ""),
          used: Number.isFinite(Number(w?.used)) ? Number(w.used) : 0,
          remaining: Number.isFinite(Number(w?.remaining)) ? Number(w.remaining) : 0,
          unlimited: !!w?.unlimited,
          resetsAt: w?.resetsAt || null,
          display: String(w?.display || ""),
          text: !!w?.text,
          pool: String(w?.pool || ""),
          balance: w?.balance != null ? Number(w.balance) : null,
          unit: String(w?.unit || ""),
        }))
      : [];
    // Compute minimum remaining % across numeric windows for quick health sorting
    const numericRemaining = windows
      .filter((w) => !w.unlimited && !w.text && w.balance == null)
      .map((w) => w.remaining);
    const minRemaining = numericRemaining.length > 0 ? Math.min(...numericRemaining) : null;
    return {
      provider: String(q?.provider || ""),
      name: String(q?.name || q?.provider || ""),
      kind: String(q?.kind || ""),
      plan: String(q?.plan || ""),
      user: String(q?.user || ""),
      alias: String(q?.alias || q?.seat || ""),
      from: String(q?.from || ""),
      balance: String(q?.balance || ""),
      error: String(q?.error || q?.readError || ""),
      asOf: q?.asOf || q?.readAt || null,
      lastServedAt: q?.lastServedAt || null,
      minRemaining,
      windows,
    };
  });
}

function extractUsageTotals(t = {}) {
  const inputTokens = Number(t.inputTokens ?? t.input_tokens ?? t.input ?? 0) || 0;
  const outputTokens = Number(t.outputTokens ?? t.output_tokens ?? t.output ?? 0) || 0;
  const cacheReadTokens = Number(t.cacheReadTokens ?? t.cache_read_tokens ?? t.cache_read ?? t.cacheRead ?? 0) || 0;
  const cacheWriteTokens = Number(t.cacheWriteTokens ?? t.cache_write_tokens ?? t.cache_write ?? t.cacheWrite ?? 0) || 0;
  const cacheUnknown = Number(t.cache_unknown ?? t.cacheUnknown ?? 0) || 0;
  const reasoningTokens = Number(t.reasoning ?? t.reasoningTokens ?? 0) || 0;
  const totalPrompt = Math.max(0, inputTokens + cacheReadTokens + cacheWriteTokens - cacheUnknown);
  const cacheHitPct = totalPrompt > 0 ? Math.min(100, (cacheReadTokens / totalPrompt) * 100) : 0;

  const timed = Number(t.timed ?? 0) || 0;
  const ttftSumMs = Number(t.ttft_ms ?? t.ttftMs ?? 0) || 0;
  const meanTtftMs = timed > 0 && ttftSumMs > 0 ? Math.round(ttftSumMs / timed) : null;

  const decodeOut = Number(t.decode_out ?? t.decodeOut ?? 0) || 0;
  const decodeMs = Number(t.decode_ms ?? t.decodeMs ?? 0) || 0;
  const floorOut = Number(t.floor_out ?? t.floorOut ?? 0) || 0;
  const floorMs = Number(t.floor_ms ?? t.floorMs ?? 0) || 0;
  const directSpeed = Number(t.outputSpeed ?? t.tps ?? t.output_tps ?? 0) || 0;
  const outputTps =
    directSpeed > 0
      ? directSpeed
      : decodeMs > 0 && decodeOut > 0
        ? (decodeOut / (decodeMs / 1000))
        : floorMs > 0 && floorOut > 0
          ? (floorOut / (floorMs / 1000))
          : 0;
  const outputTpsIsFloor = directSpeed <= 0 && !(decodeMs > 0 && decodeOut > 0) && floorMs > 0 && floorOut > 0;

  const requests = Number(t.requests ?? t.calls ?? 0) || 0;
  const failed = Number(t.failed ?? t.errors ?? 0) || 0;

  return {
    requests,
    failed,
    retried: Number(t.retried ?? 0) || 0,
    canceled: Number(t.canceled ?? 0) || 0,
    loops: Number(t.loops ?? 0) || 0,
    errorRatePct: requests > 0 ? Number(((failed / requests) * 100).toFixed(1)) : 0,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    reasoningTokens,
    cacheHitPct: Number(cacheHitPct.toFixed(1)),
    costUsd: Number(t.cost ?? t.costUsd ?? t.cost_usd ?? 0) || 0,
    meanTtftMs,
    outputTps: Number(outputTps.toFixed(1)),
    outputTpsIsFloor,
  };
}

function normalizeUsageGroups(list, maxItems = 15) {
  if (!Array.isArray(list)) return [];
  return list.slice(0, maxItems).map((g) => {
    const totals = extractUsageTotals(g);
    return {
      id: String(g?.id || ""),
      name: String(g?.name || g?.model || g?.provider || g?.id || ""),
      provider: String(g?.provider || ""),
      model: String(g?.model || ""),
      account: String(g?.account || ""),
      sub: String(g?.sub || ""),
      ...totals,
    };
  });
}

function normalizeAccounts(rawData) {
  const arr = Array.isArray(rawData) ? rawData : Array.isArray(rawData?.data) ? rawData.data : [];
  const list = arr.slice(0, 120).map((a) => ({
    provider: String(a?.provider || ""),
    providerName: String(a?.providerName || a?.provider || ""),
    id: String(a?.id || ""),
    pin: String(a?.pin || ""),
    kind: String(a?.kind || ""),
    label: String(a?.label || a?.user || a?.id || ""),
    user: String(a?.user || ""),
    plan: String(a?.plan || ""),
    on: a?.on !== false,
  }));
  const byProvMap = new Map();
  let enabled = 0;
  for (const item of list) {
    if (item.on) enabled++;
    const key = item.provider || "unknown";
    let entry = byProvMap.get(key);
    if (!entry) {
      entry = { provider: key, providerName: item.providerName, total: 0, enabled: 0 };
      byProvMap.set(key, entry);
    }
    entry.total++;
    if (item.on) entry.enabled++;
  }
  return {
    total: list.length,
    enabled,
    disabled: list.length - enabled,
    byProvider: [...byProvMap.values()],
    list,
  };
}

function normalizeRecentLedger(rawData) {
  if (!rawData || typeof rawData !== "object") return null;
  const rows = Array.isArray(rawData.rows) ? rawData.rows : [];
  const recent = rows.slice(0, 20).map((r) => {
    const status = Number(r?.status ?? 0) || 0;
    const errText = String(r?.error || "");
    const canceled = !!r?.canceled;
    const failed = !canceled && (status >= 400 || errText.length > 0);
    return {
      time: r?.time || r?.ts || null,
      provider: String(r?.provider || ""),
      providerName: String(r?.providerName || r?.provider || ""),
      model: String(r?.model || r?.requested || ""),
      account: String(r?.account || r?.providerKeyName || ""),
      agent: String(r?.agentName || r?.agent || ""),
      callerKey: String(r?.callerKeyLabel || r?.callerKeyName || ""),
      status,
      failed,
      canceled,
      retried: Number(r?.tries ?? 0) > 1,
      ms: Number(r?.ms ?? r?.duration_ms ?? 0) || 0,
      ttftMs: Number(r?.ttft_ms ?? r?.ttftMs ?? 0) || 0,
      input: Number(r?.input ?? 0) || 0,
      output: Number(r?.output ?? 0) || 0,
      cacheRead: Number(r?.cache_read ?? 0) || 0,
      cost: Number(r?.cost ?? 0) || 0,
      errType: String(r?.err_type || r?.errType || ""),
      error: errText.slice(0, 180),
    };
  });
  const speeds = Array.isArray(rawData.speeds)
    ? rawData.speeds.slice(0, 20).map((s) => ({
        model: String(s?.model || s?.id || s?.name || ""),
        name: String(s?.name || s?.model || ""),
        calls: Number(s?.calls ?? s?.n ?? 0) || 0,
        medianTps: Number(s?.speed ?? s?.tps ?? 0) || 0,
        medianTtftMs: Number(s?.ttft_ms ?? s?.ttftMs ?? 0) || 0,
      }))
    : [];
  const statusCounts = {};
  let failedCount = 0;
  let retriedCount = 0;
  for (const r of recent) {
    if (r.status > 0) {
      const k = String(r.status);
      statusCounts[k] = (statusCounts[k] || 0) + 1;
    }
    if (r.failed) failedCount++;
    if (r.retried) retriedCount++;
  }
  return {
    totalToday: Number(rawData.total ?? recent.length) || 0,
    sampledCount: recent.length,
    failedCount,
    retriedCount,
    statusCounts,
    recent,
    modelSpeeds: speeds,
  };
}

function readInstalledPlugins(configDir) {
  try {
    const file = path.join(configDir, "plugins.json");
    if (!fs.existsSync(file)) return [];
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    const arr = Array.isArray(parsed?.plugins) ? parsed.plugins : Array.isArray(parsed) ? parsed : [];
    return arr.slice(0, 60).map((p) => ({
      spec: String(p?.spec || p?.name || ""),
      enabled: !p?.off && p?.enabled !== false,
    })).filter((p) => p.spec);
  } catch {
    return [];
  }
}

export class GatewayTelemetryClient {
  constructor({ gatewayUrl, key = "", env = process.env } = {}) {
    this.gatewayUrl = gatewayUrl || "http://127.0.0.1:3425";
    this.key = key || env.MAGPIE_KEY || "";
    this.env = env;
    this.infoCache = { at: 0, data: null };
    this.routeSnapCache = { at: 0, data: null };
    this.usageCache = { at: 0, data: null };
    this.ledgerCache = { at: 0, data: null };
    this.quotasCache = { at: 0, data: [] };
    this.accountsCache = { at: 0, data: null };
    this.pluginsCache = { at: 0, data: [] };
    this.storageCache = { at: 0, data: null };
    this.verifiedKeys = new Map(); // sha256(token) -> { at, ok, keyName, full, readOnly }
  }

  async verifyGatewayKey(token) {
    const clean = String(token || "").trim();
    if (!clean || clean.length < 8 || clean.length > 512) {
      return { ok: false, reason: "empty or malformed bearer token" };
    }
    const digest = createHash("sha256").update(clean).digest("hex");
    const nowMs = Date.now();
    const cached = this.verifiedKeys.get(digest);
    if (cached && nowMs - cached.at < 30_000) {
      return cached;
    }

    const r = await fetchJson(this.gatewayUrl + "/v1/magpie/limit", {
      timeoutMs: 1500,
      key: clean,
    });
    // On loopback, Magpie returns 200 with key="" for unknown keys and key="<KeyName>" for real enabled keys.
    // Browser-only keys return 403; expired/revoked keys return 401; held keys include non-empty heldTo[].
    const d = r.ok && r.data && typeof r.data === "object" ? r.data : null;
    const keyName = typeof d?.key === "string" ? d.key.trim() : "";
    const isHeld = Array.isArray(d?.heldTo) && d.heldTo.length > 0;
    const ok = Boolean(r.ok && keyName.length > 0 && !isHeld);
    const result = {
      at: nowMs,
      ok,
      keyName,
      full: Boolean(d?.full),
      readOnly: ok && !d?.full,
      reason: ok ? "" : isHeld ? "restricted gateway key is not permitted" : "invalid or disabled magpie gateway key",
    };

    if (this.verifiedKeys.size >= 64) {
      const oldestKey = this.verifiedKeys.keys().next().value;
      if (oldestKey) this.verifiedKeys.delete(oldestKey);
    }
    this.verifiedKeys.set(digest, result);
    return result;
  }

  async resolveActiveGateway(optionsGateway) {
    const candidates = gatewayCandidates(optionsGateway, this.env);
    for (const base of candidates) {
      const r = await fetchJson(base + "/v1/magpie/concurrency", { timeoutMs: 1500, key: this.key });
      if (r.ok) {
        this.gatewayUrl = base;
        return base;
      }
    }
    this.gatewayUrl = candidates[0] || "http://127.0.0.1:3425";
    return this.gatewayUrl;
  }

  async readRuntime({ nowMs = Date.now(), includeUsage = true } = {}) {
    const concRes = await fetchJson(this.gatewayUrl + "/v1/magpie/concurrency", {
      timeoutMs: 2000,
      key: this.key,
    });

    // Tiered TTL reads — zero external vendor requests; negligible Go main-process impact.
    const tasks = [];

    // 1. Service identity & health (/v1) — every 60s
    if (concRes.ok && nowMs - this.infoCache.at >= 60_000) {
      tasks.push(
        fetchJson(this.gatewayUrl + "/v1", { timeoutMs: 1500, key: this.key }).then((res) => {
          if (res.data && typeof res.data === "object") {
            this.infoCache = {
              at: nowMs,
              data: {
                name: String(res.data.name || "magpie"),
                version: String(res.data.version || ""),
                pid: Number(res.data.pid || 0) || null,
                serves: res.data.serves || null,
                modelsCount: Number(res.data.models || 0) || 0,
                window: res.data.window || null,
                mcpHub: !!res.data.mcp_hub,
                draining: !!res.data.draining || res.status === 503,
                capabilities: Array.isArray(res.data.apis) ? res.data.apis.slice(0, 50) : [],
              },
            };
          }
        })
      );
    }

    // 2. Live routing snapshot (/v1/magpie/route-events/snapshot) — every 5s
    if (concRes.ok && nowMs - this.routeSnapCache.at >= 5_000) {
      tasks.push(
        fetchJson(this.gatewayUrl + "/v1/magpie/route-events/snapshot", { timeoutMs: 1500, key: this.key }).then((res) => {
          if (res.ok && res.data && typeof res.data === "object") {
            const routes = Array.isArray(res.data.routes) ? res.data.routes : [];
            this.routeSnapCache = {
              at: nowMs,
              data: {
                cursor: String(res.data.cursor || ""),
                activeCount: Number(res.data.active ?? routes.length) || 0,
                routes: routes.slice(0, 40).map((rt) => ({
                  id: String(rt?.id || ""),
                  time: rt?.time || null,
                  agent: String(rt?.agent || ""),
                  provider: String(rt?.provider || ""),
                  model: String(rt?.model || ""),
                  attempt: Number(rt?.attempt || 1),
                  fallback: !!rt?.fallback,
                  phase: String(rt?.phase || ""),
                  status: Number(rt?.status || 0),
                  failed: !!rt?.failed,
                  ms: Number(rt?.ms || 0),
                  ttftMs: Number(rt?.ttft_ms || 0),
                })),
              },
            };
          }
        })
      );
    }

    // 3. Today's aggregated usage (/v1/magpie/usage?period=today) — every 10s
    if (includeUsage && concRes.ok && nowMs - this.usageCache.at >= 10_000) {
      tasks.push(
        fetchJson(this.gatewayUrl + "/v1/magpie/usage?period=today", { timeoutMs: 2500, key: this.key }).then((uRes) => {
          if (uRes.ok && uRes.data) {
            this.usageCache = { at: nowMs, data: uRes.data };
          }
        })
      );
    }

    // 4. Cached account quotas (/v1/magpie/quotas?kept=1) — every 15s (NEVER asks vendors)
    if (includeUsage && concRes.ok && nowMs - this.quotasCache.at >= 15_000) {
      tasks.push(
        fetchJson(this.gatewayUrl + "/v1/magpie/quotas?kept=1", { timeoutMs: 2500, key: this.key }).then((qRes) => {
          if (qRes.ok && qRes.data && Array.isArray(qRes.data.data)) {
            this.quotasCache = { at: nowMs, data: normalizeQuotas(qRes.data.data) };
          }
        })
      );
    }

    // 5. Recent completed requests & model speeds (/v1/magpie/usage/requests) — every 20s
    if (includeUsage && concRes.ok && nowMs - this.ledgerCache.at >= 20_000) {
      tasks.push(
        fetchJson(this.gatewayUrl + "/v1/magpie/usage/requests?period=today&limit=20", { timeoutMs: 2000, key: this.key }).then((lRes) => {
          if (lRes.ok && lRes.data) {
            this.ledgerCache = { at: nowMs, data: normalizeRecentLedger(lRes.data) };
          }
        })
      );
    }

    // 6. Configured accounts & providers inventory (/v1/magpie/accounts) — every 30s
    if (includeUsage && concRes.ok && nowMs - this.accountsCache.at >= 30_000) {
      tasks.push(
        fetchJson(this.gatewayUrl + "/v1/magpie/accounts", { timeoutMs: 2000, key: this.key }).then((aRes) => {
          if (aRes.ok && aRes.data) {
            this.accountsCache = { at: nowMs, data: normalizeAccounts(aRes.data) };
          }
        })
      );
    }

    if (tasks.length > 0) {
      await Promise.all(tasks);
    }

    // 7. Installed plugins metadata (local plugins.json, never reads secrets) — every 30s
    if (nowMs - this.pluginsCache.at >= 30_000) {
      this.pluginsCache = { at: nowMs, data: readInstalledPlugins(resolveConfigDir(this.env)) };
    }

    const usageData = this.usageCache.data;
    const quotas = this.quotasCache.data;
    const c = concRes.ok && concRes.data ? concRes.data : null;
    const lanes = c && c.data && typeof c.data === "object" ? c.data : {};
    const keyLanes = c && c.keys && typeof c.keys === "object" ? c.keys : {};
    const activeList = c && Array.isArray(c.active) ? c.active : [];

    // Summarize today's usage metrics defensively across Magpie usage JSON versions
    let today = null;
    if (usageData && typeof usageData === "object") {
      const t = usageData.totals || usageData.summary || usageData;
      today = {
        ...extractUsageTotals(t),
        byModel: normalizeUsageGroups(usageData.models, 15),
        byProvider: normalizeUsageGroups(usageData.providers, 15),
        byAccount: normalizeUsageGroups(usageData.accounts, 20),
        byAgent: normalizeUsageGroups(usageData.agents, 12),
        byCallerKey: normalizeUsageGroups(usageData.callerKeys, 12),
      };
    }

    return {
      reachable: concRes.ok,
      gatewayUrl: this.gatewayUrl,
      info: this.infoCache.data,
      plugins: this.pluginsCache.data,
      accounts: this.accountsCache.data,
      routing: this.routeSnapCache.data,
      recentLedger: this.ledgerCache.data,
      requests: c ? Number(c.requests || 0) : 0,
      waiting: c ? Number(c.waiting || 0) : 0,
      toolsParked: c ? Number(c.tools || 0) : 0,
      active: activeList.slice(0, 60).map((a) => ({
        id: a.id,
        agent: a.agent || "",
        session: a.session || "",
        phase: a.phase || "",
        model: a.model || "",
        provider: a.provider || "",
        millis: Number(a.millis || 0),
        started: a.started || "",
      })),
      lanes: Object.entries(lanes).map(([who, ln]) => ({
        who,
        inFlight: Number(ln?.inFlight ?? ln?.in_flight ?? ln?.active ?? 0),
        waiting: Number(ln?.waiting ?? 0),
        limit: Number(ln?.limit ?? 0),
      })),
      keyLanes: Object.entries(keyLanes).map(([who, ln]) => ({
        who,
        inFlight: Number(ln?.inFlight ?? ln?.in_flight ?? ln?.active ?? 0),
        waiting: Number(ln?.waiting ?? 0),
        limit: Number(ln?.limit ?? 0),
      })),
      today,
      quotas,
    };
  }

  readAgyStorage({ nowMs = Date.now(), tmpDir = os.tmpdir() } = {}) {
    if (this.storageCache.data && nowMs - this.storageCache.at < 15_000) {
      return this.storageCache.data;
    }

    let tmpAgyDirCount = 0;
    let tmpAgyBytes = 0;
    try {
      const ents = fs.readdirSync(tmpDir, { withFileTypes: true });
      for (const e of ents) {
        if (e.isDirectory() && /^agy-(?:tui|cli)-/.test(e.name)) {
          tmpAgyDirCount++;
          if (tmpAgyDirCount <= 40) {
            tmpAgyBytes += boundedDirSize(path.join(tmpDir, e.name), 80).bytes;
          }
        }
      }
    } catch {
      // Ignore unreadable tmpDir
    }

    const stateRoot = resolveStateDir(this.env);
    const tuiAccountsDir = path.join(stateRoot, "magpie-agy-tui", "accounts");
    let accountCount = 0;
    let brainSessionCount = 0;
    const stateSize = boundedDirSize(tuiAccountsDir, MAX_DIR_WALK_FILES);
    if (stateSize.exists) {
      try {
        const accs = fs.readdirSync(tuiAccountsDir, { withFileTypes: true }).filter((e) => e.isDirectory());
        accountCount = accs.length;
        for (const a of accs.slice(0, 20)) {
          const brainDir = path.join(tuiAccountsDir, a.name, ".gemini", "antigravity-cli", "brain");
          try {
            if (fs.existsSync(brainDir)) {
              brainSessionCount += fs.readdirSync(brainDir, { withFileTypes: true }).filter((d) => d.isDirectory()).length;
            }
          } catch {
            // Ignore
          }
        }
      } catch {
        // Ignore
      }
    }

    const configDir = resolveConfigDir(this.env);
    let usageLogBytes = 0;
    try {
      usageLogBytes = fs.statSync(path.join(configDir, "usage.jsonl")).size || 0;
    } catch {
      // Ignore
    }

    const data = {
      tmpDir,
      tmpAgyDirCount,
      tmpAgyBytes,
      tuiAccountsDir,
      accountCount,
      brainSessionCount,
      stateBytes: stateSize.bytes,
      stateTruncated: stateSize.truncated,
      usageLogBytes,
    };
    this.storageCache = { at: nowMs, data };
    return data;
  }
}
