import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import {
  buildCharacterRigAndMesh,
  createCharacterPresetDoc,
  createFurArchetypePreset,
} from '../characterMakerBuilder';
import {
  attachEquipmentToCustomModel,
} from '../heroEquipmentAttachments';
import {
  ProceduralRigController,
  createDefaultRigSettings,
  inspectModelSkeleton,
} from '../proceduralRigAnimator';
import type { CustomModelInstance } from '../gltfAssetManager';
import {
  applySculptedHandGripPose,
  collectSculptedHandTargets,
} from './handBuilder';
import { computeCharacterMakerRigSettings } from './rigSettings';

function getWorldTipOfLocalEnd(node: THREE.Object3D, lengthEstimate: number): THREE.Vector3 {
  node.updateMatrixWorld(true);
  return new THREE.Vector3(lengthEstimate, 0, 0).applyMatrix4(node.matrixWorld);
}

test('sculpted articulated hands build distinct palm, fingers, opposable thumb, and aFurCover attributes across fingers2..fingers5', () => {
  const styles: Array<['fingers2' | 'fingers3' | 'fingers4' | 'fingers5', number]> = [
    ['fingers2', 1],
    ['fingers3', 2],
    ['fingers4', 3],
    ['fingers5', 4],
  ];

  for (const [style, expectedFingers] of styles) {
    const doc = createCharacterPresetDoc('standardHumanoid');
    doc.handStyle = style;
    doc.surfaceCoat = {
      ...createFurArchetypePreset('fluffyFox'),
      intensity: 0.75,
    };

    const built = buildCharacterRigAndMesh(doc, 22, false);
    const targets = collectSculptedHandTargets(built.root);
    assert.ok(targets.right && targets.left, `${style}: missing sculpted hand targets`);
    assert.equal(
      targets.right.fingersDistals.length,
      expectedFingers,
      `${style}: expected ${expectedFingers} right distal fingers`
    );
    assert.equal(
      targets.left.fingersDistals.length,
      expectedFingers,
      `${style}: expected ${expectedFingers} left distal fingers`
    );
    assert.ok(targets.right.thumb && targets.right.thumbDistal, `${style}: expected opposable thumb`);
    assert.ok(targets.right.gripPocket && targets.left.gripPocket, `${style}: expected gripPocket markers`);

    let meshCount = 0;
    built.root.getObjectByName('RightSculptedHand')?.traverse((obj) => {
      if (obj instanceof THREE.Mesh) {
        meshCount++;
        const pos = obj.geometry.getAttribute('position');
        const norm = obj.geometry.getAttribute('normal');
        const col = obj.geometry.getAttribute('color');
        const fur = obj.geometry.getAttribute('aFurCover');
        assert.ok(pos && norm && col && fur, `${style} ${obj.name}: missing geometry attributes`);
        for (let i = 0; i < pos.count; i++) {
          assert.ok(
            Number.isFinite(pos.getX(i)) && Number.isFinite(pos.getY(i)) && Number.isFinite(pos.getZ(i)),
            `${style} ${obj.name}: non-finite vertex`
          );
        }
      }
    });
    // Palm + Thenar + (Knuckle + Prox + Distal) * expectedFingers + ThumbProx + ThumbDist
    assert.equal(
      meshCount,
      2 + expectedFingers * 3 + 2,
      `${style}: unexpected mesh count (${meshCount})`
    );
  }
});

test('hand grip wraps fingers around one side of inner grip pocket and opposable thumb from opposite side', () => {
  const doc = createCharacterPresetDoc('standardHumanoid');
  doc.handStyle = 'fingers5';
  doc.handGrip = 0;

  const built = buildCharacterRigAndMesh(doc, 24, false);
  const targets = collectSculptedHandTargets(built.root);
  assert.ok(targets.right && targets.right.gripPocket && targets.right.thumbDistal);

  const pocket = targets.right.gripPocket;
  const indexDistal = targets.right.fingersDistals[0];
  const thumbDistal = targets.right.thumbDistal;

  // Open hand (grip = 0): thumb tip is well separated from index finger tip (clear web space)
  applySculptedHandGripPose(targets, 0, 0);
  built.root.updateMatrixWorld(true);
  const openIndexTip = getWorldTipOfLocalEnd(indexDistal, 0.035);
  const openThumbTip = getWorldTipOfLocalEnd(thumbDistal, 0.032);
  const openPocketPos = pocket.getWorldPosition(new THREE.Vector3());
  const openSpan = openIndexTip.distanceTo(openThumbTip);
  assert.ok(
    openSpan > 0.065,
    `Expected clear thumb-to-index web opening when open, got ${openSpan.toFixed(4)}m`
  );

  // Natural grip (grip = 0.76): fingers and thumb close tightly around opposite sides of GripPocket
  applySculptedHandGripPose(targets, 0.76, 0.76);
  built.root.updateMatrixWorld(true);
  const gripIndexTip = getWorldTipOfLocalEnd(indexDistal, 0.035);
  const gripThumbTip = getWorldTipOfLocalEnd(thumbDistal, 0.032);
  const gripSpan = gripIndexTip.distanceTo(gripThumbTip);
  assert.ok(
    gripSpan < openSpan * 0.78,
    `Expected grip to close thumb and fingers closer (${gripSpan.toFixed(4)}m vs open ${openSpan.toFixed(4)}m)`
  );

  // Measure relative to handRoot basis: palm is -Z, fingers wrap distal (+X) & +Z, thumb opposes proximal (-X) & +Z
  const invHand = targets.right.handRoot.matrixWorld.clone().invert();
  const pocketLocal = openPocketPos.clone().applyMatrix4(invHand);
  const indexTipLocal = gripIndexTip.clone().applyMatrix4(invHand);
  const thumbTipLocal = gripThumbTip.clone().applyMatrix4(invHand);

  assert.ok(
    indexTipLocal.x > pocketLocal.x && thumbTipLocal.x < indexTipLocal.x,
    `Expected fingers on distal side (${indexTipLocal.x.toFixed(4)}) and opposable thumb on opposite proximal side (${thumbTipLocal.x.toFixed(4)}) around pocket (${pocketLocal.x.toFixed(4)})`
  );
  assert.ok(
    indexTipLocal.z > pocketLocal.z * 0.85 && thumbTipLocal.z > pocketLocal.z * 0.85,
    `Expected both tips wrapping across +palmOut (+Z) side of pocket (${pocketLocal.z.toFixed(4)})`
  );
});

test('ProceduralRigController honors defaultHandGrip and automatically engages grip during held objects and hold/attack slots', () => {
  const doc = createCharacterPresetDoc('standardHumanoid');
  doc.handStyle = 'fingers5';
  doc.handGrip = 0.05;

  const built = buildCharacterRigAndMesh(doc, 22, false);
  const holder = new THREE.Group();
  holder.add(built.root);

  const info = inspectModelSkeleton(built.root);
  const baseDefaults = createDefaultRigSettings(info, false);
  const rigSettings = computeCharacterMakerRigSettings(doc, baseDefaults, undefined, true);
  assert.equal(rigSettings.defaultHandGrip, 0.05);

  const rigCtrl = new ProceduralRigController(holder, built.root, rigSettings);
  const rightFingers = built.root.getObjectByName('RightHandFingers');
  const leftFingers = built.root.getObjectByName('LeftHandFingers');
  assert.ok(rightFingers && leftFingers);

  // Rest/idle starts open near doc.handGrip (0.05)
  for (let i = 0; i < 30; i++) rigCtrl.update(1 / 30, 'idle', 1);
  const idleOpenCurl = -rightFingers.rotation.y;
  assert.ok(idleOpenCurl < 0.15, `Expected near-open finger curl at idle with grip=0.05, got ${idleOpenCurl}`);

  // Holding an object in right hand closes right hand while leaving left hand at defaultHandGrip
  rigCtrl.setHeldHand('right');
  for (let i = 0; i < 30; i++) rigCtrl.update(1 / 30, 'idle', 1);
  const heldRightCurl = -rightFingers.rotation.y;
  const heldLeftCurl = -leftFingers.rotation.y;
  assert.ok(heldRightCurl > 0.9, `Expected strong right grip curl when holding prop, got ${heldRightCurl}`);
  assert.ok(heldLeftCurl < 0.15, `Expected left hand to remain open (${heldLeftCurl})`);

  // Releasing item and playing 'hold' or 'attack' automatically closes right hand
  rigCtrl.setHeldHand('none');
  for (let i = 0; i < 30; i++) rigCtrl.update(1 / 30, 'hold', 1);
  assert.ok(-rightFingers.rotation.y > 0.85, 'Expected hold slot to close grip');
});

test('attachEquipmentToCustomModel aligns HeroEquip_RightHandAnchor at RightHandGripPocket', () => {
  const doc = createCharacterPresetDoc('standardHumanoid');
  doc.handStyle = 'fingers5';
  doc.handGrip = 0.76;

  const built = buildCharacterRigAndMesh(doc, 22, false);
  const root = built.root;
  const info = inspectModelSkeleton(root);
  const rigSettings = computeCharacterMakerRigSettings(
    doc,
    createDefaultRigSettings(info, false),
    undefined,
    true
  );
  const rigCtrl = new ProceduralRigController(root, root, rigSettings);

  const wrapper = new THREE.Group();
  wrapper.add(root);
  wrapper.updateMatrixWorld(true);

  const heroCustom: CustomModelInstance = {
    group: wrapper,
    modelRoot: root,
    scaledRoot: root,
    mixer: null,
    proceduralRig: rigCtrl,
    rigSettings,
    clips: {},
    clipHasMotion: {},
    fallbackAction: null,
    currentSlot: 'idle',
    activeDriver: 'procedural',
    setAction: () => {},
    update: (dt: number, speed = 1) => rigCtrl.update(dt, 'idle', speed),
    applyRigSettings: () => {},
    setCustomAnimations: () => {},
    setTestOverride: () => {},
    setAnimSpeed: () => {},
    setHeadLookTarget: () => {},
    setSeatedWave: () => {},
    setHeldHand: () => {},
    setWaveOverlay: () => {},
    setDrinkEpisodeDuration: () => {},
    setRuntimeLogicPreset: () => {},
    isDrinkPropVisible: () => false,
  };

  attachEquipmentToCustomModel(heroCustom, 'celToon');
  wrapper.updateMatrixWorld(true);

  const anchor = root.getObjectByName('HeroEquip_RightHandAnchor');
  const pocket = root.getObjectByName('RightHandGripPocket');
  assert.ok(anchor && pocket, 'Expected both HeroEquip_RightHandAnchor and RightHandGripPocket');
  const dist = anchor
    .getWorldPosition(new THREE.Vector3())
    .distanceTo(pocket.getWorldPosition(new THREE.Vector3()));
  assert.ok(dist < 0.005, `Expected equipment anchor to land directly inside palm grip pocket, dist=${dist}`);
});
