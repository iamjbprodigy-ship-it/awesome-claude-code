import * as THREE from 'three';

/**
 * Aegis hex-energy bubble. While up: absorbs all damage (via onDamaged → 0) and reflects it back
 * along the incoming direction as an energy lance; drains energy. On release (or energy out) it
 * detonates outward as a push shockwave whose strength grows with held time + absorbed damage.
 */
const vert = /* glsl */ `
varying vec3 vN; varying vec3 vV; varying vec2 vUv;
void main(){ vUv = uv; vN = normalize(normalMatrix*normal); vec4 mv = modelViewMatrix*vec4(position,1.0); vV = -mv.xyz; gl_Position = projectionMatrix*mv; }`;
const frag = /* glsl */ `
uniform float time; uniform float alpha; uniform float hit; uniform vec3 color;
varying vec3 vN; varying vec3 vV; varying vec2 vUv;
float hexDist(vec2 p){ p = abs(p); return max(dot(p, normalize(vec2(1.0,1.732))), p.x); }
vec4 hexCoords(vec2 uv){ vec2 r = vec2(1.0,1.732); vec2 h = r*0.5; vec2 a = mod(uv,r)-h; vec2 b = mod(uv-h,r)-h;
  vec2 gv = dot(a,a) < dot(b,b) ? a : b; return vec4(gv, uv-gv); }
void main(){
  vec4 hc = hexCoords(vUv*vec2(34.0, 16.0));
  float edge = smoothstep(0.40, 0.49, hexDist(hc.xy));
  float rnd = fract(sin(dot(hc.zw, vec2(12.9898,78.233)))*43758.5453);
  float cell = smoothstep(0.88, 1.0, fract(rnd + time*0.35)) * 0.5;
  float scan = smoothstep(0.96, 1.0, sin(vUv.y*40.0 - time*6.0)) * 0.25;
  float fres = pow(1.0 - abs(dot(normalize(vN), normalize(vV))), 2.2);
  float a = (edge*0.38 + cell*0.8 + scan + fres*0.9 + 0.02 + hit*(0.6+edge)) * alpha;
  gl_FragColor = vec4(color*a, a);
}`;

const _v = new THREE.Vector3();

export class Shield {
  constructor(game, hero, vg) {
    this.game = game;
    this.hero = hero;
    this.vg = vg;
    this.active = false;
    this.t = 0;
    this.absorbed = 0;
    this.alpha = 0;
    this.drain = 16; // energy / s
    this.radius = 1.7;
    this.uniforms = { time: { value: 0 }, alpha: { value: 0 }, hit: { value: 0 }, color: { value: new THREE.Color(0x58e6ff) } };
    this.mat = new THREE.ShaderMaterial({
      uniforms: this.uniforms,
      vertexShader: vert,
      fragmentShader: frag,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    });
    this.mesh = new THREE.Mesh(new THREE.SphereGeometry(1, 32, 20), this.mat);
    this.mesh.visible = false;
    this.mesh.frustumCulled = false;
    game.scene.add(this.mesh);
  }

  start() {
    this.active = true;
    this.t = 0;
    this.absorbed = 0;
    this.game.audio.play('zap', { position: this.hero.position, volume: 0.8, pitch: 0.6 });
    this.game.fx.flash(this.hero.chest(_v), 0x58e6ff, 25, 10, 0.2);
  }

  hold(dt) {
    if (!this.active) return;
    this.t += dt;
    this.hero.energy -= this.drain * dt;
    if (this.hero.energy <= 0) {
      this.hero.energy = 0;
      this.release();
      return;
    }
    // gently shove loose debris / props out of the bubble
    if (Math.random() < dt * 6) this.game.physics.explode(this.hero.chest(_v), this.radius * 1.6, 300, 0.1);
  }

  /** Called from PowerSet.onDamaged while active. Returns 0 (all absorbed). */
  absorb(amount, source = {}) {
    if (!this.active || source.self) return amount;
    this.absorbed += amount;
    this.uniforms.hit.value = 1;
    const g = this.game;
    const chest = this.hero.chest(new THREE.Vector3());
    // reflect: send the energy back where it came from
    if (source.direction && source.direction.lengthSq() > 0.01) {
      const back = source.direction.clone().negate().normalize();
      const from = chest.clone().addScaledVector(back, this.radius + 0.2);
      const hit = g.damageRay(from, back, 150, amount * 1.5, { kind: 'energy', fromHero: true, radius: 2, source: 'hero', reflected: true });
      g.fx.tracer(from, hit ? hit.point : from.clone().addScaledVector(back, 150), 0x7ff0ff, 0.2, 0.15);
      g.fx.burst(from, { count: 12, color: 0x9ff6ff, speed: 8, life: 0.3, size: 0.4 });
    }
    g.audio.play('zap', { position: chest, volume: 0.7, pitch: 1.6 });
    return 0;
  }

  release() {
    if (!this.active) return;
    this.active = false;
    const g = this.game;
    const c = this.hero.chest(new THREE.Vector3());
    const charge = Math.min(this.t / 3, 1);
    const power = 350 + charge * 900 + Math.min(this.absorbed, 3000) * 0.5;
    const radius = 7 + charge * 5;
    g.damage(c, radius, power, { kind: 'energy', fromHero: true, impulse: 4000 + charge * 9000, source: 'hero' });
    g.fx.shockwave(c, radius * 1.4, 0x58e6ff, 0.5);
    g.fx.shockwave(this.hero.position, radius, 0x9ff6ff, 0.35);
    g.fx.burst(c, { count: 50, color: 0x7fe8ff, speed: 20, life: 0.45, size: 0.5, gravity: 0 });
    g.fx.flash(c, 0x58e6ff, 50, 25, 0.25);
    g.fx.shake(0.4 + charge * 0.5, 0.3);
    g.audio.play('sonic_boom', { position: c, volume: 0.7, pitch: 1.4 });
  }

  update(dt) {
    const want = this.active ? 1 : 0;
    this.alpha += (want - this.alpha) * (1 - Math.exp(-dt * (this.active ? 14 : 8)));
    this.mesh.visible = this.alpha > 0.02;
    if (!this.mesh.visible) return;
    const pulse = this.active ? 1 + Math.sin(this.t * 10) * 0.015 : 1 + (1 - this.alpha) * 0.6;
    this.hero.chest(this.mesh.position);
    this.mesh.position.y -= 0.25;
    this.mesh.scale.setScalar(this.radius * pulse * (0.6 + 0.4 * Math.min(this.alpha * 1.5, 1)));
    this.uniforms.time.value += dt;
    this.uniforms.alpha.value = this.alpha;
    this.uniforms.hit.value *= Math.exp(-dt * 6);
  }

  dispose() {
    this.active = false;
    this.game.scene.remove(this.mesh);
    this.mesh.geometry.dispose();
    this.mat.dispose();
  }
}
