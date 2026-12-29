import * as THREE from 'three';
import { EventBus } from './EventBus.js';
import { Input } from './Input.js';
import { Physics } from './Physics.js';
import { CameraRig } from './CameraRig.js';
import { Effects } from '../fx/Effects.js';
import { AudioSystem } from '../audio/Audio.js';
import { City } from '../world/City.js';
import { Destruction } from '../world/Destruction.js';
import { NPCManager } from '../npc/NPCManager.js';
import { UI } from '../ui/UI.js';
import { Hero } from '../player/Hero.js';
import { POWER_SETS } from '../powers/index.js';
import { RenderPipeline } from '../render/RenderPipeline.js';
import { Weather } from '../world/Weather.js';
import { Surfaces } from '../world/Surfaces.js';
import { HeroMotion } from '../player/Motion.js';
import { Perf, freezeStatic } from './Perf.js';

/**
 * Root object. Everything receives `game` and reaches siblings through it:
 *   game.R (Rapier), game.renderer, game.scene, game.camera, game.cameraRig
 *   game.physics, game.input, game.events, game.fx, game.audio
 *   game.world (City), game.destruction, game.npcs, game.ui, game.hero
 *   game.weather (wind/rain/wet), game.surfaces, game.heroMotion, game.renderPipeline
 *   game.missions, game.progress (set by npcs.init)
 *   game.time (real seconds), game.timeScale (world time multiplier; hero runs in real time)
 *   game.quality: 'low'|'medium'|'high'  (auto-picked; systems should scale budgets with it)
 *
 * Frame order: input -> hero (real dt) -> npcs, destruction (world dt) -> physics.step(world dt)
 *              -> world.update -> fx -> camera -> ui -> render
 */
export class Game {
  constructor(R, canvas) {
    this.R = R;
    this.canvas = canvas;
    this.events = new EventBus();
    this.time = 0;
    this.timeScale = 1;
    this.paused = false;
    this.hero = null;
    this.powerSets = POWER_SETS;
    this.quality = pickQuality();
  }

  async init() {
    const renderer = new THREE.WebGLRenderer({ canvas: this.canvas, antialias: this.quality !== 'low', powerPreference: 'high-performance' });
    renderer.setPixelRatio(Math.min(devicePixelRatio, this.quality === 'high' ? 2 : this.quality === 'medium' ? 1.5 : 1));
    renderer.setSize(innerWidth, innerHeight, false);
    renderer.shadowMap.enabled = this.quality !== 'low';
    renderer.shadowMap.type = THREE.PCFShadowMap;
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer = renderer;

    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(65, innerWidth / innerHeight, 0.1, 2500);
    this.scene.add(this.camera);

    this.input = new Input(this.canvas);
    this.physics = new Physics(this.R, this);
    this.fx = new Effects(this);
    this.audio = new AudioSystem(this);
    this.cameraRig = new CameraRig(this);

    const step = async (p, label) => {
      this.events.emit('load:progress', { p, label });
      await new Promise((r) => setTimeout(r)); // let the loading bar repaint
    };
    await step(0.05, 'Laying out the city');
    this.world = new City(this);
    await this.world.build();
    await step(0.45, 'Making buildings breakable');
    this.destruction = new Destruction(this);
    this.destruction.init();
    await step(0.7, 'Bringing in the weather');
    this.weather = new Weather(this);
    this.weather.init();
    this.surfaces = new Surfaces(this);
    this.surfaces.init();
    this.heroMotion = new HeroMotion(this);
    await step(0.78, 'Filling the streets');
    this.npcs = new NPCManager(this);
    this.npcs.init();
    await step(0.92, 'Setting up the camera');
    this.ui = new UI(this);
    this.ui.init();
    this.renderPipeline = new RenderPipeline(this);
    this.renderPipeline.init();

    addEventListener('resize', () => this.resize());
    this.resize();

    this.perf = new Perf(this);
    freezeStatic(this.scene);
    this.perf.lod.scan(this.scene);
    await step(1, 'Ready');
  }

  resize() {
    this.camera.aspect = innerWidth / innerHeight;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(innerWidth, innerHeight, false);
    this.renderPipeline?.resize(innerWidth, innerHeight);
  }

  /** Spawn (or swap to) the hero with the given power set id. */
  selectHero(id) {
    const Cls = POWER_SETS.find((p) => p.id === id) ?? POWER_SETS[0];
    let pos = null;
    if (this.hero) {
      pos = this.hero.position.clone();
      this.hero.dispose();
    }
    this.timeScale = 1;
    this.hero = new Hero(this, Cls);
    if (pos) {
      this.hero.position.copy(pos);
      this.hero.body.setNextKinematicTranslation({ x: pos.x, y: pos.y + 2, z: pos.z });
      this.hero.body.setTranslation({ x: pos.x, y: pos.y + 2, z: pos.z }, true);
    }
    this.cameraRig.yaw = 0;
    this.events.emit('hero:spawned', { hero: this.hero, id: Cls.id });
    this.audio.unlock();
    return this.hero;
  }

  // ---------------------------------------------------------------------------
  // Damage API — the ONE way powers hurt the world.
  // ---------------------------------------------------------------------------

  /**
   * Area damage.
   * @param {THREE.Vector3} center
   * @param {number} radius   meters
   * @param {number} power    damage at center (100 = a strong human punch... 5000 = tank shell, 50000 = city-block smash)
   * @param {object} opts     { kind: 'blunt'|'impact'|'fire'|'ice'|'energy'|'explosive'|'electric', fromHero?: bool,
   *                            direction?: Vector3, impulse?: number (physics push, N·s), noFx?: bool }
   */
  damage(center, radius, power, opts = {}) {
    const info = { center, radius, power, ...opts };
    this.destruction.damageSphere(info);
    this.npcs.damageSphere(info);
    if (!opts.fromHero && this.hero) {
      const d = this.hero.position.distanceTo(center);
      if (d < radius) this.hero.takeDamage(power * (1 - d / radius), { ...opts, direction: this.hero.position.clone().sub(center).normalize() });
    }
    const impulse = opts.impulse ?? power * 2;
    if (impulse > 0) this.physics.explode(center, radius * 1.5, impulse, opts.kind === 'impact' ? 0.6 : 0.3);
    this.events.emit('damage', info);
  }

  /**
   * Line damage (beams, punches, projectiles). Raycasts, applies damage at the hit.
   * @returns hit or null
   */
  damageRay(origin, dir, maxDist, power, opts = {}) {
    const hit = this.physics.raycast(origin, dir, maxDist, undefined, this.hero?.body);
    if (!hit) return null;
    const ud = hit.userData;
    if (ud?.entry?.body && opts.impulse !== 0) {
      const k = opts.impulse ?? power * 2;
      ud.entry.body.wakeUp();
      ud.entry.body.applyImpulseAtPoint({ x: dir.x * k, y: dir.y * k, z: dir.z * k }, hit.point, true);
    }
    this.damage(hit.point, opts.radius ?? 1.5, power, { ...opts, impulse: 0, direction: dir });
    return hit;
  }

  /**
   * Shared hit-stop: freeze the world briefly (hero keeps real time). Overlapping requests extend, never fight.
   * Powers should use this instead of writing timeScale directly (except speedster slow-mo, which owns timeScale while held).
   */
  hitStop(seconds = 0.07, scale = 0.05) {
    this._hitStopUntil = Math.max(this._hitStopUntil ?? 0, this.time + seconds);
    this._hitStopScale = Math.min(this._hitStopActive ? this._hitStopScale : 1, scale);
    if (!this._hitStopActive) this._hitStopPrev = this.timeScale;
    this._hitStopActive = true;
    this.timeScale = this._hitStopScale;
  }

  _updateHitStop() {
    if (this._hitStopActive && this.time >= this._hitStopUntil) {
      this._hitStopActive = false;
      this.timeScale = this._hitStopPrev ?? 1;
    }
  }

  // ---------------------------------------------------------------------------

  start() {
    this.clock = new THREE.Clock();
    this.fpsAvg = 60;
    this.renderer.setAnimationLoop(() => this.frame());
  }

  frame() {
    const dt = Math.min(this.clock.getDelta(), 1 / 20);
    this.fpsAvg += (1 / Math.max(dt, 1e-4) - this.fpsAvg) * 0.05;
    this.input.update();
    if (this.input.pressed('pause')) this.ui.togglePause?.();
    if (!this.paused) {
      this.time += dt;
      this._updateHitStop();
      const wdt = dt * this.timeScale;
      this.hero?.update(dt);
      if (this.hero) this.heroMotion.update(this.hero, dt);
      this.npcs.update(wdt);
      this.destruction.update(wdt);
      this.physics.step(wdt);
      this.world.update(dt);
      this.weather.update(dt);
      this.surfaces.update(dt);
      this.fx.update(wdt);
    }
    this.cameraRig.update(dt);
    this.audio.update(dt);
    this.ui.update(dt);
    this.input.endFrame();
    this.renderPipeline.render(dt);
    this.perf?.update(dt);
  }
}

function pickQuality() {
  const q = new URLSearchParams(location.search).get('q');
  if (q) return q;
  const mobile = matchMedia('(pointer: coarse)').matches;
  const cores = navigator.hardwareConcurrency ?? 4;
  if (!mobile) return 'high';
  return cores >= 8 ? 'medium' : 'low';
}
