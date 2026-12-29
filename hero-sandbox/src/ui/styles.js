/** All UI CSS (injected once). Comic-book look: halftone dots, ink outlines, skewed panels. System fonts only. */
const U = (n) => `calc(var(--u) * ${n}px)`;

export const CSS = /* css */ `
#ui { --u: 1; --ink: #0b0d14; --pop: #ffd21f; --hot: #ff3b3b; --cool: #3bc8ff; --panel: rgba(12,16,28,.82);
  --sl: env(safe-area-inset-left, 0px); --sr: env(safe-area-inset-right, 0px); --st: env(safe-area-inset-top, 0px); --sb: env(safe-area-inset-bottom, 0px);
  font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; -webkit-tap-highlight-color: transparent; }
#ui, #ui * { box-sizing: border-box; }
#ui .hs-layer { position: absolute; inset: 0; pointer-events: none; }
#ui .hs-hidden { display: none !important; }
#ui button { cursor: pointer; touch-action: manipulation; pointer-events: auto; }
:where(#ui button) { font: inherit; color: inherit; }
.hs-display { font-family: Impact, "Futura-CondensedExtraBold", "AvenirNextCondensed-Heavy", "Haettenschweiler", "Arial Narrow Bold", "sans-serif-condensed", "Arial Black", sans-serif; font-weight: 900; letter-spacing: .03em; text-transform: uppercase; }
.hs-svg { display: block; width: 1em; height: 1em; flex: none; overflow: visible; }
.hs-ink { text-shadow: 2px 2px 0 var(--ink), -1px -1px 0 var(--ink), 1px -1px 0 var(--ink), -1px 1px 0 var(--ink), 3px 4px 0 rgba(0,0,0,.35); }

/* ---------------------------------------------------------------- title / select */
.hs-select { pointer-events: auto !important; display: flex; flex-direction: column; gap: ${U(8)};
  padding: calc(var(--st) + ${U(8)}) calc(var(--sr) + ${U(14)}) calc(var(--sb) + ${U(8)}) calc(var(--sl) + ${U(14)});
  background:
    radial-gradient(circle at 1px 1px, rgba(255,255,255,.09) 1.2px, transparent 1.6px) 0 0 / ${U(7)} ${U(7)},
    linear-gradient(180deg, rgba(8,10,22,.55) 0%, rgba(8,10,22,.15) 35%, rgba(8,10,22,.85) 100%);
  animation: hs-fade .4s ease-out; }
.hs-head { display: flex; align-items: center; gap: ${U(14)}; }
.hs-logo { position: relative; font-size: ${U(34)}; line-height: .9; color: var(--pop); transform: skew(-8deg) rotate(-2deg);
  padding: ${U(4)} ${U(16)} ${U(6)}; background: var(--hot); border: ${U(3)} solid var(--ink); box-shadow: ${U(5)} ${U(5)} 0 var(--ink); white-space: nowrap; }
.hs-logo b { color: #fff; }
.hs-sub { font-size: ${U(13)}; letter-spacing: .35em; color: #dfe6ff; opacity: .9; }
.hs-head .hs-spacer { flex: 1; }
.hs-iconbtn { pointer-events: auto; width: ${U(40)}; height: ${U(40)}; border-radius: 50%; border: ${U(2)} solid var(--ink);
  background: #fff; color: var(--ink); font-weight: 900; font-size: ${U(22)}; box-shadow: ${U(3)} ${U(3)} 0 var(--ink); display: grid; place-items: center; padding: 0;
  transition: transform .08s, box-shadow .08s; }
.hs-iconbtn:active { transform: translate(${U(2)}, ${U(2)}); box-shadow: ${U(1)} ${U(1)} 0 var(--ink); }
.hs-cards { flex: 1; display: flex; gap: ${U(10)}; min-height: 0; }
.hs-card { --c: #888; position: relative; flex: 1; min-width: 0; display: flex; flex-direction: column; text-align: left;
  border: ${U(3)} solid var(--ink); border-radius: ${U(4)}; padding: 0; overflow: hidden; background: #f4f1e8; color: var(--ink);
  box-shadow: ${U(4)} ${U(4)} 0 var(--ink); transform: skew(-4deg); transition: transform .15s, box-shadow .15s; }
.hs-card > * { transform: skew(4deg); }
.hs-card.sel { transform: skew(-4deg) translateY(${U(-6)}) scale(1.03); box-shadow: ${U(6)} ${U(8)} 0 var(--ink), 0 0 0 ${U(3)} var(--pop); z-index: 2; }
.hs-card:active { transform: skew(-4deg) scale(.97); }
.hs-card-top { position: relative; height: ${U(64)}; flex: none; transform: none;
  background: radial-gradient(circle at 1px 1px, rgba(0,0,0,.25) 1px, transparent 1.5px) 0 0 / ${U(5)} ${U(5)}, linear-gradient(135deg, var(--c), color-mix(in srgb, var(--c) 55%, #000)); }
.hs-emblem { position: absolute; left: ${U(10)}; bottom: ${U(-18)}; width: ${U(46)}; height: ${U(46)}; border-radius: 50%;
  background: var(--pop); border: ${U(3)} solid var(--ink); display: grid; place-items: center; font-size: ${U(26)}; color: var(--ink); transform: skew(4deg); }
.hs-burst { position: absolute; right: ${U(-10)}; top: ${U(-14)}; font-size: ${U(70)}; opacity: .22; color: #fff; transform: skew(4deg) rotate(12deg); }
.hs-card-body { padding: ${U(22)} ${U(10)} ${U(8)} ${U(12)}; display: flex; flex-direction: column; gap: ${U(3)}; min-height: 0; flex: 1; }
.hs-card-name { font-size: ${U(22)}; line-height: 1; color: var(--c); -webkit-text-stroke: ${U(1)} var(--ink); }
.hs-card-tag { font-size: ${U(11)}; line-height: 1.2; font-weight: 700; opacity: .8; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; min-height: 2.4em; }
.hs-stats { display: grid; grid-template-columns: auto 1fr; gap: ${U(2)} ${U(6)}; align-items: center; margin-top: auto; font-size: ${U(9.5)}; font-weight: 800; letter-spacing: .06em; }
.hs-bar { display: flex; gap: ${U(2)}; height: ${U(7)}; }
.hs-bar i { flex: 1; background: rgba(0,0,0,.12); border-radius: 1px; transform: skew(-14deg); }
.hs-bar i.on { background: var(--c); box-shadow: inset 0 0 0 ${U(1)} rgba(0,0,0,.35); }
.hs-foot { display: flex; gap: ${U(12)}; align-items: stretch; flex: none; height: ${U(78)}; }
.hs-detail { flex: 1; min-width: 0; background: var(--panel); border: ${U(2)} solid rgba(255,255,255,.15); border-left: ${U(6)} solid var(--c, var(--pop));
  border-radius: ${U(6)}; padding: ${U(7)} ${U(12)}; display: flex; flex-direction: column; gap: ${U(5)}; backdrop-filter: blur(6px); }
.hs-detail p { margin: 0; font-size: ${U(11.5)}; line-height: 1.3; color: #d8deef; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.hs-chips { display: flex; gap: ${U(6)}; flex-wrap: nowrap; overflow: hidden; }
.hs-chip { flex: none; font-size: ${U(10.5)}; font-weight: 800; padding: ${U(3)} ${U(8)}; border-radius: ${U(20)}; background: rgba(255,255,255,.1); border: 1px solid rgba(255,255,255,.18); white-space: nowrap; }
.hs-chip.ult { background: var(--pop); color: var(--ink); border-color: var(--ink); }
.hs-play { flex: none; width: ${U(150)}; font-size: ${U(32)}; color: var(--ink); background: var(--pop); border: ${U(3)} solid var(--ink);
  border-radius: ${U(6)}; box-shadow: ${U(5)} ${U(5)} 0 var(--ink); transform: skew(-8deg); transition: transform .1s; }
.hs-play:active { transform: skew(-8deg) translate(${U(3)}, ${U(3)}); box-shadow: ${U(2)} ${U(2)} 0 var(--ink); }
.hs-play:disabled { filter: grayscale(1) brightness(.7); }
.hs-play span { display: inline-block; animation: hs-pulse 1.2s ease-in-out infinite; }
.hs-select.hs-enter .hs-head { animation: hs-drop .5s cubic-bezier(.2,1.3,.4,1) both; }
.hs-select.hs-enter .hs-card { animation: hs-deal .55s cubic-bezier(.2,1.25,.4,1) both; }
.hs-select.hs-enter .hs-card:nth-child(2) { animation-delay: .07s; }
.hs-select.hs-enter .hs-card:nth-child(3) { animation-delay: .14s; }
.hs-select.hs-enter .hs-card:nth-child(4) { animation-delay: .21s; }
.hs-select.hs-enter .hs-foot { animation: hs-rise .5s .25s ease-out both; }
@keyframes hs-drop { from { opacity: 0; transform: translateY(${U(-30)}); } }
@keyframes hs-deal { from { opacity: 0; transform: skew(-4deg) translateY(${U(70)}) rotate(4deg) scale(.9); } }
@keyframes hs-rise { from { opacity: 0; transform: translateY(${U(30)}); } }

/* ---------------------------------------------------------------- HUD */
.hs-hud { animation: hs-fade .3s; }
.hs-tl { position: absolute; left: calc(var(--sl) + ${U(10)}); top: calc(var(--st) + ${U(8)}); display: flex; gap: ${U(10)}; align-items: flex-start; }
.hs-pausebtn { pointer-events: auto; width: ${U(44)}; height: ${U(44)}; border-radius: ${U(12)}; border: ${U(2)} solid rgba(255,255,255,.4);
  background: rgba(10,14,26,.62); display: grid; place-items: center; padding: 0; color: #fff; font-size: ${U(20)}; transition: transform .08s, background .08s; }
.hs-pausebtn:active { transform: scale(.9); background: rgba(255,255,255,.3); }
.hs-meters { display: flex; flex-direction: column; gap: ${U(4)}; width: ${U(190)}; }
.hs-hero-name { font-size: ${U(15)}; line-height: 1; color: var(--hc, #fff); }
.hs-meter { position: relative; height: ${U(11)}; background: rgba(0,0,0,.55); border: ${U(1.5)} solid rgba(255,255,255,.55); transform: skew(-18deg); overflow: hidden; }
.hs-meter.e { height: ${U(8)}; width: 85%; }
.hs-meter.x { height: ${U(8)}; width: 70%; }
.hs-meter > i { position: absolute; inset: 0; transform-origin: left; background: linear-gradient(180deg, #7dff8a, #1fbf4a); transition: transform .08s linear; }
.hs-meter > b { position: absolute; inset: 0; transform-origin: left; background: #fff; opacity: .55; transition: transform .6s ease-in .25s; }
.hs-meter.e > i { background: linear-gradient(180deg, #8fe8ff, #2f8cff); }
.hs-meter.low > i { background: linear-gradient(180deg, #ff8a7a, #e01f1f); animation: hs-blink .6s infinite; }
.hs-xp { display: flex; align-items: center; gap: ${U(6)}; margin-top: ${U(2)}; }
.hs-lv { display: flex; align-items: center; gap: ${U(2)}; flex: none; padding: ${U(1)} ${U(6)} ${U(1)} ${U(4)}; border-radius: ${U(3)}; background: var(--pop); color: var(--ink);
  border: ${U(1.5)} solid var(--ink); font: 900 ${U(11)}/1 Impact, "Arial Black", sans-serif; letter-spacing: .04em; transform: skew(-10deg); }
.hs-lv .hs-svg { font-size: ${U(11)}; }
.hs-xpbar { position: relative; flex: 1; height: ${U(5)}; background: rgba(0,0,0,.55); border: 1px solid rgba(255,255,255,.4); transform: skew(-18deg); overflow: hidden; }
.hs-xpbar i { position: absolute; inset: 0; transform-origin: left; transform: scaleX(0); background: linear-gradient(90deg, #ffb800, var(--pop)); transition: transform .4s ease-out; }
.hs-xpt { flex: none; font-size: ${U(8.5)}; font-weight: 800; letter-spacing: .04em; color: #ffe9a8; text-shadow: 0 1px 2px #000; font-variant-numeric: tabular-nums; }
.hs-xp.lvup .hs-lv { animation: hs-lvup .5s cubic-bezier(.2,1.6,.4,1), hs-ult-glow 1.6s ease-out; }
.hs-xp.lvup .hs-xpbar i { background: #fff; }
@keyframes hs-lvup { 50% { transform: skew(-10deg) scale(1.45); } }
@keyframes hs-ult-glow { from { box-shadow: 0 0 ${U(18)} var(--pop); } }
.hs-meter-label { position: absolute; right: ${U(4)}; top: 50%; transform: translateY(-50%) skew(18deg); font-size: ${U(7.5)}; font-weight: 900; letter-spacing: .1em; text-shadow: 0 0 2px #000; }
.hs-tr { position: absolute; right: calc(var(--sr) + ${U(12)}); top: calc(var(--st) + ${U(8)}); text-align: right; display: flex; flex-direction: column; align-items: flex-end; gap: ${U(2)}; }
.hs-speed { font-size: ${U(26)}; line-height: 1; color: #fff; }
.hs-speed small { font-size: ${U(11)}; opacity: .8; margin-left: ${U(3)}; }
.hs-speed.mach { color: var(--pop); }
.hs-stat { display: flex; align-items: center; gap: ${U(4)}; font-size: ${U(11.5)}; font-weight: 800; letter-spacing: .05em; color: #ffe9a8; text-shadow: 0 1px 2px #000;
  font-variant-numeric: tabular-nums; }
.hs-stat .hs-svg { font-size: ${U(14)}; filter: drop-shadow(0 1px 1px #000); }
.hs-stat b + .hs-svg { margin-left: ${U(6)}; }
.hs-fps { font: 600 ${U(9.5)}/1.2 ui-monospace, Menlo, monospace; color: #9f9; background: rgba(0,0,0,.5); padding: ${U(2)} ${U(5)}; border-radius: ${U(3)}; white-space: nowrap; }
.hs-fps[data-lvl=warn] { color: #ffd166; }
.hs-fps[data-lvl=bad] { color: #ff6b6b; }
.hs-cross { position: absolute; left: 50%; top: 50%; width: ${U(22)}; height: ${U(22)}; transform: translate(-50%,-50%); opacity: .85; }
.hs-cross::before, .hs-cross::after { content: ""; position: absolute; background: #fff; box-shadow: 0 0 2px #000; }
.hs-cross::before { left: 50%; top: 0; bottom: 0; width: 2px; margin-left: -1px; clip-path: polygon(0 0,100% 0,100% 35%,0 35%,0 65%,100% 65%,100% 100%,0 100%); }
.hs-cross::after { top: 50%; left: 0; right: 0; height: 2px; margin-top: -1px; clip-path: polygon(0 0,35% 0,35% 100%,0 100%,0 0,65% 0,100% 0,100% 100%,65% 100%); }
.hs-vignette { position: absolute; inset: 0; opacity: 0; background: radial-gradient(ellipse at center, transparent 45%, rgba(255,0,0,.55) 100%); }
.hs-lowhp { position: absolute; inset: 0; opacity: 0; background: radial-gradient(ellipse at center, transparent 55%, rgba(120,0,0,.6) 100%); animation: hs-blink 1s infinite; }
.hs-objective { --oc: var(--pop); position: absolute; left: 50%; top: calc(var(--st) + ${U(8)}); transform: translateX(-50%); min-width: ${U(200)}; max-width: ${U(330)};
  background: var(--panel); border: ${U(2)} solid var(--oc); border-radius: ${U(4)}; padding: ${U(4)} ${U(10)} ${U(5)}; text-align: center; box-shadow: ${U(3)} ${U(3)} 0 var(--ink); }
.hs-obj-head { display: flex; align-items: center; justify-content: center; gap: ${U(8)}; min-height: ${U(16)}; }
.hs-objective h4 { margin: 0; font-size: ${U(11)}; color: var(--oc); letter-spacing: .12em; line-height: 1.1; text-shadow: 0 1px 0 var(--ink); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.hs-obj-nav, .hs-obj-time { display: flex; align-items: center; gap: ${U(3)}; flex: none; font-size: ${U(10.5)}; font-weight: 800; color: #fff; font-variant-numeric: tabular-nums; }
.hs-obj-arrow { display: block; font-size: ${U(13)}; color: var(--oc); transition: transform .12s linear; filter: drop-shadow(0 1px 1px #000); }
.hs-obj-time .hs-svg { font-size: ${U(12)}; opacity: .85; }
.hs-obj-time.urgent { color: #ff6b6b; animation: hs-blink .7s infinite; }
.hs-obj-text { font-size: ${U(12.5)}; font-weight: 700; line-height: 1.25; }
.hs-objective .prog { height: ${U(4)}; background: rgba(255,255,255,.15); margin-top: ${U(4)}; overflow: hidden; }
.hs-objective .prog i { display: block; height: 100%; background: var(--oc); transform-origin: left; transition: transform .2s linear; }
.hs-objective.win { animation: hs-obj-pop .45s cubic-bezier(.2,1.6,.4,1); border-color: #33ff88; box-shadow: 0 0 ${U(16)} rgba(51,255,136,.7), ${U(3)} ${U(3)} 0 var(--ink); }
.hs-objective.fail { animation: hs-obj-shake .4s; border-color: var(--hot); }
@keyframes hs-obj-pop { 40% { transform: translateX(-50%) scale(1.1); } }
@keyframes hs-obj-shake { 25% { transform: translateX(calc(-50% - 6px)); } 75% { transform: translateX(calc(-50% + 6px)); } }
.hs-toasts { position: absolute; left: 50%; top: calc(var(--st) + ${U(80)}); transform: translateX(-50%); display: flex; flex-direction: column; align-items: center; gap: ${U(5)}; width: ${U(380)}; }
.hs-toast { background: rgba(10,14,26,.85); border-left: ${U(4)} solid var(--tc, var(--cool)); padding: ${U(5)} ${U(12)}; font-size: ${U(12.5)}; font-weight: 700; border-radius: ${U(3)};
  animation: hs-toast-in .25s ease-out; max-width: 100%; text-align: center; }
.hs-toast.big { font-family: Impact, "Arial Black", sans-serif; font-size: ${U(28)}; background: none; border: 0; color: var(--tc, var(--pop)); letter-spacing: .04em;
  text-shadow: 2px 2px 0 var(--ink), -1px -1px 0 var(--ink), 3px 4px 0 rgba(0,0,0,.4); animation: hs-pop .35s cubic-bezier(.2,1.6,.4,1); }
.hs-toast.out { opacity: 0; transform: translateY(${U(-8)}); transition: all .35s; }
.hs-kbhelp { position: absolute; left: calc(var(--sl) + ${U(12)}); bottom: calc(var(--sb) + ${U(10)}); font-size: ${U(11)}; line-height: 1.55; color: #e6ebff;
  background: rgba(10,14,26,.6); padding: ${U(6)} ${U(10)}; border-radius: ${U(6)}; transition: opacity 1s; }
.hs-kbhelp kbd { display: inline-block; min-width: 1.6em; text-align: center; font: 700 ${U(10)} ui-monospace, monospace; background: #fff; color: #111; border-radius: 3px; padding: 0 3px; margin-right: 2px; }

/* ---------------------------------------------------------------- touch controls */
.hs-touch { position: absolute; inset: 0; pointer-events: auto !important; touch-action: none; }
.hs-stick { position: absolute; width: ${U(124)}; height: ${U(124)}; margin: ${U(-62)} 0 0 ${U(-62)}; border-radius: 50%;
  border: ${U(2)} solid rgba(255,255,255,.35); background: radial-gradient(circle, rgba(255,255,255,.07), rgba(255,255,255,.15)); pointer-events: none; opacity: .0; transition: opacity .15s; }
.hs-stick.on { opacity: 1; }
.hs-stick.idle { opacity: .35; }
.hs-knob { position: absolute; left: 50%; top: 50%; width: ${U(54)}; height: ${U(54)}; margin: ${U(-27)} 0 0 ${U(-27)}; border-radius: 50%; background: rgba(255,255,255,.75); box-shadow: 0 2px 8px rgba(0,0,0,.4); }
.hs-stick.sprint .hs-knob { background: var(--pop); }
.hs-btn { --s: 60; --c: rgba(255,255,255,.9); position: absolute; width: calc(var(--u) * var(--s) * 1px); height: calc(var(--u) * var(--s) * 1px);
  right: calc(var(--sr) + var(--u) * (var(--x) - var(--s) / 2) * 1px); bottom: calc(var(--sb) + var(--u) * (var(--y) - var(--s) / 2) * 1px);
  border-radius: 50%; border: ${U(2.5)} solid rgba(255,255,255,.55); background: rgba(12,16,30,.5); color: #fff; padding: 0; pointer-events: auto !important;
  touch-action: none; display: flex; flex-direction: column; align-items: center; justify-content: center; overflow: hidden; backdrop-filter: blur(2px); }
.hs-btn .ic { font-size: calc(var(--u) * var(--s) * .4px); line-height: 1; position: relative; z-index: 1; display: grid; place-items: center; }
.hs-btn .ic .hs-svg { font-size: calc(var(--u) * var(--s) * .38px); filter: drop-shadow(0 1px 1px rgba(0,0,0,.6)); }
.hs-btn.a4 .ic .hs-svg { filter: none; }
.hs-btn .rp { position: absolute; inset: 0; border-radius: 50%; border: ${U(3)} solid var(--hc, #fff); opacity: 0; pointer-events: none; }
.hs-btn .lb { font-size: calc(var(--u) * max(8, var(--s) * .125) * var(--lk, 1) * 1px); font-weight: 800; letter-spacing: .02em; text-transform: uppercase; line-height: 1.02; position: relative; z-index: 1;
  max-width: 84%; overflow: hidden; text-align: center; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow-wrap: normal; word-break: keep-all; text-shadow: 0 1px 2px #000; margin-top: 1px; }
.hs-btn .cd { position: absolute; inset: 0; border-radius: 50%; background: conic-gradient(rgba(0,0,0,.65) calc(var(--p, 0) * 1turn), transparent 0); }
.hs-btn .cdt { position: absolute; z-index: 2; font: 900 calc(var(--u) * var(--s) * .3px) Impact, "Arial Black", sans-serif; text-shadow: 0 0 3px #000; }
.hs-btn { transition: transform .07s ease-out, background-color .07s; }
.hs-btn.down { background: rgba(255,255,255,.35); transform: scale(.9); border-color: #fff; }
.hs-btn.a4.down { background: #fff3b0; }
.hs-btn.active { border-color: var(--pop); box-shadow: 0 0 calc(var(--u) * 14px) var(--pop); }
.hs-btn.noen { opacity: .45; }
.hs-btn.noen .ic { filter: grayscale(1); }
.hs-btn.a1 { border-color: var(--hc, #fff); border-width: ${U(3.5)}; background: color-mix(in srgb, var(--hc, #333) 45%, rgba(12,16,30,.5)); }
.hs-btn.a4 { border: ${U(3)} solid var(--ink); background: var(--pop); color: var(--ink); box-shadow: 0 0 0 ${U(2)} var(--pop), 0 0 ${U(12)} rgba(255,210,31,.6); }
.hs-btn.a4 .lb { text-shadow: none; }
.hs-btn.a4.ready { animation: hs-ult 1.4s ease-in-out infinite; }
.hs-btn.a4.noen, .hs-btn.a4.cooling { background: rgba(80,70,20,.7); color: #fff; box-shadow: none; animation: none; }
.hs-btn.toggle.on { background: color-mix(in srgb, var(--cool) 55%, transparent); border-color: var(--cool); }
.hs-btn.small { border-width: ${U(2)}; }

/* ---------------------------------------------------------------- modal panels (pause, death) */
.hs-modal { pointer-events: auto !important; display: flex; align-items: center; justify-content: center; background: rgba(5,7,14,.6); backdrop-filter: blur(4px); animation: hs-fade .2s;
  padding: calc(var(--st) + ${U(10)}) calc(var(--sr) + ${U(10)}) calc(var(--sb) + ${U(10)}) calc(var(--sl) + ${U(10)}); }
.hs-panel { position: relative; background: #f4f1e8; color: var(--ink); border: ${U(3)} solid var(--ink); box-shadow: ${U(7)} ${U(7)} 0 var(--ink); border-radius: ${U(4)};
  padding: ${U(12)} ${U(16)}; max-height: 100%; overflow: auto; -webkit-overflow-scrolling: touch; touch-action: pan-y; }
.hs-panel h2 { margin: 0 0 ${U(8)}; font-size: ${U(30)}; line-height: 1; color: var(--hot); -webkit-text-stroke: ${U(1)} var(--ink); transform: skew(-6deg); }
.hs-pause { display: grid; grid-template-columns: ${U(200)} ${U(300)}; gap: ${U(16)}; }
.hs-col { display: flex; flex-direction: column; gap: ${U(8)}; }
.hs-mbtn { display: inline-flex; align-items: center; justify-content: center; gap: ${U(8)}; }
.hs-mbtn .hs-svg { font-size: ${U(18)}; }
.hs-mbtn { min-height: ${U(44)}; padding: 0 ${U(18)}; font-size: ${U(18)} !important; border: ${U(3)} solid var(--ink) !important; background: #fff; color: var(--ink) !important; border-radius: ${U(4)};
  box-shadow: ${U(3)} ${U(3)} 0 var(--ink); transform: skew(-6deg); }
.hs-mbtn.primary { background: var(--pop); }
.hs-mbtn.danger { background: var(--hot); color: #fff !important; }
.hs-mbtn:active { transform: skew(-6deg) translate(${U(2)}, ${U(2)}); box-shadow: ${U(1)} ${U(1)} 0 var(--ink); }
.hs-row { display: flex; align-items: center; justify-content: space-between; gap: ${U(10)}; min-height: ${U(34)}; font-weight: 800; font-size: ${U(13)}; }
.hs-row + .hs-row { border-top: 1px dashed rgba(0,0,0,.2); }
.hs-seg { display: flex; border: ${U(2)} solid var(--ink); border-radius: ${U(4)}; overflow: hidden; }
.hs-seg button { border: 0; background: #fff; color: var(--ink); padding: ${U(6)} ${U(8)}; font-weight: 800; font-size: ${U(12)}; min-height: ${U(32)}; }
.hs-seg button + button { border-left: ${U(2)} solid var(--ink); }
.hs-seg button.on { background: var(--ink); color: var(--pop); }
.hs-seg button.cur { box-shadow: inset 0 0 0 ${U(2)} var(--hot); }
.hs-seg button:active { filter: brightness(.85); }
.hs-qnote { margin-top: ${U(-4)}; text-align: right; }
.hs-pstats { font-size: ${U(11)}; font-weight: 800; letter-spacing: .02em; opacity: .75; margin-top: ${U(-4)}; }
.hs-row input[type=range] { pointer-events: auto; width: ${U(140)}; accent-color: var(--hot); height: ${U(28)}; }
.hs-switch { width: ${U(52)}; height: ${U(28)}; border-radius: ${U(14)}; border: ${U(2)} solid var(--ink); background: #ccc; position: relative; padding: 0; }
.hs-switch::after { content: ""; position: absolute; top: ${U(2)}; left: ${U(2)}; width: ${U(20)}; height: ${U(20)}; border-radius: 50%; background: #fff; border: ${U(2)} solid var(--ink); transition: left .15s; }
.hs-switch.on { background: #2fbf5a; }
.hs-switch.on::after { left: ${U(26)}; }
.hs-note { font-size: ${U(10.5)}; opacity: .65; font-weight: 600; }
.hs-death { text-align: center; padding: ${U(18)} ${U(34)}; }
.hs-death h2 { font-size: ${U(40)}; }
.hs-death p { margin: 0 0 ${U(12)}; font-weight: 700; }
.hs-death .hs-col { flex-direction: row; justify-content: center; }

/* ---- quiet HUD: health, energy and powers stay; the rest shows only when it changes */
.hs-meters { gap: ${U(3)}; width: ${U(150)}; }
.hs-hero-name { font-size: ${U(11)}; }
.hs-meter { height: ${U(7)}; border-width: 1px; }
.hs-meter.e { height: ${U(4)}; }
.hs-meter:not(.x) .hs-meter-label { display: none; }
.hs-pausebtn { width: ${U(36)}; height: ${U(36)}; font-size: ${U(15)}; border-width: 1px; background: rgba(10,14,26,.4); }
.hs-xp, .hs-stat { opacity: 0; transition: opacity .4s; }
.hs-xp.show, .hs-xp.lvup, .hs-stat.show { opacity: 1; }
.hs-stat .hs-svg + b + .hs-svg, .hs-stat .hs-svg + b + .hs-svg + b { display: none; }
.hs-speed { font-size: ${U(20)}; transition: opacity .3s; }
.hs-speed.idle { opacity: 0; }
.hs-objective { min-width: 0; max-width: ${U(330)}; background: rgba(10,14,26,.55); border-width: 1px; box-shadow: none; transition: opacity .5s; }
.hs-objective.quiet { opacity: 0; }
.hs-objective h4 { font-size: ${U(9.5)}; }
.hs-obj-text { font-size: ${U(11)}; font-weight: 600; }
.hs-cross { width: ${U(14)}; height: ${U(14)}; opacity: .6; }
.hs-kbhelp { font-size: ${U(10)}; }
.hs-stick.idle { opacity: .2; }
.hs-btn { border-width: 1px; border-color: rgba(255,255,255,.35); background: rgba(12,16,30,.32); }
.hs-btn.a1 { border-width: ${U(2)}; border-color: var(--hc, #fff); background: color-mix(in srgb, var(--hc, #333) 30%, rgba(12,16,30,.32)); }
.hs-btn.a4 { border: ${U(2)} solid var(--pop); background: rgba(12,16,30,.45); color: var(--pop); box-shadow: none; }
.hs-btn.a4.ready { animation: hs-ult 1.8s ease-in-out infinite; }
.hs-btn.a4.noen, .hs-btn.a4.cooling { border-color: rgba(255,210,31,.3); background: rgba(12,16,30,.45); color: #fff; }
.hs-btn.down { background: rgba(255,255,255,.35); border-color: #fff; }
.hs-touchroot:not(.labels) .hs-btn .lb { display: none; }
.hs-touchroot:not(.labels) .hs-btn .ic .hs-svg { font-size: calc(var(--u) * var(--s) * .46px); }

@keyframes hs-fade { from { opacity: 0; } }
@keyframes hs-pulse { 50% { transform: scale(1.08); } }
@keyframes hs-blink { 50% { opacity: .55; } }
@keyframes hs-toast-in { from { opacity: 0; transform: translateY(${U(-10)}); } }
@keyframes hs-pop { from { opacity: 0; transform: scale(2.2) rotate(-6deg); } }
@keyframes hs-ult { 50% { box-shadow: 0 0 0 ${U(3)} var(--pop), 0 0 ${U(22)} rgba(255,210,31,.95); } }
`;

export function injectStyles() {
  if (document.getElementById('hs-styles')) return;
  const st = document.createElement('style');
  st.id = 'hs-styles';
  st.textContent = CSS;
  document.head.appendChild(st);
}
