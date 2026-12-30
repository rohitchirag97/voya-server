// Voya Racers driving rules, shared by the server (lib/race.ts runs every race) and the race page (it predicts your own
// car between server updates, so it reacts at once). Plain JS so both can import it. Cars move on a flat plane (x, z);
// the page draws it in 3D. Units are metres-ish; speeds per second.

export const DT = 0.05; // one server step: 20 a second
export const LAPS = 3;
export const HALF = 9; // half the road's width

// The track: a closed loop through these points (a smooth curve is drawn through them), driven in this order.
const POINTS = [
  [0, 0], [70, 0], [130, 8], [175, 40], [190, 95], [168, 145], [120, 160], [85, 135], [50, 120],
  [10, 140], [-35, 170], [-95, 165], [-140, 125], [-150, 70], [-125, 25], [-65, 5],
];

// Catmull-Rom through the points, sampled every ~2 m: `track` = [{x, z, dx, dz}] (dx, dz: the road's direction).
function build() {
  const n = POINTS.length, raw = [];
  for (let i = 0; i < n; i++) {
    const [p0, p1, p2, p3] = [POINTS[(i - 1 + n) % n], POINTS[i], POINTS[(i + 1) % n], POINTS[(i + 2) % n]];
    for (let k = 0; k < 40; k++) {
      const t = k / 40, t2 = t * t, t3 = t2 * t;
      const f = (a, b, c, d) => 0.5 * (2 * b + (-a + c) * t + (2 * a - 5 * b + 4 * c - d) * t2 + (-a + 3 * b - 3 * c + d) * t3);
      raw.push([f(p0[0], p1[0], p2[0], p3[0]), f(p0[1], p1[1], p2[1], p3[1])]);
    }
  }
  // Even spacing: walk the dense curve and keep a point every STEP metres.
  const STEP = 2, out = [];
  let carry = 0;
  for (let i = 0; i < raw.length; i++) {
    const a = raw[i], b = raw[(i + 1) % raw.length];
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    let at = carry;
    while (at < len) { const t = at / len; out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]); at += STEP; }
    carry = at - len;
  }
  return out.map(([x, z], i) => {
    const [nx, nz] = out[(i + 1) % out.length];
    const l = Math.hypot(nx - x, nz - z) || 1;
    return { x, z, dx: (nx - x) / l, dz: (nz - z) / l };
  });
}
export const track = build();
export const N = track.length;
export const LAP_M = N * 2; // one lap in metres

// ---------- cars and parts ----------

// Every car shares the same base; each car spreads it differently (Phantom is 3% better all-round).
const BASE = { top: 32, accel: 12, turn: 2.6, brake: 30, mass: 1 };
export const CARS = {
  sprinter: { name: 'Sprinter', style: 'Hatchback', price: 0, top: 1, accel: 1, turn: 1, brake: 1, mass: 1 },
  bolt: { name: 'Bolt', style: 'Sports coupe', price: 1500, top: 1.04, accel: 0.98, turn: 0.97, brake: 1, mass: 1 },
  grip: { name: 'Grip', style: 'Rally car', price: 3000, top: 0.98, accel: 1, turn: 1.05, brake: 1.02, mass: 0.97 },
  tank: { name: 'Tank', style: 'Muscle car', price: 6000, top: 0.99, accel: 0.97, turn: 0.98, brake: 1, mass: 1.15 },
  comet: { name: 'Comet', style: 'Supercar', price: 10000, top: 1, accel: 1.08, turn: 0.98, brake: 1, mass: 0.97 },
  phantom: { name: 'Phantom', style: 'Hypercar', price: 15000, top: 1.03, accel: 1.03, turn: 1.03, brake: 1.03, mass: 1.03 },
};
export const CAR_KEYS = Object.keys(CARS);
// Parts, level 0-5: each level adds a fifth of `max`. Kept small so a maxed car stays within ~10% of a new one.
export const PARTS = {
  engine: { name: 'Engine', what: 'Top speed and speed-up', max: 0.06 },
  tyres: { name: 'Tyres', what: 'Turning and grip', max: 0.06 },
  brakes: { name: 'Brakes', what: 'Stopping', max: 0.15 },
  body: { name: 'Body', what: 'Bumps and walls', max: 0.1 },
};
export const PART_KEYS = Object.keys(PARTS);
export const MAX_LEVEL = 5;
export const LEVEL_COST = [200, 400, 800, 1500, 2500]; // race points for level 1, 2, ... 5
export const COLORS = ['#e5484d', '#2b6ee8', '#f5b301', '#22b07d', '#9b5de5', '#f4f4f4'];

// A car's real numbers. levels: { engine, tyres, brakes, body } (0-5; missing = 0).
export function stats(carKey, levels = {}) {
  const c = CARS[carKey] ?? CARS.sprinter;
  const up = (p) => 1 + (PARTS[p].max * Math.max(0, Math.min(MAX_LEVEL, levels[p] ?? 0))) / MAX_LEVEL;
  return {
    top: BASE.top * c.top * up('engine'),
    accel: BASE.accel * c.accel * up('engine'),
    turn: BASE.turn * c.turn * up('tyres'),
    brake: BASE.brake * c.brake * up('brakes'),
    mass: BASE.mass * c.mass * up('body'),
  };
}

// ---------- driving ----------

// The nearest track point to (x, z), looking near `hint` (the car's last one) first.
export function nearest(x, z, hint = -1) {
  let best = 0, bd = Infinity;
  const look = hint < 0 ? N : 24;
  for (let k = -look; k <= look; k++) {
    const i = hint < 0 ? (k + N) % N : (hint + k + N) % N;
    const d = (track[i].x - x) ** 2 + (track[i].z - z) ** 2;
    if (d < bd) (bd = d), (best = i);
    if (hint < 0 && k >= N - 1) break;
  }
  return best;
}

// Where car `slot` (0-5) lines up: two columns behind the start line, facing along the road.
export function gridCar(slot) {
  const i = (N - 4 - Math.floor(slot / 2) * 4 + N) % N;
  const p = track[i], side = slot % 2 ? 3.5 : -3.5;
  return { x: p.x - p.dz * side, z: p.z + p.dx * side, h: Math.atan2(p.dx, p.dz), v: 0, vx: 0, vz: 0, w: 0, s: 0, i, lap: -1 };
}

// ---------- the car as a body ----------
// A car is a ~4.6 x 2 m box of KG kilograms, moving freely on the plane: world velocity (vx, vz), heading h and yaw
// rate w. Its tyres decide where it goes: they push it along its nose up to GRIP m/s² sideways; turn harder than
// that and the car slides. For bumps the box is three circles along its length (front, middle, back).
const WHEELBASE = 2.6;
const KG = 1200;
const GRIP = 14; // sideways grip on dirt, m/s² (tyre upgrades add to it): the sharpest bend (~25 m) takes ~19 m/s
const COAST = 3.5; // slowing down with your foot off the gas, m/s²
const STEER_MAX = 0.6, STEER_RATE = 3.2; // front wheels: most lock (radians) at a crawl, and how fast they turn
const CIRCLES = [1.45, 0, -1.45], CR = 1.0; // circle centres along the car (m) and their radius
const mass = (st) => KG * st.mass;
const inertia = (m) => (m * (4.6 * 4.6 + 2 * 2)) / 12;
const fwd = (h) => [Math.sin(h), Math.cos(h)];
const side = (h) => [Math.cos(h), -Math.sin(h)]; // the car's right-hand side
// A point at offset (rx, rz) from the car's centre moves at w * perp(r) from spinning.
const perp = (rx, rz) => [rz, -rx];

// One step (DT) for one car. input: { steer: -1 | 0 | 1, gas: bool, brake: bool }. Off the gas the car coasts to a stop;
// brake beats gas, and holding it at a stop reverses (unless input.park: finished cars just stop). Changes and returns `car` ({ x, z, h, v (forward speed), vx, vz, w, s (steering angle), i, lap }).
export function step(car, input, st, dt = DT) {
  car.vx ??= Math.sin(car.h) * (car.v ?? 0); car.vz ??= Math.cos(car.h) * (car.v ?? 0); car.w ??= 0; car.s ??= 0;
  const want = Math.max(-1, Math.min(1, input.steer | 0));
  for (let n = 0; n < 2; n++) drive(car, want, !!input.gas, !!input.brake, !!input.park, st, dt / 2);
  // Laps: crossing the start line (track point 0) forwards adds one; backwards takes it away.
  const was = car.i;
  car.i = nearest(car.x, car.z, was);
  if (was > N * 0.8 && car.i < N * 0.2) car.lap++;
  else if (was < N * 0.2 && car.i > N * 0.8) car.lap--;
  walls(car, st);
  return car;
}

function drive(car, want, gas, brake, park, st, dt) {
  const grip = GRIP * Math.sqrt(st.turn / BASE.turn); // tyres help, but square-rooted to keep the garage within ~10%
  let [fx, fz] = fwd(car.h);
  let vf = car.vx * fx + car.vz * fz;
  // Steering: the wheels turn at STEER_RATE towards the button, with less lock the faster you go.
  const lock = STEER_MAX / (1 + Math.abs(vf) / 10);
  car.s += Math.max(-STEER_RATE * dt, Math.min(STEER_RATE * dt, want * lock - car.s));
  // Yaw follows the front wheels (bicycle model), quickly but not instantly, so the car has some weight.
  const yaw = (vf * Math.tan(car.s)) / WHEELBASE;
  car.w += (yaw - car.w) * Math.min(1, dt * 9);
  car.h += car.w * dt;
  [fx, fz] = fwd(car.h);
  const [rx, rz] = side(car.h);
  vf = car.vx * fx + car.vz * fz;
  let vl = car.vx * rx + car.vz * rz;
  // Tyres pull the sideways speed out, but only up to their grip: past it the car slides (and scrubs speed).
  const sliding = Math.abs(vl) > grip * dt;
  vl -= Math.max(-grip * dt, Math.min(grip * dt, vl));
  // Along the nose: engine (fading towards top speed), brakes, reverse, and a little rolling drag; more when sliding.
  if (brake) vf = vf > 0.3 || park ? Math.max(0, vf - st.brake * dt) : Math.max(-6, vf - 4 * dt);
  else if (!gas) vf -= Math.sign(vf) * Math.min(Math.abs(vf), COAST * dt);
  else if (vf < 0) vf = Math.min(0, vf + st.brake * dt);
  else vf = Math.min(st.top, vf + st.accel * (1 - vf / (st.top * 1.08)) * dt);
  vf -= vf * (sliding ? 0.5 : 0.04) * dt;
  car.vx = fx * vf + rx * vl;
  car.vz = fz * vf + rz * vl;
  car.x += car.vx * dt;
  car.z += car.vz * dt;
  car.v = vf;
}

// The barriers: any of the car's circles past the road's edge bounces off (a little), scrapes along it, and the
// knock turns the car. A heavier body scrapes less.
function walls(car, st) {
  const m = mass(st), I = inertia(m), [fx, fz] = fwd(car.h);
  for (const along of CIRCLES) {
    const cx = car.x + fx * along, cz = car.z + fz * along;
    const p = track[nearest(cx, cz, car.i)];
    const off = (cx - p.x) * -p.dz + (cz - p.z) * p.dx; // + = left of the road's direction
    const lim = HALF - CR;
    if (Math.abs(off) <= lim) continue;
    const nx = p.dz * Math.sign(off), nz = -p.dx * Math.sign(off); // pointing back onto the road
    const pen = Math.abs(off) - lim;
    car.x += nx * pen; car.z += nz * pen;
    hit(car, null, m, I, 0, 0, fx * along + nx * -CR, fz * along + nz * -CR, 0, 0, nx, nz, 0.25, 0.3 / st.mass);
  }
}

// An impulse at a contact between car A and car B (B null: a wall, which doesn't move). (rax, raz), (rbx, rbz): the
// contact point from each car's centre; (nx, nz): the normal, pointing from B into A. e: bounce, mu: friction.
function hit(A, B, ma, Ia, mb, Ib, rax, raz, rbx, rbz, nx, nz, e, mu) {
  const [pax, paz] = perp(rax, raz), [pbx, pbz] = perp(rbx, rbz);
  const vax = A.vx + A.w * pax, vaz = A.vz + A.w * paz;
  const vbx = B ? B.vx + B.w * pbx : 0, vbz = B ? B.vz + B.w * pbz : 0;
  const rvx = vax - vbx, rvz = vaz - vbz;
  const vn = rvx * nx + rvz * nz;
  if (vn >= 0) return; // already separating
  const ia = 1 / ma, ib = B ? 1 / mb : 0;
  const ra = pax * nx + paz * nz, rb = pbx * nx + pbz * nz;
  const j = (-(1 + e) * vn) / (ia + ib + (ra * ra) / Ia + (B ? (rb * rb) / Ib : 0));
  // Friction along the contact, at most mu times the push.
  let tx = rvx - vn * nx, tz = rvz - vn * nz;
  const tl = Math.hypot(tx, tz);
  let jt = 0, rta = 0, rtb = 0;
  if (tl > 1e-6) {
    tx /= tl; tz /= tl;
    rta = pax * tx + paz * tz; rtb = pbx * tx + pbz * tz;
    jt = Math.min(mu * j, tl / (ia + ib + (rta * rta) / Ia + (B ? (rtb * rtb) / Ib : 0)));
  }
  const jx = nx * j - tx * jt, jz = nz * j - tz * jt;
  A.vx += jx * ia; A.vz += jz * ia; A.w += (pax * jx + paz * jz) / Ia;
  if (B) { B.vx -= jx * ib; B.vz -= jz * ib; B.w -= (pbx * jx + pbz * jz) / Ib; }
}

// Bumps between cars (the server does this after stepping every car): each pair's closest circles push apart by
// weight, and the impulse bounces, slows and spins them like real bodies. A heavier car shoves a lighter one.
export function bump(cars, sts) {
  for (let a = 0; a < cars.length; a++)
    for (let b = a + 1; b < cars.length; b++) {
      const A = cars[a], B = cars[b];
      if (!A || !B) continue;
      if ((B.x - A.x) ** 2 + (B.z - A.z) ** 2 > 36) continue; // too far for any circle to touch
      for (const c of [A, B]) { c.vx ??= Math.sin(c.h) * c.v; c.vz ??= Math.cos(c.h) * c.v; c.w ??= 0; }
      const [afx, afz] = fwd(A.h), [bfx, bfz] = fwd(B.h);
      let best = null;
      for (const ia of CIRCLES) for (const ib of CIRCLES) {
        const ax = A.x + afx * ia, az = A.z + afz * ia, bx = B.x + bfx * ib, bz = B.z + bfz * ib;
        const d = Math.hypot(ax - bx, az - bz), pen = CR * 2 - d;
        if (pen > 0 && d > 1e-6 && (!best || pen > best.pen)) best = { pen, ax, az, bx, bz, d };
      }
      if (!best) continue;
      const nx = (best.ax - best.bx) / best.d, nz = (best.az - best.bz) / best.d; // from B into A
      const ma = mass(sts[a]), mb = mass(sts[b]);
      // Separate by weight, then the impulse at the touching point (halfway between the circles' edges).
      A.x += nx * best.pen * (mb / (ma + mb)); A.z += nz * best.pen * (mb / (ma + mb));
      B.x -= nx * best.pen * (ma / (ma + mb)); B.z -= nz * best.pen * (ma / (ma + mb));
      const px = (best.ax + best.bx) / 2, pz = (best.az + best.bz) / 2;
      hit(A, B, ma, inertia(ma), mb, inertia(mb), px - A.x, pz - A.z, px - B.x, pz - B.z, nx, nz, 0.35, 0.25);
      for (const c of [A, B]) { const [fx, fz] = fwd(c.h); c.v = c.vx * fx + c.vz * fz; }
    }
}

// How far a car has got, in metres from the start of lap 1 (for positions).
export const distance = (car) => car.lap * LAP_M + car.i * 2;
