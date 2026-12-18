import * as THREE from 'three';

/**
 * Volt-only visual effects (all procedural, additive, pooled):
 *   Strip        camera-facing triangle strip (used for trail glow, crackle and lightning bolts)
 *   SpeedTrail   lightning trail behind the runner (soft glow ribbon + 2 jittering crackle filaments)
 *   Afterimages  pooled translucent silhouettes copied from the live model pose
 *   Bolts        jagged lightning polylines that flicker and fade
 *   VortexFX     spiralling particle funnel for the tornado ultimate
 *   FocusOverlay full-screen CSS tint/desaturation for slow-time focus
 */
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _t = new THREE.Vector3();
const _side = new THREE.Vector3();
const _col = new THREE.Color();

function additive(opts = {}) {
  return new THREE.MeshBasicMaterial({
    vertexColors: true,
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    blending: THREE.AdditiveBlending,
    ...opts,
  });
}

export class Strip {
  constructor(scene, max) {
    this.max = max;
    this.scene = scene;
    this.pos = new Float32Array(max * 2 * 3);
    this.col = new Float32Array(max * 2 * 3);
    const idx = [];
    for (let i = 0; i < max - 1; i++) {
      const a = i * 2;
      idx.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(this.pos, 3).setUsage(THREE.DynamicDrawUsage));
    g.setAttribute('color', new THREE.BufferAttribute(this.col, 3).setUsage(THREE.DynamicDrawUsage));
    g.setIndex(idx);
    g.setDrawRange(0, 0);
    this.geo = g;
    this.mat = additive();
    this.mesh = new THREE.Mesh(g, this.mat);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 5;
    scene.add(this.mesh);
  }

  /** pts: Vector3[], width(i) -> m, color(i, outColor) -> sets colour (brightness = opacity). */
  set(pts, n, width, color, camPos) {
    n = Math.min(n, this.max);
    if (n < 2) {
      this.geo.setDrawRange(0, 0);
      return;
    }
    for (let i = 0; i < n; i++) {
      const p = pts[i];
      const prev = pts[Math.max(i - 1, 0)];
      const next = pts[Math.min(i + 1, n - 1)];
      _t.subVectors(next, prev);
      if (_t.lengthSq() < 1e-8) _t.set(0, 0, 1);
      _a.subVectors(camPos, p);
      _side.crossVectors(_t, _a);
      if (_side.lengthSq() < 1e-8) _side.set(0, 1, 0);
      _side.normalize().multiplyScalar(width(i) * 0.5);
      const o = i * 6;
      this.pos[o] = p.x + _side.x;
      this.pos[o + 1] = p.y + _side.y;
      this.pos[o + 2] = p.z + _side.z;
      this.pos[o + 3] = p.x - _side.x;
      this.pos[o + 4] = p.y - _side.y;
      this.pos[o + 5] = p.z - _side.z;
      color(i, _col);
      this.col[o] = this.col[o + 3] = _col.r;
      this.col[o + 1] = this.col[o + 4] = _col.g;
      this.col[o + 2] = this.col[o + 5] = _col.b;
    }
    this.geo.attributes.position.needsUpdate = true;
    this.geo.attributes.color.needsUpdate = true;
    this.geo.setDrawRange(0, (n - 1) * 6);
  }

  hide() {
    this.geo.setDrawRange(0, 0);
  }

  dispose() {
    this.scene.remove(this.mesh);
    this.geo.dispose();
    this.mat.dispose();
  }
}

// -----------------------------------------------------------------------------

export class SpeedTrail {
  constructor(scene, color, { max = 72, life = 0.4 } = {}) {
    this.color = new THREE.Color(color);
    this.hot = new THREE.Color(0xffffff);
    this.max = max;
    this.life = life;
    this.samples = []; // {p: Vector3, t}
    this.glow = new Strip(scene, max);
    this.crackles = [new Strip(scene, max), new Strip(scene, max)];
    this._pts = Array.from({ length: max }, () => new THREE.Vector3());
    this.intensity = 0;
  }

  /** Add a point if the runner moved; strength 0..1 controls brightness/width. */
  push(p, time, strength) {
    const last = this.samples[this.samples.length - 1];
    if (last && last.p.distanceToSquared(p) < 0.09) {
      last.t = time;
      return;
    }
    // densify long jumps so the trail stays smooth at 100+ m/s
    if (last) {
      const d = last.p.distanceTo(p);
      const steps = Math.min(Math.floor(d / 1.5), 8);
      for (let i = 1; i <= steps; i++) {
        const q = last.p.clone().lerp(p, i / (steps + 1));
        this.samples.push({ p: q, t: last.t + (time - last.t) * (i / (steps + 1)), s: strength });
      }
    }
    this.samples.push({ p: p.clone(), t: time, s: strength });
    while (this.samples.length > this.max) this.samples.shift();
  }

  update(time, camPos) {
    while (this.samples.length && time - this.samples[0].t > this.life) this.samples.shift();
    const n = this.samples.length;
    if (n < 2) {
      this.glow.hide();
      this.crackles.forEach((c) => c.hide());
      return;
    }
    const age = (i) => Math.min((time - this.samples[i].t) / this.life, 1);
    for (let i = 0; i < n; i++) this._pts[i].copy(this.samples[i].p);
    this.glow.set(
      this._pts,
      n,
      (i) => (0.1 + 0.5 * (1 - age(i))) * this.samples[i].s,
      (i, c) => c.copy(this.color).multiplyScalar(0.32 * (1 - age(i)) * this.samples[i].s),
      camPos,
    );
    for (let k = 0; k < this.crackles.length; k++) {
      for (let i = 0; i < n; i++) {
        const s = this.samples[i].s;
        const j = 0.45 * s * (i === n - 1 ? 0 : 1);
        this._pts[i].copy(this.samples[i].p);
        this._pts[i].x += (Math.random() - 0.5) * j;
        this._pts[i].y += (Math.random() - 0.5) * j * 1.6;
        this._pts[i].z += (Math.random() - 0.5) * j;
      }
      this.crackles[k].set(
        this._pts,
        n,
        () => 0.06,
        (i, c) => c.copy(this.hot).lerp(this.color, age(i)).multiplyScalar((1 - age(i)) * this.samples[i].s * 1.2),
        camPos,
      );
    }
  }

  clear() {
    this.samples.length = 0;
  }

  dispose() {
    this.glow.dispose();
    this.crackles.forEach((c) => c.dispose());
  }
}

// -----------------------------------------------------------------------------

export class Afterimages {
  constructor(scene, source, color, count = 6) {
    this.scene = scene;
    this.srcNodes = [];
    source.traverse((o) => this.srcNodes.push(o));
    this.pool = [];
    for (let i = 0; i < count; i++) {
      const mat = new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0, depthWrite: false, blending: THREE.AdditiveBlending });
      const g = source.clone(true);
      const nodes = [];
      g.traverse((o) => {
        nodes.push(o);
        if (o.isMesh) {
          o.material = mat;
          o.castShadow = false;
          o.receiveShadow = false;
        }
      });
      g.visible = false;
      scene.add(g);
      this.pool.push({ g, nodes, mat, t: 0, life: 0.3 });
    }
    this.cursor = 0;
  }

  spawn(opacity = 0.45, life = 0.28) {
    const a = this.pool[this.cursor];
    this.cursor = (this.cursor + 1) % this.pool.length;
    const n = Math.min(a.nodes.length, this.srcNodes.length);
    for (let i = 0; i < n; i++) {
      const s = this.srcNodes[i];
      const d = a.nodes[i];
      d.position.copy(s.position);
      d.quaternion.copy(s.quaternion);
      d.scale.copy(s.scale);
    }
    a.g.visible = true;
    a.t = 0;
    a.life = life;
    a.o = opacity;
    a.mat.opacity = opacity;
  }

  update(dt) {
    for (const a of this.pool) {
      if (!a.g.visible) continue;
      a.t += dt;
      const k = a.t / a.life;
      if (k >= 1) {
        a.g.visible = false;
        continue;
      }
      a.mat.opacity = a.o * (1 - k);
    }
  }

  dispose() {
    for (const a of this.pool) {
      this.scene.remove(a.g);
      a.mat.dispose();
    }
  }
}

// -----------------------------------------------------------------------------

/** Jagged lightning that re-jitters while alive. */
export class Bolts {
  constructor(scene, color) {
    this.scene = scene;
    this.color = new THREE.Color(color);
    this.white = new THREE.Color(0xffffff);
    this.active = [];
    this.pool = [];
    this._pts = Array.from({ length: 33 }, () => new THREE.Vector3());
  }

  fire(from, to, { life = 0.3, width = 0.22, jag = 0.12, branches = 2 } = {}) {
    const mk = (a, b, w, j) => {
      const strip = this.pool.pop() ?? [new Strip(this.scene, 33), new Strip(this.scene, 33)];
      this.active.push({ a: a.clone(), b: b.clone(), w, j, t: 0, life, strip, flick: 0 });
    };
    mk(from, to, width, jag);
    const len = from.distanceTo(to);
    for (let i = 0; i < branches; i++) {
      const s = 0.3 + Math.random() * 0.5;
      const a = from.clone().lerp(to, s);
      const b = a.clone().add(new THREE.Vector3((Math.random() - 0.5) * 2, (Math.random() - 0.5) * 2, (Math.random() - 0.5) * 2).multiplyScalar(len * 0.12 + 1));
      mk(a, b, width * 0.5, jag);
    }
  }

  _jag(b, n) {
    const p = this._pts;
    const len = b.a.distanceTo(b.b);
    for (let i = 0; i < n; i++) {
      const k = i / (n - 1);
      p[i].copy(b.a).lerp(b.b, k);
      if (i > 0 && i < n - 1) {
        const amp = len * b.j * Math.sin(k * Math.PI);
        p[i].x += (Math.random() - 0.5) * amp;
        p[i].y += (Math.random() - 0.5) * amp;
        p[i].z += (Math.random() - 0.5) * amp;
      }
    }
  }

  update(dt, camPos) {
    for (let i = this.active.length - 1; i >= 0; i--) {
      const b = this.active[i];
      b.t += dt;
      const k = b.t / b.life;
      if (k >= 1) {
        b.strip.forEach((s) => s.hide());
        this.pool.push(b.strip);
        this.active.splice(i, 1);
        continue;
      }
      b.flick -= dt;
      if (b.flick > 0) continue;
      b.flick = 0.035;
      const n = Math.max(6, Math.min(33, Math.round(b.a.distanceTo(b.b) / 2) + 4));
      this._jag(b, n);
      const f = (1 - k) * (0.6 + Math.random() * 0.4);
      b.strip[0].set(this._pts, n, () => b.w * 3, (_, c) => c.copy(this.color).multiplyScalar(0.5 * f), camPos);
      b.strip[1].set(this._pts, n, () => b.w, (_, c) => c.copy(this.white).multiplyScalar(f), camPos);
    }
  }

  dispose() {
    for (const b of this.active) this.pool.push(b.strip);
    this.active.length = 0;
    for (const s of this.pool) s.forEach((x) => x.dispose());
    this.pool.length = 0;
  }
}

// -----------------------------------------------------------------------------

function streakTexture() {
  const c = document.createElement('canvas');
  c.width = 64;
  c.height = 128;
  const g = c.getContext('2d');
  g.fillStyle = '#000';
  g.fillRect(0, 0, 64, 128);
  for (let i = 0; i < 40; i++) {
    const y = Math.random() * 128;
    const a = 0.2 + Math.random() * 0.6;
    g.strokeStyle = `rgba(255,255,255,${a})`;
    g.lineWidth = 1 + Math.random() * 3;
    g.beginPath();
    g.moveTo(0, y);
    g.lineTo(64, y + (Math.random() - 0.5) * 30);
    g.stroke();
  }
  const t = new THREE.CanvasTexture(c);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  return t;
}

function dotTexture() {
  const c = document.createElement('canvas');
  c.width = c.height = 32;
  const g = c.getContext('2d');
  const grad = g.createRadialGradient(16, 16, 0, 16, 16, 16);
  grad.addColorStop(0, 'rgba(255,255,255,1)');
  grad.addColorStop(0.4, 'rgba(255,255,255,0.6)');
  grad.addColorStop(1, 'rgba(255,255,255,0)');
  g.fillStyle = grad;
  g.fillRect(0, 0, 32, 32);
  return new THREE.CanvasTexture(c);
}

/** Tornado: spiralling particles + two counter-scrolling translucent funnels. */
export class VortexFX {
  constructor(scene, color, count = 360) {
    this.scene = scene;
    this.group = new THREE.Group();
    this.group.visible = false;
    scene.add(this.group);
    this.count = count;
    this.H = 24;
    this.ang = new Float32Array(count);
    this.h = new Float32Array(count);
    this.w = new Float32Array(count);
    this.rr = new Float32Array(count);
    const pos = new Float32Array(count * 3);
    const col = new Float32Array(count * 3);
    const base = new THREE.Color(color);
    const dustC = new THREE.Color(0x9a9286);
    for (let i = 0; i < count; i++) {
      this.ang[i] = Math.random() * Math.PI * 2;
      this.h[i] = Math.random() * this.H;
      this.w[i] = 5 + Math.random() * 6;
      this.rr[i] = 0.8 + Math.random() * 0.4;
      const c = Math.random() < 0.35 ? base : dustC;
      col[i * 3] = c.r;
      col[i * 3 + 1] = c.g;
      col[i * 3 + 2] = c.b;
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3).setUsage(THREE.DynamicDrawUsage));
    g.setAttribute('color', new THREE.BufferAttribute(col, 3));
    this.pointsGeo = g;
    this.dot = dotTexture();
    this.pointsMat = new THREE.PointsMaterial({ size: 0.6, map: this.dot, vertexColors: true, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, opacity: 1 });
    this.points = new THREE.Points(g, this.pointsMat);
    this.points.frustumCulled = false;
    this.group.add(this.points);

    this.tex = streakTexture();
    const funnelGeo = new THREE.CylinderGeometry(9, 1.6, this.H, 24, 1, true).translate(0, this.H / 2, 0);
    this.funnelGeo = funnelGeo;
    this.funnels = [0, 1].map((k) => {
      const m = new THREE.MeshBasicMaterial({
        map: this.tex,
        color: k ? color : 0xbfb8aa,
        transparent: true,
        opacity: 0,
        depthWrite: false,
        side: THREE.DoubleSide,
        blending: THREE.AdditiveBlending,
      });
      const mesh = new THREE.Mesh(funnelGeo, m);
      mesh.scale.setScalar(k ? 0.8 : 1);
      this.group.add(mesh);
      return mesh;
    });
    this.intensity = 0;
    this.spin = 0;
  }

  update(dt, center, intensity) {
    this.intensity = intensity;
    this.group.visible = intensity > 0.01;
    if (!this.group.visible) return;
    this.group.position.copy(center);
    this.spin += dt;
    const pos = this.pointsGeo.attributes.position.array;
    for (let i = 0; i < this.count; i++) {
      const h = (this.h[i] += dt * (4 + this.h[i] * 0.3) * intensity);
      if (h > this.H) this.h[i] = 0;
      const r = (1.5 + this.h[i] * 0.33) * this.rr[i] * (0.4 + 0.6 * intensity);
      this.ang[i] += dt * this.w[i] * (1.6 - this.h[i] / this.H);
      pos[i * 3] = Math.cos(this.ang[i]) * r;
      pos[i * 3 + 1] = this.h[i] * intensity;
      pos[i * 3 + 2] = Math.sin(this.ang[i]) * r;
    }
    this.pointsGeo.attributes.position.needsUpdate = true;
    this.pointsMat.opacity = intensity;
    this.funnels.forEach((f, k) => {
      f.rotation.y = this.spin * (k ? 9 : -7);
      f.material.opacity = (k ? 0.35 : 0.28) * intensity;
      f.scale.y = Math.max(intensity, 0.01);
    });
    this.tex.offset.y = this.spin * 1.5;
  }

  dispose() {
    this.scene.remove(this.group);
    this.pointsGeo.dispose();
    this.pointsMat.dispose();
    this.funnelGeo.dispose();
    this.funnels.forEach((f) => f.material.dispose());
    this.tex.dispose();
    this.dot.dispose();
  }
}

// -----------------------------------------------------------------------------

/** Full-screen slow-time tint. pointer-events: none so touch controls keep working. */
export class FocusOverlay {
  constructor() {
    const el = document.createElement('div');
    el.dataset.voltFocus = '1';
    Object.assign(el.style, {
      position: 'fixed',
      inset: '0',
      pointerEvents: 'none',
      zIndex: '5',
      opacity: '0',
      transition: 'opacity 0.12s linear',
      background: 'radial-gradient(ellipse at center, rgba(40,200,255,0.04) 35%, rgba(10,60,110,0.55) 100%)',
      backdropFilter: 'saturate(0.3) contrast(1.15) brightness(0.95)',
      webkitBackdropFilter: 'saturate(0.3) contrast(1.15) brightness(0.95)',
    });
    document.body.appendChild(el);
    this.el = el;
  }
  set(v) {
    const o = String(Math.max(0, Math.min(1, v)).toFixed(2));
    if (this.el.style.opacity !== o) this.el.style.opacity = o;
  }
  dispose() {
    this.el.remove();
  }
}
