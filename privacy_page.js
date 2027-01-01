// privacy_page.js - public privacy policy page for the BanniRide apps (needed by Google Play).
// Mounted from index.js:  require('./privacy_page')(app);
// Set SUPPORT_EMAIL on Render (the address people write to for questions and deletion requests).

const { OFFICER } = require('./grievance');

module.exports = function mountPrivacy(app) {
  const email = () => String(process.env.SUPPORT_EMAIL || '').trim();
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

  function page() {
    const mail = email();
    const contact = mail ? `<a href="mailto:${esc(mail)}">${esc(mail)}</a>` : 'the support contact listed on our Google Play page';
    return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>BanniRide - Privacy Policy</title>
<style>
 body{font-family:system-ui,Arial,sans-serif;max-width:820px;margin:0 auto;padding:24px 18px 60px;line-height:1.6;color:#1a1a1a}
 h1{font-size:28px;margin-bottom:4px} h2{font-size:20px;margin-top:30px} .muted{color:#666;font-size:14px}
 li{margin-bottom:6px} table{border-collapse:collapse;width:100%;font-size:14px} td,th{border:1px solid #ddd;padding:8px;text-align:left;vertical-align:top} th{background:#f4f4f4}
</style></head><body>
<h1>Privacy Policy</h1>
<p class="muted">BanniRide (customer app) and BanniRide Partner (driver app) &middot; Last updated: 1 January 2027</p>

<p>BanniRide is operated by Rajesh Keshavan, Bangalore, Karnataka, India ("we", "us"). This policy explains what information the BanniRide customer app and the BanniRide Partner driver app collect, why, who we share it with, and the choices you have. By using the apps you agree to this policy.</p>

<h2>1. Information we collect</h2>
<table>
<tr><th>Information</th><th>Who</th><th>Why</th></tr>
<tr><td>Name and phone number</td><td>Riders, drivers</td><td>To create and log in to your account, to connect riders and drivers, and to let them call each other about a trip.</td></tr>
<tr><td>PIN</td><td>Riders, drivers</td><td>To log you in. We store only a one-way encrypted (hashed) form, never the PIN itself.</td></tr>
<tr><td>Precise location</td><td>Riders (while using the app), drivers (while online or on a trip)</td><td>To show nearby drivers, set pickup and drop points, route and track a trip, calculate fares, and check that you are inside the area we serve (Karnataka). Drivers' location is shared with the rider during a trip.</td></tr>
<tr><td>Ride details: pickup, drop, fare, distance, time, status, ratings</td><td>Riders, drivers</td><td>To provide the trip, show your ride history and earnings, and resolve disputes.</td></tr>
<tr><td>Chat messages between rider and driver</td><td>Riders, drivers</td><td>To let you communicate during a trip.</td></tr>
<tr><td>Complaints you send us (type, what happened, ride details) and our replies</td><td>Riders, drivers</td><td>To look into your complaint, tell you the result and keep the records the transport authority may ask for.</td></tr>
<tr><td>Identity and vehicle documents (for example driving licence, permit, vehicle registration, ID proof, insurance, pollution and fitness certificates, with expiry dates) and photos including a selfie</td><td>Drivers</td><td>To verify drivers before they can accept rides, and to check from time to time that the person driving is the verified driver.</td></tr>
<tr><td>That you accepted the Terms (account number, version, app version, date)</td><td>Riders, drivers</td><td>To have a record of the agreement.</td></tr>
<tr><td>Vehicle number</td><td>Drivers</td><td>To show riders which vehicle is coming.</td></tr>
<tr><td>UPI ID</td><td>Drivers</td><td>So riders can pay the driver directly by UPI.</td></tr>
<tr><td>Payment details for driver subscriptions</td><td>Drivers</td><td>Handled by our payment provider (Razorpay). We receive the payment status and reference, not your card or bank details.</td></tr>
<tr><td>Device and app information, crash and technical logs</td><td>Riders, drivers</td><td>To keep the service working, fix errors and prevent misuse.</td></tr>
</table>
<p>We do not collect your contacts, SMS messages, or photos other than the ones you choose to upload as driver documents or the selfie you take in the app.</p>

<h2>2. How we use information</h2>
<ul>
<li>To provide the ride service: matching riders with drivers, navigation, fares, payments and ratings.</li>
<li>To verify drivers and keep riders and drivers safe.</li>
<li>To send you in-app notifications and sounds about ride requests, driver arrival and messages.</li>
<li>To support you, investigate complaints and prevent fraud or misuse.</li>
<li>To meet legal obligations.</li>
</ul>
<p>We do not sell your personal information, and we do not use it for third-party advertising.</p>

<h2>3. Who we share it with</h2>
<ul>
<li><strong>The other person on your trip.</strong> A rider sees the driver's name, vehicle number, phone number, UPI ID and live location. A driver sees the rider's name, pickup and drop points and, after accepting, the rider's phone number.</li>
<li><strong>Service providers</strong> that run the apps for us: Supabase (database and file storage), Render (server hosting), Upstash (temporary data cache), Razorpay (subscription payments), and map and routing services (such as Ola Maps, Google Maps and OpenStreetMap-based services). They process data only to provide their service to us.</li>
<li><strong>Authorities</strong>, where the law requires it or to protect the safety of riders, drivers or others.</li>
</ul>

<h2>4. Location</h2>
<p>The customer app uses location while it is open. The driver app uses location while the driver is online or on a trip, so riders can see the driver arriving. You can turn off location in your phone settings, but the apps cannot work properly without it.</p>

<h2>5. Security</h2>
<p>Data is sent over encrypted (HTTPS) connections. PINs are stored in hashed form. Access to driver documents is limited to our verification team. No system is perfectly secure, so we cannot guarantee absolute security.</p>

<h2>6. How long we keep data</h2>
<p>We keep your account information and ride history while your account is active. Driver documents are kept while the driver is registered and as long as needed for verification, safety and legal reasons. When you ask us to delete your account, we delete or anonymise your personal information, except what we must keep for legal, tax, fraud-prevention or dispute purposes.</p>

<h2 id="delete">7. Your choices: access, correction and deletion</h2>
<p>You can ask to see, correct or delete the information we hold about you, and to delete your account, by writing to ${contact} from the phone number registered on the account. Please include your registered phone number and whether you use the rider or driver app. We aim to respond within 30 days.</p>

<h2>8. Children</h2>
<p>The apps are not meant for people under 18, and we do not knowingly collect information from them.</p>

<h2>9. Changes to this policy</h2>
<p>We may update this policy. The latest version, with its date, will always be on this page. If a change is significant, we will tell you in the app.</p>

<p>See also the <a href="/terms">Terms &amp; Conditions</a> for riders and the <a href="/terms/driver">Driver Terms</a>.</p>

<h2>10. Contact</h2>
<p>Questions or requests about privacy: ${contact}.</p>

<h2 id="grievance">11. Grievance officer</h2>
<p>${esc(OFFICER.name)}<br>Phone: ${esc(OFFICER.phone)}<br>Email: <a href="mailto:${esc(OFFICER.email)}">${esc(OFFICER.email)}</a></p>
<p>You can also send a complaint from the Grievance page in the app menu and follow its status there.</p>
</body></html>`;
  }

  function deletePage() {
    const mail = email();
    const contact = mail ? `<a href="mailto:${esc(mail)}">${esc(mail)}</a>` : 'the support contact listed on our Google Play page';
    const subj = encodeURIComponent('Delete my BanniRide account');
    const link = mail ? `<a href="mailto:${esc(mail)}?subject=${subj}">${esc(mail)}</a>` : contact;
    return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>BanniRide - Delete your account</title>
<style>body{font-family:system-ui,Arial,sans-serif;max-width:760px;margin:0 auto;padding:24px 18px 60px;line-height:1.6;color:#1a1a1a}h1{font-size:28px}h2{font-size:20px;margin-top:28px}li{margin-bottom:6px}.box{background:#fff8e1;border:2px solid #ffc629;border-radius:10px;padding:14px 18px}</style></head><body>
<h1>Delete your BanniRide account</h1>
<p>This page is for users of <strong>BanniRide</strong> (rider app) and <strong>BanniRide Partner</strong> (driver app), published by Rajesh Keshavan.</p>

<h2>How to request deletion</h2>
<div class="box"><ol>
<li>Send an email to ${link} from your email app.</li>
<li>Use the subject <em>"Delete my BanniRide account"</em>.</li>
<li>In the email, write the <strong>phone number</strong> registered on your account, and say whether it is the <strong>rider</strong> or <strong>driver</strong> account.</li>
<li>We will contact you on that phone number to confirm it is you, then delete the account. We aim to finish within 30 days and will confirm when it is done.</li>
</ol></div>
<p>If you only want some of your data removed (for example, a document photo) without deleting the account, write to the same address and say which data.</p>

<h2>What is deleted</h2>
<ul>
<li>Your name, phone number and login PIN (stored only in hashed form).</li>
<li>Your profile and saved details, including a driver's UPI ID and vehicle number.</li>
<li>Photos you uploaded: driver document photos and selfies.</li>
<li>Chat messages and location data linked to your account.</li>
</ul>

<h2>What may be kept, and for how long</h2>
<ul>
<li><strong>Trip and payment records</strong> (date, route, fare, payment reference) may be kept for up to <strong>8 years</strong> for tax, accounting and legal reasons. After deletion they are kept without your name and phone number where the law allows.</li>
<li><strong>Records needed to handle a safety complaint, fraud or a legal dispute</strong> may be kept until the matter is closed.</li>
<li>The <strong>record that you accepted the Terms</strong> (account number, version and date, without your name or phone number) may be kept as proof of the agreement.</li>
<li>Backups are overwritten within <strong>30 days</strong>.</li>
</ul>
<p>For more about the information we collect, see our <a href="/privacy-policy">Privacy Policy</a>.</p>
</body></html>`;
  }

  app.get(['/delete-account', '/delete'], (req, res) => {
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.type('html').send(deletePage());
  });

  app.get(['/privacy-policy', '/privacy'], (req, res) => {
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.type('html').send(page());
  });
  console.log('✅ privacy page mounted');
};
