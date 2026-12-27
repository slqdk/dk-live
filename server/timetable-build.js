// Reads Rejseplanen's timetable file (GTFS, 50 MB packed, 325 MB unpacked) and keeps the trains of
// the coming weeks. timetable.js runs it as a process of its own with a small heap, so the server
// never holds more than the extract:
//   node timetable-build.js <GTFS.zip> <where to put the extract>
import fs from 'node:fs';
import zlib from 'node:zlib';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { copenhagenTime } from './bbox.js';
import { metresPerDegree, today, VERSION } from './timetable.js';

const AHEAD = 21; // days kept
const DAY = 86_400_000;
/** What kind of rail a route is; other route types are buses and ferries. */
const KIND = { 0: 'Letbane', 1: 'Metro', 2: 'Tog', 109: 'S' };

// ---- zip and CSV -------------------------------------------------------------------------------

/** Opens a zip by its table of contents. Returns name -> stream of the unpacked bytes. */
export async function openZip(file) {
  const fd = await fs.promises.open(file);
  try {
    const { size } = await fd.stat();
    const tail = Buffer.alloc(Math.min(size, 66_000));
    await fd.read(tail, 0, tail.length, size - tail.length);
    const end = tail.lastIndexOf(Buffer.from([0x50, 0x4b, 5, 6]));
    if (end < 0) throw new Error('not a zip file');
    const toc = Buffer.alloc(tail.readUInt32LE(end + 12));
    await fd.read(toc, 0, toc.length, tail.readUInt32LE(end + 16));
    const files = new Map();
    for (let p = 0; p + 46 <= toc.length && toc.readUInt32LE(p) === 0x02014b50; ) {
      const [nameLen, extraLen, noteLen] = [toc.readUInt16LE(p + 28), toc.readUInt16LE(p + 30), toc.readUInt16LE(p + 32)];
      files.set(toc.toString('utf8', p + 46, p + 46 + nameLen), { method: toc.readUInt16LE(p + 10), packed: toc.readUInt32LE(p + 20), at: toc.readUInt32LE(p + 42) });
      p += 46 + nameLen + extraLen + noteLen;
    }
    for (const f of files.values()) {
      const head = Buffer.alloc(30);
      await fd.read(head, 0, 30, f.at);
      f.start = f.at + 30 + head.readUInt16LE(26) + head.readUInt16LE(28);
    }
    return (name) => {
      const f = files.get(name);
      if (!f) throw new Error(`${name} is missing`);
      if (!f.packed) return Readable.from([]);
      const raw = fs.createReadStream(file, { start: f.start, end: f.start + f.packed - 1 });
      if (f.method === 0) return raw;
      const out = zlib.createInflateRaw({ chunkSize: 1 << 16 });
      raw.on('error', (e) => out.destroy(e));
      return raw.pipe(out);
    };
  } finally {
    await fd.close();
  }
}

/** One line of CSV as a list of fields. */
export function fields(line) {
  if (!line.includes('"')) return line.split(',');
  const out = [];
  let f = '', q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) {
      if (c !== '"') f += c;
      else if (line[i + 1] === '"') { f += '"'; i++; }
      else q = false;
    } else if (c === '"') q = true;
    else if (c === ',') { out.push(f); f = ''; }
    else f += c;
  }
  out.push(f);
  return out;
}

/**
 * Calls row([values of `columns`]) for the lines whose first field passes `want` (all lines
 * without it). The large files have millions of lines, so only ours are taken apart.
 */
export async function read(stream, columns, row, want) {
  let rest = Buffer.alloc(0), at = null;
  const take = (buf, from, to) => {
    if (to > from && buf[to - 1] === 13) to--;
    if (to <= from) return;
    if (!at) {
      const head = fields(buf.toString('utf8', from, to).replace(/^\ufeff/, ''));
      at = columns.map((c) => head.indexOf(c));
      return;
    }
    if (want) {
      let comma = buf.indexOf(44, from);
      if (comma < 0 || comma > to) comma = to;
      const quoted = buf[from] === 34 ? 1 : 0;
      if (!want(buf.latin1Slice(from + quoted, comma - quoted))) return;
    }
    const f = fields(buf.toString('utf8', from, to));
    row(at.map((i) => (i < 0 ? '' : f[i] ?? '')));
  };
  for await (const chunk of stream) {
    const buf = rest.length ? Buffer.concat([rest, chunk]) : chunk;
    let from = 0;
    for (let nl; (nl = buf.indexOf(10, from)) >= 0; from = nl + 1) take(buf, from, nl);
    rest = Buffer.from(buf.subarray(from));
  }
  if (rest.length) take(rest, 0, rest.length);
}

// ---- the extract -------------------------------------------------------------------------------

const secs = (t) => { const m = t.match(/^(\d+):(\d\d):(\d\d)$/); return m ? +m[1] * 3600 + +m[2] * 60 + +m[3] : null; };

/** The dates from yesterday (trains after midnight belong to the day before) and AHEAD days on. */
export function horizon(now) {
  const d = today(now);
  const noon = copenhagenTime(+d.slice(0, 4), +d.slice(4, 6), +d.slice(6), 12);
  return Array.from({ length: AHEAD + 1 }, (_, i) => today(noon + (i - 1) * DAY));
}

/** Leaves out the points of a line that lie within `tol` metres of the line between their neighbours. */
export function simplify(pts, tol) {
  if (pts.length < 3) return pts;
  const keep = new Uint8Array(pts.length);
  keep[0] = keep[pts.length - 1] = 1;
  const stack = [[0, pts.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop();
    const [ky, kx] = metresPerDegree(pts[a][0]), bx = (pts[b][1] - pts[a][1]) * kx, by = (pts[b][0] - pts[a][0]) * ky, len = bx * bx + by * by;
    let far = tol, best = 0;
    for (let i = a + 1; i < b; i++) {
      const x = (pts[i][1] - pts[a][1]) * kx, y = (pts[i][0] - pts[a][0]) * ky;
      const t = len ? Math.max(0, Math.min(1, (x * bx + y * by) / len)) : 0;
      const d = Math.hypot(x - t * bx, y - t * by);
      if (d > far) { far = d; best = i; }
    }
    if (best) { keep[best] = 1; stack.push([a, best], [best, b]); }
  }
  return pts.filter((_, i) => keep[i]);
}

/**
 * The stations run through that are worth steering by, as [stop, time]. Times are whole minutes, so
 * those closer than five minutes to the last one or to the next stop would only make the train jerk.
 */
function past(all) {
  const out = [];
  let last = 0;
  all.forEach(([, k, a, d, through], i) => {
    if (!through) { last = d; return; }
    const stop = all.slice(i + 1).find((x) => !x[4]);
    if (a - last >= 300 && stop && stop[2] - a >= 300) { out.push(k, a); last = a; }
  });
  return out;
}

/** The timetable file -> the trains of the coming weeks. */
export async function extract(file, now = Date.now()) {
  const open = await openZip(file);
  const days = horizon(now);
  const agency = new Map(), routes = new Map();
  await read(open('agency.txt'), ['agency_id', 'agency_name'], ([id, name]) => agency.set(id, name));
  await read(open('routes.txt'), ['route_id', 'agency_id', 'route_short_name', 'route_long_name', 'route_type'], ([id, a, short, long, type]) => {
    if (KIND[type]) routes.set(id, { kind: KIND[type], line: short || long, operator: agency.get(a) ?? '' });
  });

  const service = new Map(); // service -> which of `days` it runs, as bits
  const weekday = days.map((d) => (new Date(Date.UTC(+d.slice(0, 4), +d.slice(4, 6) - 1, +d.slice(6))).getUTCDay() + 6) % 7);
  await read(open('calendar.txt'), ['service_id', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday', 'start_date', 'end_date'], ([id, ...w]) => {
    let bits = 0;
    days.forEach((d, i) => { if (w[weekday[i]] === '1' && d >= w[7] && d <= w[8]) bits |= 1 << i; });
    service.set(id, bits);
  });
  await read(open('calendar_dates.txt'), ['service_id', 'date', 'exception_type'], ([id, date, type]) => {
    const i = days.indexOf(date);
    if (i >= 0) service.set(id, type === '1' ? (service.get(id) ?? 0) | (1 << i) : (service.get(id) ?? 0) & ~(1 << i));
  });

  const trips = new Map(), shapes = new Map();
  await read(open('trips.txt'), ['route_id', 'service_id', 'trip_id', 'trip_headsign', 'trip_short_name', 'shape_id'], ([route, s, id, to, no, shape]) => {
    const r = routes.get(route), on = service.get(s) ?? 0;
    if (!r || !on) return;
    trips.set(id, { ...r, to, no: no.replace(/^0+/, ''), on, shape, stops: [] });
    if (shape) shapes.set(shape, []);
  });
  if (!trips.size) throw new Error('no trains in the file for the coming weeks');

  const used = new Map(); // stop -> its place in the list
  await read(open('stop_times.txt'), ['trip_id', 'arrival_time', 'departure_time', 'stop_id', 'stop_sequence', 'pickup_type', 'drop_off_type'], ([id, arr, dep, stop, seq, up, off]) => {
    const a = secs(arr) ?? secs(dep), d = secs(dep) ?? a;
    if (a === null) return;
    if (!used.has(stop)) used.set(stop, used.size);
    // Stations a train runs through are listed too, with nobody getting on or off.
    trips.get(id).stops.push([+seq, used.get(stop), a, d, up === '1' && off === '1' && a === d]);
  }, (id) => trips.has(id));
  const stops = Array.from({ length: used.size }, () => null);
  await read(open('stops.txt'), ['stop_id', 'stop_name', 'stop_lat', 'stop_lon'], ([id, name, lat, lon]) => { stops[used.get(id)] = [name, +(+lat).toFixed(5), +(+lon).toFixed(5)]; }, (id) => used.has(id));

  // One line at a time: they are thinned out as soon as they are complete.
  let current = '';
  const thin = (id) => { const p = shapes.get(id); if (p) shapes.set(id, simplify(p.sort((a, b) => a[2] - b[2]), 12)); };
  await read(open('shapes.txt'), ['shape_id', 'shape_pt_lat', 'shape_pt_lon', 'shape_pt_sequence'], ([id, lat, lon, seq]) => {
    if (id !== current) { thin(current); current = id; }
    shapes.get(id).push([+lat, +lon, +seq]);
  }, (id) => shapes.has(id));
  thin(current);

  const lines = [], lineOf = new Map();
  for (const [id, p] of shapes) {
    lineOf.set(id, lines.length);
    lines.push(p.length > 1 ? p.map(([lat, lon]) => [+lat.toFixed(5), +lon.toFixed(5)]) : null);
  }
  const list = [];
  for (const [id, t] of trips) {
    const all = t.stops.sort((a, b) => a[0] - b[0]).filter((x) => stops[x[1]]);
    const s = all.filter((x, i) => !x[4] || !i || i === all.length - 1);
    if (s.length < 2) continue;
    list.push({ id, kind: t.kind, line: t.line, operator: t.operator, to: t.to, no: t.no, on: t.on, shape: lineOf.get(t.shape) ?? null,
      stops: s.flatMap(([, k, a, d]) => [k, a, d]), ...(all.length > s.length ? { past: past(all) } : {}) });
  }
  return { version: VERSION, days, stops, lines, trips: list };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [, , from, to] = process.argv;
  fs.writeFileSync(to, JSON.stringify(await extract(from)));
  process.exit(0);
}
