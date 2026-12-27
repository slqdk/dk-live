import { subscribe } from './feed.js';
import { prefs } from '../prefs.js';

// TomTom traffic flow as vector tiles: motorways and trunk roads, coloured by traffic_level
// (current speed ÷ free-flow speed). Zoomed out, a queue is only a pixel or two long, and the free
// lane next to it lies on the same pixels. So the queues are drawn last with the worst on top, and
// never thinner than a dot that can be seen.
const SOURCE_LAYER = 'Traffic flow';
const LEVEL = ['coalesce', ['get', 'traffic_level'], 1];
const STOP = 0.35, HEAVY = 0.6, SLOW = 0.85;
const ROADS = ['in', ['get', 'road_category'], ['literal', ['motorway', 'trunk']]];
const LAYERS = ['flow', 'flow-edge', 'flow-queue'];
// A page left open on a large screen shows about 10 tiles, and the free key allows 2,500 a day.
const REFRESH_MS = 10 * 60_000;

export class FlowLayer {
  constructor(map) {
    this.map = map;
    this.count = null;
    this.error = null;
    this.visible = true;
    this.fetched = 0;
  }

  async init() {
    const map = this.map;
    // Above every basemap line (roads, casings), below the basemap labels that follow them.
    const layers = map.getStyle().layers;
    const lastLine = layers.map((l) => l.type).lastIndexOf('line');
    const beforeId = layers[lastLine + 1]?.id;
    map.addSource('flow', {
      type: 'vector',
      tiles: [`${location.origin}/api/flow/{z}/{x}/{y}.pbf`],
      minzoom: 5,
      maxzoom: 14,
      attribution: 'Traffic © TomTom',
    });
    const add = (id, filter, sortKey, color) =>
      map.addLayer(
        {
          id,
          type: 'line',
          source: 'flow',
          'source-layer': SOURCE_LAYER,
          filter: ['all', ROADS, filter],
          layout: { visibility: this.visible ? 'visible' : 'none', 'line-cap': 'round', 'line-join': 'round', 'line-sort-key': sortKey },
          paint: { 'line-color': color, 'line-width': this.widthExpr(id) },
        },
        beforeId
      );
    const worst = ['-', 1, LEVEL];
    add('flow', ['>=', LEVEL, SLOW], 0, '#4ade80');
    add('flow-edge', ['<', LEVEL, SLOW], worst, '#141c28');
    add('flow-queue', ['<', LEVEL, SLOW], worst, ['step', LEVEL, '#ff2b3a', STOP, '#ff7a1f', HEAVY, '#ffc81f']);
    this.fetched = Date.now();
    subscribe('/api/flow', 5 * 60_000, (d) => {
      this.count = d.enabled ? '' : 'ingen nøgle';
      if (d.enabled) this.refresh();
    }, (err) => (this.error = `flow: ${err.message}`));
    document.addEventListener('visibilitychange', () => this.refresh());
  }

  widthExpr(id) {
    const k = prefs.flowWidth ?? 1;
    const motorway = ['==', ['get', 'road_category'], 'motorway'];
    const free = (mw, tr) => ['case', motorway, mw * k, tr * k];
    if (id === 'flow') return ['interpolate', ['exponential', 1.4], ['zoom'], 5, free(2, 1.4), 8, free(3.6, 2.6), 11, free(8, 5.5), 14, free(13, 8.5)];
    // The width chosen in the settings may thin the free roads, but not the queues.
    const q = Math.max(1, k), edge = id === 'flow-edge' ? 3 : 0;
    const queue = (stop, heavy, slow) => ['+', edge, ['*', ['case', motorway, q, 0.8 * q], ['step', LEVEL, stop, STOP, heavy, HEAVY, slow]]];
    return ['interpolate', ['exponential', 1.4], ['zoom'], 5, queue(7.5, 6.5, 5), 8, queue(9.5, 8.5, 6.5), 11, queue(11.5, 10.5, 9), 14, queue(15, 14, 13.5)];
  }
  applyPrefs() {
    for (const id of LAYERS) this.map.setPaintProperty(id, 'line-width', this.widthExpr(id));
  }

  /** Fetches the tiles in view again, one for one, so the lines stay until the new ones are there. */
  refresh() {
    if (document.hidden || Date.now() - this.fetched < REFRESH_MS - 30_000) return;
    this.fetched = Date.now();
    const cache = this.map.style.sourceCaches.flow;
    for (const id of Object.keys(cache?._tiles ?? {})) cache._reloadTile(id, 'expired');
  }

  setVisible(on) {
    this.visible = on;
    for (const id of LAYERS) this.map.setLayoutProperty(id, 'visibility', on ? 'visible' : 'none');
  }
}
