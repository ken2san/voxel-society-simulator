/**
 * house-voxel-renderer.js
 *
 * Renders house block types as voxelchar04-style mini-voxel meshes.
 * Each block is a Three.Group with its own private materials (safe to dispose).
 *
 * HOUSE_WALL / STONE_WALL → 4×4×4 hollow shell of coloured mini-voxels
 * HOUSE_ROOF / DARK_ROOF  → 4-step stepped pyramid (4→3→2→1 wide)
 *
 * VS = 0.235  →  4 voxels × 0.235 = 0.94 ≈ 1 game-unit per block
 */

import * as THREE from 'three';
import { buildVoxelGeometry } from './voxel-geometry.js';

// ── Wall: 5×5×5 voxel grid → 0.91 × 0.91 × 0.91 units (fits within 1-unit block)
// span = (WG-1)*WS + WI = 4*0.185 + 0.172 = 0.912u < 1.0u ✓
const WG   = 5;          // wall grid width & depth
const WGH  = 5;          // wall grid height
const WS   = 0.185;      // wall voxel grid spacing
const WI   = WS * 0.93;  // wall voxel inner size (7% hairline mortar)

// ── Roof: gabled 5-wide → 0.986u (hairline overhang, eave effect)
// span = (RG-1)*RS + RI = 4*0.20 + 0.186 = 0.986u ≈ 1.0u ✓
const RG   = 5;
const RS   = 0.20;
const RI   = RS * 0.93;

// Roof Y offset: shift roof group down so its bottom voxel sits flush on the wall top.
// wallTop (from wall group centre) = (WGH-1)/2*WS + WI/2
// roofBot (from roof group centre) = -(STEPS-1)/2*RS - RI/2  where STEPS=(RG+1)/2
// gap to close = 1.0 (adjacent grid cells) + roofBot - wallTop  → shift by negative of that
const ROOF_Y_SHIFT = (WGH - 1) / 2 * WS + WI / 2   // wall top rel. to wall centre  = 0.456
                   + (RG  - 1) / 4 * RS + RI / 2   // negated roof bottom           = 0.293
                   - 1.0;                           // one grid-unit gap             = -0.251

// ── Foundation palette (buried under wall, darker/earthier than wall) ────────
// One voxel layer below wall bottom (iy=-1), slightly wider footprint (FW=WG+2=7).
// world-y = (y+0.5) + (-1 - (WGH-1)/2)*WS = y+0.5 - 0.555 = y-0.055
// → just below the terrain surface, so it looks like the wall grows from the earth.
const FOUND_PALETTE = {
    wood:  [0x6e5c44, 0x5c4a34, 0x7c6a52, 0x4e3c2a],  // dark earthy sandstone
    stone: [0x3a4a58, 0x2e3d4a, 0x485868, 0x364454],  // dark blue-grey ashlar
};

// ── House variants ────────────────────────────────────────────────────────────
// 3 distinct wood styles, chosen deterministically by floor grid position (x,z).
// Wall and roof share the same variant because they occupy the same x,z.
//
//  0  Golden Cottage  — honey walls, brown roof,      door left  (ix 1-2), window right (ix 3)
//  1  Rustic Cabin    — peach walls,  dark-red roof,  door right (ix 2-3), window left  (ix 1)
//  2  Forest Hut      — sage walls,   moss-green roof,door left  (ix 1-2), twin side windows
const WOOD_VARIANTS = [
    {
        wall:    { base: [0xf0e0a0, 0xe8d090, 0xfcecc0, 0xd8c478], brick: 0xb83222 },
        roof:    [0x5a3820, 0x3d2410],
        chimney: 0x8a7060,
        door:    0x6b4c2a,
        window:  0xffcc44,
        doorIx:  [1, 2],  winIx: 3,
        flower:  0xe84040,
    },
    {
        wall:    { base: [0xf4cca0, 0xecbc90, 0xfcd8b0, 0xe4b888], brick: 0x8a2222 },
        roof:    [0x6b2018, 0x4a1408],
        chimney: 0x7a6050,
        door:    0x5a3820,
        window:  0xffaa22,
        doorIx:  [2, 3],  winIx: 1,
        flower:  0xcc4422,
    },
    {
        wall:    { base: [0xe8e4cc, 0xdcdab8, 0xf0eedd, 0xd0ccb0], brick: 0x5a7a3a },
        roof:    [0x2a4020, 0x1a2c14],
        chimney: 0x607868,
        door:    0x4a5c38,
        window:  0xddeebb,
        doorIx:  [1, 2],  winIx: 3,
        flower:  0x88cc44,
    },
];

// 2 stone variants (blue-grey ashlar vs. warm brownstone)
const STONE_VARIANTS = [
    {
        wall:    { base: [0xa0b4c4, 0x8a9aa8, 0xb4c4d4, 0x7a8a98], brick: 0x607868 },
        roof:    [0x3a4a5a, 0x25333e],
        chimney: 0x607888,
        door:    0x354050,
        window:  0xb8e0ff,
        doorIx:  [1, 2],  winIx: 3,
    },
    {
        wall:    { base: [0xb4a090, 0xa08878, 0xc4b0a0, 0x907868], brick: 0x6a4838 },
        roof:    [0x3a2e28, 0x281e1a],
        chimney: 0x6a5848,
        door:    0x3a2820,
        window:  0xffdda0,
        doorIx:  [1, 2],  winIx: 3,
    },
];

// ── Emergent Cultural Building Styles (E1 + Step 1B) ─────────────────────────
// Selected from each house's build-time cultural record (stored in worldHouseRecords)
// so houses preserve their founding neighborhood's architectural style across
// generations while sharing the exact same 1–2 merged voxel meshes (0 extra draws).
const CULTURAL_WOOD_STYLES = {
    social: {
        wall:    { base: [0xf8ead0, 0xf0dec0, 0xfcf2dc, 0xe6d0ac], brick: 0xd45b3a },
        roof:    [0xc85830, 0xa84220],
        ridge:   0xf2dec0,
        chimney: 0xc29a7c,
        door:    0x8a5830,
        window:  0xffdc5e,
        doorIx:  [1, 2],  winIx: 3,
        flower:  0xff9c38,
        flower2: 0xe85848,
        plaza:   [0xdcc8a2, 0xcfb88e, 0xe4d2ae],
    },
    forage: {
        wall:    { base: [0xcfa86e, 0xbf9458, 0xdab67e, 0xb3884e], brick: 0x8e6b40 },
        plinth:  [0x8e8b82, 0x7d7a72, 0x9a968c],
        beam:    0x5c3c20,
        roof:    [0x4e6640, 0x3a4e2e],
        fascia:  0x6b4828,
        chimney: 0x78766e,
        door:    0x5c3c20,
        window:  0xf0b840,
        doorIx:  [2, 3],  winIx: 1,
        crate:   0x9e6a32,
        harvest: 0xd95632,
    },
    explore: {
        wall:    { base: [0xf0eadc, 0xe4dccb, 0xf6f1e4, 0xd8d0be], brick: 0x7a888e },
        trim:    0x5a6e7c,
        roof:    [0x4d6b7a, 0x3a5462],
        finial:  0xebb844,
        chimney: 0x6e7c82,
        door:    0x544c44,
        window:  0xeef4cc,
        doorIx:  [1, 2],  winIx: 3,
    },
    rest: {
        wall:    { base: [0xd6b88e, 0xc6a67a, 0xe0c49c, 0xb8966a], brick: 0x7c5c3e },
        baseBeam: 0x5c422a,
        moss:    0x5d8a42,
        roof:    [0x9e7840, 0x825f2e],
        roofMoss: 0x5f7d3c,
        chimney: 0x7c6e60,
        door:    0x5a3e26,
        window:  0xffa038,
        doorIx:  [1, 2],  winIx: 3,
    },
};

const CULTURAL_STONE_STYLES = {
    social: {
        wall:    { base: [0xd8ccb8, 0xc8bca8, 0xe2d6c4, 0xb8ac98], brick: 0xb85a3e },
        roof:    [0xa6482a, 0x88361e],
        ridge:   0xe4d4bc,
        chimney: 0x9c8c7c,
        door:    0x6b4c34,
        window:  0xffe07a,
        doorIx:  [1, 2],  winIx: 3,
        flower:  0xf08c34,
        flower2: 0xd85042,
        plaza:   [0xc8bca6, 0xb8ac96, 0xd2c6b2],
    },
    forage: {
        wall:    { base: [0x8c969c, 0x7a848a, 0x9aa4aa, 0x6e787e], brick: 0x5c6858 },
        plinth:  [0x667078, 0x58626a, 0x727c84],
        beam:    0x4e3c2c,
        roof:    [0x3c4e38, 0x2c3c2a],
        fascia:  0x544030,
        chimney: 0x646e74,
        door:    0x42342a,
        window:  0xf0c258,
        doorIx:  [2, 3],  winIx: 1,
        crate:   0x8a5e30,
        harvest: 0xc84c2c,
    },
    explore: {
        wall:    { base: [0xd2d4ce, 0xc2c4be, 0xdcded8, 0xb4b6b0], brick: 0x5c6e78 },
        trim:    0x485e6a,
        roof:    [0x405966, 0x2f4450],
        finial:  0xebb844,
        chimney: 0x627078,
        door:    0x44484e,
        window:  0xe4eec4,
        doorIx:  [1, 2],  winIx: 3,
    },
    rest: {
        wall:    { base: [0xa89280, 0x96806e, 0xb6a08e, 0x867060], brick: 0x6a5240 },
        baseBeam: 0x4e3c2e,
        moss:    0x547c3e,
        roof:    [0x765c3a, 0x5e482c],
        roofMoss: 0x526e36,
        chimney: 0x6c6056,
        door:    0x4a382a,
        window:  0xffaa44,
        doorIx:  [1, 2],  winIx: 3,
    },
};

function resolveHouseStyle(houseRecord) {
    const s = houseRecord?.style;
    return (s === 'social' || s === 'forage' || s === 'explore' || s === 'rest') ? s : null;
}

function getHouseStyleConfig(isStone, x, z, style) {
    if (style) {
        return isStone ? CULTURAL_STONE_STYLES[style] : CULTURAL_WOOD_STYLES[style];
    }
    return isStone ? STONE_VARIANTS[getStoneVariant(x, z)] : WOOD_VARIANTS[getWoodVariant(x, z)];
}

/**
 * Deterministic 0-based variant index from grid position.
 * Wall (x,y,z) and roof (x,y+1,z) share the same x,z → same variant.
 */
function getWoodVariant(x, z) {
    return Math.abs((x * 7 + z * 13)) % WOOD_VARIANTS.length;
}
function getStoneVariant(x, z) {
    return Math.abs((x * 11 + z * 17)) % STONE_VARIANTS.length;
}

// ── Deterministic per-block RNG (xorshift, seeded by position) ────────────────
function makeRng(x, y, z) {
    let s = (Math.abs((x * 73856093) ^ (y * 19349663) ^ (z * 83492791)) | 1) >>> 0;
    return () => {
        s ^= s << 13; s ^= s >> 17; s ^= s << 5;
        return (s >>> 0) / 4294967295;
    };
}

// ── Wall builder ──────────────────────────────────────────────────────────────
// 5×5×5 hollow shell (0.91u, fits within 1 game unit).
//
// Front face (iz=0) layout, ix=0..4 left→right, iy=0..4 bottom→top:
//   iy=4: W  W  W  W  W   (top)
//   iy=3: W  Ld Ld Wn W   Ld=door lintel, Wn=window top (3-tall)
//   iy=2: W  _  _  Wn W   _=door opening, Wn=window mid
//   iy=1: W  _  _  Wn W   _=door opening, Wn=window bot
//   iy=0: W  W  Fl W  W   Fl=flower box below window (wood only)
// Back face (iz=4): center window (ix=2, iy=1,2)
export function buildHouseWallGroup(type, x, y, z, isVisible, houseRecord = null) {
    const isStone = type.isStoneWall;
    const style   = resolveHouseStyle(houseRecord);
    const v       = getHouseStyleConfig(isStone, x, z, style);
    const pal     = v.wall;
    const doorCol = v.door;
    const winCol  = v.window;
    const [doorL, doorR] = v.doorIx;
    const winIx   = v.winIx;
    const rng     = makeRng(x, y, z);

    const voxels    = [];
    const winVoxels = [];  // window voxels rendered unlit (MeshBasicMaterial)

    // ── Foundation layer ─────────────────────────────────────────────────────
    const houseType = isStone ? 'stone' : 'wood';
    const foundPal  = FOUND_PALETTE[houseType];
    const FW        = WG + 2;
    const foundY    = ((-1) - (WGH - 1) / 2) * WS;
    for (let fx = 0; fx < FW; fx++) {
        for (let fz = 0; fz < FW; fz++) {
            const vx = (fx - (FW - 1) / 2) * WS;
            const vz = (fz - (FW - 1) / 2) * WS;
            let fColor = foundPal[Math.floor(rng() * foundPal.length)];
            // Social style: sunlit sandstone welcoming plaza step along front apron (fz === 0)
            if (style === 'social' && fz === 0 && v.plaza) {
                fColor = v.plaza[Math.floor(rng() * v.plaza.length)];
            } else if (style === 'rest' && v.moss && (fx === 0 || fx === FW - 1) && (fz === 0 || fz === FW - 1)) {
                // Rest style: cozy mossy tufts at foundation corners
                fColor = v.moss;
            }
            voxels.push({ x: vx, y: foundY, z: vz, color: fColor });
        }
    }

    // Cultural doorstep accents (inside 1-unit footprint, 0 extra meshes)
    if (style === 'forage' && v.crate) {
        // Harvest crate + fruit basket tucked beside storehouse entrance
        const cx = (0 - (WG - 1) / 2) * WS;
        const cz = (-0.85 - (WG - 1) / 2) * WS;
        voxels.push({ x: cx, y: (0 - (WGH - 1) / 2) * WS, z: cz, color: v.crate });
        voxels.push({ x: cx, y: (1 - (WGH - 1) / 2) * WS, z: cz, color: v.harvest || v.crate });
    } else if (style === 'social' && v.flower2) {
        // Warm lantern-plaza low step stones flanking front entrance
        for (let sx = 1; sx <= 3; sx++) {
            voxels.push({
                x: (sx - (WG - 1) / 2) * WS,
                y: foundY + WS * 0.45,
                z: (-0.8 - (WG - 1) / 2) * WS,
                color: v.plaza ? v.plaza[sx % v.plaza.length] : 0xdcc8a2,
            });
        }
    }

    for (let ix = 0; ix < WG; ix++) {
        for (let iy = 0; iy < WGH; iy++) {
            for (let iz = 0; iz < WG; iz++) {
                // Hollow shell
                if (ix > 0 && ix < WG-1 && iy > 0 && iy < WGH-1 && iz > 0 && iz < WG-1) continue;

                // Door opening: variant-controlled position
                if (iz === 0 && ix >= doorL && ix <= doorR && iy >= 1 && iy <= 2) continue;

                // Feature voxels
                const isDoorLintel  = iz === 0 && ix >= doorL && ix <= doorR && iy === 3;
                // Front window: 3 voxels tall (rest style keeps snug 2-tall hearth window)
                const winTopY       = style === 'rest' ? 2 : 3;
                const isFrontWindow = iz === 0 && ix === winIx && iy >= 1 && iy <= winTopY;
                // Back window: center column, 2 tall
                const isBackWindow  = iz === WG - 1 && ix === 2 && iy >= 1 && iy <= 2;
                // Cultural side windows: social (warm welcoming glow) & explore (high lookout slots)
                const isSideWindow  = (style === 'social' && (ix === 0 || ix === WG - 1) && iz === 2 && iy === 2)
                                   || (style === 'explore' && (ix === 0 || ix === WG - 1) && iz === 2 && (iy === 2 || iy === 3));
                // Flower boxes: standard wood below window; social adds twin bright flower boxes
                const isFlowerBox   = (iz === 0 && ix === winIx && iy === 0 && (!isStone || style === 'social'))
                                   || (style === 'social' && iz === 0 && ix === 0 && iy === 0);
                const isCornerPost  = (ix === 0 || ix === WG - 1) && (iz === 0 || iz === WG - 1);

                const vx = (ix - (WG - 1) / 2) * WS;
                const vy = (iy - (WGH - 1) / 2) * WS;
                const vz = (iz - (WG - 1) / 2) * WS;

                if (isFrontWindow || isBackWindow || isSideWindow) {
                    winVoxels.push({ x: vx, y: vy, z: vz, color: winCol });
                } else if (isFlowerBox) {
                    const fCol = (style === 'social' && ix === 0 && v.flower2) ? v.flower2 : (v.flower || 0xe84040);
                    voxels.push({ x: vx, y: vy, z: vz, color: fCol });
                } else {
                    let color;
                    if (isDoorLintel) {
                        color = doorCol;
                    } else if (style === 'forage' && isCornerPost && v.beam) {
                        color = v.beam;
                    } else if (style === 'forage' && iy <= 1 && v.plinth) {
                        color = v.plinth[Math.floor(rng() * v.plinth.length)];
                    } else if (style === 'explore' && iy === WGH - 1 && v.trim) {
                        color = v.trim;
                    } else if (style === 'rest' && iy === 0 && v.baseBeam) {
                        color = v.baseBeam;
                    } else {
                        const r = rng();
                        color = r < 0.12 ? pal.brick : pal.base[Math.floor(rng() * pal.base.length)];
                    }
                    voxels.push({ x: vx, y: vy, z: vz, color });
                }
            }
        }
    }

    const geo  = buildVoxelGeometry(voxels, WI);
    const mat  = new THREE.MeshLambertMaterial({ vertexColors: true });
    const mesh = new THREE.Mesh(geo, mat);

    const group = new THREE.Group();
    group.add(mesh);

    // Window glow mesh: MeshBasicMaterial (unlit) so it stays bright at night
    if (winVoxels.length > 0) {
        const wGeo = buildVoxelGeometry(winVoxels, WI);
        const wMat = new THREE.MeshBasicMaterial({ vertexColors: true });
        group.add(new THREE.Mesh(wGeo, wMat));
    }
    group.position.set(x + 0.5, y + 0.5, z + 0.5);
    group.visible = isVisible;
    return group;
}

// ── Roof builder ──────────────────────────────────────────────────────────────
// Every cultural roof style anchors its bottom layer (layer 0) at py = -RS so
// ROOF_Y_SHIFT seats all silhouettes flush on top of the wall with zero gap.
export function buildHouseRoofGroup(type, x, y, z, isVisible, houseRecord = null) {
    // Roof is at (x, y, z); wall is at (x, y-1, z) → same x,z → same style/variant.
    const isStone  = type.isDarkRoof;
    const style    = resolveHouseStyle(houseRecord);
    const v        = getHouseStyleConfig(isStone, x, z, style);
    const [col0, col1] = v.roof;
    const chimCol  = v.chimney;

    const STEPS  = (RG + 1) / 2;   // = 3 baseline steps (bottom layer sits at py = -RS)
    const BASE_Y = -((STEPS - 1) / 2) * RS; // = -RS (-0.20)
    const DEPTH  = RG;              // 5 — full Z depth per layer
    const zOff   = (DEPTH - 1) / 2;
    const voxels = [];

    if (style === 'explore') {
        // ── Peaked Lookout Spire-Roof (tall, tapering on both X & Z) ─────────
        // 5×5 → 3×3 → 3×3 → 1×1 → 1×1 brass finial peak (distinct tall silhouette)
        const tiers = [5, 3, 3, 1];
        for (let layer = 0; layer < tiers.length; layer++) {
            const w    = tiers[layer];
            const py   = BASE_Y + layer * RS;
            const off  = (w - 1) / 2;
            for (let ix = 0; ix < w; ix++) {
                for (let iz = 0; iz < w; iz++) {
                    const color = ((ix + iz + layer) % 2 === 0) ? col0 : col1;
                    voxels.push({ x: (ix - off) * RS, y: py, z: (iz - off) * RS, color });
                }
            }
        }
        // Brass-gold lookout weathervane finial at apex
        voxels.push({ x: 0, y: BASE_Y + tiers.length * RS, z: 0, color: v.finial || 0xe8bc48 });
    } else if (style === 'forage') {
        // ── Broad Gambrel / Barn Storehouse Roof (sturdy heavy silhouette) ───
        // Layer 0: 5×5 heavy eave; Layer 1: 5×5 steep barn shoulder (timber fascia);
        // Layer 2: 3×5 broad flat-topped cap + sturdy low stone chimney
        const widths = [5, 5, 3];
        for (let layer = 0; layer < widths.length; layer++) {
            const w    = widths[layer];
            const py   = BASE_Y + layer * RS;
            const xOff = (w - 1) / 2;
            for (let ix = 0; ix < w; ix++) {
                for (let iz = 0; iz < DEPTH; iz++) {
                    const isFascia = layer === 1 && (ix === 0 || ix === w - 1) && (iz === 0 || iz === DEPTH - 1);
                    const color = isFascia ? (v.fascia || col1) : (((ix + iz + layer) % 2 === 0) ? col0 : col1);
                    voxels.push({ x: (ix - xOff) * RS, y: py, z: (iz - zOff) * RS, color });
                }
            }
        }
        const capY = BASE_Y + (widths.length - 1) * RS;
        const chimZc = ((DEPTH - 1) / 2 - 1) * RS;
        for (let cy = 0; cy < 2; cy++) {
            for (let cx = 0; cx < 2; cx++) {
                for (let cz = 0; cz < 2; cz++) {
                    voxels.push({
                        x: (cx - 0.5) * RS,
                        y: capY + (cy + 1) * RS,
                        z: chimZc + (cz - 0.5) * RS,
                        color: chimCol,
                    });
                }
            }
        }
    } else if (style === 'rest') {
        // ── Low Cozy Hearth Shelter Roof (2 layers only, earthy thatch + moss) ─
        const rng = makeRng(x + 17, y, z + 31);
        const widths = [5, 3];
        for (let layer = 0; layer < widths.length; layer++) {
            const w    = widths[layer];
            const py   = BASE_Y + layer * RS;
            const xOff = (w - 1) / 2;
            for (let ix = 0; ix < w; ix++) {
                for (let iz = 0; iz < DEPTH; iz++) {
                    const mossBit = v.roofMoss && rng() < 0.14;
                    const color = mossBit ? v.roofMoss : (((ix + iz + layer) % 2 === 0) ? col0 : col1);
                    voxels.push({ x: (ix - xOff) * RS, y: py, z: (iz - zOff) * RS, color });
                }
            }
        }
        // Broad cozy hearth chimney rising gently above low thatch
        const topY = BASE_Y + RS;
        const chimZc = ((DEPTH - 1) / 2 - 1) * RS;
        for (let cy = 0; cy < 2; cy++) {
            for (let cx = 0; cx < 2; cx++) {
                for (let cz = 0; cz < 2; cz++) {
                    voxels.push({
                        x: (cx - 0.5) * RS,
                        y: topY + (cy + 1) * RS,
                        z: chimZc + (cz - 0.5) * RS,
                        color: chimCol,
                    });
                }
            }
        }
    } else {
        // ── Gabled Roof (classic default & sunlit terracotta 'social' style) ──
        for (let layer = 0; layer < STEPS; layer++) {
            const w    = RG - layer * 2;
            const py   = BASE_Y + layer * RS;
            const xOff = (w - 1) / 2;
            for (let ix = 0; ix < w; ix++) {
                for (let iz = 0; iz < DEPTH; iz++) {
                    const isRidgeHighlight = style === 'social' && layer === STEPS - 1 && v.ridge && (iz === 0 || iz === DEPTH - 1);
                    const color = isRidgeHighlight ? v.ridge : (((ix + iz + layer) % 2 === 0) ? col0 : col1);
                    voxels.push({
                        x: (ix - xOff) * RS,
                        y: py,
                        z: (iz - zOff) * RS,
                        color,
                    });
                }
            }
        }
        // Chimney: 2×2 on the ridge near +Z end (neater 2-tall on social so explore spire stays tallest)
        const ridgeY = BASE_Y + (STEPS - 1) * RS;
        const chimZc = ((DEPTH - 1) / 2 - 1) * RS;
        const chimHeight = style === 'social' ? 2 : 3;
        for (let cy = 0; cy < chimHeight; cy++) {
            for (let cx = 0; cx < 2; cx++) {
                for (let cz = 0; cz < 2; cz++) {
                    voxels.push({
                        x: (cx - 0.5) * RS,
                        y: ridgeY + (cy + 1) * RS,
                        z: chimZc  + (cz - 0.5) * RS,
                        color: chimCol,
                    });
                }
            }
        }
    }

    const geo  = buildVoxelGeometry(voxels, RI);
    const mat  = new THREE.MeshLambertMaterial({ vertexColors: true });
    const mesh = new THREE.Mesh(geo, mat);

    const group = new THREE.Group();
    group.add(mesh);
    group.position.set(x + 0.5, y + 0.5 + ROOF_Y_SHIFT, z + 0.5);
    group.visible = isVisible;
    return group;
}

// ── CHARGE STONE block: golem energy-charge crystal pedestal ─────────────────
// A low stone base with purple crystal spires and teal rune accents.
// CSV=0.13, base footprint 7×7 (2 layers tall); spires rise 6 voxels above base.
// Total height: ~8*CSV = 1.04u → capped at block top → fits ✓
const CSV = 0.13;
const CVI = CSV * 0.92;

// Colour constants
const CS_BASE   = [0x3d2f4e, 0x4a3a5c, 0x56437a];  // dark stone base
const CS_MAIN   = [0x7b4fcf, 0x8b5fd8, 0x6a3fbf];  // purple crystal body
const CS_BRIGHT = [0xb08aff, 0xc4a8ff, 0xa07aef];  // bright crystal tip
const CS_RUNE   = [0x44ddff, 0x66eeff, 0x22ccee];  // teal rune accent

export function buildBedGroup(type, x, y, z, isVisible) {
    const rng    = makeRng(x, y, z);
    const voxels = [];

    // Stone base platform: 7×7 footprint, 2 layers tall
    // BASE_Y = -4 → bottom of platform at y_local = -4*CSV = -0.52u from group centre
    // group.position.y = y+0.2, so platform bottom ≈ y+0.2-0.52 = y-0.32 (buried slightly)
    const BASE_Y = -4;

    // Outer anchor ring: 9×9, one layer deeper than main base.
    // world-y = y+0.2 + (BASE_Y-1)*CSV = y+0.2-0.65 = y-0.45 (deeper underground)
    // Wider than the base to create an earth-anchor "root" feel.
    for (let ix = -4; ix <= 4; ix++) {
        for (let iz = -4; iz <= 4; iz++) {
            if (Math.abs(ix) <= 3 && Math.abs(iz) <= 3) continue; // skip inner (covered by main base)
            const col = CS_BASE[Math.floor(rng() * CS_BASE.length)];
            voxels.push({ x: ix * CSV, y: (BASE_Y - 1) * CSV, z: iz * CSV, color: col });
        }
    }

    for (let iy = BASE_Y; iy <= BASE_Y + 1; iy++) {
        for (let ix = -3; ix <= 3; ix++) {
            for (let iz = -3; iz <= 3; iz++) {
                const col = CS_BASE[Math.floor(rng() * CS_BASE.length)];
                voxels.push({ x: ix * CSV, y: iy * CSV, z: iz * CSV, color: col });
            }
        }
    }

    // Rune cross on platform top surface
    const RUNE_Y = BASE_Y + 2;
    for (let ix = -2; ix <= 2; ix++) {
        const col = CS_RUNE[Math.floor(rng() * CS_RUNE.length)];
        voxels.push({ x: ix * CSV, y: RUNE_Y * CSV, z: 0, color: col });
    }
    for (let iz = -2; iz <= 2; iz++) {
        const col = CS_RUNE[Math.floor(rng() * CS_RUNE.length)];
        voxels.push({ x: 0, y: RUNE_Y * CSV, z: iz * CSV, color: col });
    }

    // Center spire: 7 voxels tall, tapers at tip
    const SPIRE_BASE = BASE_Y + 3;
    for (let iy = SPIRE_BASE; iy <= SPIRE_BASE + 6; iy++) {
        const tipFrac = (iy - SPIRE_BASE) / 6;
        const col = tipFrac > 0.55
            ? CS_BRIGHT[Math.floor(rng() * CS_BRIGHT.length)]
            : CS_MAIN[Math.floor(rng() * CS_MAIN.length)];
        voxels.push({ x: 0, y: iy * CSV, z: 0, color: col });
        // Widen base of spire (first 2 levels)
        if (iy <= SPIRE_BASE + 1) {
            for (let dx = -1; dx <= 1; dx++) {
                for (let dz = -1; dz <= 1; dz++) {
                    if (dx === 0 && dz === 0) continue;
                    const c = CS_MAIN[Math.floor(rng() * CS_MAIN.length)];
                    voxels.push({ x: dx * CSV, y: iy * CSV, z: dz * CSV, color: c });
                }
            }
        }
    }

    // Two smaller flanking spires
    const FLANK_COORDS = [[-2, -1], [2, 1]];
    for (const [fx, fz] of FLANK_COORDS) {
        for (let iy = SPIRE_BASE; iy <= SPIRE_BASE + 3; iy++) {
            const tipFrac = (iy - SPIRE_BASE) / 3;
            const col = tipFrac > 0.5
                ? CS_BRIGHT[Math.floor(rng() * CS_BRIGHT.length)]
                : CS_MAIN[Math.floor(rng() * CS_MAIN.length)];
            voxels.push({ x: fx * CSV, y: iy * CSV, z: fz * CSV, color: col });
        }
    }

    const geo   = buildVoxelGeometry(voxels, CVI);
    const mat   = new THREE.MeshLambertMaterial({ vertexColors: true });
    const mesh  = new THREE.Mesh(geo, mat);

    const group = new THREE.Group();
    group.add(mesh);
    group.position.set(x + 0.5, y + 0.2, z + 0.5);
    group.visible = isVisible;
    return group;
}

// ── Tended Farmland / Garden Plot (Step 2 Functional Structure) ──────────────
// Low warm handmade raised garden bed: timber border, tilled soil furrows,
// fresh sprouts & crop buds. 7×7 grid → 0.935u < 1.0u; 1 merged mesh, flush at y.
const FS = 0.135;
const FI = FS * 0.93;
const FARM_WOOD   = [0x7c5430, 0x6c4626, 0x8a603a];
const FARM_FURROW = [0x4a301c, 0x3f2816, 0x543822];
const FARM_RIDGE  = [0x68462a, 0x5c3c22, 0x745032];
const FARM_LEAF   = [0x5ea238, 0x74b844, 0x4d8c2c];
const FARM_CROP   = [0xe86438, 0xf2c844, 0xd84c34];

export function buildFarmlandGroup(x, y, z, isVisible = true) {
    const rng = makeRng(x + 41, y, z + 73);
    const voxels = [];
    const G = 7;
    const half = (G - 1) / 2;
    const yAt = (iy) => FI / 2 + iy * FS;

    for (let ix = 0; ix < G; ix++) {
        for (let iz = 0; iz < G; iz++) {
            const vx = (ix - half) * FS;
            const vz = (iz - half) * FS;
            const isBorder = ix === 0 || ix === G - 1 || iz === 0 || iz === G - 1;
            const isCorner = (ix === 0 || ix === G - 1) && (iz === 0 || iz === G - 1);

            if (isBorder) {
                voxels.push({ x: vx, y: yAt(0), z: vz, color: FARM_WOOD[Math.floor(rng() * FARM_WOOD.length)] });
                if (isCorner) {
                    voxels.push({ x: vx, y: yAt(1), z: vz, color: FARM_WOOD[1] });
                }
            } else {
                const isRidge = (iz % 2 === 1);
                const soilPal = isRidge ? FARM_RIDGE : FARM_FURROW;
                voxels.push({ x: vx, y: yAt(0), z: vz, color: soilPal[Math.floor(rng() * soilPal.length)] });
                if (isRidge) {
                    // Raised soil row + neat green sprouts and occasional ripe buds
                    voxels.push({ x: vx, y: yAt(0.55), z: vz, color: FARM_RIDGE[Math.floor(rng() * FARM_RIDGE.length)] });
                    if ((ix + iz) % 2 === 0 || rng() < 0.45) {
                        voxels.push({ x: vx, y: yAt(1.45), z: vz, color: FARM_LEAF[Math.floor(rng() * FARM_LEAF.length)] });
                        if (rng() < 0.35) {
                            voxels.push({ x: vx, y: yAt(2.35), z: vz, color: FARM_CROP[Math.floor(rng() * FARM_CROP.length)] });
                        }
                    }
                }
            }
        }
    }

    const geo  = buildVoxelGeometry(voxels, FI);
    const mat  = new THREE.MeshLambertMaterial({ vertexColors: true });
    const mesh = new THREE.Mesh(geo, mat);
    const group = new THREE.Group();
    group.add(mesh);
    group.position.set(x + 0.5, y, z + 0.5);
    group.visible = isVisible;
    return group;
}

// ── Craft Workshop / Timber Bench (Step 2 Functional Structure) ──────────────
// Warm open-sided timber carpentry bench with stone workpad, stacked firewood,
// stone anvil/mallet, brass tool accent, and pitched terracotta lean-to awning.
// 7×7 grid → 0.935u < 1.0u; 1 merged mesh, flush at y.
const BS = 0.135;
const BI = BS * 0.93;
const WS_PAD    = [0x8c887e, 0x7c786e, 0x98948a];
const WS_POST   = [0x684426, 0x5c3c20];
const WS_BENCH  = [0xc8965c, 0xb8844c, 0xd4a46a];
const WS_AWNING = [0xbe5a32, 0xa04624];
const WS_LOG    = 0x7a502c;
const WS_LOGEND = 0xe2c89e;
const WS_ANVIL  = 0x8e98a0;
const WS_TOOL   = 0xe8b848;

export function buildWorkshopGroup(x, y, z, isVisible = true) {
    const rng = makeRng(x + 97, y, z + 131);
    const voxels = [];
    const G = 7;
    const half = (G - 1) / 2;
    const at = (ix, iy, iz, color) => voxels.push({
        x: (ix - half) * BS,
        y: BI / 2 + iy * BS,
        z: (iz - half) * BS,
        color,
    });

    // Layer 0: warm cobblestone workpad
    for (let ix = 0; ix < G; ix++) {
        for (let iz = 0; iz < G; iz++) {
            at(ix, 0, iz, WS_PAD[Math.floor(rng() * WS_PAD.length)]);
        }
    }

    // Carpentry workbench (ix=1..5, iz=1..3): walnut legs + honey-oak top
    for (const lx of [1, 5]) {
        for (const lz of [1, 3]) {
            at(lx, 1, lz, WS_POST[1]);
        }
    }
    for (let ix = 1; ix <= 5; ix++) {
        for (let iz = 1; iz <= 3; iz++) {
            at(ix, 2, iz, WS_BENCH[Math.floor(rng() * WS_BENCH.length)]);
        }
    }
    // Workbench props: stone anvil/mallet + brass tool + timber plank
    at(2, 3, 2, WS_ANVIL);
    at(2, 3, 3, 0xa6b0b8);
    at(4, 3, 2, WS_TOOL);
    at(3, 3, 1, WS_LOGEND);

    // Stacked firewood logs along back edge (iz=5, ix=1..4)
    for (let iy = 1; iy <= 2; iy++) {
        for (let ix = 1; ix <= 4; ix++) {
            const isEnd = ix === 1 || ix === 4;
            at(ix, iy, 5, isEnd ? WS_LOGEND : WS_LOG);
        }
    }

    // Timber corner posts supporting pitched lean-to awning
    for (let iy = 1; iy <= 4; iy++) {
        at(0, iy, 0, WS_POST[0]);
        at(6, iy, 0, WS_POST[0]);
    }
    for (let iy = 1; iy <= 5; iy++) {
        at(0, iy, 5, WS_POST[0]);
        at(6, iy, 5, WS_POST[0]);
    }

    // Warm pitched terracotta-shingle awning (slopes front-to-back: iy=5 at iz=0..2, iy=6 at iz=3..6)
    for (let ix = 0; ix < G; ix++) {
        for (let iz = 0; iz <= 2; iz++) {
            at(ix, 5, iz, WS_AWNING[(ix + iz) % 2]);
        }
        for (let iz = 3; iz < G; iz++) {
            at(ix, 6, iz, WS_AWNING[(ix + iz) % 2]);
        }
    }

    const geo  = buildVoxelGeometry(voxels, BI);
    const mat  = new THREE.MeshLambertMaterial({ vertexColors: true });
    const mesh = new THREE.Mesh(geo, mat);
    const group = new THREE.Group();
    group.add(mesh);
    group.position.set(x + 0.5, y, z + 0.5);
    group.visible = isVisible;
    return group;
}
