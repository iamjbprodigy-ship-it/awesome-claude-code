import * as THREE from 'three';
import { premulBlend, FOG_VERT_PARS, FOG_VERT, FOG_FRAG_PARS, FINAL, fogUniforms } from './glsl.js';

/**
 * GPU sprite particle system: ONE instanced draw call for smoke, flame, sparks (velocity-stretched
 * streaks), embers, glows, rings and rock/ice chips. Per-particle flipbook frame (with optional
 * frame blending), rotation, size-over-life, colour-over-life, alpha curve, alpha<->additive blend,
 * gravity/buoyancy, drag, ground bounce. Live particles are compacted into the instance buffer each
 * frame and only that range is uploaded. Soft particles (scene depth fade) when a depth texture exists.
 *
 * Spawn: `const e = particles.e; e.reset(); e.x=..; ...; particles.emit();` (no allocations).
 * modes: 0 = textured/lit (smoke, chips, glows), 1 = flame (texture alpha = temperature -> blackbody ramp)
 */
export const MODE_TEX = 0;
export const MODE_FIRE = 1;

class Emit {
  reset() {
    this.x = this.y = this.z = 0;
    this.vx = this.vy = this.vz = 0;
    this.life = 1;
    this.delay = 0;
    this.s0 = 1;
    this.s1 = 1;
    this.rot = 0;
    this.rotV = 0;
    this.frame = 32;
    this.frames = 1;
    this.fps = 0; // 0 = play the frames once over the particle life
    this.grav = 0;
    this.drag = 0;
    this.floor = -1e9;
    this.bounce = 0;
    this.r0 = this.g0 = this.b0 = 1;
    this.r1 = this.g1 = this.b1 = -1; // <0 => same as start
    this.cpow = 1;
    this.a = 1;
    this.ashape = 0; // 0 linear out · 1 fade in/out · 2 hold then out · 3 quick in, slow out
    this.mode = MODE_TEX;
    this.add0 = 1;
    this.add1 = -1;
    this.stretch = 0; // seconds of velocity the streak spans (0 = round billboard)
    return this;
  }
}

const F = 30; // floats of CPU state per particle
// state layout offsets
const PX = 0, VX = 3, LIFE = 6, MAXL = 7, DELAY = 8, S0 = 9, S1 = 10, ROT = 11, ROTV = 12, FR0 = 13, FRN = 14, FPS = 15,
  GRAV = 16, DRAG = 17, FLOOR = 18, BOUNCE = 19, C0 = 20, C1 = 23, CPOW = 26, A = 27, ASH = 28, MODEADD = 29;
// MODEADD packs mode*4 + add0*... -> we keep add0/add1/stretch in a second small array
const G = 3; // add0, add1, stretch

export class Particles {
  constructor(game, cap, atlas, opts = {}) {
    this.game = game;
    this.cap = cap;
    this.cells = atlas.cells;
    this.s = new Float32Array(cap * F);
    this.s2 = new Float32Array(cap * G);
    this.cursor = 0;
    this.live = 0;
    this.e = new Emit().reset();

    const quad = new THREE.PlaneGeometry(1, 1);
    const geo = new THREE.InstancedBufferGeometry();
    geo.index = quad.index;
    geo.setAttribute('position', quad.attributes.position);
    geo.setAttribute('uv', quad.attributes.uv);
    const mk = (n) => {
      const a = new THREE.InstancedBufferAttribute(new Float32Array(cap * n), n);
      a.setUsage(THREE.DynamicDrawUsage);
      return a;
    };
    this.aPos = mk(3);
    this.aVel = mk(3);
    this.aP = mk(4);
    this.aC = mk(4);
    this.aM = mk(3);
    geo.setAttribute('iPos', this.aPos);
    geo.setAttribute('iVel', this.aVel);
    geo.setAttribute('iP', this.aP);
    geo.setAttribute('iC', this.aC);
    geo.setAttribute('iM', this.aM);
    geo.instanceCount = 0;
    this.geo = geo;
    this._attrs = [this.aPos, this.aVel, this.aP, this.aC, this.aM];

    const uniforms = {
      ...fogUniforms(),
      uMap: { value: atlas.tex },
      uCells: { value: atlas.cells },
      uDepth: { value: null },
      uRes: { value: new THREE.Vector2(1, 1) },
      uNearFar: { value: new THREE.Vector2(0.1, 2500) },
      uTime: { value: 0 },
    };
    const mat = new THREE.ShaderMaterial({
      uniforms,
      defines: opts.frameBlend ? { FRAME_BLEND: 1 } : {},
      transparent: true,
      depthWrite: false,
      fog: true,
      vertexShader: /* glsl */ `
        attribute vec3 iPos; attribute vec3 iVel; attribute vec4 iP; attribute vec4 iC; attribute vec3 iM;
        uniform float uCells;
        varying vec2 vUv; varying vec2 vUv2; varying float vBlend; varying vec4 vC; varying vec3 vM; varying float vViewZ; varying float vSize;
        ${FOG_VERT_PARS}
        vec2 cellUv(float cell, vec2 uv){
          float col = mod(cell, uCells); float row = floor(cell / uCells);
          return (vec2(col, row) + vec2(uv.x, 1.0 - uv.y)) / uCells;
        }
        void main(){
          vec4 mvPos = viewMatrix * vec4(iPos, 1.0);
          vec2 c = position.xy; float size = iP.x; vec2 off;
          if (iP.w > 0.0) {
            vec3 vv = (viewMatrix * vec4(iVel, 0.0)).xyz;
            vec2 ax = vv.xy; float l = length(ax);
            ax = l > 1e-4 ? ax / l : vec2(1.0, 0.0);
            float len = size * 1.5 + iP.w * l;
            off = ax * (c.x - 0.45) * len + vec2(-ax.y, ax.x) * c.y * size;
          } else {
            float cs = cos(iP.y), sn = sin(iP.y);
            off = mat2(cs, sn, -sn, cs) * (c * size);
          }
          mvPos.xy += off;
          gl_Position = projectionMatrix * mvPos;
          float f = floor(iP.z);
          vUv = cellUv(f, uv);
          vUv2 = cellUv(f + 1.0, uv);
          vBlend = iP.z - f;
          vC = iC; vM = iM; vViewZ = mvPos.z; vSize = size;
          ${FOG_VERT}
        }`,
      fragmentShader: /* glsl */ `
        #include <packing>
        uniform sampler2D uMap; uniform sampler2D uDepth; uniform vec2 uRes; uniform vec2 uNearFar;
        varying vec2 vUv; varying vec2 vUv2; varying float vBlend; varying vec4 vC; varying vec3 vM; varying float vViewZ; varying float vSize;
        ${FOG_FRAG_PARS}
        vec3 blackbody(float T){
          return vec3(1.0, 0.25, 0.04) * smoothstep(0.0, 0.45, T) * 1.3
               + vec3(0.65, 0.5, 0.12) * smoothstep(0.35, 0.8, T) * 1.1
               + vec3(0.6, 0.65, 0.7) * smoothstep(0.82, 1.0, T) * 0.9;
        }
        void main(){
          vec4 t = texture2D(uMap, vUv);
          #ifdef FRAME_BLEND
          if (vBlend > 0.01) t = mix(t, texture2D(uMap, vUv2), vBlend);
          #endif
          float add = vM.y; vec3 col; float a;
          if (vM.x < 0.5) {
            col = vC.rgb * t.rgb; a = t.a * vC.a;
          } else {
            float T = t.a * (0.3 + 0.7 * vM.z);
            col = blackbody(T) * vC.rgb;
            // as it cools the flame becomes sooty (dark, alpha-blended)
            a = smoothstep(0.02, 0.35, t.a) * vC.a;
            col = mix(vec3(0.05, 0.045, 0.04), col, smoothstep(0.03, 0.25, T));
          }
          // near-camera fade (prevents screen-filling sprites); also the soft-particle fallback
          a *= smoothstep(0.25, 0.25 + vSize * 0.6 + 0.6, -vViewZ);
          #ifdef SOFT
          float d = texture2D(uDepth, gl_FragCoord.xy / uRes).x;
          float sceneZ = perspectiveDepthToViewZ(d, uNearFar.x, uNearFar.y);
          a *= clamp((vViewZ - sceneZ) / max(vSize * 0.35, 0.15), 0.0, 1.0);
          #endif
          if (a < 0.003) discard;
          ${FINAL}
        }`,
    });
    premulBlend(mat);
    this.mat = mat;
    this.mesh = new THREE.Mesh(geo, mat);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 10;
    game.scene.add(this.mesh);
  }

  setSoft(depthTex) {
    const want = !!depthTex;
    const has = !!this.mat.defines.SOFT;
    this.mat.uniforms.uDepth.value = depthTex ?? null;
    if (want !== has) {
      if (want) this.mat.defines.SOFT = 1;
      else delete this.mat.defines.SOFT;
      this.mat.needsUpdate = true;
    }
  }

  /** Commit the scratch emitter `this.e` as a new particle. */
  emit() {
    const e = this.e;
    const i = this.cursor;
    this.cursor = (i + 1) % this.cap;
    const s = this.s, o = i * F;
    s[o + PX] = e.x; s[o + PX + 1] = e.y; s[o + PX + 2] = e.z;
    s[o + VX] = e.vx; s[o + VX + 1] = e.vy; s[o + VX + 2] = e.vz;
    s[o + LIFE] = s[o + MAXL] = Math.max(e.life, 0.01);
    s[o + DELAY] = e.delay;
    s[o + S0] = e.s0; s[o + S1] = e.s1;
    s[o + ROT] = e.rot; s[o + ROTV] = e.rotV;
    s[o + FR0] = e.frame; s[o + FRN] = e.frames; s[o + FPS] = e.fps;
    s[o + GRAV] = e.grav; s[o + DRAG] = e.drag; s[o + FLOOR] = e.floor; s[o + BOUNCE] = e.bounce;
    s[o + C0] = e.r0; s[o + C0 + 1] = e.g0; s[o + C0 + 2] = e.b0;
    if (e.r1 < 0) {
      s[o + C1] = e.r0; s[o + C1 + 1] = e.g0; s[o + C1 + 2] = e.b0;
    } else {
      s[o + C1] = e.r1; s[o + C1 + 1] = e.g1; s[o + C1 + 2] = e.b1;
    }
    s[o + CPOW] = e.cpow; s[o + A] = e.a; s[o + ASH] = e.ashape; s[o + MODEADD] = e.mode;
    const g = i * G;
    this.s2[g] = e.add0;
    this.s2[g + 1] = e.add1 < 0 ? e.add0 : e.add1;
    this.s2[g + 2] = e.stretch;
  }

  update(dt, camera, depthTex, res) {
    const s = this.s, s2 = this.s2;
    const P = this.aPos.array, V = this.aVel.array, Pp = this.aP.array, C = this.aC.array, M = this.aM.array;
    let n = 0;
    for (let i = 0; i < this.cap; i++) {
      const o = i * F;
      if (s[o + LIFE] <= 0) continue;
      if (s[o + DELAY] > 0) {
        s[o + DELAY] -= dt;
        continue;
      }
      const life = (s[o + LIFE] -= dt);
      if (life <= 0) continue;
      const ml = s[o + MAXL];
      const t = 1 - life / ml;
      // integrate
      const drag = s[o + DRAG];
      let vx = s[o + VX], vy = s[o + VX + 1], vz = s[o + VX + 2];
      if (drag > 0) {
        const k = Math.max(0, 1 - drag * dt);
        vx *= k; vy *= k; vz *= k;
      }
      vy -= s[o + GRAV] * dt;
      let x = s[o + PX] + vx * dt, y = s[o + PX + 1] + vy * dt, z = s[o + PX + 2] + vz * dt;
      const fl = s[o + FLOOR];
      if (y < fl) {
        y = fl;
        const b = s[o + BOUNCE];
        vy = vy < 0 ? -vy * b : vy;
        vx *= 0.55;
        vz *= 0.55;
        s[o + ROTV] *= 0.5;
      }
      s[o + PX] = x; s[o + PX + 1] = y; s[o + PX + 2] = z;
      s[o + VX] = vx; s[o + VX + 1] = vy; s[o + VX + 2] = vz;
      const rot = (s[o + ROT] += s[o + ROTV] * dt);
      // curves
      const ease = 1 - (1 - t) * (1 - t);
      const size = s[o + S0] + (s[o + S1] - s[o + S0]) * ease;
      const ct = Math.pow(t, s[o + CPOW]);
      const sh = s[o + ASH];
      let a;
      if (sh === 0) a = 1 - t;
      else if (sh === 1) a = Math.min(t * 8, 1) * Math.pow(1 - t, 1.3);
      else if (sh === 2) a = t < 0.6 ? 1 : 1 - (t - 0.6) / 0.4;
      else a = Math.min(t * 25, 1) * (1 - t) * (1 - t);
      const frn = s[o + FRN];
      let fr = s[o + FR0];
      if (frn > 1) {
        const fps = s[o + FPS];
        const f = fps > 0 ? ((ml - life) * fps) % frn : Math.min(t * (frn - 1), frn - 1.001);
        fr += fps > 0 ? Math.floor(f) : f; // looping anims don't blend across the wrap
      }
      const g = i * G;
      const add = s2[g] + (s2[g + 1] - s2[g]) * t;
      // write compacted
      const n3 = n * 3, n4 = n * 4;
      P[n3] = x; P[n3 + 1] = y; P[n3 + 2] = z;
      V[n3] = vx; V[n3 + 1] = vy; V[n3 + 2] = vz;
      Pp[n4] = size; Pp[n4 + 1] = rot; Pp[n4 + 2] = fr; Pp[n4 + 3] = s2[g + 2];
      C[n4] = s[o + C0] + (s[o + C1] - s[o + C0]) * ct;
      C[n4 + 1] = s[o + C0 + 1] + (s[o + C1 + 1] - s[o + C0 + 1]) * ct;
      C[n4 + 2] = s[o + C0 + 2] + (s[o + C1 + 2] - s[o + C0 + 2]) * ct;
      C[n4 + 3] = a * s[o + A];
      M[n3] = s[o + MODEADD]; M[n3 + 1] = add; M[n3 + 2] = 1 - t;
      n++;
    }
    this.live = n;
    this.geo.instanceCount = n;
    for (const attr of this._attrs) {
      const k = attr.itemSize;
      attr.clearUpdateRanges();
      attr.addUpdateRange(0, Math.max(n, 1) * k);
      attr.needsUpdate = true;
    }
    const u = this.mat.uniforms;
    u.uNearFar.value.set(camera.near, camera.far);
    if (res) u.uRes.value.copy(res);
    this.setSoft(depthTex);
  }

  /** Count of particles currently alive (incl. delayed). */
  get active() {
    return this.live;
  }

  dispose() {
    this.game.scene.remove(this.mesh);
    this.geo.dispose();
    this.mat.dispose();
  }
}
