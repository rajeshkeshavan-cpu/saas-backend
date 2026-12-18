
// razorpay.js - FINAL CLEAN - Karnataka Zero Commission + 6 Plans + LIVE Debug
// Mounted from index.js: const razor = require('./razorpay'); razor(app, { supabase, redis, driverReg, io })

const crypto = require('crypto');
const Razorpay = require('razorpay');
const { createClient } = require('@supabase/supabase-js');

const supabase = process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_KEY
  ? createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY, { auth: { persistSession: false } })
  : null;

// 6 Plans - Karnataka Namma Yatri model - matches driver app V24
const PLANS = {
  AUTO_DAILY:   { id: 'AUTO_DAILY',   name: 'Auto Daily',   vehicle_type: 'AUTO', price: 25,  days: 1 },
  AUTO_WEEKLY:  { id: 'AUTO_WEEKLY',  name: 'Auto Weekly',  vehicle_type: 'AUTO', price: 150, days: 7 },
  AUTO_MONTHLY: { id: 'AUTO_MONTHLY', name: 'Auto Monthly', vehicle_type: 'AUTO', price: 599, days: 30 },
  TAXI_DAILY:   { id: 'TAXI_DAILY',   name: 'Taxi Daily',   vehicle_type: 'TAXI', price: 35,  days: 1 },
  TAXI_WEEKLY:  { id: 'TAXI_WEEKLY',  name: 'Taxi Weekly',  vehicle_type: 'TAXI', price: 199, days: 7 },
  TAXI_MONTHLY: { id: 'TAXI_MONTHLY', name: 'Taxi Monthly', vehicle_type: 'TAXI', price: 799, days: 30 },
  // Legacy aliases for old driver apps
  DAILY_AUTO:   { id: 'DAILY_AUTO',   name: 'Auto Daily',   vehicle_type: 'AUTO', price: 25,  days: 1 },
  DAILY_TAXI:   { id: 'DAILY_TAXI',   name: 'Taxi Daily',   vehicle_type: 'TAXI', price: 35,  days: 1 },
  MONTHLY_AUTO: { id: 'MONTHLY_AUTO', name: 'Auto Monthly', vehicle_type: 'AUTO', price: 600, days: 30 },
  MONTHLY_TAXI: { id: 'MONTHLY_TAXI', name: 'Taxi Monthly', vehicle_type: 'TAXI', price: 800, days: 30 },
  PER_RIDE:     { id: 'PER_RIDE',     name: 'Per Ride',     vehicle_type: 'ANY',  price: 5,   days: 0 },
};

let razorpay = null;
function getRazor() {
  if (razorpay) return razorpay;
  const key_id = process.env.RAZORPAY_KEY_ID;
  const key_secret = process.env.RAZORPAY_KEY_SECRET;
  if (!key_id || !key_secret) {
    console.log('⚠️ Razorpay keys not set');
    return null;
  }
  razorpay = new Razorpay({ key_id, key_secret });
  return razorpay;
}

const nowIso = () => new Date().toISOString();
const addDays = (d, days) => { const x = new Date(d); x.setDate(x.getDate() + days); return x; };

async function getWallet(driver_id) {
  if (!supabase) return null;
  const { data } = await supabase.from('driver_wallets').select('*').eq('driver_id', driver_id).maybeSingle();
  return data;
}
async function ensureWallet(driver_id, vehicle_type='AUTO') {
  if (!supabase) return null;
  let w = await getWallet(driver_id);
  if (w) return w;
  const nw = { driver_id, balance: 0, total_earnings: 0, total_rides: 0, subscription_due: 0, subscription_status: 'ACTIVE', current_plan: null, plan_expires_at: null, vehicle_type, last_payout_at: null, trial_rides_left: 3, created_at: nowIso(), updated_at: nowIso() };
  const { data } = await supabase.from('driver_wallets').insert(nw).select().maybeSingle();
  return data || nw;
}
async function addTxn(driver_id, ride_id, type, amount, balance_after, desc) {
  if (!supabase) return;
  await supabase.from('wallet_transactions').insert({ id: crypto.randomUUID(), driver_id, ride_id, type, amount, balance_after, description: desc, created_at: nowIso() });
}

function mount(app, ctx) {
  const { redis, driverReg } = ctx || {};

  async function driverFromReq(req) {
    try {
      const token = (req.headers.authorization || '').replace('Bearer ', '').trim();
      if (!token) return null;
      if (driverReg && driverReg.verifyDriverToken) return await driverReg.verifyDriverToken(token);
      const jwt = require('jsonwebtoken');
      const secret = process.env.JWT_SECRET || '';
      if (!secret) return null;
      return jwt.verify(token, secret);
    } catch(e){ return null; }
  }

  // --- Health ---
  app.get('/health/razorpay', (req,res)=>{
    const hasKey = !!(process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET);
    res.json({ configured: hasKey, key_id_present: !!process.env.RAZORPAY_KEY_ID, key_prefix: (process.env.RAZORPAY_KEY_ID||'').substring(0,8), mode: (process.env.RAZORPAY_KEY_ID||'').startsWith('rzp_live')?'LIVE': hasKey?'TEST':'MISSING_KEYS', plans: Object.keys(PLANS) });
  });

  // --- Rider: Create payment order (UPI direct) - FIXED for LIVE ---
  app.post('/rider/payment/order', async (req, res) => {
    const rz = getRazor();
    if (!rz) return res.status(500).json({ error: 'Razorpay not configured - check RAZORPAY_KEY_ID/SECRET' });
    try {
      const { ride_id, amount, customer_phone, driver_id } = req.body;
      if (!ride_id || !amount) return res.status(400).json({ error: 'ride_id and amount required', got: req.body });
      const amtPaise = Math.round(Number(amount) * 100);
      if (amtPaise < 100) return res.status(400).json({ error: 'Invalid amount min 1 INR', amtPaise });
      
      // Razorpay receipt max 40 chars - trim ride_id
      const receipt = `r_${Date.now()}`.substring(0,40);
      
      console.log(`Creating Razorpay order ride_id=${ride_id} amount=${amount} paise=${amtPaise} key=${(process.env.RAZORPAY_KEY_ID||'').substring(0,8)}`);
      
      const order = await rz.orders.create({
        amount: amtPaise,
        currency: 'INR',
        receipt,
        notes: { ride_id: String(ride_id).substring(0,30), driver_id: driver_id || '', customer_phone: customer_phone || '', govt_fare: 'Karnataka', zero_commission: 'true' }
      });

      console.log(`💳 Order created ${ride_id} ₹${amount} ${order.id}`);
      res.json({ success: true, order_id: order.id, id: order.id, amount, amount_paise: amtPaise, currency: 'INR', key_id: process.env.RAZORPAY_KEY_ID, ride_id });
    } catch (e) {
      const msg = e.error?.description || e.message || 'Razorpay error';
      console.log('❌ Razorpay order ERROR:', e.statusCode, msg, JSON.stringify(e.error||{}).substring(0,300));
      res.status(500).json({ error: msg, code: e.statusCode, details: e.error, key_prefix: (process.env.RAZORPAY_KEY_ID||'').substring(0,8) });
    }
  });

  // Rider: Verify
  app.post('/rider/payment/verify', async (req, res) => {
    try {
      const { razorpay_order_id, razorpay_payment_id, razorpay_signature, ride_id, driver_id, amount } = req.body;
      if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) return res.status(400).json({ error: 'Missing Razorpay fields' });
      const secret = process.env.RAZORPAY_KEY_SECRET || '';
      const generated = crypto.createHmac('sha256', secret).update(`${razorpay_order_id}|${razorpay_payment_id}`).digest('hex');
      if (generated !== razorpay_signature) return res.status(400).json({ error: 'Invalid signature' });
      // Never trust the amount or driver sent by the app: read them from the order Razorpay holds, and credit each payment once.
      const rz = getRazor();
      let paid = 0, drv = null;
      try {
        const od = await rz.orders.fetch(razorpay_order_id);
        paid = Number(od.amount || 0) / 100;
        drv = (od.notes && od.notes.driver_id) || null;
      } catch (e) { return res.status(502).json({ error: 'Could not confirm the order with Razorpay' }); }
      if (supabase && drv && paid > 0) {
        const dup = await supabase.from('wallet_transactions').select('id').eq('driver_id', drv).ilike('description', '%' + razorpay_payment_id + '%').limit(1);
        if (dup.data && dup.data.length) return res.json({ success: true, verified: true, ride_id, driver_id: drv, amount: paid, already_recorded: true });
        const wallet = await ensureWallet(drv);
        const newBalance = Number(wallet.balance || 0) + paid;
        const newEarnings = Number(wallet.total_earnings || 0) + paid;
        const newRides = Number(wallet.total_rides || 0) + 1;
        await supabase.from('driver_wallets').update({ balance: newBalance, total_earnings: newEarnings, total_rides: newRides, updated_at: nowIso() }).eq('driver_id', drv);
        await addTxn(drv, ride_id, 'EARNING', paid, newBalance, `Ride ${ride_id} ₹${paid} via Razorpay UPI (${razorpay_payment_id})`);
        try { await supabase.from('rides').update({ payment_status: 'PAID', payment_id: razorpay_payment_id, paid_at: nowIso() }).eq('ride_id', ride_id); } catch(_){}
      }
      res.json({ success: true, verified: true, ride_id, driver_id: drv, amount: paid });
    } catch (e) {
      console.log('Verify error', e.message);
      res.status(500).json({ error: e.message });
    }
  });

  // SWITCHED OFF: the driver app buys plans through /razorpay/create-order + /driver/subscription/activate (index.js),
  // which checks the real payment, the plan price and one-use-per-payment. The routes that used to be here let a
  // Rs 1 payment be claimed as any plan, and the plan never expired, so they now just answer 410.
  const gone = (req, res) => res.status(410).json({ error: 'This payment route is no longer available. Please update the app.' });
  app.post('/driver/subscription/order', gone);
  app.post('/driver/subscription/razorpay/order', gone);
  app.post('/driver/subscription/razorpay/verify', gone);
  app.post('/driver/wallet/recharge/order', gone);

  console.log('💳 razorpay.js mounted - rider pay routes; legacy driver subscription routes are switched off');
}

module.exports = mount;
