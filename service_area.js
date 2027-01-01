// service_area.js - the apps work only inside Karnataka. Anyone in India can install them; this decides where they can be used.
// Used by pricing.js (fare), rides_routes.js (booking, driver location) and GET /service-area/check (driver going online).
//
// Settings on Render (all optional):
//   SERVICE_AREA          karnataka (default) | off = no limit
//   SERVICE_DROP_OUTSIDE  not set = the drop must be in Karnataka too | TAXI = taxis may drop outside | ALL = everybody may
//   SERVICE_TEST_PHONES   phone numbers that work anywhere, separated by commas (your own, testers, Google's review login)
// A trip that is already running is never stopped.

const BORDER = require('./karnataka_border');

const MSG = {
  from: 'Sorry, we are available only in Karnataka for now. Your pickup is outside Karnataka.',
  to: 'Sorry, we are available only in Karnataka for now. Your drop is outside Karnataka.',
  stop: 'Sorry, we are available only in Karnataka for now. One of your stops is outside Karnataka.',
  driver: 'You are outside Karnataka. You can go online only inside Karnataka for now.'
};
const on = () => String(process.env.SERVICE_AREA || 'karnataka').trim().toLowerCase() !== 'off';
const last10 = (p) => String(p || '').replace(/\D/g, '').slice(-10);
const isTester = (phone) => {
  const p = last10(phone);
  return p.length === 10 && String(process.env.SERVICE_TEST_PHONES || '').split(/[,;\n]/).map(last10).includes(p);
};

// is the point inside one closed line? (flat list: lat,lng,lat,lng,...)
function inRing(la, ln, r) {
  let yes = false;
  for (let i = 0, j = r.length - 2; i < r.length; j = i, i += 2) {
    const y1 = r[i], x1 = r[i + 1], y2 = r[j], x2 = r[j + 1];
    if ((y1 > la) !== (y2 > la) && ln < ((x2 - x1) * (la - y1)) / (y2 - y1) + x1) yes = !yes;
  }
  return yes;
}
function inside(lat, lng) {
  if (!on()) return true;
  const la = Number(lat), ln = Number(lng);
  if (!Number.isFinite(la) || !Number.isFinite(ln)) return false;
  return BORDER.some((area) => inRing(la, ln, area[0]) && !area.slice(1).some((h) => inRing(la, ln, h)));
}
function dropAnywhere(vehicle) {
  const v = String(process.env.SERVICE_DROP_OUTSIDE || '').trim().toUpperCase();
  return v === 'ALL' || (v === 'TAXI' && !/AUTO/i.test(String(vehicle || '')));
}
// null = fine, otherwise the text to show the rider
function refuse({ from, to, stops, phone, vehicle }) {
  if (!on() || isTester(phone)) return null;
  if (!inside(from.lat, from.lng)) return MSG.from;
  if (dropAnywhere(vehicle)) return null;
  if (!inside(to.lat, to.lng)) return MSG.to;
  if ((stops || []).some((s) => !inside(s.lat, s.lng))) return MSG.stop;
  return null;
}

// driver side: needs the database to know the driver's phone (for the test numbers)
function forDrivers(supabase) {
  const phones = new Map(); // driver_id -> { phone, at }
  return async function driverOk(driverId, lat, lng) {
    if (inside(lat, lng)) return true;
    if (!String(process.env.SERVICE_TEST_PHONES || '').trim() || !supabase) return false;
    let hit = phones.get(driverId);
    if (!hit || Date.now() - hit.at > 10 * 60000) {
      try {
        const q = await supabase.from('drivers').select('phone').eq('driver_id', driverId).maybeSingle();
        if (q.error) return true; // if the check itself fails, do not throw drivers offline
        hit = { phone: q.data && q.data.phone, at: Date.now() };
        phones.set(driverId, hit);
      } catch (e) { return true; }
    }
    return isTester(hit.phone);
  };
}

function mount(app, { supabase, jwt, JWT_SECRET }) {
  const driverOk = forDrivers(supabase);
  app.get('/service-area/check', async (req, res) => {
    let d = null;
    try { d = jwt.verify(String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim(), JWT_SECRET); } catch (e) {}
    if (!d || !d.driver_id) return res.status(401).json({ error: 'Please log in again' });
    const lat = Number(req.query.lat), lng = Number(req.query.lng);
    if (!req.query.lat || !req.query.lng || !Number.isFinite(lat) || !Number.isFinite(lng)) return res.status(400).json({ error: 'Location needed' });
    const ok = await driverOk(String(d.driver_id), lat, lng);
    res.json({ ok, message: ok ? null : MSG.driver });
  });
  const n = String(process.env.SERVICE_TEST_PHONES || '').split(/[,;\n]/).map(last10).filter((p) => p.length === 10).length;
  console.log('✅ service area: ' + (on() ? 'Karnataka only' : 'no limit') + ', test phones: ' + n + ', drop outside: ' + (String(process.env.SERVICE_DROP_OUTSIDE || '').trim().toUpperCase() || 'no'));
}

module.exports = mount;
Object.assign(module.exports, { inside, refuse, forDrivers, MSG });
