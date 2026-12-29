import * as THREE from 'three';
import { G, groups } from '../../core/Physics.js';

/**
 * Lift / carry / throw for Titan.
 * Prefers the Destruction contract (findGrabbable / grab -> handle.setTransform / release) and falls back to
 * driving Rapier bodies directly (switch to kinematic while held, back to dynamic on throw).
 * Also tracks thrown objects as projectiles and applies impact damage via game.damage.
 */
const _v = new THREE.Vector3();
const _p = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _axis = new THREE.Vector3();
const _Y = new THREE.Vector3(0, 1, 0);
const _X = new THREE.Vector3(1, 0, 0);
const _Z = new THREE.Vector3(0, 0, 1);

const GRABBABLE_TYPES = new Set(['prop', 'debris', 'car', 'vehicle', 'lamppost', 'chunk', 'crate']);

export class GrabSystem {
  constructor(game, titan) {
    this.game = game;
    this.titan = titan;
    this.held = null; // { item, body, collider, handle, mass, half, club, useDestruction, savedGroups }
    this.projectiles = [];
    this.spawned = []; // chunks Titan ripped out himself
  }

  get holding() {
    return !!this.held;
  }

  // ------------------------------------------------------------------ find
  find(pos, radius) {
    const d = this.game.destruction;
    let item = null;
    try {
      item = d?.findGrabbable?.(pos, radius) ?? null;
    } catch (e) {
      item = null;
    }
    if (item && (item.entry?.body || item.body || item.mesh)) return item;
    // fallback: nearest tracked dynamic body that looks liftable
    let best = null,
      bd = Infinity;
    for (const e of this.game.physics.dynamicsInRadius(pos, radius)) {
      const ud = e.userData ?? {};
      if (ud.type === 'npc' || ud.type === 'hero' || ud.noGrab) continue;
      if (ud.type && !GRABBABLE_TYPES.has(ud.type) && !ud.grabbable) continue;
      if (e.body.isKinematic?.() || this.projectiles.some((p) => p.body === e.body)) continue;
      const m = e.body.mass();
      if (m > 60000) continue;
      const t = e.body.translation();
      const dist = Math.hypot(t.x - pos.x, t.y - pos.y, t.z - pos.z);
      if (dist < bd) {
        bd = dist;
        best = { entry: e, mass: m, mesh: e.mesh, kind: ud.kind ?? ud.type };
      }
    }
    return best;
  }

  // ------------------------------------------------------------------ grab
  grab(item) {
    if (!item || this.held) return false;
    const body = item.entry?.body ?? item.body ?? null;
    const collider = item.entry?.collider ?? item.collider ?? body?.collider?.(0) ?? null;
    let handle = null;
    try {
      handle = this.game.destruction?.grab?.(item) ?? null;
    } catch (e) {
      handle = null;
    }
    const useDestruction = !!(handle && typeof handle.setTransform === 'function');
    if (!useDestruction && !body) return false;

    const R = this.game.R;
    let savedGroups = null;
    if (collider) {
      try {
        savedGroups = collider.collisionGroups();
        // don't let the carried object shove Titan's own capsule around
        collider.setCollisionGroups(groups(savedGroups >>> 16, (savedGroups & 0xffff) & ~G.HERO & ~G.NPC));
      } catch (e) {
        savedGroups = null;
      }
    }
    if (!useDestruction) {
      body.setBodyType(R.RigidBodyType.KinematicPositionBased, true);
      body.setLinvel({ x: 0, y: 0, z: 0 }, true);
      body.setAngvel({ x: 0, y: 0, z: 0 }, true);
    }
    const mass = item.mass ?? (body ? body.mass() : 1000);
    const half = extents(collider, item.mesh);
    const sorted = [half.x, half.y, half.z].sort((a, b) => b - a);
    const kind = String(item.kind ?? item.type ?? item.entry?.userData?.kind ?? item.entry?.userData?.type ?? '');
    const club = /lamp|pole|post|sign|pipe|beam|girder/i.test(kind) || (sorted[0] > 1.2 && sorted[0] > sorted[1] * 3);
    // which local axis is longest (for club orientation)
    const longAxis = half.y >= half.x && half.y >= half.z ? _Y : half.x >= half.z ? _X : _Z;
    const startQ = body ? new THREE.Quaternion().copy(body.rotation()) : new THREE.Quaternion();
    // carry it upright-ish: keep yaw, kill roll/pitch over time
    this.held = { item, body, collider, handle, useDestruction, savedGroups, mass, half, club, longAxis: longAxis.clone(), q: startQ, t: 0 };
    return true;
  }

  /** Called every frame while holding. */
  update(dt) {
    const h = this.held;
    if (h) {
      h.t += dt;
      const hero = this.titan.hero;
      const model = this.titan.model;
      if (h.club) {
        // grip in right fist, shaft along forearm
        const fore = model.parts.foreR;
        fore.updateWorldMatrix(true, false);
        const elbow = fore.getWorldPosition(_v);
        const fist = fore.localToWorld(_p.set(0, -0.42, 0));
        _axis.copy(fist).sub(elbow).normalize();
        const len = Math.max(h.half.x, h.half.y, h.half.z);
        _p.copy(fist).addScaledVector(_axis, len * 0.75);
        _q.setFromUnitVectors(h.longAxis, _axis);
        h.q.slerp(_q, 1 - Math.exp(-dt * 25));
        this._safeSet(h, _p, h.q);
      } else {
        const lift = Math.min(h.t / 0.25, 1);
        const top = hero.position.y + 1.85 * model.group.scale.y;
        _p.copy(hero.position);
        _p.y = hero.position.y + (top - hero.position.y) * (0.5 + 0.5 * lift) + h.half.y + 0.15;
        // a little in front of the face so the camera sees it
        const f = hero.forward(_v);
        _p.addScaledVector(f, 0.4 * hero.scale);
        _q.setFromAxisAngle(_Y, hero.facing);
        h.q.slerp(_q, 1 - Math.exp(-dt * 8));
        this._safeSet(h, _p, h.q);
      }
    }
    this._updateProjectiles(dt);
    // expire self-spawned chunks
    for (let i = this.spawned.length - 1; i >= 0; i--) {
      const s = this.spawned[i];
      s.age += dt;
      if (s.age > 45 && (!this.held || this.held.body !== s.entry.body)) {
        this._removeSpawned(s);
        this.spawned.splice(i, 1);
      }
    }
  }

  _safeSet(h, pos, quat) {
    try {
      this._set(h, pos, quat);
    } catch (e) {
      // body was removed underneath us (e.g. Destruction recycled it)
      this.held = null;
    }
  }

  _set(h, pos, quat) {
    if (h.useDestruction) {
      try {
        h.handle.setTransform(pos, quat);
        return;
      } catch (e) {
        if (!h.body) return;
      }
    }
    if (!h.body?.isValid?.()) throw new Error('held body was removed');
    h.body.setNextKinematicTranslation({ x: pos.x, y: pos.y, z: pos.z });
    h.body.setNextKinematicRotation({ x: quat.x, y: quat.y, z: quat.z, w: quat.w });
  }

  /** Throw held object with `velocity`. Returns the mass thrown (0 if nothing). */
  release(velocity, opts = {}) {
    const h = this.held;
    if (!h) return 0;
    this.held = null;
    const R = this.game.R;
    let released = false;
    if (h.useDestruction) {
      try {
        this.game.destruction.release(h.item, velocity);
        released = true;
      } catch (e) {
        released = false;
      }
    }
    if (h.body && !h.body.isValid?.()) h.body = null;
    if (h.body) {
      try {
        if (!h.body.isDynamic()) h.body.setBodyType(R.RigidBodyType.Dynamic, true);
        const lv = h.body.linvel();
        if (!released || Math.hypot(lv.x, lv.y, lv.z) < 1) {
          h.body.setLinvel({ x: velocity.x, y: velocity.y, z: velocity.z }, true);
        }
        const spin = opts.spin ?? 2;
        h.body.setAngvel({ x: (Math.random() - 0.5) * spin, y: (Math.random() - 0.5) * spin, z: (Math.random() - 0.5) * spin }, true);
        h.body.setCcdEnabled?.(true);
        h.body.wakeUp();
      } catch (e) {
        /* body gone */
      }
    }
    if (h.body && velocity.lengthSq() > 4) {
      this.projectiles.push({
        body: h.body,
        collider: h.collider,
        savedGroups: h.savedGroups,
        mass: h.mass,
        radius: Math.max(h.half.x, h.half.y, h.half.z),
        t: 0,
        prev: new THREE.Vector3().copy(h.body.translation()),
        prevSpeed: velocity.length(),
        mult: opts.mult ?? 1,
        hits: 0,
      });
    } else if (h.collider && h.savedGroups != null) {
      try {
        h.collider.setCollisionGroups(h.savedGroups);
      } catch (e) {
        /* ignore */
      }
    }
    return h.mass;
  }

  _updateProjectiles(dt) {
    const game = this.game;
    for (let i = this.projectiles.length - 1; i >= 0; i--) {
      const p = this.projectiles[i];
      p.t += dt;
      let alive = true;
      let t, v;
      try {
        if (!p.body.isValid()) throw new Error('gone');
        t = p.body.translation();
        v = p.body.linvel();
      } catch (e) {
        alive = false;
      }
      if (!alive) {
        this.projectiles.splice(i, 1);
        continue;
      }
      // restore collision with hero/NPCs once clear of Titan's hands
      if (p.savedGroups != null && p.t > 0.25) {
        try {
          p.collider.setCollisionGroups(p.savedGroups);
        } catch (e) {
          /* ignore */
        }
        p.savedGroups = null;
      }
      const speed = Math.hypot(v.x, v.y, v.z);
      _p.set(t.x, t.y, t.z);
      let impact = null;
      // swept ray from last position (catches buildings/NPCs before physics resolves the hit)
      _v.copy(_p).sub(p.prev);
      const travel = _v.length();
      if (travel > 0.01 && dt > 0) {
        _v.multiplyScalar(1 / travel);
        const hit = game.physics.raycast(p.prev, _v, travel + p.radius + speed * dt, ~(G.HERO | G.SENSOR) & 0xffff, p.body);
        if (hit && hit.userData?.type !== 'ground' && p.prevSpeed > 10) impact = hit.point;
      }
      // NPCs in the way
      if (!impact && p.prevSpeed > 10) {
        const near = game.npcs?.findTargets?.(_p, p.radius + 1.2);
        if (near && near.length) impact = _p.clone();
      }
      // sudden deceleration = it hit something (incl. ground at speed)
      if (!impact && p.prevSpeed > 14 && speed < p.prevSpeed * 0.55) impact = _p.clone();
      if (impact && p.hits < 3) {
        const sp = Math.max(p.prevSpeed, speed);
        const power = Math.min(Math.max((p.mass * sp) / 20, 200), 18000) * p.mult;
        const radius = 1.5 + Math.cbrt(p.mass) * 0.22;
        const dir = new THREE.Vector3(v.x, v.y, v.z).normalize();
        game.damage(impact.clone ? impact.clone() : impact, radius, power, {
          kind: 'impact',
          fromHero: true,
          direction: dir,
          impulse: power * 1.2,
          projectile: true,
        });
        game.fx?.dust?.(impact, radius, 4);
        game.fx?.burst?.(impact, { count: 18, color: 0xcfc4b0, speed: 10, life: 0.7, size: 0.6 });
        game.fx?.shake?.(Math.min(power / 15000, 0.8), 0.25);
        game.audio?.play?.(p.mass > 800 ? 'smash' : 'punch', { position: impact, volume: 1 });
        this.titan.addRage(Math.min(power / 1500, 6));
        p.hits++;
        p.prevSpeed = speed * 0.5;
      } else {
        p.prevSpeed = speed;
      }
      p.prev.copy(_p);
      if (p.t > 6 || (p.t > 0.5 && speed < 2) || p.hits >= 3) {
        if (p.savedGroups != null) {
          try {
            p.collider.setCollisionGroups(p.savedGroups);
          } catch (e) {
            /* ignore */
          }
        }
        this.projectiles.splice(i, 1);
      }
    }
  }

  /**
   * Tear a concrete/asphalt slab out of a surface and return a grabbable item for it.
   * kind: 'wall' | 'ground'
   */
  spawnChunk(pos, kind = 'wall', normal = null) {
    const game = this.game;
    const sx = 1.4 + Math.random() * 0.8,
      sy = kind === 'ground' ? 0.5 + Math.random() * 0.3 : 1.1 + Math.random() * 0.6,
      sz = 1.2 + Math.random() * 0.7;
    const geo = new THREE.BoxGeometry(sx, sy, sz);
    // rough up the box a little
    const pa = geo.attributes.position;
    for (let i = 0; i < pa.count; i++) {
      pa.setXYZ(i, pa.getX(i) * (0.85 + Math.random() * 0.3), pa.getY(i) * (0.85 + Math.random() * 0.3), pa.getZ(i) * (0.85 + Math.random() * 0.3));
    }
    geo.computeVertexNormals();
    const mat = new THREE.MeshStandardMaterial({ color: kind === 'ground' ? 0x3a3c40 : 0x9a9790, roughness: 0.95, flatShading: true });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.castShadow = true;
    const p = pos.clone();
    if (normal) p.addScaledVector(normal, Math.max(sx, sz) * 0.6);
    else p.y += sy;
    mesh.position.copy(p);
    game.scene.add(mesh);
    const entry = game.physics.addDynamic(mesh, { type: 'box', size: new THREE.Vector3(sx * 0.9, sy * 0.9, sz * 0.9) }, {
      density: 1100,
      group: G.DEBRIS,
      userData: { type: 'debris', kind: 'chunk', titanChunk: true },
      ccd: true,
    });
    const s = { entry, mesh, age: 0 };
    this.spawned.push(s);
    while (this.spawned.length > 10) this._removeSpawned(this.spawned.shift());
    return { entry, mass: entry.body.mass(), mesh, kind: 'chunk' };
  }

  _removeSpawned(s) {
    if (this.held?.body === s.entry.body) return;
    this.projectiles = this.projectiles.filter((p) => p.body !== s.entry.body);
    try {
      this.game.physics.remove(s.entry);
    } catch (e) {
      /* already gone */
    }
    this.game.scene.remove(s.mesh);
    s.mesh.geometry.dispose();
    s.mesh.material.dispose();
  }

  dispose() {
    if (this.held) this.release(new THREE.Vector3(0, -1, 0));
    for (const p of this.projectiles) {
      if (p.savedGroups != null) {
        try {
          p.collider.setCollisionGroups(p.savedGroups);
        } catch (e) {
          /* ignore */
        }
      }
    }
    this.projectiles.length = 0;
    for (const s of this.spawned) this._removeSpawned(s);
    this.spawned.length = 0;
  }
}

/** Approximate half extents of a Rapier collider (falls back to mesh bounds). */
function extents(collider, mesh) {
  const out = new THREE.Vector3(0.5, 0.5, 0.5);
  try {
    if (collider) {
      const he = collider.halfExtents?.();
      if (he && he.x != null) return out.set(he.x, he.y, he.z);
      const r = collider.radius?.();
      const hh = collider.halfHeight?.();
      if (r != null && hh != null) return out.set(r, hh + r, r);
      if (r != null) return out.set(r, r, r);
    }
  } catch (e) {
    /* fall through */
  }
  if (mesh && !mesh.isInstancedMesh) {
    const box = new THREE.Box3().setFromObject(mesh);
    if (!box.isEmpty()) {
      box.getSize(out).multiplyScalar(0.5);
      return out;
    }
  }
  return out;
}

