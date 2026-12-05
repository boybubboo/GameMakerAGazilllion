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
  computeForearmWristPull,
  FOREARM_WRIST_TIP_SCALE,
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
    // Unified Palm (with integrated thumb ball & metacarpal cushion) + (Prox + Distal) * expectedFingers + ThumbProx + ThumbDist
    assert.equal(
      meshCount,
      1 + expectedFingers * 2 + 2,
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

function measureRingRadialExtent(
  pos: THREE.BufferAttribute,
  minX: number,
  maxX: number
): { maxAbsY: number; maxAbsZ: number; count: number } {
  let maxAbsY = 0;
  let maxAbsZ = 0;
  let count = 0;
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i);
    if (x >= minX && x <= maxX) {
      maxAbsY = Math.max(maxAbsY, Math.abs(pos.getY(i)));
      maxAbsZ = Math.max(maxAbsZ, Math.abs(pos.getZ(i)));
      count++;
    }
  }
  return { maxAbsY, maxAbsZ, count };
}

test('wrist fusion ring matches forearm circular radius on all sides, and thumb tapers slimmer at hand root and fatter distally', () => {
  const doc = createCharacterPresetDoc('standardHumanoid');
  doc.handStyle = 'fingers5';
  const built = buildCharacterRigAndMesh(doc, 22, false);

  const palmMesh = built.root.getObjectByName('RightHandPalm') as THREE.Mesh | undefined;
  const thumbProx = built.root.getObjectByName('RightThumbProxMesh') as THREE.Mesh | undefined;
  const thumbDist = built.root.getObjectByName('RightThumbDistMesh') as THREE.Mesh | undefined;
  assert.ok(palmMesh && thumbProx && thumbDist, 'Expected RightHandPalm, RightThumbProxMesh, RightThumbDistMesh');

  const palmPos = palmMesh.geometry.getAttribute('position') as THREE.BufferAttribute;
  const wristR = doc.lowerArm.endRadius;
  const wristX = -computeForearmWristPull(wristR);
  const expectedWristTipR = wristR * FOREARM_WRIST_TIP_SCALE;

  // At the wrist join plane (x = wristX), palm base must match the circular forearm tip on both Y and Z sides
  const wristJoinRing = measureRingRadialExtent(palmPos, wristX - 0.002, wristX + 0.002);
  const midPalm = measureRingRadialExtent(palmPos, 0.032, 0.06);
  assert.ok(wristJoinRing.count > 0 && midPalm.count > 0);
  assert.ok(
    Math.abs(wristJoinRing.maxAbsY - expectedWristTipR) < 0.002 &&
      Math.abs(wristJoinRing.maxAbsZ - expectedWristTipR) < 0.002,
    `Expected circular wrist match ~${expectedWristTipR.toFixed(4)} on Y (${wristJoinRing.maxAbsY.toFixed(4)}) and Z (${wristJoinRing.maxAbsZ.toFixed(4)})`
  );
  assert.ok(
    midPalm.maxAbsY > wristJoinRing.maxAbsY * 1.15,
    `Expected mid-palm (${midPalm.maxAbsY.toFixed(4)}) to curve smoothly wider than wrist (${wristJoinRing.maxAbsY.toFixed(4)})`
  );

  const thumbProxPos = thumbProx.geometry.getAttribute('position') as THREE.BufferAttribute;
  const thumbDistPos = thumbDist.geometry.getAttribute('position') as THREE.BufferAttribute;
  const rootSlice = measureRingRadialExtent(thumbProxPos, -0.004, 0.005);
  const distalPad = measureRingRadialExtent(thumbDistPos, 0.01, 0.025);
  assert.ok(rootSlice.count > 0 && distalPad.count > 0);
  assert.ok(
    distalPad.maxAbsY > rootSlice.maxAbsY * 1.18,
    `Expected thumb to taper thinner near hand root (${rootSlice.maxAbsY.toFixed(4)}) and get fatter distally (${distalPad.maxAbsY.toFixed(4)})`
  );
});

test('all 14 hand sculpt and root-hiding controls measurably alter geometry and fuse seamlessly', () => {
  const buildHand = (patch: Partial<ReturnType<typeof createCharacterPresetDoc>>) => {
    const d = createCharacterPresetDoc('standardHumanoid');
    d.handStyle = 'fingers5';
    Object.assign(d, patch);
    return buildCharacterRigAndMesh(d, 20, false).root;
  };

  const baseRoot = buildHand({});
  const baseWristX = -computeForearmWristPull(createCharacterPresetDoc('standardHumanoid').lowerArm.endRadius);

  // Palm Base Thickness scales circular wrist join ring uniformly on all sides
  const wideBase = buildHand({ palmBaseThickness: 1.4 });
  const basePalmPos = (baseRoot.getObjectByName('RightHandPalm') as THREE.Mesh).geometry.getAttribute('position') as THREE.BufferAttribute;
  const wideBasePos = (wideBase.getObjectByName('RightHandPalm') as THREE.Mesh).geometry.getAttribute('position') as THREE.BufferAttribute;
  const baseJoin = measureRingRadialExtent(basePalmPos, baseWristX - 0.002, baseWristX + 0.002);
  const wideJoin = measureRingRadialExtent(wideBasePos, baseWristX - 0.002, baseWristX + 0.002);
  assert.ok(
    wideJoin.maxAbsY > baseJoin.maxAbsY * 1.3 && wideJoin.maxAbsZ > baseJoin.maxAbsZ * 1.3
  );

  // Hand Length lengthens palm and moves Fingers socket farther distally
  const longHand = buildHand({ handLength: 1.4 });
  assert.ok(
    longHand.getObjectByName('RightHandFingers')!.position.x >
      baseRoot.getObjectByName('RightHandFingers')!.position.x * 1.25
  );

  // Palm Thickness thickens mid-palm local Z thickness
  const thickPalm = buildHand({ palmThickness: 1.45 });
  const thickPalmPos = (thickPalm.getObjectByName('RightHandPalm') as THREE.Mesh).geometry.getAttribute('position') as THREE.BufferAttribute;
  assert.ok(
    measureRingRadialExtent(thickPalmPos, 0.032, 0.062).maxAbsZ >
      measureRingRadialExtent(basePalmPos, 0.032, 0.062).maxAbsZ * 1.25
  );

  // Palm Roundness puffs mid-palm Z fullness cleanly vs flat 0
  const flatPalm = buildHand({ palmRoundness: 0 });
  const roundPalm = buildHand({ palmRoundness: 1 });
  const flatPalmPos = (flatPalm.getObjectByName('RightHandPalm') as THREE.Mesh).geometry.getAttribute('position') as THREE.BufferAttribute;
  const roundPalmPos = (roundPalm.getObjectByName('RightHandPalm') as THREE.Mesh).geometry.getAttribute('position') as THREE.BufferAttribute;
  assert.ok(
    measureRingRadialExtent(roundPalmPos, 0.032, 0.062).maxAbsZ >
      measureRingRadialExtent(flatPalmPos, 0.032, 0.062).maxAbsZ * 1.25
  );

  // Finger Length scales distal joint placement
  const longFingers = buildHand({ fingerLength: 1.45 });
  assert.ok(
    longFingers.getObjectByName('RightHandFingerDistal_0')!.position.x >
      baseRoot.getObjectByName('RightHandFingerDistal_0')!.position.x * 1.25
  );

  // Finger Thickness fattens proximal finger base width
  const thickFingers = buildHand({ fingerThickness: 1.45 });
  const baseFingerPos = (baseRoot.getObjectByName('RightFingerProxMesh_0') as THREE.Mesh).geometry.getAttribute('position') as THREE.BufferAttribute;
  const thickFingerPos = (thickFingers.getObjectByName('RightFingerProxMesh_0') as THREE.Mesh).geometry.getAttribute('position') as THREE.BufferAttribute;
  assert.ok(
    measureRingRadialExtent(thickFingerPos, -0.002, 0.012).maxAbsY >
      measureRingRadialExtent(baseFingerPos, -0.002, 0.012).maxAbsY * 1.3
  );

  // Finger Depth sinks fingers group deeper into palm lengthwise
  const shallowFingers = buildHand({ fingerDepth: 0 });
  const deepFingers = buildHand({ fingerDepth: 1 });
  assert.ok(
    deepFingers.getObjectByName('RightHandFingers')!.position.x <
      shallowFingers.getObjectByName('RightHandFingers')!.position.x * 0.8
  );

  // Finger Root Hide (Thickness) tapers buried finger root Z thinner so it hides inside palm thickness
  const proudFingerRoot = buildHand({ fingerThickness: 1.45, fingerRootSink: 0 });
  const hiddenFingerRoot = buildHand({ fingerThickness: 1.45, fingerRootSink: 1 });
  const proudFPos = (proudFingerRoot.getObjectByName('RightFingerProxMesh_0') as THREE.Mesh).geometry.getAttribute('position') as THREE.BufferAttribute;
  const hiddenFPos = (hiddenFingerRoot.getObjectByName('RightFingerProxMesh_0') as THREE.Mesh).geometry.getAttribute('position') as THREE.BufferAttribute;
  assert.ok(
    measureRingRadialExtent(hiddenFPos, -0.009, -0.0015).maxAbsZ <
      measureRingRadialExtent(proudFPos, -0.009, -0.0015).maxAbsZ * 0.65 &&
      measureRingRadialExtent(hiddenFPos, -0.002, 0.002).maxAbsZ <
        measureRingRadialExtent(proudFPos, -0.002, 0.002).maxAbsZ * 0.88
  );

  // Thumb Length, Thumb Base Thickness, Thumb Depth, and Thumb Root Hide (Thickness)
  const longThumb = buildHand({ thumbLength: 1.45 });
  assert.ok(
    longThumb.getObjectByName('RightHandThumbDistal')!.position.x >
      baseRoot.getObjectByName('RightHandThumbDistal')!.position.x * 1.25
  );
  const slimThumbBase = buildHand({ thumbBaseThickness: 0.65 });
  const wideThumbBase = buildHand({ thumbBaseThickness: 1.55 });
  const slimTBPos = (slimThumbBase.getObjectByName('RightThumbProxMesh') as THREE.Mesh).geometry.getAttribute('position') as THREE.BufferAttribute;
  const wideTBPos = (wideThumbBase.getObjectByName('RightThumbProxMesh') as THREE.Mesh).geometry.getAttribute('position') as THREE.BufferAttribute;
  assert.ok(
    measureRingRadialExtent(wideTBPos, -0.001, 0.005).maxAbsY >
      measureRingRadialExtent(slimTBPos, -0.001, 0.005).maxAbsY * 1.8
  );
  const shallowThumb = buildHand({ thumbDepth: 0 });
  const deepThumb = buildHand({ thumbDepth: 1 });
  assert.ok(
    Math.abs(deepThumb.getObjectByName('RightHandThumb')!.position.y) <
      Math.abs(shallowThumb.getObjectByName('RightHandThumb')!.position.y) * 0.78
  );
  const proudThumbRoot = buildHand({ thumbRootSink: 0 });
  const hiddenThumbRoot = buildHand({ thumbRootSink: 1 });
  assert.ok(
    hiddenThumbRoot.getObjectByName('RightHandThumb')!.position.z <
      proudThumbRoot.getObjectByName('RightHandThumb')!.position.z * 0.25
  );

  // Integrated Sculpted Thumb Ball (ballSize & ballDepth deform palmar radial quadrant with zero dorsal poke)
  const measurePalmarThenarZ = (root: THREE.Object3D) => {
    const p = (root.getObjectByName('RightHandPalm') as THREE.Mesh).geometry.getAttribute('position') as THREE.BufferAttribute;
    let maxPalmarZ = 0;
    let maxDorsalNegZ = 0;
    for (let i = 0; i < p.count; i++) {
      const x = p.getX(i);
      const y = p.getY(i);
      const z = p.getZ(i);
      if (x > 0.008 && x < 0.048 && y < -0.005) {
        if (z > 0) maxPalmarZ = Math.max(maxPalmarZ, z);
        if (z < 0) maxDorsalNegZ = Math.max(maxDorsalNegZ, -z);
      }
    }
    return { maxPalmarZ, maxDorsalNegZ };
  };
  const smallBall = measurePalmarThenarZ(buildHand({ ballSize: 0.55, ballDepth: 0.1 }));
  const largeBall = measurePalmarThenarZ(buildHand({ ballSize: 1.55, ballDepth: 0.1 }));
  const sunkBall = measurePalmarThenarZ(buildHand({ ballSize: 1.4, ballDepth: 1.0 }));
  assert.ok(largeBall.maxPalmarZ > smallBall.maxPalmarZ * 1.2);
  assert.ok(sunkBall.maxPalmarZ < largeBall.maxPalmarZ * 0.8);
  // Back of hand (dorsal -Z) remains untouched by thumb ball prominence
  assert.ok(Math.abs(largeBall.maxDorsalNegZ - smallBall.maxDorsalNegZ) < 0.0015);
});

test('held object mass never penetrates inner palm, fingers, or thumb across extreme hand sculpt settings', () => {
  const configs: Array<{
    label: string;
    patch: Partial<ReturnType<typeof createCharacterPresetDoc>>;
    radiusMult?: number;
  }> = [
    { label: 'default', patch: {} },
    {
      label: 'thick-round-palm-big-ball',
      patch: {
        palmThickness: 1.6,
        palmRoundness: 1.0,
        ballSize: 1.6,
        ballDepth: 0,
        palmBaseThickness: 1.35,
      },
    },
    {
      label: 'thin-palm-fat-deep-fingers',
      patch: {
        palmThickness: 0.6,
        palmRoundness: 0.1,
        fingerThickness: 1.55,
        fingerDepth: 1.0,
        fingerRootSink: 0,
      },
    },
    {
      label: 'long-fingers-and-thumb',
      patch: {
        handLength: 1.35,
        fingerLength: 1.5,
        thumbLength: 1.5,
        thumbBaseThickness: 1.5,
        thumbDepth: 0.1,
        thumbRootSink: 0,
      },
    },
    {
      label: 'short-stubby-hand',
      patch: {
        handLength: 0.72,
        palmThickness: 1.45,
        fingerLength: 0.75,
        thumbLength: 0.78,
        ballSize: 1.45,
      },
    },
    {
      label: 'thick-staff-handle',
      patch: { palmThickness: 1.3, fingerThickness: 1.25 },
      radiusMult: 1.45,
    },
    {
      label: 'slim-handle',
      patch: { palmThickness: 1.2, ballSize: 1.3 },
      radiusMult: 0.7,
    },
  ];

  const v = new THREE.Vector3();
  for (const cfg of configs) {
    const doc = createCharacterPresetDoc('standardHumanoid');
    doc.handStyle = 'fingers5';
    Object.assign(doc, cfg.patch);

    const built = buildCharacterRigAndMesh(doc, 20, false);
    const targets = collectSculptedHandTargets(built.root);
    const right = targets.right;
    assert.ok(
      right && right.fingers && right.gripPocket && right.gripMeta,
      `${cfg.label}: missing right hand grip meta`
    );

    const objRadius = right.gripMeta.defaultHandleRadius * (cfg.radiusMult ?? 1);
    for (const grip of [0.76, 1.0]) {
      applySculptedHandGripPose(targets, grip, grip, objRadius, objRadius);
      built.root.updateMatrixWorld(true);

      const invHand = right.handRoot.matrixWorld.clone().invert();
      const pocketX = right.gripPocket.position.x;
      const pocketZ = right.gripPocket.position.z;

      let worstPenetration = 0;
      let worstMesh = '';
      right.handRoot.traverse((obj) => {
        if (!(obj instanceof THREE.Mesh)) return;
        const pos = obj.geometry.getAttribute('position') as THREE.BufferAttribute | undefined;
        if (!pos) return;
        const toHand = invHand.clone().multiply(obj.matrixWorld);
        for (let i = 0; i < pos.count; i++) {
          v.set(pos.getX(i), pos.getY(i), pos.getZ(i)).applyMatrix4(toHand);
          const distXZ = Math.hypot(v.x - pocketX, v.z - pocketZ);
          const pen = objRadius - distXZ;
          if (pen > worstPenetration) {
            worstPenetration = pen;
            worstMesh = obj.name;
          }
        }
      });

      assert.ok(
        worstPenetration <= 0.0018,
        `${cfg.label} (grip=${grip}): ${worstMesh} penetrated held cylinder (r=${objRadius.toFixed(4)}) by ${(worstPenetration * 1000).toFixed(2)}mm`
      );

      // Verify digits still actively wrap around the handle rather than staying open
      assert.ok(
        -right.fingers.rotation.y > 0.35,
        `${cfg.label} (grip=${grip}): expected proximal fingers to curl around handle, got ${(-right.fingers.rotation.y).toFixed(3)}`
      );
    }
  }
});

