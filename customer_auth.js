// Customer signup / login / me routes for the UrbanRide customer app.
// Mounted from index.js:  require('./customer_auth')(app, { supabase, jwt, bcrypt, crypto, JWT_SECRET });

module.exports = function mountCustomerAuth(app, deps) {
  const { supabase, jwt, bcrypt, crypto, JWT_SECRET } = deps;

  // Basic brute-force guard: 5 wrong PINs per phone per 15 minutes (in memory)
  const fails = new Map();
  const WINDOW_MS = 15 * 60 * 1000;
  function tooManyFails(phone) {
    const rec = fails.get(phone);
    if (!rec) return false;
    if (Date.now() - rec.first > WINDOW_MS) { fails.delete(phone); return false; }
    return rec.count >= 5;
  }
  function noteFail(phone) {
    const rec = fails.get(phone);
    if (!rec || Date.now() - rec.first > WINDOW_MS) fails.set(phone, { count: 1, first: Date.now() });
    else rec.count += 1;
  }

  const clean = (c) => {
    if (!c) return c;
    const { pin_hash, ...rest } = c; // never send the PIN hash to the app
    return rest;
  };
  const makeToken = (c) => jwt.sign({ customer_id: c.customer_id, phone: c.phone, role: 'customer' }, JWT_SECRET, { expiresIn: '30d' });

  app.post('/customer/signup', async (req, res) => {
    try {
      if (!supabase) return res.status(500).json({ error: 'Database not configured' });
      const name = String((req.body || {}).name || '').trim();
      const phone = String((req.body || {}).phone || '').trim();
      const pin = String((req.body || {}).pin || '').trim();
      if (name.length < 2) return res.status(400).json({ error: 'Enter your name' });
      if (!/^\d{10}$/.test(phone)) return res.status(400).json({ error: 'Enter a 10 digit phone number' });
      if (!/^\d{4}$/.test(pin)) return res.status(400).json({ error: 'PIN must be 4 digits' });

      const { data: existing, error: e1 } = await supabase.from('customers').select('customer_id').eq('phone', phone).maybeSingle();
      if (e1) return res.status(500).json({ error: e1.message });
      if (existing) return res.status(409).json({ error: 'This phone number already has an account. Please log in.' });

      const pin_hash = await bcrypt.hash(pin, 10);
      const customer_id = 'CUS_' + crypto.randomBytes(3).toString('hex').toUpperCase();
      const { data, error } = await supabase.from('customers').insert({ customer_id, name, phone, pin_hash }).select().maybeSingle();
      if (error) return res.status(500).json({ error: error.message });
      res.json({ success: true, token: makeToken(data), customer: clean(data) });
    } catch (e) {
      console.error('customer/signup error', e);
      res.status(500).json({ error: e.message });
    }
  });

  app.post('/customer/login', async (req, res) => {
    try {
      if (!supabase) return res.status(500).json({ error: 'Database not configured' });
      const phone = String((req.body || {}).phone || '').trim();
      const pin = String((req.body || {}).pin || '').trim();
      if (!/^\d{10}$/.test(phone) || !/^\d{4}$/.test(pin)) return res.status(400).json({ error: 'Enter your 10 digit phone number and 4 digit PIN' });
      if (tooManyFails(phone)) return res.status(429).json({ error: 'Too many wrong attempts. Try again in 15 minutes.' });

      const { data: customer, error } = await supabase.from('customers').select('*').eq('phone', phone).maybeSingle();
      if (error) return res.status(500).json({ error: error.message });
      // same message for "no account" and "wrong PIN" so numbers cannot be probed
      const bad = () => { noteFail(phone); return res.status(401).json({ error: 'Wrong phone number or PIN. New here? Create an account.' }); };
      if (!customer || !customer.pin_hash) return bad();
      const ok = await bcrypt.compare(pin, customer.pin_hash);
      if (!ok) return bad();
      fails.delete(phone);
      res.json({ success: true, token: makeToken(customer), customer: clean(customer) });
    } catch (e) {
      console.error('customer/login error', e);
      res.status(500).json({ error: e.message });
    }
  });

  app.get('/customer/me', async (req, res) => {
    try {
      const hdr = (req.headers.authorization || '').replace('Bearer ', '').trim();
      let decoded;
      try { decoded = jwt.verify(hdr, JWT_SECRET); } catch (_) { return res.status(401).json({ error: 'Session expired. Please log in.' }); }
      if (!decoded || !decoded.customer_id) return res.status(401).json({ error: 'Not a customer session' });
      const { data, error } = await supabase.from('customers').select('*').eq('customer_id', decoded.customer_id).maybeSingle();
      if (error) return res.status(500).json({ error: error.message });
      if (!data) return res.status(401).json({ error: 'Account not found' });
      res.json({ success: true, customer: clean(data) });
    } catch (e) {
      res.status(500).json({ error: e.message });
    }
  });

  console.log('✅ customer_auth routes mounted');
};
