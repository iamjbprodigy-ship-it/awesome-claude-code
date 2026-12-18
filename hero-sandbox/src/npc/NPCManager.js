import * as THREE from 'three';
import { CityNav } from './CityNav.js';
import { Crowd } from './Crowd.js';
import { Traffic } from './Traffic.js';
import { Enemies } from './Enemies.js';
import { Projectiles } from './Projectiles.js';
import { Progression } from '../gameplay/Progression.js';
import { MissionDirector } from '../gameplay/Missions.js';

/**
 * NPC / gameplay root (owned by the NPC/Gameplay agent).
 *   npcs.init() / npcs.update(dt)            dt = world time
 *   npcs.damageSphere(info)                  called by game.damage; honours info.freeze (s), info.slow (mul),
 *                                            info.ignite (fire: NPCs burn & panic, teen-rated)
 *   npcs.findTargets(pos, radius)            live enemies/bosses only, nearest first:
 *                                            [{ position, hit(power, dir, opts), alive, kind, npc }]
 *   npcs.findGrabbable(pos, radius) / grab(item) / release(item, velocity)   knocked/wrecked robots & thugs
 *   npcs.list                                active civilians + cars + enemies
 *   npcs.crowd / traffic / enemies / missions / progress / nav
 *   npcs.spawnEnemy(type, pos)               'thug' | 'warden' | 'boss'
 * Also sets game.missions, game.progress, game.xp/level/score/chaos.
 * Events: npc:killed {npc, byHero, kind, xp}, npc:knocked, npc:ko, npc:carWrecked, mission:*, progress:*, chaos:changed
 */
const _focus = new THREE.Vector3();
const _v = new THREE.Vector3();

export class NPCManager {
  constructor(game) {
    this.game = game;
    this.list = [];
    this.dirty = true;
    this.listT = 0;
    this.held = new Set();
  }

  init() {
    const game = this.game;
    this.nav = new CityNav(game);
    this.proj = new Projectiles(game);
    this.crowd = new Crowd(game, this);
    this.traffic = new Traffic(game, this);
    this.enemies = new Enemies(game, this);
    this.progress = new Progression(game, this);
    this.missions = new MissionDirector(game, this);
    game.missions = this.missions;
    game.progress = this.progress;
    game.events.on('physics:contactForce', (e) => this._onContact(e));
  }

  markDirty() {
    this.dirty = true;
  }

  focus() {
    const h = this.game.hero;
    if (h) return _focus.copy(h.position);
    const sp = this.game.world?.spawnPoint;
    return sp ? _focus.copy(sp) : _focus.set(0, 0, 0);
  }

  spawnEnemy(type, pos, opts) {
    return this.enemies.spawn(type, pos, opts);
  }

  // ---------------------------------------------------------------- update
  update(dt) {
    if (dt <= 0) return;
    const f = this.focus();
    this.crowd.update(dt, f);
    this.traffic.update(dt, f);
    this.enemies.update(dt, f);
    this.proj.update(dt);
    this.missions.update(dt);
    this.progress.update(dt);
    this.listT -= dt;
    if (this.dirty || this.listT <= 0) this._rebuildList();
  }

  _rebuildList() {
    this.dirty = false;
    this.listT = 0.5;
    const l = this.list;
    l.length = 0;
    for (const c of this.crowd.civs) if (c.active) l.push(c);
    for (const c of this.traffic.cars) if (c.active) l.push(c);
    for (const v of this.traffic.special) if (v.active) l.push(v);
    for (const e of this.enemies.list) if (!e.removed) l.push(e);
  }

  // ---------------------------------------------------------------- damage
  damageSphere(info) {
    this.crowd.damageSphere(info);
    this.traffic.damageSphere(info);
    this.enemies.damageSphere(info);
    if (info.freeze || info.slow || info.ignite) this._applyStatus(info);
  }

  _applyStatus(info) {
    const { center, radius } = info;
    const r2 = (radius + 0.6) ** 2;
    const apply = (n, p) => {
      if ((p.x - center.x) ** 2 + (p.y - center.y) ** 2 + (p.z - center.z) ** 2 > r2) return;
      if (info.freeze) {
        const was = (n.frozen ?? 0) > 0;
        n.frozen = Math.max(n.frozen ?? 0, n.kind === 'boss' ? info.freeze * 0.25 : info.freeze);
        n.burnT = 0;
        if (!was) this.game.fx?.burst?.(p, { count: 8, color: 0xbfe8ff, speed: 2, life: 0.6, size: 0.4, gravity: 1 });
      }
      if (info.slow) {
        n.slowMul = Math.min(n.slowMul ?? 1, info.slow);
        n.slowT = Math.max(n.slowT ?? 0, 3);
      }
      if (info.ignite && info.kind !== 'ice') {
        n.frozen = 0;
        n.burnT = Math.max(n.burnT ?? 0, n.kind === 'civilian' ? 4 : 5);
        if (n.kind === 'civilian') this.crowd.panic(p.x, p.z, 4, 6);
      }
    };
    for (const c of this.crowd.civs) {
      if (!c.active || c.state === 'carried') continue;
      apply(c, _v.set(c.pos.x, c.pos.y + 0.9, c.pos.z));
    }
    for (const e of this.enemies.list) {
      if (!e.alive) continue;
      apply(e, e.position);
    }
  }

  /**
   * Per-tick status effects. Returns the time multiplier for the NPC's AI/animation:
   * 0 while frozen, `slowMul` while slowed, 1 otherwise. Burning deals DoT to enemies and makes
   * civilians/thugs run around panicking.
   */
  statusTick(n, dt) {
    let k = 1;
    if (n.frozen > 0) {
      n.frozen -= dt;
      k = 0;
    }
    if (n.slowT > 0) {
      n.slowT -= dt;
      k *= n.slowMul ?? 1;
      if (n.slowT <= 0) n.slowMul = 1;
    }
    if (n.burnT > 0) {
      n.burnT -= dt;
      n.burnFx = (n.burnFx ?? 0) - dt;
      if (n.burnFx <= 0) {
        n.burnFx = 0.12;
        const p = n.kind === 'civilian' ? _v.set(n.pos.x, n.pos.y + 1, n.pos.z) : n.position;
        this.game.fx?.burst?.(p, { count: 3, color: Math.random() < 0.5 ? 0xff6622 : 0xffbb33, speed: 1.5, life: 0.5, size: 0.5, gravity: -3 });
      }
      if (n.isEnemy && n.alive) {
        const dot = (n.kind === 'warden' ? 30 : n.kind === 'boss' ? 60 : 25) * dt;
        n.health -= dot;
        if (n.health <= 0) n.kill(true, 50);
        else if (n.kind === 'thug' && n.state !== 'flee' && n.state !== 'down' && n.state !== 'getup') n.setState('flee');
      }
    }
    return k;
  }

  // ---------------------------------------------------------------- targeting
  findTargets(pos, radius) {
    const out = [];
    const r2 = radius * radius;
    for (const e of this.enemies.list) {
      if (!e.alive) continue;
      const d2 = e.position.distanceToSquared(pos);
      // big enemies are targetable from their hull, not just their centre
      const rr = radius + (e.kind === 'boss' ? 4 : 0);
      if (d2 <= Math.max(r2, rr * rr)) out.push({ t: e.target, d2 });
    }
    out.sort((a, b) => a.d2 - b.d2);
    return out.map((o) => o.t);
  }

  // ---------------------------------------------------------------- grab & throw (strength heroes)
  findGrabbable(pos, radius) {
    let best = null;
    let bd = radius * radius;
    for (const e of this.enemies.list) {
      if (e.removed || e.kind === 'boss' || e.grabbed) continue;
      const t = e.ragdoll ? e.body.translation() : e.position;
      const d2 = (t.x - pos.x) ** 2 + (t.y - pos.y) ** 2 + (t.z - pos.z) ** 2;
      if (d2 < bd) {
        bd = d2;
        best = e;
      }
    }
    if (!best) return null;
    return { npc: best, entry: best.physEntry ?? null, body: best.body, mass: best.stats.mass, mesh: best.model?.group, kind: best.kind };
  }

  grab(item) {
    const e = item?.npc;
    if (!e || e.removed) return false;
    const R = this.game.R;
    if (!e.ragdoll) e.knock(new THREE.Vector3(0, 1, 0), 1);
    e.body.setBodyType(R.RigidBodyType.KinematicPositionBased, true);
    e.grabbed = true;
    item.entry = e.physEntry;
    this.held.add(e);
    return true;
  }

  /** Called each tick for held NPCs: follow item.holdPosition if the holder sets it, else above the hero's head. */
  updateHeld(e) {
    const h = this.game.hero;
    let p = e.holdPosition;
    if (!p && h) p = _v.set(h.position.x, h.position.y + 2.6 * h.scale + e.capsuleCenter, h.position.z);
    if (p) e.body.setNextKinematicTranslation({ x: p.x, y: p.y, z: p.z });
  }

  release(item, velocity) {
    const e = item?.npc;
    if (!e || !e.grabbed) return;
    const R = this.game.R;
    e.grabbed = false;
    this.held.delete(e);
    e.body.setBodyType(R.RigidBodyType.Dynamic, true);
    if (velocity) e.body.setLinvel({ x: velocity.x, y: velocity.y, z: velocity.z }, true);
    e.thrown = true;
    if (e.alive) e.setState('down');
  }

  // ---------------------------------------------------------------- physics contacts
  _onContact({ h1, h2, force }) {
    const bh = this.game.physics.byHandle;
    const u1 = bh.get(h1), u2 = bh.get(h2);
    const n1 = u1?.npc, n2 = u2?.npc;
    if (!n1 && !n2) return;
    const world = this.game.physics.world;
    const handle = (npc, otherHandle) => {
      if (!npc) return;
      const other = world.getCollider(otherHandle)?.parent();
      const ou = bh.get(otherHandle);
      // thrown NPC slamming into things
      if (npc.thrown && npc.body) {
        const lv = npc.body.linvel();
        const sp = Math.hypot(lv.x, lv.y, lv.z);
        npc.thrown = false;
        if (sp > 8) {
          const t = npc.body.translation();
          const power = Math.min((npc.stats.mass * sp * sp) / 2000, 20000);
          this.game.damage(new THREE.Vector3(t.x, t.y, t.z), 2.5 + npc.stats.mass / 400, power, { kind: 'impact', source: 'thrown', fromHero: true });
        }
      }
      if (!other || ou?.npc === npc) return;
      if (npc.kind === 'civilian') this.crowd.onImpact(npc, force, other);
      else if (npc.kind === 'car' || npc.kind === 'truck') this.traffic.onImpact(npc, force, other);
      else if (npc.isEnemy) this.enemies.onImpact(npc, force, other);
    };
    handle(n1, h2);
    handle(n2, h1);
  }
}
