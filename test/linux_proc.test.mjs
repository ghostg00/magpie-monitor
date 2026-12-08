import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  readLoadAvg,
  readMemInfo,
  readNetDev,
  readProcStat,
  readSystemLimits,
  readTcpConnections,
  sanitizeCmdline,
  scanProcesses,
} from "../lib/linux_proc.mjs";

function mkProcFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-mon-proc-"));
  const write = (rel, content) => {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, "utf8");
  };

  write(
    "stat",
    [
      "cpu  1000 50 400 8000 100 0 50 0 0 0",
      "cpu0 500 25 200 4000 50 0 25 0 0 0",
      "cpu1 500 25 200 4000 50 0 25 0 0 0",
      "ctxt 99999",
      "btime 1700000000",
      "processes 1234",
    ].join("\n") + "\n"
  );
  write(
    "meminfo",
    [
      "MemTotal:       32768000 kB",
      "MemFree:        10000000 kB",
      "MemAvailable:   22000000 kB",
      "Buffers:         1000000 kB",
      "Cached:         11000000 kB",
      "SReclaimable:     500000 kB",
      "SwapTotal:             0 kB",
      "SwapFree:              0 kB",
    ].join("\n") + "\n"
  );
  write("loadavg", "1.45 1.12 0.88 2/310 999\n");
  write("sys/fs/file-nr", "3200\t0\t1048576\n");
  write("sys/kernel/pty/nr", "7\n");
  write("sys/kernel/pty/max", "4096\n");
  write(
    "self/limits",
    "Limit                     Soft Limit           Hard Limit           Units\nMax open files            65536                65536                files\n"
  );
  write(
    "net/dev",
    [
      "Inter-|   Receive                                                |  Transmit",
      " face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed",
      "    lo: 10000 100 0 0 0 0 0 0 10000 100 0 0 0 0 0 0",
      "  eth0: 52428800 40000 1 2 0 0 0 0 20971520 30000 0 0 0 0 0 0",
    ].join("\n") + "\n"
  );
  // 0D61 = 3425 (gateway), 0D66 = 3430 (web), 01BB = 443 (HTTPS)
  write(
    "net/tcp",
    [
      "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode",
      "   0: 00000000:0D61 00000000:0000 0A 00000000:00000000 00:00000000 00000000 65532 0 1001",
      "   1: 0A50CB3C:0D61 0A50C801:C350 01 00000000:00000000 00:00000000 00000000 65532 0 1002",
      "   2: 0A50CB3C:C351 08080808:01BB 01 00000000:00000000 00:00000000 00000000 65532 0 1003",
      "   3: 0A50CB3C:C352 08080808:01BB 08 00000000:00000000 00:00000000 00000000 65532 0 1004",
      "   4: 0A50CB3C:C353 08080808:01BB 06 00000000:00000000 00:00000000 00000000 65532 0 1005",
    ].join("\n") + "\n"
  );

  // Process 1: magpie, Process 10: tui-helper, Process 11: agy with parens/spaces test
  const mkStat = (pid, comm, state, ppid, utime, stime, threads, startTicks, rssPages) => {
    const fields = new Array(22).fill("0");
    fields[0] = state;
    fields[1] = String(ppid);
    fields[11] = String(utime);
    fields[12] = String(stime);
    fields[17] = String(threads);
    fields[19] = String(startTicks);
    fields[21] = String(rssPages);
    return `${pid} (${comm}) ${fields.join(" ")}\n`;
  };

  write("1/stat", mkStat(1, "magpie", "S", 0, 500, 120, 12, 100, 30000));
  write("1/cmdline", ["/magpie", "web", "--addr", "0.0.0.0:3430", "--gateway"].join("\u0000") + "\u0000");
  write("1/status", "VmRSS:\t  120000 kB\nRssAnon:\t  90000 kB\nThreads:\t12\nUid:\t65532\t65532\n");
  write("1/smaps_rollup", "Rss:\t  120000 kB\nPss:\t  115000 kB\n");

  write("10/stat", mkStat(10, "magpie", "S", 1, 20, 10, 4, 2000, 8000));
  write("10/cmdline", ["/magpie", "tui-helper"].join("\u0000") + "\u0000");
  write("10/status", "VmRSS:\t   32000 kB\nThreads:\t4\n");

  write("11/stat", mkStat(11, "agy", "S", 10, 900, 200, 18, 2100, 131072));
  write("11/cmdline", ["/usr/local/bin/agy", "--model", "gemini-4-neon", "--api-key=secret-xyz"].join("\u0000") + "\u0000");
  write("11/status", "VmRSS:\t  524288 kB\nThreads:\t18\n");
  write("11/smaps_rollup", "Rss:\t  524288 kB\nPss:\t  480000 kB\n");
  fs.mkdirSync(path.join(dir, "11", "fd"), { recursive: true });
  fs.symlinkSync("/dev/pts/3", path.join(dir, "11", "fd", "0"));
  fs.symlinkSync("socket:[12345]", path.join(dir, "11", "fd", "4"));
  fs.symlinkSync("/tmp/agy-tui-ab12cd", path.join(dir, "11", "cwd"));

  return dir;
}

test("reads /proc stat, meminfo, loadavg, limits, net/dev, net/tcp, and processes accurately", () => {
  const procRoot = mkProcFixture();
  try {
    const stat = readProcStat(procRoot);
    assert.equal(stat.coreCount, 2);
    assert.equal(stat.btime, 1700000000);
    assert.equal(stat.total.busy, 1500);

    const mem = readMemInfo(procRoot);
    assert.equal(mem.totalBytes, 32768000 * 1024);
    assert.equal(mem.availableBytes, 22000000 * 1024);

    const load = readLoadAvg(procRoot);
    assert.equal(load.load1, 1.45);
    assert.equal(load.totalTasks, 310);

    const lim = readSystemLimits(procRoot);
    assert.equal(lim.systemOpenFds, 3200);
    assert.equal(lim.ptyCurrent, 7);
    assert.equal(lim.ptyMax, 4096);
    assert.equal(lim.processMaxFdsSoft, 65536);

    const net = readNetDev(procRoot);
    assert.equal(net.external.rxBytes, 52428800);
    assert.equal(net.external.txBytes, 20971520);
    assert.equal(net.external.rxDrops, 2);

    const tcp = readTcpConnections(procRoot, { gatewayPort: 3425, webPort: 3430 });
    assert.equal(tcp.total, 5);
    assert.equal(tcp.states.LISTEN, 1);
    assert.equal(tcp.states.ESTABLISHED, 2);
    assert.equal(tcp.states.CLOSE_WAIT, 1);
    assert.equal(tcp.states.TIME_WAIT, 1);
    assert.equal(tcp.breakdown.inboundGateway, 1);
    assert.equal(tcp.breakdown.outboundHttps, 1);

    const procs = scanProcesses(procRoot, { bootTimeSec: 1700000000, nowSec: 1700001000, detailed: true });
    assert.equal(procs.length, 3);
    const agy = procs.find((p) => p.pid === 11);
    assert.ok(agy);
    assert.equal(agy.rssBytes, 524288 * 1024);
    assert.equal(agy.pssBytes, 480000 * 1024);
    assert.equal(agy.fdCount, 2);
    assert.equal(agy.ptyCount, 1);
    assert.equal(agy.socketCount, 1);
    assert.equal(agy.cwd, "/tmp/agy-tui-ab12cd");
    assert.ok(!agy.cmdline.includes("secret-xyz"), "secret flag must be sanitized");
    assert.ok(agy.cmdline.includes("--api-key=***"));
  } finally {
    fs.rmSync(procRoot, { recursive: true, force: true });
  }
});

test("sanitizeCmdline masks secret flag arguments", () => {
  const clean = sanitizeCmdline(["agy", "--token", "super-secret-123", "--api-key=abc999", "--model", "gemini"]);
  assert.deepEqual(clean, ["agy", "--token", "***", "--api-key=***", "--model", "gemini"]);
});
