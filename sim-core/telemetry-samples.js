/**
 * telemetry-samples.js
 *
 * Shared, runtime-agnostic (zero DOM / zero Three.js) telemetry sample builders
 * and post-processing aggregators used by browser (main.js / world.js),
 * headless runner (scripts/run-sim.mjs), and CLI analyzers
 * (scripts/export-telemetry.mjs / scripts/analyze-telemetry.mjs).
 */

export const TRAIT_KEYS = [
    'bravery',
    'diligence',
    'sociality',
    'curiosity',
    'resourcefulness',
    'resilience',
];

function round2(v) {
    return Math.round((Number(v) || 0) * 100) / 100;
}

function round3(v) {
    return Math.round((Number(v) || 0) * 1000) / 1000;
}

function avg(arr) {
    if (!arr.length) return 0;
    let s = 0;
    for (let i = 0; i < arr.length; i++) s += arr[i];
    return s / arr.length;
}

/**
 * Shared raw character sample compactor used by both browser and headless
 * recorders so both emit identical per-character sample schemas.
 */
export function compactCharacterSample(sample, profiledIds = null) {
    if (!sample) return null;
    const compact = {
        t: sample.t,
        id: sample.id,
        state: sample.state,
        action: sample.action,
        mood: sample.mood,
        role: sample.role,
        groupId: sample.groupId,
        generation: Number(sample.generation || 0),
        isChild: !!sample.isChild,
        lifeStage: sample.lifeStage || (sample.isChild ? 'child' : 'adult'),
        age: round2(sample.age),
        lifespan: round2(sample.lifespan),
        lifeRatio: round2(sample.lifeRatio),
        pos: sample.pos ? {
            x: Number(sample.pos.x || 0),
            y: Number(sample.pos.y || 0),
            z: Number(sample.pos.z || 0),
        } : undefined,
        target: sample.target ? {
            x: Number(sample.target.x || 0),
            y: Number(sample.target.y || 0),
            z: Number(sample.target.z || 0),
        } : null,
        pathLen: Number(sample.pathLen || 0),
        actionCooldown: round2(sample.actionCooldown),
        microPause: round2(sample.microPause),
        blockedRetry: Number(sample.blockedRetry || 0),
        bfsFailCount: Number(sample.bfsFailCount || 0),
        moveDistance: round2(sample.moveDistance),
        nearEnemy: !!sample.nearEnemy,
        needs: sample.needs ? {
            hunger: round2(sample.needs.hunger),
            energy: round2(sample.needs.energy),
            safety: round2(sample.needs.safety),
            social: round2(sample.needs.social),
        } : undefined,
        social: sample.social ? {
            relationshipCount: Number(sample.social.relationshipCount || 0),
            avgAffinity: round2(sample.social.avgAffinity),
            groupSize: Number(sample.social.groupSize || 1),
            bondedCount: Number(sample.social.bondedCount || 0),
            allyCount: Number(sample.social.allyCount || 0),
            nearbySupport: Number(sample.social.nearbySupport || 0),
            supportScore: round2(sample.social.supportScore),
        } : undefined,
        home: sample.home ? {
            hasHome: !!sample.home.hasHome,
            distance: sample.home.distance != null ? Number(sample.home.distance) : null,
        } : undefined,
        inventory: sample.inventory ? {
            count: Number(sample.inventory.count || 0),
            hasTool: !!sample.inventory.hasTool,
            hasWood: !!sample.inventory.hasWood,
        } : undefined,
        decisionPressure: sample.decisionPressure ? {
            lowHunger: !!sample.decisionPressure.lowHunger,
            lowEnergy: !!sample.decisionPressure.lowEnergy,
            stallLike: !!sample.decisionPressure.stallLike,
        } : undefined,
        foodSeekFailed: !!sample.foodSeekFailed,
        foodSeekBlocked: !!sample.foodSeekBlocked,
    };

    if (sample.biology) {
        compact.biology = {
            fatReserve: round2(sample.biology.fatReserve),
            diseaseState: sample.biology.diseaseState || 'susceptible',
            pregnant: !!sample.biology.pregnant,
            pregnancyTimer: round2(sample.biology.pregnancyTimer),
            coldExposed: !!sample.biology.coldExposed,
            dangerSiteCount: Number(sample.biology.dangerSiteCount || 0),
        };
    }

    if (sample.movement) {
        const m = sample.movement;
        compact.movement = {
            effectiveSpeed: round3(m.effectiveSpeed),
            bfsCalls: Number(m.bfsCalls || 0),
            bfsNodesExpanded: Number(m.bfsNodesExpanded || 0),
            bfsBudgetHits: Number(m.bfsBudgetHits || 0),
            bfsPartialPaths: Number(m.bfsPartialPaths || 0),
            blockedRetries: Number(m.blockedRetries || 0),
            replans: Number(m.replans || 0),
            foodTrips: Number(m.foodTrips || 0),
            foodTripsAbandoned: Number(m.foodTripsAbandoned || 0),
            foodTripTimeSum: round2(m.foodTripTimeSum),
            wanderTrips: Number(m.wanderTrips || 0),
            wanderStraightnessSum: round3(m.wanderStraightnessSum),
            purposefulTrips: Number(m.purposefulTrips || 0),
            purposefulStraightnessSum: round3(m.purposefulStraightnessSum),
        };
    }

    const shouldAttachPersonality = sample.personality
        && (!profiledIds || !profiledIds.has(compact.id));
    if (shouldAttachPersonality) {
        compact.personality = {
            bravery: round2(sample.personality.bravery),
            diligence: round2(sample.personality.diligence),
            sociality: round2(sample.personality.sociality),
            curiosity: round2(sample.personality.curiosity),
            resourcefulness: round2(sample.personality.resourcefulness),
            resilience: round2(sample.personality.resilience),
        };
        if (profiledIds) profiledIds.add(compact.id);
    }

    return compact;
}

/**
 * Shared 1 Hz world-level sample builder used by both browser (world.js) and
 * headless (scripts/run-sim.mjs). Computes identical world/social/district/
 * movement spatial snapshots.
 */
export function buildWorldSample({
    now = Date.now(),
    worldData,
    characters = [],
    districtMode = 1,
    activeDistrictIndex = 0,
    prevDistrictState = null,
    getDistrictSummaries = null,
    getDistrictIndexForPosition = null,
    seasonInfo = null,
    reservationStats = null,
    windowConfig = null,
} = {}) {
    let fruitCount = 0;
    if (worldData && typeof worldData.forEach === 'function') {
        worldData.forEach(v => { if (v === 4) fruitCount++; });
    }

    const chars = Array.isArray(characters) ? characters : [];
    const alive = chars.filter(c => c && c.state !== 'dead');
    const groups = new Set(alive.map(c => c.groupId).filter(Boolean));
    const isolated = alive.filter(c => !c.groupId).length;

    const stageMix = { child: 0, young: 0, adult: 0, elder: 0 };
    let conflictHalfCount = 0;
    const needSum = { hunger: 0, energy: 0, safety: 0, social: 0 };
    for (const c of alive) {
        const stage = c.getLifeStage ? c.getLifeStage() : (c.isChild ? 'child' : 'adult');
        if (stageMix[stage] !== undefined) stageMix[stage] += 1;
        if (c._nearEnemy) conflictHalfCount += 1;
        needSum.hunger += c.needs?.hunger || 0;
        needSum.energy += c.needs?.energy || 0;
        needSum.safety += c.needs?.safety || 0;
        needSum.social += c.needs?.social || 0;
    }
    const nAlive = alive.length;
    const avgNeeds = nAlive > 0
        ? {
            hunger: +(needSum.hunger / nAlive).toFixed(1),
            energy: +(needSum.energy / nAlive).toFixed(1),
            safety: +(needSum.safety / nAlive).toFixed(1),
            social: +(needSum.social / nAlive).toFixed(1),
        }
        : { hunger: 0, energy: 0, safety: 0, social: 0 };

    const allyThreshold = windowConfig?.allyAffinityThreshold !== undefined ? Number(windowConfig.allyAffinityThreshold) : 60;
    const bondedThreshold = windowConfig?.bondedAffinityThreshold !== undefined ? Number(windowConfig.bondedAffinityThreshold) : 80;
    const nearbyRadius = windowConfig?.nearbySupportRadius !== undefined ? Number(windowConfig.nearbySupportRadius) : 3;

    const aliveById = new Map(alive.map(c => [String(c.id), c]));
    let relationshipTotal = 0;
    let avgAffinityTotal = 0;
    let bondedChars = 0;
    let allyChars = 0;
    let nearbyChars = 0;

    // Spatial movement baselines: nearest-neighbor distance (ally vs non-ally)
    // and group spatial dispersion around group centroid.
    let nnAllySum = 0, nnAllyCount = 0;
    let nnNonAllySum = 0, nnNonAllyCount = 0;
    const groupPositions = new Map();

    for (let i = 0; i < alive.length; i++) {
        const c = alive[i];
        const entries = c?.relationships instanceof Map ? Array.from(c.relationships.entries()) : [];
        let affinitySum = 0;
        let affinityCnt = 0;
        let hasBonded = false;
        let hasAlly = false;
        let hasNearby = false;

        for (const [otherId, rawAffinity] of entries) {
            const aff = Number(rawAffinity);
            if (!Number.isFinite(aff)) continue;
            affinitySum += aff;
            affinityCnt += 1;
            if (aff >= bondedThreshold) hasBonded = true;
            if (aff >= allyThreshold) {
                hasAlly = true;
                const other = aliveById.get(String(otherId));
                if (!hasNearby && c?.gridPos && other?.gridPos) {
                    const dist = Math.abs(c.gridPos.x - other.gridPos.x)
                        + Math.abs(c.gridPos.y - other.gridPos.y)
                        + Math.abs(c.gridPos.z - other.gridPos.z);
                    if (dist <= nearbyRadius) hasNearby = true;
                }
            }
        }
        relationshipTotal += affinityCnt;
        avgAffinityTotal += affinityCnt > 0 ? (affinitySum / affinityCnt) : 0;
        if (hasBonded) bondedChars += 1;
        if (hasAlly) allyChars += 1;
        if (hasNearby) nearbyChars += 1;

        if (c?.gridPos) {
            if (c.groupId) {
                if (!groupPositions.has(c.groupId)) groupPositions.set(c.groupId, []);
                groupPositions.get(c.groupId).push(c.gridPos);
            }
            let minAlly = Infinity;
            let minNonAlly = Infinity;
            const rels = c.relationships instanceof Map ? c.relationships : null;
            for (let j = 0; j < alive.length; j++) {
                if (i === j) continue;
                const o = alive[j];
                if (!o?.gridPos) continue;
                const d = Math.abs(c.gridPos.x - o.gridPos.x)
                    + Math.abs(c.gridPos.y - o.gridPos.y)
                    + Math.abs(c.gridPos.z - o.gridPos.z);
                const aff = rels ? Number(rels.get(o.id) ?? rels.get(String(o.id)) ?? 0) : 0;
                const isAlly = aff >= allyThreshold || (c.groupId && c.groupId === o.groupId);
                if (isAlly) {
                    if (d < minAlly) minAlly = d;
                } else {
                    if (d < minNonAlly) minNonAlly = d;
                }
            }
            if (Number.isFinite(minAlly)) { nnAllySum += minAlly; nnAllyCount += 1; }
            if (Number.isFinite(minNonAlly)) { nnNonAllySum += minNonAlly; nnNonAllyCount += 1; }
        }
    }

    let dispSum = 0;
    let dispGroups = 0;
    for (const pts of groupPositions.values()) {
        if (pts.length < 2) continue;
        let cx = 0, cy = 0, cz = 0;
        for (const p of pts) { cx += p.x; cy += p.y; cz += p.z; }
        cx /= pts.length; cy /= pts.length; cz /= pts.length;
        let gDist = 0;
        for (const p of pts) {
            gDist += Math.abs(p.x - cx) + Math.abs(p.y - cy) + Math.abs(p.z - cz);
        }
        dispSum += gDist / pts.length;
        dispGroups += 1;
    }

    const denom = Math.max(1, nAlive);
    const socialTrends = nAlive > 0
        ? {
            avgRelationships: +(relationshipTotal / denom).toFixed(2),
            avgAffinity: +(avgAffinityTotal / denom).toFixed(2),
            bondedChars,
            bondedRate: +(bondedChars / denom).toFixed(3),
            allyChars,
            alliesRate: +(allyChars / denom).toFixed(3),
            nearbySupportChars: nearbyChars,
            nearbySupportRate: +(nearbyChars / denom).toFixed(3),
        }
        : {
            avgRelationships: 0,
            avgAffinity: 0,
            bondedChars: 0,
            bondedRate: 0,
            allyChars: 0,
            alliesRate: 0,
            nearbySupportChars: 0,
            nearbySupportRate: 0,
        };

    const prevState = prevDistrictState instanceof Map ? prevDistrictState : new Map();
    const districts = typeof getDistrictSummaries === 'function'
        ? getDistrictSummaries(chars, prevState)
        : [];
    const nextDistrictState = new Map();
    for (const c of chars) {
        if (!c?.gridPos) continue;
        nextDistrictState.set(c.id, {
            districtIndex: typeof getDistrictIndexForPosition === 'function'
                ? getDistrictIndexForPosition(c.gridPos, districtMode)
                : 0,
            alive: c.state !== 'dead',
        });
    }

    const season = seasonInfo
        ? {
            name: seasonInfo.name,
            multiplier: +Math.max(0, Number(seasonInfo.multiplier || 0)).toFixed(3),
            phase: +Number(seasonInfo.phase || 0).toFixed(3),
        }
        : null;

    const movement = {
        meanNearestNeighborDistAlly: nnAllyCount > 0 ? round2(nnAllySum / nnAllyCount) : null,
        meanNearestNeighborDistNonAlly: nnNonAllyCount > 0 ? round2(nnNonAllySum / nnNonAllyCount) : null,
        groupSpatialDispersion: dispGroups > 0 ? round2(dispSum / dispGroups) : null,
        reservationAttempts: Number(reservationStats?.attempts || 0),
        reservationFails: Number(reservationStats?.fails || 0),
    };

    const sample = {
        t: now,
        fruitCount,
        season,
        pop: nAlive,
        groups: groups.size,
        isolated,
        stageMix,
        conflictPairs: Math.round(conflictHalfCount / 2),
        avgNeeds,
        socialTrends,
        movement,
        districtMode,
        activeDistrictIndex,
        activeDistrict: districts[activeDistrictIndex] ?? null,
        districts,
    };

    return { sample, nextDistrictState };
}

/**
 * Pure post-processing over characterProfiles: per-generation mean and variance
 * of all 6 heritable personality traits (closes ROADMAP Pseudo-Evolution gap).
 */
export function computeCohortTraitStats(characterProfiles = []) {
    const byGen = new Map();
    for (const p of characterProfiles) {
        if (!p || !p.personality) continue;
        const gen = Number(p.generation ?? 0);
        if (!byGen.has(gen)) byGen.set(gen, []);
        byGen.get(gen).push(p.personality);
    }

    const stats = [];
    for (const [generation, list] of [...byGen.entries()].sort((a, b) => a[0] - b[0])) {
        const traits = {};
        for (const k of TRAIT_KEYS) {
            const vals = list.map(t => Number(t?.[k])).filter(Number.isFinite);
            if (!vals.length) {
                traits[k] = { mean: null, variance: null };
                continue;
            }
            const mean = avg(vals);
            const variance = avg(vals.map(v => (v - mean) * (v - mean)));
            traits[k] = { mean: round3(mean), variance: round3(variance) };
        }
        stats.push({ generation, count: list.length, traits });
    }
    return stats;
}

/**
 * Pure post-processing computing all Stage 0 movement & Phase 1 stability
 * baselines from raw character samples, world samples, and events.
 */
export function computeMovementBaseline({ samples = [], worldSamples = [], events = [], durationSec = 0 } = {}) {
    const earliestByChar = new Map();
    const latestByChar = new Map();
    const speedByStage = { child: [], young: [], adult: [], elder: [] };
    const speedByNeedBand = { critical: [], low: [], comfortable: [] };
    let hasMovementSamples = false;

    for (const s of samples) {
        if (!s || s.id == null) continue;
        if (s.movement) hasMovementSamples = true;
        const first = earliestByChar.get(s.id);
        if (!first || s.t < first.t) earliestByChar.set(s.id, s);
        const prev = latestByChar.get(s.id);
        if (!prev || s.t >= prev.t) latestByChar.set(s.id, s);

        const spd = s.movement?.effectiveSpeed;
        if (s.state === 'moving' && Number.isFinite(spd) && spd > 0) {
            const st = s.lifeStage || (s.isChild ? 'child' : 'adult');
            if (speedByStage[st]) speedByStage[st].push(spd);
            const minNeed = Math.min(
                Number(s.needs?.hunger ?? 100),
                Number(s.needs?.energy ?? 100)
            );
            const band = minNeed <= 20 ? 'critical' : (minNeed <= 50 ? 'low' : 'comfortable');
            speedByNeedBand[band].push(spd);
        }
    }

    let bfsCalls = 0;
    let bfsNodesExpanded = 0;
    let bfsBudgetHits = 0;
    let bfsPartialPaths = 0;
    let blockedRetries = 0;
    let replans = 0;
    let foodTrips = 0;
    let foodTripsAbandoned = 0;
    let foodTripTimeSum = 0;
    let wanderTrips = 0;
    let wanderStraightnessSum = 0;
    let purposefulTrips = 0;
    let purposefulStraightnessSum = 0;

    // Use per-character deltas (latest - first) so mid-session browser recordings
    // never attribute pre-recording lifetime counts to the recording window.
    const delta = (lastM, firstM, key) => {
        const lv = Number(lastM?.[key] || 0);
        const fv = firstM && firstM !== lastM ? Number(firstM?.[key] || 0) : 0;
        return Math.max(0, lv - fv);
    };

    for (const [id, lastS] of latestByChar.entries()) {
        const m = lastS.movement;
        if (!m) continue;
        const f = earliestByChar.get(id)?.movement;
        bfsCalls += delta(m, f, 'bfsCalls');
        bfsNodesExpanded += delta(m, f, 'bfsNodesExpanded');
        bfsBudgetHits += delta(m, f, 'bfsBudgetHits');
        bfsPartialPaths += delta(m, f, 'bfsPartialPaths');
        blockedRetries += delta(m, f, 'blockedRetries');
        replans += delta(m, f, 'replans');
        foodTrips += delta(m, f, 'foodTrips');
        foodTripsAbandoned += delta(m, f, 'foodTripsAbandoned');
        foodTripTimeSum += delta(m, f, 'foodTripTimeSum');
        wanderTrips += delta(m, f, 'wanderTrips');
        wanderStraightnessSum += delta(m, f, 'wanderStraightnessSum');
        purposefulTrips += delta(m, f, 'purposefulTrips');
        purposefulStraightnessSum += delta(m, f, 'purposefulStraightnessSum');
    }

    let stallCount = 0;
    let stallRecoveredCount = 0;
    for (const e of events) {
        if (e?.kind === 'stall-detected') stallCount++;
        else if (e?.kind === 'stall-recovered') stallRecoveredCount++;
    }

    const nnAllyVals = [];
    const nnNonAllyVals = [];
    const dispVals = [];
    let firstResAttempts = null;
    let firstResFails = null;
    let lastResAttempts = 0;
    let lastResFails = 0;
    let hasWorldMovement = false;
    for (const ws of worldSamples) {
        const m = ws?.movement;
        if (!m) continue;
        hasWorldMovement = true;
        if (Number.isFinite(m.meanNearestNeighborDistAlly)) nnAllyVals.push(m.meanNearestNeighborDistAlly);
        if (Number.isFinite(m.meanNearestNeighborDistNonAlly)) nnNonAllyVals.push(m.meanNearestNeighborDistNonAlly);
        if (Number.isFinite(m.groupSpatialDispersion)) dispVals.push(m.groupSpatialDispersion);
        const att = Number(m.reservationAttempts || 0);
        const fail = Number(m.reservationFails || 0);
        if (firstResAttempts === null) {
            firstResAttempts = att;
            firstResFails = fail;
        }
        lastResAttempts = Math.max(lastResAttempts, att);
        lastResFails = Math.max(lastResFails, fail);
    }
    const reservationAttempts = hasWorldMovement
        ? (worldSamples.length > 1 ? Math.max(0, lastResAttempts - (firstResAttempts || 0)) : lastResAttempts)
        : 0;
    const reservationFails = hasWorldMovement
        ? (worldSamples.length > 1 ? Math.max(0, lastResFails - (firstResFails || 0)) : lastResFails)
        : 0;

    const durationMin = Math.max(1 / 60, (Number(durationSec) || 0) / 60);

    return {
        bfsCallsTotal: hasMovementSamples ? bfsCalls : null,
        nodesExpandedPerBfsPath: bfsCalls > 0 ? round2(bfsNodesExpanded / bfsCalls) : null,
        bfsBudgetHitRate: bfsCalls > 0 ? round3(bfsBudgetHits / bfsCalls) : null,
        bfsNoGoalRate: bfsCalls > 0 ? round3(bfsPartialPaths / bfsCalls) : null,
        partialPathRate: bfsCalls > 0 ? round3(bfsBudgetHits / bfsCalls) : null,
        blockedRetriesTotal: hasMovementSamples ? blockedRetries : null,
        blockedRetriesPerMin: hasMovementSamples ? round2(blockedRetries / durationMin) : null,
        replansTotal: hasMovementSamples ? replans : null,
        replansPerMin: hasMovementSamples ? round2(replans / durationMin) : null,
        stallCount,
        stallRecoveredCount,
        reservationAttempts: hasWorldMovement ? reservationAttempts : null,
        reservationFails: hasWorldMovement ? reservationFails : null,
        reservationFailRate: reservationAttempts > 0 ? round3(reservationFails / reservationAttempts) : null,
        foodTripsTotal: hasMovementSamples ? foodTrips : null,
        foodTripsAbandoned: hasMovementSamples ? foodTripsAbandoned : null,
        timeToFoodSec: foodTrips > 0 ? round2(foodTripTimeSum / foodTrips) : null,
        avgSpeedByStage: {
            child: speedByStage.child.length ? round3(avg(speedByStage.child)) : null,
            young: speedByStage.young.length ? round3(avg(speedByStage.young)) : null,
            adult: speedByStage.adult.length ? round3(avg(speedByStage.adult)) : null,
            elder: speedByStage.elder.length ? round3(avg(speedByStage.elder)) : null,
        },
        avgSpeedByNeedBand: {
            critical: speedByNeedBand.critical.length ? round3(avg(speedByNeedBand.critical)) : null,
            low: speedByNeedBand.low.length ? round3(avg(speedByNeedBand.low)) : null,
            comfortable: speedByNeedBand.comfortable.length ? round3(avg(speedByNeedBand.comfortable)) : null,
        },
        meanNearestNeighborDist: {
            ally: nnAllyVals.length ? round2(avg(nnAllyVals)) : null,
            nonAlly: nnNonAllyVals.length ? round2(avg(nnNonAllyVals)) : null,
        },
        groupSpatialDispersion: dispVals.length ? round2(avg(dispVals)) : null,
        pathStraightnessRatio: {
            wander: wanderTrips > 0 ? round3(wanderStraightnessSum / wanderTrips) : null,
            purposeful: purposefulTrips > 0 ? round3(purposefulStraightnessSum / purposefulTrips) : null,
            wanderTrips,
            purposefulTrips,
        },
    };
}
