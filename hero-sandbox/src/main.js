import { Loader } from './ui/Loader.js';

/**
 * Boot in stages with a real progress bar (see ui/Loader.js + #boot in index.html):
 *   0.00-0.30  download engine code (Rapier wasm + game modules, in parallel)
 *   0.30-0.38  init physics (Rapier wasm)
 *   0.38-0.90  game.init()  — Game may emit events 'load:progress' { p: 0..1, label } to drive this range
 *              (to let the bar repaint between steps, await a macrotask after emitting, e.g. `await new Promise(r => setTimeout(r))`)
 *   0.90-1.00  compile shaders + first frames, then fade into the hero select screen
 * The splash markup lives in index.html, so it shows before any JS has downloaded.
 */
const loader = new Loader();

async function boot() {
  loader.stage(0, 0.3, 'Loading engine', 3);
  const [{ default: RAPIER }, { Game }, { Perf }] = await Promise.all([
    import('@dimforge/rapier3d-compat'),
    import('./core/Game.js'),
    import('./core/Perf.js'),
  ]);

  loader.stage(0.3, 0.38, 'Waking the physics engine', 1);
  await RAPIER.init();

  const canvas = document.getElementById('game');
  const game = new Game(RAPIER, canvas);
  window.__game = game; // debug + smoke tests

  const A = 0.38;
  const B = 0.9;
  game.events.on('load:progress', ({ p = 0, label } = {}) => loader.set(A + (B - A) * Math.max(0, Math.min(1, p)), label));
  loader.stage(A, B, 'Building the city', 4);
  await loader.paint();
  await game.init();

  // Fallback wiring until Game.js creates game.perf itself (see the header of core/Perf.js).
  if (!game.perf) {
    game.perf = new Perf(game);
    const frame = game.frame.bind(game);
    game.frame = () => {
      frame();
      game.perf.update();
    };
  }

  loader.stage(B, 0.99, 'Warming up shaders', 1.5);
  await loader.paint();
  try {
    // parallel shader compile where supported (KHR_parallel_shader_compile): avoids a first-frame hitch
    const c = game.renderer.compileAsync?.(game.scene, game.camera);
    if (c) await Promise.race([c, wait(4000)]);
  } catch {
    /* fine: shaders compile on first render instead */
  }
  game.start();
  await frames(3);
  game.perf?.rewarm?.();
  await loader.finish();
  game.ui?.revealTitle?.();
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const frames = (n) =>
  new Promise((r) => {
    const f = () => (--n <= 0 ? r() : requestAnimationFrame(f));
    requestAnimationFrame(f);
  });

boot().catch((err) => {
  console.error(err);
  loader.fail(err);
});
