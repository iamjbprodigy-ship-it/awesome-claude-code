import * as THREE from 'three';

/**
 * Weather (Environment agent): 'clear' | 'overcast' | 'rain' | 'storm'.
 *   - Smoothly blends cloud cover, haze, overcast sky, fog density, wind and rain toward the target
 *     preset; automatic slow changes (Markov chain, every ~2.5-5 min) unless autoWeather = false.
 *   - Rain: GPU-animated streaks in a box that follows the camera (no per-frame CPU work).
 *   - Wetness 0..1 rises while it rains (~25 s) and dries slowly (~90 s).
 *   - Storm lightning: multi-pulse flashes (sky, clouds, hemisphere fill); emits 'world:lightning'.
 */
export const WEATHER = {
  clear: { cover: 0.32, haze: 1.0, overcast: 0.0, fogMul: 1.0, rain: 0, wind: 5 },
  overcast: { cover: 0.82, haze: 2.2, overcast: 0.62, fogMul: 1.8, rain: 0, wind: 8 },
  rain: { cover: 0.93, haze: 3.0, overcast: 0.86, fogMul: 2.8, rain: 0.7, wind: 10 },
  storm: { cover: 1.0, haze: 3.6, overcast: 0.95, fogMul: 3.4, rain: 1.0, wind: 16 },
};
const NEXT = {
  clear: [['clear', 0.45], ['overcast', 0.55]],
  overcast: [['clear', 0.4], ['rain', 0.4], ['overcast', 0.2]],
  rain: [['overcast', 0.4], ['storm', 0.25], ['rain', 0.15], ['clear', 0.2]],
  storm: [['rain', 0.6], ['overcast', 0.4]],
};

const rainVert = /* glsl */ `
attribute vec4 aSeed;
uniform vec3 uCam;
uniform vec3 uBox;
uniform float uTime;
uniform vec2 uWind;
uniform float uAmount;
varying float vA;
void main() {
  float fall = 10.5 + aSeed.x * 3.5;
  float on = step(fract(aSeed.x * 13.71 + aSeed.z * 7.13), uAmount);
  vec3 p;
  p.x = uCam.x - uBox.x * 0.5 + mod(aSeed.x * uBox.x - uCam.x + uWind.x * uTime, uBox.x);
  p.z = uCam.z - uBox.z * 0.5 + mod(aSeed.z * uBox.z - uCam.z + uWind.y * uTime, uBox.z);
  p.y = uCam.y - uBox.y * 0.5 + mod(aSeed.y * uBox.y - uCam.y - fall * uTime, uBox.y);
  vec3 v = vec3(uWind.x, -fall, uWind.y);
  p -= v * 0.05 * aSeed.w;
  float d = distance(p, uCam);
  vA = on * smoothstep(0.8, 2.5, d) * (1.0 - smoothstep(uBox.x * 0.35, uBox.x * 0.5, d));
  gl_Position = projectionMatrix * viewMatrix * vec4(p, 1.0);
}`;
const rainFrag = /* glsl */ `
uniform vec3 uColor;
varying float vA;
void main() {
  if (vA < 0.01) discard;
  gl_FragColor = vec4(uColor, vA * 0.38);
}`;

export class Weather {
  constructor(city, sky) {
    this.city = city;
    this.game = city.game;
    this.sky = sky;
    const q = this.game.quality;
    const url = new URLSearchParams(globalThis.location?.search ?? '').get('weather');
    this.current = WEATHER[url] ? url : 'clear';
    this.state = { ...WEATHER[this.current] };
    this.auto = !WEATHER[url];
    this.timer = 150 + Math.random() * 150;
    this.wetness = this.current === 'rain' || this.current === 'storm' ? 0.8 : 0;
    this.lightning = 0;
    this._flashT = -1;
    this._nextFlash = 6;
    this._pulses = [];
    this.wind = new THREE.Vector2(5, 1.5);
    this._windAngle = 0.3;

    const N = q === 'high' ? 3200 : q === 'medium' ? 1800 : 700;
    const seeds = new Float32Array(N * 2 * 4);
    for (let i = 0; i < N; i++) {
      const x = Math.random(), y = Math.random(), z = Math.random();
      seeds.set([x, y, z, 0, x, y, z, 1], i * 8);
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('aSeed', new THREE.BufferAttribute(seeds, 4));
    geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(N * 2 * 3), 3));
    this.rainMat = new THREE.ShaderMaterial({
      vertexShader: rainVert, fragmentShader: rainFrag, transparent: true, depthWrite: false,
      uniforms: {
        uCam: { value: new THREE.Vector3() }, uBox: { value: new THREE.Vector3(44, 26, 44) }, uTime: { value: 0 },
        uWind: { value: new THREE.Vector2() }, uAmount: { value: 0 }, uColor: { value: new THREE.Color(0.6, 0.65, 0.72) },
      },
    });
    this.rain = new THREE.LineSegments(geo, this.rainMat);
    this.rain.frustumCulled = false;
    this.rain.name = 'rain';
    this.rain.visible = false;
    this.rain.renderOrder = 5;
    this.game.scene.add(this.rain);
    this.time = 0;
  }

  set(name, immediate = false) {
    if (!WEATHER[name]) return;
    this.current = name;
    this.timer = 150 + Math.random() * 170;
    if (immediate) {
      Object.assign(this.state, WEATHER[name]);
      if (name === 'rain' || name === 'storm') this.wetness = Math.max(this.wetness, 0.85);
    }
  }

  _pickNext() {
    const opts = NEXT[this.current];
    let r = Math.random();
    for (const [n, w] of opts) {
      if ((r -= w) <= 0) return n;
    }
    return opts[0][0];
  }

  update(dt, camera) {
    this.time += dt;
    if (this.auto) {
      this.timer -= dt;
      if (this.timer <= 0) this.set(this._pickNext());
    }
    const T = WEATHER[this.current], S = this.state;
    const k = 1 - Math.exp(-dt / 18);
    for (const key of ['cover', 'haze', 'overcast', 'fogMul', 'rain', 'wind']) S[key] += (T[key] - S[key]) * k;
    // wind direction wanders slowly; gusts
    this._windAngle += Math.sin(this.time * 0.013) * dt * 0.02;
    const gust = 1 + 0.25 * Math.sin(this.time * 0.37) * Math.sin(this.time * 0.11 + 1.3);
    this.wind.set(Math.cos(this._windAngle), Math.sin(this._windAngle)).multiplyScalar(S.wind * gust);

    if (S.rain > 0.08) this.wetness = Math.min(1, this.wetness + (dt * S.rain) / 25);
    else this.wetness = Math.max(0, this.wetness - dt / 90);

    // lightning (storms; brighter at night)
    const night = this.city.nightFactor ?? 0;
    this._nextFlash -= dt;
    if (S.rain > 0.85 && this.current === 'storm' && this._nextFlash <= 0) {
      this._nextFlash = 5 + Math.random() * 10;
      this._flashT = 0;
      const n = 2 + ((Math.random() * 2) | 0);
      this._pulses = Array.from({ length: n }, (_, i) => [i * (0.07 + Math.random() * 0.12), 0.5 + Math.random() * 0.5]);
      const a = Math.random() * Math.PI * 2, r = 400 + Math.random() * 900;
      const p = new THREE.Vector3(camera.position.x + Math.cos(a) * r, 0, camera.position.z + Math.sin(a) * r);
      this.game.events.emit?.('world:lightning', { position: p, distance: r, intensity: 0.5 + night * 0.5 });
    }
    let L = 0;
    if (this._flashT >= 0) {
      this._flashT += dt;
      for (const [t0, a] of this._pulses) {
        const t = this._flashT - t0;
        if (t >= 0) L += a * Math.exp(-t * 14);
      }
      if (this._flashT > 1.2) this._flashT = -1;
    }
    this.lightning = L * (0.35 + 0.9 * night);

    const W = this.sky.wx;
    W.cover = S.cover;
    W.haze = S.haze;
    W.overcast = S.overcast;
    W.fogMul = S.fogMul;
    W.lightning = this.lightning;
    W.wind.copy(this.wind);

    const u = this.rainMat.uniforms;
    u.uAmount.value = S.rain;
    this.rain.visible = S.rain > 0.02;
    if (this.rain.visible) {
      u.uCam.value.copy(camera.position);
      u.uTime.value = this.time;
      u.uWind.value.copy(this.wind).multiplyScalar(0.35);
      const h = this.sky.hemi;
      u.uColor.value.copy(h.color).multiplyScalar(0.35 + h.intensity * 0.35 + this.lightning * 2);
    }
  }
}
