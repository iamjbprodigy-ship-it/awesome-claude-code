import * as THREE from 'three';
import { HeroModel } from '../../player/HeroModel.js';

/**
 * Vanguard armour: an original gunmetal + teal powered suit built on the shared procedural humanoid.
 * Angular helmet with a single visor slit, hex chest emitter, hex-prism shoulder missile pods,
 * back thruster pack, palm + boot nozzles with additive blue-white flames.
 *
 * Vanguard drives `model.vg` each frame (thrust, pitch, roll, aimUp, fire timers, beam/shield/land flags).
 */
const PI = Math.PI;

function flameGeo() {
  // base at origin, apex at -1 on Y (points "out" of a nozzle that faces -Y in limb space)
  const g = new THREE.ConeGeometry(1, 1, 10, 1, true);
  g.rotateX(PI);
  g.translate(0, -0.5, 0);
  return g;
}

export class VanguardModel extends HeroModel {
  constructor() {
    super({ suit: 0x5b6571, accent: 0x179d9a, skin: 0x3a4149, metal: 0.25, emissive: 0x7ff6ff });
    const p = this.parts;
    const plate = new THREE.MeshStandardMaterial({ color: 0x6a7581, roughness: 0.4, metalness: 0.3 });
    const trim = new THREE.MeshStandardMaterial({ color: 0x1fc4be, roughness: 0.45, metalness: 0.2 });
    const dark = new THREE.MeshStandardMaterial({ color: 0x15181c, roughness: 0.6, metalness: 0.5 });
    const core = new THREE.MeshStandardMaterial({ color: 0x9ff8ff, emissive: 0x6ff0ff, emissiveIntensity: 2.2 });
    const visor = new THREE.MeshStandardMaterial({ color: 0xbffcff, emissive: 0x5fe8ff, emissiveIntensity: 2.6 });
    const nozzleGlow = new THREE.MeshStandardMaterial({ color: 0x9fe6ff, emissive: 0x3fb8ff, emissiveIntensity: 1.2 });
    this.materials = { ...this.materials, plate, trim, dark, core, visor, nozzleGlow };

    const add = (geo, mat, parent, x, y, z, rx = 0, ry = 0, rz = 0) => {
      const m = new THREE.Mesh(geo, mat);
      m.position.set(x, y, z);
      m.rotation.set(rx, ry, rz);
      m.castShadow = true;
      parent.add(m);
      return m;
    };
    const marker = (parent, x, y, z) => {
      const o = new THREE.Object3D();
      o.position.set(x, y, z);
      parent.add(o);
      return o;
    };

    // ---- torso armour ----
    add(new THREE.BoxGeometry(0.58, 0.32, 0.34), plate, p.torso, 0, 0.47, 0.01); // pectoral shell
    add(new THREE.BoxGeometry(0.5, 0.05, 0.35), trim, p.torso, 0, 0.3, 0.01); // trim line
    for (let i = 0; i < 3; i++) add(new THREE.BoxGeometry(0.3 - i * 0.04, 0.07, 0.3), plate, p.torso, 0, 0.23 - i * 0.08, 0.01);
    const hexGeo = new THREE.CylinderGeometry(0.075, 0.075, 0.04, 6);
    add(hexGeo, core, p.torso, 0, 0.47, 0.18, PI / 2, 0, 0); // hex chest emitter
    add(new THREE.CylinderGeometry(0.105, 0.115, 0.03, 6), dark, p.torso, 0, 0.47, 0.168, PI / 2, 0, 0);
    this.chestEmitter = marker(p.torso, 0, 0.47, 0.24);
    // back pack
    add(new THREE.BoxGeometry(0.4, 0.42, 0.12), plate, p.torso, 0, 0.4, -0.19);
    const packNoz = new THREE.CylinderGeometry(0.06, 0.08, 0.14, 8);
    const backL = add(packNoz, dark, p.torso, -0.11, 0.16, -0.22);
    const backR = add(packNoz, dark, p.torso, 0.11, 0.16, -0.22);

    // ---- shoulder hex pods (missile launchers) ----
    const podGeo = new THREE.CylinderGeometry(0.12, 0.12, 0.2, 6);
    const portGeo = new THREE.CylinderGeometry(0.022, 0.022, 0.02, 6);
    this.pods = [];
    for (const s of [-1, 1]) {
      const pod = new THREE.Group();
      pod.position.set(s * 0.29, 0.74, -0.06);
      pod.rotation.set(-0.35, 0, s * -0.12);
      p.torso.add(pod);
      add(podGeo, plate, pod, 0, 0, 0);
      add(new THREE.CylinderGeometry(0.128, 0.128, 0.035, 6), trim, pod, 0, -0.07, 0);
      for (let i = 0; i < 4; i++) {
        const a = (i / 4) * PI * 2 + PI / 4;
        add(portGeo, core, pod, Math.cos(a) * 0.06, 0.101, Math.sin(a) * 0.06);
      }
      this.pods.push({ group: pod, port: marker(pod, 0, 0.16, 0) });
    }

    // ---- helmet ----
    p.head.visible = false;
    p.neck.children.forEach((c) => {
      if (c !== p.head) c.visible = false; // hide default hair cap
    });
    add(new THREE.BoxGeometry(0.26, 0.3, 0.29), plate, p.neck, 0, 0.13, 0);
    add(new THREE.BoxGeometry(0.2, 0.12, 0.08), plate, p.neck, 0, 0.03, 0.12, 0.35, 0, 0); // angular jaw
    add(new THREE.BoxGeometry(0.04, 0.1, 0.3), trim, p.neck, 0, 0.27, -0.01); // crest fin
    add(new THREE.BoxGeometry(0.27, 0.07, 0.04), dark, p.neck, 0, 0.16, 0.135); // visor band
    add(new THREE.BoxGeometry(0.21, 0.022, 0.02), visor, p.neck, 0, 0.165, 0.158); // visor slit
    add(new THREE.BoxGeometry(0.03, 0.12, 0.2), trim, p.neck, -0.135, 0.12, 0); // ear fins
    add(new THREE.BoxGeometry(0.03, 0.12, 0.2), trim, p.neck, 0.135, 0.12, 0);

    // ---- arms ----
    const nozzle = new THREE.CylinderGeometry(0.055, 0.065, 0.04, 8);
    const disc = new THREE.CircleGeometry(0.045, 8).rotateX(PI / 2);
    this.palms = [];
    for (const [arm, fore] of [
      [p.armL, p.foreL],
      [p.armR, p.foreR],
    ]) {
      add(new THREE.BoxGeometry(0.18, 0.14, 0.18), plate, arm, 0, -0.02, 0); // pauldron
      add(new THREE.BoxGeometry(0.15, 0.2, 0.15), plate, fore, 0, -0.18, 0); // gauntlet
      add(new THREE.BoxGeometry(0.155, 0.03, 0.155), trim, fore, 0, -0.08, 0);
      add(nozzle, dark, fore, 0, -0.33, 0);
      add(disc, nozzleGlow, fore, 0, -0.352, 0);
      this.palms.push(marker(fore, 0, -0.37, 0));
    }

    // ---- legs ----
    this.boots = [];
    for (const [leg, shin] of [
      [p.legL, p.shinL],
      [p.legR, p.shinR],
    ]) {
      add(new THREE.BoxGeometry(0.2, 0.3, 0.2), plate, leg, 0, -0.2, 0.01); // thigh plate
      add(new THREE.BoxGeometry(0.15, 0.1, 0.16), trim, shin, 0, 0, 0.03); // knee cap
      add(new THREE.BoxGeometry(0.17, 0.12, 0.27), plate, shin, 0, -0.42, 0.04); // boot
      add(nozzle, dark, shin, 0, -0.49, -0.02);
      add(disc, nozzleGlow, shin, 0, -0.512, -0.02);
      this.boots.push(marker(shin, 0, -0.52, -0.02));
    }

    // ---- flames ----
    const fg = flameGeo();
    this.flameGeo = fg;
    const outerMat = new THREE.MeshBasicMaterial({ color: 0x4fb8ff, transparent: true, opacity: 0.65, blending: THREE.AdditiveBlending, depthWrite: false });
    const innerMat = new THREE.MeshBasicMaterial({ color: 0xeaffff, transparent: true, opacity: 0.9, blending: THREE.AdditiveBlending, depthWrite: false });
    this.flameMats = [outerMat, innerMat];
    const flame = (parent, x, y, z, r, len) => {
      const f = new THREE.Group();
      f.position.set(x, y, z);
      const o = new THREE.Mesh(fg, outerMat);
      o.scale.set(r, 1, r);
      const i = new THREE.Mesh(fg, innerMat);
      i.scale.set(r * 0.45, 0.55, r * 0.45);
      o.frustumCulled = i.frustumCulled = false;
      f.add(o, i);
      f.scale.set(1, 0.001, 1);
      f.visible = false;
      parent.add(f);
      return { group: f, len };
    };
    this.flames = {
      boots: [flame(p.shinL, 0, -0.51, -0.02, 0.06, 0.9), flame(p.shinR, 0, -0.51, -0.02, 0.06, 0.9)],
      palms: [flame(p.foreL, 0, -0.35, 0, 0.045, 0.55), flame(p.foreR, 0, -0.35, 0, 0.045, 0.55)],
      back: [flame(backL, 0, -0.07, 0, 0.07, 0.8), flame(backR, 0, -0.07, 0, 0.07, 0.8)],
    };

    /** state written by Vanguard each frame */
    this.vg = { thrust: 0, palmThrust: 0, pitch: 0, roll: 0, aimUp: 0, fireL: 0, fireR: 0, beam: 0, shield: false, land: 0, charge: 0 };
  }

  palmWorld(i, out = new THREE.Vector3()) {
    return this.palms[i].getWorldPosition(out);
  }
  chestWorld(out = new THREE.Vector3()) {
    return this.chestEmitter.getWorldPosition(out);
  }
  podWorld(i, out = new THREE.Vector3()) {
    return this.pods[i % 2].port.getWorldPosition(out);
  }

  animate(dt, s) {
    const p = this.parts;
    const v = this.vg;
    const lerp = (o, prop, val, k = 12) => {
      o.rotation[prop] += (val - o.rotation[prop]) * (1 - Math.exp(-dt * k));
    };
    if (s.flying) {
      this.pose = null;
      lerp(p.hips, 'x', v.pitch, 6);
      lerp(p.hips, 'z', v.roll, 5);
      lerp(p.neck, 'x', -v.pitch * 0.75, 8);
      const spread = 0.25 + (1 - Math.min(v.pitch, 1)) * 0.3;
      lerp(p.armL, 'x', 0.25 + v.pitch * 0.2);
      lerp(p.armR, 'x', 0.25 + v.pitch * 0.2);
      lerp(p.armL, 'z', -spread);
      lerp(p.armR, 'z', spread);
      lerp(p.foreL, 'x', -0.15);
      lerp(p.foreR, 'x', -0.15);
      lerp(p.legL, 'x', 0.08 + Math.sin(this.phase * 1.7) * 0.03);
      lerp(p.legR, 'x', -0.04);
      lerp(p.shinL, 'x', 0.2);
      lerp(p.shinR, 'x', 0.32);
      this.phase += dt;
    } else {
      p.hips.rotation.z *= Math.exp(-dt * 8);
      super.animate(dt, s);
    }

    // heavy landing (one knee down, fist planted)
    const landing = v.land > 0 && s.grounded;
    p.hips.position.y += ((landing ? 0.5 : 0.95) - p.hips.position.y) * (1 - Math.exp(-dt * (landing ? 25 : 6)));
    if (landing) {
      lerp(p.hips, 'x', 0.45, 25);
      lerp(p.legR, 'x', -1.45, 25);
      lerp(p.shinR, 'x', 1.5, 25);
      lerp(p.legL, 'x', 0.35, 25);
      lerp(p.shinL, 'x', 1.75, 25);
      lerp(p.armR, 'x', -0.5, 25);
      lerp(p.armR, 'z', 0.15, 25);
      lerp(p.armL, 'x', 0.3, 25);
      lerp(p.armL, 'z', -0.5, 25);
      lerp(p.neck, 'x', -0.2, 25);
    }

    // torso lean (unibeam brace)
    lerp(p.torso, 'x', v.beam > 0 ? -0.3 : 0, 10);
    const hipsX = p.hips.rotation.x + p.torso.rotation.x;
    if (v.beam > 0) {
      lerp(p.armL, 'x', 0.55, 20);
      lerp(p.armR, 'x', 0.55, 20);
      lerp(p.armL, 'z', -0.7, 20);
      lerp(p.armR, 'z', 0.7, 20);
    } else if (v.shield) {
      lerp(p.armL, 'x', -1.35 - hipsX, 25);
      lerp(p.armR, 'x', -1.35 - hipsX, 25);
      lerp(p.armL, 'z', 0.55, 25);
      lerp(p.armR, 'z', -0.55, 25);
      lerp(p.foreL, 'x', -0.7, 25);
      lerp(p.foreR, 'x', -0.7, 25);
    }
    // repulsor aim: point the firing arm(s) along the aim elevation
    const aimX = -PI / 2 - v.aimUp - hipsX;
    if (v.fireL > 0) {
      p.armL.rotation.x = aimX;
      p.armL.rotation.z = 0.12;
      p.foreL.rotation.x = 0;
    }
    if (v.fireR > 0) {
      p.armR.rotation.x = aimX;
      p.armR.rotation.z = -0.12;
      p.foreR.rotation.x = 0;
    }
    v.fireL = Math.max(0, v.fireL - dt);
    v.fireR = Math.max(0, v.fireR - dt);
    v.land = Math.max(0, v.land - dt);

    // emissive pulse
    const t = performance.now() * 0.001;
    this.materials.core.emissiveIntensity = 2 + v.charge * 10 + Math.sin(t * 3) * 0.3;
    this.materials.visor.emissiveIntensity = 2.4 + v.charge * 4;
    this.materials.nozzleGlow.emissiveIntensity = 1 + v.thrust * 3;

    // flames
    const fl = (f, k) => {
      const on = k > 0.02;
      f.group.visible = on;
      if (on) {
        const flick = 0.85 + Math.random() * 0.3;
        f.group.scale.set(0.8 + k * 0.4, f.len * Math.min(k, 1.15) * flick, 0.8 + k * 0.4);
      }
    };
    for (const f of this.flames.boots) fl(f, v.thrust);
    for (const f of this.flames.back) fl(f, Math.max(0, v.thrust - 0.5) * 1.6);
    this.flames.palms.forEach((f, i) => fl(f, (i === 0 ? v.fireL : v.fireR) > 0 ? 0 : v.palmThrust));
  }

  dispose() {
    this.flameGeo.dispose();
    this.flameMats.forEach((m) => m.dispose());
  }
}
