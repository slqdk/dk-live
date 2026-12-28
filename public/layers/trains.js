import { subscribe } from './feed.js';
import { addShapeIcon, esc, SmartPopup } from '../app.js';
import { prefs } from '../prefs.js';

const POLL_MS = 20_000;
const BLUE = '#7fb3ff', RED = '#ff6b6b'; // S-trains are red, as their icons
// The basemap has railways only when one is close to them, and no S-train tracks before that. Until
// NEAR the lines come from the timetable, the same ones the trains are placed on.
const NEAR = 14;
const RAILS = ['rails', 'rails-ties', 'rails-near', 'rails-near-ties'];

/** rails.json (made by tools/rails.mjs) as GeoJSON: each piece is [lon, lat, then the steps] in 1/10,000 degree. */
const railFeatures = (packed) =>
  Object.entries(packed).flatMap(([kind, lines]) =>
    lines.map((l) => {
      let x = 0, y = 0;
      const coordinates = [];
      for (let i = 0; i < l.length; i += 2) coordinates.push([(x += l[i]) / 1e4, (y += l[i + 1]) / 1e4]);
      return { type: 'Feature', properties: { kind }, geometry: { type: 'LineString', coordinates } };
    })
  );

export class TrainsLayer {
  constructor(map) {
    this.map = map;
    this.count = null;
    this.error = null;
  }

  async init() {
    const map = this.map;
    addShapeIcon(map, 'train', '#7fb3ff', (ctx, s) => {
      const u = s / 32;
      ctx.beginPath();
      ctx.roundRect(-7 * u, -5 * u, 14 * u, 10 * u, 2 * u);
    }, 24);
    addShapeIcon(map, 'train-s', '#ff6b6b', (ctx, s) => {
      const u = s / 32;
      ctx.beginPath();
      ctx.roundRect(-7 * u, -5 * u, 14 * u, 10 * u, 2 * u);
    }, 24);

    this.addRails();
    map.addSource('trains', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
    map.addLayer({
      id: 'trains-icon',
      type: 'symbol',
      source: 'trains',
      layout: {
        'icon-image': ['case', ['==', ['get', 'category'], 'S'], 'train-s', 'train'],
        'icon-size': this.sizeExpr(),
        'icon-allow-overlap': true,
        'icon-ignore-placement': true,
        'text-field': ['step', ['zoom'], '', 7, ['get', 'name'], 9, ['get', 'label2']],
        'text-font': ['Noto Sans Regular'],
        'text-size': 11,
        'text-offset': [0, 1.1],
        'text-anchor': 'top',
        'text-line-height': 1.15,
        'text-optional': true,
      },
      paint: { 'text-color': '#a9c9ff', 'text-halo-color': '#1a2433', 'text-halo-width': 1.2 },
    });

    map.on('click', 'trains-icon', (e) => this.popup(e));
    map.on('mouseenter', 'trains-icon', () => (map.getCanvas().style.cursor = 'pointer'));
    map.on('mouseleave', 'trains-icon', () => (map.getCanvas().style.cursor = ''));

    subscribe(
      '/api/trains',
      POLL_MS,
      (data) => {
        this.error = data.status.startsWith('failed') ? `tog: ${data.status}` : null;
        if (!data.enabled) return (this.count = data.status === 'no key' ? 'ingen nøgle' : null);
        this.count = data.vehicles.length;
        map.getSource('trains').setData({
          type: 'FeatureCollection',
          features: data.vehicles.map((v) => ({
            type: 'Feature',
            geometry: { type: 'Point', coordinates: [v.lon, v.lat] },
            properties: { ...v, label2: `${v.name}\n→ ${v.direction ?? ''}${v.delay ? ` · +${v.delay} min` : ''}` },
          })),
        });
      },
      (err) => (this.error = `tog: ${err.message}`)
    );
  }

  /** A thin line with sleepers across it, under the roads' traffic. The file comes a moment later. */
  addRails() {
    const map = this.map;
    const below = map.getLayer('flow') ? 'flow' : undefined;
    map.addSource('rails', { type: 'geojson', data: { type: 'FeatureCollection', features: [] }, attribution: 'Tog og baner: Rejseplanen' });
    fetch('/rails.json')
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((packed) => map.getSource('rails').setData({ type: 'FeatureCollection', features: railFeatures(packed) }))
      .catch((err) => console.warn('rails.json:', err.message)); // the trains are shown without them
    const line = (id, from, width, color, dash) =>
      map.addLayer({ id, type: 'line', ...from, layout: { 'line-join': 'round' }, paint: { 'line-color': color, 'line-opacity': 0.75, 'line-width': ['interpolate', ['linear'], ['zoom'], ...width], ...(dash ? { 'line-dasharray': dash } : {}) } }, below);
    const kind = ['case', ['==', ['get', 'kind'], 'S'], RED, BLUE];
    line('rails', { source: 'rails', maxzoom: NEAR }, [5, 1, 8, 1.5, 11, 2, 14, 2.4], kind);
    line('rails-ties', { source: 'rails', minzoom: 7.5, maxzoom: NEAR }, [8, 4, 11, 6.5, 14, 8], kind, [0.3, 2]);
    if (!map.getSource('openmaptiles')) return;
    const near = { source: 'openmaptiles', 'source-layer': 'transportation', minzoom: NEAR, filter: ['all', ['in', ['get', 'class'], ['literal', ['rail', 'transit']]], ['!', ['has', 'service']]] };
    line('rails-near', near, [14, 0.8, 17, 2.4], BLUE);
    line('rails-near-ties', { ...near, minzoom: 15.5 }, [15.5, 5, 17, 11], BLUE, [0.25, 2]);
  }

  sizeExpr() {
    const k = prefs.trainScale ?? 1;
    return ['interpolate', ['linear'], ['zoom'], 5, 0.7 * k, 9, 1.0 * k, 12, 1.3 * k];
  }
  applyPrefs() {
    this.map.setLayoutProperty('trains-icon', 'icon-size', this.sizeExpr());
  }

  popup(e) {
    const p = e.features[0].properties;
    const nz = (v) => (v != null && v !== 'null' && v !== '' ? v : '–');
    const at = p.nextAt && new Date(p.nextAt).toLocaleTimeString('da-DK', { timeZone: 'Europe/Copenhagen', hour: '2-digit', minute: '2-digit' });
    new SmartPopup({ offset: 10 })
      .setLngLat(e.lngLat)
      .setHTML(
        `<div class="popup"><h3>${esc(p.name)}</h3>
        <dl>
          <dt>Retning</dt><dd>${esc(nz(p.direction))}</dd>
          ${p.planned ? `<dt>${p.waiting ? 'Holder i' : 'Næste stop'}</dt><dd>${esc(p.next)}, ${p.waiting ? 'afgang' : 'ankomst'} ${at}</dd>` : `<dt>Type</dt><dd>${esc(nz(p.category))}</dd>`}
          <dt>Operatør</dt><dd>${esc(nz(p.operator))}</dd>
          ${p.planned ? '' : `<dt>Forsinkelse</dt><dd>${p.delay && p.delay !== 'null' ? `${p.delay} min` : 'til tiden / ukendt'}</dd>`}
        </dl>${p.planned ? '<p>Placeret efter køreplanen. Forsinkelser er ikke med.</p>' : ''}</div>`
      )
      .addTo(this.map);
  }

  setVisible(on) {
    for (const id of ['trains-icon', ...RAILS]) if (this.map.getLayer(id)) this.map.setLayoutProperty(id, 'visibility', on ? 'visible' : 'none');
  }
}
