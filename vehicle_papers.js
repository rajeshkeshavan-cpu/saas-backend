// vehicle_papers.js - driving licence, permit, insurance, pollution (PUC) and fitness, each with an expiry date.
// Mounted from index.js. Needs one table - run VEHICLE_PAPERS_SQL.txt, then LICENCE_PERMIT_SQL.txt, once in the Supabase SQL editor.
//
// VEHICLE_PAPERS_FROM on Render (example: 2027-02-01) is the date from which these papers are compulsory.
//   Not set       -> drivers can upload them, nobody is blocked.
//   Date in future -> drivers are reminded, nobody is blocked yet.
//   Date reached  -> a driver without a valid approved paper cannot go online, submit or be approved.
//
// Driver:  GET  /driver/vehicle-papers
//          POST /driver/vehicle-papers            multipart: file, doc_type, expiry_date (YYYY-MM-DD)
//                                                 LICENCE and PERMIT: no file needed when their photos are already in Documents
// Admin:   POST /admin/v2/papers/:id              { status: APPROVED | REJECTED, expiry_date?, note? }

const TYPES = ['LICENCE', 'PERMIT', 'INSURANCE', 'PUC', 'FITNESS'];
const LABELS = { LICENCE: 'Driving licence', PERMIT: 'Vehicle permit', INSURANCE: 'Vehicle insurance', PUC: 'Pollution certificate (PUC)', FITNESS: 'Fitness certificate' };
const HINTS = { LICENCE: 'Photo of the side with the validity date. If it shows a Transport (TR) date, use that one.', PERMIT: 'Photo of the page with the "valid till" date.' };
// These two are photographed once, in the Documents page. Only the expiry date is added to them here (no second photo).
const IN_DOCS = { LICENCE: ['DL_FRONT', 'DL_BACK'], PERMIT: ['PERMIT'] };
const isLink = (p) => String(p || '').startsWith('doc:'); // storage_path of a date-only row; there is no file of its own
const WARN_DAYS = 15;

module.exports = function mountVehiclePapers(app, { supabase, jwt, JWT_SECRET, upload, isAdminReq, ensureBucket }) {
  const BUCKET = process.env.DRIVER_DOCS_BUCKET || 'driver-docs';
  const cache = new Map(); // driver_id -> { at, value }

  // dates are compared as YYYY-MM-DD in Indian time
  const today = () => new Date(Date.now() + 5.5 * 3600000).toISOString().slice(0, 10);
  const daysLeft = (d) => Math.round((Date.parse(d + 'T00:00:00Z') - Date.parse(today() + 'T00:00:00Z')) / 86400000);
  const nice = (d) => new Date(d + 'T00:00:00Z').toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
  function okDate(s) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(s || ''))) return false;
    const t = new Date(s + 'T00:00:00Z');
    return !isNaN(t) && t.toISOString().slice(0, 10) === s;
  }
  const from = () => { const f = String(process.env.VEHICLE_PAPERS_FROM || '').trim(); return okDate(f) ? f : null; };
  const enforced = () => { const f = from(); return !!f && today() >= f; };

  function dbError(res, e) {
    const m = String((e && e.message) || e || '');
    if (/doc_type_check/i.test(m)) return res.status(503).json({ error: 'Licence and permit are not set up yet (run LICENCE_PERMIT_SQL.txt in Supabase).' });
    if (/vehicle_papers/i.test(m) && /(does not exist|schema cache|relation)/i.test(m)) {
      return res.status(503).json({ error: 'Vehicle papers are not set up yet (run VEHICLE_PAPERS_SQL.txt in Supabase).' });
    }
    console.error('vehicle_papers', m);
    return res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }

  function ownId(req) {
    try {
      const d = jwt.verify(String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim(), JWT_SECRET);
      return d && d.driver_id ? String(d.driver_id) : null;
    } catch (e) { return null; }
  }

  // rows of one driver (newest first) -> one summary per paper
  function summarise(rows) {
    return TYPES.map((type) => {
      const mine = rows.filter((r) => r.doc_type === type);
      const good = mine.filter((r) => r.status === 'APPROVED').sort((a, b) => String(b.expiry_date).localeCompare(String(a.expiry_date)))[0] || null;
      const waiting = mine.find((r) => r.status === 'UNDER_REVIEW') || null;
      const newest = mine[0] || null;
      const left = good ? daysLeft(good.expiry_date) : null;
      const valid = !!good && left >= 0;
      return {
        doc_type: type, label: LABELS[type], hint: HINTS[type] || null, in_documents: !!IN_DOCS[type], valid, expired: !!good && left < 0,
        expiry_date: good ? good.expiry_date : null, days_left: left,
        expiring: valid && left <= WARN_DAYS,
        waiting: waiting ? { id: waiting.id, expiry_date: waiting.expiry_date, uploaded_at: waiting.uploaded_at } : null,
        rejected: newest && newest.status === 'REJECTED' ? (newest.note || 'Not accepted') : null,
        show: waiting || good || newest
      };
    });
  }

  async function rowsFor(ids) {
    const r = await supabase.from('vehicle_papers').select('*').in('driver_id', ids).order('id', { ascending: false });
    if (r.error) throw r.error;
    return r.data || [];
  }

  // what the app should tell the driver before going online
  function compliance(list) {
    const issues = [], warnings = [], f = from(), must = enforced();
    for (const p of list) {
      if (!p.valid) {
        const why = p.waiting ? 'is waiting for admin approval' : (p.expired ? 'expired on ' + nice(p.expiry_date) : (p.rejected ? 'was not accepted: ' + p.rejected : (IN_DOCS[p.doc_type] ? 'has no expiry date yet' : 'is not uploaded')));
        if (must) issues.push(p.label + ' ' + why + (p.waiting ? '' : (p.in_documents ? '. Open Menu > Documents.' : '. Open Menu > Documents > Vehicle papers.')));
        else if (f && !p.waiting) warnings.push(p.label + ' ' + why + '. It is compulsory from ' + nice(f) + '.');
      } else if (p.expiring && !p.waiting) {
        warnings.push(p.label + (p.days_left === 0 ? ' expires today' : ' expires in ' + p.days_left + (p.days_left === 1 ? ' day' : ' days')) + '. Upload the new one now.');
      }
    }
    return { ok: issues.length === 0, issues, warnings };
  }

  // If the check itself fails the driver is not thrown offline (same rule as the "verified" check).
  async function check(driverId) {
    const hit = cache.get(driverId);
    if (hit && Date.now() - hit.at < 60000) return hit.value;
    try {
      const value = compliance(summarise(await rowsFor([driverId])));
      cache.set(driverId, { at: Date.now(), value });
      return value;
    } catch (e) { return { ok: true, issues: [], warnings: [] }; }
  }

  async function sign(paths) {
    const out = {};
    const list = [...new Set(paths.filter((p) => p && !isLink(p)))];
    if (!list.length) return out;
    const r = await supabase.storage.from(BUCKET).createSignedUrls(list, 3600);
    (r.data || []).forEach((x) => { if (x && x.signedUrl && !x.error) out[x.path] = x.signedUrl; });
    return out;
  }

  // ------------------------------------------------------------------ driver
  app.get('/driver/vehicle-papers', async (req, res) => {
    try {
      if (!supabase) return res.status(500).json({ error: 'Database not configured' });
      const id = ownId(req);
      if (!id) return res.status(401).json({ error: 'Please log in again.' });
      const list = summarise(await rowsFor([id]));
      const urls = await sign(list.map((p) => p.show && p.show.storage_path));
      res.json({ required_from: from(), required_now: enforced(), papers: list.map(({ show, ...p }) => ({ ...p, url: show ? urls[show.storage_path] || null : null })) });
    } catch (e) { dbError(res, e); }
  });

  app.post('/driver/vehicle-papers', (req, res) => {
    const id = ownId(req); // before reading the file, so strangers cannot make the server store anything
    if (!id) return res.status(401).json({ error: 'Please log in again.' });
    upload.single('file')(req, res, async (err) => {
      try {
        if (err) return res.status(400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? 'The photo is too big (10 MB is the limit).' : err.message });
        if (!supabase) return res.status(500).json({ error: 'Database not configured' });
        const type = String((req.body || {}).doc_type || '').toUpperCase();
        const expiry = String((req.body || {}).expiry_date || '').trim();
        if (!TYPES.includes(type)) return res.status(400).json({ error: 'Unknown document' });
        const hasFile = !!(req.file && req.file.buffer && req.file.buffer.length);
        if (!hasFile && !IN_DOCS[type]) return res.status(400).json({ error: 'Take or choose a photo first' });
        if (!okDate(expiry)) return res.status(400).json({ error: 'Choose the expiry date printed on the document' });
        if (expiry < today()) return res.status(400).json({ error: 'This document has already expired. Upload the renewed one.' });
        const b = hasFile ? req.file.buffer : Buffer.alloc(0);
        const png = b[0] === 0x89 && b[1] === 0x50, jpg = b[0] === 0xff && b[1] === 0xd8, webp = b.slice(0, 4).toString() === 'RIFF' && b.slice(8, 12).toString() === 'WEBP';
        if (hasFile && !png && !jpg && !webp) return res.status(400).json({ error: 'Upload a photo (JPG or PNG)' });
        const dr = await supabase.from('drivers').select('driver_id').eq('driver_id', id).maybeSingle();
        if (dr.error) throw dr.error;
        if (!dr.data) return res.status(401).json({ error: 'Please log in again.' });

        if (!hasFile) {
          const q = await supabase.from('driver_documents').select('doc_type,storage_path').eq('driver_id', id).in('doc_type', IN_DOCS[type]);
          if (q.error) throw q.error;
          const have = new Set((q.data || []).filter((d) => d.storage_path && !String(d.storage_path).startsWith('local://')).map((d) => d.doc_type));
          if (IN_DOCS[type].some((t) => !have.has(t))) return res.status(400).json({ error: type === 'LICENCE' ? 'Take the front and back photos of your licence first.' : 'Take the photo of your permit first.' });
        }
        const path = !hasFile ? 'doc:' + type : `${id}/${type}/${Date.now()}.${png ? 'png' : (webp ? 'webp' : 'jpg')}`;
        const opt = { contentType: png ? 'image/png' : (webp ? 'image/webp' : 'image/jpeg'), upsert: false };
        let up = hasFile ? await supabase.storage.from(BUCKET).upload(path, b, opt) : {};
        if (up.error) { await ensureBucket(); up = await supabase.storage.from(BUCKET).upload(path, b, opt); }
        if (up.error) return res.status(500).json({ error: 'The photo could not be saved. Please try again.' });
        const old = await supabase.from('vehicle_papers').select('id,storage_path').eq('driver_id', id).eq('doc_type', type).eq('status', 'UNDER_REVIEW');
        const ins = await supabase.from('vehicle_papers').insert({ driver_id: id, doc_type: type, storage_path: path, expiry_date: expiry, status: 'UNDER_REVIEW' });
        if (ins.error) { if (hasFile) try { await supabase.storage.from(BUCKET).remove([path]); } catch (e) {} throw ins.error; }
        // a newer upload replaces one that was still waiting; the approved paper stays valid until the new one is approved
        for (const o of old.data || []) {
          await supabase.from('vehicle_papers').delete().eq('id', o.id);
          if (!isLink(o.storage_path)) try { await supabase.storage.from(BUCKET).remove([o.storage_path]); } catch (e) {}
        }
        cache.delete(id);
        res.json({ ok: true, message: LABELS[type] + (hasFile ? ' uploaded.' : ' expiry date saved.') + ' The admin will check it.' });
      } catch (e) { dbError(res, e); }
    });
  });

  // ------------------------------------------------------------------ admin
  app.post('/admin/v2/papers/:id', async (req, res) => {
    try {
      if (!isAdminReq(req)) return res.status(401).json({ error: 'Wrong admin secret' });
      if (!/^\d{1,15}$/.test(req.params.id)) return res.status(400).json({ error: 'Bad document' });
      const b = req.body || {}, status = String(b.status || '');
      if (!['APPROVED', 'REJECTED'].includes(status)) return res.status(400).json({ error: 'Bad status' });
      const patch = { status, reviewed_at: new Date().toISOString(), note: null };
      if (status === 'APPROVED') {
        if (!okDate(b.expiry_date)) return res.status(400).json({ error: 'Enter the expiry date printed on the document' });
        if (b.expiry_date < today()) return res.status(400).json({ error: 'That date has passed. Reject it and ask for the renewed document.' });
        patch.expiry_date = b.expiry_date;
      } else {
        patch.note = String(b.note || '').trim().slice(0, 300) || 'Photo not clear. Please upload again.';
      }
      const u = await supabase.from('vehicle_papers').update(patch).eq('id', Number(req.params.id)).select().maybeSingle();
      if (u.error) throw u.error;
      if (!u.data) return res.status(404).json({ error: 'Not found. The driver may have uploaded a newer one - press Refresh.' });
      cache.delete(u.data.driver_id);
      res.json({ ok: true });
    } catch (e) { dbError(res, e); }
  });

  // used by admin_docs.js: { driver_id: [ paper summaries with a photo link ] }
  async function forAdmin(ids) {
    const out = {};
    if (!ids.length) return out;
    const rows = await rowsFor(ids);
    const byId = {};
    rows.forEach((r) => (byId[r.driver_id] = byId[r.driver_id] || []).push(r));
    ids.forEach((id) => { out[id] = summarise(byId[id] || []); });
    const urls = await sign([].concat(...Object.values(out)).map((p) => p.show && p.show.storage_path));
    for (const id of ids) {
      out[id] = out[id].map(({ show, ...p }) => ({ ...p, id: show ? show.id : null, row_status: show ? show.status : null, row_expiry: show ? show.expiry_date : null, url: show ? urls[show.storage_path] || null : null }));
    }
    return out;
  }

  // papers that are compulsory now and missing. "uploaded" also accepts one that is waiting for approval.
  async function missing(driverId, uploadedIsEnough) {
    if (!enforced()) return [];
    return summarise(await rowsFor([driverId])).filter((p) => !p.valid && !(uploadedIsEnough && p.waiting)).map((p) => p.label + (p.in_documents ? ' expiry date' : ''));
  }

  async function removeAll(driverId) {
    const r = await supabase.from('vehicle_papers').select('storage_path').eq('driver_id', driverId);
    const paths = ((r && r.data) || []).map((x) => x.storage_path).filter((p) => p && !isLink(p));
    if (paths.length) await supabase.storage.from(BUCKET).remove(paths);
    await supabase.from('vehicle_papers').delete().eq('driver_id', driverId);
    cache.delete(driverId);
  }

  console.log('✅ vehicle_papers mounted, compulsory from: ' + (from() || 'not set'));
  return { check, forAdmin, missing, removeAll, required: () => ({ from: from(), now: enforced() }) };
};
