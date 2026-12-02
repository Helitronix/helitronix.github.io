// The Waterfall's 3D surface drawn on the GPU (WebGL2): a continuous lit surface with a depth buffer, instead of
// the 2D canvas's stack of curtains. It draws only the floor, its grid and the surface, on a canvas behind the 2D
// one, with the same projection, so the 2D canvas's labels, band traces and baselines land in the right places.
// Rows are thinned to MAX_ROWS (each kept row the loudest of its group, so short spikes survive), which keeps a
// 15-minute view smooth to turn. With no WebGL2, the Waterfall falls back to its 2D drawing.

(function (root) {
  'use strict';

  const MAX_ROWS = 600;

  const VS = `#version 300 es
  in vec3 pos;            // floor x (-1..1), level (0..1), floor z (-0.7..0.7)
  uniform vec4 view;      // cos yaw, sin yaw, cos pitch, sin pitch
  uniform vec4 screen;    // ox, oy, scale, height of level 1
  uniform vec2 size;      // canvas w, h (css px)
  uniform float lift;     // added height, to keep the grid above the floor
  out float lvl;
  out vec3 world;
  void main() {
    float y = pos.y * screen.w + lift;
    float x1 = pos.x * view.x - pos.z * view.y, z1 = pos.x * view.y + pos.z * view.x;
    float sx = screen.x + screen.z * x1, sy = screen.y - screen.z * (y * view.z + z1 * view.w);
    float d = -y * view.w + z1 * view.z;
    gl_Position = vec4(sx / size.x * 2.0 - 1.0, 1.0 - sy / size.y * 2.0, d / 3.0, 1.0);
    lvl = pos.y;
    world = vec3(pos.x, y, pos.z);
  }`;

  // The level colour ramp (the same stops as the 2D drawing), lit from above and in front.
  const FS = `#version 300 es
  precision highp float;
  in float lvl;
  in vec3 world;
  uniform int mode;       // 0 surface, 1 flat colour
  uniform vec4 flatCol;
  out vec4 col;
  vec3 ramp(float u) {
    vec3 c0 = vec3(38, 52, 110), c1 = vec3(26, 120, 160), c2 = vec3(40, 170, 130), c3 = vec3(200, 200, 60),
         c4 = vec3(240, 140, 40), c5 = vec3(220, 40, 50);
    vec3 c = u < 0.3 ? mix(c0, c1, u / 0.3) : u < 0.5 ? mix(c1, c2, (u - 0.3) / 0.2) :
             u < 0.68 ? mix(c2, c3, (u - 0.5) / 0.18) : u < 0.84 ? mix(c3, c4, (u - 0.68) / 0.16) :
             mix(c4, c5, (u - 0.84) / 0.16);
    return c / 255.0;
  }
  void main() {
    if (mode == 1) { col = flatCol; return; }
    vec3 n = normalize(cross(dFdx(world), dFdy(world)));
    if (n.y < 0.0) n = -n;
    float light = 0.7 + 0.3 * abs(dot(n, normalize(vec3(-0.3, 1.0, -0.6))));
    col = vec4(ramp(clamp(lvl, 0.0, 1.0)) * light, 1.0);
  }`;

  function compile(gl, type, src) {
    const s = gl.createShader(type);
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
    return s;
  }

  // A CSS colour as [r, g, b] in 0..1, via a 2D context's own parsing.
  const probe = document.createElement('canvas').getContext('2d');
  function rgba(css, a) {
    probe.fillStyle = '#000';
    probe.fillStyle = css;
    const h = probe.fillStyle;
    if (h[0] === '#') return [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16) / 255).concat(a);
    const m = h.match(/[\d.]+/g) || [0, 0, 0];
    return [m[0] / 255, m[1] / 255, m[2] / 255, a];
  }

  class WaterfallGL {
    // Returns null when the browser has no WebGL2.
    static create(canvas) {
      try {
        const gl = canvas.getContext('webgl2', { antialias: true, premultipliedAlpha: true });
        return gl ? new WaterfallGL(canvas, gl) : null;
      } catch (e) { return null; }
    }

    constructor(canvas, gl) {
      this.cv = canvas;
      this.gl = gl;
      const p = gl.createProgram();
      gl.attachShader(p, compile(gl, gl.VERTEX_SHADER, VS));
      gl.attachShader(p, compile(gl, gl.FRAGMENT_SHADER, FS));
      gl.linkProgram(p);
      if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
      this.prog = p;
      this.u = {};
      for (const k of ['view', 'screen', 'size', 'lift', 'mode', 'flatCol']) this.u[k] = gl.getUniformLocation(p, k);
      this.aPos = gl.getAttribLocation(p, 'pos');
      this.vbo = gl.createBuffer();
      this.ibo = gl.createBuffer();
      this.lineBuf = gl.createBuffer();
      this.floorBuf = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, this.floorBuf);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, 0, -0.7, 1, 0, -0.7, 1, 0, 0.7, -1, 0, 0.7]), gl.STATIC_DRAW);
      this.idxFor = { np: 0, rows: 0 };
    }

    resize(w, h, r) {
      if (this.cv.width !== Math.round(w * r) || this.cv.height !== Math.round(h * r)) {
        this.cv.width = Math.round(w * r); this.cv.height = Math.round(h * r);
      }
      this.cv.style.height = h + 'px';
    }

    clear() {
      const gl = this.gl;
      gl.viewport(0, 0, this.cv.width, this.cv.height);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    }

    // rows: [{ z (floor), codes (levels 0..1 per point, Float32Array np) }] far to near or any order; fx: point x.
    // o: { w, h, ox, oy, s, hy, yaw, pitch, floor, grid (css colours), gridLines: [[x0,z0,x1,z1], ...] }
    draw(rows, xs, o) {
      const gl = this.gl, np = xs.length;
      this.clear();
      gl.useProgram(this.prog);
      gl.enable(gl.DEPTH_TEST);
      gl.depthFunc(gl.LEQUAL);
      gl.uniform4f(this.u.view, Math.cos(o.yaw), Math.sin(o.yaw), Math.cos(o.pitch), Math.sin(o.pitch));
      gl.uniform4f(this.u.screen, o.ox, o.oy, o.s, o.hy);
      gl.uniform2f(this.u.size, o.w, o.h);
      gl.enableVertexAttribArray(this.aPos);

      // Floor, a hair below zero so the grid and the surface's foot win.
      gl.uniform1i(this.u.mode, 1);
      gl.uniform1f(this.u.lift, -0.003);
      gl.uniform4fv(this.u.flatCol, rgba(o.floor, 1));
      gl.bindBuffer(gl.ARRAY_BUFFER, this.floorBuf);
      gl.vertexAttribPointer(this.aPos, 3, gl.FLOAT, false, 0, 0);
      gl.drawArrays(gl.TRIANGLE_FAN, 0, 4);

      // Grid.
      const gv = new Float32Array(o.gridLines.length * 6);
      o.gridLines.forEach(([x0, z0, x1, z1], i) => gv.set([x0, 0, z0, x1, 0, z1], i * 6));
      gl.uniform1f(this.u.lift, 0.001);
      gl.uniform4fv(this.u.flatCol, rgba(o.grid, 1));
      gl.bindBuffer(gl.ARRAY_BUFFER, this.lineBuf);
      gl.bufferData(gl.ARRAY_BUFFER, gv, gl.DYNAMIC_DRAW);
      gl.vertexAttribPointer(this.aPos, 3, gl.FLOAT, false, 0, 0);
      gl.drawArrays(gl.LINES, 0, o.gridLines.length * 2);

      // Surface: one vertex per point per row, two triangles between neighbouring points of neighbouring rows.
      const n = rows.length;
      if (n < 2) return this.lines(o.lines);
      const v = new Float32Array(n * np * 3);
      for (let j = 0; j < n; j++) {
        const r = rows[j], base = j * np * 3;
        const rx = r.xs || xs; // a row's own x (multiples of headspeed), else the shared one
        for (let i = 0; i < np; i++) { v[base + i * 3] = rx[i]; v[base + i * 3 + 1] = r.lv[i]; v[base + i * 3 + 2] = r.z; }
      }
      if (this.idxFor.np !== np || this.idxFor.rows !== n) {
        const idx = new Uint32Array((n - 1) * (np - 1) * 6);
        let k = 0;
        for (let j = 0; j < n - 1; j++)
          for (let i = 0; i < np - 1; i++) {
            const a = j * np + i, b = a + 1, c = a + np, d = c + 1;
            idx[k++] = a; idx[k++] = b; idx[k++] = c; idx[k++] = b; idx[k++] = d; idx[k++] = c;
          }
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.ibo);
        gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, idx, gl.STATIC_DRAW);
        this.idxFor = { np, rows: n, count: k };
      }
      gl.uniform1i(this.u.mode, 0);
      gl.uniform1f(this.u.lift, 0);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.vbo);
      gl.bufferData(gl.ARRAY_BUFFER, v, gl.DYNAMIC_DRAW);
      gl.vertexAttribPointer(this.aPos, 3, gl.FLOAT, false, 0, 0);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.ibo);
      gl.drawElements(gl.TRIANGLES, this.idxFor.count, gl.UNSIGNED_INT, 0);
      this.lines(o.lines);
    }

    // Coloured line segments on the floor (the band traces), hidden where the surface stands in front of them.
    // lines: [{ col (css), v: [x0, z0, x1, z1, ...] }]
    lines(lines) {
      const gl = this.gl;
      gl.uniform1i(this.u.mode, 1);
      gl.uniform1f(this.u.lift, 0.004);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.lineBuf);
      for (const l of lines || []) {
        if (!l.v.length) continue;
        // WebGL lines are one pixel wide: three side by side make them visible.
        const n = l.v.length / 2, v = new Float32Array(n * 3 * 3);
        let k = 0;
        for (const dx of [-0.003, 0, 0.003])
          for (let i = 0; i < l.v.length; i += 2) { v[k++] = l.v[i] + dx; v[k++] = 0; v[k++] = l.v[i + 1]; }
        gl.uniform4fv(this.u.flatCol, rgba(l.col, 1));
        gl.bufferData(gl.ARRAY_BUFFER, v, gl.DYNAMIC_DRAW);
        gl.vertexAttribPointer(this.aPos, 3, gl.FLOAT, false, 0, 0);
        gl.drawArrays(gl.LINES, 0, n * 3);
      }
    }
  }

  WaterfallGL.MAX_ROWS = MAX_ROWS;
  root.WaterfallGL = WaterfallGL;
})(globalThis);
