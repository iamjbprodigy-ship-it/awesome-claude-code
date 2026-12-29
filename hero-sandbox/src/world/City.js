import * as THREE from 'three';
import { buildLayout, C } from './city/layout.js';
import './city/atmosphere.js'; // patches fog chunks before any material compiles
import { SkySystem } from './city/sky.js';
import { Water } from './city/water.js';
import { buildScenery } from './city/scenery.js';
import { ShadowSystem } from './city/shadows.js';
import { Weather } from './city/weather.js';
import { StreetLamps } from './city/lamps.js';
import { applyCloudShadows } from './city/surface.js';

const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();

/**
 * City — owned by the World agent. A seeded, procedural ~1.2 x 1.2 km comic-book metropolis.
 *
 * WORLD FRAME: +x east, -z north, +z south, y up, ground y = 0 (metres).
 *   Play area x,z in [-600, 600]. River (x 315..385) runs N-S into a bay south of z = 520.
 *   Districts: 'downtown' (centred ~(20,-80), 60-245 m towers), 'midtown', 'residential' (N/W edge),
 *   'waterfront' (south row), 'park' (x -290..-106, z 106..294), 'industrial' + 'docks' (east of river).
 *   Two bridges cross the river at z = -100 (cable-stayed avenue) and z = 200 (steel arch street).
 *
 * BUILT-IN CONTRACTS (read-only for other systems)
 *   city.buildings        Array<{ position: Vector3 (ground-centre, y = 0), size: Vector3 (w,h,d m),
 *                          rotationY: number, style: 'glass'|'concrete'|'brick'|'industrial',
 *                          color: number (hex), floorHeight: 3.5, district: string }>
 *                          -> consumed by Destruction (I create NO building meshes/colliders).
 *   city.roads            Array<{ a: Vector3, b: Vector3, width, lanes, kind: 'avenue'|'street'|'bridge',
 *                          axis: 'x'|'z', nodeA, nodeB }> — centre-line segments between graph nodes.
 *                          Lanes are C.LANE_WIDTH = 3.5 m; drive on the right. Lane centre offsets from the
 *                          centre line (perpendicular, to the right of travel): 2 lanes -> 1.75;
 *                          4 lanes -> 1.75 and 5.25. Outside the lanes is a curbside parking strip.
 *   city.roadGraph        { nodes: Vector3[], edges: [i, j][] }  — nodes = intersections + dead ends
 *                          (roads[k] corresponds to roadGraph.edges[k]); nodeInfo[i] = { isect, wx, wz }.
 *   city.sidewalkGraph    { nodes: Vector3[], edges: [i, j][] }  — block-corner loops (2.5 m in from the
 *                          curb) + crosswalk edges across intersections. Pedestrians can path on this.
 *   city.sidewalkPoints   Vector3[] — points every ~8 m along all sidewalk loops (spawn spots).
 *   city.lampSpots        Array<{ position, rotationY }> — suggested street-lamp spots (0.7 m from curb,
 *                          rotationY faces the road). Not rendered by me (Destruction/props may use them).
 *   city.parkingSpots     Array<{ position, rotationY }> — curbside parking-lane spots (rotationY: +z of the
 *                          object faces the direction of travel of that side).
 *   city.trees            { trunks: InstancedMesh, crowns: InstancedMesh, count } (static, have colliders)
 *   city.spawnPoint       Vector3 feet position on the downtown avenue, facing north (camera yaw 0)
 *   city.bounds           { min: Vector3, max: Vector3 } playable area
 *   city.groundHeightAt(x,z)  solid surface height: 0 on land / bridges / piers, C.BED (-5) under water
 *   city.isWater(x,z)     true over open water (river, bay, fountain excluded), false on bridges/piers
 *   city.waterLevel       water surface height (-1.2)
 *   city.districtAt(x,z)  district name ('downtown' ... | 'sidewalk' | 'water' | 'outskirts')
 *
 * TIME OF DAY
 *   city.timeOfDay        0..1 (0 midnight, 0.25 sunrise in the east, 0.5 noon, 0.75 sunset in the west)
 *   city.nightFactor      0 (day) .. 1 (full night) — use for window glow, headlights, street lights.
 *   city.dayLength        seconds per full cycle at daySpeed 1 (600 = 10 min); city.daySpeed multiplier
 *                          (0 freezes time). city.setTimeOfDay(t). URL ?tod=0.8 overrides the start time.
 *   city.sunDirection     Vector3 towards the sun (city.sun is the key DirectionalLight: sun by day, moon
 *                          by night; its shadow camera follows the hero).
 *   Events: 'world:nightfall' and 'world:daybreak' when nightFactor crosses 0.5.
 *
 * Static scenery colliders all use physics.addStaticBox with userData { type: 'ground', kind }.
 *
 * ENVIRONMENT (lighting / weather / water / foliage — Environment agent)
 *   city.weather          'clear'|'overcast'|'rain'|'storm' (current target); city.setWeather(name, immediate?)
 *                          city.autoWeather = false stops automatic changes. URL ?weather=rain.
 *   city.wetness          0..1 surface wetness (rises while raining, dries slowly) — darken albedo by up to
 *                          ~45 % and lerp roughness toward ~0.1 in your own materials.
 *   city.rain             0..1 current rain intensity; city.lightning 0..~1.5 current flash level.
 *   city.wind             Vector3 (m/s, y = 0) incl. gusts — foliage, flags, smoke, debris drift.
 *   city.waterImpulse(x, z, strength)   ring ripple on the river/bay (0.3 step .. 1 splash .. 3 huge).
 *   city.sunScreenInfo()  { x, y (0..1 screen uv), visible, intensity, color } for post sun shafts.
 *   city.cloudShadowUniforms + city.applyCloudShadows(material)   opt-in moving cloud shadows.
 *   city.lampBroken(position)   turn off the cosmetic light of the lamp at that lamp spot.
 *   city.foliage.snap(...) / trees break automatically from 'damage' (> 300) and fast heroes (> 30 m/s);
 *                          emits 'world:treeBroken' { position }. Events: 'world:lightning' { position, distance }.
 *   Height fog: all materials with fog:true get exponential height fog + sun inscatter (patched chunks).
 */
export class City {
  constructor(game) {
    this.game = game;
    this.C = C;
    this.spawnPoint = new THREE.Vector3(0, 0, 40);
    this.bounds = { min: new THREE.Vector3(-C.HALF, C.BED, -C.HALF), max: new THREE.Vector3(C.HALF, 800, C.HALF) };
    this.buildings = [];
    this.roads = [];
    this.roadGraph = { nodes: [], edges: [] };
    this.sidewalkGraph = { nodes: [], edges: [] };
    this.sidewalkPoints = [];
    this.lampSpots = [];
    this.parkingSpots = [];
    this.waterLevel = C.WATER_LEVEL;
    this.dayLength = 600;
    this.daySpeed = 1;
    const tod = parseFloat(new URLSearchParams(globalThis.location?.search ?? '').get('tod'));
    this.timeOfDay = Number.isFinite(tod) ? ((tod % 1) + 1) % 1 : 0.37;
    this.nightFactor = 0;
    this.sunDirection = new THREE.Vector3(0, 1, 0);
    this._isNight = null;
    this._focus = new THREE.Vector3();
    this.time = 0;
  }

  async build() {
    const game = this.game;
    const L = buildLayout(game.quality);
    this.layout = L;
    this.buildings = L.buildings;
    this.roads = L.roads;
    this.roadGraph = { nodes: L.nodes.map((n) => n.p), edges: L.edges };
    this.roadGraph.nodeInfo = L.nodes.map((n) => ({ isect: n.isect, wx: n.wx, wz: n.wz }));
    this.sidewalkGraph = L.sidewalkGraph;
    this.sidewalkPoints = L.sidewalkPoints;
    this.lampSpots = L.lampSpots;
    this.parkingSpots = L.parkingSpots;
    this.cells = L.cells;
    this.bridges = L.bridges;
    this.piers = L.piers;

    const sky = new SkySystem(game);
    this.sky = sky;
    sky.addTo(game.scene);
    this.sun = sky.sun;
    this.hemi = sky.hemi;
    this.cloudShadowUniforms = sky.cloudUniforms;
    this.env = {
      cloud: sky.cloudUniforms,
      uWet: { value: 0 }, uTime: { value: 0 }, uRain: { value: 0 },
      uWind: { value: new THREE.Vector2(5, 1) }, uHeroPos: { value: new THREE.Vector3(0, -999, 0) },
      uKeyDir: { value: new THREE.Vector3(0, 1, 0) }, uKeyCol: { value: new THREE.Color() },
      uGrassFar: { value: game.quality === 'high' ? 110 : 75 },
    };
    this.water = new Water(this, sky);
    sky.waterMaterial = this.water.material; // legacy alias
    this.weather_ = new Weather(this, sky);
    this.wind = new THREE.Vector3(5, 0, 1);

    buildScenery(this, L, sky, this.env);
    this.shadows = new ShadowSystem(game, sky);
    this.lamps = new StreetLamps(this);

    this.setTimeOfDay(this.timeOfDay);
    sky.follow(game.camera, 0);
    this.shadows.update(this.spawnPoint);
    try {
      sky.updateEnv(this.timeOfDay, true);
    } catch (e) {
      console.warn('env map disabled', e);
      sky.envEnabled = false;
    }
    this._heroWasUnder = null;
  }

  // ---------------------------------------------------------------- environment API
  get weather() { return this.weather_?.current ?? 'clear'; }
  get wetness() { return this.weather_?.wetness ?? 0; }
  get rain() { return this.weather_?.state.rain ?? 0; }
  get lightning() { return this.weather_?.lightning ?? 0; }
  get autoWeather() { return this.weather_?.auto ?? false; }
  set autoWeather(v) { if (this.weather_) this.weather_.auto = !!v; }
  setWeather(name, immediate = false) { this.weather_?.set(name, immediate); }
  waterImpulse(x, z, strength = 1) { this.water?.impulse(x, z, strength); }
  lampBroken(position) { return this.lamps?.broken(position) ?? false; }
  applyCloudShadows(material) { return applyCloudShadows(material, this.cloudShadowUniforms); }

  /** Sun position on screen for post-process light shafts (see report for the shader formula). */
  sunScreenInfo(out = {}) {
    const cam = this.game.camera;
    const s = this.sunDirection;
    const p = _v.copy(s).multiplyScalar(1000).add(cam.position).project(cam);
    const facing = cam.getWorldDirection(_v2).dot(s);
    out.x = p.x * 0.5 + 0.5;
    out.y = p.y * 0.5 + 0.5;
    const onScreen = Math.max(0, 1 - Math.max(0, Math.max(Math.abs(p.x), Math.abs(p.y)) - 1) * 2);
    const W = this.sky.wx;
    out.intensity = facing > 0 ? THREE.MathUtils.smoothstep(s.y, -0.02, 0.08) * (1 - W.overcast) * (1 - W.cover * 0.5) * onScreen * Math.min(1, facing * 1.5) : 0;
    out.visible = out.intensity > 0.01;
    out.color = this.sky.sunColor;
    return out;
  }

  setTimeOfDay(t) {
    this.timeOfDay = ((t % 1) + 1) % 1;
    this.sky.setTime(this.timeOfDay, this.time);
    this.sunDirection.copy(this.sky.sunDir);
    this.nightFactor = this.sky.nightFactor;
    if (this.backdropMaterial) this.backdropMaterial.emissiveIntensity = this.nightFactor * 1.3;
    const night = this.nightFactor > 0.5;
    if (this._isNight !== null && night !== this._isNight) {
      this.game.events.emit(night ? 'world:nightfall' : 'world:daybreak', { timeOfDay: this.timeOfDay });
    }
    this._isNight = night;
  }

  update(dt) {
    this.time += dt;
    const g = this.game, cam = g.camera;
    this.weather_.update(dt, cam);
    this.setTimeOfDay(this.timeOfDay + (dt * this.daySpeed) / this.dayLength);
    const sky = this.sky;
    if (this.weather_.lightning > 0) this.hemi.intensity += this.weather_.lightning * 2.2;
    const focus = g.hero ? this._focus.copy(g.hero.position) : this._focus.copy(g.cameraRig?.target ?? this.spawnPoint);
    sky.follow(cam, dt);
    this.shadows.update(focus);
    this.wind.set(this.weather_.wind.x, 0, this.weather_.wind.y);

    const E = this.env, wet = this.weather_.wetness;
    E.uTime.value = this.time;
    E.uWet.value = wet;
    E.uRain.value = this.weather_.state.rain;
    E.uWind.value.copy(this.weather_.wind);
    E.uKeyDir.value.copy(sky.lightDir);
    E.uKeyCol.value.copy(sky.sun.color).multiplyScalar(sky.sun.intensity);
    if (g.hero?.position) E.uHeroPos.value.copy(g.hero.position);
    const m = this.materials;
    if (m?.road?.isMeshStandardMaterial) {
      m.road.envMapIntensity = 1 + wet * 1.6;
      m.pave.envMapIntensity = 1 + wet * 1.1;
    }
    this.water.update(dt, cam, this.weather_.state.rain);
    this.foliage?.update(dt);
    this.lamps.update(dt, this.nightFactor, wet, focus, cam);
    this._heroSplash();
    sky.updateEnv(this.timeOfDay);
  }

  /** Automatic splash ring when the hero crosses the water surface. */
  _heroSplash() {
    const h = this.game.hero;
    if (!h?.position) return;
    const p = h.position;
    if (!this.isWater(p.x, p.z)) { this._heroWasUnder = null; return; }
    const under = p.y < this.waterLevel + 0.2;
    if (this._heroWasUnder !== null && under !== this._heroWasUnder) {
      const sp = h.velocity ? Math.abs(h.velocity.y) + h.velocity.length() * 0.2 : 5;
      this.water.impulse(p.x, p.z, THREE.MathUtils.clamp(sp / 8, 0.4, 3));
    }
    this._heroWasUnder = under;
  }

  // ---------------------------------------------------------------- queries

  _onBridge(x, z) {
    for (const b of this.bridges) if (x >= b.x0 && x <= b.x1 && Math.abs(z - b.z) <= b.deckWidth / 2) return true;
    return false;
  }

  _onPier(x, z) {
    for (const p of this.piers) if (x >= p.x0 && x <= p.x1 && z >= p.z0 && z <= p.z1) return true;
    return false;
  }

  _overWater(x, z) {
    if (x > C.RIVER_X0 && x < C.RIVER_X1 && z < C.SHORE_Z) return true;
    return z > C.SHORE_Z && z < C.FAR_SHORE_Z;
  }

  isWater(x, z) {
    return this._overWater(x, z) && !this._onBridge(x, z) && !this._onPier(x, z);
  }

  groundHeightAt(x, z) {
    return this.isWater(x, z) ? C.BED : 0;
  }

  districtAt(x, z) {
    for (const c of this.cells) if (x >= c.x0 && x <= c.x1 && z >= c.z0 && z <= c.z1) return c.district;
    if (this.isWater(x, z)) return 'water';
    if (this._onPier(x, z)) return 'docks';
    return Math.abs(x) <= C.HALF && Math.abs(z) <= C.HALF ? 'street' : 'outskirts';
  }
}
