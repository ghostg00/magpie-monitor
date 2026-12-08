// Navigate Magpie's sandboxed iframe to the monitor's local HTTP service.
// In `magpie web`, window.magpie.service is the reverse-proxied same-origin URL
// protected by Magpie's own auth cookie + per-run HMAC token.
// In desktop windows, fall back to loopback on the configured port.
(async () => {
  const DEFAULT_PORT = 3458;
  const words = {
    zh: {
      title: "Magpie 监控",
      bridging: "正在连接 Magpie 桥接服务…",
      nobridge: "未检测到宿主桥接，正在打开本机监控服务…",
      ready: "已定位监控服务，正在进入看板…",
      readyLocal: "已就绪，正在打开本机监控看板…",
      err: (m) => `桥接异常：${m}，尝试直连本机服务…`,
    },
    en: {
      title: "Magpie Monitor",
      bridging: "Connecting to Magpie host bridge…",
      nobridge: "No host bridge detected, opening local monitor…",
      ready: "Monitor service ready, navigating…",
      readyLocal: "Ready, opening local monitor…",
      err: (m) => `Bridge error: ${m} — falling back to local service…`,
    },
  };

  let lang = String(navigator.language || "zh").toLowerCase().startsWith("zh") ? "zh" : "en";
  let port = DEFAULT_PORT;
  let theme = "";
  const bar = document.getElementById("bar");
  const msg = document.getElementById("msg");
  const titleEl = document.querySelector(".title");

  const setBar = (pct, bad) => {
    if (!bar) return;
    bar.style.width = pct + "%";
    if (bar.parentElement) bar.parentElement.classList.toggle("bad", !!bad);
  };
  const say = (text, bad) => {
    if (!msg) return;
    msg.textContent = text;
    msg.classList.toggle("bad", !!bad);
  };

  setBar(22);
  const creep = setInterval(() => {
    const cur = parseFloat(bar?.style.width) || 22;
    setBar(Math.min(54, cur + 3));
  }, 300);

  let service = "";
  let bridgeErr = "";
  const hasBridge = !!window.magpie;

  try {
    const state = await window.magpie?.ready;
    if (state) {
      if (typeof state.lang === "string" && state.lang) {
        lang = state.lang.toLowerCase().startsWith("zh") ? "zh" : "en";
      }
      if (typeof state.dark === "boolean") {
        theme = state.dark ? "dark" : "light";
      }
    }
  } catch (e) {
    bridgeErr = (e && e.message) || "bridge handshake failed";
  }

  try {
    const opts = await window.magpie?.options?.get?.();
    const n = Number(opts?.port);
    if (Number.isInteger(n) && n > 0 && n < 65536) port = n;
  } catch {
    // Use default port
  }

  try {
    const s = window.magpie?.service;
    if (typeof s === "string" && /^https?:\/\//.test(s)) service = s;
  } catch {
    // Desktop window has no proxy service URL
  }

  clearInterval(creep);
  const w = words[lang] || words.zh;
  document.title = w.title;
  if (titleEl) titleEl.textContent = w.title;

  if (bridgeErr) {
    setBar(36, true);
    say(w.err(bridgeErr), true);
  } else if (!hasBridge) {
    setBar(76);
    say(w.nobridge);
  } else {
    setBar(84);
    say(service ? w.ready : w.readyLocal);
  }

  let target = service || `http://127.0.0.1:${port}/`;
  try {
    const u = new URL(target, location.href);
    u.searchParams.set("lang", lang);
    if (theme) u.searchParams.set("theme", theme);
    target = u.href;
  } catch {
    target += (target.includes("?") ? "&" : "?") + "lang=" + lang + (theme ? "&theme=" + theme : "");
  }

  const go = document.getElementById("go");
  if (go) go.setAttribute("content", "0;url=" + target);
  setTimeout(() => {
    try {
      location.replace(target);
    } catch {
      // meta refresh handles fallback
    }
  }, 180);
})();
