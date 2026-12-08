// Structured, machine-readable telemetry & diagnostic reports designed for AI Agents
// and external observability/routing platforms (e.g., Model Prism / MCP clients).
// Strictly read-only, secret-free, and schema-versioned ("magpie-monitor.v1").

import { clamp, round } from "./format.mjs";

const MiB = 1024 * 1024;
const GiB = 1024 * MiB;

const VALID_SCOPES = new Set(["summary", "service", "agy", "infra", "quotas", "processes", "full"]);

function summarizeQuotas(quotas = []) {
  const list = Array.isArray(quotas) ? quotas : [];
  let tightCount = 0;
  let criticalCount = 0;
  let erroredCount = 0;
  const byProvider = new Map();
  const attention = [];

  for (const q of list) {
    const prov = q.provider || q.name || "unknown";
    let p = byProvider.get(prov);
    if (!p) {
      p = { provider: prov, name: q.name || prov, accounts: 0, healthy: 0, tight: 0, critical: 0, errored: 0 };
      byProvider.set(prov, p);
    }
    p.accounts++;

    const hasErr = Boolean(q.error);
    const minRem = q.minRemaining;
    if (hasErr) {
      erroredCount++;
      p.errored++;
      attention.push({ provider: prov, user: q.alias || q.user || q.kind || "default", status: "error", minRemainingPct: minRem, error: q.error });
    } else if (minRem != null && minRem < 15) {
      criticalCount++;
      tightCount++;
      p.critical++;
      p.tight++;
      attention.push({ provider: prov, user: q.alias || q.user || q.kind || "default", status: "critical", minRemainingPct: minRem });
    } else if (minRem != null && minRem < 30) {
      tightCount++;
      p.tight++;
      attention.push({ provider: prov, user: q.alias || q.user || q.kind || "default", status: "tight", minRemainingPct: minRem });
    } else {
      p.healthy++;
    }
  }

  attention.sort((a, b) => {
    const rank = { error: 0, critical: 1, tight: 2 };
    if (rank[a.status] !== rank[b.status]) return rank[a.status] - rank[b.status];
    return (a.minRemainingPct ?? 100) - (b.minRemainingPct ?? 100);
  });

  return {
    totalAccounts: list.length,
    healthyCount: Math.max(0, list.length - tightCount - erroredCount),
    tightCount,
    criticalCount,
    erroredCount,
    byProvider: [...byProvider.values()],
    attentionAccounts: attention.slice(0, 12),
  };
}

function summarizeInfra(snap) {
  const cap = snap.capacity || {};
  const limitB = cap.effectiveLimitBytes || 1;
  const wsB = cap.currentWorkingSetBytes || 0;
  const isContainer = Boolean(snap.meta?.isLinuxContainer && snap.pod?.memory?.limitBytes != null);
  const disks = snap.disks || [];
  const maxDiskPct = disks.reduce((m, d) => Math.max(m, Number(d.usedPct || 0)), 0);
  const tcp = snap.tcp?.states || {};

  return {
    scope: isContainer ? "container" : "host",
    memory: {
      workingSetBytes: wsB,
      limitBytes: limitB,
      usedPct: round((wsB / limitB) * 100, 1),
      anonBytes: isContainer ? snap.pod?.memory?.anonBytes ?? null : null,
      cacheBytes: isContainer ? snap.pod?.memory?.inactiveFileBytes ?? null : snap.host?.memory?.cachedBytes ?? null,
      oomKillCount: snap.pod?.memory?.oomKillCount || 0,
      splitBytes: snap.processes?.memorySplit || null,
    },
    cpu: {
      usedPct: isContainer ? snap.pod?.cpuPct ?? 0 : snap.host?.cpuPct ?? 0,
      coresUsed: snap.pod?.cpuCoresUsed ?? 0,
      limitCores: snap.pod?.cpuLimitCores ?? snap.host?.cpuCores ?? 1,
      hostCores: snap.host?.cpuCores ?? 1,
      throttleDeltaPct: snap.pod?.cpuThrottleDeltaPct || 0,
      load: snap.host?.load || null,
    },
    network: {
      rxBytesPerSec: snap.network?.rxBytesPerSec || 0,
      txBytesPerSec: snap.network?.txBytesPerSec || 0,
      tcpTotal: snap.tcp?.total || 0,
      tcpEstablished: tcp.ESTABLISHED || 0,
      tcpTimeWait: tcp.TIME_WAIT || 0,
      tcpCloseWait: tcp.CLOSE_WAIT || 0,
      tcpBreakdown: snap.tcp?.breakdown || null,
    },
    handles: {
      totalOpenFds: snap.processes?.totalOpenFds ?? null,
      maxFdsSoft: snap.limits?.processMaxFdsSoft ?? snap.limits?.systemMaxFds ?? null,
      ptyCurrent: snap.limits?.ptyCurrent ?? snap.processes?.agy?.totalPtyFds ?? null,
      ptyMax: snap.limits?.ptyMax ?? null,
      pidsCurrent: snap.pod?.pids?.current ?? snap.processes?.totalProcesses ?? null,
      pidsMax: snap.pod?.pids?.max ?? null,
    },
    disks: {
      maxUsedPct: round(maxDiskPct, 1),
      mounts: disks.map((d) => ({
        label: d.label,
        path: d.path,
        usedBytes: d.usedBytes,
        totalBytes: d.totalBytes,
        availBytes: d.availBytes,
        usedPct: round(d.usedPct, 1),
      })),
    },
  };
}

function summarizeService(snap) {
  const gw = snap.gateway || {};
  const core = snap.processes?.core || {};
  const quotasSummary = summarizeQuotas(gw.quotas);
  const plugins = Array.isArray(gw.plugins) ? gw.plugins : [];

  return {
    reachable: Boolean(gw.reachable),
    gatewayUrl: gw.gatewayUrl || "",
    info: gw.info || null,
    draining: Boolean(gw.info?.draining),
    coreProcesses: {
      magpie: core.magpie
        ? {
            pid: core.magpie.pid,
            rssBytes: core.magpie.rssBytes,
            cpuPct: core.magpie.cpuPct,
            threads: core.magpie.threads,
            fdCount: core.magpie.fdCount,
            uptimeSec: core.magpie.uptimeSec,
          }
        : null,
      bunHosts: (core.bunHosts || []).map((b) => ({
        pid: b.pid,
        comm: b.comm,
        runsMonitor: Boolean(b.runsMonitor),
        rssBytes: b.rssBytes,
        cpuPct: b.cpuPct,
        childCount: b.childCount,
        fdCount: b.fdCount,
        uptimeSec: b.uptimeSec,
      })),
      monitor: core.monitor || null,
    },
    plugins: {
      total: plugins.length,
      enabled: plugins.filter((p) => p.enabled).length,
      items: plugins,
    },
    concurrency: {
      inFlight: gw.requests || 0,
      waiting: gw.waiting || 0,
      toolsParked: gw.toolsParked || 0,
      activeCount: (gw.active || []).length,
      lanesCount: (gw.lanes || []).length,
      keyLanesCount: (gw.keyLanes || []).length,
    },
    accountsInventory: gw.accounts
      ? {
          total: gw.accounts.total,
          enabled: gw.accounts.enabled,
          disabled: gw.accounts.disabled,
          byProvider: gw.accounts.byProvider,
        }
      : null,
    quotasSummary,
    today: gw.today
      ? {
          requests: gw.today.requests,
          failed: gw.today.failed,
          retried: gw.today.retried,
          canceled: gw.today.canceled || 0,
          loops: gw.today.loops || 0,
          errorRatePct: gw.today.errorRatePct ?? (gw.today.requests > 0 ? round((gw.today.failed / gw.today.requests) * 100, 1) : 0),
          inputTokens: gw.today.inputTokens,
          outputTokens: gw.today.outputTokens,
          cacheReadTokens: gw.today.cacheReadTokens,
          cacheWriteTokens: gw.today.cacheWriteTokens,
          reasoningTokens: gw.today.reasoningTokens || 0,
          cacheHitPct: round(gw.today.cacheHitPct || 0, 1),
          costUsd: round(gw.today.costUsd || 0, 4),
          meanTtftMs: gw.today.meanTtftMs ?? null,
          outputTps: round(gw.today.outputTps || 0, 1),
          outputTpsIsFloor: Boolean(gw.today.outputTpsIsFloor),
          topModels: (gw.today.byModel || []).slice(0, 6),
          topProviders: (gw.today.byProvider || []).slice(0, 6),
        }
      : null,
    recentRouting: gw.recentLedger
      ? {
          totalToday: gw.recentLedger.totalToday,
          sampledCount: gw.recentLedger.sampledCount,
          failedCount: gw.recentLedger.failedCount,
          retriedCount: gw.recentLedger.retriedCount,
          statusCounts: gw.recentLedger.statusCounts,
          modelSpeeds: (gw.recentLedger.modelSpeeds || []).slice(0, 8),
        }
      : null,
    liveRoutes: gw.routing || null,
  };
}

function summarizeAgy(snap) {
  const agy = snap.processes?.agy || {};
  const cap = snap.capacity || {};
  return {
    activeSessions: agy.sessionCount || 0,
    activeProcesses: agy.processCount || 0,
    totalRssBytes: agy.totalRssBytes || 0,
    totalCpuPct: agy.totalCpuPct || 0,
    longestSessionSec: agy.longestSessionSec || 0,
    byStatus: agy.byStatus || {},
    completedObservedCount: agy.completedObservedCount || 0,
    liveMemoryStats: agy.liveMemoryStats || null,
    historicalPeakStats: agy.historicalPeakStats || null,
    capacity: {
      safeMemoryPct: cap.safeMemoryPct,
      basisSource: cap.basisSource,
      sampleCount: cap.sampleCount,
      basisAvgBytes: cap.basisAvgBytes,
      basisP90Bytes: cap.basisP90Bytes,
      additionalAvg: cap.additionalAvg,
      additionalP90: cap.additionalP90,
      theoreticalTotalAvg: cap.theoreticalTotalAvg,
      theoreticalTotalP90: cap.theoreticalTotalP90,
      limitingFactor: cap.limitingFactor,
    },
    topGrowthSessions: (agy.leaderboard || []).slice(0, 5),
    storage: snap.agyStorage || null,
  };
}

export function buildAgentTelemetry(snapshot, history = [], { scope = "summary", includeHistory = false } = {}) {
  const normScope = VALID_SCOPES.has(scope) ? scope : "summary";
  const base = {
    schemaVersion: "magpie-monitor.v1",
    scope: normScope,
    ts: snapshot.ts,
    isoTime: new Date(snapshot.ts).toISOString(),
    monitorVersion: snapshot.version,
    sampleMs: snapshot.sampleMs,
    node: {
      hostname: snapshot.meta?.hostname || "",
      platform: snapshot.meta?.platform || "",
      arch: snapshot.meta?.arch || "",
      kernel: snapshot.meta?.kernel || "",
      uptimeSec: snapshot.meta?.uptimeSec || 0,
      cgroupVersion: snapshot.meta?.cgroupVersion || "none",
      isContainer: Boolean(snapshot.meta?.isLinuxContainer),
    },
    health: snapshot.health || "healthy",
    alerts: snapshot.alerts || [],
  };

  if (normScope === "summary") {
    base.infra = summarizeInfra(snapshot);
    base.service = summarizeService(snapshot);
    base.agy = summarizeAgy(snapshot);
  } else if (normScope === "infra") {
    base.infra = summarizeInfra(snapshot);
    base.pod = snapshot.pod;
    base.host = snapshot.host;
    base.limits = snapshot.limits;
    base.network = snapshot.network;
    base.tcp = snapshot.tcp;
    base.disks = snapshot.disks;
  } else if (normScope === "service") {
    base.service = summarizeService(snapshot);
    base.gateway = snapshot.gateway;
  } else if (normScope === "quotas") {
    base.quotasSummary = summarizeQuotas(snapshot.gateway?.quotas);
    base.quotas = snapshot.gateway?.quotas || [];
    base.accounts = snapshot.gateway?.accounts || null;
  } else if (normScope === "agy") {
    base.agy = {
      ...summarizeAgy(snapshot),
      sessions: snapshot.processes?.agy?.sessions || [],
      leaderboard: snapshot.processes?.agy?.leaderboard || [],
      poolReference: snapshot.processes?.agy?.poolReference || null,
    };
  } else if (normScope === "processes") {
    base.processes = {
      totalProcesses: snapshot.processes?.totalProcesses || 0,
      totalZombies: snapshot.processes?.totalZombies || 0,
      totalOpenFds: snapshot.processes?.totalOpenFds ?? null,
      memorySplit: snapshot.processes?.memorySplit || null,
      core: snapshot.processes?.core || null,
      topProcesses: snapshot.processes?.topProcesses || [],
    };
  } else {
    // full
    base.infra = summarizeInfra(snapshot);
    base.service = summarizeService(snapshot);
    base.agy = summarizeAgy(snapshot);
    base.snapshot = snapshot;
  }

  if (includeHistory) {
    base.history = Array.isArray(history) ? history.slice(-120) : [];
  }
  return base;
}

export function buildAgentDiagnosis(snapshot, { safeMemoryPct } = {}) {
  const infra = summarizeInfra(snapshot);
  const service = summarizeService(snapshot);
  const agy = summarizeAgy(snapshot);
  const findings = [];
  const recommendations = [];

  let penalty = 0;
  const addFinding = (severity, category, code, title, detail, rec = "") => {
    findings.push({ severity, category, code, title, detail });
    if (rec && !recommendations.includes(rec)) recommendations.push(rec);
    if (severity === "critical") penalty += 30;
    else if (severity === "warn") penalty += 12;
  };

  for (const a of snapshot.alerts || []) {
    addFinding(a.level === "critical" ? "critical" : "warn", "alert", a.code || "alert", a.title, a.detail);
  }

  if (service.draining) {
    addFinding(
      "critical",
      "service",
      "gateway_draining",
      "Magpie 网关正在优雅下线 (draining)",
      "当前节点 /v1 返回 draining=true，负载均衡将停止分配新流量。",
      "等待在途请求结束后确认 Pod 滚动更新状态，暂勿向该节点派发新任务。"
    );
  }

  if (!service.reachable) {
    addFinding(
      "critical",
      "service",
      "gateway_unreachable",
      "Magpie 本机网关接口不可达",
      `无法访问 ${service.gatewayUrl || "127.0.0.1:3425"}/v1/magpie/concurrency。`,
      "检查 magpie 主进程是否存活以及端口/网关配置是否一致。"
    );
  }

  if (service.quotasSummary.erroredCount > 0) {
    addFinding(
      "warn",
      "quotas",
      "quota_accounts_errored",
      `${service.quotasSummary.erroredCount} 个账号额度状态异常`,
      service.quotasSummary.attentionAccounts
        .filter((x) => x.status === "error")
        .slice(0, 3)
        .map((x) => `${x.provider}/${x.user}: ${x.error}`)
        .join("; "),
      "在 Magpie 供应商页面检查异常账号的登录态或配额状态。"
    );
  }

  if (service.quotasSummary.criticalCount > 0) {
    addFinding(
      "warn",
      "quotas",
      "quota_accounts_critical",
      `${service.quotasSummary.criticalCount} 个账号剩余额度低于 15%`,
      service.quotasSummary.attentionAccounts
        .filter((x) => x.status === "critical")
        .slice(0, 3)
        .map((x) => `${x.provider}/${x.user} (${x.minRemainingPct}%)`)
        .join(", "),
      "优先将流量路由至剩余额度充裕的账号或补充备用账号。"
    );
  }

  if (service.today && service.today.requests >= 5 && service.today.errorRatePct >= 15) {
    addFinding(
      "warn",
      "routing",
      "high_error_rate",
      `今日网关请求失败率偏高 (${service.today.errorRatePct}%)`,
      `今日共 ${service.today.requests} 次请求，失败 ${service.today.failed} 次，重试 ${service.today.retried} 次。`,
      "检查 recentRouting.statusCounts 与 recentRequests 中的上游错误码（如 429/5xx）。"
    );
  }

  const leaky = (snapshot.processes?.agy?.leaderboard || []).filter((x) => x.growthBytes >= 200 * MiB);
  if (leaky.length > 0) {
    addFinding(
      "warn",
      "agy",
      "agy_high_mem_growth",
      `发现 ${leaky.length} 条高内存增长 agy 会话 (≥200 MiB)`,
      `最高净增长 +${round(leaky[0].growthBytes / MiB, 0)} MiB，峰值 ${round(leaky[0].peakRssBytes / MiB, 0)} MiB (${leaky[0].mode} PID ${leaky[0].rootPid})。`,
      "关注长会话内存增长趋势，必要时缩短会话复用时长或提高容器内存限额。"
    );
  }

  const effSafePct = clamp(Number(safeMemoryPct) || agy.capacity.safeMemoryPct || 85, 50, 95);
  const limitBytes = infra.memory.limitBytes || 1;
  const safeLimit = limitBytes * (effSafePct / 100);
  const remainingSafe = Math.max(0, safeLimit - infra.memory.workingSetBytes);
  const basisAvg = agy.capacity.basisAvgBytes || 512 * MiB;
  const additionalAvg = Math.floor(remainingSafe / basisAvg);

  const hasCritical = findings.some((f) => f.severity === "critical");
  const hasWarn = findings.some((f) => f.severity === "warn");
  const verdict = hasCritical ? "critical" : hasWarn ? "degraded" : "healthy";
  const healthScore = clamp(100 - penalty, 0, 100);

  const memGiB = round(infra.memory.workingSetBytes / GiB, 2);
  const limGiB = round(limitBytes / GiB, 1);
  const summary =
    `节点 ${snapshot.meta?.hostname || "local"} 状态 ${verdict}（评分 ${healthScore}/100）：` +
    `内存 ${memGiB}/${limGiB} GiB (${infra.memory.usedPct}%)，CPU ${infra.cpu.usedPct}%，` +
    `Magpie ${service.info?.version ? "v" + service.info.version + " " : ""}在途 ${service.concurrency.inFlight} / 今日 ${service.today?.requests ?? 0} 请求，` +
    `agy 活跃 ${agy.activeSessions} 会话，按 ${effSafePct}% 安全水位预计还可新开 +${additionalAvg} 并发。`;

  if (recommendations.length === 0) {
    recommendations.push("当前节点资源与服务状态均健康，可正常承接新流量。");
  }

  return {
    schemaVersion: "magpie-monitor.v1",
    ts: snapshot.ts,
    isoTime: new Date(snapshot.ts).toISOString(),
    node: snapshot.meta?.hostname || "",
    verdict,
    healthScore,
    summary,
    findings,
    capacity: {
      safeMemoryPct: effSafePct,
      currentWorkingSetBytes: infra.memory.workingSetBytes,
      effectiveLimitBytes: limitBytes,
      remainingSafeBytes: Math.round(remainingSafe),
      basisAvgBytes: basisAvg,
      estimatedAdditionalSessions: additionalAvg,
      limitingFactor: agy.capacity.limitingFactor || "memory",
    },
    serviceHealth: {
      reachable: service.reachable,
      version: service.info?.version || "",
      draining: service.draining,
      inFlight: service.concurrency.inFlight,
      todayRequests: service.today?.requests ?? 0,
      todayErrorRatePct: service.today?.errorRatePct ?? 0,
      cacheHitPct: service.today?.cacheHitPct ?? 0,
      meanTtftMs: service.today?.meanTtftMs ?? null,
      accountsTotal: service.accountsInventory?.total ?? service.quotasSummary.totalAccounts,
      accountsEnabled: service.accountsInventory?.enabled ?? service.quotasSummary.totalAccounts,
      quotasTight: service.quotasSummary.tightCount,
      quotasErrored: service.quotasSummary.erroredCount,
    },
    recommendations,
  };
}
