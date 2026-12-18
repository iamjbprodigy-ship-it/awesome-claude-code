import * as THREE from 'three';

/**
 * STUB — owned by the Sky & Lighting agent (Team 2).
 * Contract:
 *   game.weather = new Weather(game); weather.init()   (after world + destruction are built)
 *   weather.update(dt)                                 real-time dt, called after world.update
 *   weather.wind   THREE.Vector3 (m/s, horizontal)     read by trees, capes, smoke
 *   weather.rain   0..1  current rain intensity
 *   weather.wet    0..1  how wet surfaces are (lags rain; dries slowly)
 *   weather.setRain(target 0..1)                       debug / UI
 */
export class Weather {
  constructor(game) {
    this.game = game;
    this.wind = new THREE.Vector3(2, 0, 1);
    this.rain = 0;
    this.wet = 0;
  }
  init() {}
  update(_dt) {}
  setRain(_t) {}
}
