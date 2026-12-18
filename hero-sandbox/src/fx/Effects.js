import * as THREE from 'three';

/**
 * Shared visual effects. Pooled & cheap enough for mobile.
 *   fx.burst(pos, {count, color, speed, life, size, gravity, spread, dir})   sparks/dust
 *   fx.dust(pos, radius)                                                      grey debris dust cloud
 *   fx.shockwave(pos, radius, color, life)                                    expanding ground ring
 *   fx.flash(pos, color, intensity, distance, life)                           transient point light
 *   fx.beam(color, width) -> handle {set(from,to), visible, dispose()}       persistent beam (heat vision, repulsor)
 *   fx.tracer(from, to, color, width, life)                                   one-shot beam
 *   fx.shake(amount, duration)                                                camera shake
 */
const MAX_PARTICLES = 2500;
const _c = new THREE.Color();

export class Effects {
  constructor(game) {
    this.game = game;
    const scene = game.scene;

    // ---- particle pool (single Points draw call) ----
    this.pos = new Float32Array(MAX_PARTICLES * 3);
    this.col = new Float32Array(MAX_PARTICLES * 3);
    this.size = new Float32Array(MAX_PARTICLES);
    this.vel = new Float32Array(MAX_PARTICLES * 3);
    this.life = new Float32Array(MAX_PARTICLES);
    this.maxLife = new Float32Array(MAX_PARTICLES);
    this.grav = new Float32Array(MAX_PARTICLES);
    this.baseSize = new Float32Array(MAX_PARTICLES);
    this.cursor = 0;
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(this.pos, 3).setUsage(THREE.DynamicDrawUsage));
    geo.setAttribute('color', new THREE.BufferAttribute(this.col, 3).setUsage(THREE.DynamicDrawUsage));
    geo.setAttribute('size', new THREE.BufferAttribute(this.size, 1).setUsage(THREE.DynamicDrawUsage));
    const mat = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      vertexColors: true,
      uniforms: { scale: { value: 400 } },
      vertexShader: `attribute float size; varying vec3 vColor; uniform float scale;
        void main(){ vColor=color; vec4 mv=modelViewMatrix*vec4(position,1.0);
        gl_PointSize = size * scale / max(-mv.z, 0.1); gl_Position=projectionMatrix*mv; }`,
      fragmentShader: `varying vec3 vColor; void main(){ vec2 d=gl_PointCoord-0.5; float a=1.0-smoothstep(0.2,0.5,length(d));
        if(a<=0.0) discard; gl_FragColor=vec4(vColor*a, a); }`,
    });
    this.points = new THREE.Points(geo, mat);
    this.points.frustumCulled = false;
    scene.add(this.points);

    // dust uses normal blending
    this.dustPool = [];
    this.rings = [];
    this.lights = [];
    this.tracers = [];
    this.shakeAmt = 0;
    this.shakeTime = 0;

    this.ringGeo = new THREE.RingGeometry(0.85, 1, 48);
    this.ringGeo.rotateX(-Math.PI / 2);
    this.dustGeo = new THREE.IcosahedronGeometry(1, 0);

    // light pool (mobile: keep tiny)
    for (let i = 0; i < 4; i++) {
      const l = new THREE.PointLight(0xffffff, 0, 30, 2);
      l.visible = false;
      scene.add(l);
      this.lights.push({ light: l, t: 0, life: 1, intensity: 0 });
    }
  }

  burst(p, o = {}) {
    const count = o.count ?? 30;
    const speed = o.speed ?? 8;
    const life = o.life ?? 0.8;
    const size = o.size ?? 0.5;
    const gravity = o.gravity ?? 9.81;
    _c.set(o.color ?? 0xffaa33);
    for (let n = 0; n < count; n++) {
      const i = this.cursor;
      this.cursor = (this.cursor + 1) % MAX_PARTICLES;
      this.pos[i * 3] = p.x;
      this.pos[i * 3 + 1] = p.y;
      this.pos[i * 3 + 2] = p.z;
      let vx = Math.random() * 2 - 1,
        vy = Math.random() * 2 - 1,
        vz = Math.random() * 2 - 1;
      const l = Math.hypot(vx, vy, vz) || 1;
      const s = speed * (0.3 + Math.random() * 0.7);
      vx = (vx / l) * s;
      vy = (vy / l) * s;
      vz = (vz / l) * s;
      if (o.dir) {
        const sp = o.spread ?? 0.4;
        vx = o.dir.x * speed + vx * sp;
        vy = o.dir.y * speed + vy * sp;
        vz = o.dir.z * speed + vz * sp;
      }
      this.vel[i * 3] = vx;
      this.vel[i * 3 + 1] = vy;
      this.vel[i * 3 + 2] = vz;
      this.col[i * 3] = _c.r;
      this.col[i * 3 + 1] = _c.g;
      this.col[i * 3 + 2] = _c.b;
      this.life[i] = this.maxLife[i] = life * (0.6 + Math.random() * 0.4);
      this.baseSize[i] = this.size[i] = size * (0.5 + Math.random());
      this.grav[i] = gravity;
    }
  }

  dust(p, radius = 4, count = 8) {
    for (let n = 0; n < count; n++) {
      let d = this.dustPool.find((x) => !x.mesh.visible);
      if (!d) {
        if (this.dustPool.length > 60) return;
        const mesh = new THREE.Mesh(
          this.dustGeo,
          new THREE.MeshLambertMaterial({ color: 0x8a8378, transparent: true, opacity: 0.6, depthWrite: false }),
        );
        this.game.scene.add(mesh);
        d = { mesh, t: 0, life: 1, v: new THREE.Vector3(), s: 1 };
        this.dustPool.push(d);
      }
      d.mesh.visible = true;
      d.mesh.position.set(p.x + (Math.random() - 0.5) * radius, p.y + Math.random() * radius * 0.3, p.z + (Math.random() - 0.5) * radius);
      d.v.set((Math.random() - 0.5) * 3, Math.random() * 2, (Math.random() - 0.5) * 3);
      d.t = 0;
      d.life = 2 + Math.random() * 2;
      d.s = radius * (0.3 + Math.random() * 0.4);
    }
  }

  shockwave(p, radius = 10, color = 0xffffff, life = 0.5) {
    let r = this.rings.find((x) => !x.mesh.visible);
    if (!r) {
      const mesh = new THREE.Mesh(
        this.ringGeo,
        new THREE.MeshBasicMaterial({ color, transparent: true, side: THREE.DoubleSide, depthWrite: false, blending: THREE.AdditiveBlending }),
      );
      this.game.scene.add(mesh);
      r = { mesh, t: 0 };
      this.rings.push(r);
    }
    r.mesh.visible = true;
    r.mesh.material.color.set(color);
    r.mesh.position.set(p.x, p.y + 0.2, p.z);
    r.t = 0;
    r.life = life;
    r.radius = radius;
  }

  flash(p, color = 0xffffff, intensity = 50, distance = 30, life = 0.2) {
    const l = this.lights.reduce((a, b) => (a.t / a.life > b.t / b.life ? a : b));
    l.light.visible = true;
    l.light.color.set(color);
    l.light.position.copy(p);
    l.light.distance = distance;
    l.intensity = intensity;
    l.t = 0;
    l.life = life;
  }

  beam(color = 0xff3311, width = 0.15) {
    const geo = new THREE.CylinderGeometry(1, 1, 1, 8, 1, true);
    geo.translate(0, 0.5, 0);
    geo.rotateX(Math.PI / 2);
    const mat = new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.9, blending: THREE.AdditiveBlending, depthWrite: false });
    const mesh = new THREE.Mesh(geo, mat);
    const core = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.9, blending: THREE.AdditiveBlending, depthWrite: false }));
    core.scale.set(0.4, 0.4, 1);
    mesh.add(core);
    mesh.visible = false;
    mesh.frustumCulled = false;
    this.game.scene.add(mesh);
    const scene = this.game.scene;
    return {
      mesh,
      get visible() {
        return mesh.visible;
      },
      set visible(v) {
        mesh.visible = v;
      },
      set(from, to, w = width) {
        mesh.position.copy(from);
        const len = from.distanceTo(to);
        mesh.lookAt(to);
        mesh.scale.set(w, w, Math.max(len, 0.01));
      },
      dispose() {
        scene.remove(mesh);
        geo.dispose();
        mat.dispose();
      },
    };
  }

  tracer(from, to, color = 0x66ccff, width = 0.1, life = 0.12) {
    const b = this.beam(color, width);
    b.set(from, to);
    b.visible = true;
    this.tracers.push({ b, t: 0, life, width });
  }

  shake(amount = 0.5, duration = 0.3) {
    this.shakeAmt = Math.max(this.shakeAmt, amount);
    this.shakeTime = Math.max(this.shakeTime, duration);
  }

  update(dt) {
    // particles
    for (let i = 0; i < MAX_PARTICLES; i++) {
      if (this.life[i] <= 0) {
        this.size[i] = 0;
        continue;
      }
      this.life[i] -= dt;
      const k = Math.max(this.life[i] / this.maxLife[i], 0);
      this.vel[i * 3 + 1] -= this.grav[i] * dt;
      this.pos[i * 3] += this.vel[i * 3] * dt;
      this.pos[i * 3 + 1] += this.vel[i * 3 + 1] * dt;
      this.pos[i * 3 + 2] += this.vel[i * 3 + 2] * dt;
      if (this.pos[i * 3 + 1] < 0.05) {
        this.pos[i * 3 + 1] = 0.05;
        this.vel[i * 3 + 1] *= -0.3;
      }
      this.size[i] = this.baseSize[i] * k;
    }
    const g = this.points.geometry;
    g.attributes.position.needsUpdate = true;
    g.attributes.color.needsUpdate = true;
    g.attributes.size.needsUpdate = true;
    this.points.material.uniforms.scale.value = this.game.renderer.domElement.height * 0.5;

    for (const d of this.dustPool) {
      if (!d.mesh.visible) continue;
      d.t += dt;
      const k = d.t / d.life;
      if (k >= 1) {
        d.mesh.visible = false;
        continue;
      }
      d.mesh.position.addScaledVector(d.v, dt);
      d.v.multiplyScalar(1 - dt * 0.8);
      d.mesh.scale.setScalar(d.s * (0.5 + k));
      d.mesh.material.opacity = 0.55 * (1 - k);
    }
    for (const r of this.rings) {
      if (!r.mesh.visible) continue;
      r.t += dt;
      const k = r.t / r.life;
      if (k >= 1) {
        r.mesh.visible = false;
        continue;
      }
      const s = r.radius * (0.1 + 0.9 * Math.sqrt(k));
      r.mesh.scale.set(s, 1, s);
      r.mesh.material.opacity = 1 - k;
    }
    for (const l of this.lights) {
      if (!l.light.visible) continue;
      l.t += dt;
      const k = l.t / l.life;
      if (k >= 1) {
        l.light.visible = false;
        l.light.intensity = 0;
        continue;
      }
      l.light.intensity = l.intensity * (1 - k);
    }
    for (let i = this.tracers.length - 1; i >= 0; i--) {
      const t = this.tracers[i];
      t.t += dt;
      if (t.t >= t.life) {
        t.b.dispose();
        this.tracers.splice(i, 1);
      } else {
        const w = t.width * (1 - t.t / t.life);
        t.b.mesh.scale.x = t.b.mesh.scale.y = Math.max(w, 0.001);
      }
    }
    if (this.shakeTime > 0) {
      this.shakeTime -= dt;
      if (this.shakeTime <= 0) this.shakeAmt = 0;
    }
  }
}
