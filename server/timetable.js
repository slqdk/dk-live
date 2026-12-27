// Trains from Rejseplanen's free timetable (GTFS, no key): where every train should be right now.
// The file is fetched when it has changed, timetable-build.js keeps the trains of the coming weeks
// in server/cache/timetable.json, and the positions are worked out from that. They follow the track
// between two stops, with the train speeding up and slowing down on the way.
// Source: Rejseplanen, https://labs.rejseplanen.dk
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { copenhagenTime, inBbox, log } from './bbox.js';

const SOURCE = 'https://www.rejseplanen.info/labs/GTFS.zip';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const FILE = path.join(HERE, 'cache', 'timetable.json');
const UA = 'dk-live/0.1 (personal dashboard)';
export const VERSION = 2; // of the extract; raise it when its shape changes

/** The date in Denmark, as the timetable writes it: 20261227. */
export const today = (ms) => new Date(ms).toLocaleDateString('sv-SE', { timeZone: 'Europe/Copenhagen' }).replaceAll('-', '');

const RAD = Math.PI / 180;
/** Metres to one degree north and one degree east at a latitude. */
export const metresPerDegree = (lat) => [111_195, 111_195 * Math.cos(lat * RAD)];
const metres = (a, b) => { const [ky, kx] = metresPerDegree((a[0] + b[0]) / 2); return Math.hypot((b[1] - a[1]) * kx, (b[0] - a[0]) * ky); };

// ---- where the trains are --------------------------------------------------------------------

/** A line with the distance from its start to each of its points. */
function ruler(line) {
  const dist = [0];
  for (let i = 1; i < line.length; i++) dist.push(dist[i - 1] + metres(line[i - 1], line[i]));
  return { line, dist };
}

/** Everything a trip is steered by, in order: [stop, arrival, departure, stops there]. */
function marks(trip) {
  const out = [];
  for (let i = 0; i < trip.stops.length; i += 3) out.push([trip.stops[i], trip.stops[i + 1], trip.stops[i + 2], true]);
  for (let i = 0; i < (trip.past?.length ?? 0); i += 2) out.push([trip.past[i], trip.past[i + 1], trip.past[i + 1], false]);
  return trip.past ? out.sort((a, b) => a[1] - b[1] || a[2] - b[2]) : out;
}

/** Puts each mark on the nearest piece of the line after the mark before it; null when they do not fit. */
function place({ line, dist }, at) {
  const where = [];
  let from = 0;
  for (const [n, s] of at.entries()) {
    let best = Infinity, d = 0, piece = from;
    for (let i = from; i < line.length - 1; i++) {
      const a = line[i], b = line[i + 1], [ky, kx] = metresPerDegree(a[0]);
      const bx = (b[1] - a[1]) * kx, by = (b[0] - a[0]) * ky, x = (s[1] - a[1]) * kx, y = (s[0] - a[0]) * ky, len = bx * bx + by * by;
      const t = len ? Math.max(0, Math.min(1, (x * bx + y * by) / len)) : 0;
      const off = Math.hypot(x - t * bx, y - t * by), here = dist[i] + t * (dist[i + 1] - dist[i]);
      if (off < best - 1 && (!n || here >= where[n - 1])) { best = off; d = here; piece = i; }
    }
    if (best > 1500) return null;
    where.push(d);
    from = piece;
  }
  return where;
}

/** A trip laid out on its line, or straight from stop to stop when it has none that fits. */
function layOut(table, trip) {
  const list = marks(trip), at = list.map(([k]) => table.stops[k].slice(1));
  const line = trip.shape === null ? null : table.lines[trip.shape];
  if (line) {
    const on = ((table.rulers ??= [])[trip.shape] ??= ruler(line)), where = place(on, at);
    if (where) return { on, where, list };
  }
  const on = ruler(at);
  return { on, where: on.dist, list };
}

/** The part of a stretch covered after t of T seconds: 0.5 m/s² up, even speed, 0.5 m/s² down. */
export function covered(d, t, T) {
  if (T <= 0 || t >= T) return d;
  if (t <= 0) return 0;
  const a = 0.5, q = T * T - (4 * d) / a;
  if (q <= 0) return (d * t) / T; // the timetable is tighter than that
  const v = (a / 2) * (T - Math.sqrt(q)), up = v / a;
  if (t < up) return (a * t * t) / 2;
  if (t > T - up) return d - (a * (T - t) ** 2) / 2;
  return v * (t - up / 2);
}

/** Metres run at s seconds, between the stops i and j of the marks, and right at the stations passed on the way. */
function run({ list, where }, i, j, s) {
  const from = list[i][2], T = list[j][1] - from, D = where[j] - where[i];
  const base = covered(D, s - from, T);
  let b0 = 0, d0 = 0;
  for (let k = i + 1; k <= j; k++) {
    const b1 = k === j ? D : covered(D, list[k][1] - from, T), d1 = where[k] - where[i];
    if (base <= b1) return where[i] + d0 + (b1 > b0 ? ((base - b0) / (b1 - b0)) * (d1 - d0) : 0);
    b0 = b1; d0 = d1;
  }
  return where[j];
}

/** The point d metres along a line, and which way the line goes there. */
function point({ line, dist }, d) {
  let lo = 0, hi = dist.length - 1;
  while (hi - lo > 1) { const m = (lo + hi) >> 1; if (dist[m] <= d) lo = m; else hi = m; }
  const a = line[lo], b = line[hi], t = dist[hi] > dist[lo] ? (d - dist[lo]) / (dist[hi] - dist[lo]) : 0;
  const heading = (Math.atan2((b[1] - a[1]) * Math.cos(a[0] * RAD), b[0] - a[0]) / RAD + 360) % 360;
  return { lat: a[0] + (b[0] - a[0]) * t, lon: a[1] + (b[1] - a[1]) * t, heading: Math.round(heading) };
}

/** Every train under way at `now`, where the timetable has it. */
export function positions(table, now = Date.now()) {
  const out = [], under = new Map(); // the trips under way, laid out; those that have ended are let go
  table.days.forEach((day, bit) => {
    // Timetable hours are counted from 12 hours before noon, also on the days the clock changes.
    const zero = copenhagenTime(+day.slice(0, 4), +day.slice(4, 6), +day.slice(6), 12) - 12 * 3_600_000;
    const s = (now - zero) / 1000;
    if (s < 0 || s > 36 * 3600) return;
    for (const trip of table.trips) {
      if (!(trip.on & (1 << bit)) || s < trip.stops[2] || s >= trip.stops[trip.stops.length - 2]) continue;
      const m = under.get(trip) ?? table.under?.get(trip) ?? layOut(table, trip), l = m.list;
      under.set(trip, m);
      let i = 0, j = 1; // the last stop reached, and the next one
      for (let k = 1; k < l.length; k++) { if (!l[k][3]) continue; if (s >= l[k][1]) i = k; else { j = k; break; } }
      const waiting = i > 0 && s < l[i][2];
      out.push({ trip, day, ...point(m.on, waiting ? m.where[i] : run(m, i, j, s)), waiting, next: table.stops[l[waiting ? i : j][0]][0], at: zero + (waiting ? l[i][2] : l[j][1]) * 1000 });
    }
  });
  table.under = under;
  return out;
}

/** What people call the train: "IC 141", "S-tog A", "M2", "Lokaltog 210R". */
function nameOf(t) {
  if (t.kind === 'S') return `S-tog ${t.line}`;
  if (t.kind === 'Metro') return t.line;
  if (t.kind === 'Letbane') return `Letbane ${t.line}`;
  if (/^Skånetrafiken/.test(t.operator)) return `Øresundstog ${t.no}`;
  if (/^DSB/.test(t.operator)) return /^[A-Z]+$/.test(t.line) ? `${t.line === 'RE' ? 'Re' : t.line} ${t.no}` : `Re ${t.no}`;
  return `${t.operator.replace(/ (A\/S|AB)$/, '')} ${/^0/.test(t.line) ? t.no : t.line}`;
}

/** "Orientkaj St. (Metro)" -> "Orientkaj" */
const tidy = (s) => s.replace(/\s*\((Metro|Letbane|Odense Letbane)\)$/, '').replace(/ St\.?$/, '');

/** Same fields as the live feed from Rejseplanen, so the map can show either. */
export function vehicles(table, now = Date.now()) {
  return positions(table, now).filter((p) => inBbox(p.lat, p.lon)).map((p) => ({
    id: `${p.trip.id}-${p.day}`, name: nameOf(p.trip), line: p.trip.line, category: p.trip.kind, operator: p.trip.operator, direction: tidy(p.trip.to), delay: null, planned: true,
    next: tidy(p.next), nextAt: p.at, waiting: p.waiting, lat: +p.lat.toFixed(5), lon: +p.lon.toFixed(5), heading: p.heading, seen: now,
  }));
}

// ---- keeping it fresh ------------------------------------------------------------------------

let table = null;
let working = null;

const readExtract = (file) => {
  const t = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (t.version !== VERSION) throw new Error('an extract from another version');
  return t;
};

/** Runs timetable-build.js on its own, so the memory it takes is given back when it is done. */
function build(zip, to) {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, ['--max-old-space-size=128', path.join(HERE, 'timetable-build.js'), zip, to], { stdio: ['ignore', 'ignore', 'pipe'] });
    let said = '';
    p.stderr.on('data', (d) => { said = (said + d).slice(-4000); });
    p.on('error', reject);
    p.on('close', (code, signal) => (code === 0 ? resolve() : reject(new Error(said.match(/^\w*Error: .*/m)?.[0] ?? `reading it stopped (${signal ?? code})`))));
  });
}

/** Fetches the file when there is a newer one, or when the extract is about to run out. */
async function refresh() {
  const left = table ? table.days.length - table.days.indexOf(today(Date.now())) : 0;
  const short = !table || left > table.days.length || left < 5;
  const res = await fetch(SOURCE, { headers: { 'User-Agent': UA, ...(table?.etag && !short ? { 'If-None-Match': table.etag } : {}) } });
  if (res.status === 304) return false;
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const etag = res.headers.get('etag');
  if (etag && etag === table?.etag && !short) { await res.body.cancel(); return false; }
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  const zip = `${FILE}.zip`, fresh = `${FILE}.new`;
  try {
    await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(zip));
    await build(zip, fresh);
    const next = { ...readExtract(fresh), etag, changed: res.headers.get('last-modified') };
    fs.writeFileSync(FILE, JSON.stringify(next));
    table = next;
  } finally {
    fs.rmSync(zip, { force: true });
    fs.rmSync(fresh, { force: true });
  }
  return true;
}

/** The extract from last time, so there are trains on the map at once after a restart. */
export function openTimetable() {
  if (!table) try { table = readExtract(FILE); } catch {}
}

/** Looks for a newer file. Fails only when there is no timetable at all to go by. */
export async function loadTimetable() {
  working ??= refresh()
    .then((news) => { if (news) log('trains', `timetable from ${table.changed ?? 'Rejseplanen'}: ${table.trips.length} trains until ${table.days.at(-1)}`); })
    .finally(() => { working = null; });
  if (table) working.catch((err) => log('trains', 'timetable not refreshed:', err.cause?.code ?? err.message));
  else await working;
}
export const timetable = () => table;
