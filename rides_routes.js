// rides_routes.js - the "marketplace" part of the server that connects riders and drivers:
//   drivers online list, driver location, ride request / accept / arrive / start / complete / cancel,
//   in-ride chat, ratings, and the live (socket.io) events both apps listen to.
//
// Restored from the V91 backup, with these changes:
//   * /rides/request needs a logged-in customer and takes the fare from the locked quote (pricing.js)
//   * the customer's secret trip PIN is never broadcast to other clients (the old code sent it to every driver)
//   * stale drivers (no location for 90 s) are no longer listed as online
//   * old unanswered requests expire instead of staying in drivers' lists forever
//
// Mounted from index.js:
//   require('./rides_routes')(app, { io, redis, rides, customerAcc, pricing, crypto, jwt, JWT_SECRET, authenticate, getRazorpay, supabase });

module.exports = function mountRides(app, ctx) {
  const { io, redis, rides, customerAcc, pricing, crypto, jwt, JWT_SECRET, authenticate, getRazorpay, supabase, papers } = ctx;

  const area = require('./service_area'); // Karnataka only
  const inServiceArea = area.forDrivers(supabase);

  const TENANT = 'TENANT_01';
  const RIDES_KEY = (t) => `tenant:${t || TENANT}:rides`;
  const VEHICLES = ['AUTO', 'TAXI', 'TAXI_10_15L', 'TAXI_ABOVE_15L'];
  const ACTIVE = ['REQUESTED', 'ACCEPTED', 'ARRIVED', 'STARTED'];
  const FRESH_MS = 90 * 1000; // a driver counts as online if heard from in the last 90 s
  const REQUEST_EXPIRY_MS = 3 * 60 * 1000; // unanswered requests are dropped after 3 min
  const MAX_PIN_TRIES = 5;

  global.onlineDrivers = global.onlineDrivers || {};

  // ---------------------------------------------------------------- helpers
  const last10 = (p) => String(p || '').replace(/\D/g, '').slice(-10);
  const num = (v) => (v === null || v === undefined || v === '' ? NaN : Number(v));
  const validLatLng = (la, ln) => Number.isFinite(la) && Number.isFinite(ln) && Math.abs(la) <= 90 && Math.abs(ln) <= 180 && !(la === 0 && ln === 0);

  // never include the secret trip PIN; has_pin tells the apps that one exists
  function publicRide(ride) {
    if (!ride) return ride;
    const { customer_pin, pin_attempts, ...pub } = ride;
    return { ...pub, has_pin: !!customer_pin };
  }

  async function saveRide(ride) {
    rides.set(ride.ride_id, ride);
    try {
      await redis.hset(RIDES_KEY(ride.tenant_id), ride.ride_id, JSON.stringify(ride));
    } catch (e) {
      console.log('ride save to redis failed:', e.message); // memory copy still works
    }
  }

  async function getRide(rideId) {
    let r = rides.get(rideId);
    if (r) return r;
    try {
      const data = await redis.hget(RIDES_KEY(TENANT), rideId);
      if (data) {
        const already = rides.get(rideId); // another request may have loaded it while we waited
        if (already) return already;
        r = JSON.parse(data);
        rides.set(rideId, r);
        return r;
      }
    } catch (e) {}
    return null;
  }

  // Every app polls /rides every few seconds. Reading ALL rides from Redis each time was the main bandwidth drain,
  // so Redis is read at most once every 5 minutes (and right after a restart); memory is always the newest copy.
  let ridesLoadedAt = 0;
  const RIDES_REFRESH_MS = 5 * 60 * 1000;
  async function allRides() {
    if (Date.now() - ridesLoadedAt > RIDES_REFRESH_MS) {
      ridesLoadedAt = Date.now();
      try {
        const all = await redis.hgetall(RIDES_KEY(TENANT));
        Object.values(all || {}).forEach((v) => {
          try {
            const r = JSON.parse(v);
            if (r && r.ride_id && !rides.has(r.ride_id)) rides.set(r.ride_id, r);
          } catch (e) {}
        });
      } catch (e) { ridesLoadedAt = 0; }
    }
    return Array.from(rides.values());
  }

  // a request nobody answered within 3 minutes is cancelled by the system
  const STUCK_RIDE_MS = 8 * 60 * 60 * 1000; // an accepted/started ride untouched for 8 hours is a leftover, not a real trip
  function expireIfStale(ride) {
    if (ride && ['ACCEPTED', 'ARRIVED', 'STARTED'].includes(ride.status)) {
      const last = Math.max(Date.parse(ride.created_at) || 0, Date.parse(ride.accepted_at) || 0, Date.parse(ride.arrived_at) || 0, Date.parse(ride.started_at) || 0);
      if (last && Date.now() - last > STUCK_RIDE_MS) {
        ride.status = 'CANCELLED';
        ride.cancelled_by = 'system';
        ride.cancel_reason = 'Expired - never completed';
        ride.cancelled_at = new Date().toISOString();
        saveRide(ride);
        return true;
      }
    }
    if (ride && ride.status === 'REQUESTED' && Date.now() - Date.parse(ride.created_at) > REQUEST_EXPIRY_MS) {
      ride.status = 'CANCELLED';
      ride.cancelled_by = 'system';
      ride.cancel_reason = 'No driver found';
      ride.cancelled_at = new Date().toISOString();
      saveRide(ride);
      return true;
    }
    return false;
  }

  // SOCKET_AUTH_ENFORCE=true on Render: ride events go only to the two people on the ride (their private room)
  // and, with the rider's phone number removed, to logged-in drivers (so they can see new requests and dismiss taken ones).
  // While it is not "true" everything is broadcast to everybody, exactly as before, so old app versions keep working.
  const SOCK_ENFORCE = () => String(process.env.SOCKET_AUTH_ENFORCE || '').toLowerCase() === 'true';
  function emitRide(event, ride, alsoRoom = true) {
    // new requests (and fare boosts on a still-open request) go only to drivers near the pickup
    if ((event === 'ride:request' || (event === 'ride:updated' && ride.status === 'REQUESTED' && !ride.driver_id)) && dispatchOn()) {
      emitToNearby(event, ride).catch((e) => { console.log('DISPATCH emit failed, sending to all:', e.message); emitRideAll(event, ride, alsoRoom); });
      return;
    }
    emitRideAll(event, ride, alsoRoom);
  }
  function emitRideAll(event, ride, alsoRoom = true) {
    const pub = publicRide(ride);
    if (!SOCK_ENFORCE()) {
      io.emit(event, pub);
      if (alsoRoom) io.to(`ride_${ride.ride_id}`).emit(event, pub);
      return;
    }
    const room = `ride_${ride.ride_id}`;
    io.to(room).emit(event, pub); // rider + assigned driver get the full ride
    const redacted = { ...pub, customer_phone: '', passenger_phone: '', passenger_name: null };
    const ids = io.sockets && io.sockets.adapter && io.sockets.adapter.rooms && io.sockets.adapter.rooms.get('drivers');
    if (ids) for (const id of ids) {
      const sk = io.sockets.sockets && io.sockets.sockets.get(id);
      if (sk && !(sk.rooms && sk.rooms.has(room))) sk.emit(event, redacted);
    }
  }

  // ---------------------------------------------------------------- chat
  const chat = new Map(); // rideId -> [messages]
  const dedup = new Map(); // hash -> time
  function addMsg(rideId, msg) {
    const list = chat.get(rideId) || [];
    list.push(msg);
    chat.set(rideId, list.slice(-50));
  }
  function isDuplicate(rideId, from, text) {
    const hash = `${rideId}::${from}::${text.toLowerCase().trim()}`;
    const now = Date.now();
    const last = dedup.get(hash);
    if (last && now - last < 3000) return true;
    dedup.set(hash, now);
    for (const [k, t] of dedup) if (now - t > 10000) dedup.delete(k);
    return false;
  }
  function makeMsg(rideId, data) {
    const text = String((data && data.text) || '').trim().slice(0, 500);
    if (!text) return null;
    return {
      ride_id: rideId,
      from: String((data && data.from) || 'driver').toLowerCase(),
      text,
      time: (data && data.time) || new Date().toISOString(),
      id: (data && data.id) || `MSG_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    };
  }
  function emitChat(rideId, msg) {
    const room = io.to(`ride_${rideId}`);
    room.emit('ride_message', msg);
    room.emit('ride:message', msg);
  }
  function handleSocketMessage(data) {
    try {
      const rideId = data && (data.ride_id || data.rideId);
      if (!rideId) return;
      const msg = makeMsg(rideId, data);
      if (!msg || isDuplicate(rideId, msg.from, msg.text)) return;
      addMsg(rideId, msg);
      emitChat(rideId, msg);
    } catch (e) {
      console.log('socket message error', e.message);
    }
  }

  // ---------------------------------------------------------------- driver location
  // Same switch you already use on Render: REQUIRE_VERIFIED_DRIVERS=true
  // Insurance / PUC / fitness: an expired paper stops new rides, but never cuts off a trip that is already running.
  function onTrip(driverId) {
    for (const r of rides.values()) if (r.driver_id === driverId && ['ACCEPTED', 'ARRIVED', 'STARTED'].includes(r.status)) return true;
    return false;
  }
  async function driverAllowed(driverId) {
    if (!(await driverVerified(driverId))) return false;
    if (!papers || onTrip(driverId)) return true;
    return (await papers.check(driverId)).ok;
  }
  const verifiedCache = new Map(); // driver_id -> { ok, at }
  async function driverVerified(driverId) {
    if (String(process.env.REQUIRE_VERIFIED_DRIVERS || '').toLowerCase() !== 'true' || !supabase) return true;
    const hit = verifiedCache.get(driverId);
    if (hit && Date.now() - hit.at < 60000) return hit.ok;
    try {
      const { data, error } = await supabase.from('drivers').select('status').eq('driver_id', driverId).maybeSingle();
      if (error) return true; // if the check itself fails, do not throw drivers offline
      const ok = !!data && String(data.status).toUpperCase() === 'VERIFIED';
      verifiedCache.set(driverId, { ok, at: Date.now() });
      return ok;
    } catch (e) {
      return true;
    }
  }

  const locWrittenAt = new Map();
  async function setDriverLocation(tenant, driver_id, lat, lng) {
    global.onlineDrivers[driver_id] = { driver_id, lat, lng, last_seen: Date.now(), online: true };
    // memory is updated on every ping; Redis only every 15 s per driver (it is just a restart backup)
    const nowMs = Date.now();
    if (nowMs - (locWrittenAt.get(driver_id) || 0) < 15000) return;
    locWrittenAt.set(driver_id, nowMs);
    try {
      await redis.hset(`driver:${driver_id}:location`, { lat, lng, updated_at: Date.now() });
      await redis.expire(`driver:${driver_id}:location`, 180);
      await redis.geoadd(`tenant:${tenant || TENANT}:drivers:geo`, lng, lat, driver_id);
    } catch (e) {
      console.log('location redis error', e.message); // in-memory list still works
    }
  }

  app.post('/driver/location', async (req, res) => {
    const b = req.body || {};
    const driver_id = String(b.driver_id || '').trim();
    const lat = num(b.lat);
    const lng = num(b.lng);
    if (!driver_id || !validLatLng(lat, lng)) return res.status(400).json({ error: 'Missing or invalid location' });
    { const a = await actorOf(req); if (!(a.role === 'admin' || (a.role === 'driver' && a.id === driver_id))) { console.log(`RIDE-AUTH ${ENFORCE() ? 'BLOCKED' : 'would block'} POST /driver/location role=${a.role || 'none'}`); if (ENFORCE()) return res.status(a.role ? 403 : 401).json({ error: 'Please log in again' }); } }
    if (!(await driverAllowed(driver_id))) return res.status(403).json({ error: 'Driver not verified, or a vehicle paper has expired' });
    if (!onTrip(driver_id) && !(await inServiceArea(driver_id, lat, lng))) return res.status(403).json({ error: area.MSG.driver, code: 'OUT_OF_AREA' });
    await setDriverLocation(TENANT, driver_id, lat, lng);
    res.json({ success: true });
  });

  let driversRedisAt = 0;
  app.get('/drivers', async (req, res) => {
    const now = Date.now();
    const out = new Map();
    for (const id of Object.keys(global.onlineDrivers)) {
      const d = global.onlineDrivers[id];
      if (!d) continue;
      if (now - Number(d.last_seen || 0) > FRESH_MS) {
        if (now - Number(d.last_seen || 0) > 10 * 60 * 1000) delete global.onlineDrivers[id]; // forget long-gone drivers
        continue;
      }
      out.set(id, { driver_id: id, lat: Number(d.lat), lng: Number(d.lng), last_seen: d.last_seen, online: true });
    }
    try {
      // after a server restart the memory list is empty, redis still has drivers heard from in the last 2 min
      // (only asked when memory has nobody online, and at most every 30 s)
      if (out.size > 0 || Date.now() - driversRedisAt < 30000) throw new Error('skip');
      driversRedisAt = Date.now();
      const keys = await redis.keys('driver:*:location');
      for (const key of keys) {
        const id = key.split(':')[1];
        if (out.has(id)) continue;
        const d = await redis.hgetall(key);
        const seen = Number(d && d.updated_at);
        if (d && d.lat && now - seen <= FRESH_MS) out.set(id, { driver_id: id, lat: Number(d.lat), lng: Number(d.lng), last_seen: seen, online: true });
      }
    } catch (e) {}
    const list = Array.from(out.values());
    for (const d of list) { try { d.vehicle = await driverClass(d.driver_id); } catch (e) { d.vehicle = null; } } // AUTO / TAXI / null (unknown)
    res.json(list);
  });

  // ---------------------------------------------------------------- sockets
  // Each app sends its login token when it connects (Authorization header or auth.token). Who it is gets decided here,
  // once, and every event below is checked against that. SOCKET_AUTH_ENFORCE=true turns refusing on; until then
  // the server only writes "SOCKET-AUTH would block ..." lines to the log and behaves as before.
  const userSockets = new Map(); // "driver:DRV_1" / "customer:CUS_1" -> Set of sockets
  const FINAL = new Set(['COMPLETED', 'CANCELLED', 'DECLINED', 'PAID']);
  function joinUserToRide(role, id, rideId) {
    const set = userSockets.get(`${role}:${id}`);
    if (set) set.forEach((sk) => { try { sk.join(`ride_${rideId}`); } catch (e) {} });
  }
  function sockLog(socket, what, extra) {
    const a = socket._actor || { role: null };
    console.log(`SOCKET-AUTH ${SOCK_ENFORCE() ? 'BLOCKED' : 'would block'} ${what} role=${a.role || 'none'}${a.id ? ' id=' + a.id : ''}${extra ? ' ' + extra : ''}`);
  }
  function isMember(actor, ride) {
    if (!actor || !ride) return false;
    if (actor.role === 'admin') return true;
    return (actor.role === 'driver' && ride.driver_id === actor.id) || (actor.role === 'customer' && ride.customer_id === actor.id);
  }
  io.use(async (socket, next) => {
    try {
      const h = socket.handshake || {};
      const tok = String((h.auth && h.auth.token) || (h.headers && h.headers.authorization) || (h.query && h.query.token) || '').replace(/^Bearer\s+/i, '').trim();
      socket._actor = await actorOf({ headers: { authorization: 'Bearer ' + tok } });
    } catch (e) { socket._actor = { role: null }; }
    if (!socket._actor.role) {
      sockLog(socket, 'connect');
      if (SOCK_ENFORCE()) return next(new Error('Please log in again'));
    }
    next();
  });

  io.on('connection', (socket) => {
    const actor = socket._actor || { role: null };
    if (actor.role === 'driver' || actor.role === 'customer') {
      const key = `${actor.role}:${actor.id}`;
      if (!userSockets.has(key)) userSockets.set(key, new Set());
      userSockets.get(key).add(socket);
      if (actor.role === 'driver') socket.join('drivers');
      socket.join('authed');
      // reconnecting in the middle of a ride: put the person straight back into the ride's room
      for (const r of rides.values()) {
        if (FINAL.has(r.status)) continue;
        if ((actor.role === 'driver' && r.driver_id === actor.id) || (actor.role === 'customer' && r.customer_id === actor.id)) socket.join(`ride_${r.ride_id}`);
      }
      socket.on('disconnect', () => { const set = userSockets.get(key); if (set) { set.delete(socket); if (!set.size) userSockets.delete(key); } });
    }

    socket.on('driver:location:update', async (data) => {
      try {
        const driver_id = String((data && data.driver_id) || '').trim();
        const lat = num(data && data.lat);
        const lng = num(data && data.lng);
        if (!driver_id || !validLatLng(lat, lng)) return;
        if (!(actor.role === 'driver' && actor.id === driver_id)) { sockLog(socket, 'driver:location:update', 'claimed=' + driver_id); if (SOCK_ENFORCE()) return; }
        if (!(await driverAllowed(driver_id))) return;
        if (!onTrip(driver_id) && !(await inServiceArea(driver_id, lat, lng))) return;
        await setDriverLocation((data && data.tenant_id) || TENANT, driver_id, lat, lng);
        if (SOCK_ENFORCE()) io.to('authed').emit('driver:location', { driver_id, lat, lng });
        else io.emit('driver:location', { driver_id, lat, lng });
      } catch (e) {
        console.log('socket location error', e.message);
      }
    });

    async function joinIfMember(rideId, what) {
      try {
        const r = typeof rideId === 'string' ? rideId : rideId && (rideId.ride_id || rideId.rideId);
        if (!r || typeof r !== 'string') return;
        const ride = rides.get(r) || (await getRide(r));
        if (!isMember(actor, ride)) { sockLog(socket, `${what} ${r}`, ride ? `ride_driver=${ride.driver_id || '-'} ride_customer=${ride.customer_id || '-'} status=${ride.status}` : 'ride=not-found'); if (SOCK_ENFORCE()) return; }
        socket.join(`ride_${r}`);
      } catch (e) {}
    }
    socket.on('join:ride', (rideId) => joinIfMember(rideId, 'join:ride'));
    socket.on('driver:join', (data) => joinIfMember(data && (data.ride_id || data.rideId), 'driver:join'));

    async function onMessage(data) {
      try {
        const rideId = data && (data.ride_id || data.rideId);
        if (!rideId) return;
        const ride = rides.get(rideId) || (await getRide(rideId));
        if (!isMember(actor, ride)) { sockLog(socket, `message ${rideId}`, ride ? `ride_driver=${ride.driver_id || '-'} ride_customer=${ride.customer_id || '-'}` : 'ride=not-found'); if (SOCK_ENFORCE()) return; }
        // when enforcing, who sent it comes from the login, not from what the app claims
        if (SOCK_ENFORCE() && (actor.role === 'driver' || actor.role === 'customer')) data = { ...data, from: actor.role };
        handleSocketMessage(data);
      } catch (e) { console.log('socket message error', e.message); }
    }
    socket.on('ride_message', onMessage);
    socket.on('ride:message', onMessage);
  });

  // ---------------------------------------------------------------- nearby dispatch
  // A new request goes only to ONLINE drivers whose last location is within DISPATCH_RADIUS_KM (default 3) of the pickup
  // and whose vehicle matches (Auto request -> Auto drivers, Taxi request -> Taxi drivers). If nobody has taken it after
  // DISPATCH_WIDEN_AFTER_S seconds (default 20) it widens to DISPATCH_WIDEN_KM (default 5). Distance is straight-line.
  // Set DISPATCH_RADIUS_KM=0 on Render to switch this off (everyone sees every request, as before).
  const envNum = (k, d) => { const v = process.env[k]; const n = v === undefined || v === '' ? NaN : Number(v); return Number.isFinite(n) ? n : d; };
  const dispatchOn = () => envNum('DISPATCH_RADIUS_KM', 3) > 0;
  const rad = (x) => (x * Math.PI) / 180;
  function distKm(a, b) {
    const dLat = rad(b.lat - a.lat), dLng = rad(b.lng - a.lng);
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
    return 6371 * 2 * Math.asin(Math.min(1, Math.sqrt(h)));
  }
  function radiusNowKm(ride) {
    const base = envNum('DISPATCH_RADIUS_KM', 3);
    const wide = Math.max(base, envNum('DISPATCH_WIDEN_KM', 5));
    const age = Date.now() - (Date.parse(ride.created_at) || Date.now());
    return age >= envNum('DISPATCH_WIDEN_AFTER_S', 20) * 1000 ? wide : base;
  }
  const rideClass = (ride) => (String(ride.vehicle_type || '').toUpperCase().includes('AUTO') ? 'AUTO' : 'TAXI');
  const driverClassCache = new Map(); // driver_id -> { cls, at }
  async function driverClass(id) {
    const hit = driverClassCache.get(id);
    if (hit && Date.now() - hit.at < 5 * 60 * 1000) return hit.cls;
    let cls = null; // unknown -> allowed (never hide rides because a lookup failed)
    try {
      if (supabase) {
        const { data } = await supabase.from('drivers').select('vehicle_type').eq('driver_id', id).maybeSingle();
        const v = String((data && data.vehicle_type) || '').toUpperCase();
        if (v.includes('AUTO')) cls = 'AUTO';
        else if (v.includes('TAXI') || v.includes('CAB') || v.includes('CAR')) cls = 'TAXI';
        driverClassCache.set(id, { cls, at: Date.now() });
      }
    } catch (e) {}
    return cls;
  }
  const freshDriver = (id) => { const d = global.onlineDrivers[id]; return d && Date.now() - Number(d.last_seen || 0) <= FRESH_MS ? d : null; };
  // can this driver see this open request right now?
  async function driverCanSee(driverId, ride) {
    if (!dispatchOn()) return true;
    const from = ride && ride.from;
    if (!from || !validLatLng(Number(from.lat), Number(from.lng))) return true; // no pickup point: do not hide it
    const d = freshDriver(driverId);
    if (!d) return false; // not online / no recent location
    const cls = await driverClass(driverId);
    if (cls && cls !== rideClass(ride)) return false;
    return distKm({ lat: Number(d.lat), lng: Number(d.lng) }, { lat: Number(from.lat), lng: Number(from.lng) }) <= radiusNowKm(ride);
  }
  const notified = new Map(); // ride_id -> Set of driver ids already sent the request
  async function emitToNearby(event, ride) {
    const pub = publicRide(ride);
    const first = !notified.has(ride.ride_id);
    if (event !== 'ride:request' || first) io.to(`ride_${ride.ride_id}`).emit(event, pub); // the rider (and assigned driver, if any); not again on the widening step
    const shown = SOCK_ENFORCE() ? { ...pub, customer_phone: '', passenger_phone: '', passenger_name: null } : pub;
    const seen = notified.get(ride.ride_id) || new Set();
    notified.set(ride.ride_id, seen);
    let sent = 0, online = 0;
    for (const [key, set] of userSockets) {
      if (!key.startsWith('driver:')) continue;
      const id = key.slice(7);
      if (freshDriver(id)) online++;
      if (event === 'ride:request' && seen.has(id)) continue; // already told (widening step)
      if (!(await driverCanSee(id, ride))) continue;
      seen.add(id);
      set.forEach((sk) => { try { sk.emit(event, shown); sent++; } catch (e) {} });
    }
    console.log(`DISPATCH ${ride.ride_id} ${event} radius=${radiusNowKm(ride)}km -> ${seen.size} driver(s) (${online} online)`);
    if (notified.size > 500) notified.delete(notified.keys().next().value);
    if (event === 'ride:request') {
      // nobody took it within the widen time: offer it to the wider ring
      const wideAfter = envNum('DISPATCH_WIDEN_AFTER_S', 20) * 1000;
      if (envNum('DISPATCH_WIDEN_KM', 5) > envNum('DISPATCH_RADIUS_KM', 3) && !ride._widenScheduled) {
        Object.defineProperty(ride, '_widenScheduled', { value: true, enumerable: false });
        setTimeout(async () => {
          try {
            const r = await getRide(ride.ride_id);
            if (r && r.status === 'REQUESTED' && !r.driver_id) await emitToNearby('ride:request', r);
          } catch (e) {}
        }, wideAfter + 400);
      }
    }
  }
  // at booking time: is anybody (of the right vehicle) online at all?
  async function anyDriverOnline(vehicle) {
    const cls = String(vehicle || '').toUpperCase().includes('AUTO') ? 'AUTO' : 'TAXI';
    for (const id of Object.keys(global.onlineDrivers)) {
      if (!freshDriver(id)) continue;
      const c = await driverClass(id);
      if (!c || c === cls) return true;
    }
    return false;
  }

  // ---------------------------------------------------------------- ride request
  const normPoint = (p) => {
    if (!p) return null;
    const lat = num(p.lat);
    const lng = num(p.lng);
    if (!validLatLng(lat, lng)) return null;
    return { lat, lng, address: p.address ? String(p.address).slice(0, 200) : undefined };
  };

  app.post('/rides/request', async (req, res) => {
    try {
      const cust = customerAcc && (await customerAcc.customerFromReq(req));
      if (!cust) return res.status(401).json({ error: 'Please log in again' });

      const b = req.body || {};
      const from = normPoint(b.from);
      const to = normPoint(b.to);
      if (!from || !to) return res.status(400).json({ error: 'Pickup and drop are required' });
      const vehicle = String(b.vehicle_type || 'TAXI').toUpperCase();
      if (!VEHICLES.includes(vehicle)) return res.status(400).json({ error: 'Unknown vehicle type' });
      const outside = area.refuse({ from, to, stops: Array.isArray(b.stops) ? b.stops.map(normPoint).filter(Boolean) : [], phone: cust.phone, vehicle });
      if (outside) return res.status(422).json({ error: outside, code: 'OUT_OF_AREA' });

      // nobody online at all for this vehicle: say so now instead of making the rider wait 3 minutes
      // (skipped for the first minute after a server restart, while drivers' locations are still coming back)
      if (dispatchOn() && String(process.env.DISPATCH_REJECT_WHEN_NONE || 'true').toLowerCase() !== 'false' && process.uptime() > 60 && !(await anyDriverOnline(vehicle))) {
        console.log(`DISPATCH no ${vehicle} driver online - request from ${cust.customer_id} refused`);
        return res.status(409).json({ error: 'No drivers are online right now. Please try again in a few minutes.' });
      }

      // double tap protection: same customer asked in the last 3 minutes and nobody has answered yet
      const mine = Array.from(rides.values()).find(
        (r) => r.customer_id === cust.customer_id && r.status === 'REQUESTED' && Date.now() - Date.parse(r.created_at) < REQUEST_EXPIRY_MS
      );
      if (mine) return res.json({ success: true, duplicate: true, ride: mine });

      // fare: the locked quote wins; otherwise fall back to what the app sent (older app / expired quote)
      let fare, breakdown, distance, fareSource;
      const quote = b.quote_id && pricing && pricing.takeQuote ? await pricing.takeQuote(redis, b.quote_id, cust.customer_id) : null;
      if (quote && quote.vehicle_type === vehicle) {
        fare = Number(quote.total);
        breakdown = quote.breakdown || null;
        distance = Number(quote.distance_km);
        fareSource = 'quote';
      } else {
        const cf = num(b.fare);
        const cd = num(b.distance_km);
        if (!(cf >= 20 && cf <= 5000) || !(cd > 0 && cd <= 150)) return res.status(400).json({ error: 'Please get fare quote first' });
        fare = Math.round(cf);
        breakdown = b.fare_breakdown || null;
        distance = cd;
        fareSource = 'client';
        console.log(`Fare for ${cust.customer_id} taken from the app (no valid quote): Rs ${fare}`);
      }

      let ride_id = `RIDE_${Date.now()}`;
      while (rides.has(ride_id)) ride_id += 'x';
      const other = b.booked_for_other === true;
      const stops = Array.isArray(b.stops) ? b.stops.map(normPoint).filter(Boolean).slice(0, 5) : [];
      const ride = {
        ride_id,
        tenant_id: TENANT,
        customer_id: cust.customer_id,
        customer_name: cust.name || null,
        customer_phone: cust.phone,
        customer_pin: String(crypto.randomInt(1000, 10000)),
        from,
        to,
        stops,
        stop_count: stops.length,
        distance_km: distance,
        eta_min: num(b.eta_min) || null,
        fare,
        fare_breakdown: breakdown,
        fare_source: fareSource,
        vehicle_type: vehicle,
        booked_for_other: other,
        passenger_name: other ? String(b.passenger_name || '').slice(0, 80) || null : null,
        passenger_phone: other ? String(b.passenger_phone || '').slice(0, 20) || cust.phone : cust.phone,
        status: 'REQUESTED',
        driver_id: null,
        created_at: new Date().toISOString(),
      };
      await saveRide(ride);
      console.log(`Ride ${ride_id} Rs ${fare} (${fareSource}) ${vehicle} for ${cust.customer_id}`);
      joinUserToRide('customer', cust.customer_id, ride_id);
      emitRide('ride:request', ride);
      res.json({ success: true, ride }); // the requesting customer gets the PIN, nobody else does
    } catch (e) {
      console.error('rides/request error', e);
      res.status(500).json({ error: 'Could not request the ride. Try again.' });
    }
  });

  // ---------------------------------------------------------------- ride lifecycle
  async function withRide(req, res) {
    const ride = await getRide(req.params.id);
    if (!ride) {
      res.status(404).json({ error: 'Ride not found' });
      return null;
    }
    expireIfStale(ride);
    return ride;
  }

  // ---------------------------------------------------------------- who is calling?
  // RIDES_AUTH_ENFORCE=true on Render turns the checks on. While it is not "true" the server only logs
  // "would block ..." lines, so old app versions keep working while you update the apps.
  const ENFORCE = () => String(process.env.RIDES_AUTH_ENFORCE || '').toLowerCase() === 'true';
  const isAdminReq = (req) => !!process.env.ADMIN_SECRET && String((req.headers && req.headers['x-admin-secret']) || '').trim() === process.env.ADMIN_SECRET;
  async function actorOf(req) {
    if (isAdminReq(req)) return { role: 'admin' };
    try {
      const tok = String((req.headers && req.headers.authorization) || '').replace(/^Bearer\s+/i, '').trim();
      if (tok) {
        const d = jwt.verify(tok, JWT_SECRET);
        if (d && d.driver_id) return { role: 'driver', id: String(d.driver_id) };
      }
    } catch (e) { /* not a driver token */ }
    try {
      const c = customerAcc && (await customerAcc.customerFromReq(req));
      if (c) return { role: 'customer', id: c.customer_id, phone: c.phone };
    } catch (e) {}
    return { role: null };
  }
  // mode: driver-any | driver-own | customer-own | party | view.  Returns the actor, or null when the request was refused.
  async function authz(req, res, ride, mode) {
    const a = await actorOf(req);
    const isDrv = a.role === 'driver', isCus = a.role === 'customer';
    const mineDrv = isDrv && ride && ride.driver_id === a.id;
    const mineCus = isCus && ride && ride.customer_id === a.id;
    let ok = a.role === 'admin';
    if (!ok) {
      if (mode === 'driver-any') ok = isDrv;
      else if (mode === 'driver-own') ok = mineDrv;
      else if (mode === 'customer-own') ok = mineCus;
      else if (mode === 'party') ok = mineDrv || mineCus;
      else if (mode === 'view') ok = mineDrv || mineCus || (isDrv && ride && ride.status === 'REQUESTED');
    }
    if (ok) return a;
    console.log(`RIDE-AUTH ${ENFORCE() ? 'BLOCKED' : 'would block'} ${req.method} ${req.originalUrl} role=${a.role || 'none'} mode=${mode}`);
    if (ENFORCE()) { res.status(a.role ? 403 : 401).json({ error: a.role ? 'Not allowed' : 'Please log in again' }); return null; }
    return a;
  }

  app.post('/rides/:id/accept', async (req, res) => {
    const ride = await withRide(req, res);
    if (!ride) return;
    const actor = await authz(req, res, ride, 'driver-any');
    if (!actor) return;
    let driver_id = String((req.body || {}).driver_id || '').trim();
    if (actor.role === 'driver' && ENFORCE()) driver_id = actor.id; // a driver can only accept as themselves
    if (!driver_id) return res.status(400).json({ error: 'driver_id required' });
    if (ride.status !== 'REQUESTED') return res.status(409).json({ error: 'Ride already taken or cancelled' });
    // no await between the check above and the change below, so two drivers cannot both win
    ride.status = 'ACCEPTED';
    ride.driver_id = driver_id;
    ride.accepted_at = new Date().toISOString();
    // give the rider the driver's number and name so the Call Driver button works for every driver
    try {
      if (supabase) {
        const { data: drv } = await supabase.from('drivers').select('phone,name,upi_id,vehicle_number').eq('driver_id', driver_id).maybeSingle();
        if (drv) { if (drv.vehicle_number) ride.vehicle_number = drv.vehicle_number; ride.driver_phone = drv.phone || ride.driver_phone; ride.driver_name = drv.name || ride.driver_name; if (drv.upi_id) ride.driver_upi = String(drv.upi_id).replace(/\s+/g, ''); }
      }
    } catch (e) { console.log('driver phone lookup failed:', e.message); }
    await saveRide(ride);
    joinUserToRide('driver', driver_id, ride.ride_id);
    emitRide('ride:accepted', ride);
    res.json({ success: true, ride: publicRide(ride) }); // everything the driver needs, except the rider's secret trip PIN
  });

  app.post('/rides/:id/decline', async (req, res) => {
    const ride = await withRide(req, res);
    if (!ride) return;
    if (!(await authz(req, res, ride, 'driver-any'))) return;
    // a driver saying no does not end the customer's request; only tell the customer if it was already assigned to this driver
    const driver_id = String((req.body || {}).driver_id || '');
    if (ride.status === 'ACCEPTED' && ride.driver_id === driver_id) {
      ride.status = 'DECLINED';
      await saveRide(ride);
      emitRide('ride:declined', ride);
    }
    res.json({ success: true });
  });

  // rider adds extra money to a ride nobody has taken yet (like Rapido's +10 / +20 ...)
  const BOOST_STEPS = [10, 20, 30, 40, 50, 60, 80, 100];
  const BOOST_MAX = 150;
  app.post('/rides/:id/boost', async (req, res) => {
    const ride = await withRide(req, res);
    if (!ride) return;
    if (!(await authz(req, res, ride, 'customer-own'))) return;
    if (ride.status !== 'REQUESTED') return res.status(409).json({ error: 'A driver has already taken this ride' });
    const extra = Number((req.body || {}).extra);
    if (!BOOST_STEPS.includes(extra)) return res.status(400).json({ error: 'Choose one of the amounts shown' });
    // the tapped amount REPLACES any earlier extra (tap 30 then 40 = Rs 40 extra, not 70)
    const already = Number(ride.extra_fare) || 0;
    if (extra > BOOST_MAX) return res.status(400).json({ error: `You can add at most Rs ${BOOST_MAX} extra` });
    ride.extra_fare = extra;
    ride.fare = (Number(ride.fare) || 0) - already + extra;
    ride.boosted_at = new Date().toISOString();
    await saveRide(ride);
    emitRide('ride:updated', ride);
    res.json({ success: true, ride: publicRide(ride) });
  });

  app.post('/rides/:id/cancel', async (req, res) => {
    const ride = await withRide(req, res);
    if (!ride) return;
    if (!(await authz(req, res, ride, 'party'))) return;
    if (ride.status === 'COMPLETED') return res.status(409).json({ error: 'Ride already completed' });
    if (ride.status !== 'CANCELLED') {
      const b = req.body || {};
      ride.status = 'CANCELLED';
      ride.cancelled_by = String(b.cancelled_by || 'unknown').slice(0, 20);
      ride.cancel_reason = String(b.reason || 'No reason').slice(0, 200);
      ride.cancelled_at = new Date().toISOString();
      await saveRide(ride);
      chat.delete(ride.ride_id);
      emitRide('ride:cancelled', ride);
    }
    res.json({ success: true, ride: publicRide(ride) });
  });

  // ---- admin clean-up (the /admin gate in index.js requires the admin secret) ----
  async function adminCancel(ride, reason) {
    ride.status = 'CANCELLED';
    ride.cancelled_by = 'admin';
    ride.cancel_reason = String(reason || 'Cancelled by admin').slice(0, 200);
    ride.cancelled_at = new Date().toISOString();
    await saveRide(ride);
    chat.delete(ride.ride_id);
    emitRide('ride:cancelled', ride);
  }
  app.post('/admin/v2/ride/:id/cancel', async (req, res) => {
    try {
      const id = String(req.params.id);
      const ride = rides.get(id) || (await allRides()).find((r) => r.ride_id === id);
      if (!ride) return res.status(404).json({ error: 'Ride not found' });
      if (ride.status === 'COMPLETED') return res.status(409).json({ error: 'Ride already completed' });
      if (ride.status !== 'CANCELLED') await adminCancel(ride, (req.body && req.body.reason) || 'Cancelled by admin');
      res.json({ ok: true, ride: publicRide(ride) });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });
  app.post('/admin/v2/rides/clear-stuck', async (req, res) => {
    try {
      const mins = Math.max(0, Number(req.body && req.body.older_than_minutes) || 120);
      const cutoff = Date.now() - mins * 60 * 1000;
      let n = 0;
      for (const r of await allRides()) {
        if (!['REQUESTED', 'ACCEPTED', 'ARRIVED', 'STARTED'].includes(r.status)) continue;
        if ((Date.parse(r.created_at) || 0) > cutoff) continue;
        await adminCancel(r, 'Cleared by admin (stuck ride)');
        n++;
      }
      res.json({ ok: true, cancelled: n });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  app.post('/rides/:id/arrived', async (req, res) => {
    const ride = await withRide(req, res);
    if (!ride) return;
    if (!(await authz(req, res, ride, 'driver-own'))) return;
    if (ride.status !== 'ACCEPTED' && ride.status !== 'ARRIVED') return res.status(409).json({ error: `Ride is ${ride.status}` });
    ride.status = 'ARRIVED';
    ride.arrived_at = ride.arrived_at || new Date().toISOString();
    await saveRide(ride);
    emitRide('ride:arrived', ride);
    res.json({ success: true, ride: publicRide(ride) });
  });

  app.post('/rides/:id/start', async (req, res) => {
    const ride = await withRide(req, res);
    if (!ride) return;
    if (!(await authz(req, res, ride, 'driver-own'))) return;
    if (ride.status === 'STARTED') return res.json({ success: true, ride: publicRide(ride) });
    if (ride.status !== 'ACCEPTED' && ride.status !== 'ARRIVED') return res.status(409).json({ error: `Ride is ${ride.status}` });
    const pin = String((req.body || {}).pin || '');
    if ((ride.pin_attempts || 0) >= MAX_PIN_TRIES) return res.status(429).json({ error: 'Too many wrong PINs. Ask the customer to cancel and book again.' });
    if (!pin || pin !== String(ride.customer_pin)) {
      ride.pin_attempts = (ride.pin_attempts || 0) + 1;
      await saveRide(ride);
      return res.status(400).json({ error: 'Wrong PIN. Ask the customer for their trip PIN.' });
    }
    ride.status = 'STARTED';
    ride.started_at = new Date().toISOString();
    await saveRide(ride);
    emitRide('ride:started', ride);
    res.json({ success: true, ride: publicRide(ride) });
  });

  app.post('/rides/:id/complete', async (req, res) => {
    const ride = await withRide(req, res);
    if (!ride) return;
    if (!(await authz(req, res, ride, 'driver-own'))) return;
    if (ride.status === 'CANCELLED') return res.status(409).json({ error: 'Ride was cancelled' });
    if (ride.status !== 'COMPLETED') {
      const b = req.body || {};
      ride.status = 'COMPLETED';
      ride.completed_at = new Date().toISOString();
      if (b.payment_status) ride.payment_status = String(b.payment_status).slice(0, 20);
      await saveRide(ride);
      chat.delete(ride.ride_id);
      emitRide('ride:completed', ride);
    }
    res.json({ success: true, ride: publicRide(ride) });
  });

  // ---------------------------------------------------------------- stop the trip early (customer asked / vehicle issue)
  const STOP_REASONS = { CUSTOMER_REQUEST: 'Customer asked to stop', VEHICLE_ISSUE: 'Vehicle issue' };
  const kmBetween = (a, b) => {
    const R = 6371, rad = (d) => (d * Math.PI) / 180;
    const dLa = rad(b.lat - a.lat), dLn = rad(b.lng - a.lng);
    const h = Math.sin(dLa / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLn / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(h));
  };
  // fare for the distance actually covered: share of the full distance, never below the base fare, never above the booked fare
  function partialFare(ride, lat, lng) {
    const full = Number(ride.fare) || 0;
    const dist = Number(ride.distance_km) || 0;
    const from = ride.from && { lat: Number(ride.from.lat), lng: Number(ride.from.lng) };
    if (!(full > 0) || !(dist > 0) || !from || !validLatLng(from.lat, from.lng) || !validLatLng(lat, lng)) return full;
    const covered = Math.min(dist, kmBetween(from, { lat, lng }) * 1.25); // road factor
    const base = Number(ride.fare_breakdown && ride.fare_breakdown.base_fare) || 0;
    return Math.round(Math.min(full, Math.max(full * (covered / dist), base)));
  }
  async function finishEarly(ride, reason, fare) {
    ride.original_fare = ride.fare;
    ride.fare = fare;
    ride.ended_early = true;
    ride.stop_reason = reason;
    ride.stop_request = null;
    ride.status = 'COMPLETED';
    ride.completed_at = new Date().toISOString();
    await saveRide(ride);
    chat.delete(ride.ride_id);
    emitRide('ride:completed', ride);
  }

  app.post('/rides/:id/stop-request', async (req, res) => {
    const ride = await withRide(req, res);
    if (!ride) return;
    if (!(await authz(req, res, ride, 'driver-own'))) return;
    const b = req.body || {};
    if (String(b.driver_id || '') !== String(ride.driver_id || '')) return res.status(403).json({ error: 'Not your ride' });
    if (ride.status === 'COMPLETED') return res.json({ success: true, done: true, ride: publicRide(ride) });
    if (ride.status !== 'STARTED') return res.status(409).json({ error: `Ride is ${ride.status}` });
    const reason = String(b.reason || '').toUpperCase();
    if (!STOP_REASONS[reason]) return res.status(400).json({ error: 'Unknown reason' });
    const fare = partialFare(ride, num(b.lat), num(b.lng));
    if (reason === 'VEHICLE_ISSUE') {
      await finishEarly(ride, reason, fare);
      return res.json({ success: true, done: true, fare, ride: publicRide(ride) });
    }
    ride.stop_request = { reason, label: STOP_REASONS[reason], fare, at: new Date().toISOString() };
    await saveRide(ride);
    emitRide('ride:stop_request', ride);
    res.json({ success: true, done: false, pending: true, fare, ride: publicRide(ride) });
  });

  app.post('/rides/:id/stop-confirm', async (req, res) => {
    const ride = await withRide(req, res);
    if (!ride) return;
    const cust = customerAcc && (await customerAcc.customerFromReq(req));
    if (!cust || cust.customer_id !== ride.customer_id) return res.status(401).json({ error: 'Please log in again' });
    if (ride.status === 'COMPLETED') return res.json({ success: true, done: true, ride: publicRide(ride) });
    if (ride.status !== 'STARTED' || !ride.stop_request) return res.status(409).json({ error: 'No stop request pending' });
    if ((req.body || {}).approve === true) {
      await finishEarly(ride, ride.stop_request.reason, ride.stop_request.fare);
    } else {
      ride.stop_request = null;
      await saveRide(ride);
      emitRide('ride:stop_declined', ride);
    }
    res.json({ success: true, ride: publicRide(ride) });
  });

  app.get('/rides/:id', async (req, res) => {
    const ride = await getRide(req.params.id);
    if (!ride) return res.status(404).json({ error: 'Not found' });
    expireIfStale(ride);
    const viewer = await authz(req, res, ride, 'view');
    if (!viewer) return;
    const out = publicRide(ride);
    if (viewer.role === 'driver' && ride.driver_id !== viewer.id) { out.customer_phone = ''; out.passenger_phone = ''; } // phone only after you accepted
    if (viewer.role === 'customer' && viewer.id && ride.customer_id === viewer.id && ['REQUESTED', 'ACCEPTED', 'ARRIVED'].includes(ride.status)) out.customer_pin = ride.customer_pin;
    // how long ago the driver last sent a location (null = unknown), so the rider's app can warn when the driver has gone quiet
    if (ride.driver_id && ['ACCEPTED', 'ARRIVED', 'STARTED'].includes(ride.status)) {
      const seen = global.onlineDrivers && global.onlineDrivers[ride.driver_id];
      out.driver_seen_s = seen && seen.last_seen ? Math.max(0, Math.round((Date.now() - Number(seen.last_seen)) / 1000)) : null;
    }
    res.json(out);
  });

  // list: the driver app polls this every 2 s without a token, so it stays open, but the trip PIN is never included
  app.get('/rides', async (req, res) => {
    try {
      const q = req.query || {};
      const who = await actorOf(req);
      if (!who.role) {
        console.log(`RIDE-AUTH ${ENFORCE() ? 'BLOCKED' : 'would block'} GET ${req.originalUrl} role=none mode=list`);
        if (ENFORCE()) return res.status(401).json({ error: 'Please log in again' });
      }
      let list = await allRides();
      list.forEach(expireIfStale);
      if (ENFORCE() && who.role === 'customer') { list = list.filter((r) => r.customer_id === who.id); delete q.customer_phone; } // a rider sees only their own rides
      if (ENFORCE() && who.role === 'driver') list = list.filter((r) => r.driver_id === who.id || r.status === 'REQUESTED'); // a driver sees own rides + open requests
      if (who.role === 'driver' && dispatchOn()) {
        // open requests only for drivers near the pickup (own rides always stay visible)
        const keep = await Promise.all(list.map(async (r) => (r.status !== 'REQUESTED' || r.driver_id === who.id || r.driver_id ? true : await driverCanSee(who.id, r))));
        list = list.filter((r, i) => keep[i]);
      }
      if (q.customer_phone) list = list.filter((r) => last10(r.customer_phone) === last10(q.customer_phone));
      if (q.driver_id) list = list.filter((r) => r.driver_id === String(q.driver_id));
      if (q.status) {
        const want = String(q.status).toUpperCase().split(',');
        list = list.filter((r) => want.includes(String(r.status).toUpperCase()));
      }
      list.sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
      const limit = Math.min(Math.max(parseInt(q.limit, 10) || 300, 1), 1000);
      const hideRiderPhone = ENFORCE() && who.role === 'driver';
      res.json(list.slice(0, limit).map((r) => {
        const o = publicRide(r);
        if (hideRiderPhone && r.driver_id !== who.id) { o.customer_phone = ''; o.passenger_phone = ''; }
        // the rider (and only that rider) gets their own trip PIN back, e.g. after switching apps
        if (who.role === 'customer' && who.id && r.customer_id === who.id && ['REQUESTED', 'ACCEPTED', 'ARRIVED'].includes(r.status)) o.customer_pin = r.customer_pin;
        return o;
      }));
    } catch (e) {
      res.status(500).json({ error: 'Could not load rides' }); // never fall back to dumping every ride
    }
  });

  // ---------------------------------------------------------------- chat over HTTP
  app.post('/rides/:id/message', authenticate, async (req, res) => {
    const rideId = req.params.id;
    if (!(await authz(req, res, await getRide(rideId), 'party'))) return;
    const msg = makeMsg(rideId, req.body);
    if (!msg) return res.status(400).json({ error: 'text required' });
    if (isDuplicate(rideId, msg.from, msg.text)) return res.json({ ok: true, delivered: true, duplicate: true, message: msg });
    addMsg(rideId, msg);
    emitChat(rideId, msg);
    res.json({ ok: true, delivered: true, message: msg });
  });
  app.get('/rides/:id/messages', authenticate, async (req, res) => {
    if (!(await authz(req, res, await getRide(req.params.id), 'view'))) return; // a driver may poll before their accept is saved; the chat is empty then
    res.json(chat.get(req.params.id) || []);
  });

  // ---------------------------------------------------------------- ratings
  app.post('/rides/:id/rating', async (req, res) => {
    const ride = await getRide(req.params.id);
    if (!ride) return res.status(404).json({ error: 'Ride not found' });
    const b = req.body || {};
    const rating = Math.round(num(b.rating));
    if (!(rating >= 1 && rating <= 5)) return res.status(400).json({ error: 'Rating must be 1 to 5' });
    if (ride.status !== 'COMPLETED') return res.status(409).json({ error: 'You can rate a ride after it is completed' });
    // the customer app sends no token for this call, so match the phone number on the ride
    if (last10(b.customer_phone) !== last10(ride.customer_phone)) return res.status(403).json({ error: 'Not your ride' });
    if (!ride.rating) {
      ride.rating = rating;
      ride.rated_at = new Date().toISOString();
      await saveRide(ride);
    }
    res.json({ success: true, rating: ride.rating });
  });

  app.get('/drivers/:id/ratings', async (req, res) => {
    try {
      const list = (await allRides()).filter((r) => r.driver_id === req.params.id && Number(r.rating) >= 1);
      const out = { driver_id: req.params.id, rating_count: list.length, rating_avg: 0, ratings: list.map((r) => ({ ride_id: r.ride_id, rating: r.rating, at: r.rated_at })) };
      [1, 2, 3, 4, 5].forEach((n) => (out[`rating_${n}_count`] = list.filter((r) => Number(r.rating) === n).length));
      if (list.length) out.rating_avg = Math.round((list.reduce((s, r) => s + Number(r.rating), 0) / list.length) * 100) / 100;
      res.json(out);
    } catch (e) {
      res.status(500).json({ error: e.message });
    }
  });

  // ---------------------------------------------------------------- only add these if another file has not already
  const has = (method, path) =>
    !!(app._router && app._router.stack.some((l) => l.route && l.route.path === path && l.route.methods && l.route.methods[method]));

  if (!has('get', '/driver/profile')) {
    app.get('/driver/profile', async (req, res) => {
      try {
        const token = (req.headers.authorization || '').replace('Bearer ', '').trim();
        let decoded;
        try { decoded = jwt.verify(token, JWT_SECRET); } catch (e) { return res.status(401).json({ error: 'Please log in again' }); }
        const { data, error } = await supabase.from('drivers').select('*').eq('driver_id', decoded.driver_id).maybeSingle();
        if (error) return res.status(500).json({ error: error.message });
        if (!data) return res.status(404).json({ error: 'Driver not found' });
        const { pin_hash, ...driver } = data; // never send the PIN hash to the phone
        res.json({ driver, upi_id: driver.upi_id || '' });
      } catch (e) {
        res.status(500).json({ error: e.message });
      }
    });
  }

  if (!has('post', '/rider/payment/order')) {
    app.post('/rider/payment/order', async (req, res) => {
      try {
        const { ride_id, amount } = req.body || {};
        const rupees = num(amount);
        if (!(rupees > 0)) return res.status(400).json({ error: 'amount required' });
        const rzp = getRazorpay();
        if (!rzp) return res.status(503).json({ error: 'Payments are not configured' });
        const receipt = `ride_${String(ride_id || '').substring(0, 20)}_${Date.now()}`.substring(0, 40);
        const order = await rzp.orders.create({ amount: Math.round(rupees * 100), currency: 'INR', receipt, notes: { ride_id: String(ride_id || '') } });
        res.json({ order_id: order.id, amount: order.amount, currency: order.currency, receipt: order.receipt, key_id: process.env.RAZORPAY_KEY_ID, ride_id });
      } catch (e) {
        res.status(500).json({ error: e.message });
      }
    });
  }

  if (!has('post', '/rider/payment/verify')) {
    app.post('/rider/payment/verify', async (req, res) => {
      try {
        const b = req.body || {};
        const secret = process.env.RAZORPAY_KEY_SECRET;
        if (!secret) return res.status(503).json({ success: false, error: 'Payments are not configured' });
        if (!b.razorpay_order_id || !b.razorpay_payment_id || !b.razorpay_signature) return res.status(400).json({ success: false, error: 'Missing payment details' });
        const expected = crypto.createHmac('sha256', secret).update(`${b.razorpay_order_id}|${b.razorpay_payment_id}`).digest('hex');
        const a = Buffer.from(expected);
        const c = Buffer.from(String(b.razorpay_signature));
        if (a.length !== c.length || !crypto.timingSafeEqual(a, c)) return res.status(400).json({ success: false, error: 'Payment could not be verified' });
        const ride = b.ride_id ? await getRide(String(b.ride_id)) : null;
        if (ride) {
          ride.payment_status = 'PAID';
          ride.payment_id = b.razorpay_payment_id;
          ride.paid_at = new Date().toISOString();
          await saveRide(ride);
        }
        res.json({ success: true });
      } catch (e) {
        res.status(500).json({ success: false, error: e.message });
      }
    });
  }

  // memory housekeeping: finished rides older than a day leave memory (they stay in redis)
  setInterval(() => {
    const cutoff = Date.now() - 24 * 3600 * 1000;
    for (const [id, r] of rides) if (!ACTIVE.includes(r.status) && Date.parse(r.created_at) < cutoff) rides.delete(id);
    for (const [id, d] of Object.entries(global.onlineDrivers)) if (Date.now() - Number(d.last_seen || 0) > 10 * 60 * 1000) delete global.onlineDrivers[id];
  }, 10 * 60 * 1000).unref();

  console.log('rides_routes mounted: drivers, location, rides, chat, ratings');
};
