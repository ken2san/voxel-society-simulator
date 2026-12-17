/**
 * special-entities.js
 *
 * Builds warm, handmade chibi voxel "angel" (from sandbox/voxelchar01.html)
 * and "reaper" (from sandbox/voxelchar02.html) Three.Group objects sized
 * harmoniously with the voxel golems (~1.35 units tall) using merged
 * buildVoxelGeometry() meshes.
 *
 * Both groups expose:
 *   group.userData.updateAnim(worldTime) — per-frame visual animation hook
 *   group.userData.roam                  — { tx, tz, speed, phase } mutable by world.js
 *
 * Angel appears when child count ≥ threshold (default 10).
 * Reaper appears when elder count ≥ threshold (default 10).
 */

import * as THREE from 'three';
import { buildVoxelGeometry } from './voxel-geometry.js';

const ANGEL_VS  = 0.056; // compact chibi scale: total height ~1.35u (matches golems)
const REAPER_VS = 0.056; // compact chibi scale: total height ~1.35u (matches golems)

function buildMergedPart(coords, voxelSize, unlit = false) {
    const scaled = coords.map(([x, y, z, color]) => ({
        x: x * voxelSize,
        y: y * voxelSize,
        z: z * voxelSize,
        color,
    }));
    const geo = buildVoxelGeometry(scaled, voxelSize * 0.97);
    const mat = unlit
        ? new THREE.MeshBasicMaterial({ vertexColors: true })
        : new THREE.MeshLambertMaterial({ vertexColors: true });
    return new THREE.Mesh(geo, mat);
}

// ── Angel: Warm Chibi Fairy Angel (Ref: sandbox/voxelchar01.html) ─────────────
// Warm orange hair bob, red ribbon headband, peach face with rosy cheeks,
// ruffled white bell dress, floating golden voxel halo, flapping white wings,
// and cute swaying sleeves & dangling feet (~1.35u tall, 8 merged meshes).
export function buildAngelGroup() {
    const root = new THREE.Group();
    const bodyGroup = new THREE.Group(); // world.js controls root.position; bodyGroup holds local hover/sway
    root.add(bodyGroup);

    const HAIR      = 0xf08c3a; // warm honey-orange bob (saturated for ACES)
    const HAIR_SHD  = 0xd47126; // warm shadow hair strand
    const SKIN      = 0xffdcb6; // soft warm peach
    const EYE       = 0x7a1212; // warm dark crimson eyes
    const CHEEK     = 0xff9eab; // rosy pink cheeks
    const DRESS     = 0xfffdf8; // warm cream-white dress
    const DRESS_SHD = 0xeee9e0; // soft warm ruffle shade
    const RIBBON    = 0xd6485b; // cherry-rose ribbon
    const HALO      = 0xf5b800; // rich warm gold halo (avoids pale shift under ACES)
    const HALO_HI   = 0xffe042; // golden highlight

    // ── Cohesive Ruffled Bell Dress & Bodice (fixes sandbox ring gaps) ────────
    // Spans y = -6..+2 (9 voxels tall; solid core + flared bell tiers)
    const bodyVox = [];
    for (let y = -6; y <= 2; y++) {
        // Bell silhouette: widest at hem (y=-6..-5), tapers to waist/chest (y=0..2)
        const r = y <= -5 ? 4.3 : y <= -3 ? 3.5 : y <= -1 ? 2.6 : 2.1;
        const maxC = Math.ceil(r);
        for (let x = -maxC; x <= maxC; x++) {
            for (let z = -maxC; z <= maxC; z++) {
                const d = Math.sqrt(x * x + z * z);
                if (d > r) continue;
                // Gentle scalloped ruffle edge at bottom hem
                if (y === -6 && d > r - 0.85 && ((x + z) & 1) !== 0) continue;
                const isRuffleBand = (y === -5 || y === -3) && d > r - 1.1;
                const col = isRuffleBand ? DRESS : (y === -6 || y === -4 ? DRESS_SHD : DRESS);
                bodyVox.push([x, y, z, col]);
            }
        }
    }
    // Warm crimson sash ribbon at waist
    for (let x = -2; x <= 2; x++) {
        for (let z = -2; z <= 2; z++) {
            if (Math.abs(x) === 2 || Math.abs(z) === 2) {
                bodyVox.push([x, 0, z, RIBBON]);
            }
        }
    }
    bodyGroup.add(buildMergedPart(bodyVox, ANGEL_VS, false));

    // ── Cute Articulated Sleeves & Hands ──────────────────────────────────────
    const leftArm = new THREE.Group();
    const rightArm = new THREE.Group();
    leftArm.position.set(-2.6 * ANGEL_VS, 1.4 * ANGEL_VS, 0.2 * ANGEL_VS);
    rightArm.position.set( 2.6 * ANGEL_VS, 1.4 * ANGEL_VS, 0.2 * ANGEL_VS);
    const armVoxL = [
        [0, 0, 0, DRESS], [-1, -1, 0, DRESS], [0, -1, 0, DRESS_SHD],
        [-1, -2, 0.4, SKIN],
    ];
    const armVoxR = [
        [0, 0, 0, DRESS], [ 1, -1, 0, DRESS], [0, -1, 0, DRESS_SHD],
        [ 1, -2, 0.4, SKIN],
    ];
    leftArm.add(buildMergedPart(armVoxL, ANGEL_VS, false));
    rightArm.add(buildMergedPart(armVoxR, ANGEL_VS, false));
    bodyGroup.add(leftArm);
    bodyGroup.add(rightArm);

    // ── Dangling Little Feet (connected cleanly beneath dress hem) ────────────
    const feetGroup = new THREE.Group();
    feetGroup.position.set(0, -6.2 * ANGEL_VS, 0);
    const feetVox = [
        [-1.3, -0.5, 0.2, SKIN], [-1.3, -1.5, 0.3, SKIN],
        [ 1.3, -0.5, 0.2, SKIN], [ 1.3, -1.5, 0.3, SKIN],
    ];
    feetGroup.add(buildMergedPart(feetVox, ANGEL_VS, false));
    bodyGroup.add(feetGroup);

    // ── Big Warm Chibi Head, Orange Hair Bob, Ribbon, Rosy Face ───────────────
    const headGroup = new THREE.Group();
    headGroup.position.y = 6.4 * ANGEL_VS;
    bodyGroup.add(headGroup);

    const headVox = [];
    const faceOccupied = new Set();
    const key3 = (x, y, z) => `${x},${y},${z}`;

    // Rounded chibi face sphere (r < 3.65)
    for (let x = -3; x <= 3; x++) {
        for (let y = -3; y <= 3; y++) {
            for (let z = -3; z <= 3; z++) {
                const d = Math.sqrt(x * x + y * y + z * z);
                if (d >= 3.65) continue;
                headVox.push([x, y, z, SKIN]);
                faceOccupied.add(key3(x, y, z));
            }
        }
    }
    // Crisp dark-red pixel eyes & rosy cheeks flush on front face
    headVox.push([-1.5,  0.2, 3.1, EYE], [-1.5, -0.6, 3.1, EYE]);
    headVox.push([ 1.5,  0.2, 3.1, EYE], [ 1.5, -0.6, 3.1, EYE]);
    headVox.push([-2.5, -1.2, 2.8, CHEEK], [2.5, -1.2, 2.8, CHEEK]);

    // Warm orange bob hair shell wrapping back, top, sides, and cute bangs
    for (let x = -4; x <= 4; x++) {
        for (let y = -3; y <= 4; y++) {
            for (let z = -4; z <= 4; z++) {
                const d = Math.sqrt(x * x + (y - 0.5) * (y - 0.5) + z * z);
                if (d < 3.4 || d >= 4.75) continue;
                // Keep front face open (z > 1, y <= 1, |x| <= 2)
                if (z > 1 && y <= 1 && Math.abs(x) <= 2) continue;
                if (faceOccupied.has(key3(x, y, z))) continue;
                // Cherry ribbon headband across crown
                const isRibbon = (y === 3 && Math.abs(z) <= 1 && Math.abs(x) <= 4);
                const col = isRibbon ? RIBBON : (y <= -2 ? HAIR_SHD : HAIR);
                headVox.push([x, y, z, col]);
            }
        }
    }
    // Cute side ribbon bow on right temple + soft front bangs fringe
    headVox.push([4.2, 3.2, 0.5, RIBBON], [4.5, 2.6, 0.5, RIBBON]);
    headVox.push([-2, 2, 3.3, HAIR], [-1, 2, 3.4, HAIR], [0, 2, 3.4, HAIR], [1, 2, 3.4, HAIR], [2, 2, 3.3, HAIR]);
    headVox.push([-2, 1, 3.2, HAIR], [2, 1, 3.2, HAIR]);
    headGroup.add(buildMergedPart(headVox, ANGEL_VS, false));

    // ── Floating Golden Voxel Halo (unlit warm gold) ──────────────────────────
    const haloGroup = new THREE.Group();
    haloGroup.position.y = 6.2 * ANGEL_VS;
    headGroup.add(haloGroup);

    const haloVox = [];
    for (let i = 0; i < 16; i++) {
        const a = (i / 16) * Math.PI * 2;
        haloVox.push([Math.cos(a) * 3.8, 0, Math.sin(a) * 3.8, i % 4 === 0 ? HALO_HI : HALO]);
    }
    haloGroup.add(buildMergedPart(haloVox, ANGEL_VS * 0.82, true));

    // ── Broad Feathered White Voxel Wings (articulated for real wingbeats) ───
    const leftWing  = new THREE.Group();
    const rightWing = new THREE.Group();
    leftWing.position.set(-2.0 * ANGEL_VS, 0.8 * ANGEL_VS, -2.0 * ANGEL_VS);
    rightWing.position.set( 2.0 * ANGEL_VS, 0.8 * ANGEL_VS, -2.0 * ANGEL_VS);

    // Classic cute feathery voxel wing profile: [colOut, minRow, maxRow]
    const WING_COLS = [
        [0, -2, 2],
        [1, -2, 3],
        [2, -1, 3],
        [3, -1, 4],
        [4,  0, 4],
        [5,  1, 4],
        [6,  2, 3],
    ];
    const leftWingVox = [];
    const rightWingVox = [];
    for (const [col, rMin, rMax] of WING_COLS) {
        for (let row = rMin; row <= rMax; row++) {
            const zCurve = -Math.floor(col / 2) * 0.5;
            const colHex = row === rMin ? DRESS_SHD : DRESS;
            leftWingVox.push([-(col + 0.5), row, zCurve, colHex]);
            rightWingVox.push([ (col + 0.5), row, zCurve, colHex]);
        }
    }
    leftWing.add(buildMergedPart(leftWingVox, ANGEL_VS, false));
    rightWing.add(buildMergedPart(rightWingVox, ANGEL_VS, false));
    bodyGroup.add(leftWing);
    bodyGroup.add(rightWing);

    // ── Graceful Wingbeat & Floating Sway Animation (visual only) ─────────────
    root.userData.updateAnim = (t) => {
        // Energetic, soft wingbeats with natural downstroke lift
        const beat = Math.sin(t * 4.2);
        const beatLag = Math.sin(t * 4.2 - 0.55);
        leftWing.rotation.y  =  0.32 + beat * 0.52;
        rightWing.rotation.y = -0.32 - beat * 0.52;
        leftWing.rotation.z  = -(0.06 + beatLag * 0.22);
        rightWing.rotation.z =  (0.06 + beatLag * 0.22);

        // Gentle vertical buoyancy in sync with downstroke + playful banking tilt
        bodyGroup.position.y = Math.max(0, -beat) * 0.055;
        bodyGroup.rotation.z = Math.sin(t * 1.1) * 0.07;
        bodyGroup.rotation.x = 0.08 + Math.sin(t * 2.1) * 0.04;

        // Curious head tilt & soft look-around
        headGroup.rotation.y = Math.sin(t * 0.65) * 0.16;
        headGroup.rotation.z = Math.cos(t * 1.1) * 0.08;
        headGroup.rotation.x = -0.04 + Math.sin(t * 1.6) * 0.04;

        // Sleeves & dangling feet trail the hover motion gently
        leftArm.rotation.z  =  0.14 + Math.sin(t * 2.4) * 0.12;
        rightArm.rotation.z = -0.14 - Math.sin(t * 2.4) * 0.12;
        feetGroup.rotation.x = 0.12 + Math.sin(t * 2.8) * 0.18;

        // Halo gently bobs & spins
        haloGroup.rotation.y = t * 0.7;
        haloGroup.position.y = 6.2 * ANGEL_VS + Math.sin(t * 2.4) * 0.35 * ANGEL_VS;
    };

    root.userData.roam = { tx: 8, tz: 8, speed: 1.5, phase: 0.0 };
    return root;
}

// ── Reaper: Warm Chibi Hooded Reaper + Curved Scythe (Ref: voxelchar02.html) ──
// Compact chibi proportions (~1.35u tall), peaked dark-charcoal hood framing
// a bright bone skull with glowing red eyes & gold teeth, cozy flared cloak
// with bold crimson sash belt, swaying tattered hem, and a curved silver scythe
// held cleanly out to the right side (6 merged meshes).
export function buildReaperGroup() {
    const root = new THREE.Group();
    const bodyGroup = new THREE.Group(); // world.js controls root; bodyGroup holds local sway
    root.add(bodyGroup);

    const ROBE      = 0x2c282e; // warm deep charcoal robe (reads dark without crushing)
    const ROBE_HI   = 0x3c3640; // soft warm charcoal highlight for facet readability
    const ROBE_DK   = 0x1e1b20; // inner hood shadow & nose cavity
    const BONE      = 0xf2ede4; // warm ivory skull & hands
    const EYE       = 0xe01010; // rich glowing crimson eyes (avoids pink wash under ACES)
    const TOOTH     = 0xe5b82e; // warm gold teeth (from voxelchar02.html)
    const BELT      = 0xc43232; // bold crimson waist sash
    const BELT_SHD  = 0x9c2424; // sash fold shadow
    const HANDLE    = 0x6e352c; // warm dark-reddish wooden scythe handle
    const BLADE     = 0xdce2ea; // bright curved silver blade
    const BLADE_EDG = 0x9aa5b4; // blade bevel edge

    // ── Cozy Flared Cloak Torso + Bold Crimson Sash Belt ──────────────────────
    const bodyVox = [];
    for (let y = -5; y <= 2; y++) {
        // Gentle bell flare from shoulders (+2) down toward hem (-5)
        const rx = y <= -3 ? 4 : 3;
        const rz = y <= -3 ? 3 : 2;
        for (let x = -rx; x <= rx; x++) {
            for (let z = -rz; z <= rz; z++) {
                if (Math.abs(x) === rx && Math.abs(z) === rz) continue;
                const isFrontCenter = z === rz && Math.abs(x) <= 1;
                const col = isFrontCenter ? ROBE_HI : ROBE;
                bodyVox.push([x, y, z, col]);
            }
        }
    }
    // Bold crimson belt wrap around waist (y = -2..-1) + hanging sash tie
    for (let x = -4; x <= 4; x++) {
        for (let z = -3; z <= 3; z++) {
            if (Math.abs(x) === 4 && Math.abs(z) === 3) continue;
            if (Math.abs(x) === 4 || Math.abs(z) === 3) {
                bodyVox.push([x, -2, z, BELT]);
                if (Math.abs(z) === 3 && Math.abs(x) <= 3) bodyVox.push([x, -1, z, BELT_SHD]);
            }
        }
    }
    // Hanging crimson sash tail on front-left
    for (let y = -5; y <= -3; y++) {
        bodyVox.push([-2, y, 3, BELT], [-1, y, 3, BELT_SHD]);
    }
    bodyGroup.add(buildMergedPart(bodyVox, REAPER_VS, false));

    // ── Articulated Billowing Tattered Lower Cloak Hem ────────────────────────
    const hemGroup = new THREE.Group();
    hemGroup.position.set(0, -5.5 * REAPER_VS, 0);
    const hemVox = [];
    for (let x = -4; x <= 4; x++) {
        for (let z = -3; z <= 3; z++) {
            const isRim = Math.abs(x) === 4 || Math.abs(z) === 3;
            if (!isRim) continue;
            if (Math.abs(x) === 4 && Math.abs(z) === 3) continue;
            const pattern = ((x * 5 + z * 3) & 3);
            hemVox.push([x, 0, z, ROBE]);
            if (pattern !== 1) hemVox.push([x, -1, z, ROBE_DK]);
            if (pattern === 0) hemVox.push([x, -2, z, ROBE_DK]);
        }
    }
    hemGroup.add(buildMergedPart(hemVox, REAPER_VS, false));
    bodyGroup.add(hemGroup);

    // ── Peaked Hood + Warm Bone Skull Face + Glowing Red Eyes + Gold Teeth ────
    const headGroup = new THREE.Group();
    headGroup.position.y = 6.2 * REAPER_VS;
    bodyGroup.add(headGroup);

    const headVox = [];
    const eyeVox  = [];

    // Bone skull face inside hood (x=-3..3, y=-3..2, z=-1..2)
    for (let x = -3; x <= 3; x++) {
        for (let y = -3; y <= 2; y++) {
            for (let z = -1; z <= 2; z++) {
                if (z === 2) {
                    // Recessed glowing red eyes
                    if ((x === -2 || x === -1 || x === 1 || x === 2) && (y === 0 || y === 1)) {
                        eyeVox.push([x, y, z - 0.5, EYE]);
                        continue;
                    }
                    // Dark triangular nose cavity
                    if (x === 0 && y === -1) {
                        headVox.push([x, y, z - 0.4, ROBE_DK]);
                        continue;
                    }
                    // Charming alternating gold teeth row along bottom jaw
                    if (y === -3 && (x === -2 || x === 0 || x === 2)) {
                        headVox.push([x, y, z, TOOTH]);
                        continue;
                    }
                }
                headVox.push([x, y, z, BONE]);
            }
        }
    }

    // Thick peaked charcoal hood framing the skull (matches voxelchar02.html)
    for (let x = -4; x <= 4; x++) {
        for (let y = -3; y <= 3; y++) {
            for (let z = -3; z <= 3; z++) {
                // Keep front skull opening hollowed out
                if (Math.abs(x) <= 3 && y >= -3 && y <= 2 && z >= -1) continue;
                if (Math.abs(x) === 4 && Math.abs(z) === 3) continue;
                const isRim = z === 3 || y === 3;
                headVox.push([x, y, z, isRim ? ROBE_HI : ROBE]);
            }
        }
    }
    // Peaked hood tip stepping inward and gently curving back (y = 4..6)
    for (let step = 0; step < 3; step++) {
        const y = 4 + step;
        const rx = 3 - step;
        const zCenter = -step * 0.6;
        for (let x = -rx; x <= rx; x++) {
            for (let z = -2; z <= 2 - step; z++) {
                headVox.push([x, y, z + zCenter * 0.5, step === 2 ? ROBE_HI : ROBE]);
            }
        }
    }

    headGroup.add(buildMergedPart(headVox, REAPER_VS, false));
    headGroup.add(buildMergedPart(eyeVox, REAPER_VS, true));

    // ── Left Arm (sleeve + tiny bone hand) ────────────────────────────────────
    const leftArm = new THREE.Group();
    leftArm.position.set(-4.2 * REAPER_VS, 1.4 * REAPER_VS, 0.2 * REAPER_VS);
    const leftArmVox = [
        [0, 0, 0, ROBE_HI], [0, -1, 0, ROBE], [0, -2, 0, ROBE],
        [0, -3, 0.5, BONE], [0, -4, 0.8, BONE],
    ];
    leftArm.add(buildMergedPart(leftArmVox, REAPER_VS, false));
    bodyGroup.add(leftArm);

    // ── Right Arm + Side-Held Curved Silver Scythe (clear iconic silhouette!) ─
    const scytheArm = new THREE.Group();
    scytheArm.position.set(4.2 * REAPER_VS, 1.4 * REAPER_VS, 0.6 * REAPER_VS);
    const scytheArmVox = [
        // Sleeve + bone hand gripping shaft
        [0, 0, 0, ROBE_HI], [0, -1, 0, ROBE], [0, -2, 0.5, ROBE],
        [0, -3, 1.0, BONE], [0, -3, 1.8, BONE],
    ];
    // Warm wooden scythe shaft held cleanly outside right side (x=+1.5, z=+1.8)
    for (let y = -9; y <= 10; y++) {
        scytheArmVox.push([1.5, y, 1.8, HANDLE]);
    }
    // Iconic crescent curved silver scythe blade arcing OUTWARD (+X) so it
    // never blocks the skull and reads unmistakably from every camera angle!
    const BLADE_ARC = [
        [2.5, 10, BLADE], [3.5, 10, BLADE], [4.5, 10, BLADE],
        [2.5,  9, BLADE_EDG], [3.5,  9, BLADE], [4.5,  9, BLADE], [5.5,  9, BLADE],
        [5.5,  8, BLADE_EDG], [6.5,  8, BLADE],
        [6.5,  7, BLADE_EDG], [7.5,  7, BLADE],
        [7.5,  6, BLADE_EDG], [7.5,  5, BLADE],
        [7.5,  4, BLADE_EDG],
    ];
    for (const [bx, by, col] of BLADE_ARC) {
        scytheArmVox.push([bx, by, 1.8, col]);
    }
    scytheArm.add(buildMergedPart(scytheArmVox, REAPER_VS, false));
    bodyGroup.add(scytheArm);

    // ── Ghostly Floating Sway, Billowing Hem & Scythe Motion (visual only) ────
    root.userData.updateAnim = (t) => {
        // Weightless side-to-side cloak drift & subtle forward lean
        const sway = Math.sin(t * 1.15);
        bodyGroup.rotation.z = sway * 0.09;
        bodyGroup.rotation.x = 0.06 + Math.sin(t * 1.8) * 0.05;

        // Tattered hem trails out of phase like fabric floating in air
        hemGroup.rotation.z = -sway * 0.14 + Math.sin(t * 1.15 - 0.9) * 0.10;
        hemGroup.rotation.x = Math.sin(t * 2.1 - 0.7) * 0.10;

        // Head counter-tilts & slowly scans the village
        headGroup.rotation.y = Math.sin(t * 0.55) * 0.22;
        headGroup.rotation.z = -sway * 0.07;
        headGroup.rotation.x = -0.04 + Math.sin(t * 0.9) * 0.06;

        // Articulated scythe arm performs a slow, deliberate reaping sway
        scytheArm.rotation.x = -0.12 + Math.sin(t * 1.7) * 0.22;
        scytheArm.rotation.z = -0.06 + Math.cos(t * 1.15) * 0.08;

        // Left bone hand drifts gently out of phase
        leftArm.rotation.x = Math.sin(t * 1.7 + 1.4) * 0.18;
        leftArm.rotation.z = 0.08 + sway * 0.08;
    };

    root.userData.roam = { tx: 8, tz: 6, speed: 1.0, phase: Math.PI };
    return root;
}
