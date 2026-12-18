import * as THREE from 'three';
import { CityNav } from './CityNav.js';
import { Crowd } from './Crowd.js';
import { Traffic } from './Traffic.js';
import { Enemies } from './Enemies.js';
import { Projectiles } from './Projectiles.js';
import { Progression } from '../gameplay/Progression.js';
import { MissionDirector } from '../gameplay/Missions.js';

/**
 * NPC + gameplay hub.
 *   npcs.init()
 *   npcs.update(dt)                     world-time dt
 *   npcs.damageSphere(info)             same info as Destruction.damageSphere
 *   npcs.findTargets(pos, radius) -> [{ position, hit(power, dir, opts), alive, kind, ref }]   (enemies only)
 *   npcs.list                           enemies + active civilians + active cars
 *   npcs.crowd / traffic / enemies / proj / nav / progress / missions
 * Also exposes game.missions and game.progress for the UI.
 * Collider userData for NPC colliders is { type:'npc', npc }.
 */
const _focus = new THREE.Vector3();

export class NPCManager {
  constructor(game) {
    this.game = game;
    this.list = [];
    this._dirty = true;
    this._listT = 0;
  }

  init() {
    const game = this.game;
    this.nav = new CityNav(game);
    this.proj = new Projectiles(game);
    this.progress = new Progression(game);
    this.crowd = new Crowd(game, this);
    this.traffic = new Traffic(game, this);
    this.enemies = new Enemies(game, this);
    this.missions = new MissionDirector(game, this);
    game.progress = this.progress;
    game.missions = this.missions;

    // thrown cars, debris and heroes slamming into people and vehicles
    game.events.on('physics:contactForce', ({ h1, h2 }) => this._contact(h1, h2));
  }

  markDirty() {
    this._dirty = true;
  }

  /** An enemy held by a hero: follow its body. */
  updateHeld(e) {
    if (!e.body?.isValid?.()) return;
    const t = e.body.translation();
    e.pos?.set(t.x, t.y - (e.capsuleCenter ?? 0), t.z);
  }

  _owner(npc) {
    if (!npc) return null;
    if (npc.sys === this.enemies) return this.enemies;
    if (this.crowd.civs.includes(npc)) return this.crowd;
    return this.traffic;
  }

  _contact(h1, h2) {
    const by = this.game.physics.byHandle;
    for (const [a, b] of [
      [h1, h2],
      [h2, h1],
    ]) {
      const ud = by.get(a);
      if (ud?.type !== 'npc') continue;
      let other = null;
      try {
        other = this.game.physics.world.getCollider(b)?.parent?.() ?? null;
      } catch (e) {
        other = null;
      }
      if (!other || !other.isValid?.()) continue;
      this._owner(ud.npc)?.onImpact?.(ud.npc, 0, other);
    }
  }

  damageSphere(info) {
    if (!this.enemies) return;
    this.enemies.damageSphere(info);
    this.crowd.damageSphere(info);
    this.traffic.damageSphere(info);
  }

  findTargets(pos, radius) {
    const out = [];
    if (!this.enemies) return out;
    const r2 = radius * radius;
    for (const e of this.enemies.list) {
      if (!e.alive || e.removed) continue;
      const big = e.kind === 'boss' ? e.stats.radius * 3 : 0;
      if (e.pos.distanceToSquared(pos) > r2 + big * big + 2 * radius * big) continue;
      out.push({
        ref: e,
        kind: e.kind,
        alive: e.alive,
        position: e.pos.clone().setY(e.pos.y + (e.capsuleCenter ?? 1)),
        hit: (power, dir, opts) => e.hit(power, dir, opts),
      });
    }
    return out;
  }

  update(dt) {
    if (!this.enemies) return;
    const game = this.game;
    const focus = _focus.copy(game.hero?.position ?? game.camera.position);
    this.progress.update(dt);
    this.missions.update(dt);
    this.enemies.update(dt, focus);
    this.crowd.update(dt, focus);
    this.traffic.update(dt, focus);
    this.proj.update(dt);

    this._listT -= dt;
    if (this._dirty || this._listT <= 0) {
      this._dirty = false;
      this._listT = 0.5;
      this.list.length = 0;
      for (const e of this.enemies.list) if (!e.removed) this.list.push(e);
      for (const c of this.crowd.civs) if (c.active) this.list.push(c);
      for (const v of this.traffic.cars) if (v.active) this.list.push(v);
    }
  }
}
