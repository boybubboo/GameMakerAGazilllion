import * as THREE from 'three';

export interface SculptedHandBuildOptions {
  sideSign: 1 | -1;
  handDir: THREE.Vector3;
  wristRadius: number;
  handScale: number;
  handStyle: string;
  fingerSpread: number;
  handColorHex: string;
  material: THREE.Material;
  initialGrip?: number;
}

export interface SculptedHandSideNodes {
  sideSign: 1 | -1;
  handRoot: THREE.Object3D;
  fingers: THREE.Object3D | null;
  fingersDistals: THREE.Object3D[];
  thumb: THREE.Object3D | null;
  thumbDistal: THREE.Object3D | null;
  gripPocket: THREE.Object3D | null;
}

export interface SculptedHandRigTargets {
  left: SculptedHandSideNodes | null;
  right: SculptedHandSideNodes | null;
}

const _vProx = new THREE.Vector3();
const _vOpp = new THREE.Vector3();
const _vZ = new THREE.Vector3();
const _vY = new THREE.Vector3();
const _matBasis = new THREE.Matrix4();

function smoothStep01(x: number): number {
  const c = THREE.MathUtils.clamp(x, 0, 1);
  return c * c * (3 - 2 * c);
}

function fillColorAndFurCoverAttrs(
  geo: THREE.BufferGeometry,
  color: THREE.Color,
  darkenTipFactor = 0
): THREE.BufferGeometry {
  const pos = geo.attributes.position as THREE.BufferAttribute;
  const count = pos.count;
  const colors = new Float32Array(count * 3);
  let maxX = 0.001;
  for (let i = 0; i < count; i++) {
    maxX = Math.max(maxX, Math.abs(pos.getX(i)));
  }
  for (let i = 0; i < count; i++) {
    const t = darkenTipFactor !== 0 ? THREE.MathUtils.clamp(pos.getX(i) / maxX, 0, 1) : 0;
    const shade = 1 - darkenTipFactor * t * t;
    colors[i * 3] = Math.min(1, color.r * shade);
    colors[i * 3 + 1] = Math.min(1, color.g * shade);
    colors[i * 3 + 2] = Math.min(1, color.b * shade);
  }
  geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  geo.setAttribute('aFurCover', new THREE.BufferAttribute(new Float32Array(count), 1));
  return geo;
}

/**
 * Builds a watertight tapered ellipsoid-capsule oriented along +X from startX to endX,
 * with spherical joint caps so proximal/distal joints articulate cleanly with zero cracks.
 */
function createPhalanxGeometryX(
  startX: number,
  endX: number,
  ryStart: number,
  ryMid: number,
  ryEnd: number,
  rzStart: number,
  rzMid: number,
  rzEnd: number,
  radialSegs = 12,
  lengthSegs = 10,
  capRings = 4
): THREE.BufferGeometry {
  const positions: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];

  const totalRings = capRings + lengthSegs + capRings + 1;
  const len = Math.max(0.002, endX - startX);

  const evalRadiusAt = (u: number): [number, number] => {
    const h = u <= 0.5 ? u * 2 : (u - 0.5) * 2;
    const smooth = 0.5 - 0.5 * Math.cos(h * Math.PI);
    const ry = u <= 0.5 ? ryStart + (ryMid - ryStart) * smooth : ryMid + (ryEnd - ryMid) * smooth;
    const rz = u <= 0.5 ? rzStart + (rzMid - rzStart) * smooth : rzMid + (rzEnd - rzMid) * smooth;
    return [ry, rz];
  };

  for (let ringIdx = 0; ringIdx < totalRings; ringIdx++) {
    let x = startX;
    let ry = ryStart;
    let rz = rzStart;
    let vCoord = 0;

    if (ringIdx < capRings) {
      const a = (ringIdx / capRings) * (Math.PI * 0.5);
      const s = Math.sin(a);
      const c = Math.cos(a);
      const capR = Math.min(ryStart, rzStart) * 0.92;
      x = startX - c * capR;
      ry = Math.max(0.0004, ryStart * s);
      rz = Math.max(0.0004, rzStart * s);
      vCoord = (ringIdx / totalRings) * 0.15;
    } else if (ringIdx <= capRings + lengthSegs) {
      const u = (ringIdx - capRings) / lengthSegs;
      x = startX + u * len;
      [ry, rz] = evalRadiusAt(u);
      vCoord = 0.15 + u * 0.7;
    } else {
      const cIdx = ringIdx - (capRings + lengthSegs);
      const a = (1 - cIdx / capRings) * (Math.PI * 0.5);
      const s = Math.sin(a);
      const c = Math.cos(a);
      const capR = Math.min(ryEnd, rzEnd) * 0.92;
      x = endX + c * capR;
      ry = Math.max(0.0004, ryEnd * s);
      rz = Math.max(0.0004, rzEnd * s);
      vCoord = 0.85 + (cIdx / capRings) * 0.15;
    }

    for (let seg = 0; seg <= radialSegs; seg++) {
      const phi = (seg / radialSegs) * Math.PI * 2;
      const cosP = Math.cos(phi);
      const sinP = Math.sin(phi);
      positions.push(x, cosP * ry, sinP * rz);
      uvs.push(seg / radialSegs, vCoord);
    }
  }

  const stride = radialSegs + 1;
  for (let r = 0; r < totalRings - 1; r++) {
    for (let s = 0; s < radialSegs; s++) {
      const a = r * stride + s;
      const b = a + stride;
      const c = b + 1;
      const d = a + 1;
      indices.push(a, d, b);
      indices.push(d, c, b);
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geo.setIndex(indices);
  geo.computeVertexNormals();
  return geo;
}

/**
 * Builds an anatomical lofted palm mesh from wrist collar (x = -overlap) to metacarpal ridge (x = palmLen),
 * including asymmetrical radial flare for the thumb base and a subtle inner-palm cup cavity (+Z normal).
 */
function createSculptedPalmGeometry(
  palmLen: number,
  wristR: number,
  palmHalfW: number,
  palmHalfT: number,
  thumbSign: number,
  hs: number
): THREE.BufferGeometry {
  const positions: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];

  const stations = 9;
  const radialSegs = 20;
  const startX = -0.012 * hs;
  const spanX = palmLen - startX;

  for (let st = 0; st <= stations; st++) {
    const t = st / stations;
    const x = startX + t * spanX;
    const flare =
      t < 0.18
        ? t / 0.18
        : t < 0.78
          ? 1 + 0.13 * Math.sin(((t - 0.18) / 0.6) * Math.PI)
          : 1 - 0.08 * ((t - 0.78) / 0.22);

    const wRadius = THREE.MathUtils.lerp(wristR * 0.94, palmHalfW * flare, smoothStep01(t * 1.15));
    const tRadius = THREE.MathUtils.lerp(wristR * 0.86, palmHalfT, smoothStep01(t * 1.25));

    const radialBulge =
      Math.sin(Math.min(1, Math.max(0, (t - 0.08) / 0.72)) * Math.PI) * 0.005 * hs;
    const cupDepth =
      Math.sin(Math.min(1, Math.max(0, (t - 0.22) / 0.64)) * Math.PI) * 0.0036 * hs;

    const capShrink = st === 0 ? 0.18 : st === stations ? 0.26 : 1.0;

    for (let s = 0; s <= radialSegs; s++) {
      const phi = (s / radialSegs) * Math.PI * 2;
      const cosP = Math.cos(phi);
      const sinP = Math.sin(phi);

      let y = cosP * wRadius * capShrink;
      if (cosP * thumbSign > 0) {
        y += cosP * radialBulge * capShrink;
      }

      let z = sinP * tRadius * capShrink;
      if (sinP > 0.2) {
        const centerMask = Math.max(0, 1 - Math.abs(cosP) * 1.15);
        z -= cupDepth * sinP * centerMask * capShrink;
      }

      positions.push(x, y, z);
      uvs.push(s / radialSegs, t);
    }
  }

  const stride = radialSegs + 1;
  for (let r = 0; r < stations; r++) {
    for (let s = 0; s < radialSegs; s++) {
      const a = r * stride + s;
      const b = a + stride;
      const c = b + 1;
      const d = a + 1;
      indices.push(a, b, d);
      indices.push(d, b, c);
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geo.setIndex(indices);
  geo.computeVertexNormals();
  return geo;
}

/**
 * Computes orthonormal right-handed hand basis (X = distal fingers, Z = inner palm normal, Y = Z x X).
 * On Left hand (+1): +Y is anterior/thumb side (+T).
 * On Right hand (-1): -Y is anterior/thumb side (+T).
 */
export function buildSculptedHandGroup(opts: SculptedHandBuildOptions): SculptedHandSideNodes {
  const {
    sideSign,
    handDir,
    wristRadius,
    handScale,
    handStyle,
    fingerSpread,
    handColorHex,
    material,
    initialGrip = 0.18,
  } = opts;

  const isLeft = sideSign === 1;
  const prefix = isLeft ? 'Left' : 'Right';
  const thumbSign = isLeft ? 1 : -1;
  const hs = Math.max(0.5, handScale);

  const D = handDir.clone().normalize();
  const T = new THREE.Vector3(0, 0, 1).addScaledVector(D, -D.z);
  if (T.lengthSq() < 1e-4) {
    T.set(0, 1, 0).addScaledVector(D, -D.y);
  }
  T.normalize();

  // Inner palm normal points inward toward body when arms hang down (-X for left, +X for right)
  const palmOut = (
    isLeft ? new THREE.Vector3().crossVectors(D, T) : new THREE.Vector3().crossVectors(T, D)
  ).normalize();
  const Yaxis = new THREE.Vector3().crossVectors(palmOut, D).normalize();

  const handRoot = new THREE.Group();
  handRoot.name = `${prefix}SculptedHand`;
  handRoot.userData.sideSign = sideSign;
  handRoot.userData.isSculptedHand = true;
  _matBasis.makeBasis(D, Yaxis, palmOut);
  handRoot.quaternion.setFromRotationMatrix(_matBasis);

  const totalDigits =
    handStyle === 'fingers2'
      ? 2
      : handStyle === 'fingers3'
        ? 3
        : handStyle === 'fingers4'
          ? 4
          : 5;
  const fingerCount = Math.max(1, totalDigits - 1);

  const widthFactor =
    fingerCount === 1 ? 0.72 : fingerCount === 2 ? 0.82 : fingerCount === 3 ? 0.92 : 1.0;

  const palmLen = 0.068 * hs;
  const palmHalfW = Math.max(wristRadius * 0.92, 0.034) * hs * widthFactor;
  const palmHalfT = Math.max(wristRadius * 0.44, 0.0155) * hs;

  const baseColor = new THREE.Color(handColorHex);
  const attachMesh = (parent: THREE.Object3D, geo: THREE.BufferGeometry, name: string, shade = 0) => {
    fillColorAndFurCoverAttrs(geo, baseColor, shade);
    const mesh = new THREE.Mesh(geo, material);
    mesh.name = name;
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    parent.add(mesh);
    return mesh;
  };

  // 1. Sculpted Palm + Wrist Collar
  const palmGeo = createSculptedPalmGeometry(
    palmLen,
    wristRadius,
    palmHalfW,
    palmHalfT,
    thumbSign,
    hs
  );
  attachMesh(handRoot, palmGeo, `${prefix}HandPalm`, 0.04);

  // Subtle rounded Thenar Pad (thumb-base muscle mound on inner palm)
  const thenarGeo = new THREE.SphereGeometry(1, 12, 10);
  thenarGeo.scale(0.021 * hs, 0.014 * hs, 0.012 * hs);
  const thenarMesh = attachMesh(handRoot, thenarGeo, `${prefix}HandThenarPad`, 0.02);
  thenarMesh.position.set(palmLen * 0.4, thumbSign * palmHalfW * 0.45, palmHalfT * 0.48);
  thenarMesh.rotation.z = thumbSign * 0.35;

  // 2. Inner-Palm Grip Pocket Marker (used by equipment attachments & Character Maker object preview)
  const gripPocket = new THREE.Object3D();
  gripPocket.name = `${prefix}HandGripPocket`;
  gripPocket.position.set(palmLen * 0.69, 0, Math.max(0.032 * hs, palmHalfT * 1.95));
  handRoot.add(gripPocket);

  // 3. Articulated Fingers Group (MCP hinge on fingersGroup + exact per-finger PIP distal hinges)
  const fingers = new THREE.Group();
  fingers.name = `${prefix}HandFingers`;
  fingers.userData.sideSign = sideSign;
  fingers.position.set(palmLen * 0.96, 0, 0.001 * hs);
  handRoot.add(fingers);

  const fingersDistals: THREE.Object3D[] = [];
  const baseProxLen = 0.044 * hs;
  const baseDistLen = 0.038 * hs;

  const lengthScalesByCount: Record<number, number[]> = {
    1: [1.04],
    2: [1.02, 0.94],
    3: [0.95, 1.04, 0.84],
    4: [0.93, 1.03, 0.96, 0.78],
  };
  const radiusScalesByCount: Record<number, number[]> = {
    1: [1.22],
    2: [1.14, 1.08],
    3: [1.05, 1.08, 0.96],
    4: [1.0, 1.02, 0.97, 0.86],
  };
  const lenTable = lengthScalesByCount[fingerCount] ?? lengthScalesByCount[4];
  const radTable = radiusScalesByCount[fingerCount] ?? radiusScalesByCount[4];

  const spreadClamped = THREE.MathUtils.clamp(fingerSpread, 0.1, 1.0);
  const fanSpanRad = (spreadClamped - 0.1) * 0.24;
  const usableEdgeW = palmHalfW * (fingerCount === 1 ? 0 : 0.76);
  const fingerBaseRY =
    (fingerCount === 1 ? 0.0095 : fingerCount === 2 ? 0.0078 : fingerCount === 3 ? 0.007 : 0.0062) *
    hs;
  const fingerBaseRZ = fingerBaseRY * 1.08;

  for (let f = 0; f < fingerCount; f++) {
    // f = 0 is index (closest to +T thumb side), f = fingerCount-1 is pinky (closest to -T)
    const frac = fingerCount === 1 ? 0 : (f / (fingerCount - 1)) * 2 - 1; // -1 .. +1
    const yBase = thumbSign * (-frac) * usableEdgeW;
    const lenScale = lenTable[f] ?? 1;
    const radScale = radTable[f] ?? 1;

    // Slight splay fan toward outer thumb/pinky edges
    const splayAngle = thumbSign * (-frac) * fanSpanRad;

    // Distinct MCP Knuckle Pad on Palm
    const knuckleGeo = new THREE.SphereGeometry(fingerBaseRY * radScale * 1.15, 10, 8);
    knuckleGeo.scale(1.05, 0.96, 0.92);
    const knuckleMesh = attachMesh(handRoot, knuckleGeo, `${prefix}Knuckle_${f}`, 0.03);
    knuckleMesh.position.set(palmLen * 0.95, yBase, 0.001 * hs);

    // Proximal Phalanx Holder (inside MCP group)
    const fProxLen = baseProxLen * lenScale;
    const ry0 = fingerBaseRY * radScale;
    const rz0 = fingerBaseRZ * radScale;
    const proxGeo = createPhalanxGeometryX(
      0,
      fProxLen,
      ry0 * 0.98,
      ry0 * 0.92,
      ry0 * 0.86,
      rz0 * 0.98,
      rz0 * 0.92,
      rz0 * 0.86,
      10,
      7,
      3
    );
    const proxHolder = new THREE.Group();
    proxHolder.name = `${prefix}FingerProx_${f}`;
    proxHolder.position.set(0, yBase, 0);
    proxHolder.rotation.z = splayAngle;
    fingers.add(proxHolder);
    attachMesh(proxHolder, proxGeo, `${prefix}FingerProxMesh_${f}`, 0.05);

    // Distal Phalanx Pivot mounted right at THIS finger's exact PIP joint (fProxLen, 0, 0)
    const fDistLen = baseDistLen * lenScale;
    const distPivot = new THREE.Group();
    distPivot.name = `${prefix}HandFingerDistal_${f}`;
    distPivot.userData.sideSign = sideSign;
    distPivot.position.set(fProxLen, 0, 0);
    proxHolder.add(distPivot);
    fingersDistals.push(distPivot);

    const distGeo = createPhalanxGeometryX(
      0,
      fDistLen,
      ry0 * 0.84,
      ry0 * 0.78,
      ry0 * 0.64,
      rz0 * 0.84,
      rz0 * 0.78,
      rz0 * 0.62,
      10,
      7,
      3
    );
    attachMesh(distPivot, distGeo, `${prefix}FingerDistMesh_${f}`, 0.08);
  }

  // 4. Opposable Thumb (Abducted Saddle Pivot + Distal Thumb Tip)
  const thumb = new THREE.Group();
  thumb.name = `${prefix}HandThumb`;
  thumb.userData.sideSign = sideSign;
  thumb.position.set(palmLen * 0.24, thumbSign * palmHalfW * 0.88, palmHalfT * 0.58);
  handRoot.add(thumb);

  const thumbProxLen = 0.039 * hs;
  const thumbDistLen = 0.032 * hs;
  const thumbRY = 0.0086 * hs;
  const thumbRZ = 0.0081 * hs;

  const thumbProxGeo = createPhalanxGeometryX(
    0,
    thumbProxLen,
    thumbRY * 1.12,
    thumbRY * 0.96,
    thumbRY * 0.88,
    thumbRZ * 1.12,
    thumbRZ * 0.96,
    thumbRZ * 0.88,
    12,
    8,
    3
  );
  attachMesh(thumb, thumbProxGeo, `${prefix}ThumbProxMesh`, 0.04);

  const thumbDistal = new THREE.Group();
  thumbDistal.name = `${prefix}HandThumbDistal`;
  thumbDistal.userData.sideSign = sideSign;
  thumbDistal.position.set(thumbProxLen, 0, 0);
  thumb.add(thumbDistal);

  const thumbDistGeo = createPhalanxGeometryX(
    0,
    thumbDistLen,
    thumbRY * 0.86,
    thumbRY * 0.84,
    thumbRY * 0.68,
    thumbRZ * 0.88,
    thumbRZ * 0.88,
    thumbRZ * 0.66,
    12,
    8,
    4
  );
  attachMesh(thumbDistal, thumbDistGeo, `${prefix}ThumbDistMesh`, 0.08);

  const sideNodes: SculptedHandSideNodes = {
    sideSign,
    handRoot,
    fingers,
    fingersDistals,
    thumb,
    thumbDistal,
    gripPocket,
  };

  applySideHandGrip(sideNodes, initialGrip);
  return sideNodes;
}

export function collectSculptedHandTargets(root: THREE.Object3D): SculptedHandRigTargets {
  const collectSide = (prefix: 'Left' | 'Right', sideSign: 1 | -1): SculptedHandSideNodes | null => {
    const fingers = root.getObjectByName(`${prefix}HandFingers`) ?? null;
    const fingersDistals: THREE.Object3D[] = [];
    if (fingers) {
      const distPrefix = `${prefix}HandFingerDistal_`;
      fingers.traverse((obj) => {
        if (obj.name.startsWith(distPrefix) || obj.name === `${prefix}HandFingersDistal`) {
          fingersDistals.push(obj);
        }
      });
    }
    const thumb = root.getObjectByName(`${prefix}HandThumb`) ?? null;
    const thumbDistal = root.getObjectByName(`${prefix}HandThumbDistal`) ?? null;
    const handRoot =
      root.getObjectByName(`${prefix}SculptedHand`) ?? fingers?.parent ?? thumb?.parent ?? null;
    if (!handRoot || (!fingers && !thumb)) return null;
    const gripPocket = root.getObjectByName(`${prefix}HandGripPocket`) ?? null;
    return {
      sideSign,
      handRoot,
      fingers,
      fingersDistals,
      thumb,
      thumbDistal,
      gripPocket,
    };
  };

  return {
    left: collectSide('Left', 1),
    right: collectSide('Right', -1),
  };
}

function evalPiecewiseVec3(
  g: number,
  vOpen: [number, number, number],
  vRelax: [number, number, number],
  vGrip: [number, number, number],
  vFist: [number, number, number],
  out: THREE.Vector3
): THREE.Vector3 {
  if (g <= 0.18) {
    const a = smoothStep01(g / 0.18);
    return out.set(
      THREE.MathUtils.lerp(vOpen[0], vRelax[0], a),
      THREE.MathUtils.lerp(vOpen[1], vRelax[1], a),
      THREE.MathUtils.lerp(vOpen[2], vRelax[2], a)
    );
  }
  if (g <= 0.76) {
    const a = smoothStep01((g - 0.18) / 0.58);
    return out.set(
      THREE.MathUtils.lerp(vRelax[0], vGrip[0], a),
      THREE.MathUtils.lerp(vRelax[1], vGrip[1], a),
      THREE.MathUtils.lerp(vRelax[2], vGrip[2], a)
    );
  }
  const a = smoothStep01((g - 0.76) / 0.24);
  return out.set(
    THREE.MathUtils.lerp(vGrip[0], vFist[0], a),
    THREE.MathUtils.lerp(vGrip[1], vFist[1], a),
    THREE.MathUtils.lerp(vGrip[2], vFist[2], a)
  );
}

function evalPiecewiseScalar(
  g: number,
  openVal: number,
  relaxVal: number,
  gripVal: number,
  fistVal: number
): number {
  if (g <= 0.18) {
    return THREE.MathUtils.lerp(openVal, relaxVal, smoothStep01(g / 0.18));
  }
  if (g <= 0.76) {
    return THREE.MathUtils.lerp(relaxVal, gripVal, smoothStep01((g - 0.18) / 0.58));
  }
  return THREE.MathUtils.lerp(gripVal, fistVal, smoothStep01((g - 0.76) / 0.24));
}

export function applySideHandGrip(side: SculptedHandSideNodes | null, rawGrip: number): void {
  if (!side) return;
  const g = THREE.MathUtils.clamp(rawGrip, 0, 1);
  const thumbSign = side.sideSign === 1 ? 1 : -1;

  // Fingers curl around local +Y from +X (distal) into +Z (inner palm)
  const proxCurl = evalPiecewiseScalar(g, -0.09, 0.24, 1.08, 1.44);
  const distCurl = evalPiecewiseScalar(g, -0.05, 0.28, 1.24, 1.56);

  if (side.fingers) {
    side.fingers.rotation.set(0, -proxCurl, 0);
  }
  for (let i = 0; i < side.fingersDistals.length; i++) {
    side.fingersDistals[i].rotation.set(0, -distCurl, 0);
  }

  // Opposable thumb sweeps from abducted radial pose (clear open web) -> opposing across palm handle -> fist lock
  if (side.thumb) {
    evalPiecewiseVec3(
      g,
      [0.68, thumbSign * 0.68, 0.28],
      [0.62, thumbSign * 0.56, 0.54],
      [0.12, -thumbSign * 0.24, 0.96],
      [0.24, -thumbSign * 0.54, 0.8],
      _vProx
    ).normalize();

    evalPiecewiseVec3(
      g,
      [-0.18, -thumbSign * 0.42, 0.89],
      [0.12, -thumbSign * 0.56, 0.82],
      [0.86, -thumbSign * 0.34, 0.3],
      [0.72, -thumbSign * 0.62, 0.18],
      _vOpp
    );

    _vZ.copy(_vOpp).addScaledVector(_vProx, -_vOpp.dot(_vProx));
    if (_vZ.lengthSq() < 1e-5) {
      _vZ.set(0, -thumbSign, 0).addScaledVector(_vProx, _vProx.y * thumbSign);
    }
    _vZ.normalize();
    _vY.crossVectors(_vZ, _vProx).normalize();

    _matBasis.makeBasis(_vProx, _vY, _vZ);
    side.thumb.quaternion.setFromRotationMatrix(_matBasis);

    if (side.thumbDistal) {
      const thumbDistCurl = evalPiecewiseScalar(g, 0.08, 0.26, 1.12, 1.32);
      side.thumbDistal.rotation.set(0, -thumbDistCurl, 0);
    }
  }
}

export function applySculptedHandGripPose(
  targets: SculptedHandRigTargets | null | undefined,
  rightGrip: number,
  leftGrip: number = rightGrip
): void {
  if (!targets) return;
  applySideHandGrip(targets.right, rightGrip);
  applySideHandGrip(targets.left, leftGrip);
}
