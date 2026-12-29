import * as THREE from 'three';
import { modelQuality } from './HeroModel.js';

/**
 * Procedural secondary motion for whichever hero is active (Characters & Animation, Team 2).
 *
 *   game.heroMotion = new HeroMotion(game)
 *   heroMotion.update(hero, dt)   real-time dt, called right after hero.update(dt) every frame
 *   heroMotion.reset(hero)        called on hero spawn/swap (via 'hero:spawned')
 *
 * Never touches the physics body, hero.position or model.group. It only writes:
 *   - model.parts.root (lean into acceleration, banking, squash & stretch) — owned entirely by this class
 *   - small additive offsets on rig pivots (limb follow-through, pelvis twist + bob, landing crouch,
 *     anticipation coil). Offsets are removed again right before the model's own animate() runs next frame,
 *     so the power code's poses always start from their own values and nothing drifts.
 *   - Paragon's cape: a verlet cloth (rows x cols particles) driven by velocity, gravity and game.weather.wind,
 *     written into the cape ribbon mesh every frame.
 * Reads (never writes) power state for anticipation: Paragon dive/stomp, Titan leap/slam/catastrophe, Vanguard beam charge.
 */
const AX = ['x', 'y', 'z'];
const _a = new THREE.Vector3();
const _c = new THREE.Vector3();
const _e = new THREE.Euler();
const _q = new THREE.Quaternion();
const clamp = THREE.MathUtils.clamp;
/** cape quadratic drag coefficient (1/m): ~15° in a 3 m/s breeze, near-horizontal at sprint speed */
const DRAG = 0.2;
/** cape shape-memory spring toward its draped rest pose (1/s²) */
const REST_PULL = 8;
const DEFAULT_PROFILE = { lean: 1, bank: 1, squash: 1, limbLag: 1, bob: 1, twist: 1 };

class Spring {
  constructor(k, c) {
    this.k = k;
    this.c = c;
    this.x = 0;
    this.v = 0;
  }
  step(target, dt) {
    // semi-implicit Euler, sub-stepped for stability at low frame rates
    const n = dt > 1 / 45 ? 2 : 1;
    const h = dt / n;
    for (let i = 0; i < n; i++) {
      this.v += ((target - this.x) * this.k - this.v * this.c) * h;
      this.x += this.v * h;
    }
    if (!Number.isFinite(this.x)) this.x = this.v = 0;
    return this.x;
  }
  reset() {
    this.x = this.v = 0;
  }
}

export class HeroMotion {
  constructor(game) {
    this.game = game;
    modelQuality.value = game.quality ?? 'high';
    this.hero = null;
    this.model = null;
    this.offs = [];
    this.nOffs = 0;
    this.prevVel = new THREE.Vector3();
    this.acc = new THREE.Vector3();
    this.sPitch = new Spring(70, 11);
    this.sRoll = new Spring(70, 11);
    this.sSq = new Spring(260, 12);
    this.sArmX = new Spring(90, 8);
    this.sFore = new Spring(60, 7);
    this.sArmZ = new Spring(80, 8);
    this.sFlare = new Spring(120, 10);
    this.sNeck = new Spring(110, 12);
    this.springs = [this.sPitch, this.sRoll, this.sSq, this.sArmX, this.sFore, this.sArmZ, this.sFlare, this.sNeck];
    this.pivotY = 0;
    this.dip = 0;
    this.dipT = 0;
    this.coil = 0;
    this.coilPeak = 0;
    this.lunge = 0;
    this.t = 0;
    this.cape = null;
    game.events.on('hero:spawned', ({ hero }) => this.reset(hero));
    game.events.on('hero:land', (e) => this._onLand(e?.speed ?? 0));
    game.events.on('hero:jump', () => this._onJump());
  }

  reset(hero) {
    this._undo();
    modelQuality.value = this.game.quality ?? modelQuality.value;
    this.hero = hero ?? null;
    const model = hero?.model ?? null;
    this.model = model;
    for (const s of this.springs) s.reset();
    this.acc.set(0, 0, 0);
    if (hero) this.prevVel.copy(hero.velocity);
    this.dip = this.dipT = this.coil = this.coilPeak = this.lunge = 0;
    this.pivotY = 0;
    this.cape = null;
    if (!model) return;
    if (!model.__motionHook && typeof model.animate === 'function') {
      // strip last frame's secondary offsets before the model (and its power) animate from their own state
      const orig = model.animate;
      const self = this;
      model.animate = function (dt, s) {
        if (self.model === this) self._undo();
        return orig.call(this, dt, s);
      };
      model.__motionHook = true;
    }
    if (model.capeSpec && model.cape) {
      this.cape = new CapeSim(model, this.game);
      model.capeDriven = true;
    }
  }

  // ------------------------------------------------------------------ offsets
  _add(o, k, v) {
    if (!o || !v || !Number.isFinite(v)) return;
    let e = this.offs[this.nOffs];
    if (!e) e = this.offs[this.nOffs] = { o: null, k: 0, v: 0 };
    this.nOffs++;
    e.o = o;
    e.k = k;
    e.v = v;
    if (k === 3) o.position.y += v;
    else o.rotation[AX[k]] += v;
  }
  _undo() {
    for (let i = this.nOffs - 1; i >= 0; i--) {
      const e = this.offs[i];
      if (e.k === 3) e.o.position.y -= e.v;
      else e.o.rotation[AX[e.k]] -= e.v;
      e.o = null;
    }
    this.nOffs = 0;
  }

  // ------------------------------------------------------------------ events
  _onLand(impact) {
    if (!this.model) return;
    const prof = this.model.motionProfile ?? DEFAULT_PROFILE;
    if (impact < 2.5) return;
    const amt = clamp((impact - 2.5) / 22, 0, 1);
    this.sSq.v -= Math.min(impact * 0.09, 2.6) * prof.squash;
    if (!(this.model.vg?.land > 0)) this.dipT = Math.max(this.dipT, amt);
    this.sArmX.v -= amt * 7 * prof.limbLag; // arms carry on downward/forward through the impact
    this.sFlare.v += amt * 6 * prof.limbLag;
    this.sNeck.v += amt * 4;
  }
  _onJump() {
    if (!this.model) return;
    const prof = this.model.motionProfile ?? DEFAULT_PROFILE;
    this.sSq.v += 2.4 * prof.squash; // take-off stretch
    this.sArmX.v -= 3 * prof.limbLag;
  }

  /** Read-only peek at the power set for wind-up states: returns coil 0..1 (and sets this.lunge). */
  _windup(hero) {
    let c = 0;
    let lunge = 0;
    try {
      const ps = hero.powerSet;
      if (ps) {
        if (ps.dive?.phase === 'charge') c = 0.85;
        if (ps.stomp && !ps.stomp.done && ps.stomp.t < 0.22) c = Math.max(c, 0.7);
        if (ps.pending) lunge = 0.28;
        if (ps.leap?.phase === 'charge') {
          const lc = Number(ps.leapCharge);
          c = Math.max(c, 0.45 + 0.55 * clamp(Number.isFinite(lc) ? lc : 0.5, 0, 1));
        }
        const at = ps.attack;
        if (at && typeof at.t === 'number' && at.t < (at.hitAt ?? 0)) c = Math.max(c, at.type === 'slam' ? 0.55 : at.type === 'club' ? 0.3 : 0.15);
        if (ps.cata?.phase === 'roar') c = Math.max(c, 0.55);
        if (ps.clap && ps.clap.t < 0.16) c = Math.max(c, 0.35);
      }
      const vg = hero.model?.vg;
      if (vg && vg.charge > 0 && !(vg.beam > 0)) c = Math.max(c, 0.4 * vg.charge);
    } catch {
      /* power state is optional */
    }
    this.lunge = lunge;
    return c;
  }

  update(hero, dt) {
    if (!hero?.model) return;
    if (hero !== this.hero || hero.model !== this.model) this.reset(hero);
    this._undo();
    if (!(dt > 0)) return;
    dt = Math.min(dt, 1 / 20);
    this.t += dt;
    const m = this.model;
    const P = m.parts;
    const root = P?.root;
    if (!root) return;
    const prof = m.motionProfile ?? DEFAULT_PROFILE;
    const decay = 1 - Math.exp(-dt * 6);

    if (!hero.alive) {
      root.position.multiplyScalar(1 - decay);
      root.quaternion.slerp(_q.identity(), decay);
      root.scale.lerp(_c.set(1, 1, 1), decay);
      this.cape?.update(dt, hero, m);
      return;
    }

    // ---- acceleration in model space
    const v = hero.velocity;
    _a.subVectors(v, this.prevVel).divideScalar(dt);
    this.prevVel.copy(v);
    if (!Number.isFinite(_a.x + _a.y + _a.z)) _a.set(0, 0, 0);
    if (_a.lengthSq() > 160000) _a.setLength(400);
    this.acc.lerp(_a, 1 - Math.exp(-dt * 12));
    const yaw = m.group.rotation.y;
    const sy = Math.sin(yaw),
      cy = Math.cos(yaw);
    const aF = this.acc.x * sy + this.acc.z * cy;
    const aR = this.acc.x * cy - this.acc.z * sy;
    const speed = Math.hypot(v.x, v.z);
    const fly = !!hero.flying;
    const gnd = !!hero.grounded && !fly;

    // ---- anticipation / wind-up
    const coilT = this._windup(hero);
    const prevCoil = this.coil;
    this.coil += (coilT - this.coil) * (1 - Math.exp(-dt * (coilT > this.coil ? 14 : 22)));
    this.coilPeak = coilT > 0.05 ? Math.max(this.coilPeak, this.coil) : this.coilPeak;
    if (coilT < 0.05 && prevCoil > 0.2 && this.coilPeak > 0.2) {
      // release: snap into a stretch and fling the arms (follow-through)
      this.sSq.v += 3.2 * this.coilPeak * prof.squash;
      this.sArmX.v -= 4 * this.coilPeak * prof.limbLag;
      this.coilPeak = 0;
    }
    const coil = this.coil;

    // ---- lean into acceleration / bank into turns (root rotates about the feet on the ground, the hips in the air)
    let pitchT, rollT;
    if (fly) {
      pitchT = clamp(aF * 0.006, -0.25, 0.3);
      rollT = clamp(-aR * 0.022, -0.65, 0.65) * prof.bank;
    } else if (gnd) {
      pitchT = clamp(aF * 0.016, -0.22, 0.28) * prof.lean;
      rollT = clamp(-aR * 0.018, -0.32, 0.32) * prof.bank;
    } else {
      pitchT = clamp(aF * 0.008, -0.15, 0.15) * prof.lean;
      rollT = clamp(-aR * 0.01, -0.2, 0.2) * prof.bank;
    }
    pitchT += this.lunge;
    if (m.skin && gnd) pitchT *= 0.45; // library clips already lean into runs and punches
    const pitch = this.sPitch.step(pitchT, dt);
    const roll = this.sRoll.step(rollT, dt);

    // ---- squash & stretch
    let sqT = 0;
    if (!gnd && !fly) sqT = clamp(Math.abs(v.y) * 0.004, 0, 0.06) * prof.squash;
    sqT -= coil * 0.1 * prof.squash;
    const sq = clamp(this.sSq.step(sqT, dt), -0.28, 0.3);

    this.pivotY += ((gnd ? 0 : 0.95) - this.pivotY) * decay;
    const syc = 1 + sq;
    const sxz = 1 / Math.sqrt(syc);
    _e.set(pitch, 0, roll);
    _q.setFromEuler(_e);
    root.quaternion.copy(_q);
    root.scale.set(sxz, syc, sxz);
    _c.set(0, this.pivotY * syc, 0).applyQuaternion(_q);
    root.position.set(-_c.x, this.pivotY - _c.y, -_c.z);

    // ---- limb follow-through / overlap (springs lag behind body acceleration)
    const lag = prof.limbLag * (fly ? 0.5 : 1);
    const armX = this.sArmX.step(clamp(aF * 0.01, -0.45, 0.45) * lag, dt);
    const fore = this.sFore.step(armX * 0.8, dt);
    const armZ = this.sArmZ.step(clamp(-aR * 0.009, -0.4, 0.4) * lag, dt);
    const flare = this.sFlare.step(0, dt);
    const neck = this.sNeck.step(clamp(-aF * 0.004, -0.25, 0.25), dt);
    this._add(P.armL, 0, armX);
    this._add(P.armR, 0, armX);
    this._add(P.foreL, 0, fore * 0.7);
    this._add(P.foreR, 0, fore * 0.7);
    this._add(P.armL, 2, armZ - flare);
    this._add(P.armR, 2, armZ + flare);
    this._add(P.neck, 0, neck);

    // ---- gait extras: pelvis twist with shoulder counter-rotation, vertical bob, idle breathing
    if (gnd) {
      const ph = m.phase ?? 0;
      const moving = Math.min(speed / 2, 1);
      if (moving > 0.02 && !m.skin) {
        const run = THREE.MathUtils.smoothstep(speed, 2.5, 6);
        const amp = (0.012 + 0.03 * run) * moving * prof.bob;
        this._add(P.hips, 3, amp * Math.cos(2 * ph) * (1 - 2 * run));
        const tw = -Math.sin(ph) * 0.11 * Math.min(speed / 5, 1) * prof.twist;
        this._add(P.hips, 1, tw);
        this._add(P.torso, 1, -1.7 * tw);
        this._add(P.hips, 2, Math.sin(ph) * 0.035 * moving * prof.twist);
      } else {
        const br = Math.sin(this.t * 2.1) * 0.5 + 0.5;
        this._add(P.armL, 2, -0.035 * br);
        this._add(P.armR, 2, 0.035 * br);
        this._add(P.neck, 0, -0.02 * br);
        this._add(P.hips, 3, 0.004 * br);
      }
    }

    // ---- landing crouch + anticipation coil (knees bend; the foot planting below drops the hips)
    this.dipT *= Math.exp(-dt * 4.5);
    this.dip += (this.dipT - this.dip) * (1 - Math.exp(-dt * 28));
    if (gnd) {
      const a = clamp(this.dip * 0.55 + coil * 0.45, 0, 0.75);
      if (a > 0.002) {
        this._add(P.legL, 0, -a);
        this._add(P.legR, 0, -a);
        this._add(P.shinL, 0, 2 * a);
        this._add(P.shinR, 0, 2 * a);
        this._add(P.torso, 0, a * 0.45);
        this._add(P.armL, 0, -a * 0.3);
        this._add(P.armR, 0, -a * 0.3);
      }
      this._plantFeet(m, P, speed);
    } else if (coil > 0.02) {
      // airborne wind-up: tuck
      this._add(P.legL, 0, -coil * 0.55);
      this._add(P.legR, 0, -coil * 0.4);
      this._add(P.shinL, 0, coil * 1.0);
      this._add(P.shinR, 0, coil * 0.8);
    }

    this.cape?.update(dt, hero, m);
  }

  /**
   * Foot planting: with the final leg angles (pose + gait + crouch), drop the hips until the lower sole touches the
   * ground again, so crouches, wind-ups and kneeling poses don't leave the hero floating. Full strength when standing,
   * eased off while running (a run cycle is allowed some flight phase).
   */
  _plantFeet(m, P, speed) {
    if (m.vg?.land > 0) return; // Vanguard's kneel sets its own hip height
    const E0 = m.gait?.legLen ?? 0.93;
    const thigh = Math.abs(P.shinL.position.y) || 0.45;
    const shin = Math.max(E0 - thigh, 0.1);
    const hx = P.hips.rotation.x;
    const ext = (leg, sh) => thigh * Math.cos(hx + leg.rotation.x) + shin * Math.cos(hx + leg.rotation.x + sh.rotation.x);
    const reach = Math.max(ext(P.legL, P.shinL), ext(P.legR, P.shinR));
    const drop = clamp(E0 - reach, 0, 0.7 * E0);
    const w = speed < 1.5 ? 1 : Math.max(0.25, 1 - ((speed - 1.5) / 3.5) * 0.75);
    this._add(P.hips, 3, -drop * w);
  }
}

/**
 * Verlet cloth for a cape: (rows+1) x (cols+1) particles in world space. Top row is pinned to anchors on the torso;
 * vertical links use follow-the-leader projection (unconditionally stable at any hero speed), horizontal links only
 * resist stretching (so the cloth can fold), particles are kept outside an elliptical body volume, and air drag pulls
 * each particle toward the wind velocity, which makes the cape trail behind fast movement and stream in the weather.
 */
export class CapeSim {
  constructor(model, game) {
    this.game = game;
    const s = model.capeSpec;
    this.spec = s;
    this.R = s.rows;
    this.C = s.cols;
    this.mesh = model.cape;
    this.torso = model.capeAnchor ?? model.parts.torso;
    const n = (this.R + 1) * (this.C + 1);
    this.pos = new Float32Array(n * 3);
    this.prev = new Float32Array(n * 3);
    this.restW = new Float32Array(n * 3);
    this.anchorNow = new Float32Array((this.C + 1) * 3);
    this.anchorPrev = new Float32Array((this.C + 1) * 3);
    this.ready = false;
    this.t = 0;
    this.inv = new THREE.Matrix4();
    this.tv = new THREE.Vector3();
    this.tw = new THREE.Vector3();
    this.perp = new THREE.Vector3();
  }

  _restLocal(r, c, out) {
    const s = this.spec;
    const u = c / this.C - 0.5;
    const v = r / this.R;
    const w = s.topW + (s.botW - s.topW) * v;
    const z0 = s.anchorZ + s.wrap * (2 * u) * (2 * u) * (1 - v);
    return out.set(u * w, s.anchorY - v * s.len * 0.97, z0 - v * 0.1 - (1 - Math.abs(2 * u)) * 0.02 * v);
  }

  update(dt, hero, model) {
    if (!(dt > 0)) return;
    const R = this.R,
      C = this.C,
      W = C + 1;
    const pos = this.pos,
      prev = this.prev;
    const g = model.group;
    if (model.capeAnchor) this.torso = model.capeAnchor;
    g.updateMatrixWorld(true);
    const M = this.torso.matrixWorld;
    const scale = g.scale.x || 1;
    const seg = (this.spec.len / R) * scale;
    const tv = this.tv;
    this.t += dt;

    // anchors (top row) in world space
    for (let c = 0; c <= C; c++) {
      this._restLocal(0, c, tv).applyMatrix4(M);
      this.anchorNow[c * 3] = tv.x;
      this.anchorNow[c * 3 + 1] = tv.y;
      this.anchorNow[c * 3 + 2] = tv.z;
    }
    const jump = this.ready ? Math.hypot(this.anchorNow[0] - this.anchorPrev[0], this.anchorNow[1] - this.anchorPrev[1], this.anchorNow[2] - this.anchorPrev[2]) : 0;
    if (!this.ready || jump > 12 || !Number.isFinite(jump)) {
      for (let r = 0; r <= R; r++)
        for (let c = 0; c <= C; c++) {
          this._restLocal(r, c, tv).applyMatrix4(M);
          const i = (r * W + c) * 3;
          pos[i] = prev[i] = tv.x;
          pos[i + 1] = prev[i + 1] = tv.y;
          pos[i + 2] = prev[i + 2] = tv.z;
        }
      this.anchorPrev.set(this.anchorNow);
      this.ready = true;
    }

    // wind: weather wind with gusts; flutter grows with relative airspeed
    const wind = this.game.weather?.wind;
    const gust = 1 + 0.12 * Math.sin(this.t * 1.3) + 0.08 * Math.sin(this.t * 3.7 + 1.1); // weather already gusts; just a little life
    const wx = (wind?.x ?? 0) * gust,
      wy = (wind?.y ?? 0) * gust,
      wz = (wind?.z ?? 0) * gust;
    const hv = hero.velocity;
    const relx = wx - hv.x,
      rely = wy - hv.y,
      relz = wz - hv.z;
    const rel = Math.hypot(relx, rely, relz);
    const perp = this.perp.set(relz, 0, -relx);
    if (perp.lengthSq() > 1e-6) perp.normalize();
    else perp.set(1, 0, 0);

    // rest shape in world space: a gentle shape-memory pull keeps the cape draped behind the hero when air is calm
    const restW = this.restW;
    for (let r = 1; r <= R; r++)
      for (let c = 0; c <= C; c++) {
        this._restLocal(r, c, tv).applyMatrix4(M);
        const i = (r * W + c) * 3;
        restW[i] = tv.x;
        restW[i + 1] = tv.y;
        restW[i + 2] = tv.z;
      }
    this.inv.copy(M).invert();
    const low = this.game.quality === 'low';
    const iters = low ? 2 : 4;
    const steps = clamp(Math.ceil(dt * 60 - 0.01), 1, low ? 2 : 3);
    const h = dt / steps;
    const flutterAcc = Math.min(0.15 * rel * rel, 60); // m/s², flapping grows with airspeed²
    for (let st = 0; st < steps; st++) {
      const alpha = (st + 1) / steps;
      // pinned row, interpolated across sub-steps so a fast hero doesn't tear the cape
      for (let c = 0; c <= C; c++) {
        const i = c * 3;
        for (let k = 0; k < 3; k++) {
          pos[i + k] = prev[i + k] = this.anchorPrev[i + k] + (this.anchorNow[i + k] - this.anchorPrev[i + k]) * alpha;
        }
      }
      const tt = this.t - dt + h * (st + 1);
      // integrate free particles
      for (let r = 1; r <= R; r++) {
        const fr = r / R;
        const cd = DRAG * (0.9 + 0.2 * fr);
        const fl = flutterAcc * fr * h * h;
        const kr = REST_PULL * (1 - 0.5 * fr) * h * h;
        for (let c = 0; c <= C; c++) {
          const i = (r * W + c) * 3;
          let vx = (pos[i] - prev[i]) * 0.996;
          let vy = (pos[i + 1] - prev[i + 1]) * 0.996;
          let vz = (pos[i + 2] - prev[i + 2]) * 0.996;
          // quadratic air drag toward the wind velocity: a breeze stirs the cape, a sprint streams it out
          const rx = wx * h - vx,
            ry = wy * h - vy,
            rz = wz * h - vz;
          const kd = Math.min(cd * (Math.hypot(rx, ry, rz) / h) * h + 0.6 * h, 0.9);
          vx += rx * kd;
          vy += ry * kd - 9.81 * h * h;
          vz += rz * kd;
          const n1 = Math.sin(tt * 15 + r * 1.3 + c * 0.9) * fl;
          const n2 = Math.sin(tt * 11.3 - r * 0.7 + c * 1.7) * fl * 0.6;
          vx += perp.x * n1 + (restW[i] - pos[i]) * kr;
          vz += perp.z * n1 + (restW[i + 2] - pos[i + 2]) * kr;
          vy += n2 + (restW[i + 1] - pos[i + 1]) * kr;
          prev[i] = pos[i];
          prev[i + 1] = pos[i + 1];
          prev[i + 2] = pos[i + 2];
          pos[i] += vx;
          pos[i + 1] += vy;
          pos[i + 2] += vz;
        }
      }
      for (let it = 0; it < iters; it++) {
        this._links(seg, scale);
        this._collide();
      }
      this._clampLength(seg * 1.03);
    }
    this.anchorPrev.set(this.anchorNow);

    // write into the ribbon mesh (local to the cape's parent space)
    const mesh = this.mesh;
    mesh.updateMatrixWorld();
    this.inv.copy(mesh.matrixWorld).invert();
    const arr = mesh.geometry.attributes.position.array;
    const n = (R + 1) * W;
    for (let i = 0; i < n; i++) {
      tv.set(pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]).applyMatrix4(this.inv);
      arr[i * 3] = tv.x;
      arr[i * 3 + 1] = tv.y;
      arr[i * 3 + 2] = tv.z;
    }
    mesh.geometry.attributes.position.needsUpdate = true;
    mesh.geometry.computeVertexNormals();
  }

  /** Gauss-Seidel distance constraints: vertical links (top row pinned), horizontal links resist stretch only. */
  _links(seg, scale) {
    const pos = this.pos;
    const R = this.R,
      W = this.C + 1;
    const sp = this.spec;
    for (let r = 1; r <= R; r++) {
      const wj = r === 1 ? 0 : 0.5; // share of the correction taken by the particle above (pinned row takes none)
      for (let c = 0; c < W; c++) {
        const i = (r * W + c) * 3,
          j = ((r - 1) * W + c) * 3;
        const dx = pos[i] - pos[j],
          dy = pos[i + 1] - pos[j + 1],
          dz = pos[i + 2] - pos[j + 2];
        const d = Math.hypot(dx, dy, dz);
        if (d < 1e-7) continue;
        const k = (d - seg) / d;
        const ki = k * (1 - wj),
          kj = k * wj;
        pos[i] -= dx * ki;
        pos[i + 1] -= dy * ki;
        pos[i + 2] -= dz * ki;
        pos[j] += dx * kj;
        pos[j + 1] += dy * kj;
        pos[j + 2] += dz * kj;
      }
      const rest = ((sp.topW + (sp.botW - sp.topW) * (r / R)) * scale) / this.C;
      for (let c = 0; c < this.C; c++) {
        const a = (r * W + c) * 3,
          b = a + 3;
        const dx = pos[b] - pos[a],
          dy = pos[b + 1] - pos[a + 1],
          dz = pos[b + 2] - pos[a + 2];
        const d = Math.hypot(dx, dy, dz);
        if (d > rest && d > 1e-7) {
          const k = ((d - rest) / d) * 0.5;
          pos[a] += dx * k;
          pos[a + 1] += dy * k;
          pos[a + 2] += dz * k;
          pos[b] -= dx * k;
          pos[b + 1] -= dy * k;
          pos[b + 2] -= dz * k;
        }
      }
    }
  }

  /** Final top-down length clamp (follow-the-leader) so a fast hero never stretches the cape; carries no velocity. */
  _clampLength(maxSeg) {
    const pos = this.pos,
      prev = this.prev;
    const W = this.C + 1;
    for (let r = 1; r <= this.R; r++) {
      for (let c = 0; c < W; c++) {
        const i = (r * W + c) * 3,
          j = ((r - 1) * W + c) * 3;
        const dx = pos[i] - pos[j],
          dy = pos[i + 1] - pos[j + 1],
          dz = pos[i + 2] - pos[j + 2];
        const d = Math.hypot(dx, dy, dz);
        if (d <= maxSeg) continue;
        const f = maxSeg / d;
        const nx = pos[j] + dx * f,
          ny = pos[j + 1] + dy * f,
          nz = pos[j + 2] + dz * f;
        prev[i] += nx - pos[i];
        prev[i + 1] += ny - pos[i + 1];
        prev[i + 2] += nz - pos[i + 2];
        pos[i] = nx;
        pos[i + 1] = ny;
        pos[i + 2] = nz;
      }
    }
  }

  _collide() {
    const pos = this.pos,
      prev = this.prev;
    const inv = this.inv; // world -> torso-local
    const M = this.torso.matrixWorld;
    const tv = this.tv;
    const W = this.C + 1;
    const s = this.spec;
    const a0 = s.bodyX ?? 0.27,
      b0 = s.bodyZ ?? 0.17;
    for (let r = 1; r <= this.R; r++) {
      for (let c = 0; c < W; c++) {
        const i = (r * W + c) * 3;
        tv.set(pos[i], pos[i + 1], pos[i + 2]).applyMatrix4(inv);
        if (tv.y > 0.74 || tv.y < -0.9) continue;
        const a = a0;
        const b = b0 + Math.max(0, -(tv.y + 0.05)) * 0.22;
        const ex = tv.x / a,
          ez = tv.z / b;
        const d2 = ex * ex + ez * ez;
        if (d2 >= 1) continue;
        if (d2 < 1e-5) tv.z = -b;
        else {
          const f = 1 / Math.sqrt(d2);
          tv.x *= f;
          tv.z *= f;
        }
        tv.applyMatrix4(M);
        // move prev by the same amount: a contact pushes the cloth out without launching it (no energy gain)
        prev[i] += tv.x - pos[i];
        prev[i + 1] += tv.y - pos[i + 1];
        prev[i + 2] += tv.z - pos[i + 2];
        pos[i] = tv.x;
        pos[i + 1] = tv.y;
        pos[i + 2] = tv.z;
      }
    }
  }
}
