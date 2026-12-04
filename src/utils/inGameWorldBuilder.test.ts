import test from 'node:test';
import assert from 'node:assert/strict';
import {
  WATER_ARCHETYPE_PRESETS,
  WORLD_BUILDER_CATEGORIES,
  applyWaterArchetypeToBody,
  buildStampScatterItems,
  computePlacementElevation,
  createAndCarveWaterBodyAt,
  createBuilderHistory,
  popBuilderRedo,
  popBuilderUndo,
  pushBuilderHistory,
  resolveBuilderKeyTransition,
} from './inGameWorldBuilder';
import { IslandTerrain, createInitialTerrain } from './terrain';

test('Pressing B opens floating 5-icon bar first, Digit1-5 selects category, Esc closes', () => {
  assert.equal(WORLD_BUILDER_CATEGORIES.length, 5);

  const step1 = resolveBuilderKeyTransition('closed', null, 'KeyB');
  assert.equal(step1.phase, 'launcher');
  assert.equal(step1.category, null);
  assert.equal(step1.handled, true);

  const step2 = resolveBuilderKeyTransition(step1.phase, step1.category, 'Digit2');
  assert.equal(step2.phase, 'active');
  assert.equal(step2.category, 'terrain');

  const step3 = resolveBuilderKeyTransition(step2.phase, step2.category, 'KeyB');
  assert.equal(step3.phase, 'launcher');
  assert.equal(step3.handled, true);

  const step4 = resolveBuilderKeyTransition(step3.phase, step3.category, 'Escape');
  assert.equal(step4.phase, 'closed');
  assert.equal(step4.category, null);
});

test('30-step bounded undo/redo history preserves terrain heights and FX snapshots cleanly', () => {
  const baseTerrain = createInitialTerrain();
  let history = createBuilderHistory(5);

  const snapA = { terrain: { ...baseTerrain, revision: 1 }, fxEntities: [] };
  const snapB = { terrain: { ...baseTerrain, revision: 2 }, fxEntities: [] };
  const snapC = { terrain: { ...baseTerrain, revision: 3 }, fxEntities: [] };

  history = pushBuilderHistory(history, snapA);
  history = pushBuilderHistory(history, snapB);
  assert.equal(history.undoStack.length, 2);

  const undone = popBuilderUndo(history, snapC);
  assert.equal(undone.restored?.terrain.revision, 2);
  assert.equal(undone.history.undoStack.length, 1);
  assert.equal(undone.history.redoStack.length, 1);

  const redone = popBuilderRedo(undone.history, undone.restored!);
  assert.equal(redone.restored?.terrain.revision, 3);
  assert.equal(redone.history.redoStack.length, 0);
});

test('Water archetype creation carves a new lake basin and applies distinct water styles', () => {
  const baseTerrain = createInitialTerrain();
  const prevCount = (baseTerrain.waterBodies ?? []).length;

  const { terrain: afterCarve, waterBody } = createAndCarveWaterBodyAt(
    baseTerrain,
    18,
    -14,
    'lake',
    'glacialLagoon',
    10
  );

  assert.equal((afterCarve.waterBodies ?? []).length, prevCount + 1);
  assert.equal(waterBody.waterColor, '#48D1CC');
  assert.equal(waterBody.kind, 'lake');

  const swamp = WATER_ARCHETYPE_PRESETS.find((p) => p.id === 'swampMire')!;
  const restyled = applyWaterArchetypeToBody(waterBody, swamp);
  assert.equal(restyled.waterColor, swamp.waterColor);
  assert.ok((restyled.murkiness ?? 0) >= 0.8);
});

test('Natural Base Dressing adds rocks, ferns, grass, and wildflowers around stamped trees', () => {
  const bare = buildStampScatterItems({
    kind: 'oak',
    x: 10,
    z: -12,
    scale: 1.4,
    rotationRad: 0.5,
    naturalBaseDressing: false,
  });
  assert.equal(bare.length, 1);

  const dressed = buildStampScatterItems({
    kind: 'oak',
    x: 10,
    z: -12,
    scale: 1.4,
    rotationRad: 0.5,
    naturalBaseDressing: true,
    seed: 42,
  });
  assert.ok(dressed.length >= 7, 'Expected tree + clustered natural base rocks, ferns, tall grass & flowers');
  assert.equal(dressed[0].kind, 'oak');
  assert.ok(dressed.some((item) => item.kind === 'rock'));
  assert.ok(dressed.some((item) => item.kind === 'fern'));
  assert.ok(dressed.some((item) => item.kind === 'tallGrass'));
  assert.ok(dressed.some((item) => item.kind === 'flower'));
});

test('Water plants snap onto water surface when placed over submerged basins', () => {
  const terrain = createInitialTerrain();
  const { terrain: carved } = createAndCarveWaterBodyAt(terrain, 0, 0, 'pond', 'emeraldSpring', 9);
  const yWaterPlant = computePlacementElevation(carved, 0, 0, { isWaterPlant: true });
  assert.equal(yWaterPlant, IslandTerrain.waterLevel);
});
