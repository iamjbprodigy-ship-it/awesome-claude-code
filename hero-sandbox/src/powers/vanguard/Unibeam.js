import * as THREE from 'three';
import { G } from '../../core/Physics.js';

/**
 * Overdrive chest beam. 0.4 s spin-up, then up to 3 s of continuous fire.
 * Every 1/15 s: damageRay along the aim (power 3500, radius 3, energy) + a penetrating follow-up
 * ray past the first hit (power 2000) so it carves through walls rather than just scorching them.
 * Suit brakes to a hover, braces, and gets shoved back by recoil.
 */
export const BEAM = { charge: 0.4, duration: 3, tick: 1 / 15, range: 700, power: 3500, radius: 3, pierce: 2000, impulse: 4000 };
const RAY_MASK = ~(G.HERO | G.SENSOR) & 0xffff;
const _o = new THREE.Vector3();
const _t = new THREE.Vector3();
const _d = new THREE.Vector3();
const _e = new THREE.Vector3();

export class Unibeam {
  constructor(game, hero, vg) {
    this.game = game;
    this.hero = hero;
    this.vg = vg;
    this.active = false;
    this.t = 0;
    this.acc = 0;
    this.core = game.fx.beam(0xbffbff, 0.75);
    this.halo = game.fx.beam(0x2a8cff, 1.9);
    this.halo.mesh.material.opacity = 0.35;
    this.halo.mesh.children[0].visible = false;
    this.loop = null;
  }

  get firing() {
    return this.active && this.t >= BEAM.charge;
  }

  start() {
    this.active = true;
    this.t = 0;
    this.acc = 0;
    this.game.audio.play('zap', { position: this.hero.position, volume: 0.8, pitch: 0.4 });
  }

  hold(dt) {
    if (!this.active) return;
    const g = this.game;
    const h = this.hero;
    const model = this.vg.model;
    const wasCharging = this.t < BEAM.charge;
    this.t += dt;
    h.facing = g.cameraRig.yaw + Math.PI;
    if (this.t < BEAM.charge) {
      model.vg.charge = this.t / BEAM.charge;
      model.chestWorld(_o);
      g.fx.burst(_o, { count: 3, color: 0x9ff6ff, speed: 3, life: 0.25, size: 0.3, gravity: 0 });
      return;
    }
    if (wasCharging) {
      g.fx.flash(model.chestWorld(_o), 0x9ff6ff, 80, 30, 0.3);
      g.fx.shake(0.6, 0.25);
      g.hitStop?.(0.06, 0.1);
      g.audio.play('sonic_boom', { position: _o, volume: 0.6, pitch: 1.8 });
      try {
        this.loop = g.audio.loop('beam', { volume: 1, pitch: 0.7 });
      } catch {
        this.loop = null;
      }
    }
    model.vg.charge = 1;
    model.vg.beam = 0.2;

    // geometry of the beam
    model.chestWorld(_o);
    g.cameraRig.aimPoint(BEAM.range, _t);
    _d.copy(_t).sub(_o);
    if (_d.lengthSq() < 1) g.cameraRig.aimDirection(_d);
    _d.normalize();
    const hit = g.physics.raycast(_o, _d, BEAM.range, RAY_MASK, h.body);
    if (hit) _e.copy(hit.point);
    else _e.copy(_o).addScaledVector(_d, BEAM.range);
    const wob = 1 + Math.sin(this.t * 60) * 0.12 + (Math.random() - 0.5) * 0.15;
    this.core.set(_o, _e, 0.7 * wob);
    this.halo.set(_o, _e, 1.8 * wob);
    this.core.visible = this.halo.visible = true;

    // damage ticks
    this.acc += dt;
    while (this.acc >= BEAM.tick) {
      this.acc -= BEAM.tick;
      const first = g.damageRay(_o.clone(), _d.clone(), BEAM.range, BEAM.power, {
        kind: 'energy',
        fromHero: true,
        radius: BEAM.radius,
        impulse: BEAM.impulse,
        source: 'hero',
      });
      if (first) {
        const from = first.point.clone().addScaledVector(_d, 0.8);
        g.damageRay(from, _d.clone(), 60, BEAM.pierce, { kind: 'energy', fromHero: true, radius: BEAM.radius * 0.8, impulse: BEAM.impulse * 0.5, source: 'hero' });
        g.fx.burst(first.point, { count: g.quality === 'low' ? 6 : 12, color: 0xc8fbff, speed: 18, life: 0.45, size: 0.6, dir: first.normal, spread: 1.2 });
        if (Math.random() < 0.3) g.fx.dust(first.point, 4, 2);
        g.fx.flash(first.point, 0x7fe8ff, 40, 25, 0.1);
      }
    }
    // muzzle sparks
    g.fx.burst(_o, { count: 2, color: 0xeaffff, speed: 4, life: 0.15, size: 0.5, gravity: 0 });

    // recoil + brace
    h.velocity.addScaledVector(_d, -(h.flying ? 9 : 3) * dt);
    g.fx.shake(0.28, 0.1);
    g.cameraRig.fovKick = Math.max(g.cameraRig.fovKick, 4);
    this.loop?.setPitch?.(0.7 + Math.sin(this.t * 20) * 0.05);

    if (this.t >= BEAM.charge + BEAM.duration) this.stop();
  }

  stop() {
    if (!this.active) return;
    const wasFiring = this.firing;
    this.active = false;
    this.core.visible = this.halo.visible = false;
    this.vg.model.vg.charge = 0;
    this.vg.model.vg.beam = 0;
    try {
      this.loop?.stop?.();
    } catch {
      /* audio stub */
    }
    this.loop = null;
    if (wasFiring) {
      const g = this.game;
      g.fx.burst(this.vg.model.chestWorld(_o), { count: 20, color: 0x9ff6ff, speed: 6, life: 0.5, size: 0.5, gravity: -1 });
    }
  }

  dispose() {
    this.stop();
    this.core.dispose();
    this.halo.dispose();
  }
}
