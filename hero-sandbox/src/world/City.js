import * as THREE from 'three';
import { G } from '../core/Physics.js';

/**
 * STUB — owned by the World agent.
 * Contract:
 *   await city.build()      create ground, roads, buildings, sky, lights
 *   city.spawnPoint         Vector3 (feet position for hero spawn)
 *   city.bounds             { min: Vector3, max: Vector3 } playable area
 *   city.update(dt)         day/night, streaming/LOD, ambient
 *   city.buildings          array of building descriptors handed to Destruction (see Destruction.js)
 *   city.sun                DirectionalLight (shadow camera follows hero)
 */
export class City {
  constructor(game) {
    this.game = game;
    this.spawnPoint = new THREE.Vector3(0, 1, 0);
    this.bounds = { min: new THREE.Vector3(-500, 0, -500), max: new THREE.Vector3(500, 600, 500) };
    this.buildings = [];
  }

  async build() {
    const { scene, physics } = this.game;
    scene.background = new THREE.Color(0x87b5e0);
    scene.fog = new THREE.Fog(0x87b5e0, 150, 900);
    scene.add(new THREE.HemisphereLight(0xcfe6ff, 0x55504a, 1.2));
    const sun = new THREE.DirectionalLight(0xffffff, 2.2);
    sun.position.set(80, 150, 60);
    scene.add(sun);
    this.sun = sun;
    const ground = new THREE.Mesh(new THREE.PlaneGeometry(1000, 1000), new THREE.MeshStandardMaterial({ color: 0x555a60 }));
    ground.rotation.x = -Math.PI / 2;
    ground.receiveShadow = true;
    scene.add(ground);
    physics.addStaticBox(new THREE.Vector3(0, -0.5, 0), new THREE.Vector3(1000, 1, 1000), { userData: { type: 'ground' } });
    for (let i = 0; i < 12; i++) {
      const x = (i % 4) * 40 - 60, z = Math.floor(i / 4) * 40 - 80, h = 15 + (i * 7) % 40;
      this.buildings.push({ position: new THREE.Vector3(x, 0, z), size: new THREE.Vector3(16, h, 16) });
    }
  }

  update(_dt) {}
}
