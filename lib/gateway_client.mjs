// Lightweight loopback client for Magpie's read-only runtime endpoints
// + bounded, TTL-cached disk telemetry for agy-tui temp/state directories.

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

export class GatewayTelemetryClient {
  constructor({ gatewayUrl, key = "", env = process.env } = {}) {
    this.gatewayUrl = gatewayUrl || "http://127.0.0.1:3425";
    this.key = key || env.MAGPIE_KEY || "";
    this.env = env;
    this.usageCache = { at: 0, data: null };
    this.quotasCache = { at: 0, data: [] };
    this.storageCache = { at: 0, data: null };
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

    let usageData = this.usageCache.data;
    if (includeUsage && nowMs - this.usageCache.at >= 10_000) {
      const uRes = await fetchJson(this.gatewayUrl + "/v1/magpie/usage?period=today", {
        timeoutMs: 2500,
        key: this.key,
      });
      if (uRes.ok && uRes.data) {
        usageData = uRes.data;
        this.usageCache = { at: nowMs, data: usageData };
      }
    }

    // Read cached account quotas (?kept=1 never calls external vendors — zero rate-limit / latency risk)
    let quotas = this.quotasCache.data;
    if (includeUsage && nowMs - this.quotasCache.at >= 15_000) {
      const qRes = await fetchJson(this.gatewayUrl + "/v1/magpie/quotas?kept=1", {
        timeoutMs: 2500,
        key: this.key,
      });
      if (qRes.ok && qRes.data && Array.isArray(qRes.data.data)) {
        quotas = normalizeQuotas(qRes.data.data);
        this.quotasCache = { at: nowMs, data: quotas };
      }
    }

    const c = concRes.ok && concRes.data ? concRes.data : null;
    const lanes = c && c.data && typeof c.data === "object" ? c.data : {};
    const keyLanes = c && c.keys && typeof c.keys === "object" ? c.keys : {};
    const activeList = c && Array.isArray(c.active) ? c.active : [];

    // Summarize today's usage metrics defensively across Magpie usage JSON versions
    let today = null;
    if (usageData && typeof usageData === "object") {
      const t = usageData.totals || usageData.summary || usageData;
      const inputTokens = Number(t.inputTokens ?? t.input_tokens ?? t.input ?? 0) || 0;
      const outputTokens = Number(t.outputTokens ?? t.output_tokens ?? t.output ?? 0) || 0;
      const cacheReadTokens = Number(t.cacheReadTokens ?? t.cache_read_tokens ?? t.cacheRead ?? 0) || 0;
      const cacheWriteTokens = Number(t.cacheWriteTokens ?? t.cache_write_tokens ?? t.cacheWrite ?? 0) || 0;
      const totalInput = inputTokens + cacheReadTokens + cacheWriteTokens;
      const cacheHitPct = totalInput > 0 ? (cacheReadTokens / totalInput) * 100 : 0;
      today = {
        requests: Number(t.requests ?? t.calls ?? 0) || 0,
        failed: Number(t.failed ?? t.errors ?? 0) || 0,
        retried: Number(t.retried ?? 0) || 0,
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheWriteTokens,
        cacheHitPct,
        costUsd: Number(t.cost ?? t.costUsd ?? t.cost_usd ?? 0) || 0,
        outputTps: Number(t.outputSpeed ?? t.tps ?? t.output_tps ?? 0) || 0,
      };
    }

    return {
      reachable: concRes.ok,
      gatewayUrl: this.gatewayUrl,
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
