// pin_reset.js - "Forgot PIN" for the customer app and the driver app, approved by the admin.
// Mounted from index.js:  require('./pin_reset')(app, { supabase, bcrypt, crypto });
//
// Flow
//   1. App:    POST /pin-reset/request   {role, phone}      -> a request shows up on /admin-pin
//   2. Admin:  checks the person (call / WhatsApp), presses Issue -> gets a one-time 4 digit temporary PIN
//   3. App:    POST /pin-reset/complete  {role, phone, temp_pin, new_pin}  -> the PIN is changed
//      (the app then logs in with the new PIN by itself)
// The temporary PIN is stored only as a bcrypt hash, works once, for 24 hours, and locks after 5 wrong tries.
// Needs the table pin_resets (SQL in PIN_RESET_SQL.txt).

module.exports = function mountPinReset(app, { supabase, bcrypt, crypto }) {
  const SECRETS = [process.env.ADMIN_SECRET].filter(Boolean); // same secret as /admin-v95
  const TEMP_HOURS = 24;
  const MAX_TRIES = 5;
  const WHO = { customer: { table: 'customers', idcol: 'customer_id' }, driver: { table: 'drivers', idcol: 'driver_id' } };

  function guard(req, res, next) {
    if (!SECRETS.includes(String(req.headers['x-admin-secret'] || '').trim())) return res.status(401).json({ error: 'Wrong admin secret' });
    next();
  }

  // ---- small in-memory limits
  const hits = new Map();
  function limited(key, max, windowMs) {
    const now = Date.now();
    const rec = hits.get(key);
    if (!rec || now - rec.first > windowMs) { hits.set(key, { first: now, n: 1 }); return false; }
    rec.n += 1;
    return rec.n > max;
  }
  setInterval(() => { const now = Date.now(); for (const [k, v] of hits) if (now - v.first > 3600000) hits.delete(k); }, 600000).unref();

  const okPhone = (p) => /^\d{10,13}$/.test(p);
  const okPin = (p) => /^\d{4}$/.test(p);
  const isOpen = (r) => r && (r.status === 'REQUESTED' || (r.status === 'ISSUED' && new Date(r.expires_at) > new Date()));

  async function findAccount(role, phone) {
    const w = WHO[role];
    const { data, error } = await supabase.from(w.table).select('*').eq('phone', phone).maybeSingle();
    if (error) throw new Error(error.message);
    return data || null;
  }

  // ------------------------------------------------------------------ app side
  app.post('/pin-reset/request', async (req, res) => {
    const same = { ok: true, message: 'Request sent. Urban Ride support will contact you to confirm it is you and give you a temporary PIN.' };
    try {
      if (!supabase) return res.status(500).json({ error: 'Database not configured' });
      const role = String((req.body || {}).role || '').trim();
      const phone = String((req.body || {}).phone || '').trim();
      if (!WHO[role]) return res.status(400).json({ error: 'Unknown account type' });
      if (!okPhone(phone)) return res.status(400).json({ error: 'Enter your phone number' });
      if (limited('req:' + role + phone, 3, 3600000) || limited('reqip:' + (req.ip || ''), 20, 3600000)) return res.status(429).json({ error: 'Too many requests. Please wait an hour or call support.' });

      const acc = await findAccount(role, phone);
      if (!acc) return res.json(same); // same answer, so numbers cannot be probed
      const open = await supabase.from('pin_resets').select('*').eq('role', role).eq('phone', phone).in('status', ['REQUESTED', 'ISSUED']).order('created_at', { ascending: false }).limit(5);
      if (open.error) return res.status(500).json({ error: open.error.message });
      if ((open.data || []).some(isOpen)) return res.json(same);
      const w = WHO[role];
      const ins = await supabase.from('pin_resets').insert({ role, phone, user_id: acc[w.idcol], name: acc.name || null, status: 'REQUESTED' });
      if (ins.error) return res.status(500).json({ error: ins.error.message });
      console.log(`PIN-RESET requested role=${role} phone=${phone}`);
      res.json(same);
    } catch (e) { console.error('pin-reset/request', e); res.status(500).json({ error: e.message }); }
  });

  app.post('/pin-reset/complete', async (req, res) => {
    const bad = () => res.status(400).json({ error: 'That temporary PIN is wrong or has expired. Ask support for a new one.' });
    try {
      if (!supabase) return res.status(500).json({ error: 'Database not configured' });
      const b = req.body || {};
      const role = String(b.role || '').trim();
      const phone = String(b.phone || '').trim();
      const temp = String(b.temp_pin || '').trim();
      const newPin = String(b.new_pin || '').trim();
      if (!WHO[role]) return res.status(400).json({ error: 'Unknown account type' });
      if (!okPhone(phone)) return res.status(400).json({ error: 'Enter your phone number' });
      if (!okPin(temp)) return res.status(400).json({ error: 'Enter the 4 digit temporary PIN' });
      if (!okPin(newPin)) return res.status(400).json({ error: 'The new PIN must be 4 digits' });
      if (limited('cmp:' + role + phone, 8, 900000)) return res.status(429).json({ error: 'Too many attempts. Try again in 15 minutes.' });

      const q = await supabase.from('pin_resets').select('*').eq('role', role).eq('phone', phone).eq('status', 'ISSUED').order('issued_at', { ascending: false }).limit(1);
      if (q.error) return res.status(500).json({ error: q.error.message });
      const row = (q.data || [])[0];
      if (!row || !row.temp_hash) return bad();
      if (new Date(row.expires_at) <= new Date()) { await supabase.from('pin_resets').update({ status: 'EXPIRED' }).eq('id', row.id); return bad(); }
      if ((row.attempts || 0) >= MAX_TRIES) { await supabase.from('pin_resets').update({ status: 'LOCKED' }).eq('id', row.id); return res.status(400).json({ error: 'Too many wrong tries. Ask support for a new temporary PIN.' }); }

      const good = await bcrypt.compare(temp, row.temp_hash);
      if (!good) {
        const n = (row.attempts || 0) + 1;
        await supabase.from('pin_resets').update(n >= MAX_TRIES ? { attempts: n, status: 'LOCKED' } : { attempts: n }).eq('id', row.id);
        return bad();
      }
      // claim it first so one temporary PIN can only be used once, even with two requests at the same time
      const claim = await supabase.from('pin_resets').update({ status: 'USED', used_at: new Date().toISOString() }).eq('id', row.id).eq('status', 'ISSUED').select();
      if (claim.error) return res.status(500).json({ error: claim.error.message });
      if (!claim.data || !claim.data.length) return bad();

      const w = WHO[role];
      const pin_hash = await bcrypt.hash(newPin, 10);
      const up = await supabase.from(w.table).update({ pin_hash }).eq('phone', phone);
      if (up.error) return res.status(500).json({ error: up.error.message });
      console.log(`PIN-RESET completed role=${role} phone=${phone}`);
      res.json({ ok: true, message: 'PIN changed. Logging you in...' });
    } catch (e) { console.error('pin-reset/complete', e); res.status(500).json({ error: e.message }); }
  });

  // ------------------------------------------------------------------ admin side
  app.get('/admin/pin-resets', guard, async (req, res) => {
    try {
      const { data, error } = await supabase.from('pin_resets').select('id,role,phone,name,user_id,status,attempts,created_at,issued_at,expires_at,used_at').order('created_at', { ascending: false }).limit(100);
      if (error) return res.status(500).json({ error: error.message });
      res.json({ ok: true, items: data || [] });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  // Issue a temporary PIN. Either for an existing request ({id}) or straight for a phone number ({role, phone}).
  app.post('/admin/pin-resets/issue', guard, async (req, res) => {
    try {
      const b = req.body || {};
      let role, phone, id = b.id || null, acc;
      if (id) {
        const r = await supabase.from('pin_resets').select('*').eq('id', id).maybeSingle();
        if (r.error || !r.data) return res.status(404).json({ error: 'Request not found' });
        role = r.data.role; phone = r.data.phone;
      } else {
        role = String(b.role || '').trim(); phone = String(b.phone || '').trim();
      }
      if (!WHO[role]) return res.status(400).json({ error: 'Choose customer or driver' });
      if (!okPhone(phone)) return res.status(400).json({ error: 'Enter the phone number' });
      acc = await findAccount(role, phone);
      if (!acc) return res.status(404).json({ error: 'No ' + role + ' account with this phone number' });

      // any older open request / temporary PIN for this person stops working
      await supabase.from('pin_resets').update({ status: 'REPLACED' }).eq('role', role).eq('phone', phone).eq('status', 'ISSUED');

      const temp = String(crypto.randomInt(1000, 10000));
      const temp_hash = await bcrypt.hash(temp, 10);
      const now = new Date();
      const patch = { status: 'ISSUED', temp_hash, attempts: 0, issued_at: now.toISOString(), expires_at: new Date(now.getTime() + TEMP_HOURS * 3600000).toISOString() };
      if (id) {
        const u = await supabase.from('pin_resets').update(patch).eq('id', id);
        if (u.error) return res.status(500).json({ error: u.error.message });
      } else {
        const w = WHO[role];
        const i = await supabase.from('pin_resets').insert(Object.assign({ role, phone, user_id: acc[w.idcol], name: acc.name || null }, patch));
        if (i.error) return res.status(500).json({ error: i.error.message });
      }
      console.log(`PIN-RESET issued role=${role} phone=${phone}`);
      res.json({ ok: true, temp_pin: temp, phone, role, name: acc.name || '', expires_at: patch.expires_at, hours: TEMP_HOURS });
    } catch (e) { console.error('pin-reset/issue', e); res.status(500).json({ error: e.message }); }
  });

  app.post('/admin/pin-resets/:id/reject', guard, async (req, res) => {
    try {
      const u = await supabase.from('pin_resets').update({ status: 'REJECTED' }).eq('id', req.params.id).in('status', ['REQUESTED', 'ISSUED']);
      if (u.error) return res.status(500).json({ error: u.error.message });
      res.json({ ok: true });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  // ------------------------------------------------------------------ admin page
  app.get('/admin-pin', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.send(PAGE);
  });

  console.log('✅ pin_reset routes mounted');
};

const PAGE = `<!DOCTYPE html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Urban Ride - PIN resets</title>
<style>
 body{font-family:system-ui,Arial,sans-serif;background:#f4f5f7;margin:0;color:#111}
 header{background:#030712;color:#ffc629;padding:14px 20px;font-size:20px;font-weight:700}
 main{max-width:900px;margin:18px auto;padding:0 14px}
 .card{background:#fff;border:1px solid #e3e5e8;border-radius:10px;padding:14px;margin-bottom:14px}
 input,select{padding:8px;border:1px solid #ccc;border-radius:6px;font-size:15px}
 button{padding:8px 14px;border:0;border-radius:6px;background:#030712;color:#fff;font-size:14px;cursor:pointer}
 button.alt{background:#fff;color:#b00020;border:1px solid #b00020}
 table{width:100%;border-collapse:collapse}
 td,th{padding:8px 6px;border-bottom:1px solid #eee;text-align:left;font-size:14px;vertical-align:middle}
 .tag{display:inline-block;padding:2px 8px;border-radius:10px;font-size:12px;background:#eee}
 .REQUESTED{background:#fff3cd}.ISSUED{background:#d1ecf1}.USED{background:#d4edda}.LOCKED,.REJECTED,.EXPIRED{background:#f8d7da}
 #big{display:none;background:#fff8e1;border:2px solid #ffc629;border-radius:10px;padding:16px;margin-bottom:14px}
 #big .pin{font-size:44px;font-weight:800;letter-spacing:10px}
 .muted{color:#666;font-size:13px}
</style></head><body>
<header>Urban Ride · PIN resets</header>
<main>
 <div class="card">
  <b>Admin secret</b> <input type="password" id="sec" placeholder="ADMIN_SECRET" style="width:240px">
  <button onclick="save()">Open</button> <span id="msg" class="muted"></span>
 </div>
 <div id="big"><div id="bigtxt"></div><div class="pin" id="bigpin"></div>
  <p><a id="wa" target="_blank" rel="noopener" style="display:inline-block;padding:10px 18px;background:#25d366;color:#fff;border-radius:6px;text-decoration:none;font-weight:700">Send on WhatsApp</a></p>
  <div class="muted">Tell this PIN only to the person, after you have checked it is really them. It works once, for 24 hours. They enter it in the app under Forgot PIN, then choose a new PIN.</div></div>
 <div class="card">
  <b>Issue a temporary PIN for a phone number</b><br><br>
  <select id="role"><option value="customer">Customer</option><option value="driver">Driver</option></select>
  <input id="phone" placeholder="Phone number" maxlength="13" inputmode="numeric">
  <button onclick="issuePhone()">Issue temporary PIN</button>
 </div>
 <div class="card">
  <b>Requests</b> <button onclick="load()" style="margin-left:10px">Refresh</button>
  <table><thead><tr><th>When</th><th>Who</th><th>Phone</th><th>Status</th><th></th></tr></thead><tbody id="rows"></tbody></table>
  <div class="muted" id="empty"></div>
 </div>
</main>
<script>
var sec = sessionStorage.getItem('pinsec') || '';
document.getElementById('sec').value = sec;
function say(t){ document.getElementById('msg').textContent = t || ''; }
function save(){ sec = document.getElementById('sec').value.trim(); sessionStorage.setItem('pinsec', sec); load(); }
async function api(path, body){
  var o = { headers: { 'x-admin-secret': sec, 'Content-Type': 'application/json' } };
  if (body) { o.method = 'POST'; o.body = JSON.stringify(body); }
  var r = await fetch(path, o); var j = {}; try { j = await r.json(); } catch(e){}
  if (!r.ok) throw new Error(j.error || ('Error ' + r.status));
  return j;
}
function showPin(j){
  document.getElementById('big').style.display = 'block';
  document.getElementById('bigtxt').textContent = (j.role === 'driver' ? 'Driver ' : 'Customer ') + (j.name || '') + ' (' + j.phone + ') - temporary PIN:';
  document.getElementById('bigpin').textContent = j.temp_pin;
  var num = String(j.phone).replace(/[^0-9]/g, ''); if (num.length === 10) num = '91' + num;
  var who = j.role === 'driver' ? 'Urban Ride Partner' : 'Urban Ride';
  var text = 'Your ' + who + ' temporary PIN is ' + j.temp_pin + '. It works once and expires in ' + (j.hours || 24) + ' hours. Open the app, tap Forgot PIN, tap "I already have a temporary PIN", enter this PIN and choose a new PIN. Do not share it with anyone.';
  document.getElementById('wa').href = 'https://wa.me/' + num + '?text=' + encodeURIComponent(text);
  window.scrollTo(0, 0);
}
async function issue(id){ try { showPin(await api('/admin/pin-resets/issue', { id: id })); load(); } catch(e){ say(e.message); } }
async function issuePhone(){
  try { showPin(await api('/admin/pin-resets/issue', { role: document.getElementById('role').value, phone: document.getElementById('phone').value.trim() })); load(); }
  catch(e){ say(e.message); }
}
async function reject(id){ try { await api('/admin/pin-resets/' + id + '/reject', {}); load(); } catch(e){ say(e.message); } }
function td(tr, text){ var c = document.createElement('td'); c.textContent = text; tr.appendChild(c); return c; }
async function load(){
  if (!sec) return;
  try {
    var j = await api('/admin/pin-resets'); say('');
    var tb = document.getElementById('rows'); tb.textContent = '';
    j.items.forEach(function(r){
      var tr = document.createElement('tr');
      td(tr, new Date(r.created_at).toLocaleString());
      td(tr, (r.role === 'driver' ? 'Driver ' : 'Customer ') + (r.name || ''));
      td(tr, r.phone);
      var s = td(tr, ''); var t = document.createElement('span'); t.className = 'tag ' + r.status; t.textContent = r.status; s.appendChild(t);
      var a = td(tr, '');
      if (r.status === 'REQUESTED' || r.status === 'ISSUED') {
        var b1 = document.createElement('button'); b1.textContent = r.status === 'ISSUED' ? 'New PIN' : 'Issue PIN'; b1.onclick = function(){ issue(r.id); }; a.appendChild(b1);
        var b2 = document.createElement('button'); b2.className = 'alt'; b2.textContent = 'Reject'; b2.style.marginLeft = '6px'; b2.onclick = function(){ reject(r.id); }; a.appendChild(b2);
      }
      tb.appendChild(tr);
    });
    document.getElementById('empty').textContent = j.items.length ? '' : 'No requests yet.';
  } catch(e){ say(e.message); }
}
load();
</script></body></html>`;
