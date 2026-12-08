import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { readCgroup } from "../lib/cgroup.mjs";

function mkTempFixture() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "magpie-mon-cg-"));
}

function writeFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, "utf8");
  }
}

test("reads cgroup v2 20GiB container memory, working set, CPU quota, throttle, and pids", () => {
  const dir = mkTempFixture();
  try {
    const cgRoot = path.join(dir, "cgroup");
    const procRoot = path.join(dir, "proc");
    const GiB = 1024 ** 3;
    writeFiles(dir, {
      "proc/self/cgroup": "0::/\n",
      "cgroup/cgroup.controllers": "cpu memory pids\n",
      "cgroup/memory.max": String(20 * GiB) + "\n",
      "cgroup/memory.current": String(5 * GiB) + "\n",
      "cgroup/memory.peak": String(8 * GiB) + "\n",
      "cgroup/memory.stat": [
        `anon ${3 * GiB}`,
        `file ${1800 * 1024 * 1024}`,
        `inactive_file ${1 * GiB}`,
        `active_file ${800 * 1024 * 1024}`,
        `shmem ${64 * 1024 * 1024}`,
      ].join("\n") + "\n",
      "cgroup/memory.events": "low 0\nhigh 0\nmax 0\noom 1\noom_kill 1\n",
      "cgroup/cpu.max": "400000 100000\n",
      "cgroup/cpu.stat": "usage_usec 123456789\nuser_usec 100000000\nsystem_usec 23456789\nnr_periods 500\nnr_throttled 12\nthrottled_usec 90000\n",
      "cgroup/pids.current": "42\n",
      "cgroup/pids.max": "4096\n",
    });

    const cg = readCgroup({ cgroupRoot: cgRoot, procRoot, hostTotalBytes: 32 * GiB });
    assert.equal(cg.version, "v2");
    assert.equal(cg.memory.limitBytes, 20 * GiB);
    assert.equal(cg.memory.currentBytes, 5 * GiB);
    // WorkingSet = current (5GiB) - inactive_file (1GiB) = 4GiB
    assert.equal(cg.memory.workingSetBytes, 4 * GiB);
    assert.equal(cg.memory.peakBytes, 8 * GiB);
    assert.equal(cg.memory.anonBytes, 3 * GiB);
    assert.equal(cg.memory.oomKillCount, 1);
    assert.equal(cg.cpu.limitCores, 4);
    assert.equal(cg.cpu.usageUsec, 123456789);
    assert.equal(cg.cpu.nrThrottled, 12);
    assert.equal(cg.pids.current, 42);
    assert.equal(cg.pids.max, 4096);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("reads cgroup v1 nested kubepods path and treats max sentinel as unlimited", () => {
  const dir = mkTempFixture();
  try {
    const cgRoot = path.join(dir, "cgroup");
    const procRoot = path.join(dir, "proc");
    const GiB = 1024 ** 3;
    writeFiles(dir, {
      "proc/self/cgroup": [
        "10:memory:/kubepods/burstable/pod123",
        "6:cpu,cpuacct:/kubepods/burstable/pod123",
        "4:pids:/kubepods/burstable/pod123",
      ].join("\n") + "\n",
      "cgroup/memory/kubepods/burstable/pod123/memory.usage_in_bytes": String(6 * GiB) + "\n",
      "cgroup/memory/kubepods/burstable/pod123/memory.limit_in_bytes": "9223372036854771712\n",
      "cgroup/memory/kubepods/burstable/pod123/memory.max_usage_in_bytes": String(7 * GiB) + "\n",
      "cgroup/memory/kubepods/burstable/pod123/memory.stat": `total_rss ${4 * GiB}\ntotal_cache ${2 * GiB}\ntotal_inactive_file ${1 * GiB}\n`,
      "cgroup/memory/kubepods/burstable/pod123/memory.oom_control": "oom_kill_disable 0\nunder_oom 0\noom_kill 0\n",
      "cgroup/cpu,cpuacct/kubepods/burstable/pod123/cpu.cfs_quota_us": "200000\n",
      "cgroup/cpu,cpuacct/kubepods/burstable/pod123/cpu.cfs_period_us": "100000\n",
      "cgroup/cpu,cpuacct/kubepods/burstable/pod123/cpuacct.usage": "5000000000\n",
      "cgroup/cpu,cpuacct/kubepods/burstable/pod123/cpu.stat": "nr_periods 100\nnr_throttled 3\nthrottled_time 15000000\n",
      "cgroup/pids/kubepods/burstable/pod123/pids.current": "18\n",
      "cgroup/pids/kubepods/burstable/pod123/pids.max": "max\n",
    });

    const cg = readCgroup({ cgroupRoot: cgRoot, procRoot, hostTotalBytes: 32 * GiB });
    assert.equal(cg.version, "v1");
    assert.equal(cg.memory.limitBytes, null); // sentinel treated as unlimited
    assert.equal(cg.memory.workingSetBytes, 5 * GiB);
    assert.equal(cg.cpu.limitCores, 2);
    assert.equal(cg.cpu.usageUsec, 5_000_000);
    assert.equal(cg.cpu.nrThrottled, 3);
    assert.equal(cg.pids.current, 18);
    assert.equal(cg.pids.max, null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
