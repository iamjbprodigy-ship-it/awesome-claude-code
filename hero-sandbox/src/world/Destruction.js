import * as THREE from 'three';
import { G } from '../core/Physics.js';

/**
 * STUB — owned by the Destruction agent.
 * Contract:
 *   destruction.init()                 consume game.world.buildings, create destructible structures + props
 *   destruction.damageSphere(info)     info = { center, radius, power, kind, direction?, fromHero? } (from game.damage)
 *   destruction.update(dt)             debris lifetime / pooling / sleeping / budget
 *   destruction.findGrabbable(pos, radius) -> { entry, mass, mesh } | null   (cars, chunks, lampposts)
 *   destruction.grab(item) / release(item, velocity)                         used by strength heroes to lift & throw
 *   destruction.stats                  { debrisCount, destroyedBuildings }
 */
export class Destruction {
  constructor(game) {
    this.game = game;
    this.stats = { debrisCount: 0, destroyedBuildings: 0 };
  }

  init() {
    const { scene, physics, world } = this.game;
    const mat = new THREE.MeshStandardMaterial({ color: 0x9aa3ad });
    for (const b of world.buildings) {
      const m = new THREE.Mesh(new THREE.BoxGeometry(b.size.x, b.size.y, b.size.z), mat);
      m.position.set(b.position.x, b.size.y / 2, b.position.z);
      scene.add(m);
      physics.addStaticBox(m.position, b.size, { userData: { type: 'building' } });
    }
  }

  damageSphere(_info) {}
  update(_dt) {}
  findGrabbable(_pos, _radius) { return null; }
  grab(_item) {}
  release(_item, _velocity) {}
}
