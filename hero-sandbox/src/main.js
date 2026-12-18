import RAPIER from '@dimforge/rapier3d-compat';
import { Game } from './core/Game.js';

async function boot() {
  await RAPIER.init();
  const canvas = document.getElementById('game');
  const game = new Game(RAPIER, canvas);
  window.__game = game; // debug + smoke tests
  await game.init();
  document.getElementById('boot')?.remove();
  game.start();
}

boot().catch((err) => {
  console.error(err);
  const el = document.getElementById('boot');
  if (el) el.textContent = 'Failed to start: ' + err.message;
});
