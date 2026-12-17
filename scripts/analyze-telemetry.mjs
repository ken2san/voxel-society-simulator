#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { computeCohortTraitStats, computeMovementBaseline, TRAIT_KEYS } from '../sim-core/telemetry-samples.js';

function usage() {
  console.log('Usage: node scripts/analyze-telemetry.mjs <telemetry.json>');
}

const inputPath = process.argv[2];
if (!inputPath) {
  usage();
  process.exit(1);
}

const absPath = path.resolve(process.cwd(), inputPath);
if (!fs.existsSync(absPath)) {
  console.error(`[analyze-telemetry] file not found: ${absPath}`);
  process.exit(1);
}

let payload;
try {
  payload = JSON.parse(fs.readFileSync(absPath, 'utf8'));
} catch (err) {
  console.error(`[analyze-telemetry] failed to parse JSON: ${err.message}`);
  process.exit(1);
}

const meta = payload.meta || {};
const samples = Array.isArray(payload.samples) ? payload.samples : [];
const events = Array.isArray(payload.events) ? payload.events : [];

if (samples.length === 0) {
  console.log('[analyze-telemetry] no samples found in telemetry file.');
  process.exit(0);
}

const byId = new Map();
for (const s of samples) {
  if (!byId.has(s.id)) byId.set(s.id, []);
  byId.get(s.id).push(s);
}

for (const arr of byId.values()) {
  arr.sort((a, b) => a.t - b.t);
}

const stallEventsById = new Map();
for (const e of events) {
  if (!stallEventsById.has(e.id)) stallEventsById.set(e.id, []);
  stallEventsById.get(e.id).push(e);
}

function pct(v) {
  return `${(v * 100).toFixed(1)}%`;
}

function summarizeChar(id, arr) {
  const n = arr.length;
  let wanderCount = 0;
  let idleCount = 0;
  let stuckLikeCount = 0;
  let lowEnergyCount = 0;
  let lowSafetyCount = 0;
  let highMicroPauseCount = 0;
  let noMoveWindows = 0;
  let foodSeekFailCount = 0;
  let foodSeekBlockedCount = 0;
  let moveDistancePrev = arr[0]?.moveDistance || 0;
  let longNoMoveStart = null;

  for (const s of arr) {
    if (s.action === 'WANDER') wanderCount++;
    if (s.state === 'idle') idleCount++;
    if ((s.pathLen || 0) === 0 && (s.action === 'WANDER' || s.state === 'moving')) stuckLikeCount++;
    if ((s.needs?.energy || 0) <= 10) lowEnergyCount++;
    if ((s.needs?.safety || 0) <= 10) lowSafetyCount++;
    if ((s.microPause || 0) > 1.2) highMicroPauseCount++;
    if (s.foodSeekFailed) foodSeekFailCount++;
    if (s.foodSeekBlocked) foodSeekBlockedCount++;

    const moved = (s.moveDistance || 0) > moveDistancePrev;
    if (!moved) {
      if (longNoMoveStart === null) longNoMoveStart = s.t;
      if (s.t - longNoMoveStart >= 8000) {
        noMoveWindows++;
        longNoMoveStart = s.t + 1;
      }
    } else {
      longNoMoveStart = null;
      moveDistancePrev = s.moveDistance || moveDistancePrev;
    }
  }

  const stallEvents = (stallEventsById.get(id) || []).filter(e => e.kind === 'stall-detected').length;
  const recoveredEvents = (stallEventsById.get(id) || []).filter(e => e.kind === 'stall-recovered').length;

  return {
    id,
    samples: n,
    wanderRatio: wanderCount / n,
    idleRatio: idleCount / n,
    stuckLikeRatio: stuckLikeCount / n,
    lowEnergyRatio: lowEnergyCount / n,
    lowSafetyRatio: lowSafetyCount / n,
    highMicroPauseRatio: highMicroPauseCount / n,
    noMoveWindows,
    stallEvents,
    recoveredEvents,
    foodSeekFailRatio: foodSeekFailCount / n,
    foodSeekBlockedRatio: foodSeekBlockedCount / n
  };
}

const summaries = [];
for (const [id, arr] of byId.entries()) {
  summaries.push(summarizeChar(id, arr));
}

summaries.sort((a, b) => {
  const scoreA = a.stuckLikeRatio * 3 + a.lowEnergyRatio * 2 + a.noMoveWindows * 0.2 + a.stallEvents * 0.1;
  const scoreB = b.stuckLikeRatio * 3 + b.lowEnergyRatio * 2 + b.noMoveWindows * 0.2 + b.stallEvents * 0.1;
  return scoreB - scoreA;
});

console.log('=== Telemetry Summary ===');
console.log(`Duration(ms): ${meta.durationMs ?? 'unknown'}`);
console.log(`Samples: ${samples.length}`);
console.log(`Events: ${events.length}`);
if (meta.runtime) {
  console.log('Runtime parameters:');
  for (const [k, v] of Object.entries(meta.runtime)) {
    console.log(`  - ${k}: ${v}`);
  }
}
if (meta.population) {
  const p = meta.population;
  const born = Number(p.initialPopulation || 0) + Number(p.births || 0);
  console.log('Population counters:');
  console.log(`  - initialPopulation: ${Number(p.initialPopulation || 0)}`);
  console.log(`  - totalBorn: ${born}`);
  console.log(`  - births: ${Number(p.births || 0)}`);
  console.log(`  - deaths: ${Number(p.deaths || 0)}`);
  console.log(`  - deaths.starvation: ${Number(p.deathsByCause?.starvation || 0)}`);
  console.log(`  - deaths.old_age: ${Number(p.deathsByCause?.old_age || 0)}`);
  console.log(`  - deaths.unknown: ${Number(p.deathsByCause?.unknown || 0)}`);
  if (p.current?.stageCounts) {
    const st = p.current.stageCounts;
    console.log('  - stageMix.current:', `child=${st.child || 0} young=${st.young || 0} adult=${st.adult || 0} elder=${st.elder || 0}`);
  }
}

const birthEvents = events.filter(e => e && e.kind === 'birth').length;
const deathEvents = events.filter(e => e && e.kind === 'death');
const actionTransitions = [];
for (const [id, arr] of byId.entries()) {
  let prevKey = null;
  for (const s of arr) {
    const key = `${s.state || 'unknown'}|${s.action || '-'}`;
    if (prevKey !== null && key !== prevKey) {
      actionTransitions.push({ id, from: prevKey, to: key });
    }
    prevKey = key;
  }
}
const deathByCause = deathEvents.reduce((acc, e) => {
  const c = e && typeof e.cause === 'string' ? e.cause : 'unknown';
  acc[c] = (acc[c] || 0) + 1;
  return acc;
}, {});
const uniqueDeathIds = new Set(deathEvents.map(e => e.id)).size;
const duplicateDeathEvents = deathEvents.length - uniqueDeathIds;
const metaDeaths = Number(meta.population?.deaths || 0);
const metaStarvation = Number(meta.population?.deathsByCause?.starvation || 0);
const starvationEventCount = Number(deathByCause.starvation || 0);
const expectedDeathsFromPopulation = Number(meta.population?.initialPopulation || 0)
  + Number(meta.population?.births || 0)
  - Number(meta.population?.current?.alive || 0);
const actionPairs = actionTransitions.reduce((acc, e) => {
  const from = e && e.from ? e.from : 'null';
  const to = e && e.to ? e.to : 'null';
  const key = `${from} -> ${to}`;
  acc[key] = (acc[key] || 0) + 1;
  return acc;
}, {});
// births by generation
const birthsByGen = events.filter(e => e && e.kind === 'birth').reduce((acc, e) => {
  const g = Number(e.generation ?? 0);
  acc[g] = (acc[g] || 0) + 1;
  return acc;
}, {});
if (birthEvents > 0 || deathEvents.length > 0 || actionTransitions.length > 0) {
  console.log('Lifecycle events:');
  console.log(`  - birthEvents: ${birthEvents}`);
  for (const [gen, count] of Object.entries(birthsByGen).sort((a,b)=>Number(a[0])-Number(b[0]))) {
    console.log(`  - birthEvents.gen${gen}: ${count}`);
  }
  console.log(`  - deathEvents: ${deathEvents.length}`);
  for (const [cause, count] of Object.entries(deathByCause)) {
    console.log(`  - deathEvents.${cause}: ${count}`);
  }
  console.log('Telemetry consistency:');
  console.log(`  - uniqueDeadIds: ${uniqueDeathIds}`);
  console.log(`  - duplicateDeathEvents: ${duplicateDeathEvents}`);
  console.log(`  - metaDeathsVsEvents: ${metaDeaths} vs ${deathEvents.length}`);
  console.log(`  - metaStarvationVsEvents: ${metaStarvation} vs ${starvationEventCount}`);
  console.log(`  - expectedDeathsFromPopulation: ${expectedDeathsFromPopulation}`);
  if (metaDeaths !== deathEvents.length || metaDeaths !== expectedDeathsFromPopulation || metaStarvation !== starvationEventCount || duplicateDeathEvents > 0) {
    console.log('  - warning: death counts are inconsistent; inspect runtime death recording.');
  }
  console.log(`  - actionTransitions: ${actionTransitions.length}`);
  const topActionPairs = Object.entries(actionPairs)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8);
  for (const [pair, count] of topActionPairs) {
    console.log(`  - actionTransitions.${pair}: ${count}`);
  }
}

console.log('\n=== Top Suspect Characters (stuck progression) ===');
for (const s of summaries.slice(0, 10)) {
  console.log(
    [
      `id=${s.id}`,
      `wander=${pct(s.wanderRatio)}`,
      `idle=${pct(s.idleRatio)}`,
      `stuckLike=${pct(s.stuckLikeRatio)}`,
      `lowEnergy=${pct(s.lowEnergyRatio)}`,
      `lowSafety=${pct(s.lowSafetyRatio)}`,
      `foodFail=${pct(s.foodSeekFailRatio)}`,
      `foodBlocked=${pct(s.foodSeekBlockedRatio)}`,
      `microPause>${1.2}s=${pct(s.highMicroPauseRatio)}`,
      `noMoveWindows=${s.noMoveWindows}`,
      `stall=${s.stallEvents}/${s.recoveredEvents}`
    ].join(' | ')
  );
}

const global = summaries.reduce(
  (acc, s) => {
    acc.wander += s.wanderRatio;
    acc.stuck += s.stuckLikeRatio;
    acc.lowEnergy += s.lowEnergyRatio;
    acc.lowSafety += s.lowSafetyRatio;
    acc.stall += s.stallEvents;
    acc.recovered += s.recoveredEvents;
    acc.foodFail += s.foodSeekFailRatio;
    acc.foodBlocked += s.foodSeekBlockedRatio;
    return acc;
  },
  { wander: 0, stuck: 0, lowEnergy: 0, lowSafety: 0, stall: 0, recovered: 0, foodFail: 0, foodBlocked: 0 }
);

const m = Math.max(1, summaries.length);
console.log('\n=== Aggregate Risk Signals ===');
console.log(`avgWanderRatio: ${pct(global.wander / m)}`);
console.log(`avgStuckLikeRatio: ${pct(global.stuck / m)}`);
console.log(`avgLowEnergyRatio: ${pct(global.lowEnergy / m)}`);
console.log(`avgLowSafetyRatio: ${pct(global.lowSafety / m)}`);
console.log(`avgFoodSeekFailRatio: ${pct(global.foodFail / m)}`);
console.log(`avgFoodSeekBlockedRatio: ${pct(global.foodBlocked / m)}`);
console.log(`stallDetected: ${global.stall}, stallRecovered: ${global.recovered}`);

console.log('\nHint: If avgLowEnergyRatio is high and avgWanderRatio is high together, raise energy emergency threshold and reduce wander fallback pressure.');

// --- Life-stage population dynamics ---
{
  const recStart = meta.startedAt ?? samples[0].t;
  const BUCKET_SEC = 30;

  // Build fruitCount lookup from worldSamples (30s buckets, take last value in bucket)
  const worldSamples = Array.isArray(payload.worldSamples) ? payload.worldSamples : [];
  const fruitByBucket = new Map();
  for (const ws of worldSamples) {
    if (ws.fruitCount == null) continue;
    const bucketIdx = Math.floor((ws.t - recStart) / 1000 / BUCKET_SEC);
    fruitByBucket.set(bucketIdx, ws.fruitCount);
  }

  const buckets = new Map();
  for (const s of samples) {
    const sec = Math.floor((s.t - recStart) / 1000 / BUCKET_SEC);
    if (!buckets.has(sec)) buckets.set(sec, new Map());
    const byId = buckets.get(sec);
    byId.set(s.id, s.lifeStage ?? (s.isChild ? 'child' : 'adult'));
  }

  console.log('\n=== Life Stage Mix Over Time ===');
  console.log('bucket_start_s  child  young  adult  elder  dependency  fruit');
  for (const [idx, byId] of Array.from(buckets.entries()).sort((a, b) => a[0] - b[0])) {
    const counts = { child: 0, young: 0, adult: 0, elder: 0 };
    for (const st of byId.values()) {
      if (counts[st] !== undefined) counts[st] += 1;
    }
    const working = counts.young + counts.adult;
    const dependents = counts.child + counts.elder;
    const depRatio = (dependents / Math.max(1, working)).toFixed(2);
    const fruit = fruitByBucket.has(idx) ? String(fruitByBucket.get(idx)).padStart(5) : '    -';
    console.log(`  t=${String(idx * BUCKET_SEC).padStart(5)}s  ${String(counts.child).padStart(5)}  ${String(counts.young).padStart(5)}  ${String(counts.adult).padStart(5)}  ${String(counts.elder).padStart(5)}  ${depRatio}  ${fruit}`);
  }
  console.log('Hint: Rising dependency ratio means many children/elders are being supported by fewer working-age characters.');
}

// --- Age distribution over time (cohort wave detector) ---
// Groups samples into 30-second simulation-time buckets.
// Reports lifeRatio distribution (p25/median/p75) and population count.
// A narrow band that shifts uniformly is a synchronized cohort wave.
{
  if (samples.length > 0 && samples[0].lifeRatio !== undefined) {
    const recStart = meta.startedAt ?? samples[0].t;
    const BUCKET_SEC = 30;
    const buckets = new Map(); // bucket index -> { lifeRatios, ids }

    for (const s of samples) {
      const bucketIdx = Math.floor((s.t - recStart) / 1000 / BUCKET_SEC);
      if (!buckets.has(bucketIdx)) buckets.set(bucketIdx, { lifeRatios: [], ids: new Set() });
      const b = buckets.get(bucketIdx);
      b.lifeRatios.push(s.lifeRatio);
      b.ids.add(s.id);
    }

    function percentile(sorted, p) {
      const i = Math.floor(sorted.length * p);
      return sorted[Math.min(i, sorted.length - 1)];
    }

    console.log('\n=== Age Distribution Over Time (cohort wave detector) ===');
    console.log('bucket_start_s  pop  lifeRatio[p25/p50/p75]');
    const sortedBuckets = Array.from(buckets.entries()).sort((a, b) => a[0] - b[0]);
    for (const [idx, b] of sortedBuckets) {
      const tSec = idx * BUCKET_SEC;
      const sorted = b.lifeRatios.slice().sort((a, c) => a - c);
      const p25 = percentile(sorted, 0.25).toFixed(2);
      const p50 = percentile(sorted, 0.50).toFixed(2);
      const p75 = percentile(sorted, 0.75).toFixed(2);
      const pop = b.ids.size;
      const bar = '█'.repeat(pop);
      console.log(`  t=${String(tSec).padStart(5)}s  pop=${String(pop).padStart(2)}  [${p25} / ${p50} / ${p75}]  ${bar}`);
    }
    console.log('Hint: If p25-p75 band is narrow and p50 approaches 1.0 uniformly across buckets, a cohort mass-death event is imminent.');
  }
}

// --- Social network summary (ideology gap verification) ---
{
  const socialSamples = samples.filter(s => s.social);
  if (socialSamples.length > 0) {
    const byIdSocial = new Map();
    for (const s of socialSamples) {
      if (!byIdSocial.has(s.id)) byIdSocial.set(s.id, []);
      byIdSocial.get(s.id).push(s);
    }
    // Per-character: last-known avgAffinity and groupSize
    const charStats = [];
    for (const [id, arr] of byIdSocial.entries()) {
      const last = arr[arr.length - 1];
      charStats.push({
        id,
        relationshipCount: last.social.relationshipCount,
        avgAffinity: last.social.avgAffinity,
        groupSize: last.social.groupSize,
        gen: last.generation
      });
    }
    charStats.sort((a, b) => a.id - b.id);

    // group size distribution
    const gsMap = new Map();
    for (const c of charStats) {
      gsMap.set(c.groupSize, (gsMap.get(c.groupSize) || 0) + 1);
    }

    const totalAvgAffinity = charStats.reduce((s, c) => s + c.avgAffinity, 0) / Math.max(1, charStats.length);
    const totalAvgRel = charStats.reduce((s, c) => s + c.relationshipCount, 0) / Math.max(1, charStats.length);

    console.log('\n=== Social Network Summary ===');
    console.log(`avgRelationshipCount: ${totalAvgRel.toFixed(1)}`);
    console.log(`avgAffinity (all chars, last snapshot): ${totalAvgAffinity.toFixed(1)}`);
    console.log('Group size distribution (char count per group size):');
    for (const [size, count] of Array.from(gsMap.entries()).sort((a, b) => a[0] - b[0])) {
      console.log(`  groupSize=${size}: ${count} chars`);
    }
    // generation distribution at final snapshot
    const genMap = new Map();
    for (const c of charStats) {
      const g = Number(c.gen ?? 0);
      genMap.set(g, (genMap.get(g) || 0) + 1);
    }
    console.log('Generation distribution (surviving chars at final snapshot):');
    for (const [g, count] of Array.from(genMap.entries()).sort((a, b) => a[0] - b[0])) {
      console.log(`  gen${g}: ${count} chars`);
    }
    console.log('Hint: Many chars in groupSize=1 = ideological fragmentation working. Larger clusters = homogeneous community forming.');
  }
}

// --- Biology summary (fat reserve, disease, pregnancy, thermal) ---
{
  const bioSamples = samples.filter(s => s.biology);
  if (bioSamples.length > 0) {
    const recStart = meta.startedAt ?? samples[0].t;
    const BUCKET_SEC = 30;

    // Aggregate by time bucket
    const buckets = new Map();
    for (const s of bioSamples) {
      const idx = Math.floor((s.t - recStart) / 1000 / BUCKET_SEC);
      if (!buckets.has(idx)) buckets.set(idx, { fatSum: 0, infected: 0, pregnant: 0, cold: 0, total: 0 });
      const b = buckets.get(idx);
      b.fatSum   += Number(s.biology.fatReserve || 0);
      b.infected += s.biology.diseaseState === 'infected' ? 1 : 0;
      b.pregnant += s.biology.pregnant ? 1 : 0;
      b.cold     += s.biology.coldExposed ? 1 : 0;
      b.total    += 1;
    }

    console.log('\n=== Biology Over Time ===');
    console.log('bucket_start_s  pop  avgFat  infected%  pregnant%  cold%');
    for (const [idx, b] of Array.from(buckets.entries()).sort((a, b) => a[0] - b[0])) {
      const n = Math.max(1, b.total);
      console.log(
        `  t=${String(idx * BUCKET_SEC).padStart(5)}s` +
        `  pop=${String(n).padStart(3)}` +
        `  fat=${(b.fatSum / n).toFixed(1).padStart(5)}` +
        `  infect=${pct(b.infected / n).padStart(6)}` +
        `  preg=${pct(b.pregnant / n).padStart(6)}` +
        `  cold=${pct(b.cold / n).padStart(6)}`
      );
    }

    // Peak disease and pregnancy counts
    const allEvents = Array.isArray(payload.events) ? payload.events : [];
    const diseaseInfects = allEvents.filter(e => e.kind === 'disease-infected');
    const births = allEvents.filter(e => e.kind === 'birth');
    const maxInfected = Math.max(0, ...Array.from(buckets.values()).map(b => b.infected));
    console.log(`peakInfectedInAnyBucket: ${maxInfected}`);
    console.log(`totalBirthEvents: ${births.length}`);
    console.log('Hint: If avgFat stays near 0 through winter, characters may be starving before they can build reserves. Check autumn hyperphagia threshold.');
    console.log('Hint: If infect% stays above 20% persistently, spontaneous seeding rate may be too high or population density too large for SIR recovery.');
  } else {
    console.log('\n[biology] no biology samples found — run a newer sim (character.js r4b35e8c+)');
  }
}

// --- Stage 0: Cohort trait statistics (by generation) ---
{
  const profilesForTraits = [];
  for (const [id, arr] of byId.entries()) {
    const firstWithPersonality = arr.find(s => s.personality);
    if (!firstWithPersonality) continue;
    profilesForTraits.push({
      id,
      generation: arr[0]?.generation ?? 0,
      personality: firstWithPersonality.personality,
    });
  }
  const cohorts = computeCohortTraitStats(profilesForTraits);
  if (cohorts.length > 0) {
    console.log('\n=== Cohort Trait Stats (mean ± var by generation) ===');
    for (const c of cohorts) {
      const parts = TRAIT_KEYS.map(k => {
        const t = c.traits[k];
        return `${k.slice(0, 4)}=${t?.mean != null ? t.mean.toFixed(2) : '-'}(v=${t?.variance != null ? t.variance.toFixed(3) : '-'})`;
      });
      console.log(`  gen${c.generation} (n=${c.count}): ${parts.join(' | ')}`);
    }
  }
}

// --- Stage 0: Movement & Phase 1 stability baseline ---
{
  const worldSamples = Array.isArray(payload.worldSamples) ? payload.worldSamples : [];
  const durationSec = Math.max(1, Math.round((Number(meta.durationMs) || 0) / 1000));
  const mb = computeMovementBaseline({ samples, worldSamples, events, durationSec });
  console.log('\n=== Movement & Phase 1 Baseline ===');
  console.log(`  bfsCallsTotal: ${mb.bfsCallsTotal ?? '-'} | nodesExpandedPerBfsPath: ${mb.nodesExpandedPerBfsPath ?? '-'} | budgetHitRate(partialPath): ${mb.bfsBudgetHitRate != null ? pct(mb.bfsBudgetHitRate) : '-'} | noGoalRate: ${mb.bfsNoGoalRate != null ? pct(mb.bfsNoGoalRate) : '-'}`);
  console.log(`  blockedRetriesPerMin: ${mb.blockedRetriesPerMin ?? '-'} (total=${mb.blockedRetriesTotal ?? '-'}) | replansPerMin: ${mb.replansPerMin ?? '-'} (total=${mb.replansTotal ?? '-'})`);
  console.log(`  stallCount: ${mb.stallCount} | stallRecoveredCount: ${mb.stallRecoveredCount}`);
  console.log(`  reservationFailRate: ${mb.reservationFailRate != null ? pct(mb.reservationFailRate) : '-'} (${mb.reservationFails ?? '-'}/${mb.reservationAttempts ?? '-'})`);
  console.log(`  timeToFoodSec (completed): ${mb.timeToFoodSec ?? '-'} (completed=${mb.foodTripsTotal ?? '-'}, abandoned=${mb.foodTripsAbandoned ?? '-'})`);
  console.log(`  avgSpeedByStage: child=${mb.avgSpeedByStage.child ?? '-'} young=${mb.avgSpeedByStage.young ?? '-'} adult=${mb.avgSpeedByStage.adult ?? '-'} elder=${mb.avgSpeedByStage.elder ?? '-'}`);
  console.log(`  avgSpeedByNeedBand: critical=${mb.avgSpeedByNeedBand.critical ?? '-'} low=${mb.avgSpeedByNeedBand.low ?? '-'} comfortable=${mb.avgSpeedByNeedBand.comfortable ?? '-'}`);
  console.log(`  meanNearestNeighborDist: ally=${mb.meanNearestNeighborDist.ally ?? '-'} nonAlly=${mb.meanNearestNeighborDist.nonAlly ?? '-'}`);
  console.log(`  groupSpatialDispersion: ${mb.groupSpatialDispersion ?? '-'}`);
  console.log(`  pathStraightnessRatio (per segment): WANDER=${mb.pathStraightnessRatio.wander ?? '-'} (n=${mb.pathStraightnessRatio.wanderTrips}) | purposeful=${mb.pathStraightnessRatio.purposeful ?? '-'} (n=${mb.pathStraightnessRatio.purposefulTrips})`);
}
