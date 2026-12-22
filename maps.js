// maps.js - Ola Maps for the apps: place search, address of a point, and road route (km, minutes, line on the map).
// The Ola Maps key stays on this server (Render env OLA_MAPS_API_KEY); the apps never see it.
// Mounted from index.js:  require('./maps')(app, { customerAcc, jwt, JWT_SECRET });
//
//   GET /maps/search?q=Manyata&lat=13.04&lng=77.62      -> { ok, results: [{ title, subtitle, lat, lng, place_id }] }
//   GET /maps/reverse?lat=13.04&lng=77.62               -> { ok, label }
//   GET /maps/route?points=lat,lng|lat,lng[|lat,lng...]  -> { ok, km, minutes, points: [[lat,lng], ...] }
//
// If Ola is down or the key is missing these answer 502/503, and the app falls back to OpenStreetMap by itself.

module.exports = function mountMaps(app, { customerAcc, jwt, JWT_SECRET } = {}) {
  const BASE = 'https://api.olamaps.io';
  const KEY = () => String(process.env.OLA_MAPS_API_KEY || '').trim();
  const crypto = require('crypto');

  // ---- only our logged-in riders and drivers may use it (every call costs money after the free 1 lakh a month)
  async function loggedIn(req) {
    try {
      if (customerAcc && (await customerAcc.customerFromReq(req))) return true;
    } catch (e) {}
    try {
      const tok = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
      if (tok && jwt && JWT_SECRET) { const d = jwt.verify(tok, JWT_SECRET); if (d && d.driver_id) return true; }
    } catch (e) {}
    return false;
  }

  // ---- small limits, so one phone (or someone with a stolen token) cannot burn through the free calls
  const hits = new Map();
  function limited(key, max, windowMs) {
    const now = Date.now();
    const r = hits.get(key);
    if (!r || now - r.first > windowMs) { hits.set(key, { first: now, n: 1 }); return false; }
    r.n += 1;
    return r.n > max;
  }

  // ---- short memory cache: the same search / point / route asked again within 10 minutes is not paid for twice
  // How long each kind of answer may be reused: addresses hardly ever change, searches rarely, a route a little less (traffic time).
  const cache = new Map();
  const TTL = { s: 60 * 60 * 1000, r: 24 * 60 * 60 * 1000, d: 15 * 60 * 1000 };
  function cached(k) { const c = cache.get(k); if (c && Date.now() - c.at < c.ttl) { used.saved += 1; return c.v; } if (c) cache.delete(k); return null; }
  function remember(k, v) { cache.set(k, { v, at: Date.now(), ttl: TTL[k[0]] || 600000 }); if (cache.size > 5000) cache.delete(cache.keys().next().value); }
  // paid Ola calls vs calls saved by the cache, written to the log once an hour (so the Krutrim bill is never a surprise)
  const used = { search: 0, reverse: 0, route: 0, saved: 0 };
  setInterval(() => {
    const now = Date.now();
    for (const [k, v] of hits) if (now - v.first > 3600000) hits.delete(k);
    for (const [k, c] of cache) if (now - c.at > c.ttl) cache.delete(k);
    if (used.search || used.reverse || used.route) console.log(`maps usage last hour: paid search ${used.search}, reverse ${used.reverse}, route ${used.route}; saved by cache ${used.saved}`);
    used.search = used.reverse = used.route = used.saved = 0;
  }, 3600000).unref();

  async function ola(method, path, query) {
    if (path.includes('autocomplete')) used.search += 1; else if (path.includes('reverse')) used.reverse += 1; else used.route += 1;
    const url = new URL(BASE + path);
    for (const [k, v] of Object.entries(query || {})) if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
    url.searchParams.set('api_key', KEY());
    const r = await fetch(url, { method, headers: { 'X-Request-Id': crypto.randomUUID() }, signal: AbortSignal.timeout(8000) });
    const text = await r.text();
    let j = null;
    try { j = JSON.parse(text); } catch (e) {}
    if (!r.ok || !j) throw new Error(`Ola ${path} ${r.status}`);
    return j;
  }

  const num = (v) => (v === undefined || v === null || v === '' ? NaN : Number(v));

  // Search results only inside the service area. Default: a box around Karnataka with a little margin
  // (so Hosur and other border towns still show). Change on Render with MAPS_BOUNDS=south,west,north,east
  // e.g. Bangalore only: MAPS_BOUNDS=12.7,77.3,13.3,77.9   Turn off: MAPS_BOUNDS=off
  function serviceBox() {
    const raw = String(process.env.MAPS_BOUNDS || '11.5,74.0,18.5,78.6').trim();
    if (raw.toLowerCase() === 'off') return null;
    const b = raw.split(',').map(Number);
    return b.length === 4 && b.every(Number.isFinite) ? { s: b[0], w: b[1], n: b[2], e: b[3] } : null;
  }
  const inBox = (la, ln, b) => !b || (la >= b.s && la <= b.n && ln >= b.w && ln <= b.e);
  const okLatLng = (la, ln) => Number.isFinite(la) && Number.isFinite(ln) && Math.abs(la) <= 90 && Math.abs(ln) <= 180;

  // Google-style encoded polyline -> [[lat, lng], ...]
  function decodePolyline(str) {
    const out = [];
    let i = 0, lat = 0, lng = 0;
    while (i < str.length) {
      for (const which of [0, 1]) {
        let shift = 0, result = 0, b;
        do { b = str.charCodeAt(i++) - 63; result |= (b & 0x1f) << shift; shift += 5; } while (b >= 0x20 && i < str.length);
        const d = result & 1 ? ~(result >> 1) : result >> 1;
        if (which === 0) lat += d; else lng += d;
      }
      out.push([lat / 1e5, lng / 1e5]);
    }
    return out;
  }

  async function gate(req, res, what, perMin) {
    if (!KEY()) { res.status(503).json({ error: 'Maps not configured' }); return false; }
    if (!(await loggedIn(req))) { res.status(401).json({ error: 'Please log in again' }); return false; }
    const who = String(req.headers.authorization || req.ip || '').slice(-24);
    if (limited(what + ':' + who, perMin, 60000) || limited(what + 'ip:' + (req.ip || ''), perMin * 3, 60000)) {
      res.status(429).json({ error: 'Too many requests, slow down' });
      return false;
    }
    return true;
  }

  // ------------------------------------------------------------------ search
  app.get('/maps/search', async (req, res) => {
    try {
      if (!(await gate(req, res, 'search', 60))) return;
      const q = String(req.query.q || '').trim().slice(0, 120);
      if (q.length < 2) return res.json({ ok: true, results: [] });
      const lat = num(req.query.lat), lng = num(req.query.lng);
      const near = okLatLng(lat, lng) ? `${lat.toFixed(3)},${lng.toFixed(3)}` : '';
      const ck = `s|${q.toLowerCase()}|${near}`;
      const hit = cached(ck);
      if (hit) return res.json(hit);
      const j = await ola('GET', '/places/v1/autocomplete', { input: q, location: near || undefined, radius: near ? 50000 : undefined });
      const results = (j.predictions || []).map((p) => {
        const loc = p.geometry && p.geometry.location;
        const sf = p.structured_formatting || {};
        if (!loc || !okLatLng(num(loc.lat), num(loc.lng))) return null;
        return {
          title: sf.main_text || String(p.description || '').split(',')[0],
          subtitle: sf.secondary_text ? `${sf.main_text || ''}, ${sf.secondary_text}`.replace(/^, /, '') : String(p.description || ''),
          lat: num(loc.lat),
          lng: num(loc.lng),
          place_id: p.place_id || null,
          distance_m: Number.isFinite(num(p.distance_meters)) ? num(p.distance_meters) : null,
        };
      }).filter(Boolean);
      // keep only places inside the service area (Ola's own order is kept: it already ranks by match and nearness)
      const box = serviceBox();
      const kept = results.filter((r) => inBox(r.lat, r.lng, box));
      results.length = 0;
      results.push(...kept.slice(0, 8));
      const out = { ok: true, source: 'ola', results };
      remember(ck, out);
      res.json(out);
    } catch (e) {
      console.log('maps/search failed:', e.message);
      res.status(502).json({ error: 'Search unavailable' });
    }
  });

  // ------------------------------------------------------------------ address of a point
  app.get('/maps/reverse', async (req, res) => {
    try {
      if (!(await gate(req, res, 'reverse', 30))) return;
      const lat = num(req.query.lat), lng = num(req.query.lng);
      if (!okLatLng(lat, lng)) return res.status(400).json({ error: 'lat and lng needed' });
      const ck = `r|${lat.toFixed(4)},${lng.toFixed(4)}`;
      const hit = cached(ck);
      if (hit) return res.json(hit);
      const j = await ola('GET', '/places/v1/reverse-geocode', { latlng: `${lat},${lng}` });
      const first = (j.results || [])[0];
      const full = first ? String(first.formatted_address || first.name || '') : '';
      const label = full ? full.split(',').map((s) => s.trim()).filter(Boolean).slice(0, 3).join(', ') : null;
      const out = { ok: true, source: 'ola', label, full: full || null };
      remember(ck, out);
      res.json(out);
    } catch (e) {
      console.log('maps/reverse failed:', e.message);
      res.status(502).json({ error: 'Address lookup unavailable' });
    }
  });

  // ------------------------------------------------------------------ road route
  // One function for the app's route AND the fare quote, so both use the same Ola route (and pay for it once).
  async function routeFor(pts) {
    const fmt = (p) => `${p[0].toFixed(6)},${p[1].toFixed(6)}`;
    const ck = 'd|' + pts.map((p) => `${p[0].toFixed(4)},${p[1].toFixed(4)}`).join('|');
    const hit = cached(ck);
    if (hit) return hit;
    const mid = pts.slice(1, -1);
    const j = await ola('POST', '/routing/v1/directions', {
      origin: fmt(pts[0]),
      destination: fmt(pts[pts.length - 1]),
      waypoints: mid.length ? mid.map(fmt).join('|') : undefined,
      alternatives: false,
      steps: false,
      overview: 'full',
      language: 'en',
    });
    const route = (j.routes || [])[0];
    if (!route) throw new Error('no route');
    const legs = route.legs || [];
    const meters = legs.reduce((s2, l) => s2 + (Number(l.distance) || 0), 0);
    const secs = legs.reduce((s2, l) => s2 + (Number(l.duration) || 0), 0);
    if (!(meters > 0)) throw new Error('route has no distance');
    const line = route.overview_polyline ? decodePolyline(String(route.overview_polyline)) : pts;
    const out = { ok: true, source: 'ola', km: Math.round(meters / 10) / 100, minutes: Math.max(1, Math.round(secs / 60)), points: line };
    remember(ck, out);
    return out;
  }

  // for pricing.js: the fare is worked out on this same route. Returns null when Ola cannot answer (pricing then uses its own backup).
  app.locals = app.locals || {};
  app.locals.olaRoute = async (a, b) => {
    try {
      if (!KEY()) return null;
      const pts = [[Number(a.lat), Number(a.lng)], [Number(b.lat), Number(b.lng)]];
      if (!pts.every((p) => okLatLng(p[0], p[1]))) return null;
      return await routeFor(pts);
    } catch (e) {
      console.log('maps olaRoute (fare) failed:', e.message);
      return null;
    }
  };

  app.get('/maps/route', async (req, res) => {
    try {
      if (!(await gate(req, res, 'route', 20))) return;
      const pts = String(req.query.points || '').split('|').map((s2) => s2.split(',').map(Number)).filter((p) => p.length === 2 && okLatLng(p[0], p[1]));
      if (pts.length < 2 || pts.length > 7) return res.status(400).json({ error: 'Give 2 to 7 points' });
      res.json(await routeFor(pts));
    } catch (e) {
      console.log('maps/route failed:', e.message);
      res.status(502).json({ error: 'Route unavailable' });
    }
  });

  console.log(`✅ maps.js mounted (Ola Maps ${KEY() ? 'key set' : 'KEY MISSING - apps will use OpenStreetMap'})`);
};
