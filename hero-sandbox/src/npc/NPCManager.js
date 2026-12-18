/**
 * STUB — owned by the NPC/Gameplay agent.
 * Contract:
 *   npcs.init()
 *   npcs.update(dt)                     world-time dt
 *   npcs.damageSphere(info)             same info as Destruction.damageSphere
 *   npcs.findTargets(pos, radius) -> [{ position: Vector3, hit(power, dir, opts), alive, kind }]
 *   npcs.list                           all npcs
 * Collider userData for NPC colliders must be { type:'npc', npc } so damageRay/raycasts can identify them.
 */
export class NPCManager {
  constructor(game) {
    this.game = game;
    this.list = [];
  }
  init() {}
  update(_dt) {}
  damageSphere(_info) {}
  findTargets(_pos, _radius) { return []; }
}
