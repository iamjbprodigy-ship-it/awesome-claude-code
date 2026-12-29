import * as THREE from 'three';
import { HeroModel, pbr, rbox, sphere, cyl, band, badge, polyShape } from '../../player/HeroModel.js';

/**
 * Vanguard armour: an original gunmetal + teal powered suit over a dark flexible undersuit. Bevelled clear-coated
 * plates (layered chest shell, abdominal bands, tassets, thigh/shin/forearm plates), an angular helmet with a single
 * visor slit, hex chest emitter set in a dark recess, hex-prism shoulder missile pods, back thruster pack with vents,
 * palm + boot nozzles with additive blue-white flames.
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
    super({ suit: 0x5b6571, accent: 0x179d9a, skin: 0x3a4149, metal: 0.25, emissive: 0x7ff6ff }, { body: false });
    const p = this.parts;
    const plate = pbr({ color: 0x6a7581, roughness: 0.32, metalness: 0.72, clearcoat: 1, clearcoatRoughness: 0.18 });
    const trim = pbr({ color: 0x1fc4be, roughness: 0.35, metalness: 0.45, clearcoat: 0.8, clearcoatRoughness: 0.2 });
    const dark = new THREE.MeshStandardMaterial({ color: 0x15181c, roughness: 0.6, metalness: 0.5 });
    const core = new THREE.MeshStandardMaterial({ color: 0x9ff8ff, emissive: 0x6ff0ff, emissiveIntensity: 2.2 });
    const visor = new THREE.MeshStandardMaterial({ color: 0xbffcff, emissive: 0x5fe8ff, emissiveIntensity: 2.6 });
    const nozzleGlow = new THREE.MeshStandardMaterial({ color: 0x9fe6ff, emissive: 0x3fb8ff, emissiveIntensity: 1.2 });
    this.materials = { ...this.materials, plate, trim, dark, core, visor, nozzleGlow };
    this.motionProfile = { lean: 0.8, bank: 1, squash: 0.55, limbLag: 0.6, bob: 0.8, twist: 0.7 };

    const marker = (parent, x, y, z) => {
      const o = new THREE.Object3D();
      o.position.set(x, y, z);
      parent.add(o);
      return o;
    };

    // ---- undersuit (dark, no head: the helmet replaces it)
    this.buildBody({ torso: 'dark', pelvis: 'dark', upper: 'dark', fore: 'dark', hand: 'dark', thigh: 'dark', shin: 'dark', foot: null, neck: 'dark', noHead: true, noPecs: true });

    // ---- torso armour: layered chest shell, collar, trim, abdominal bands
    this.part(p.torso, rbox(0.54, 0.3, 0.33, 0.07), 'plate', { p: [0, 0.47, 0.015] });
    this.pair(p.torso, p.torso, rbox(0.24, 0.16, 0.06, 0.03), 'plate', { p: [0.12, 0.5, 0.17], r: [-0.12, 0.28, 0] }); // pectoral overlays
    this.part(p.torso, rbox(0.34, 0.06, 0.3, 0.025), 'plate', { p: [0, 0.635, -0.01] }); // collar
    this.part(p.torso, rbox(0.48, 0.035, 0.34, 0.014), 'trim', { p: [0, 0.31, 0.015] });
    for (let i = 0; i < 3; i++) this.part(p.torso, rbox(0.31 - i * 0.04, 0.065, 0.27 - i * 0.01, 0.025), 'plate', { p: [0, 0.235 - i * 0.075, 0.012] });
    this.part(p.torso, band(0.152, 0.05, 0.66, 0.014), 'dark', { p: [0, 0.0, 0] }); // waist seal
    this.part(p.torso, rbox(0.12, 0.05, 0.04, 0.015), 'trim', { p: [0, 0.0, 0.1] }); // buckle
    // hex chest emitter in a dark recess with teal angled chevrons either side
    const hexR = (r, h, seg = 6) => cyl(r, r, h, seg);
    this.part(p.torso, hexR(0.112, 0.03), 'dark', { p: [0, 0.47, 0.183], r: [PI / 2, 0, 0] });
    this.part(p.torso, hexR(0.075, 0.04), 'core', { p: [0, 0.47, 0.192], r: [PI / 2, 0, 0], shadow: false });
    const chev = polyShape([
      [0, 0.04],
      [0.06, 0.0],
      [0, -0.04],
      [0.018, 0],
    ]);
    this.pair(p.torso, p.torso, badge(chev, 0.006, 0.004), 'trim', { p: [0.13, 0.47, 0.19], r: [0, 0.3, 0] });
    this.chestEmitter = marker(p.torso, 0, 0.47, 0.24);

    // ---- back pack with vents and twin thrusters
    this.part(p.torso, rbox(0.4, 0.42, 0.12, 0.04), 'plate', { p: [0, 0.4, -0.19] });
    for (let i = 0; i < 3; i++) this.part(p.torso, rbox(0.26, 0.02, 0.02, 0.008), 'dark', { p: [0, 0.52 - i * 0.05, -0.252] });
    this.part(p.torso, rbox(0.03, 0.36, 0.02, 0.01), 'trim', { p: [0, 0.4, -0.252] });
    const backL = marker(p.torso, -0.11, 0.16, -0.22);
    const backR = marker(p.torso, 0.11, 0.16, -0.22);
    const packNoz = cyl(0.06, 0.08, 0.14, 8);
    this.part(backL, packNoz, 'dark');
    this.part(backR, packNoz, 'dark');
    this.part(backL, cyl(0.065, 0.065, 0.02, 8), 'trim', { p: [0, 0.06, 0] });
    this.part(backR, cyl(0.065, 0.065, 0.02, 8), 'trim', { p: [0, 0.06, 0] });

    // ---- shoulder hex pods (missile launchers)
    const podGeo = hexR(0.12, 0.2);
    const portGeo = hexR(0.022, 0.02);
    this.pods = [];
    for (const s of [-1, 1]) {
      const pod = new THREE.Group();
      pod.position.set(s * 0.29, 0.74, -0.06);
      pod.rotation.set(-0.35, 0, s * -0.12);
      p.torso.add(pod);
      this.part(pod, podGeo, 'plate');
      this.part(pod, hexR(0.128, 0.035), 'trim', { p: [0, -0.07, 0] });
      this.part(pod, hexR(0.1, 0.012), 'dark', { p: [0, 0.1, 0] });
      for (let i = 0; i < 4; i++) {
        const a = (i / 4) * PI * 2 + PI / 4;
        this.part(pod, portGeo, 'core', { p: [Math.cos(a) * 0.06, 0.104, Math.sin(a) * 0.06], shadow: false });
      }
      this.pods.push({ group: pod, port: marker(pod, 0, 0.16, 0) });
    }

    // ---- helmet
    this.part(p.neck, rbox(0.25, 0.28, 0.28, 0.07), 'plate', { p: [0, 0.14, 0] });
    this.part(p.neck, rbox(0.21, 0.15, 0.07, 0.03), 'plate', { p: [0, 0.09, 0.12], r: [0.12, 0, 0] }); // faceplate
    this.part(p.neck, rbox(0.19, 0.1, 0.08, 0.03), 'plate', { p: [0, 0.03, 0.115], r: [0.35, 0, 0] }); // angular jaw
    this.pair(p.neck, p.neck, rbox(0.05, 0.08, 0.1, 0.018), 'plate', { p: [0.085, 0.03, 0.09], r: [0.3, 0.5, 0] }); // cheek guards
    this.part(p.neck, rbox(0.035, 0.09, 0.3, 0.014), 'trim', { p: [0, 0.275, -0.01] }); // crest fin
    this.part(p.neck, rbox(0.26, 0.065, 0.05, 0.02), 'dark', { p: [0, 0.165, 0.13] }); // visor band
    this.part(p.neck, rbox(0.2, 0.022, 0.02, 0.008), 'visor', { p: [0, 0.168, 0.157], shadow: false }); // visor slit
    this.pair(p.neck, p.neck, rbox(0.03, 0.12, 0.2, 0.012), 'trim', { p: [0.135, 0.12, 0] }); // ear fins
    this.pair(p.neck, p.neck, cyl(0.018, 0.018, 0.012, 6), 'core', { p: [0.152, 0.12, 0.02], r: [0, 0, PI / 2], shadow: false });

    // ---- arms
    const nozzle = cyl(0.055, 0.065, 0.04, 8);
    const disc = new THREE.CircleGeometry(0.045, 8).rotateX(PI / 2);
    this.palms = [];
    this.pair(p.armL, p.armR, rbox(0.2, 0.15, 0.2, 0.045), 'plate', { p: [0.01, 0.0, 0], r: [0, 0, -0.15] }); // pauldron
    this.pair(p.armL, p.armR, rbox(0.205, 0.03, 0.205, 0.012), 'trim', { p: [0.015, -0.08, 0], r: [0, 0, -0.15] });
    this.pair(p.armL, p.armR, rbox(0.12, 0.17, 0.12, 0.035), 'plate', { p: [0, -0.2, 0] }); // bicep plate
    this.pair(p.foreL, p.foreR, sphere(0.06), 'dark'); // elbow joint
    this.pair(p.foreL, p.foreR, rbox(0.15, 0.2, 0.15, 0.04), 'plate', { p: [0, -0.18, 0] }); // gauntlet
    this.pair(p.foreL, p.foreR, rbox(0.155, 0.03, 0.155, 0.012), 'trim', { p: [0, -0.08, 0] });
    this.pair(p.foreL, p.foreR, nozzle, 'dark', { p: [0, -0.33, 0] });
    this.pair(p.foreL, p.foreR, disc, 'nozzleGlow', { p: [0, -0.352, 0], shadow: false });
    for (const fore of [p.foreL, p.foreR]) this.palms.push(marker(fore, 0, -0.37, 0));

    // ---- hips + legs
    this.pair(p.hips, p.hips, rbox(0.07, 0.17, 0.2, 0.025), 'plate', { p: [0.18, -0.06, 0], r: [0, 0, 0.12] }); // tassets
    this.part(p.hips, rbox(0.16, 0.12, 0.05, 0.02), 'plate', { p: [0, -0.06, 0.13], r: [-0.1, 0, 0] }); // codpiece plate
    this.pair(p.legL, p.legR, rbox(0.2, 0.3, 0.2, 0.05), 'plate', { p: [0, -0.2, 0.01] }); // thigh plate
    this.pair(p.legL, p.legR, rbox(0.205, 0.025, 0.205, 0.01), 'trim', { p: [0, -0.33, 0.01] });
    this.pair(p.shinL, p.shinR, rbox(0.15, 0.1, 0.16, 0.035), 'trim', { p: [0, 0, 0.03] }); // knee cap
    this.pair(p.shinL, p.shinR, rbox(0.15, 0.28, 0.13, 0.04), 'plate', { p: [0, -0.2, 0.035] }); // shin plate
    this.pair(p.shinL, p.shinR, rbox(0.17, 0.12, 0.27, 0.04), 'plate', { p: [0, -0.42, 0.04] }); // boot
    this.pair(p.shinL, p.shinR, nozzle, 'dark', { p: [0, -0.49, -0.02] });
    this.pair(p.shinL, p.shinR, disc, 'nozzleGlow', { p: [0, -0.512, -0.02], shadow: false });
    this.boots = [marker(p.shinL, 0, -0.52, -0.02), marker(p.shinR, 0, -0.52, -0.02)];

    this.finalize();

    // ---- flames (separate additive meshes: animated per frame)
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
        f.group.scale.set(0.8 + k * 0.5, f.len * k * flick, 0.8 + k * 0.5);
      }
    };
    for (const f of this.flames.boots) fl(f, v.thrust);
    for (const f of this.flames.back) fl(f, Math.max(0, v.thrust - 0.5) * 1.6);
    this.flames.palms.forEach((f, i) => fl(f, (i === 0 ? v.fireL : v.fireR) > 0 ? 0 : v.palmThrust));
  }

  dispose() {
    this.flameGeo.dispose();
    this.flameMats.forEach((m) => m.dispose());
    for (const m of Object.values(this.materials)) m.dispose?.();
    this.disposeSkins();
  }
}
