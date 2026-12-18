import * as THREE from 'three';
import { Beacon } from './Beacon.js';

/**
 * Open-world incident director. One incident at a time spawns somewhere around the hero, shown with a
 * light-pillar beacon + objective text. Types:
 *   robbery   — defeat the Rift Syndicate crew
 *   incursion — destroy rogue Warden robots
 *   runaway   — stop a runaway truck (stand in its path to brace it, or hit it hard)
 *   rescue    — carry trapped civilians from a fire to the safe zone (walk/fly into them to pick up)
 *   boss      — Colossus attack
 *
 *   missions.active            current mission or null
 *   missions.markers           [{position, color, label}] for minimap/compass UIs
 *   missions.start(type)       force-start (debug / UI)
 * Events: mission:started {mission}, mission:completed {mission, xp}, mission:failed {mission, reason}
 */
const COLORS = { robbery: 0xff3344, incursion: 0xff8a1f, runaway: 0xffd21f, rescue: 0x33ff88, boss: 0xc03bff, safe: 0x33ff88 };
const COUNTS = { low: { thugs: 4, wardens: 2 }, medium: { thugs: 5, wardens: 3 }, high: { thugs: 6, wardens: 4 } };

const _v = new THREE.Vector3();
let MID = 0;

export class MissionDirector {
  constructor(game, mgr) {
    this.game = game;
    this.mgr = mgr;
    this.progress = mgr.progress;
    this.active = null;
    this.nextT = 6;
    this.count = 0;
    this.history = [];
    this.lingering = [];
    this.markers = [];
    this.objT = 0;
    this.lastObjective = '';
    this.enabled = true;
    game.events.on('hero:spawned', () => {
      if (!this.active) this.nextT = Math.min(this.nextT, 6);
    });
    game.events.on('hero:died', () => {
      if (this.active) this.fail('You were defeated');
    });
  }

  get hero() {
    return this.game.hero;
  }

  // -------------------------------------------------------------------- scheduling
  pickType() {
    const lvl = this.game.level ?? 1;
    if (this.count === 0) return 'robbery';
    if ((this.count % 5 === 4 || (lvl >= 3 && this.count % 4 === 3)) && !this.mgr.enemies.boss) return 'boss';
    const pool = ['robbery', 'robbery', 'incursion', 'runaway', 'rescue'];
    if (lvl >= 2) pool.push('incursion');
    let t;
    for (let i = 0; i < 4; i++) {
      t = pool[(Math.random() * pool.length) | 0];
      if (t !== this.history[this.history.length - 1]) break;
    }
    return t;
  }

  findSite(minR, maxR, out) {
    const h = this.hero;
    const c = h ? h.position : this.game.world?.spawnPoint ?? _v.set(0, 0, 0);
    for (let i = 0; i < 6; i++) if (this.mgr.nav.randomWalkPoint(c.x, c.z, minR, maxR + i * 40, out)) return true;
    out.set(c.x + (Math.random() - 0.5) * maxR, 0, c.z + (Math.random() - 0.5) * maxR);
    out.y = this.mgr.nav.groundY(out.x, out.z);
    return true;
  }

  start(type = this.pickType()) {
    if (this.active) this.cleanup(this.active, true);
    const m = {
      id: ++MID,
      type,
      title: '',
      position: new THREE.Vector3(),
      t: 0,
      timeLimit: 180,
      xp: 100,
      enemies: [],
      status: 'active',
      color: COLORS[type],
      beacon: null,
    };
    const ok = this[`_start_${type}`]?.(m);
    if (ok === false) {
      this.nextT = 3;
      return null;
    }
    m.beacon ??= new Beacon(this.game, m.color).setPosition(m.position);
    this.active = m;
    this.count++;
    this.history.push(type);
    const d = this.hero ? Math.round(this.hero.position.distanceTo(m.position)) : 0;
    this.game.ui?.toast?.(`NEW INCIDENT: ${m.title}${d ? ` (${d} m)` : ''}`);
    this.game.audio?.play?.('ui_select', { volume: 0.7 });
    this.game.events.emit('mission:started', { mission: m });
    this._objective(true);
    return m;
  }

  complete(xpOverride, note) {
    const m = this.active;
    if (!m) return;
    m.status = 'completed';
    const base = xpOverride ?? m.xp;
    const timeBonus = m.timeLimit ? Math.max(0, Math.round((1 - m.t / m.timeLimit) * base * 0.3)) : 0;
    this.progress.flushXP();
    const gained = this.progress.addXP(base + timeBonus, `${m.title} — ${note ?? 'complete'}`);
    this.game.heroStats.missions++;
    this.game.score += 500;
    this.game.events.emit('mission:completed', { mission: m, xp: gained });
    this.cleanup(m, false);
  }

  fail(reason) {
    const m = this.active;
    if (!m) return;
    m.status = 'failed';
    this.game.ui?.toast?.(`INCIDENT FAILED: ${reason}`);
    this.game.events.emit('mission:failed', { mission: m, reason });
    this.cleanup(m, true);
  }

  cleanup(m, failed) {
    m.beacon?.dispose();
    m.beacon2?.dispose();
    m.beacon = m.beacon2 = null;
    for (const e of m.enemies) e.mission = null; // survivors become ambient (despawn when far)
    m.cleanup?.(failed);
    this.active = null;
    this.nextT = 12 + Math.random() * 10;
    this._objective(true);
  }

  // -------------------------------------------------------------------- mission types
  _start_robbery(m) {
    this.findSite(90, 200, m.position);
    m.title = 'Robbery in progress';
    m.xp = 120;
    m.timeLimit = 200;
    const n = COUNTS[this.game.quality]?.thugs ?? 5;
    for (let i = 0; i < n; i++) {
      const a = (i / n) * Math.PI * 2;
      _v.set(m.position.x + Math.cos(a) * 4, m.position.y, m.position.z + Math.sin(a) * 4);
      m.enemies.push(this.mgr.enemies.spawn('thug', _v, { mission: m }));
    }
    this.mgr.crowd.panic(m.position.x, m.position.z, 35, 12);
    m.update = () => {
      const left = m.enemies.filter((e) => e.alive).length;
      m.progressText = `${m.enemies.length - left}/${m.enemies.length} thugs`;
      if (left === 0) return 'done';
      if (m.t > m.timeLimit) return 'The Syndicate escaped';
    };
    m.cleanup = (failed) => {
      if (failed) for (const e of m.enemies) if (e.alive && this.hero && e.pos.distanceTo(this.hero.position) > 60) e.remove();
    };
  }

  _start_incursion(m) {
    this.findSite(100, 220, m.position);
    m.title = 'Robot incursion';
    m.xp = 220;
    m.timeLimit = 240;
    const n = COUNTS[this.game.quality]?.wardens ?? 3;
    for (let i = 0; i < n; i++) {
      const a = (i / n) * Math.PI * 2;
      _v.set(m.position.x + Math.cos(a) * 6, m.position.y, m.position.z + Math.sin(a) * 6);
      m.enemies.push(this.mgr.enemies.spawn('warden', _v, { mission: m }));
    }
    m.update = () => {
      const left = m.enemies.filter((e) => e.alive).length;
      m.progressText = `${m.enemies.length - left}/${m.enemies.length} Wardens destroyed`;
      if (left === 0) return 'done';
      if (m.t > m.timeLimit) return 'The robots overran the district';
    };
  }

  _start_runaway(m) {
    const h = this.hero;
    const c = h ? h.position : _v.set(0, 0, 0);
    const truck = this.mgr.traffic.spawnRunaway(c.x + (Math.random() - 0.5) * 200, c.z + (Math.random() - 0.5) * 200);
    if (!truck) return false;
    m.title = 'Runaway truck';
    m.xp = 180;
    m.timeLimit = 70;
    m.truck = truck;
    m.position = truck.pos;
    m.beacon = new Beacon(this.game, m.color, { ringRadius: 8 }).follow(truck.pos);
    m.progressText = 'Stand in its path to brace it, or hit it hard';
    m.sparkT = 0;
    m.update = (dt) => {
      const tr = m.truck;
      if (tr.wrecked) return { done: true, xp: Math.round(m.xp * 0.6), note: 'stopped (messily)' };
      const hero = this.hero;
      let braced = false;
      if (hero && hero.alive && tr.active) {
        const fx = Math.sin(tr.yaw), fz = Math.cos(tr.yaw);
        const rx = hero.position.x - tr.pos.x, rz = hero.position.z - tr.pos.z;
        const f = rx * fx + rz * fz;
        const lat = Math.abs(rx * fz - rz * fx);
        const half = tr.size.z / 2;
        braced = f > half - 1.5 && f < half + 2.5 + tr.speed * 0.05 && lat < 2.2 && Math.abs(hero.position.y - tr.pos.y) < 3.5;
        if (braced) {
          tr.braceT = 0.25;
          m.sparkT -= dt;
          if (m.sparkT <= 0 && tr.speed > 1) {
            m.sparkT = 0.06;
            _v.set(tr.pos.x + fx * half, tr.pos.y + 1, tr.pos.z + fz * half);
            this.game.fx?.burst?.(_v, { count: 6, color: 0xffcc55, speed: 6, life: 0.3, size: 0.25 });
            this.game.fx?.shake?.(0.15, 0.1);
          }
        }
      }
      if (!braced) tr.braceT = Math.max(0, (tr.braceT ?? 0) - dt);
      m.progressText = braced ? `Bracing! ${Math.round(tr.speed * 3.6)} km/h` : `Speed ${Math.round(tr.speed * 3.6)} km/h — get in front of it!`;
      if (tr.speed < 0.6 && tr.braceT > 0) return { done: true, note: 'stopped safely' };
      if (m.t > m.timeLimit) {
        this.mgr.enemies.queueExplosion(tr.pos.clone().setY(tr.pos.y + 1.5), 7, 2500, 0);
        return 'The truck crashed';
      }
    };
    m.cleanup = () => {
      const tr = m.truck;
      if (tr.wrecked) return this.mgr.traffic.removeSpecial(tr);
      tr.maxSpeed = 0;
      tr.speed = 0;
      this.lingering.push({ t: 8, fn: () => this.mgr.traffic.removeSpecial(tr) });
    };
  }

  _start_rescue(m) {
    this.findSite(80, 190, m.position);
    m.title = 'Fire rescue';
    m.xp = 200;
    m.timeLimit = 180;
    const safe = new THREE.Vector3();
    const h = this.hero?.position ?? m.position;
    if (!this.mgr.nav.randomWalkPoint(m.position.x, m.position.z, 60, 130, safe)) safe.set(m.position.x + 80, m.position.y, m.position.z);
    // prefer the safe zone on the hero's side
    if (safe.distanceTo(h) > m.position.distanceTo(h) + 60) safe.lerp(h, 0.5);
    m.safe = safe;
    m.civs = [];
    for (let i = 0; i < 3; i++) {
      const a = (i / 3) * Math.PI * 2 + 0.3;
      _v.set(m.position.x + Math.cos(a) * 5, m.position.y, m.position.z + Math.sin(a) * 5);
      _v.y = this.mgr.nav.groundY(_v.x, _v.z, _v.y + 5);
      const c = this.mgr.crowd.spawnSpecial(_v, 'trapped');
      if (c) m.civs.push(c);
    }
    if (!m.civs.length) return false;
    m.rescued = 0;
    m.lost = 0;
    m.fireT = 0;
    m.beacon2 = new Beacon(this.game, COLORS.safe, { height: 120, ringRadius: 9 }).setPosition(safe);
    m.beacon = new Beacon(this.game, m.color).setPosition(m.position);
    m.done = new Set();
    m.update = (dt) => {
      const hero = this.hero;
      // fire fx at the scene
      m.fireT -= dt;
      if (m.fireT <= 0 && m.civs.some((c) => c.state === 'trapped')) {
        m.fireT = 0.15;
        _v.set(m.position.x + (Math.random() - 0.5) * 8, m.position.y + 0.5, m.position.z + (Math.random() - 0.5) * 8);
        this.game.fx?.burst?.(_v, { count: 5, color: Math.random() < 0.5 ? 0xff6622 : 0xffbb33, speed: 3, life: 0.8, size: 0.9, gravity: -4 });
        if (Math.random() < 0.15) this.game.fx?.dust?.(_v, 4, 1);
      }
      let carrying = null;
      for (const c of m.civs) if (c.state === 'carried' && c.carrier === hero) carrying = c;
      for (const c of m.civs) {
        if (m.done.has(c)) continue;
        if (!c.active || (c.state !== 'trapped' && c.state !== 'carried')) {
          m.done.add(c);
          m.lost++;
          continue;
        }
        if (!hero || !hero.alive) continue;
        const reach = 2.4 + hero.scale * 0.6;
        if (c.state === 'trapped' && !carrying && hero.position.distanceTo(c.pos) < reach) {
          c.state = 'carried';
          c.carrier = hero;
          c.body.setEnabled(false);
          carrying = c;
          this.game.ui?.toast?.('Civilian secured — get them to the safe zone!');
          this.game.audio?.play?.('ui_click', { volume: 0.6 });
        } else if (c.state === 'carried' && Math.hypot(hero.position.x - safe.x, hero.position.z - safe.z) < 10 && Math.abs(hero.position.y - safe.y) < 8) {
          m.done.add(c);
          m.rescued++;
          this.game.heroStats.rescued++;
          c.pos.set(safe.x + (Math.random() - 0.5) * 4, safe.y, safe.z + (Math.random() - 0.5) * 4);
          this.mgr.crowd.release(c);
          this.progress.addXP(25, 'Civilian rescued');
          carrying = null;
        }
      }
      if (m.beacon) m.beacon.visible = m.civs.some((c) => c.state === 'trapped' && !m.done.has(c));
      m.progressText = `${m.rescued}/${m.civs.length} rescued${carrying ? ' · carrying 1 — to the green beacon' : ''}`;
      if (m.done.size === m.civs.length) return m.rescued > 0 ? { done: true, xp: Math.round((m.xp * m.rescued) / m.civs.length) } : 'Nobody was saved';
      if (m.t > m.timeLimit) return 'Out of time';
    };
    m.cleanup = () => {
      for (const c of m.civs) if (c.reserved || c.state === 'carried') this.mgr.crowd.release(c);
    };
  }

  _start_boss(m) {
    const h = this.hero?.position ?? _v.set(0, 0, 0);
    this.findSite(110, 170, m.position);
    m.title = 'COLOSSUS ATTACK';
    m.xp = 600;
    m.timeLimit = 0;
    const boss = this.mgr.enemies.spawn('boss', m.position, { mission: m, healthMul: 1 + ((this.game.level ?? 1) - 1) * 0.15 });
    boss.yaw = Math.atan2(h.x - m.position.x, h.z - m.position.z);
    m.enemies.push(boss);
    m.boss = boss;
    m.beacon = new Beacon(this.game, m.color, { ringRadius: 12 }).follow(boss.pos);
    this.game.fx?.shake?.(0.6, 1.2);
    this.game.audio?.play?.('roar', { volume: 1 });
    this.mgr.crowd.panic(m.position.x, m.position.z, 150, 20);
    m.update = () => {
      const b = m.boss;
      m.progressText = `Colossus ${Math.max(0, Math.ceil((b.health / b.maxHealth) * 100))}%`;
      if (!b.alive) return 'done';
    };
  }

  // -------------------------------------------------------------------- update
  update(dt) {
    for (let i = this.lingering.length - 1; i >= 0; i--) {
      const l = this.lingering[i];
      l.t -= dt;
      if (l.t <= 0) {
        this.lingering.splice(i, 1);
        l.fn();
      }
    }
    const m = this.active;
    if (!m) {
      if (this.enabled && this.hero && this.hero.alive) {
        this.nextT -= dt;
        if (this.nextT <= 0) this.start();
      }
    } else {
      m.t += dt;
      const r = m.update?.(dt);
      if (r === 'done') this.complete();
      else if (r && typeof r === 'object' && r.done) this.complete(r.xp, r.note);
      else if (typeof r === 'string') this.fail(r);
      m.beacon?.update(dt);
      m.beacon2?.update(dt);
    }
    // markers for UI
    this.markers.length = 0;
    if (this.active) {
      this.markers.push({ position: this.active.position, color: this.active.color, label: this.active.title });
      if (this.active.safe) this.markers.push({ position: this.active.safe, color: COLORS.safe, label: 'Safe zone' });
    }
    this.objT -= dt;
    if (this.objT <= 0) this._objective();
  }

  _objective(force = false) {
    this.objT = 0.5;
    const g = this.game;
    const m = this.active;
    let text;
    if (m) {
      const d = this.hero ? Math.round(this.hero.position.distanceTo(m.type === 'rescue' && m.civs?.some((c) => c.state === 'carried') ? m.safe : m.position)) : 0;
      const left = m.timeLimit ? ` · ${Math.max(0, Math.ceil(m.timeLimit - m.t))}s` : '';
      text = `${m.title}: ${m.progressText ?? ''}${d > 15 ? ` · ${d} m` : ''}${left}`;
    } else {
      const chaos = Math.round(g.chaos ?? 0);
      text = `Patrol the city · Lv ${g.level} (${g.xp}/${this.progress.xpToNext()} XP)${chaos > 0 ? ` · Chaos ${chaos}%` : ''}`;
    }
    if (force || text !== this.lastObjective) {
      this.lastObjective = text;
      g.ui?.setObjective?.(text);
    }
  }
}
