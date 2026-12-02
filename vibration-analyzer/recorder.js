// The bench page's flight recorder: writes each flight's waterfall to a folder by itself, so any flight watched over
// USB or the radio can be played back later. The board's own flight log holds band levels, not spectra, so this is
// the only record of the spectrum through a flight.
//
// A flight starts when a rotor is tracked and ends once none has been for POST_S; the file also keeps the PRE_S
// before it. The file is rewritten every CHECK_S during the flight, so a closed window or a crash loses at most that.
// Uses Chrome's File System Access API: the folder is chosen once, and Chrome can keep the permission ("Allow on
// every visit"); if it doesn't, the page asks again with one click.

(function (root) {
  'use strict';

  const PRE_S = 10, POST_S = 15, CHECK_S = 60, MIN_TRACKED_S = 5;
  const DB = 'vibration-recorder', STORE = 'handles', KEY = 'folder';

  // The folder handle lives in IndexedDB: localStorage can't hold it.
  function idb(mode, fn) {
    return new Promise((resolve, reject) => {
      const open = indexedDB.open(DB, 1);
      open.onupgradeneeded = () => open.result.createObjectStore(STORE);
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const tx = open.result.transaction(STORE, mode), req = fn(tx.objectStore(STORE));
        tx.oncomplete = () => resolve(req.result);
        tx.onerror = () => reject(tx.error);
      };
    });
  }

  const z = n => String(n).padStart(2, '0');
  function fileName(note) {
    const d = new Date();
    const tag = (note || '').replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 24);
    return `flight-${d.getFullYear()}${z(d.getMonth() + 1)}${z(d.getDate())}-${z(d.getHours())}${z(d.getMinutes())}` +
      `${z(d.getSeconds())}${tag ? '-' + tag : ''}.json`;
  }

  class Recorder {
    constructor() {
      this.supported = 'showDirectoryPicker' in root;
      this.dir = null;
      this.perm = null;    // 'granted', 'prompt' or 'denied'
      this.enabled = false;
      this.pre = [];       // the last PRE_S of rows, ready to start a flight with
      this.cur = null;     // the flight being recorded
      this.queue = Promise.resolve();
      this.onChange = null;
    }

    ready() { return !!(this.dir && this.perm === 'granted'); }
    recording() { return !!this.cur; }
    changed() { if (this.onChange) this.onChange(); }

    async restore() {
      if (!this.supported) return;
      try {
        this.dir = await idb('readonly', s => s.get(KEY)) || null;
        if (this.dir) this.perm = await this.dir.queryPermission({ mode: 'readwrite' });
      } catch (e) { this.dir = null; }
      this.changed();
    }

    async choose() {
      this.dir = await root.showDirectoryPicker({ id: 'vibration-recordings', mode: 'readwrite' });
      this.perm = 'granted';
      try { await idb('readwrite', s => s.put(this.dir, KEY)); } catch (e) {}
      this.changed();
    }

    // Needs a click: Chrome asks only from one.
    async allow() {
      if (this.dir) this.perm = await this.dir.requestPermission({ mode: 'readwrite' });
      this.changed();
    }

    // Each live row, as the waterfall gets it. meta: { thr, note } for the file.
    row(r, meta) {
      this.pre.push(r);
      while (this.pre.length && this.pre[0].t < r.t - PRE_S) this.pre.shift();
      const c = this.cur;
      if (!c) {
        if (this.enabled && this.ready() && r.tracking) {
          this.cur = { rows: this.pre.slice(), first: r.t, last: r.t, written: r.t, name: fileName(meta.note), ...meta };
          this.changed();
        }
        return;
      }
      c.rows.push(r);
      c.thr = meta.thr;
      if (r.tracking) c.last = r.t;
      if (r.t - c.last > POST_S || !this.enabled) this.finish();
      else if (r.t - c.written > CHECK_S && c.last - c.first >= MIN_TRACKED_S) { c.written = r.t; this.write(c); }
    }

    // Ends the flight being recorded (also on disconnecting). One shorter than MIN_TRACKED_S is dropped.
    finish() {
      const c = this.cur;
      this.cur = null;
      if (c && c.last - c.first >= MIN_TRACKED_S) this.write(c, true);
      this.changed();
    }

    write(c, last) {
      const text = root.Waterfall.serialize(c.rows, c.thr, c.note);
      this.queue = this.queue.then(async () => {
        try {
          const fh = await this.dir.getFileHandle(c.name, { create: true });
          const w = await fh.createWritable();
          await w.write(text);
          await w.close();
          if (this.onWrite) this.onWrite(c.name);
          if (last && this.onSaved) this.onSaved(c.name);
        } catch (e) {
          if (this.onError) this.onError(`Couldn't write ${c.name}: ${e.message}`);
        }
        this.changed();
      });
      return this.queue;
    }

    // The recordings in the folder, newest first.
    async list() {
      if (!this.ready()) return [];
      const names = [];
      for await (const [name, h] of this.dir.entries())
        if (h.kind === 'file' && name.endsWith('.json')) names.push(name);
      return names.sort().reverse();
    }

    async read(name) {
      const fh = await this.dir.getFileHandle(name);
      return (await fh.getFile()).text();
    }
  }

  root.Recorder = Recorder;
})(globalThis);
