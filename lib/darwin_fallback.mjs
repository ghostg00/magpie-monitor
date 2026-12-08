// Local macOS / non-Linux fallback collector so developers can preview the dashboard on macOS.
// On Linux/K8s Pods this file is never invoked — linux_proc.mjs reads /proc & cgroup directly with zero forks.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";

function parseElapsedToSec(etime) {
  // Formats: [[dd-]hh:]mm:ss
  const s = String(etime || "").trim();
  if (!s) return 0;
  let days = 0;
  let rest = s;
  if (s.includes("-")) {
    const [d, r] = s.split("-");
    days = Number(d) || 0;
    rest = r;
  }
  const parts = rest.split(":").map((n) => Number(n) || 0);
  if (parts.length === 3) return days * 86400 + parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return days * 86400 + parts[0] * 60 + parts[1];
  return days * 86400 + (parts[0] || 0);
}

export function collectDarwinSnapshot({ diskTargets = [], detailed = true } = {}) {
  const cpus = os.cpus() || [];
  const totalMem = os.totalmem();
  const freeMem = os.freemem();
  const usedMem = Math.max(0, totalMem - freeMem);
  const [load1, load5, load15] = os.loadavg();

  const processes = [];
  if (detailed) {
    try {
      const raw = execFileSync("ps", ["-axo", "pid=,ppid=,stat=,%cpu=,rss=,etime=,comm=,args="], {
        encoding: "utf8",
        timeout: 2000,
        maxBuffer: 4 * 1024 * 1024,
      });
      for (const line of raw.split("\n")) {
        const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+([\d.]+)\s+(\d+)\s+(\S+)\s+(\S+)\s*(.*)$/.exec(line);
        if (!m) continue;
        const pid = Number(m[1]);
        const ppid = Number(m[2]);
        const state = m[3][0] || "S";
        const cpuPct = Number(m[4]) || 0;
        const rssBytes = (Number(m[5]) || 0) * 1024;
        const uptimeSec = parseElapsedToSec(m[6]);
        const comm = m[7].split("/").pop() || m[7];
        const cmdline = (m[8] || m[7]).slice(0, 260);
        processes.push({
          pid,
          ppid,
          comm,
          state,
          threads: 1,
          uid: null,
          cpuTicks: 0,
          startTicks: Math.round(Date.now() / 1000 - uptimeSec),
          startedAtSec: Math.round(Date.now() / 1000 - uptimeSec),
          uptimeSec,
          rssBytes,
          rssAnonBytes: null,
          rssFileBytes: null,
          swapBytes: 0,
          pssBytes: null,
          fdCount: null,
          ptyCount: 0,
          socketCount: 0,
          pipeCount: 0,
          cwd: null,
          cmdline,
          args: cmdline.split(/\s+/),
          cpuPct,
        });
      }
    } catch {
      // Ignore ps failure on restricted hosts
    }
  }

  const disks = [];
  if (typeof fs.statfsSync === "function") {
    for (const item of diskTargets) {
      try {
        if (!fs.existsSync(item.path)) continue;
        const st = fs.statfsSync(item.path);
        const bsize = Number(st.bsize || 4096);
        const totalBytes = Number(st.blocks || 0) * bsize;
        const availBytes = Number(st.bavail || 0) * bsize;
        const freeBytes = Number(st.bfree || 0) * bsize;
        const usedBytes = Math.max(0, totalBytes - freeBytes);
        disks.push({
          label: item.label,
          path: item.path,
          totalBytes,
          usedBytes,
          availBytes,
          usedPct: totalBytes > 0 ? (usedBytes / totalBytes) * 100 : 0,
        });
      } catch {
        // Ignore
      }
    }
  }

  let totalCpuPct = 0;
  for (const p of processes) totalCpuPct += p.cpuPct;
  const hostCpuPct = cpus.length > 0 ? Math.min(100, totalCpuPct / cpus.length) : 0;

  return {
    platform: process.platform,
    hostname: os.hostname(),
    kernel: os.release(),
    arch: os.arch(),
    uptimeSec: os.uptime(),
    host: {
      cpuCores: cpus.length || 1,
      cpuPct: hostCpuPct,
      load: { load1, load5, load15, runningTasks: 0, totalTasks: processes.length },
      memory: {
        totalBytes: totalMem,
        freeBytes: freeMem,
        availableBytes: freeMem,
        usedBytes: usedMem,
        buffersBytes: 0,
        cachedBytes: 0,
        swapTotalBytes: 0,
        swapFreeBytes: 0,
        swapUsedBytes: 0,
        dirtyBytes: 0,
      },
    },
    cgroup: {
      version: "none",
      path: null,
      memory: {
        limitBytes: null,
        highBytes: null,
        currentBytes: usedMem,
        workingSetBytes: usedMem,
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
      pids: { current: processes.length, max: null },
    },
    podCpuPct: hostCpuPct,
    podCpuCoresUsed: (hostCpuPct / 100) * (cpus.length || 1),
    limits: {
      systemOpenFds: null,
      systemMaxFds: null,
      processMaxFdsSoft: null,
      processMaxFdsHard: null,
      ptyCurrent: null,
      ptyMax: null,
    },
    network: {
      rxBytesPerSec: 0,
      txBytesPerSec: 0,
      totalRxBytes: 0,
      totalTxBytes: 0,
      rxErrors: 0,
      txErrors: 0,
      rxDrops: 0,
      txDrops: 0,
      interfaces: [],
    },
    tcp: {
      total: 0,
      truncated: false,
      states: { ESTABLISHED: 0, TIME_WAIT: 0, CLOSE_WAIT: 0, LISTEN: 0, SYN_SENT: 0, SYN_RECV: 0 },
      breakdown: { inboundGateway: 0, inboundWeb: 0, outboundHttps: 0, outboundOther: 0, listeningPorts: [] },
    },
    disks,
    processes,
  };
}
