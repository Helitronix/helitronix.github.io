// A pretend analyzer for the bench page's Demo button: answers the same packets the firmware does (through the same
// framing code) and streams frames from a simulated flight, so the page can be tried without a board. The
// numbers are illustrative, not the firmware's algorithms.

(function (root) {
  'use strict';
  const P = root.Proto;

  // Hann window's response to a tone d bins away (amplitude, relative to the tone's own bin).
  function hann(d) {
    d = Math.abs(d);
    if (d < 1e-6) return 1;
    if (Math.abs(d - 1) < 1e-6) return 0.5;
    return Math.abs(Math.sin(Math.PI * d) / (Math.PI * d) / (1 - d * d));
  }

  class DemoDevice {
    // radio: stream what the telemetry radio carries from the start, unasked, as the board does on port C.
    constructor(onBytes, radio) {
      this.onBytes = onBytes;
      this.deframer = new P.Deframer();
      this.stream = radio ? P.STREAM.RADIO : 0;
      this.frames = 0;
      this.seq = 0;
      this.t0 = performance.now();
      const electric = Object.assign(P.defaultProfile(), {
        id: 1, name: 'Demo electric', baseline: [0.05, 0.1, 0.03, 0.02, 0.04, 0],
      });
      const turbine = Object.assign(P.defaultProfile(), {
        id: 2, name: 'Demo turbine', power: 1, headspeed_rpm: 1650, main_blades: 3, tail_blades: 3,
        tail_ratio: 4.8, motor_ratio: 89000 / 1650, pinion_teeth: 0,
      });
      this.profiles = [electric, turbine];
      this.active = 1;
      // Twelve flights, the tail 1/rev creeping up as a bearing wears, for the Flights tab's trends.
      this.flights = Array.from({ length: 12 }, (_, i) => this.makeSummary(i + 1, 1, 312 + 9 * (i % 4), 280 + 7 * (i % 3)));
      this.flights.push(this.makeSummary(13, 1, 95, 12));
      this.ep = new Array(6).fill(0);
      this.onSpeedFrames = 0;
      // The pretend main rotor head: each blade's pitch off by some turns of its link as built (the Rotor tab's
      // tracking finds these), the links as moved since, and a mass imbalance in the rotor plane.
      this.trackErr = [0.45, -0.2, -0.3, 0.15, -0.1, 0.05];
      this.links = new Array(6).fill(0);
      this.jig = null; // the balancer jig: off until the Rotor tab starts a balance reading, then the weights added
      this.timer = setInterval(() => this.tick(), 250);
    }

    close() { clearInterval(this.timer); }

    // The Rotor tab's demo: the pretend head's links as the page has asked for them (turns from as built).
    setLinks(c) { this.links = Array.from({ length: 6 }, (_, i) => c[i] || 0); }

    // The Rotor tab's balancing demo: a pretend jig turning, with these weights ([{ g, r, deg }]) on the head.
    setJig(weights) { this.jig = weights || []; }

    // About once a second: the jig's 1/rev against its mark, as balance.c sends it. The head is 0.6 g at 250 mm
    // out, at 130° from blade A; the stand answers 0.27 mg per g·mm, 50° late. A heavy spot further round reads as
    // a smaller angle (balance.h).
    jigReading() {
      const D = Math.PI / 180, n = () => (Math.random() - 0.5) * 0.0015;
      let x = 0.6 * 250 * Math.cos(130 * D), y = 0.6 * 250 * Math.sin(130 * D);
      for (const w of this.jig) { x += w.g * w.r * Math.cos(w.deg * D); y += w.g * w.r * Math.sin(w.deg * D); }
      const g = 2.7e-4, lag = -50 * D, ux = x, uy = -y; // the conjugate, turned by the stand's lag
      const re = g * (ux * Math.cos(lag) - uy * Math.sin(lag)) + n(), im = g * (ux * Math.sin(lag) + uy * Math.cos(lag)) + n();
      return { rpm: 450 + (Math.random() - 0.5) * 4, revs: 7 + (Math.random() < 0.5 ? 1 : 0), dropped: 0, spread: 0.004,
        v: [[re, im], [0.35 * im, -0.35 * re], [n() / 10, n() / 10]] };
    }

    // The head's 1/rev at the profile's headspeed: vertical from the blades' track, in-plane from imbalance (g).
    headSplit(p) {
      const n = p.main_blades;
      let x = 0, y = 0;
      for (let i = 0; i < n; i++) {
        const a = 2 * Math.PI * i / n + 0.8, e = this.trackErr[i] + this.links[i];
        x += 0.06 * e * Math.cos(a); y += 0.06 * e * Math.sin(a);
      }
      return { along: Math.hypot(x, y), across: 0.03 };
    }

    makeSummary(no, pid, dur, onspeed) {
      const base = [0.05, 0.1, 0.03, 0.02, 0.04, 0];
      return {
        profile_id: pid, flight_no: no, duration_s: dur, on_speed_s: onspeed, avg_rpm: 1798, min_health: Math.max(40, 99 - no * 4),
        spikes: no === 1 ? 2 : 0, sustained: no === 1 ? 1 : 0,
        band: base.map((a, b) => {
          const k = (b === 2 ? 1 + 0.07 * (no - 1) : 1) * (1 + 0.04 * Math.sin(no * 1.7 + b));
          return { avg: a * 1.03 * k, peak: a * 1.6 * k, sd: a * 0.08, warn_s: b === 2 && no >= 9 ? 4 * (no - 8) : 0, alarm_s: 0 };
        }),
      };
    }

    status() {
      return new P.W(16).u16(1).u8(this.active).u8(this.profiles.length).u32(this.flights.length)
        .u32((performance.now() - this.t0) / 1000).u8(15).done();
    }

    send(type, payload) {
      setTimeout(() => this.onBytes(P.encodePacket(type, payload)), 5);
    }
    ack(cmd, r = 0) { this.send(P.T.ACK, Uint8Array.of(cmd, r)); }

    write(bytes) {
      this.deframer.push(bytes, pkt => this.handle(pkt.type, pkt.payload), () => this.ack(0, 1));
    }

    check(p) {
      const errors = (p.main_blades < 2 || p.main_blades > 6 || p.tail_blades < 2 || p.tail_blades > 6 ? 16 : 0) |
        (!(p.headspeed_rpm >= 300 && p.headspeed_rpm <= 5000) ? 8 : 0) | (!p.name ? 2 : 0) | (!p.id ? 1 : 0) |
        (!(p.tail_ratio >= 1 && p.tail_ratio <= 12) ? 32 : 0) | (!(p.motor_ratio >= 0.5 && p.motor_ratio <= 100) ? 64 : 0) |
        (!(p.warn_ratio >= 1.05 && p.alarm_ratio >= p.warn_ratio && p.zero_ratio > p.alarm_ratio) ? 256 : 0);
      const f1 = p.headspeed_rpm / 60, hz = [], state = [], shared = new Array(6).fill(0);
      for (let b = 0; b < 6; b++) {
        const f = P.bandMultiple(p, b) * f1, w = P.bandHalfWidth(f);
        hz.push(f);
        state.push(f === 0 ? 1 : f - w < 3 || f + w > P.USE_HZ ? 2 : 0);
      }
      for (let a = 0; a < 6; a++) for (let b = a + 1; b < 6; b++)
        if (!state[a] && !state[b] && Math.abs(hz[a] - hz[b]) < P.bandHalfWidth(hz[a]) + P.bandHalfWidth(hz[b])) {
          shared[a] |= 1 << b; shared[b] |= 1 << a;
        }
      const w = new P.W(64).u8(p.id).u16(errors).bytes(state).bytes(shared);
      hz.forEach(x => w.f32(x));
      return { errors, bytes: w.done() };
    }

    handle(cmd, d) {
      const T = P.T;
      const prof = id => this.profiles.find(p => p.id === id);
      switch (cmd) {
        case T.GET_STATUS:
          this.send(T.STATUS, this.status());
          return this.ack(cmd);
        case T.LIST_PROFILES:
          this.profiles.forEach(p => this.send(T.PROFILE, P.encodeProfile(p)));
          return this.ack(cmd);
        case T.PUT_PROFILE:
        case T.CHECK_PROFILE: {
          const p = P.decodeProfile(d);
          if (!p) return this.ack(cmd, 2);
          const c = this.check(p);
          this.send(T.CHECK, c.bytes);
          if (cmd === T.CHECK_PROFILE) return this.ack(cmd);
          if (c.errors) return this.ack(cmd, 2);
          const i = this.profiles.findIndex(x => x.id === p.id);
          if (i >= 0) this.profiles[i] = p; else this.profiles.push(p);
          return this.ack(cmd);
        }
        case T.DELETE_PROFILE: {
          const i = this.profiles.findIndex(x => x.id === d[0]);
          if (i < 0) return this.ack(cmd, 3);
          this.profiles.splice(i, 1);
          if (this.active === d[0]) this.active = 0;
          return this.ack(cmd);
        }
        case T.SELECT_PROFILE:
          if (!prof(d[0])) return this.ack(cmd, 3);
          this.active = d[0];
          this.onSpeedFrames = 0;
          return this.ack(cmd);
        case T.CLEAR_BASELINE: {
          const p = prof(d[0]);
          if (!p) return this.ack(cmd, 3);
          p.baseline = [0, 0, 0, 0, 0, 0];
          p.base_mg = p.base_mg.map(r => r.map(() => 0));
          p.base_n = p.base_n.map(() => 0);
          return this.ack(cmd);
        }
        case T.STREAM:
          this.stream = d[0];
          return this.ack(cmd);
        case T.LIST_FLIGHTS:
          this.flights.forEach(s => this.send(T.SUMMARY, P.encodeSummary(s)));
          return this.ack(cmd);
        case T.SET_BASELINE: {
          const no = new DataView(d.buffer, d.byteOffset).getUint32(0, true);
          const s = this.flights.find(f => f.flight_no === no), p = s && prof(s.profile_id);
          if (!p) return this.ack(cmd, 3);
          if (s.on_speed_s < 30) return this.ack(cmd, 5);
          p.baseline = s.band.map(x => x.avg);
          this.send(T.CHECK, this.check(p).bytes);
          return this.ack(cmd);
        }
        case T.GET_RECORDS: {
          const v = new DataView(d.buffer, d.byteOffset);
          const no = v.getUint32(0, true), first = v.getUint32(4, true), count = d[8];
          const s = this.flights.find(f => f.flight_no === no);
          const total = s ? Math.round(s.duration_s * 4) : 0;
          const n = Math.max(0, Math.min(count, total - first));
          const w = new P.W(9 + 32 * n).u32(no).u32(first).u8(n);
          for (let i = 0; i < n; i++) {
            const t = (first + i) / 4, rpm = Math.round(Math.min(1800 - 60 * Math.max(0, t - 8) / s.duration_s, t * 225));
            const k = rpm / 1800;
            w.u32(t * 1000).u16(rpm);
            [0.05, 0.1, 0.03, 0.02, 0.04, -1].forEach((a, b) =>
              w.f32(a < 0 ? -1 : a * k * k * (1 + 0.8 * Math.exp(-(((rpm - 1100 - 150 * b) / 60) ** 2)))));
            w.u8(rpm >= 1620 ? 95 : 255).u8(rpm > 540 ? (rpm >= 1620 ? 3 : 1) : 0);
          }
          this.send(T.RECORDS, w.done());
          return this.ack(cmd);
        }
        case T.REBOOT_DFU:
          return this.ack(cmd);
        case T.CLEAR_FLIGHTS:
          this.flights = [];
          return this.ack(cmd);
        default:
          return this.ack(cmd, 1);
      }
    }

    // One analyzer frame of a simulated 90 s flight: idle, spool-up, hover with a tail fault, spool-down.
    tick() {
      const p = this.profiles.find(x => x.id === this.active);
      if (!p) return;
      const nframe = this.frames++;
      if (this.stream & P.STREAM.STATUS && nframe % 4 === 0) this.send(P.T.STATUS, this.status());
      if (this.jig && this.stream & P.STREAM.BALANCE && nframe % 4 === 2) this.send(P.T.BALANCE, P.encodeBalance(this.jigReading()));
      if (!(this.stream & P.STREAM.FRAMES)) return;
      const t = ((performance.now() - this.t0) / 1000) % 90, gov = p.headspeed_rpm;
      // No governor, like the Schweizer 300: headspeed sags 7% as the battery drains.
      const sag = t < 11 ? 1 : 1 - 0.07 * Math.min(1, (t - 11) / 69);
      const rpm = t < 3 ? 0 : t < 11 ? gov * (t - 3) / 8 : t < 80 ? gov * sag * (1 + 0.004 * Math.sin(t)) :
        t < 84 ? gov * sag * (84 - t) / 4 : 0;
      const f1 = rpm / 60;
      const head = this.headSplit(p);
      const amps = [Math.hypot(head.along, head.across), 0.1, 0.03, 0.02, 0.04, 0.05];
      if (t > 40 && t < 52) amps[2] *= 2.2;
      if (t > 25 && t < 26.5) amps[0] *= 1.8;
      const k = Math.min(1, rpm / gov);
      const nb = 717; // SPEC_USE_BINS: 0-700 Hz
      const amp = new Float32Array(nb);
      for (let i = 0; i < nb; i++) {
        const u = Math.random() || 1e-9;
        amp[i] = 0.0015 * Math.sqrt(-2 * Math.log(u)) * 0.85;
      }
      const lines = amps.map((a, b) => ({ f: P.bandMultiple(p, b) * f1, a: a * k * k }));
      if (p.power === 1) lines.push({ f: 517, a: 0 }); // the folded turbine line the filter removes
      // Harmonics, as a real airframe shows (main rotor multiples, tail and motor 2x and 3x): they fall outside the
      // bands, so the analyzer doesn't measure them, and the Waterfall's Bands only hides them.
      // Any that would land in a band are left out, so the demo's band levels stay as set above.
      const mults = [0, 1, 2, 3, 4, 5].map(b => P.bandMultiple(p, b)).filter(m => m > 0);
      const clear = m => mults.every(b => Math.abs(m - b) > 0.08 * b + 0.3);
      const harm = [];
      for (let m = 2; m <= 12; m++) harm.push([m, 0.012 / Math.sqrt(m)]);
      for (const [b, a] of [[2, 0.008], [4, 0.012]])
        for (const m of [2, 3]) harm.push([m * P.bandMultiple(p, b), a / m]);
      for (const [m, a] of harm) if (clear(m)) lines.push({ f: m * f1, a: a * k * k });
      // Something not tied to the rotor (a fan, say): fixed in Hz, so it slants on a headspeed-multiples axis.
      if (rpm > 0) lines.push({ f: 157, a: 0.008 });
      for (const l of lines) {
        if (!(l.f > 0) || l.f > P.USE_HZ) continue;
        const c = l.f / P.BIN_HZ;
        for (let i = Math.max(0, Math.floor(c) - 6); i <= Math.min(nb - 1, Math.ceil(c) + 6); i++)
          amp[i] = Math.hypot(amp[i], l.a * hann(i - c));
      }
      const tracking = rpm >= 0.3 * gov;
      this.onSpeedFrames = tracking && Math.abs(rpm - gov) <= 0.1 * gov ? this.onSpeedFrames + 1 : 0;
      const onSpeed = this.onSpeedFrames >= 12;
      const mag = [], ratio = [], hz = [];
      for (let b = 0; b < 6; b++) {
        const f = P.bandMultiple(p, b) * f1, w = P.bandHalfWidth(f);
        hz.push(tracking ? f : P.bandMultiple(p, b) * gov / 60); // as the firmware: the profile's while not tracking
        if (!tracking || f === 0 || f + w > P.USE_HZ || f - w < 3) { mag.push(-1); ratio.push(0); continue; }
        let e = 0;
        for (let i = Math.ceil((f - w) / P.BIN_HZ); i <= Math.floor((f + w) / P.BIN_HZ); i++) e += amp[i] ** 2;
        mag.push(Math.sqrt(e / 1.5));
        { const base = P.profileBaselineAt(p, b, rpm); ratio.push(onSpeed && base > 0 ? mag[b] / base : 0); }
      }
      const alert = [0, 0, 0];
      let worst = 0;
      for (let b = 0; b < 6; b++) {
        const r = ratio[b];
        worst = Math.max(worst, r);
        if (r >= p.warn_ratio) this.ep[b]++;
        else {
          if (this.ep[b] > 0 && this.ep[b] < 20 && this.stream & P.STREAM.EVENTS)
            this.send(P.T.EVENT, new P.W(12).u8(0).u8(b).u8(1).u8(0).f32(1.8).f32(this.ep[b] / 4).done());
          else if (this.ep[b] >= 20 && this.stream & P.STREAM.EVENTS)
            this.send(P.T.EVENT, new P.W(12).u8(2).u8(b).u8(1).u8(0).f32(2.2).f32(this.ep[b] / 4).done());
          this.ep[b] = 0;
        }
        if (this.ep[b] === 20 && this.stream & P.STREAM.EVENTS)
          this.send(P.T.EVENT, new P.W(12).u8(1).u8(b).u8(r >= p.alarm_ratio ? 2 : 1).u8(0).f32(r).f32(5).done());
        if (this.ep[b] >= 20) alert[P.BAND_CHANNEL[b]] = Math.max(alert[P.BAND_CHANNEL[b]], r >= p.alarm_ratio ? 2 : 1);
      }
      const health = worst === 0 ? P.NO_HEALTH :
        worst <= 1 ? 100 : Math.max(0, Math.round(100 * (p.zero_ratio - worst) / (p.zero_ratio - 1)));
      const status = (tracking ? 1 : 0) | (onSpeed ? 2 : 0) | (alert[0] << 2) | (alert[1] << 4) | (alert[2] << 6);
      // The split shares the band's level as the firmware's does, so the noise in the level is in both.
      const sc = mag[0] >= 0 ? mag[0] / Math.hypot(head.along, head.across) : -1;
      const f = { seq: this.seq++, rpm: tracking ? rpm : 0, status, health, mag, ratio, band_hz: hz,
        main_along: sc > 0 ? head.along * sc : -1, main_across: sc > 0 ? head.across * sc : -1,
        amp: this.stream & P.STREAM.SPECTRUM ? amp : null };
      this.send(P.T.FRAME, P.encodeFrame(f));
      if (this.stream & P.STREAM.SPECTRUM8 && nframe % 2 === 0) this.send(P.T.SPECTRUM8, P.encodeSpectrum8(f.seq, amp));
    }
  }

  root.DemoDevice = DemoDevice;
})(globalThis);
