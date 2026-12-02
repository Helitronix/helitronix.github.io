// The analyzer's USB packet format, for the bench page. Mirrors firmware/core/link.h, profile.h and flightlog.h:
// keep them in agreement (node test-protocol.mjs checks this against bytes the C code produced).
//
// A packet is a type byte, a payload and a CRC-16/CCITT over both (little-endian), COBS-encoded, ended by a 0 byte.

(function (root) {
  'use strict';

  const T = {
    STATUS: 0x01, FRAME: 0x02, PROFILE: 0x03, CHECK: 0x04, EVENT: 0x05, SUMMARY: 0x06, ACK: 0x07, RECORDS: 0x08,
    SPECTRUM8: 0x09, BALANCE: 0x0a,
    GET_STATUS: 0x81, LIST_PROFILES: 0x82, PUT_PROFILE: 0x83, CHECK_PROFILE: 0x84, DELETE_PROFILE: 0x85,
    SELECT_PROFILE: 0x86, STREAM: 0x87, LIST_FLIGHTS: 0x88, SET_BASELINE: 0x89, GET_RECORDS: 0x8a,
    CLEAR_BASELINE: 0x8b, REBOOT_DFU: 0x8c, CLEAR_FLIGHTS: 0x8d,
  };
  const RESULT = ['OK', 'bad packet', 'bad profile', 'not found', 'storage full or failed', 'too little time on speed',
    'busy: a rotor is turning or a flight is still open'];
  const STREAM = { FRAMES: 1, SPECTRUM: 2, EVENTS: 4, SPECTRUM8: 8, STATUS: 16, BALANCE: 32 };
  STREAM.RADIO = STREAM.FRAMES | STREAM.EVENTS | STREAM.SPECTRUM8 | STREAM.STATUS; // what the telemetry radio carries
  // spec8.h: the radio's spectrum, one byte a point in 0.5 dB steps above -100 dB re 1 g (code 0: at or below that).
  const SPEC8_DB_MIN = -100, SPEC8_DB_STEP = 0.5;

  const BANDS = ['main 1/rev', 'main blade-passing', 'tail 1/rev', 'tail blade-passing', 'motor 1/rev', 'pinion mesh'];
  const BAND_CHANNEL = [0, 0, 1, 1, 2, 2];
  const CHANNELS = ['Main rotor', 'Tail rotor', 'Motor'];
  const BAND_STATE = ['ok', 'unused', 'out of range'];
  const LEVELS = ['ok', 'warning', 'alarm'];
  const EVENT_KINDS = ['spike', 'sustained', 'cleared'];
  const PROFILE_ERRORS = ['id', 'name', 'power', 'headspeed', 'blade counts', 'tail ratio', 'motor ratio',
    'pinion teeth', 'alert settings', 'baseline'];

  const FS = 2000, N = 2048, BIN_HZ = FS / N, USE_HZ = 700;
  const BAND_HALF_BINS = 2, BAND_HALF_FRAC = 0.015;
  const NO_HEALTH = 255;
  const PROFILE_SIZE = 200, PROFILE_VERSION = 2, SUMMARY_SIZE = 150, RECORD_SIZE = 32, NAME_LEN = 24;
  // The baseline by headspeed (profile.h BASE_): 8 ranges of 2.5% of the profile headspeed across 90-110%.
  const BASE_BINS = 8, BASE_LO_FRAC = 0.90, BASE_BIN_FRAC = 0.025;
  const ARM_FRAMES = 120; // monitor.h MON_ARM_FRAMES: 30 s on speed in a row before anything is compared
  const BASE_MIN_FRAMES = 20; // a range needs 5 s of armed frames in a flight before its level counts
  const FLOG = { TRACKING: 1, ON_SPEED: 2 };

  function crc16(b) {
    let c = 0xffff;
    for (const x of b) {
      c ^= x << 8;
      for (let i = 0; i < 8; i++) c = c & 0x8000 ? ((c << 1) ^ 0x1021) & 0xffff : (c << 1) & 0xffff;
    }
    return c;
  }

  function crc32(b) {
    let c = 0xffffffff;
    for (const x of b) {
      c ^= x;
      for (let i = 0; i < 8; i++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1;
    }
    return (~c) >>> 0;
  }

  function cobsEncode(data) {
    const out = new Uint8Array(data.length + Math.ceil(data.length / 254) + 2);
    let o = 0, codeAt = o++, code = 1;
    for (let i = 0; i < data.length; i++) {
      if (data[i]) { out[o++] = data[i]; code++; }
      if (!data[i] || code === 0xff) { out[codeAt] = code; codeAt = o++; code = 1; }
    }
    out[codeAt] = code;
    out[o++] = 0;
    return out.slice(0, o);
  }

  function cobsDecode(wire) {
    const out = [];
    for (let i = 0; i < wire.length;) {
      const code = wire[i++];
      if (code === 0) return null;
      for (let j = 1; j < code; j++) {
        if (i >= wire.length) return null;
        out.push(wire[i++]);
      }
      if (code < 0xff && i < wire.length) out.push(0);
    }
    return Uint8Array.from(out);
  }

  // type + payload -> bytes for the wire, 0 included.
  function encodePacket(type, payload = new Uint8Array(0)) {
    const p = new Uint8Array(payload.length + 3);
    p[0] = type;
    p.set(payload, 1);
    const c = crc16(p.subarray(0, payload.length + 1));
    p[payload.length + 1] = c & 0xff;
    p[payload.length + 2] = c >> 8;
    return cobsEncode(p);
  }

  // One frame from the wire (without its 0) -> {type, payload} or null if damaged.
  function decodePacket(wire) {
    const p = cobsDecode(wire);
    if (!p || p.length < 3) return null;
    const n = p.length;
    if ((p[n - 2] | (p[n - 1] << 8)) !== crc16(p.subarray(0, n - 2))) return null;
    return { type: p[0], payload: p.slice(1, n - 2) };
  }

  // Splits a byte stream into packets; keeps the unfinished tail.
  class Deframer {
    constructor() { this.buf = []; }
    push(bytes, onPacket, onBad) {
      for (const b of bytes) {
        if (b !== 0) { if (this.buf.length < 4096) this.buf.push(b); continue; }
        if (this.buf.length) {
          const pkt = decodePacket(Uint8Array.from(this.buf));
          if (pkt) onPacket(pkt); else if (onBad) onBad();
        }
        this.buf = [];
      }
    }
  }

  // Little-endian writer and reader.
  class W {
    constructor(n) { this.b = new Uint8Array(n); this.v = new DataView(this.b.buffer); this.o = 0; }
    u8(x) { this.v.setUint8(this.o, x); this.o += 1; return this; }
    u16(x) { this.v.setUint16(this.o, x, true); this.o += 2; return this; }
    u32(x) { this.v.setUint32(this.o, x >>> 0, true); this.o += 4; return this; }
    f32(x) { this.v.setFloat32(this.o, x, true); this.o += 4; return this; }
    bytes(a) { this.b.set(a, this.o); this.o += a.length; return this; }
    done() { return this.b.slice(0, this.o); }
  }
  class R {
    constructor(b) { this.b = b; this.v = new DataView(b.buffer, b.byteOffset, b.byteLength); this.o = 0; }
    u8() { return this.v.getUint8(this.o++); }
    u16() { const x = this.v.getUint16(this.o, true); this.o += 2; return x; }
    u32() { const x = this.v.getUint32(this.o, true); this.o += 4; return x; }
    f32() { const x = this.v.getFloat32(this.o, true); this.o += 4; return x; }
    bytes(n) { const x = this.b.slice(this.o, this.o + n); this.o += n; return x; }
  }

  function defaultProfile() {
    return {
      id: 1, name: 'New helicopter', power: 0, headspeed_rpm: 1800, main_blades: 2, tail_blades: 2,
      tail_ratio: 4.5, motor_ratio: 10, pinion_teeth: 12, warn_ratio: 1.5, alarm_ratio: 2, zero_ratio: 3,
      sustain_s: 5, baseline: [0, 0, 0, 0, 0, 0], ...emptyBins(),
    };
  }

  function emptyBins() {
    return { base_mg: Array.from({ length: BASE_BINS }, () => [0, 0, 0, 0, 0, 0]), base_n: Array(BASE_BINS).fill(0) };
  }

  function encodeProfile(p) {
    const name = new Uint8Array(NAME_LEN);
    const enc = new TextEncoder().encode(p.name).slice(0, NAME_LEN - 1);
    name.set(enc);
    const w = new W(PROFILE_SIZE).u16(0x5056).u8(PROFILE_VERSION).u8(p.id).bytes(name).u8(p.power).u8(p.main_blades)
      .u8(p.tail_blades).u8(p.pinion_teeth);
    for (const k of ['headspeed_rpm', 'tail_ratio', 'motor_ratio', 'warn_ratio', 'alarm_ratio', 'zero_ratio',
      'sustain_s']) w.f32(p[k]);
    for (let b = 0; b < 6; b++) w.f32(p.baseline[b] || 0);
    const bins = p.base_mg ? p : emptyBins();
    for (let k = 0; k < BASE_BINS; k++) for (let b = 0; b < 6; b++) w.u16(bins.base_mg[k][b]);
    for (let k = 0; k < BASE_BINS; k++) w.u16(bins.base_n[k]);
    w.u32(crc32(w.b.subarray(0, w.o)));
    return w.done();
  }

  function decodeProfile(b) {
    if (b.length !== PROFILE_SIZE) return null;
    const r = new R(b);
    if (r.u16() !== 0x5056 || r.u8() !== PROFILE_VERSION) return null;
    if (new DataView(b.buffer, b.byteOffset).getUint32(PROFILE_SIZE - 4, true) !== crc32(b.subarray(0, PROFILE_SIZE - 4)))
      return null;
    const p = { id: r.u8() };
    const name = r.bytes(NAME_LEN), z = name.indexOf(0);
    p.name = new TextDecoder().decode(name.subarray(0, z < 0 ? NAME_LEN : z));
    p.power = r.u8(); p.main_blades = r.u8(); p.tail_blades = r.u8(); p.pinion_teeth = r.u8();
    for (const k of ['headspeed_rpm', 'tail_ratio', 'motor_ratio', 'warn_ratio', 'alarm_ratio', 'zero_ratio',
      'sustain_s']) p[k] = r.f32();
    p.baseline = [];
    for (let i = 0; i < 6; i++) p.baseline.push(r.f32());
    Object.assign(p, emptyBins());
    for (let k = 0; k < BASE_BINS; k++) for (let i = 0; i < 6; i++) p.base_mg[k][i] = r.u16();
    for (let k = 0; k < BASE_BINS; k++) p.base_n[k] = r.u16();
    return p;
  }

  // The headspeed range rpm falls in, or -1 outside 90-110% (profile.c profile_base_bin, in float like the C).
  function profileBaseBin(p, rpm) {
    if (!(p.headspeed_rpm > 0)) return -1;
    const f = Math.fround;
    const x = f(f(f(f(rpm) / f(p.headspeed_rpm)) - f(BASE_LO_FRAC)) / f(BASE_BIN_FRAC));
    return x < 0 || x >= BASE_BINS ? -1 : Math.floor(x);
  }

  // The baseline in g for band b at rpm (profile.c profile_baseline_at): its own range, else the nearest range with
  // a level, else the single baseline.
  function profileBaselineAt(p, b, rpm) {
    let k = profileBaseBin(p, rpm);
    if (k < 0) k = rpm < p.headspeed_rpm ? 0 : BASE_BINS - 1;
    const mg = p.base_mg || emptyBins().base_mg;
    for (let d = 0; d < BASE_BINS; d++) {
      if (k - d >= 0 && mg[k - d][b]) return Math.fround(mg[k - d][b] / 1000);
      if (k + d < BASE_BINS && mg[k + d][b]) return Math.fround(mg[k + d][b] / 1000);
    }
    return p.baseline[b];
  }

  function median(a) {
    if (!a.length) return 0;
    const s = Float64Array.from(a).sort(), m = s.length >> 1;
    return s.length & 1 ? s[m] : (s[m - 1] + s[m]) / 2;
  }

  // The frames of one flight's records (decodeRecords' x, or CSV rows mapped to {rpm, mag[g], status}) that a
  // baseline is built from: on speed, and on speed for ARM_FRAMES in a row first, as the monitor compares them.
  function armedRecords(records) {
    const out = [];
    let run = 0;
    for (const x of records) {
      run = x.status & FLOG.ON_SPEED ? run + 1 : 0;
      if (run >= ARM_FRAMES) out.push(x); // the monitor compares from the ARM_FRAMES-th frame
    }
    return out;
  }

  // A profile with the baseline built from one or more flights (each an array of records) and, if merge is true,
  // weighed into the levels it already has. Only armed frames count (see armedRecords). Per headspeed range and band:
  //   - the 1/rev and mesh bands: the median level, so a lasting rise of 1.5x is caught;
  //   - the blade-passing bands: the level their 12 s median (as the monitor smooths them) stays under 90% of the
  //     time. They swing with wind and manoeuvres for longer than 12 s (2066 against its own median baseline alarmed
  //     at 2.4x for 19 s), so their normal is a range, and its top is the baseline.
  // In mg; ranges with fewer than BASE_MIN_FRAMES in a flight are left out of that flight. With merge, a range's level
  // becomes the frame-weighted mean of the old level and each flight's. The single baseline (used where no range has
  // a level) is the same figure over every armed frame. Returns {profile, frames, ranges} or null when no flight had
  // armed frames.
  const BP = [false, true, false, true, false, false];
  const BP_SMOOTH_FRAMES = 48, BP_QUANTILE = 0.9;

  function quantile(a, q) {
    if (!a.length) return 0;
    const s = Float64Array.from(a).sort();
    return s[Math.min(s.length - 1, Math.floor(q * s.length))];
  }

  function buildBaseline(p, flights, merge) {
    const q = JSON.parse(JSON.stringify(p));
    if (!merge || !q.base_mg) Object.assign(q, emptyBins());
    const sum = q.base_mg.map((row, k) => row.map(v => v * q.base_n[k]));
    const n = q.base_mg.map((row, k) => row.map(v => (v ? q.base_n[k] : 0)));
    const all = [[], [], [], [], [], []];
    const level = (b, v) => (BP[b] ? quantile(v, BP_QUANTILE) : median(v));
    let frames = 0;
    for (const recs of flights) {
      const byBin = Array.from({ length: BASE_BINS }, () => [[], [], [], [], [], []]);
      let run = 0, ring = [[], [], [], [], [], []];
      for (const x of recs) {
        run = x.status & FLOG.ON_SPEED ? run + 1 : 0;
        if (run < ARM_FRAMES) { ring = [[], [], [], [], [], []]; continue; }
        frames++;
        const k = profileBaseBin(q, x.rpm);
        for (let b = 0; b < 6; b++) {
          if (!(x.mag[b] >= 0)) { ring[b] = []; continue; } // -1: not measured
          let v = x.mag[b];
          if (BP[b]) { // the monitor's 12 s median
            ring[b].push(v);
            if (ring[b].length > BP_SMOOTH_FRAMES) ring[b].shift();
            v = median(ring[b]);
          }
          all[b].push(v);
          if (k >= 0) byBin[k][b].push(v);
        }
      }
      for (let k = 0; k < BASE_BINS; k++)
        for (let b = 0; b < 6; b++) {
          const v = byBin[k][b];
          if (v.length < BASE_MIN_FRAMES) continue;
          sum[k][b] += level(b, v) * 1000 * v.length;
          n[k][b] += v.length;
        }
    }
    if (!frames) return null;
    let ranges = 0;
    for (let k = 0; k < BASE_BINS; k++) {
      for (let b = 0; b < 6; b++)
        q.base_mg[k][b] = n[k][b] ? Math.min(65535, Math.max(1, Math.round(sum[k][b] / n[k][b]))) : 0;
      q.base_n[k] = Math.min(65535, Math.max(...n[k]));
      ranges += q.base_n[k] > 0;
    }
    // The single baseline blends like the ranges, weighted by frames (an old one with no count, from a flight
    // summary, counts as much as the new flights).
    const oldN = merge && p.base_n ? p.base_n.reduce((a, x) => a + x, 0) : 0;
    for (let b = 0; b < 6; b++) if (all[b].length) {
      const m = level(b, all[b]), w = oldN || all[b].length;
      q.baseline[b] = Math.fround(merge && p.baseline[b] > 0 ?
        (p.baseline[b] * w + m * all[b].length) / (w + all[b].length) : m);
    }
    return { profile: q, frames, ranges };
  }

  function decodeCheck(b) {
    const r = new R(b);
    const c = { id: r.u8(), errors: r.u16(), state: [...r.bytes(6)], shared: [...r.bytes(6)], hz: [] };
    for (let i = 0; i < 6; i++) c.hz.push(r.f32());
    c.errorNames = PROFILE_ERRORS.filter((_, i) => c.errors & (1 << i));
    return c;
  }

  function decodeStatus(b) {
    const r = new R(b);
    const s = { version: r.u16(), active_id: r.u8(), profiles: r.u8(), flights: r.u32(), uptime_s: r.u32(),
      hw: r.u8() };
    if (b.length >= 30) // EX Bus wire counters (firmware from 2026-10-22 on)
      s.exbus = { bytes: r.u32(), good: r.u32(), bad: r.u32(), answers: r.u32(), baud: [125000, 250000, 9700][r.u8()] };
    if (b.length >= 46) // and by kind: channels, telemetry and JETIBOX requests, other (0x40, Device Explorer)
      Object.assign(s.exbus, { chan: r.u32(), tele: r.u32(), jbox: r.u32(), other: r.u32() });
    if (b.length >= 47) s.reset = r.u8(); // why the board last started (link.h LINK_RESET_)
    if (b.length >= 52) s.rev = { marks: r.u32(), high: !!r.u8() }; // once-per-rev input A02 (2026-11-24 on)
    if (b.length >= 70) // EX input: a second Jeti EX sensor on a servo port (2026-11-29 on); state 0 not built in
      s.exin = { words: r.u32(), packets: r.u32(), bad: r.u32(), sent: r.u32(), values: r.u8(), state: r.u8() };
    if (b.length >= 77) // its label packets kept, its name decoded, its packets sent on, its 0x?F byte (2026-11-30 on)
      Object.assign(s.exin, { labels: r.u8(), named: !!r.u8(), relayed: r.u32(), head: r.u8() });
    if (b.length >= 89) // the log: next flight number, the newest clear's number (0 none), flights hidden below it
      s.log = { next: r.u32(), cleared: r.u32(), hidden: r.u32() };
    return s;
  }

  function decodeFrame(b) {
    const r = new R(b);
    const f = { seq: r.u32(), rpm: r.f32(), status: r.u8(), health: r.u8(), mag: [], ratio: [], band_hz: [] };
    for (let i = 0; i < 6; i++) f.mag.push(r.f32());
    for (let i = 0; i < 6; i++) f.ratio.push(r.f32());
    for (let i = 0; i < 6; i++) f.band_hz.push(r.f32());
    const n = r.u16();
    f.amp = new Float32Array(n);
    for (let k = 0; k < n; k++) f.amp[k] = r.f32();
    // The main 1/rev split along the shaft (track) and across it (balance), from firmware of 2026-11-24 on.
    f.main_along = f.main_across = -1;
    if (b.length - r.o >= 8) { f.main_along = r.f32(); f.main_across = r.f32(); }
    f.tracking = !!(f.status & FLOG.TRACKING);
    f.on_speed = !!(f.status & FLOG.ON_SPEED);
    f.alert = [0, 1, 2].map(c => (f.status >> (2 + 2 * c)) & 3);
    return f;
  }

  function encodeFrame(f) {
    const n = f.amp ? f.amp.length : 0;
    const w = new W(92 + 4 * n).u32(f.seq).f32(f.rpm).u8(f.status).u8(f.health);
    for (const k of ['mag', 'ratio', 'band_hz']) for (let i = 0; i < 6; i++) w.f32(f[k][i]);
    w.u16(n);
    for (let k = 0; k < n; k++) w.f32(f.amp[k]);
    w.f32(f.main_along ?? -1).f32(f.main_across ?? -1);
    return w.done();
  }

  // BALANCE: the balancer jig's 1/rev against its once-per-rev mark, per axis as [re, im] in g (balance.h).
  function decodeBalance(b) {
    const r = new R(b);
    const o = { rpm: r.f32(), revs: r.u16(), dropped: r.u16(), spread: r.f32() };
    const re = [r.f32(), r.f32(), r.f32()], im = [r.f32(), r.f32(), r.f32()];
    o.v = re.map((x, i) => [x, im[i]]);
    return o;
  }
  function encodeBalance(o) {
    const w = new W(36).f32(o.rpm).u16(o.revs).u16(o.dropped).f32(o.spread);
    o.v.forEach(v => w.f32(v[0]));
    o.v.forEach(v => w.f32(v[1]));
    return w.done();
  }

  // SPECTRUM8: the seq of the FRAME it goes with, then points of `group` bins each, as amplitudes in g.
  function decodeSpectrum8(b) {
    const r = new R(b);
    const s = { seq: r.u32(), group: r.u8() };
    const n = r.u16();
    s.hz = s.group * BIN_HZ;
    s.amp = new Float32Array(n);
    for (let k = 0; k < n; k++) {
      const c = r.u8();
      s.amp[k] = c ? Math.pow(10, (SPEC8_DB_MIN + c * SPEC8_DB_STEP) / 20) : 0;
    }
    return s;
  }

  // The same packing as spec8.c, for the demo: each point the larger of `group` bins, as a 0.5 dB code.
  function encodeSpectrum8(seq, amp, group = 2) {
    const n = Math.ceil(amp.length / group), w = new W(7 + n).u32(seq).u8(group).u16(n);
    for (let i = 0; i < n; i++) {
      let m = 0;
      for (let k = i * group; k < (i + 1) * group && k < amp.length; k++) m = Math.max(m, amp[k]);
      const c = m > 0 ? (20 * Math.log10(m) - SPEC8_DB_MIN) / SPEC8_DB_STEP : 0;
      w.u8(c < 0.5 ? 0 : c > 254.5 ? 255 : Math.floor(c + 0.5));
    }
    return w.done();
  }

  function decodeEvent(b) {
    const r = new R(b);
    return { kind: r.u8(), band: r.u8(), level: r.u8(), shared: r.u8(), peak_ratio: r.f32(), seconds: r.f32() };
  }

  function encodeSummary(s) {
    const w = new W(SUMMARY_SIZE).u16(0x5346).u8(1).u8(s.profile_id).u32(s.flight_no).f32(s.duration_s)
      .f32(s.on_speed_s).f32(s.avg_rpm).u8(s.min_health).u8(s.flags || 0).u16(s.spikes).u16(s.sustained);
    for (const x of s.band) w.f32(x.avg).f32(x.peak).f32(x.sd).f32(x.warn_s).f32(x.alarm_s);
    w.u32(crc32(w.b.subarray(0, w.o)));
    return w.done();
  }

  function decodeSummary(b) {
    if (b.length !== SUMMARY_SIZE) return null;
    if (new DataView(b.buffer, b.byteOffset).getUint32(SUMMARY_SIZE - 4, true) !== crc32(b.subarray(0, SUMMARY_SIZE - 4)))
      return null;
    const r = new R(b);
    if (r.u16() !== 0x5346 || r.u8() !== 1) return null;
    const s = { profile_id: r.u8(), flight_no: r.u32(), duration_s: r.f32(), on_speed_s: r.f32(), avg_rpm: r.f32(),
      min_health: r.u8(), flags: r.u8() };
    s.recovered = (s.flags & 1) !== 0; // rebuilt from the records after a power cut: spike counts missing
    s.spikes = r.u16(); s.sustained = r.u16(); s.band = [];
    for (let i = 0; i < 6; i++) s.band.push({ avg: r.f32(), peak: r.f32(), sd: r.f32(), warn_s: r.f32(), alarm_s: r.f32() });
    return s;
  }

  function decodeRecords(b) {
    const r = new R(b);
    const out = { flight: r.u32(), first: r.u32(), records: [] };
    const n = r.u8();
    for (let i = 0; i < n; i++) {
      const x = { t_ms: r.u32(), rpm: r.u16(), mag: [] };
      for (let j = 0; j < 6; j++) x.mag.push(r.f32());
      x.health = r.u8(); x.status = r.u8();
      out.records.push(x);
    }
    return out;
  }

  // Band multiples and widths, as profile.c computes them.
  function bandMultiple(p, b) {
    return [1, p.main_blades, p.tail_ratio, p.tail_ratio * p.tail_blades, p.motor_ratio,
      p.motor_ratio * p.pinion_teeth][b];
  }
  function bandHalfWidth(f) { return BAND_HALF_BINS * BIN_HZ + BAND_HALF_FRAC * f; }

  const api = {
    T, RESULT, STREAM, BANDS, BAND_CHANNEL, CHANNELS, BAND_STATE, LEVELS, EVENT_KINDS, PROFILE_ERRORS,
    FS, N, BIN_HZ, USE_HZ, NO_HEALTH, PROFILE_SIZE, SUMMARY_SIZE, RECORD_SIZE, FLOG, BASE_BINS, ARM_FRAMES,
    crc16, crc32, cobsEncode, cobsDecode, encodePacket, decodePacket, Deframer, W, R,
    defaultProfile, encodeProfile, decodeProfile, decodeCheck, decodeStatus, decodeFrame, encodeFrame, decodeSpectrum8, encodeSpectrum8, decodeBalance, encodeBalance, decodeEvent,
    encodeSummary, decodeSummary, decodeRecords, bandMultiple, bandHalfWidth,
    profileBaseBin, profileBaselineAt, armedRecords, buildBaseline,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.Proto = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
