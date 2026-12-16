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

// ── Reaper / Devil: Obsidian Ash Warden ───────────────────────────────────────
// Lore-aligned weathered basalt & plum-ash sentinel with swept obsidian horns,
// hollow cowl, twin ember slits, and swaying Soul Lantern (~1.35u tall, 6 merged meshes).
export function buildReaperGroup() {
    const root = new THREE.Group();
    const bodyGroup = new THREE.Group(); // world.js controls root; bodyGroup holds local sway
    root.add(bodyGroup);

    const CLOAK_DK  = 0x353145; // deep slate-plum shadow fold
    const CLOAK_MID = 0x48425c; // readable weathered basalt cloak
    const MANTLE    = 0x625870; // oxidized ash-bronze shoulder mantle
    const VOID      = 0x15111f; // deep shadowed hollow cowl interior
    const HORN_BASE = 0x64748b; // cool slate horn root
    const HORN_TIP  = 0x94a3b8; // rim-catching pale obsidian horn tip
    const IRON      = 0x475569; // wrought-iron lantern frame / staff
    const EMBER     = 0xf43f5e; // crimson-rose soul lantern glow
    const EYE_GLOW  = 0xfb7185; // calm twin rose-ember optic slits
    const ASH_MOTE  = 0x94a3b8;

    // ── Draped basalt cloak with tattered hovering hem & oxidized mantle ─────
    const bodyVox = [];
    for (let y = -7; y <= 4; y++) {
        const rx = y <= -5 ? 3 : y <= 2 ? 3 : 4;
        const rz = y <= -4 ? 2 : 2;
        for (let x = -rx; x <= rx; x++) {
            for (let z = -rz; z <= rz; z++) {
                // Hollow core on lower tattered hem; keep jagged drifting strips
                if (y <= -5) {
                    const isEdge = Math.abs(x) === rx || Math.abs(z) === rz;
                    if (!isEdge) continue;
                    const tatter = ((x * 3 + z * 5) & 3);
                    if (y === -7 && tatter !== 0) continue;
                    if (y === -6 && tatter === 3) continue;
                } else if (Math.abs(x) === rx && Math.abs(z) === rz) {
                    continue; // chamfer corners
                }
                const isMantle = y >= 3 || (y === 2 && Math.abs(x) >= 3);
                const col = isMantle ? MANTLE
                    : (z >= 1 && Math.abs(x) <= 1 ? CLOAK_MID : (y <= -4 ? CLOAK_DK : CLOAK_MID));
                bodyVox.push([x, y, z, col]);
            }
        }
    }
    // Subtle tucked left sleeve + raised right lantern-bearing shoulder
    for (let y = -2; y <= 2; y++) {
        bodyVox.push([-4, y, 0, CLOAK_DK]);
        if (y >= 0) bodyVox.push([4, y, 1, CLOAK_MID]);
    }
    bodyGroup.add(buildMergedPart(bodyVox, ENTITY_VS, false));

    // ── Hollow shadowed cowl + swept obsidian horns + calm ember optic slits ─
    const headGroup = new THREE.Group();
    headGroup.position.y = 7.2 * ENTITY_VS;
    bodyGroup.add(headGroup);

    const cowlVox = [];
    const eyeVox  = [];
    for (let x = -3; x <= 3; x++) {
        for (let y = -2; y <= 3; y++) {
            for (let z = -3; z <= 2; z++) {
                if (Math.abs(x) === 3 && Math.abs(z) >= 2) continue;
                if (y === 3 && (Math.abs(x) >= 3 || z >= 2 || z <= -3)) continue;
                // Carve recessed hollow cowl opening on front (+Z)
                if (z === 2 && Math.abs(x) <= 1 && y >= -2 && y <= 1) continue;
                if (z === 1 && Math.abs(x) <= 1 && y >= -2 && y <= 1) {
                    // Calm twin ember optic slits inside shadowed hood
                    if (y === 0 && Math.abs(x) === 1) {
                        eyeVox.push([x, y, z, EYE_GLOW]);
                    } else {
                        cowlVox.push([x, y, z, VOID]);
                    }
                    continue;
                }
                const col = (y === 2 && z >= 1) ? MANTLE : (z <= -2 ? CLOAK_DK : CLOAK_MID);
                cowlVox.push([x, y, z, col]);
            }
        }
    }
    // Swept twin obsidian horns curving outward and slightly back
    for (const side of [-1, 1]) {
        cowlVox.push([side * 3, 2, 0, HORN_BASE]);
        cowlVox.push([side * 4, 3, -1, HORN_BASE]);
        cowlVox.push([side * 5, 4, -1, HORN_TIP]);
        cowlVox.push([side * 5, 5, -2, HORN_TIP]);
    }
    headGroup.add(buildMergedPart(cowlVox, ENTITY_VS, false));
    headGroup.add(buildMergedPart(eyeVox, ENTITY_VS, true));

    // ── Wrought-iron Soul Lantern (replaces oversized cartoon scythe) ────────
    const lanternGroup = new THREE.Group();
    lanternGroup.position.set(5.2 * ENTITY_VS, 2.2 * ENTITY_VS, 1.5 * ENTITY_VS);
    bodyGroup.add(lanternGroup);

    const lanternFrameVox = [];
    const lanternCoreVox  = [];
    // Hanging chain / crook
    for (let y = 0; y <= 2; y++) lanternFrameVox.push([0, y, 0, IRON]);
    // Lantern cap & base + corner struts
    for (let x = -1; x <= 1; x++) {
        for (let z = -1; z <= 1; z++) {
            lanternFrameVox.push([x, -1, z, IRON]);
            lanternFrameVox.push([x, -4, z, IRON]);
        }
    }
    for (const cx of [-1, 1]) {
        for (const cz of [-1, 1]) {
            lanternFrameVox.push([cx, -2, cz, IRON]);
            lanternFrameVox.push([cx, -3, cz, IRON]);
        }
    }
    // Glowing crimson soul ember suspended inside the iron cage
    lanternCoreVox.push([0, -2, 0, EMBER]);
    lanternCoreVox.push([0, -3, 0, EMBER]);

    lanternGroup.add(buildMergedPart(lanternFrameVox, ENTITY_VS * 0.72, false));
    const lanternCoreMesh = buildMergedPart(lanternCoreVox, ENTITY_VS * 0.78, true);
    lanternGroup.add(lanternCoreMesh);

    // ── Orbiting drifting ash motes below tattered hem ───────────────────────
    const ashGroup = new THREE.Group();
    ashGroup.position.y = -6.2 * ENTITY_VS;
    bodyGroup.add(ashGroup);
    const ashVox = [
        [ 3.8,  0.0,  1.2, ASH_MOTE],
        [-3.5, -0.8, -1.5, ASH_MOTE],
        [ 1.2, -1.2, -3.6, EMBER],
        [-1.8,  0.5,  3.4, ASH_MOTE],
    ];
    ashGroup.add(buildMergedPart(ashVox, ENTITY_VS * 0.55, true));

    // ── Stately hovering sentinel animation ──────────────────────────────────
    root.userData.updateAnim = (t) => {
        bodyGroup.rotation.z = Math.sin(t * 0.70) * 0.08;

        headGroup.rotation.y = Math.sin(t * 0.42) * 0.16;
        headGroup.rotation.x = -0.05 + Math.sin(t * 0.55) * 0.06;
        headGroup.rotation.z = -bodyGroup.rotation.z * 0.6;

        // Gentle pendulum sway of the Soul Lantern + subtle ember breath
        lanternGroup.rotation.z = Math.sin(t * 1.25) * 0.16;
        lanternGroup.rotation.x = Math.cos(t * 0.95) * 0.10;
        const pulse = 0.88 + 0.16 * Math.sin(t * 2.6);
        lanternCoreMesh.scale.setScalar(pulse);

        ashGroup.rotation.y = -t * 0.45;
        ashGroup.position.y = -6.2 * ENTITY_VS + Math.sin(t * 1.4) * 0.3 * ENTITY_VS;
    };

    root.userData.roam = { tx: 8, tz: 6, speed: 1.0, phase: Math.PI };
    return root;
}
