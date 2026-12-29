import * as THREE from 'three';
import { makeSpriteAtlas, makeDecalAtlas, makeRingTexture, CELL } from './textures.js';
import { Particles, MODE_FIRE } from './Particles.js';
import { Ribbons } from './Ribbons.js';
import { Decals } from './Decals.js';

/**
 * Shared visual effects (UE5/Niagara-inspired, mobile budgets). Everything procedural.
 *
 * Legacy API (unchanged signatures):
 *   fx.burst(pos, {count, color, speed, life, size, gravity, spread, dir, floor?})  hot colours -> velocity streak sparks /
 *                                                   cooling embers; grey/brown -> rock chips + dust puffs; gravity<0 + hot -> flames
 *   fx.dust(pos, radius, count)                     lit flipbook dust cloud
 *   fx.shockwave(pos, radius, color, life)          expanding soft ground ring
 *   fx.flash(pos, color, intensity, distance, life) transient point light + lens flare sprite
 *   fx.beam(color, width) -> {mesh, visible, set(from,to,w), dispose()}  fresnel-soft beam, hot core, scrolling noise
 *   fx.tracer(from, to, color, width, life)         one-shot beam (pooled)
 *   fx.shake(amount, duration) · fx.shakeAmt · fx.shakeTime · fx.update(dt)
 * New:
 *   fx.smoke(pos, {count, size, color, life, rise, spread, alpha, vel})
 *   fx.fire(pos, {size, life, smoke, embers}) -> {update(pos), stop(), alive, position}
 *   fx.explosion(pos, radius, {color, smoke, decal, shake, debris})
 *   fx.impact(pos, normal, kind, power)            kind: blunt|impact|fire|ice|energy|electric|explosive
 *   fx.decal(pos, normal, {type:'scorch'|'crack'|'crater'|'frost'|'scuff', size, life})
 *   fx.arc(from, to, {color, branches, life, width, jitter}) -> {set(from,to), stop(), alive}
 *   fx.trail(object3D | (out)=>Vector3 | Vector3, {color, width, length, life, style:'energy'|'wisp'|'smoke'})
 *                                                   -> {stop(), alive, setColor(c), setWidth(w)}
 *   fx.sparks(pos, dir, {count, color, speed, spread, life, size})   metal-hit streaks
 *   fx.stats -> {particles, decals, ribbonsVerts, trails, arcs, fires}
 * Auto: every game `damage` event without `noFx` spawns fx.impact (throttled per frame, scaled by quality).
 */

const BUDGET = {
  low: { particles: 700, count: 0.5, cell: 64, blend: false, soft: false, decals: 24, ribbon: 1600, impacts: 2, arcSub: 3, trailPts: 20 },
  medium: { particles: 1600, count: 0.75, cell: 96, blend: true, soft: true, decals: 64, ribbon: 3200, impacts: 3, arcSub: 4, trailPts: 32 },
  high: { particles: 3000, count: 1, cell: 128, blend: true, soft: true, decals: 128, ribbon: 6000, impacts: 5, arcSub: 4, trailPts: 48 },
};

const _c = new THREE.Color();
const _c2 = new THREE.Color();
const _hsl = { h: 0, s: 0, l: 0 };
const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _t1 = new THREE.Vector3();
const _t2 = new THREE.Vector3();
const _n = new THREE.Vector3();
const _res = new THREE.Vector2();
const UP = new THREE.Vector3(0, 1, 0);
const DOWN = new THREE.Vector3(0, -1, 0);
const rnd = (a, b) => a + Math.random() * (b - a);

/** Orthonormal tangent basis (t1,t2) for normal n. */
function basis(n, t1, t2) {
  if (Math.abs(n.y) < 0.9) t1.set(0, 1, 0).cross(n).normalize();
  else t1.set(1, 0, 0).cross(n).normalize();
  t2.copy(n).cross(t1);
}
/** Random unit vector into `out` within a cone around dir (spread 0..1+, 1 ~ hemisphere). */
function coneDir(out, dir, spread) {
  out.set(Math.random() * 2 - 1, Math.random() * 2 - 1, Math.random() * 2 - 1);
  out.multiplyScalar(spread).add(dir);
  return out.lengthSq() > 1e-6 ? out.normalize() : out.copy(dir);
}

export class Effects {
  constructor(game) {
    this.game = game;
    const q = BUDGET[game.quality] ? game.quality : 'medium';
    this.quality = q;
    this.B = BUDGET[q];
    const scene = game.scene;
    this.time = 0;
    this._time = { value: 0 };

    this.atlas = makeSpriteAtlas(this.B.cell);
    this.particles = new Particles(game, this.B.particles, this.atlas, { frameBlend: this.B.blend });
    this.decals = new Decals(game, this.B.decals, makeDecalAtlas(this.B.cell === 64 ? 64 : 128));
    this.ribbons = new Ribbons(game, this.B.ribbon);

    this.rings = [];
    this.lights = [];
    this.tracers = [];
    this.tracerPool = [];
    this.emitters = [];
    this.trails = [];
    this.arcs = [];
    this.shakeAmt = 0;
    this.shakeTime = 0;
    this._impactsThisFrame = 0;
    this._recent = [];
    for (let i = 0; i < 8; i++) this._recent.push({ x: 0, y: 0, z: 0, t: -1, k: '' });
    this._recentI = 0;

    this.ringGeo = new THREE.PlaneGeometry(2, 2);
    this.ringGeo.rotateX(-Math.PI / 2);
    this.ringTex = makeRingTexture(128);

    // beam assets (shared geometry; per-beam material so colour/opacity stay independent)
    this.beamGeo = new THREE.CylinderGeometry(1, 1, 1, 12, 1, true);
    this.beamGeo.translate(0, 0.5, 0);
    this.beamGeo.rotateX(Math.PI / 2);

    // light pool (mobile: keep tiny, fixed count so no shader recompiles)
    for (let i = 0; i < 4; i++) {
      const l = new THREE.PointLight(0xffffff, 0, 30, 2);
      l.visible = false;
      scene.add(l);
      this.lights.push({ light: l, t: 1, life: 1, intensity: 0 });
    }

    // scratch for ribbons
    this._rp = new Float32Array(256 * 3);
    this._rw = new Float32Array(256);
    this._ra = new Float32Array(256);

    this._offDamage = game.events?.on?.('damage', (info) => this._onDamage(info));
  }

  get countScale() {
    return this.B.count;
  }

  get stats() {
    return {
      particles: this.particles.live,
      particleCap: this.particles.cap,
      decals: this.decals.live,
      ribbonVerts: this.ribbons.nv,
      trails: this.trails.length,
      arcs: this.arcs.length,
      fires: this.emitters.length,
      soft: !!this.particles.mat.defines.SOFT,
    };
  }

  _n(count) {
    return Math.max(1, Math.round(count * this.B.count));
  }

  // ============================================================ legacy API
  burst(p, o = {}) {
    const count = this._n(o.count ?? 30);
    const speed = o.speed ?? 8;
    const life = o.life ?? 0.8;
    const size = o.size ?? 0.5;
    const gravity = o.gravity ?? 9.81;
    _c.set(o.color ?? 0xffaa33);
    _c.getHSL(_hsl);
    const hot = o.hot ?? (_hsl.s > 0.3 || _hsl.l > 0.82);
    const floor = o.floor ?? 0.05;
    const e = this.particles.e;
    for (let n = 0; n < count; n++) {
      // velocity as legacy
      _v.set(Math.random() * 2 - 1, Math.random() * 2 - 1, Math.random() * 2 - 1);
      const l = _v.length() || 1;
      const s = speed * (0.3 + Math.random() * 0.7);
      _v.multiplyScalar(s / l);
      if (o.dir) {
        const sp = o.spread ?? 0.4;
        _v.set(o.dir.x * speed + _v.x * sp, o.dir.y * speed + _v.y * sp, o.dir.z * speed + _v.z * sp);
      }
      e.reset();
      e.x = p.x; e.y = p.y; e.z = p.z;
      e.vx = _v.x; e.vy = _v.y; e.vz = _v.z;
      e.life = life * (0.6 + Math.random() * 0.4);
      e.grav = gravity;
      e.floor = floor;
      const sz = size * (0.5 + Math.random());
      if (!hot) {
        if (n & 1) {
          // rock chip
          e.frame = CELL.SHARD + (n >> 1) % CELL.SHARD_N;
          e.s0 = e.s1 = sz * 0.55;
          e.rot = Math.random() * 6.28;
          e.rotV = rnd(-12, 12);
          e.r0 = _c.r * 1.1; e.g0 = _c.g * 1.1; e.b0 = _c.b * 1.1;
          e.ashape = 2;
          e.add0 = 0;
          e.bounce = 0.3;
          e.life *= 1.3;
        } else {
          // dust puff
          e.frame = CELL.SMOKE; e.frames = CELL.SMOKE_N;
          e.vx *= 0.35; e.vy *= 0.35; e.vz *= 0.35;
          e.s0 = sz * 1.4; e.s1 = sz * 4;
          e.rot = Math.random() * 6.28; e.rotV = rnd(-0.6, 0.6);
          e.grav = -0.3; e.drag = 2;
          e.life *= 2.2;
          e.r0 = _c.r; e.g0 = _c.g; e.b0 = _c.b;
          e.a = 0.55; e.ashape = 1; e.add0 = 0;
          e.floor = -1e9;
        }
      } else if (gravity < 0) {
        // rising hot -> flames
        e.mode = MODE_FIRE;
        e.frame = CELL.FLAME; e.frames = CELL.FLAME_N; e.fps = 18;
        e.s0 = sz * 1.3; e.s1 = sz * 0.5;
        e.rot = rnd(-0.25, 0.25);
        e.r0 = 0.6 + _c.r * 0.6; e.g0 = 0.6 + _c.g * 0.5; e.b0 = 0.6 + _c.b * 0.5;
        e.ashape = 3; e.add0 = 0.9; e.add1 = 0.5;
        e.drag = 1.5; e.floor = -1e9;
      } else {
        this._spark(e, _c, sz, n);
      }
      this.particles.emit();
    }
  }

  /** Configure `e` as a velocity-stretched spark streak of colour c (warm colours cool like embers). */
  _spark(e, c, sz, n = 0) {
    c.getHSL(_hsl);
    const warm = _hsl.h < 0.17 || _hsl.h > 0.94 || _hsl.s < 0.2;
    e.frame = n % 5 === 0 ? CELL.GLOW : CELL.STREAK;
    e.stretch = n % 5 === 0 ? 0 : 0.045;
    e.s0 = e.s1 = sz * (n % 5 === 0 ? 0.6 : 0.3);
    e.add0 = 1;
    e.bounce = 0.35;
    e.drag = 0.6;
    if (warm) {
      e.r0 = 2.6; e.g0 = 1.7 + c.g * 0.8; e.b0 = 0.9 + c.b;
      e.r1 = 1.2 * Math.max(c.r, 0.6); e.g1 = 0.12; e.b1 = 0.02;
      e.cpow = 0.55;
    } else {
      e.r0 = 0.25 + c.r * 1.7; e.g0 = 0.25 + c.g * 1.7; e.b0 = 0.25 + c.b * 1.7;
      e.r1 = c.r; e.g1 = c.g; e.b1 = c.b;
    }
    e.ashape = 2;
  }

  dust(p, radius = 4, count = 8) {
    const n = this._n(count * 1.5);
    const e = this.particles.e;
    for (let i = 0; i < n; i++) {
      e.reset();
      e.x = p.x + (Math.random() - 0.5) * radius;
      e.y = p.y + Math.random() * radius * 0.3;
      e.z = p.z + (Math.random() - 0.5) * radius;
      e.vx = (Math.random() - 0.5) * 3; e.vy = Math.random() * 1.5; e.vz = (Math.random() - 0.5) * 3;
      e.frame = CELL.SMOKE; e.frames = CELL.SMOKE_N;
      const s = radius * (0.3 + Math.random() * 0.4);
      e.s0 = s * 1.1; e.s1 = s * 2.6;
      e.rot = Math.random() * 6.28; e.rotV = rnd(-0.4, 0.4);
      e.life = 2 + Math.random() * 2.2;
      e.grav = -0.25; e.drag = 0.9;
      const v = rnd(0.85, 1.1);
      e.r0 = 0.54 * v; e.g0 = 0.51 * v; e.b0 = 0.47 * v;
      e.a = 0.6; e.ashape = 1; e.add0 = 0;
      this.particles.emit();
    }
  }

  shockwave(p, radius = 10, color = 0xffffff, life = 0.5) {
    let r = this.rings.find((x) => !x.mesh.visible);
    if (!r) {
      if (this.rings.length >= 12) r = this.rings.reduce((a, b) => (a.t / a.life > b.t / b.life ? a : b));
      else {
        const mesh = new THREE.Mesh(
          this.ringGeo,
          new THREE.MeshBasicMaterial({ color, map: this.ringTex, transparent: true, side: THREE.DoubleSide, depthWrite: false, blending: THREE.AdditiveBlending, polygonOffset: true, polygonOffsetFactor: -2 }),
        );
        mesh.frustumCulled = false;
        mesh.renderOrder = 3;
        this.game.scene.add(mesh);
        r = { mesh, t: 0, life: 1 };
        this.rings.push(r);
      }
    }
    r.mesh.visible = true;
    r.mesh.material.color.set(color).multiplyScalar(1.6);
    r.mesh.position.set(p.x, p.y + 0.15, p.z);
    r.t = 0;
    r.life = life;
    r.radius = radius;
  }

  flash(p, color = 0xffffff, intensity = 50, distance = 30, life = 0.2) {
    const l = this.lights.reduce((a, b) => (a.t / a.life > b.t / b.life ? a : b));
    l.light.visible = true;
    l.light.color.set(color);
    l.light.position.copy(p);
    l.light.distance = distance;
    l.intensity = intensity;
    l.light.intensity = intensity;
    l.t = 0;
    l.life = life;
    // visible flare sprite
    _c.set(color);
    const e = this.particles.e.reset();
    e.x = p.x; e.y = p.y; e.z = p.z;
    e.frame = CELL.FLARE;
    const s = THREE.MathUtils.clamp(distance * 0.12 * Math.sqrt(intensity / 50), 0.8, 9);
    e.s0 = s; e.s1 = s * 1.4;
    e.rot = Math.random() * 6.28;
    e.life = Math.max(life * 1.2, 0.08);
    e.r0 = 0.4 + _c.r * 2.2; e.g0 = 0.4 + _c.g * 2.2; e.b0 = 0.4 + _c.b * 2.2;
    e.ashape = 0;
    this.particles.emit();
  }

  beam(color = 0xff3311, width = 0.15) {
    const mk = (col, core) => {
      const mat = new THREE.ShaderMaterial({
        uniforms: { uColor: { value: new THREE.Color(col) }, uOpacity: { value: core ? 0.9 : 0.9 }, uLen: { value: 1 }, uTime: this._time, uCore: { value: core ? 1 : 0 } },
        transparent: true,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
        vertexShader: /* glsl */ `
          varying vec3 vN; varying vec3 vV; varying vec2 vUv;
          void main(){ vUv = uv; vec4 mv = modelViewMatrix * vec4(position, 1.0);
            vN = normalize(normalMatrix * normal); vV = normalize(-mv.xyz); gl_Position = projectionMatrix * mv; }`,
        fragmentShader: /* glsl */ `
          uniform vec3 uColor; uniform float uOpacity; uniform float uLen; uniform float uTime; uniform float uCore;
          varying vec3 vN; varying vec3 vV; varying vec2 vUv;
          float h(vec2 p){ return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
          float n2(vec2 p){ vec2 i = floor(p), f = fract(p); f = f*f*(3.0-2.0*f);
            return mix(mix(h(i), h(i+vec2(1,0)), f.x), mix(h(i+vec2(0,1)), h(i+vec2(1,1)), f.x), f.y); }
          void main(){
            float fr = abs(dot(normalize(vN), normalize(vV)));
            float along = (1.0 - vUv.y) * uLen;
            float n = n2(vec2(vUv.x * 8.0, along * 1.3 - uTime * 26.0)) * 0.6 + n2(vec2(vUv.x * 3.0 + 7.0, along * 0.4 - uTime * 9.0)) * 0.4;
            float flick = 0.88 + 0.12 * sin(uTime * 63.0 + along * 0.2);
            float glow = pow(fr, uCore > 0.5 ? 3.0 : 1.4);
            float core = pow(fr, 10.0);
            vec3 col = uCore > 0.5 ? vec3(1.0, 0.97, 0.92) * 2.2 : mix(uColor * 1.8, vec3(1.0, 0.95, 0.85) * 2.4, core * 0.7);
            float a = uOpacity * glow * (0.7 + 0.45 * n) * flick * smoothstep(0.0, 0.25, along);
            gl_FragColor = vec4(col * a, a);
            #include <colorspace_fragment>
          }`,
      });
      Object.defineProperty(mat, 'opacity', { get: () => mat.uniforms.uOpacity.value, set: (v) => (mat.uniforms.uOpacity.value = v), configurable: true });
      mat.color = mat.uniforms.uColor.value;
      return mat;
    };
    const geo = this.beamGeo;
    const mat = mk(color, false);
    const mesh = new THREE.Mesh(geo, mat);
    const coreMat = mk(0xffffff, true);
    const core = new THREE.Mesh(geo, coreMat);
    core.scale.set(0.4, 0.4, 1);
    core.frustumCulled = false;
    mesh.add(core);
    mesh.visible = false;
    mesh.frustumCulled = false;
    mesh.renderOrder = 12;
    this.game.scene.add(mesh);
    const scene = this.game.scene;
    return {
      mesh,
      get visible() {
        return mesh.visible;
      },
      set visible(v) {
        mesh.visible = v;
      },
      set(from, to, w = width) {
        mesh.position.copy(from);
        const len = from.distanceTo(to);
        mesh.lookAt(to);
        mesh.scale.set(w, w, Math.max(len, 0.01));
        mat.uniforms.uLen.value = coreMat.uniforms.uLen.value = len;
      },
      dispose() {
        scene.remove(mesh);
        mat.dispose();
        coreMat.dispose();
      },
    };
  }

  tracer(from, to, color = 0x66ccff, width = 0.1, life = 0.12) {
    let b = this.tracerPool.pop();
    if (!b) {
      if (this.tracers.length > 48) {
        const old = this.tracers.shift();
        b = old.b;
      } else b = this.beam(color, width);
    }
    b.mesh.material.color.set(color);
    b.mesh.material.opacity = 0.9;
    b.set(from, to, width);
    b.visible = true;
    this.tracers.push({ b, t: 0, life, width });
  }

  shake(amount = 0.5, duration = 0.3) {
    this.shakeAmt = Math.max(this.shakeAmt, amount);
    this.shakeTime = Math.max(this.shakeTime, duration);
  }

  // ============================================================ new API
  /** Billowing lit smoke puffs. rise = upward speed (m/s); colour multiplies the baked lighting. */
  smoke(p, o = {}) {
    const n = this._n(o.count ?? 6);
    const size = o.size ?? 2;
    const life = o.life ?? 3;
    const rise = o.rise ?? 1.5;
    const spread = o.spread ?? size * 0.5;
    _c.set(o.color ?? 0x4a4744);
    const e = this.particles.e;
    for (let i = 0; i < n; i++) {
      e.reset();
      e.x = p.x + (Math.random() - 0.5) * spread;
      e.y = p.y + Math.random() * spread * 0.4;
      e.z = p.z + (Math.random() - 0.5) * spread;
      e.vx = (Math.random() - 0.5) * size * 0.6 + (o.vel?.x ?? 0);
      e.vy = rise * rnd(0.6, 1.2) + (o.vel?.y ?? 0);
      e.vz = (Math.random() - 0.5) * size * 0.6 + (o.vel?.z ?? 0);
      e.delay = o.delay ? Math.random() * o.delay : 0;
      e.frame = CELL.SMOKE; e.frames = CELL.SMOKE_N;
      e.s0 = size * rnd(0.6, 0.9); e.s1 = size * rnd(2, 2.8);
      e.rot = Math.random() * 6.28; e.rotV = rnd(-0.35, 0.35);
      e.life = life * rnd(0.7, 1.15);
      e.drag = 0.6; e.grav = -0.2;
      const v = rnd(0.85, 1.15);
      e.r0 = _c.r * v; e.g0 = _c.g * v; e.b0 = _c.b * v;
      e.a = o.alpha ?? 0.6; e.ashape = 1; e.add0 = 0;
      this.particles.emit();
    }
  }

  /**
   * Persistent (or timed) fire. Returns {update(pos), stop(), alive, position}.
   * opts: size (m, ~flame height), life (s, default Infinity until stop()), smoke (bool), embers (bool), intensity
   */
  fire(p, o = {}) {
    const em = {
      type: 'fire',
      pos: new THREE.Vector3().copy(p),
      size: o.size ?? 1,
      life: o.life ?? Infinity,
      t: 0,
      smoke: o.smoke ?? true,
      embers: o.embers ?? true,
      intensity: o.intensity ?? 1,
      accF: 0,
      accS: 0,
      accE: 0,
      stopped: false,
    };
    this.emitters.push(em);
    return {
      position: em.pos,
      update(pos) {
        if (pos) em.pos.copy(pos);
      },
      setSize(s) {
        em.size = s;
      },
      stop() {
        em.stopped = true;
      },
      get alive() {
        return !em.stopped;
      },
    };
  }

  _fireEmit(em, dt) {
    const B = this.B;
    const s = em.size;
    const fade = Number.isFinite(em.life) ? Math.min(1, (em.life - em.t) / Math.min(1.5, em.life * 0.3)) : 1;
    const e = this.particles.e;
    const P = em.pos;
    em.accF += dt * 16 * B.count * Math.sqrt(Math.max(s, 0.2)) * em.intensity * fade;
    while (em.accF >= 1) {
      em.accF -= 1;
      e.reset();
      const r = s * 0.35;
      e.x = P.x + (Math.random() - 0.5) * r; e.y = P.y + s * 0.15; e.z = P.z + (Math.random() - 0.5) * r;
      e.vx = (Math.random() - 0.5) * 0.4; e.vy = s * rnd(1.0, 1.8); e.vz = (Math.random() - 0.5) * 0.4;
      e.mode = MODE_FIRE;
      e.frame = CELL.FLAME; e.frames = CELL.FLAME_N; e.fps = rnd(14, 22);
      e.s0 = s * rnd(1.2, 1.6); e.s1 = s * rnd(0.5, 0.8);
      e.rot = rnd(-0.2, 0.2);
      e.life = rnd(0.55, 0.85) * Math.sqrt(Math.max(s, 0.3));
      e.drag = 1.2; e.grav = -s * 0.8;
      e.r0 = 1.1; e.g0 = 0.8; e.b0 = 0.65;
      e.ashape = 3; e.add0 = 0.85; e.add1 = 0.5;
      this.particles.emit();
    }
    if (em.smoke) {
      em.accS += dt * 2.6 * B.count * Math.sqrt(Math.max(s, 0.3)) * fade;
      while (em.accS >= 1) {
        em.accS -= 1;
        e.reset();
        e.x = P.x + (Math.random() - 0.5) * s * 0.4; e.y = P.y + s * 1.1; e.z = P.z + (Math.random() - 0.5) * s * 0.4;
        e.vx = rnd(-0.3, 0.3) + 0.4; e.vy = s * rnd(1.2, 1.8); e.vz = rnd(-0.3, 0.3);
        e.frame = CELL.SMOKE; e.frames = CELL.SMOKE_N;
        e.s0 = s * 0.9; e.s1 = s * rnd(3.5, 5);
        e.rot = Math.random() * 6.28; e.rotV = rnd(-0.3, 0.3);
        e.life = rnd(3, 4.5);
        e.drag = 0.4; e.grav = -0.35;
        const v = rnd(0.13, 0.2);
        e.r0 = v; e.g0 = v * 0.95; e.b0 = v * 0.9;
        e.a = 0.7; e.ashape = 1; e.add0 = 0;
        this.particles.emit();
      }
    }
    if (em.embers) {
      em.accE += dt * 5 * B.count * fade;
      while (em.accE >= 1) {
        em.accE -= 1;
        e.reset();
        e.x = P.x + (Math.random() - 0.5) * s * 0.5; e.y = P.y + s * 0.5; e.z = P.z + (Math.random() - 0.5) * s * 0.5;
        e.vx = rnd(-1, 1) * s; e.vy = rnd(2, 4) * Math.sqrt(s); e.vz = rnd(-1, 1) * s;
        e.grav = -0.5; e.drag = 0.8;
        e.life = rnd(0.9, 1.8);
        _c.setRGB(1, 0.5, 0.15);
        this._spark(e, _c, 0.12, 1);
        e.stretch = 0.08;
        this.particles.emit();
      }
    }
  }

  /** Composite explosion: fireball flipbook + flash + shockwave + smoke column + sparks + embers + debris + scorch. */
  explosion(p, radius = 5, o = {}) {
    const R = Math.max(radius, 0.5);
    const B = this.B;
    const e = this.particles.e;
    _c.set(o.color ?? 0xffa050);
    this.flash(_v.copy(p).addScaledVector(UP, R * 0.3), _c, 40 + R * 15, R * 7, 0.35 + R * 0.02);
    // ground info (cheap: only near-ground explosions get a ring & scorch)
    let ground = null;
    if (o.decal !== false || o.ring !== false) {
      const hit = this.game.physics?.raycast?.(_v2.copy(p).addScaledVector(UP, 0.5), DOWN, R * 1.2 + 0.5);
      if (hit) ground = hit;
    }
    if (ground && o.ring !== false) this.shockwave(ground.point, R * 2.6, 0xffc080, 0.45 + R * 0.015);
    // fireball
    const nf = Math.max(4, Math.round((6 + R * 1.5) * B.count));
    for (let i = 0; i < nf; i++) {
      coneDir(_v, UP, 1.4);
      const sp = R * rnd(1.2, 2.6);
      e.reset();
      e.x = p.x + _v.x * R * 0.25; e.y = p.y + _v.y * R * 0.25 + R * 0.1; e.z = p.z + _v.z * R * 0.25;
      e.vx = _v.x * sp; e.vy = Math.abs(_v.y) * sp * 0.8 + R * 0.4; e.vz = _v.z * sp;
      e.mode = MODE_FIRE;
      e.frame = CELL.SMOKE; e.frames = CELL.SMOKE_N;
      e.s0 = R * rnd(0.55, 0.9); e.s1 = R * rnd(1.3, 1.8);
      e.rot = Math.random() * 6.28; e.rotV = rnd(-1, 1);
      e.life = rnd(0.7, 1.1) * (0.8 + R * 0.04);
      e.drag = 3.2; e.grav = -R * 0.3;
      e.r0 = _c.r * 0.5 + 0.6; e.g0 = _c.g * 0.5 + 0.55; e.b0 = _c.b * 0.5 + 0.5;
      e.ashape = 3; e.add0 = 1; e.add1 = 0.15;
      this.particles.emit();
    }
    // hot core
    e.reset();
    e.x = p.x; e.y = p.y + R * 0.2; e.z = p.z;
    e.frame = CELL.GLOW; e.s0 = R * 2.2; e.s1 = R * 3.2; e.life = 0.22;
    e.r0 = 4; e.g0 = 3; e.b0 = 2;
    this.particles.emit();
    // smoke column
    if (o.smoke !== false) this.smoke(_v.copy(p).addScaledVector(UP, R * 0.4), { count: 5 + R * 1.2, size: R * 0.75, life: 3.5 + R * 0.15, rise: R * 0.6 + 1.5, spread: R * 0.9, color: 0x3a3634, alpha: 0.7, delay: 0.25 });
    // sparks + embers
    const ns = this._n(20 + R * 6);
    for (let i = 0; i < ns; i++) {
      coneDir(_v, UP, 1.3);
      const sp = R * rnd(3, 8);
      e.reset();
      e.x = p.x; e.y = p.y + 0.3; e.z = p.z;
      e.vx = _v.x * sp; e.vy = _v.y * sp; e.vz = _v.z * sp;
      e.grav = 9.81; e.life = rnd(0.5, 1.4);
      e.floor = ground ? ground.point.y + 0.05 : -1e9;
      _c2.setRGB(1, 0.55, 0.2);
      this._spark(e, _c2, rnd(0.12, 0.3), i);
      this.particles.emit();
    }
    // debris chunks
    if (o.debris !== false) {
      const nd = this._n(6 + R * 1.5);
      for (let i = 0; i < nd; i++) {
        coneDir(_v, UP, 0.9);
        const sp = R * rnd(2, 4.5);
        e.reset();
        e.x = p.x; e.y = p.y + 0.3; e.z = p.z;
        e.vx = _v.x * sp; e.vy = Math.abs(_v.y) * sp; e.vz = _v.z * sp;
        e.grav = 9.81; e.life = rnd(1.6, 2.6);
        e.floor = ground ? ground.point.y + 0.05 : -1e9; e.bounce = 0.3;
        e.frame = CELL.SHARD + (i % CELL.SHARD_N);
        e.s0 = e.s1 = rnd(0.2, 0.5) * Math.sqrt(R);
        e.rot = Math.random() * 6.28; e.rotV = rnd(-14, 14);
        const v = rnd(0.2, 0.35);
        e.r0 = v; e.g0 = v * 0.95; e.b0 = v * 0.9;
        e.ashape = 2; e.add0 = 0;
        this.particles.emit();
      }
    }
    if (ground && o.decal !== false) this.decals.add(ground.point, ground.normal, 'crater', R * 1.6);
    if (o.shake !== false) {
      const cam = this.game.camera;
      const d = cam ? cam.position.distanceTo(p) : 20;
      const k = THREE.MathUtils.clamp((R * 8) / (d + 5), 0, 1);
      if (k > 0.03) this.shake(0.15 + k * 0.9, 0.25 + k * 0.35);
    }
    this.game.renderPipeline?.hitFlash?.(Math.min(0.15 + R * 0.02, 0.4), 0xffa050);
  }

  /** Metal-hit / impact sparks: streaks fanning around `dir`. */
  sparks(p, dir = UP, o = {}) {
    const n = this._n(o.count ?? 16);
    const speed = o.speed ?? 12;
    _c.set(o.color ?? 0xffb050);
    const e = this.particles.e;
    for (let i = 0; i < n; i++) {
      coneDir(_v, dir, o.spread ?? 0.8);
      const sp = speed * rnd(0.4, 1.1);
      e.reset();
      e.x = p.x; e.y = p.y; e.z = p.z;
      e.vx = _v.x * sp; e.vy = _v.y * sp; e.vz = _v.z * sp;
      e.grav = 9.81; e.life = (o.life ?? 0.6) * rnd(0.5, 1.2);
      e.floor = o.floor ?? -1e9;
      this._spark(e, _c, (o.size ?? 0.25) * rnd(0.6, 1.3), i + 1);
      this.particles.emit();
    }
  }

  /** Surface-aware hit effect keyed by damage kind, scaled by power (100 punch .. 50 000 city smash). */
  impact(p, normal, kind = 'blunt', power = 500) {
    const n = _n.copy(normal ?? UP);
    if (n.lengthSq() < 1e-6) n.copy(UP);
    n.normalize();
    const S = THREE.MathUtils.clamp(0.5 + 0.6 * Math.log10(Math.max(power, 10) / 100), 0.3, 3);
    const floor = n.y > 0.6 ? p.y + 0.03 : -1e9;
    const e = this.particles.e;
    basis(n, _t1, _t2);
    switch (kind) {
      case 'explosive':
        this.explosion(p, 1.5 + S * 2.2);
        return;
      case 'fire': {
        this.sparks(p, n, { count: 10 * S, speed: 7 * S, spread: 1, life: 0.9, color: 0xff8030, floor });
        this.smoke(_v.copy(p).addScaledVector(n, 0.3), { count: 2 + S * 2, size: 0.8 * S, life: 2.2, rise: 1.2, color: 0x2e2b29, alpha: 0.5 });
        for (let i = 0; i < this._n(3 * S); i++) {
          e.reset();
          e.x = p.x + n.x * 0.2; e.y = p.y + n.y * 0.2; e.z = p.z + n.z * 0.2;
          e.vx = n.x * 1.5; e.vy = n.y * 1.5 + 1.5; e.vz = n.z * 1.5;
          e.mode = MODE_FIRE; e.frame = CELL.FLAME; e.frames = CELL.FLAME_N; e.fps = 20;
          e.s0 = 0.9 * S; e.s1 = 0.4 * S; e.life = rnd(0.35, 0.6); e.drag = 2; e.grav = -2;
          e.ashape = 3; e.add0 = 0.95; e.add1 = 0.6;
          this.particles.emit();
        }
        if (S > 0.5) this.decals.add(p, n, 'scorch', 0.7 * S + 0.3);
        break;
      }
      case 'ice': {
        for (let i = 0; i < this._n(10 * S); i++) {
          coneDir(_v, n, 0.9);
          const sp = rnd(3, 8) * S;
          e.reset();
          e.x = p.x; e.y = p.y; e.z = p.z;
          e.vx = _v.x * sp; e.vy = _v.y * sp; e.vz = _v.z * sp;
          e.frame = CELL.SHARD + (i % CELL.SHARD_N);
          e.s0 = e.s1 = rnd(0.12, 0.3) * S;
          e.rot = Math.random() * 6.28; e.rotV = rnd(-10, 10);
          e.grav = 9.81; e.floor = floor; e.bounce = 0.35; e.life = rnd(0.7, 1.3);
          e.r0 = 1.3; e.g0 = 1.7; e.b0 = 2.2; e.ashape = 2; e.add0 = 0.35;
          this.particles.emit();
        }
        this.smoke(_v.copy(p).addScaledVector(n, 0.3), { count: 3 + 2 * S, size: 0.9 * S, life: 1.8, rise: 0.3, color: 0xc8e6ff, alpha: 0.4 });
        if (S > 0.4) this.decals.add(p, n, 'frost', 0.9 * S + 0.5);
        break;
      }
      case 'energy': {
        _c.set(0x7fd8ff);
        e.reset();
        e.x = p.x + n.x * 0.1; e.y = p.y + n.y * 0.1; e.z = p.z + n.z * 0.1;
        e.frame = CELL.RING; e.s0 = 0.3 * S; e.s1 = 3.2 * S; e.life = 0.3;
        e.r0 = 1.2; e.g0 = 2.4; e.b0 = 3.2; e.ashape = 0;
        this.particles.emit();
        e.reset();
        e.x = p.x + n.x * 0.1; e.y = p.y + n.y * 0.1; e.z = p.z + n.z * 0.1;
        e.frame = CELL.FLARE; e.s0 = 1.6 * S; e.s1 = 0.4 * S; e.life = 0.22; e.rot = Math.random() * 3;
        e.r0 = 3; e.g0 = 3.5; e.b0 = 4; e.ashape = 0;
        this.particles.emit();
        this.sparks(p, n, { count: 10 * S, speed: 9 * S, color: 0x8fe0ff, life: 0.45, floor });
        if (S > 0.9) this.decals.add(p, n, 'scorch', 0.6 * S);
        break;
      }
      case 'electric': {
        const na = Math.max(2, Math.round((2 + S * 1.5) * (this.B.count + 0.25)));
        for (let i = 0; i < na; i++) {
          coneDir(_v, n, 1.1);
          _v2.copy(p).addScaledVector(_v, rnd(1, 2.6) * S);
          this.arc(p, _v2, { color: 0x9fd8ff, branches: 1, life: rnd(0.12, 0.25), width: 0.06 * S + 0.03 });
        }
        this.sparks(p, n, { count: 8 * S, speed: 10 * S, color: 0xbfe8ff, life: 0.35, floor });
        e.reset();
        e.x = p.x; e.y = p.y; e.z = p.z;
        e.frame = CELL.GLOW; e.s0 = 1.5 * S; e.s1 = 2.2 * S; e.life = 0.15;
        e.r0 = 1.5; e.g0 = 2.5; e.b0 = 4;
        this.particles.emit();
        if (S > 0.8) this.decals.add(p, n, 'scorch', 0.4 * S);
        break;
      }
      default: {
        // blunt / impact / anything physical: dust ring along the surface + rock chips + crack decal
        const nd = this._n(6 + 4 * S);
        for (let i = 0; i < nd; i++) {
          const a = (i / nd) * Math.PI * 2 + Math.random() * 0.5;
          const ca = Math.cos(a), sa = Math.sin(a);
          const sp = rnd(2, 4) * S;
          e.reset();
          e.x = p.x + n.x * 0.2; e.y = p.y + n.y * 0.2; e.z = p.z + n.z * 0.2;
          e.vx = (_t1.x * ca + _t2.x * sa) * sp + n.x * 0.5;
          e.vy = (_t1.y * ca + _t2.y * sa) * sp + n.y * 0.5;
          e.vz = (_t1.z * ca + _t2.z * sa) * sp + n.z * 0.5;
          e.frame = CELL.SMOKE; e.frames = CELL.SMOKE_N;
          e.s0 = 0.7 * S; e.s1 = 2.2 * S; e.rot = Math.random() * 6.28; e.rotV = rnd(-0.5, 0.5);
          e.life = rnd(1.2, 2.0) * Math.sqrt(S); e.drag = 2.2; e.grav = -0.15;
          const v = rnd(0.5, 0.62);
          e.r0 = v; e.g0 = v * 0.95; e.b0 = v * 0.88; e.a = 0.55; e.ashape = 1; e.add0 = 0;
          this.particles.emit();
        }
        const nc = this._n(6 + 6 * S);
        for (let i = 0; i < nc; i++) {
          coneDir(_v, n, 0.8);
          const sp = rnd(3, 9) * Math.sqrt(S);
          e.reset();
          e.x = p.x; e.y = p.y; e.z = p.z;
          e.vx = _v.x * sp; e.vy = _v.y * sp; e.vz = _v.z * sp;
          e.frame = CELL.SHARD + (i % CELL.SHARD_N);
          e.s0 = e.s1 = rnd(0.08, 0.22) * Math.sqrt(S);
          e.rot = Math.random() * 6.28; e.rotV = rnd(-14, 14);
          e.grav = 9.81; e.floor = floor; e.bounce = 0.3; e.life = rnd(0.9, 1.5);
          const v = rnd(0.35, 0.55);
          e.r0 = v; e.g0 = v * 0.96; e.b0 = v * 0.9; e.ashape = 2; e.add0 = 0;
          this.particles.emit();
        }
        if (S > 1.0) this.sparks(p, n, { count: 4 * S, speed: 8, life: 0.35, floor });
        if (S > 0.75) this.decals.add(p, n, S > 2.2 ? 'crater' : 'crack', 0.8 * S + 0.4);
        else this.decals.add(p, n, 'scuff', 0.6 * S + 0.3);
        if (S > 1.6) this.shockwave(p, 3 * S, 0xd8c8b0, 0.4);
      }
    }
  }

  decal(p, normal, o = {}) {
    return this.decals.add(p, normal ?? UP, o.type ?? 'scorch', o.size ?? 2, o.life);
  }

  /** Flickering branching lightning between two points. life Infinity => until stop(). */
  arc(from, to, o = {}) {
    let a = this.arcs.length >= 40 ? this.arcs.shift() : null;
    const sub = this.B.arcSub;
    const segs = 1 << sub;
    if (!a || a.pts.length < (segs + 1) * 3) {
      a = { pts: new Float32Array((segs + 1) * 3), br: [], from: new THREE.Vector3(), to: new THREE.Vector3(), col: new THREE.Color() };
      for (let i = 0; i < 3; i++) a.br.push({ pts: new Float32Array(((segs >> 1) + 1) * 3), n: 0, on: false });
    }
    a.from.copy(from);
    a.to.copy(to);
    a.col.set(o.color ?? 0x9fd8ff);
    a.branches = Math.min(o.branches ?? 2, 3);
    a.life = o.life ?? 0.2;
    a.t = 0;
    a.next = 0;
    a.segs = segs;
    a.width = o.width ?? THREE.MathUtils.clamp(a.from.distanceTo(a.to) * 0.012, 0.04, 0.3);
    a.jitter = o.jitter ?? 0.16;
    a.stopped = false;
    a.flick = 1;
    this.arcs.push(a);
    return {
      set(f, t) {
        a.from.copy(f);
        a.to.copy(t);
      },
      stop() {
        a.stopped = true;
      },
      get alive() {
        return !a.stopped && a.t < a.life;
      },
    };
  }

  _jag(out, n, ax, ay, az, bx, by, bz, amp) {
    out[0] = ax; out[1] = ay; out[2] = az;
    out[n * 3] = bx; out[n * 3 + 1] = by; out[n * 3 + 2] = bz;
    let dx = bx - ax, dy = by - ay, dz = bz - az;
    const L = Math.hypot(dx, dy, dz) || 1;
    dx /= L; dy /= L; dz /= L;
    for (let step = n; step > 1; step >>= 1) {
      const half = step >> 1;
      const d = amp * L * (step / n);
      for (let i = half; i < n; i += step) {
        const i0 = (i - half) * 3, i1 = (i + half) * 3;
        let rx = Math.random() * 2 - 1, ry = Math.random() * 2 - 1, rz = Math.random() * 2 - 1;
        const k = rx * dx + ry * dy + rz * dz;
        rx -= k * dx; ry -= k * dy; rz -= k * dz;
        out[i * 3] = (out[i0] + out[i1]) * 0.5 + rx * d;
        out[i * 3 + 1] = (out[i0 + 1] + out[i1 + 1]) * 0.5 + ry * d;
        out[i * 3 + 2] = (out[i0 + 2] + out[i1 + 2]) * 0.5 + rz * d;
      }
    }
  }

  /**
   * Ribbon trail following a moving point. target: Object3D (world position), function(out)->Vector3, or a
   * live Vector3. style: 'energy' (hot core), 'wisp' (noisy additive), 'smoke' (alpha-blended).
   */
  trail(target, o = {}) {
    const N = Math.max(8, Math.min(o.points ?? this.B.trailPts, 200));
    const tr = {
      target,
      col: new THREE.Color(o.color ?? 0x88ccff),
      width: o.width ?? 0.5,
      length: o.length ?? 12,
      life: o.life ?? 0.35,
      style: o.style === 'smoke' ? 2 : o.style === 'wisp' ? 1 : 0,
      alpha: o.alpha ?? 1,
      N,
      pts: new Float32Array(N * 3),
      age: new Float32Array(N),
      head: 0,
      count: 0,
      stopped: false,
      dead: false,
      p: new THREE.Vector3(),
    };
    tr.minSeg = tr.length / (N - 2);
    this.trails.push(tr);
    return {
      stop() {
        tr.stopped = true;
      },
      setColor(c) {
        tr.col.set(c);
      },
      setWidth(w) {
        tr.width = w;
      },
      get alive() {
        return !tr.dead;
      },
    };
  }

  _trailPos(tr) {
    const t = tr.target;
    if (!t) return null;
    if (t.isObject3D) return t.getWorldPosition(tr.p);
    if (typeof t === 'function') {
      const r = t(tr.p);
      return r ? (r !== tr.p ? tr.p.copy(r) : tr.p) : null;
    }
    if (t.isVector3) return tr.p.copy(t);
    return null;
  }

  // ============================================================ auto impacts from damage events
  _onDamage(info) {
    if (!info || info.noFx) return;
    if (this._impactsThisFrame >= this.B.impacts) return;
    const c = info.center;
    if (!c) return;
    const kind = info.kind ?? 'blunt';
    if (kind === 'debris' || kind === 'chunk') return; // structural fallout already has its own fx
    // dedupe repeated ticks at the same spot (beams etc.)
    const r = Math.max(1, (info.radius ?? 1) * 0.5);
    for (const x of this._recent) {
      if (x.k === kind && this.time - x.t < 0.1 && (x.x - c.x) ** 2 + (x.y - c.y) ** 2 + (x.z - c.z) ** 2 < r * r) return;
    }
    const slot = this._recent[this._recentI];
    this._recentI = (this._recentI + 1) % this._recent.length;
    slot.x = c.x; slot.y = c.y; slot.z = c.z; slot.t = this.time; slot.k = kind;
    this._impactsThisFrame++;
    if (info.normal) _v.copy(info.normal);
    else if (info.direction && info.direction.lengthSq?.() > 1e-6) _v.copy(info.direction).negate().normalize();
    else _v.copy(UP);
    try {
      this.impact(c, _v, kind, info.power ?? 500);
    } catch (err) {
      console.warn('fx.impact failed', err);
    }
  }

  // ============================================================ update
  update(dt) {
    this.time += dt;
    this._time.value = this.time;
    this._impactsThisFrame = 0;
    const game = this.game;
    const cam = game.camera;

    // fire / emitters
    for (let i = this.emitters.length - 1; i >= 0; i--) {
      const em = this.emitters[i];
      em.t += dt;
      if (em.stopped || em.t >= em.life) {
        this.emitters.splice(i, 1);
        continue;
      }
      this._fireEmit(em, dt);
    }

    // soft particles: only when the pipeline actually renders a SOFT layer after a depth copy
    const rp = game.renderPipeline;
    let depth = null;
    if (this.B.soft && rp && rp.enabled !== false && !rp.failed && rp.sceneRT && rp.SOFT_LAYER != null) {
      depth = rp.depthTexture ?? null;
      if (depth) _res.set(rp.sceneRT.width, rp.sceneRT.height);
    }
    const pm = this.particles.mesh;
    const layer = depth ? rp.SOFT_LAYER : 0;
    if (pm.layers.mask !== 1 << layer) pm.layers.set(layer);
    this.particles.update(dt, cam, depth, depth ? _res : null);
    this.decals.update(dt);

    // ribbons: trails + arcs -> one buffer
    const rb = this.ribbons;
    rb.begin(cam);
    const P = this._rp, W = this._rw, A = this._ra;
    for (let i = this.trails.length - 1; i >= 0; i--) {
      const tr = this.trails[i];
      for (let k = 0; k < tr.count; k++) tr.age[(tr.head - k + tr.N) % tr.N] += dt;
      if (!tr.stopped) {
        const p = this._trailPos(tr);
        if (p) {
          if (tr.count < 2) {
            tr.head = (tr.head + (tr.count ? 1 : 0)) % tr.N;
            const o = tr.head * 3;
            tr.pts[o] = p.x; tr.pts[o + 1] = p.y; tr.pts[o + 2] = p.z;
            tr.age[tr.head] = 0;
            tr.count++;
          } else {
            const pv = ((tr.head - 1 + tr.N) % tr.N) * 3;
            const d = Math.hypot(p.x - tr.pts[pv], p.y - tr.pts[pv + 1], p.z - tr.pts[pv + 2]);
            if (d > tr.minSeg) {
              tr.head = (tr.head + 1) % tr.N;
              tr.count = Math.min(tr.count + 1, tr.N);
            }
            const o = tr.head * 3;
            tr.pts[o] = p.x; tr.pts[o + 1] = p.y; tr.pts[o + 2] = p.z;
            tr.age[tr.head] = 0;
          }
        }
      }
      // drop expired tail
      while (tr.count > 0 && tr.age[(tr.head - tr.count + 1 + tr.N) % tr.N] > tr.life) tr.count--;
      if (tr.stopped && tr.count < 2) {
        tr.dead = true;
        this.trails.splice(i, 1);
        continue;
      }
      // build newest->oldest, clipped to length
      let n = 0, len = 0;
      for (let k = 0; k < tr.count && n < 256; k++) {
        const idx = ((tr.head - k + tr.N) % tr.N) * 3;
        if (n > 0) {
          len += Math.hypot(tr.pts[idx] - P[(n - 1) * 3], tr.pts[idx + 1] - P[(n - 1) * 3 + 1], tr.pts[idx + 2] - P[(n - 1) * 3 + 2]);
          if (len > tr.length) break;
        }
        P[n * 3] = tr.pts[idx]; P[n * 3 + 1] = tr.pts[idx + 1]; P[n * 3 + 2] = tr.pts[idx + 2];
        const ag = 1 - tr.age[(tr.head - k + tr.N) % tr.N] / tr.life;
        A[n] = Math.max(0, ag) * tr.alpha;
        n++;
      }
      for (let k = 0; k < n; k++) {
        const f = n > 1 ? k / (n - 1) : 0;
        W[k] = tr.width * Math.pow(1 - f, 0.6) * (tr.style === 2 ? 0.6 + 1.6 * f : 1) + 0.001;
        A[k] *= 1 - f * f * 0.5;
      }
      const c = tr.col;
      const mul = tr.style === 2 ? 1 : 1.8;
      rb.strip(P, n, W, A, c.r * mul, c.g * mul, c.b * mul, tr.style, -this.time * 4);
    }
    for (let i = this.arcs.length - 1; i >= 0; i--) {
      const a = this.arcs[i];
      a.t += dt;
      if (a.stopped || a.t >= a.life) {
        this.arcs.splice(i, 1);
        continue;
      }
      if (this.time >= a.next) {
        a.next = this.time + rnd(0.03, 0.06);
        a.flick = rnd(0.55, 1);
        const f = a.from, t = a.to;
        this._jag(a.pts, a.segs, f.x, f.y, f.z, t.x, t.y, t.z, a.jitter);
        for (let b = 0; b < a.br.length; b++) {
          const br = a.br[b];
          br.on = b < a.branches && Math.random() < 0.85;
          if (!br.on) continue;
          const si = 1 + Math.floor(Math.random() * (a.segs - 2));
          const o = si * 3;
          const L = f.distanceTo(t) * rnd(0.2, 0.4);
          coneDir(_v, _v2.subVectors(t, f).normalize(), 1.2);
          br.n = a.segs >> 1;
          this._jag(br.pts, br.n, a.pts[o], a.pts[o + 1], a.pts[o + 2], a.pts[o] + _v.x * L, a.pts[o + 1] + _v.y * L, a.pts[o + 2] + _v.z * L, a.jitter * 1.2);
        }
      }
      const k = Number.isFinite(a.life) ? 1 - a.t / a.life : 1;
      const al = Math.min(1, k * 2) * a.flick;
      const c = a.col;
      for (let j = 0; j <= a.segs; j++) {
        W[j] = a.width * (0.7 + 0.3 * Math.sin((j / a.segs) * Math.PI));
        A[j] = al;
      }
      rb.strip(a.pts, a.segs + 1, W, A, c.r * 2, c.g * 2, c.b * 2, 0);
      for (const br of a.br) {
        if (!br.on) continue;
        for (let j = 0; j <= br.n; j++) {
          W[j] = a.width * 0.6 * (1 - j / br.n) + 0.005;
          A[j] = al * 0.8;
        }
        rb.strip(br.pts, br.n + 1, W, A, c.r * 1.6, c.g * 1.6, c.b * 1.6, 0);
      }
    }
    rb.end(this.time);

    // rings
    for (const r of this.rings) {
      if (!r.mesh.visible) continue;
      r.t += dt;
      const k = r.t / r.life;
      if (k >= 1) {
        r.mesh.visible = false;
        continue;
      }
      const s = r.radius * (0.1 + 0.9 * Math.sqrt(k));
      r.mesh.scale.set(s, 1, s);
      r.mesh.material.opacity = (1 - k) * (1 - k);
    }
    for (const l of this.lights) {
      if (!l.light.visible) continue;
      l.t += dt;
      const k = l.t / l.life;
      if (k >= 1) {
        l.light.visible = false;
        l.light.intensity = 0;
        continue;
      }
      l.light.intensity = l.intensity * (1 - k) * (1 - k);
    }
    for (let i = this.tracers.length - 1; i >= 0; i--) {
      const t = this.tracers[i];
      t.t += dt;
      if (t.t >= t.life) {
        t.b.visible = false;
        this.tracers.splice(i, 1);
        if (this.tracerPool.length < 24) this.tracerPool.push(t.b);
        else t.b.dispose();
      } else {
        const k = t.t / t.life;
        const w = t.width * (1 - k * 0.7);
        t.b.mesh.scale.x = t.b.mesh.scale.y = Math.max(w, 0.001);
        t.b.mesh.material.opacity = 0.9 * (1 - k);
      }
    }
    if (this.shakeTime > 0) {
      this.shakeTime -= dt;
      if (this.shakeTime <= 0) this.shakeAmt = 0;
    }
  }

  dispose() {
    this._offDamage?.();
    this.particles.dispose();
    this.decals.dispose();
    this.ribbons.dispose();
  }
}

