/**
 * Photorealistic procedural Three.js architectural twin of the Alliance University
 * Central Administrative Block — modeled after the real campus architecture:
 *   - 6-column neoclassical portico, grand granite staircase & pediment
 *   - 16-window central drum, ribbed hemispherical dome & open-arcade cupola
 *   - Flanking two-story colonnaded verandas with wrought-iron railings
 *   - Symmetrical side pavilions with arched grid windows & twin flanking cupolas
 *   - Rear wings enclosing twin green courtyards & terracotta-tiled gable roofs
 *   - Lush tropical campus canopy, palms & three switchable lighting moods
 */
import * as THREE from "three";

const clamp = (v, min, max) => Math.min(max, Math.max(min, v));
const lerp = (a, b, t) => a + (b - a) * t;

const PRESETS = {
  aerial: { azimuth: 0.62, elevation: 0.37, radius: 30.5, target: [0, 2.85, 0.2] },
  front: { azimuth: 0.0, elevation: 0.16, radius: 28.5, target: [0, 3.0, 0.2] },
  portico: { azimuth: 0.34, elevation: 0.14, radius: 14.5, target: [0, 2.1, 2.2] },
  courtyard: { azimuth: -0.78, elevation: 0.68, radius: 25.5, target: [0, 1.9, -0.9] },
};

const MOODS = {
  day: {
    skyTop: 0x2d6cb5,
    skyHorizon: 0xcbe2f7,
    fogColor: 0xbfd8ef,
    fogDensity: 0.011,
    hemiSky: 0xdbeeff,
    hemiGround: 0x3b5239,
    hemiIntensity: 1.05,
    sunColor: 0xfff3dc,
    sunIntensity: 2.85,
    sunPos: [18, 26, 20],
    fillColor: 0x9ec5ff,
    fillIntensity: 0.65,
    exposure: 1.08,
    windowEmissive: 0x0b1624,
    windowEmissiveIntensity: 0.08,
    uplightIntensity: 0,
    starsOpacity: 0,
    telemetryOpacity: 0.0,
  },
  mist: {
    skyTop: 0x7b98ad,
    skyHorizon: 0xdce6eb,
    fogColor: 0xcbd9e0,
    fogDensity: 0.025,
    hemiSky: 0xe4eff5,
    hemiGround: 0x2e4338,
    hemiIntensity: 1.25,
    sunColor: 0xf4f8ff,
    sunIntensity: 1.65,
    sunPos: [-14, 22, 16],
    fillColor: 0xb7cad6,
    fillIntensity: 0.85,
    exposure: 1.0,
    windowEmissive: 0x2a2418,
    windowEmissiveIntensity: 0.18,
    uplightIntensity: 0.35,
    starsOpacity: 0,
    telemetryOpacity: 0.0,
  },
  night: {
    skyTop: 0x040712,
    skyHorizon: 0x101c3a,
    fogColor: 0x070c1c,
    fogDensity: 0.016,
    hemiSky: 0x4b63a6,
    hemiGround: 0x070d18,
    hemiIntensity: 0.65,
    sunColor: 0x9eb8ff,
    sunIntensity: 0.85,
    sunPos: [-16, 20, 14],
    fillColor: 0x2dd4bf,
    fillIntensity: 0.35,
    exposure: 1.05,
    windowEmissive: 0xffc56b,
    windowEmissiveIntensity: 0.92,
    uplightIntensity: 1.0,
    starsOpacity: 0.85,
    telemetryOpacity: 0.65,
  },
};

/* --------------------------------------------------------------------------
   Procedural PBR Textures (zero external dependencies)
   -------------------------------------------------------------------------- */
function makeCanvas(w, h) {
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  return c;
}

function createTerracottaTextures() {
  const w = 512;
  const h = 512;
  const colorCanvas = makeCanvas(w, h);
  const bumpCanvas = makeCanvas(w, h);
  const ctx = colorCanvas.getContext("2d");
  const btx = bumpCanvas.getContext("2d");

  ctx.fillStyle = "#b95633";
  ctx.fillRect(0, 0, w, h);
  btx.fillStyle = "#808080";
  btx.fillRect(0, 0, w, h);

  const cols = 16;
  const rows = 16;
  const cw = w / cols;
  const rh = h / rows;

  for (let r = 0; r < rows; r += 1) {
    for (let c = 0; c < cols; c += 1) {
      const x = c * cw;
      const y = r * rh;
      const jitter = ((r * 31 + c * 17) % 13) - 6;
      const red = clamp(196 + jitter * 2.2, 165, 224);
      const green = clamp(92 + jitter * 1.4, 70, 122);
      const blue = clamp(56 + jitter * 1.1, 40, 82);

      const grad = ctx.createLinearGradient(x, y, x + cw, y);
      grad.addColorStop(0.0, `rgb(${red - 34},${green - 22},${blue - 14})`);
      grad.addColorStop(0.38, `rgb(${red + 14},${green + 12},${blue + 8})`);
      grad.addColorStop(0.65, `rgb(${red},${green},${blue})`);
      grad.addColorStop(1.0, `rgb(${red - 40},${green - 26},${blue - 16})`);
      ctx.fillStyle = grad;
      ctx.fillRect(x, y, cw, rh);

      // Horizontal tile overlap shadow
      const vGrad = ctx.createLinearGradient(x, y, x, y + rh);
      vGrad.addColorStop(0, "rgba(40,12,4,0.34)");
      vGrad.addColorStop(0.18, "rgba(0,0,0,0)");
      vGrad.addColorStop(0.9, "rgba(255,210,180,0.06)");
      vGrad.addColorStop(1, "rgba(30,8,2,0.42)");
      ctx.fillStyle = vGrad;
      ctx.fillRect(x, y, cw, rh);

      // Matching bump corrugation
      const bGrad = btx.createLinearGradient(x, y, x + cw, y);
      bGrad.addColorStop(0.0, "#383838");
      bGrad.addColorStop(0.45, "#f0f0f0");
      bGrad.addColorStop(1.0, "#323232");
      btx.fillStyle = bGrad;
      btx.fillRect(x, y, cw, rh);
      btx.fillStyle = "rgba(0,0,0,0.35)";
      btx.fillRect(x, y, cw, 3);
    }
  }

  const map = new THREE.CanvasTexture(colorCanvas);
  map.wrapS = map.wrapT = THREE.RepeatWrapping;
  map.colorSpace = THREE.SRGBColorSpace;
  map.anisotropy = 8;

  const bumpMap = new THREE.CanvasTexture(bumpCanvas);
  bumpMap.wrapS = bumpMap.wrapT = THREE.RepeatWrapping;
  bumpMap.anisotropy = 8;

  return { map, bumpMap };
}

function createStuccoTextures() {
  const size = 256;
  const colorCanvas = makeCanvas(size, size);
  const bumpCanvas = makeCanvas(size, size);
  const ctx = colorCanvas.getContext("2d");
  const btx = bumpCanvas.getContext("2d");

  ctx.fillStyle = "#f2efe8";
  ctx.fillRect(0, 0, size, size);
  btx.fillStyle = "#888888";
  btx.fillRect(0, 0, size, size);

  let seed = 42;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) % 4294967296;
    return seed / 4294967296;
  };

  for (let i = 0; i < 4200; i += 1) {
    const x = rand() * size;
    const y = rand() * size;
    const r = 0.8 + rand() * 2.4;
    const tone = Math.floor(228 + rand() * 24);
    ctx.fillStyle = `rgba(${tone},${tone - 3},${tone - 8},0.22)`;
    ctx.fillRect(x, y, r, r);

    const bTone = Math.floor(115 + rand() * 45);
    btx.fillStyle = `rgba(${bTone},${bTone},${bTone},0.35)`;
    btx.fillRect(x, y, r, r);
  }

  // Subtle architectural panel seams
  ctx.strokeStyle = "rgba(180, 174, 162, 0.16)";
  ctx.lineWidth = 1;
  for (let y = 32; y < size; y += 64) {
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(size, y);
    ctx.stroke();
  }

  const map = new THREE.CanvasTexture(colorCanvas);
  map.wrapS = map.wrapT = THREE.RepeatWrapping;
  map.repeat.set(3, 3);
  map.colorSpace = THREE.SRGBColorSpace;

  const bumpMap = new THREE.CanvasTexture(bumpCanvas);
  bumpMap.wrapS = bumpMap.wrapT = THREE.RepeatWrapping;
  bumpMap.repeat.set(3, 3);

  return { map, bumpMap };
}

function createStoneTexture() {
  const size = 256;
  const c = makeCanvas(size, size);
  const ctx = c.getContext("2d");
  ctx.fillStyle = "#cfc6b6";
  ctx.fillRect(0, 0, size, size);

  let seed = 91;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) % 4294967296;
    return seed / 4294967296;
  };

  for (let i = 0; i < 2400; i += 1) {
    const x = rand() * size;
    const y = rand() * size;
    const v = 185 + Math.floor(rand() * 40);
    ctx.fillStyle = `rgba(${v},${v - 5},${v - 14},0.26)`;
    ctx.fillRect(x, y, 2, 2);
  }
  ctx.strokeStyle = "rgba(120, 110, 95, 0.22)";
  ctx.lineWidth = 1.2;
  for (let i = 0; i < size; i += 32) {
    ctx.beginPath();
    ctx.moveTo(0, i);
    ctx.lineTo(size, i);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(i, 0);
    ctx.lineTo(i, size);
    ctx.stroke();
  }

  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(6, 6);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function createRoofTerraceTexture() {
  const size = 256;
  const c = makeCanvas(size, size);
  const ctx = c.getContext("2d");
  ctx.fillStyle = "#ba7e62";
  ctx.fillRect(0, 0, size, size);

  let seed = 13;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) % 4294967296;
    return seed / 4294967296;
  };
  for (let i = 0; i < 2800; i += 1) {
    const x = rand() * size;
    const y = rand() * size;
    const d = (rand() - 0.5) * 32;
    ctx.fillStyle = `rgba(${176 + d},${120 + d * 0.7},${92 + d * 0.5},0.3)`;
    ctx.fillRect(x, y, 3, 3);
  }
  // Weathering patches
  for (let i = 0; i < 18; i += 1) {
    const x = rand() * size;
    const y = rand() * size;
    const r = 16 + rand() * 32;
    const g = ctx.createRadialGradient(x, y, 2, x, y, r);
    g.addColorStop(0, "rgba(75,48,36,0.16)");
    g.addColorStop(1, "rgba(75,48,36,0)");
    ctx.fillStyle = g;
    ctx.fillRect(x - r, y - r, r * 2, r * 2);
  }

  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(4, 4);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function createWindowGlassTexture() {
  const c = makeCanvas(256, 256);
  const ctx = c.getContext("2d");
  const grad = ctx.createLinearGradient(0, 0, 0, 256);
  grad.addColorStop(0, "#1d354f");
  grad.addColorStop(0.5, "#152538");
  grad.addColorStop(1, "#0d1724");
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 256, 256);

  // Subtle sky reflection diagonal
  ctx.fillStyle = "rgba(180, 220, 255, 0.12)";
  ctx.beginPath();
  ctx.moveTo(0, 0);
  ctx.lineTo(150, 0);
  ctx.lineTo(40, 256);
  ctx.lineTo(0, 256);
  ctx.closePath();
  ctx.fill();

  // Mullion grid
  ctx.strokeStyle = "#333d4b";
  ctx.lineWidth = 8;
  for (let x = 64; x < 256; x += 64) {
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x, 256);
    ctx.stroke();
  }
  for (let y = 64; y < 256; y += 64) {
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(256, y);
    ctx.stroke();
  }
  ctx.strokeStyle = "#e6e2da";
  ctx.lineWidth = 10;
  ctx.strokeRect(5, 5, 246, 246);

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/* --------------------------------------------------------------------------
   Main Campus Scene Factory
   -------------------------------------------------------------------------- */
export function initCampus(canvas, { onToggle, onModeChange, onPresetChange, initialMode = "day" } = {}) {
  let renderer;
  try {
    renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: true,
      alpha: false,
      powerPreference: "high-performance",
    });
  } catch (error) {
    canvas.closest(".hero, .landing-hero-stage")?.classList.add("no-webgl");
    console.warn("WebGL unavailable, falling back to static view.", error);
    return {
      toggle() {},
      dispose() {},
      resize() {},
      setMode() {},
      setPreset() {},
      get running() { return false; },
      get mode() { return initialMode; },
      get preset() { return "aerial"; },
    };
  }

  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const scene = new THREE.Scene();
  const currentMood = MOODS[initialMode] || MOODS.day;
  scene.fog = new THREE.FogExp2(currentMood.fogColor, currentMood.fogDensity);

  const camera = new THREE.PerspectiveCamera(36, 1, 0.15, 220);
  const initialPreset = PRESETS.aerial;
  const target = new THREE.Vector3(...initialPreset.target);
  let azimuth = initialPreset.azimuth;
  let elevation = initialPreset.elevation;
  let radius = initialPreset.radius;

  // Smooth camera target interpolation for presets
  let animCam = null;

  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = currentMood.exposure;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;

  // ------------------------------------------------------------------
  // Atmospheric Sky Dome
  // ------------------------------------------------------------------
  const skyUniforms = {
    topColor: { value: new THREE.Color(currentMood.skyTop) },
    bottomColor: { value: new THREE.Color(currentMood.skyHorizon) },
  };
  const skyGeo = new THREE.SphereGeometry(120, 32, 20);
  const skyMat = new THREE.ShaderMaterial({
    uniforms: skyUniforms,
    side: THREE.BackSide,
    depthWrite: false,
    vertexShader: `
      varying vec3 vWorldPos;
      void main() {
        vec4 wp = modelMatrix * vec4(position, 1.0);
        vWorldPos = wp.xyz;
        gl_Position = projectionMatrix * viewMatrix * wp;
      }
    `,
    fragmentShader: `
      uniform vec3 topColor;
      uniform vec3 bottomColor;
      varying vec3 vWorldPos;
      void main() {
        float h = normalize(vWorldPos).y;
        float t = pow(clamp(h * 1.15 + 0.08, 0.0, 1.0), 0.68);
        gl_FragColor = vec4(mix(bottomColor, topColor, t), 1.0);
      }
    `,
  });
  scene.add(new THREE.Mesh(skyGeo, skyMat));

  // Starfield (visible in Night Twin mode)
  const starCount = 420;
  const starPos = new Float32Array(starCount * 3);
  for (let i = 0; i < starCount; i += 1) {
    const theta = Math.random() * Math.PI * 2;
    const phi = Math.random() * Math.PI * 0.44;
    const r = 92;
    starPos[i * 3] = r * Math.sin(phi) * Math.cos(theta);
    starPos[i * 3 + 1] = r * Math.cos(phi) + 4;
    starPos[i * 3 + 2] = r * Math.sin(phi) * Math.sin(theta);
  }
  const starGeo = new THREE.BufferGeometry();
  starGeo.setAttribute("position", new THREE.BufferAttribute(starPos, 3));
  const starMat = new THREE.PointsMaterial({
    color: 0xdbeafe,
    size: 0.45,
    transparent: true,
    opacity: currentMood.starsOpacity,
    depthWrite: false,
  });
  scene.add(new THREE.Points(starGeo, starMat));

  // ------------------------------------------------------------------
  // Materials
  // ------------------------------------------------------------------
  const terracottaTex = createTerracottaTextures();
  const stuccoTex = createStuccoTextures();
  const stoneTex = createStoneTexture();
  const terraceTex = createRoofTerraceTexture();
  const windowTex = createWindowGlassTexture();

  const stuccoMat = new THREE.MeshStandardMaterial({
    color: 0xf6f3ec,
    map: stuccoTex.map,
    bumpMap: stuccoTex.bumpMap,
    bumpScale: 0.015,
    roughness: 0.72,
    metalness: 0.02,
  });
  const stuccoTrimMat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    roughness: 0.56,
    metalness: 0.03,
  });
  const stuccoShadeMat = new THREE.MeshStandardMaterial({
    color: 0xe2ddd3,
    map: stuccoTex.map,
    roughness: 0.8,
    metalness: 0.02,
  });
  const domeMat = new THREE.MeshPhysicalMaterial({
    color: 0xfbfaf7,
    roughness: 0.42,
    metalness: 0.04,
    clearcoat: 0.14,
    clearcoatRoughness: 0.55,
  });
  const terracottaMat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    map: terracottaTex.map,
    bumpMap: terracottaTex.bumpMap,
    bumpScale: 0.06,
    roughness: 0.68,
    metalness: 0.04,
  });
  const terraceMat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    map: terraceTex,
    roughness: 0.88,
    metalness: 0.02,
  });
  const stoneMat = new THREE.MeshStandardMaterial({
    color: 0xded5c6,
    map: stoneTex,
    roughness: 0.84,
    metalness: 0.03,
  });
  const darkStoneMat = new THREE.MeshStandardMaterial({
    color: 0x9e9587,
    map: stoneTex,
    roughness: 0.88,
    metalness: 0.04,
  });
  const ironMat = new THREE.MeshStandardMaterial({
    color: 0x1e2530,
    roughness: 0.42,
    metalness: 0.68,
  });
  const doorWoodMat = new THREE.MeshStandardMaterial({
    color: 0x7c1f1d,
    roughness: 0.55,
    metalness: 0.08,
  });
  const windowGlassMat = new THREE.MeshPhysicalMaterial({
    color: 0x9dc2dc,
    map: windowTex,
    emissive: currentMood.windowEmissive,
    emissiveIntensity: currentMood.windowEmissiveIntensity,
    roughness: 0.16,
    metalness: 0.18,
    reflectivity: 0.85,
  });
  const innerShadowMat = new THREE.MeshStandardMaterial({
    color: 0x161b22,
    roughness: 0.95,
  });

  const world = new THREE.Group();
  scene.add(world);

  const add = (mesh, cast = true, receive = true, parent = world) => {
    mesh.castShadow = cast;
    mesh.receiveShadow = receive;
    parent.add(mesh);
    return mesh;
  };

  const makeBox = (w, h, d, mat, x, y, z, parent = world, cast = true, receive = true) => {
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), mat);
    mesh.position.set(x, y, z);
    return add(mesh, cast, receive, parent);
  };

  // Helper: pitched gable roof built from two angled terracotta slabs + gable walls
  const makeGableRoof = (w, d, ridgeHeight, yBase, x, z, alongZ = true, parent = world) => {
    const g = new THREE.Group();
    g.position.set(x, yBase, z);
    parent.add(g);

    const overhang = 0.28;
    const span = alongZ ? w : d;
    const length = alongZ ? d : w;
    const halfSpan = span / 2 + overhang;
    const slopeLen = Math.hypot(halfSpan, ridgeHeight);
    const angle = Math.atan2(ridgeHeight, halfSpan);

    const tileClone = terracottaTex.map.clone();
    tileClone.needsUpdate = true;
    tileClone.repeat.set(Math.max(1, length / 2.2), Math.max(1, slopeLen / 2.2));
    const bumpClone = terracottaTex.bumpMap.clone();
    bumpClone.needsUpdate = true;
    bumpClone.repeat.copy(tileClone.repeat);

    const slopeMat = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      map: tileClone,
      bumpMap: bumpClone,
      bumpScale: 0.06,
      roughness: 0.66,
      metalness: 0.04,
    });

    const slabGeo = alongZ
      ? new THREE.BoxGeometry(slopeLen, 0.12, length + overhang * 2)
      : new THREE.BoxGeometry(length + overhang * 2, 0.12, slopeLen);

    const leftSlope = new THREE.Mesh(slabGeo, slopeMat);
    const rightSlope = new THREE.Mesh(slabGeo, slopeMat);

    if (alongZ) {
      leftSlope.position.set(-halfSpan / 2, ridgeHeight / 2, 0);
      leftSlope.rotation.z = angle;
      rightSlope.position.set(halfSpan / 2, ridgeHeight / 2, 0);
      rightSlope.rotation.z = -angle;
      makeBox(0.16, 0.16, length + overhang * 2 + 0.06, terracottaMat, 0, ridgeHeight + 0.03, 0, g);
    } else {
      leftSlope.position.set(0, ridgeHeight / 2, -halfSpan / 2);
      leftSlope.rotation.x = -angle;
      rightSlope.position.set(0, ridgeHeight / 2, halfSpan / 2);
      rightSlope.rotation.x = angle;
      makeBox(length + overhang * 2 + 0.06, 0.16, 0.16, terracottaMat, 0, ridgeHeight + 0.03, 0, g);
    }
    add(leftSlope, true, true, g);
    add(rightSlope, true, true, g);

    // Triangular gable tympanum fill
    const triShape = new THREE.Shape();
    triShape.moveTo(-span / 2, 0);
    triShape.lineTo(0, ridgeHeight - 0.04);
    triShape.lineTo(span / 2, 0);
    triShape.closePath();
    const triGeo = new THREE.ExtrudeGeometry(triShape, { depth: length, bevelEnabled: false });
    triGeo.translate(0, 0, -length / 2);
    const triMesh = new THREE.Mesh(triGeo, stuccoMat);
    if (!alongZ) triMesh.rotation.y = Math.PI / 2;
    add(triMesh, true, true, g);

    // Crisp front raking cornice frame
    const trimShape = new THREE.Shape();
    trimShape.moveTo(-span / 2 - 0.16, -0.05);
    trimShape.lineTo(0, ridgeHeight + 0.08);
    trimShape.lineTo(span / 2 + 0.16, -0.05);
    trimShape.lineTo(span / 2 + 0.02, -0.05);
    trimShape.lineTo(0, ridgeHeight - 0.08);
    trimShape.lineTo(-span / 2 - 0.02, -0.05);
    trimShape.closePath();
    const trimGeo = new THREE.ExtrudeGeometry(trimShape, { depth: 0.18, bevelEnabled: false });
    const trimFront = new THREE.Mesh(trimGeo, stuccoTrimMat);
    if (alongZ) {
      trimFront.position.z = length / 2 - 0.02;
    } else {
      trimFront.rotation.y = Math.PI / 2;
      trimFront.position.x = length / 2 - 0.02;
    }
    add(trimFront, true, true, g);

    return g;
  };

  // Helper: classical Doric/Tuscan column
  const makeColumn = (x, yBase, z, height = 3.05, rBottom = 0.165, rTop = 0.135, parent = world) => {
    const col = new THREE.Group();
    col.position.set(x, yBase, z);
    parent.add(col);

    // Square plinth + torus base
    makeBox(rBottom * 2.55, 0.14, rBottom * 2.55, stuccoTrimMat, 0, 0.07, 0, col);
    const baseTorus = new THREE.Mesh(new THREE.CylinderGeometry(rBottom * 1.12, rBottom * 1.24, 0.1, 16), stuccoTrimMat);
    baseTorus.position.y = 0.19;
    add(baseTorus, true, true, col);

    // Tapered shaft
    const shaftH = height - 0.44;
    const shaft = new THREE.Mesh(new THREE.CylinderGeometry(rTop, rBottom, shaftH, 18), stuccoTrimMat);
    shaft.position.y = 0.24 + shaftH / 2;
    add(shaft, true, true, col);

    // Necking ring + capital bell + abacus
    const neck = new THREE.Mesh(new THREE.CylinderGeometry(rTop * 1.18, rTop * 1.04, 0.08, 16), stuccoTrimMat);
    neck.position.y = height - 0.16;
    add(neck, true, true, col);

    makeBox(rBottom * 2.45, 0.11, rBottom * 2.45, stuccoTrimMat, 0, height - 0.055, 0, col);
    return col;
  };

  // Helper: arched multi-pane window
  const makeArchedWindow = (w, h, x, y, z, rotY = 0, parent = world) => {
    const wg = new THREE.Group();
    wg.position.set(x, y, z);
    wg.rotation.y = rotY;
    parent.add(wg);

    const rectH = h - w * 0.5;
    // White surround frame & sill
    makeBox(w + 0.18, 0.1, 0.14, stuccoTrimMat, 0, -h / 2 - 0.03, 0.03, wg);
    makeBox(w + 0.12, rectH, 0.08, stuccoTrimMat, 0, -h / 2 + rectH / 2, 0.01, wg);
    // Glass body
    makeBox(w - 0.06, rectH - 0.04, 0.06, windowGlassMat, 0, -h / 2 + rectH / 2, 0.04, wg, false, false);

    // Semi-circular arched top
    const archTrim = new THREE.Mesh(
      new THREE.CylinderGeometry(w / 2 + 0.06, w / 2 + 0.06, 0.08, 18, 1, false, 0, Math.PI),
      stuccoTrimMat
    );
    archTrim.rotation.z = Math.PI / 2;
    archTrim.rotation.y = Math.PI / 2;
    archTrim.position.set(0, -h / 2 + rectH, 0.01);
    add(archTrim, false, true, wg);

    const archGlass = new THREE.Mesh(
      new THREE.CylinderGeometry(w / 2 - 0.03, w / 2 - 0.03, 0.06, 18, 1, false, 0, Math.PI),
      windowGlassMat
    );
    archGlass.rotation.z = Math.PI / 2;
    archGlass.rotation.y = Math.PI / 2;
    archGlass.position.set(0, -h / 2 + rectH, 0.045);
    add(archGlass, false, false, wg);

    return wg;
  };

  // Helper: wrought-iron veranda railing segment
  const makeRailing = (length, x, y, z, rotY = 0, parent = world) => {
    const rg = new THREE.Group();
    rg.position.set(x, y, z);
    rg.rotation.y = rotY;
    parent.add(rg);

    const h = 0.56;
    makeBox(length, 0.04, 0.05, ironMat, 0, h, 0, rg, false, false);
    makeBox(length, 0.035, 0.04, ironMat, 0, 0.08, 0, rg, false, false);
    const count = Math.max(3, Math.floor(length / 0.18));
    const step = length / count;
    for (let i = 0; i <= count; i += 1) {
      makeBox(0.022, h - 0.08, 0.022, ironMat, -length / 2 + i * step, 0.08 + (h - 0.08) / 2, 0, rg, false, false);
    }
    return rg;
  };

  // Helper: ribbed neoclassical dome + drum + open-arcade lantern cupola
  const makeDomeAssembly = (scale, x, y, z, withWindows = true, parent = world) => {
    const dg = new THREE.Group();
    dg.position.set(x, y, z);
    dg.scale.setScalar(scale);
    parent.add(dg);

    // Square base plinth transitioning to cylindrical drum
    makeBox(4.75, 0.65, 4.75, stuccoMat, 0, 0.32, 0, dg);
    makeBox(4.95, 0.14, 4.95, stuccoTrimMat, 0, 0.68, 0, dg);

    // Cylindrical drum
    const drumR = 2.18;
    const drumH = 1.48;
    const drum = new THREE.Mesh(new THREE.CylinderGeometry(drumR, drumR + 0.04, drumH, 36), stuccoMat);
    drum.position.y = 0.72 + drumH / 2;
    add(drum, true, true, dg);

    // Molded drum cornices
    const drumBaseRing = new THREE.Mesh(new THREE.CylinderGeometry(drumR + 0.14, drumR + 0.16, 0.15, 36), stuccoTrimMat);
    drumBaseRing.position.y = 0.78;
    add(drumBaseRing, true, true, dg);

    const drumTopRing = new THREE.Mesh(new THREE.CylinderGeometry(drumR + 0.2, drumR + 0.12, 0.2, 36), stuccoTrimMat);
    drumTopRing.position.y = 0.72 + drumH;
    add(drumTopRing, true, true, dg);

    // Drum windows + pilasters around perimeter
    const segs = withWindows ? 16 : 12;
    for (let i = 0; i < segs; i += 1) {
      const a = (i / segs) * Math.PI * 2;
      const px = Math.sin(a) * (drumR + 0.03);
      const pz = Math.cos(a) * (drumR + 0.03);
      const pilaster = makeBox(0.14, drumH - 0.22, 0.12, stuccoTrimMat, px, 0.72 + drumH / 2, pz, dg);
      pilaster.rotation.y = a;

      if (withWindows) {
        const wa = a + Math.PI / segs;
        const wx = Math.sin(wa) * (drumR + 0.01);
        const wz = Math.cos(wa) * (drumR + 0.01);
        const win = makeBox(0.46, 0.86, 0.08, windowGlassMat, wx, 0.72 + drumH * 0.5, wz, dg, false, false);
        win.rotation.y = wa;
      }
    }

    // Ribbed hemispherical dome
    const domeY = 0.72 + drumH + 0.08;
    const domeR = 2.15;
    const domeMesh = new THREE.Mesh(
      new THREE.SphereGeometry(domeR, 40, 24, 0, Math.PI * 2, 0, Math.PI * 0.5),
      domeMat
    );
    domeMesh.scale.y = 1.06;
    domeMesh.position.y = domeY;
    add(domeMesh, true, true, dg);

    // 16 raised meridian ribs curving up the dome
    const ribPoints = [];
    for (let s = 0; s <= 12; s += 1) {
      const phi = (s / 12) * (Math.PI * 0.45);
      ribPoints.push(new THREE.Vector3(Math.cos(phi) * (domeR + 0.025), Math.sin(phi) * domeR * 1.06, 0));
    }
    const ribCurve = new THREE.CatmullRomCurve3(ribPoints);
    const ribGeo = new THREE.TubeGeometry(ribCurve, 12, 0.042, 6, false);
    const ribCount = withWindows ? 16 : 12;
    for (let i = 0; i < ribCount; i += 1) {
      const rib = new THREE.Mesh(ribGeo, stuccoTrimMat);
      rib.position.y = domeY;
      rib.rotation.y = (i / ribCount) * Math.PI * 2;
      add(rib, true, true, dg);
    }

    // Lantern / Cupola pedestal & open colonnade
    const cupY = domeY + domeR * 1.04;
    const cupBase = new THREE.Mesh(new THREE.CylinderGeometry(0.68, 0.78, 0.34, 24), stuccoTrimMat);
    cupBase.position.y = cupY;
    add(cupBase, true, true, dg);

    const core = new THREE.Mesh(new THREE.CylinderGeometry(0.32, 0.32, 0.62, 16), innerShadowMat);
    core.position.y = cupY + 0.46;
    add(core, false, false, dg);

    for (let i = 0; i < 8; i += 1) {
      const a = (i / 8) * Math.PI * 2;
      const pier = new THREE.Mesh(new THREE.CylinderGeometry(0.065, 0.075, 0.64, 10), stuccoTrimMat);
      pier.position.set(Math.sin(a) * 0.52, cupY + 0.47, Math.cos(a) * 0.52);
      add(pier, true, true, dg);
    }

    const cupCornice = new THREE.Mesh(new THREE.CylinderGeometry(0.66, 0.58, 0.14, 24), stuccoTrimMat);
    cupCornice.position.y = cupY + 0.84;
    add(cupCornice, true, true, dg);

    const cupCap = new THREE.Mesh(
      new THREE.SphereGeometry(0.5, 24, 14, 0, Math.PI * 2, 0, Math.PI * 0.52),
      domeMat
    );
    cupCap.scale.y = 1.15;
    cupCap.position.y = cupY + 0.9;
    add(cupCap, true, true, dg);

    const finialBase = new THREE.Mesh(new THREE.CylinderGeometry(0.1, 0.16, 0.24, 14), stuccoTrimMat);
    finialBase.position.y = cupY + 1.54;
    add(finialBase, true, true, dg);

    const finialSpire = new THREE.Mesh(new THREE.ConeGeometry(0.06, 0.45, 12), stuccoTrimMat);
    finialSpire.position.y = cupY + 1.88;
    add(finialSpire, true, true, dg);

    return dg;
  };

  // ------------------------------------------------------------------
  // 1. Campus Grounds, Lawn, Granite Plaza & Promenade
  // ------------------------------------------------------------------
  const ground = new THREE.Mesh(
    new THREE.CircleGeometry(75, 72),
    new THREE.MeshStandardMaterial({ color: 0x355c39, roughness: 0.96, metalness: 0.0 })
  );
  ground.rotation.x = -Math.PI / 2;
  ground.position.y = -0.02;
  add(ground, false, true);

  // Landscaped campus apron & arrival plaza in front of stairs
  makeBox(26, 0.08, 12.5, darkStoneMat, 0, 0.02, 7.8, world, false, true);
  makeBox(22, 0.09, 6.2, stoneMat, 0, 0.03, 5.2, world, false, true);

  // Subtle decorative granite paving bands on arrival plaza
  makeBox(0.35, 0.095, 10.5, stuccoShadeMat, -3.55, 0.03, 7.9, world, false, true);
  makeBox(0.35, 0.095, 10.5, stuccoShadeMat, 3.55, 0.03, 7.9, world, false, true);

  // ------------------------------------------------------------------
  // 2. Monumental Building Podium & Grand Portico Staircase
  // ------------------------------------------------------------------
  // Main structural podium lifting the entire campus palace
  makeBox(17.6, 0.48, 8.6, stuccoShadeMat, 0, 0.24, -1.5, world, true, true);
  makeBox(6.8, 0.48, 2.2, stoneMat, 0, 0.24, 2.55, world, true, true);

  // 14 Grand Granite Steps spanning the full portico width
  const numSteps = 14;
  const stepStartZ = 5.45;
  const stepEndZ = 3.18;
  const stepWidth = 6.7;
  for (let s = 0; s < numSteps; s += 1) {
    const t = s / numSteps;
    const h = 0.034;
    const y = (s + 0.5) * h;
    const zTop = lerp(stepStartZ, stepEndZ, t);
    const depth = (stepStartZ - stepEndZ) * (1 - t) + 0.35;
    makeBox(stepWidth, h, depth, s % 2 === 0 ? stoneMat : stuccoShadeMat, 0, y, zTop - depth / 2 + 0.18, world, true, true);
  }
  // Sloped cheek walls flanking the monumental stairs
  [-3.48, 3.48].forEach((cx) => {
    makeBox(0.28, 0.24, 2.45, stuccoMat, cx, 0.12, 4.35, world);
    makeBox(0.34, 0.06, 2.52, stoneMat, cx, 0.25, 4.35, world);
  });

  // ------------------------------------------------------------------
  // 3. Central Hall, 6-Column Portico, Pediment & Grand Rotunda Dome
  // ------------------------------------------------------------------
  // Central hall core block
  makeBox(6.6, 3.65, 4.1, stuccoMat, 0, 2.3, -0.3, world);
  // Portico back wall with crimson grand entrance doors + tall windows
  makeBox(1.5, 2.4, 0.14, doorWoodMat, 0, 1.68, 1.76, world);
  makeBox(1.74, 2.55, 0.12, stuccoTrimMat, 0, 1.74, 1.73, world);
  [-1.65, 1.65].forEach((wx) => {
    makeArchedWindow(0.82, 1.55, wx, 1.55, 1.78, 0, world);
    makeArchedWindow(0.82, 1.2, wx, 3.1, 1.78, 0, world);
  });
  makeArchedWindow(1.1, 1.05, 0, 3.15, 1.78, 0, world);

  // 6 Classical Portico Columns (matching Image 1 & 2!)
  const porticoColX = [-2.75, -1.65, -0.55, 0.55, 1.65, 2.75];
  porticoColX.forEach((cx) => makeColumn(cx, 0.48, 3.05, 3.14, 0.17, 0.14, world));

  // Portico Entablature (architrave + frieze + cornice) & Gable Roof
  makeBox(6.95, 0.46, 2.1, stuccoTrimMat, 0, 3.85, 2.35, world);
  makeBox(7.15, 0.14, 2.3, stuccoTrimMat, 0, 4.12, 2.38, world);
  makeGableRoof(6.6, 3.65, 1.72, 4.16, 0, 1.55, true, world);

  // Central Rotunda Drum, Ribbed Dome & Tiered Lantern Cupola
  makeDomeAssembly(1.0, 0, 4.05, -0.95, true, world);

  // ------------------------------------------------------------------
  // 4. Two-Story Flanking Arcaded Verandas & Terrace Pavilions
  // ------------------------------------------------------------------
  [-1, 1].forEach((side) => {
    // Recessed main wing block behind the open veranda
    makeBox(3.65, 3.65, 3.15, stuccoMat, side * 4.75, 2.3, -0.55, world);

    // 2nd floor balcony deck & roof cornice
    makeBox(3.55, 0.18, 1.35, stuccoTrimMat, side * 4.7, 2.15, 1.62, world);
    makeBox(3.65, 0.22, 1.45, stuccoTrimMat, side * 4.7, 3.92, 1.62, world);

    // Ground & upper veranda columns
    const colPositions = [3.45, 4.28, 5.12, 5.95];
    colPositions.forEach((absX) => {
      makeColumn(side * absX, 0.48, 2.12, 1.62, 0.105, 0.095, world);
      makeColumn(side * absX, 2.24, 2.12, 1.58, 0.095, 0.085, world);
    });

    // Wrought-iron balcony railings on upper & lower verandas
    makeRailing(2.55, side * 4.7, 2.24, 2.14, 0, world);
    makeRailing(2.55, side * 4.7, 0.48, 2.14, 0, world);

    // Interior recessed veranda doors & windows (dark shaded depth)
    [3.85, 4.7, 5.55].forEach((absX, idx) => {
      makeBox(0.55, 1.25, 0.08, idx === 1 ? doorWoodMat : windowGlassMat, side * absX, 1.15, 1.04, world, false, false);
      makeBox(0.55, 1.25, 0.08, windowGlassMat, side * absX, 2.95, 1.04, world, false, false);
    });

    // Flat terracotta roof terrace + white parapet wall
    makeBox(3.6, 0.06, 3.9, terraceMat, side * 4.75, 4.15, 0.25, world);
    makeBox(3.6, 0.3, 0.16, stuccoMat, side * 4.75, 4.28, 2.22, world);

    // Small terracotta-roofed terrace pavilion behind veranda (visible in Image 1 & 2!)
    makeBox(2.2, 1.15, 1.9, stuccoMat, side * 4.55, 4.65, -1.65, world);
    makeBox(0.42, 0.72, 0.06, doorWoodMat, side * 4.15, 4.55, -0.68, world, false, false);
    makeGableRoof(2.2, 1.95, 0.68, 5.2, side * 4.55, -1.65, false, world);
  });

  // ------------------------------------------------------------------
  // 5. Symmetrical End Pavilions (Left & Right Wings) + Flanking Cupolas
  // ------------------------------------------------------------------
  [-1, 1].forEach((side) => {
    const wx = side * 7.55;
    // Main pavilion volume
    makeBox(2.85, 4.15, 4.95, stuccoMat, wx, 2.55, 0.15, world);
    // Horizontal classical belt course & top cornice
    makeBox(3.0, 0.16, 5.1, stuccoTrimMat, wx, 2.22, 0.15, world);
    makeBox(3.08, 0.22, 5.18, stuccoTrimMat, wx, 4.58, 0.15, world);

    // Corner pilasters on front face
    makeBox(0.28, 4.1, 0.12, stuccoTrimMat, wx - 1.25, 2.55, 2.66, world);
    makeBox(0.28, 4.1, 0.12, stuccoTrimMat, wx + 1.25, 2.55, 2.66, world);

    // Iconic tall arched multi-pane window on front face (Image 1 & 2!)
    makeArchedWindow(1.38, 2.25, wx, 2.45, 2.65, 0, world);

    // Side elevation arched loggia bays (Image 1 side elevation!)
    const outerX = wx + side * 1.44;
    makeArchedWindow(0.88, 1.45, outerX, 1.38, 1.35, side * Math.PI / 2, world);
    makeArchedWindow(0.88, 1.45, outerX, 1.38, -0.85, side * Math.PI / 2, world);
    makeArchedWindow(0.88, 1.35, outerX, 3.25, 1.35, side * Math.PI / 2, world);
    makeArchedWindow(0.88, 1.35, outerX, 3.25, -0.85, side * Math.PI / 2, world);
    makeRailing(1.05, outerX + side * 0.04, 2.28, 1.35, Math.PI / 2, world);

    // Front gable roof over the pavilion
    makeGableRoof(2.9, 2.45, 0.92, 4.65, wx, 1.42, true, world);

    // Flanking secondary ribbed dome & cupola behind the wing gable!
    makeDomeAssembly(0.42, wx, 4.52, -0.85, false, world);
  });

  // ------------------------------------------------------------------
  // 6. Rear Wings & Twin Inner Courtyards (visible from above!)
  // ------------------------------------------------------------------
  // Rear spine closing the two courtyards
  makeBox(17.9, 3.85, 2.35, stuccoMat, 0, 2.4, -4.65, world);
  makeBox(18.1, 0.18, 2.55, stuccoTrimMat, 0, 4.3, -4.65, world);
  makeBox(17.7, 0.06, 2.15, terraceMat, 0, 4.4, -4.65, world);

  // Left & right rear lateral connectors
  [-1, 1].forEach((side) => {
    makeBox(2.8, 3.85, 2.65, stuccoMat, side * 7.55, 2.4, -2.95, world);
    makeBox(2.6, 0.06, 2.5, terraceMat, side * 7.55, 4.35, -2.95, world);
    // Small rear terracotta gable roofs (Image 1 top view!)
    makeGableRoof(2.5, 1.75, 0.65, 4.38, side * 5.65, -4.55, false, world);
    makeGableRoof(2.1, 1.65, 0.58, 4.38, side * 1.45, -4.55, false, world);

    // Rear facade arched windows (Image 1 bottom view!)
    [2.2, 4.8, 7.55].forEach((absX) => {
      makeArchedWindow(0.95, 1.45, side * absX, 1.45, -5.85, Math.PI, world);
      makeArchedWindow(0.95, 1.35, side * absX, 3.15, -5.85, Math.PI, world);
    });

    // Twin inner courtyard floor + lush courtyard trees
    makeBox(3.4, 0.12, 2.4, stoneMat, side * 4.45, 0.52, -2.4, world, false, true);
    const cTree = new THREE.Mesh(
      new THREE.IcosahedronGeometry(0.85, 1),
      new THREE.MeshStandardMaterial({ color: 0x3a7d44, roughness: 0.85 })
    );
    cTree.position.set(side * 4.35, 1.55, -2.45);
    add(cTree, true, true);
  });

  // ------------------------------------------------------------------
  // 7. Lush Tropical Campus Canopy, Gulmohar Trees & Palms (Images 2 & 3)
  // ------------------------------------------------------------------
  const trunkMat = new THREE.MeshStandardMaterial({ color: 0x624834, roughness: 0.92 });
  const leafGreens = [
    new THREE.MeshStandardMaterial({ color: 0x2f6e3e, roughness: 0.85 }),
    new THREE.MeshStandardMaterial({ color: 0x3c864b, roughness: 0.82 }),
    new THREE.MeshStandardMaterial({ color: 0x4ca15a, roughness: 0.78 }),
    new THREE.MeshStandardMaterial({ color: 0x225631, roughness: 0.88 }),
  ];
  const blossomMat = new THREE.MeshStandardMaterial({ color: 0xd15230, roughness: 0.78 });

  const addCanopyTree = (x, z, scale = 1, blossom = false) => {
    const tg = new THREE.Group();
    tg.position.set(x, 0, z);
    world.add(tg);

    const trunk = new THREE.Mesh(new THREE.CylinderGeometry(0.11 * scale, 0.17 * scale, 1.3 * scale, 7), trunkMat);
    trunk.position.y = 0.65 * scale;
    add(trunk, true, true, tg);

    const matA = blossom ? blossomMat : leafGreens[Math.abs(Math.round(x + z)) % leafGreens.length];
    const matB = leafGreens[Math.abs(Math.round(x * 3 - z)) % leafGreens.length];
    const puffs = [
      [0, 1.7 * scale, 0, 1.05 * scale, matA],
      [0.62 * scale, 1.45 * scale, 0.35 * scale, 0.78 * scale, matB],
      [-0.58 * scale, 1.52 * scale, -0.32 * scale, 0.82 * scale, matB],
      [0.18 * scale, 2.15 * scale, -0.22 * scale, 0.74 * scale, matA],
    ];
    puffs.forEach(([px, py, pz, r, m]) => {
      const puff = new THREE.Mesh(new THREE.IcosahedronGeometry(r, 1), m);
      puff.scale.y = 0.82;
      puff.position.set(px, py, pz);
      add(puff, true, true, tg);
    });
  };

  // Palm trees near front promenade (as seen in Image 2!)
  const addPalm = (x, z, scale = 1) => {
    const pg = new THREE.Group();
    pg.position.set(x, 0, z);
    world.add(pg);
    const stem = new THREE.Mesh(new THREE.CylinderGeometry(0.08 * scale, 0.14 * scale, 2.8 * scale, 8), trunkMat);
    stem.position.y = 1.4 * scale;
    add(stem, true, true, pg);
    for (let i = 0; i < 7; i += 1) {
      const a = (i / 7) * Math.PI * 2;
      const frond = new THREE.Mesh(new THREE.ConeGeometry(0.26 * scale, 1.55 * scale, 5), leafGreens[2]);
      frond.position.set(Math.cos(a) * 0.62 * scale, 2.75 * scale, Math.sin(a) * 0.62 * scale);
      frond.rotation.z = -Math.PI / 2.6;
      frond.rotation.y = -a;
      add(frond, true, true, pg);
    }
  };

  // Front trimmed hedges & palms flanking stairs
  [-4.4, -5.2, 4.4, 5.2].forEach((px, i) => addPalm(px, 5.8 + (i % 2) * 1.1, 0.92 + (i % 2) * 0.14));
  [-4.1, 4.1].forEach((hx) => {
    makeBox(1.5, 0.55, 0.9, leafGreens[0], hx, 0.28, 3.9, world);
  });

  // Perimeter tropical woodland framing the campus building
  const treeRing = [
    [-11.8, 4.5, 1.35, false], [-12.5, 1.2, 1.5, true], [-12.2, -2.5, 1.4, false],
    [-11.4, -6.2, 1.55, false], [-8.8, -8.5, 1.45, false], [-5.2, -9.2, 1.6, false],
    [-1.4, -9.4, 1.5, false], [2.6, -9.3, 1.55, true], [6.4, -8.8, 1.4, false],
    [9.8, -7.8, 1.5, false], [11.9, -4.6, 1.45, false], [12.6, -0.8, 1.55, false],
    [12.1, 3.2, 1.35, false], [10.8, 6.4, 1.2, false], [-10.4, 7.2, 1.25, false],
    [-15.2, -4.5, 1.85, false], [-14.8, 3.5, 1.75, false], [15.4, -3.5, 1.8, true],
    [14.8, 4.8, 1.7, false], [0.5, -13.2, 1.9, false], [-6.5, -13.0, 1.85, false],
    [7.2, -12.6, 1.8, false], [-13.2, -10.5, 1.95, true], [13.0, -10.4, 1.85, false],
  ];
  treeRing.forEach(([x, z, s, b]) => addCanopyTree(x, z, s, b));

  // ------------------------------------------------------------------
  // 8. Night Uplighting & Intelligence Telemetry Beacons
  // ------------------------------------------------------------------
  const uplights = [];
  [-2.75, 0, 2.75, -7.55, 7.55].forEach((ux) => {
    const spot = new THREE.PointLight(0xffd296, 0, 9, 1.6);
    spot.position.set(ux, 1.1, ux === 0 || Math.abs(ux) === 2.75 ? 3.55 : 3.05);
    scene.add(spot);
    uplights.push(spot);
  });
  const domeUplight = new THREE.PointLight(0xffe1b0, 0, 12, 1.5);
  domeUplight.position.set(0, 6.2, 1.8);
  scene.add(domeUplight);
  uplights.push(domeUplight);

  // Subtle intelligence ring + data beacons (only visible in Night Twin mode)
  const telemetryGroup = new THREE.Group();
  world.add(telemetryGroup);
  const telemetryMat = new THREE.MeshBasicMaterial({
    color: 0x2dd4bf,
    transparent: true,
    opacity: currentMood.telemetryOpacity,
    side: THREE.DoubleSide,
    depthWrite: false,
  });
  const outerRing = new THREE.Mesh(new THREE.RingGeometry(13.6, 13.7, 96), telemetryMat);
  outerRing.rotation.x = -Math.PI / 2;
  outerRing.position.y = 0.06;
  telemetryGroup.add(outerRing);

  const beaconNodes = [];
  [[0, 11.4, -0.95], [-7.55, 7.8, -0.85], [7.55, 7.8, -0.85]].forEach(([bx, by, bz], idx) => {
    const oct = new THREE.Mesh(
      new THREE.OctahedronGeometry(0.22, 0),
      new THREE.MeshBasicMaterial({ color: idx === 0 ? 0x7c8cff : 0x2dd4bf, transparent: true, opacity: currentMood.telemetryOpacity })
    );
    oct.position.set(bx, by, bz);
    oct.userData = { baseY: by, phase: idx * 1.9 };
    telemetryGroup.add(oct);
    beaconNodes.push(oct);
  });

  // ------------------------------------------------------------------
  // 9. Lighting Rig
  // ------------------------------------------------------------------
  const hemiLight = new THREE.HemisphereLight(currentMood.hemiSky, currentMood.hemiGround, currentMood.hemiIntensity);
  scene.add(hemiLight);

  const sunLight = new THREE.DirectionalLight(currentMood.sunColor, currentMood.sunIntensity);
  sunLight.position.set(...currentMood.sunPos);
  sunLight.castShadow = true;
  sunLight.shadow.mapSize.set(2048, 2048);
  sunLight.shadow.camera.left = -18;
  sunLight.shadow.camera.right = 18;
  sunLight.shadow.camera.top = 18;
  sunLight.shadow.camera.bottom = -18;
  sunLight.shadow.camera.near = 2;
  sunLight.shadow.camera.far = 65;
  sunLight.shadow.bias = -0.0005;
  scene.add(sunLight);

  const fillLight = new THREE.DirectionalLight(currentMood.fillColor, currentMood.fillIntensity);
  fillLight.position.set(-16, 10, -14);
  scene.add(fillLight);

  // ------------------------------------------------------------------
  // 10. Mode & Preset Switching + Orbit Controls
  // ------------------------------------------------------------------
  let activeMode = MOODS[initialMode] ? initialMode : "day";
  let activePreset = "aerial";
  let autoRotate = !reducedMotion;
  let dragging = false;
  let lastX = 0;
  let lastY = 0;
  let resumeAt = 0;
  let hoverX = 0;
  let hoverY = 0;
  let visible = true;
  let disposed = false;

  const setMode = (modeName) => {
    const mood = MOODS[modeName];
    if (!mood) return;
    activeMode = modeName;
    skyUniforms.topColor.value.setHex(mood.skyTop);
    skyUniforms.bottomColor.value.setHex(mood.skyHorizon);
    scene.fog.color.setHex(mood.fogColor);
    scene.fog.density = mood.fogDensity;

    hemiLight.color.setHex(mood.hemiSky);
    hemiLight.groundColor.setHex(mood.hemiGround);
    hemiLight.intensity = mood.hemiIntensity;

    sunLight.color.setHex(mood.sunColor);
    sunLight.intensity = mood.sunIntensity;
    sunLight.position.set(...mood.sunPos);

    fillLight.color.setHex(mood.fillColor);
    fillLight.intensity = mood.fillIntensity;

    renderer.toneMappingExposure = mood.exposure;
    windowGlassMat.emissive.setHex(mood.windowEmissive);
    windowGlassMat.emissiveIntensity = mood.windowEmissiveIntensity;
    starMat.opacity = mood.starsOpacity;
    telemetryMat.opacity = mood.telemetryOpacity;
    beaconNodes.forEach((n) => { n.material.opacity = mood.telemetryOpacity; });
    uplights.forEach((u, i) => {
      u.intensity = mood.uplightIntensity * (i === uplights.length - 1 ? 18 : 11);
    });
    onModeChange?.(activeMode);
  };

  const setPreset = (presetName) => {
    const p = PRESETS[presetName];
    if (!p) return;
    activePreset = presetName;
    animCam = {
      startAz: azimuth,
      startEl: elevation,
      startRad: radius,
      startTarget: target.clone(),
      endAz: p.azimuth,
      endEl: p.elevation,
      endRad: p.radius,
      endTarget: new THREE.Vector3(...p.target),
      progress: 0,
    };
    resumeAt = performance.now() + 2600;
    onPresetChange?.(activePreset);
  };

  const updateCamera = () => {
    const cosEl = Math.cos(elevation);
    const x = target.x + radius * cosEl * Math.sin(azimuth) + hoverX;
    const y = target.y + radius * Math.sin(elevation) + hoverY;
    const z = target.z + radius * cosEl * Math.cos(azimuth);
    camera.position.set(x, y, z);
    camera.lookAt(target);
  };

  const onPointerDown = (event) => {
    dragging = true;
    animCam = null;
    lastX = event.clientX;
    lastY = event.clientY;
    canvas.setPointerCapture?.(event.pointerId);
  };

  const onPointerMove = (event) => {
    if (dragging) {
      const dx = event.clientX - lastX;
      const dy = event.clientY - lastY;
      lastX = event.clientX;
      lastY = event.clientY;
      azimuth -= dx * 0.006;
      elevation = clamp(elevation + dy * 0.0045, 0.08, 1.18);
    } else {
      const rect = canvas.getBoundingClientRect();
      if (rect.width && rect.height) {
        hoverX = ((event.clientX - rect.left) / rect.width - 0.5) * 0.55;
        hoverY = ((event.clientY - rect.top) / rect.height - 0.5) * -0.28;
      }
    }
  };

  const onPointerUp = () => {
    dragging = false;
    resumeAt = performance.now() + 2400;
  };

  const onWheel = (event) => {
    event.preventDefault();
    animCam = null;
    radius = clamp(radius + event.deltaY * 0.015, 11.5, 42);
  };

  canvas.addEventListener("pointerdown", onPointerDown);
  canvas.addEventListener("pointermove", onPointerMove);
  canvas.addEventListener("pointerup", onPointerUp);
  canvas.addEventListener("pointercancel", onPointerUp);
  canvas.addEventListener("pointerleave", () => {
    dragging = false;
    hoverX = 0;
    hoverY = 0;
  });
  canvas.addEventListener("wheel", onWheel, { passive: false });

  const resize = () => {
    const parent = canvas.parentElement;
    if (!parent) return;
    const width = parent.clientWidth;
    const height = parent.clientHeight;
    if (!width || !height) return;
    renderer.setSize(width, height, false);
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
  };
  const observer = new ResizeObserver(resize);
  observer.observe(canvas.parentElement);
  resize();

  const visibility = new IntersectionObserver(
    (entries) => {
      visible = entries[0]?.isIntersecting ?? true;
    },
    { threshold: 0.02 }
  );
  visibility.observe(canvas);

  const clock = new THREE.Clock();
  let elapsed = 0;

  const frame = () => {
    if (disposed) return;
    requestAnimationFrame(frame);
    const delta = Math.min(clock.getDelta(), 0.05);
    if (!visible || document.hidden) return;
    elapsed += delta;

    if (animCam) {
      animCam.progress = Math.min(1, animCam.progress + delta * 1.45);
      const ease = 1 - Math.pow(1 - animCam.progress, 3);
      azimuth = lerp(animCam.startAz, animCam.endAz, ease);
      elevation = lerp(animCam.startEl, animCam.endEl, ease);
      radius = lerp(animCam.startRad, animCam.endRad, ease);
      target.lerpVectors(animCam.startTarget, animCam.endTarget, ease);
      if (animCam.progress >= 1) animCam = null;
    } else if (autoRotate && !dragging && performance.now() > resumeAt) {
      azimuth += delta * 0.085;
    }

    beaconNodes.forEach((node) => {
      node.position.y = node.userData.baseY + Math.sin(elapsed * 1.4 + node.userData.phase) * 0.16;
      node.rotation.y += delta * 0.9;
    });

    updateCamera();
    renderer.render(scene, camera);
  };

  setMode(activeMode);
  updateCamera();
  renderer.render(scene, camera);
  requestAnimationFrame(frame);

  const toggle = () => {
    autoRotate = !autoRotate;
    if (autoRotate) resumeAt = 0;
    onToggle?.(autoRotate);
    return autoRotate;
  };

  const dispose = () => {
    disposed = true;
    observer.disconnect();
    visibility.disconnect();
    canvas.removeEventListener("pointerdown", onPointerDown);
    canvas.removeEventListener("pointermove", onPointerMove);
    canvas.removeEventListener("pointerup", onPointerUp);
    canvas.removeEventListener("pointercancel", onPointerUp);
    canvas.removeEventListener("wheel", onWheel);
    renderer.dispose();
  };

  return {
    toggle,
    dispose,
    resize,
    setMode,
    setPreset,
    get running() { return autoRotate; },
    get mode() { return activeMode; },
    get preset() { return activePreset; },
  };
}
