// The railways under the trains on the map, made from the lines in Rejseplanen's timetable
// (https://www.rejseplanen.info/labs/GTFS.zip), the same ones server/timetable.js moves the trains along:
//   node tools/rails.mjs <GTFS.zip>      writes public/rails.json
// The timetable has one line per kind of trip, thousands on top of each other. Here every piece of
// track is kept once: a line only adds what no line before it has covered.
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const KIND = { 2: 'Tog', 109: 'S', 0: 'Letbane', 1: 'Metro' }; // route types; the rest are buses and ferries
const NEAR = 45, STEP = 40, TOLERANCE = 9; // metres: the same track, between points checked, off the line at most
// Some trips have no track in the timetable, only straight lines from station to station. The longest
// straight in Denmark with a point at each end is 6.5 km, so a longer one is left out.
const GAP = 7000;
const zip = process.argv[2];

function fields(line) {
  if (!line.includes('"')) return line.split(',');
  return [...line.matchAll(/("(?:[^"]|"")*"|[^,]*)(?:,|$)/g)].map((m) => (m[1].startsWith('"') ? m[1].slice(1, -1).replaceAll('""', '"') : m[1]));
}
async function read(name, columns, row) {
  const p = spawn('unzip', ['-p', zip, name]);
  let at = null;
  for await (const line of createInterface({ input: p.stdout, crlfDelay: Infinity })) {
    const f = fields(line);
    if (!at) { const head = f.map((x) => x.replace(/^\ufeff/, '')); at = columns.map((c) => head.indexOf(c)); continue; }
    if (line) row(at.map((i) => f[i] ?? ''));
  }
}

const kindOf = new Map(), shapes = new Map();
await read('routes.txt', ['route_id', 'route_type'], ([id, type]) => { if (KIND[type]) kindOf.set(id, KIND[type]); });
await read('trips.txt', ['route_id', 'shape_id'], ([route, shape]) => { const k = kindOf.get(route); if (k && shape && !shapes.has(shape)) shapes.set(shape, { kind: k, pts: [] }); });
await read('shapes.txt', ['shape_id', 'shape_pt_lat', 'shape_pt_lon', 'shape_pt_sequence'], ([id, lat, lon, seq]) => { shapes.get(id)?.pts.push([+lat, +lon, +seq]); });

// Metres on a flat map around Denmark: good to a few percent, which is plenty here.
const KY = 111_195, KX = 111_195 * Math.cos((55.8 * Math.PI) / 180);
const list = [...shapes.values()].flatMap(({ kind, pts }) => {
  const all = pts.sort((a, b) => a[2] - b[2]).map(([lat, lon]) => [lon * KX, lat * KY]);
  const parts = [{ kind, line: all.slice(0, 1), length: 0 }];
  for (let i = 1; i < all.length; i++) {
    const d = Math.hypot(all[i][0] - all[i - 1][0], all[i][1] - all[i - 1][1]), last = parts.at(-1);
    if (d > GAP) { parts.push({ kind, line: [all[i]], length: 0 }); } else { last.line.push(all[i]); last.length += d; }
  }
  return parts.filter((p) => p.line.length > 1);
});
// Long lines first, so the network is made of few long pieces.
const order = Object.values(KIND);
list.sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind) || b.length - a.length);

const cells = new Map(); // kind and 45 m square -> points already there
const cell = (k, x, y) => `${k}/${Math.floor(x / NEAR)}/${Math.floor(y / NEAR)}`;
const covered = (k, [x, y]) => {
  for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) for (const p of cells.get(cell(k, x + i * NEAR, y + j * NEAR)) ?? []) if (Math.hypot(p[0] - x, p[1] - y) < NEAR) return true;
  return false;
};
function dense(line) {
  const out = [line[0]];
  for (let i = 1; i < line.length; i++) {
    const [a, b] = [line[i - 1], line[i]], n = Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / STEP);
    for (let j = 1; j <= n; j++) out.push([a[0] + ((b[0] - a[0]) * j) / n, a[1] + ((b[1] - a[1]) * j) / n]);
  }
  return out;
}
function simplify(pts) {
  const keep = new Uint8Array(pts.length), stack = [[0, pts.length - 1]];
  keep[0] = keep[pts.length - 1] = 1;
  while (stack.length) {
    const [a, b] = stack.pop(), dx = pts[b][0] - pts[a][0], dy = pts[b][1] - pts[a][1], len = dx * dx + dy * dy;
    let far = TOLERANCE, best = 0;
    for (let i = a + 1; i < b; i++) {
      const x = pts[i][0] - pts[a][0], y = pts[i][1] - pts[a][1], t = len ? Math.max(0, Math.min(1, (x * dx + y * dy) / len)) : 0, d = Math.hypot(x - t * dx, y - t * dy);
      if (d > far) { far = d; best = i; }
    }
    if (best) { keep[best] = 1; stack.push([a, best], [best, b]); }
  }
  return pts.filter((_, i) => keep[i]);
}

const rails = {}, metres = {};
for (const { kind, line } of list) {
  const pts = dense(line), fresh = pts.map((p) => !covered(kind, p));
  for (let i = 0; i < pts.length; i++) {
    if (!fresh[i]) continue;
    let j = i;
    while (j + 1 < pts.length && fresh[j + 1]) j++;
    // With the points on either side, so the piece meets the track it leaves.
    const piece = pts.slice(Math.max(0, i - 2), j + 3);
    if ((j - i + 1) * STEP >= 150) {
      (rails[kind] ??= []).push(simplify(piece));
      metres[kind] = (metres[kind] ?? 0) + (j - i + 1) * STEP;
      for (const p of piece) { const c = cell(kind, ...p); if (!cells.has(c)) cells.set(c, []); cells.get(c).push(p); }
    }
    i = j;
  }
}

// Each piece as [lon, lat, then the steps] in 1/10,000 degree.
const packed = Object.fromEntries(Object.entries(rails).map(([k, lines]) => [k, lines.map((l) => {
  let px = 0, py = 0;
  return l.flatMap(([x, y]) => { const a = Math.round((x / KX) * 1e4), b = Math.round((y / KY) * 1e4), out = [a - px, b - py]; px = a; py = b; return out; });
})]));
const to = fileURLToPath(new URL('../public/rails.json', import.meta.url)), text = JSON.stringify(packed);
writeFileSync(to, text);
for (const [k, l] of Object.entries(packed)) console.log(k.padEnd(8), `${l.length} pieces, ${l.reduce((s, x) => s + x.length / 2, 0)} points, ${Math.round(metres[k] / 1000)} km`);
console.log(`${list.length} lines in the timetable, ${Math.round(text.length / 1000)} kB written`);
