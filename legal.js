// legal.js - Terms & Conditions pages and the record of who accepted them.
// Mounted from index.js. Needs one table - run TERMS_SQL.txt once in the Supabase SQL editor.
//
//   GET  /terms          customer terms      GET /terms/driver   driver terms      (public pages)
//   GET  /legal/status   has this person accepted the current terms?   (app login needed)
//   POST /legal/accept   { version?, app_version? }                    (app login needed)
//
// TO CHANGE THE NAME everywhere on these pages: edit BRAND below.
// TO CHANGE THE WORDING: edit the text. If the change is important, also change VERSION, and everybody is asked to accept again.

const { OFFICER } = require('./grievance');
const BRAND = 'BanniRide';
const OPERATOR = 'Rajesh Keshavan, Bangalore, Karnataka, India';
const VERSION = '2027-01-01';
const DATE_TEXT = '1 January 2027';

module.exports = function mountLegal(app, { supabase, jwt, JWT_SECRET }) {
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const email = () => String(process.env.SUPPORT_EMAIL || '').trim();

  function shell(title, who, body) {
    const mail = email();
    return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${BRAND} - ${title}</title>
<style>
 body{font-family:system-ui,Arial,sans-serif;max-width:820px;margin:0 auto;padding:24px 18px 60px;line-height:1.6;color:#1a1a1a}
 h1{font-size:28px;margin-bottom:4px} h2{font-size:20px;margin-top:30px} .muted{color:#666;font-size:14px} li{margin-bottom:6px}
</style></head><body>
<h1>${title}</h1>
<p class="muted">${who} &middot; Version ${VERSION} &middot; Last updated: ${DATE_TEXT}</p>
${body}
<h2>Complaints and contact</h2>
<p>Use <strong>Help &amp; Support</strong> or <strong>Grievance</strong> in the app menu, or contact our grievance officer:</p>
<p>${esc(OFFICER.name)}<br>Phone: ${esc(OFFICER.phone)}<br>Email: <a href="mailto:${esc(OFFICER.email)}">${esc(OFFICER.email)}</a></p>
${mail ? `<p>Customer care: <a href="mailto:${esc(mail)}">${esc(mail)}</a></p>` : ''}
<p class="muted">See also our <a href="/privacy-policy">Privacy Policy</a>.</p>
</body></html>`;
  }

  const common = `
<h2>Changes to these terms</h2>
<p>We may update these terms. The latest version is always on this page. If a change is important, the app will ask you to accept it before you continue.</p>
<h2>Law</h2>
<p>Indian law applies. Disputes that cannot be settled through our grievance officer go to the courts in Bengaluru, Karnataka. This does not take away any right you have under consumer protection or other law, including the right to go to a consumer commission.</p>`;

  const customer = () => shell('Terms &amp; Conditions', `${BRAND} customer app`, `
<p>The ${BRAND} app is operated by ${esc(OPERATOR)} ("we", "us"). By ticking the box in the app and using it, you agree to these terms.</p>
<h2>1. What ${BRAND} does</h2>
<p>${BRAND} connects people who need a ride with auto and taxi drivers. The ride itself is provided by the driver, who is independent and not our employee. We check drivers' documents before they can accept rides, but we do not own or drive the vehicles.</p>
<h2>2. Who can use it</h2>
<ul>
<li>You must be 18 or older to have an account.</li>
<li>Give your correct name and phone number, and keep your PIN private. You are responsible for bookings made from your account.</li>
<li>If you book for someone else, make sure they agree, and share the trip PIN and these terms with them.</li>
</ul>
<h2>3. Where it works</h2>
<p>For now, the service is available only in Karnataka. Pickup and drop must both be in the state.</p>
<h2>4. Fares and payment</h2>
<ul>
<li>Fares follow the rates notified by the Karnataka government, including the night rate. There is no surge pricing in rain or at peak hours.</li>
<li>The fare is shown before you book. If you choose to add an extra amount to find a driver faster, the new total is shown to you. It is always your choice.</li>
<li>You pay the driver directly, by cash or UPI, at the end of the ride. We do not hold this money. Check the amount and the name before you pay by UPI.</li>
<li>Tolls, parking and airport charges, where they apply, are paid by the passenger.</li>
</ul>
<h2>5. Booking and cancelling</h2>
<ul>
<li>A booking is confirmed only when a driver accepts it. We cannot promise that a driver will be available.</li>
<li>Give the trip PIN to the driver only after you have checked the vehicle number and the driver.</li>
<li>You can cancel before the ride starts. There is no cancellation charge at present. Repeated cancelling after a driver has accepted may lead to your account being limited.</li>
</ul>
<h2>6. Safety and behaviour</h2>
<ul>
<li>Treat the driver with respect. Do not damage the vehicle, carry anything illegal or dangerous, or ask the driver to break traffic rules or carry more passengers than allowed.</li>
<li>In an emergency, call <strong>112</strong> (or <strong>108</strong> for an ambulance) first. You can share your live trip from Safety &amp; SOS in the app.</li>
<li>Look after your belongings. If you leave something behind, use Claims &gt; Lost item. We will help you contact the driver, but we cannot promise it will be found.</li>
</ul>
<h2>7. Accidents and insurance</h2>
<p>Drivers must keep the vehicle insurance that the law requires. Claims for an accident are made under that insurance and the law. Use Claims in the app and we will help you with the ride details.</p>
<h2>8. Our responsibility</h2>
<p>We work to keep the app correct and running, but maps, arrival times and the internet can fail, and we cannot promise an uninterrupted service. As far as the law allows, we are not responsible for what a driver or passenger does, or for indirect losses such as a missed flight. Nothing here limits responsibility that the law does not allow us to limit, including for our own negligence.</p>
<h2>9. Blocking or closing an account</h2>
<p>We may limit or close an account used for fraud, false bookings, abuse or anything unsafe or illegal. You can ask us to review this through Grievance. You can delete your account at any time from the app menu.</p>
${common}`);

  const driver = () => shell('Driver Terms &amp; Conditions', `${BRAND} Partner (driver) app`, `
<p>The ${BRAND} Partner app is operated by ${esc(OPERATOR)} ("we", "us"). By ticking the box in the app and using it, you agree to these terms.</p>
<h2>1. Your relationship with us</h2>
<p>${BRAND} gives you ride requests through the app. You are independent and not our employee. You choose when to go online and which requests to accept.</p>
<h2>2. Who can drive</h2>
<ul>
<li>You must be 18 or older and hold a valid licence for the vehicle you drive.</li>
<li>Give true details and upload clear photos of your own documents: licence, registration certificate, Aadhaar, permit and selfie, and the insurance, pollution and fitness certificates of the vehicle. Taxi drivers must also give police verification and badge. Auto drivers do not need to upload police verification.</li>
<li>Our admin checks the documents. This is our own check. It is not a certificate from the government.</li>
<li>Keep every paper valid and upload the new one before the old one expires. When papers are compulsory in the app, you cannot go online with a missing or expired paper.</li>
<li>Only you may use your account. Do not share your PIN or let another person drive on it. The app asks for a selfie from time to time to check this.</li>
</ul>
<h2>3. Where it works</h2>
<p>For now, you can go online only inside Karnataka.</p>
<h2>4. Subscription</h2>
<ul>
<li>You pay a daily, weekly or monthly subscription to go online. The current prices are shown in the app before you pay. We do not take a commission from your fares.</li>
<li>The plan starts when the payment succeeds and ends by itself. It does not renew automatically.</li>
<li>If money is taken but the plan does not start, tell us through Help &amp; Support. We will start the plan or return the money.</li>
<li>Unused days are normally not refunded, unless the service was not available because of us, or the law requires it.</li>
</ul>
<h2>5. Fares</h2>
<ul>
<li>Charge only the fare shown in the app. It follows the rates notified by the Karnataka government. Do not ask for more.</li>
<li>The passenger pays you directly, by cash or UPI, and the fare is yours. Make sure your UPI details are correct. We cannot recover money sent to a wrong UPI ID.</li>
<li>You are responsible for your own income tax and any other tax that applies to your earnings.</li>
</ul>
<h2>6. Behaviour and safety</h2>
<ul>
<li>Follow traffic rules. Do not drive after drinking or using drugs, or when you are too tired. Do not use the phone in your hand while driving.</li>
<li>Treat every passenger with respect. Do not refuse or trouble anyone because of religion, caste, gender, language or disability.</li>
<li>Start the ride only after the passenger gives you the trip PIN.</li>
<li>Use a passenger's name, phone number and location only for that ride. Do not contact them afterwards, except to return a lost item.</li>
<li>In an emergency, call <strong>112</strong> (or <strong>108</strong> for an ambulance) first, then tell us.</li>
</ul>
<h2>7. Vehicle and insurance</h2>
<p>You are responsible for the vehicle, its condition and its insurance. Tell us about any accident during a ride as soon as you can.</p>
<h2>8. Our responsibility</h2>
<p>We cannot promise a number of rides or an amount of earnings, or that the app will always run without a break. As far as the law allows, we are not responsible for what a passenger does or for indirect losses. Nothing here limits responsibility that the law does not allow us to limit, including for our own negligence.</p>
<h2>9. Suspension</h2>
<p>We may suspend or close your account for false or expired documents, unsafe driving, overcharging, abuse, fraud or breaking these terms. Except in serious cases, we will tell you the reason. You can ask us to review the decision through Grievance. You can delete your account at any time from the app menu.</p>
${common}`);

  const send = (page) => (req, res) => { res.setHeader('Cache-Control', 'public, max-age=600'); res.type('html').send(page()); };
  app.get('/terms', send(customer));
  app.get('/terms/driver', send(driver));

  // ------------------------------------------------------------------ who accepted
  function who(req) {
    try {
      const d = jwt.verify(String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim(), JWT_SECRET);
      if (d && d.driver_id) return { role: 'driver', id: String(d.driver_id) };
      if (d && d.customer_id) return { role: 'customer', id: String(d.customer_id) };
    } catch (e) {}
    return null;
  }
  function dbError(res, e) {
    const m = String((e && e.message) || e || '');
    if (/terms_acceptances/i.test(m) && /(does not exist|schema cache|relation)/i.test(m)) return res.status(503).json({ error: 'Terms are not set up yet (run TERMS_SQL.txt in Supabase).' });
    console.error('legal', m);
    return res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }

  app.get('/legal/status', async (req, res) => {
    try {
      const w = who(req);
      if (!w) return res.status(401).json({ error: 'Please log in again' });
      if (!supabase) return res.status(503).json({ error: 'Database not configured' });
      const q = await supabase.from('terms_acceptances').select('accepted_at').eq('role', w.role).eq('user_id', w.id).eq('version', VERSION).maybeSingle();
      if (q.error) throw q.error;
      res.json({ version: VERSION, accepted: !!q.data, accepted_at: q.data ? q.data.accepted_at : null });
    } catch (e) { dbError(res, e); }
  });

  app.post('/legal/accept', async (req, res) => {
    try {
      const w = who(req);
      if (!w) return res.status(401).json({ error: 'Please log in again' });
      if (!supabase) return res.status(503).json({ error: 'Database not configured' });
      const b = req.body || {};
      // the text changed while the person was reading the old one: show it again
      if (b.version && String(b.version) !== VERSION) return res.status(409).json({ error: 'The terms were just updated. Please read and accept the new version.', version: VERSION });
      const ins = await supabase.from('terms_acceptances').insert({ role: w.role, user_id: w.id, version: VERSION, app_version: String(b.app_version || '').slice(0, 30) || null });
      if (ins.error && ins.error.code !== '23505') throw ins.error; // 23505 = already accepted
      res.json({ ok: true, version: VERSION });
    } catch (e) { dbError(res, e); }
  });

  console.log('✅ terms pages mounted, version ' + VERSION);
};
