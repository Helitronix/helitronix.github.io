// Blade tracking from the main rotor's vertical 1/rev, with no phase sensor: the bench page's Rotor tab.
//
// A blade flying higher or lower than the rest shakes the head up and down once per rev. Its push points the way
// that blade points, so with blade i at angle 2πi/n around the head and its pitch off by e_i turns of its link, the
// vertical 1/rev is k·|Σ e_i·u_i| (u_i the unit vector to blade i; k in g per turn; the airframe's response adds an
// unknown turn of phase, which leaves the size alone). Moving every link the same way changes collective, not the
// 1/rev.
//
// The analyzer measures only the size, so: one run as it is (V0), then one run per blade with only that blade's link
// moved t turns from where it was (V_i). Then, for any number of blades,
//   Σ (V_i² − V0²) = n·k²·t²            (the cross terms add up to zero, since Σ u_i = 0)
//   F0·u_i = (V_i² − V0² − k²t²) / 2kt  (how much of the error lies along blade i)
// which gives k, the error F0 and the link change for each blade that cancels it. The changes add up to zero, so
// headspeed and collective stay as they were. Each run's reading is scaled to the profile's headspeed (the push
// grows with rpm²), so a battery sagging between runs doesn't bias the answer.

(function (root) {
  'use strict';

  const STEP = 1 / 8; // turns: changes are rounded to this

  // n blades, trial t turns, v0 the reading as it is, vs[i] with blade i's link moved t. Readings in g.
  // Returns null when the trials changed too little to tell (use a bigger trial), else
  // { k (g per turn), v0, fit (|F0| from the trial runs: near v0 when the runs agree), turns, rounded, after }.
  function solve(n, t, v0, vs) {
    if (!(n >= 2) || vs.length !== n || !(Math.abs(t) > 0)) return null;
    const sum = vs.reduce((s, v) => s + v * v - v0 * v0, 0);
    if (!(sum > 0)) return null;
    const k = Math.sqrt(sum / n) / Math.abs(t);
    const kt = k * t;
    const d = vs.map(v => (v * v - v0 * v0 - kt * kt) / (2 * kt));
    const u = Array.from({ length: n }, (_, i) => [Math.cos(2 * Math.PI * i / n), Math.sin(2 * Math.PI * i / n)]);
    // Least squares for F0 from its components along each blade: Σ u_i u_iᵀ is (n/2)·I for three blades or more,
    // and for two (opposite) blades only the line between them is seen.
    const p = n === 2 ? 1 / 2 : 2 / n;
    const f0 = [0, 0];
    d.forEach((x, i) => { f0[0] += p * x * u[i][0]; f0[1] += p * x * u[i][1]; });
    const along = i => f0[0] * u[i][0] + f0[1] * u[i][1];
    const turns = u.map((_, i) => -p * along(i) / k);
    const rounded = turns.map(c => Math.round(c / STEP) * STEP);
    const left = [f0[0], f0[1]];
    rounded.forEach((c, i) => { left[0] += k * c * u[i][0]; left[1] += k * c * u[i][1]; });
    return { k, v0, fit: Math.hypot(f0[0], f0[1]), turns, rounded, after: Math.hypot(left[0], left[1]) };
  }

  // A reading scaled to the profile's headspeed: the push from a blade grows with rpm².
  function atHeadspeed(g, rpm, nominal) {
    return rpm > 0 && nominal > 0 ? g * (nominal / rpm) ** 2 : g;
  }

  // Turns as a mixed fraction in eighths, with the sign: "+1 3/8", "−1/4", "0".
  function turnsText(c) {
    const e = Math.round(Math.abs(c) / STEP);
    if (!e) return '0';
    const w = Math.floor(e / 8), r = e % 8;
    const g = (a, b) => (b ? g(b, a % b) : a), q = g(r, 8);
    return (c < 0 ? '−' : '+') + (w ? String(w) : '') + (w && r ? ' ' : '') + (r ? `${r / q}/${8 / q}` : '');
  }

  // Blade names as the page labels them: A, B, C, ...
  const bladeName = i => String.fromCharCode(65 + i);

  const api = { solve, atHeadspeed, turnsText, bladeName, STEP };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.Track = api;
})(globalThis);
