import * as THREE from 'three';

/**
 * Small pooled surface marks: heat-vision scorch (glowing molten core that cools), frost patches, impact craters.
 *   decals.add(point, normal, type, size)   type: 'scorch' | 'frost' | 'crater'
 */
const TYPES = {
  scorch: { color: 0x14100c, glow: 0xff6a1a, life: 14, glowLife: 1.6, opacity: 0.85 },
  frost: { color: 0xd8f1ff, glow: 0x9fe0ff, life: 9, glowLife: 0.6, opacity: 0.75 },
  crater: { color: 0x3a322a, glow: 0xffc040, life: 25, glowLife: 2.5, opacity: 0.6 },
};

export class Decals {
  constructor(game, max = 48) {
    this.game = game;
    this.max = max;
    this.pool = [];
    this.geo = new THREE.CircleGeometry(1, 14);
    this.cursor = 0;
    // soft radial falloff with a slightly ragged rim
    const cv = document.createElement('canvas');
    cv.width = cv.height = 64;
    const cx = cv.getContext('2d');
    const gr = cx.createRadialGradient(32, 32, 2, 32, 32, 32);
    gr.addColorStop(0, '#fff');
    gr.addColorStop(0.55, '#ddd');
    gr.addColorStop(0.8, '#555');
    gr.addColorStop(1, '#000');
    cx.fillStyle = gr;
    cx.fillRect(0, 0, 64, 64);
    this.alpha = new THREE.CanvasTexture(cv);
  }

  _make() {
    const mat = new THREE.MeshBasicMaterial({ alphaMap: this.alpha, transparent: true, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 });
    const mesh = new THREE.Mesh(this.geo, mat);
    const glowMat = new THREE.MeshBasicMaterial({ alphaMap: this.alpha, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, polygonOffset: true, polygonOffsetFactor: -3, polygonOffsetUnits: -3 });
    const glow = new THREE.Mesh(this.geo, glowMat);
    glow.scale.setScalar(0.55);
    glow.position.z = 0.005;
    mesh.add(glow);
    mesh.renderOrder = 2;
    this.game.scene.add(mesh);
    return { mesh, glow, t: 0, type: null, active: false };
  }

  add(point, normal, type = 'scorch', size = 0.6) {
    const cfg = TYPES[type] ?? TYPES.scorch;
    let d;
    if (this.pool.length < this.max) {
      d = this._make();
      this.pool.push(d);
    } else {
      d = this.pool[this.cursor];
      this.cursor = (this.cursor + 1) % this.max;
    }
    d.type = cfg;
    d.t = 0;
    d.active = true;
    d.mesh.visible = true;
    d.mesh.material.color.set(cfg.color);
    d.mesh.material.opacity = cfg.opacity;
    d.glow.material.color.set(cfg.glow);
    d.glow.material.opacity = 1;
    d.mesh.position.copy(point).addScaledVector(normal, 0.03);
    d.mesh.lookAt(point.x + normal.x, point.y + normal.y, point.z + normal.z);
    d.mesh.rotateZ(Math.random() * Math.PI * 2);
    d.mesh.scale.setScalar(size * (0.85 + Math.random() * 0.3));
    return d;
  }

  update(dt) {
    for (const d of this.pool) {
      if (!d.active) continue;
      d.t += dt;
      const c = d.type;
      if (d.t >= c.life) {
        d.active = false;
        d.mesh.visible = false;
        continue;
      }
      const fade = d.t > c.life * 0.7 ? 1 - (d.t - c.life * 0.7) / (c.life * 0.3) : 1;
      d.mesh.material.opacity = c.opacity * fade;
      d.glow.material.opacity = Math.max(0, 1 - d.t / c.glowLife);
      d.glow.visible = d.glow.material.opacity > 0.01;
    }
  }

  dispose() {
    for (const d of this.pool) {
      this.game.scene.remove(d.mesh);
      d.mesh.material.dispose();
      d.glow.material.dispose();
    }
    this.pool.length = 0;
    this.geo.dispose();
    this.alpha.dispose();
  }
}
