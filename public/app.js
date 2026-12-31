/* aswincloud status — front-end. No dependencies.
   Polls /api/status, renders the overall banner, monitor cards (90-day bar,
   uptime stats, latency sparkline), and the incident timeline. */

(() => {
  "use strict";

  const REFRESH_MS = 60_000;
  const $ = (sel, root = document) => root.querySelector(sel);

  // ---- theme toggle (persisted) ----
  // theme.js (in <head>) has already applied the saved choice or, without one,
  // the system preference. The toggle saves an explicit choice; until then the
  // page keeps following the system setting when it changes.
  const root = document.documentElement;
  const storedTheme = () => {
    try {
      return localStorage.getItem("theme");
    } catch {
      return null; // storage blocked (private mode, strict settings)
    }
  };
  $("#theme-toggle").addEventListener("click", () => {
    const next = root.getAttribute("data-theme") === "light" ? "dark" : "light";
    root.setAttribute("data-theme", next);
    try {
      localStorage.setItem("theme", next);
    } catch {
      /* not persisted; the choice still holds for this visit */
    }
  });
  const systemLight = window.matchMedia ? window.matchMedia("(prefers-color-scheme: light)") : null;
  if (systemLight && systemLight.addEventListener) {
    systemLight.addEventListener("change", (e) => {
      const saved = storedTheme();
      if (saved !== "light" && saved !== "dark") root.setAttribute("data-theme", e.matches ? "light" : "dark");
    });
  }

  // ---- owner sign-in (gates the on-demand "Test now" button) ----
  // The owner signs in with Google; that session is the only thing that unlocks
  // the Test button in the UI. (A CONTROL_TOKEN bearer still works for server-side
  // curl/cron, but the page itself is sign-in only.) The page stays fully public.
  let canTest = false; // is this visitor signed in as owner?
  let agentOnline = false; // is the home agent's WebSocket linked?
  let ssoConfigured = false;
  let sessionEmail = null; // signed-in email (null if not signed in)
  let speedThreshold = null; // current low-speed alert threshold (Mbps)

  // The owner state (never edge-cached). Returns the time of the newest speed
  // sample, which the server includes for the owner only; null otherwise.
  async function refreshCanTest() {
    let newestSpeedTs = null;
    try {
      const res = await fetch("/api/can-test", { cache: "no-store" });
      const j = await res.json();
      newestSpeedTs = j.lastSpeedTs ?? null;
      canTest = !!j.canTest;
      agentOnline = !!j.agentOnline;
      ssoConfigured = !!j.ssoConfigured;
      sessionEmail = j.email || null;
      speedThreshold = j.speedThreshold ?? null;
    } catch {
      // A failed request says nothing about who is signed in: keep the state
      // (the server checks every owner action anyway).
    }
    reflectUnlock();
    reflectSubscribe(); // prefill email + reveal threshold editor when signed in
    // The Test button lives in the speed panel, which renderSpeed() only rebuilds
    // on a status tick. If our owner state just changed (e.g. just signed in), the
    // panel was likely already rendered without the button — re-render it now so the
    // button appears (or disappears) immediately instead of after the next 60s tick.
    if (canTest !== prevCanTest) {
      prevCanTest = canTest;
      if (lastSpeedData) renderSpeed(lastSpeedData);
    }
    return newestSpeedTs;
  }
  let prevCanTest = false;

  function reflectUnlock() {
    const btn = $("#signin");
    if (!btn) return;
    btn.textContent = canTest ? "Sign out" : "Sign in";
    btn.classList.toggle("active", canTest);
    btn.title = canTest ? "Signed in as owner — click to sign out" : "Sign in (owner)";
  }

  // Which IdPs to offer, fetched lazily from the broker on first sign-in click and
  // cached for the page lifetime. Buttons are driven entirely by this list, so a
  // provider appears the moment its app is added on the broker — no UI change here.
  let providersCache = null;
  async function getProviders() {
    if (providersCache) return providersCache;
    try {
      const r = await fetch("/api/auth/providers", { cache: "no-store" });
      const j = await r.json();
      providersCache = Array.isArray(j.providers) && j.providers.length ? j.providers : null;
    } catch {
      providersCache = null;
    }
    return providersCache || [{ id: "google", name: "Google" }]; // never dead-end
  }

  // Signed in → logout. Signed out → pick a provider: one goes straight there,
  // several open a small popover anchored under the button.
  $("#signin").addEventListener("click", async (e) => {
    if (canTest) {
      window.location.href = "/api/auth/logout";
      return;
    }
    e.stopPropagation();
    // A second press on the button closes the open menu.
    if ($("#provider-menu")) return closeProviderMenu();
    const providers = await getProviders();
    if (providers.length === 1) {
      window.location.href = `/api/auth/login?provider=${encodeURIComponent(providers[0].id)}`;
      return;
    }
    openProviderMenu($("#signin"), providers);
  });

  // The menu is appended at the end of <body>, far from the button in tab
  // order, so focus is moved into it on open and handed back on close: with
  // the keyboard it works like a menu button (arrows, Home/End, Escape).
  function openProviderMenu(anchor, providers) {
    closeProviderMenu();
    const menu = document.createElement("div");
    menu.className = "provider-menu";
    menu.id = "provider-menu";
    menu.setAttribute("role", "menu");
    menu.setAttribute("aria-label", "Sign in with");
    for (const p of providers) {
      const a = document.createElement("a");
      a.className = "provider-item";
      a.setAttribute("role", "menuitem");
      a.href = `/api/auth/login?provider=${encodeURIComponent(p.id)}`;
      a.textContent = `Continue with ${p.name}`;
      menu.appendChild(a);
    }
    const r = anchor.getBoundingClientRect();
    menu.style.top = `${Math.round(r.bottom + window.scrollY + 6)}px`;
    menu.style.right = `${Math.round(document.documentElement.clientWidth - r.right)}px`;
    document.body.appendChild(menu);
    // Announced as a menu button only once there is a menu: with a single
    // provider the button goes straight to sign-in and never opens one.
    anchor.setAttribute("aria-haspopup", "menu");
    anchor.setAttribute("aria-expanded", "true");
    const items = [...menu.querySelectorAll("a")];
    items[0].focus();
    menu.addEventListener("keydown", (e) => {
      const i = items.indexOf(document.activeElement);
      let next = null;
      if (e.key === "ArrowDown") next = items[(i + 1) % items.length];
      else if (e.key === "ArrowUp") next = items[(i - 1 + items.length) % items.length];
      else if (e.key === "Home") next = items[0];
      else if (e.key === "End") next = items[items.length - 1];
      else if (e.key === "Tab") closeProviderMenu(true); // leaving the menu closes it
      if (!next) return;
      e.preventDefault();
      next.focus();
    });
    // Defer wiring the outside-click so this same click doesn't immediately close it.
    setTimeout(() => {
      document.addEventListener("click", onProviderMenuOutside);
      document.addEventListener("keydown", onProviderMenuEsc);
    }, 0);
  }
  function onProviderMenuOutside() { closeProviderMenu(); }
  function onProviderMenuEsc(e) { if (e.key === "Escape") closeProviderMenu(true); }
  function closeProviderMenu(returnFocus) {
    const m = $("#provider-menu");
    document.removeEventListener("click", onProviderMenuOutside);
    document.removeEventListener("keydown", onProviderMenuEsc);
    if (!m) return;
    const hadFocus = m.contains(document.activeElement);
    m.remove();
    const btn = $("#signin");
    btn.setAttribute("aria-expanded", "false");
    if (returnFocus === true && hadFocus) btn.focus();
  }

  // ---- low-speed email subscription ----
  // Visitors: double opt-in (POST → confirmation email → click). The signed-in
  // owner subscribing their OWN email skips opt-in (the session proves ownership),
  // and gets an inline editor to change the alert threshold live.
  let reflectSubscribe = () => {}; // set below; called by refreshCanTest()
  (() => {
    const openBtn = $("#sub-open");
    const modal = $("#sub-modal");
    const form = $("#sub-form");
    const email = $("#sub-email");
    const submit = $("#sub-submit");
    const msg = $("#sub-msg");
    const thr = $("#sub-threshold");
    const thrInput = $("#thr-input");
    const thrSave = $("#thr-save");
    const thrMsg = $("#thr-msg");
    const subText = $("#sub-modal-text");
    if (!openBtn || !modal || !form) return;

    const showMsg = (text, kind) => {
      msg.textContent = text;
      msg.className = "sub-msg" + (kind ? " " + kind : "");
      msg.hidden = false;
    };

    // ---- modal open/close ----
    let lastFocus = null;
    const openModal = () => {
      lastFocus = document.activeElement;
      modal.hidden = false;
      msg.hidden = true;
      if (sessionEmail && !email.value) email.value = sessionEmail;
      // focus the first useful field
      setTimeout(() => email.focus(), 0);
    };
    const closeModal = () => {
      modal.hidden = true;
      if (lastFocus && lastFocus.focus) lastFocus.focus();
    };
    openBtn.addEventListener("click", openModal);
    // backdrop + any [data-close] (the × and backdrop) close it
    modal.addEventListener("click", (e) => {
      if (e.target.closest("[data-close]")) closeModal();
    });
    document.addEventListener("keydown", (e) => {
      if (modal.hidden) return;
      if (e.key === "Escape") return closeModal();
      // Keep Tab inside the dialog (it's aria-modal; the page behind is inert to
      // pointer users via the backdrop, so make it so for keyboard users too).
      if (e.key !== "Tab") return;
      const focusable = [...modal.querySelectorAll("button, input, a[href]")].filter(
        (el) => !el.disabled && el.getClientRects().length > 0,
      );
      if (focusable.length === 0) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (!modal.contains(document.activeElement)) {
        e.preventDefault();
        first.focus();
      } else if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    });

    // Prefill the email for the signed-in owner, and show/hide the threshold
    // editor (owner only). Don't clobber a field the user is typing in.
    reflectSubscribe = () => {
      if (sessionEmail && document.activeElement !== email && !email.value) {
        email.value = sessionEmail;
      }
      // Say what "slow" means: the threshold is a number, so show it.
      if (subText && speedThreshold != null) {
        subText.textContent = `Get an email if the home connection's download or upload speed drops below ${speedThreshold} Mbps.`;
      }
      if (thr) {
        thr.hidden = !canTest;
        if (canTest && speedThreshold != null && document.activeElement !== thrInput) {
          thrInput.value = speedThreshold;
        }
      }
    };

    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const addr = email.value.trim();
      if (!addr) return;
      submit.disabled = true;
      submit.textContent = "Sending…";
      try {
        const res = await fetch("/api/subscribe", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ email: addr }),
        });
        const j = await res.json().catch(() => ({}));
        if (res.ok) {
          if (j.status === "active") {
            // Signed-in owner: activated instantly, no email confirmation needed.
            showMsg("Subscribed ✓ — you'll get an email if speed drops.", "ok");
          } else {
            // Generic — we don't reveal whether the address was new.
            showMsg("Check your inbox to confirm your subscription. 📬", "ok");
          }
        } else if (res.status === 429) {
          showMsg("Too many sign-ups right now — please try again later.", "err");
        } else if (res.status === 503) {
          showMsg("Email alerts aren't available right now.", "err");
        } else if (res.status === 502) {
          showMsg("Couldn't send the confirmation email — please try again in a few minutes.", "err");
        } else if (res.status === 400) {
          showMsg("That doesn't look like a valid email.", "err");
        } else {
          // A server error is not the visitor's typo.
          showMsg("Something went wrong — please try again later.", "err");
        }
      } catch {
        showMsg("Network error — please try again.", "err");
      } finally {
        submit.disabled = false;
        submit.textContent = "Subscribe";
      }
    });

    // Threshold editor (owner only) — PATCH the live alert threshold.
    if (thrSave) {
      thrSave.addEventListener("click", async () => {
        const mbps = Number(thrInput.value);
        if (!Number.isFinite(mbps) || mbps <= 0) {
          thrMsg.textContent = "Enter a number > 0";
          thrMsg.className = "thr-msg err";
          return;
        }
        thrSave.disabled = true;
        const prev = thrSave.textContent;
        thrSave.textContent = "Saving…";
        try {
          const res = await fetch("/api/subscribe/threshold", {
            method: "PATCH",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ mbps }),
          });
          if (res.ok) {
            const j = await res.json();
            speedThreshold = j.mbps;
            reflectSubscribe();
            thrMsg.textContent = `Saved · alert below ${j.mbps} Mbps`;
            thrMsg.className = "thr-msg ok";
          } else if (res.status === 401) {
            thrMsg.textContent = "Sign in to change this.";
            thrMsg.className = "thr-msg err";
          } else {
            thrMsg.textContent = "Couldn't save.";
            thrMsg.className = "thr-msg err";
          }
        } catch {
          thrMsg.textContent = "Network error.";
          thrMsg.className = "thr-msg err";
        } finally {
          thrSave.disabled = false;
          thrSave.textContent = prev;
        }
      });
    }
  })();

  // ---- sign-in result banner ----
  // The OAuth callback can't render UI, so on any failure it redirects to
  // /?auth=<code>. Turn that into a dismissible banner here (with a retry that
  // re-opens Google's account chooser), then scrub the param from the URL.
  function showAuthBanner() {
    const code = new URLSearchParams(location.search).get("auth");
    if (!code) return;
    const messages = {
      denied: "That account isn't authorized. Sign in with the owner account.",
      unverified: "That account's email isn't verified with its provider.",
      state: "Sign-in expired or was interrupted. Please try again.",
      exchange: "Couldn't complete sign-in. Please try again.",
      config: "Sign-in isn't configured on the server.",
    };
    const msg = messages[code] || "Sign-in didn't complete.";
    const retryable = code !== "config";

    const bar = document.createElement("div");
    bar.className = "auth-banner";
    bar.setAttribute("role", "alert");
    const text = document.createElement("span");
    text.className = "auth-banner-msg";
    text.textContent = msg;
    bar.appendChild(text);
    if (retryable) {
      const retry = document.createElement("button");
      retry.type = "button";
      retry.className = "auth-banner-btn";
      retry.textContent = "Try another account";
      retry.addEventListener("click", () => { window.location.href = "/api/auth/login"; });
      bar.appendChild(retry);
    }
    const close = document.createElement("button");
    close.type = "button";
    close.className = "auth-banner-x";
    close.setAttribute("aria-label", "Dismiss");
    close.textContent = "×";
    close.addEventListener("click", () => bar.remove());
    bar.appendChild(close);

    const wrap = $(".wrap") || document.body;
    wrap.insertBefore(bar, wrap.firstChild);

    // Scrub ?auth= so a refresh doesn't re-show it.
    const url = new URL(location.href);
    url.searchParams.delete("auth");
    history.replaceState(null, "", url.pathname + url.search + url.hash);
  }

  // ---- on-demand speed test ----
  let testing = false;
  let requesting = false; // between the click and the server's answer
  let testPollTimer = null;
  let lastSpeedTs = null; // ts of the latest speed sample seen (to detect a fresh one)
  let lastSpeedData = null; // last speed payload, so we can re-render when canTest flips

  async function requestSpeedTest() {
    if (!canTest || testing || requesting) return;
    requesting = true;
    // The newest sample as of now, straight from the server. (The snapshot on
    // screen can be two minutes old and may be missing a scheduled test that
    // has run since, which would then be mistaken for the result of this one.)
    const baselineTs = (await refreshCanTest()) ?? lastSpeedTs;
    if (!canTest) {
      requesting = false;
      return;
    }
    let res;
    try {
      // Session cookie carries authorization (sign-in only); no header needed.
      res = await fetch("/api/request-test", { method: "POST" });
    } catch {
      setTestBtn("error", "Network error");
      return;
    } finally {
      requesting = false;
    }
    if (res.status === 429) {
      const j = await res.json().catch(() => ({}));
      setTestBtn("cooldown", `Wait ${Math.ceil((j.retryInSec || 120) / 60)}m`);
      setTimeout(() => setTestBtn("idle"), 4000);
      return;
    }
    if (res.status === 503) {
      setTestBtn("error", "Agent offline");
      setTimeout(() => setTestBtn("idle"), 4000);
      return;
    }
    if (res.status === 401) {
      await refreshCanTest();
      tick();
      return;
    }
    if (!res.ok) {
      setTestBtn("error", "Failed");
      setTimeout(() => setTestBtn("idle"), 4000);
      return;
    }
    // queued — pushed to the agent over WS; wait for a fresh sample (~30s test).
    //
    // /api/status is cached at the edge for two minutes, so polling it could not
    // see the new sample in time: the button usually ended on "Still running…"
    // although the test had finished. Watch the small uncached owner endpoint
    // instead, and once the sample is in, fetch one uncached snapshot.
    testing = true;
    setTestBtn("testing");
    let waited = 0;
    let polling = false;
    clearInterval(testPollTimer);
    testPollTimer = setInterval(async () => {
      if (polling) return; // a slow reply must not stack up requests
      polling = true;
      waited += 5;
      const newest = await refreshCanTest();
      polling = false;
      if (!testing) return;
      if (newest != null && (baselineTs == null || newest > baselineTs)) {
        testing = false;
        clearInterval(testPollTimer);
        await tick({ fresh: true });
        setTestBtn("done");
        setTimeout(() => setTestBtn("idle"), 3000);
      } else if (waited > 90) {
        testing = false;
        clearInterval(testPollTimer);
        setTestBtn("timeout", "Still running…");
        setTimeout(() => setTestBtn("idle"), 5000);
      }
    }, 5000);
  }

  function setTestBtn(state, msg) {
    const btn = $("#test-now");
    if (!btn) return;
    btn.classList.toggle("busy", state === "testing");
    btn.disabled = state === "testing" || state === "cooldown";
    const labels = {
      idle: "Test now",
      testing: "Testing…",
      done: "✓ Updated",
      cooldown: msg || "On cooldown",
      timeout: msg || "Still running…",
      error: msg || "Error",
    };
    btn.textContent = labels[state] || "Test now";
  }

  // ---- helpers ----
  // Uptime figures round DOWN: 99.996% must never print as "100%" (and a day
  // with a failed check must never read "100% up").
  const uptimeNum = (v) => (v === 100 ? "100" : (Math.floor(v * 100) / 100).toFixed(2));
  const pct = (v) => (v == null ? "—" : `${uptimeNum(v)}%`);

  function relTime(ts) {
    if (!ts) return "never";
    const s = Math.round((Date.now() - ts) / 1000);
    if (s < 5) return "just now";
    if (s < 60) return `${s}s ago`;
    const m = Math.round(s / 60);
    if (m < 60) return `${m}m ago`;
    const h = Math.round(m / 60);
    if (h < 24) return `${h}h ago`;
    return `${Math.round(h / 24)}d ago`;
  }

  function fmtDur(ms) {
    const s = Math.round(ms / 1000);
    if (s < 60) return `${s}s`;
    const m = Math.floor(s / 60);
    if (m < 60) return `${m}m`;
    const h = Math.floor(m / 60);
    return `${h}h ${m % 60}m`;
  }

  function fmtDate(ts) {
    const d = new Date(ts);
    return d.toLocaleString(undefined, {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hour12: true,
    });
  }

  // The end of a range that began at `from`: just the time when it is the same
  // day ("Dec 30, 01:12 PM → 01:27 PM"), date and time otherwise.
  function fmtRangeEnd(from, to) {
    if (new Date(from).toDateString() !== new Date(to).toDateString()) return fmtDate(to);
    return new Date(to).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", hour12: true });
  }

  // 12-hour clock (e.g. "3:05 PM") — shared by chart axes and hover tooltips.
  function fmtClock(ts) {
    return new Date(ts).toLocaleTimeString(undefined, {
      hour: "numeric",
      minute: "2-digit",
      hour12: true,
    });
  }

  // "since 3:05 PM" is only clear for today; an older start carries its date.
  function fmtSince(ts) {
    return new Date(ts).toDateString() === new Date().toDateString() ? fmtClock(ts) : fmtDate(ts);
  }

  // ---- tooltip (shared, for day bars) ----
  const tip = $("#tip");
  // The tooltip is centred on x (CSS translate). Near a screen edge that would
  // push part of it off-screen, which on a phone hid half the text for the
  // first and last days/points, so keep the whole box inside the viewport.
  function placeTip(x, y) {
    tip.hidden = false;
    const half = tip.offsetWidth / 2 + 6;
    const maxX = document.documentElement.clientWidth - half;
    tip.style.left = (maxX < half ? x : Math.max(half, Math.min(maxX, x))) + "px";
    tip.style.top = y + "px";
  }
  function showTip(text, x, y) {
    tip.textContent = text;
    placeTip(x, y);
  }
  function showTipHTML(html, x, y) {
    tip.innerHTML = html;
    placeTip(x, y);
  }
  const hideTip = () => (tip.hidden = true);

  // ---- chart cursor: a vertical guide line + marker dot(s), reused across charts.
  // The charts use preserveAspectRatio="none" (x/y stretched), so markers are HTML
  // overlays positioned in screen space — that keeps the dot perfectly round. ----
  function fixedEl(cls) {
    const d = document.createElement("div");
    d.className = cls;
    d.hidden = true;
    document.body.appendChild(d);
    return d;
  }
  const guideEl = fixedEl("chart-guide");
  const dotEls = [fixedEl("chart-dot"), fixedEl("chart-dot")];
  function hideChartCursor() {
    guideEl.hidden = true;
    dotEls.forEach((d) => (d.hidden = true));
    hideTip();
  }

  // The cursor and tooltip are position:fixed, so they would float away from
  // their chart on scroll; and after a touch nothing "leaves", so a tap anywhere
  // else is what dismisses them.
  window.addEventListener("scroll", hideChartCursor, { passive: true });
  document.addEventListener("pointerdown", (e) => {
    if (!e.target.closest || !e.target.closest("svg[data-chart], .day")) hideChartCursor();
  });

  // Attach hover-to-read to one chart SVG.
  // cfg = { points, vb:{W,H,padT,padB,padX}, axis, top, series:[{key,label,color,unit}] }
  function attachChartHover(svg, cfg) {
    if (!svg || !cfg || !cfg.points || cfg.points.length === 0 || cfg.top == null) return;
    const { points, vb, series, axis } = cfg;
    const top = cfg.top;
    const base = cfg.base ?? 0;
    svg.style.cursor = "crosshair";

    // Pointer events cover mouse, pen and touch: on a phone, touching the chart
    // (or dragging sideways across it) reads values the same way hovering does.
    const read = (e) => {
      const rect = svg.getBoundingClientRect();
      if (rect.width === 0) return;
      let f = (e.clientX - rect.left) / rect.width;
      f = Math.max(0, Math.min(1, f));
      // Nearest sample in time to the pointer (points sit at their real time).
      const want = axis.timeAt(f * vb.W);
      let p = points[0];
      for (const q of points) if (Math.abs(q.ts - want) < Math.abs(p.ts - want)) p = q;
      const px = rect.left + (axis.x(p.ts) / vb.W) * rect.width;

      guideEl.style.left = px + "px";
      guideEl.style.top = rect.top + "px";
      guideEl.style.height = rect.height + "px";
      guideEl.hidden = false;

      const rows = [];
      let topY = null;
      series.forEach((s, si) => {
        const v = p[s.key];
        const dot = dotEls[si];
        if (v == null) {
          if (dot) dot.hidden = true;
          rows.push(`<span class="tip-key" style="color:var(--text-faint,#999)">${s.label}: down</span>`);
          return;
        }
        const vbY = vb.padT + (1 - (v - base) / (top - base)) * (vb.H - vb.padT - vb.padB);
        const py = rect.top + (vbY / vb.H) * rect.height;
        if (dot) {
          dot.style.left = px + "px";
          dot.style.top = py + "px";
          dot.style.background = s.color;
          dot.hidden = false;
        }
        if (topY == null || py < topY) topY = py;
        const val = v >= 100 ? Math.round(v) : v.toFixed(1);
        rows.push(`<span class="tip-key"><i style="background:${s.color}"></i>${s.label}</span> <b>${val}${s.unit ? " " + s.unit : ""}</b>`);
      });
      for (let k = series.length; k < dotEls.length; k++) dotEls[k].hidden = true;

      showTipHTML(`<div class="tip-time">${fmtClock(p.ts)}</div>${rows.join("<br>")}`, px, topY != null ? topY : rect.top);
    };
    svg.addEventListener("pointerdown", read);
    svg.addEventListener("pointermove", read);
    // A mouse leaving ends the reading. A finger lifting doesn't: the value stays
    // up until the next tap elsewhere or a scroll (see the listeners below).
    svg.addEventListener("pointerleave", (e) => {
      if (e.pointerType === "mouse") hideChartCursor();
    });
    svg.addEventListener("pointercancel", hideChartCursor);
  }

  // ---- overall banner ----
  // The banner is a live region (aria-live), and it is rendered again on every
  // poll. Assigning textContent replaces the text node even when the words are
  // the same, which a screen reader can take as news and read out again, once a
  // minute. Writes go through this so that only a real change touches the DOM.
  const onChangeOnly = (node) => ({
    get textContent() {
      return node.textContent;
    },
    set textContent(v) {
      if (node.textContent !== v) node.textContent = v;
    },
  });

  function renderOverall(data) {
    const el = $("#overall");
    const title = onChangeOnly($("#overall-title"));
    const sub = onChangeOnly($("#overall-sub"));
    el.className = "overall";
    const line = data.monitors.filter((m) => m.group === "internet");
    const services = data.monitors.filter((m) => m.group !== "internet");
    const lineDown = line.find((m) => !m.up);
    const svcDown = services.filter((m) => !m.up);

    // Every monitor stale = no checks are arriving at all. That is recorded as
    // an outage (never a silent green), but what is known is only that the data
    // stopped: home may be offline, or the machine that checks it may be.
    let shown = data.overall; // what the banner, tab title and favicon present
    const noData = data.monitors.length > 0 && data.monitors.every((m) => m.stale);
    const openSince = (m) => (data.incidents || []).find((i) => i.monitor_id === m.id && i.resolved_at == null);

    if (data.overall === "major" && noData) {
      el.classList.add("overall--major");
      title.textContent = "No recent monitoring data";
      const since = openSince(lineDown || data.monitors[0]);
      sub.textContent =
        (since ? `Checks stopped arriving around ${fmtSince(since.started_at)}` : "Checks have stopped arriving") +
        " · home may be offline, or the monitoring itself is";
    } else if (data.overall === "major" && lineDown && services.some((m) => m.up && !m.stale)) {
      // The direct check to the home line fails, yet services served from home
      // still answer: not a full outage (typically the home address changed and
      // the direct check hasn't caught up). Don't claim everything is offline.
      shown = "partial";
      el.classList.add("overall--partial");
      title.textContent = "Home line check failing · services reachable";
      const since = openSince(lineDown);
      const upCount = services.filter((m) => m.up).length;
      sub.textContent =
        (since ? `No direct connection since ${fmtSince(since.started_at)}` : "No direct connection to the home line") +
        ` · ${upCount} of ${services.length} service${services.length === 1 ? "" : "s"} still up`;
    } else if (data.overall === "major" && lineDown) {
      el.classList.add("overall--major");
      title.textContent = "Home internet is down";
      const since = openSince(lineDown);
      sub.textContent = since
        ? `Unreachable since ${fmtSince(since.started_at)} · services behind it are offline too`
        : "The home connection isn't reachable from outside";
    } else if (data.overall === "operational") {
      el.classList.add("overall--operational");
      title.textContent = "All systems operational";
      sub.textContent = line.length
        ? `Home internet up · ${services.length} service${services.length === 1 ? "" : "s"} up`
        : `${data.monitors.length} monitor${data.monitors.length === 1 ? "" : "s"} up`;
    } else if (data.overall === "partial") {
      el.classList.add("overall--partial");
      title.textContent = line.length && !lineDown ? "Internet up · service issue" : "Partial outage";
      sub.textContent = svcDown.length
        ? `${svcDown.map((m) => m.name).join(", ")} ${svcDown.length === 1 ? "is" : "are"} down`
        : `${data.monitors.filter((m) => !m.up).length} of ${data.monitors.length} monitors down`;
    } else if (data.overall === "major") {
      el.classList.add("overall--major");
      title.textContent = "Major outage";
      sub.textContent = "All monitors are down";
    } else {
      el.classList.add("overall--loading");
      title.textContent = "No monitors yet";
      sub.textContent = "Waiting for the first heartbeat";
    }
    reflectTab(shown, title.textContent);
  }

  // ---- tab title + favicon follow the overall state ----
  // A pinned/background tab should show an outage without being opened: the dot
  // favicon takes the banner's colour and the title leads with the headline.
  const BASE_TITLE = document.title;
  const FAVICON_COLORS = { operational: "#30d158", partial: "#ffd60a", major: "#ff453a" };
  function reflectTab(overall, headline) {
    const color = FAVICON_COLORS[overall] || "#8e8e93";
    const svg = `<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'><circle cx='50' cy='50' r='44' fill='${color}'/></svg>`;
    const icon = $('link[rel="icon"]');
    if (icon) icon.href = "data:image/svg+xml," + encodeURIComponent(svg);
    document.title = overall === "partial" || overall === "major" ? `${headline} — aswincloud status` : BASE_TITLE;
  }

  // ---- chart scale + axes ----------------------------------------------------
  // Round a number to a "nice" 1/2/5 × 10ⁿ value (for tick steps & bounds).
  function niceNum(x, round) {
    if (!(x > 0)) return 1;
    const e = Math.floor(Math.log10(x));
    const f = x / Math.pow(10, e);
    const nf = round
      ? f < 1.5 ? 1 : f < 3 ? 2 : f < 7 ? 5 : 10
      : f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10;
    return nf * Math.pow(10, e);
  }

  // Smart Y-scale: zero baseline normally; if the data sits in a very tight band
  // high above zero (e.g. a rock-steady 330 Mbps), lift the baseline so the
  // variation is visible — without fully zooming away the zero reference.
  // Returns { base, top, ticks } with clean rounded bounds.
  function computeScale(vals) {
    const dMin = Math.min(...vals);
    const dMax = Math.max(...vals);
    const range = dMax - dMin;
    let lo = 0;
    if (dMin > 0 && range < 0.08 * dMax) {
      // tight band → partial baseline lift (keeps some zero context)
      lo = Math.max(0, dMin - range * 1.2 - dMax * 0.04);
    }
    // Tick labels are whole numbers (fmtTick), so never step by less than 1:
    // a flat series (e.g. a steady 20 ms) used to get ticks 19.2, 19.4, … which
    // all printed as "19"/"20" several times over.
    const step = Math.max(1, niceNum((dMax - lo) / 3 || 1, true));
    const base = Math.max(0, Math.floor(lo / step) * step);
    const headroom = (dMax - base) * 0.04;
    let top = Math.ceil((dMax + headroom) / step) * step;
    if (top <= base) top = base + step;
    const ticks = [];
    for (let v = base; v <= top + 1e-9; v += step) ticks.push(+v.toFixed(6));
    return { base, top, ticks };
  }

  const fmtTick = (t) => (t >= 1000 ? t / 1000 + "k" : String(Math.round(t)));

  // X axis: every point sits at its real time, so a stretch with missing samples
  // (the speed agent or the prober was offline for a while) shows as a stretch,
  // and the evenly spaced time labels are true. Plotting by sample index instead
  // squeezed such gaps to nothing: twelve empty hours looked like fifteen minutes.
  function timeAxis(points, vb) {
    const t0 = points[0].ts;
    const span = points[points.length - 1].ts - t0;
    const inner = vb.W - 2 * vb.padX;
    return {
      t0,
      span,
      x: (ts) => vb.padX + (span > 0 ? (ts - t0) / span : 0) * inner,
      timeAt: (vbX) => t0 + Math.max(0, Math.min(1, (vbX - vb.padX) / inner)) * span,
    };
  }

  // Line + filled area for one series. A null value (a failed check) lifts the
  // pen, and each unbroken run gets its own area down to the baseline.
  function seriesPaths(points, key, x, y, baseline) {
    const runs = [];
    let run = null;
    for (const p of points) {
      if (p[key] == null) {
        run = null;
        continue;
      }
      if (!run) runs.push((run = []));
      run.push([x(p.ts).toFixed(1), y(p[key]).toFixed(1)]);
    }
    let line = "";
    let area = "";
    for (const r of runs) {
      const d = r.map(([px, py], i) => `${i ? "L" : "M"}${px} ${py}`).join(" ");
      // A lone sample between two failures still shows, as a dot (round caps).
      line += r.length === 1 ? `${d} h0.01 ` : `${d} `;
      if (r.length > 1) area += `${d} L${r[r.length - 1][0]} ${baseline} L${r[0][0]} ${baseline} Z `;
    }
    return { line, area };
  }

  // Build gridlines (SVG) + Y labels + X time labels for a scale.
  function buildAxes(scale, vb, points, axis) {
    const { base, top, ticks } = scale;
    const { W, H, padT, padB } = vb;
    const yv = (v) => padT + (1 - (v - base) / (top - base)) * (H - padT - padB);
    const grid = ticks
      .map((t) => `<line class="grid" x1="0" y1="${yv(t).toFixed(1)}" x2="${W}" y2="${yv(t).toFixed(1)}"/>`)
      .join("");
    const yLabels = ticks
      .map((t) => `<span style="top:${((yv(t) / H) * 100).toFixed(2)}%">${fmtTick(t)}</span>`)
      .join("");
    let xLabels = "";
    if (points && points.length > 1 && axis.span > 0) {
      // Evenly spaced time ticks across the window. .chart-x is flex/space-between,
      // so N spans spread evenly, which matches the linear time axis.
      const want = Math.min(5, points.length);
      const labels = Array.from({ length: want }, (_, k) => fmtClock(axis.t0 + (k / (want - 1)) * axis.span));
      xLabels = labels.map((l) => `<span>${l}</span>`).join("");
    }
    return { grid, yLabels, xLabels };
  }

  // ---- latency chart (per-monitor response time, time-series) ----
  // Stretchy SVG (line + gridlines); axis numbers are HTML overlays so they
  // don't distort. viewBox units; CSS sizes it.
  function latencyChart(points, uid) {
    const vb = { W: 600, H: 96, padT: 8, padB: 6, padX: 4 };
    const { W, H, padT, padB } = vb;
    const chartId = "lat-" + uid;
    const lat = points.map((p) => p.latency_ms).filter((v) => v != null);
    if (lat.length === 0) {
      return { html: `<svg class="chart" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none"></svg>`, hover: null };
    }
    const scale = computeScale(lat);
    const { base, top } = scale;
    const axis = timeAxis(points, vb);
    const y = (v) => padT + (1 - (v - base) / (top - base)) * (H - padT - padB);
    const { line, area: areaPath } = seriesPaths(points, "latency_ms", axis.x, y, H - padB);
    const area = areaPath ? `<path d="${areaPath}" fill="url(#lg-${uid})" opacity="0.16"/>` : "";
    const ax = buildAxes(scale, vb, points, axis);

    const html = `
      <div class="chart-wrap">
        <svg class="chart" data-chart="${chartId}" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">
          <defs><linearGradient id="lg-${uid}" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stop-color="var(--up)"/><stop offset="1" stop-color="var(--up)" stop-opacity="0"/>
          </linearGradient></defs>
          ${ax.grid}
          ${area}
          <path d="${line}" fill="none" stroke="var(--up)" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" vector-effect="non-scaling-stroke"/>
        </svg>
        <div class="chart-y">${ax.yLabels}</div>
      </div>
      <div class="chart-x">${ax.xLabels}</div>`;
    // Normalise points to {ts, latency_ms} for the hover reader.
    const hover = {
      id: chartId,
      cfg: {
        points: points.map((p) => ({ ts: p.ts, latency_ms: p.latency_ms })),
        vb,
        axis,
        base,
        top,
        series: [{ key: "latency_ms", label: "Response", color: "var(--up)", unit: "ms" }],
      },
    };
    return { html, hover };
  }

  // ---- internet speed panel ----
  let speedUid = 0;
  function renderSpeed(speed) {
    lastSpeedData = speed; // remember so refreshCanTest() can re-render on sign-in
    const section = $("#speed");
    if (!speed || !speed.latest) {
      section.hidden = true;
      return;
    }
    section.hidden = false;
    const card = $("#speed-card");
    const s = speed;
    const uid = "sp" + speedUid++;

    // Track the freshest sample timestamp (how the on-demand poll detects a new test).
    lastSpeedTs = s.latest.ts;

    // dual-area throughput chart (download teal, upload violet)
    const chart = throughputChart(s.series, uid);
    const fmt = (v) => (v == null ? "—" : v >= 100 ? Math.round(v) : v.toFixed(1));
    // (hover attached after innerHTML below)
    const pingTxt = s.latest.ping != null ? `${s.latest.ping.toFixed(1)} ms` : "—";

    const serverLabel = [s.isp, s.server].filter(Boolean).join(" · ") || "speed test";
    const testBtn = canTest
      ? `<button id="test-now" class="test-now" type="button"${agentOnline ? "" : " disabled title='Home agent offline'"}>${testing ? "Testing…" : "Test now"}</button>`
      : "";
    card.innerHTML = `
      <div class="speed-top">
        <div>
          <div class="speed-title">Internet speed</div>
          <div class="speed-sub">${escapeHtml(serverLabel)}</div>
        </div>
        <div class="speed-actions">
          ${testBtn}
          <div class="speed-ping">
            <div class="stat-label">Ping</div>
            <div class="stat-val">${pingTxt}</div>
          </div>
        </div>
      </div>

      <div class="speed-now">
        <div class="reading dl">
          <div class="reading-head"><span class="reading-dot"></span><span class="reading-label">Download</span></div>
          <div class="reading-val">${fmt(s.latest.down)}<span class="unit">Mbps</span></div>
          <div class="reading-meta">avg ${fmt(s.avgDown)} · peak ${fmt(s.peakDown)}</div>
        </div>
        <div class="reading ul">
          <div class="reading-head"><span class="reading-dot"></span><span class="reading-label">Upload</span></div>
          <div class="reading-val">${fmt(s.latest.up)}<span class="unit">Mbps</span></div>
          <div class="reading-meta">avg ${fmt(s.avgUp)} · peak ${fmt(s.peakUp)}</div>
        </div>
      </div>

      ${chart.html}

      <div class="speed-legend">
        <span class="key"><span class="swatch dl"></span>Download</span>
        <span class="key"><span class="swatch ul"></span>Upload</span>
        <span class="when">last ${s.windowHours}h · tested ${relTime(s.latest.ts)}</span>
      </div>
    `;

    // hover-to-read on the throughput chart
    if (chart.hover) {
      attachChartHover(card.querySelector(`[data-chart="${chart.hover.id}"]`), chart.hover.cfg);
    }

    // wire the owner-only Test now button (re-created on each render)
    const tn = $("#test-now", card);
    if (tn) {
      if (testing) setTestBtn("testing");
      tn.addEventListener("click", requestSpeedTest);
    }
  }

  // dual stacked-area chart: download + upload Mbps over the window
  function throughputChart(series, uid) {
    const vb = { W: 600, H: 120, padT: 8, padB: 6, padX: 4 };
    const { W, H, padT, padB } = vb;
    const chartId = "spd-" + uid;
    if (!series || series.length === 0) {
      return { html: `<div class="speed-empty">Waiting for the first speed test…</div>`, hover: null };
    }
    const allVals = series.flatMap((p) => [p.down, p.up]);
    const scale = computeScale(allVals);
    const { base, top } = scale;
    const axis = timeAxis(series, vb);
    const y = (v) => padT + (1 - (v - base) / (top - base)) * (H - padT - padB);
    const { line: dlLine, area: dlArea } = seriesPaths(series, "down", axis.x, y, H - padB);
    const { line: ulLine, area: ulArea } = seriesPaths(series, "up", axis.x, y, H - padB);
    const ax = buildAxes(scale, vb, series, axis);

    const html = `
      <div class="chart-wrap">
        <svg class="speed-chart" data-chart="${chartId}" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">
          <defs>
            <linearGradient id="dl-${uid}" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0" stop-color="var(--dl)" stop-opacity="0.35"/><stop offset="1" stop-color="var(--dl)" stop-opacity="0"/>
            </linearGradient>
            <linearGradient id="ul-${uid}" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0" stop-color="var(--ul)" stop-opacity="0.30"/><stop offset="1" stop-color="var(--ul)" stop-opacity="0"/>
            </linearGradient>
          </defs>
          ${ax.grid}
          <path d="${ulArea}" fill="url(#ul-${uid})"/>
          <path d="${dlArea}" fill="url(#dl-${uid})"/>
          <path d="${ulLine}" fill="none" stroke="var(--ul)" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" vector-effect="non-scaling-stroke"/>
          <path d="${dlLine}" fill="none" stroke="var(--dl)" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" vector-effect="non-scaling-stroke"/>
        </svg>
        <div class="chart-y">${ax.yLabels}</div>
      </div>
      <div class="chart-x">${ax.xLabels}</div>`;
    const hover = {
      id: chartId,
      cfg: {
        points: series.map((p) => ({ ts: p.ts, down: p.down, up: p.up })),
        vb,
        axis,
        base,
        top,
        series: [
          { key: "down", label: "Download", color: "var(--dl)", unit: "Mbps" },
          { key: "up", label: "Upload", color: "var(--ul)", unit: "Mbps" },
        ],
      },
    };
    return { html, hover };
  }

  // ---- monitor card ----
  // Day cell colour. The API's "partial" covers anything from one missed check to
  // a near-total outage; split off brief blips (>= 99% up, i.e. under ~15 min of
  // downtime) so a 30-second drop doesn't paint the day like a long outage.
  const MINOR_UPTIME = 99;
  const dayClass = (d) => (d.state === "partial" && d.uptime != null && d.uptime >= MINOR_UPTIME ? "minor" : d.state);

  // "98.99% up" is hard to picture; "about 15m down" is not. The share of
  // failed checks times the length of the day (so far, for today). Left out for
  // a monitor's first day, when checks may not have covered the whole day.
  const DAY_MS = 24 * 60 * 60 * 1000;
  function downtimeNote(d, firstDay) {
    if (firstDay || d.uptime == null || d.uptime >= 100) return "";
    const covered = Math.min(DAY_MS, Math.max(0, Date.now() - d.day));
    const downMs = (1 - d.uptime / 100) * covered;
    if (downMs < 60_000) return " · under 1m down";
    const mins = Math.round(downMs / 60_000);
    return ` · about ${mins < 60 ? mins + "m" : Math.floor(mins / 60) + "h " + (mins % 60) + "m"} down`;
  }

  let cardUid = 0; // per-render id for SVG defs/hover lookup (never monitor-supplied text)
  function renderCard(m, lineDown) {
    const card = document.createElement("div");
    card.className = m.group === "internet" ? "card card--line" : "card";

    // A service that's down only because the home line is out reads "Unreachable"
    // (amber) rather than its own red "Down".
    const blocked = !m.up && lineDown && m.group !== "internet";
    const statusClass = m.up ? "up" : blocked ? "blocked" : "down";
    const statusLabel = m.up ? "Operational" : m.stale ? "No data" : blocked ? "Unreachable" : "Down";
    const subline = m.display ?? `${m.type} · ${m.target}`;

    // day bar
    const firstTracked = m.days.findIndex((d) => d.state !== "nodata");
    const dayHtml = m.days
      .map((d, i) => {
        const label =
          d.state === "nodata"
            ? "No data"
            : `${d.uptime != null ? uptimeNum(d.uptime) + "% up" + downtimeNote(d, i === firstTracked) : ""}`;
        const date = new Date(d.day).toLocaleDateString(undefined, { month: "short", day: "numeric", timeZone: "UTC" });
        return `<div class="day ${dayClass(d)}" data-tip="${date} · ${label || d.state}"></div>`;
      })
      .join("");
    // The bar is hover-only detail; give assistive tech a one-line summary instead.
    const tracked = m.days.filter((d) => d.state !== "nodata");
    const imperfect = tracked.filter((d) => d.state !== "up").length;
    const daySummary = tracked.length
      ? `Daily uptime for the last ${tracked.length} day${tracked.length === 1 ? "" : "s"} with data: ` +
        (imperfect ? `${imperfect} day${imperfect === 1 ? "" : "s"} with downtime` : "no downtime")
      : "No uptime history yet";

    // The label under the bar's left end names the day that cell stands for (it
    // used to name the first day *with data*, which sits further right whenever
    // the monitor is younger than the bar).
    const rangeLabel = m.days.length
      ? new Date(m.days[0].day).toLocaleDateString(undefined, { month: "short", day: "numeric", timeZone: "UTC" })
      : "90 days ago";

    const lastLatency =
      m.last_latency_ms != null ? `<b>${Math.round(m.last_latency_ms)} ms</b>` : "—";

    // While the prober is silent the newest rows are the watchdog's fill-ins,
    // not real checks, so don't present their time as "checked just now".
    const checkedLabel = m.stale ? "no recent checks" : `checked ${relTime(m.last_checked)}`;

    const latChart = latencyChart(m.latency, "c" + cardUid++);

    card.innerHTML = `
      <div class="card-top">
        <div class="card-id">
          <span class="status-dot ${statusClass}"></span>
          <div style="min-width:0">
            <div class="card-name">${escapeHtml(m.name)}</div>
            <div class="card-target">${escapeHtml(subline)}</div>
          </div>
        </div>
        <span class="pill ${statusClass}">${statusLabel}</span>
      </div>

      <div class="daybar" role="img" aria-label="${escapeHtml(daySummary)}">${dayHtml}</div>
      <div class="daybar-legend"><span>${rangeLabel}</span><span>today</span></div>

      <div class="stats">
        <div class="stat"><div class="stat-label">24h</div><div class="stat-val ${m.uptime.d1 == null ? "muted" : ""}">${pct(m.uptime.d1)}</div></div>
        <div class="stat"><div class="stat-label">7 days</div><div class="stat-val ${m.uptime.d7 == null ? "muted" : ""}">${pct(m.uptime.d7)}</div></div>
        <div class="stat"><div class="stat-label">30 days</div><div class="stat-val ${m.uptime.d30 == null ? "muted" : ""}">${pct(m.uptime.d30)}</div></div>
      </div>

      <div class="chart-head">
        <span class="chart-title">${m.group === "internet" ? "Round-trip to home" : "Response time"}</span>
        <span class="chart-now">${lastLatency} · <span style="color:var(--text-faint)">${checkedLabel}</span></span>
      </div>
      ${latChart.html}
    `;

    // wire tooltips on day cells
    // Pointer events, so a tap on a phone shows the day as reliably as a hover
    // does (it stays up until the next tap elsewhere or a scroll).
    card.querySelectorAll(".day").forEach((cell) => {
      cell.addEventListener("pointerenter", () => {
        const r = cell.getBoundingClientRect();
        showTip(cell.dataset.tip, r.left + r.width / 2, r.top);
      });
      cell.addEventListener("pointerleave", (e) => {
        if (e.pointerType === "mouse") hideTip();
      });
    });

    // hover-to-read on the response-time chart
    if (latChart.hover) {
      attachChartHover(card.querySelector(`[data-chart="${latChart.hover.id}"]`), latChart.hover.cfg);
    }

    return card;
  }

  // ---- incidents ----
  const INCIDENTS_SHOWN = 5; // collapse the rest behind a "Show more" button
  let incidentsExpanded = false;
  let lastIncidents = []; // cached so the Show more/less toggle re-renders without a refetch

  $("#incident-more").addEventListener("click", () => {
    incidentsExpanded = !incidentsExpanded;
    renderIncidents(lastIncidents);
  });

  function incidentItem(inc) {
    const ongoing = inc.resolved_at == null;
    const dur = ongoing
      ? fmtDur(Date.now() - inc.started_at)
      : fmtDur(inc.resolved_at - inc.started_at);
    return `
        <li class="incident ${ongoing ? "ongoing" : "resolved"}${inc.silent ? " silent" : ""}">
          <span class="incident-icon"></span>
          <div class="incident-body">
            <div class="incident-name">${escapeHtml(inc.monitor_name)} ${ongoing ? "is down" : "outage"}${
              inc.silent ? ` <span class="incident-tag">during internet outage</span>` : ""
            }</div>
            <div class="incident-when">${fmtDate(inc.started_at)}${ongoing ? "" : " → " + fmtRangeEnd(inc.started_at, inc.resolved_at)}</div>
          </div>
          <div class="incident-dur ${ongoing ? "ongoing" : ""}">${ongoing ? "ongoing · " + dur : dur}</div>
        </li>`;
  }

  function renderIncidents(incidents) {
    lastIncidents = incidents || [];
    const list = $("#incident-list");
    const moreBtn = $("#incident-more");
    if (!incidents || incidents.length === 0) {
      list.innerHTML = `<li class="incident-empty">No incidents in the last 90 days. 🎉</li>`;
      if (moreBtn) moreBtn.hidden = true;
      return;
    }
    // Most recent first; show the first N unless the user expanded the list.
    const sorted = [...incidents].sort((a, b) => b.started_at - a.started_at);
    const hiddenCount = Math.max(0, sorted.length - INCIDENTS_SHOWN);
    const visible = incidentsExpanded ? sorted : sorted.slice(0, INCIDENTS_SHOWN);
    list.innerHTML = visible.map(incidentItem).join("");

    if (moreBtn) {
      if (hiddenCount === 0) {
        moreBtn.hidden = true;
      } else {
        moreBtn.hidden = false;
        moreBtn.textContent = incidentsExpanded
          ? "Show less"
          : `Show ${hiddenCount} more`;
      }
    }
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }

  // ---- main render + poll ----
  let lastGeneratedAt = null; // generated_at of the last snapshot that rendered
  let refreshFailed = false; // did the most recent poll fail?
  // The footer age keeps counting between polls (it used to freeze at the value
  // from the last render, e.g. "Updated 15s ago" for a whole minute).
  function showUpdated() {
    if (!lastGeneratedAt) return;
    $("#updated").textContent = `Updated ${relTime(lastGeneratedAt)}${refreshFailed ? " · refresh failed" : ""}`;
  }
  // `fresh` asks the server to skip its cached snapshot; it only does so for
  // the signed-in owner (used right after an on-demand speed test).
  async function tick(opts) {
    try {
      const res = await fetch(opts && opts.fresh === true ? "/api/status?fresh=1" : "/api/status", { cache: "no-store" });
      if (!res.ok) throw new Error("status " + res.status);
      const data = await res.json();

      renderOverall(data);
      // The cards are rebuilt below. A tooltip or chart cursor belonging to an
      // element that is about to go would never get its "leave" event and stay
      // stuck on screen.
      hideChartCursor();

      const mon = $("#monitors");
      mon.removeAttribute("aria-busy");
      mon.innerHTML = "";
      const line = data.monitors.filter((m) => m.group === "internet");
      // Older data without groups: show everything in the main list.
      const services = line.length ? data.monitors.filter((m) => m.group !== "internet") : [];
      const main = line.length ? line : data.monitors;
      const lineDown = line.some((m) => !m.up);
      if (main.length === 0) {
        mon.innerHTML = `<div class="incident-empty">No monitors reporting yet. Start the prober to see data here.</div>`;
      } else {
        main.forEach((m) => mon.appendChild(renderCard(m, lineDown)));
      }
      const svcList = $("#service-list");
      svcList.innerHTML = "";
      services.forEach((m) => svcList.appendChild(renderCard(m, lineDown)));
      $("#services").hidden = services.length === 0;

      renderSpeed(data.speed);
      renderIncidents(data.incidents);
      lastGeneratedAt = data.generated_at;
      refreshFailed = false;
      showUpdated();
    } catch (err) {
      $("#overall-sub").textContent = "Couldn't reach the status API — retrying…";
      if (lastGeneratedAt) {
        // Keep the age honest: what's on screen is the last good snapshot.
        refreshFailed = true;
        showUpdated();
      } else {
        // Nothing ever loaded: don't leave "Loading status…" up forever.
        $("#overall-title").textContent = "Status unavailable";
        $("#monitors").removeAttribute("aria-busy");
        reflectTab("unknown", "");
      }
      console.error(err);
    }
  }

  showAuthBanner(); // surface any ?auth=<code> from a failed sign-in callback
  refreshCanTest(); // decide whether to show the Test button (home / session / token)
  tick();
  setInterval(tick, REFRESH_MS);
  setInterval(showUpdated, 10_000);
  setInterval(refreshCanTest, 60_000); // re-check (IP can change; session can expire)
  // refresh immediately when the tab regains focus
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) {
      tick();
      refreshCanTest();
    }
  });
})();
