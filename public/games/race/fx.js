// Voya Racers' effects: dust and ash (instanced particles moved by the graphics chip), skid marks (decals on the road),
// and the last pass over the picture (motion blur and colour grading).
import * as THREE from 'three';

// ---------- dust and ash ----------
const quad = (n) => {
  const g = new THREE.InstancedBufferGeometry(), q = new THREE.PlaneGeometry(1, 1);
  g.index = q.index; g.setAttribute('position', q.attributes.position); g.setAttribute('uv', q.attributes.uv);
  g.instanceCount = n;
  return g;
};
const puffTex = () => { // a lumpy soft puff
  const c = document.createElement('canvas'); c.width = c.height = 128;
  const x = c.getContext('2d');
  for (let i = 0; i < 46; i++) {
    const a = i * 2.4, r = 34 * Math.sqrt(i / 46), px = 64 + Math.cos(a) * r, py = 64 + Math.sin(a) * r, s = 14 + (i % 5) * 4, g = x.createRadialGradient(px, py, 0, px, py, s);
    g.addColorStop(0, `rgba(255,255,255,${0.1 + (i % 3) * 0.05})`); g.addColorStop(1, 'rgba(255,255,255,0)');
    x.fillStyle = g; x.fillRect(0, 0, 128, 128);
  }
  return new THREE.CanvasTexture(c);
};

export function dust(scene, max = 260) {
  const g = quad(max), a = new THREE.InstancedBufferAttribute(new Float32Array(max * 4).fill(-99), 4), b = new THREE.InstancedBufferAttribute(new Float32Array(max * 4), 4);
  a.setUsage(THREE.DynamicDrawUsage); b.setUsage(THREE.DynamicDrawUsage);
  g.setAttribute('born', a); g.setAttribute('vel', b); // born: x, y, z, time; vel: x, y, z, size
  const m = new THREE.Mesh(g, new THREE.ShaderMaterial({
    transparent: true, depthWrite: false, uniforms: { map: { value: puffTex() }, uTime: { value: 0 } },
    vertexShader: `attribute vec4 born, vel; uniform float uTime; varying vec2 vUv; varying float vA, vL;
      void main(){ float age = uTime - born.w, k = age / 1.5; vUv = uv; vA = k < 0. || k > 1. ? 0. : (1. - k) * (1. - k) * smoothstep(0., .06, k);
        vec3 p = born.xyz + vel.xyz * (1. - exp(-age * 2.2)) / 2.2 + vec3(0., age * .5, 0.);
        float s = vel.w * (.5 + 2.6 * sqrt(clamp(k, 0., 1.))), r = born.x * 7. + age * .7; vec2 q = mat2(cos(r), sin(r), -sin(r), cos(r)) * position.xy; vL = q.y;
        vec4 v = viewMatrix * vec4(p, 1.); v.xy += q * s; vA *= smoothstep(1.5, 5., -v.z);
        gl_Position = vA <= 0. ? vec4(2., 2., 2., 1.) : projectionMatrix * v; }`,
    fragmentShader: `uniform sampler2D map; varying vec2 vUv; varying float vA, vL;
      void main(){ float a = texture2D(map, vUv).a * vA * .62; if (a < .004) discard;
        gl_FragColor = vec4(mix(vec3(.2, .155, .125), vec3(.62, .46, .33), vL + .5), a);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }`,
  }));
  m.frustumCulled = false; m.renderOrder = 3;
  scene.add(m);
  let n = 0;
  return {
    puff(x, y, z, vx, vy, vz, size, t) { a.setXYZW(n, x, y, z, t); b.setXYZW(n, vx, vy, vz, size); a.needsUpdate = b.needsUpdate = true; n = (n + 1) % max; },
    update(t) { m.material.uniforms.uTime.value = t; },
  };
}

// Ash and glowing embers drifting around the camera, wrapped in a box that moves with it.
export function ash(scene, count = 220) {
  const g = quad(count), r = new Float32Array(count * 4);
  for (let i = 0; i < r.length; i++) r[i] = Math.random();
  g.setAttribute('rnd', new THREE.InstancedBufferAttribute(r, 4));
  const m = new THREE.Mesh(g, new THREE.ShaderMaterial({
    transparent: true, depthWrite: false, uniforms: { uTime: { value: 0 }, eye: { value: new THREE.Vector3() } },
    vertexShader: `attribute vec4 rnd; uniform float uTime; uniform vec3 eye; varying vec2 vUv; varying float vHot, vA;
      void main(){ vUv = uv - .5; vHot = step(.8, rnd.w); vec3 box = vec3(56., 26., 56.);
        vec3 p = rnd.xyz * box + vec3(-1.6, vHot > .5 ? .9 : -.8, .5) * uTime + vec3(sin(uTime + rnd.x * 40.), 0., cos(uTime * .8 + rnd.y * 40.)) * .7;
        p = eye + mod(p - eye, box) - box * .5; vec4 v = viewMatrix * vec4(p, 1.);
        vA = smoothstep(27., 14., -v.z) * smoothstep(1., 4., -v.z); v.xy += position.xy * mix(.05, .11, fract(rnd.w * 7.)); gl_Position = projectionMatrix * v; }`,
    fragmentShader: `varying vec2 vUv; varying float vHot, vA;
      void main(){ float a = smoothstep(.5, .1, length(vUv)) * vA; if (a < .01) discard; gl_FragColor = vec4(mix(vec3(.13, .12, .12), vec3(5., 1.3, .2), vHot), a * .85);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }`,
  }));
  m.frustumCulled = false; m.renderOrder = 4;
  scene.add(m);
  return { mesh: m, update(t, eye) { m.material.uniforms.uTime.value = t; m.material.uniforms.eye.value.copy(eye); } };
}

// ---------- skid marks ----------
// One long ribbon buffer, reused from the oldest piece; each piece fades out over 14 seconds.
export function skids(scene, max = 900) {
  const g = new THREE.BufferGeometry(), pos = new THREE.BufferAttribute(new Float32Array(max * 12), 3), age = new THREE.BufferAttribute(new Float32Array(max * 12).fill(-99), 3), idx = [];
  for (let i = 0; i < max; i++) { const k = i * 4; idx.push(k, k + 1, k + 2, k + 1, k + 3, k + 2); }
  pos.setUsage(THREE.DynamicDrawUsage); age.setUsage(THREE.DynamicDrawUsage);
  g.setAttribute('position', pos); g.setAttribute('info', age); g.setIndex(idx); // info: time, strength, side
  const m = new THREE.Mesh(g, new THREE.ShaderMaterial({
    transparent: true, depthWrite: false, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -4, uniforms: { uTime: { value: 0 } },
    vertexShader: 'attribute vec3 info; varying vec3 vI; varying vec3 vW; void main(){ vI = info; vW = position; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.); }',
    fragmentShader: `uniform float uTime; varying vec3 vI; varying vec3 vW;
      void main(){ float f = 1. - clamp((uTime - vI.x) / 14., 0., 1.), e = 1. - pow(abs(vI.z), 4.), tread = .75 + .25 * sin((vW.x + vW.z) * 22.);
        float a = vI.y * f * e * tread; if (a < .01) discard; gl_FragColor = vec4(.018, .014, .012, a);
        #include <colorspace_fragment>
      }`,
  }));
  m.frustumCulled = false; m.renderOrder = 1;
  scene.add(m);
  let n = 0;
  return {
    // A piece of tyre mark from point a to point b ({ x, y, z, nx, nz }: nx, nz point across the tyre).
    add(a, b, strength, t) {
      [a, b].forEach((p, k) => [-1, 1].forEach((side, j) => { const i = n * 4 + k * 2 + j; pos.setXYZ(i, p.x + p.nx * side * 0.13, p.y + 0.04, p.z + p.nz * side * 0.13); age.setXYZ(i, t, strength, side); }));
      pos.addUpdateRange(n * 12, 12); age.addUpdateRange(n * 12, 12); pos.needsUpdate = age.needsUpdate = true;
      n = (n + 1) % max;
    },
    update(t) { m.material.uniforms.uTime.value = t; },
  };
}

// ---------- the final picture ----------
// The scene is drawn to a texture with its depth. Motion blur: each pixel's place in the world is found from its depth,
// then where that was on the last frame's screen, and the picture is smeared between the two. The car you follow stays
// sharp. Then colour grading: film curve, warm lights, teal shadows, a little contrast and a vignette.
export function finish(renderer) {
  const rt = new THREE.WebGLRenderTarget(4, 4, { type: THREE.HalfFloatType, samples: 2, depthTexture: new THREE.DepthTexture(4, 4, THREE.UnsignedIntType) });
  const u = { tColor: { value: rt.texture }, tDepth: { value: rt.depthTexture }, inv: { value: new THREE.Matrix4() }, last: { value: new THREE.Matrix4() }, car: { value: new THREE.Vector3() }, blur: { value: 0 }, px: { value: new THREE.Vector2() } };
  const mat = new THREE.ShaderMaterial({
    depthTest: false, depthWrite: false, toneMapped: false, uniforms: u,
    vertexShader: 'varying vec2 vUv; void main(){ vUv = position.xy * .5 + .5; gl_Position = vec4(position.xy, 0., 1.); }',
    fragmentShader: `uniform sampler2D tColor, tDepth; uniform mat4 inv, last; uniform vec3 car; uniform float blur; uniform vec2 px; varying vec2 vUv;
      vec3 film(vec3 x){ return clamp((x * (2.51 * x + .03)) / (x * (2.43 * x + .59) + .14), 0., 1.); }
      void main(){
        vec4 w = inv * vec4(vec3(vUv, texture2D(tDepth, vUv).r) * 2. - 1., 1.); w.xyz /= w.w;
        vec4 q = last * vec4(w.xyz, 1.); vec2 v = (vUv - (q.xy / q.w * .5 + .5)) * blur;
        v *= smoothstep(2.6, 4.2, distance(w.xyz, car)); v *= min(1., .045 / max(length(v), 1e-5));
        vec3 c = texture2D(tColor, vUv).rgb;
        if (dot(v, v) > 1e-7) { float j = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(.06711056, .00583715)))) - .5; for (int i = 1; i < 7; i++) c += min(texture2D(tColor, vUv - v * (float(i) + j) / 6.).rgb, vec3(12.)); c /= 7.; }
        // A soft glow from what is brighter than white (lava, sun, headlights).
        vec3 g = vec3(0.); for (int i = 0; i < 8; i++) { float a = float(i) * 2.4, r = 2. + float(i) * 1.6; g += max(texture2D(tColor, vUv + vec2(cos(a), sin(a)) * r * px).rgb - 1.1, 0.); } c += min(g / 8., vec3(3.)) * .3;
        c = film(c * .92);
        float l = dot(c, vec3(.2126, .7152, .0722));
        c += mix(vec3(-.012, .006, .018), vec3(.03, .008, -.03), smoothstep(.1, .75, l)); // teal shadows, warm lights
        c = mix(vec3(l), c, 1.14); c = mix(c, c * c * (3. - 2. * c), .28);
        c *= 1. - .38 * pow(length((vUv - .5) * vec2(1., .85)) * 1.25, 2.6);
        gl_FragColor = linearToOutputTexel(vec4(clamp(c, 0., 1.), 1.));
      }`,
  });
  const tri = new THREE.Mesh(new THREE.BufferGeometry().setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3)), mat);
  tri.frustumCulled = false;
  const scene2 = new THREE.Scene().add(tri), cam2 = new THREE.Camera(), pv = new THREE.Matrix4(), size = new THREE.Vector2();
  const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;
  let fresh = true;
  return {
    ok: !!renderer.extensions.get('EXT_color_buffer_float') || !!renderer.extensions.get('EXT_color_buffer_half_float'),
    cut() { fresh = true; }, // the camera jumped: nothing to blur from
    render(scene, camera, car, dt) {
      renderer.getDrawingBufferSize(size);
      if (rt.width !== size.x || rt.height !== size.y) { rt.setSize(size.x, size.y); u.px.value.set(1 / size.x, 1 / size.y); }
      renderer.setRenderTarget(rt); renderer.render(scene, camera); renderer.setRenderTarget(null);
      pv.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
      u.inv.value.copy(pv).invert();
      if (fresh) u.last.value.copy(pv);
      u.blur.value = calm ? 0 : 0.5 * Math.min(1, 1 / 60 / Math.max(dt, 0.001)); // the same smear at any frame rate
      u.car.value.copy(car);
      renderer.render(scene2, cam2);
      u.last.value.copy(pv); fresh = false;
    },
  };
}
