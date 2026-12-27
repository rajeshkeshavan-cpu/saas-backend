// grievance.js - formal complaints (grievances) from both apps, handled on the admin page (/admin-v95 -> Grievances tab).
// Mounted from index.js:
//   try { require('./grievance')(app, { supabase, jwt, JWT_SECRET }); } catch (e) { console.log('grievance not mounted:', e.message); }
// Needs two tables - run GRIEVANCE_SQL.txt once in the Supabase SQL editor.
//
// Public:
//   GET  /grievance/officer            -> { officer }        (name, phone and email shown in the apps)
//   GET  /grievance                    -> web page with the officer's details
// App side (Authorization: Bearer <customer or driver token>):
//   POST /grievance                    { category, details, ride_ref? }  -> { grievance }
//   GET  /grievance/mine               -> { grievances }
// Admin side (the /admin gate in index.js already requires x-admin-secret):
//   GET  /admin/grievances             -> { grievances, open_total }
//   GET  /admin/grievances/:id/history -> { history }
//   POST /admin/grievances/:id         { status, reply }

// Grievance officer. To change it later, edit these three lines (or set the variables on Render) and push.
const OFFICER = {
  name: process.env.GRIEVANCE_NAME || 'Rajesh K Keshavan',
  phone: process.env.GRIEVANCE_PHONE || '6364903360',
  email: process.env.GRIEVANCE_EMAIL || 'rajesh_keshavan@yahoo.com'
};
const STATUSES = ['OPEN', 'IN_PROGRESS', 'RESOLVED'];
const CATEGORIES = {
  customer: ['Driver behaviour', 'Fare or extra money', 'Safety', 'Alcohol or drugs', 'Ride cancelled or no-show', 'Payment or refund', 'Vehicle condition', 'App problem', 'Other'],
  driver: ['Customer behaviour', 'Payment not received', 'Subscription', 'Documents or verification', 'Account blocked', 'Safety', 'App problem', 'Other']
};

const refOf = (id) => 'BRG-' + String(id).padStart(6, '0');
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

function mountGrievance(app, { supabase, jwt, JWT_SECRET }) {
  const MAX_TEXT = 2000;
  const PER_HOUR = 5;
  const sent = new Map(); // "role:id" -> [timestamps] for a simple rate limit

  function who(req) {
    try {
      const tok = String((req.headers && req.headers.authorization) || '').replace(/^Bearer\s+/i, '').trim();
      const d = jwt.verify(tok, JWT_SECRET);
      if (d && d.customer_id) return { role: 'customer', id: String(d.customer_id), phone: d.phone || null };
      if (d && d.driver_id) return { role: 'driver', id: String(d.driver_id), phone: d.phone || null };
    } catch (e) { /* fall through */ }
    return null;
  }
  function recent(key) {
    const now = Date.now();
    const arr = (sent.get(key) || []).filter(t => now - t < 3600000);
    sent.set(key, arr);
    return arr;
  }
  const clean = (v, n) => String(v == null ? '' : v).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '').trim().slice(0, n);
  function dbError(res, e) {
    const m = String((e && e.message) || e || '');
    if (/grievance/i.test(m) && /(does not exist|schema cache|relation)/i.test(m)) {
      return res.status(503).json({ error: 'Grievances are not set up yet (run GRIEVANCE_SQL.txt in Supabase).' });
    }
    console.error('grievance', m);
    return res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
  async function lookup(role, id) {
    try {
      const r = await supabase.from(role === 'customer' ? 'customers' : 'drivers').select('name,phone')
        .eq(role === 'customer' ? 'customer_id' : 'driver_id', id).maybeSingle();
      return (r && r.data) || {};
    } catch (e) { return {}; }
  }
  const forUser = (g) => ({
    id: g.id, ref: refOf(g.id), category: g.category, details: g.details, ride_ref: g.ride_ref, status: g.status,
    reply: g.reply, created_at: g.created_at, updated_at: g.updated_at, resolved_at: g.resolved_at
  });

  // ------------------------------------------------------------------ public
  app.get('/grievance/officer', (req, res) => res.json({ officer: OFFICER, categories: CATEGORIES }));

  app.get('/grievance', (req, res) => {
    res.type('html').send(`<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>BanniRide - Grievance officer</title>
<style>body{font-family:system-ui,Arial,sans-serif;max-width:760px;margin:0 auto;padding:24px 18px 60px;line-height:1.6;color:#1a1a1a}h1{font-size:28px}h2{font-size:20px;margin-top:28px}.box{background:#fff8e1;border:2px solid #ffc629;border-radius:10px;padding:14px 18px}</style></head><body>
<h1>BanniRide grievance officer</h1>
<div class="box"><strong>${esc(OFFICER.name)}</strong><br>
Phone: <a href="tel:${esc(OFFICER.phone)}">${esc(OFFICER.phone)}</a><br>
Email: <a href="mailto:${esc(OFFICER.email)}">${esc(OFFICER.email)}</a></div>
<h2>How to make a complaint</h2>
<ol>
<li>Open the BanniRide or BanniRide Partner app, open the menu and tap <strong>Grievance</strong>.</li>
<li>Choose the type of complaint, tell us what happened and send it.</li>
<li>You get a complaint number starting with BRG. You can follow its status on the same page.</li>
</ol>
<p>You can also call or write to the grievance officer. In an emergency, call the police on <a href="tel:112">112</a>.</p>
<p><a href="/privacy-policy">Privacy Policy</a></p>
</body></html>`);
  });

  // ------------------------------------------------------------------ app side
  app.post('/grievance', async (req, res) => {
    try {
      if (!supabase) return res.status(500).json({ error: 'Database not configured' });
      const w = who(req);
      if (!w) return res.status(401).json({ error: 'Please log in again.' });
      const b = req.body || {};
      const category = clean(b.category, 60);
      const details = clean(b.details, MAX_TEXT);
      if (!CATEGORIES[w.role].includes(category)) return res.status(400).json({ error: 'Choose the type of complaint.' });
      if (details.length < 10) return res.status(400).json({ error: 'Please tell us a little more about what happened.' });
      const times = recent(w.role + ':' + w.id);
      if (times.length >= PER_HOUR) return res.status(429).json({ error: 'You have sent several complaints in the last hour. Please try again later, or call the grievance officer.' });

      const nm = await lookup(w.role, w.id);
      const ins = await supabase.from('grievances').insert({
        role: w.role, user_id: w.id, user_name: nm.name || null, user_phone: nm.phone || w.phone || null,
        category, details, ride_ref: clean(b.ride_ref, 120) || null, status: 'OPEN'
      }).select().single();
      if (ins.error) throw ins.error;
      times.push(Date.now());
      const ev = await supabase.from('grievance_events').insert({ grievance_id: ins.data.id, status: 'OPEN', note: 'Complaint received' });
      if (ev.error) console.error('grievance event', ev.error.message);
      res.json({ ok: true, grievance: forUser(ins.data) });
    } catch (e) { dbError(res, e); }
  });

  app.get('/grievance/mine', async (req, res) => {
    try {
      if (!supabase) return res.status(500).json({ error: 'Database not configured' });
      const w = who(req);
      if (!w) return res.status(401).json({ error: 'Please log in again.' });
      const q = await supabase.from('grievances').select('*').eq('role', w.role).eq('user_id', w.id).order('id', { ascending: false }).limit(50);
      if (q.error) throw q.error;
      res.json({ grievances: (q.data || []).map(forUser) });
    } catch (e) { dbError(res, e); }
  });

  // ------------------------------------------------------------------ admin side
  const idOf = (req) => (/^\d{1,15}$/.test(req.params.id) ? Number(req.params.id) : null);

  app.get('/admin/grievances', async (req, res) => {
    try {
      if (!supabase) return res.status(500).json({ error: 'Database not configured' });
      const q = await supabase.from('grievances').select('*').order('id', { ascending: false }).limit(1000);
      if (q.error) throw q.error;
      const c = await supabase.from('grievances').select('id', { count: 'exact', head: true }).eq('status', 'OPEN');
      if (c.error) throw c.error;
      res.json({ grievances: (q.data || []).map(g => ({ ...g, ref: refOf(g.id) })), open_total: c.count || 0 });
    } catch (e) { dbError(res, e); }
  });

  app.get('/admin/grievances/:id/history', async (req, res) => {
    try {
      const id = idOf(req);
      if (id == null) return res.status(400).json({ error: 'Bad complaint number' });
      const q = await supabase.from('grievance_events').select('status,note,created_at').eq('grievance_id', id).order('id', { ascending: true });
      if (q.error) throw q.error;
      res.json({ history: q.data || [] });
    } catch (e) { dbError(res, e); }
  });

  app.post('/admin/grievances/:id', async (req, res) => {
    try {
      const id = idOf(req);
      if (id == null) return res.status(400).json({ error: 'Bad complaint number' });
      const status = String((req.body || {}).status || '');
      if (!STATUSES.includes(status)) return res.status(400).json({ error: 'Bad status' });
      const reply = clean((req.body || {}).reply, MAX_TEXT);
      const old = await supabase.from('grievances').select('*').eq('id', id).maybeSingle();
      if (old.error) throw old.error;
      if (!old.data) return res.status(404).json({ error: 'Complaint not found' });
      if (status === 'RESOLVED' && !reply && !old.data.reply) return res.status(400).json({ error: 'Write what was done before marking it resolved. The person will see it in the app.' });
      const now = new Date().toISOString();
      const upd = await supabase.from('grievances').update({
        status, reply: reply || old.data.reply || null, updated_at: now,
        resolved_at: status === 'RESOLVED' ? (old.data.resolved_at || now) : null
      }).eq('id', id).select().single();
      if (upd.error) throw upd.error;
      if (status !== old.data.status || (reply && reply !== old.data.reply)) {
        const ev = await supabase.from('grievance_events').insert({ grievance_id: id, status, note: reply && reply !== old.data.reply ? reply : null });
        if (ev.error) throw ev.error;
      }
      res.json({ ok: true, grievance: { ...upd.data, ref: refOf(id) } });
    } catch (e) { dbError(res, e); }
  });

  console.log('✅ grievance routes mounted');
}

module.exports = mountGrievance;
module.exports.OFFICER = OFFICER;
