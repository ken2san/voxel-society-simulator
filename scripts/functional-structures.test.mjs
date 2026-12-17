import test from 'node:test';
import assert from 'node:assert/strict';
import { setSimulationIO, createHeadlessSimulationIO } from '../sim-core/interfaces.js';
import { computeFunctionalStructuresSummary } from '../sim-core/telemetry-samples.js';

globalThis.document = {
    body: { appendChild() {}, removeChild() {} },
    createElement() {
        return { style: {}, setAttribute() {}, appendChild() {}, addEventListener() {}, getContext() { return null; } };
    },
    getElementById() { return null; },
};

setSimulationIO(createHeadlessSimulationIO());

const world = await import('../world.js');
const { Character } = await import('../character.js');

function resetMinimalWorld() {
    globalThis.window = {
        characters: world.characters,
        simulationRunning: true,
        worldReservations: new Map(),
        energyEmergencyThreshold: 32,
        acquaintanceAffinityThreshold: 30,
        workshopEfficiencyBonus: 0.25,
        farmlandGrowthIntervalSeconds: 20,
        fruitCarryingCapacity: 400,
        currentSeasonInfo: { name: 'Summer', multiplier: 1.5, phase: 0.35 },
    };
    world.characters.length = 0;
    world.worldData.clear();
    world.resetWorldSpatialIndex();
    world.clearHouseRecords();
    world.clearFunctionalStructures();
    world.setWorldTime(100);
    // Flat 12x12 grass pad at y=1 over dirt at y=0
    for (let x = 0; x < 12; x++) {
        for (let z = 0; z < 12; z++) {
            world.addBlock(x, 0, z, world.BLOCK_TYPES.DIRT, false);
            world.addBlock(x, 1, z, world.BLOCK_TYPES.GRASS, false);
        }
    }
}

test('W1: fatigued builder does not skew neighborhood cultural building style to rest', () => {
    resetMinimalWorld();
    const builder = world.spawnCharacter({ x: 5, y: 2, z: 5 });
    const n1 = world.spawnCharacter({ x: 6, y: 2, z: 5 });
    const n2 = world.spawnCharacter({ x: 5, y: 2, z: 6 });
    const far1 = world.spawnCharacter({ x: 1, y: 2, z: 1 });
    const far2 = world.spawnCharacter({ x: 10, y: 2, z: 10 });

    // Local neighborhood is strongly social; distant colony is balanced/forage
    n1.adaptiveTendencies = { forage: -0.05, rest: -0.5, social: 0.55, explore: -0.5 };
    n2.adaptiveTendencies = { forage: -0.05, rest: -0.5, social: 0.50, explore: -0.5 };
    far1.adaptiveTendencies = { forage: 0.15, rest: -0.5, social: 0.05, explore: -0.5 };
    far2.adaptiveTendencies = { forage: 0.15, rest: -0.5, social: 0.05, explore: -0.5 };

    // Builder suffers acute heavy-labor fatigue right at completion
    builder.needs.energy = 8;
    builder.adaptiveTendencies = { forage: -0.05, rest: 0.90, social: 0.45, explore: -0.5 };
    builder.relationships.set(n1.id, 60);
    builder.relationships.set(n2.id, 60);

    globalThis.window._simTick = 10;
    const { style, cultureSnapshot } = builder._deriveCulturalBuildingStyle({ x: 5, y: 2, z: 5 });
    assert.equal(style, 'social', `expected social style despite builder fatigue, got ${style}`);
    assert.ok(cultureSnapshot.rest < 0, `expected fatigued builder rest=+0.90 to be excluded, got ${cultureSnapshot.rest}`);
});

test('Functional structure lifecycle: spacing, fruit harvest preserves farmland, footing removal prunes', () => {
    resetMinimalWorld();

    const spot1 = world.findFunctionalStructureSpot({ x: 5, y: 2, z: 5 }, 'farmland', { minSpacing: 4, sameTypeRadius: 7 });
    assert.ok(spot1, 'should find a valid open grass spot');
    const farm = world.registerFunctionalStructure(spot1.x, spot1.y, spot1.z, { type: 'farmland', builtAt: 100 });
    assert.equal(world.worldFunctionalStructures.size, 1);

    // Same-type radius blocks duplicate farmland right next to it
    const dupFarm = world.findFunctionalStructureSpot({ x: spot1.x, y: spot1.y, z: spot1.z }, 'farmland', { minSpacing: 4, sameTypeRadius: 7 });
    assert.equal(dupFarm, null, 'sameTypeRadius should prevent clumped duplicate farmland');

    // Harvesting a FRUIT block placed on top of the farmland plot must NOT delete the plot
    world.addBlock(farm.x, farm.y, farm.z, world.BLOCK_TYPES.FRUIT, false);
    assert.equal(world.worldFunctionalStructures.has(`${farm.x},${farm.y},${farm.z}`), true, 'placing FRUIT must preserve farmland');
    world.removeBlock(farm.x, farm.y, farm.z, false);
    assert.equal(world.worldFunctionalStructures.has(`${farm.x},${farm.y},${farm.z}`), true, 'fruit harvest must preserve farmland');

    // R1: placing a solid non-FRUIT block (e.g. HOUSE_WALL) on a structure tile cleanly removes it (no overlap)
    const wsOverlap = world.registerFunctionalStructure(8, 2, 8, { type: 'workshop', builtAt: 105 });
    assert.equal(world.worldFunctionalStructures.has(`${wsOverlap.x},${wsOverlap.y},${wsOverlap.z}`), true);
    world.addBlock(8, 2, 8, world.BLOCK_TYPES.HOUSE_WALL, false);
    assert.equal(world.worldFunctionalStructures.has('8,2,8'), false, 'solid block placement must prune overlapped structure');

    // Digging away the grass footing underneath MUST prune the farmland plot
    world.removeBlock(farm.x, farm.y - 1, farm.z, false);
    assert.equal(world.worldFunctionalStructures.has(`${farm.x},${farm.y},${farm.z}`), false, 'footing removal must prune farmland');

    // Workshop efficiency lookup respects radius and clears cleanly
    world.registerFunctionalStructure(4, 2, 4, { type: 'workshop', builtAt: 110 });
    const near = world.getWorkshopEfficiencyBonus(6, 5, 7);
    assert.equal(near.bonus, 0.25);
    assert.ok(near.workshop);
    const far = world.getWorkshopEfficiencyBonus(11, 11, 7);
    assert.equal(far.bonus, 0);
    assert.equal(far.workshop, null);

    world.clearFunctionalStructures();
    assert.equal(world.worldFunctionalStructures.size, 0);
});

test('Farmland tick respects seasonal slowdown and fruitCarryingCapacity', () => {
    resetMinimalWorld();
    const farm = world.registerFunctionalStructure(5, 2, 5, { type: 'farmland', builtAt: 100 });

    // Winter zero multiplier yields nothing
    globalThis.window.currentSeasonInfo = { name: 'Winter', multiplier: 0, phase: 0.9 };
    world.tickFunctionalStructures(25);
    assert.equal(farm.yieldCount, 0);

    // Summer strong multiplier yields harvestable FRUIT within carrying capacity
    globalThis.window.currentSeasonInfo = { name: 'Summer', multiplier: 1.6, phase: 0.35 };
    for (let i = 0; i < 12 && farm.yieldCount === 0; i++) {
        world.tickFunctionalStructures(25);
    }
    assert.ok(farm.yieldCount >= 1, 'farmland should produce harvestable fruit in summer');

    // Cap enforcement: when fruitCarryingCapacity is 1, no further fruit spawns
    const before = farm.yieldCount;
    globalThis.window.fruitCarryingCapacity = 1;
    for (let i = 0; i < 6; i++) world.tickFunctionalStructures(25);
    assert.equal(farm.yieldCount, before, 'farmland must respect fruitCarryingCapacity');
});

test('computeFunctionalStructuresSummary extracts emergence timings and totals', () => {
    const t0 = 1_000_000;
    const summary = computeFunctionalStructuresSummary({
        recStart: t0,
        worldSamples: [
            { t: t0, structures: { farmland: 0, workshop: 0, total: 0, farmlandYields: 0, workshopUses: 0, byDistrict: [] } },
            { t: t0 + 45_000, structures: { farmland: 1, workshop: 0, total: 1, farmlandYields: 0, workshopUses: 0, byDistrict: [{ index: 0, farmland: 1, workshop: 0, total: 1, farmlandYields: 0, workshopUses: 0 }] } },
            { t: t0 + 90_000, structures: { farmland: 2, workshop: 1, total: 3, farmlandYields: 4, workshopUses: 7, byDistrict: [{ index: 0, farmland: 2, workshop: 1, total: 3, farmlandYields: 4, workshopUses: 7 }] } },
        ],
    });
    assert.equal(summary.firstFarmlandSec, 45);
    assert.equal(summary.firstWorkshopSec, 90);
    assert.equal(summary.farmlandFinal, 2);
    assert.equal(summary.workshopFinal, 1);
    assert.equal(summary.farmlandYieldsTotal, 4);
    assert.equal(summary.workshopUsesTotal, 7);
});
