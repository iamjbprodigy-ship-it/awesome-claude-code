import * as THREE from 'three';
import { G } from './Physics.js';

/**
 * Third-person orbit camera that follows game.hero.
 *   rig.yaw / rig.pitch      radians; hero movement is relative to yaw
 *   rig.distance             desired boom length (powers may change it, e.g. zoom out when flying fast)
 *   rig.fovKick              extra FOV in degrees added on top of base (speed effect); decays automatically
 *   rig.invertY              invert vertical look (mouse + touch)
 *   rig.aimDirection(out)    world-space direction the crosshair points at
 *   rig.aimPoint(maxDist)    raycast from camera through crosshair -> world point (for beams, punches, throws)
 *
 * Game feel (Game-Feel owner):
 *   rig.punch(dir, strength)     brief positional kick along `dir` (springs back). strength ~0.2..1.5
 *   rig.microShake(amt, dur)     high-frequency rotational jitter (hit confirmation), amt 0..2
 *   rig.aimAssist                touch only: gently pulls yaw toward the nearest enemy near the crosshair while attacking
 *   rig.autoRecenter             touch only: swing behind the hero after RECENTER_DELAY s without look input
 *   Follow uses velocity feed-forward (no trailing at 250 m/s) + look-ahead in the move direction, pulls back and
 *   widens FOV with speed, sits lower for big heroes (hero.scale > 1.2) on the ground, and kicks on big impacts.
 */
const _off = new THREE.Vector3();
const _tgt = new THREE.Vector3();
const _dir = new THREE.Vector3();
const _v = new THREE.Vector3();
const _lead = new THREE.Vector3();

const RECENTER_DELAY = 2.0; // s without look input before the touch camera swings behind the hero
const ASSIST_CONE = 0.22; // rad (~12.6°) around the crosshair
const ASSIST_RATE = 0.9; // rad/s max nudge

const wrap = (a) => Math.atan2(Math.sin(a), Math.cos(a));
const clamp = THREE.MathUtils.clamp;

export class CameraRig {
  constructor(game) {
    this.game = game;
    this.camera = game.camera;
    this.yaw = 0;
    this.pitch = -0.15;
    this.distance = 7;
    this.currentDistance = 7;
    this.height = 1.6;
    this.baseFov = 65;
    this.fovKick = 0;
    this.sensitivity = 0.0035;
    this.touchSensitivity = 0.006;
    this.invertY = false;
    this.aimAssist = true;
    this.autoRecenter = true;
    this.target = new THREE.Vector3();

    // feel state
    this.heroVelocity = new THREE.Vector3(); // measured from position deltas (smoothed)
    this._lastHeroPos = new THREE.Vector3();
    this._hadHero = null;
    this._lead = new THREE.Vector3();
    this._speedPull = 0;
    this._speedFov = 0;
    this._lowK = 0;
    this._punch = new THREE.Vector3();
    this._punchVel = new THREE.Vector3();
    this._micro = 0;
    this._microT = 0;
    this._assist = null; // current target {position}
    this._assistT = 0;
    this._fxT = 0;

    game.events?.on('damage', (d) => this._onDamage(d));
  }

  // ------------------------------------------------------------ public feel API
  punch(dir, strength = 0.5) {
    if (!dir || !Number.isFinite(strength)) return;
    _v.copy(dir);
    if (_v.lengthSq() < 1e-6) return;
    _v.normalize();
    this._punchVel.addScaledVector(_v, clamp(strength, 0, 2) * 9);
  }

  microShake(amount = 0.5, duration = 0.15) {
    if (!Number.isFinite(amount)) return;
    this._micro = Math.max(this._micro * Math.min(this._microT / 0.15, 1), amount);
    this._microT = Math.max(this._microT, duration);
  }

  _onDamage(d) {
    const hero = this.game.hero;
    if (!hero || !d?.center || d.silent) return;
    const p = d.power ?? 0;
    if (p < 1500) return;
    const now = this.game.time;
    const scale = hero.scale ?? 1;
    const dist = hero.position.distanceTo(d.center);
    const reach = (d.radius ?? 2) * 2 + 12 * scale;
    const k = clamp(Math.log10(p / 1000) / 1.7, 0.1, 1);
    if (dist < reach && now - this._fxT > 0.08) {
      this._fxT = now;
      const fall = 1 - dist / reach;
      // kick the camera away from the impact
      _dir.copy(this.camera.position).sub(d.center);
      _dir.y = Math.abs(_dir.y) * 0.5 + 0.2;
      this.punch(_dir, k * fall * 0.9);
      this.microShake(k * fall * 1.2, 0.12 + 0.1 * k);
      if (d.fromHero) {
        // hit confirmation for the player's big hits
        this.game.renderPipeline?.hitFlash?.(0.15 + 0.35 * k * fall);
        this.game.renderPipeline?.chromaticPulse?.(0.2 + 0.5 * k * fall);
      }
    }
  }

  // ------------------------------------------------------------ per-frame
  update(dt) {
    const game = this.game;
    const input = game.input;
    const touch = input.isTouch && input.lastLookSource !== 'mouse';
    const sens = input.isTouch ? this.touchSensitivity : this.sensitivity;
    // touch look acceleration: slow drags stay precise, fast flicks turn further
    let accel = 1;
    const lookMag = Math.hypot(input.look.x, input.look.y);
    if (touch && dt > 0) accel = 1 + clamp((lookMag / dt - 450) / 1600, 0, 1) * 0.9;
    this.yaw -= input.look.x * sens * accel;
    this.pitch -= input.look.y * sens * accel * (this.invertY ? -1 : 1);
    this.pitch = clamp(this.pitch, -1.35, 1.2);

    const hero = game.hero;
    if (!hero) {
      // attract mode: slow orbit over the city
      this._hadHero = null;
      this.yaw += dt * 0.05;
      this.camera.position.set(Math.sin(this.yaw) * 220, 120, Math.cos(this.yaw) * 220);
      this.camera.lookAt(0, 20, 0);
      return;
    }
    const scale = hero.scale ?? 1;

    // ---- hero velocity from actual motion (works for moveOverride / teleports)
    const fresh = this._hadHero !== hero;
    const jump = this._lastHeroPos.distanceTo(hero.position);
    if (fresh || dt <= 0 || jump > Math.max(40, hero.velocity.length() * dt * 4 + 5)) {
      this.heroVelocity.set(0, 0, 0);
      this._lastHeroPos.copy(hero.position);
      this._hadHero = hero;
      this.target.copy(hero.position).setY(hero.position.y + this.height * scale);
      this._lead.set(0, 0, 0);
      if (fresh) this.currentDistance = this.distance * scale;
    } else {
      _v.copy(hero.position).sub(this._lastHeroPos).divideScalar(dt);
      this.heroVelocity.lerp(_v, 1 - Math.exp(-dt * 18));
      this._lastHeroPos.copy(hero.position);
    }
    const vel = this.heroVelocity;
    const speed = vel.length();
    const hv = Math.hypot(vel.x, vel.z);

    // ---- big-hero low ground camera
    const big = clamp((scale - 1.2) / 0.5, 0, 1);
    const wantLow = hero.grounded && !hero.flying ? big : big * 0.3;
    this._lowK += (wantLow - this._lowK) * (1 - Math.exp(-dt * 2.5));

    // ---- target with feed-forward + look-ahead
    _lead.set(vel.x, hero.flying ? vel.y * 0.5 : 0, vel.z).multiplyScalar(0.12);
    const maxLead = 2.2 * scale;
    if (_lead.length() > maxLead) _lead.setLength(maxLead);
    this._lead.lerp(_lead, 1 - Math.exp(-dt * 3));
    _tgt.copy(hero.position).add(this._lead);
    _tgt.y += this.height * scale * (1 - 0.22 * this._lowK);
    this.target.addScaledVector(vel, dt); // feed-forward: no steady-state trailing at any speed
    const kh = 1 - Math.exp(-dt * 10);
    const kv = 1 - Math.exp(-dt * (hero.grounded ? 9 : 14));
    this.target.x += (_tgt.x - this.target.x) * kh;
    this.target.z += (_tgt.z - this.target.z) * kh;
    this.target.y += (_tgt.y - this.target.y) * kv;
    const maxLag = 3 * scale;
    _v.copy(this.target).sub(_tgt);
    if (_v.length() > maxLag) this.target.copy(_tgt).addScaledVector(_v.normalize(), maxLag);

    // ---- auto-recenter (touch only)
    const abl = hero.powerSet?.abilities ?? [];
    const attacking = input.down('a1') || input.down('a2') || hero.abilityState?.some((a, i) => a.active && !abl[i]?.hold);
    const idle = performance.now() / 1000 - (input.lookTime ?? 0);
    if (input.isTouch && this.autoRecenter && idle > RECENTER_DELAY && hv > 2 && !attacking && !hero.faceAim) {
      const behind = Math.atan2(-vel.x, -vel.z);
      const diff = wrap(behind - this.yaw);
      if (Math.abs(diff) < 2.3) {
        // don't flip round when running at the camera
        const ramp = Math.min((idle - RECENTER_DELAY) / 0.8, 1);
        const k = 1.4 * Math.min(hv / 8, 1) * ramp;
        this.yaw += diff * (1 - Math.exp(-dt * k));
        if (!hero.flying) this.pitch += (-0.15 - this.pitch) * (1 - Math.exp(-dt * k * 0.6));
      }
    }

    // ---- aim assist (touch only, while attacking)
    this._updateAssist(dt, hero, attacking && touch && this.aimAssist, lookMag);

    // ---- speed pull-back & FOV
    const wantPull = Math.min(speed * 0.022, 3.2);
    this._speedPull += (wantPull - this._speedPull) * (1 - Math.exp(-dt * 2));
    const wantFov = Math.min(speed * 0.09, 13);
    this._speedFov += (wantFov - this._speedFov) * (1 - Math.exp(-dt * 3));

    // ---- boom
    const pitch = this.pitch + 0.1 * this._lowK; // low camera looks up at big heroes
    _off.set(Math.sin(this.yaw) * Math.cos(pitch), -Math.sin(pitch), Math.cos(this.yaw) * Math.cos(pitch));
    const want = (this.distance * (1 + 0.12 * this._lowK) + this._speedPull) * scale;
    // keep camera out of walls
    const hit = game.physics.raycast(this.target, _off, want + 0.5, G.STATIC);
    const allowed = hit ? Math.max(hit.distance - 0.5, 1.2) : want;
    this.currentDistance += (allowed - this.currentDistance) * (1 - Math.exp(-dt * (allowed < this.currentDistance ? 30 : 5)));
    this.camera.position.copy(this.target).addScaledVector(_off, this.currentDistance);
    // shoulder offset
    _dir.set(Math.cos(this.yaw), 0, -Math.sin(this.yaw));
    this.camera.position.addScaledVector(_dir, 0.6 * scale);

    // ---- impact punch spring
    if (this._punchVel.lengthSq() > 1e-6 || this._punch.lengthSq() > 1e-6) {
      const k = 160,
        c = 2 * Math.sqrt(k) * 0.6;
      const h = Math.min(dt, 1 / 30);
      this._punchVel.addScaledVector(this._punch, -k * h).multiplyScalar(Math.max(0, 1 - c * h));
      this._punch.addScaledVector(this._punchVel, h);
      if (this._punch.length() > 1.4) this._punch.setLength(1.4);
      this.camera.position.addScaledVector(this._punch, Math.sqrt(scale));
    }

    if (this.camera.position.y < 0.3) this.camera.position.y = 0.3;
    this.camera.lookAt(this.target.x + _dir.x * 0.6 * scale, this.target.y, this.target.z + _dir.z * 0.6 * scale);

    const fx = game.fx;
    if (fx.shakeAmt > 0) {
      const a = fx.shakeAmt * Math.min(fx.shakeTime * 3, 1);
      this.camera.position.x += (Math.random() - 0.5) * a;
      this.camera.position.y += (Math.random() - 0.5) * a;
      this.camera.position.z += (Math.random() - 0.5) * a;
    }
    if (this._microT > 0) {
      this._microT -= dt;
      const a = this._micro * Math.min(this._microT / 0.08, 1) * 0.006;
      this.camera.rotateX((Math.random() - 0.5) * a);
      this.camera.rotateY((Math.random() - 0.5) * a);
      this.camera.rotateZ((Math.random() - 0.5) * a * 0.6);
      if (this._microT <= 0) this._micro = 0;
    }

    const fov = Math.min(this.baseFov + this._speedFov + this.fovKick, 110);
    if (Math.abs(this.camera.fov - fov) > 0.05) {
      this.camera.fov += (fov - this.camera.fov) * (1 - Math.exp(-dt * 6));
      this.camera.updateProjectionMatrix();
    }
    this.fovKick *= Math.exp(-dt * 2);
  }

  _updateAssist(dt, hero, on, lookMag) {
    if (!on) {
      this._assist = null;
      return;
    }
    const cam = this.camera.position;
    this._assistT -= dt;
    if (this._assistT <= 0) {
      this._assistT = 0.1;
      this._assist = null;
      const list = this.game.npcs?.findTargets?.(hero.position, 70 * Math.max(1, hero.scale ?? 1));
      let best = ASSIST_CONE;
      for (const t of list ?? []) {
        const p = t?.position;
        if (!p || t.alive === false) continue;
        const dyaw = Math.abs(wrap(Math.atan2(-(p.x - cam.x), -(p.z - cam.z)) - this.yaw));
        if (dyaw < best) {
          best = dyaw;
          this._assist = t;
        }
      }
    }
    const t = this._assist;
    if (!t?.position || lookMag > 14) return; // a strong manual swipe always wins
    const p = t.position;
    const dyaw = wrap(Math.atan2(-(p.x - cam.x), -(p.z - cam.z)) - this.yaw);
    if (Math.abs(dyaw) > ASSIST_CONE * 1.3) return;
    const step = clamp(dyaw * 4 * dt, -ASSIST_RATE * dt, ASSIST_RATE * dt);
    this.yaw += step;
    // gentle vertical help toward chest height
    const dx = p.x - cam.x,
      dz = p.z - cam.z;
    const wantPitch = Math.atan2(p.y + 1.1 - cam.y, Math.hypot(dx, dz));
    const dp = clamp(wantPitch - this.pitch, -0.2, 0.2);
    this.pitch += clamp(dp * 1.5 * dt, -0.4 * dt, 0.4 * dt);
  }

  aimDirection(out = new THREE.Vector3()) {
    return this.camera.getWorldDirection(out);
  }

  /** World point under crosshair (or far point). */
  aimPoint(maxDist = 300, out = new THREE.Vector3()) {
    const o = this.camera.position;
    const d = this.aimDirection(_dir.clone());
    const hit = this.game.physics.raycast(o, d, maxDist, ~(G.HERO | G.SENSOR) & 0xffff, this.game.hero?.body);
    if (hit) return out.copy(hit.point);
    return out.copy(o).addScaledVector(d, maxDist);
  }
}
