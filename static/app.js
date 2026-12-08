// Magpie Monitor zero-dependency frontend SPA.
// Structured in 4 clean layers:
//   1) Server / Container Infrastructure Overview
//   2) Magpie Service Runtime & Per-Account Quotas (?kept=1)
//   3) Specialized Subprocess Module: Antigravity (agy) — Capacity Estimator, Session Tree & Growth Leaderboard
//   4) Global Top Processes Table

(() => {
  const state = {
    snapshot: window.__INIT__?.snapshot || null,
    history: window.__INIT__?.history || [],
    intervalMs: 2000,
    timer: null,
    streamAbort: null,
    reconnectTimer: null,
    sseRetryTimer: null,
    streamMode: "connecting", // "live" | "connecting" | "polling" | "paused"
    streamFailCount: 0,
    streamGen: 0,
    fetching: false,
    safePct: 85,
    overrideSessionMb: 0,
    rightChartTab: "cpu",
    quotaProvider: "all",
    quotaTightOnly: false,
    agyModuleTab: "tree", // "tree" | "leaderboard" | "hygiene"
    agyFilter: "all",
    leaderboardSort: "growth", // "growth" | "peak" | "duration"
    expandedSessions: new Set(),
    procSearch: "",
    procRole: "all",
    procSort: "rss",
    drawerOpen: false,
    drawerTab: "service", // "service" | "net" | "infra" | "agy" | "procs" | "agent"
    agentScope: "diagnose",
    agentJsonText: "",
    lastAgentFetchAt: 0,
  };

  // ---- Theme init (respects ?theme=dark|light from Magpie bridge) ----
  const qs = new URLSearchParams(location.search);
  const urlTheme = qs.get("theme");
  const initTheme =
    urlTheme === "light" || urlTheme === "dark"
      ? urlTheme
      : window.matchMedia && window.matchMedia("(prefers-color-scheme: light)").matches
        ? "light"
        : "dark";
  document.documentElement.setAttribute("data-theme", initTheme);

  // ---- Formatters ----
  const esc = (s) =>
    String(s ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");

  function fmtBytes(b, digits = 1) {
    const n = Number(b);
    if (!Number.isFinite(n) || n < 0) return "--";
    if (n === 0) return "0 B";
    const units = ["B", "KiB", "MiB", "GiB", "TiB"];
    let idx = 0;
    let v = n;
    while (v >= 1024 && idx < units.length - 1) {
      v /= 1024;
      idx++;
    }
    const d = idx === 0 ? 0 : v >= 100 ? 0 : digits;
    return `${v.toFixed(d)} ${units[idx]}`;
  }

  function fmtSignedBytes(b) {
    const n = Number(b);
    if (!Number.isFinite(n)) return "--";
    if (Math.abs(n) < 1024 * 1024) return "±0 MiB";
    return (n > 0 ? "+" : "-") + fmtBytes(Math.abs(n), 1);
  }

  function fmtRate(bps) {
    const n = Number(bps);
    if (!Number.isFinite(n) || n < 0) return "--";
    if (n < 1024) return `${Math.round(n)} B/s`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB/s`;
    return `${(n / (1024 * 1024)).toFixed(2)} MB/s`;
  }

  function fmtDuration(sec) {
    const s = Math.max(0, Math.floor(Number(sec) || 0));
    if (s < 60) return `${s}s`;
    if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    if (h < 24) return `${h}h ${m}m`;
    return `${Math.floor(h / 24)}d ${h % 24}h`;
  }

  function fmtRelativeTime(iso, mode = "until") {
    if (!iso) return "";
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) return "";
    const diffSec = Math.round((mode === "until" ? ms - Date.now() : Date.now() - ms) / 1000);
    if (mode === "until") {
      if (diffSec <= 0) return "即将重置";
      return `${fmtDuration(diffSec)} 后重置`;
    }
    if (diffSec < 60) return "刚刚";
    return `${fmtDuration(diffSec)} 前`;
  }

  function fmtCompactNum(n) {
    const v = Number(n) || 0;
    if (v >= 1e9) return (v / 1e9).toFixed(2) + "B";
    if (v >= 1e6) return (v / 1e6).toFixed(2) + "M";
    if (v >= 1e3) return (v / 1e3).toFixed(1) + "K";
    return String(Math.round(v));
  }

  function fmtClock(ts) {
    const d = new Date(ts);
    const pad = (x) => String(x).padStart(2, "0");
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }

  const $ = (id) => document.getElementById(id);

  // Skip redundant innerHTML mutations so unchanged cards/tables never flicker or drop clicks during 1s/2s live updates.
  const htmlCache = new WeakMap();
  function setHtml(el, html) {
    if (!el) return;
    if (htmlCache.get(el) === html) return;
    htmlCache.set(el, html);
    el.innerHTML = html;
  }

  // ---- Sparkline & HiDPI SVG Charts ----
  function renderSparkline(container, values, colorVar, maxVal = 100) {
    if (!container) return;
    if (!values || values.length < 2) {
      setHtml(container, `<div class="muted-sm" style="padding-top:12px">等待下一次采样绘制曲线…</div>`);
      return;
    }
    const w = 280;
    const h = 42;
    const top = Math.max(maxVal, ...values, 1);
    const pts = values.map((v, i) => [(i / (values.length - 1)) * w, h - 3 - (Math.max(0, v) / top) * (h - 6)]);
    const dLine = pts.map(([x, y], i) => `${i === 0 ? "M" : "L"}${x.toFixed(1)},${y.toFixed(1)}`).join(" ");
    const dArea = `${dLine} L${w},${h} L0,${h} Z`;
    const gradId = `spk_${container.id || "g"}`;
    setHtml(
      container,
      `<svg viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" style="width:100%;height:100%;display:block">
        <defs><linearGradient id="${gradId}" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="var(${colorVar})" stop-opacity="0.32"/><stop offset="100%" stop-color="var(${colorVar})" stop-opacity="0.02"/></linearGradient></defs>
        <path d="${dArea}" fill="url(#${gradId})"/>
        <path d="${dLine}" fill="none" stroke="var(${colorVar})" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>
      </svg>`
    );
  }

  function renderMultiLineChart(container, history, opts) {
    if (!container) return;
    const { series, yMax, yFmt, threshold, emptyMsg } = opts;
    if (!history || history.length < 2) {
      container.innerHTML = `<div class="empty-state"><strong>正在积累趋势曲线…</strong><span>${esc(emptyMsg || "收集 2 个以上采样点后自动展示")}</span></div>`;
      return;
    }

    const W = 640;
    const H = 196;
    const padL = 54;
    const padR = 14;
    const padT = 12;
    const padB = 24;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;

    let maxV = yMax || 0;
    for (const s of series) {
      for (const pt of history) {
        const v = Number(s.get(pt)) || 0;
        if (v > maxV) maxV = v;
      }
    }
    if (threshold && threshold.value > maxV) maxV = threshold.value;
    if (maxV <= 0) maxV = 1;
    if (!opts.exactYMax) maxV *= 1.08;

    const xOf = (i) => padL + (i / (history.length - 1)) * plotW;
    const yOf = (v) => padT + plotH - (Math.max(0, v) / maxV) * plotH;

    let gridSvg = "";
    for (let t = 0; t <= 3; t++) {
      const val = (maxV * t) / 3;
      const y = yOf(val);
      gridSvg += `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" stroke="var(--border)" stroke-dasharray="${t === 0 ? "" : "3 4"}" stroke-width="1"/>`;
      gridSvg += `<text x="${padL - 7}" y="${(y + 3.5).toFixed(1)}" text-anchor="end" fill="var(--muted)" font-size="10" font-family="var(--mono)">${esc(yFmt(val))}</text>`;
    }

    const xIndices = [0, Math.floor((history.length - 1) / 2), history.length - 1];
    for (const idx of xIndices) {
      const x = xOf(idx);
      const anchor = idx === 0 ? "start" : idx === history.length - 1 ? "end" : "middle";
      gridSvg += `<text x="${x.toFixed(1)}" y="${H - 5}" text-anchor="${anchor}" fill="var(--muted)" font-size="10" font-family="var(--mono)">${fmtClock(history[idx].ts)}</text>`;
    }

    let threshSvg = "";
    if (threshold && threshold.value > 0 && threshold.value <= maxV) {
      const ty = yOf(threshold.value);
      threshSvg = `
        <line x1="${padL}" y1="${ty.toFixed(1)}" x2="${W - padR}" y2="${ty.toFixed(1)}" stroke="var(--amber)" stroke-width="1.3" stroke-dasharray="5 4" opacity="0.85"/>
        <text x="${W - padR - 4}" y="${(ty - 4).toFixed(1)}" text-anchor="end" fill="var(--amber)" font-size="10" font-family="var(--mono)">${esc(threshold.label)}</text>`;
    }

    let defsSvg = "";
    let linesSvg = "";
    series.forEach((s, sIdx) => {
      const coords = history.map((pt, i) => [xOf(i), yOf(Number(s.get(pt)) || 0)]);
      const dLine = coords.map(([x, y], i) => `${i === 0 ? "M" : "L"}${x.toFixed(1)},${y.toFixed(1)}`).join(" ");
      if (s.area) {
        const gid = `cg_${container.id || "c"}_${sIdx}`;
        defsSvg += `<linearGradient id="${gid}" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="var(${s.color})" stop-opacity="0.28"/><stop offset="100%" stop-color="var(${s.color})" stop-opacity="0.01"/></linearGradient>`;
        const dArea = `${dLine} L${coords[coords.length - 1][0].toFixed(1)},${(padT + plotH).toFixed(1)} L${coords[0][0].toFixed(1)},${(padT + plotH).toFixed(1)} Z`;
        linesSvg += `<path d="${dArea}" fill="url(#${gid})"/>`;
      }
      linesSvg += `<path d="${dLine}" fill="none" stroke="var(${s.color})" stroke-width="${s.width || 2}" stroke-linejoin="round" stroke-linecap="round"/>`;
    });

    container.innerHTML = `
      <svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">
        <defs>${defsSvg}</defs>
        ${gridSvg}
        ${threshSvg}
        ${linesSvg}
        <line class="hover-line" x1="0" y1="${padT}" x2="0" y2="${padT + plotH}" stroke="var(--border-strong)" stroke-width="1" style="display:none"/>
        <rect class="hit-area" x="${padL}" y="${padT}" width="${plotW}" height="${plotH}" fill="transparent" style="cursor:crosshair"/>
      </svg>
      <div class="chart-tooltip hidden"></div>`;

    const svg = container.querySelector("svg");
    const hit = container.querySelector(".hit-area");
    const hLine = container.querySelector(".hover-line");
    const tip = container.querySelector(".chart-tooltip");
    if (!hit || !tip || !hLine) return;

    hit.addEventListener("mousemove", (ev) => {
      const rect = svg.getBoundingClientRect();
      const relX = ((ev.clientX - rect.left) / rect.width) * W;
      const ratio = Math.min(1, Math.max(0, (relX - padL) / plotW));
      const idx = Math.round(ratio * (history.length - 1));
      const pt = history[idx];
      const cx = xOf(idx);
      hLine.setAttribute("x1", cx.toFixed(1));
      hLine.setAttribute("x2", cx.toFixed(1));
      hLine.style.display = "";

      const rows = series
        .map(
          (s) =>
            `<div style="display:flex;justify-content:space-between;gap:12px"><span class="lg-item"><i class="dot" style="background:var(${s.color})"></i>${esc(s.label)}</span><strong class="mono">${esc(yFmt(Number(s.get(pt)) || 0))}</strong></div>`
        )
        .join("");
      const extra = pt.agySessions != null ? `<div class="muted-sm mono" style="margin-top:3px;border-top:1px solid var(--border);padding-top:3px">agy 会话: ${pt.agySessions} · 子进程: ${pt.agyProcs}</div>` : "";
      tip.innerHTML = `<div class="mono muted-sm" style="margin-bottom:3px">${fmtClock(pt.ts)}</div>${rows}${extra}`;
      tip.classList.remove("hidden");
      const flipLeft = ratio > 0.62;
      tip.style.left = flipLeft ? "auto" : "12px";
      tip.style.right = flipLeft ? "12px" : "auto";
    });
    hit.addEventListener("mouseleave", () => {
      hLine.style.display = "none";
      tip.classList.add("hidden");
    });
  }

  function computeClientEstimate(cap) {
    const safePct = state.safePct;
    const safeLimit = cap.effectiveLimitBytes * (safePct / 100);
    const remainingSafe = Math.max(0, safeLimit - cap.currentWorkingSetBytes);
    const totalForAgy = Math.max(0, safeLimit - cap.baseOverheadBytes);

    const isManual = state.overrideSessionMb > 0;
    const basisAvg = isManual ? state.overrideSessionMb * 1024 * 1024 : cap.basisAvgBytes;
    const basisP90 = isManual ? Math.round(basisAvg * 1.25) : cap.basisP90Bytes;

    let addAvg = basisAvg > 0 ? Math.floor(remainingSafe / basisAvg) : 0;
    let addP90 = basisP90 > 0 ? Math.floor(remainingSafe / basisP90) : 0;
    const totAvg = basisAvg > 0 ? Math.floor(totalForAgy / basisAvg) : 0;
    const totP90 = basisP90 > 0 ? Math.floor(totalForAgy / basisP90) : 0;

    let limiting = "memory";
    if (cap.ptyAdditional != null && cap.ptyAdditional < addAvg) {
      addAvg = cap.ptyAdditional;
      limiting = "pty";
    }
    if (cap.pidsAdditional != null && cap.pidsAdditional < addAvg) {
      addAvg = cap.pidsAdditional;
      limiting = "pids";
    }
    if (cap.ptyAdditional != null && cap.ptyAdditional < addP90) addP90 = cap.ptyAdditional;
    if (cap.pidsAdditional != null && cap.pidsAdditional < addP90) addP90 = cap.pidsAdditional;

    return { safePct, safeLimit, remainingSafe, totalForAgy, basisAvg, basisP90, addAvg, addP90, totAvg, totP90, limiting, isManual };
  }

  // ---- Main Render ----
  function render() {
    const snap = state.snapshot;
    if (!snap) return;

    const isContainer = snap.meta.isLinuxContainer && snap.pod.memory.limitBytes != null;
    const scopeWord = isContainer ? "容器" : "系统";

    // Header
    const hMap = {
      healthy: { cls: "pill pill-good", text: "健康" },
      warn: { cls: "pill pill-warn", text: `需关注 (${snap.alerts.length})` },
      critical: { cls: "pill pill-bad", text: `告警 (${snap.alerts.length})` },
    };
    const hm = hMap[snap.health] || hMap.healthy;
    const healthEl = $("healthBadge");
    healthEl.className = hm.cls;
    setHtml(healthEl, `<span class="pulse-dot"></span><span>${hm.text}</span>`);

    const envTag = isContainer
      ? `容器模式 · Cgroup ${snap.meta.cgroupVersion} · 限额 ${fmtBytes(snap.pod.memory.limitBytes, 1)}`
      : `${snap.meta.platform} 主机模式 · 物理内存 ${fmtBytes(snap.host.memory.totalBytes, 1)}`;
    const magpieVer = snap.gateway?.info?.version ? `Magpie v${snap.gateway.info.version}  |  ` : "";
    $("metaChips").textContent = `${snap.meta.hostname}  |  ${magpieVer}${envTag}  |  运行 ${fmtDuration(snap.meta.uptimeSec)}  |  采样 ${snap.sampleMs}ms  |  更新 ${fmtClock(snap.ts)}`;
    $("footerBuild").textContent = `magpie-monitor v${snap.version} (${snap.build})`;
    updateStreamStatusUI();

    // Alerts
    const alertStrip = $("alertStrip");
    if (snap.alerts && snap.alerts.length > 0) {
      alertStrip.classList.remove("hidden");
      setHtml(
        alertStrip,
        snap.alerts
          .map(
            (a) =>
              `<div class="alert-item ${a.level === "critical" ? "critical" : "warn"}">
              <span class="pill ${a.level === "critical" ? "pill-bad" : "pill-warn"}">${a.level === "critical" ? "严重" : "预警"}</span>
              <div><div class="alert-title">${esc(a.title)}</div><div class="alert-detail">${esc(a.detail)}</div></div>
            </div>`
          )
          .join("")
      );
    } else {
      alertStrip.classList.add("hidden");
      setHtml(alertStrip, "");
    }

    // ---- SECTION 1: Server / Container Infrastructure Overview ----
    const cap = snap.capacity;
    const est = computeClientEstimate(cap);
    const memLimit = cap.effectiveLimitBytes || 1;
    const memWs = cap.currentWorkingSetBytes || 0;
    const memPct = (memWs / memLimit) * 100;

    $("memCardTitle").textContent = isContainer ? "容器内存水位 (Cgroup)" : "系统内存水位";
    const mpBadge = $("memPctBadge");
    mpBadge.textContent = `${memPct.toFixed(1)}%`;
    mpBadge.className = `pill mono ${memPct >= 90 ? "pill-bad" : memPct >= 80 ? "pill-warn" : "pill-info"}`;
    $("memUsedBig").textContent = fmtBytes(memWs, 2);
    $("memLimitSub").textContent = `/ ${fmtBytes(memLimit, 1)}`;

    const split = snap.processes.memorySplit;
    const coreB = (split.magpieBytes || 0) + (split.bunBytes || 0);
    const agyB = split.agyBytes || 0;
    const otherB = Math.max(0, memWs - coreB - agyB);
    const cacheB = isContainer ? snap.pod.memory.inactiveFileBytes || 0 : snap.host.memory.cachedBytes || 0;

    const pctOf = (v) => Math.min(100, Math.max(0, (v / memLimit) * 100)).toFixed(2) + "%";
    const bar = $("memStackBar");
    bar.children[0].style.width = pctOf(coreB);
    bar.children[1].style.width = pctOf(agyB);
    bar.children[2].style.width = pctOf(otherB);
    bar.children[3].style.width = pctOf(cacheB);

    $("memLegend").innerHTML = `
      <span class="lg-item"><i class="dot dot-cyan"></i>Magpie ${fmtBytes(coreB, 1)}</span>
      <span class="lg-item"><i class="dot dot-violet"></i>agy ${fmtBytes(agyB, 1)}</span>
      <span class="lg-item"><i class="dot dot-slate"></i>其他 ${fmtBytes(otherB, 1)}</span>
      <span class="lg-item"><i class="dot dot-amber"></i>缓存 ${fmtBytes(cacheB, 1)}</span>`;

    const oomKills = snap.pod.memory.oomKillCount || 0;
    $("memFoot").innerHTML = `
      <span>Anon <strong class="mono">${snap.pod.memory.anonBytes != null ? fmtBytes(snap.pod.memory.anonBytes, 1) : fmtBytes(split.totalRssBytes, 1)}</strong></span>
      <span>峰值 <strong class="mono">${snap.pod.memory.peakBytes != null ? fmtBytes(snap.pod.memory.peakBytes, 1) : "--"}</strong></span>
      <span>OOMKill <strong class="mono ${oomKills > 0 ? "accent-bad" : "accent-good"}">${oomKills}</strong></span>`;

    // KPI 2: CPU
    $("cpuCardTitle").textContent = isContainer ? "容器 CPU 与宿主机负载" : "系统 CPU 与负载";
    $("cpuPctBig").textContent = `${Number(snap.pod.cpuPct || 0).toFixed(1)}%`;
    const coresUsed = Number(snap.pod.cpuCoresUsed || 0).toFixed(2);
    $("cpuCoresSub").textContent =
      snap.pod.cpuLimitCores != null ? `${coresUsed} / ${snap.pod.cpuLimitCores} 核` : `${coresUsed} / ${snap.host.cpuCores} 核`;
    const thrBadge = $("cpuThrottleBadge");
    if (snap.pod.cpuThrottleDeltaPct >= 15) {
      thrBadge.className = "pill pill-warn mono";
      thrBadge.textContent = `限流 ${snap.pod.cpuThrottleDeltaPct}%`;
    } else if (snap.pod.cpuNrThrottled > 0) {
      thrBadge.className = "pill pill-neutral mono";
      thrBadge.textContent = `累计限流 ${fmtCompactNum(snap.pod.cpuNrThrottled)}`;
    } else {
      thrBadge.className = "pill pill-good mono";
      thrBadge.textContent = "无限流";
    }
    renderSparkline($("cpuSpark"), state.history.map((h) => h.podCpuPct), "--cyan", 100);
    const ld = snap.host.load;
    $("cpuFoot").innerHTML = `
      <span>Load <strong class="mono">${ld.load1.toFixed(2)} / ${ld.load5.toFixed(2)} / ${ld.load15.toFixed(2)}</strong></span>
      <span>宿主机 CPU <strong class="mono">${snap.host.cpuPct.toFixed(1)}%</strong></span>`;

    // KPI 3: Network & Connections
    const net = snap.network;
    const tcp = snap.tcp;
    const st = tcp.states || {};
    $("tcpTotalBadge").textContent = `${tcp.total}${tcp.truncated ? "+" : ""} TCP`;
    $("netRxRateBig").textContent = fmtRate(net.rxBytesPerSec);
    $("netTxRateBig").textContent = fmtRate(net.txBytesPerSec);
    $("tcpQuickPills").innerHTML = `
      <span class="pill pill-good mono">活跃 ${st.ESTABLISHED || 0}</span>
      <span class="pill pill-neutral mono">TW ${st.TIME_WAIT || 0}</span>
      <span class="pill ${(st.CLOSE_WAIT || 0) >= 50 ? "pill-bad" : "pill-neutral"} mono">CW ${st.CLOSE_WAIT || 0}</span>`;
    $("netFoot").innerHTML = `
      <span>累计 ↓<strong class="mono">${fmtBytes(net.totalRxBytes, 1)}</strong> ↑<strong class="mono">${fmtBytes(net.totalTxBytes, 1)}</strong></span>
      <span>FD <strong class="mono">${snap.processes.totalOpenFds ?? "--"}</strong></span>`;

    // KPI 4: Magpie Gateway Live Summary
    const gw = snap.gateway;
    const gwBadge = $("gwReachBadge");
    gwBadge.className = gw.reachable ? "pill pill-good" : "pill pill-warn";
    gwBadge.textContent = gw.reachable ? "网关在线" : "网关未连上";
    $("gwActiveBig").textContent = String(gw.requests || 0);
    $("gwActiveSub").textContent = `在途 · ${gw.waiting || 0} 排队`;
    const td = gw.today;
    const quotaCount = (gw.quotas || []).length;
    setHtml(
      $("gwQuickPills"),
      `<span class="pill pill-info mono">工具挂起 ${gw.toolsParked || 0}</span>
      <span class="pill pill-violet mono">账号卡 ${quotaCount}</span>
      ${td ? `<span class="pill pill-good mono">缓存 ${td.cacheHitPct.toFixed(1)}%</span>` : ""}
      ${td && td.meanTtftMs != null ? `<span class="pill pill-neutral mono">TTFT ${td.meanTtftMs}ms</span>` : ""}`
    );
    const tpsText = td && td.outputTps > 0 ? `${td.outputTpsIsFloor ? "≥" : ""}${td.outputTps.toFixed(1)} t/s` : "--";
    setHtml(
      $("gwFoot"),
      td
        ? `<span>今日请求 <strong class="mono">${fmtCompactNum(td.requests)}</strong> (错 ${td.failed})</span><span>速度 <strong class="mono">${tpsText}</strong></span>`
        : `<span>今日用量 <strong class="mono">--</strong></span><span>agy 会话 <strong class="mono">${snap.processes.agy.sessionCount}</strong></span>`
    );

    // Row 2: Charts
    renderMultiLineChart($("memChartStage"), state.history, {
      series: [
        { label: "总内存 WorkingSet", color: "--cyan", area: true, width: 2.2, get: (h) => h.podMemWs },
        { label: "agy 子进程内存", color: "--violet", area: true, width: 2, get: (h) => h.agyMem },
      ],
      yMax: Math.max(est.safeLimit, memWs * 1.15),
      yFmt: (v) => fmtBytes(v, 1),
      threshold: { value: est.safeLimit, label: `${est.safePct}% 安全线 (${fmtBytes(est.safeLimit, 1)})` },
      emptyMsg: "实时推送，2 个点后绘制内存曲线",
    });
    renderRightChart();

    // ---- SECTION 2: Compact Service Pulse + Per-Account Quotas ----
    renderServicePulse(snap);
    renderQuotasSection(snap);

    // ---- SECTION 3: Specialized Module (agy) ----
    renderAgyModule(snap, est, scopeWord);

    // ---- SECTION 4: Progressive Disclosure Dock (1-line live summaries + anomaly dots) ----
    renderDockSummaries(snap);

    // ---- Lazy Live Drawer (only mutates DOM while drawer is open!) ----
    if (state.drawerOpen) {
      renderActiveDrawerTab(snap);
    }
  }

  function renderRightChart() {
    const tab = state.rightChartTab;
    const stage = $("rightChartStage");
    if (tab === "cpu") {
      $("rightChartTitle").textContent = "CPU 使用率趋势";
      $("rightChartSub").textContent = "青线：当前环境 CPU% · 灰线：宿主机总 CPU%";
      renderMultiLineChart(stage, state.history, {
        series: [
          { label: "当前 CPU%", color: "--cyan", area: true, width: 2.2, get: (h) => h.podCpuPct },
          { label: "宿主机 CPU%", color: "--slate-bar", area: false, width: 1.5, get: (h) => h.hostCpuPct },
        ],
        yMax: 100,
        exactYMax: true,
        yFmt: (v) => `${Math.round(v)}%`,
      });
    } else if (tab === "net") {
      $("rightChartTitle").textContent = "网络实时吞吐趋势";
      $("rightChartSub").textContent = "青线：入站 Rx · 绿线：出站 Tx";
      renderMultiLineChart(stage, state.history, {
        series: [
          { label: "入站 Rx", color: "--cyan", area: true, width: 2, get: (h) => h.rxBps },
          { label: "出站 Tx", color: "--emerald", area: true, width: 2, get: (h) => h.txBps },
        ],
        yFmt: (v) => fmtRate(v),
      });
    } else {
      $("rightChartTitle").textContent = "TCP 连接状态趋势";
      $("rightChartSub").textContent = "绿线：ESTABLISHED · 蓝线：TIME_WAIT · 红线：CLOSE_WAIT";
      renderMultiLineChart(stage, state.history, {
        series: [
          { label: "ESTABLISHED", color: "--emerald", area: true, width: 2, get: (h) => h.tcpEst },
          { label: "TIME_WAIT", color: "--cyan", area: false, width: 1.6, get: (h) => h.tcpTw },
          { label: "CLOSE_WAIT", color: "--rose", area: false, width: 1.8, get: (h) => h.tcpCw },
        ],
        yFmt: (v) => String(Math.round(v)),
      });
    }
  }

  function renderServicePulse(snap) {
    const core = snap.processes.core || {};
    const gw = snap.gateway || {};
    const info = gw.info || null;
    const td = gw.today;
    const acc = gw.accounts;
    const items = [];

    if (info?.draining) {
      items.push(`<span class="pill pill-bad">DRAINING 下线中</span>`);
    }
    if (info?.version) {
      items.push(`<span class="pulse-item"><span class="pill pill-info mono">v${esc(info.version)}</span><span class="muted-sm">${info.modelsCount || 0} 模型</span></span>`);
    }
    if (core.magpie) {
      items.push(`<span class="pulse-item"><span class="pill pill-info">magpie</span><strong class="mono">${fmtBytes(core.magpie.rssBytes, 1)}</strong><span class="muted-sm mono">CPU ${core.magpie.cpuPct}%</span></span>`);
    }
    const bun = (core.bunHosts || [])[0];
    if (bun) {
      items.push(`<span class="pulse-item"><span class="pill pill-violet">${bun.runsMonitor ? "bun · 含监控" : "bun"}</span><strong class="mono">${fmtBytes(bun.rssBytes, 1)}</strong><span class="muted-sm mono">${bun.cpuPct}%</span></span>`);
    }
    if (acc && acc.total > 0) {
      items.push(`<span class="pulse-item">账号 <strong class="mono">${acc.enabled}/${acc.total}</strong> 启用</span>`);
    }
    if (td) {
      items.push(
        `<span class="pulse-item">今日 <strong class="mono">${fmtCompactNum(td.requests)}</strong> 请求${td.failed > 0 ? ` · <span class="accent-warn mono">失败 ${td.failed}</span>` : ""} · 缓存 <strong class="mono">${td.cacheHitPct.toFixed(1)}%</strong>${td.meanTtftMs != null ? ` · TTFT <strong class="mono">${td.meanTtftMs}ms</strong>` : ""}</span>`
      );
    }
    setHtml($("servicePulseItems"), items.join(`<span class="pulse-sep">|</span>`) || `<span class="muted-sm">Magpie 服务信息采集中…</span>`);
  }

  function setDockDot(btnId, dotId, level) {
    const btn = $(btnId);
    const dot = $(dotId);
    if (btn) {
      btn.classList.toggle("has-warn", level === "warn");
      btn.classList.toggle("has-critical", level === "critical");
    }
    if (dot) {
      dot.classList.toggle("hidden", !level);
      dot.classList.toggle("warn", level === "warn");
      dot.classList.toggle("critical", level === "critical");
    }
  }

  function renderDockSummaries(snap) {
    const st = snap.tcp?.states || {};
    const lim = snap.limits || {};
    const cw = st.CLOSE_WAIT || 0;
    const fds = snap.processes.totalOpenFds;
    const fdMax = lim.processMaxFdsSoft || lim.systemMaxFds || 0;
    const ptyCur = lim.ptyCurrent ?? snap.processes.agy.totalPtyFds;
    const ptyMax = lim.ptyMax || 0;
    $("dockNetSummary").textContent = `${st.ESTABLISHED || 0} ESTAB${cw > 0 ? ` · ${cw} CW` : ""} · ${fds != null ? fds + " FD" : "--"}${ptyMax ? ` · ${ptyCur}/${ptyMax} PTY` : ""}`;
    const netLvl = cw >= 200 || (fdMax > 0 && fds / fdMax >= 0.9) || (ptyMax > 0 && ptyCur / ptyMax >= 0.9)
      ? "critical"
      : cw >= 50 || (fdMax > 0 && fds / fdMax >= 0.75) || (ptyMax > 0 && ptyCur / ptyMax >= 0.75)
        ? "warn"
        : "";
    setDockDot("dockBtnNet", "dockDotNet", netLvl);

    const disks = snap.disks || [];
    const maxDisk = disks.reduce((a, b) => (b.usedPct > (a?.usedPct || -1) ? b : a), null);
    $("dockInfraSummary").textContent = `${maxDisk ? `${maxDisk.path} ${maxDisk.usedPct.toFixed(0)}%` : "磁盘 --"} · ${snap.host.cpuCores}核 ${fmtBytes(snap.host.memory.totalBytes, 0)}`;
    const infraLvl = (snap.pod.memory.oomKillCount || 0) > 0 || (maxDisk && maxDisk.usedPct >= 90)
      ? "critical"
      : maxDisk && maxDisk.usedPct >= 80
        ? "warn"
        : "";
    setDockDot("dockBtnInfra", "dockDotInfra", infraLvl);

    const gw = snap.gateway || {};
    const plugins = gw.plugins || [];
    const enabledPlg = plugins.filter((p) => p.enabled).length;
    $("dockServiceSummary").textContent = `${gw.info?.version ? "v" + gw.info.version : "网关"} · ${enabledPlg} 插件 · ${gw.requests || 0} 在途 · ${gw.today ? gw.today.requests + " 今日" : "--"}`;
    const svcLvl = gw.info?.draining || !gw.reachable ? "critical" : gw.today && gw.today.requests >= 5 && gw.today.errorRatePct >= 15 ? "warn" : "";
    setDockDot("dockBtnService", "dockDotService", svcLvl);

    const stg = snap.agyStorage || {};
    $("dockAgySummary").textContent = `${stg.tmpAgyDirCount || 0} 临时目录 · ${stg.accountCount || 0} 账号 · ${stg.brainSessionCount || 0} brain`;
    const agyLvl = (stg.tmpAgyDirCount || 0) >= 80 ? "critical" : (stg.tmpAgyDirCount || 0) >= 40 ? "warn" : "";
    setDockDot("dockBtnAgy", "dockDotAgy", agyLvl);

    const z = snap.processes.totalZombies || 0;
    $("dockProcSummary").textContent = `共 ${snap.processes.totalProcesses} 进程${z > 0 ? ` · ${z} 僵尸` : ""}`;
    setDockDot("dockBtnProcs", "dockDotProcs", z > 0 ? "warn" : "");

    const anyCrit = [netLvl, infraLvl, svcLvl, agyLvl].includes("critical");
    const anyWarn = anyCrit || [netLvl, infraLvl, svcLvl, agyLvl].includes("warn") || z > 0;
    const warnDot = $("drawerWarnDot");
    if (warnDot) {
      warnDot.classList.toggle("hidden", !anyWarn);
      warnDot.classList.toggle("critical", anyCrit);
      warnDot.classList.toggle("warn", !anyCrit && anyWarn);
    }
  }

  function renderDrawerNet(snap) {
    const tcp = snap.tcp;
    const st = tcp.states || {};
    $("tcpDetailBadge").textContent = `${tcp.total}${tcp.truncated ? "+" : ""} 总连接`;
    const cwCls = (st.CLOSE_WAIT || 0) >= 200 ? "bad" : (st.CLOSE_WAIT || 0) >= 50 ? "warn" : "";
    setHtml(
      $("tcpStateGrid"),
      `<div class="tcp-cell"><span>ESTABLISHED</span><strong class="accent-good">${st.ESTABLISHED || 0}</strong></div>
      <div class="tcp-cell"><span>TIME_WAIT</span><strong>${st.TIME_WAIT || 0}</strong></div>
      <div class="tcp-cell ${cwCls}"><span>CLOSE_WAIT</span><strong>${st.CLOSE_WAIT || 0}</strong></div>
      <div class="tcp-cell"><span>LISTEN</span><strong>${st.LISTEN || 0}</strong></div>
      <div class="tcp-cell"><span>SYN_SENT</span><strong>${st.SYN_SENT || 0}</strong></div>
      <div class="tcp-cell"><span>FIN_WAIT</span><strong>${(st.FIN_WAIT1 || 0) + (st.FIN_WAIT2 || 0)}</strong></div>`
    );

    const bd = tcp.breakdown || {};
    setHtml(
      $("tcpBreakdown"),
      `<span>入站网关 <strong>${bd.inboundGateway || 0}</strong></span>
      <span>入站 Web <strong>${bd.inboundWeb || 0}</strong></span>
      <span>出站 HTTPS <strong>${bd.outboundHttps || 0}</strong></span>
      <span>其他活跃 <strong>${bd.outboundOther || 0}</strong></span>`
    );

    const bars = [];
    const lim = snap.limits || {};
    const mkMeter = (label, cur, max) => {
      const pct = max && max > 0 ? Math.min(100, (cur / max) * 100) : 0;
      const cls = pct >= 90 ? "bad" : pct >= 75 ? "warn" : "good";
      return `
        <div class="meter-item">
          <div class="meter-head"><span>${esc(label)}</span><span class="mono">${cur != null ? cur : "--"}${max ? ` / ${max}` : ""}</span></div>
          <div class="meter-track"><div class="meter-fill ${cls}" style="width:${max ? pct.toFixed(1) : 0}%"></div></div>
        </div>`;
    };
    if (snap.processes.totalOpenFds != null) {
      bars.push(mkMeter("进程总打开句柄 (FD)", snap.processes.totalOpenFds, lim.processMaxFdsSoft || lim.systemMaxFds));
    }
    if (lim.ptyMax != null) {
      bars.push(mkMeter("伪终端配额 (PTY)", lim.ptyCurrent ?? snap.processes.agy.totalPtyFds, lim.ptyMax));
    }
    if (snap.pod.pids && snap.pod.pids.current != null) {
      bars.push(mkMeter("容器 PIDs 槽位", snap.pod.pids.current, snap.pod.pids.max));
    }
    setHtml($("quotaBars"), bars.length ? bars.join("") : `<div class="muted-sm">Linux 环境下自动展示内核 FD / PTY / Cgroup PIDs 配额</div>`);
  }

  function renderDrawerInfra(snap) {
    const disks = snap.disks || [];
    $("diskCountBadge").textContent = `${disks.length} 个挂载点`;
    setHtml(
      $("diskMeters"),
      disks.length
        ? disks
            .map((d) => {
              const cls = d.usedPct >= 90 ? "bad" : d.usedPct >= 80 ? "warn" : "";
              return `
              <div class="meter-item">
                <div class="meter-head"><span>${esc(d.label)}</span><span class="mono">${fmtBytes(d.usedBytes, 1)} / ${fmtBytes(d.totalBytes, 1)} (${d.usedPct.toFixed(1)}%)</span></div>
                <div class="meter-track"><div class="meter-fill ${cls}" style="width:${Math.min(100, d.usedPct).toFixed(1)}%"></div></div>
              </div>`;
            })
            .join("")
        : `<div class="muted-sm">未获取到磁盘挂载数据</div>`
    );

    const pm = snap.pod?.memory || {};
    const cgRows = [];
    cgRows.push(`<div class="kv-row"><span class="kv-key">Cgroup 版本</span><span class="kv-val">${esc(snap.meta.cgroupVersion || "none")}</span></div>`);
    if (pm.workingSetBytes != null) cgRows.push(`<div class="kv-row"><span class="kv-key">容器 WorkingSet / 限额</span><span class="kv-val">${fmtBytes(pm.workingSetBytes, 2)} / ${pm.limitBytes ? fmtBytes(pm.limitBytes, 1) : "无限制"}</span></div>`);
    if (pm.anonBytes != null) cgRows.push(`<div class="kv-row"><span class="kv-key">匿名内存 (Anon) / 缓存 (Inactive File)</span><span class="kv-val">${fmtBytes(pm.anonBytes, 1)} / ${fmtBytes(pm.inactiveFileBytes || 0, 1)}</span></div>`);
    if (pm.peakBytes != null) cgRows.push(`<div class="kv-row"><span class="kv-key">容器历史内存峰值 / Swap</span><span class="kv-val">${fmtBytes(pm.peakBytes, 1)} / ${fmtBytes(pm.swapCurrentBytes || 0, 1)}</span></div>`);
    cgRows.push(`<div class="kv-row"><span class="kv-key">OOMKill 累计次数 / CPU 限流周期</span><span class="kv-val ${(pm.oomKillCount || 0) > 0 ? "accent-bad" : ""}">${pm.oomKillCount || 0} 次 OOM · ${snap.pod.cpuNrThrottled || 0}/${snap.pod.cpuNrPeriods || 0} 周期</span></div>`);
    setHtml($("drawerCgroupDetails"), cgRows.join(""));

    const hm = snap.host.memory;
    setHtml(
      $("hostInfoList"),
      `<div class="kv-row"><span class="kv-key">节点规格</span><span class="kv-val">${snap.host.cpuCores} 核 · ${fmtBytes(hm.totalBytes, 1)} RAM · ${esc(snap.meta.arch)}</span></div>
      <div class="kv-row"><span class="kv-key">节点可用内存</span><span class="kv-val">${fmtBytes(hm.availableBytes, 1)} 可用 (${fmtBytes(hm.usedBytes, 1)} 已用)</span></div>
      <div class="kv-row"><span class="kv-key">平均负载 (1m / 5m / 15m)</span><span class="kv-val">${snap.host.load.load1.toFixed(2)} / ${snap.host.load.load5.toFixed(2)} / ${snap.host.load.load15.toFixed(2)}</span></div>
      <div class="kv-row"><span class="kv-key">内核版本</span><span class="kv-val">${esc(snap.meta.kernel)}</span></div>`
    );
  }

  function renderMagpieService(snap) {
    const gw = snap.gateway || {};
    const info = gw.info || null;
    const acc = gw.accounts;
    const metaRows = [];
    metaRows.push(
      `<div class="kv-row"><span class="kv-key">Magpie 版本与状态</span><span class="kv-val">${info?.version ? "v" + esc(info.version) : "未知"}${info?.draining ? ` <span class="pill pill-bad">DRAINING</span>` : ` <span class="pill pill-good">运行中</span>`}</span></div>`
    );
    metaRows.push(
      `<div class="kv-row"><span class="kv-key">网关目录模型数 / MCP Hub</span><span class="kv-val">${info?.modelsCount ?? "--"} 模型 · MCP Router ${info?.mcpHub ? "开启" : "关闭"}</span></div>`
    );
    if (acc) {
      metaRows.push(
        `<div class="kv-row"><span class="kv-key">已配置供应商与账号</span><span class="kv-val">${acc.byProvider.length} 供应商 · ${acc.enabled}/${acc.total} 账号启用</span></div>`
      );
    }
    setHtml($("drawerServiceMeta"), metaRows.join(""));

    const plugins = gw.plugins || [];
    setHtml(
      $("drawerPluginPills"),
      plugins.length
        ? plugins
            .map((p) => `<span class="pill ${p.enabled ? "pill-good" : "pill-neutral"} mono">${esc(p.spec)}${p.enabled ? "" : " (关)"}</span>`)
            .join("")
        : `<span class="muted-sm">未检测到已安装社区插件</span>`
    );

    const core = snap.processes.core;
    const coreRows = [];
    if (core.magpie) {
      coreRows.push(
        `<div class="kv-row"><span class="kv-key"><span class="pill pill-info">magpie</span> PID ${core.magpie.pid}</span><span class="kv-val">${fmtBytes(core.magpie.rssBytes, 1)} · ${core.magpie.cpuPct}% · ${core.magpie.threads} 线程 · ${core.magpie.fdCount ?? "--"} FD</span></div>`
      );
    } else {
      coreRows.push(`<div class="kv-row"><span class="kv-key">magpie 主进程</span><span class="kv-val muted-sm">未在当前命名空间发现</span></div>`);
    }
    for (const b of core.bunHosts || []) {
      const tag = b.runsMonitor ? "bun 宿主 · 含监控" : "bun 宿主";
      const extra = b.runsMonitor ? ` · 采样 ${snap.sampleMs}ms` : "";
      coreRows.push(
        `<div class="kv-row"><span class="kv-key"><span class="pill pill-violet">${tag}</span> PID ${b.pid}</span><span class="kv-val">${fmtBytes(b.rssBytes, 1)} · ${b.cpuPct}% · ${b.childCount} 子进程 · ${b.fdCount ?? "--"} FD${extra}</span></div>`
      );
    }
    if (core.monitor) {
      coreRows.push(
        `<div class="kv-row"><span class="kv-key"><span class="pill pill-neutral">本监控插件</span> PID ${core.monitor.pid}</span><span class="kv-val">${fmtBytes(core.monitor.rssBytes, 1)} · ${core.monitor.cpuPct}% · ${snap.sampleMs}ms</span></div>`
      );
    }
    setHtml($("coreProcList"), coreRows.join(""));

    const td = gw.today;
    const tpsText = td && td.outputTps > 0 ? `${td.outputTpsIsFloor ? "≥" : ""}${td.outputTps.toFixed(1)} t/s` : "--";
    setHtml(
      $("todayUsageGrid"),
      td
        ? `<div class="mini-tile"><span>今日请求 (失败/重试)</span><strong>${fmtCompactNum(td.requests)} <small class="muted-sm">(${td.failed}/${td.retried})</small></strong></div>
        <div class="mini-tile"><span>Prompt 缓存命中率</span><strong class="${td.cacheHitPct >= 40 ? "accent-good" : ""}">${td.cacheHitPct.toFixed(1)}%</strong></div>
        <div class="mini-tile"><span>今日输入 / 缓存读</span><strong>${fmtCompactNum(td.inputTokens)} / ${fmtCompactNum(td.cacheReadTokens)}</strong></div>
        <div class="mini-tile"><span>今日输出 / TTFT / 速度</span><strong>${fmtCompactNum(td.outputTokens)} <small class="muted-sm">${td.meanTtftMs != null ? td.meanTtftMs + "ms · " : ""}${tpsText}</small></strong></div>`
        : `<div class="muted-sm" style="grid-column:span 2">未获取到 Magpie 今日用量（本地预览或网关未启动）</div>`
    );

    const topModels = td?.byModel || [];
    setHtml(
      $("drawerModelBreakdown"),
      topModels.length
        ? topModels
            .slice(0, 8)
            .map(
              (m) =>
                `<div class="kv-row"><span class="kv-key">${esc(m.name || m.model || m.id)}${m.provider ? ` <span class="muted-sm">(${esc(m.provider)})</span>` : ""}</span><span class="kv-val">${m.requests} 次${m.failed ? ` · <span class="accent-warn">错${m.failed}</span>` : ""} · ${fmtCompactNum(m.inputTokens + m.outputTokens)} tok${m.costUsd > 0 ? ` · $${m.costUsd.toFixed(3)}` : ""}</span></div>`
            )
            .join("")
        : `<div class="muted-sm">今日尚无分模型调用统计</div>`
    );

    $("gwInflightSummary").textContent = `${gw.requests} 在途 · ${gw.waiting} 排队 · ${gw.toolsParked} 工具挂起`;
    const active = gw.active || [];
    setHtml(
      $("activeReqList"),
      active.length === 0
        ? `<div class="muted-sm" style="padding:4px 2px">当前无正在转发的在途请求</div>`
        : active
            .slice(0, 12)
            .map(
              (a) => `
              <div class="req-item">
                <div class="req-model" title="${esc(a.provider + "/" + a.model)}">${esc(a.model || a.provider || "routing")} <span class="muted-sm">${esc(a.agent)}</span></div>
                <div class="mono muted-sm">${esc(a.phase || "run")} · ${(a.millis / 1000).toFixed(1)}s</div>
              </div>`
            )
            .join("")
    );

    const recentReqs = gw.recentLedger?.recent || [];
    setHtml(
      $("drawerRecentReqList"),
      recentReqs.length === 0
        ? `<div class="muted-sm" style="padding:4px 2px">暂无近期已完成请求记录</div>`
        : recentReqs
            .slice(0, 15)
            .map((r) => {
              const stCls = r.failed ? "pill-bad" : r.canceled ? "pill-neutral" : "pill-good";
              const stTxt = r.status ? String(r.status) : r.failed ? "ERR" : "OK";
              const dur = r.ms > 0 ? `${(r.ms / 1000).toFixed(1)}s` : "--";
              const ttft = r.ttftMs > 0 ? `TTFT ${r.ttftMs}ms · ` : "";
              return `
              <div class="req-item">
                <div class="req-model" title="${esc(r.error || r.provider + "/" + r.model)}"><span class="pill ${stCls} mono" style="margin-right:6px">${stTxt}</span>${esc(r.model || r.provider)}${r.account ? ` <span class="muted-sm">· ${esc(r.account)}</span>` : ""}</div>
                <div class="mono muted-sm">${ttft}${dur}</div>
              </div>`;
            })
            .join("")
    );
  }

  function renderActiveDrawerTab(snap) {
    const t = state.drawerTab;
    if (t === "service") renderMagpieService(snap);
    else if (t === "net") renderDrawerNet(snap);
    else if (t === "infra") renderDrawerInfra(snap);
    else if (t === "agy") renderAgyHygiene(snap);
    else if (t === "procs") renderTopProcesses(snap);
    else if (t === "agent" && Date.now() - state.lastAgentFetchAt > 4000) loadAgentPreview();
  }

  function renderQuotasSection(snap) {
    const quotas = snap.gateway.quotas || [];
    $("quotaCountBadge").textContent = `${quotas.length} 账号`;

    // Build dynamic provider filter pills
    const provMap = new Map();
    for (const q of quotas) {
      const k = q.provider || q.name || "other";
      if (!provMap.has(k)) provMap.set(k, q.name || k);
    }
    if (state.quotaProvider !== "all" && !provMap.has(state.quotaProvider)) {
      state.quotaProvider = "all";
    }
    const filtersEl = $("quotaProviderFilters");
    if (provMap.size > 1) {
      filtersEl.classList.remove("hidden");
      let fHtml = `<button type="button" class="chip ${state.quotaProvider === "all" ? "active" : ""}" data-qprov="all">全部 (${quotas.length})</button>`;
      for (const [id, label] of provMap.entries()) {
        const cnt = quotas.filter((q) => (q.provider || q.name) === id).length;
        fHtml += `<button type="button" class="chip ${state.quotaProvider === id ? "active" : ""}" data-qprov="${esc(id)}">${esc(label)} (${cnt})</button>`;
      }
      setHtml(filtersEl, fHtml);
    } else {
      filtersEl.classList.add("hidden");
      setHtml(filtersEl, "");
    }

    const filtered = quotas
      .filter((q) => state.quotaProvider === "all" || (q.provider || q.name) === state.quotaProvider)
      .filter((q) => !state.quotaTightOnly || q.error || (q.minRemaining != null && q.minRemaining < 30))
      .sort((a, b) => {
        if (!!a.error !== !!b.error) return a.error ? -1 : 1;
        const ar = a.minRemaining ?? 101;
        const br = b.minRemaining ?? 101;
        return ar - br;
      });

    const grid = $("quotaCardsGrid");
    if (filtered.length === 0) {
      const msg =
        quotas.length === 0
          ? "暂无已缓存的账号额度数据（Magpie 在触发额度读取后会自动出现在这里，本监控页只读缓存不额外请求上游）。"
          : "当前筛选条件下没有匹配的账号。";
      setHtml(grid, `<div class="empty-state" style="grid-column:1/-1"><strong>暂无可展示的账号额度</strong><span>${esc(msg)}</span></div>`);
      return;
    }

    const cardsHtml = filtered
      .map((q) => {
        const cardCls = q.error || (q.minRemaining != null && q.minRemaining < 15) ? "critical" : q.minRemaining != null && q.minRemaining < 30 ? "tight" : "";
        const userLabel = q.alias || q.user || q.kind || "默认账号";
        const rightPill = q.error
          ? `<span class="pill pill-bad" title="${esc(q.error)}">异常</span>`
          : q.balance
            ? `<span class="pill pill-good mono">${esc(q.balance)}</span>`
            : q.plan
              ? `<span class="pill pill-info">${esc(q.plan)}</span>`
              : "";

        const winsHtml = (q.windows || []).length
          ? q.windows
              .map((w) => {
                if (w.text || w.unlimited) {
                  return `<div class="qwin-row"><div class="qwin-head"><span class="qwin-name">${esc(w.name)}</span><span class="qwin-val">${esc(w.display || (w.unlimited ? "无限制" : "--"))}</span></div></div>`;
                }
                if (w.balance != null) {
                  return `<div class="qwin-row"><div class="qwin-head"><span class="qwin-name">${esc(w.name)}</span><span class="qwin-val">${esc(w.display || `${w.balance} ${w.unit}`)}</span></div></div>`;
                }
                const rem = Math.max(0, Math.min(100, Number(w.remaining ?? 100 - (w.used || 0))));
                const fillCls = rem < 15 ? "bad" : rem < 35 ? "warn" : "";
                const resetTxt = fmtRelativeTime(w.resetsAt, "until");
                return `
                  <div class="qwin-row">
                    <div class="qwin-head">
                      <span class="qwin-name" title="${esc(w.name)}">${esc(w.name)}</span>
                      <span class="qwin-val">${w.display ? esc(w.display) : `剩 ${rem.toFixed(0)}%`}${resetTxt ? ` <span class="muted-sm">· ${esc(resetTxt)}</span>` : ""}</span>
                    </div>
                    <div class="qwin-track"><div class="qwin-fill ${fillCls}" style="width:${rem.toFixed(1)}%"></div></div>
                  </div>`;
              })
              .join("")
          : q.error
            ? `<div class="muted-sm accent-bad">${esc(q.error)}</div>`
            : `<div class="muted-sm">无分窗口额度明细</div>`;

        const servedTxt = q.lastServedAt ? `最近服务 ${fmtRelativeTime(q.lastServedAt, "ago")}` : "近期未调用";
        const asOfTxt = q.asOf ? `缓存 ${fmtRelativeTime(q.asOf, "ago")}` : "";

        return `
          <div class="quota-card ${cardCls}">
            <div class="quota-card-top">
              <div style="min-width:0">
                <div class="quota-provider">${esc(q.name || q.provider)}${q.from ? ` <span class="muted-sm">(${esc(q.from)})</span>` : ""}</div>
                <div class="quota-user" title="${esc(userLabel)}">${esc(userLabel)}</div>
              </div>
              ${rightPill}
            </div>
            <div class="quota-wins">${winsHtml}</div>
            <div class="quota-foot"><span>${esc(servedTxt)}</span><span class="mono">${esc(asOfTxt)}</span></div>
          </div>`;
      })
      .join("");
    setHtml(grid, cardsHtml);
  }

  function renderAgyModule(snap, est, scopeWord) {
    const cap = snap.capacity;
    const agy = snap.processes.agy;

    // Capacity Estimator
    const calMap = {
      live: { text: `实测校准 (${cap.sampleCount} 样本)`, cls: "pill pill-good" },
      recent: { text: `近期校准 (${cap.sampleCount} 样本)`, cls: "pill pill-info" },
      baseline: { text: "参考基线 · 待请求校准", cls: "pill pill-violet" },
    };
    const cm = est.isManual ? { text: `手动模拟 ${state.overrideSessionMb} MiB`, cls: "pill pill-warn" } : calMap[cap.calibration] || calMap.baseline;
    const calEl = $("estCalibBadge");
    calEl.className = cm.cls;
    calEl.textContent = cm.text;

    $("estAddBig").textContent = `+${est.addP90}`;
    $("estAddRange").textContent = est.addAvg !== est.addP90 ? `~ +${est.addAvg} 个并发` : "个并发";
    const limitLabels = { memory: "瓶颈: 内存", pty: "瓶颈: PTY 终端", pids: "瓶颈: PID 配额" };
    $("estTotalLine").innerHTML = `${scopeWord}理论总承载 <strong class="mono">${est.totP90} ~ ${est.totAvg}</strong> 个会话 · <span class="muted-sm">${limitLabels[est.limiting] || "瓶颈: 内存"}</span>`;
    $("estFormula").textContent = `安全线 ${fmtBytes(est.safeLimit, 1)} − 已用 ${fmtBytes(cap.currentWorkingSetBytes, 1)} = 余量 ${fmtBytes(est.remainingSafe, 1)} ÷ ${fmtBytes(est.basisAvg, 0)} 均值 (${fmtBytes(est.basisP90, 0)} P90)`;

    // Profile Strip
    $("agyRatioBadge").textContent = agy.sessionCount > 0 ? `平均 ${agy.avgProcsPerSession} 进程 / 会话` : "暂无活跃会话";
    const ls = agy.liveMemoryStats;
    const hs = agy.historicalPeakStats;
    $("sessionProfileStrip").innerHTML = `
      <div class="profile-box">
        <div class="profile-label">存活会话 / 子进程</div>
        <div class="profile-val mono">${agy.sessionCount} <span class="muted-sm">/ ${agy.processCount} 进程</span></div>
        <div class="profile-note">agy 总内存 ${fmtBytes(agy.totalRssBytes, 1)}</div>
      </div>
      <div class="profile-box">
        <div class="profile-label">单会话均值 / 中位数</div>
        <div class="profile-val mono">${ls.count > 0 ? fmtBytes(ls.avg, 0) : hs.count > 0 ? fmtBytes(hs.avg, 0) : "--"}</div>
        <div class="profile-note">中位数 ${ls.count > 0 ? fmtBytes(ls.median, 0) : hs.count > 0 ? fmtBytes(hs.median, 0) : "--"}</div>
      </div>
      <div class="profile-box">
        <div class="profile-label">单会话 P90 / 最高峰值</div>
        <div class="profile-val mono">${hs.count > 0 ? fmtBytes(hs.p90, 0) : "--"}</div>
        <div class="profile-note">最高 ${hs.count > 0 ? fmtBytes(hs.max, 0) : "--"}</div>
      </div>
      <div class="profile-box">
        <div class="profile-label">实时单会话范围</div>
        <div class="profile-val mono">${ls.count > 0 ? `${fmtBytes(ls.min, 0)} ~ ${fmtBytes(ls.max, 0)}` : "--"}</div>
        <div class="profile-note">含完整子进程树 RSS</div>
      </div>
      <div class="profile-box">
        <div class="profile-label">最长存活会话</div>
        <div class="profile-val mono ${agy.longestSessionSec >= 1800 ? "accent-warn" : ""}">${agy.longestSessionSec > 0 ? fmtDuration(agy.longestSessionSec) : "--"}</div>
        <div class="profile-note">≥5m 标记为长会话</div>
      </div>
      <div class="profile-box">
        <div class="profile-label">累计观测样本</div>
        <div class="profile-val mono">${agy.sessionCount + agy.completedObservedCount}</div>
        <div class="profile-note">运行中 ${agy.sessionCount} + 历史 ${agy.completedObservedCount}</div>
      </div>`;

    const longCount = (agy.sessions || []).filter((s) => s.isLong).length;
    const issueCount = (agy.sessions || []).filter((s) => s.status === "zombie" || s.mode === "agy-orphan").length;
    const pills = [
      { n: agy.byStatus.active, label: "活跃", cls: "pill-good" },
      { n: agy.byStatus.tools, label: "含工具", cls: "pill-info" },
      { n: longCount, label: "长会话", cls: "pill-warn" },
      { n: agy.byStatus.spare, label: "热备/空闲", cls: "pill-neutral" },
      { n: issueCount, label: "异常", cls: "pill-bad" },
    ];
    $("agyStatusPills").innerHTML = pills.map((x) => `<span class="pill ${x.n > 0 ? x.cls : "pill-neutral"} mono">${x.label} ${x.n}</span>`).join("");

    // Update tab button counts so users immediately notice historical records
    const lbTabBtn = document.querySelector('#agyModuleTabs button[data-mtab="leaderboard"]');
    if (lbTabBtn) {
      const lbTotal = (agy.leaderboard || []).length;
      lbTabBtn.textContent = lbTotal > 0 ? `历史长会话内存增长榜单 (${lbTotal})` : "历史长会话内存增长榜单";
    }
    const treeTabBtn = document.querySelector('#agyModuleTabs button[data-mtab="tree"]');
    if (treeTabBtn) {
      treeTabBtn.textContent = agy.sessionCount > 0 ? `活跃会话与子进程树 (${agy.sessionCount})` : "活跃会话与子进程树";
    }

    // Render active + leaderboard tabs on main view (storage/pool hygiene moved to Drawer)
    renderAgyTreeTable(agy);
    renderLeaderboardTable(agy);
  }

  function renderAgyTreeTable(agy) {
    const filtered = agy.sessions.filter((s) => {
      if (state.agyFilter === "all") return true;
      if (state.agyFilter === "active") return s.status === "active";
      if (state.agyFilter === "tools") return s.hasMcpTools;
      if (state.agyFilter === "long") return s.isLong;
      if (state.agyFilter === "spare") return s.status === "spare";
      if (state.agyFilter === "issue") return s.status === "zombie" || s.mode === "agy-orphan";
      return true;
    });

    const tbody = $("agySessionTbody");
    if (filtered.length === 0) {
      if (agy.sessions.length === 0 && agy.completedObservedCount > 0) {
        const hs = agy.historicalPeakStats;
        setHtml(
          tbody,
          `<tr><td colspan="9"><div class="empty-state">
          <strong>当前无运行中的 agy 进程（已捕获的 ${agy.completedObservedCount} 条会话均已正常退出并释放内存）</strong>
          <span>历史实测单会话均值 ${fmtBytes(hs.avg, 0)} · 最高 ${fmtBytes(hs.max, 0)}；发起新请求时会实时展示子进程树。</span>
          <div style="margin-top:10px"><button type="button" class="jump-btn" data-jump-tab="leaderboard">查看历史长会话内存增长榜单 (${agy.completedObservedCount}) →</button></div>
        </div></td></tr>`
        );
      } else {
        const msg =
          agy.sessions.length === 0
            ? "当前环境中没有存活的 agy / tui-helper 子进程。产生第一条 agy 请求后，这里会自动展示子进程树、单会话内存和并发校准。"
            : "当前筛选条件下没有匹配的 agy 会话。";
        setHtml(tbody, `<tr><td colspan="9"><div class="empty-state"><strong>暂无 agy 会话进程</strong><span>${esc(msg)}</span></div></td></tr>`);
      }
      return;
    }

    const stLabel = {
      active: ["活跃推理", "pill-good"],
      tools: ["含工具 (MCP)", "pill-info"],
      long: ["长会话", "pill-warn"],
      spare: ["热备 / 空闲", "pill-neutral"],
      zombie: ["含僵尸进程", "pill-bad"],
      orphan: ["孤儿进程", "pill-bad"],
    };

    const roleBadge = (r) => {
      if (r === "tui-helper") return `<span class="pill pill-info">tui-helper</span>`;
      if (r === "agy") return `<span class="pill pill-violet">agy</span>`;
      if (r === "mcp-helper") return `<span class="pill pill-good">mcp-helper</span>`;
      if (r === "agy-sidecar") return `<span class="pill pill-warn">sidecar</span>`;
      return `<span class="pill pill-neutral">${esc(r)}</span>`;
    };

    let html = "";
    for (const s of filtered) {
      const open = state.expandedSessions.has(s.sessionKey);
      const [sl, sc] = stLabel[s.status] || ["运行中", "pill-neutral"];
      const growthCls = s.growthBytes > 128 * 1024 * 1024 ? "accent-warn" : s.growthBytes > 0 ? "muted-sm" : "accent-good";

      html += `
        <tr class="session-row ${open ? "open" : ""}" data-skey="${esc(s.sessionKey)}">
          <td>
            <span class="expand-arrow">▸</span>
            <span class="pill ${sc}">${sl}</span>
            ${s.isLong && s.status !== "long" ? `<span class="pill pill-warn" style="margin-left:3px">长会话</span>` : ""}
            <span class="muted-sm mono" style="margin-left:4px">${esc(s.mode)}</span>
          </td>
          <td class="mono">${s.rootPid}${s.agyPid && s.agyPid !== s.rootPid ? ` <span class="muted-sm">→ ${s.agyPid}</span>` : ""}</td>
          <td class="num mono"><strong>${s.processCount}</strong></td>
          <td class="num mono">
            <strong>${fmtBytes(s.totalRssBytes, 1)}</strong>
            ${s.totalPssBytes != null ? `<div class="muted-sm">PSS ${fmtBytes(s.totalPssBytes, 1)}</div>` : ""}
          </td>
          <td class="num mono">
            ${fmtBytes(s.peakRssBytes, 1)}
            <div class="${growthCls}">${fmtSignedBytes(s.growthBytes)}</div>
          </td>
          <td class="num mono">${s.totalCpuPct.toFixed(1)}%</td>
          <td class="num mono">${s.totalFds != null ? s.totalFds : "--"} <span class="muted-sm">/ ${s.totalPtyFds} PTY</span></td>
          <td class="num mono ${s.isLong ? "accent-warn" : ""}">${fmtDuration(s.uptimeSec)}</td>
          <td class="mono muted-sm">${esc([s.workspace, s.modelHint].filter(Boolean).join(" · ") || "--")}</td>
        </tr>`;

      if (open) {
        const items = s.processes
          .map((p, idx) => {
            const branch = idx === 0 ? "●" : idx === s.processes.length - 1 ? "└─" : "├─";
            return `
              <div class="tree-item">
                <span class="tree-branch">${branch}</span>
                <span>${roleBadge(p.role)}</span>
                <span class="mono">PID ${p.pid}</span>
                <span class="mono">${esc(p.comm)}</span>
                <span class="mono"><strong>${fmtBytes(p.rssBytes, 1)}</strong>${p.pssBytes != null ? ` <span class="muted-sm">(P:${fmtBytes(p.pssBytes, 0)})</span>` : ""}</span>
                <span class="mono">${p.cpuPct.toFixed(1)}%</span>
                <span class="mono muted-sm">${p.fdCount != null ? p.fdCount + " FD" : "--"}${p.ptyCount ? ` · ${p.ptyCount}P` : ""}</span>
                <span class="mono muted-sm">${fmtDuration(p.uptimeSec)}</span>
                <span class="cmd-cell" title="${esc(p.cmdline)}">${esc(p.cmdline)}</span>
              </div>`;
          })
          .join("");
        html += `<tr class="tree-row"><td colspan="9"><div class="tree-panel">${items}</div></td></tr>`;
      }
    }
    setHtml(tbody, html);
  }

  function renderLeaderboardTable(agy) {
    const list = [...(agy.leaderboard || [])];
    if (state.leaderboardSort === "peak") {
      list.sort((a, b) => b.peakRssBytes - a.peakRssBytes || b.growthBytes - a.growthBytes);
    } else if (state.leaderboardSort === "duration") {
      list.sort((a, b) => b.durationSec - a.durationSec || b.peakRssBytes - a.peakRssBytes);
    } else {
      list.sort((a, b) => b.growthBytes - a.growthBytes || b.peakRssBytes - a.peakRssBytes);
    }

    const tbody = $("leaderboardTbody");
    if (list.length === 0) {
      setHtml(tbody, `<tr><td colspan="9"><div class="empty-state"><strong>暂无会话内存增长记录</strong><span>随着 agy 会话持续运行或结束，系统会自动记录每条会话的初始内存、峰值内存、净增长量与增长速率。</span></div></td></tr>`);
      return;
    }

    setHtml(
      tbody,
      list
        .map((item, idx) => {
          const rankCls = idx === 0 ? "top1" : idx === 1 ? "top2" : idx === 2 ? "top3" : "";
          const alivePill = item.alive ? `<span class="pill pill-good">运行中</span>` : `<span class="pill pill-neutral">已结束</span>`;
          const longPill = item.isLong ? `<span class="pill pill-warn" style="margin-left:3px">长会话</span>` : "";
          const growthCls = item.growthBytes >= 200 * 1024 * 1024 ? "accent-bad" : item.growthBytes >= 80 * 1024 * 1024 ? "accent-warn" : item.growthBytes > 0 ? "accent-cyan" : "accent-good";
          const rateTxt = item.growthRateBytesPerMin > 0 ? `+${fmtBytes(item.growthRateBytesPerMin, 1)}/min` : "平稳";
          const endedNote = !item.alive && item.endedAt ? ` · ${fmtClock(item.endedAt)} 结束` : "";
          return `
          <tr>
            <td class="num"><span class="rank-num mono ${rankCls}">${idx + 1}</span></td>
            <td>${alivePill}${longPill} <span class="muted-sm mono" style="margin-left:4px">${esc(item.mode)}</span></td>
            <td class="mono">${item.rootPid}${item.agyPid && item.agyPid !== item.rootPid ? ` <span class="muted-sm">→ ${item.agyPid}</span>` : ""}</td>
            <td class="num mono">${fmtBytes(item.initialRssBytes, 0)} → <strong>${fmtBytes(item.peakRssBytes, 1)}</strong></td>
            <td class="num mono ${growthCls}"><strong>${fmtSignedBytes(item.growthBytes)}</strong></td>
            <td class="num mono muted-sm">${rateTxt}</td>
            <td class="num mono ${item.isLong ? "accent-warn" : ""}">${fmtDuration(item.durationSec)}</td>
            <td class="num mono">${item.maxProcs}</td>
            <td class="mono muted-sm">${esc(([item.workspace, item.modelHint].filter(Boolean).join(" · ") || "--") + endedNote)}</td>
          </tr>`;
        })
        .join("")
    );
  }

  function renderAgyHygiene(snap) {
    const stg = snap.agyStorage || {};
    const pool = snap.processes.agy.poolReference || {};
    setHtml(
      $("agyStorageList"),
      `<div class="kv-row"><span class="kv-key">/tmp/agy-* 临时工作目录</span><span class="kv-val ${(stg.tmpAgyDirCount || 0) >= 40 ? "accent-warn" : ""}">${stg.tmpAgyDirCount || 0} 个 · ${fmtBytes(stg.tmpAgyBytes || 0, 1)}</span></div>
      <div class="kv-row"><span class="kv-key">agy-tui 账号 / brain 会话目录</span><span class="kv-val">${stg.accountCount || 0} 账号 · ${stg.brainSessionCount || 0} brain (${fmtBytes(stg.stateBytes || 0, 1)}${stg.stateTruncated ? "+" : ""})</span></div>
      <div class="kv-row"><span class="kv-key">Magpie usage.jsonl 日志体积</span><span class="kv-val">${fmtBytes(stg.usageLogBytes || 0, 1)}</span></div>`
    );

    setHtml(
      $("agyPoolConfigList"),
      `<div class="kv-row"><span class="kv-key">agy-tui 预热终端池上限 (MAX_SPARES)</span><span class="kv-val">${pool.tuiMaxSpares ?? 3} 个（空闲 10m 回收）</span></div>
      <div class="kv-row"><span class="kv-key">agy-tui 工具挂起上限 (MAX_PARKED)</span><span class="kv-val">${pool.tuiMaxParked ?? 32} 个并发挂起</span></div>
      <div class="kv-row"><span class="kv-key">agy-cli ACP 池默认上限</span><span class="kv-val">${pool.cliMaxProcsDefault ?? 16} 个（AGY_BRIDGE_MAX_PROCS）</span></div>`
    );
  }

  function renderTopProcesses(snap) {
    $("procTotalBadge").textContent = `${snap.processes.totalProcesses} 进程${snap.processes.totalZombies > 0 ? ` · ${snap.processes.totalZombies} 僵尸` : ""}`;
    const q = state.procSearch.trim().toLowerCase();
    let list = [...(snap.processes.topProcesses || [])];

    if (state.procRole === "agy") {
      list = list.filter((p) => p.inAgySession || p.role === "agy" || p.role === "tui-helper" || p.role === "mcp-helper" || p.role === "agy-sidecar");
    } else if (state.procRole === "core") {
      list = list.filter((p) => p.role === "magpie" || p.role === "bun-host" || p.role === "monitor");
    } else if (state.procRole === "other") {
      list = list.filter((p) => !p.inAgySession && p.role !== "magpie" && p.role !== "bun-host" && p.role !== "monitor");
    }

    if (q) {
      list = list.filter(
        (p) =>
          String(p.pid).includes(q) ||
          (p.comm || "").toLowerCase().includes(q) ||
          (p.cmdline || "").toLowerCase().includes(q) ||
          (p.role || "").toLowerCase().includes(q)
      );
    }

    if (state.procSort === "cpu") list.sort((a, b) => b.cpuPct - a.cpuPct);
    else if (state.procSort === "fd") list.sort((a, b) => (b.fdCount || 0) - (a.fdCount || 0));
    else list.sort((a, b) => b.rssBytes - a.rssBytes);

    const tbody = $("topProcTbody");
    if (list.length === 0) {
      setHtml(tbody, `<tr><td colspan="11"><div class="empty-state"><strong>没有匹配的进程</strong></div></td></tr>`);
      return;
    }

    const rolePill = (r) => {
      const m = { agy: "pill-violet", "tui-helper": "pill-info", "mcp-helper": "pill-good", "agy-sidecar": "pill-warn", magpie: "pill-info", "bun-host": "pill-violet" };
      return `<span class="pill ${m[r] || "pill-neutral"}">${esc(r)}</span>`;
    };

    setHtml(
      tbody,
      list
        .map(
          (p) => `
        <tr>
          <td class="num mono">${p.pid}</td>
          <td class="num mono muted-sm">${p.ppid}</td>
          <td>${rolePill(p.role)}</td>
          <td class="mono"><strong>${esc(p.comm)}</strong></td>
          <td class="num mono ${p.state === "Z" ? "accent-bad" : "muted-sm"}">${esc(p.state)}</td>
          <td class="num mono"><strong>${fmtBytes(p.rssBytes, 1)}</strong></td>
          <td class="num mono muted-sm">${p.pssBytes != null ? fmtBytes(p.pssBytes, 1) : "--"}</td>
          <td class="num mono">${p.cpuPct.toFixed(1)}%</td>
          <td class="num mono muted-sm">${p.fdCount != null ? p.fdCount : "--"}</td>
          <td class="num mono muted-sm">${fmtDuration(p.uptimeSec)}</td>
          <td><div class="cmd-cell" title="${esc(p.cmdline)}">${esc(p.cmdline)}</div></td>
        </tr>`
        )
        .join("")
    );
  }

  function syncAgyTabVisibility() {
    const t = state.agyModuleTab;
    $("agyTabTree")?.classList.toggle("hidden", t !== "tree");
    $("agyTabLeaderboard")?.classList.toggle("hidden", t !== "leaderboard");
    $("agyFilterBar")?.classList.toggle("hidden", t !== "tree");
    $("leaderboardSortSeg")?.classList.toggle("hidden", t !== "leaderboard");
  }

  // ---- Slide-Over Detail Drawer & Agent JSON Preview ----
  const DRAWER_TITLES = {
    service: "Magpie 服务、路由与模型明细",
    net: "网络、TCP 连接与句柄配额 (FD/PTY)",
    infra: "磁盘空间、Cgroup 与宿主机规格",
    agy: "agy 存储卫生与运行池参数",
    procs: "全量进程资源排行 (Top 40)",
    agent: "AI Agent / 模型棱镜接入",
  };

  function syncDrawerTabs() {
    const t = state.drawerTab;
    const titleEl = $("drawerTitle");
    if (titleEl) titleEl.textContent = DRAWER_TITLES[t] || "系统与服务详情";
    $("drawerTabs")
      ?.querySelectorAll("button[data-dtab]")
      .forEach((b) => b.classList.toggle("active", b.dataset.dtab === t));
    ["service", "net", "infra", "agy", "procs", "agent"].forEach((id) => {
      $(`dpanel-${id}`)?.classList.toggle("hidden", id !== t);
    });
  }

  function openDrawer(tab = "service") {
    state.drawerTab = DRAWER_TITLES[tab] ? tab : "service";
    state.drawerOpen = true;
    $("drawerBackdrop")?.classList.remove("hidden");
    $("detailDrawer")?.classList.remove("hidden");
    syncDrawerTabs();
    if (state.snapshot) renderActiveDrawerTab(state.snapshot);
    if (state.drawerTab === "agent") loadAgentPreview();
  }

  function closeDrawer() {
    state.drawerOpen = false;
    $("drawerBackdrop")?.classList.add("hidden");
    $("detailDrawer")?.classList.add("hidden");
  }

  async function loadAgentPreview() {
    const el = $("agentJsonPreview");
    if (!el) return;
    state.lastAgentFetchAt = Date.now();
    try {
      const headers = {};
      if (window.__KEY__) headers["x-mon-key"] = window.__KEY__;
      const ep = state.agentScope === "diagnose" ? `api/agent/diagnose?safePct=${state.safePct}` : `api/agent/telemetry?scope=${encodeURIComponent(state.agentScope)}`;
      const res = await fetch(ep, { headers, cache: "no-store" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      const text = JSON.stringify(json, null, 2);
      state.agentJsonText = text;
      el.textContent = text;
    } catch (err) {
      el.textContent = `加载失败: ${err.message}`;
    }
  }

  async function copyTextWithFeedback(btn, text, okLabel = "已复制 ✓") {
    if (!btn || !text) return;
    const orig = btn.textContent;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        const ta = document.createElement("textarea");
        ta.value = text;
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        document.execCommand("copy");
        ta.remove();
      }
      btn.textContent = okLabel;
      setTimeout(() => {
        btn.textContent = orig;
      }, 1500);
    } catch {
      btn.textContent = "复制受限，请手动选中";
      setTimeout(() => {
        btn.textContent = orig;
      }, 1800);
    }
  }

  // ---- Real-Time SSE Streaming (with automatic polling fallback) ----
  function updateStreamStatusUI(extraNote = "") {
    const badge = $("streamBadge");
    const snap = state.snapshot;
    const sec = state.intervalMs > 0 ? `${Math.round(state.intervalMs / 1000)}s` : "";
    const cfg = {
      live: {
        cls: "pill pill-good",
        dot: "pulse-dot",
        label: `实时推送 · ${sec}`,
        footer: `SSE 实时推送 (${sec}) · 采样 ${snap?.sampleMs ?? "--"}ms · 切走页面自动断开`,
      },
      connecting: {
        cls: "pill pill-info",
        dot: "pulse-dot",
        label: "实时连接中…",
        footer: extraNote || "正在建立 SSE 实时推送长连接…",
      },
      polling: {
        cls: "pill pill-warn",
        dot: "pulse-dot",
        label: `轮询模式 · ${sec}`,
        footer: extraNote || `已自动降级为 HTTP 轮询 (${sec})，稍后自动重试 SSE 长连接`,
      },
      paused: {
        cls: "pill pill-neutral",
        dot: "static-dot",
        label: "已暂停",
        footer: "已暂停实时推送 · 点击右上角刷新按钮可手动采样一次",
      },
    };
    const item = cfg[state.streamMode] || cfg.connecting;
    if (badge) {
      badge.className = item.cls;
      setHtml(badge, `<span class="${item.dot}"></span><span>${item.label}</span>`);
    }
    const footerEl = $("footerStatus");
    if (footerEl) footerEl.textContent = extraNote || item.footer;
  }

  function setStreamMode(mode, extraNote = "") {
    state.streamMode = mode;
    updateStreamStatusUI(extraNote);
  }

  function applyHistoryPoint(pt) {
    if (!pt || typeof pt.ts !== "number") return;
    const hist = state.history;
    const last = hist[hist.length - 1];
    if (!last || pt.ts > last.ts) {
      hist.push(pt);
      if (hist.length > 180) hist.splice(0, hist.length - 180);
    } else if (pt.ts === last.ts) {
      hist[hist.length - 1] = pt;
    }
  }

  async function fetchSnapshot(force = false) {
    if (state.fetching) return;
    state.fetching = true;
    if (force) $("btnRefresh")?.classList.add("spinning");
    try {
      const headers = {};
      if (window.__KEY__) headers["x-mon-key"] = window.__KEY__;
      const res = await fetch(force ? "api/snapshot?force=1" : "api/snapshot", { headers, cache: "no-store" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (data.snapshot) state.snapshot = data.snapshot;
      if (Array.isArray(data.history)) state.history = data.history;
      render();
    } catch (err) {
      updateStreamStatusUI(`采样失败 (${err.message})，将自动重试…`);
    } finally {
      state.fetching = false;
      $("btnRefresh")?.classList.remove("spinning");
    }
  }

  function stopRealtime() {
    state.streamGen++;
    if (state.streamAbort) {
      try {
        state.streamAbort.abort();
      } catch {
        // Ignore abort error
      }
      state.streamAbort = null;
    }
    if (state.timer) {
      clearInterval(state.timer);
      state.timer = null;
    }
    if (state.reconnectTimer) {
      clearTimeout(state.reconnectTimer);
      state.reconnectTimer = null;
    }
    if (state.sseRetryTimer) {
      clearTimeout(state.sseRetryTimer);
      state.sseRetryTimer = null;
    }
  }

  function startPollingFallback(note = "") {
    stopRealtime();
    if (state.intervalMs <= 0 || document.hidden) {
      setStreamMode("paused");
      return;
    }
    setStreamMode("polling", note);
    state.timer = setInterval(() => fetchSnapshot(false), state.intervalMs);
    // Periodically try upgrading back to SSE long-connection
    state.sseRetryTimer = setTimeout(() => {
      if (!document.hidden && state.intervalMs > 0) {
        state.streamFailCount = 0;
        connectStream();
      }
    }, 30_000);
  }

  function dispatchSseBlock(block) {
    let evName = "message";
    const dataLines = [];
    for (const line of block.split("\n")) {
      if (!line || line.startsWith(":")) continue;
      if (line.startsWith("event:")) evName = line.slice(6).trim();
      else if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
    }
    if (dataLines.length === 0) return;
    let payload;
    try {
      payload = JSON.parse(dataLines.join("\n"));
    } catch {
      return;
    }
    if (evName === "init") {
      if (payload.snapshot) state.snapshot = payload.snapshot;
      if (Array.isArray(payload.history)) state.history = payload.history;
      render();
    } else if (evName === "tick") {
      if (payload.snapshot) state.snapshot = payload.snapshot;
      if (payload.point) applyHistoryPoint(payload.point);
      render();
    }
  }

  async function connectStream() {
    stopRealtime();
    if (state.intervalMs <= 0 || document.hidden) {
      setStreamMode("paused");
      return;
    }
    if (typeof ReadableStream === "undefined" || typeof TextDecoder === "undefined") {
      startPollingFallback("当前浏览器不支持流式读取，已使用轮询模式");
      return;
    }

    const gen = ++state.streamGen;
    const ac = new AbortController();
    state.streamAbort = ac;
    setStreamMode("connecting");

    try {
      const headers = { Accept: "text/event-stream" };
      if (window.__KEY__) headers["x-mon-key"] = window.__KEY__;
      const res = await fetch(`api/stream?interval=${state.intervalMs}`, {
        headers,
        cache: "no-store",
        signal: ac.signal,
      });
      if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);

      state.streamFailCount = 0;
      setStreamMode("live");

      const reader = res.body.getReader();
      const decoder = new TextDecoder("utf-8");
      let buf = "";

      while (gen === state.streamGen) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        if (buf.includes("\r")) buf = buf.replace(/\r\n/g, "\n");
        let splitAt;
        while ((splitAt = buf.indexOf("\n\n")) !== -1) {
          const block = buf.slice(0, splitAt);
          buf = buf.slice(splitAt + 2);
          dispatchSseBlock(block);
        }
      }

      if (gen === state.streamGen && !document.hidden && state.intervalMs > 0) {
        throw new Error("stream closed");
      }
    } catch (err) {
      if (ac.signal.aborted || gen !== state.streamGen) return;
      state.streamFailCount++;
      if (state.streamFailCount >= 3) {
        startPollingFallback(`SSE 暂不可用 (${err.message})，已自动切换为轮询模式`);
      } else {
        const delayMs = Math.min(8000, 1000 * 2 ** (state.streamFailCount - 1));
        setStreamMode("connecting", `SSE 重连中 (${Math.round(delayMs / 1000)}s)…`);
        state.reconnectTimer = setTimeout(() => {
          if (gen === state.streamGen && !document.hidden && state.intervalMs > 0) {
            connectStream();
          }
        }, delayMs);
      }
    }
  }

  function startRealtime() {
    if (state.intervalMs <= 0 || document.hidden) {
      stopRealtime();
      setStreamMode("paused");
      return;
    }
    state.streamFailCount = 0;
    connectStream();
  }

  // ---- Event Wiring ----
  document.querySelectorAll(".topbar .seg-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".topbar .seg-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      state.intervalMs = Number(btn.dataset.interval) || 0;
      startRealtime();
    });
  });

  $("btnRefresh")?.addEventListener("click", () => fetchSnapshot(true));
  $("btnTheme")?.addEventListener("click", () => {
    const cur = document.documentElement.getAttribute("data-theme");
    document.documentElement.setAttribute("data-theme", cur === "light" ? "dark" : "light");
    render();
  });

  $("rightChartTabs")?.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-tab]");
    if (!btn) return;
    $("rightChartTabs").querySelectorAll("button").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    state.rightChartTab = btn.dataset.tab;
    renderRightChart();
  });

  $("quotaProviderFilters")?.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-qprov]");
    if (!btn) return;
    state.quotaProvider = btn.dataset.qprov;
    if (state.snapshot) renderQuotasSection(state.snapshot);
  });

  $("btnQuotaTight")?.addEventListener("click", () => {
    state.quotaTightOnly = !state.quotaTightOnly;
    $("btnQuotaTight").classList.toggle("active", state.quotaTightOnly);
    if (state.snapshot) renderQuotasSection(state.snapshot);
  });

  $("safePctSeg")?.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-safe]");
    if (!btn) return;
    $("safePctSeg").querySelectorAll("button").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    state.safePct = Number(btn.dataset.safe) || 85;
    render();
  });

  $("perSessSeg")?.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-mb]");
    if (!btn) return;
    $("perSessSeg").querySelectorAll("button").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    state.overrideSessionMb = Number(btn.dataset.mb) || 0;
    render();
  });

  $("agyModuleTabs")?.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-mtab]");
    if (!btn) return;
    $("agyModuleTabs").querySelectorAll("button").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    state.agyModuleTab = btn.dataset.mtab;
    syncAgyTabVisibility();
  });

  $("agyFilterBar")?.addEventListener("click", (e) => {
    const chip = e.target.closest("button[data-filter]");
    if (!chip) return;
    $("agyFilterBar").querySelectorAll(".chip").forEach((b) => b.classList.remove("active"));
    chip.classList.add("active");
    state.agyFilter = chip.dataset.filter;
    if (state.snapshot) renderAgyTreeTable(state.snapshot.processes.agy);
  });

  $("leaderboardSortSeg")?.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-lsort]");
    if (!btn) return;
    $("leaderboardSortSeg").querySelectorAll("button").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    state.leaderboardSort = btn.dataset.lsort;
    if (state.snapshot) renderLeaderboardTable(state.snapshot.processes.agy);
  });

  $("agySessionTbody")?.addEventListener("click", (e) => {
    const jump = e.target.closest("button[data-jump-tab]");
    if (jump) {
      const targetTab = jump.dataset.jumpTab;
      state.agyModuleTab = targetTab;
      $("agyModuleTabs")?.querySelectorAll("button").forEach((b) => b.classList.toggle("active", b.dataset.mtab === targetTab));
      syncAgyTabVisibility();
      return;
    }
    const row = e.target.closest("tr.session-row");
    if (!row) return;
    const key = row.dataset.skey;
    if (!key) return;
    if (state.expandedSessions.has(key)) state.expandedSessions.delete(key);
    else state.expandedSessions.add(key);
    if (state.snapshot) renderAgyTreeTable(state.snapshot.processes.agy);
  });

  $("procSearch")?.addEventListener("input", (e) => {
    state.procSearch = e.target.value;
    if (state.snapshot) renderTopProcesses(state.snapshot);
  });
  $("procRoleSeg")?.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-role]");
    if (!btn) return;
    $("procRoleSeg").querySelectorAll("button").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    state.procRole = btn.dataset.role;
    if (state.snapshot) renderTopProcesses(state.snapshot);
  });
  $("procSortSeg")?.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-sort]");
    if (!btn) return;
    $("procSortSeg").querySelectorAll("button").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    state.procSort = btn.dataset.sort;
    if (state.snapshot) renderTopProcesses(state.snapshot);
  });

  // Drawer open/close/tab/agent wiring
  document.addEventListener("click", (e) => {
    const opener = e.target.closest("[data-open-drawer]");
    if (opener) {
      openDrawer(opener.dataset.openDrawer || "service");
    }
  });
  $("btnCloseDrawer")?.addEventListener("click", closeDrawer);
  $("drawerBackdrop")?.addEventListener("click", closeDrawer);
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && state.drawerOpen) closeDrawer();
  });
  $("drawerTabs")?.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-dtab]");
    if (!btn) return;
    state.drawerTab = btn.dataset.dtab;
    syncDrawerTabs();
    if (state.snapshot) renderActiveDrawerTab(state.snapshot);
    if (state.drawerTab === "agent") loadAgentPreview();
  });
  $("agentScopeSeg")?.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-ascope]");
    if (!btn) return;
    $("agentScopeSeg").querySelectorAll("button").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    state.agentScope = btn.dataset.ascope;
    loadAgentPreview();
  });
  $("btnCopyAgentJson")?.addEventListener("click", () => {
    copyTextWithFeedback($("btnCopyAgentJson"), state.agentJsonText || $("agentJsonPreview")?.textContent || "");
  });
  $("btnCopyMcpCfg")?.addEventListener("click", () => {
    const origin = location.origin && location.origin !== "null" ? location.origin : "https://<your-magpie-host>";
    const cfg = JSON.stringify(
      {
        mcpServers: {
          "magpie-monitor": {
            type: "http",
            url: `${origin}/mcp/magpie/tools/magpie-monitor`,
            headers: { Authorization: "Bearer <MAGPIE_GATEWAY_KEY>" },
          },
        },
      },
      null,
      2
    );
    copyTextWithFeedback($("btnCopyMcpCfg"), cfg);
  });

  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      stopRealtime();
      if (state.intervalMs > 0) setStreamMode("paused", "页面已切到后台，已自动断开实时流以节省资源");
    } else {
      startRealtime();
    }
  });

  window.addEventListener("pagehide", () => stopRealtime());

  syncAgyTabVisibility();
  render();
  startRealtime();
})();
