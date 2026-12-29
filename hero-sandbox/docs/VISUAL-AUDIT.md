# Hero Sandbox: visual audit and action plan

Status: **waiting for your approval.** Nothing here has been built yet.

## The short version

The models and textures are much better, but five things still stop it looking like an app-store game:

1. **Many phones get the lowest graphics setting.** The game picks by processor core count. Under 8 cores means no shadows, no bloom, no colour grading and half the sharpness. I checked this in the code. iPhones are likely affected (not tested on a device).
2. **Nothing sits on the ground.** Heroes and cars have little or no shadow, so they look pasted on.
3. **Night looks poor.** Black buildings, flat windows, no street-light pools.
4. **Cars look flat.** Simple shapes, nothing for the paint to reflect, near-black glass.
5. **No showpiece.** Hero select is four flat cards with no character on screen, and in play the hero is small (about 18% of screen height).

**To see a better picture today:** open Pause and set Quality to Medium.

## Where we stand

| Have | Partly | Missing |
|---|---|---|
| Photo textures and sky | Shadows | Soft shadows under objects |
| Rigged, animated heroes | Bloom and colour grading | Rim light on characters |
| Clean touch controls | Animation (flying is code-made) | 3D hero select |
| Camera shake and speed effect | Hit pauses (two heroes only) | Street lights at night |
| Sound and music | Night windows | Hit markers |

Not practical in a browser on a phone: ray tracing and console-level detail.

## Action plan

Effort: S small, M medium, L large. Each step stops when its target is met, or after two passes with no visible gain.

### Round 1: biggest visual gain for the least work

| # | What | How | Effort | Done when |
|---|---|---|---|---|
| 1 | Right quality on every phone | Time a few frames at start instead of counting cores | S–M | A recent iPhone runs Medium at 30 fps or more |
| 2 | Lighter scene | Simpler distant trees and crowds, fewer shadow casters | M | 800k triangles or fewer on Medium (now about 1.5M) |
| 3 | Ground everything | Soft shadow under heroes, people, cars and props; darker building bases | S–M | Road under each is visibly darker, in sun and shade |
| 4 | Cars, cheap fixes | Street reflections in the paint, see-through-looking glass, glossy clear coat | S | Reflections slide along the body as you move |
| 5 | Closer camera | Narrower view, shorter distance | S | Hero is 28–35% of screen height |
| 6 | Rim light | Thin light edge on heroes and enemies | S | Hero reads clearly in shade and at night |

### Round 2: immersion

| # | What | How | Effort | Done when |
|---|---|---|---|---|
| 7 | Night | Light pools from lamps and headlights, varied windows | M | Road is clearly brighter under lamps |
| 8 | 3D hero select | Hero on a podium you can turn, new emblems and display font | M–L | Hero fills 60% of screen height |
| 9 | Colour grade | One look each for day, sunset and night, on all settings | S–M | The three times of day clearly differ |
| 10 | Hit feel | Freeze, flash, marker and sound for every hero | S–M | Every hit gives at least three of the four |

### Round 3: realism

| # | What | How | Effort | Done when |
|---|---|---|---|---|
| 11 | Car bodies and wheels | Curved panels, detailed wheels, lower detail far away, add a pickup | M–L | Reads as a real vehicle up close |
| 12 | Rooms behind windows | "Interior mapping", a shader trick that fakes depth | M | Rooms shift as you walk past |
| 13 | Animation | Better flying and landing, stop feet sliding | M | No snapping between moves |
| 14 | Surface variety | Less repetitive road, more building colours and roof shapes | S–M | No obvious repeat in a street view |

Later, only if a phone struggles: compressed textures (KTX2) and cheaper bloom.

## How the loop would work

For each round: build, take screenshots from the same camera spots, compare with the last set, fix, repeat. I show you before-and-after pictures at the end of each round and wait for your go-ahead before the next. Up to three agents at once, to stay within your usage limit.

## Decisions for you

- **Better building textures (optional):** ambientCG has free building facades, but its downloads come from `acg-download.struffelproductions.com`, which is blocked. I would ask you to allow it at the start of Round 3.
- **Car references:** real vehicle sizes guide the proportions. Designs stay unbranded, with no maker's logos or names.
- **Car packs:** the free ones the scout could reach look like toys, so we improve our own cars instead.

## How much to trust this

- Frame rates on a real phone have not been measured. Every performance cost is an estimate.
- Research on other games came mostly from search summaries, talk listings and docs, not full talks. No studio breakdown of a comparable mobile action game was found.
- The "done when" targets are our own proposals, not industry standards.

## Main sources

- [Valve, stylised shading and rim light](https://www.advances.realtimerendering.com/s2007/Mitchell-IllustrativeRenderingInTF2(Siggraph07%20Course%20Notes).pdf)
- [Shadow Fight 3 rendering](https://gamedeveloper.com/design/rendering-process-in-shadow-fight-3)
- [Android guide to mobile lighting](https://developer.android.com/games/optimize/lighting-for-mobile-games-with-unity)
- [Interior mapping](https://gamedeveloper.com/programming/interior-mapping-rendering-real-rooms-without-geometry)
- [Arm, mobile rendering performance](https://developer.arm.com/community/arm-community-blogs/b/mobile-graphics-and-gaming-blog/posts/mali-performance-4-principles-of-high-performance-rendering)
- [MDN, WebGL best practices](https://developer.mozilla.org/en-US/docs/Web/API/WebGL_API/WebGL_best_practices)
- [three.js car material example](https://raw.githubusercontent.com/mrdoob/three.js/r187/examples/webgl_materials_car.html)
