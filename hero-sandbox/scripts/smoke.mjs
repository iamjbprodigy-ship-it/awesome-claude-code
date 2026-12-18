// Headless smoke test: builds nothing — run `npm run build` first.
// Usage: node scripts/smoke.mjs [heroId] [outPng] [extraJsFile]
//   Serves dist/, opens it in a landscape phone viewport, picks a hero, drives a few seconds of input,
//   optionally runs extra JS (string body of an async fn receiving `game`), screenshots, and prints errors + stats.
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)('playwright'); // resolves global install via NODE_PATH-aware require
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { extname, join } from 'node:path';

const heroId = process.argv[2] ?? 'paragon';
const out = process.argv[3] ?? `smoke-${heroId}.png`;
const extra = process.argv[4] ? readFileSync(process.argv[4], 'utf8') : '';
const root = process.env.DIST ? process.env.DIST.replace(/\/?$/, '/') : new URL('../dist/', import.meta.url).pathname;
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.wasm': 'application/wasm', '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.svg': 'image/svg+xml', '.json': 'application/json' };
const server = createServer(async (req, res) => {
  try {
    let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    if (p.endsWith('/')) p += 'index.html';
    const data = await readFile(join(root, p));
    res.writeHead(200, { 'content-type': types[extname(p)] ?? 'application/octet-stream' });
    res.end(data);
  } catch { res.writeHead(404); res.end(); }
}).listen(0);
const port = server.address().port;

const browser = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
const ctx = await browser.newContext({ viewport: { width: 844, height: 390 }, deviceScaleFactor: 1, hasTouch: true, isMobile: true });
const page = await ctx.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
await page.goto(`http://localhost:${port}/?q=low`);
await page.waitForFunction(() => window.__game && !document.getElementById('boot'), null, { timeout: 60000 });
await page.waitForTimeout(500);
await page.evaluate((id) => window.__game.selectHero(id), heroId);
await page.evaluate(() => document.querySelectorAll('[data-hide-on-start]').forEach((e) => e.remove()));
// drive: run forward, use each ability
const drive = async (fn, ms) => { await page.evaluate(fn); await page.waitForTimeout(ms); };
await drive(() => window.__game.input.setMove(0, 1), 1200);
for (const b of ['a1', 'a2', 'a3', 'a4']) {
  await drive((b) => window.__game.input.setButton(b, true), 100).catch(() => {});
  await page.evaluate((b) => window.__game.input.setButton(b, true), b);
  await page.waitForTimeout(600);
  await page.evaluate((b) => window.__game.input.setButton(b, false), b);
  await page.waitForTimeout(400);
}
if (extra) {
  const r = await page.evaluate(`(async (game) => { ${extra} })(window.__game)`);
  if (r !== undefined) console.log('extra:', JSON.stringify(r));
}
const stats = await page.evaluate(() => {
  const g = window.__game;
  return { fps: Math.round(g.fpsAvg), hero: g.hero && { pos: g.hero.position.toArray().map((v) => +v.toFixed(1)), health: Math.round(g.hero.health), alive: g.hero.alive },
    tracked: g.physics.tracked.size, colliders: g.physics.world.colliders.len(), drawCalls: g.renderer.info.render.calls, tris: g.renderer.info.render.triangles,
    destruction: g.destruction.stats, npcs: g.npcs.list.length };
});
await page.screenshot({ path: out });
console.log(JSON.stringify(stats));
console.log(errors.length ? 'ERRORS:\n' + errors.join('\n') : 'no errors');
await browser.close();
server.close();
process.exit(errors.length ? 1 : 0);
