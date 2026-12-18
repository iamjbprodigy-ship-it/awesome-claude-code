import * as THREE from 'three';
import { premulBlend, FOG_VERT_PARS, FOG_VERT, FOG_FRAG_PARS, FINAL, fogUniforms } from './glsl.js';

/**
 * Camera-facing ribbon batch: every trail and lightning arc is rebuilt into ONE dynamic buffer per
 * frame and drawn in a single call. Styles: 0 = energy (hot white core, soft glow edges),
 * 1 = wispy trail (noise-scrolled breakup, additive), 2 = smoke trail (alpha blended, noisy).
 */
const _cam = new THREE.Vector3();
const ATTRS = ['position', 'rcol', 'ruv'];

export class Ribbons {
  constructor(game, maxVerts) {
    this.game = game;
    this.max = maxVerts;
    this.pos = new Float32Array(maxVerts * 3);
    this.col = new Float32Array(maxVerts * 4);
    this.uv = new Float32Array(maxVerts * 3); // u (metres along), v (-1..1 across), style
    this.idx = new Uint16Array(maxVerts * 3);
    const geo = new THREE.BufferGeometry();
    const mk = (arr, n) => new THREE.BufferAttribute(arr, n).setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('position', mk(this.pos, 3));
    geo.setAttribute('rcol', mk(this.col, 4));
    geo.setAttribute('ruv', mk(this.uv, 3));
    geo.setIndex(mk(this.idx, 1));
    geo.setDrawRange(0, 0);
    this.geo = geo;
    const mat = new THREE.ShaderMaterial({
      uniforms: { ...fogUniforms(), uTime: { value: 0 } },
      transparent: true,
      depthWrite: false,
      fog: true,
      side: THREE.DoubleSide,
      vertexShader: /* glsl */ `
        attribute vec4 rcol; attribute vec3 ruv; varying vec4 vC; varying vec3 vUv;
        ${FOG_VERT_PARS}
        void main(){ vC = rcol; vUv = ruv; vec4 mvPos = modelViewMatrix * vec4(position, 1.0);
          gl_Position = projectionMatrix * mvPos;
          ${FOG_VERT}
        }`,
      fragmentShader: /* glsl */ `
        uniform float uTime; varying vec4 vC; varying vec3 vUv;
        ${FOG_FRAG_PARS}
        float h(vec2 p){ return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
        float n2(vec2 p){ vec2 i = floor(p), f = fract(p); f = f*f*(3.0-2.0*f);
          return mix(mix(h(i), h(i+vec2(1,0)), f.x), mix(h(i+vec2(0,1)), h(i+vec2(1,1)), f.x), f.y); }
        void main(){
          float v = vUv.y; float st = vUv.z; vec3 col; float a; float add;
          if (st < 0.5) {
            float glow = exp(-v * v * 4.0); float core = exp(-v * v * 40.0);
            col = vC.rgb * glow + vec3(1.0) * core * 1.2; a = vC.a * max(glow, core); add = 1.0;
          } else {
            float n = n2(vec2(vUv.x * 0.9 - uTime * 3.0, v * 1.7 + uTime * 0.7)) * 0.6 + n2(vec2(vUv.x * 2.3 - uTime * 5.0, v * 3.1)) * 0.4;
            float edge = 1.0 - smoothstep(0.35, 1.0, abs(v) + (n - 0.5) * 0.5);
            col = vC.rgb; a = vC.a * edge * (0.45 + 0.75 * n);
            if (st < 1.5) { col *= 1.0 + exp(-v * v * 12.0); add = 1.0; } else { add = 0.0; }
          }
          if (a < 0.003) discard;
          ${FINAL}
        }`,
    });
    premulBlend(mat);
    this.mat = mat;
    this.mesh = new THREE.Mesh(geo, mat);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 11;
    game.scene.add(this.mesh);
    this.nv = 0;
    this.ni = 0;
  }

  begin(camera) {
    camera.getWorldPosition(_cam);
    this.nv = 0;
    this.ni = 0;
  }

  /**
   * Append a strip. pts: Float32Array xyz (n points). width(i), alpha(i) via arrays (Float32Array n).
   * Returns false when out of space.
   */
  strip(pts, n, ws, as, r, g, b, style, u0 = 0) {
    if (n < 2) return true;
    if (this.nv + n * 2 > this.max || this.ni + (n - 1) * 6 > this.idx.length) return false;
    const P = this.pos, C = this.col, U = this.uv, I = this.idx;
    let u = u0;
    const base = this.nv;
    for (let i = 0; i < n; i++) {
      const o = i * 3;
      const x = pts[o], y = pts[o + 1], z = pts[o + 2];
      // tangent
      const i0 = i > 0 ? i - 1 : i, i1 = i < n - 1 ? i + 1 : i;
      let tx = pts[i1 * 3] - pts[i0 * 3], ty = pts[i1 * 3 + 1] - pts[i0 * 3 + 1], tz = pts[i1 * 3 + 2] - pts[i0 * 3 + 2];
      // to camera
      const cx = _cam.x - x, cy = _cam.y - y, cz = _cam.z - z;
      // side = tangent x toCam
      let sx = ty * cz - tz * cy, sy = tz * cx - tx * cz, sz = tx * cy - ty * cx;
      const sl = Math.hypot(sx, sy, sz) || 1;
      const w = ws[i] * 0.5 / sl;
      sx *= w; sy *= w; sz *= w;
      if (i > 0) {
        const p = (i - 1) * 3;
        u += Math.hypot(x - pts[p], y - pts[p + 1], z - pts[p + 2]);
      }
      const v0 = this.nv, v1 = v0 + 1;
      P[v0 * 3] = x + sx; P[v0 * 3 + 1] = y + sy; P[v0 * 3 + 2] = z + sz;
      P[v1 * 3] = x - sx; P[v1 * 3 + 1] = y - sy; P[v1 * 3 + 2] = z - sz;
      const al = as[i];
      C[v0 * 4] = C[v1 * 4] = r;
      C[v0 * 4 + 1] = C[v1 * 4 + 1] = g;
      C[v0 * 4 + 2] = C[v1 * 4 + 2] = b;
      C[v0 * 4 + 3] = C[v1 * 4 + 3] = al;
      U[v0 * 3] = U[v1 * 3] = u;
      U[v0 * 3 + 1] = 1;
      U[v1 * 3 + 1] = -1;
      U[v0 * 3 + 2] = U[v1 * 3 + 2] = style;
      this.nv += 2;
    }
    for (let i = 0; i < n - 1; i++) {
      const a = base + i * 2;
      I[this.ni++] = a;
      I[this.ni++] = a + 1;
      I[this.ni++] = a + 2;
      I[this.ni++] = a + 1;
      I[this.ni++] = a + 3;
      I[this.ni++] = a + 2;
    }
    return true;
  }

  end(time) {
    const g = this.geo;
    g.setDrawRange(0, this.ni);
    for (const k of ATTRS) {
      const at = g.attributes[k];
      at.clearUpdateRanges();
      at.addUpdateRange(0, Math.max(this.nv, 1) * at.itemSize);
      at.needsUpdate = true;
    }
    g.index.clearUpdateRanges();
    g.index.addUpdateRange(0, Math.max(this.ni, 1));
    g.index.needsUpdate = true;
    this.mesh.visible = this.ni > 0;
    this.mat.uniforms.uTime.value = time;
  }

  dispose() {
    this.game.scene.remove(this.mesh);
    this.geo.dispose();
    this.mat.dispose();
  }
}
