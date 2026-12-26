// Voya Racers cars, built in code: curved bodies from side profiles, glass, lights, mirrors, spoilers, exhausts, and
// wheels with tyres, spoked rims, brake discs and callipers. Our own designs (no real makes). Only the phones draw
// these; the server never sees them. Each car merges its fixed parts by material, so one car is ~10 draw calls and
// roughly 10-15k triangles: light enough for cheap phones with six on the road.
import * as THREE from 'three';

// Side profiles, metres. Length runs rear (-) to front (+). wheels: [rear x, front x], r: wheel radius.
// belt: the shoulder line; cabin: [windscreen base x, roof front x, roof rear x, rear glass base x, roof height].
export const MODELS = {
  sprinter: { len: 3.7, w: 1.75, r: 0.31, wheels: [-1.2, 1.15], clear: 0.16, nose: 0.62, tail: 0.95, belt: 0.88, cabin: [0.75, 0.15, -1.25, -1.68, 1.48], spoiler: false, rim: 5, calliper: '#c9ccd2' },
  bolt: { len: 4.25, w: 1.86, r: 0.33, wheels: [-1.35, 1.35], clear: 0.12, nose: 0.5, tail: 0.78, belt: 0.74, cabin: [0.55, -0.1, -0.85, -1.75, 1.2], spoiler: 'lip', rim: 10, calliper: '#e5484d' },
  grip: { len: 4.0, w: 1.85, r: 0.36, wheels: [-1.28, 1.25], clear: 0.28, nose: 0.78, tail: 1.0, belt: 1.02, cabin: [0.7, 0.05, -1.2, -1.62, 1.62], spoiler: 'roof', rim: 6, calliper: '#f5b301', lights: true },
  tank: { len: 4.6, w: 2.0, r: 0.36, wheels: [-1.5, 1.4], clear: 0.15, nose: 0.75, tail: 0.88, belt: 0.86, cabin: [0.3, -0.35, -1.1, -1.7, 1.32], spoiler: 'duck', rim: 5, calliper: '#1f1f1f', scoop: true },
  comet: { len: 4.45, w: 1.98, r: 0.34, wheels: [-1.45, 1.38], clear: 0.1, nose: 0.4, tail: 0.75, belt: 0.68, cabin: [0.75, 0.1, -0.7, -1.4, 1.1], spoiler: 'wing', rim: 7, calliper: '#f5b301', vents: true },
  phantom: { len: 4.65, w: 2.02, r: 0.35, wheels: [-1.52, 1.45], clear: 0.09, nose: 0.36, tail: 0.7, belt: 0.64, cabin: [0.9, 0.2, -0.55, -1.45, 1.06], spoiler: 'wing', rim: 10, calliper: '#7df9ff', glow: true, vents: true },
};

// ---------- shared materials (one set for every car; only the paint is per car) ----------
const M = {
  glass: new THREE.MeshStandardMaterial({ color: '#0c1622', metalness: 0.6, roughness: 0.04, side: THREE.DoubleSide }),
  trim: new THREE.MeshStandardMaterial({ color: '#16181c', metalness: 0.3, roughness: 0.55 }),
  chrome: new THREE.MeshStandardMaterial({ color: '#e8ecf2', metalness: 1, roughness: 0.12 }),
  tyre: new THREE.MeshStandardMaterial({ color: '#1a1a1a', metalness: 0, roughness: 0.92 }),
  rim: new THREE.MeshStandardMaterial({ color: '#c7ccd4', metalness: 0.95, roughness: 0.22 }),
  disc: new THREE.MeshStandardMaterial({ color: '#7d8188', metalness: 0.85, roughness: 0.38 }),
  head: new THREE.MeshStandardMaterial({ color: '#ffffff', emissive: '#fff6dc', emissiveIntensity: 1.6, metalness: 0.2, roughness: 0.15 }),
  drl: new THREE.MeshBasicMaterial({ color: '#dff4ff' }),
  tail: new THREE.MeshStandardMaterial({ color: '#5a0008', emissive: '#ff1a2a', emissiveIntensity: 0.6, roughness: 0.3 }),
  plate: new THREE.MeshStandardMaterial({ color: '#f2f2f2', roughness: 0.6 }),
  under: new THREE.MeshStandardMaterial({ color: '#0d0e10', roughness: 1 }),
  glow: new THREE.MeshBasicMaterial({ color: '#7df9ff', transparent: true, opacity: 0.75 }),
};
const callipers = new Map();
const calliperMat = (c) => callipers.get(c) ?? (callipers.set(c, new THREE.MeshStandardMaterial({ color: c, metalness: 0.3, roughness: 0.4 })), callipers.get(c));
// Cheap phones get plain metallic paint; the rest get a clear coat over it (one extra shader layer).
const LOW = (navigator.hardwareConcurrency ?? 4) <= 4 || (navigator.deviceMemory ?? 4) <= 3;
const paints = new Map();
export function paintMat(color) {
  if (!paints.has(color)) paints.set(color, LOW
    ? new THREE.MeshStandardMaterial({ color, metalness: 0.5, roughness: 0.28 })
    : new THREE.MeshPhysicalMaterial({ color, metalness: 0.55, roughness: 0.32, clearcoat: 1, clearcoatRoughness: 0.06 }));
  return paints.get(color);
}

// A soft round shadow under each car (a texture, not real shadows: those cost too much on phones).
const shadowTex = (() => {
  const c = document.createElement('canvas'); c.width = c.height = 128;
  const g = c.getContext('2d'), grd = g.createRadialGradient(64, 64, 10, 64, 64, 64);
  grd.addColorStop(0, 'rgba(0,0,0,.55)'); grd.addColorStop(1, 'rgba(0,0,0,0)');
  g.fillStyle = grd; g.fillRect(0, 0, 128, 128);
  return new THREE.CanvasTexture(c);
})();
const shadowMat = new THREE.MeshBasicMaterial({ map: shadowTex, transparent: true, depthWrite: false });

// ---------- geometry helpers ----------
// Bakes each part's transform and joins parts that share a material, so a car is a handful of draw calls.
function mergeByMaterial(parts) {
  const byMat = new Map();
  for (const { geo, mat, m } of parts) {
    const g = geo.index ? geo.toNonIndexed() : geo.clone();
    g.applyMatrix4(m);
    if (!g.attributes.normal) g.computeVertexNormals();
    if (!byMat.has(mat)) byMat.set(mat, []);
    byMat.get(mat).push(g);
  }
  const out = [];
  for (const [mat, list] of byMat) {
    let n = 0;
    for (const g of list) n += g.attributes.position.count;
    const pos = new Float32Array(n * 3), nor = new Float32Array(n * 3);
    let o = 0;
    for (const g of list) { pos.set(g.attributes.position.array, o * 3); nor.set(g.attributes.normal.array, o * 3); o += g.attributes.position.count; g.dispose(); }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
    geo.computeBoundingSphere();
    out.push(new THREE.Mesh(geo, mat));
  }
  return out;
}
const mat4 = (x = 0, y = 0, z = 0, rx = 0, ry = 0, rz = 0, sx = 1, sy = 1, sz = 1) =>
  new THREE.Matrix4().compose(new THREE.Vector3(x, y, z), new THREE.Quaternion().setFromEuler(new THREE.Euler(rx, ry, rz)), new THREE.Vector3(sx, sy, sz));
const box = (w, h, d) => new THREE.BoxGeometry(w, h, d);

// A side profile extruded across the car's width with rounded edges, turned so length runs along +z.
function extrudeSide(shape, width, bevel) {
  // bevelOffset keeps the rounded edge inside the outline, so lights and glass sit on the surface, not under it.
  const g = new THREE.ExtrudeGeometry(shape, { depth: width - bevel * 2, bevelEnabled: true, bevelThickness: bevel, bevelSize: bevel, bevelOffset: -bevel, bevelSegments: 2, curveSegments: 14 });
  g.translate(0, 0, -(width - bevel * 2) / 2);
  g.rotateY(-Math.PI / 2); // shape x (length) -> world z
  return smooth(g, 40);
}

// Smooth shading across curved panels but keep sharp creases (above `deg`), so the body doesn't look banded.
function smooth(geo, deg) {
  const g = geo.index ? geo.toNonIndexed() : geo;
  const p = g.attributes.position.array, n = p.length / 9, fn = new Float32Array(n * 3);
  const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3();
  for (let f = 0; f < n; f++) {
    a.fromArray(p, f * 9); b.fromArray(p, f * 9 + 3); c.fromArray(p, f * 9 + 6);
    c.sub(b); a.sub(b); c.cross(a).normalize().toArray(fn, f * 3);
  }
  const key = (i) => `${Math.round(p[i * 3] * 1e4)},${Math.round(p[i * 3 + 1] * 1e4)},${Math.round(p[i * 3 + 2] * 1e4)}`;
  const at = new Map();
  for (let i = 0; i < n * 3; i++) { const k = key(i); (at.get(k) ?? at.set(k, []).get(k)).push(i); }
  const cos = Math.cos((deg * Math.PI) / 180), out = new Float32Array(n * 9);
  for (let i = 0; i < n * 3; i++) {
    const f = Math.floor(i / 3), fx = fn[f * 3], fy = fn[f * 3 + 1], fz = fn[f * 3 + 2];
    let x = 0, y = 0, z = 0;
    for (const j of at.get(key(i))) {
      const h = Math.floor(j / 3), hx = fn[h * 3], hy = fn[h * 3 + 1], hz = fn[h * 3 + 2];
      if (fx * hx + fy * hy + fz * hz >= cos) { x += hx; y += hy; z += hz; }
    }
    const l = Math.hypot(x, y, z) || 1;
    out[i * 3] = x / l; out[i * 3 + 1] = y / l; out[i * 3 + 2] = z / l;
  }
  g.setAttribute('normal', new THREE.BufferAttribute(out, 3));
  return g;
}

// The lower body: nose, bonnet, shoulder, boot, tail, with arches cut for the wheels.
function bodyShape(c) {
  const L = c.len / 2, y0 = c.clear, ar = c.r * 1.18, [xr, xf] = c.wheels, wy = c.r;
  const s = new THREE.Shape();
  s.moveTo(-L + 0.12, y0);
  s.lineTo(xr - ar, y0);
  s.absarc(xr, wy, ar, Math.PI, 0, true);
  s.lineTo(xf - ar, y0);
  s.absarc(xf, wy, ar, Math.PI, 0, true);
  s.lineTo(L - 0.12, y0);
  s.quadraticCurveTo(L + 0.02, y0, L, y0 + 0.14); // chin
  s.quadraticCurveTo(L + 0.02, c.nose, L - 0.22, c.nose + 0.04); // nose
  s.quadraticCurveTo(c.cabin[0] + 0.4, c.belt - 0.02, c.cabin[0], c.belt); // bonnet up to the windscreen
  s.lineTo(c.cabin[3], c.belt); // along the shoulder
  s.quadraticCurveTo(-L + 0.25, c.belt + 0.02, -L + 0.06, c.tail); // boot
  s.quadraticCurveTo(-L - 0.03, (c.tail + y0) / 2, -L + 0.12, y0); // tail
  return s;
}
// The cabin: windscreen, roof, rear glass.
function cabinShape(c) {
  const [a, b, d, e, top] = c.cabin;
  const s = new THREE.Shape();
  s.moveTo(a, c.belt - 0.02);
  s.quadraticCurveTo(a - 0.08, (c.belt + top) / 2 + 0.05, b, top);
  s.quadraticCurveTo((b + d) / 2, top + 0.04, d, top);
  s.quadraticCurveTo(e + 0.05, (c.belt + top) / 2 + 0.05, e, c.belt - 0.02);
  s.lineTo(a, c.belt - 0.02);
  return s;
}
// ---------- wheels ----------
// Tyre with a rounded sidewall (lathe), a dished rim with spokes, a centre cap, a brake disc and a calliper.
// The calliper stays still while the wheel spins, so it's apart from the turning group.
const tyreGeo = new Map();
function tyre(r) {
  if (tyreGeo.has(r)) return tyreGeo.get(r);
  const w = 0.24, pts = [];
  const inner = r * 0.66;
  pts.push(new THREE.Vector2(inner, -w / 2));
  for (let i = 0; i <= 8; i++) { const a = -Math.PI / 2 + (i / 8) * Math.PI; pts.push(new THREE.Vector2(r - 0.05 + Math.cos(a) * 0.05, Math.sin(a) * (w / 2))); }
  pts.push(new THREE.Vector2(inner, w / 2));
  const g = new THREE.LatheGeometry(pts, 24);
  g.rotateZ(Math.PI / 2); // axle along x
  tyreGeo.set(r, g);
  return g;
}
function wheel(c, side) {
  const r = c.r, spin = new THREE.Group(), parts = [];
  const o = side * 0.04; // outer face
  parts.push({ geo: tyre(r), mat: M.tyre, m: mat4() });
  const dish = new THREE.CylinderGeometry(r * 0.66, r * 0.6, 0.2, 24, 1, true); dish.rotateZ(Math.PI / 2);
  parts.push({ geo: dish, mat: M.rim, m: mat4() });
  const face = new THREE.RingGeometry(r * 0.5, r * 0.66, 24, 1); face.rotateY(Math.PI / 2 * side);
  parts.push({ geo: face, mat: M.rim, m: mat4(side * 0.1) });
  for (let k = 0; k < c.rim; k++) {
    const a = (k / c.rim) * Math.PI * 2;
    parts.push({ geo: box(0.03, r * 0.5, c.rim > 6 ? 0.035 : 0.07), mat: M.rim, m: mat4(side * 0.09, Math.cos(a) * r * 0.3, Math.sin(a) * r * 0.3, a, 0, 0) });
  }
  const cap = new THREE.CylinderGeometry(r * 0.11, r * 0.13, 0.04, 12); cap.rotateZ(Math.PI / 2);
  parts.push({ geo: cap, mat: M.chrome, m: mat4(side * 0.11) });
  const disc = new THREE.CylinderGeometry(r * 0.5, r * 0.5, 0.03, 20); disc.rotateZ(Math.PI / 2);
  parts.push({ geo: disc, mat: M.disc, m: mat4(-o) });
  mergeByMaterial(parts).forEach((m) => spin.add(m));
  const hub = new THREE.Group();
  hub.add(spin);
  const cal = new THREE.Mesh(box(0.08, r * 0.35, r * 0.28), calliperMat(c.calliper));
  cal.position.set(side * 0.02, r * 0.18, -r * 0.3);
  hub.add(cal);
  return { hub, spin };
}

// ---------- the car ----------
export function buildCar(model, color) {
  const c = MODELS[model] ?? MODELS.sprinter;
  const L = c.len / 2, W = c.w / 2;
  const paint = paintMat(color);
  const tail = M.tail.clone(); // each car's own, so only that car's brake lights glow
  const parts = [];
  parts.push({ geo: extrudeSide(bodyShape(c), c.w, 0.07), mat: paint, m: mat4() });
  // Cabin: tinted glass all round, with a painted roof panel and slim pillars over it.
  const [a, b, d, e, top] = c.cabin;
  parts.push({ geo: extrudeSide(cabinShape(c), c.w * 0.84, 0.06), mat: M.glass, m: mat4() });
  parts.push({ geo: box(c.w * 0.8, 0.05, b - d), mat: paint, m: mat4(0, top + 0.005, (b + d) / 2) });
  const pillar = (x1, y1, x2, y2) => {
    const len = Math.hypot(x2 - x1, y2 - y1), ang = -Math.atan2(y2 - y1, x2 - x1);
    for (const side of [1, -1]) parts.push({ geo: box(0.07, 0.05, len), mat: paint, m: mat4(side * c.w * 0.41, (y1 + y2) / 2, (x1 + x2) / 2, ang, 0, 0) });
  };
  pillar(a - 0.02, c.belt, b, top); // A pillar
  pillar(e + 0.02, c.belt, d, top); // C pillar
  for (const side of [1, -1]) parts.push({ geo: box(0.05, top - c.belt, 0.07), mat: M.trim, m: mat4(side * c.w * 0.415, (top + c.belt) / 2, (a + e) / 2 + 0.15) }); // B pillar
  // Front: grille, splitter, headlights with running lights, plate.
  parts.push({ geo: box(c.w * 0.5, 0.16, 0.1), mat: M.trim, m: mat4(0, c.clear + 0.24, L - 0.02) });
  parts.push({ geo: box(c.w * 0.86, 0.04, 0.22), mat: M.trim, m: mat4(0, c.clear + 0.03, L - 0.06) });
  for (const side of [1, -1]) {
    parts.push({ geo: box(0.38, 0.1, 0.12), mat: M.head, m: mat4(side * (W - 0.32), c.nose - 0.04, L - 0.03, 0.3, 0, 0) });
    parts.push({ geo: box(0.36, 0.03, 0.04), mat: M.drl, m: mat4(side * (W - 0.32), c.nose - 0.12, L + 0.0) });
  }
  parts.push({ geo: box(0.42, 0.11, 0.02), mat: M.plate, m: mat4(0, c.clear + 0.26, L + 0.04) });
  // Rear: light bar, diffuser, exhausts, plate.
  parts.push({ geo: box(c.w * 0.78, 0.07, 0.06), mat: tail, m: mat4(0, c.tail - 0.1, -L + 0.06) });
  for (const side of [1, -1]) parts.push({ geo: box(0.3, 0.12, 0.07), mat: tail, m: mat4(side * (W - 0.24), c.tail - 0.1, -L + 0.07) });
  parts.push({ geo: box(c.w * 0.74, 0.1, 0.24), mat: M.trim, m: mat4(0, c.clear + 0.06, -L + 0.12) });
  const pipe = new THREE.CylinderGeometry(0.055, 0.06, 0.18, 14); pipe.rotateX(Math.PI / 2);
  for (const side of [1, -1]) parts.push({ geo: pipe, mat: M.chrome, m: mat4(side * (W - 0.45), c.clear + 0.1, -L - 0.02) });
  parts.push({ geo: box(0.42, 0.11, 0.02), mat: M.plate, m: mat4(0, c.tail - 0.3, -L + 0.02) });
  // Sides: mirrors on stalks, sill trims, door handles.
  for (const side of [1, -1]) {
    parts.push({ geo: box(0.05, 0.05, 0.12), mat: M.trim, m: mat4(side * (c.w * 0.44), c.belt + 0.06, a - 0.05) });
    parts.push({ geo: box(0.16, 0.11, 0.2), mat: paint, m: mat4(side * (c.w * 0.5 + 0.05), c.belt + 0.1, a - 0.08) });
    parts.push({ geo: box(0.02, 0.06, 1.6), mat: M.trim, m: mat4(side * (W + 0.005), c.clear + 0.14, (c.wheels[0] + c.wheels[1]) / 2) });
    parts.push({ geo: box(0.02, 0.025, 0.12), mat: M.chrome, m: mat4(side * (W + 0.01), c.belt - 0.08, (a + e) / 2 + 0.1) });
  }
  // Flared fenders only where a wheel arch rises above a low bonnet or boot (it would leave a hole there).
  const fender = new THREE.CylinderGeometry(c.r * 1.18 + 0.03, c.r * 1.18 + 0.03, 0.36, 18, 1, true, 0, Math.PI);
  fender.rotateZ(Math.PI / 2);
  for (const [z, surf] of [[c.wheels[1], c.nose], [c.wheels[0], c.tail]])
    if (c.r * 2.18 > surf - 0.05) for (const side of [1, -1]) parts.push({ geo: fender, mat: paint, m: mat4(side * (W - 0.18), c.r, z) });
  // Underbody between the arches, so the road doesn't show through.
  parts.push({ geo: box(c.w * 0.9, 0.08, c.len * 0.86), mat: M.under, m: mat4(0, c.clear + 0.06, 0) });
  // Per model extras.
  if (c.spoiler === 'wing') {
    parts.push({ geo: box(c.w * 0.92, 0.04, 0.32), mat: M.trim, m: mat4(0, c.tail + 0.32, -L + 0.3, -0.1, 0, 0) });
    for (const side of [1, -1]) {
      parts.push({ geo: box(0.04, 0.32, 0.12), mat: M.trim, m: mat4(side * 0.45, c.tail + 0.15, -L + 0.32) });
      parts.push({ geo: box(0.02, 0.14, 0.36), mat: paint, m: mat4(side * (c.w * 0.46), c.tail + 0.33, -L + 0.3) });
    }
  } else if (c.spoiler === 'lip') parts.push({ geo: box(c.w * 0.8, 0.04, 0.12), mat: M.trim, m: mat4(0, c.tail + 0.03, -L + 0.12, -0.25, 0, 0) });
  else if (c.spoiler === 'duck') parts.push({ geo: box(c.w * 0.84, 0.06, 0.18), mat: paint, m: mat4(0, c.tail + 0.05, -L + 0.14, -0.35, 0, 0) });
  else if (c.spoiler === 'roof') parts.push({ geo: box(c.w * 0.72, 0.04, 0.2), mat: paint, m: mat4(0, top + 0.02, d - 0.08, -0.15, 0, 0) });
  if (c.lights) { // rally roof light bar
    parts.push({ geo: box(c.w * 0.6, 0.06, 0.08), mat: M.trim, m: mat4(0, top + 0.08, b - 0.05) });
    for (let k = -1.5; k <= 1.5; k++) parts.push({ geo: new THREE.CylinderGeometry(0.06, 0.06, 0.05, 12).rotateX(Math.PI / 2), mat: M.head, m: mat4(k * 0.22, top + 0.1, b) });
  }
  if (c.scoop) parts.push({ geo: box(0.5, 0.1, 0.7), mat: M.trim, m: mat4(0, c.belt - 0.02, (c.cabin[0] + L) / 2 - 0.1, 0.06, 0, 0) });
  if (c.vents) for (const side of [1, -1]) parts.push({ geo: box(0.03, 0.16, 0.5), mat: M.trim, m: mat4(side * (W + 0.005), c.belt - 0.22, c.wheels[0] + 0.62) });
  if (c.glow) parts.push({ geo: box(c.w * 0.92, 0.02, c.len * 0.8), mat: M.glow, m: mat4(0, 0.04, 0) });

  const car = new THREE.Group();
  mergeByMaterial(parts).forEach((m) => car.add(m));
  const shadow = new THREE.Mesh(new THREE.PlaneGeometry(c.w * 1.5, c.len * 1.25), shadowMat);
  shadow.rotation.x = -Math.PI / 2; shadow.position.y = 0.02;
  car.add(shadow);
  // Wheels: front pair steers, all four spin.
  const wheels = [];
  for (const [x, z, front] of [[1, c.wheels[1], true], [-1, c.wheels[1], true], [1, c.wheels[0], false], [-1, c.wheels[0], false]]) {
    const w = wheel(c, x);
    w.hub.position.set(x * (W - 0.14), c.r, z);
    car.add(w.hub);
    wheels.push({ ...w, front });
  }
  car.userData = { wheels, r: c.r, tail, dist: 0, h: null, v: 0, steer: 0 };
  return car;
}

// Each frame, from what's already drawn (position, heading, speed): wheels roll with the speed, the front wheels
// turn with how fast the car is turning, and the brake lights glow while it slows down.
export function animateCar(car, h, v, dt) {
  const u = car.userData;
  if (dt <= 0) return;
  let dh = u.h === null ? 0 : h - u.h;
  dh = Math.atan2(Math.sin(dh), Math.cos(dh));
  u.steer += (Math.max(-0.45, Math.min(0.45, (dh / dt) * 0.35)) - u.steer) * Math.min(1, dt * 10);
  const slowing = v < u.v - 4 * dt;
  u.tail.emissiveIntensity += ((slowing ? 2.4 : 0.6) - u.tail.emissiveIntensity) * Math.min(1, dt * 12);
  u.h = h; u.v = v; u.dist += v * dt;
  for (const w of u.wheels) {
    w.spin.rotation.x = u.dist / u.r;
    if (w.front) w.hub.rotation.y = u.steer;
  }
}
