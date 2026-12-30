// Voya Racers' world: a volcanic island around the shared track. Only the picture is hilly: the server drives on a flat
// plane, and groundAt() gives the height to draw a car at. Rocks, ground and sky are real scans and photos from Poly
// Haven (CC0, see assets/README.md); each rock has a detailed model for close up and a light one for further away.
import * as THREE from 'three';
import * as P from './physics.js';
import { GLTFLoader } from '/games/vendor/three/GLTFLoader.js';
import { RGBELoader } from '/games/vendor/three/RGBELoader.js';
import { MeshoptDecoder } from '/games/vendor/three/meshopt_decoder.module.js';

const A = 'assets/';
export const SUN = new THREE.Vector3(-0.46, 0.41, 0.79).normalize(); // same compass direction as the sun in the sky photo
const HAZE = '#b3a08c';
const VOLCANO = { x: 405, z: 35, r: 205, h: 150, rim: 30 };
const { smoothstep, clamp, lerp } = THREE.MathUtils;

// ---------- noise (seeded, so everyone sees the same island) ----------
const hash = (x, y) => { let h = (x * 374761393 + y * 668265263) | 0; h = Math.imul(h ^ (h >>> 13), 1274126177); return ((h ^ (h >>> 16)) >>> 0) / 4294967295; };
function noise(x, y) {
  const i = Math.floor(x), j = Math.floor(y), f = x - i, g = y - j;
  const u = f * f * (3 - 2 * f), v = g * g * (3 - 2 * g);
  return lerp(lerp(hash(i, j), hash(i + 1, j), u), lerp(hash(i, j + 1), hash(i + 1, j + 1), u), v) * 2 - 1;
}
// Ridged noise: folding each octave at zero makes sharp crests with worn gullies between them, like old lava.
function ridged(x, y, oct = 4) {
  let sum = 0, amp = 0.5, prev = 1;
  for (let o = 0; o < oct; o++) { const n = (1 - Math.abs(noise(x, y))) ** 2; sum += n * amp * prev; prev = n; amp *= 0.5; x = x * 2.03 + 17.1; y = y * 2.03 - 9.7; }
  return sum;
}
let seed = 7;
const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);

// ---------- heights ----------
const roadY = P.track.map((_, i) => { const a = (i / P.N) * Math.PI * 2; return 9 + 3.2 * Math.sin(2 * a + 0.6) + 1.9 * Math.sin(3 * a + 2) + 0.9 * Math.sin(5 * a); });
// The road's height at (x, z); `hint` is the car's track point.
export function groundAt(x, z, hint = -1) {
  const i = P.nearest(x, z, hint), p = P.track[i], t = ((x - p.x) * p.dx + (z - p.z) * p.dz) / 2;
  const j = (i + (t < 0 ? -1 : 1) + P.N) % P.N;
  return lerp(roadY[i], roadY[j], Math.min(1, Math.abs(t)));
}
// The nearest track point, from a coarse grid first (a full search for every corner of the island is slow on phones).
const cells = new Map();
function nearTrack(x, z) {
  const a = Math.round(x / 8), b = Math.round(z / 8), k = a * 4096 + b;
  let i = cells.get(k);
  if (i === undefined) cells.set(k, (i = P.nearest(a * 8, b * 8)));
  return P.nearest(x, z, i);
}
function terrainAt(x, z) {
  const i = nearTrack(x, z), p = P.track[i], d = Math.hypot(x - p.x, z - p.z);
  const land = 1 - smoothstep(Math.hypot((x - 120) / 520, (z - 85) / 340) + noise(x * 0.008, z * 0.008) * 0.12, 0.72, 1);
  let y = -9 + land * 15 + land * ridged(x * 0.011, z * 0.011) * 26 + noise(x * 0.06, z * 0.06) * 1.1;
  const vx = x - VOLCANO.x, vz = z - VOLCANO.z, vd = Math.hypot(vx, vz), a = Math.atan2(vz, vx);
  let lava = 0;
  if (vd < VOLCANO.r) {
    const at = Math.max(vd, VOLCANO.rim), t = 1 - at / VOLCANO.r;
    // The cone, cut by ridged gullies that run downhill (noise stretched along the slope).
    const gully = ridged(Math.cos(a) * 3.2 + 40 + at * 0.006, Math.sin(a) * 3.2 + at * 0.006, 5);
    const rock = ridged(x * 0.022, z * 0.022);
    y += VOLCANO.h * t ** 1.55 * (0.8 + (0.42 * gully + 0.16 * rock - 0.16) * (1 - smoothstep(t, 0.55, 0.82) * 0.8));
    if (vd < VOLCANO.rim) y -= (1 - (vd / VOLCANO.rim) ** 2) * 34;
    lava = vd < VOLCANO.rim * 0.75 ? 1 : 0;
    // Three streams of lava, winding down from the rim on the sides you can see from the track.
    for (const [dir, len] of [[2.85, 0.85], [-2.55, 0.7], [3.4, 0.5]]) {
      let da = a - dir - noise(at * 0.03, dir * 9) * 0.22; da = Math.atan2(Math.sin(da), Math.cos(da));
      lava = Math.max(lava, (1 - Math.min(1, (Math.abs(da) * at) / 6.5)) * (1 - smoothstep(vd / VOLCANO.r, len * 0.75, len)));
    }
  }
  return { y: lerp(roadY[i] - 1.7, y, smoothstep(d, P.HALF + 3, P.HALF + 34)), lava, d };
}

// ---------- the scene ----------
const tex = (url, srgb, repeat = true) => {
  const t = new THREE.TextureLoader().load(A + url);
  if (repeat) t.wrapS = t.wrapT = THREE.RepeatWrapping;
  if (srgb) t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 4;
  return t;
};

export function buildWorld(scene, renderer) {
  scene.fog = new THREE.FogExp2(HAZE, 0.0015);
  scene.background = new THREE.Color(HAZE);
  const time = { value: 0 };

  // Light: the sky photo lights everything (HDRI); one directional light plays its sun and casts the shadows.
  new RGBELoader().load(`${A}sky.hdr`, (t) => {
    t.mapping = THREE.EquirectangularReflectionMapping;
    const g = new THREE.PMREMGenerator(renderer);
    scene.environment = g.fromEquirectangular(t).texture;
    scene.environmentIntensity = 1.05;
    t.dispose(); g.dispose();
  });
  if (!renderer.extensions.get('EXT_color_buffer_float') && !renderer.extensions.get('EXT_color_buffer_half_float')) scene.add(new THREE.HemisphereLight('#cfe0f0', '#5a4636', 1.6)); // phones that can't use the sky's light
  const sun = new THREE.DirectionalLight('#ffd6a3', 3.4);
  sun.castShadow = true;
  sun.shadow.mapSize.set(1024, 1024);
  Object.assign(sun.shadow.camera, { left: -36, right: 36, top: 36, bottom: -36, near: 1, far: 190 });
  sun.shadow.bias = -0.0006;
  sun.shadow.normalBias = 0.06;
  scene.add(sun, sun.target);

  // The visible sky: the photo's top half (stored as a square root, so the sun keeps its glare).
  const skyTex = tex('sky.webp', false, false); skyTex.wrapS = THREE.RepeatWrapping; skyTex.generateMipmaps = false; skyTex.minFilter = THREE.LinearFilter;
  const sky = new THREE.Mesh(new THREE.SphereGeometry(1500, 48, 24), new THREE.ShaderMaterial({
    side: THREE.BackSide, depthWrite: false, uniforms: { map: { value: skyTex }, haze: { value: new THREE.Color(HAZE) } },
    vertexShader: 'varying vec3 vD; void main(){ vD = position; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.); }',
    fragmentShader: `varying vec3 vD; uniform sampler2D map; uniform vec3 haze;
      void main(){ vec3 d = normalize(vD); float v = asin(d.y) / PI + .5;
        vec2 uv = vec2(atan(d.z, d.x) / (2. * PI) + .5, clamp((v - ${(1 - 848 / 1536).toFixed(5)}) / ${(848 / 1536).toFixed(5)}, .002, .998));
        vec3 c = textureLod(map, uv, 0.).rgb; c = c * c * 4.;
        gl_FragColor = vec4(mix(haze, c, smoothstep(-.01, .09, d.y)), 1.);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }`.replace(/PI/g, '3.14159265'),
  }));
  sky.renderOrder = -1; sky.frustumCulled = false;
  scene.add(sky);

  // ---- terrain ----
  const cliffTex = tex('cliff.webp', true), groundTex = tex('ground.webp', true), groundN = tex('ground_n.webp');
  const W = 1120, H = 740, CX = 130, CZ = 85, NX = 236, NZ = 156;
  const geo = new THREE.PlaneGeometry(W, H, NX, NZ).rotateX(-Math.PI / 2).translate(CX, 0, CZ);
  const pos = geo.attributes.position, uv = geo.attributes.uv, lava = new Float32Array(pos.count);
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i), z = pos.getZ(i), t = terrainAt(x, z);
    pos.setY(i, t.y); lava[i] = t.lava; uv.setXY(i, x / 7, -z / 7);
  }
  geo.setAttribute('lava', new THREE.BufferAttribute(lava, 1));
  geo.computeVertexNormals();
  const landMat = new THREE.MeshStandardMaterial({ map: groundTex, normalMap: groundN, normalScale: new THREE.Vector2(1.3, 1.3), roughness: 0.95 });
  landMat.onBeforeCompile = (s) => {
    s.uniforms.cliff = { value: cliffTex }; s.uniforms.uTime = time;
    s.vertexShader = s.vertexShader.replace('#include <common>', '#include <common>\nattribute float lava; varying float vLava; varying vec3 vW; varying vec3 vN;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvLava = lava; vW = position; vN = normal;');
    s.fragmentShader = s.fragmentShader.replace('#include <common>', '#include <common>\nuniform sampler2D cliff; uniform float uTime; varying float vLava; varying vec3 vW; varying vec3 vN;')
      .replace('#include <map_fragment>', `
        vec3 n0 = normalize(vN);
        vec3 gnd = texture2D(map, vMapUv).rgb, big = texture2D(map, vMapUv * .13).rgb;
        gnd = mix(vec3(dot(gnd, vec3(.33))), gnd, .55); gnd = gnd / (1. + gnd * 3.) * 1.15 * (.55 + 1.5 * big.g); // calms the straw in the photo
        // Steep ground shows bare rock, projected from the side so it doesn't stretch.
        float ax = abs(n0.x) / (abs(n0.x) + abs(n0.z) + 1e-4);
        ax = smoothstep(.35, .65, ax);
        vec3 rk = mix(texture2D(cliff, vW.xy * .06).rgb, texture2D(cliff, vW.zy * .06).rgb, ax) * .45 + mix(texture2D(cliff, vW.yx * .017).rgb, texture2D(cliff, vW.yz * .017).rgb, ax) * .55;
        rk = mix(vec3(dot(rk, vec3(.33))), rk, .4) * vec3(.62, .56, .54);
        vec3 col = mix(rk, gnd, smoothstep(.72, .9, n0.y + (big.r - .3) * .25));
        col = mix(col, col * vec3(.5, .46, .45), smoothstep(30., 110., vW.y)); // ash-dark towards the top
        col = mix(vec3(.028, .027, .03) + gnd * .22, col, smoothstep(.6, 3.2, vW.y + big.g * 2.)); // black sand
        diffuseColor.rgb = col;`)
      .replace('#include <emissivemap_fragment>', `
        float crust = texture2D(map, vW.xz * .05 + vec2(0., uTime * .004)).g + texture2D(map, vW.xz * .017).g * .8;
        float hot = smoothstep(.35, .95, vLava * 1.25 - crust * .55);
        diffuseColor.rgb *= 1. - .8 * smoothstep(.05, .4, vLava);
        totalEmissiveRadiance += (vec3(2.6, .34, .03) * hot + vec3(4., 1.9, .35) * hot * hot * hot) * (.85 + .15 * sin(uTime * 1.3 + vW.y * .2));`);
  };
  const land = new THREE.Mesh(geo, landMat);
  land.receiveShadow = true;
  scene.add(land);

  // ---- road: packed dirt with a raised bank on each side, where the server's barriers are ----
  const dirtTex = tex('dirt.webp', true), dirtN = tex('dirt_n.webp');
  const PROFILE = [[-14, -2.6], [-12, 0.35], [-10.8, 1.05], [-9.9, 0.75], [-9, 0.06], [-6, 0], [-2, 0.02], [2, 0.02], [6, 0], [9, 0.06], [9.9, 0.75], [10.8, 1.05], [12, 0.35], [14, -2.6]];
  {
    const p3 = [], u2 = [], idx = [], edge = [], K = PROFILE.length;
    for (let i = 0; i <= P.N; i++) {
      const k = i % P.N, p = P.track[k];
      PROFILE.forEach(([off, y]) => {
        const bank = Math.abs(off) > 9.5 ? noise(i * 0.33, off) * 0.35 : 0;
        p3.push(p.x - p.dz * off, roadY[k] + y + bank, p.z + p.dx * off);
        u2.push(off / 6, (i * 2) / 6); edge.push(Math.abs(off));
      });
      if (i < P.N) for (let c = 0; c < K - 1; c++) { const a = i * K + c, b = a + K; idx.push(a, a + 1, b, a + 1, b + 1, b); }
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(p3, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(u2, 2));
    g.setAttribute('edge', new THREE.Float32BufferAttribute(edge, 1));
    g.setIndex(idx); g.computeVertexNormals();
    if (g.attributes.normal.getY(5) < 0) { g.setIndex(idx.map((_, i) => idx[i - (i % 3) + 2 - (i % 3)])); g.computeVertexNormals(); }
    const mat = new THREE.MeshStandardMaterial({ map: dirtTex, normalMap: dirtN, normalScale: new THREE.Vector2(1.6, 1.6), roughness: 0.92 });
    mat.onBeforeCompile = (s) => {
      s.uniforms.gmap = { value: groundTex };
      s.vertexShader = s.vertexShader.replace('#include <common>', '#include <common>\nattribute float edge; varying float vE;').replace('#include <begin_vertex>', '#include <begin_vertex>\nvE = edge;');
      s.fragmentShader = s.fragmentShader.replace('#include <common>', '#include <common>\nuniform sampler2D gmap; varying float vE;')
        .replace('#include <map_fragment>', `
          vec2 ruv = mat2(.8, .6, -.6, .8) * vMapUv; // two sizes, turned: the photo's own marks don't show as a pattern
          vec3 d = mix(texture2D(map, ruv * .83).rgb, texture2D(map, vMapUv.yx * .31).rgb, .5), big = texture2D(map, ruv * .11).rgb, g = texture2D(gmap, vMapUv * .8).rgb;
          g = mix(vec3(dot(g, vec3(.33))), g, .5); g = g / (1. + g * 3.) * 1.3;
          d = mix(mix(vec3(dot(d, vec3(.33))), d, .6), g, .35) * vec3(.8, .74, .72) * (.55 + 1.5 * big.r);
          float x = vMapUv.x * 6., rut = exp(-pow((abs(x) - 2.6 - sin(vMapUv.y * .7) * .5) / .75, 2.)); // worn wheel tracks
          d *= 1. - .3 * rut;
          diffuseColor.rgb = mix(d, g * .85, smoothstep(6.8, 9.6, vE + (g.g - .25) * 3.));`);
    };
    const road = new THREE.Mesh(g, mat);
    road.receiveShadow = true;
    scene.add(road);
  }

  // ---- start line and gate ----
  {
    const t0 = P.track[0], cv = document.createElement('canvas'); cv.width = 144; cv.height = 32;
    const cx = cv.getContext('2d');
    for (let i = 0; i < 18; i++) for (let j = 0; j < 4; j++) { cx.fillStyle = (i + j) % 2 ? 'rgba(20,18,16,.85)' : 'rgba(235,228,215,.85)'; cx.fillRect(i * 8, j * 8, 8, 8); }
    const t = new THREE.CanvasTexture(cv); t.colorSpace = THREE.SRGBColorSpace;
    const line = new THREE.Mesh(new THREE.PlaneGeometry(P.HALF * 2, 3), new THREE.MeshStandardMaterial({ map: t, transparent: true, roughness: 0.9, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 }));
    line.rotation.x = -Math.PI / 2; line.position.y = 0.05; line.receiveShadow = true;
    const gate = new THREE.Group(), steel = new THREE.MeshStandardMaterial({ color: '#4a4038', metalness: 0.7, roughness: 0.55 });
    gate.add(line);
    for (const side of [1, -1]) { const post = new THREE.Mesh(new THREE.BoxGeometry(0.7, 12, 0.7), steel); post.position.set(side * (P.HALF + 2), 5.5, 0); post.castShadow = true; gate.add(post); }
    const beam = new THREE.Mesh(new THREE.BoxGeometry(P.HALF * 2 + 5, 1, 0.5), new THREE.MeshStandardMaterial({ color: '#ffb52e', emissive: '#c65a00', emissiveIntensity: 0.5, roughness: 0.6 }));
    beam.position.y = 11; beam.castShadow = true; gate.add(beam);
    gate.position.set(t0.x, roadY[0], t0.z); gate.rotation.y = Math.atan2(t0.dx, t0.dz);
    scene.add(gate);
  }

  // ---- sea ----
  const seaN = tex('dirt_n.webp'); seaN.repeat.set(170, 170);
  const sea = new THREE.Mesh(new THREE.PlaneGeometry(3000, 3000), new THREE.MeshStandardMaterial({ color: '#0a2830', roughness: 0.16, metalness: 0.1, normalMap: seaN, normalScale: new THREE.Vector2(0.35, 0.35) }));
  sea.rotation.x = -Math.PI / 2;
  scene.add(sea);

  // ---- scanned rocks ----
  // Every rock stands in a list; a few times a second the ones in view are shared out between the detailed model (the
  // nearest few) and the light one, so thousands of rocks cost a handful of draw calls.
  const kinds = [];
  const loader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);
  const scatter = (file, nearMax, nearDist, tint, sink, list) => loader.load(`${A}${file}.glb`, (g) => {
    g.scene.updateMatrixWorld(true);
    const find = (n) => { let m = null; g.scene.getObjectByName(n)?.traverse((o) => (m ??= o.isMesh ? o : null)); return m; };
    const near = find('near'), far = find('far');
    near.material.color.set(tint);
    if (near.material.map) near.material.map.anisotropy = 4;
    const bb = new THREE.Box3().setFromObject(near), size = bb.getBoundingSphere(new THREE.Sphere()).radius;
    // Stand it on the ground, with `sink` of its height buried.
    const base = new THREE.Matrix4().makeTranslation(-(bb.min.x + bb.max.x) / 2, -bb.min.y - (bb.max.y - bb.min.y) * sink, -(bb.min.z + bb.max.z) / 2);
    const make = (src, n) => { const m = new THREE.InstancedMesh(src.geometry, near.material, n); m.frustumCulled = false; m.castShadow = m.receiveShadow = true; m.count = 0; scene.add(m); return m; };
    kinds.push({
      near: make(near, nearMax), far: make(far, list.length), nearMax, nearDist,
      list: list.map((r) => ({ c: new THREE.Vector3(r.x, r.y + size * r.s * 0.4, r.z), rad: size * r.s * 1.3, a: r.m.clone().multiply(base).multiply(near.matrixWorld), b: r.m.clone().multiply(base).multiply(far.matrixWorld), d: 0 })),
    });
    lodAt = 0;
  });
  const put = (x, y, z, ry, s, tilt = 0) => ({ x, y, z, s, m: new THREE.Matrix4().compose(new THREE.Vector3(x, y, z), new THREE.Quaternion().setFromEuler(new THREE.Euler(tilt, ry, 0, 'YXZ')), new THREE.Vector3(s, s, s)) });
  // Cliffs beside the road, their scanned face turned to it.
  const cliffs = [[], [], []];
  for (let i = 6; i < P.N; i += 7 + Math.floor(rnd() * 7)) {
    const p = P.track[i], side = rnd() < 0.5 ? 1 : -1, kind = Math.floor(rnd() * 3), off = P.HALF + 8 + rnd() * 7;
    const x = p.x - p.dz * side * off, z = p.z + p.dx * side * off, q = P.track[P.nearest(x, z)];
    if (Math.hypot(q.x - x, q.z - z) < P.HALF + 6.5 || i < 8 || i > P.N - 8) continue; // the road bends back here
    const s = [1.25, 0.95, 1][kind] * (0.85 + rnd() * 0.6);
    // The scans are open at the back, so each stands back to back with a second one.
    const ry = Math.atan2(p.dz * side, -p.dx * side) + (rnd() - 0.5) * 0.4, y = Math.min(terrainAt(x, z).y, roadY[i]) - 0.6, back = [1.6, 1.4, 1.4][kind] * s;
    cliffs[kind].push(put(x, y, z, ry, s), put(x - Math.sin(ry) * back, y, z - Math.cos(ry) * back, ry + Math.PI, s));
  }
  // Boulders: stones along the banks, more scattered over the island.
  const stones = [[], []];
  for (let i = 0; i < P.N; i += 2) for (const side of [1, -1]) {
    if (rnd() < 0.35) continue;
    const p = P.track[i], off = P.HALF + 1.5 + rnd() * 2.6, s = 0.28 + rnd() ** 3 * 0.75;
    stones[i % 4 ? 0 : 1].push(put(p.x - p.dz * side * off, roadY[i] + 0.75 - Math.max(0, off - 11) * 0.7, p.z + p.dx * side * off, rnd() * 6.3, s, rnd() * 0.6));
  }
  for (let k = 0; k < 900 && stones[0].length < 420; k++) {
    const x = -260 + rnd() * 640, z = -150 + rnd() * 480, t = terrainAt(x, z);
    if (t.d < P.HALF + 9 || t.y < 0.5 || Math.hypot(x - VOLCANO.x, z - VOLCANO.z) < VOLCANO.r * 0.9) continue; // the cone is too steep for loose rocks
    const s = 0.7 + rnd() ** 2 * 2.6;
    stones[k % 2].push(put(x, Math.min(t.y, terrainAt(x + 2, z).y, terrainAt(x, z + 2).y, terrainAt(x - 2, z).y, terrainAt(x, z - 2).y), z, rnd() * 6.3, s, rnd() * 0.5));
  }
  // Tinted towards dark basalt (the scans are of brown rock).
  scatter('cliff1', 3, 48, '#8d807a', 0.15, cliffs[0]); scatter('cliff2', 3, 55, '#8a7f7e', 0.15, cliffs[1]); scatter('cliff3', 3, 50, '#a89b95', 0.3, cliffs[2]);
  scatter('rock1', 9, 20, '#857576', 0.25, stones[0]); scatter('rock2', 9, 20, '#7d7170', 0.25, stones[1]);

  let lodAt = 0;
  const fr = new THREE.Frustum(), pv = new THREE.Matrix4(), sph = new THREE.Sphere();
  function lod(camera) {
    fr.setFromProjectionMatrix(pv.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
    for (const k of kinds) {
      const seen = [];
      for (const r of k.list) {
        r.d = r.c.distanceTo(camera.position);
        sph.center.copy(r.c); sph.radius = r.rad + (r.d < 45 ? 14 : 3); // the margin keeps shadows from just off screen
        if (r.d < (r.rad > 4 ? 420 : 60 + r.rad * 90) && fr.intersectsSphere(sph)) seen.push(r);
      }
      seen.sort((a, b) => a.d - b.d);
      let n = 0, f = 0;
      for (const r of seen) if (n < k.nearMax && r.d < k.nearDist) k.near.setMatrixAt(n++, r.a); else k.far.setMatrixAt(f++, r.b);
      k.near.count = n; k.far.count = f;
      k.near.instanceMatrix.needsUpdate = k.far.instanceMatrix.needsUpdate = true;
    }
  }

  // ---- volcanic smoke: a real volume, stepped through along each view ray ----
  const n3 = 32, vol = new Uint8Array(n3 ** 3), grid = (c) => { const g = new Float32Array(c ** 3); for (let i = 0; i < g.length; i++) g[i] = rnd(); return g; };
  const layers = [[4, 0.5], [8, 0.32], [16, 0.18]].map(([c, w]) => [c, w, grid(c)]);
  for (let z = 0, o = 0; z < n3; z++) for (let y = 0; y < n3; y++) for (let x = 0; x < n3; x++, o++) {
    let v = 0;
    for (const [c, w, g] of layers) {
      const s = c / n3, fx = x * s, fy = y * s, fz = z * s, i = fx | 0, j = fy | 0, k = fz | 0, q = (t) => t * t * (3 - 2 * t), u = q(fx - i), e = q(fy - j), r = q(fz - k);
      const at = (a, b, d) => g[((d % c) * c + (b % c)) * c + (a % c)];
      v += w * lerp(lerp(lerp(at(i, j, k), at(i + 1, j, k), u), lerp(at(i, j + 1, k), at(i + 1, j + 1, k), u), e), lerp(lerp(at(i, j, k + 1), at(i + 1, j, k + 1), u), lerp(at(i, j + 1, k + 1), at(i + 1, j + 1, k + 1), u), e), r);
    }
    vol[o] = clamp(v * 255, 0, 255);
  }
  const vt = new THREE.Data3DTexture(vol, n3, n3, n3);
  vt.format = THREE.RedFormat; vt.minFilter = vt.magFilter = THREE.LinearFilter; vt.wrapS = vt.wrapT = vt.wrapR = THREE.RepeatWrapping; vt.unpackAlignment = 1; vt.needsUpdate = true;
  const B = new THREE.Vector3(230, 230, 150), top = terrainAt(VOLCANO.x + VOLCANO.rim, VOLCANO.z).y - 14;
  const smokeMat = new THREE.ShaderMaterial({
    transparent: true, depthWrite: false, defines: { STEPS: 22 },
    uniforms: { vol: { value: vt }, uTime: time, B: { value: B }, sunDir: { value: SUN }, haze: { value: new THREE.Color(HAZE) } },
    vertexShader: 'varying vec3 vP; varying vec3 vC; uniform vec3 B; void main(){ vP = position + vec3(0., B.y * .5, 0.); vC = (inverse(modelMatrix) * vec4(cameraPosition, 1.)).xyz + vec3(0., B.y * .5, 0.); gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.); }',
    fragmentShader: `precision highp sampler3D; varying vec3 vP; varying vec3 vC; uniform sampler3D vol; uniform float uTime; uniform vec3 B, sunDir, haze;
      float dens(vec3 p){
        float h = p.y / B.y; vec2 c = vec2(-70., 18.) * h * h + vec2(55., 0.); // bends with the wind
        float r = 15. + 62. * pow(max(h, 0.), .75), d = length(p.xz - c) / r;
        float n = texture(vol, p * .011 - vec3(0., uTime * .035, 0.)).r * .65 + texture(vol, p * .031 - vec3(uTime * .01, uTime * .07, 0.)).r * .35;
        return smoothstep(.0, .35, n * 1.35 - d * .72 - h * .16) * smoothstep(0., .03, h) * smoothstep(1., .62, h);
      }
      void main(){
        vec3 rd = normalize(vP - vC), lo = vec3(-B.x * .5, 0., -B.z * .5), hi = vec3(B.x * .5, B.y, B.z * .5);
        vec3 t1 = (lo - vC) / rd, t2 = (hi - vC) / rd, b = max(t1, t2);
        float t0 = distance(vP, vC), te = min(b.x, min(b.y, b.z)), dt = (te - t0) / float(STEPS);
        float t = t0 + dt * fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(.06711056, .00583715))));
        float T = 1.; vec3 L = vec3(0.);
        for (int i = 0; i < STEPS; i++) {
          vec3 p = vC + rd * t; float d = dens(p);
          if (d > .01) {
            float sh = exp(-dens(p + sunDir * 16.) * 2.4), a = 1. - exp(-d * dt * .085);
            vec3 col = vec3(.17, .15, .15) + vec3(1.05, .74, .5) * sh * .75;
            col += vec3(2.4, .5, .08) * exp(-p.y * .055); // lit by the crater
            L += T * a * col; T *= 1. - a;
            if (T < .03) break;
          }
          t += dt;
        }
        gl_FragColor = vec4(mix(L / max(1. - T, .001), haze, .22), 1. - T);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }`,
  });
  const smoke = new THREE.Mesh(new THREE.BoxGeometry(B.x, B.y, B.z), smokeMat);
  smoke.position.set(VOLCANO.x - 55, top + B.y / 2, VOLCANO.z);
  scene.add(smoke);

  const v = new THREE.Vector3(), right = new THREE.Vector3().crossVectors(new THREE.Vector3(0, 1, 0), SUN).normalize(), up = new THREE.Vector3().crossVectors(SUN, right);
  return {
    sun,
    smokeSteps(n) { if (smokeMat.defines.STEPS !== n) { smokeMat.defines.STEPS = n; smokeMat.needsUpdate = true; } },
    // Each frame. focus: what the shadows centre on. Snapped to whole shadow pixels so their edges don't crawl.
    update(t, camera, focus) {
      time.value = t;
      seaN.offset.set(t * 0.012, t * 0.02);
      sky.position.copy(camera.position);
      const px = 72 / sun.shadow.mapSize.x, a = Math.round(focus.dot(right) / px) * px, b = Math.round(focus.dot(up) / px) * px;
      v.copy(right).multiplyScalar(a).addScaledVector(up, b).addScaledVector(SUN, focus.dot(SUN));
      sun.target.position.copy(v); sun.position.copy(v).addScaledVector(SUN, 90);
      if (t - lodAt > 0.15 || t < lodAt) { lodAt = t; lod(camera); }
    },
  };
}
