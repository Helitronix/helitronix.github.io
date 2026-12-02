// Balancing a rotor head on the bench jig: the Rotor tab's arithmetic (docs/balancer-jig.md).
//
// The board sends the 1/rev against the once-per-rev mark as a complex number (BALANCE, balance.h). A heavy spot
// further round the way the head turns comes past the sensor sooner, so its reading turns the other way; this
// module works with the conjugate, W, so that W = G·U, where U is the imbalance as grams × mm at an angle measured
// from blade A the way the head turns, and G is the stand's response (g of 1/rev per g·mm, with a turn of phase).
//
//   Run 1, as it is:                W0 = G·U0
//   Run 2, trial weight Ut added:   W1 = G·(U0 + Ut)    →  G = (W1 − W0) / Ut,  U0 = W0 / G
// The correction is −U0, split between the two places either side of it. With G known (from an earlier round on
// the same stand and head), one run gives U0.

(function (root) {
  'use strict';

  const D = Math.PI / 180;
  const c = (re, im) => [re, im];
  const add = (a, b) => [a[0] + b[0], a[1] + b[1]];
  const sub = (a, b) => [a[0] - b[0], a[1] - b[1]];
  const mul = (a, b) => [a[0] * b[0] - a[1] * b[1], a[0] * b[1] + a[1] * b[0]];
  const div = (a, b) => { const d = b[0] * b[0] + b[1] * b[1]; return [(a[0] * b[0] + a[1] * b[1]) / d, (a[1] * b[0] - a[0] * b[1]) / d]; };
  const abs = a => Math.hypot(a[0], a[1]);
  const conj = a => [a[0], -a[1]];
  const polar = (r, deg) => [r * Math.cos(deg * D), r * Math.sin(deg * D)];
  const angle = a => ((Math.atan2(a[1], a[0]) / D) % 360 + 360) % 360;

  // A reading (the board's [re, im]) as W.
  const fromReading = v => conj(v);
  // A weight: grams at a radius (mm) and an angle (degrees from blade A, the way the head turns), as g·mm.
  const weight = (g, r, deg) => polar(g * r, deg);

  // From the two runs: the stand's response G, the imbalance U0 and the correction.
  function calibrate(w0, w1, ut) {
    const dw = sub(w1, w0);
    if (!(abs(dw) > 0) || !(abs(ut) > 0)) return null;
    const g = div(dw, ut);
    return { g, u0: div(w0, g) };
  }

  // With G known: the imbalance from one run.
  const imbalance = (w, g) => div(w, g);

  // Splits a correction (g·mm) between the places a weight can go: [{ name, deg, r }]. Uses the two places either
  // side of it (by angle), both with weight ≥ 0; one place if it lines up with one. Returns [{ i, grams }] or null if
  // no pair of places surrounds it (add a place).
  function split(uc, places) {
    const a = angle(uc), m = abs(uc);
    if (!(m > 0)) return [];
    const order = places.map((p, i) => ({ ...p, i, deg: ((p.deg % 360) + 360) % 360 })).sort((x, y) => x.deg - y.deg);
    for (let k = 0; k < order.length; k++) {
      const p = order[k], q = order[(k + 1) % order.length];
      let span = (q.deg - p.deg + 360) % 360, off = (a - p.deg + 360) % 360;
      if (order.length === 1) span = 0;
      if (Math.abs(off) < 0.5 || Math.abs(off - 360) < 0.5) return [{ i: p.i, grams: m / p.r }];
      if (!(span > 0 && span < 180 && off <= span)) continue;
      // m_p·r_p·e^{j·p} + m_q·r_q·e^{j·q} = uc, by Cramer's rule.
      const pc = polar(p.r, p.deg), qc = polar(q.r, q.deg);
      const det = pc[0] * qc[1] - pc[1] * qc[0];
      const mp = (uc[0] * qc[1] - uc[1] * qc[0]) / det, mq = (pc[0] * uc[1] - pc[1] * uc[0]) / det;
      return [{ i: p.i, grams: mp }, { i: q.i, grams: mq }].filter(x => x.grams > 1e-9);
    }
    return null;
  }

  // The places for a head: each blade at its root radius; with two blades also two hub places at 90° and 270°, since
  // weights on the blades alone only correct along them.
  function defaultPlaces(n, bladeR, hubR) {
    const p = Array.from({ length: n }, (_, i) => ({ name: `Blade ${String.fromCharCode(65 + i)}`, deg: 360 * i / n, r: bladeR }));
    if (n === 2) p.splice(1, 0, { name: 'Hub, 90° on', deg: 90, r: hubR }), p.push({ name: 'Hub, 270° on', deg: 270, r: hubR });
    return p;
  }

  const api = { c, add, sub, mul, div, abs, conj, polar, angle, fromReading, weight, calibrate, imbalance, split, defaultPlaces };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.Balancer = api;
})(globalThis);
