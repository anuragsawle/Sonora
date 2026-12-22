/* Interactive crossfade preview, scroll reveals, and copy buttons for Sonora How to use page */
(() => {
  "use strict";

  const CURVE_LABELS = {
    "equal-power": "Equal power",
    "s-curve": "S-curve",
    "linear": "Linear",
    "exponential": "Exponential",
  };

  let currentCurve = "equal-power";
  let currentOverlapSec = 4.0;
  let demoRaf = null;
  let demoPlaying = false;
  let demoAudioCtx = null;
  let demoNodes = [];

  function fadeGains(t, curve) {
    t = Math.max(0, Math.min(1, t));
    if (curve === "linear") return [1 - t, t];
    if (curve === "exponential") return [(1 - t) ** 2, t ** 2];
    if (curve === "s-curve") return [0.5 * (1 + Math.cos(Math.PI * t)), 0.5 * (1 - Math.cos(Math.PI * t))];
    const a = t * Math.PI * 0.5;
    return [Math.cos(a), Math.sin(a)];
  }

  function populateBars(containerId, count, seedOffset = 0) {
    const el = document.getElementById(containerId);
    if (!el) return;
    el.innerHTML = "";
    for (let i = 0; i < count; i++) {
      const bar = document.createElement("span");
      const v = Math.abs(Math.sin((i + seedOffset) * 0.43) * 0.65 + Math.cos((i + seedOffset) * 1.17) * 0.35);
      bar.style.height = `${Math.max(16, Math.round(v * 100))}%`;
      el.appendChild(bar);
    }
  }

  function updateDemoLayout() {
    const maxTrackTotal = 20; // visual seconds width
    const overlapPct = Math.max(0, Math.min(34, (currentOverlapSec / maxTrackTotal) * 100 * 1.4));
    const clipWidth = 50 + overlapPct * 0.5;
    const bLeft = 100 - clipWidth;

    const clipA = document.getElementById("demoClipA");
    const clipB = document.getElementById("demoClipB");
    const xfZone = document.getElementById("demoXfZone");
    const label = document.getElementById("demoDurLabel");
    const svg = document.getElementById("demoXfSvg");

    clipA.style.left = "0%";
    clipA.style.width = `${clipWidth}%`;
    clipB.style.left = `${bLeft}%`;
    clipB.style.width = `${clipWidth}%`;

    xfZone.style.left = `${bLeft}%`;
    xfZone.style.width = `${Math.max(0, clipWidth - bLeft)}%`;
    xfZone.style.opacity = currentOverlapSec > 0 ? "1" : "0.25";
    label.textContent = currentOverlapSec > 0
      ? `${currentOverlapSec.toFixed(1)}s · ${CURVE_LABELS[currentCurve]}`
      : "Cut · 0.0s";

    // Rebuild SVG so stroke-dashoffset draw animation replays cleanly
    if (currentOverlapSec <= 0) {
      svg.innerHTML = `
        <polyline points="0,12 100,12 100,88 200,88" fill="none" stroke="#46633e" stroke-width="2" />
        <polyline points="0,88 100,88 100,12 200,12" fill="none" stroke="#b36236" stroke-width="2" />
      `;
    } else {
      const outPts = [];
      const inPts = [];
      for (let i = 0; i <= 40; i++) {
        const t = i / 40;
        const [gOut, gIn] = fadeGains(t, currentCurve);
        const x = (t * 200).toFixed(1);
        outPts.push(`${x},${(88 - gOut * 76).toFixed(1)}`);
        inPts.push(`${x},${(88 - gIn * 76).toFixed(1)}`);
      }
      svg.innerHTML = `
        <polyline points="${outPts.join(" ")}" fill="none" stroke="#46633e" stroke-width="2" stroke-linecap="round" />
        <polyline points="${inPts.join(" ")}" fill="none" stroke="#b36236" stroke-width="2" stroke-linecap="round" />
      `;
    }
  }

  function stopDemo() {
    demoPlaying = false;
    if (demoRaf) cancelAnimationFrame(demoRaf);
    demoRaf = null;
    for (const n of demoNodes) {
      try { n.stop(); } catch (_) {}
      try { n.disconnect(); } catch (_) {}
    }
    demoNodes = [];
    const ph = document.getElementById("demoPlayhead");
    if (ph) ph.classList.remove("active", "in-xf");
    const btn = document.getElementById("btnPlayDemo");
    if (btn) btn.querySelector("span").textContent = "Play demo";
  }

  function playGentleDemo() {
    if (demoPlaying) {
      stopDemo();
      return;
    }
    demoPlaying = true;
    const btn = document.getElementById("btnPlayDemo");
    btn.querySelector("span").textContent = "Stop demo";

    const totalMs = 4200;
    const startMs = performance.now();
    const stage = document.getElementById("demoLanesWrap");
    const ph = document.getElementById("demoPlayhead");
    const xfZone = document.getElementById("demoXfZone");
    ph.classList.add("active");

    // Soft Web Audio synth demonstration (chord A warm pad -> chord B fifth up)
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!demoAudioCtx) demoAudioCtx = new Ctx();
      if (demoAudioCtx.state === "suspended") demoAudioCtx.resume();
      const now = demoAudioCtx.currentTime;
      const dur = totalMs / 1000;
      const ovFrac = Math.max(0.05, parseFloat(xfZone.style.width) / 100 || 0.2);
      const ovStart = (parseFloat(xfZone.style.left) / 100 || 0.4) * dur;
      const ovDur = ovFrac * dur;

      const makeChord = (freqs, tStart, tEnd, isIn) => {
        const gain = demoAudioCtx.createGain();
        const peak = 0.045;
        gain.gain.setValueAtTime(isIn ? 0.0001 : peak, tStart);
        if (isIn) {
          gain.gain.setValueAtTime(0.0001, tStart);
          gain.gain.setValueAtTime(0.0001, Math.max(tStart, ovStart));
          const steps = 32;
          const curve = new Float32Array(steps);
          for (let i = 0; i < steps; i++) curve[i] = fadeGains(i / (steps - 1), currentCurve)[1] * peak;
          gain.gain.setValueCurveAtTime(curve, Math.max(tStart, ovStart), Math.max(0.05, ovDur));
        } else {
          const steps = 32;
          const curve = new Float32Array(steps);
          for (let i = 0; i < steps; i++) curve[i] = fadeGains(i / (steps - 1), currentCurve)[0] * peak;
          gain.gain.setValueCurveAtTime(curve, Math.max(tStart, ovStart), Math.max(0.05, ovDur));
        }
        gain.connect(demoAudioCtx.destination);
        for (const f of freqs) {
          const osc = demoAudioCtx.createOscillator();
          osc.type = "triangle";
          osc.frequency.setValueAtTime(f, tStart);
          osc.connect(gain);
          osc.start(tStart);
          osc.stop(tEnd + 0.05);
          demoNodes.push(osc);
        }
      };

      makeChord([220, 261.63, 329.63], now, now + ovStart + ovDur, false); // Am
      makeChord([174.61, 220, 261.63, 329.63], now, now + dur, true);      // Fmaj7
    } catch (_) {}

    const tick = (nowMs) => {
      if (!demoPlaying) return;
      const frac = Math.min(1, (nowMs - startMs) / totalMs);
      const w = stage.clientWidth;
      const x = frac * w;
      ph.style.transform = `translateX(${x.toFixed(1)}px)`;
      const zLeft = (parseFloat(xfZone.style.left) / 100) * w;
      const zRight = zLeft + (parseFloat(xfZone.style.width) / 100) * w;
      ph.classList.toggle("in-xf", currentOverlapSec > 0 && x >= zLeft && x <= zRight);
      if (frac >= 1) {
        stopDemo();
        return;
      }
      demoRaf = requestAnimationFrame(tick);
    };
    demoRaf = requestAnimationFrame(tick);
  }

  function initReveals() {
    const els = document.querySelectorAll(".reveal");
    const revealVisibleNow = () => {
      const vh = window.innerHeight || 800;
      els.forEach((e) => {
        const r = e.getBoundingClientRect();
        if (r.top < vh * 0.98) e.classList.add("visible");
      });
    };
    revealVisibleNow();

    if (!("IntersectionObserver" in window)) {
      els.forEach((e) => e.classList.add("visible"));
      return;
    }
    const io = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            entry.target.classList.add("visible");
            io.unobserve(entry.target);
          }
        }
      },
      { threshold: 0.02 }
    );
    els.forEach((e) => {
      if (!e.classList.contains("visible")) io.observe(e);
    });
  }

  function initCopyButtons() {
    document.querySelectorAll(".copy-btn").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const text = btn.dataset.copy || "";
        try {
          await navigator.clipboard.writeText(text);
          const orig = btn.textContent;
          btn.textContent = "Copied";
          btn.classList.add("copied");
          setTimeout(() => {
            btn.textContent = orig;
            btn.classList.remove("copied");
          }, 1500);
        } catch (_) {}
      });
    });
  }

  function init() {
    populateBars("demoWaveA", 36, 1);
    populateBars("demoWaveB", 36, 7);
    populateBars("miniTrimBars", 28, 3);
    updateDemoLayout();

    document.querySelectorAll(".demo-tab").forEach((tab) => {
      tab.addEventListener("click", () => {
        document.querySelectorAll(".demo-tab").forEach((t) => t.classList.remove("active"));
        tab.classList.add("active");
        currentCurve = tab.dataset.curve;
        updateDemoLayout();
      });
    });

    document.getElementById("demoXfSlider").addEventListener("input", (e) => {
      currentOverlapSec = Number(e.target.value);
      updateDemoLayout();
    });

    document.getElementById("btnPlayDemo").addEventListener("click", playGentleDemo);

    initReveals();
    initCopyButtons();
  }

  init();
})();
