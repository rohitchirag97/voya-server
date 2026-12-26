// Voya Racers driving rules, shared by the server (lib/race.ts runs every race) and the race page (it predicts your own
// car between server updates, so it reacts at once). Plain JS so both can import it. Cars move on a flat plane (x, z);
// the page draws it in 3D. Units are metres-ish; speeds per second.

export const DT = 0.05; // one server step: 20 a second
export const LAPS = 3;
export const HALF = 9; // half the road's width
export const CAR_R = 1.3; // a car's radius for walls and bumps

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
  return { x: p.x - p.dz * side, z: p.z + p.dx * side, h: Math.atan2(p.dx, p.dz), v: 0, i, lap: -1 };
}

// One step (DT) for one car. input: { steer: -1 | 0 | 1, brake: bool }. Gas is always on. Changes and returns `car`.
// car: { x, z, h (heading, radians; 0 = +z), v (speed), i (nearest track point), lap (-1 on the grid; 0..LAPS) }.
export function step(car, input, st, dt = DT) {
  const steer = Math.max(-1, Math.min(1, input.steer | 0));
  if (input.brake) car.v = Math.max(0, car.v - st.brake * dt);
  else car.v = Math.min(st.top, car.v + st.accel * (1 - car.v / (st.top * 1.08)) * dt);
  // Turning needs some speed, and gets harder near top speed, so sharp corners want the brake.
  const grip = Math.min(1, car.v / 6) * (1 - 0.55 * (car.v / BASE.top));
  car.h += steer * st.turn * grip * dt;
  car.x += Math.sin(car.h) * car.v * dt;
  car.z += Math.cos(car.h) * car.v * dt;
  // Laps: crossing the start line (track point 0) forwards adds one; backwards takes it away.
  const was = car.i;
  car.i = nearest(car.x, car.z, was);
  if (was > N * 0.8 && car.i < N * 0.2) car.lap++;
  else if (was < N * 0.2 && car.i > N * 0.8) car.lap--;
  // Walls: kept on the road, and scraping slows you (less with a heavier body).
  const p = track[car.i];
  const off = (car.x - p.x) * -p.dz + (car.z - p.z) * p.dx; // + = left of the road's direction
  const lim = HALF - CAR_R;
  if (Math.abs(off) > lim) {
    const back = off - Math.sign(off) * lim;
    car.x -= -p.dz * back;
    car.z -= p.dx * back;
    car.v *= 1 - 0.07 / st.mass;
    // Turn the nose a little back along the road.
    const road = Math.atan2(p.dx, p.dz);
    let d = road - car.h;
    d = Math.atan2(Math.sin(d), Math.cos(d));
    car.h += d * 0.15;
  }
  return car;
}

// Bumps between cars (the server does this after stepping every car): touching cars push apart, by weight, and the
// faster one loses a little speed.
export function bump(cars, sts) {
  for (let a = 0; a < cars.length; a++)
    for (let b = a + 1; b < cars.length; b++) {
      const A = cars[a], B = cars[b];
      if (!A || !B) continue;
      const dx = B.x - A.x, dz = B.z - A.z, d = Math.hypot(dx, dz);
      if (d >= CAR_R * 2 || d === 0) continue;
      const push = CAR_R * 2 - d, ma = sts[a].mass, mb = sts[b].mass;
      const ux = dx / d, uz = dz / d;
      A.x -= ux * push * (mb / (ma + mb)); A.z -= uz * push * (mb / (ma + mb));
      B.x += ux * push * (ma / (ma + mb)); B.z += uz * push * (ma / (ma + mb));
      if (A.v > B.v) A.v *= 1 - 0.04 / ma;
      else B.v *= 1 - 0.04 / mb;
    }
}

// How far a car has got, in metres from the start of lap 1 (for positions).
export const distance = (car) => car.lap * LAP_M + car.i * 2;
