# Hero Sandbox — Architecture & Team Contract

Open-world, physics-driven superhero sandbox for **landscape mobile browsers** (installable PWA).
Stack: **Three.js** (rendering) + **Rapier 3D** (WASM physics) + **Vite**. Real CC0 assets live in `public/assets/` (see each CREDITS.md), with procedural fallbacks:
audio is synthesised in WebAudio.

## Heroes (original characters, archetype power sets)
| id | Name | Archetype |
|---|---|---|
| paragon | Paragon | Solar alien: flight, super strength, heat-eye beams, frost breath, invulnerability |
| volt | Volt | Speedster: super speed, slow-time perception, rapid strikes, tornado, wall/water running |
| titan | Titan | Rage brute: enormous strength, leap kilometres, thunder clap, ground smash, throw cars, rage meter |
| vanguard | Vanguard | Powered armor: thrusters flight, repulsors, micro-missiles, chest beam, shield |

## Ownership (one owner per file — do not edit files you don't own)
| Area | Files |
|---|---|
| Core (lead) | `src/main.js`, `src/core/*`, `src/player/*`, `src/powers/PowerSet.js`, `src/powers/index.js`, `src/fx/Effects.js`, `scripts/smoke.mjs` |
| World | `src/world/City.js`, `src/world/city/*` |
| Destruction | `src/world/Destruction.js`, `src/world/destruction/*` |
| Paragon | `src/powers/Paragon.js`, `src/powers/paragon/*` |
| Volt | `src/powers/Volt.js`, `src/powers/volt/*` |
| Titan | `src/powers/Titan.js`, `src/powers/titan/*` |
| Vanguard | `src/powers/Vanguard.js`, `src/powers/vanguard/*` |
| UI + Audio | `src/ui/*`, `src/audio/*`, `index.html`, `public/*` |
| NPC/Gameplay | `src/npc/*`, `src/gameplay/*` |

Need a core change? Don't edit core — put the request in your final report; the lead integrates.

## Key contracts
- `game.damage(center, radius, power, opts)` / `game.damageRay(origin, dir, maxDist, power, opts)` —
  the only way to hurt things. Fans out to Destruction, NPCs, hero, physics impulses, `damage` event.
  Power scale: 100 strong human punch · 1 000 car crash · 5 000 tank shell · 50 000 city-block smash.
- Physics units are SI: metres, kg, seconds, gravity −9.81. Collision groups in `core/Physics.js` (`G`).
- `game.timeScale` slows the world; the hero updates in real time (speedster slow-mo).
- `game.quality` ('low'|'medium'|'high') — scale particle/debris/NPC budgets by it.
- Collider `userData` (via `physics.byHandle`): `{type:'ground'|'building'|'debris'|'prop'|'npc'|'hero', ...}`.

## Events (`game.events`)
`hero:spawned {hero,id}` · `hero:jump` · `hero:land {speed}` · `hero:fly {flying}` · `hero:damaged {amount,source}` ·
`hero:died` · `damage {center,radius,power,kind,...}` · `physics:collision {h1,h2}` · `physics:contactForce {h1,h2,force}` ·
`building:damaged {building}` · `building:collapsed {building}` · `npc:killed {npc}` · `mission:*`

## Controls
Touch: left virtual stick = move; drag right half = look; buttons: Jump/Up, Descend, Fly toggle, Sprint/Boost, A1–A4.
Desktop: WASD, mouse look (click to lock), Space jump/up, C/Ctrl descend, F fly, Shift sprint, LMB=A1, RMB=A2, Q=A3, R=A4.

## Dev
`npm install && npm run dev` · `npm run build` · `node scripts/smoke.mjs <heroId> <out.png> [extra.js]` (headless phone-landscape test).
