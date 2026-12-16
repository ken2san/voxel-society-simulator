/**
 * special-entities.js
 *
 * Builds decorative "angel" (Alabaster Seraph Construct) and "reaper"
 * (Obsidian Ash Warden) Three.Group objects sized harmoniously with the
 * voxel golem world (~1.35 units tall, VOXEL_SIZE = 0.068) using merged
 * buildVoxelGeometry() meshes.
 *
 * Both groups expose:
 *   group.userData.updateAnim(worldTime) — per-frame animation hook
 *   group.userData.roam                  — { tx, tz, speed, phase } mutable by world.js
 *
 * Angel appears when child count ≥ threshold (default 10).
 * Reaper appears when elder count ≥ threshold (default 10).
 */

import * as THREE from 'three';
import { buildVoxelGeometry } from './voxel-geometry.js';

const S = 0.10; // legacy scale kept for buildReaperGroup until C2
const ENTITY_VS = 0.068; // golem-harmonized voxel scale (~1.35u tall)

function buildMergedPart(coords, voxelSize = ENTITY_VS, unlit = false) {
    const scaled = coords.map(([x, y, z, color]) => ({
        x: x * voxelSize,
        y: y * voxelSize,
        z: z * voxelSize,
        color,
    }));
    const geo = buildVoxelGeometry(scaled, voxelSize * 0.96);
    const mat = unlit
        ? new THREE.MeshBasicMaterial({ vertexColors: true })
        : new THREE.MeshLambertMaterial({ vertexColors: true });
    return new THREE.Mesh(geo, mat);
}

// ── Legacy geometry helper (used by buildReaperGroup until C2) ────────────────
function box(w, h, d, color, unlit = false) {
    const geo = new THREE.BoxGeometry(w * S, h * S, d * S);
    const mat = unlit
        ? new THREE.MeshBasicMaterial({ color })
        : new THREE.MeshLambertMaterial({ color });
    return new THREE.Mesh(geo, mat);
}

// ── Angel: Alabaster Seraph Construct ─────────────────────────────────────────
// Lore-aligned porcelain & aged-brass celestial sentinel (~1.35u tall, 7 merged meshes).
export function buildAngelGroup() {
    const root = new THREE.Group();
    const bodyGroup = new THREE.Group(); // world.js controls root.position.y; bodyGroup holds local hover
    root.add(bodyGroup);

    const ALABASTER = 0xf2f4f8;
    const STONE_MID = 0xdbe2ec;
    const STONE_LOW = 0xc0cad8;
    const BRASS     = 0xe2aa28;
    const BRASS_DK  = 0xbe8818;
    const VISOR     = 0x1e2433;
    const GLOW      = 0xffe57f;
    const GLOW_PALE = 0xfff3b8;

    // ── Hovering tapered porcelain chassis + brass collar & recessed chest core ─
    const bodyVox = [];
    const coreVox = [];
    for (let y = -7; y <= 4; y++) {
        // Taper gracefully from floating finial (-7) to broad shoulders (+3..+4)
        const rx = y <= -6 ? 0 : y <= -4 ? 1 : y <= -1 ? 2 : 3;
        const rz = y <= -5 ? 0 : y <= -2 ? 1 : 2;
        for (let x = -rx; x <= rx; x++) {
            for (let z = -rz; z <= rz; z++) {
                if (rx >= 2 && rz >= 2 && Math.abs(x) === rx && Math.abs(z) === rz) continue;
                // Glowing chest lantern niche on front (+Z)
                if (z === rz && x === 0 && y >= 0 && y <= 2) {
                    coreVox.push([x, y, z, GLOW]);
                    continue;
                }
                if (z === rz && Math.abs(x) === 1 && y >= 0 && y <= 2) {
                    bodyVox.push([x, y, z, VISOR]);
                    continue;
                }
                // Aged brass shoulder collar & finial tip
                if (y === 4 || (y === 3 && Math.abs(x) === rx)) {
                    bodyVox.push([x, y, z, Math.abs(x) === rx ? BRASS : BRASS_DK]);
                    continue;
                }
                if (y === -7) {
                    bodyVox.push([x, y, z, BRASS]);
                    continue;
                }
                const col = y >= 1 ? ALABASTER : y >= -3 ? STONE_MID : STONE_LOW;
                bodyVox.push([x, y, z, col]);
            }
        }
    }
    bodyGroup.add(buildMergedPart(bodyVox, ENTITY_VS, false));
    bodyGroup.add(buildMergedPart(coreVox, ENTITY_VS, true));

    // ── Serene porcelain mask head + gold diadem & calm optic slit ───────────
    const headGroup = new THREE.Group();
    headGroup.position.y = 7.5 * ENTITY_VS;
    bodyGroup.add(headGroup);

    const headVox = [];
    const visorVox = [];
    for (let x = -2; x <= 2; x++) {
        for (let y = -2; y <= 2; y++) {
            for (let z = -2; z <= 2; z++) {
                if (Math.abs(x) + Math.abs(y) + Math.abs(z) >= 6) continue;
                // Recessed visor slit on +Z
                if (z === 2 && Math.abs(x) <= 1 && y === 0) {
                    visorVox.push([x, y, z, GLOW]);
                    continue;
                }
                if (z === 2 && Math.abs(x) === 2 && y === 0) {
                    headVox.push([x, y, z, VISOR]);
                    continue;
                }
                // Brass crown diadem across brow
                if (y === 2 && z >= 1 && Math.abs(x) <= 1) {
                    headVox.push([x, y, z, BRASS]);
                    continue;
                }
                headVox.push([x, y, z, y <= -2 ? STONE_MID : ALABASTER]);
            }
        }
    }
    headGroup.add(buildMergedPart(headVox, ENTITY_VS, false));
    headGroup.add(buildMergedPart(visorVox, ENTITY_VS, true));

    // ── Double tilted brass astrolabe halo (counter-rotating) ────────────────
    const haloGroup = new THREE.Group();
    haloGroup.position.y = 4.6 * ENTITY_VS;
    headGroup.add(haloGroup);

    const outerRingVox = [];
    for (let i = 0; i < 16; i++) {
        const a = (i / 16) * Math.PI * 2;
        outerRingVox.push([Math.cos(a) * 4.2, 0, Math.sin(a) * 4.2, i % 4 === 0 ? GLOW : BRASS]);
    }
    const haloOuter = buildMergedPart(outerRingVox, ENTITY_VS * 0.72, true);
    haloGroup.add(haloOuter);

    const innerRingVox = [];
    for (let i = 0; i < 12; i++) {
        const a = (i / 12) * Math.PI * 2;
        innerRingVox.push([Math.cos(a) * 2.8, 0, Math.sin(a) * 2.8, GLOW_PALE]);
    }
    const haloInner = buildMergedPart(innerRingVox, ENTITY_VS * 0.56, true);
    haloInner.rotation.x = 0.28;
    haloGroup.add(haloInner);

    // ── Stepped feathered voxel wings (1 merged mesh per wing, gold-tipped) ──
    const leftWing  = new THREE.Group();
    const rightWing = new THREE.Group();
    leftWing.position.set(-3.0 * ENTITY_VS, 3.0 * ENTITY_VS, -1.2 * ENTITY_VS);
    rightWing.position.set( 3.0 * ENTITY_VS, 3.0 * ENTITY_VS, -1.2 * ENTITY_VS);

    // Sculpted arched pinion profile: [colOffsetFromRoot, minRow, maxRow]
    const WING_COLS = [
        [0, -2, 2],
        [1, -2, 3],
        [2, -1, 4],
        [3,  0, 4],
        [4,  1, 5],
        [5,  2, 5],
        [6,  3, 5],
        [7,  4, 4],
    ];
    const leftWingVox = [];
    const rightWingVox = [];
    for (const [col, rMin, rMax] of WING_COLS) {
        for (let row = rMin; row <= rMax; row++) {
            const isTip = col >= 6 || (col >= 4 && row === rMax);
            const colHex = isTip ? BRASS : (row === rMin ? STONE_MID : ALABASTER);
            const zCurve = -Math.floor(col / 3) * 0.5;
            leftWingVox.push([-(col + 0.5), row, zCurve, colHex]);
            rightWingVox.push([ (col + 0.5), row, zCurve, colHex]);
        }
    }
    leftWing.add(buildMergedPart(leftWingVox, ENTITY_VS, false));
    rightWing.add(buildMergedPart(rightWingVox, ENTITY_VS, false));
    bodyGroup.add(leftWing);
    bodyGroup.add(rightWing);

    // ── Serene celestial glide animation ─────────────────────────────────────
    root.userData.updateAnim = (t) => {
        const flap = Math.sin(t * 2.1);
        leftWing.rotation.z  = -(0.12 + flap * 0.36);
        rightWing.rotation.z =  (0.12 + flap * 0.36);
        const sweep = Math.max(0, flap) * 0.18;
        leftWing.rotation.y  =  sweep;
        rightWing.rotation.y = -sweep;

        bodyGroup.position.y = Math.max(0, -flap) * 0.04;
        bodyGroup.rotation.z = flap * 0.018;

        headGroup.rotation.y = Math.sin(t * 0.45) * 0.14;
        headGroup.rotation.z = Math.sin(t * 0.65) * 0.05;

        haloOuter.rotation.y =  t * 0.55;
        haloInner.rotation.y = -t * 0.85;
        haloGroup.position.y = 4.6 * ENTITY_VS + Math.sin(t * 1.8) * 0.22 * ENTITY_VS;
    };

    root.userData.roam = { tx: 8, tz: 8, speed: 1.5, phase: 0.0 };
    return root;
}

// ── Reaper ────────────────────────────────────────────────────────────────────
// Pro chibi-voxel design: two-tone robe depth, skull framed by oversized hood,
// asymmetric raised scythe arm, blade arc above head, two golden fangs.
export function buildReaperGroup() {
    const root = new THREE.Group();
    const bodyGroup = new THREE.Group(); // world.js controls root; bodyGroup holds all mesh
    root.add(bodyGroup);

    // Two robe tones — standard voxel trick for depth without lighting math
    const ROBE   = 0x1a0f22;   // core shadow robe
    const ROBEF  = 0x2e1840;   // front-face robe (lighter = ambient bounce)
    const TRIM   = 0x8b1c2e;   // crimson accent
    const BONE   = 0xe8e0cc;   // skull / hands
    const TOOTH  = 0xd4a820;   // golden fangs
    const EYE    = 0xff1111;   // hot red glow
    const HANDLE = 0x3a1a0a;   // very dark brown
    const BLADE  = 0xd0dce0;   // cold silver
    const BLADED = 0x8898a0;   // blade inner (darker edge = 2-tone blade form)

    // ── Robe skirt — wider at base, TRIM hem on bottom tier ──────────────────
    const SKIRT = [[5, 2, 5], [6, 2, 6], [8, 2, 7]];
    for (let i = 0; i < 3; i++) {
        const [sw, sh, sd] = SKIRT[i];
        const tier = box(sw, sh, sd, ROBE);
        tier.position.y = (-2 - i * 2) * S;
        bodyGroup.add(tier);
    }
    // Crimson hem strip on bottom tier — grounds the silhouette
    const hem = box(8, 0.8, 0.5, TRIM);
    hem.position.set(0, -7.4 * S, 3.6 * S);
    bodyGroup.add(hem);

    // ── Robe body: widened to match skirt/hood (was 5w/7h — read as a thin
    //    "pencil" waist between the wider skirt below and hood above) ─────────
    const body = box(7, 6, 4, ROBE);
    body.position.y = 1.5 * S;
    bodyGroup.add(body);
    const bodyFront = box(6, 5, 0.6, ROBEF);
    bodyFront.position.set(0, 1.8 * S, 2.3 * S);
    bodyGroup.add(bodyFront);

    // Belt — border ring + central buckle + dangling sash
    const beltF = box(5.5, 1.2, 0.6, TRIM);
    beltF.position.set(0, -0.2 * S, 2.3 * S);
    bodyGroup.add(beltF);
    const beltB = box(5.5, 1.2, 0.6, TRIM);
    beltB.position.set(0, -0.2 * S, -2.3 * S);
    bodyGroup.add(beltB);
    const beltSL = box(0.6, 1.2, 3.5, TRIM);
    beltSL.position.set(-2.8 * S, -0.2 * S, 0);
    bodyGroup.add(beltSL);
    const beltSR = box(0.6, 1.2, 3.5, TRIM);
    beltSR.position.set(2.8 * S, -0.2 * S, 0);
    bodyGroup.add(beltSR);
    // Bone belt buckle (visual anchor at center front)
    const buckle = box(1.4, 1.6, 0.9, BONE);
    buckle.position.set(0, -0.2 * S, 2.7 * S);
    bodyGroup.add(buckle);
    // Dangling sash left-of-center
    const sash = box(1, 3.5, 0.5, TRIM);
    sash.position.set(-1.2 * S, -3 * S, 2.2 * S);
    bodyGroup.add(sash);

    // ── Arms — asymmetric pose (left hangs, right raises for scythe) ──────────
    const armL = box(1.5, 3.5, 1.5, ROBE);
    armL.position.set(-3.5 * S, 2.3 * S, 0);
    bodyGroup.add(armL);
    const handL = box(1.3, 1, 1.3, BONE);
    handL.position.set(-3.5 * S, 0.3 * S, 0);
    bodyGroup.add(handL);

    const armR = box(1.5, 3, 1.5, ROBE);
    armR.position.set(3.5 * S, 3.8 * S, 0);
    bodyGroup.add(armR);
    const handR = box(1.3, 1, 1.3, BONE);
    handR.position.set(3.5 * S, 2 * S, 0);
    bodyGroup.add(handR);

    // ── Head group ────────────────────────────────────────────────────────────
    const headGroup = new THREE.Group();
    headGroup.position.y = 8.5 * S;
    bodyGroup.add(headGroup);

    // Skull — narrower (4w) than hood width (7w) so face is framed / shadowed
    const skull = box(4, 6, 3, BONE);
    skull.position.set(0, -0.5 * S, 1.2 * S);
    headGroup.add(skull);
    // Hollow cheek shadows (dark robe spots — give skull its concave personality)
    for (const cx of [-1.5, 1.5]) {
        const cheek = box(1, 1.5, 0.6, ROBE);
        cheek.position.set(cx * S, -1.3 * S, 2.8 * S);
        headGroup.add(cheek);
    }

    // Hood — wide back block (7w > skull 4w = skull visibly recessed)
    const hoodBack = box(7, 6, 5, ROBE);
    hoodBack.position.set(0, 0.5 * S, -1.2 * S);
    headGroup.add(hoodBack);
    // Hood side lips — frame face opening, give clean 3/4-view profile
    for (const sx of [-3.6 * S, 3.6 * S]) {
        const lip = box(0.8, 7, 1.5, ROBE);
        lip.position.set(sx, 0.5 * S, 0.9 * S);
        headGroup.add(lip);
    }
    // Brow overhang — casts visual shadow above the eyes
    const brow = box(6, 1.5, 2.8, ROBE);
    brow.position.set(0, 3.2 * S, 0.5 * S);
    headGroup.add(brow);

    // Hood peak — 2-step taper (was 3-step; the extra tip pushed total height
    // toward a "pencil point" silhouette without adding readable shape)
    const PEAK = [[6, 2, 4.5], [4.5, 2, 3]];
    for (let i = 0; i < PEAK.length; i++) {
        const [pw, ph, pd] = PEAK[i];
        const pk = box(pw, ph, pd, ROBE);
        pk.position.y = (4 + i * 2) * S;
        headGroup.add(pk);
    }

    // Eyes — glowing red, inset behind brow
    for (const ex of [-1.1, 1.1]) {
        const eye = box(1.4, 1.6, 0.5, EYE, true);
        eye.position.set(ex * S, 0.4 * S, 2.5 * S);
        headGroup.add(eye);
    }
    // Highlight dots
    for (const hx of [-0.5, 1.7]) {
        const hl = box(0.45, 0.45, 0.3, 0xffffff, true);
        hl.position.set(hx * S, 0.95 * S, 2.6 * S);
        headGroup.add(hl);
    }
    // Two golden fangs — much more skull personality than a single bar
    for (const tx of [-0.8, 0.8]) {
        const fang = box(0.9, 1.1, 0.5, TOOTH);
        fang.position.set(tx * S, -2.3 * S, 2.5 * S);
        headGroup.add(fang);
    }

    // ── Scythe — blade arc sweeps ABOVE the head (dramatic silhouette) ────────
    const scytheGroup = new THREE.Group();
    scytheGroup.position.set(4 * S, 3.5 * S, 0);   // right hand, raised
    // Pre-tilt: blade leans slightly outward & forward — natural carrying posture
    scytheGroup.rotation.z = -0.25;
    scytheGroup.rotation.y = 0.15;
    bodyGroup.add(scytheGroup);

    // Handle — 10 voxels, extends up and down from hand grip
    const handle = new THREE.Mesh(
        new THREE.BoxGeometry(0.9 * S, 10 * S, 0.9 * S),
        new THREE.MeshLambertMaterial({ color: HANDLE }),
    );
    scytheGroup.add(handle);

    // Blade — 8-point outer arc (clears head height for visual impact)
    const bladeMat  = new THREE.MeshLambertMaterial({ color: BLADE });
    const bladeDMat = new THREE.MeshLambertMaterial({ color: BLADED });
    const bladePts = [
        [0.0, 5.5], [0.8, 6.4], [1.8, 7.0], [2.8, 7.1],
        [3.6, 6.7], [4.2, 5.8], [4.5, 4.7], [4.4, 3.6],
    ];
    for (const [bx, by] of bladePts) {
        const bv = new THREE.Mesh(
            new THREE.BoxGeometry(1.5 * S, 1.5 * S, 0.6 * S),
            bladeMat,
        );
        bv.position.set(bx * S, by * S, 0);
        scytheGroup.add(bv);
    }
    // Inner edge (darker) — 2-tone blade gives form and depth
    const innerPts = [[0.9, 6.2], [1.9, 6.7], [2.8, 6.6], [3.6, 6.0], [4.1, 5.1]];
    for (const [bx, by] of innerPts) {
        const bv = new THREE.Mesh(
            new THREE.BoxGeometry(0.9 * S, 0.9 * S, 0.5 * S),
            bladeDMat,
        );
        bv.position.set(bx * S, by * S, 0.05 * S);
        scytheGroup.add(bv);
    }

    // ── Animation ─────────────────────────────────────────────────────────────
    root.userData.updateAnim = (t) => {
        // 1. Stately robe sway — heavy silhouette, slow and deliberate
        //    No bodyGroup.position.y: world.js float already provides hover;
        //    adding an independent bob created a double-bounce "bouncing block" feel.
        bodyGroup.rotation.z = Math.sin(t * 0.70) * 0.12;

        // 2. Head: predatory stalking — slow survey, forward stalk lean
        //    Counter-sway keeps the head visually stable as the body rocks
        //    → reads as intentional posture, not just wobbling
        headGroup.rotation.y = Math.sin(t * 0.45) * 0.18 + Math.sin(t * 1.3) * 0.05;
        headGroup.rotation.x = -0.08 + Math.sin(t * 0.55) * 0.10;
        headGroup.rotation.z = -bodyGroup.rotation.z * 0.6; // stabilise against body sway

        // 3. Scythe: wide reaping pendulum — the signature motion of death
        //    ±0.45 rad arc (was ±0.18) reads clearly in top-down view as a sweep
        scytheGroup.rotation.z = -0.35 + Math.sin(t * 1.1) * 0.45;
        scytheGroup.rotation.y =  0.15 + Math.sin(t * 1.5) * 0.08;
    };

    // Slower than angel, phase π apart — they bob out of sync in the world
    root.scale.setScalar(0.72);

    root.userData.roam = { tx: 8, tz: 6, speed: 1.0, phase: Math.PI };
    return root;
}
