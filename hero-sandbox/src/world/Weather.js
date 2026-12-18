import * as THREE from 'three';

/**
 * Weather — owned by the Sky & Lighting agent (Team 2).
 * Contract:
 *   game.weather = new Weather(game); weather.init()   (after world + destruction are built)
 *   weather.update(dt)                                 real-time dt, called after world.update
 *   weather.wind   THREE.Vector3 (m/s, horizontal)     read by trees, capes, smoke (same object every frame)
 *   weather.rain   0..1  current rain intensity
 *   weather.wet    0..1  how wet surfaces are (lags rain; dries slowly)
 *   weather.setRain(target 0..1 | null)               debug / UI (null = back to the automatic cycle)
 * Extra read-only fields: weather.gust 0..1, weather.cloud 0..1, weather.flash 0..1 (lightning).
 * Event: 'weather:lightning' { direction: Vector3, distance } when a bolt flashes (thunder follows).
 * URL ?rain=0.8 pins the rain amount (debug).
 *
 * Drives the sky (clouds, overcast, lightning glow) through world.sky.setWeather(), draws rain streaks as a
 * single instanced-style mesh around the camera (none on low quality) and plays distant thunder.
 */

const rainVert = /* glsl */ `
attribute vec4 aSeed;
attribute vec2 aCorner;
uniform vec3 uCam;
uniform vec3 uOffset;
uniform vec3 uDir;
uniform float uBox;
uniform float uLen;
uniform float uWidth;
varying float vA;
void main() {
  vec3 p = aSeed.xyz * uBox + uOffset;
  vec3 rel = mod(p - uCam + 0.5 * uBox, uBox) - 0.5 * uBox;
  vec3 wp = uCam + rel;
  wp -= uDir * (uLen * (0.6 + 0.8 * aSeed.w)) * aCorner.y;
  vec4 mv = viewMatrix * vec4(wp, 1.0);
  vec3 dv = mat3(viewMatrix) * uDir;
  vec2 side = vec2(-dv.y, dv.x);
  float sl = length(side);
  side = sl > 1e-4 ? side / sl : vec2(1.0, 0.0);
  mv.xy += side * (aCorner.x * uWidth);
  gl_Position = projectionMatrix * mv;
  float dist = length(rel);
  vA = (1.0 - smoothstep(0.3 * uBox, 0.5 * uBox, dist)) * smoothstep(0.6, 2.5, dist)
     * (1.0 - 0.85 * aCorner.y) * smoothstep(-0.6, 0.2, wp.y);
}`;

const rainFrag = /* glsl */ `
uniform vec3 uColor;
uniform float uOpacity;
varying float vA;
void main() {
  gl_FragColor = vec4(uColor, uOpacity * vA);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;

const rand = (a, b) => a + Math.random() * (b - a);
const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);

export class Weather {
  constructor(game) {
    this.game = game;
    this.wind = new THREE.Vector3(2, 0, 1);
    this.rain = 0;
    this.wet = 0;
    this.gust = 0;
    this.cloud = 0.32;
    this.flash = 0;
    this.time = Math.random() * 1000;

    this._target = 0;
    this._raining = false;
    this._phaseT = rand(100, 220); // first shower after ~2-4 minutes
    this._manual = null;
    this._windBase = Math.random() * Math.PI * 2;

    this._boltT = rand(4, 10);
    this._strikeAge = 99;
    this._pulses = [0, 0, 0, 0, 0, 0]; // [t0, a0, t1, a1, t2, a2]
    this._flashDir = new THREE.Vector3(0, 1, 0);
    this._thunderPos = new THREE.Vector3();
    this._camPos = new THREE.Vector3();
    this._lightningEvt = { direction: this._flashDir, distance: 0 };

    this.rainMesh = null;
    this._hiss = null;
  }

  init() {
    const g = this.game;
    const q = g.quality;
    const rq = new URLSearchParams(globalThis.location?.search ?? '').get('rain');
    if (rq !== null && rq !== '' && Number.isFinite(parseFloat(rq))) {
      this.setRain(parseFloat(rq));
      this.rain = this._target;
      this.wet = this._target;
      this.cloud = 0.75 + 0.25 * this._target;
    }
    if (q !== 'low') this._buildRain(q === 'high' ? 3200 : 1700, q === 'high' ? 44 : 34);
    this._pushSky(0);
  }

  /** Pin the rain amount (0..1); null returns to the automatic dry/shower cycle. */
  setRain(t, instant = false) {
    if (t === null || t === undefined || !Number.isFinite(t)) {
      this._manual = null;
      this._raining = false;
      this._target = 0;
      this._phaseT = rand(60, 180);
      return;
    }
    this._manual = clamp01(t);
    this._target = this._manual;
    if (instant) {
      this.rain = this._target;
      this.cloud = Math.max(this.cloud, this._target > 0 ? 0.75 + 0.25 * this._target : 0.3);
    }
  }

  // ------------------------------------------------------------------ rain streaks
  _buildRain(n, box) {
    const pos = new Float32Array(n * 4 * 3); // unused by the shader but keeps three happy (bounding etc.)
    const seed = new Float32Array(n * 4 * 4);
    const corner = new Float32Array(n * 4 * 2);
    const idx = new Uint16Array(n * 6);
    const cs = [-1, 0, 1, 0, 1, 1, -1, 1];
    for (let i = 0; i < n; i++) {
      const sx = Math.random(), sy = Math.random(), sz = Math.random(), sw = Math.random();
      for (let k = 0; k < 4; k++) {
        const v = i * 4 + k;
        seed.set([sx, sy, sz, sw], v * 4);
        corner[v * 2] = cs[k * 2];
        corner[v * 2 + 1] = cs[k * 2 + 1];
      }
      const b = i * 4;
      idx.set([b, b + 1, b + 2, b, b + 2, b + 3], i * 6);
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('aSeed', new THREE.BufferAttribute(seed, 4));
    geo.setAttribute('aCorner', new THREE.BufferAttribute(corner, 2));
    geo.setIndex(new THREE.BufferAttribute(idx, 1));
    geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e6);
    geo.setDrawRange(0, 0);
    this._rainU = {
      uCam: { value: new THREE.Vector3() },
      uOffset: { value: new THREE.Vector3() },
      uDir: { value: new THREE.Vector3(0, -1, 0) },
      uBox: { value: box },
      uLen: { value: 0.95 },
      uWidth: { value: 0.022 },
      uColor: { value: new THREE.Color(0xaab4c4) },
      uOpacity: { value: 0 },
    };
    const mat = new THREE.ShaderMaterial({
      uniforms: this._rainU,
      vertexShader: rainVert,
      fragmentShader: rainFrag,
      transparent: true,
      depthWrite: false,
    });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.name = 'rain';
    mesh.frustumCulled = false;
    mesh.renderOrder = 20;
    mesh.visible = false;
    mesh.raycast = () => {}; // never pickable (camera / aim rays)
    const camU = this._rainU.uCam.value;
    mesh.onBeforeRender = (_r, _s, cam) => camU.setFromMatrixPosition(cam.matrixWorld);
    this._rainCount = n;
    this._rainVel = new THREE.Vector3();
    this.rainMesh = mesh;
    this.game.scene.add(mesh);
  }

  _updateRainMesh(dt) {
    const m = this.rainMesh;
    if (!m) return;
    const r = this.rain;
    m.visible = r > 0.01;
    if (!m.visible) return;
    const U = this._rainU;
    const v = this._rainVel.set(this.wind.x * 0.6, -11, this.wind.z * 0.6);
    const box = U.uBox.value;
    const o = U.uOffset.value.addScaledVector(v, dt);
    o.x %= box;
    o.y %= box;
    o.z %= box;
    U.uDir.value.copy(v).normalize();
    m.geometry.setDrawRange(0, Math.ceil(this._rainCount * Math.min(1, r * 1.15)) * 6);
    // lit by the sky light (dim at night), flashes with lightning
    const hemi = this.game.world?.sky?.hemi;
    const c = U.uColor.value;
    if (hemi) c.copy(hemi.color).multiplyScalar(0.55 * Math.min(1.6, hemi.intensity));
    else c.setRGB(0.6, 0.65, 0.72);
    c.r += this.flash * 0.8;
    c.g += this.flash * 0.85;
    c.b += this.flash;
    U.uOpacity.value = 0.32 * THREE.MathUtils.smoothstep(r, 0.01, 0.35);
  }

  // ------------------------------------------------------------------ lightning
  _strike() {
    const az = Math.random() * Math.PI * 2;
    const el = rand(0.12, 0.38);
    this._flashDir.set(Math.cos(az) * Math.cos(el), Math.sin(el), Math.sin(az) * Math.cos(el));
    this._strikeAge = 0;
    const p = this._pulses;
    p[0] = 0; p[1] = rand(0.7, 1);
    p[2] = rand(0.06, 0.12); p[3] = rand(0.3, 0.7);
    p[4] = rand(0.18, 0.32); p[5] = Math.random() < 0.6 ? rand(0.5, 0.95) : 0;
    const dist = rand(500, 1400);
    this._lightningEvt.distance = dist;
    const g = this.game;
    const cam = g.camera;
    if (cam) {
      this._camPos.setFromMatrixPosition(cam.matrixWorld);
      this._thunderPos.set(this._flashDir.x, 0, this._flashDir.z).normalize().multiplyScalar(dist).add(this._camPos);
      this._thunderPos.y = 300;
      // 'sonic_boom' is the synth's thunder (alias 'thunder'); played under its own name so the audio system
      // applies its long reach and distance delay (sound arrives ~d/343 s after the flash).
      g.audio?.play?.('sonic_boom', { position: this._thunderPos, volume: 3.2, pitch: 0.5, intensity: 1.4 });
    }
    g.events?.emit?.('weather:lightning', this._lightningEvt);
  }

  _flashAt(t) {
    const p = this._pulses;
    let f = 0;
    for (let i = 0; i < 6; i += 2) {
      const dtp = t - p[i];
      if (dtp >= 0 && p[i + 1] > 0) f += p[i + 1] * Math.exp(-dtp / 0.045);
    }
    return Math.min(1, f);
  }

  // ------------------------------------------------------------------ main update
  update(dt) {
    if (!(dt > 0)) dt = 0;
    const g = this.game;
    this.time += dt;
    const t = this.time;

    // --- rain cycle: dry spells and showers; rain ramps over ~a minute
    if (this._manual === null) {
      this._phaseT -= dt;
      if (this._phaseT <= 0) {
        this._raining = !this._raining;
        if (this._raining) {
          this._target = rand(0.35, 1);
          this._phaseT = rand(70, 160);
        } else {
          this._target = 0;
          this._phaseT = rand(150, 360);
        }
      }
    } else this._target = this._manual;
    const step = dt / 60;
    this.rain = clamp01(this.rain + THREE.MathUtils.clamp(this._target - this.rain, -step, step));

    // clouds gather before a shower and break up after it
    const gathering = this._manual === null && !this._raining && this._phaseT < 45;
    const want = this._target > 0 || gathering
      ? 0.75 + 0.25 * Math.max(this._target, gathering ? 0.5 : 0)
      : 0.3 + 0.1 * Math.sin(t * 0.004);
    this.cloud += THREE.MathUtils.clamp(want - this.cloud, -dt / 40, dt / 40);

    // wet: follows rain with a lag, dries slowly (~3 min)
    if (this.rain > this.wet) this.wet += (this.rain - this.wet) * Math.min(1, dt / 20);
    else this.wet = Math.max(this.rain, this.wet - dt / 200);

    // --- wind: slowly wandering direction, gusts, stronger in storms
    const ang = this._windBase + 0.9 * Math.sin(t * 0.013) + 0.45 * Math.sin(t * 0.031 + 1.3);
    const gs = Math.sin(t * 0.27) * Math.sin(t * 0.71 + 2.0) + 0.35 * Math.sin(t * 1.37 + 0.5);
    this.gust = clamp01(gs * 0.8 + 0.1);
    const speed = (2.2 + 0.8 * Math.sin(t * 0.021) + 4.5 * this.rain) * (1 + 0.9 * this.gust);
    this.wind.set(Math.cos(ang) * speed, 0, Math.sin(ang) * speed);

    // --- lightning in heavy rain
    if (this.rain > 0.55) {
      this._boltT -= dt;
      if (this._boltT <= 0) {
        this._strike();
        this._boltT = rand(6, 20) / (0.5 + this.rain);
      }
    } else this._boltT = Math.max(this._boltT, rand(3, 8));
    this._strikeAge += dt;
    this.flash = this._strikeAge < 1 ? this._flashAt(this._strikeAge) : 0;

    this._pushSky(dt);
    this._updateRainMesh(dt);

    // --- rain hiss (reuses the synth's wind loop, pitched up)
    const audio = g.audio;
    if (audio?.loop && (this._hiss || this.rain > 0.02)) {
      if (!this._hiss) this._hiss = audio.loop('wind', { volume: 0, pitch: 3.2 });
      this._hiss.setVolume?.(0.22 * this.rain * (g.paused ? 0.3 : 1));
    }
  }

  _pushSky(dt) {
    const sky = this.game.world?.sky;
    if (!sky?.setWeather) return;
    sky.setWeather(this.cloud, this.rain, this.flash, this._flashDir);
    // clouds drift with the wind (pattern moves along the wind direction)
    const off = sky.uniforms.uCloudOffset.value;
    off.x -= this.wind.x * dt * 0.0015;
    off.y -= this.wind.z * dt * 0.0015;
    // lightning briefly lights the city (sky.setTime resets the hemi every frame before this runs)
    if (this.flash > 0.001) sky.hemi.intensity += this.flash * (0.8 + 1.6 * (sky.nightFactor ?? 0));
  }
}
