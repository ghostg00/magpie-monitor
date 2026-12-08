// Magpie Monitor zero-dependency frontend SPA.
// Uses relative API URLs ("api/snapshot") so it works transparently both on
// 127.0.0.1:<port> (desktop) and under /_magpie/plugin/<tok>/_magpie/service/ (magpie web).

(() => {
  const state = {
    snapshot: window.__INIT__?.snapshot || null,
    history: window.__INIT__?.history || [],
    intervalMs: 5000,
    timer: null,
    fetching: false,
    safePct: 85,
    overrideSessionMb: 0, // 0 = auto calibrated
    rightChartTab: "cpu",
    agyFilter: "all",
    expandedSessions: new Set(),
    procSearch: "",
    procRole: "all",
    procSort: "rss",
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
    const sign = n > 0 ? "+" : "-";
    return sign + fmtBytes(Math.abs(n), 1);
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
    const d = Math.floor(h / 24);
    return `${d}d ${h % 24}h`;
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

  // ---- Sparkline & HiDPI SVG Charts ----
  function renderSparkline(container, values, colorVar, maxVal = 100) {
    if (!container) return;
    if (!values || values.length < 2) {
      container.innerHTML = `<div class="muted-sm" style="padding-top:12px">等待下一次采样绘制曲线…</div>`;
      return;
    }
    const w = 280;
    const h = 42;
    const top = Math.max(maxVal, ...values, 1);
    const pts = values.map((v, i) => {
      const x = (i / (values.length - 1)) * w;
      const y = h - 3 - (Math.max(0, v) / top) * (h - 6);
      return [x, y];
    });
    const dLine = pts.map(([x, y], i) => `${i === 0 ? "M" : "L"}${x.toFixed(1)},${y.toFixed(1)}`).join(" ");
    const dArea = `${dLine} L${w},${h} L0,${h} Z`;
    const gradId = "spk_" + Math.random().toString(36).slice(2, 7);
    container.innerHTML = `
      <svg viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" style="width:100%;height:100%;display:block">
        <defs>
          <linearGradient id="${gradId}" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="var(${colorVar})" stop-opacity="0.32"/>
            <stop offset="100%" stop-color="var(${colorVar})" stop-opacity="0.02"/>
          </linearGradient>
        </defs>
        <path d="${dArea}" fill="url(#${gradId})"/>
        <path d="${dLine}" fill="none" stroke="var(${colorVar})" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>
      </svg>`;
  }

  function renderMultiLineChart(container, history, opts) {
    const { series, yMax, yFmt, threshold, emptyMsg } = opts;
    if (!container) return;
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
    if (!opts?.exactYMax) maxV *= 1.08;

    const xOf = (i) => padL + (i / (history.length - 1)) * plotW;
    const yOf = (v) => padT + plotH - (Math.max(0, v) / maxV) * plotH;

    // Gridlines (4 ticks)
    let gridSvg = "";
    for (let t = 0; t <= 3; t++) {
      const val = (maxV * t) / 3;
      const y = yOf(val);
      gridSvg += `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" stroke="var(--border)" stroke-dasharray="${t === 0 ? "" : "3 4"}" stroke-width="1"/>`;
      gridSvg += `<text x="${padL - 7}" y="${(y + 3.5).toFixed(1)}" text-anchor="end" fill="var(--muted)" font-size="10" font-family="var(--mono)">${esc(yFmt(val))}</text>`;
    }

    // X time ticks (start, mid, end)
    const xIndices = [0, Math.floor((history.length - 1) / 2), history.length - 1];
    for (const idx of xIndices) {
      const x = xOf(idx);
      const anchor = idx === 0 ? "start" : idx === history.length - 1 ? "end" : "middle";
      gridSvg += `<text x="${x.toFixed(1)}" y="${H - 5}" text-anchor="${anchor}" fill="var(--muted)" font-size="10" font-family="var(--mono)">${fmtClock(history[idx].ts)}</text>`;
    }

    // Optional threshold line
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
        const gid = `cg_${sIdx}_${Math.random().toString(36).slice(2, 6)}`;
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

  // ---- Interactive Concurrency Recomputation ----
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

    // Header health & meta
    const healthEl = $("healthBadge");
    const hMap = {
      healthy: { cls: "pill pill-good", text: "健康" },
      warn: { cls: "pill pill-warn", text: `需关注 (${snap.alerts.length})` },
      critical: { cls: "pill pill-bad", text: `告警 (${snap.alerts.length})` },
    };
    const hm = hMap[snap.health] || hMap.healthy;
    healthEl.className = hm.cls;
    healthEl.innerHTML = `<span class="pulse-dot"></span><span>${hm.text}</span>`;

    const envTag = isContainer
      ? `容器模式 · Cgroup ${snap.meta.cgroupVersion} · 限额 ${fmtBytes(snap.pod.memory.limitBytes, 1)}`
      : `${snap.meta.platform} 主机模式 · 物理内存 ${fmtBytes(snap.host.memory.totalBytes, 1)}`;
    $("metaChips").textContent = `${snap.meta.hostname}  |  ${envTag}  |  运行 ${fmtDuration(snap.meta.uptimeSec)}  |  采样 ${snap.sampleMs}ms  |  更新 ${fmtClock(snap.ts)}`;
    $("footerBuild").textContent = `magpie-monitor v${snap.version} (${snap.build})`;

    // Alerts
    const alertStrip = $("alertStrip");
    if (snap.alerts && snap.alerts.length > 0) {
      alertStrip.classList.remove("hidden");
      alertStrip.innerHTML = snap.alerts
        .map(
          (a) =>
            `<div class="alert-item ${a.level === "critical" ? "critical" : "warn"}">
              <span class="pill ${a.level === "critical" ? "pill-bad" : "pill-warn"}">${a.level === "critical" ? "严重" : "预警"}</span>
              <div><div class="alert-title">${esc(a.title)}</div><div class="alert-detail">${esc(a.detail)}</div></div>
            </div>`
        )
        .join("");
    } else {
      alertStrip.classList.add("hidden");
      alertStrip.innerHTML = "";
    }

    // KPI 1: Memory
    const cap = snap.capacity;
    const memLimit = cap.effectiveLimitBytes || 1;
    const memWs = cap.currentWorkingSetBytes || 0;
    const memPct = (memWs / memLimit) * 100;
    $("memCardTitle").textContent = isContainer ? "容器内存水位 (Cgroup WorkingSet)" : "系统内存水位";
    const mpBadge = $("memPctBadge");
    mpBadge.textContent = `${memPct.toFixed(1)}%`;
    mpBadge.className = `pill mono ${memPct >= 90 ? "pill-bad" : memPct >= 80 ? "pill-warn" : "pill-info"}`;
    $("memUsedBig").textContent = fmtBytes(memWs, 2);
    $("memLimitSub").textContent = `/ ${fmtBytes(memLimit, 1)}`;

    const split = snap.processes.memorySplit;
    const agyB = split.agyBytes || 0;
    const coreB = (split.magpieBytes || 0) + (split.bunBytes || 0);
    const otherB = Math.max(0, memWs - agyB - coreB);
    const cacheB = isContainer ? snap.pod.memory.inactiveFileBytes || 0 : snap.host.memory.cachedBytes || 0;

    const pctOf = (v) => Math.min(100, Math.max(0, (v / memLimit) * 100)).toFixed(2) + "%";
    const bar = $("memStackBar");
    bar.children[0].style.width = pctOf(agyB);
    bar.children[1].style.width = pctOf(coreB);
    bar.children[2].style.width = pctOf(otherB);
    bar.children[3].style.width = pctOf(cacheB);

    $("memLegend").innerHTML = `
      <span class="lg-item"><i class="dot dot-violet"></i>agy ${fmtBytes(agyB, 1)}</span>
      <span class="lg-item"><i class="dot dot-cyan"></i>核心 ${fmtBytes(coreB, 1)}</span>
      <span class="lg-item"><i class="dot dot-slate"></i>其他 ${fmtBytes(otherB, 1)}</span>
      <span class="lg-item"><i class="dot dot-amber"></i>缓存 ${fmtBytes(cacheB, 1)}</span>`;

    const oomKills = snap.pod.memory.oomKillCount || 0;
    $("memFoot").innerHTML = `
      <span>不可回收 Anon <strong class="mono">${snap.pod.memory.anonBytes != null ? fmtBytes(snap.pod.memory.anonBytes, 1) : fmtBytes(split.totalRssBytes, 1)}</strong></span>
      <span>历史峰值 <strong class="mono">${snap.pod.memory.peakBytes != null ? fmtBytes(snap.pod.memory.peakBytes, 1) : "--"}</strong></span>
      <span>OOMKill <strong class="mono ${oomKills > 0 ? "accent-bad" : "accent-good"}">${oomKills}</strong></span>`;

    // KPI 2: Concurrency Estimator
    const est = computeClientEstimate(cap);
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

    // KPI 3: CPU & Load
    $("cpuCardTitle").textContent = isContainer ? "容器 CPU 与宿主机负载" : "系统 CPU 与负载";
    $("cpuPctBig").textContent = `${Number(snap.pod.cpuPct || 0).toFixed(1)}%`;
    const cpuLimText = snap.pod.cpuLimitCores != null ? `${snap.pod.cpuCoresUsed} / ${snap.pod.cpuLimitCores} 核` : `${snap.pod.cpuCoresUsed} / ${snap.host.cpuCores} 核`;
    $("cpuCoresSub").textContent = cpuLimText;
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
    renderSparkline(
      $("cpuSpark"),
      state.history.map((h) => h.podCpuPct),
      "--cyan",
      100
    );
    const ld = snap.host.load;
    $("cpuFoot").innerHTML = `
      <span>Load <strong class="mono">${ld.load1.toFixed(2)} / ${ld.load5.toFixed(2)} / ${ld.load15.toFixed(2)}</strong></span>
      <span>宿主机 CPU <strong class="mono">${snap.host.cpuPct.toFixed(1)}%</strong></span>`;

    // KPI 4: agy Sessions
    const agy = snap.processes.agy;
    $("agySessBig").textContent = String(agy.sessionCount);
    $("agyProcSub").textContent = `会话 · ${agy.processCount} 子进程`;
    $("agyRatioBadge").textContent = agy.sessionCount > 0 ? `平均 ${agy.avgProcsPerSession} 进程/会话` : "暂无活跃会话";

    const longCount = (agy.sessions || []).filter((s) => s.isLong).length;
    const issueCount = (agy.sessions || []).filter((s) => s.status === "zombie" || s.mode === "agy-orphan").length;
    const pills = [
      { n: agy.byStatus.active, label: "活跃", cls: "pill-good" },
      { n: agy.byStatus.tools, label: "含工具", cls: "pill-info" },
      { n: longCount, label: "长会话", cls: "pill-warn" },
      { n: agy.byStatus.spare, label: "热备/空闲", cls: "pill-neutral" },
      { n: issueCount, label: "异常", cls: "pill-bad" },
    ];
    $("agyStatusPills").innerHTML = pills
      .map((x) => `<span class="pill ${x.n > 0 ? x.cls : "pill-neutral"} mono">${x.label} ${x.n}</span>`)
      .join("");
    $("agyFoot").innerHTML = `
      <span>agy 总内存 <strong class="mono">${fmtBytes(agy.totalRssBytes, 1)}</strong></span>
      <span>网关在途 <strong class="mono">${snap.gateway.requests}</strong> · 工具挂起 <strong class="mono">${snap.gateway.toolsParked}</strong></span>`;

    // Row 2: Charts
    renderMultiLineChart($("memChartStage"), state.history, {
      series: [
        { label: "总内存 WorkingSet", color: "--cyan", area: true, width: 2.2, get: (h) => h.podMemWs },
        { label: "agy 会话群内存", color: "--violet", area: true, width: 2, get: (h) => h.agyMem },
      ],
      yMax: Math.max(est.safeLimit, memWs * 1.15),
      yFmt: (v) => fmtBytes(v, 1),
      threshold: { value: est.safeLimit, label: `${est.safePct}% 安全线 (${fmtBytes(est.safeLimit, 1)})` },
      emptyMsg: "每 5 秒自动采样，2 个点后绘制内存与 agy 进程群曲线",
    });

    renderRightChart();

    // Row 3: agy Session Profile & Tree Table
    renderAgySection(snap);

    // Row 4: Ops Panels
    renderOpsPanels(snap);

    // Row 5: Top Processes
    renderTopProcesses(snap);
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

  function renderAgySection(snap) {
    const agy = snap.processes.agy;
    const ls = agy.liveMemoryStats;
    const hs = agy.historicalPeakStats;

    $("sessionProfileStrip").innerHTML = `
      <div class="profile-box">
        <div class="profile-label">当前存活会话 / 子进程</div>
        <div class="profile-val mono">${agy.sessionCount} <span class="muted-sm">/ ${agy.processCount} 进程</span></div>
        <div class="profile-note">平均 ${agy.avgProcsPerSession || "--"} 个进程 / 会话</div>
      </div>
      <div class="profile-box">
        <div class="profile-label">实测单会话均值 / 中位数</div>
        <div class="profile-val mono">${ls.count > 0 ? fmtBytes(ls.avg, 0) : hs.count > 0 ? fmtBytes(hs.avg, 0) : "--"}</div>
        <div class="profile-note">中位数 ${ls.count > 0 ? fmtBytes(ls.median, 0) : hs.count > 0 ? fmtBytes(hs.median, 0) : "--"}</div>
      </div>
      <div class="profile-box">
        <div class="profile-label">单会话 P90 / 历史最高峰值</div>
        <div class="profile-val mono">${hs.count > 0 ? fmtBytes(hs.p90, 0) : "--"}</div>
        <div class="profile-note">最高单会话 ${hs.count > 0 ? fmtBytes(hs.max, 0) : "--"}</div>
      </div>
      <div class="profile-box">
        <div class="profile-label">单会话最小 / 实时最大</div>
        <div class="profile-val mono">${ls.count > 0 ? `${fmtBytes(ls.min, 0)} ~ ${fmtBytes(ls.max, 0)}` : "--"}</div>
        <div class="profile-note">含完整子进程树 RSS</div>
      </div>
      <div class="profile-box">
        <div class="profile-label">最长存活会话时长</div>
        <div class="profile-val mono ${agy.longestSessionSec >= 1800 ? "accent-warn" : ""}">${agy.longestSessionSec > 0 ? fmtDuration(agy.longestSessionSec) : "--"}</div>
        <div class="profile-note">≥5m 标记为长会话</div>
      </div>
      <div class="profile-box">
        <div class="profile-label">已观测会话样本</div>
        <div class="profile-val mono">${agy.sessionCount + agy.completedObservedCount}</div>
        <div class="profile-note">当前 ${agy.sessionCount} + 历史 ${agy.completedObservedCount}</div>
      </div>`;

    const filtered = agy.sessions.filter((s) => {
      if (state.agyFilter === "all") return true;
      if (state.agyFilter === "active") return s.status === "active";
      if (state.agyFilter === "tools") return s.hasMcpTools;
      if (state.agyFilter === "long") return s.isLong;
      if (state.agyFilter === "spare") return s.status === "spare";
      if (state.agyFilter === "issue") return s.status === "zombie" || s.status === "orphan";
      return true;
    });

    const tbody = $("agySessionTbody");
    if (filtered.length === 0) {
      const msg =
        agy.sessions.length === 0
          ? "当前环境中没有存活的 agy / tui-helper 子进程。产生第一条 agy 请求后，这里会自动展示每个会话的子进程树、实时 RSS/PSS 内存、长会话增长量并校准并发容量预估。"
          : "当前筛选条件下没有匹配的 agy 会话。";
      tbody.innerHTML = `<tr><td colspan="9"><div class="empty-state"><strong>暂无 agy 会话进程</strong><span>${esc(msg)}</span></div></td></tr>`;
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
    tbody.innerHTML = html;
  }

  function renderOpsPanels(snap) {
    // Panel 1: Magpie core + Today usage + Active requests
    const gwBadge = $("gwReachBadge");
    gwBadge.className = snap.gateway.reachable ? "pill pill-good" : "pill pill-warn";
    gwBadge.textContent = snap.gateway.reachable ? "网关在线" : "网关未连上";

    const core = snap.processes.core;
    const coreRows = [];
    if (core.magpie) {
      coreRows.push(
        `<div class="kv-row"><span class="kv-key"><span class="pill pill-info">magpie</span> PID ${core.magpie.pid}</span><span class="kv-val">${fmtBytes(core.magpie.rssBytes, 1)} · ${core.magpie.cpuPct}% · ${core.magpie.threads} 线程 · ${core.magpie.fdCount ?? "--"} FD</span></div>`
      );
    } else {
      coreRows.push(`<div class="kv-row"><span class="kv-key">magpie 主进程</span><span class="kv-val muted-sm">未在当前命名空间发现</span></div>`);
    }
    if (core.bunHosts.length > 0) {
      for (const b of core.bunHosts) {
        coreRows.push(
          `<div class="kv-row"><span class="kv-key"><span class="pill pill-violet">bun 宿主</span> PID ${b.pid}</span><span class="kv-val">${fmtBytes(b.rssBytes, 1)} · ${b.cpuPct}% · ${b.childCount} 子进程 · ${b.fdCount ?? "--"} FD</span></div>`
        );
      }
    }
    if (core.monitor) {
      coreRows.push(
        `<div class="kv-row"><span class="kv-key"><span class="pill pill-neutral">本监控插件</span> PID ${core.monitor.pid}</span><span class="kv-val">${fmtBytes(core.monitor.rssBytes, 1)} · ${core.monitor.cpuPct}% · ${snap.sampleMs}ms</span></div>`
      );
    }
    $("coreProcList").innerHTML = coreRows.join("");

    const td = snap.gateway.today;
    $("todayUsageGrid").innerHTML = td
      ? `
        <div class="mini-tile"><span>今日请求 (失败/重试)</span><strong>${fmtCompactNum(td.requests)} <small class="muted-sm">(${td.failed}/${td.retried})</small></strong></div>
        <div class="mini-tile"><span>Prompt 缓存命中率</span><strong class="${td.cacheHitPct >= 40 ? "accent-good" : ""}">${td.cacheHitPct.toFixed(1)}%</strong></div>
        <div class="mini-tile"><span>今日输入 / 缓存读</span><strong>${fmtCompactNum(td.inputTokens)} / ${fmtCompactNum(td.cacheReadTokens)}</strong></div>
        <div class="mini-tile"><span>今日输出 / 速度</span><strong>${fmtCompactNum(td.outputTokens)} <small class="muted-sm">${td.outputTps > 0 ? td.outputTps.toFixed(1) + " t/s" : ""}</small></strong></div>`
      : `<div class="muted-sm" style="grid-column:span 2">未获取到 Magpie 今日用量（本地预览或网关未启动）</div>`;

    $("gwInflightSummary").textContent = `${snap.gateway.requests} 在途 · ${snap.gateway.waiting} 排队 · ${snap.gateway.toolsParked} 工具挂起`;
    const active = snap.gateway.active || [];
    if (active.length === 0) {
      $("activeReqList").innerHTML = `<div class="muted-sm" style="padding:6px 2px">当前无正在转发的在途请求</div>`;
    } else {
      $("activeReqList").innerHTML = active
        .slice(0, 12)
        .map(
          (a) => `
          <div class="req-item">
            <div class="req-model" title="${esc(a.provider + "/" + a.model)}">${esc(a.model || a.provider || "routing")} <span class="muted-sm">${esc(a.agent)}</span></div>
            <div class="mono muted-sm">${esc(a.phase || "run")} · ${(a.millis / 1000).toFixed(1)}s</div>
          </div>`
        )
        .join("");
    }

    // Panel 2: Network, TCP & Quotas
    const net = snap.network;
    $("netRxRate").textContent = fmtRate(net.rxBytesPerSec);
    $("netTxRate").textContent = fmtRate(net.txBytesPerSec);
    $("netRxTotal").textContent = `累计 ${fmtBytes(net.totalRxBytes, 1)}${net.rxDrops + net.rxErrors > 0 ? ` · 错/丢 ${net.rxErrors + net.rxDrops}` : ""}`;
    $("netTxTotal").textContent = `累计 ${fmtBytes(net.totalTxBytes, 1)}${net.txDrops + net.txErrors > 0 ? ` · 错/丢 ${net.txErrors + net.txDrops}` : ""}`;

    const tcp = snap.tcp;
    $("tcpTotalBadge").textContent = `${tcp.total}${tcp.truncated ? "+" : ""} TCP`;
    const st = tcp.states || {};
    const cwCls = (st.CLOSE_WAIT || 0) >= 200 ? "bad" : (st.CLOSE_WAIT || 0) >= 50 ? "warn" : "";
    $("tcpStateGrid").innerHTML = `
      <div class="tcp-cell"><span>ESTABLISHED</span><strong class="accent-good">${st.ESTABLISHED || 0}</strong></div>
      <div class="tcp-cell"><span>TIME_WAIT</span><strong>${st.TIME_WAIT || 0}</strong></div>
      <div class="tcp-cell ${cwCls}"><span>CLOSE_WAIT</span><strong>${st.CLOSE_WAIT || 0}</strong></div>
      <div class="tcp-cell"><span>LISTEN</span><strong>${st.LISTEN || 0}</strong></div>
      <div class="tcp-cell"><span>SYN_SENT</span><strong>${st.SYN_SENT || 0}</strong></div>
      <div class="tcp-cell"><span>FIN_WAIT</span><strong>${(st.FIN_WAIT1 || 0) + (st.FIN_WAIT2 || 0)}</strong></div>`;

    const bd = tcp.breakdown || {};
    $("tcpBreakdown").innerHTML = `
      <span>入站网关 <strong>${bd.inboundGateway || 0}</strong></span>
      <span>入站 Web <strong>${bd.inboundWeb || 0}</strong></span>
      <span>出站 HTTPS <strong>${bd.outboundHttps || 0}</strong></span>
      <span>其他活跃 <strong>${bd.outboundOther || 0}</strong></span>`;

    const bars = [];
    const lim = snap.limits || {};
    const mkMeter = (label, cur, max, unit = "") => {
      const pct = max && max > 0 ? Math.min(100, (cur / max) * 100) : 0;
      const cls = pct >= 90 ? "bad" : pct >= 75 ? "warn" : "good";
      return `
        <div class="meter-item">
          <div class="meter-head"><span>${esc(label)}</span><span class="mono">${cur != null ? cur : "--"}${max ? ` / ${max}` : ""}${unit}</span></div>
          <div class="meter-track"><div class="meter-fill ${cls}" style="width:${max ? pct.toFixed(1) : 0}%"></div></div>
        </div>`;
    };
    if (snap.processes.totalOpenFds != null) {
      bars.push(mkMeter("进程总打开句柄 (FD)", snap.processes.totalOpenFds, lim.processMaxFdsSoft || lim.systemMaxFds));
    }
    if (lim.ptyMax != null) {
      bars.push(mkMeter("伪终端配额 (PTY · agy-tui 刚需)", lim.ptyCurrent ?? snap.processes.agy.totalPtyFds, lim.ptyMax));
    }
    if (snap.pod.pids && snap.pod.pids.current != null) {
      bars.push(mkMeter("容器 PIDs 槽位", snap.pod.pids.current, snap.pod.pids.max));
    }
    if (bars.length === 0) {
      bars.push(`<div class="muted-sm">当前平台 (${esc(snap.meta.platform)}) 仅在 Linux 环境下展示内核 FD / PTY / Cgroup PIDs 配额</div>`);
    }
    $("quotaBars").innerHTML = bars.join("");

    // Panel 3: Disks & agy storage & Host info
    const disks = snap.disks || [];
    $("diskMeters").innerHTML = disks.length
      ? disks
          .map((d) => {
            const cls = d.usedPct >= 90 ? "bad" : d.usedPct >= 80 ? "warn" : "";
            return `
              <div class="meter-item">
                <div class="meter-head">
                  <span>${esc(d.label)}</span>
                  <span class="mono">${fmtBytes(d.usedBytes, 1)} / ${fmtBytes(d.totalBytes, 1)} (${d.usedPct.toFixed(1)}%)</span>
                </div>
                <div class="meter-track"><div class="meter-fill ${cls}" style="width:${Math.min(100, d.usedPct).toFixed(1)}%"></div></div>
              </div>`;
          })
          .join("")
      : `<div class="muted-sm">未获取到磁盘挂载数据</div>`;

    const stg = snap.agyStorage || {};
    const tmpBadge = $("tmpDirBadge");
    tmpBadge.textContent = `${stg.tmpAgyDirCount || 0} 临时目录`;
    tmpBadge.className = `pill mono ${(stg.tmpAgyDirCount || 0) >= 40 ? "pill-warn" : "pill-neutral"}`;

    $("agyStorageList").innerHTML = `
      <div class="kv-row"><span class="kv-key">/tmp/agy-* 临时目录</span><span class="kv-val">${stg.tmpAgyDirCount || 0} 个 · ${fmtBytes(stg.tmpAgyBytes || 0, 1)}</span></div>
      <div class="kv-row"><span class="kv-key">agy-tui 账号 / 会话目录</span><span class="kv-val">${stg.accountCount || 0} 账号 · ${stg.brainSessionCount || 0} brain (${fmtBytes(stg.stateBytes || 0, 1)}${stg.stateTruncated ? "+" : ""})</span></div>
      <div class="kv-row"><span class="kv-key">usage.jsonl 用量日志</span><span class="kv-val">${fmtBytes(stg.usageLogBytes || 0, 1)}</span></div>`;

    const hm = snap.host.memory;
    $("hostInfoList").innerHTML = `
      <div class="kv-row"><span class="kv-key">节点规格</span><span class="kv-val">${snap.host.cpuCores} 核 · ${fmtBytes(hm.totalBytes, 1)} RAM · ${esc(snap.meta.arch)}</span></div>
      <div class="kv-row"><span class="kv-key">节点可用内存</span><span class="kv-val">${fmtBytes(hm.availableBytes, 1)} 可用 (${fmtBytes(hm.usedBytes, 1)} 已用)</span></div>
      <div class="kv-row"><span class="kv-key">内核版本</span><span class="kv-val">${esc(snap.meta.kernel)}</span></div>`;
  }

  function renderTopProcesses(snap) {
    $("procTotalBadge").textContent = `${snap.processes.totalProcesses} 进程${snap.processes.totalZombies > 0 ? ` · ${snap.processes.totalZombies} 僵尸` : ""}`;
    const q = state.procSearch.trim().toLowerCase();
    let list = [...(snap.processes.topProcesses || [])];

    if (state.procRole === "agy") {
      list = list.filter((p) => p.inAgySession || p.role === "agy" || p.role === "tui-helper" || p.role === "mcp-helper" || p.role === "agy-sidecar");
    } else if (state.procRole === "core") {
      list = list.filter((p) => p.role === "magpie" || p.role === "bun-host" || p.role === "monitor");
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
      tbody.innerHTML = `<tr><td colspan="12"><div class="empty-state"><strong>没有匹配的进程</strong></div></td></tr>`;
      return;
    }

    const rolePill = (r) => {
      const m = {
        agy: "pill-violet",
        "tui-helper": "pill-info",
        "mcp-helper": "pill-good",
        "agy-sidecar": "pill-warn",
        magpie: "pill-info",
        "bun-host": "pill-violet",
      };
      return `<span class="pill ${m[r] || "pill-neutral"}">${esc(r)}</span>`;
    };

    tbody.innerHTML = list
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
          <td class="num mono muted-sm">${p.threads}</td>
          <td class="num mono muted-sm">${p.fdCount != null ? p.fdCount : "--"}</td>
          <td class="num mono muted-sm">${fmtDuration(p.uptimeSec)}</td>
          <td><div class="cmd-cell" title="${esc(p.cmdline)}">${esc(p.cmdline)}</div></td>
        </tr>`
      )
      .join("");
  }

  // ---- Polling ----
  async function fetchSnapshot(force = false) {
    if (state.fetching) return;
    state.fetching = true;
    $("btnRefresh")?.classList.add("spinning");
    try {
      const headers = {};
      if (window.__KEY__) headers["x-mon-key"] = window.__KEY__;
      const res = await fetch(force ? "api/snapshot?force=1" : "api/snapshot", {
        headers,
        cache: "no-store",
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (data.snapshot) state.snapshot = data.snapshot;
      if (Array.isArray(data.history)) state.history = data.history;
      render();
    } catch (err) {
      $("footerStatus").textContent = `刷新失败 (${err.message})，将自动重试…`;
    } finally {
      state.fetching = false;
      $("btnRefresh")?.classList.remove("spinning");
    }
  }

  function resetTimer() {
    if (state.timer) clearInterval(state.timer);
    state.timer = null;
    if (state.intervalMs > 0 && !document.hidden) {
      state.timer = setInterval(() => fetchSnapshot(false), state.intervalMs);
    }
  }

  // ---- Event Wiring ----
  document.querySelectorAll(".seg-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".seg-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      state.intervalMs = Number(btn.dataset.interval) || 0;
      resetTimer();
    });
  });

  $("btnRefresh")?.addEventListener("click", () => fetchSnapshot(true));
  $("btnTheme")?.addEventListener("click", () => {
    const cur = document.documentElement.getAttribute("data-theme");
    document.documentElement.setAttribute("data-theme", cur === "light" ? "dark" : "light");
    render();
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

  $("rightChartTabs")?.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-tab]");
    if (!btn) return;
    $("rightChartTabs").querySelectorAll("button").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    state.rightChartTab = btn.dataset.tab;
    renderRightChart();
  });

  $("agyFilterBar")?.addEventListener("click", (e) => {
    const chip = e.target.closest("button[data-filter]");
    if (!chip) return;
    $("agyFilterBar").querySelectorAll(".chip").forEach((b) => b.classList.remove("active"));
    chip.classList.add("active");
    state.agyFilter = chip.dataset.filter;
    if (state.snapshot) renderAgySection(state.snapshot);
  });

  $("agySessionTbody")?.addEventListener("click", (e) => {
    const row = e.target.closest("tr.session-row");
    if (!row) return;
    const key = row.dataset.skey;
    if (!key) return;
    if (state.expandedSessions.has(key)) state.expandedSessions.delete(key);
    else state.expandedSessions.add(key);
    if (state.snapshot) renderAgySection(state.snapshot);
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

  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      if (state.timer) clearInterval(state.timer);
      state.timer = null;
    } else {
      fetchSnapshot(false);
      resetTimer();
    }
  });

  // Initial paint immediately from server-inlined window.__INIT__
  render();
  resetTimer();
})();
