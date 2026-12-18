// GLSL for the render pipeline. All fullscreen passes use FullScreenQuad (clip-space triangle).

export const FS_VERT = /* glsl */ `
varying vec2 vUv;
void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }
`;

// ---------------------------------------------------------------------------------------------
// Bloom
// ---------------------------------------------------------------------------------------------

/** Downsample scene -> half res, apply exposure, saturation-aware soft threshold, Karis average. */
export const BLOOM_PREFILTER_FRAG = /* glsl */ `
uniform sampler2D tSrc;
uniform sampler2D tAdapt;
uniform vec2 uTexel;
uniform float uThreshold;
uniform float uKnee;
uniform float uGrey;
uniform float uClamp;
uniform float uEVBias;
varying vec2 vUv;
float luma(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }
vec3 tap(vec2 o) { return texture2D(tSrc, vUv + o * uTexel).rgb; }
void main() {
  vec3 a = tap(vec2(-1.0, -1.0)), b = tap(vec2(1.0, -1.0)), c = tap(vec2(-1.0, 1.0)), d = tap(vec2(1.0, 1.0));
  float wa = 1.0 / (1.0 + luma(a)), wb = 1.0 / (1.0 + luma(b)), wc = 1.0 / (1.0 + luma(c)), wd = 1.0 / (1.0 + luma(d));
  vec3 col = (a * wa + b * wb + c * wc + d * wd) / (wa + wb + wc + wd);
  col *= exp2(texture2D(tAdapt, vec2(0.5)).r + uEVBias);
  float br = max(col.r, max(col.g, col.b));
  float mn = min(col.r, min(col.g, col.b));
  float sat = (br - mn) / max(br, 1e-4);
  // Grey/white surfaces (daylit concrete, sky) need to be much brighter to bloom than saturated
  // emitters (beams, thrusters, lava, glowing eyes, lit windows).
  float metric = br * mix(uGrey, 1.0, smoothstep(0.12, 0.6, sat));
  float rq = clamp(metric - uThreshold + uKnee, 0.0, 2.0 * uKnee);
  rq = rq * rq / (4.0 * uKnee + 1e-4);
  float contrib = max(rq, metric - uThreshold) / max(metric, 1e-4);
  gl_FragColor = vec4(min(col * contrib, vec3(uClamp)), 1.0);
}
`;

/** Dual-filter (Kawase) downsample. uTexel = source texel size. */
export const BLOOM_DOWN_FRAG = /* glsl */ `
uniform sampler2D tSrc;
uniform vec2 uTexel;
varying vec2 vUv;
void main() {
  vec3 s = texture2D(tSrc, vUv).rgb * 4.0;
  s += texture2D(tSrc, vUv + uTexel * vec2(-1.0, -1.0)).rgb;
  s += texture2D(tSrc, vUv + uTexel * vec2(1.0, -1.0)).rgb;
  s += texture2D(tSrc, vUv + uTexel * vec2(-1.0, 1.0)).rgb;
  s += texture2D(tSrc, vUv + uTexel * vec2(1.0, 1.0)).rgb;
  gl_FragColor = vec4(s * 0.125, 1.0);
}
`;

/** 9-tap tent upsample, additively blended onto the next larger mip. */
export const BLOOM_UP_FRAG = /* glsl */ `
uniform sampler2D tSrc;
uniform vec2 uTexel;
uniform float uRadius;
uniform float uWeight;
varying vec2 vUv;
void main() {
  vec2 o = uTexel * uRadius;
  vec3 s = texture2D(tSrc, vUv).rgb * 4.0;
  s += (texture2D(tSrc, vUv + vec2(-o.x, 0.0)).rgb + texture2D(tSrc, vUv + vec2(o.x, 0.0)).rgb
      + texture2D(tSrc, vUv + vec2(0.0, -o.y)).rgb + texture2D(tSrc, vUv + vec2(0.0, o.y)).rgb) * 2.0;
  s += texture2D(tSrc, vUv - o).rgb + texture2D(tSrc, vUv + o).rgb
     + texture2D(tSrc, vUv + vec2(o.x, -o.y)).rgb + texture2D(tSrc, vUv + vec2(-o.x, o.y)).rgb;
  gl_FragColor = vec4(s * (uWeight / 16.0), 1.0);
}
`;

// ---------------------------------------------------------------------------------------------
// Auto exposure
// ---------------------------------------------------------------------------------------------

/** Scene -> small grid of center-weighted log luminance. out = (logL*w, w). */
export const LUM_FRAG = /* glsl */ `
uniform sampler2D tSrc;
uniform vec2 uCell;
varying vec2 vUv;
float lumAt(vec2 uv) { return dot(texture2D(tSrc, uv).rgb, vec3(0.2126, 0.7152, 0.0722)); }
void main() {
  vec2 o = uCell * 0.25;
  float l = 0.25 * (lumAt(vUv + vec2(-o.x, -o.y)) + lumAt(vUv + vec2(o.x, -o.y)) + lumAt(vUv + vec2(-o.x, o.y)) + lumAt(vUv + vec2(o.x, o.y)));
  vec2 d = (vUv - 0.5) * vec2(1.6, 1.0);
  float w = 0.25 + exp(-dot(d, d) * 5.0);
  gl_FragColor = vec4(log2(max(l, 1e-4)) * w, w, 0.0, 1.0);
}
`;

/** Reduce the lum grid to one value and ease toward the target exposure (stored as EV in .r). */
export const ADAPT_FRAG = /* glsl */ `
uniform sampler2D tLum;
uniform sampler2D tPrev;
uniform float uDt;
uniform float uSpeedUp;
uniform float uSpeedDown;
uniform float uKey;
uniform float uMinEV;
uniform float uMaxEV;
uniform float uReset;
uniform float uManualEV;   // > -50: fixed exposure (auto exposure disabled)
void main() {
  float sl = 0.0, sw = 0.0;
  for (int y = 0; y < LUM_H; y++) for (int x = 0; x < LUM_W; x++) {
    vec2 v = texelFetch(tLum, ivec2(x, y), 0).rg; sl += v.r; sw += v.g;
  }
  float avgLog = sl / max(sw, 1e-4);
  float target = clamp(log2(uKey) - avgLog, uMinEV, uMaxEV);
  if (uManualEV > -50.0) target = uManualEV;
  float prev = texelFetch(tPrev, ivec2(0, 0), 0).r;
  float speed = target > prev ? uSpeedUp : uSpeedDown;
  float ev = uReset > 0.5 ? target : mix(prev, target, 1.0 - exp(-uDt * speed));
  gl_FragColor = vec4(ev, avgLog, 0.0, 1.0);
}
`;

// ---------------------------------------------------------------------------------------------
// Composite: exposure + bloom + AO + blur + CA -> white balance -> tonemap -> grade -> sRGB
// ---------------------------------------------------------------------------------------------

export const COMPOSITE_FRAG = /* glsl */ `
uniform sampler2D tScene;
uniform sampler2D tBloom;
uniform sampler2D tAdapt;
#ifdef USE_AO
uniform sampler2D tAO;
uniform float uAOStrength;
#endif
uniform vec2 uRes;
uniform float uEVBias;
uniform float uBloomStrength;
uniform vec3 uWB;
uniform float uContrast;
uniform float uSat;
uniform vec3 uLift;
uniform vec3 uGamma;
uniform vec3 uGain;
uniform vec3 uShadowTint;
uniform vec3 uHighTint;
uniform float uVignette;
uniform float uGrain;
uniform float uTime;
uniform float uCA;
uniform float uBlur;
uniform vec2 uBlurCenter;
uniform vec4 uFlash;
varying vec2 vUv;

vec3 RRTAndODTFit(vec3 v) {
  vec3 a = v * (v + 0.0245786) - 0.000090537;
  vec3 b = v * (0.983729 * v + 0.4329510) + 0.238081;
  return a / b;
}
vec3 tonemapACES(vec3 c) {
  const mat3 IN = mat3(0.59719, 0.07600, 0.02840, 0.35458, 0.90834, 0.13383, 0.04823, 0.01566, 0.83777);
  const mat3 OUT = mat3(1.60475, -0.10208, -0.00327, -0.53108, 1.10813, -0.07276, -0.07367, -0.00605, 1.07602);
  return clamp(OUT * RRTAndODTFit(IN * c), 0.0, 1.0);
}
// AgX (Troy Sobotka) — sRGB-primaries variant with a 'punchy' look.
vec3 agxContrast(vec3 x) {
  vec3 x2 = x * x; vec3 x4 = x2 * x2;
  return 15.5 * x4 * x2 - 40.14 * x4 * x + 31.96 * x4 - 6.868 * x2 * x + 0.4298 * x2 + 0.1191 * x - 0.00232;
}
vec3 tonemapAgX(vec3 c) {
  const mat3 INSET = mat3(0.842479062253094, 0.0423282422610123, 0.0423756549057051,
                          0.0784335999999992, 0.878468636469772, 0.0784336,
                          0.0792237451477643, 0.0791661274605434, 0.879142973793104);
  const mat3 OUTSET = mat3(1.19687900512017, -0.0528968517574562, -0.0529716355144438,
                           -0.0980208811401368, 1.15190312990417, -0.0980434501171241,
                           -0.0990297440797205, -0.0989611768448433, 1.15107367264116);
  c = INSET * max(c, vec3(1e-10));
  c = clamp((log2(c) + 12.47393) / 16.5, 0.0, 1.0);
  c = agxContrast(c);
  float l = dot(c, vec3(0.2126, 0.7152, 0.0722));
  c = l + 1.35 * (c - l);               // punchy saturation
  c = pow(max(c, 0.0), vec3(1.35));
  c = OUTSET * c;
  return clamp(pow(max(c, 0.0), vec3(2.2)), 0.0, 1.0);
}
vec3 toSRGB(vec3 c) {
  return mix(c * 12.92, 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c));
}
float hash12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
vec3 sceneAt(vec2 uv) {
#if BLUR_SAMPLES > 1
  if (uBlur > 0.0005) {
    vec2 dir = (uv - uBlurCenter) * uBlur;
    vec3 acc = vec3(0.0);
    for (int i = 0; i < BLUR_SAMPLES; i++) acc += texture2D(tScene, uv - dir * (float(i) / float(BLUR_SAMPLES - 1))).rgb;
    return acc / float(BLUR_SAMPLES);
  }
#endif
  return texture2D(tScene, uv).rgb;
}
void main() {
  vec2 uv = vUv;
  vec3 col = sceneAt(uv);
  if (uCA > 0.0002) {
    vec2 d = uv - 0.5;
    vec2 off = d * (0.35 + dot(d, d) * 2.0) * uCA;
    col.r = texture2D(tScene, uv - off).r;
    col.b = texture2D(tScene, uv + off).b;
  }
#ifdef USE_AO
  col *= mix(1.0, texture2D(tAO, uv).r, uAOStrength);
#endif
  float ev = texture2D(tAdapt, vec2(0.5)).r + uEVBias;
  col = col * exp2(ev) + texture2D(tBloom, uv).rgb * uBloomStrength;
  col *= uWB;
#if TONEMAP == 1
  col = tonemapAgX(col);
#else
  col = tonemapACES(col);
#endif
  vec3 g = toSRGB(col);
  g = (g - 0.45) * uContrast + 0.45;
  g = g * uGain + uLift * (1.0 - g);
  g = pow(max(g, 0.0), 1.0 / uGamma);
  float l = dot(g, vec3(0.2126, 0.7152, 0.0722));
  g = mix(vec3(l), g, uSat);
  float lw = smoothstep(0.05, 0.95, l);
  g += uShadowTint * (1.0 - lw) * (1.0 - lw) + uHighTint * lw * lw;
  vec2 vd = (uv - 0.5) * vec2(uRes.x / uRes.y * 0.62, 1.0);
  g *= 1.0 - uVignette * smoothstep(0.25, 0.95, dot(vd, vd) * 2.2);
  g = mix(g, uFlash.rgb, uFlash.a);
  float n = hash12(gl_FragCoord.xy + fract(uTime * 7.31) * 113.0);
  g += (n - 0.5) * (uGrain * (1.0 - 0.6 * l) + 1.0 / 255.0);
  gl_FragColor = vec4(clamp(g, 0.0, 1.0), 1.0);
}
`;

export const COPY_FRAG = /* glsl */ `
uniform sampler2D tSrc;
varying vec2 vUv;
void main() { gl_FragColor = vec4(texture2D(tSrc, vUv).rgb, 1.0); }
`;

/** Cheap 9-tap FXAA (Lottes' classic console variant) — far cheaper than FXAA 3.11 quality on mobile. */
export const FXAA_LITE_FRAG = /* glsl */ `
uniform sampler2D tSrc;
uniform vec2 uTexel;
varying vec2 vUv;
float lum(vec3 c) { return dot(c, vec3(0.299, 0.587, 0.114)); }
vec3 tex(vec2 uv) { return texture2D(tSrc, uv).rgb; }
void main() {
  vec3 rgbM = tex(vUv);
  float lNW = lum(tex(vUv + vec2(-0.5, -0.5) * uTexel));
  float lNE = lum(tex(vUv + vec2(0.5, -0.5) * uTexel));
  float lSW = lum(tex(vUv + vec2(-0.5, 0.5) * uTexel));
  float lSE = lum(tex(vUv + vec2(0.5, 0.5) * uTexel));
  float lM = lum(rgbM);
  float lMin = min(lM, min(min(lNW, lNE), min(lSW, lSE)));
  float lMax = max(lM, max(max(lNW, lNE), max(lSW, lSE)));
  if (lMax - lMin < max(0.05, lMax * 0.125)) { gl_FragColor = vec4(rgbM, 1.0); return; }
  vec2 dir = vec2(-((lNW + lNE) - (lSW + lSE)), (lNW + lSW) - (lNE + lSE));
  float reduce = max((lNW + lNE + lSW + lSE) * 0.03125, 1.0 / 128.0);
  float rcp = 1.0 / (min(abs(dir.x), abs(dir.y)) + reduce);
  dir = clamp(dir * rcp, -8.0, 8.0) * uTexel;
  vec3 rgbA = 0.5 * (tex(vUv - dir * (1.0 / 6.0)) + tex(vUv + dir * (1.0 / 6.0)));
  vec3 rgbB = rgbA * 0.5 + 0.25 * (tex(vUv - dir * 0.5) + tex(vUv + dir * 0.5));
  float lB = lum(rgbB);
  gl_FragColor = vec4((lB < lMin || lB > lMax) ? rgbA : rgbB, 1.0);
}
`;
