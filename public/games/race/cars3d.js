// Voya Racers cars. One detailed car (assets/car.glb: body, glass, cabin with seats, lights, brakes, treaded tyres) is
// reshaped into six models of our own, each with its own fittings. It comes in two versions: about 80,000 triangles
// close up and 27,000 further away. Only the phones draw these; the server never sees them. Credit: assets/README.md.
import * as THREE from 'three';
import { GLTFLoader } from '/games/vendor/three/GLTFLoader.js';
import { MeshoptDecoder } from '/games/vendor/three/meshopt_decoder.module.js';
import { RoundedBoxGeometry } from '/games/vendor/three/RoundedBoxGeometry.js';

// w, len: width and length (1 = the original, 2.3 x 4.4 m). roof: cabin height. tail, nose: metres the back and the
// bonnet are raised (a raised tail makes a hatchback). ride: ground clearance added. wheel: wheel size.
export const MODELS = {
  sprinter: { w: 0.9, len: 0.92, roof: 1.75, tail: 0.27, nose: 0.05, ride: 0.07, wheel: 0.94, rim: '#c9ced6', accent: '#1d1f23', seat: '#3b3f46', calliper: '#c9ccd2' },
  bolt: { w: 0.96, len: 1, roof: 1.25, tail: 0.07, nose: 0, ride: 0.07, wheel: 1, rim: '#3a3d43', accent: '#17181b', seat: '#8c1c22', calliper: '#e5484d', lip: true },
  grip: { w: 0.95, len: 0.95, roof: 1.95, tail: 0.24, nose: 0.08, ride: 0.2, wheel: 1.1, rim: '#e9e4d6', accent: '#202124', seat: '#a97a10', calliper: '#f5b301', rally: true },
  tank: { w: 1, len: 1.06, roof: 1.45, tail: 0.13, nose: 0.13, ride: 0.12, wheel: 1.08, rim: '#24262a', accent: '#111214', seat: '#4a2f1c', calliper: '#8f1d1d', scoop: true, lip: true },
  comet: { w: 0.98, len: 1.02, roof: 1.05, tail: 0.02, nose: 0, ride: 0.06, wheel: 1, rim: '#b9954a', accent: '#15161a', seat: '#a1741c', calliper: '#f5b301', wing: true },
  phantom: { w: 1.01, len: 1.07, roof: 0.92, tail: 0.04, nose: -0.03, ride: 0.05, wheel: 1.03, rim: '#1c1e22', accent: '#101114', seat: '#1d6f78', calliper: '#7df9ff', wing: true, glow: true },
};
const BELT = 0.8, WHEEL_Y = 0.384, AXLES = [1.485, -1.314], TRACK = 0.98; // the original's shoulder height and wheel places
export const roofOf = (model) => { const c = MODELS[model] ?? MODELS.sprinter, d = 1.15 - BELT; return 1.15 + ((c.roof - 1) * d * d) / (d + 0.08) + c.ride; };

// ---------- shared materials (one set for every car; paint, accents and brake lights vary) ----------
const std = (color, metalness, roughness, more) => new THREE.MeshStandardMaterial({ color, metalness, roughness, ...more });
const M = {
  glass: std('#0b1218', 0.2, 0.04, { transparent: true, opacity: 0.72, depthWrite: false, envMapIntensity: 1.5 }),
  trim: std('#141518', 0.3, 0.55), inside: std('#1b1c1f', 0, 0.85), wiper: std('#0b0b0c', 0.2, 0.6),
  carbon: std('#1a1b1e', 0.5, 0.3), mirror: std('#dfe5ec', 1, 0.05), disc: std('#8a8d93', 0.9, 0.35),
  head: std('#ffffff', 0.1, 0.15, { emissive: '#fff0cf', emissiveIntensity: 3 }), signal: std('#c25a08', 0, 0.3, { emissive: '#ff7a10', emissiveIntensity: 0.25 }),
  tail: std('#5a0008', 0, 0.3, { emissive: '#ff1420', emissiveIntensity: 0.9 }), glow: new THREE.MeshBasicMaterial({ color: '#7df9ff', transparent: true, depthWrite: false, blending: THREE.AdditiveBlending }),
};
const made = new Map();
const once = (key, make) => made.get(key) ?? (made.set(key, make()), made.get(key));
// Cheap phones get plain metallic paint; the rest get a clear coat over it (one extra shader layer).
const LOW = (navigator.hardwareConcurrency ?? 4) <= 4 || (navigator.deviceMemory ?? 4) <= 3;
// Worn edges: where the body bends sharply (how fast the normal turns per metre on screen) the paint has rubbed off to
// bare metal, in patches; and mud has dried on the lower body.
function wear(mat) {
  mat.onBeforeCompile = (s) => {
    s.vertexShader = s.vertexShader.replace('#include <common>', '#include <common>\nvarying vec3 vObj;').replace('#include <begin_vertex>', '#include <begin_vertex>\nvObj = position;');
    s.fragmentShader = s.fragmentShader.replace('#include <common>', `#include <common>
      varying vec3 vObj;
      float h3(vec3 p){ p = fract(p * .3183099 + .1); p *= 17.; return fract(p.x * p.y * p.z * (p.x + p.y + p.z)); }
      float n3(vec3 x){ vec3 i = floor(x), f = fract(x); f = f * f * (3. - 2. * f);
        return mix(mix(mix(h3(i), h3(i + vec3(1,0,0)), f.x), mix(h3(i + vec3(0,1,0)), h3(i + vec3(1,1,0)), f.x), f.y), mix(mix(h3(i + vec3(0,0,1)), h3(i + vec3(1,0,1)), f.x), mix(h3(i + vec3(0,1,1)), h3(i + vec3(1,1,1)), f.x), f.y), f.z); }`)
      .replace('#include <metalnessmap_fragment>', `#include <metalnessmap_fragment>
      { vec3 nn = normalize(vNormal); float bend = length(fwidth(nn)) / (length(fwidth(vViewPosition)) + 1e-5);
        float grit = n3(vObj * 7. + 3.) * .6 + n3(vObj * 19.) * .4;
        float worn = smoothstep(9., 30., bend) * smoothstep(.44, .6, grit) * smoothstep(24., 9., length(vViewPosition));
        diffuseColor.rgb = mix(diffuseColor.rgb, vec3(.62, .58, .54), worn * .75); metalnessFactor = mix(metalnessFactor, .95, worn); roughnessFactor = mix(roughnessFactor, .42, worn);
        float mud = smoothstep(.72, .18, vObj.y + (grit - .5) * .75);
        diffuseColor.rgb = mix(diffuseColor.rgb, vec3(.13, .09, .065), mud * .8); metalnessFactor *= 1. - mud * .85; roughnessFactor = mix(roughnessFactor, .95, mud * .85); }`);
  };
  return mat;
}
const paintMat = (color) => once(`paint${color}`, () => wear(LOW ? std(color, 0.55, 0.34) : new THREE.MeshPhysicalMaterial({ color, metalness: 0.6, roughness: 0.38, clearcoat: 1, clearcoatRoughness: 0.07 })));

// A soft dark patch under each car, where the sky's light can't reach (the sun's shadow is a real one, see world.js).
function shadowGlow() { // the same soft oval in white on black
  const c = document.createElement('canvas'); c.width = c.height = 64;
  const g = c.getContext('2d'), grd = g.createRadialGradient(32, 32, 4, 32, 32, 32);
  grd.addColorStop(0, '#fff'); grd.addColorStop(1, '#000');
  g.fillStyle = grd; g.fillRect(0, 0, 64, 64);
  return new THREE.CanvasTexture(c);
}
const shadowTex = (() => {
  const c = document.createElement('canvas'); c.width = c.height = 128;
  const g = c.getContext('2d'), grd = g.createRadialGradient(64, 64, 10, 64, 64, 64);
  grd.addColorStop(0, 'rgba(0,0,0,.55)'); grd.addColorStop(1, 'rgba(0,0,0,0)');
  g.fillStyle = grd; g.fillRect(0, 0, 128, 128);
  return new THREE.CanvasTexture(c);
})();
M.glow.alphaMap = shadowGlow(); M.glow.opacity = 0.7;
const shadowMat = new THREE.MeshBasicMaterial({ map: shadowTex, transparent: true, depthWrite: false });

// ---------- the model file ----------
let parts = null; // { near: { paint: geometry, ..., w_rim: ... }, far: { ... } }, and the tyres' own materials
const file = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder).loadAsync('assets/car.glb').then((g) => {
  g.scene.updateMatrixWorld(true);
  const out = { near: {}, far: {}, mats: {} };
  g.scene.traverse((o) => {
    if (!o.isMesh) return;
    const [, lod, name] = /^(near|far)_(.+)$/.exec(o.name) ?? /^(near|far)_(.+)$/.exec(o.parent.name);
    // Unpacked to plain numbers, in metres, so it can be reshaped. Wheels are centred on their axle.
    const src = o.geometry, n = src.attributes.position.count, pos = new Float32Array(n * 3), nor = new Float32Array(n * 3), v = new THREE.Vector3(), nm = new THREE.Matrix3().getNormalMatrix(o.matrixWorld);
    for (let i = 0; i < n; i++) {
      v.fromBufferAttribute(src.attributes.position, i).applyMatrix4(o.matrixWorld);
      if (name.startsWith('w_')) v.sub(new THREE.Vector3(TRACK, WHEEL_Y, AXLES[0]));
      v.toArray(pos, i * 3);
      v.fromBufferAttribute(src.attributes.normal, i).applyMatrix3(nm).normalize().toArray(nor, i * 3);
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3)); geo.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
    if (src.attributes.uv) geo.setAttribute('uv', src.attributes.uv);
    geo.setIndex(src.index);
    out[lod][name] = geo;
    if (/tyre|tread/.test(name)) out.mats[name] = Object.assign(o.material, { color: new THREE.Color('#26241f'), roughness: 0.95, metalness: 0 });
  });
  parts = out;
});

// Where a point of the original body goes on this model.
const { smoothstep } = THREE.MathUtils;
function warp(c, v) {
  let { x, y, z } = v;
  const d = y - BELT;
  if (d > 0) y += ((c.roof - 1) * d * d) / (d + 0.08);
  y += c.tail * smoothstep(-z, 0.35, 1.5) * smoothstep(v.y, 0.4, 0.95);
  y += c.nose * smoothstep(z, 0.6, 1.8) * smoothstep(v.y, 0.3, 0.8);
  return v.set(x * c.w, y + c.ride, z * c.len);
}
function reshape(geo, c) {
  const p = geo.attributes.position, n = geo.attributes.normal, pos = new Float32Array(p.count * 3), nor = new Float32Array(p.count * 3), E = 0.002;
  const v = new THREE.Vector3(), o = new THREE.Vector3(), t = new THREE.Vector3(), b = new THREE.Vector3(), nn = new THREE.Vector3();
  for (let i = 0; i < p.count; i++) {
    v.fromBufferAttribute(p, i); warp(c, o.copy(v)).toArray(pos, i * 3);
    // The normal: two directions along the surface, reshaped too, then crossed.
    nn.fromBufferAttribute(n, i);
    t.set(-nn.z, 0, nn.x); if (t.lengthSq() < 0.01) t.set(0, nn.z, -nn.y); t.normalize(); b.crossVectors(nn, t);
    warp(c, t.multiplyScalar(E).add(v)).sub(o); warp(c, b.multiplyScalar(E).add(v)).sub(o);
    nn.crossVectors(t, b).normalize().toArray(nor, i * 3);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3)); g.setAttribute('normal', new THREE.BufferAttribute(nor, 3)); g.setIndex(geo.index);
  return g;
}

// ---------- the car ----------
const CASTS = /^(paint|accent|trim|inside|w_tyreside|w_tread)$/;
export function buildCar(model, color) {
  const key = MODELS[model] ? model : 'sprinter', c = MODELS[key], car = new THREE.Group();
  const u = (car.userData = { wheels: [], r: 0.36 * c.wheel, tail: M.tail.clone(), dist: 0, h: null, v: 0, steer: 0 }); // each car's own brake lights
  const shadow = new THREE.Mesh(new THREE.PlaneGeometry(3 * c.w, 5.4 * c.len), shadowMat);
  shadow.rotation.x = -Math.PI / 2; shadow.position.y = 0.03;
  car.add(shadow);
  const mats = { ...M, tail: u.tail, paint: paintMat(color), accent: once(`acc${key}`, () => wear(std(c.accent, 0.4, 0.42))), seat: once(`seat${key}`, () => std(c.seat, 0, 0.7)), w_rim: once(`rim${key}`, () => std(c.rim, 0.85, 0.32)), w_disc: M.disc, w_calliper: once(`cal${key}`, () => std(c.calliper, 0.3, 0.4)) };
  const mesh = (geo, name) => { const m = new THREE.Mesh(geo, mats[name] ?? parts.mats[name]); m.castShadow = CASTS.test(name); m.receiveShadow = name !== 'glass'; if (name === 'glass') m.renderOrder = 2; return m; };
  const fill = () => {
    const lod = new THREE.LOD();
    car.add(lod);
    for (const [level, from] of [['near', 0], ['far', LOW ? 12 : 15]]) {
      const g = new THREE.Group();
      for (const [name, geo] of Object.entries(parts[level])) if (!name.startsWith('w_')) g.add(mesh(once(`${key}${level}${name}`, () => reshape(geo, c)), name));
      // Wheels: front pair steers, all four spin; the calliper stays put.
      AXLES.forEach((z, axle) => [1, -1].forEach((side) => {
        const hub = new THREE.Group(), turn = new THREE.Group(), spin = new THREE.Group();
        for (const [name, geo] of Object.entries(parts[level])) if (name.startsWith('w_')) (name === 'w_calliper' ? turn : spin).add(mesh(geo, name));
        turn.add(spin); turn.rotation.y = side > 0 ? 0 : Math.PI; turn.scale.setScalar(c.wheel);
        hub.add(turn); hub.position.set(side * TRACK * c.w, u.r, z * c.len); // on the ground, whatever the ride height
        g.add(hub);
        u.wheels.push({ hub, spin, side, front: axle === 0 });
      }));
      fittings(g, c, mats);
      lod.addLevel(g, from);
    }
  };
  if (parts) fill(); else file.then(fill, () => {}); // no file, no car body: the name tag and shadow still show where it is
  return car;
}

// Each model's own fittings, placed on the original body and moved with it.
const slab = (w, h, d, r = 0.02) => once(`slab${w},${h},${d}`, () => new RoundedBoxGeometry(w, h, d, 3, r));
function fittings(g, c, mats) {
  const add = (geo, mat, x, y, z, rx = 0) => { const m = new THREE.Mesh(geo, mat); warp(c, m.position.set(x, y, z)); m.rotation.x = rx; m.castShadow = !mat.transparent; g.add(m); return m; };
  if (c.wing) {
    const w = add(slab(1.9, 0.035, 0.34, 0.016), mats.carbon, 0, 0.98, -1.72, -0.12); w.position.y += 0.27;
    for (const s of [1, -1]) { add(slab(0.035, 0.32, 0.14, 0.014), mats.trim, s * 0.55, 0.98, -1.7).position.y += 0.12; add(slab(0.025, 0.17, 0.4, 0.012), mats.carbon, s * 0.94, 0.98, -1.72).position.y += 0.27; }
  }
  if (c.lip) add(slab(1.5, 0.05, 0.16), mats.carbon, 0, 0.99, -1.74, -0.3).position.y += 0.03;
  if (c.scoop) { add(slab(0.62, 0.13, 0.72, 0.05), mats.carbon, 0, 0.9, 1.05, 0.12); add(slab(0.52, 0.07, 0.04), mats.trim, 0, 0.9, 1.42, 0.12); }
  if (c.rally) {
    const pod = once('pod', () => new THREE.CylinderGeometry(0.095, 0.08, 0.1, 24).rotateX(Math.PI / 2)), lens = once('lens', () => new THREE.SphereGeometry(0.085, 20, 10, 0, Math.PI * 2, 0, 0.9).rotateX(Math.PI / 2));
    add(slab(1.15, 0.05, 0.08), mats.trim, 0, 1.13, 0.3).position.y += 0.02;
    for (const x of [-0.45, -0.15, 0.15, 0.45]) { add(pod, mats.trim, x, 1.13, 0.34).position.y += 0.1; add(lens, mats.head, x, 1.13, 0.34).position.y += 0.1; g.children.at(-1).position.z -= 0.01; }
    for (const s of [1, -1]) { add(slab(0.03, 0.34, 0.42, 0.014), mats.trim, s * 0.95, 0.3, -1.72); add(slab(0.03, 0.3, 0.36, 0.014), mats.trim, s * 0.98, 0.3, 0.98); } // mud flaps
  }
  if (c.glow) { const m = new THREE.Mesh(once('glow', () => new THREE.PlaneGeometry(3, 5.6).rotateX(-Math.PI / 2)), mats.glow); m.position.y = 0.06; g.add(m); }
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
    w.spin.rotation.x = (w.side * u.dist) / u.r; // the right-hand wheels are the left one turned round
    if (w.front) w.hub.rotation.y = u.steer;
  }
}
