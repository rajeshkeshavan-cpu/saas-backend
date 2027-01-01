// admin_docs.js - driver verification console (served at /admin-v95)
// Mounted from index.js:  require('./admin_docs')(app, { supabase })
// Needs the admin secret in the "x-admin-secret" header (same secret the old admin pages use).

module.exports = function mountAdminDocs(app, { supabase, getDriverIdFromToken, papers }) {
  const SECRETS = [process.env.ADMIN_SECRET].filter(Boolean); // no built-in default: if ADMIN_SECRET is unset, admin login is closed
  const BUCKET = process.env.DRIVER_DOCS_BUCKET || 'driver-docs';

  // Documents every driver must upload. Police verification and badge are for taxis only.
  const REQUIRED_COMMON = ['SELFIE', 'DL_FRONT', 'DL_BACK', 'RC_FRONT', 'RC_BACK', 'AADHAAR_FRONT', 'AADHAAR_BACK', 'PERMIT'];
  const REQUIRED_TAXI_EXTRA = ['POLICE_VERIFICATION', 'BADGE'];
  const LABELS = {
    SELFIE: 'Selfie (reference)', SELFIE_CHECK: 'Latest go-online selfie', DL_FRONT: 'Licence front', DL_BACK: 'Licence back', RC_FRONT: 'RC front', RC_BACK: 'RC back',
    AADHAAR_FRONT: 'Aadhaar front', AADHAAR_BACK: 'Aadhaar back', PERMIT: 'Permit',
    POLICE_VERIFICATION: 'Police verification', BADGE: 'Badge'
  };
  const isTaxi = (v) => /TAXI|CAB/i.test(String(v || ''));
  const requiredFor = (vehicleType) => REQUIRED_COMMON.concat(isTaxi(vehicleType) ? REQUIRED_TAXI_EXTRA : []);

  function guard(req, res, next) {
    if (!SECRETS.includes(String(req.headers['x-admin-secret'] || '').trim())) return res.status(401).json({ error: 'Wrong admin secret' });
    next();
  }

  // ------------------------------------------------------------------ data
  // Driver presses "Submit for verification" in the app
  app.post('/driver/docs/submit', async (req, res) => {
    try {
      if (!supabase) return res.status(500).json({ error: 'No database' });
      const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
      const id = getDriverIdFromToken ? getDriverIdFromToken(token) : null;
      if (!id) return res.status(401).json({ error: 'Please log in again' });
      const dr = await supabase.from('drivers').select('driver_id,vehicle_type,status').eq('driver_id', id).maybeSingle();
      if (dr.error || !dr.data) return res.status(404).json({ error: 'Driver not found' });
      const st = String(dr.data.status || 'DOCS_PENDING').toUpperCase();
      if (st === 'VERIFIED') return res.json({ ok: true, status: 'VERIFIED' });
      if (st === 'SUSPENDED') return res.status(403).json({ error: 'Account suspended. Contact support.' });
      const r = await supabase.from('driver_documents').select('doc_type,storage_path,file_path,file_url').eq('driver_id', id);
      const have = new Set((r.data || []).filter((d) => {
        const p = d.storage_path || d.file_path || d.file_url || '';
        return p && !String(p).startsWith('local://');
      }).map((d) => String(d.doc_type || '').toUpperCase()));
      const missing = requiredFor(dr.data.vehicle_type).filter((t) => !have.has(t)).map((t) => LABELS[t] || t).concat(papers ? await papers.missing(id, true) : []);
      if (missing.length) return res.status(409).json({ error: 'Still missing: ' + missing.join(', '), missing });
      const u = await supabase.from('drivers').update({ status: 'UNDER_REVIEW', rejection_reason: null }).eq('driver_id', id);
      if (u.error) return res.status(500).json({ error: u.error.message });
      res.json({ ok: true, status: 'UNDER_REVIEW' });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  app.get('/admin/v2/drivers', guard, async (req, res) => {
    try {
      if (!supabase) return res.status(500).json({ error: 'No database' });
      const { data: drivers, error } = await supabase
        .from('drivers')
        .select('driver_id,name,phone,vehicle_type,vehicle_number,upi_id,status,rejection_reason,created_at')
        .order('created_at', { ascending: false })
        .limit(300);
      if (error) return res.status(500).json({ error: error.message });
      const ids = (drivers || []).map((d) => d.driver_id);
      let docs = [];
      if (ids.length) {
        const r = await supabase.from('driver_documents').select('*').in('driver_id', ids).order('uploaded_at', { ascending: false });
        if (r.error) return res.status(500).json({ error: r.error.message });
        docs = r.data || [];
      }
      // one signed link per document that really has a file in storage
      const paths = [...new Set(docs.map((d) => d.storage_path || d.file_path).filter((p) => p && !String(p).startsWith('local://')))];
      const signed = {};
      if (paths.length) {
        const r = await supabase.storage.from(BUCKET).createSignedUrls(paths, 3600);
        (r.data || []).forEach((x) => { if (x && x.signedUrl && !x.error) signed[x.path] = x.signedUrl; });
      }
      const byDriver = {};
      for (const d of docs) {
        const type = String(d.doc_type || '').toUpperCase();
        const path = d.storage_path || d.file_path;
        const list = (byDriver[d.driver_id] = byDriver[d.driver_id] || {});
        if (list[type]) continue; // newest row wins (rows are sorted newest first)
        list[type] = { doc_type: type, status: String(d.status || 'UNDER_REVIEW').toUpperCase(), uploaded_at: d.uploaded_at, note: d.note || '', url: signed[path] || null, file_missing: !signed[path] };
      }
      let paperMap = {}, papersError = null;
      try { if (papers) paperMap = await papers.forAdmin(ids); } catch (e) { papersError = 'Vehicle papers could not be loaded. Run VEHICLE_PAPERS_SQL.txt in Supabase if you have not done it yet.'; }
      const out = (drivers || []).map((dr) => {
        const required = requiredFor(dr.vehicle_type);
        const have = byDriver[dr.driver_id] || {};
        return {
          ...dr,
          taxi: isTaxi(dr.vehicle_type),
          required: required.map((t) => ({ doc_type: t, label: LABELS[t], ...(have[t] || { status: 'MISSING', url: null }) })),
          papers: paperMap[dr.driver_id] || [],
          face_check: have.SELFIE_CHECK ? { label: LABELS.SELFIE_CHECK, ...have.SELFIE_CHECK } : null
        };
      });
      res.json({ drivers: out, papers_rule: papers ? papers.required() : null, papers_error: papersError });
    } catch (e) {
      res.status(500).json({ error: e.message });
    }
  });

  app.post('/admin/v2/driver/:id/doc', guard, async (req, res) => {
    try {
      const status = String((req.body || {}).status || '').toUpperCase();
      const doc_type = String((req.body || {}).doc_type || '').toUpperCase();
      if (!['APPROVED', 'REJECTED', 'UNDER_REVIEW'].includes(status) || !doc_type) return res.status(400).json({ error: 'doc_type and status needed' });
      const { error } = await supabase.from('driver_documents').update({ status, note: (req.body || {}).note || null }).eq('driver_id', req.params.id).eq('doc_type', doc_type);
      if (error) return res.status(500).json({ error: error.message });
      res.json({ ok: true });
    } catch (e) {
      res.status(500).json({ error: e.message });
    }
  });

  app.post('/admin/v2/driver/:id/approve', guard, async (req, res) => {
    try {
      const id = req.params.id;
      const { data: dr } = await supabase.from('drivers').select('vehicle_type').eq('driver_id', id).maybeSingle();
      if (!dr) return res.status(404).json({ error: 'Driver not found' });
      const required = requiredFor(dr.vehicle_type);
      const { data: docs } = await supabase.from('driver_documents').select('doc_type,storage_path,file_path').eq('driver_id', id);
      const have = new Set((docs || []).filter((d) => (d.storage_path || d.file_path) && !String(d.storage_path || d.file_path).startsWith('local://')).map((d) => String(d.doc_type).toUpperCase()));
      const missing = required.filter((t) => !have.has(t)).map((t) => LABELS[t]);
      if (missing.length) return res.status(409).json({ error: 'Still missing: ' + missing.join(', ') });
      const badPapers = papers ? await papers.missing(id, false) : [];
      if (badPapers.length) return res.status(409).json({ error: 'Check and approve these first: ' + badPapers.join(', ') });
      await supabase.from('driver_documents').update({ status: 'APPROVED' }).eq('driver_id', id).in('doc_type', required);
      const { error } = await supabase.from('drivers').update({ status: 'VERIFIED', verified_at: new Date().toISOString(), rejection_reason: null, updated_at: new Date().toISOString() }).eq('driver_id', id);
      if (error) return res.status(500).json({ error: error.message });
      res.json({ ok: true });
    } catch (e) {
      res.status(500).json({ error: e.message });
    }
  });

  app.post('/admin/v2/driver/:id/reject', guard, async (req, res) => {
    try {
      const reason = String((req.body || {}).reason || '').trim() || 'Documents not accepted';
      const { error } = await supabase.from('drivers').update({ status: 'REJECTED', rejection_reason: reason, updated_at: new Date().toISOString() }).eq('driver_id', req.params.id);
      if (error) return res.status(500).json({ error: error.message });
      res.json({ ok: true });
    } catch (e) {
      res.status(500).json({ error: e.message });
    }
  });

  app.post('/admin/v2/driver/:id/suspend', guard, async (req, res) => {
    try {
      const { error } = await supabase.from('drivers').update({ status: 'SUSPENDED', updated_at: new Date().toISOString() }).eq('driver_id', req.params.id);
      if (error) return res.status(500).json({ error: error.message });
      res.json({ ok: true });
    } catch (e) {
      res.status(500).json({ error: e.message });
    }
  });

  // ------------------------------------------------------------------ page
  app.get('/admin-v95', (req, res) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.send(PAGE);
  });
};

const PAGE = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>BanniRide Driver Verification</title>
<style>
  :root { --bg:#f4f6fa; --card:#fff; --ink:#14213d; --mute:#6b7690; --line:#e3e8f1; --brand:#0f2340; --yellow:#ffc629;
          --ok:#1b8a3b; --okbg:#e6f6ea; --warn:#a86a00; --warnbg:#fff3d6; --bad:#c62828; --badbg:#fdeaea; --miss:#8a93a6; --missbg:#eef1f6; }
  * { box-sizing:border-box; }
  body { margin:0; font-family: system-ui,-apple-system,Segoe UI,Roboto,sans-serif; background:var(--bg); color:var(--ink); }
  header { background:var(--brand); color:#fff; padding:14px 20px; display:flex; flex-wrap:wrap; gap:12px; align-items:center; }
  header h1 { font-size:18px; margin:0; flex:1 1 220px; }
  header h1 span { color:var(--yellow); }
  .secret { display:flex; gap:8px; align-items:center; }
  .secret input { padding:8px 10px; border-radius:8px; border:0; width:190px; }
  button { font:inherit; cursor:pointer; border:0; border-radius:8px; padding:8px 14px; font-weight:600; }
  .btn-y { background:var(--yellow); color:#000; }
  .btn-ok { background:var(--ok); color:#fff; }
  .btn-bad { background:var(--badbg); color:var(--bad); }
  .btn-ghost { background:#fff; color:var(--ink); border:1px solid var(--line); }
  button:disabled { opacity:.45; cursor:not-allowed; }
  main { max-width:1100px; margin:0 auto; padding:18px 16px 60px; }
  .bar { display:flex; flex-wrap:wrap; gap:8px; align-items:center; margin-bottom:14px; }
  .tab { background:#fff; border:1px solid var(--line); color:var(--ink); }
  .tab.on { background:var(--brand); color:#fff; border-color:var(--brand); }
  .bar input[type=search] { flex:1 1 200px; padding:9px 12px; border-radius:8px; border:1px solid var(--line); font:inherit; }
  .msg { padding:12px 14px; border-radius:10px; background:var(--warnbg); color:var(--warn); margin-bottom:14px; }
  .driver { background:var(--card); border:1px solid var(--line); border-radius:14px; margin-bottom:14px; overflow:hidden; }
  .dh { display:flex; flex-wrap:wrap; gap:10px 16px; align-items:center; padding:14px 16px; border-bottom:1px solid var(--line); }
  .who { flex:1 1 240px; }
  .who b { font-size:16px; }
  .who div { color:var(--mute); font-size:13px; margin-top:2px; }
  .pill { display:inline-block; padding:3px 10px; border-radius:999px; font-size:12px; font-weight:700; }
  .VERIFIED,.APPROVED { background:var(--okbg); color:var(--ok); }
  .UNDER_REVIEW,.DOCS_PENDING { background:var(--warnbg); color:var(--warn); }
  .REJECTED,.SUSPENDED { background:var(--badbg); color:var(--bad); }
  .MISSING { background:var(--missbg); color:var(--miss); }
  .prog { font-size:13px; color:var(--mute); }
  .acts { display:flex; gap:8px; flex-wrap:wrap; }
  .docs { display:grid; grid-template-columns:repeat(auto-fill,minmax(170px,1fr)); gap:12px; padding:14px 16px; }
  .doc { border:1px solid var(--line); border-radius:12px; padding:10px; display:flex; flex-direction:column; gap:8px; }
  .doc .t { font-size:13px; font-weight:700; display:flex; justify-content:space-between; gap:6px; align-items:center; }
  .thumb { height:110px; border-radius:8px; background:var(--missbg); display:flex; align-items:center; justify-content:center; color:var(--miss); font-size:12px; text-align:center; overflow:hidden; cursor:pointer; }
  .thumb img { width:100%; height:100%; object-fit:cover; }
  .doc input[type=date] { width:100%; padding:6px 8px; border-radius:8px; border:1px solid var(--line); font:inherit; font-size:13px; }
  .doc small { color:var(--mute); }
  .mini { display:flex; gap:6px; }
  .mini button { flex:1; padding:6px 0; font-size:12px; }
  #lb { position:fixed; inset:0; background:rgba(0,0,0,.85); display:none; align-items:center; justify-content:center; z-index:9; padding:16px; }
  #lb img { max-width:100%; max-height:100%; border-radius:8px; background:#fff; }
  .empty { text-align:center; color:var(--mute); padding:40px 0; }
  .toast { position:fixed; bottom:20px; left:50%; transform:translateX(-50%); background:#14213d; color:#fff; padding:10px 18px; border-radius:10px; display:none; z-index:10; }
  .vb { background:transparent; color:#fff; border:1px solid rgba(255,255,255,.45); border-radius:10px; padding:8px 14px; font-weight:700; cursor:pointer; }
  .vb.on { background:var(--yellow); color:#111; border-color:var(--yellow); }
  #mapView { max-width:1400px; margin:0 auto; padding:14px 16px 40px; display:none; }
  .mapwrap { display:grid; grid-template-columns:minmax(0,2fr) minmax(280px,1fr); gap:14px; }
  @media (max-width:820px) { .mapwrap { grid-template-columns:1fr; } }
  #map { height:72vh; min-height:360px; border-radius:14px; border:1px solid var(--line); }
  .side { background:var(--card); border:1px solid var(--line); border-radius:14px; padding:12px 14px; max-height:72vh; overflow:auto; }
  .side h3 { margin:6px 0 8px; font-size:14px; }
  .row { padding:8px 0; border-top:1px solid var(--line); font-size:13px; }
  .row:first-of-type { border-top:0; }
  .row small { color:var(--mute); display:block; }
  .taxi { font-size:22px; line-height:1; filter:drop-shadow(0 1px 2px rgba(0,0,0,.5)); }
  #supView { max-width:1200px; margin:0 auto; padding:14px 16px 40px; display:none; }
  .supwrap { display:grid; grid-template-columns:minmax(260px,1fr) minmax(0,2fr); gap:14px; }
  @media (max-width:820px) { .supwrap { grid-template-columns:1fr; } }
  .sl { background:var(--card); border:1px solid var(--line); border-radius:14px; max-height:76vh; overflow:auto; }
  .si { padding:11px 14px; border-bottom:1px solid var(--line); cursor:pointer; }
  .si:hover { background:#f7f9fc; } .si.sel { background:#e8eef9; }
  .si b { font-size:14px; } .si small { display:block; color:var(--mute); margin-top:2px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
  .si .dot { display:inline-block; min-width:18px; padding:1px 6px; border-radius:999px; background:var(--bad); color:#fff; font-size:11px; font-weight:700; text-align:center; margin-left:6px; }
  .rl { font-size:11px; font-weight:700; padding:2px 7px; border-radius:6px; margin-left:6px; }
  .rl.customer { background:#e3f0ff; color:#0b57b0; } .rl.driver { background:#e6f6ea; color:#1b8a3b; }
  .chatbox { background:var(--card); border:1px solid var(--line); border-radius:14px; display:flex; flex-direction:column; height:76vh; }
  .ch { padding:12px 16px; border-bottom:1px solid var(--line); display:flex; gap:10px; align-items:center; flex-wrap:wrap; }
  .ch .who { flex:1 1 200px; }
  .cm { flex:1; overflow:auto; padding:14px 16px; background:#f7f9fc; }
  .b { max-width:78%; margin:6px 0; padding:8px 12px; border-radius:14px; font-size:14px; white-space:pre-wrap; word-break:break-word; }
  .b.user { background:#fff; border:1px solid var(--line); margin-right:auto; border-bottom-left-radius:4px; }
  .b.admin { background:var(--brand); color:#fff; margin-left:auto; border-bottom-right-radius:4px; }
  .b small { display:block; opacity:.65; font-size:10px; margin-top:3px; }
  .b .tp { display:inline-block; font-size:10px; font-weight:700; background:#fff3d6; color:#a86a00; border-radius:6px; padding:1px 6px; margin-bottom:3px; }
  .cr { display:flex; gap:8px; padding:10px 12px; border-top:1px solid var(--line); }
  .cr textarea { flex:1; resize:none; height:46px; padding:9px 12px; border-radius:10px; border:1px solid var(--line); font:inherit; }
  .qrp { display:flex; gap:6px; flex-wrap:wrap; padding:8px 12px 0; }
  .qrp button { font-size:12px; padding:5px 10px; background:#eef1f6; color:var(--ink); font-weight:500; }
  #grvView { max-width:1200px; margin:0 auto; padding:18px 16px 60px; display:none; }
  .OPEN { background:var(--warnbg); color:var(--warn); } .IN_PROGRESS { background:#e3f0ff; color:#0b57b0; } .RESOLVED { background:var(--okbg); color:var(--ok); }
  .gc { background:var(--card); border:1px solid var(--line); border-radius:14px; padding:14px 16px; margin-bottom:12px; }
  .gh { display:flex; flex-wrap:wrap; gap:8px 12px; align-items:center; }
  .gh .rl { margin:0; }
  .gm { color:var(--mute); font-size:13px; margin:4px 0 8px; }
  .gt { white-space:pre-wrap; word-break:break-word; margin:8px 0; }
  .gc textarea { width:100%; min-height:64px; padding:9px 12px; border-radius:10px; border:1px solid var(--line); font:inherit; margin:8px 0; }
  .ghist { font-size:13px; color:var(--mute); border-top:1px solid var(--line); margin-top:10px; padding-top:8px; white-space:pre-wrap; }
  #pinView { max-width:1100px; margin:0 auto; padding:18px 16px 60px; display:none; }
  .pcard { background:var(--card); border:1px solid var(--line); border-radius:14px; padding:16px; margin-bottom:14px; }
  .pcard h3 { margin:0 0 12px; font-size:16px; }
  .pcard input, .pcard select { padding:9px 12px; border-radius:8px; border:1px solid var(--line); font:inherit; }
  .ptable { width:100%; border-collapse:collapse; }
  .ptable td, .ptable th { padding:10px 8px; border-bottom:1px solid var(--line); text-align:left; font-size:14px; vertical-align:middle; }
  .ptable th { color:var(--mute); font-size:12px; font-weight:700; }
  .REQUESTED { background:var(--warnbg); color:var(--warn); } .ISSUED { background:#e3f0ff; color:#0b57b0; } .USED { background:var(--okbg); color:var(--ok); }
  .LOCKED,.EXPIRED,.REPLACED { background:var(--badbg); color:var(--bad); }
  #pinBig { display:none; background:#fff8e1; border:2px solid var(--yellow); border-radius:14px; padding:18px; margin-bottom:14px; }
  #pinBig .pp { font-size:46px; font-weight:800; letter-spacing:12px; margin:6px 0; }
</style>
<link rel="stylesheet" href="https://unpkg.com/leaflet@1.9.4/dist/leaflet.css">
</head>
<body>
<header>
  <h1>🚖 Banni<span>Ride</span> · <b id="h1t" style="font-weight:inherit">Driver verification</b></h1>
  <div class="secret">
    <button class="vb on" id="vbtnV" onclick="view('v')">Verification</button>
    <button class="vb" id="vbtnM" onclick="view('m')">🗺 Live map</button>
    <button class="vb" id="vbtnS" onclick="view('s')">💬 Support <span id="supBadge" style="display:none;background:#c62828;color:#fff;border-radius:999px;padding:0 7px;font-size:12px;margin-left:4px"></span></button>
    <button class="vb" id="vbtnP" onclick="view('p')">🔑 PIN reset <span id="pinBadge" style="display:none;background:#c62828;color:#fff;border-radius:999px;padding:0 7px;font-size:12px;margin-left:4px"></span></button>
    <button class="vb" id="vbtnG" onclick="view('g')">📋 Grievances <span id="grvBadge" style="display:none;background:#c62828;color:#fff;border-radius:999px;padding:0 7px;font-size:12px;margin-left:4px"></span></button>
    <input id="secret" type="password" placeholder="Admin secret">
    <button class="btn-y" onclick="saveSecret()">Load</button>
  </div>
</header>
<main id="mainV">
  <div class="bar">
    <button class="tab on" data-f="review" onclick="setF('review')">Needs review</button>
    <button class="tab" data-f="verified" onclick="setF('verified')">Approved</button>
    <button class="tab" data-f="papers" onclick="setF('papers')">Vehicle papers <span id="papBadge" style="display:none;background:#c62828;color:#fff;border-radius:999px;padding:0 7px;font-size:12px;margin-left:4px"></span></button>
    <button class="tab" data-f="all" onclick="setF('all')">All drivers</button>
    <input id="q" type="search" placeholder="Search name, phone, driver id or vehicle" oninput="render()">
    <button class="btn-ghost" onclick="load()">Refresh</button>
  </div>
  <div id="note"></div>
  <div id="list"></div>
</main>
<section id="mapView">
  <div class="mapwrap">
    <div id="map"></div>
    <div class="side"><div id="liveNote" style="color:var(--mute);font-size:13px">Loading…</div><div id="liveSide"></div></div>
  </div>
</section>
<section id="supView">
  <div class="supwrap">
    <div class="sl" id="supList"><div class="empty">Loading...</div></div>
    <div class="chatbox" id="supChat"><div class="empty" style="margin:auto">Pick a conversation on the left.</div></div>
  </div>
</section>
<section id="pinView">
  <div id="pinBig"><div id="pinBigTxt"></div><div class="pp" id="pinBigPin"></div>
    <p><a id="pinWa" target="_blank" rel="noopener" style="display:inline-block;padding:10px 18px;background:#25d366;color:#fff;border-radius:8px;text-decoration:none;font-weight:700">Send on WhatsApp</a>
       <button class="btn-ghost" style="margin-left:8px" onclick="$('pinBig').style.display='none'">Hide</button></p>
    <div style="color:var(--mute);font-size:13px">Tell this PIN only to the person, after you have checked it is really them. It works once, for 24 hours. They enter it in the app under Forgot PIN, then choose a new PIN.</div>
  </div>
  <div class="pcard">
    <h3>Issue a temporary PIN for a phone number</h3>
    <div class="bar" style="margin:0">
      <select id="pinRole"><option value="customer">Customer</option><option value="driver">Driver</option></select>
      <input id="pinPhone" placeholder="Phone number" maxlength="13" inputmode="numeric">
      <button class="btn-y" onclick="pinIssuePhone()">Issue temporary PIN</button>
    </div>
  </div>
  <div class="pcard">
    <div class="bar"><h3 style="margin:0;flex:1">Forgot-PIN requests</h3><button class="btn-ghost" onclick="pinLoad()">Refresh</button></div>
    <div id="pinNote"></div>
    <table class="ptable"><thead><tr><th>When</th><th>Who</th><th>Phone</th><th>Status</th><th></th></tr></thead><tbody id="pinRows"></tbody></table>
    <div class="empty" id="pinEmpty" style="display:none">No requests yet.</div>
  </div>
</section>
<section id="grvView">
  <div class="bar">
    <select id="grvF" onchange="grvRender()" style="padding:9px 12px;border-radius:8px;border:1px solid var(--line);font:inherit"><option value="ACTIVE">Open and in progress</option><option value="RESOLVED">Resolved</option><option value="ALL">All</option></select>
    <input id="grvQ" type="search" placeholder="Search number, name, phone or text" oninput="grvRender()">
    <button class="btn-ghost" onclick="grvLoad(true)">Refresh</button>
    <button class="btn-ghost" onclick="grvCsv()">Download CSV</button>
  </div>
  <div id="grvNote"></div>
  <div id="grvList"></div>
</section>
<div id="lb" onclick="this.style.display='none'"><img id="lbimg" alt=""></div>
<div class="toast" id="toast"></div>
<script src="https://unpkg.com/leaflet@1.9.4/dist/leaflet.js"></script>
<script>
var DRIVERS = [], FILTER = 'review';
var $ = function (id) { return document.getElementById(id); };
function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) { return ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'})[c]; }); }
function secret() { try { return localStorage.getItem('adm') || ''; } catch (e) { return ''; } }
function saveSecret() { try { localStorage.setItem('adm', $('secret').value.trim()); } catch (e) {} load(); pinLoad(); grvLoad(true); }
function toast(t) { var el = $('toast'); el.textContent = t; el.style.display = 'block'; setTimeout(function () { el.style.display = 'none'; }, 2600); }
function setF(f) {
  FILTER = f;
  document.querySelectorAll('.tab').forEach(function (b) { b.classList.toggle('on', b.dataset.f === f); });
  render();
}
async function api(path, body) {
  var opt = { headers: { 'x-admin-secret': secret(), 'Content-Type': 'application/json' } };
  if (body) { opt.method = 'POST'; opt.body = JSON.stringify(body); }
  var r = await fetch(path, opt);
  var j = {};
  try { j = await r.json(); } catch (e) {}
  if (!r.ok) throw new Error(j.error || ('Error ' + r.status));
  return j;
}
async function load() {
  if (!secret()) { $('note').innerHTML = '<div class="msg">Type the admin secret above and press Load.</div>'; return; }
  $('note').innerHTML = '';
  $('list').innerHTML = '<div class="empty">Loading…</div>';
  try {
    var r = await api('/admin/v2/drivers'); DRIVERS = r.drivers || [];
    if (r.papers_error) $('note').innerHTML = '<div class="msg">' + esc(r.papers_error) + '</div>';
    var n = DRIVERS.filter(function (d) { return (d.papers || []).some(function (p) { return p.waiting; }); }).length;
    $('papBadge').style.display = n ? 'inline-block' : 'none'; $('papBadge').textContent = n;
    render();
  }
  catch (e) { $('list').innerHTML = ''; $('note').innerHTML = '<div class="msg">' + esc(e.message) + '</div>'; }
}
function counts(d) {
  var up = d.required.filter(function (x) { return x.status !== 'MISSING' && !x.file_missing; }).length;
  return { up: up, total: d.required.length };
}
function render() {
  var q = ($('q').value || '').toLowerCase();
  var rows = DRIVERS.filter(function (d) {
    var st = String(d.status || '').toUpperCase();
    if (FILTER === 'review' && st === 'VERIFIED') return false;
    if (FILTER === 'verified' && st !== 'VERIFIED') return false;
    if (FILTER === 'papers' && !(d.papers || []).some(function (p) { return p.waiting || p.expiring || p.expired; })) return false;
    var hay = [d.name, d.phone, d.driver_id, d.vehicle_number, d.upi_id].join(' ').toLowerCase();
    return !q || hay.indexOf(q) >= 0;
  });
  rows.sort(function (a, b) { return (String(b.status).toUpperCase() === 'UNDER_REVIEW') - (String(a.status).toUpperCase() === 'UNDER_REVIEW'); });
  if (!rows.length) { $('list').innerHTML = '<div class="empty">No drivers here.</div>'; return; }
  $('list').innerHTML = rows.map(card).join('');
}
function card(d) {
  var c = counts(d), st = String(d.status || 'DOCS_PENDING').toUpperCase(), ready = c.up === c.total;
  var docs = d.required.map(function (x) {
    var missing = x.status === 'MISSING', broken = !missing && x.file_missing;
    var label = missing ? 'MISSING' : (broken ? 'FILE MISSING' : x.status);
    var cls = (missing || broken) ? 'MISSING' : x.status;
    var thumb = x.url
      ? '<div class="thumb" onclick="zoom(\\'' + esc(x.url) + '\\')"><img src="' + esc(x.url) + '" loading="lazy" alt=""></div>'
      : '<div class="thumb">' + (broken ? 'Upload did not reach storage.<br>Ask driver to upload again.' : 'Not uploaded') + '</div>';
    var btns = (!missing && !broken)
      ? '<div class="mini"><button class="btn-ok" onclick="setDoc(\\'' + d.driver_id + '\\',\\'' + x.doc_type + '\\',\\'APPROVED\\')">Approve</button><button class="btn-bad" onclick="setDoc(\\'' + d.driver_id + '\\',\\'' + x.doc_type + '\\',\\'REJECTED\\')">Reject</button></div>'
      : '';
    return '<div class="doc"><div class="t"><span>' + esc(x.label) + '</span><span class="pill ' + cls + '">' + label.replace('_', ' ') + '</span></div>' + thumb + btns + '</div>';
  }).join('');
  var acts = '';
  if (st !== 'VERIFIED') acts += '<button class="btn-ok" ' + (ready ? '' : 'disabled title="Upload all documents first"') + ' onclick="approve(\\'' + d.driver_id + '\\')">✓ Approve driver · allow to go online</button>';
  if (st === 'VERIFIED') acts += '<button class="btn-bad" onclick="suspend(\\'' + d.driver_id + '\\')">Suspend</button>';
  if (st !== 'REJECTED' && st !== 'VERIFIED') acts += '<button class="btn-bad" onclick="reject(\\'' + d.driver_id + '\\')">Reject</button>';
  return '<div class="driver"><div class="dh"><div class="who"><b>' + esc(d.name || 'Driver') + '</b> <span class="pill ' + st + '">' + st.replace('_', ' ') + '</span>' + (st === 'UNDER_REVIEW' ? ' <b style="color:var(--warn)">● Submitted by driver - please review</b>' : '') +
    '<div>' + esc(d.phone) + ' · ' + esc(d.vehicle_type) + ' ' + esc(d.vehicle_number) + ' · ' + esc(d.driver_id) + '</div>' +
    '<div style="margin-top:4px"><b>UPI:</b> ' + (d.upi_id ? '<code>' + esc(d.upi_id) + '</code>' + (/^[A-Za-z0-9._-]{2,256}@[A-Za-z][A-Za-z0-9.-]{1,63}$/.test(d.upi_id) ? '' : ' <span style="color:#dc2626;font-weight:700">⚠ check format</span>') : '<span style="color:#dc2626;font-weight:700">not added - money would go nowhere</span>') + ' <small>(payments from riders go here - confirm it belongs to this driver)</small></div>' +
    (d.rejection_reason && st === 'REJECTED' ? '<div style="color:var(--bad)">Reason: ' + esc(d.rejection_reason) + '</div>' : '') + '</div>' +
    '<div class="prog">' + c.up + ' of ' + c.total + ' documents uploaded' + (d.taxi ? '' : '<br>Auto: no police verification or badge needed') + '</div>' +
    '<div class="acts">' + acts + '</div></div><div class="docs">' + docs + (d.papers || []).map(function (p) { return paper(p, d); }).join('') + facecheck(d) + '</div></div>';
}
function dmy(s) { return s ? new Date(s + 'T00:00:00').toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' }) : ''; }
function paper(p, d) {
  // licence and permit: the driver gives only the date, so show the photos that are already in the documents
  var same = { LICENCE: ['DL_FRONT', 'DL_BACK'], PERMIT: ['PERMIT'] }[p.doc_type];
  var pics = same && !p.url ? d.required.filter(function (x) { return same.indexOf(x.doc_type) >= 0 && x.url; }) : [];
  var label = 'MISSING', cls = 'MISSING';
  if (p.waiting) { label = 'CHECK THIS'; cls = 'UNDER_REVIEW'; }
  else if (p.expired) { label = 'EXPIRED'; cls = 'REJECTED'; }
  else if (p.expiring) { label = p.days_left + (p.days_left === 1 ? ' DAY LEFT' : ' DAYS LEFT'); cls = 'UNDER_REVIEW'; }
  else if (p.valid) { label = 'APPROVED'; cls = 'APPROVED'; }
  else if (p.rejected) { label = 'REJECTED'; cls = 'REJECTED'; }
  var thumb = p.url ? '<div class="thumb" onclick="zoom(\\'' + esc(p.url) + '\\')"><img src="' + esc(p.url) + '" loading="lazy" alt=""></div>' : (p.id && pics.length ? '<div style="display:flex;gap:6px">' + pics.map(function (x) { return '<div class="thumb" style="flex:1" onclick="zoom(\\'' + esc(x.url) + '\\')"><img src="' + esc(x.url) + '" loading="lazy" alt=""></div>'; }).join('') + '</div>' : '<div class="thumb">' + (p.id ? 'File missing' : (same ? 'No expiry date yet' : 'Not uploaded')) + '</div>');
  var body = p.expiry_date ? '<small>' + (p.expired ? 'Expired ' : 'Valid till ') + esc(dmy(p.expiry_date)) + '</small>' : '';
  if (p.waiting) body += '<small>Expiry date: check it against the photo</small><input type="date" id="pd' + Number(p.waiting.id) + '" value="' + esc(p.waiting.expiry_date) + '">' +
    '<div class="mini"><button class="btn-ok" onclick="paperOk(' + Number(p.waiting.id) + ')">Approve</button><button class="btn-bad" onclick="paperNo(' + Number(p.waiting.id) + ')">Reject</button></div>';
  return '<div class="doc"><div class="t"><span>' + esc(p.label) + (p.doc_type === 'LICENCE' || p.doc_type === 'PERMIT' ? ' - expiry' : '') + '</span><span class="pill ' + cls + '">' + label + '</span></div>' + thumb + body + '</div>';
}
async function paperOk(id) {
  try { await api('/admin/v2/papers/' + id, { status: 'APPROVED', expiry_date: $('pd' + id).value }); toast('Approved'); await load(); } catch (e) { toast(e.message); }
}
async function paperNo(id) {
  var r = prompt('Reason (shown to the driver):', 'Photo not clear. Please upload again.');
  if (r === null) return;
  try { await api('/admin/v2/papers/' + id, { status: 'REJECTED', note: r }); toast('Rejected'); await load(); } catch (e) { toast(e.message); }
}
function facecheck(d) {
  var f = d.face_check;
  if (!f) return '<div class="doc"><div class="t"><span>Latest go-online selfie</span><span class="pill MISSING">NONE YET</span></div><div class="thumb">The driver has not taken one yet</div></div>';
  var when = f.uploaded_at ? new Date(f.uploaded_at).toLocaleString() : '';
  var thumb = f.url ? '<div class="thumb" onclick="zoom(\\'' + esc(f.url) + '\\')"><img src="' + esc(f.url) + '" loading="lazy" alt=""></div>' : '<div class="thumb">File missing</div>';
  return '<div class="doc" style="border:2px solid #f59e0b"><div class="t"><span>Latest go-online selfie</span></div>' + thumb + '<div style="font-size:12px;margin-top:6px"><b>Taken:</b> ' + esc(when) + '<br>Compare with the reference selfie. If it is not the same person, suspend the driver.</div></div>';
}
function zoom(u) { $('lbimg').src = u; $('lb').style.display = 'flex'; }
async function setDoc(id, type, status) {
  try { await api('/admin/v2/driver/' + id + '/doc', { doc_type: type, status: status }); toast(type.replace('_', ' ') + ' ' + status.toLowerCase()); await load(); }
  catch (e) { toast(e.message); }
}
async function approve(id) {
  if (!confirm('Approve this driver? They will be able to go online.')) return;
  try { await api('/admin/v2/driver/' + id + '/approve', {}); toast('Driver approved'); await load(); } catch (e) { toast(e.message); }
}
async function reject(id) {
  var r = prompt('Reason for rejecting (shown to the driver):', 'Documents not clear');
  if (r === null) return;
  try { await api('/admin/v2/driver/' + id + '/reject', { reason: r }); toast('Driver rejected'); await load(); } catch (e) { toast(e.message); }
}
async function suspend(id) {
  if (!confirm('Suspend this driver? They will be taken offline.')) return;
  try { await api('/admin/v2/driver/' + id + '/suspend', {}); toast('Driver suspended'); await load(); } catch (e) { toast(e.message); }
}
try { var k = new URLSearchParams(location.search).get('key'); if (k) { localStorage.setItem('adm', k); history.replaceState(null, '', location.pathname); } } catch (e) {}
var MAP = null, MARK = {}, LIVE = null, FIT = false;
function view(v) {
  $('mainV').style.display = v === 'v' ? '' : 'none';
  $('mapView').style.display = v === 'm' ? 'block' : 'none';
  $('supView').style.display = v === 's' ? 'block' : 'none';
  $('pinView').style.display = v === 'p' ? 'block' : 'none';
  $('grvView').style.display = v === 'g' ? 'block' : 'none'; $('vbtnG').classList.toggle('on', v === 'g'); GRVVIEW = (v === 'g'); if (v === 'g') grvLoad(true);
  $('vbtnV').classList.toggle('on', v === 'v'); $('vbtnM').classList.toggle('on', v === 'm'); $('vbtnS').classList.toggle('on', v === 's'); $('vbtnP').classList.toggle('on', v === 'p');
  $('h1t').textContent = ({ v: 'Driver verification', m: 'Live map', s: 'Support', p: 'PIN resets', g: 'Grievances' })[v] || 'Driver verification';
  SUPVIEW = (v === 's');
  PINVIEW = (v === 'p');
  if (v === 's') { supLoad(true); }
  if (v === 'p') { pinLoad(); }
  if (v === 'm') { initMap(); refreshLive(); if (!LIVE) LIVE = setInterval(refreshLive, 5000); }
  else if (LIVE) { clearInterval(LIVE); LIVE = null; }
}
function initMap() {
  if (MAP || typeof L === 'undefined') return;
  MAP = L.map('map').setView([12.9716, 77.5946], 11);
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '&copy; OpenStreetMap' }).addTo(MAP);
  setTimeout(function () { MAP.invalidateSize(); }, 250);
}
function addr(p) { return (p && (p.address || p.name)) || (typeof p === 'string' ? p : '') || '-'; }
async function refreshLive() {
  try {
    var info = {}; DRIVERS.forEach(function (d) { info[d.driver_id] = d; });
    var dr = await (await fetch('/drivers', { cache: 'no-store' })).json();
    // active rides need the admin secret; without it the server refuses (and logs RIDE-AUTH BLOCKED), so do not even ask
    var rr = [], ridesErr = '';
    if (!secret()) ridesErr = 'Type the admin secret at the top and press Load to see active rides.';
    else {
      var rres = await fetch('/rides?status=REQUESTED,ACCEPTED,ARRIVED,STARTED&limit=100', { cache: 'no-store', headers: { 'x-admin-secret': secret() } });
      if (rres.status === 401 || rres.status === 403) ridesErr = 'Wrong admin secret - active rides hidden. Type the secret again and press Load.';
      else { try { rr = await rres.json(); } catch (e) { rr = []; } }
    }
    dr = Array.isArray(dr) ? dr : []; rr = Array.isArray(rr) ? rr : [];
    var seen = {}, pts = [];
    dr.forEach(function (d) {
      if (!isFinite(d.lat) || !isFinite(d.lng)) return;
      seen[d.driver_id] = true; pts.push([d.lat, d.lng]);
      var i = info[d.driver_id] || {};
      var tip = (i.name || d.driver_id) + (i.vehicle_number ? ' · ' + i.vehicle_number : '');
      if (MARK[d.driver_id]) { MARK[d.driver_id].setLatLng([d.lat, d.lng]); MARK[d.driver_id].setTooltipContent(tip); }
      else if (MAP) {
        MARK[d.driver_id] = L.marker([d.lat, d.lng], { icon: L.divIcon({ className: '', html: '<div class="taxi">' + (/TAXI|CAB/i.test(i.vehicle_type || '') ? '🚖' : '🛺') + '</div>', iconSize: [26, 26], iconAnchor: [13, 13] }) }).bindTooltip(tip).addTo(MAP);
      }
    });
    Object.keys(MARK).forEach(function (id) { if (!seen[id]) { MAP.removeLayer(MARK[id]); delete MARK[id]; } });
    if (MAP && pts.length && !FIT) { MAP.fitBounds(pts, { padding: [40, 40], maxZoom: 15 }); FIT = true; }
    $('liveNote').textContent = dr.length + ' driver' + (dr.length === 1 ? '' : 's') + ' online · ' + rr.length + ' active ride' + (rr.length === 1 ? '' : 's') + ' · updates every 5s';
    var h = '<h3>Online drivers</h3>';
    h += dr.length ? dr.map(function (d) {
      var i = info[d.driver_id] || {}; var ago = Math.max(0, Math.round((Date.now() - Number(d.last_seen || 0)) / 1000));
      return '<div class="row"><b>' + esc(i.name || d.driver_id) + '</b> <span class="pill ' + esc(String(i.status || '').toUpperCase()) + '">' + esc(i.vehicle_type || '') + '</span><small>' + esc(i.vehicle_number || '') + ' · seen ' + ago + 's ago</small></div>';
    }).join('') : '<div class="row" style="color:var(--mute)">No drivers online</div>';
    h += '<h3>Active rides</h3>';
    if (ridesErr) h += '<div class="row" style="color:var(--bad)">' + esc(ridesErr) + '</div>';
    if (rr.length) h += '<button class="btn-bad" style="padding:6px 12px;font-size:12px;margin-bottom:6px" onclick="clearStuck()">Clear stuck rides (older than 2 hours)</button>';
    h += rr.length ? rr.map(function (r) {
      var dn = r.driver_id ? ((info[r.driver_id] || {}).name || r.driver_id) : 'not assigned';
      return '<div class="row"><b>' + esc(r.status) + '</b> · ' + esc(String(r.ride_id || '').slice(-8)) + '<small>' + esc(addr(r.from)) + ' → ' + esc(addr(r.to)) + '</small><small>Rider: ' + esc(r.customer_name || '') + ' ' + esc(r.customer_phone || '') + ' · Driver: ' + esc(dn) + '</small><button class="btn-bad" style="margin-top:6px;padding:4px 10px;font-size:12px" data-id="' + esc(r.ride_id) + '" onclick="cancelRide(this.dataset.id)">Cancel ride</button></div>';
    }).join('') : '<div class="row" style="color:var(--mute)">No active rides</div>';
    $('liveSide').innerHTML = h;
  } catch (e) { $('liveNote').textContent = 'Could not load live data: ' + e.message; }
}
async function cancelRide(id) {
  if (!confirm('Cancel this ride? The rider and driver will be told it was cancelled.')) return;
  try { await api('/admin/v2/ride/' + encodeURIComponent(id) + '/cancel', { reason: 'Cancelled by admin' }); toast('Ride cancelled'); refreshLive(); }
  catch (e) { toast(e.message); }
}
async function clearStuck() {
  if (!confirm('Cancel every active ride that is more than 2 hours old?')) return;
  try { var r = await api('/admin/v2/rides/clear-stuck', { older_than_minutes: 120 }); toast(r.cancelled + ' stuck ride(s) cancelled'); refreshLive(); }
  catch (e) { toast(e.message); }
}
// ---------------- Support chat ----------------
var SUPVIEW = false, SUPSEL = null, SUPLAST = 0, SUPT = [];
var QUICK = ['Sorry about that, we are looking into it.', 'Could you share the ride time and pickup point?', 'We have refunded / will adjust this. Thank you for your patience.', 'This is resolved. Please tell us if you face it again.'];
function supWhen(t) { try { return new Date(t).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }); } catch (e) { return ''; } }
function supBeep() { try { var c = new (window.AudioContext || window.webkitAudioContext)(), o = c.createOscillator(), g = c.createGain(); o.connect(g); g.connect(c.destination); o.frequency.value = 880; g.gain.value = 0.08; o.start(); setTimeout(function () { o.stop(); c.close(); }, 180); } catch (e) {} }
async function supLoad(force) {
  if (!secret()) return;
  try {
    var r = await api('/admin/support/threads');
    SUPT = r.threads || [];
    var n = r.unread_total || 0, b = $('supBadge');
    b.style.display = n ? 'inline-block' : 'none'; b.textContent = n;
    document.title = (n ? '(' + n + ') ' : '') + 'BanniRide Admin';
    if (n > SUPLAST) supBeep();
    SUPLAST = n;
    if (SUPVIEW || force) supRenderList();
    if (SUPVIEW && SUPSEL) supOpen(SUPSEL.role, SUPSEL.id, true);
  } catch (e) { if (SUPVIEW) $('supList').innerHTML = '<div class="msg" style="margin:10px">' + esc(e.message) + '</div>'; }
}
function supRenderList() {
  if (!SUPT.length) { $('supList').innerHTML = '<div class="empty">No support chats yet.</div>'; return; }
  $('supList').innerHTML = SUPT.map(function (t) {
    var sel = SUPSEL && SUPSEL.role === t.role && SUPSEL.id === t.user_id;
    return '<div class="si' + (sel ? ' sel' : '') + '" data-role="' + esc(t.role) + '" data-id="' + esc(t.user_id) + '">' +
      '<b>' + esc(t.user_name || t.user_id) + '</b><span class="rl ' + esc(t.role) + '">' + esc(t.role) + '</span>' +
      (Number(t.unread_admin) ? '<span class="dot">' + Number(t.unread_admin) + '</span>' : '') +
      (t.status === 'CLOSED' ? ' <span class="pill MISSING">closed</span>' : '') +
      '<small>' + esc((t.last_sender === 'admin' ? 'You: ' : '') + (t.last_text || '')) + '</small><small>' + esc(supWhen(t.last_at)) + '</small></div>';
  }).join('');
}
async function supOpen(role, id, quiet) {
  SUPSEL = { role: role, id: id };
  try {
    var r = await api('/admin/support/thread/' + encodeURIComponent(role) + '/' + encodeURIComponent(id));
    var t = r.thread || {}, box = $('supChat');
    var old = $('cm'), atEnd = !old || (old.scrollHeight - old.scrollTop - old.clientHeight < 60);
    var draft = $('crText') ? $('crText').value : '';
    var same = box.getAttribute('data-k') === role + '|' + id;
    var msgs = (r.messages || []).map(function (m) {
      return '<div class="b ' + (m.sender === 'admin' ? 'admin' : 'user') + '">' + (m.topic ? '<span class="tp">' + esc(m.topic) + '</span><br>' : '') + esc(m.text) +
        '<small>' + esc(supWhen(m.created_at)) + (m.ride_id ? ' · ride ' + esc(String(m.ride_id).slice(-8)) : '') + '</small></div>';
    }).join('') || '<div class="empty">No messages.</div>';
    if (quiet && same && old) {
      // background refresh: only swap the messages, so typing in the reply box is never interrupted
      var cm0 = $('cm'); cm0.innerHTML = msgs; if (atEnd) cm0.scrollTop = cm0.scrollHeight;
      var cb = $('crClose'); if (cb) cb.textContent = t.status === 'CLOSED' ? 'Closed' : 'Mark resolved';
      var row0 = SUPT.filter(function (x) { return x.role === role && x.user_id === id; })[0];
      if (row0 && Number(row0.unread_admin)) { row0.unread_admin = 0; supRenderList(); }
      return;
    }
    box.setAttribute('data-k', role + '|' + id);
    box.innerHTML = '<div class="ch"><div class="who"><b>' + esc(t.user_name || id) + '</b><span class="rl ' + esc(role) + '">' + esc(role) + '</span>' +
      '<div style="color:var(--mute);font-size:13px">' + esc(t.user_phone || '') + ' · ' + esc(id) + (t.status === 'CLOSED' ? ' · closed' : '') + '</div></div>' +
      '<button class="btn-ghost" id="crClose">' + (t.status === 'CLOSED' ? 'Closed' : 'Mark resolved') + '</button></div>' +
      '<div class="cm" id="cm">' + msgs + '</div>' +
      '<div class="qrp">' + QUICK.map(function (q, i) { return '<button data-q="' + i + '">' + esc(q.length > 38 ? q.slice(0, 36) + '...' : q) + '</button>'; }).join('') + '</div>' +
      '<div class="cr"><textarea id="crText" placeholder="Type a reply (Ctrl+Enter to send)"></textarea><button class="btn-y" id="crSend">Send</button></div>';
    $('crText').value = draft;
    var cm = $('cm'); if (!quiet || atEnd) cm.scrollTop = cm.scrollHeight;
    var row = SUPT.filter(function (x) { return x.role === role && x.user_id === id; })[0];
    if (row && Number(row.unread_admin)) { row.unread_admin = 0; supRenderList(); }
    if (!quiet) $('crText').focus();
  } catch (e) { if (!quiet) toast(e.message); }
}
async function supSend() {
  var ta = $('crText'), text = ta.value.trim();
  if (!text || !SUPSEL) return;
  $('crSend').disabled = true;
  try { await api('/admin/support/thread/' + encodeURIComponent(SUPSEL.role) + '/' + encodeURIComponent(SUPSEL.id) + '/reply', { text: text }); ta.value = ''; await supOpen(SUPSEL.role, SUPSEL.id); supLoad(); }
  catch (e) { toast(e.message); var b = $('crSend'); if (b) b.disabled = false; }
}
document.addEventListener('click', function (ev) {
  var el = ev.target.closest ? ev.target.closest('.si,[data-q],#crSend,#crClose') : null;
  if (!el) return;
  if (el.classList.contains('si')) supOpen(el.dataset.role, el.dataset.id);
  else if (el.dataset.q != null) { var ta = $('crText'); ta.value = QUICK[Number(el.dataset.q)]; ta.focus(); }
  else if (el.id === 'crSend') supSend();
  else if (el.id === 'crClose' && SUPSEL) {
    api('/admin/support/thread/' + encodeURIComponent(SUPSEL.role) + '/' + encodeURIComponent(SUPSEL.id) + '/close', {}).then(function () { toast('Marked resolved'); supLoad(true); supOpen(SUPSEL.role, SUPSEL.id, true); }).catch(function (e) { toast(e.message); });
  }
});
document.addEventListener('keydown', function (ev) { if (ev.key === 'Enter' && (ev.ctrlKey || ev.metaKey) && ev.target && ev.target.id === 'crText') supSend(); });
setInterval(function () { if (secret() && !document.hidden) supLoad(); }, 6000);
// ---------------- PIN resets (backend in pin_reset.js) ----------------
var PINVIEW = false;
function pinShow(j) {
  $('pinBig').style.display = 'block';
  $('pinBigTxt').textContent = (j.role === 'driver' ? 'Driver ' : 'Customer ') + (j.name || '') + ' (' + j.phone + ') - temporary PIN:';
  $('pinBigPin').textContent = j.temp_pin;
  var num = String(j.phone).replace(/[^0-9]/g, ''); if (num.length === 10) num = '91' + num;
  var who = j.role === 'driver' ? 'BanniRide Partner' : 'BanniRide';
  var text = 'Your ' + who + ' temporary PIN is ' + j.temp_pin + '. It works once and expires in ' + (j.hours || 24) + ' hours. Open the app, tap Forgot PIN, tap "I already have a temporary PIN", enter this PIN and choose a new PIN. Do not share it with anyone.';
  $('pinWa').href = 'https://wa.me/' + num + '?text=' + encodeURIComponent(text);
  window.scrollTo(0, 0);
}
async function pinIssue(id) {
  try { pinShow(await api('/admin/pin-resets/issue', { id: id })); pinLoad(); } catch (e) { toast(e.message); }
}
async function pinIssuePhone() {
  try { pinShow(await api('/admin/pin-resets/issue', { role: $('pinRole').value, phone: $('pinPhone').value.trim() })); $('pinPhone').value = ''; pinLoad(); }
  catch (e) { toast(e.message); }
}
async function pinReject(id) {
  if (!confirm('Reject this PIN reset request?')) return;
  try { await api('/admin/pin-resets/' + encodeURIComponent(id) + '/reject', {}); toast('Request rejected'); pinLoad(); } catch (e) { toast(e.message); }
}
function pinTd(tr, text) { var c = document.createElement('td'); c.textContent = text; tr.appendChild(c); return c; }
async function pinLoad() {
  if (!secret()) { if (PINVIEW) $('pinNote').innerHTML = '<div class="msg">Type the admin secret above and press Load.</div>'; return; }
  try {
    var j = await api('/admin/pin-resets'), now = Date.now();
    // a temporary PIN past its 24 hours shows as EXPIRED; REPLACED rows (an older PIN for the same person) are hidden
    var items = (j.items || []).map(function (r) {
      if (r.status === 'ISSUED' && r.expires_at && new Date(r.expires_at).getTime() <= now) r.status = 'EXPIRED';
      return r;
    }).filter(function (r) { return r.status !== 'REPLACED'; });
    var n = items.filter(function (r) { return r.status === 'REQUESTED'; }).length, b = $('pinBadge');
    b.style.display = n ? 'inline-block' : 'none'; b.textContent = n;
    if (!PINVIEW) return;
    $('pinNote').innerHTML = '';
    var tb = $('pinRows'); tb.textContent = '';
    items.forEach(function (r) {
      var tr = document.createElement('tr');
      pinTd(tr, new Date(r.created_at).toLocaleString());
      pinTd(tr, (r.role === 'driver' ? 'Driver ' : 'Customer ') + (r.name || ''));
      pinTd(tr, r.phone);
      var s = pinTd(tr, ''), t = document.createElement('span'); t.className = 'pill ' + r.status; t.textContent = r.status; s.appendChild(t);
      var a = pinTd(tr, '');
      if (r.status === 'REQUESTED' || r.status === 'ISSUED') {
        var b1 = document.createElement('button'); b1.className = 'btn-y'; b1.textContent = r.status === 'ISSUED' ? 'New PIN' : 'Issue PIN'; b1.onclick = function () { pinIssue(r.id); }; a.appendChild(b1);
        var b2 = document.createElement('button'); b2.className = 'btn-bad'; b2.textContent = 'Reject'; b2.style.marginLeft = '6px'; b2.onclick = function () { pinReject(r.id); }; a.appendChild(b2);
      }
      tb.appendChild(tr);
    });
    $('pinEmpty').style.display = items.length ? 'none' : 'block';
  } catch (e) { if (PINVIEW) $('pinNote').innerHTML = '<div class="msg">' + esc(e.message) + '</div>'; }
}
setInterval(function () { if (secret() && !document.hidden) pinLoad(); }, 30000);
// ---------------- Grievances (backend in grievance.js) ----------------
var GRVVIEW = false, GRV = [];
var GRVNAME = { OPEN: 'Open', IN_PROGRESS: 'In progress', RESOLVED: 'Resolved' };
function grvAge(g) { return Math.floor(((g.resolved_at ? new Date(g.resolved_at) : new Date()) - new Date(g.created_at)) / 86400000); }
function grvShown() {
  var f = $('grvF').value, q = $('grvQ').value.trim().toLowerCase();
  return GRV.filter(function (g) {
    if (f === 'ACTIVE' && g.status === 'RESOLVED') return false;
    if (f === 'RESOLVED' && g.status !== 'RESOLVED') return false;
    return !q || [g.ref, g.user_name, g.user_phone, g.user_id, g.category, g.details, g.ride_ref, g.reply].join(' ').toLowerCase().indexOf(q) >= 0;
  });
}
async function grvLoad(redraw) {
  if (!secret()) { if (GRVVIEW) $('grvNote').innerHTML = '<div class="msg">Type the admin secret above and press Load.</div>'; return; }
  try {
    var r = await api('/admin/grievances');
    GRV = r.grievances || [];
    var n = r.open_total || 0, b = $('grvBadge');
    b.style.display = n ? 'inline-block' : 'none'; b.textContent = n;
    $('grvNote').innerHTML = '';
    if (redraw && GRVVIEW) grvRender(); // the background refresh only updates the red number, so typing is never interrupted
  } catch (e) { if (GRVVIEW) $('grvNote').innerHTML = '<div class="msg">' + esc(e.message) + '</div>'; }
}
function grvRender() {
  var rows = grvShown();
  $('grvList').innerHTML = rows.length ? rows.map(function (g) {
    var days = grvAge(g), late = g.status !== 'RESOLVED' && days >= 3;
    return '<div class="gc" data-gid="' + Number(g.id) + '"><div class="gh"><b>' + esc(g.ref) + '</b><span class="pill ' + esc(g.status) + '">' + esc(GRVNAME[g.status] || g.status) + '</span>' +
      '<span class="rl ' + esc(g.role) + '">' + esc(g.role) + '</span><b>' + esc(g.category) + '</b>' + (late ? '<span class="pill REJECTED">' + days + ' days old</span>' : '') + '</div>' +
      '<div class="gm">' + esc(g.user_name || g.user_id) + ' · ' + esc(g.user_phone || 'no phone') + ' · ' + esc(new Date(g.created_at).toLocaleString()) + (g.ride_ref ? ' · ride: ' + esc(g.ride_ref) : '') + '</div>' +
      '<div class="gt">' + esc(g.details) + '</div>' +
      '<textarea placeholder="Reply: what was done. The person sees this in the app.">' + esc(g.reply || '') + '</textarea>' +
      '<div class="acts"><button class="btn-ghost" data-gs="IN_PROGRESS">' + (g.status === 'IN_PROGRESS' ? 'Save reply' : (g.status === 'RESOLVED' ? 'Reopen' : 'Start work')) + '</button>' +
      '<button class="btn-ok" data-gs="RESOLVED">' + (g.status === 'RESOLVED' ? 'Save reply' : 'Mark resolved') + '</button><button class="btn-ghost" data-gh="1">History</button></div>' +
      '<div class="ghist" style="display:none"></div></div>';
  }).join('') : '<div class="empty">No complaints here.</div>';
}
document.addEventListener('click', async function (ev) {
  var b = ev.target.closest ? ev.target.closest('[data-gs],[data-gh]') : null;
  if (!b) return;
  var card = b.closest('.gc'), id = card.dataset.gid;
  b.disabled = true;
  try {
    if (b.dataset.gh) {
      var h = card.querySelector('.ghist');
      if (h.style.display !== 'none') { h.style.display = 'none'; }
      else {
        var r = await api('/admin/grievances/' + id + '/history');
        h.innerHTML = (r.history || []).map(function (x) { return '<div>' + esc(new Date(x.created_at).toLocaleString()) + ' · <b>' + esc(GRVNAME[x.status] || x.status) + '</b>' + (x.note ? ' · ' + esc(x.note) : '') + '</div>'; }).join('') || 'No history.';
        h.style.display = 'block';
      }
    } else {
      await api('/admin/grievances/' + id, { status: b.dataset.gs, reply: card.querySelector('textarea').value.trim() });
      toast('Saved'); await grvLoad(true);
    }
  } catch (e) { toast(e.message); }
  b.disabled = false;
});
function grvCsv() {
  var rows = grvShown(), Q = String.fromCharCode(34), NL = String.fromCharCode(13, 10);
  if (!rows.length) return toast('Nothing to download');
  var cell = function (v) { v = String(v == null ? '' : v); if (v && '=+-@'.indexOf(v[0]) >= 0) v = ' ' + v; return Q + v.split(Q).join(Q + Q) + Q; };
  var when = function (t) { return t ? new Date(t).toLocaleString() : ''; };
  var out = [['Complaint no', 'Received', 'From', 'Name', 'Phone', 'Type', 'Ride', 'Details', 'Status', 'Reply', 'Resolved on', 'Days']].concat(rows.map(function (g) {
    return [g.ref, when(g.created_at), g.role, g.user_name, g.user_phone, g.category, g.ride_ref, g.details, GRVNAME[g.status], g.reply, when(g.resolved_at), grvAge(g)];
  })).map(function (r) { return r.map(cell).join(','); }).join(NL);
  var a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([String.fromCharCode(65279) + out], { type: 'text/csv;charset=utf-8' }));
  a.download = 'banniride-grievances.csv'; document.body.appendChild(a); a.click(); a.remove();
}
setInterval(function () { if (secret() && !document.hidden) grvLoad(false); }, 30000);
$('secret').value = secret();
load();
grvLoad(true);
supLoad();
pinLoad();
if (location.hash === '#pin') view('p');
</script>
</body>
</html>`;
