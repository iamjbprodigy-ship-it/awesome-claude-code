import * as THREE from 'three';
import { G } from '../core/Physics.js';

/**
 * Pooled enemy projectiles & tracers (no per-shot allocations).
 *   proj.tracer(from, to, color)                         energy bolt streak
 *   proj.rocket(from, dir, { owner, speed, power, radius, homing, target })
 */
const MAX_TRACERS = 24;
const MAX_ROCKETS = 24;
const _v = new THREE.Vector3();
const _d = new THREE.Vector3();
const _t = new THREE.Vector3();
const _z = new THREE.Vector3(0, 0, 1);

/**
 * Damage dealt BY enemies: world/props/civilians via game.damage (tagged source:'enemy', fromHero:true so the
 * core doesn't apply its raw power to the hero), and a tuned amount to the hero with linear falloff.
 */
export function enemyDamage(game, center, radius, power, heroDamage, kind = 'explosive', extra) {
  game.damage(center, radius, power, { kind, source: 'enemy', fromHero: true, ...extra });
  const h = game.hero;
  if (!h || !h.alive || !heroDamage) return;
  _v.copy(h.position).setY(h.position.y + 1 * h.scale);
  const d = _v.distanceTo(center);
  const rr = radius + 0.5 * h.scale;
  if (d < rr) {
    const dir = _v.sub(center).normalize().clone();
    h.takeDamage(heroDamage * (1 - (d / rr) * 0.6), { direction: dir, kind, source: 'enemy' });
  }
}

export class Projectiles {
  constructor(game) {
    this.game = game;
    const scene = game.scene;
    const tgeo = new THREE.CylinderGeometry(1, 1, 1, 6, 1, true).translate(0, 0.5, 0).rotateX(Math.PI / 2);
    this.tracerMats = new Map();
    this.tracers = [];
    for (let i = 0; i < MAX_TRACERS; i++) {
      const m = new THREE.Mesh(tgeo, this._tmat(0xff3355));
      m.visible = false;
      m.frustumCulled = false;
      scene.add(m);
      this.tracers.push({ mesh: m, t: 0, life: 0.1 });
    }
    this.tc = 0;
    const rgeo = new THREE.CylinderGeometry(0.09, 0.12, 0.8, 8).rotateX(Math.PI / 2);
    const rmat = new THREE.MeshStandardMaterial({ color: 0x555a60, metalness: 0.7, roughness: 0.3 });
    const fgeo = new THREE.SphereGeometry(0.16, 8, 6);
    const fmat = new THREE.MeshBasicMaterial({ color: 0xffaa33, transparent: true, opacity: 0.9, blending: THREE.AdditiveBlending, depthWrite: false });
    this.rockets = [];
    for (let i = 0; i < MAX_ROCKETS; i++) {
      const m = new THREE.Mesh(rgeo, rmat);
      const flame = new THREE.Mesh(fgeo, fmat);
      flame.position.z = -0.5;
      flame.scale.set(1, 1, 2.2);
      m.add(flame);
      m.visible = false;
      scene.add(m);
      this.rockets.push({ mesh: m, active: false, pos: new THREE.Vector3(), vel: new THREE.Vector3(), t: 0, owner: null, power: 600, radius: 4, homing: 0, target: null, trailT: 0 });
    }
  }

  _tmat(color) {
    if (!this.tracerMats.has(color))
      this.tracerMats.set(color, new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.95, blending: THREE.AdditiveBlending, depthWrite: false }));
    return this.tracerMats.get(color);
  }

  tracer(from, to, color = 0xff3355, width = 0.06, life = 0.09) {
    const tr = this.tracers[this.tc];
    this.tc = (this.tc + 1) % MAX_TRACERS;
    const m = tr.mesh;
    m.material = this._tmat(color);
    m.position.copy(from);
    m.lookAt(to);
    m.scale.set(width, width, Math.max(from.distanceTo(to), 0.01));
    m.visible = true;
    tr.t = 0;
    tr.life = life;
  }

  rocket(from, dir, o = {}) {
    const r = this.rockets.find((x) => !x.active);
    if (!r) return null;
    r.active = true;
    r.pos.copy(from);
    r.vel.copy(dir).normalize().multiplyScalar(o.speed ?? 32);
    r.t = 0;
    r.owner = o.owner ?? null;
    r.power = o.power ?? 600;
    r.radius = o.radius ?? 4;
    r.homing = o.homing ?? 0;
    r.target = o.target ?? null;
    r.life = o.life ?? 5;
    r.heroDamage = o.heroDamage ?? 60;
    r.mesh.visible = true;
    r.mesh.position.copy(from);
    this.game.audio?.play?.('missile', { position: from, volume: 0.6 });
    return r;
  }

  _explode(r, point) {
    const game = this.game;
    r.active = false;
    r.mesh.visible = false;
    enemyDamage(game, point.clone(), r.radius, r.power, r.heroDamage, 'explosive');
    game.fx?.burst?.(point, { count: 26, color: 0xff8833, speed: 10, life: 0.6, size: 0.7 });
    game.fx?.burst?.(point, { count: 10, color: 0x333333, speed: 4, life: 1.2, size: 1.1, gravity: -1 });
    game.fx?.flash?.(point, 0xff8844, 40, 25, 0.25);
    game.fx?.shockwave?.(point, r.radius * 1.6, 0xffaa55, 0.4);
    game.audio?.play?.('explosion', { position: point, volume: 0.8 });
    const h = game.hero;
    if (h && h.position.distanceTo(point) < 30) game.fx?.shake?.(0.25, 0.25);
  }

  update(dt) {
    for (const tr of this.tracers) {
      if (!tr.mesh.visible) continue;
      tr.t += dt;
      if (tr.t > tr.life) tr.mesh.visible = false;
    }
    const game = this.game;
    const hero = game.hero;
    for (const r of this.rockets) {
      if (!r.active) continue;
      r.t += dt;
      if (r.homing > 0 && r.target && r.t > 0.25) {
        _t.copy(r.target).sub(r.pos).normalize();
        const sp = r.vel.length();
        _d.copy(r.vel).multiplyScalar(1 / sp).lerp(_t, Math.min(1, r.homing * dt)).normalize();
        r.vel.copy(_d).multiplyScalar(sp);
      }
      r.vel.y -= 1.5 * dt;
      const step = r.vel.length() * dt;
      _d.copy(r.vel).normalize();
      const hit = step > 0 ? game.physics.raycast(r.pos, _d, step + 0.3, G.STATIC | G.DEBRIS | G.PROP | G.HERO | G.NPC, r.owner) : null;
      if (hit && !(hit.userData?.type === 'npc' && hit.userData.npc?.isEnemy)) {
        this._explode(r, hit.point);
        continue;
      }
      r.pos.addScaledVector(r.vel, dt);
      if (hero && hero.alive && _v.copy(hero.position).setY(hero.position.y + 1.1 * hero.scale).distanceToSquared(r.pos) < 1.4 * 1.4 * hero.scale) {
        this._explode(r, r.pos);
        continue;
      }
      if (r.t > r.life || r.pos.y < -5) {
        this._explode(r, r.pos);
        continue;
      }
      r.mesh.position.copy(r.pos);
      r.mesh.quaternion.setFromUnitVectors(_z, _d);
      r.trailT -= dt;
      if (r.trailT <= 0) {
        r.trailT = 0.05;
        game.fx?.burst?.(r.pos, { count: 2, color: 0x999999, speed: 0.8, life: 0.6, size: 0.5, gravity: -0.5 });
      }
    }
  }

  clear() {
    for (const r of this.rockets) {
      r.active = false;
      r.mesh.visible = false;
    }
  }
}
