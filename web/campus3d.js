/**
 * Interactive Three.js digital twin of the Alliance University campus.
 * Pure geometry, no external assets.  Auto-orbits slowly, supports drag,
 * wheel zoom, hover parallax and a pause control.
 */
import * as THREE from "three";

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

export function initCampus(canvas, { onToggle } = {}) {
  let renderer;
  try {
    renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: true,
      alpha: true,
      powerPreference: "high-performance",
    });
  } catch (error) {
    canvas.closest(".hero")?.classList.add("no-webgl");
    console.warn("WebGL unavailable, falling back to the CSS hero.", error);
    return { toggle() {}, dispose() {}, get running() { return false; } };
  }

  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const scene = new THREE.Scene();
  scene.fog = new THREE.FogExp2(0x050814, 0.022);

  const camera = new THREE.PerspectiveCamera(36, 1, 0.1, 120);
  const target = new THREE.Vector3(0, 1.45, 0);
  let azimuth = 0.68;
  let elevation = 0.36;
  let radius = 21;

  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.08;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;

  const world = new THREE.Group();
  world.position.y = 0.15;
  scene.add(world);

  // ------------------------------------------------------------------
  // Materials
  // ------------------------------------------------------------------
  const cream = new THREE.MeshStandardMaterial({ color: 0xe9e2d2, roughness: 0.62, metalness: 0.04 });
  const creamShade = new THREE.MeshStandardMaterial({ color: 0xcfc6b4, roughness: 0.72, metalness: 0.03 });
  const roof = new THREE.MeshStandardMaterial({ color: 0xc96b4a, roughness: 0.5, metalness: 0.08 });
  const roofDark = new THREE.MeshStandardMaterial({ color: 0xa94f38, roughness: 0.56, metalness: 0.06 });
  const glass = new THREE.MeshStandardMaterial({
    color: 0x2dd4bf,
    emissive: 0x0f766e,
    emissiveIntensity: 0.85,
    roughness: 0.24,
    metalness: 0.35,
  });
  const indigo = new THREE.MeshStandardMaterial({
    color: 0x8b9cff,
    emissive: 0x4f46e5,
    emissiveIntensity: 0.9,
    roughness: 0.3,
    metalness: 0.2,
  });
  const trunkMat = new THREE.MeshStandardMaterial({ color: 0x7a5a3d, roughness: 0.9 });
  const leafMat = new THREE.MeshStandardMaterial({ color: 0x3f8f63, roughness: 0.78 });
  const leafLight = new THREE.MeshStandardMaterial({ color: 0x63b57d, roughness: 0.7 });
  const pathMat = new THREE.MeshBasicMaterial({
    color: 0x2dd4bf,
    transparent: true,
    opacity: 0.16,
    depthWrite: false,
  });
  const glowMat = new THREE.MeshBasicMaterial({
    color: 0x7c8cff,
    transparent: true,
    opacity: 0.18,
    depthWrite: false,
  });

  const add = (mesh, cast = true, receive = true) => {
    mesh.castShadow = cast;
    mesh.receiveShadow = receive;
    world.add(mesh);
    return mesh;
  };

  const box = (w, h, d, material, x, y, z) => {
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), material);
    mesh.position.set(x, y, z);
    return add(mesh);
  };

  // ------------------------------------------------------------------
  // Platform + paths
  // ------------------------------------------------------------------
  const base = add(new THREE.Mesh(new THREE.CylinderGeometry(8.7, 9.1, 0.55, 72), new THREE.MeshStandardMaterial({ color: 0x0a1530, roughness: 0.9, metalness: 0.12 })), false, true);
  base.position.y = -0.3;

  const top = add(new THREE.Mesh(new THREE.CylinderGeometry(8.35, 8.35, 0.09, 72), new THREE.MeshStandardMaterial({ color: 0x0d1b38, roughness: 0.82, metalness: 0.1 })), false, true);
  top.position.y = 0.02;

  [8.15, 6.7, 5.2].forEach((r, index) => {
    const ring = new THREE.Mesh(
      new THREE.RingGeometry(r - 0.015, r + 0.015, 96),
      new THREE.MeshBasicMaterial({ color: index === 0 ? 0x2dd4bf : 0x4f5f8f, transparent: true, opacity: index === 0 ? 0.35 : 0.14, side: THREE.DoubleSide })
    );
    ring.rotation.x = -Math.PI / 2;
    ring.position.y = 0.08;
    world.add(ring);
  });

  const walkway = new THREE.Mesh(new THREE.PlaneGeometry(1.5, 6.4), pathMat);
  walkway.rotation.x = -Math.PI / 2;
  walkway.position.set(0, 0.075, 5.1);
  world.add(walkway);

  const crossPath = new THREE.Mesh(new THREE.PlaneGeometry(13.2, 1.0), pathMat);
  crossPath.rotation.x = -Math.PI / 2;
  crossPath.position.set(0, 0.075, 4.35);
  world.add(crossPath);

  const plaza = new THREE.Mesh(new THREE.CircleGeometry(2.1, 48), glowMat);
  plaza.rotation.x = -Math.PI / 2;
  plaza.position.set(0, 0.07, 3.0);
  world.add(plaza);

  // ------------------------------------------------------------------
  // Main hall
  // ------------------------------------------------------------------
  box(4.6, 2.6, 3.2, cream, 0, 1.3, 0);
  box(5.0, 0.2, 3.6, roof, 0, 2.7, 0);
  box(5.1, 0.06, 3.7, roofDark, 0, 2.59, 0);

  // front steps
  box(2.9, 0.1, 1.15, creamShade, 0, 0.07, 2.05);
  box(2.5, 0.1, 0.85, cream, 0, 0.17, 1.95);
  box(2.1, 0.1, 0.55, creamShade, 0, 0.27, 1.85);

  // columns
  const columnGeometry = new THREE.CylinderGeometry(0.11, 0.13, 1.75, 12);
  for (let i = -2; i <= 2; i += 1) {
    const column = new THREE.Mesh(columnGeometry, cream);
    column.position.set(i * 0.62, 1.18, 1.72);
    add(column);
    box(0.3, 0.09, 0.3, creamShade, i * 0.62, 2.1, 1.72);
    box(0.3, 0.09, 0.3, creamShade, i * 0.62, 0.32, 1.72);
  }

  // pediment
  const pedimentShape = new THREE.Shape();
  pedimentShape.moveTo(-2.25, 0);
  pedimentShape.lineTo(0, 1.0);
  pedimentShape.lineTo(2.25, 0);
  pedimentShape.closePath();
  const pediment = new THREE.Mesh(
    new THREE.ExtrudeGeometry(pedimentShape, { depth: 0.24, bevelEnabled: false }),
    roof
  );
  pediment.position.set(0, 2.72, 1.62);
  add(pediment);

  // dome + drum + cupola
  const drum = new THREE.Mesh(new THREE.CylinderGeometry(1.16, 1.22, 0.36, 32), creamShade);
  drum.position.set(0, 2.98, 0);
  add(drum);

  const dome = new THREE.Mesh(
    new THREE.SphereGeometry(1.1, 36, 20, 0, Math.PI * 2, 0, Math.PI / 2),
    new THREE.MeshStandardMaterial({ color: 0xf4ecdd, roughness: 0.5, metalness: 0.05 })
  );
  dome.position.set(0, 3.14, 0);
  add(dome);

  const cupola = new THREE.Mesh(new THREE.CylinderGeometry(0.2, 0.24, 0.4, 16), cream);
  cupola.position.set(0, 4.32, 0);
  add(cupola);
  const cupolaCap = new THREE.Mesh(new THREE.SphereGeometry(0.22, 16, 10), indigo);
  cupolaCap.position.set(0, 4.56, 0);
  add(cupolaCap);

  // flag
  const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.018, 0.018, 0.8, 8), new THREE.MeshStandardMaterial({ color: 0x94a3b8, metalness: 0.7, roughness: 0.3 }));
  pole.position.set(0, 5.0, 0);
  add(pole);
  const flag = new THREE.Mesh(new THREE.PlaneGeometry(0.46, 0.26, 6, 3), new THREE.MeshStandardMaterial({ color: 0x7c8cff, emissive: 0x4f46e5, emissiveIntensity: 0.45, side: THREE.DoubleSide }));
  flag.position.set(0.25, 5.22, 0);
  add(flag);

  // windows (front + sides)
  const windowGeometry = new THREE.BoxGeometry(0.3, 0.42, 0.05);
  for (let row = 0; row < 2; row += 1) {
    for (let col = -2; col <= 2; col += 1) {
      const windowMesh = new THREE.Mesh(windowGeometry, glass);
      windowMesh.position.set(col * 0.72, 1.02 + row * 0.66, 1.61);
      add(windowMesh, false, false);
    }
  }
  const sideWindowGeometry = new THREE.BoxGeometry(0.05, 0.4, 0.3);
  for (let row = 0; row < 2; row += 1) {
    for (let col = -1; col <= 1; col += 1) {
      const left = new THREE.Mesh(sideWindowGeometry, glass);
      left.position.set(-2.31, 1.02 + row * 0.66, col * 0.8);
      add(left, false, false);
      const right = new THREE.Mesh(sideWindowGeometry, glass);
      right.position.set(2.31, 1.02 + row * 0.66, col * 0.8);
      add(right, false, false);
    }
  }

  // ------------------------------------------------------------------
  // Wings
  // ------------------------------------------------------------------
  const wings = [
    { x: -3.75, z: 0.5, w: 3.3, h: 1.75, d: 2.4 },
    { x: 3.75, z: 0.5, w: 3.3, h: 1.75, d: 2.4 },
  ];
  wings.forEach((wing) => {
    box(wing.w, wing.h, wing.d, cream, wing.x, wing.h / 2, wing.z);
    box(wing.w + 0.28, 0.18, wing.d + 0.28, roof, wing.x, wing.h + 0.09, wing.z);
    box(wing.w + 0.36, 0.05, wing.d + 0.36, roofDark, wing.x, wing.h - 0.02, wing.z);
    for (let row = 0; row < 2; row += 1) {
      for (let col = -1; col <= 1; col += 1) {
        const windowMesh = new THREE.Mesh(windowGeometry, glass);
        windowMesh.position.set(wing.x + col * 0.72, 0.72 + row * 0.56, wing.z + wing.d / 2 + 0.01);
        add(windowMesh, false, false);
      }
    }
    // small roof lantern
    const lantern = new THREE.Mesh(new THREE.CylinderGeometry(0.16, 0.2, 0.3, 12), creamShade);
    lantern.position.set(wing.x, wing.h + 0.3, wing.z);
    add(lantern);
    const lanternTop = new THREE.Mesh(new THREE.SphereGeometry(0.16, 12, 8), indigo);
    lanternTop.position.set(wing.x, wing.h + 0.5, wing.z);
    add(lanternTop);
  });

  // ------------------------------------------------------------------
  // Trees, lamps, floating data nodes
  // ------------------------------------------------------------------
  const treePositions = [];
  for (let i = 0; i < 18; i += 1) {
    const angle = (i / 18) * Math.PI * 2 + 0.22;
    if (Math.abs(angle - Math.PI / 2) < 0.3) continue;
    const distance = 6.35 + ((i * 37) % 11) / 10;
    treePositions.push([Math.cos(angle) * distance, Math.sin(angle) * distance, 0.85 + ((i * 13) % 7) / 10]);
  }
  treePositions.forEach(([x, z, scale], index) => {
    const trunk = new THREE.Mesh(new THREE.CylinderGeometry(0.075, 0.1, 0.62 * scale, 8), trunkMat);
    trunk.position.set(x, 0.31 * scale, z);
    add(trunk);
    const canopy = new THREE.Mesh(new THREE.IcosahedronGeometry(0.5 * scale, 1), index % 2 ? leafMat : leafLight);
    canopy.position.set(x, 0.78 * scale, z);
    add(canopy);
    const canopyTop = new THREE.Mesh(new THREE.IcosahedronGeometry(0.3 * scale, 1), leafMat);
    canopyTop.position.set(x + 0.14, 1.08 * scale, z - 0.08);
    add(canopyTop);
  });

  [[-1.35, 3.5], [1.35, 3.5], [-1.35, 6.0], [1.35, 6.0]].forEach(([x, z]) => {
    const post = new THREE.Mesh(new THREE.CylinderGeometry(0.045, 0.055, 1.35, 8), new THREE.MeshStandardMaterial({ color: 0x3a4a6b, roughness: 0.6, metalness: 0.3 }));
    post.position.set(x, 0.68, z);
    add(post);
    const lamp = new THREE.Mesh(new THREE.SphereGeometry(0.11, 12, 10), new THREE.MeshStandardMaterial({ color: 0xfbbf24, emissive: 0xf59e0b, emissiveIntensity: 1.2 }));
    lamp.position.set(x, 1.4, z);
    add(lamp, false, false);
  });

  const nodes = [];
  const nodeData = [
    [0, 5.5, 0, 0x7c8cff],
    [-3.75, 3.6, 0.5, 0x2dd4bf],
    [3.75, 3.6, 0.5, 0x2dd4bf],
    [0, 6.4, -1.8, 0xa78bfa],
  ];
  nodeData.forEach(([x, y, z, color], index) => {
    const mesh = new THREE.Mesh(
      new THREE.OctahedronGeometry(0.16, 0),
      new THREE.MeshStandardMaterial({ color, emissive: color, emissiveIntensity: 0.9, roughness: 0.2 })
    );
    mesh.position.set(x, y, z);
    mesh.userData = { baseY: y, phase: index * 1.7 };
    world.add(mesh);
    nodes.push(mesh);

    const halo = new THREE.Mesh(
      new THREE.RingGeometry(0.26, 0.3, 24),
      new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.28, side: THREE.DoubleSide })
    );
    halo.position.set(x, y, z);
    halo.userData = { baseY: y, phase: index * 1.7 };
    world.add(halo);
    nodes.push(halo);
  });

  // ------------------------------------------------------------------
  // Particles
  // ------------------------------------------------------------------
  const particleCount = 260;
  const positions = new Float32Array(particleCount * 3);
  for (let i = 0; i < particleCount; i += 1) {
    const angle = Math.random() * Math.PI * 2;
    const distance = 3 + Math.random() * 9;
    positions[i * 3] = Math.cos(angle) * distance;
    positions[i * 3 + 1] = 0.8 + Math.random() * 8;
    positions[i * 3 + 2] = Math.sin(angle) * distance;
  }
  const particleGeometry = new THREE.BufferGeometry();
  particleGeometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
  const particles = new THREE.Points(
    particleGeometry,
    new THREE.PointsMaterial({ color: 0x9db4ff, size: 0.045, transparent: true, opacity: 0.55, depthWrite: false })
  );
  world.add(particles);

  // ------------------------------------------------------------------
  // Lights
  // ------------------------------------------------------------------
  scene.add(new THREE.HemisphereLight(0x9db4ff, 0x050814, 1.35));
  const keyLight = new THREE.DirectionalLight(0xfff4e6, 2.6);
  keyLight.position.set(7, 13, 9);
  keyLight.castShadow = true;
  keyLight.shadow.mapSize.set(1024, 1024);
  keyLight.shadow.camera.left = -11;
  keyLight.shadow.camera.right = 11;
  keyLight.shadow.camera.top = 11;
  keyLight.shadow.camera.bottom = -11;
  keyLight.shadow.camera.near = 1;
  keyLight.shadow.camera.far = 40;
  keyLight.shadow.bias = -0.0006;
  scene.add(keyLight);

  const fillLight = new THREE.DirectionalLight(0x7c8cff, 1.1);
  fillLight.position.set(-9, 6, -7);
  scene.add(fillLight);

  const tealLight = new THREE.PointLight(0x2dd4bf, 22, 15, 2);
  tealLight.position.set(-4.5, 3.2, 5.5);
  scene.add(tealLight);

  const violetLight = new THREE.PointLight(0x8b5cf6, 18, 14, 2);
  violetLight.position.set(5.5, 4.2, -4.5);
  scene.add(violetLight);

  // ------------------------------------------------------------------
  // Interaction + render loop
  // ------------------------------------------------------------------
  let autoRotate = !reducedMotion;
  let dragging = false;
  let lastX = 0;
  let lastY = 0;
  let resumeAt = 0;
  let hoverX = 0;
  let hoverY = 0;
  let active = true;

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
      elevation = clamp(elevation + dy * 0.004, 0.16, 1.02);
    } else {
      const rect = canvas.getBoundingClientRect();
      hoverX = ((event.clientX - rect.left) / rect.width - 0.5) * 0.7;
      hoverY = ((event.clientY - rect.top) / rect.height - 0.5) * -0.35;
    }
  };

  const onPointerUp = () => {
    dragging = false;
    resumeAt = performance.now() + 2200;
  };

  const onWheel = (event) => {
    event.preventDefault();
    radius = clamp(radius + event.deltaY * 0.012, 13, 32);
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
      active = entries[0]?.isIntersecting ?? true;
    },
    { threshold: 0.02 }
  );
  visibility.observe(canvas.closest(".hero") || canvas);

  const clock = new THREE.Clock();
  let elapsed = 0;

  const frame = () => {
    requestAnimationFrame(frame);
    const delta = Math.min(clock.getDelta(), 0.05);
    if (!active || document.hidden) return;
    elapsed += delta;

    if (autoRotate && !dragging && performance.now() > resumeAt) {
      azimuth += delta * 0.075;
    }
    if (!autoRotate) {
      azimuth += (hoverX * 0.0008);
    }

    nodes.forEach((node, index) => {
      const phase = node.userData.phase + elapsed * 0.8;
      node.position.y = node.userData.baseY + Math.sin(phase) * 0.14;
      if (index % 2 === 0) {
        node.rotation.y += delta * 0.7;
        node.rotation.x += delta * 0.25;
      }
    });

    particles.rotation.y += delta * 0.018;
    particles.position.y = Math.sin(elapsed * 0.25) * 0.08;
    flag.rotation.y = Math.sin(elapsed * 2.1) * 0.16;
    tealLight.intensity = 20 + Math.sin(elapsed * 1.3) * 4;
    violetLight.intensity = 16 + Math.cos(elapsed * 1.1) * 3;

    updateCamera();
    renderer.render(scene, camera);
  };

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
    get running() {
      return autoRotate;
    },
  };
}
