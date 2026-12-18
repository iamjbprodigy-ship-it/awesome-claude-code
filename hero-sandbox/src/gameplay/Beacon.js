import * as THREE from 'three';

/**
 * World-space objective marker: a tall pillar of light visible across the city (ignores fog) + pulsing ground ring.
 *   const b = new Beacon(game, color, { height, radius })
 *   b.setPosition(v) / b.follow(vector3Ref) / b.update(dt) / b.dispose()
 */
let ringGeo = null;
let pillarGeo = null;

export class Beacon {
  constructor(game, color = 0xffcc33, opts = {}) {
    this.game = game;
    const h = opts.height ?? 320;
    const r = opts.radius ?? 2.2;
    pillarGeo ??= new THREE.CylinderGeometry(1, 1, 1, 16, 1, true).translate(0, 0.5, 0);
    ringGeo ??= new THREE.RingGeometry(0.85, 1, 40).rotateX(-Math.PI / 2);
    const mk = (opacity) =>
      new THREE.MeshBasicMaterial({
        color,
        transparent: true,
        opacity,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        side: THREE.DoubleSide,
        fog: false,
      });
    this.group = new THREE.Group();
    this.outer = new THREE.Mesh(pillarGeo, mk(0.22));
    this.outer.scale.set(r, h, r);
    this.inner = new THREE.Mesh(pillarGeo, mk(0.55));
    this.inner.scale.set(r * 0.3, h, r * 0.3);
    this.ring = new THREE.Mesh(ringGeo, mk(0.8));
    this.ring.position.y = 0.15;
    this.ringR = opts.ringRadius ?? 6;
    for (const m of [this.outer, this.inner, this.ring]) {
      m.frustumCulled = false;
      m.renderOrder = 5;
      this.group.add(m);
    }
    this.target = null;
    this.t = Math.random() * 3;
    game.scene.add(this.group);
  }

  setPosition(v) {
    this.target = null;
    this.group.position.set(v.x, v.y, v.z);
    return this;
  }

  follow(ref) {
    this.target = ref;
    return this;
  }

  get position() {
    return this.group.position;
  }

  set visible(v) {
    this.group.visible = v;
  }

  update(dt) {
    this.t += dt;
    if (this.target) this.group.position.set(this.target.x, this.target.y, this.target.z);
    const k = (this.t * 0.6) % 1;
    const s = this.ringR * (0.3 + k);
    this.ring.scale.set(s, 1, s);
    this.ring.material.opacity = 0.8 * (1 - k);
    this.inner.material.opacity = 0.45 + Math.sin(this.t * 4) * 0.15;
    // keep the pillar readable when the camera is far away
    const cam = this.game.camera;
    const d = cam ? cam.position.distanceTo(this.group.position) : 100;
    const w = Math.max(1, d / 90);
    this.outer.scale.x = this.outer.scale.z = 2.2 * w;
    this.inner.scale.x = this.inner.scale.z = 0.66 * w;
  }

  dispose() {
    this.game.scene.remove(this.group);
    this.outer.material.dispose();
    this.inner.material.dispose();
    this.ring.material.dispose();
  }
}
