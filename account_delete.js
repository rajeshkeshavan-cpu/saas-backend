// account_delete.js - in-app "Delete account" for the customer app and the driver app.
// Mounted from index.js (after customer_accounts):
//   require('./account_delete')(app, { supabase, jwt, JWT_SECRET, crypto });
// DELETE /customer/account   (Authorization: Bearer <customer token>)
// DELETE /driver/account     (Authorization: Bearer <driver token>)
// The row is deleted. If the database refuses (linked records), the account is anonymised instead:
// name/phone/PIN are wiped so the person can no longer log in and their phone number is free to sign up again.

module.exports = function mountAccountDelete(app, { supabase, jwt, JWT_SECRET, crypto, papers }) {
  const BUCKET = process.env.DRIVER_DOCS_BUCKET || 'driver-docs';

  function tokenOf(req) { return String((req.headers && req.headers.authorization) || '').replace(/^Bearer\s+/i, '').trim(); }
  function decode(req) { try { return jwt.verify(tokenOf(req), JWT_SECRET); } catch (e) { return null; } }

  async function removeAccount(table, idcol, id, phone) {
    const del = await supabase.from(table).delete().eq(idcol, id);
    if (!del.error) return 'deleted';
    const junk = crypto.randomBytes(16).toString('hex');
    const patch = { name: 'Deleted user', phone: 'deleted-' + id, pin_hash: 'x' + junk };
    if (table === 'drivers') { patch.status = 'DELETED'; patch.upi_id = null; patch.updated_at = new Date().toISOString(); }
    const upd = await supabase.from(table).update(patch).eq(idcol, id);
    if (upd.error) throw new Error(upd.error.message);
    return 'anonymised';
  }
  async function dropResets(role, phone) {
    try { await supabase.from('pin_resets').delete().eq('role', role).eq('phone', phone); } catch (e) {}
  }

  // finished complaints are kept as a record, without the person's name and phone; open ones stay as they are until resolved
  async function dropGrievanceNames(role, id) {
    try { await supabase.from('grievances').update({ user_name: 'Deleted user', user_phone: null }).eq('role', role).eq('user_id', String(id)).eq('status', 'RESOLVED'); } catch (e) {}
  }

  app.delete('/customer/account', async (req, res) => {
    try {
      if (!supabase) return res.status(500).json({ error: 'Database not configured' });
      const d = decode(req);
      if (!d || !d.customer_id) return res.status(401).json({ error: 'Please log in again.' });
      const q = await supabase.from('customers').select('customer_id,phone').eq('customer_id', d.customer_id).maybeSingle();
      if (q.error) return res.status(500).json({ error: q.error.message });
      if (!q.data) return res.status(404).json({ error: 'Account not found' });
      const how = await removeAccount('customers', 'customer_id', q.data.customer_id, q.data.phone);
      await dropResets('customer', q.data.phone);
      await dropGrievanceNames('customer', q.data.customer_id);
      console.log(`ACCOUNT-DELETE customer ${q.data.customer_id} (${how})`);
      res.json({ success: true, result: how });
    } catch (e) { console.error('customer/account delete', e); res.status(500).json({ error: e.message }); }
  });

  app.delete('/driver/account', async (req, res) => {
    try {
      if (!supabase) return res.status(500).json({ error: 'Database not configured' });
      const d = decode(req);
      if (!d || !d.driver_id) return res.status(401).json({ error: 'Please log in again.' });
      const q = await supabase.from('drivers').select('driver_id,phone').eq('driver_id', d.driver_id).maybeSingle();
      if (q.error) return res.status(500).json({ error: q.error.message });
      if (!q.data) return res.status(404).json({ error: 'Account not found' });
      const id = q.data.driver_id;
      // documents: remove the files, then the rows
      try {
        const docs = await supabase.from('driver_documents').select('storage_path').eq('driver_id', id);
        const paths = ((docs && docs.data) || []).map(x => x.storage_path).filter(Boolean);
        if (paths.length) await supabase.storage.from(BUCKET).remove(paths);
        await supabase.from('driver_documents').delete().eq('driver_id', id);
        if (papers) await papers.removeAll(id);
      } catch (e) { console.error('driver docs cleanup', e.message); }
      const how = await removeAccount('drivers', 'driver_id', id, q.data.phone);
      await dropResets('driver', q.data.phone);
      await dropGrievanceNames('driver', id);
      try { if (global.onlineDrivers) delete global.onlineDrivers[id]; } catch (e) {}
      console.log(`ACCOUNT-DELETE driver ${id} (${how})`);
      res.json({ success: true, result: how });
    } catch (e) { console.error('driver/account delete', e); res.status(500).json({ error: e.message }); }
  });

  console.log('✅ account_delete routes mounted');
};
