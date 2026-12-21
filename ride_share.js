// ride_share.js - "Share my ride": a private live-tracking link that works in any phone browser (no app needed).
// Mounted from index.js: require('./ride_share')(app, { redis, rides, customerAcc });
const crypto = require('crypto');

const TTL_SECONDS = 8 * 3600;          // a link stops working 8 hours after it was made
const LIVE = ['ACCEPTED', 'ARRIVED', 'STARTED'];

const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow"><title>UrbanRide - live trip</title>
<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/leaflet@1.9.4/dist/leaflet.css">
<style>
*{box-sizing:border-box}body{margin:0;font-family:system-ui,Segoe UI,Roboto,sans-serif;background:#030712;color:#fff}
#top{padding:14px 16px}#who{font-size:18px;font-weight:700}#st{font-size:14px;margin-top:4px;color:#FFC629}
#map{height:55vh;background:#222}
#info{padding:14px 16px;font-size:14px;line-height:1.5;background:#fff;color:#111}
#info b{color:#030712}.row{margin:4px 0}.sos{margin-top:10px;font-size:12px;color:#555}
#end{display:none;padding:30px 16px;text-align:center;background:#fff;color:#111;font-size:18px}
a.call{display:inline-block;margin-top:8px;padding:10px 14px;border-radius:8px;background:#c62828;color:#fff;text-decoration:none;font-weight:700}
</style></head><body>
<div id="top"><div id="who">UrbanRide live trip</div><div id="st">Loading...</div></div>
<div id="map"></div>
<div id="info"><div class="row"><b>Driver:</b> <span id="dn">-</span></div><div class="row"><b>Vehicle:</b> <span id="vn">-</span></div>
<div class="row"><b>From:</b> <span id="fa">-</span></div><div class="row"><b>To:</b> <span id="ta">-</span></div>
<div class="row" id="seen"></div>
<div class="sos">If you are worried about this person, call the police on 112.<br><a class="call" href="tel:112">Call 112</a></div></div>
<div id="end">This trip has ended. Thank you for keeping watch.</div>
<script src="https://cdn.jsdelivr.net/npm/leaflet@1.9.4/dist/leaflet.js"></script>
<script>
var parts=location.pathname.split('/');var token=parts[parts.length-1]||parts[parts.length-2];
var map=L.map('map',{zoomControl:true}).setView([12.9716,77.5946],13);
L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png',{maxZoom:19,attribution:'OpenStreetMap'}).addTo(map);
var car=null,fromM=null,toM=null,fitted=false;
function t(id,v){document.getElementById(id).textContent=v||'-';}
var LBL={ACCEPTED:'Driver is on the way to pick up',ARRIVED:'Driver has reached the pickup point',STARTED:'Trip in progress'};
function tick(){
 fetch('/track/'+token+'/data',{cache:'no-store'}).then(function(r){return r.json();}).then(function(d){
  if(d.error){t('st',d.error);return;}
  if(d.ended){document.getElementById('end').style.display='block';document.getElementById('map').style.display='none';document.getElementById('info').style.display='none';t('st','Trip ended');return;}
  t('who',d.by==='driver'?('Driver '+(d.name||d.driver_name||'')+' is on a trip'):((d.name?d.name:'Your contact')+' is on an UrbanRide'));
  t('st',LBL[d.status]||d.status);t('dn',d.driver_name);t('vn',d.vehicle_number);t('fa',d.from_address);t('ta',d.to_address);
  if(d.from&&!fromM){fromM=L.marker([d.from.lat,d.from.lng]).addTo(map).bindPopup('Pickup');}
  if(d.to&&!toM){toM=L.marker([d.to.lat,d.to.lng]).addTo(map).bindPopup('Drop');}
  if(d.lat!=null&&d.lng!=null){
   var p=[d.lat,d.lng];
   if(!car){car=L.circleMarker(p,{radius:10,color:'#fff',weight:3,fillColor:'#1565c0',fillOpacity:1}).addTo(map);}else{car.setLatLng(p);}
   if(!fitted){map.setView(p,15);fitted=true;}else{map.panTo(p);}
   t('seen',d.seen_s!=null&&d.seen_s>90?'Last location update '+Math.round(d.seen_s/60)+' min ago':'');
  } else {t('seen','Waiting for the driver location...');}
 }).catch(function(){t('st','Reconnecting...');});
}
tick();setInterval(tick,5000);
</script></body></html>`;

module.exports = function mount(app, ctx) {
  const { redis, rides, customerAcc, jwt, JWT_SECRET } = ctx;
  // who is asking: a rider (their customer login) or the driver on that ride (driver login)
  const whoIs = async (req, ride) => {
    try { const c = await customerAcc.customerFromReq(req); if (c && ride.customer_id === c.customer_id) return 'customer'; } catch (e) {}
    try {
      if (jwt && JWT_SECRET) {
        const tok = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
        const pl = tok ? jwt.verify(tok, JWT_SECRET) : null;
        if (pl && pl.driver_id && ride.driver_id && String(pl.driver_id) === String(ride.driver_id)) return 'driver';
      }
    } catch (e) {}
    return null;
  };
  const hits = new Map();
  const tooMany = (ip) => {
    const now = Date.now();
    const l = (hits.get(ip) || []).filter((t) => now - t < 60000);
    l.push(now); hits.set(ip, l);
    if (hits.size > 5000) hits.clear();
    return l.length > 150;
  };
  const baseUrl = (req) => (process.env.PUBLIC_URL || ((req.headers['x-forwarded-proto'] || 'https') + '://' + req.headers.host)).replace(/\/+$/, '');

  // customer makes (or re-uses) a share link for their live ride
  app.post('/rides/:id/share', async (req, res) => {
    try {
      const ride = rides.get(req.params.id);
      const by = ride ? await whoIs(req, ride) : null;
      if (!by) return res.status(ride ? 404 : 404).json({ error: ride ? 'Ride not found' : 'Ride not found' });
      if (!LIVE.includes(String(ride.status || '').toUpperCase())) return res.status(409).json({ error: 'Sharing is available once a driver has accepted your ride' });
      const name = String((req.body && req.body.name) || '').replace(/[^\p{L}\p{N} .'-]/gu, '').trim().slice(0, 30);
      let token = await redis.get('shareride:' + ride.ride_id);
      if (!token) {
        token = crypto.randomBytes(12).toString('base64url');
        await redis.set('shareride:' + ride.ride_id, token, 'EX', TTL_SECONDS);
      }
      let keep = ''; try { const prev = await redis.get('sharelink:' + token); if (prev) keep = JSON.parse(prev).name || ''; } catch (e) {}
      await redis.set('sharelink:' + token, JSON.stringify({ ride_id: ride.ride_id, name: name || keep, by }), 'EX', TTL_SECONDS);
      res.json({ success: true, url: baseUrl(req) + '/track/' + token });
    } catch (e) {
      console.log('ride share error', e.message);
      res.status(500).json({ error: 'Could not make the share link. Try again.' });
    }
  });

  const headers = (res) => { res.set('Cache-Control', 'no-store'); res.set('X-Robots-Tag', 'noindex, nofollow'); res.set('Referrer-Policy', 'no-referrer'); };
  const okToken = (t) => /^[A-Za-z0-9_-]{10,40}$/.test(String(t || ''));

  app.get('/track/:token', (req, res) => { headers(res); res.type('html').send(PAGE); });

  app.get('/track/:token/data', async (req, res) => {
    headers(res);
    try {
      if (tooMany(req.ip || 'x')) return res.status(429).json({ error: 'Too many requests' });
      if (!okToken(req.params.token)) return res.status(404).json({ error: 'This link is not valid' });
      const raw = await redis.get('sharelink:' + req.params.token);
      if (!raw) return res.status(404).json({ error: 'This link has expired' });
      const link = JSON.parse(raw);
      const ride = rides.get(link.ride_id);
      if (!ride || !LIVE.includes(String(ride.status || '').toUpperCase())) return res.json({ ended: true });
      const d = (global.onlineDrivers || {})[ride.driver_id];
      const seen = d && d.last_seen ? Math.round((Date.now() - Number(d.last_seen)) / 1000) : null;
      const pt = (p) => (p && isFinite(Number(p.lat)) && isFinite(Number(p.lng)) ? { lat: Number(p.lat), lng: Number(p.lng) } : null);
      res.json({
        name: link.name || '',
        by: link.by || 'customer',
        status: String(ride.status).toUpperCase(),
        driver_name: ride.driver_name || '',
        vehicle_number: ride.vehicle_number || '',
        from: pt(ride.from), to: pt(ride.to),
        from_address: (ride.from && ride.from.address) || '', to_address: (ride.to && ride.to.address) || '',
        lat: d && seen != null && seen < 600 ? Number(d.lat) : null,
        lng: d && seen != null && seen < 600 ? Number(d.lng) : null,
        seen_s: seen,
      });
    } catch (e) {
      res.status(500).json({ error: 'Could not load the trip' });
    }
  });
};
