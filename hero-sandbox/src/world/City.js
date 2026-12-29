import * as THREE from 'three';
import { buildLayout, C } from './city/layout.js';
import { SkySystem } from './city/sky.js';
import { makeWaterMaterial } from './city/water.js';
import { buildScenery } from './city/scenery.js';
import { loadCityModels } from './destruction/models.js';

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
 *   city.models           loaded CC0 props / foliage (destruction/models.js); entries may be null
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
    sky.waterMaterial = makeWaterMaterial(sky);
    this.sun = sky.sun;
    this.hemi = sky.hemi;

    this.models = await loadCityModels(); // real CC0 props / foliage; null entries keep procedural
    buildScenery(this, L, sky);

    this.setTimeOfDay(this.timeOfDay);
    sky.follow(game.camera, this.spawnPoint);
    try {
      sky.updateEnv(this.timeOfDay, true);
    } catch (e) {
      console.warn('env map disabled', e);
      sky.envEnabled = false;
    }
  }

  setTimeOfDay(t) {
    this.timeOfDay = ((t % 1) + 1) % 1;
    this.sky.setTime(this.timeOfDay);
    this.sunDirection.copy(this.sky.sunDir);
    this.nightFactor = this.sky.nightFactor;
    if (this.backdropMaterial) this.backdropMaterial.emissiveIntensity = this.nightFactor * 1.3;
    this.sky.waterMaterial.userData.update(this.time);
    const night = this.nightFactor > 0.5;
    if (this._isNight !== null && night !== this._isNight) {
      this.game.events.emit(night ? 'world:nightfall' : 'world:daybreak', { timeOfDay: this.timeOfDay });
    }
    this._isNight = night;
  }

  update(dt) {
    this.time += dt;
    this.setTimeOfDay(this.timeOfDay + (dt * this.daySpeed) / this.dayLength);
    const g = this.game;
    const focus = g.hero ? this._focus.copy(g.hero.position) : this._focus.copy(g.cameraRig?.target ?? this.spawnPoint);
    this.sky.follow(g.camera, focus);
    this.sky.updateEnv(this.timeOfDay);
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
