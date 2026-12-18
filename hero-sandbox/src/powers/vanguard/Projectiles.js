import * as THREE from 'three';
import { G } from '../../core/Physics.js';

/**
 * Real (swept-raycast) projectiles for the Vanguard suit:
 *   - Repulsor bolts: 240 m/s energy slugs, 2.2 m blast, power 420.
 *   - Micro-missiles: boost-glide homing rockets with proportional steering, smoke trails,
 *     proximity/contact fuse or 5 s timeout → 6 m explosive blast, power 3000.
 *
 * Targets are { pos(out) -> Vector3|null, alive() -> bool, key } so NPCs, props and plain points share one path.
 */
const RAY_MASK = ~(G.HERO | G.SENSOR) & 0xffff;
const _d = new THREE.Vector3();
const _to = new THREE.Vector3();
const _tp = new THREE.Vector3();
const _q = new THREE.Quaternion();
const UP = new THREE.Vector3(0, 1, 0);
const FWD = new THREE.Vector3(0, 0, 1);

export const BOLT = { speed: 240, range: 420, radius: 2.2, power: 420, impulse: 2600 };
export const MISSILE = { boostSpeed: 95, radius: 6, power: 3000, life: 5, turnRate: 5.5, fuse: 1.6 };

export class Projectiles {
  constructor(game, hero) {
    this.game = game;
    this.hero = hero;
    this.bolts = [];
    this.missiles = [];
    const scene = game.scene;

    // bolt visuals: glowing elongated capsule (along +Z), shared geometry
    this.boltGeo = new THREE.CapsuleGeometry(0.09, 1.4, 2, 6).rotateX(Math.PI / 2);
    this.boltMat = new THREE.MeshBasicMaterial({ color: 0x9ff6ff, transparent: true, opacity: 0.95, blending: THREE.AdditiveBlending, depthWrite: false });
    this.boltHaloGeo = new THREE.CapsuleGeometry(0.22, 1.6, 2, 6).rotateX(Math.PI / 2);
    this.boltHaloMat = new THREE.MeshBasicMaterial({ color: 0x2f9bff, transparent: true, opacity: 0.45, blending: THREE.AdditiveBlending, depthWrite: false });

    // missile visuals
    this.mBodyGeo = new THREE.CylinderGeometry(0.06, 0.07, 0.55, 6).rotateX(Math.PI / 2);
    this.mBodyMat = new THREE.MeshStandardMaterial({ color: 0x5a636d, metalness: 0.7, roughness: 0.4 });
    this.mTipGeo = new THREE.ConeGeometry(0.06, 0.14, 6).rotateX(Math.PI / 2).translate(0, 0, 0.34);
    this.mTipMat = new THREE.MeshStandardMaterial({ color: 0x17a3a0, emissive: 0x0b5250, metalness: 0.6, roughness: 0.4 });
    this.mFlameGeo = new THREE.ConeGeometry(0.07, 0.7, 6, 1, true).rotateX(-Math.PI / 2).translate(0, 0, -0.62);
    this.mFlameMat = new THREE.MeshBasicMaterial({ color: 0xffe6b0, transparent: true, opacity: 0.85, blending: THREE.AdditiveBlending, depthWrite: false });
    this.scene = scene;
  }

  get count() {
    return this.bolts.length + this.missiles.length;
  }

  // ------------------------------------------------------------------ bolts
  fireBolt(from, dir, inheritVel) {
    const mesh = new THREE.Mesh(this.boltGeo, this.boltMat);
    mesh.add(new THREE.Mesh(this.boltHaloGeo, this.boltHaloMat));
    mesh.frustumCulled = false;
    mesh.position.copy(from);
    mesh.quaternion.setFromUnitVectors(FWD, dir);
    this.scene.add(mesh);
    const vel = dir.clone().multiplyScalar(BOLT.speed);
    if (inheritVel) vel.add(inheritVel);
    this.bolts.push({ mesh, pos: from.clone(), vel, dir: dir.clone(), dist: 0 });
  }

  // ------------------------------------------------------------------ missiles
  fireMissile(from, launchDir, target, inheritVel) {
    const mesh = new THREE.Group();
    mesh.add(new THREE.Mesh(this.mBodyGeo, this.mBodyMat), new THREE.Mesh(this.mTipGeo, this.mTipMat));
    const flame = new THREE.Mesh(this.mFlameGeo, this.mFlameMat);
    flame.frustumCulled = false;
    mesh.add(flame);
    mesh.position.copy(from);
    this.scene.add(mesh);
    const vel = launchDir.clone().multiplyScalar(22);
    if (inheritVel) vel.add(inheritVel);
    this.missiles.push({ mesh, flame, pos: from.clone(), vel, t: 0, target, wobble: Math.random() * 10, trailAcc: 0 });
    this.game.audio.play('missile', { position: from, volume: 0.7, pitch: 0.9 + Math.random() * 0.25 });
  }

  /** Targets currently being chased by live missiles (for HUD brackets). */
  activeTargets() {
    const out = new Set();
    for (const m of this.missiles) if (m.target && m.target.alive()) out.add(m.target);
    return out;
  }

  update(dt) {
    if (dt <= 0) return;
    const g = this.game;
    const phys = g.physics;
    const heroBody = this.hero.body;

    for (let i = this.bolts.length - 1; i >= 0; i--) {
      const b = this.bolts[i];
      const stepLen = b.vel.length() * dt;
      _d.copy(b.vel).normalize();
      const hit = phys.raycast(b.pos, _d, stepLen, RAY_MASK, heroBody);
      if (hit) {
        this._boltImpact(hit.point, _d, hit.normal);
        this._kill(this.bolts, i);
        continue;
      }
      b.pos.addScaledVector(b.vel, dt);
      b.dist += stepLen;
      b.mesh.position.copy(b.pos);
      if (b.dist > BOLT.range || b.pos.y < -1) {
        if (b.pos.y < 0.5) this._boltImpact(b.pos.clone().setY(0.1), _d, UP);
        this._kill(this.bolts, i);
      }
    }

    const lowQ = g.quality === 'low';
    for (let i = this.missiles.length - 1; i >= 0; i--) {
      const m = this.missiles[i];
      m.t += dt;
      const ignited = m.t > 0.22;
      // ---- guidance ----
      let tgt = null;
      if (m.target && m.target.alive()) tgt = m.target.pos(_tp);
      if (ignited) {
        const speed = m.vel.length();
        const want = Math.min(MISSILE.boostSpeed, speed + 160 * dt);
        _d.copy(m.vel).normalize();
        if (tgt) {
          _to.copy(tgt).sub(m.pos);
          const dist = _to.length();
          _to.normalize();
          // wobble early in flight for a swarm look, then tighten
          const wob = Math.max(0, 1 - m.t / 0.9) * 0.35;
          _to.x += Math.sin(m.t * 9 + m.wobble) * wob;
          _to.y += Math.cos(m.t * 7 + m.wobble) * wob;
          _to.normalize();
          const rate = MISSILE.turnRate + m.t * 3 + (dist < 25 ? 4 : 0);
          const ang = _d.angleTo(_to);
          if (ang > 1e-4) {
            const k = Math.min(1, (rate * dt) / ang);
            _d.lerp(_to, k).normalize();
          }
          if (dist < MISSILE.fuse) {
            this._explode(m.pos.clone());
            this._kill(this.missiles, i);
            continue;
          }
        }
        m.vel.copy(_d).multiplyScalar(want);
      } else {
        m.vel.y -= 9.81 * dt * 0.5; // pop-out arc before motor lights
        m.vel.multiplyScalar(Math.exp(-dt * 2));
      }
      // ---- swept collision ----
      const stepLen = m.vel.length() * dt;
      _d.copy(m.vel).normalize();
      if (m.t > 0.08) {
        const hit = phys.raycast(m.pos, _d, stepLen + 0.3, RAY_MASK, heroBody);
        if (hit) {
          this._explode(hit.point.addScaledVector(hit.normal, 0.3));
          this._kill(this.missiles, i);
          continue;
        }
      }
      m.pos.addScaledVector(m.vel, dt);
      if (m.t > MISSILE.life || m.pos.y < 0.2) {
        this._explode(m.pos.clone().setY(Math.max(m.pos.y, 0.3)));
        this._kill(this.missiles, i);
        continue;
      }
      m.mesh.position.copy(m.pos);
      _q.setFromUnitVectors(FWD, _d);
      m.mesh.quaternion.copy(_q);
      m.flame.visible = ignited;
      m.flame.scale.set(1, 1, 0.7 + Math.random() * 0.6);
      // ---- smoke trail ----
      if (ignited) {
        m.trailAcc += dt;
        const every = lowQ ? 0.045 : 0.022;
        while (m.trailAcc > every) {
          m.trailAcc -= every;
          _tp.copy(m.pos).addScaledVector(_d, -0.6);
          g.fx.burst(_tp, { count: 1, color: 0x5d6570, speed: 0.6, life: 1.1, size: 0.9, gravity: -0.6 });
          g.fx.burst(_tp, { count: 1, color: 0xffb35a, speed: 1.5, life: 0.18, size: 0.35, gravity: 0 });
        }
      }
    }
  }

  _boltImpact(point, dir, normal) {
    const g = this.game;
    g.damage(point.clone(), BOLT.radius, BOLT.power, { kind: 'energy', fromHero: true, direction: dir.clone(), impulse: BOLT.impulse, source: 'hero' });
    g.fx.burst(point, { count: 14, color: 0x9ff6ff, speed: 9, life: 0.35, size: 0.4, dir: normal, spread: 1 });
    g.fx.flash(point, 0x7fe8ff, 18, 12, 0.12);
    g.audio.play('zap', { position: point, volume: 0.6, pitch: 1.3 });
  }

  _explode(p) {
    const g = this.game;
    g.damage(p, MISSILE.radius, MISSILE.power, { kind: 'explosive', fromHero: true, source: 'hero' });
    const q = g.quality === 'low' ? 0.5 : 1;
    g.fx.burst(p, { count: Math.round(40 * q), color: 0xffa040, speed: 16, life: 0.6, size: 0.9, gravity: 3 });
    g.fx.burst(p, { count: Math.round(16 * q), color: 0xfff0c0, speed: 7, life: 0.3, size: 1.3, gravity: 0 });
    g.fx.dust(p, 5, Math.round(6 * q));
    g.fx.flash(p, 0xffa050, 60, 35, 0.25);
    if (p.y < 4) g.fx.shockwave(p.clone().setY(0.1), 9, 0xffc070, 0.45);
    const d = this.hero.position.distanceTo(p);
    if (d < 80) g.fx.shake(0.5 * (1 - d / 80), 0.3);
    g.audio.play('explosion', { position: p, volume: 0.9, pitch: 0.9 + Math.random() * 0.2 });
  }

  _kill(list, i) {
    const o = list[i];
    this.scene.remove(o.mesh);
    list.splice(i, 1);
  }

  dispose() {
    for (const b of this.bolts) this.scene.remove(b.mesh);
    for (const m of this.missiles) this.scene.remove(m.mesh);
    this.bolts.length = 0;
    this.missiles.length = 0;
    [this.boltGeo, this.boltHaloGeo, this.mBodyGeo, this.mTipGeo, this.mFlameGeo].forEach((x) => x.dispose());
    [this.boltMat, this.boltHaloMat, this.mBodyMat, this.mTipMat, this.mFlameMat].forEach((x) => x.dispose());
  }
}
