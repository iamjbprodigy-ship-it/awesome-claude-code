import * as THREE from 'three';

/**
 * Titan-specific visuals (pooled, cheap):
 *   - ground cracks: jagged glowing fissures that cool from molten orange to black, then fade
 *   - clap waves: forward-travelling expanding pressure rings (vertical, facing the cone direction)
 *   - charge ring: ground ring under Titan that tightens while the leap charges
 */
const _a = new THREE.Vector3();
const _side = new THREE.Vector3();
const _z = new THREE.Vector3(0, 0, 1);

export class TitanFx {
  constructor(game) {
    this.game = game;
    this.scene = game.scene;
    this.cracks = [];
    this.waves = [];
    this.maxCracks = game.quality === 'low' ? 24 : game.quality === 'medium' ? 40 : 64;

    this.waveGeo = new THREE.RingGeometry(0.7, 1, 40);
    this.chargeMat = new THREE.MeshBasicMaterial({
      color: 0xff7a22,
      transparent: true,
      opacity: 0,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    const cg = new THREE.RingGeometry(0.85, 1, 48);
    cg.rotateX(-Math.PI / 2);
    this.chargeRing = new THREE.Mesh(cg, this.chargeMat);
    this.chargeRing.visible = false;
    this.chargeRing.frustumCulled = false;
    this.scene.add(this.chargeRing);
  }

  groundY(x, z, fromY) {
    const hit = this.game.physics.raycast({ x, y: fromY + 2, z }, { x: 0, y: -1, z: 0 }, 30, 0x0001);
    return hit ? hit.point.y : fromY;
  }

  /**
   * Fissures radiating from `pos` in direction `dir` (horizontal), within +/- `spread` radians.
   * count fissures of up to `length` metres.
   */
  coneCracks(pos, dir, length, spread, count, width = 0.35) {
    const baseAng = Math.atan2(dir.x, dir.z);
    for (let i = 0; i < count; i++) {
      const ang = baseAng + (count === 1 ? 0 : (i / (count - 1) - 0.5) * 2 * spread) + (Math.random() - 0.5) * 0.25;
      this._crack(pos, ang, length * (0.6 + Math.random() * 0.4), width);
    }
  }

  radialCracks(pos, length, count, width = 0.45) {
    for (let i = 0; i < count; i++) this._crack(pos, (i / count) * Math.PI * 2 + Math.random() * 0.5, length * (0.5 + Math.random() * 0.5), width);
  }

  _crack(pos, ang, length, width) {
    const segs = Math.max(4, Math.round(length / 1.2));
    const verts = [];
    const cols = [];
    let x = pos.x,
      z = pos.z;
    const y0 = this.groundY(pos.x, pos.z, pos.y) + 0.04;
    let a = ang;
    const step = length / segs;
    // 3 verts per row: charred edge | molten core | charred edge
    for (let s = 0; s <= segs; s++) {
      const w = width * (1 - s / (segs + 1)) * (0.6 + Math.random() * 0.6);
      _side.set(Math.cos(a), 0, -Math.sin(a)).multiplyScalar(w);
      verts.push(x - _side.x, y0, z - _side.z, x, y0, z, x + _side.x, y0, z + _side.z);
      const heat = 1 - s / (segs + 1);
      cols.push(0.05, 0.045, 0.04, 1, 0.3 + heat * 0.35, 0.04, 0.05, 0.045, 0.04);
      x += Math.sin(a) * step;
      z += Math.cos(a) * step;
      a += (Math.random() - 0.5) * 0.7;
    }
    const idx = [];
    for (let s = 0; s < segs; s++) {
      const i = s * 3;
      idx.push(i, i + 3, i + 1, i + 1, i + 3, i + 4, i + 1, i + 4, i + 2, i + 2, i + 4, i + 5);
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(verts, 3));
    geo.setAttribute('color', new THREE.Float32BufferAttribute(cols, 3));
    geo.setIndex(idx);
    const mat = new THREE.MeshBasicMaterial({
      vertexColors: true,
      transparent: true,
      opacity: 1,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      side: THREE.DoubleSide,
    });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.renderOrder = 2;
    mesh.frustumCulled = false;
    this.scene.add(mesh);
    this.cracks.push({ mesh, t: 0, life: 7 + Math.random() * 3 });
    while (this.cracks.length > this.maxCracks) this._killCrack(this.cracks.shift());
  }

  _killCrack(c) {
    this.scene.remove(c.mesh);
    c.mesh.geometry.dispose();
    c.mesh.material.dispose();
  }

  /** Expanding forward pressure ring. */
  wave(origin, dir, speed = 45, life = 0.55, startR = 1.5, endR = 12, color = 0xffd6a0) {
    let w = this.waves.find((x) => !x.mesh.visible);
    if (!w) {
      const mat = new THREE.MeshBasicMaterial({ color, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide });
      const mesh = new THREE.Mesh(this.waveGeo, mat);
      mesh.frustumCulled = false;
      this.scene.add(mesh);
      w = { mesh };
      this.waves.push(w);
    }
    w.mesh.visible = true;
    w.mesh.material.color.set(color);
    w.mesh.position.copy(origin);
    w.mesh.quaternion.setFromUnitVectors(_z, _a.copy(dir).normalize());
    w.dir = dir.clone().normalize();
    w.speed = speed;
    w.t = 0;
    w.life = life;
    w.r0 = startR;
    w.r1 = endR;
  }

  /** charge01 in 0..1; pass null to hide. */
  charge(pos, charge01) {
    if (charge01 == null) {
      this.chargeRing.visible = false;
      return;
    }
    this.chargeRing.visible = true;
    this.chargeRing.position.set(pos.x, pos.y + 0.08, pos.z);
    const r = 7 - charge01 * 4.5;
    this.chargeRing.scale.setScalar(r);
    this.chargeMat.opacity = 0.25 + charge01 * 0.6;
    this.chargeMat.color.setRGB(1, 0.4 + charge01 * 0.4, 0.1 + charge01 * 0.4);
  }

  update(dt) {
    for (let i = this.cracks.length - 1; i >= 0; i--) {
      const c = this.cracks[i];
      c.t += dt;
      const k = c.t / c.life;
      // cool: orange -> dark char over first 40%, then fade
      const col = c.mesh.material.color;
      const cool = Math.min(c.t / (c.life * 0.4), 1);
      col.setRGB(1 - cool * 0.85, 1 - cool * 0.9, 1 - cool * 0.9);
      c.mesh.material.opacity = k < 0.75 ? 1 : Math.max(0, 1 - (k - 0.75) / 0.25);
      if (k >= 1) {
        this._killCrack(c);
        this.cracks.splice(i, 1);
      }
    }
    for (const w of this.waves) {
      if (!w.mesh.visible) continue;
      w.t += dt;
      const k = w.t / w.life;
      if (k >= 1) {
        w.mesh.visible = false;
        continue;
      }
      w.mesh.position.addScaledVector(w.dir, w.speed * dt);
      w.mesh.scale.setScalar(w.r0 + (w.r1 - w.r0) * Math.sqrt(k));
      w.mesh.material.opacity = (1 - k) * 0.8;
    }
  }

  dispose() {
    for (const c of this.cracks) this._killCrack(c);
    this.cracks.length = 0;
    for (const w of this.waves) {
      this.scene.remove(w.mesh);
      w.mesh.material.dispose();
    }
    this.waves.length = 0;
    this.waveGeo.dispose();
    this.scene.remove(this.chargeRing);
    this.chargeRing.geometry.dispose();
    this.chargeMat.dispose();
  }
}

