// Zero-dependency Linux Cgroup v2 / v1 container telemetry reader.
// Supports injectable roots ({ cgroupRoot, procRoot }) for unit tests.

import fs from "node:fs";
import path from "node:path";

const UNLIMITED_THRESHOLD = 1e15; // > ~900 TiB means kernel sentinel (e.g. 9223372036854771712)

function readText(filePath) {
  try {
    return fs.readFileSync(filePath, "utf8").trim();
  } catch {
    return null;
  }
}

function parseIntSafe(str) {
  if (str == null) return null;
  const s = String(str).trim();
  if (!s || s === "max") return null;
  const n = Number(s);
  if (!Number.isFinite(n) || n < 0) return null;
  return n;
}

function parseKeyVal(text) {
  const out = Object.create(null);
  if (!text) return out;
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const sp = trimmed.indexOf(" ");
    if (sp <= 0) continue;
    const k = trimmed.slice(0, sp);
    const v = Number(trimmed.slice(sp + 1).trim());
    if (Number.isFinite(v)) out[k] = v;
  }
  return out;
}

function parseSelfCgroup(procRoot) {
  const text = readText(path.join(procRoot, "self", "cgroup"));
  if (!text) return { v2Path: null, v1Paths: Object.create(null) };
  let v2Path = null;
  const v1Paths = Object.create(null);
  for (const line of text.split("\n")) {
    const parts = line.trim().split(":");
    if (parts.length < 3) continue;
    const [hier, controllers, relPath] = parts;
    if (hier === "0" && controllers === "") {
      v2Path = relPath || "/";
    } else if (controllers) {
      for (const ctrl of controllers.split(",")) {
        if (ctrl) v1Paths[ctrl] = relPath || "/";
      }
    }
  }
  return { v2Path, v1Paths };
}

function resolveDir(baseDir, relPath, probeFile) {
  // Inside a container with cgroup namespaces, baseDir itself is often already the Pod cgroup.
  if (relPath && relPath !== "/") {
    const nested = path.join(baseDir, relPath.replace(/^\/+/, ""));
    if (fs.existsSync(path.join(nested, probeFile))) return nested;
  }
  if (fs.existsSync(path.join(baseDir, probeFile))) return baseDir;
  return null;
}

function sanitizeLimit(val, hostTotalBytes) {
  if (val == null || val <= 0 || val >= UNLIMITED_THRESHOLD) return null;
  if (hostTotalBytes > 0 && val >= hostTotalBytes * 1.9) return null;
  return val;
}

function readCgroupV2(cgroupRoot, v2Path, hostTotalBytes) {
  const dir = resolveDir(cgroupRoot, v2Path, "memory.current") || resolveDir(cgroupRoot, v2Path, "cpu.stat");
  if (!dir) return null;

  const memCurrent = parseIntSafe(readText(path.join(dir, "memory.current")));
  const memMax = sanitizeLimit(parseIntSafe(readText(path.join(dir, "memory.max"))), hostTotalBytes);
  const memHigh = sanitizeLimit(parseIntSafe(readText(path.join(dir, "memory.high"))), hostTotalBytes);
  const memPeak = parseIntSafe(readText(path.join(dir, "memory.peak")));
  const swapCurrent = parseIntSafe(readText(path.join(dir, "memory.swap.current")));
  const swapMax = sanitizeLimit(parseIntSafe(readText(path.join(dir, "memory.swap.max"))), hostTotalBytes);
  const memStat = parseKeyVal(readText(path.join(dir, "memory.stat")));
  const memEvents = parseKeyVal(readText(path.join(dir, "memory.events")));

  const anonBytes = memStat.anon ?? null;
  const fileBytes = memStat.file ?? null;
  const inactiveFileBytes = memStat.inactive_file ?? 0;
  const activeFileBytes = memStat.active_file ?? 0;
  const shmemBytes = memStat.shmem ?? 0;
  const slabBytes = memStat.slab ?? 0;
  const workingSetBytes = memCurrent != null ? Math.max(0, memCurrent - inactiveFileBytes) : null;

  // cpu.max format: "<quota> <period>" or "max <period>"
  let cpuLimitCores = null;
  const cpuMaxRaw = readText(path.join(dir, "cpu.max"));
  if (cpuMaxRaw) {
    const [qStr, pStr] = cpuMaxRaw.split(/\s+/);
    const q = parseIntSafe(qStr);
    const p = parseIntSafe(pStr);
    if (q != null && p != null && p > 0) {
      cpuLimitCores = q / p;
    }
  }
  const cpuStat = parseKeyVal(readText(path.join(dir, "cpu.stat")));

  const pidsCurrent = parseIntSafe(readText(path.join(dir, "pids.current")));
  const pidsMax = parseIntSafe(readText(path.join(dir, "pids.max")));

  return {
    version: "v2",
    path: dir,
    memory: {
      limitBytes: memMax,
      highBytes: memHigh,
      currentBytes: memCurrent,
      workingSetBytes,
      peakBytes: memPeak,
      anonBytes,
      fileBytes,
      activeFileBytes,
      inactiveFileBytes,
      shmemBytes,
      slabBytes,
      swapCurrentBytes: swapCurrent,
      swapLimitBytes: swapMax,
      oomCount: memEvents.oom ?? 0,
      oomKillCount: memEvents.oom_kill ?? 0,
    },
    cpu: {
      limitCores: cpuLimitCores,
      usageUsec: cpuStat.usage_usec ?? null,
      userUsec: cpuStat.user_usec ?? null,
      systemUsec: cpuStat.system_usec ?? null,
      nrPeriods: cpuStat.nr_periods ?? 0,
      nrThrottled: cpuStat.nr_throttled ?? 0,
      throttledUsec: cpuStat.throttled_usec ?? 0,
    },
    pids: {
      current: pidsCurrent,
      max: pidsMax,
    },
  };
}

function readCgroupV1(cgroupRoot, v1Paths, hostTotalBytes) {
  const memDir = resolveDir(path.join(cgroupRoot, "memory"), v1Paths.memory, "memory.usage_in_bytes");
  const cpuDir =
    resolveDir(path.join(cgroupRoot, "cpu,cpuacct"), v1Paths.cpu || v1Paths.cpuacct, "cpu.cfs_period_us") ||
    resolveDir(path.join(cgroupRoot, "cpu"), v1Paths.cpu, "cpu.cfs_period_us");
  const cpuAcctDir =
    resolveDir(path.join(cgroupRoot, "cpu,cpuacct"), v1Paths.cpuacct || v1Paths.cpu, "cpuacct.usage") ||
    resolveDir(path.join(cgroupRoot, "cpuacct"), v1Paths.cpuacct, "cpuacct.usage");
  const pidsDir = resolveDir(path.join(cgroupRoot, "pids"), v1Paths.pids, "pids.current");

  if (!memDir && !cpuDir && !cpuAcctDir) return null;

  let memory = {
    limitBytes: null,
    highBytes: null,
    currentBytes: null,
    workingSetBytes: null,
    peakBytes: null,
    anonBytes: null,
    fileBytes: null,
    activeFileBytes: 0,
    inactiveFileBytes: 0,
    shmemBytes: 0,
    slabBytes: 0,
    swapCurrentBytes: null,
    swapLimitBytes: null,
    oomCount: 0,
    oomKillCount: 0,
  };

  if (memDir) {
    const currentBytes = parseIntSafe(readText(path.join(memDir, "memory.usage_in_bytes")));
    const limitBytes = sanitizeLimit(parseIntSafe(readText(path.join(memDir, "memory.limit_in_bytes"))), hostTotalBytes);
    const peakBytes = parseIntSafe(readText(path.join(memDir, "memory.max_usage_in_bytes")));
    const stat = parseKeyVal(readText(path.join(memDir, "memory.stat")));
    const oom = parseKeyVal(readText(path.join(memDir, "memory.oom_control")));
    const inactiveFileBytes = stat.total_inactive_file ?? stat.inactive_file ?? 0;
    const activeFileBytes = stat.total_active_file ?? stat.active_file ?? 0;
    const anonBytes = stat.total_rss ?? stat.rss ?? null;
    const fileBytes = stat.total_cache ?? stat.cache ?? null;
    const workingSetBytes = currentBytes != null ? Math.max(0, currentBytes - inactiveFileBytes) : null;
    const memswCurrent = parseIntSafe(readText(path.join(memDir, "memory.memsw.usage_in_bytes")));
    const memswLimit = sanitizeLimit(parseIntSafe(readText(path.join(memDir, "memory.memsw.limit_in_bytes"))), hostTotalBytes);

    memory = {
      limitBytes,
      highBytes: null,
      currentBytes,
      workingSetBytes,
      peakBytes,
      anonBytes,
      fileBytes,
      activeFileBytes,
      inactiveFileBytes,
      shmemBytes: stat.total_shmem ?? stat.shmem ?? 0,
      slabBytes: 0,
      swapCurrentBytes: memswCurrent != null && currentBytes != null ? Math.max(0, memswCurrent - currentBytes) : null,
      swapLimitBytes: memswLimit != null && limitBytes != null ? Math.max(0, memswLimit - limitBytes) : null,
      oomCount: oom.oom_kill ?? 0,
      oomKillCount: oom.oom_kill ?? 0,
    };
  }

  let cpuLimitCores = null;
  let cpuStat = Object.create(null);
  if (cpuDir) {
    const quotaRaw = readText(path.join(cpuDir, "cpu.cfs_quota_us"));
    const periodRaw = readText(path.join(cpuDir, "cpu.cfs_period_us"));
    const quota = quotaRaw != null ? Number(quotaRaw) : -1;
    const period = parseIntSafe(periodRaw);
    if (Number.isFinite(quota) && quota > 0 && period && period > 0) {
      cpuLimitCores = quota / period;
    }
    cpuStat = parseKeyVal(readText(path.join(cpuDir, "cpu.stat")));
  }
  let usageUsec = null;
  if (cpuAcctDir) {
    const ns = parseIntSafe(readText(path.join(cpuAcctDir, "cpuacct.usage")));
    if (ns != null) usageUsec = Math.floor(ns / 1000);
  }

  const pidsCurrent = pidsDir ? parseIntSafe(readText(path.join(pidsDir, "pids.current"))) : null;
  const pidsMax = pidsDir ? parseIntSafe(readText(path.join(pidsDir, "pids.max"))) : null;

  return {
    version: "v1",
    path: memDir || cpuDir || cpuAcctDir,
    memory,
    cpu: {
      limitCores: cpuLimitCores,
      usageUsec,
      userUsec: null,
      systemUsec: null,
      nrPeriods: cpuStat.nr_periods ?? 0,
      nrThrottled: cpuStat.nr_throttled ?? 0,
      throttledUsec: cpuStat.throttled_time != null ? Math.floor(cpuStat.throttled_time / 1000) : 0,
    },
    pids: {
      current: pidsCurrent,
      max: pidsMax,
    },
  };
}

export function readCgroup({ cgroupRoot = "/sys/fs/cgroup", procRoot = "/proc", hostTotalBytes = 0 } = {}) {
  const { v2Path, v1Paths } = parseSelfCgroup(procRoot);
  const isV2Root = fs.existsSync(path.join(cgroupRoot, "cgroup.controllers"));
  if (isV2Root || v2Path != null) {
    const v2 = readCgroupV2(cgroupRoot, v2Path, hostTotalBytes);
    if (v2) return v2;
  }
  const v1 = readCgroupV1(cgroupRoot, v1Paths, hostTotalBytes);
  if (v1) return v1;
  return {
    version: "none",
    path: null,
    memory: {
      limitBytes: null,
      highBytes: null,
      currentBytes: null,
      workingSetBytes: null,
      peakBytes: null,
      anonBytes: null,
      fileBytes: null,
      activeFileBytes: 0,
      inactiveFileBytes: 0,
      shmemBytes: 0,
      slabBytes: 0,
      swapCurrentBytes: null,
      swapLimitBytes: null,
      oomCount: 0,
      oomKillCount: 0,
    },
    cpu: {
      limitCores: null,
      usageUsec: null,
      userUsec: null,
      systemUsec: null,
      nrPeriods: 0,
      nrThrottled: 0,
      throttledUsec: 0,
    },
    pids: { current: null, max: null },
  };
}
