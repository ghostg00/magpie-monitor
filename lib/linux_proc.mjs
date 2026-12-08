// Zero-dependency Linux /proc & filesystem telemetry reader.
// Never spawns ps/top/df child processes on Linux; reads kernel virtual files directly.
// NEVER reads /proc/<pid>/environ so secrets/tokens cannot leak.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TCP_STATES = {
  "01": "ESTABLISHED",
  "02": "SYN_SENT",
  "03": "SYN_RECV",
  "04": "FIN_WAIT1",
  "05": "FIN_WAIT2",
  "06": "TIME_WAIT",
  "07": "CLOSE",
  "08": "CLOSE_WAIT",
  "09": "LAST_ACK",
  "0A": "LISTEN",
  "0B": "CLOSING",
  "0C": "NEW_SYN_RECV",
};

const MAX_TCP_LINES = 25000;
const MAX_FD_READLINK = 160;
const INTERESTING_COMM_RE = /^(magpie|bun|agy|node|python|uv|language_server|chrome|chromium|claude|codex|opencode|mcp)/i;

function readText(filePath) {
  try {
    return fs.readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
}

export function sanitizeCmdline(rawArgs) {
  const out = [];
  for (let i = 0; i < rawArgs.length; i++) {
    let arg = String(rawArgs[i] || "");
    if (!arg) continue;
    // Mask inline secret flags (defense in depth)
    arg = arg.replace(/(--?(?:api[-_]?key|token|secret|password|auth|web[-_]?key)\s*=)(.+)/i, "$1***");
    if (i > 0 && /^--?(?:api[-_]?key|token|secret|password|web[-_]?key)$/i.test(rawArgs[i - 1])) {
      arg = "***";
    }
    if (arg.length > 160) arg = arg.slice(0, 157) + "...";
    out.push(arg);
    if (out.length >= 24) break;
  }
  return out;
}

export function readProcStat(procRoot = "/proc") {
  const text = readText(path.join(procRoot, "stat"));
  if (!text) return null;
  let total = null;
  let coreCount = 0;
  let btime = 0;
  let ctxt = 0;
  let processes = 0;

  for (const line of text.split("\n")) {
    if (line.startsWith("cpu ")) {
      const f = line.trim().split(/\s+/).slice(1).map(Number);
      const user = f[0] || 0;
      const nice = f[1] || 0;
      const system = f[2] || 0;
      const idle = f[3] || 0;
      const iowait = f[4] || 0;
      const irq = f[5] || 0;
      const softirq = f[6] || 0;
      const steal = f[7] || 0;
      const all = user + nice + system + idle + iowait + irq + softirq + steal;
      total = { user, nice, system, idle, iowait, irq, softirq, steal, all, busy: all - idle - iowait };
    } else if (/^cpu\d+\s/.test(line)) {
      coreCount++;
    } else if (line.startsWith("btime ")) {
      btime = Number(line.slice(6).trim()) || 0;
    } else if (line.startsWith("ctxt ")) {
      ctxt = Number(line.slice(5).trim()) || 0;
    } else if (line.startsWith("processes ")) {
      processes = Number(line.slice(10).trim()) || 0;
    }
  }
  return { total, coreCount: coreCount || os.cpus().length || 1, btime, ctxt, processes };
}

export function readMemInfo(procRoot = "/proc") {
  const text = readText(path.join(procRoot, "meminfo"));
  if (!text) return null;
  const kb = Object.create(null);
  for (const line of text.split("\n")) {
    const m = /^([^:]+):\s+(\d+)/.exec(line);
    if (m) kb[m[1]] = Number(m[2]) * 1024;
  }
  const totalBytes = kb.MemTotal || 0;
  const freeBytes = kb.MemFree || 0;
  const availableBytes = kb.MemAvailable ?? (freeBytes + (kb.Buffers || 0) + (kb.Cached || 0));
  const usedBytes = Math.max(0, totalBytes - availableBytes);
  return {
    totalBytes,
    freeBytes,
    availableBytes,
    usedBytes,
    buffersBytes: kb.Buffers || 0,
    cachedBytes: (kb.Cached || 0) + (kb.SReclaimable || 0),
    swapTotalBytes: kb.SwapTotal || 0,
    swapFreeBytes: kb.SwapFree || 0,
    swapUsedBytes: Math.max(0, (kb.SwapTotal || 0) - (kb.SwapFree || 0)),
    dirtyBytes: kb.Dirty || 0,
  };
}

export function readLoadAvg(procRoot = "/proc") {
  const text = readText(path.join(procRoot, "loadavg"));
  if (!text) return { load1: 0, load5: 0, load15: 0, runningTasks: 0, totalTasks: 0 };
  const parts = text.trim().split(/\s+/);
  const [running, total] = (parts[3] || "0/0").split("/").map((n) => Number(n) || 0);
  return {
    load1: Number(parts[0]) || 0,
    load5: Number(parts[1]) || 0,
    load15: Number(parts[2]) || 0,
    runningTasks: running,
    totalTasks: total,
  };
}

export function readUptime(procRoot = "/proc") {
  const text = readText(path.join(procRoot, "uptime"));
  if (!text) return os.uptime();
  const n = Number(text.trim().split(/\s+/)[0]);
  return Number.isFinite(n) ? n : os.uptime();
}

export function readSystemLimits(procRoot = "/proc") {
  const fileNrRaw = readText(path.join(procRoot, "sys", "fs", "file-nr"));
  let systemOpenFds = null;
  let systemMaxFds = null;
  if (fileNrRaw) {
    const f = fileNrRaw.trim().split(/\s+/).map(Number);
    if (Number.isFinite(f[0])) systemOpenFds = f[0];
    if (Number.isFinite(f[2])) systemMaxFds = f[2];
  }

  const ptyNr = Number((readText(path.join(procRoot, "sys", "kernel", "pty", "nr")) || "").trim());
  const ptyMax = Number((readText(path.join(procRoot, "sys", "kernel", "pty", "max")) || "").trim());

  let processMaxFdsSoft = null;
  let processMaxFdsHard = null;
  const limitsRaw = readText(path.join(procRoot, "self", "limits"));
  if (limitsRaw) {
    for (const line of limitsRaw.split("\n")) {
      if (line.startsWith("Max open files")) {
        const rest = line.slice("Max open files".length).trim().split(/\s+/);
        processMaxFdsSoft = rest[0] === "unlimited" ? null : Number(rest[0]) || null;
        processMaxFdsHard = rest[1] === "unlimited" ? null : Number(rest[1]) || null;
        break;
      }
    }
  }

  return {
    systemOpenFds,
    systemMaxFds,
    processMaxFdsSoft,
    processMaxFdsHard,
    ptyCurrent: Number.isFinite(ptyNr) ? ptyNr : null,
    ptyMax: Number.isFinite(ptyMax) && ptyMax > 0 ? ptyMax : null,
  };
}

export function readNetDev(procRoot = "/proc") {
  const text = readText(path.join(procRoot, "net", "dev"));
  if (!text) return { interfaces: [], external: null, loopback: null };
  const interfaces = [];
  let extRx = 0, extTx = 0, extRxPkts = 0, extTxPkts = 0, extRxErr = 0, extTxErr = 0, extRxDrop = 0, extTxDrop = 0;
  let loopback = null;

  for (const line of text.split("\n").slice(2)) {
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const name = line.slice(0, colon).trim();
    const cols = line.slice(colon + 1).trim().split(/\s+/).map(Number);
    if (cols.length < 16) continue;
    const iface = {
      name,
      rxBytes: cols[0] || 0,
      rxPackets: cols[1] || 0,
      rxErrors: cols[2] || 0,
      rxDrops: cols[3] || 0,
      txBytes: cols[8] || 0,
      txPackets: cols[9] || 0,
      txErrors: cols[10] || 0,
      txDrops: cols[11] || 0,
    };
    interfaces.push(iface);
    if (name === "lo") {
      loopback = iface;
    } else {
      extRx += iface.rxBytes;
      extTx += iface.txBytes;
      extRxPkts += iface.rxPackets;
      extTxPkts += iface.txPackets;
      extRxErr += iface.rxErrors;
      extTxErr += iface.txErrors;
      extRxDrop += iface.rxDrops;
      extTxDrop += iface.txDrops;
    }
  }

  return {
    interfaces,
    external: {
      rxBytes: extRx,
      txBytes: extTx,
      rxPackets: extRxPkts,
      txPackets: extTxPkts,
      rxErrors: extRxErr,
      txErrors: extTxErr,
      rxDrops: extRxDrop,
      txDrops: extTxDrop,
    },
    loopback,
  };
}

function parseHexPort(addrPort) {
  const idx = addrPort.lastIndexOf(":");
  if (idx < 0) return 0;
  return parseInt(addrPort.slice(idx + 1), 16) || 0;
}

export function readTcpConnections(procRoot = "/proc", { gatewayPort = 3425, webPort = 3430 } = {}) {
  const states = {
    ESTABLISHED: 0,
    SYN_SENT: 0,
    SYN_RECV: 0,
    FIN_WAIT1: 0,
    FIN_WAIT2: 0,
    TIME_WAIT: 0,
    CLOSE: 0,
    CLOSE_WAIT: 0,
    LAST_ACK: 0,
    LISTEN: 0,
    CLOSING: 0,
    OTHER: 0,
  };
  let total = 0;
  let truncated = false;
  let inboundGateway = 0;
  let inboundWeb = 0;
  let outboundHttps = 0;
  let outboundOther = 0;
  const listeningPorts = new Set();

  for (const file of ["tcp", "tcp6"]) {
    const text = readText(path.join(procRoot, "net", file));
    if (!text) continue;
    const lines = text.split("\n");
    for (let i = 1; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line) continue;
      if (total >= MAX_TCP_LINES) {
        truncated = true;
        break;
      }
      const cols = line.split(/\s+/);
      if (cols.length < 4) continue;
      const localPort = parseHexPort(cols[1]);
      const remPort = parseHexPort(cols[2]);
      const stCode = cols[3].toUpperCase();
      const stName = TCP_STATES[stCode] || "OTHER";
      states[stName] = (states[stName] || 0) + 1;
      total++;

      if (stName === "LISTEN") {
        if (localPort > 0) listeningPorts.add(localPort);
      } else if (stName === "ESTABLISHED") {
        if (localPort === gatewayPort) inboundGateway++;
        else if (localPort === webPort) inboundWeb++;
        else if (remPort === 443 || remPort === 80) outboundHttps++;
        else if (remPort > 0) outboundOther++;
      }
    }
  }

  return {
    total,
    truncated,
    states,
    breakdown: {
      inboundGateway,
      inboundWeb,
      outboundHttps,
      outboundOther,
      listeningPorts: [...listeningPorts].sort((a, b) => a - b),
    },
  };
}

export function readDiskMounts(targets) {
  const out = [];
  if (typeof fs.statfsSync !== "function") return out;
  for (const item of targets) {
    try {
      if (!fs.existsSync(item.path)) continue;
      const st = fs.statfsSync(item.path);
      const bsize = Number(st.bsize || 4096);
      const totalBytes = Number(st.blocks || 0) * bsize;
      const availBytes = Number(st.bavail || 0) * bsize;
      const freeBytes = Number(st.bfree || 0) * bsize;
      const usedBytes = Math.max(0, totalBytes - freeBytes);
      out.push({
        label: item.label,
        path: item.path,
        totalBytes,
        usedBytes,
        availBytes,
        usedPct: totalBytes > 0 ? (usedBytes / totalBytes) * 100 : 0,
      });
    } catch {
      // Ignore unreadable mount
    }
  }
  return out;
}

function parseProcPidStat(text) {
  const open = text.indexOf("(");
  const close = text.lastIndexOf(")");
  if (open < 0 || close <= open) return null;
  const pid = Number(text.slice(0, open).trim());
  const comm = text.slice(open + 1, close);
  const rest = text.slice(close + 2).trim().split(/\s+/);
  // rest[0] = state (field 3), rest[1] = ppid (field 4),
  // rest[11] = utime (field 14), rest[12] = stime (field 15),
  // rest[17] = num_threads (field 20), rest[19] = starttime (field 22),
  // rest[21] = rss in pages (field 24)
  if (rest.length < 22) return null;
  return {
    pid,
    comm,
    state: rest[0],
    ppid: Number(rest[1]) || 0,
    utimeTicks: Number(rest[11]) || 0,
    stimeTicks: Number(rest[12]) || 0,
    threads: Number(rest[17]) || 1,
    startTicks: Number(rest[19]) || 0,
    rssPages: Number(rest[21]) || 0,
  };
}

function parseProcStatus(text) {
  if (!text) return {};
  const out = {};
  for (const line of text.split("\n")) {
    if (line.startsWith("VmRSS:")) out.rssBytes = (parseInt(line.slice(6), 10) || 0) * 1024;
    else if (line.startsWith("RssAnon:")) out.rssAnonBytes = (parseInt(line.slice(8), 10) || 0) * 1024;
    else if (line.startsWith("RssFile:")) out.rssFileBytes = (parseInt(line.slice(8), 10) || 0) * 1024;
    else if (line.startsWith("RssShmem:")) out.rssShmemBytes = (parseInt(line.slice(9), 10) || 0) * 1024;
    else if (line.startsWith("VmSwap:")) out.swapBytes = (parseInt(line.slice(7), 10) || 0) * 1024;
    else if (line.startsWith("Threads:")) out.threads = parseInt(line.slice(8), 10) || 1;
    else if (line.startsWith("Uid:")) out.uid = parseInt(line.slice(4), 10) || 0;
  }
  return out;
}

function parseSmapsRollup(text) {
  if (!text) return null;
  const out = {};
  for (const line of text.split("\n")) {
    if (line.startsWith("Pss:")) out.pssBytes = (parseInt(line.slice(4), 10) || 0) * 1024;
    else if (line.startsWith("Pss_Anon:")) out.pssAnonBytes = (parseInt(line.slice(9), 10) || 0) * 1024;
    else if (line.startsWith("Private_Dirty:")) out.privateDirtyBytes = (parseInt(line.slice(14), 10) || 0) * 1024;
    else if (line.startsWith("Rss:")) out.rssBytes = (parseInt(line.slice(4), 10) || 0) * 1024;
  }
  return out.pssBytes != null ? out : null;
}

function inspectPidFds(procRoot, pid) {
  const fdDir = path.join(procRoot, String(pid), "fd");
  let entries;
  try {
    entries = fs.readdirSync(fdDir);
  } catch {
    return { fdCount: null, ptyCount: 0, socketCount: 0, pipeCount: 0 };
  }
  const fdCount = entries.length;
  let ptyCount = 0;
  let socketCount = 0;
  let pipeCount = 0;
  const limit = Math.min(entries.length, MAX_FD_READLINK);
  for (let i = 0; i < limit; i++) {
    try {
      const target = fs.readlinkSync(path.join(fdDir, entries[i]));
      if (target.startsWith("/dev/pts/") || target === "/dev/ptmx") ptyCount++;
      else if (target.startsWith("socket:")) socketCount++;
      else if (target.startsWith("pipe:")) pipeCount++;
    } catch {
      // FD closed mid-scan
    }
  }
  return { fdCount, ptyCount, socketCount, pipeCount };
}

export function scanProcesses(procRoot = "/proc", opts = {}) {
  const clkTck = opts.clkTck || 100;
  const pageSize = opts.pageSize || 4096;
  const nowSec = opts.nowSec || Date.now() / 1000;
  const nowMs = opts.nowMs || Math.round(nowSec * 1000);
  const bootTimeSec = opts.bootTimeSec || 0;
  const detailed = opts.detailed !== false;
  const maxDetailPids = opts.maxDetailPids || 64;
  const detailCache = opts.detailCache instanceof Map ? opts.detailCache : null;
  const detailCacheTtlMs = opts.detailCacheTtlMs ?? 2500;

  let entries;
  try {
    entries = fs.readdirSync(procRoot);
  } catch {
    return [];
  }

  const procs = [];
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    const statRaw = readText(path.join(procRoot, name, "stat"));
    if (!statRaw) continue;
    const st = parseProcPidStat(statRaw);
    if (!st) continue;

    let cmdArgs = [];
    const cmdRaw = readText(path.join(procRoot, name, "cmdline"));
    if (cmdRaw) {
      cmdArgs = sanitizeCmdline(cmdRaw.split("\0").filter(Boolean));
    }

    const status = parseProcStatus(readText(path.join(procRoot, name, "status")));
    const rssBytes = status.rssBytes ?? st.rssPages * pageSize;
    const startedAtSec = bootTimeSec > 0 ? bootTimeSec + st.startTicks / clkTck : 0;
    const uptimeSec = startedAtSec > 0 ? Math.max(0, nowSec - startedAtSec) : 0;

    procs.push({
      pid,
      ppid: st.ppid,
      comm: st.comm,
      state: st.state,
      threads: status.threads ?? st.threads,
      uid: status.uid ?? null,
      cpuTicks: st.utimeTicks + st.stimeTicks,
      startTicks: st.startTicks,
      startedAtSec,
      uptimeSec,
      rssBytes,
      rssAnonBytes: status.rssAnonBytes ?? null,
      rssFileBytes: status.rssFileBytes ?? null,
      swapBytes: status.swapBytes ?? 0,
      pssBytes: null,
      fdCount: null,
      ptyCount: 0,
      socketCount: 0,
      pipeCount: 0,
      cwd: null,
      cmdline: cmdArgs.join(" ") || st.comm,
      args: cmdArgs,
      cpuPct: 0,
    });
  }

  if (detailed && procs.length > 0) {
    // Prioritize interesting Magpie/agy processes + largest RSS processes, bounded to maxDetailPids.
    const priority = [...procs].sort((a, b) => {
      const aInt = INTERESTING_COMM_RE.test(a.comm) || /\b(agy|tui-helper|mcp-helper|magpie)\b/i.test(a.cmdline) ? 1 : 0;
      const bInt = INTERESTING_COMM_RE.test(b.comm) || /\b(agy|tui-helper|mcp-helper|magpie)\b/i.test(b.cmdline) ? 1 : 0;
      if (aInt !== bInt) return bInt - aInt;
      return b.rssBytes - a.rssBytes;
    });
    const liveKeys = detailCache ? new Set(procs.map((p) => `${p.pid}:${p.startTicks}`)) : null;
    const limit = Math.min(priority.length, maxDetailPids);
    for (let i = 0; i < limit; i++) {
      const p = priority[i];
      const cacheKey = `${p.pid}:${p.startTicks}`;
      const cached = detailCache?.get(cacheKey);
      if (cached && nowMs - cached.at < detailCacheTtlMs) {
        p.pssBytes = cached.pssBytes;
        p.fdCount = cached.fdCount;
        p.ptyCount = cached.ptyCount;
        p.socketCount = cached.socketCount;
        p.pipeCount = cached.pipeCount;
        p.cwd = cached.cwd;
        continue;
      }
      const smaps = parseSmapsRollup(readText(path.join(procRoot, String(p.pid), "smaps_rollup")));
      if (smaps) {
        p.pssBytes = smaps.pssBytes;
      }
      const fds = inspectPidFds(procRoot, p.pid);
      p.fdCount = fds.fdCount;
      p.ptyCount = fds.ptyCount;
      p.socketCount = fds.socketCount;
      p.pipeCount = fds.pipeCount;
      try {
        p.cwd = fs.readlinkSync(path.join(procRoot, String(p.pid), "cwd"));
      } catch {
        // Ignore permission denied or exited
      }
      if (detailCache) {
        detailCache.set(cacheKey, {
          at: nowMs,
          pssBytes: p.pssBytes,
          fdCount: p.fdCount,
          ptyCount: p.ptyCount,
          socketCount: p.socketCount,
          pipeCount: p.pipeCount,
          cwd: p.cwd,
        });
      }
    }
    if (detailCache && liveKeys) {
      for (const k of detailCache.keys()) {
        if (!liveKeys.has(k)) detailCache.delete(k);
      }
    }
  }

  return procs;
}
