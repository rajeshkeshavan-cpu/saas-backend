// support_chat.js - customer-care chat between the apps and the admin (/admin-v95 -> Support tab).
// Mounted from index.js:
//   try { require('./support_chat')(app, { supabase, jwt, JWT_SECRET }); } catch (e) { console.log('support_chat not mounted:', e.message); }
// Needs two tables - run SUPPORT_CHAT_SQL.txt once in the Supabase SQL editor.
//
// App side (Authorization: Bearer <customer or driver token>):
//   POST /support/message   { text, topic?, ride_id? }
//   GET  /support/messages  -> { thread, messages }   (also marks the admin's replies as read)
//   GET  /support/unread    -> { unread }
// Admin side (the /admin gate in index.js already requires x-admin-secret):
//   GET  /admin/support/threads
//   GET  /admin/support/thread/:role/:id
//   POST /admin/support/thread/:role/:id/reply   { text }
//   POST /admin/support/thread/:role/:id/close

module.exports = function mountSupportChat(app, { supabase, jwt, JWT_SECRET }) {
  const MAX_TEXT = 1000;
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
  function tooFast(key) {
    const now = Date.now();
    const arr = (sent.get(key) || []).filter(t => now - t < 60000);
    if (arr.length >= 12) { sent.set(key, arr); return true; }
    arr.push(now); sent.set(key, arr); return false;
  }
  const clean = (v, n) => String(v == null ? '' : v).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '').trim().slice(0, n);
  function dbError(res, e) {
    const m = String((e && e.message) || e || '');
    if (/support_(messages|threads)/i.test(m) && /(does not exist|schema cache|relation)/i.test(m)) {
      return res.status(503).json({ error: 'Support chat is not set up yet (run SUPPORT_CHAT_SQL.txt in Supabase).' });
    }
    console.error('support_chat', m);
    return res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }

  async function lookupName(role, id) {
    try {
      const t = role === 'customer' ? 'customers' : 'drivers';
      const c = role === 'customer' ? 'customer_id' : 'driver_id';
      const r = await supabase.from(t).select('name,phone').eq(c, id).maybeSingle();
      return (r && r.data) || {};
    } catch (e) { return {}; }
  }

  async function getThread(role, id) {
    const r = await supabase.from('support_threads').select('*').eq('role', role).eq('user_id', id).maybeSingle();
    if (r.error) throw r.error;
    return r.data || null;
  }

  // ------------------------------------------------------------------ app side
  app.post('/support/message', async (req, res) => {
    try {
      if (!supabase) return res.status(500).json({ error: 'Database not configured' });
      const w = who(req);
      if (!w) return res.status(401).json({ error: 'Please log in again.' });
      const text = clean((req.body || {}).text, MAX_TEXT);
      if (!text) return res.status(400).json({ error: 'Type a message first.' });
      if (tooFast(w.role + ':' + w.id)) return res.status(429).json({ error: 'Too many messages. Please wait a minute.' });
      const topic = clean((req.body || {}).topic, 60) || null;
      const rideId = clean((req.body || {}).ride_id, 60) || null;

      let th = await getThread(w.role, w.id);
      const now = new Date().toISOString();
      if (!th) {
        const nm = await lookupName(w.role, w.id);
        const ins = await supabase.from('support_threads').insert({
          role: w.role, user_id: w.id, user_name: nm.name || null, user_phone: nm.phone || w.phone || null,
          status: 'OPEN', last_text: text, last_sender: 'user', last_at: now, unread_admin: 1, unread_user: 0, last_ride_id: rideId
        });
        if (ins.error) throw ins.error;
      } else {
        const upd = await supabase.from('support_threads').update({
          status: 'OPEN', last_text: text, last_sender: 'user', last_at: now,
          unread_admin: (Number(th.unread_admin) || 0) + 1, last_ride_id: rideId || th.last_ride_id || null
        }).eq('role', w.role).eq('user_id', w.id);
        if (upd.error) throw upd.error;
      }
      const m = await supabase.from('support_messages').insert({
        role: w.role, user_id: w.id, sender: 'user', text, topic, ride_id: rideId
      }).select().maybeSingle();
      if (m.error) throw m.error;
      res.json({ ok: true, message: m.data });
    } catch (e) { dbError(res, e); }
  });

  app.get('/support/messages', async (req, res) => {
    try {
      if (!supabase) return res.status(500).json({ error: 'Database not configured' });
      const w = who(req);
      if (!w) return res.status(401).json({ error: 'Please log in again.' });
      const q = await supabase.from('support_messages').select('id,sender,text,topic,ride_id,created_at')
        .eq('role', w.role).eq('user_id', w.id).order('id', { ascending: false }).limit(100);
      if (q.error) throw q.error;
      const th = await getThread(w.role, w.id);
      if (th && Number(th.unread_user) > 0) {
        await supabase.from('support_threads').update({ unread_user: 0 }).eq('role', w.role).eq('user_id', w.id);
      }
      res.json({ thread: th ? { status: th.status } : null, messages: (q.data || []).reverse() });
    } catch (e) { dbError(res, e); }
  });

  app.get('/support/unread', async (req, res) => {
    try {
      if (!supabase) return res.json({ unread: 0 });
      const w = who(req);
      if (!w) return res.status(401).json({ error: 'Please log in again.' });
      const th = await getThread(w.role, w.id);
      res.json({ unread: th ? (Number(th.unread_user) || 0) : 0 });
    } catch (e) { res.json({ unread: 0 }); } // a missing table must never break the app
  });

  // ------------------------------------------------------------------ admin side
  const okRole = (r) => r === 'customer' || r === 'driver';

  app.get('/admin/support/threads', async (req, res) => {
    try {
      if (!supabase) return res.status(500).json({ error: 'Database not configured' });
      const q = await supabase.from('support_threads').select('*').order('last_at', { ascending: false }).limit(200);
      if (q.error) throw q.error;
      const rows = q.data || [];
      rows.sort((a, b) => ((b.status === 'OPEN') - (a.status === 'OPEN')) || String(b.last_at).localeCompare(String(a.last_at)));
      res.json({ threads: rows, unread_total: rows.reduce((n, t) => n + (Number(t.unread_admin) || 0), 0) });
    } catch (e) { dbError(res, e); }
  });

  app.get('/admin/support/thread/:role/:id', async (req, res) => {
    try {
      const { role, id } = req.params;
      if (!okRole(role)) return res.status(400).json({ error: 'Bad role' });
      const q = await supabase.from('support_messages').select('id,sender,text,topic,ride_id,created_at')
        .eq('role', role).eq('user_id', id).order('id', { ascending: false }).limit(200);
      if (q.error) throw q.error;
      await supabase.from('support_threads').update({ unread_admin: 0 }).eq('role', role).eq('user_id', id);
      const th = await getThread(role, id);
      res.json({ thread: th, messages: (q.data || []).reverse() });
    } catch (e) { dbError(res, e); }
  });

  app.post('/admin/support/thread/:role/:id/reply', async (req, res) => {
    try {
      const { role, id } = req.params;
      if (!okRole(role)) return res.status(400).json({ error: 'Bad role' });
      const text = clean((req.body || {}).text, MAX_TEXT);
      if (!text) return res.status(400).json({ error: 'Type a reply first.' });
      const th = await getThread(role, id);
      if (!th) return res.status(404).json({ error: 'Conversation not found' });
      const m = await supabase.from('support_messages').insert({ role, user_id: id, sender: 'admin', text }).select().maybeSingle();
      if (m.error) throw m.error;
      const upd = await supabase.from('support_threads').update({
        last_text: text, last_sender: 'admin', last_at: new Date().toISOString(),
        unread_user: (Number(th.unread_user) || 0) + 1, unread_admin: 0
      }).eq('role', role).eq('user_id', id);
      if (upd.error) throw upd.error;
      res.json({ ok: true, message: m.data });
    } catch (e) { dbError(res, e); }
  });

  app.post('/admin/support/thread/:role/:id/close', async (req, res) => {
    try {
      const { role, id } = req.params;
      if (!okRole(role)) return res.status(400).json({ error: 'Bad role' });
      const upd = await supabase.from('support_threads').update({ status: 'CLOSED', unread_admin: 0 }).eq('role', role).eq('user_id', id);
      if (upd.error) throw upd.error;
      res.json({ ok: true });
    } catch (e) { dbError(res, e); }
  });

  console.log('✅ support_chat routes mounted');
};
