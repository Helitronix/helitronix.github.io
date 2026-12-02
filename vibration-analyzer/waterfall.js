// The bench page's Waterfall tab: the spectrum through time, live over USB or the telemetry radio, and recordings of
// it played back. Frequency runs across, time runs back into the screen (newest in front), level is height and
// colour; each band is a ridge, labelled, with its centre traced on the floor so headspeed drift shows. Views: 3D
// (drag to turn), Top (a flat spectrogram) and Front (the spectrum with its history behind it). Options: Bands only,
// each band's baseline as a line at its height through time, and level colours (green, amber, red against the
// warning and alarm ratios) on the band traces and labels.
//
// Rows are kept as the radio carries them (spec8.h): 359 points of 1.95 Hz, each the larger of two bins, 0.5 dB steps,
// so a USB session and a radio session look the same and a recording is small (about 360 bytes a row). Drawn on a
// plain 2D canvas, so it needs no library and works offline.

(function (root) {
  'use strict';
  const P = root.Proto;

  const NP = 359, PT_HZ = 2 * P.BIN_HZ;
  const MAX_S = 30 * 60;                  // keep 30 minutes; older rows are dropped
  let DB_LO = -45;                        // the floor (dB re 1 g): -45 is 5.6 mg, about the in-flight noise; setFloor
  const DB_HI = 20;                       // the top: 10 g
  const HY = 0.75;                        // the height of 10 g, in the floor's units (the floor is 2 wide)
  const BAND_LABEL = ['Main 1/rev', 'Main blades', 'Tail 1/rev', 'Tail blades', 'Motor 1/rev', 'Pinion mesh'];
  const CHV = ['--main', '--tail', '--motor'];
  const VIEWS = { '3d': [0.22, 0.42], front: [0, 0.06] };
  const FILE_MAGIC = 'helitronix-waterfall', FILE_VERSION = 1;

  const lvl = a => Math.min(1, Math.max(0, (20 * Math.log10(Math.max(a, 1e-6)) - DB_LO) / (DB_HI - DB_LO)));
  const STOPS = [[0, [38, 52, 110]], [0.3, [26, 120, 160]], [0.5, [40, 170, 130]], [0.68, [200, 200, 60]],
    [0.84, [240, 140, 40]], [1, [220, 40, 50]]];
  function ramp(u) {
    for (let i = 1; i < STOPS.length; i++) if (u <= STOPS[i][0]) {
      const [a, ca] = STOPS[i - 1], [b, cb] = STOPS[i], f = (u - a) / (b - a);
      return ca.map((c, j) => Math.round(c + (cb[j] - c) * f));
    }
    return STOPS[STOPS.length - 1][1];
  }
  const rgb = c => `rgb(${c[0]},${c[1]},${c[2]})`;
  const RAMP_CSS = `linear-gradient(90deg, ${STOPS.map(([u, c]) => rgb(c) + ' ' + u * 100 + '%').join(',')})`;
  const css = v => getComputedStyle(document.documentElement).getPropertyValue(v).trim();

  // Amplitudes (g) to the radio's codes and back, as spec8.c.
  function toCodes(amp, group) {
    const out = new Uint8Array(NP);
    for (let i = 0; i < NP; i++) {
      let m = 0;
      for (let k = i * group; k < (i + 1) * group && k < amp.length; k++) m = Math.max(m, amp[k]);
      const c = m > 0 ? (20 * Math.log10(m) + 100) / 0.5 : 0;
      out[i] = c < 0.5 ? 0 : c > 254.5 ? 255 : Math.floor(c + 0.5);
    }
    return out;
  }
  const codeG = c => c ? Math.pow(10, (-100 + c * 0.5) / 20) : 0;
  const LV = new Float32Array(256);      // each code's height and colour, 0..1
  const fillLV = () => { for (let c = 0; c < 256; c++) LV[c] = lvl(codeG(c)); };
  fillLV();

  class Waterfall {
    constructor(canvas) {
      this.cv = canvas;
      this.live = [];          // {t (s), rpm, tracking, band_hz[6], mag[6], ratio[6], base[6], codes (Uint8Array NP)}
      this.rows = this.live;   // what's shown: the live rows, or a recording's
      this.view = '3d';
      [this.yaw, this.pitch] = VIEWS['3d'];
      this.span = 60;          // seconds shown
      this.bandsOnly = false;  // flatten everything outside the band windows (harmonics, other lines)
      this.showBase = false;   // each band's baseline as a line at its height
      this.levelCols = false;  // band traces and labels green, amber or red by their ratio to baseline
      this.thr = [1.5, 2];     // warning and alarm ratios
      this.orders = false;     // frequency across as multiples of each row's own headspeed
      this.end = null;         // the newest time shown; null follows the newest row
      this.t0 = performance.now();
      this.dirty = true;
      this.drag = null;
      // A WebGL canvas behind this one draws the 3D surface on the GPU, where the browser can.
      const wrap = document.createElement('div');
      wrap.style.position = 'relative';
      canvas.parentNode.insertBefore(wrap, canvas);
      wrap.appendChild(canvas);
      canvas.style.position = 'relative';
      this.glc = document.createElement('canvas');
      this.glc.style.cssText = 'position: absolute; left: 0; top: 0; width: 100%; pointer-events: none;';
      wrap.insertBefore(this.glc, canvas);
      this.gl = root.WaterfallGL ? root.WaterfallGL.create(this.glc) : null;
      // Over the top right corner while the view is held in the past (live data, not a recording), so it can't be
      // mistaken for the live view when the slider is off screen.
      this.badge = document.createElement('div');
      this.badge.textContent = 'Paused: not live';
      this.badge.style.cssText = 'position: absolute; right: 8px; top: 8px; padding: 2px 8px; border-radius: 10px; ' +
        'font: 600 12px system-ui, sans-serif; color: #fff; background: var(--warn); pointer-events: none;';
      this.badge.hidden = true;
      wrap.appendChild(this.badge);
      canvas.addEventListener('pointerdown', e => {
        if (this.view === 'top') this.setView('3d');
        this.drag = [e.clientX, e.clientY, this.yaw, this.pitch];
        canvas.setPointerCapture(e.pointerId);
        canvas.classList.add('drag');
      });
      canvas.addEventListener('pointermove', e => {
        if (!this.drag) return;
        this.yaw = Math.max(-1.3, Math.min(1.3, this.drag[2] + (e.clientX - this.drag[0]) / 200));
        this.pitch = Math.max(0.02, Math.min(1.35, this.drag[3] + (e.clientY - this.drag[1]) / 200));
        this.view = 'free';
        if (this.onView) this.onView(this.view);
        this.draw();
      });
      const end = () => { this.drag = null; canvas.classList.remove('drag'); };
      canvas.addEventListener('pointerup', end);
      canvas.addEventListener('pointercancel', end);
    }

    static get rampCss() { return RAMP_CSS; }

    // The level at the floor, in g: lower shows the quiet bench noise (a still rotor is 1-3 mg), higher hides it.
    setFloor(g) { DB_LO = 20 * Math.log10(g); fillLV(); this.dirty = true; this.draw(); }

    // A live spectrum: a full one (USB, 717 bins of 0.98 Hz) or the radio's (359 points of 1.95 Hz), with the frame
    // it belongs to for headspeed and band centres.
    // base: each band's baseline in g (0 if unknown).
    // Live rows keep coming in while a recording is played back. onRow (if set) sees each one, for recording.
    push(frame, amp, group, base) {
      const t = (performance.now() - this.t0) / 1000;
      const row = { t, rpm: frame.tracking ? frame.rpm : 0, tracking: frame.tracking, band_hz: frame.band_hz.slice(),
        mag: frame.mag.slice(), ratio: frame.ratio.slice(), base: (base || []).slice(), codes: toCodes(amp, group) };
      this.live.push(row);
      while (this.live.length && this.live[0].t < t - MAX_S) this.live.shift();
      if (this.onRow) this.onRow(row);
      if (!this.replay) this.dirty = true;
    }

    // Back to the live rows after playing a recording.
    toLive() { this.rows = this.live; this.replay = null; this.end = null; this.dirty = true; }

    setView(v) {
      this.view = v;
      if (VIEWS[v]) [this.yaw, this.pitch] = VIEWS[v];
      if (this.onView) this.onView(v);
      this.draw();
    }

    // The time range there is to look at, for the slider.
    range() {
      return this.rows.length ? [this.rows[0].t, this.rows[this.rows.length - 1].t] : [0, 0];
    }

    // ---- Recording to a file and back ----

    save(note) { return Waterfall.serialize(this.rows, this.thr, note); }

    // Rows as a recording file (JSON). Times are kept as they were, so a file's rows start wherever they started.
    static serialize(rows, thr, note) {
      const b64 = u => { let s = ''; for (const x of u) s += String.fromCharCode(x); return btoa(s); };
      return JSON.stringify({
        format: FILE_MAGIC, version: FILE_VERSION, saved: new Date().toISOString(), note: note || '',
        points: NP, point_hz: PT_HZ, thr,
        rows: rows.map(r => ({ t: +r.t.toFixed(3), rpm: Math.round(r.rpm * 10) / 10, tracking: r.tracking,
          band_hz: r.band_hz.map(x => +x.toFixed(2)), mag: r.mag.map(x => +x.toFixed(5)),
          ratio: r.ratio.map(x => +x.toFixed(3)), base: r.base.map(x => +x.toFixed(5)), codes: b64(r.codes) })),
      });
    }

    load(text) {
      const d = JSON.parse(text);
      if (d.format !== FILE_MAGIC || d.version !== FILE_VERSION || d.points !== NP)
        throw new Error('Not a waterfall recording from this page.');
      const unb64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
      // Recordings from before baselines and ratios were kept have neither.
      this.rows = d.rows.map(r => ({ ratio: [0, 0, 0, 0, 0, 0], base: [], ...r, codes: unb64(r.codes) }));
      if (d.thr) this.thr = d.thr;
      this.replay = d;
      this.end = this.rows.length ? this.rows[0].t + Math.min(this.span, this.range()[1] - this.rows[0].t) : null;
      this.dirty = true;
      return d;
    }

    // ---- Drawing ----

    setup() {
      const cv = this.cv, r = window.devicePixelRatio || 1, w = cv.clientWidth;
      const h = Math.min(560, Math.max(320, Math.round(w * 0.6)));
      if (cv._w !== w || cv._r !== r || cv._hh !== h) {
        cv._w = w; cv._r = r; cv._hh = h; cv.width = w * r; cv.height = h * r; cv.style.height = h + 'px';
      }
      const g = cv.getContext('2d');
      g.setTransform(r, 0, 0, r, 0, 0);
      g.clearRect(0, 0, w, h);
      g.font = '11px system-ui, sans-serif';
      if (this.gl) { this.gl.resize(w, h, r); this.gl.clear(); }
      return { g, w, h };
    }

    visible() {
      if (!this.rows.length) return { vis: [], now: 0 };
      const now = this.end === null ? this.rows[this.rows.length - 1].t : this.end;
      return { vis: this.rows.filter(r => r.t <= now && now - r.t <= this.span), now };
    }

    draw() {
      this.dirty = false;
      this.badge.hidden = this.end === null || !!this.replay;
      const { g, w, h } = this.setup();
      const { vis, now } = this.visible();
      if (!vis.length) {
        g.fillStyle = css('--muted');
        g.fillText('Nothing yet. Connect over USB or the radio, or open a recording.', 12, 24);
        return;
      }
      if (this.view === 'top') return this.drawTop(g, w, h, vis, now);
      this.draw3d(g, w, h, vis, now);
    }

    // The frequency axis: u(hz, row) is how far across (0..1) and ticks are its marks. In Hz, 0-700. In multiples of
    // headspeed, each row is scaled by its own main rotor 1/rev, so a rotor's lines stay put as headspeed drifts (no
    // governor), and anything not tied to the rotor slants. Shows up to a little past the highest band in range.
    axis(vis) {
      const last = vis[vis.length - 1], f1 = last && last.band_hz[0] > 0 ? last.band_hz[0] : 0;
      if (!this.orders || !f1) {
        const ticks = [];
        for (let hz = 0; hz <= 700; hz += 100) ticks.push({ u: hz / P.USE_HZ, label: hz + (hz === 700 ? ' Hz' : ''), minor: hz % 200 || hz === 600 });
        return { u: hz => hz / P.USE_HZ, ticks, orders: false };
      }
      const mults = last.band_hz.map(x => x / f1).filter(m => m > 0 && m * f1 <= P.USE_HZ);
      const maxO = Math.min(P.USE_HZ / f1, Math.max(6, Math.ceil(Math.max(...mults) * 1.2)));
      const fr = r => (r && r.band_hz[0] > 0 ? r.band_hz[0] : f1), step = maxO > 14 ? 2 : 1, ticks = [];
      for (let o = 0; o <= maxO + 1e-9; o += step) ticks.push({ u: o / maxO, label: o + '×', minor: (o / step) % 2 === 1 });
      ticks[ticks.length - 1].label += ' rotor';
      return { u: (hz, r) => hz / fr(r) / maxO, ticks, orders: true, fr, maxO };
    }

    draw3d(g, w, h, vis, now) {
      const cy = Math.cos(this.yaw), sy = Math.sin(this.yaw), cp = Math.cos(this.pitch), sp = Math.sin(this.pitch);
      const s = Math.min(w / 2.4, h / 1.8), ox = w / 2, oy = h * 0.68, span = this.span;
      const Pj = (x, y, z) => {
        const x1 = x * cy - z * sy, z1 = x * sy + z * cy;
        return [ox + s * x1, oy - s * (y * cp + z1 * sp), -y * sp + z1 * cp];
      };
      const ax = this.ax = this.axis(vis);
      const fx = (hz, r) => -1 + 2 * ax.u(hz, r), za = age => -0.7 + 1.4 * age / span;
      const line = (a, b) => { g.beginPath(); g.moveTo(a[0], a[1]); g.lineTo(b[0], b[1]); g.stroke(); };
      if (this.gl) this.drawGL(vis, now, { w, h, ox, oy, s, fx, za });
      else this.draw2dSurface(g, vis, now, Pj, fx, za, line);
      this.drawOverlay(g, w, vis, now, Pj, fx, za, line);
    }

    // The surface on the GPU: rows thinned to WaterfallGL.MAX_ROWS, each kept row the loudest of its group.
    drawGL(vis, now, d) {
      const step = Math.max(1, Math.ceil(vis.length / root.WaterfallGL.MAX_ROWS)), rows = [];
      for (let j = vis.length - 1; j >= 0; j -= step) {
        const lv = new Float32Array(NP);
        for (let k = j; k > j - step && k >= 0; k--) {
          const c = this.shown(vis[k]);
          for (let i = 0; i < NP; i++) if (LV[c[i]] > lv[i]) lv[i] = LV[c[i]];
        }
        // In multiples of headspeed each row has its own x; points past the axis's end lie flat at its edge.
        let rx = null;
        if (this.ax.orders) {
          rx = new Float32Array(NP);
          for (let i = 0; i < NP; i++) { const x = d.fx((i + 0.5) * PT_HZ, vis[j]); rx[i] = Math.min(1, x); if (x > 1) lv[i] = 0; }
        }
        rows.unshift({ z: d.za(now - vis[j].t), lv, xs: rx });
      }
      const xs = Float32Array.from({ length: NP }, (_, i) => d.fx((i + 0.5) * PT_HZ));
      const gridLines = [];
      for (const t of this.ax.ticks) gridLines.push([-1 + 2 * t.u, -0.7, -1 + 2 * t.u, 0.7]);
      for (let a = 0; a <= this.span; a += this.span / 4) gridLines.push([-1, d.za(a), 1, d.za(a)]);
      // Band centre traces, grouped by colour (with level colours, each stretch by that row's ratio).
      const groups = new Map();
      for (let b = 0; b < 6; b++) {
        let prev = null;
        for (const r of vis) {
          const hz = r.band_hz[b];
          if (!(hz > 0) || hz > P.USE_HZ || this.ax.u(hz, r) > 1) { prev = null; continue; }
          const p = [d.fx(hz, r), d.za(now - r.t)], col = this.colour(r, b);
          if (prev) { if (!groups.has(col)) groups.set(col, []); groups.get(col).push(prev[0], prev[1], p[0], p[1]); }
          prev = p;
        }
      }
      this.gl.draw(rows, xs, { ...d, hy: HY, yaw: this.yaw, pitch: this.pitch, floor: css('--grid'), grid: css('--line'),
        gridLines, lines: [...groups].map(([col, v]) => ({ col, v })) });
    }

    // The surface on a plain 2D canvas, where there's no WebGL2: floor, grid, band traces, and rows as curtains.
    draw2dSurface(g, vis, now, Pj, fx, za, line) {
      const span = this.span;
      // Floor and grid.
      const fl = [[-1, -0.7], [1, -0.7], [1, 0.7], [-1, 0.7]].map(([x, z]) => Pj(x, 0, z));
      g.fillStyle = css('--grid');
      g.beginPath(); fl.forEach(([a, b], i) => i ? g.lineTo(a, b) : g.moveTo(a, b)); g.closePath(); g.fill();
      g.strokeStyle = css('--line'); g.lineWidth = 1;
      for (const t of this.ax.ticks) line(Pj(-1 + 2 * t.u, 0, -0.7), Pj(-1 + 2 * t.u, 0, 0.7));
      for (let a = 0; a <= span; a += span / 4) line(Pj(-1, 0, za(a)), Pj(1, 0, za(a)));
      // Band centre tracks on the floor, with level colours each stretch coloured by that row's ratio.
      g.lineWidth = 2; g.globalAlpha = 0.85;
      for (let b = 0; b < 6; b++) {
        let prev = null;
        for (const r of vis) {
          const hz = r.band_hz[b];
          if (!(hz > 0) || hz > P.USE_HZ || this.ax.u(hz, r) > 1) { prev = null; continue; }
          const p = Pj(fx(hz, r), 0, za(now - r.t));
          if (prev) { g.strokeStyle = this.colour(r, b); line(prev, p); }
          prev = p;
        }
      }
      g.globalAlpha = 1;
      // Rows far to near, each a filled curtain so it hides what's behind it. At most about 90 rows are drawn.
      const stepN = Math.max(1, Math.ceil(vis.length / 90));
      const pick = vis.filter((r, i) => (vis.length - 1 - i) % stepN === 0);
      const order = pick.map(r => ({ r, z: Pj(0, 0, za(now - r.t))[2] })).sort((a, b) => b.z - a.z);
      const fill = css('--grid');
      for (const { r } of order) {
        const z = za(now - r.t), pts = [], c = this.shown(r);
        for (let i = 0; i < NP; i++) {
          const x = fx((i + 0.5) * PT_HZ, r);
          if (x > 1) break;
          pts.push(Pj(x, HY * lvl(codeG(c[i])), z));
        }
        if (pts.length < 2) continue;
        const a0 = Pj(-1, 0, z), a1 = Pj(fx((pts.length - 0.5) * PT_HZ, r), 0, z);
        g.fillStyle = fill; g.globalAlpha = 0.92; g.beginPath(); g.moveTo(a0[0], a0[1]);
        for (const p of pts) g.lineTo(p[0], p[1]);
        g.lineTo(a1[0], a1[1]); g.closePath(); g.fill(); g.globalAlpha = 1;
        g.lineWidth = r === vis[vis.length - 1] ? 1.8 : 1;
        for (let i = 1; i < pts.length; i++) {
          g.strokeStyle = rgb(ramp(lvl(codeG(Math.max(c[i], c[i - 1])))));
          line(pts[i - 1], pts[i]);
        }
      }
    }

    // On top of either surface: baselines, axes and band labels.
    drawOverlay(g, w, vis, now, Pj, fx, za, line) {
      const span = this.span;
      // Baselines: a dashed line at each band's baseline height through time, and across the band on the newest row.
      if (this.showBase) {
        g.setLineDash([5, 4]); g.lineWidth = 1.6;
        for (let b = 0; b < 6; b++) {
          g.strokeStyle = css(CHV[P.BAND_CHANNEL[b]]);
          // Only while a rotor is tracked: with none, the bands sit at the profile headspeed over nothing.
          let prev = null, last = null, phz = 0;
          for (const r of vis) {
            const hz = r.band_hz[b], base = r.base[b];
            if (!r.tracking || !(hz > 0) || hz > P.USE_HZ || !(base > 0) || Math.abs(hz - phz) > 0.05 * hz) prev = null;
            phz = hz;
            if (!r.tracking || !(hz > 0) || hz > P.USE_HZ || !(base > 0) || this.ax.u(hz, r) > 1) continue;
            const p = Pj(fx(hz, r), HY * lvl(base), za(now - r.t));
            if (prev) line(prev, p);
            prev = p; last = r;
          }
          if (last === vis[vis.length - 1]) {
            const hz = last.band_hz[b], hw = P.bandHalfWidth(hz), y = HY * lvl(last.base[b]), z = za(now - last.t);
            g.setLineDash([]); g.lineWidth = 2.5;
            line(Pj(fx(hz - hw, last), y, z), Pj(fx(hz + hw, last), y, z));
            g.setLineDash([5, 4]); g.lineWidth = 1.6;
          }
        }
        g.setLineDash([]);
      }
      // Axes.
      g.fillStyle = css('--muted');
      this.ax.ticks.forEach((t, i) => {
        if (w < 520 && i !== this.ax.ticks.length - 1 && t.minor) return;
        const p = Pj(-1 + 2 * t.u, 0, -0.7);
        g.fillText(t.label, p[0] - 10, p[1] + 16);
      });
      for (let a = 0; a <= span; a += span / 2) {
        const p = Pj(1, 0, za(a));
        g.fillText(a ? `−${fmtSpan(a)}` : this.end === null ? 'now' : fmtTime(now), p[0] + 6, p[1] + 4);
      }
      this.labels(g, w, vis[vis.length - 1], (hz, b, r) => Pj(fx(hz, r), HY * lvl(Math.max(r.mag[b], 0)), -0.7));
    }

    // A band's colour in a row: its subsystem's, or with level colours green, amber or red by its ratio to baseline
    // (the subsystem's while it isn't compared: no baseline, off speed, or not yet armed).
    colour(r, b) {
      const q = r.ratio[b];
      if (this.levelCols && q > 0) return css(q >= this.thr[1] ? '--alarm' : q >= this.thr[0] ? '--warn' : '--ok');
      return css(CHV[P.BAND_CHANNEL[b]]);
    }

    // A row's codes as drawn: with bandsOnly, points outside every band window drop to the floor, so only what the
    // analyzer measures shows. Cached per row, since a row's bands don't change.
    shown(r) {
      if (!this.bandsOnly) return r.codes;
      if (r.masked) return r.masked;
      const m = new Uint8Array(NP);
      for (let i = 0; i < NP; i++) {
        const lo = i * PT_HZ, hi = lo + PT_HZ;
        for (let b = 0; b < r.band_hz.length; b++) {
          const c = r.band_hz[b], hw = P.bandHalfWidth(c);
          if (c > 0 && hi > c - hw && lo < c + hw) { m[i] = r.codes[i]; break; }
        }
      }
      return (r.masked = m);
    }

    drawTop(g, w, h, vis, now) {
      const L = 52, R = 10, T = 40, B = 24, pw = w - L - R, ph = h - T - B, span = this.span;
      const ax = this.ax = this.axis(vis);
      const x = (hz, r) => L + pw * ax.u(hz, r), y = age => T + ph * age / span;
      for (let k = 0; k < vis.length; k++) {
        // Each row fills down to the next older one (half a second for the oldest).
        const r = vis[k], y0 = y(now - r.t), y1 = k > 0 ? y(now - vis[k - 1].t) : y0 + ph / (span * 2), c = this.shown(r);
        const pwPt = x(PT_HZ, r) - x(0, r);
        for (let i = 0; i < NP; i++) {
          const x0 = x(i * PT_HZ, r);
          if (x0 >= L + pw) break;
          g.fillStyle = rgb(ramp(lvl(codeG(c[i]))));
          g.fillRect(x0, Math.min(y0, y1), Math.min(pwPt + 0.6, L + pw - x0), Math.abs(y0 - y1) + 0.6);
        }
        // Level colours: a stripe down each band's centre, coloured by that row's ratio.
        if (this.levelCols)
          for (let b = 0; b < 6; b++) {
            const hz = r.band_hz[b];
            if (!(hz > 0) || hz > P.USE_HZ || !(r.ratio[b] > 0) || ax.u(hz, r) > 1) continue;
            g.fillStyle = this.colour(r, b);
            g.fillRect(x(hz, r) - 2, Math.min(y0, y1), 4, Math.abs(y0 - y1) + 0.6);
          }
      }
      g.fillStyle = css('--muted');
      ax.ticks.forEach((t, i) => {
        const end = i === ax.ticks.length - 1;
        if (w < 520 && !end && t.minor) return;
        const tw = g.measureText(t.label).width;
        g.fillText(t.label, Math.min(L + pw * t.u - (i ? tw / 2 : 0), w - tw - 2), h - 6);
      });
      for (let a = 0; a <= span; a += span / 4)
        g.fillText(a ? `−${fmtSpan(a)}` : this.end === null ? 'now' : fmtTime(now), 2, y(a) + 4);
      this.labels(g, w, vis[vis.length - 1], (hz, b, r) => [x(hz, r), T]);
    }

    // Band labels in up to three rows along the top, each with a leader line to its band on the newest row.
    labels(g, w, r, at) {
      const rowEnd = [-1e9, -1e9, -1e9];
      g.font = '600 11px system-ui, sans-serif';
      for (let b = 0; b < 6; b++) {
        const hz = r.band_hz[b];
        if (!(hz > 0) || hz > P.USE_HZ || this.ax.u(hz, r) > 1) continue;
        const p = at(hz, b, r), rt = this.levelCols && r.ratio[b] > 0 ? ` ${r.ratio[b].toFixed(1)}×` : '';
        const lab = (w < 520 ? ['Main', 'Main BP', 'Tail', 'Tail BP', 'Motor', 'Mesh'][b] : BAND_LABEL[b]) + rt;
        const tw = g.measureText(lab).width, lx = Math.min(w - tw - 2, Math.max(2, p[0] - tw / 2));
        let row = rowEnd.findIndex(e => lx > e + 8);
        if (row < 0) row = 2;
        rowEnd[row] = lx + tw;
        const ly = 12 + 13 * row, col = this.colour(r, b);
        g.fillStyle = col; g.fillText(lab, lx, ly);
        g.strokeStyle = col; g.lineWidth = 1; g.globalAlpha = 0.6;
        g.beginPath(); g.moveTo(p[0], ly + 3); g.lineTo(p[0], p[1] - 2); g.stroke(); g.globalAlpha = 1;
      }
      g.font = '11px system-ui, sans-serif';
    }
  }

  function fmtSpan(s) { return s >= 60 ? `${+(s / 60).toFixed(1)} min` : `${Math.round(s)} s`; }
  function fmtTime(s) { const m = Math.floor(s / 60); return `${m}:${String(Math.floor(s % 60)).padStart(2, '0')}`; }

  root.Waterfall = Waterfall;
  root.Waterfall.fmtTime = fmtTime;
})(globalThis);
