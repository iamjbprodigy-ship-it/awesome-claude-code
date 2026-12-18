import { G, groups } from '../core/Physics.js';

/**
 * Shared physics helpers for NPC bodies.
 * NPCs are kinematic capsules while under AI control and switch to dynamic ("ragdoll-ish") when
 * knocked. While dynamic they're registered in physics.tracked so explosions / damageRay push them.
 */
export const NPC_FILTER = G.STATIC | G.DEBRIS | G.PROP | G.HERO | G.NPC;

export function createCapsule(game, x, y, z, halfHeight, radius, userData, mass = 75, contactThreshold = 2500) {
  const R = game.R;
  const world = game.physics.world;
  const body = world.createRigidBody(
    R.RigidBodyDesc.kinematicPositionBased().setTranslation(x, y + halfHeight + radius, z).setLinearDamping(0.3).setAngularDamping(1.5),
  );
  const vol = Math.PI * radius * radius * (2 * halfHeight) + (4 / 3) * Math.PI * radius ** 3;
  const cd = R.ColliderDesc.capsule(halfHeight, radius)
    .setDensity(mass / vol)
    .setFriction(0.9)
    .setRestitution(0.05)
    .setCollisionGroups(groups(G.NPC, NPC_FILTER))
    .setActiveEvents(R.ActiveEvents.CONTACT_FORCE_EVENTS)
    .setContactForceEventThreshold(contactThreshold * (mass / 75));
  const collider = world.createCollider(cd, body);
  game.physics.byHandle.set(collider.handle, userData);
  return { body, collider };
}

/** Kinematic -> dynamic with an impulse (N·s). */
export function toRagdoll(game, npc, ix, iy, iz, spin = 1) {
  const R = game.R;
  const b = npc.body;
  if (!npc.ragdoll) {
    b.setBodyType(R.RigidBodyType.Dynamic, true);
    b.setLinvel({ x: npc.vel?.x ?? 0, y: 0, z: npc.vel?.z ?? 0 }, true);
    npc.ragdoll = true;
    const entry = { body: b, collider: npc.collider, mesh: null, onSync: noop, userData: npc.userData, npcEntry: true };
    npc.userData.entry = entry;
    npc.physEntry = entry;
    game.physics.tracked.add(entry);
  }
  b.wakeUp();
  b.applyImpulse({ x: ix, y: iy, z: iz }, true);
  const m = b.mass();
  b.applyTorqueImpulse(
    { x: (Math.random() - 0.5) * m * spin, y: (Math.random() - 0.5) * m * spin * 0.5, z: (Math.random() - 0.5) * m * spin },
    true,
  );
}

/** Dynamic -> kinematic, standing upright at feet position (x,y,z). */
export function toKinematic(game, npc, x, y, z) {
  const R = game.R;
  const b = npc.body;
  if (npc.ragdoll) {
    game.physics.tracked.delete(npc.physEntry);
    delete npc.userData.entry;
    npc.physEntry = null;
    b.setLinvel({ x: 0, y: 0, z: 0 }, false);
    b.setAngvel({ x: 0, y: 0, z: 0 }, false);
    b.setBodyType(R.RigidBodyType.KinematicPositionBased, true);
    npc.ragdoll = false;
  }
  const hh = npc.capsuleCenter;
  b.setRotation({ x: 0, y: 0, z: 0, w: 1 }, true);
  b.setTranslation({ x, y: y + hh, z }, true);
  b.setNextKinematicTranslation({ x, y: y + hh, z });
}

export function setBodyActive(game, npc, on) {
  npc.body.setEnabled(on);
}

function noop() {}
