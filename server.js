
'use strict';
require('dotenv').config();

const fs = require('fs'), path = require('path');
const { attachPickupEstimates } = require('./pickup-eta');
const { buildCsvReport } = require('./csv-report');
const express = require('express'), http = require('http'), cors = require('cors'), bcrypt = require('bcryptjs'), jwt = require('jsonwebtoken'), crypto = require('crypto'), { Pool } = require('pg'), { Server } = require('socket.io');

const app = express(), server = http.createServer(app), io = new Server(server, { cors: { origin: process.env.APP_ORIGIN || true } });
const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: process.env.PGSSL === 'true' ? { rejectUnauthorized: false } : undefined });

app.use(cors({ origin: process.env.APP_ORIGIN || true, credentials: true }));
app.use(express.json({ limit: '1mb' }));

for (const portalPath of ['/customer', '/collection-centre', '/company', '/driver'])
app.get(portalPath, (req, res) => res.sendFile(path.join(__dirname, 'index.html')));

app.use(express.static(__dirname));

const AREAS = ['Katraj', 'Kondhwa', 'Bibwewadi', 'Dhankawadi', 'Warje', 'Baner', 'Wakad', 'Hadapsar', 'Hinjawadi', 'Kothrud', 'Pimple Saudagar', 'Viman Nagar', 'Vishrantwadi', 'Sinhagad Road'];

const fail = (res, e, status = 400) => res.status(status).json({ error: e.message || String(e) });

const auth = (req, res, next) => {
try {
req.user = jwt.verify((req.headers.authorization || '').replace(/^Bearer\s+/i, ''), process.env.JWT_SECRET);
next();
} catch {
return fail(res, new Error('Sign in required.'), 401);
}
};

const roles = (...xs) => (req, res, next) =>
xs.includes(req.user.role) ? next() : fail(res, new Error('Not authorized.'), 403);

const asyncRoute = fn => (req, res, next) =>
Promise.resolve(fn(req, res, next)).catch(next);

app.get('/api/health', (q, s) => s.json({ ok: true }));

const pickupAddressCache = new Map();
let pickupAddressQueue = Promise.resolve(), lastPickupAddressLookup = 0;
async function geocodePickupAddress(address) {
const cacheKey = address.trim().replace(/\s+/g, ' ').toLowerCase();
if (pickupAddressCache.has(cacheKey)) return pickupAddressCache.get(cacheKey);
const task = pickupAddressQueue.then(async () => {
if (pickupAddressCache.has(cacheKey)) return pickupAddressCache.get(cacheKey);
const pause = Math.max(0, 1000 - (Date.now() - lastPickupAddressLookup));
if (pause) await new Promise(resolve => setTimeout(resolve, pause));
lastPickupAddressLookup = Date.now();
const origin = String(process.env.APP_ORIGIN || 'http://localhost:3000').replace(/\/$/, '');
const searchUrl = new URL(process.env.GEOCODER_SEARCH_URL || 'https://nominatim.openstreetmap.org/search');
searchUrl.searchParams.set('format', 'jsonv2');
searchUrl.searchParams.set('limit', '5');
searchUrl.searchParams.set('addressdetails', '1');
searchUrl.searchParams.set('entrances', '1');
searchUrl.searchParams.set('countrycodes', 'in');
searchUrl.searchParams.set('q', address.trim());
const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 12000);
try {
const response = await fetch(searchUrl, { headers: { Accept: 'application/json', 'User-Agent': 'ReLoop-Plastic-Reuse/1.0 (' + origin + ')', Referer: origin + '/customer' }, signal: controller.signal, credentials: 'omit' });
if (!response.ok) throw Error('Address search service returned ' + response.status);
const results = await response.json();
const matches = (Array.isArray(results) ? results : []).reduce((found, match) => {
const mappedEntrances = Array.isArray(match.entrances) ? match.entrances.filter(entrance => Number.isFinite(Number(entrance.lat)) && Number.isFinite(Number(entrance.lon))) : [];
const points = mappedEntrances.length ? mappedEntrances.map(entrance => ({ latitude: Number(entrance.lat), longitude: Number(entrance.lon), precision: 'Mapped ' + String(entrance.type || 'building') + ' entrance', zoom: 19 })) : [{ latitude: Number(match.lat), longitude: Number(match.lon) }];
for (const point of points) {
if (!Number.isFinite(point.latitude) || !Number.isFinite(point.longitude)) continue;
const key = point.latitude.toFixed(6) + ',' + point.longitude.toFixed(6);
if (found.some(item => item.key === key)) continue;
const detailType = String(match.addresstype || match.type || '').toLowerCase();
const houseNumber = Boolean(match.address && match.address.house_number);
const buildingMatch = ['building', 'house', 'entrance'].includes(detailType);
const streetMatch = ['road', 'street', 'pedestrian', 'residential'].includes(detailType);
const precision = point.precision || (houseNumber ? 'House-number match' : buildingMatch ? 'Building-level match' : streetMatch ? 'Street-level match' : 'Area-level match');
const zoom = point.zoom || (houseNumber || buildingMatch ? 18 : streetMatch ? 17 : 15);
const entranceSuffix = mappedEntrances.length ? ' · ' + precision : '';
found.push({ key, latitude: point.latitude, longitude: point.longitude, display_name: String(match.display_name || address.trim()) + entranceSuffix, precision, zoom });
}
return found;
}, []);
pickupAddressCache.set(cacheKey, matches);
if (pickupAddressCache.size > 250) pickupAddressCache.delete(pickupAddressCache.keys().next().value);
return matches;
} finally { clearTimeout(timer) }
});
pickupAddressQueue = task.catch(() => undefined);
return task;
}

app.post('/api/geocode/pickup', auth, roles('customer'), asyncRoute(async (req, res) => {
const address = String(req.body.address || '').trim();
if (address.length < 5) return fail(res, new Error('Enter a fuller pickup address to find it on the map.'), 422);
if (address.length > 300) return fail(res, new Error('Pickup address must be 300 characters or fewer.'), 422);
try {
const match = await geocodePickupAddress(address);
if (!match.length) return fail(res, new Error('No map match found. Add a house number, street, or area, or place the pin on the map.'), 404);
return res.json({ matches: match });
} catch (error) {
console.error('Pickup address lookup failed:', error.message);
return fail(res, new Error('Address lookup is temporarily unavailable. You can still place the pickup pin on the map.'), 502);
}
}));

// ==========================================
// BREVO TRANSACTIONAL EMAIL SERVICE - RELOOP OTP
// ==========================================

function makeOtp() {
return String(crypto.randomInt(0, 1000000)).padStart(6, '0');
}

function emailServiceConfigured() {
return Boolean(
process.env.BREVO_API_KEY &&
process.env.BREVO_SENDER_EMAIL &&
/^\S+@\S+\.\S+$/.test(process.env.BREVO_SENDER_EMAIL.trim())
);
}

async function emailOtp(email, code) {
const apiKey = process.env.BREVO_API_KEY;
const senderEmail = String(process.env.BREVO_SENDER_EMAIL || '').trim();
const senderName = String(process.env.BREVO_SENDER_NAME || 'ReLoop').trim() || 'ReLoop';

if (!apiKey) {
throw new Error('Email service is not configured. Add BREVO_API_KEY in Render environment variables.');
}

if (!senderEmail || !/^\S+@\S+\.\S+$/.test(senderEmail)) {
throw new Error('Email sender is not configured correctly. Add a valid, verified BREVO_SENDER_EMAIL in Render environment variables.');
}

const payload = {
sender: { name: senderName, email: senderEmail },
to: [{ email }],
subject: 'Your ReLoop verification code',
textContent: `Your ReLoop verification code is ${code}. It expires in 10 minutes. If you did not request it, ignore this email.`,
htmlContent: `
<div style="font-family:Arial,sans-serif;padding:20px;max-width:500px;margin:auto">
<h2 style="color:#1685e8">Welcome to ReLoop!</h2>
<p>Your email verification code is:</p>
<h1 style="letter-spacing:8px;color:#1685e8">${code}</h1>
<p>This code expires in 10 minutes.</p>
<p>If you did not request this code, ignore this email.</p>
<br>
<p>ReLoop Team</p>
</div>
`,
tags: ['reloop-otp']
};

let response;
try {
response = await fetch('https://api.brevo.com/v3/smtp/email', {
method: 'POST',
headers: {
'api-key': apiKey,
'accept': 'application/json',
'content-type': 'application/json'
},
body: JSON.stringify(payload)
});
} catch (error) {
console.error('Brevo network error:', error.message);
throw new Error('Could not connect to the email service. Please try again shortly.');
}

const result = await response.json().catch(() => ({}));

if (!response.ok) {
const providerMessage = result.message || result.code || `HTTP ${response.status}`;
console.error('Brevo email error:', response.status, providerMessage);
throw new Error(`Brevo could not send the verification email: ${providerMessage}`);
}

console.log('ReLoop verification email accepted by Brevo. Message ID:', result.messageId || 'not provided');
return result;
}

// ==========================================
// CUSTOMER / COMPANY REGISTRATION
// ==========================================

app.post('/api/auth/register', asyncRoute(async (req, res) => {
const email = String(req.body.email || '').trim().toLowerCase();
const password = String(req.body.password || '');
const role = req.body.role || 'customer';
const full_name = String(req.body.full_name || '').trim();

if (email.endsWith('@demo.reloop.test'))
return fail(res, new Error('This email domain is reserved for demo accounts.'), 403);

if (!/^\S+@\S+\.\S+$/.test(email) || password.length < 8 || !full_name)
throw Error('Enter your name, a valid email and a password of at least 8 characters.');

if (!['customer', 'company'].includes(role))
return fail(res, new Error('Collection-centre and driver accounts must be created by an administrator. Choose Customer or Company to create an account.'), 403);

if (!emailServiceConfigured()) {
return fail(res, new Error('Email verification is not configured. Add BREVO_API_KEY and a valid BREVO_SENDER_EMAIL in Render.'), 503);
}

const cx = await pool.connect();

try {
await cx.query('BEGIN');

const check = await cx.query(
'SELECT email_verified FROM users WHERE email=$1 FOR UPDATE',
[email]
);

if (check.rowCount) {
if (check.rows[0].email_verified)
throw Error('An account already exists for this email. Sign in instead.');

throw Error('An account is waiting for email verification. Use Resend code.');
}

const hash = await bcrypt.hash(password, 12);

const made = await cx.query(
'INSERT INTO users(email,password_hash,role,full_name,email_verified) VALUES($1,$2,$3,$4,false) RETURNING id',
[email, hash, role, full_name]
);

if (role === 'company') {
const company = await cx.query(
'INSERT INTO companies(name) VALUES($1) ON CONFLICT(name) DO UPDATE SET name=EXCLUDED.name RETURNING id',
[full_name]
);

await cx.query(
'INSERT INTO company_users(company_id,user_id) VALUES($1,$2) ON CONFLICT DO NOTHING',
[company.rows[0].id, made.rows[0].id]
);
}

const code = makeOtp();

await cx.query(
'INSERT INTO email_verifications(user_id,code_hash,expires_at) VALUES($1,$2,now()+interval \'10 minutes\')',
[made.rows[0].id, await bcrypt.hash(code, 10)]
);

await emailOtp(email, code);

await cx.query('COMMIT');

res.status(201).json({
verification_required: true,
email,
message: 'We emailed a 6-digit verification code. Enter it within 10 minutes.'
});

} catch (e) {
await cx.query('ROLLBACK');
throw e;
} finally {
cx.release();
}
}));

// ==========================================
// VERIFY EMAIL OTP
// ==========================================

app.post('/api/auth/verify-email', asyncRoute(async (req, res) => {
const email = String(req.body.email || '').trim().toLowerCase();
const code = String(req.body.code || '').trim();

if (!/^\d{6}$/.test(code))
throw Error('Enter the 6-digit code from your email.');

const cx = await pool.connect();

try {
await cx.query('BEGIN');

const q = await cx.query(
'SELECT u.id,u.email,u.role,u.full_name,v.id verification_id,v.code_hash,v.expires_at,v.attempts FROM users u JOIN email_verifications v ON v.user_id=u.id WHERE u.email=$1 AND u.email_verified=false AND v.consumed_at IS NULL ORDER BY v.created_at DESC LIMIT 1 FOR UPDATE OF v',
[email]
);

const v = q.rows[0];

if (!v)
throw Error('No pending verification found. Create an account or request a new code.');

if (new Date(v.expires_at) < new Date())
throw Error('That code expired. Use Resend code.');

if (v.attempts >= 5)
throw Error('Too many attempts. Use Resend code for a fresh code.');

if (!await bcrypt.compare(code, v.code_hash)) {
await cx.query(
'UPDATE email_verifications SET attempts=attempts+1 WHERE id=$1',
[v.verification_id]
);

await cx.query('COMMIT');

return fail(res, new Error('That code is incorrect. Check the email and try again.'), 400);
}

await cx.query(
'UPDATE email_verifications SET consumed_at=now() WHERE id=$1',
[v.verification_id]
);

await cx.query(
'UPDATE users SET email_verified=true WHERE id=$1',
[v.id]
);

await cx.query('COMMIT');

const u = {
id: v.id,
email: v.email,
role: v.role,
full_name: v.full_name
};

res.json({
...u,
token: jwt.sign(u, process.env.JWT_SECRET, { expiresIn: '12h' })
});

} catch (e) {
await cx.query('ROLLBACK');
throw e;
} finally {
cx.release();
}
}));

// ==========================================
// RESEND VERIFICATION OTP
// ==========================================

app.post('/api/auth/resend-verification', asyncRoute(async (req, res) => {
const email = String(req.body.email || '').trim().toLowerCase();

if (!email)
return fail(res, new Error('Enter the email address used to register.'));

if (!emailServiceConfigured())
return fail(res, new Error('Email service is not configured. Add BREVO_API_KEY and a valid BREVO_SENDER_EMAIL in Render.'), 503);

const cx = await pool.connect();

try {
await cx.query('BEGIN');

const q = await cx.query(
'SELECT id,email_verified FROM users WHERE email=$1 FOR UPDATE',
[email]
);

if (!q.rowCount || q.rows[0].email_verified) {
await cx.query('COMMIT');

return res.json({
message: 'If the address has a pending account, a fresh code has been sent.'
});
}

const recent = await cx.query(
'SELECT created_at FROM email_verifications WHERE user_id=$1 ORDER BY created_at DESC LIMIT 1',
[q.rows[0].id]
);

if (recent.rowCount && Date.now() - new Date(recent.rows[0].created_at).getTime() < 60000)
throw Error('Wait one minute before requesting another code.');

const code = makeOtp();

await cx.query(
'INSERT INTO email_verifications(user_id,code_hash,expires_at) VALUES($1,$2,now()+interval \'10 minutes\')',
[q.rows[0].id, await bcrypt.hash(code, 10)]
);

await emailOtp(email, code);

await cx.query('COMMIT');

res.json({ message: 'A new verification code has been sent.' });

} catch (e) {
await cx.query('ROLLBACK');
throw e;
} finally {
cx.release();
}
}));

// ==========================================
// LOGIN
// ==========================================

app.post('/api/auth/login', asyncRoute(async (req, res) => {
const { rows } = await pool.query(
'SELECT id,email,role,full_name,password_hash,email_verified FROM users WHERE email=$1',
[String(req.body.email || '').trim().toLowerCase()]
);

const u = rows[0];

if (!u || !await bcrypt.compare(req.body.password || '', u.password_hash))
return fail(res, new Error('Email or password is incorrect.'), 401);

if (!u.email_verified)
return fail(res, new Error('Verify your email before signing in. Choose Create Account and use Resend code.'), 403);

const requested = req.body.requested_role;

if (requested && requested !== u.role) {
const labels = {
customer: 'Customer',
collection_center: 'Collection Centre',
company: 'Company',
driver: 'Driver',
admin: 'Administrator'
};

return fail(res, new Error('These details belong to a ' + (labels[u.role] || u.role) + ' account. Open the ' + (labels[u.role] || u.role) + ' portal and sign in there.'), 403);
}

delete u.password_hash;
delete u.email_verified;

res.json({
...u,
token: jwt.sign(u, process.env.JWT_SECRET, { expiresIn: '12h' })
});
}));

// ==========================================
// CENTRE AVAILABILITY
// ==========================================

app.get('/api/centres/availability', asyncRoute(async (req, res) => {
const { rows } = await pool.query(
"SELECT c.id,c.name FROM centres c JOIN centre_areas a ON a.centre_id=c.id WHERE a.area=$1 AND c.operating_status='active' ORDER BY c.name",
[req.query.area]
);

res.json({
available: rows.length > 0,
centres: rows,
accepting_unassigned: true
});
}));

function makeTrackingCode(name, email) {
const source = String(name || email.split('@')[0] || 'customer');

const slug = source.normalize('NFD')
.replace(/[\u0300-\u036f]/g, '')
.toLowerCase()
.replace(/[^a-z0-9]+/g, '-')
.replace(/^-+|-+$/g, '')
.slice(0, 24)
.replace(/-+$/, '') || 'customer';

return slug + '-' + crypto.randomInt(1000, 10000);
}

// ==========================================
// CUSTOMER RETURNS
// ==========================================

app.post('/api/returns', auth, roles('customer'), asyncRoute(async (req, res) => {
const b = req.body;

if (!['PET', 'HDPE', 'LDPE', 'PP', 'PVC', 'Other'].includes(b.plastic_type))
throw Error('Choose a supported plastic type.');

if (!(Number(b.weight_grams) > 0) || !Number.isFinite(Number(b.weight_grams)))
throw Error('Weight must be a positive number of grams.');

if (!AREAS.includes(b.area) || !b.pickup_address?.trim() || !b.contact_mobile?.trim())
throw Error('Area, complete address and contact mobile are required.');

if (b.pickup_latitude === null || b.pickup_latitude === undefined || String(b.pickup_latitude).trim() === '' ||
b.pickup_longitude === null || b.pickup_longitude === undefined || String(b.pickup_longitude).trim() === '')
throw Error('Set the pickup pin using GPS or the map before submitting.');

const latitude = Number(b.pickup_latitude);
const longitude = Number(b.pickup_longitude);

if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90 ||
!Number.isFinite(longitude) || longitude < -180 || longitude > 180)
throw Error('Set a valid pickup pin using GPS or the map.');

const centre = await pool.query(
"SELECT c.id FROM centres c JOIN centre_areas a ON a.centre_id=c.id WHERE a.area=$1 AND c.operating_status='active' ORDER BY c.id LIMIT 1",
[b.area]
);

let created = null;

for (let attempt = 0; attempt < 25 && !created; attempt++) {
const code = makeTrackingCode(req.user.full_name, req.user.email);

try {
const result = await pool.query(
"INSERT INTO returns(tracking_code,customer_id,centre_id,plastic_type,weight_grams,area,pickup_address,contact_mobile,pickup_latitude,pickup_longitude,status) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'pending') RETURNING id,tracking_code,centre_id,status",
[code, req.user.id, centre.rows[0]?.id || null, b.plastic_type, b.weight_grams, b.area, b.pickup_address.trim(), b.contact_mobile.trim(), latitude, longitude]
);

created = result.rows[0];

} catch (e) {
if (e.code === '23505') continue;
throw e;
}
}

if (!created)
throw Error('Could not create a unique tracking code. Please submit once more.');

if (created.centre_id)
io.to('centre:' + created.centre_id).emit('centre:new-return', {
return_id: created.id,
tracking_code: created.tracking_code,
area: b.area,
plastic_type: b.plastic_type,
weight_grams: Number(b.weight_grams)
});

res.status(201).json({ ...created, unassigned: !created.centre_id });
}));

app.get('/api/returns/mine', auth, roles('customer'), asyncRoute(async (req, res) => {
const [r, w] = await Promise.all([
pool.query(
'SELECT r.id,r.tracking_code,r.plastic_type,r.weight_grams,r.area,r.pickup_address,r.pickup_latitude,r.pickup_longitude,r.status,r.created_at,r.collected_at,b.id batch_id FROM returns r LEFT JOIN LATERAL(SELECT p.id FROM batch_returns br JOIN pickup_batches p ON p.id=br.batch_id WHERE br.return_id=r.id AND p.status<>\'cancelled\' ORDER BY p.created_at DESC LIMIT 1) b ON true WHERE r.customer_id=$1 ORDER BY r.created_at DESC',
[req.user.id]
),
pool.query(
'SELECT COALESCE(SUM(confirmed_grams),0) grams,COALESCE(SUM(points),0) points FROM reward_transactions WHERE customer_id=$1',
[req.user.id]
)
]);

res.json({
returns: await attachPickupEstimates(pool, r.rows),
rewards: {
confirmed_grams: w.rows[0].grams,
points: w.rows[0].points
}
});
}));

app.get('/api/returns/:id', auth, asyncRoute(async (req, res) => {
const sql = "SELECT r.id,r.tracking_code,r.plastic_type,r.weight_grams,r.area,r.status,r.created_at,r.collected_at,b.id batch_id,CASE WHEN r.status IN('pending','verified') THEN r.pickup_latitude END pickup_latitude,CASE WHEN r.status IN('pending','verified') THEN r.pickup_longitude END pickup_longitude,c.id centre_id,c.name centre_name,CASE WHEN r.status IN('pending','verified') OR (r.status='collected' AND b.status='in_progress') THEN c.latitude END centre_latitude,CASE WHEN r.status IN('pending','verified') OR (r.status='collected' AND b.status='in_progress') THEN c.longitude END centre_longitude,b.status batch_status,CASE WHEN b.status='in_progress' AND r.status IN('pending','verified','collected') THEN b.driver_id END driver_id,CASE WHEN b.status='in_progress' AND r.status IN('pending','verified','collected') THEN loc.latitude END driver_latitude,CASE WHEN b.status='in_progress' AND r.status IN('pending','verified','collected') THEN loc.longitude END driver_longitude FROM returns r LEFT JOIN centres c ON c.id=r.centre_id LEFT JOIN batch_returns br ON br.return_id=r.id LEFT JOIN pickup_batches b ON b.id=br.batch_id AND b.status<>'cancelled' LEFT JOIN LATERAL(SELECT latitude,longitude FROM driver_locations WHERE driver_id=b.driver_id ORDER BY recorded_at DESC LIMIT 1) loc ON true WHERE (r.id::text=$1 OR lower(r.tracking_code)=lower($1)) AND (r.customer_id=$2 OR $3 IN('collection_center','company','driver','admin')) ORDER BY b.created_at DESC NULLS LAST LIMIT 1";

const { rows } = await pool.query(sql, [req.params.id, req.user.id, req.user.role]);

if (!rows[0])
return fail(res, new Error('Return not found.'), 404);

res.json((await attachPickupEstimates(pool, rows))[0]);
}));

// ==========================================
// COLLECTION CENTRE
// ==========================================

app.get('/api/centre/areas', auth, roles('collection_center', 'admin'), asyncRoute(async (req, res) => {
const { rows } = await pool.query(
"SELECT r.area,COALESCE(SUM(r.weight_grams) FILTER(WHERE r.status<>'cancelled'),0)::numeric submitted_grams,COALESCE(SUM(r.weight_grams) FILTER(WHERE r.status='verified' AND NOT EXISTS(SELECT 1 FROM batch_returns br JOIN pickup_batches b ON b.id=br.batch_id WHERE br.return_id=r.id AND b.status<>'cancelled')),0)::numeric verified_grams,COUNT(*) FILTER(WHERE r.status='pending' AND NOT EXISTS(SELECT 1 FROM batch_returns br JOIN pickup_batches b ON b.id=br.batch_id WHERE br.return_id=r.id AND b.status<>'cancelled'))::int new_requests,COUNT(*) FILTER(WHERE r.status='verified' AND NOT EXISTS(SELECT 1 FROM batch_returns br JOIN pickup_batches b ON b.id=br.batch_id WHERE br.return_id=r.id AND b.status<>'cancelled'))::int ready_requests,COUNT(*) FILTER(WHERE r.status IN('pending','verified') AND NOT EXISTS(SELECT 1 FROM batch_returns br JOIN pickup_batches b ON b.id=br.batch_id WHERE br.return_id=r.id AND b.status<>'cancelled'))::int pending_requests,COUNT(*) FILTER(WHERE r.centre_id IS NULL AND r.status IN('pending','verified') AND NOT EXISTS(SELECT 1 FROM batch_returns br JOIN pickup_batches b ON b.id=br.batch_id WHERE br.return_id=r.id AND b.status<>'cancelled'))::int unassigned_requests,COALESCE((SELECT jsonb_object_agg(t.plastic_type,t.n) FROM (SELECT r2.plastic_type,COUNT(*)::int n FROM returns r2 WHERE r2.area=r.area AND r2.status IN('pending','verified') AND NOT EXISTS(SELECT 1 FROM batch_returns br2 JOIN pickup_batches b2 ON b2.id=br2.batch_id WHERE br2.return_id=r2.id AND b2.status<>'cancelled') GROUP BY r2.plastic_type) t),'{}'::jsonb) types,(SELECT COUNT(*) FROM drivers d JOIN vehicles v ON v.id=d.vehicle_id WHERE d.area=r.area AND d.status='available' AND v.status='available')::int available_drivers,(SELECT COUNT(*) FROM drivers d WHERE d.area=r.area AND d.status IN('assigned','on_route'))::int active_drivers FROM returns r WHERE $2='admin' OR r.centre_id IN(SELECT centre_id FROM centre_managers WHERE user_id=$1) OR (r.centre_id IS NULL AND EXISTS(SELECT 1 FROM centre_areas ca WHERE ca.area=r.area AND ca.centre_id IN(SELECT centre_id FROM centre_managers WHERE user_id=$1))) GROUP BY r.area ORDER BY r.area",
[req.user.id, req.user.role]
);

res.json({ areas: rows });
}));

app.get('/api/centre/companies', auth, roles('collection_center', 'admin'), asyncRoute(async (req, res) => {
const { rows } = await pool.query(
'SELECT id,name,address,latitude,longitude FROM companies WHERE address IS NOT NULL AND latitude IS NOT NULL AND longitude IS NOT NULL ORDER BY name'
);

res.json({ companies: rows });
}));

app.get('/api/centre/returns', auth, roles('collection_center', 'admin'), asyncRoute(async (req, res) => {
const { rows } = await pool.query(
"SELECT r.id,r.tracking_code,r.plastic_type,r.weight_grams,r.area,r.pickup_address,r.pickup_latitude,r.pickup_longitude,r.status FROM returns r WHERE r.area=$1 AND r.status='verified' AND ($2='admin' OR r.centre_id IN(SELECT centre_id FROM centre_managers WHERE user_id=$3) OR (r.centre_id IS NULL AND EXISTS(SELECT 1 FROM centre_areas ca WHERE ca.area=r.area AND ca.centre_id IN(SELECT centre_id FROM centre_managers WHERE user_id=$3)))) AND NOT EXISTS(SELECT 1 FROM batch_returns br JOIN pickup_batches b ON b.id=br.batch_id WHERE br.return_id=r.id AND b.status<>'cancelled') ORDER BY r.created_at",
[req.query.area, req.user.role, req.user.id]
);

res.json({ returns: rows });
}));

app.post('/api/centre/verify-area', auth, roles('collection_center', 'admin'), asyncRoute(async (req, res) => {
const q = await pool.query(
"UPDATE returns r SET status='verified',verified_at=now() WHERE r.area=$1 AND r.status='pending' AND ($2='admin' OR r.centre_id IN(SELECT centre_id FROM centre_managers WHERE user_id=$3) OR (r.centre_id IS NULL AND EXISTS(SELECT 1 FROM centre_areas ca WHERE ca.area=r.area AND ca.centre_id IN(SELECT centre_id FROM centre_managers WHERE user_id=$3)))) AND NOT EXISTS(SELECT 1 FROM batch_returns br JOIN pickup_batches b ON b.id=br.batch_id WHERE br.return_id=r.id AND b.status<>'cancelled') RETURNING r.id",
[req.body.area, req.user.role, req.user.id]
);

res.json({ verified: q.rowCount });
}));

app.get('/api/centre/drivers', auth, roles('collection_center', 'admin'), asyncRoute(async (req, res) => {
const area = String(req.query.area || '');

const { rows } = await pool.query(
"SELECT DISTINCT d.id,d.area,u.full_name,u.email,d.status driver_status,COALESCE(v.status,'missing') vehicle_status,COALESCE(v.capacity_grams,0)::numeric capacity_grams,(d.status='available' AND v.status='available') available,EXISTS(SELECT 1 FROM pickup_batches b WHERE b.driver_id=d.id AND b.status IN('assigned','accepted','in_progress','company_assigned','company_accepted','company_in_transit')) active_route FROM drivers d JOIN users u ON u.id=d.user_id LEFT JOIN vehicles v ON v.id=d.vehicle_id WHERE ($1='admin' OR EXISTS(SELECT 1 FROM centre_areas ca JOIN centre_managers cm ON cm.centre_id=ca.centre_id WHERE ca.area=d.area AND cm.user_id=$3)) AND ($2='' OR d.area=$2) ORDER BY d.area,u.full_name",
[req.user.role, area, req.user.id]
);

res.json({ drivers: rows });
}));

app.get('/api/centre/batches', auth, roles('collection_center', 'admin'), asyncRoute(async (req, res) => {
const { rows } = await pool.query(
`SELECT b.id,b.area,b.status,b.expected_grams,b.received_grams,b.scheduled_at,u.full_name driver_name,u.email driver_email,c.name company_name,COUNT(br.return_id)::int return_count FROM pickup_batches b LEFT JOIN drivers d ON d.id=b.driver_id LEFT JOIN users u ON u.id=d.user_id LEFT JOIN companies c ON c.id=b.company_id LEFT JOIN batch_returns br ON br.batch_id=b.id WHERE ($1='admin' OR b.centre_id IN(SELECT centre_id FROM centre_managers WHERE user_id=$2)) GROUP BY b.id,u.full_name,u.email,c.name ORDER BY b.created_at DESC`,
[req.user.role, req.user.id]
);

res.json({ batches: rows });
}));

app.post('/api/centre/batches', auth, roles('collection_center', 'admin'), asyncRoute(async (req, res) => {
if (req.body.scheduled_at && (!Number.isFinite(Date.parse(req.body.scheduled_at)) ||
    Date.parse(req.body.scheduled_at) < Date.now() - 60000))
throw Error('Choose a valid future pickup date and time.');
const cx = await pool.connect();

try {
await cx.query('BEGIN');

const centre = await cx.query(
"SELECT id FROM centres WHERE operating_status='active' AND id IN(SELECT centre_id FROM centre_managers WHERE user_id=$1) ORDER BY id LIMIT 1",
[req.user.id]
);

if (req.user.role === 'admin' && req.body.centre_id)
centre.rows[0] = { id: req.body.centre_id };

if (!centre.rows[0])
throw Error('This account has no active centre assigned. Ask the administrator to configure one before dispatch.');

const d = await cx.query(
"SELECT d.id,d.user_id,d.vehicle_id,v.capacity_grams,u.email,u.full_name FROM drivers d JOIN vehicles v ON v.id=d.vehicle_id JOIN users u ON u.id=d.user_id WHERE d.id=$1 AND d.area=$2 AND d.status='available' AND v.status='available' FOR UPDATE",
[req.body.driver_id, req.body.area]
);

if (!d.rows[0])
throw Error('Selected driver or vehicle is unavailable.');

const ids = Array.isArray(req.body.return_ids) ? req.body.return_ids : [];

if (!ids.length)
throw Error('Select at least one return.');

const list = await cx.query(
"SELECT r.id,r.weight_grams FROM returns r WHERE r.area=$1 AND (r.centre_id=$2 OR r.centre_id IS NULL) AND r.status='verified' AND r.id=ANY($3::uuid[]) AND NOT EXISTS(SELECT 1 FROM batch_returns br JOIN pickup_batches b ON b.id=br.batch_id WHERE br.return_id=r.id AND b.status<>'cancelled') FOR UPDATE",
[req.body.area, centre.rows[0].id, ids]
);

if (list.rowCount !== ids.length)
throw Error('A selected return is unavailable or belongs to another area.');

const grams = list.rows.reduce((n, x) => n + Number(x.weight_grams), 0);

if (grams > Number(d.rows[0].capacity_grams))
throw Error('Available vehicle capacity is below the selected batch weight.');

const batch = await cx.query(
"INSERT INTO pickup_batches(centre_id,area,driver_id,vehicle_id,status,expected_grams,scheduled_at) VALUES($1,$2,$3,$4,'assigned',$5,COALESCE($6::timestamptz,now()+interval '30 minutes')) RETURNING id",
[centre.rows[0].id, req.body.area, d.rows[0].id, d.rows[0].vehicle_id, grams, req.body.scheduled_at || null]
);

await cx.query(
'UPDATE returns SET centre_id=$1 WHERE id=ANY($2::uuid[]) AND centre_id IS NULL',
[centre.rows[0].id, ids]
);

for (const [index, id] of ids.entries())
await cx.query('INSERT INTO batch_returns(batch_id,return_id,stop_order) VALUES($1,$2,$3)', [batch.rows[0].id, id, index + 1]);

await cx.query("UPDATE drivers SET status='assigned' WHERE id=$1", [d.rows[0].id]);
await cx.query("UPDATE vehicles SET status='assigned' WHERE id=$1", [d.rows[0].vehicle_id]);

await cx.query('COMMIT');

io.to('driver-user:' + d.rows[0].user_id).emit('driver:assignment', {
batch_id: batch.rows[0].id,
kind: 'customer_pickup',
area: req.body.area,
driver_email: d.rows[0].email
});

res.status(201).json({
id: batch.rows[0].id,
expected_grams: grams,
driver_email: d.rows[0].email
});

} catch (e) {
await cx.query('ROLLBACK');
throw e;
} finally {
cx.release();
}
}));

app.post('/api/centre/batches/:id/receive', auth, roles('collection_center', 'admin'), asyncRoute(async (req, res) => {
const q = await pool.query(
"UPDATE pickup_batches SET status='received',received_at=now() WHERE id=$1 AND status='delivered' AND ($2='admin' OR centre_id IN(SELECT centre_id FROM centre_managers WHERE user_id=$3)) RETURNING id",
[req.params.id, req.user.role, req.user.id]
);

if (!q.rowCount)
throw Error('This batch is not waiting for collection-centre receipt.');

await pool.query(
"UPDATE returns r SET status='collected',collected_grams=COALESCE(r.collected_grams,r.weight_grams),collected_at=COALESCE(r.collected_at,now()) FROM batch_returns br WHERE br.return_id=r.id AND br.batch_id=$1 AND r.status='verified'",
[req.params.id]
);

res.json({ ok: true });
}));

app.post('/api/centre/batches/:id/company-dispatch', auth, roles('collection_center', 'admin'), asyncRoute(async (req, res) => {
const cx = await pool.connect();

try {
await cx.query('BEGIN');

const batch = await cx.query(
"SELECT b.id,b.centre_id,b.area,b.driver_id,b.vehicle_id FROM pickup_batches b WHERE b.id=$1 AND b.status='received' AND ($2='admin' OR b.centre_id IN(SELECT centre_id FROM centre_managers WHERE user_id=$3)) FOR UPDATE",
[req.params.id, req.user.role, req.user.id]
);

if (!batch.rowCount)
throw Error('The collection centre must receive this batch before sending it to a company.');

const dest = await cx.query(
'SELECT id FROM companies WHERE id=$1 AND address IS NOT NULL AND latitude IS NOT NULL AND longitude IS NOT NULL',
[req.body.company_id]
);

if (!dest.rowCount)
throw Error('Choose a company that has saved its receiving address and map pin.');

const driver = await cx.query(
"SELECT d.id,d.user_id,d.vehicle_id,u.email FROM drivers d JOIN vehicles v ON v.id=d.vehicle_id JOIN users u ON u.id=d.user_id WHERE d.id=$1 AND d.area=$2 AND d.status='available' AND v.status='available' FOR UPDATE",
[batch.rows[0].driver_id, batch.rows[0].area]
);

if (!driver.rowCount)
throw Error('The pickup driver or vehicle is not available for the company journey.');

await cx.query(
"UPDATE pickup_batches SET company_id=$2,status='company_assigned',scheduled_at=now() WHERE id=$1",
[batch.rows[0].id, dest.rows[0].id]
);

await cx.query("UPDATE drivers SET status='assigned' WHERE id=$1", [driver.rows[0].id]);
await cx.query("UPDATE vehicles SET status='assigned' WHERE id=$1", [driver.rows[0].vehicle_id]);

await cx.query('COMMIT');

io.to('driver-user:' + driver.rows[0].user_id).emit('driver:assignment', {
batch_id: batch.rows[0].id,
kind: 'company_delivery',
area: batch.rows[0].area,
driver_email: driver.rows[0].email
});

res.json({ ok: true, driver_email: driver.rows[0].email });

} catch (e) {
await cx.query('ROLLBACK');
throw e;
} finally {
cx.release();
}
}));

// ==========================================
// COMPANY
// ==========================================

app.get('/api/company/batches', auth, roles('company', 'admin'), asyncRoute(async (req, res) => {
const { rows } = await pool.query(
`SELECT b.id,b.area,b.status,b.expected_grams,b.received_grams,b.scheduled_at,COUNT(br.return_id)::int return_count FROM pickup_batches b JOIN batch_returns br ON br.batch_id=b.id WHERE b.company_id IN(SELECT company_id FROM company_users WHERE user_id=$1) OR $2='admin' GROUP BY b.id ORDER BY b.created_at DESC`,
[req.user.id, req.user.role]
);

res.json({ batches: rows });
}));

app.get('/api/company/location', auth, roles('company'), asyncRoute(async (req, res) => {
const { rows } = await pool.query(
'SELECT c.id,c.name,c.address,c.latitude,c.longitude FROM companies c JOIN company_users cu ON cu.company_id=c.id WHERE cu.user_id=$1',
[req.user.id]
);

if (!rows[0])
throw Error('This company account is not linked to a company profile. Ask the administrator to link it.');

res.json({ company: rows[0] });
}));

app.put('/api/company/location', auth, roles('company'), asyncRoute(async (req, res) => {
const address = String(req.body.address || '').trim();
const latitude = Number(req.body.latitude);
const longitude = Number(req.body.longitude);

if (!address)
throw Error('Enter the company receiving address.');

if (req.body.latitude == null || req.body.longitude == null ||
!Number.isFinite(latitude) || latitude < -90 || latitude > 90 ||
!Number.isFinite(longitude) || longitude < -180 || longitude > 180)
throw Error('Set the company location using GPS or the map.');

const { rows } = await pool.query(
'UPDATE companies c SET address=$1,latitude=$2,longitude=$3 FROM company_users cu WHERE cu.company_id=c.id AND cu.user_id=$4 RETURNING c.id,c.name,c.address,c.latitude,c.longitude',
[address, latitude, longitude, req.user.id]
);

if (!rows[0])
throw Error('This company account is not linked to a company profile. Ask the administrator to link it.');

res.json({ company: rows[0] });
}));

app.get('/api/company/map', auth, roles('company', 'admin'), asyncRoute(async (req, res) => {
const params = [req.user.role, req.user.id];

const [centres, drivers, destinations] = await Promise.all([
pool.query(
"SELECT DISTINCT 'centre' kind,c.id,c.name label,c.latitude,c.longitude FROM pickup_batches b JOIN centres c ON c.id=b.centre_id WHERE b.status IN('company_assigned','company_accepted','company_in_transit','company_delivered') AND ($1='admin' OR b.company_id IN(SELECT company_id FROM company_users WHERE user_id=$2))",
params
),
pool.query(
"SELECT DISTINCT ON(d.id) 'driver' kind,d.id,u.full_name label,l.latitude,l.longitude FROM pickup_batches b JOIN drivers d ON d.id=b.driver_id JOIN users u ON u.id=d.user_id JOIN driver_locations l ON l.driver_id=d.id WHERE b.status IN('company_assigned','company_accepted','company_in_transit','company_delivered') AND ($1='admin' OR b.company_id IN(SELECT company_id FROM company_users WHERE user_id=$2)) ORDER BY d.id,l.recorded_at DESC",
params
),
pool.query(
"SELECT DISTINCT 'company' kind,c.id,c.name label,c.latitude,c.longitude FROM companies c WHERE c.latitude IS NOT NULL AND c.longitude IS NOT NULL AND ($1='admin' OR c.id IN(SELECT company_id FROM company_users WHERE user_id=$2))",
params
)
]);

res.json({ locations: [...centres.rows, ...drivers.rows, ...destinations.rows] });
}));

app.post('/api/company/batches/:id/receive', auth, roles('company', 'admin'), asyncRoute(async (req, res) => {
const grams = Number(req.body.received_grams);

if (!(grams > 0))
throw Error('Received grams must be positive.');

const cx = await pool.connect();

try {
await cx.query('BEGIN');

const { rows } = await cx.query(
"SELECT b.* FROM pickup_batches b WHERE b.id=$1 AND b.status='company_delivered' AND ($2='admin' OR b.company_id IN(SELECT company_id FROM company_users WHERE user_id=$3)) FOR UPDATE",
[req.params.id, req.user.role, req.user.id]
);

const b = rows[0];

if (!b)
throw Error('Company-delivered batch not found.');

if (grams > b.expected_grams)
throw Error('Received weight cannot exceed expected batch weight.');

await cx.query(
"UPDATE pickup_batches SET status='completed',received_grams=$2,received_at=now() WHERE id=$1",
[b.id, grams]
);

const entries = await cx.query(
`SELECT r.customer_id,SUM(COALESCE(r.collected_grams,r.weight_grams))::numeric weight FROM batch_returns br JOIN returns r ON r.id=br.return_id WHERE br.batch_id=$1 GROUP BY r.customer_id`,
[b.id]
);

const total = entries.rows.reduce((n, x) => n + Number(x.weight), 0);

if (total > 0) {
for (const x of entries.rows) {
if (Number(x.weight) <= 0) continue;

const allocation = grams * Number(x.weight) / total;
const points = allocation * 100 / 30000;

await cx.query(
`INSERT INTO reward_transactions(batch_id,customer_id,confirmed_grams,points) VALUES($1,$2,$3,$4) ON CONFLICT(batch_id,customer_id) DO NOTHING`,
[b.id, x.customer_id, allocation, points]
);
}
}

await cx.query(
"UPDATE returns r SET status='received' FROM batch_returns br WHERE br.return_id=r.id AND br.batch_id=$1",
[b.id]
);

await cx.query('COMMIT');

if (b.centre_id)
io.to('centre:' + b.centre_id).emit('centre:batch-update', {
reason: 'company_received',
batch_id: b.id
});

res.json({ ok: true });

} catch (e) {
await cx.query('ROLLBACK');
throw e;
} finally {
cx.release();
}
}));

// ==========================================
// ANALYTICS
// ==========================================

const analyticsKg = grams => (Number(grams || 0) / 1000).toFixed(3);

app.get('/api/analytics', auth, roles('company', 'collection_center', 'admin'), asyncRoute(async (req, res) => {
const [totals, materials, receivedBatches] = await Promise.all([
pool.query("SELECT COALESCE(SUM(weight_grams),0)::numeric submitted,COUNT(*)::int count,COALESCE(SUM(weight_grams) FILTER(WHERE status NOT IN('received','cancelled')),0)::numeric pending FROM returns WHERE status<>'cancelled'"),
pool.query("SELECT plastic_type,COALESCE(SUM(weight_grams),0)::numeric grams,COUNT(*)::int count FROM returns WHERE status<>'cancelled' GROUP BY plastic_type ORDER BY SUM(weight_grams) DESC,plastic_type"),
pool.query("SELECT COALESCE((SELECT SUM(COALESCE(received_grams,expected_grams)) FROM pickup_batches WHERE status='completed'),0) + COALESCE((SELECT SUM(r.weight_grams) FROM returns r WHERE r.status='received' AND NOT EXISTS(SELECT 1 FROM batch_returns br JOIN pickup_batches b ON b.id=br.batch_id WHERE br.return_id=r.id AND b.status='completed')),0) AS received")
]);
const x = totals.rows[0];
const submitted = Number(x.submitted);
const received = Number(receivedBatches.rows[0].received);
const progress = submitted ? Math.min(100, Math.round(received * 100 / submitted)) : 0;

res.json({
metrics: {
aTotal: analyticsKg(submitted),
aCount: x.count,
aReceived: analyticsKg(received),
aPending: analyticsKg(x.pending),
aProgressText: `${progress}% received`,
aProgress: `${progress}%`
},
materials: materials.rows.map(r => ({ type: r.plastic_type, grams: Number(r.grams), count: r.count }))
});
}));

// ==========================================
// DRIVER LOCATION AND NEARBY PICKUPS
// ==========================================

function distanceInMeters(lat1, lon1, lat2, lon2) {
const rad = n => n * Math.PI / 180;
const R = 6371000;
const dLat = rad(lat2 - lat1);
const dLon = rad(lon2 - lon1);
const a = Math.sin(dLat / 2) ** 2 +
Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLon / 2) ** 2;

return 2 * R * Math.asin(Math.sqrt(a));
}

async function notifyNearbyStops(driverId, userId, batchId, centreId, latitude, longitude) {
const { rows } = await pool.query(
"SELECT r.id,r.tracking_code,r.area,r.weight_grams,r.pickup_address,r.pickup_latitude,r.pickup_longitude FROM returns r WHERE r.centre_id=$1 AND r.status='verified' AND r.pickup_latitude IS NOT NULL AND r.pickup_longitude IS NOT NULL AND NOT EXISTS(SELECT 1 FROM batch_returns br JOIN pickup_batches b ON b.id=br.batch_id WHERE br.return_id=r.id AND b.status<>'cancelled') ORDER BY r.created_at",
[centreId]
);

const nearby = rows.map(r => ({
...r,
distance_meters: Math.round(
distanceInMeters(latitude, longitude, Number(r.pickup_latitude), Number(r.pickup_longitude))
)
}))
.filter(r => r.distance_meters <= 1500)
.sort((a, b) => a.distance_meters - b.distance_meters)
.slice(0, 5);

for (const r of nearby) {
const saved = await pool.query(
'INSERT INTO driver_nearby_alerts(batch_id,driver_id,centre_id,return_id,distance_meters) VALUES($1,$2,$3,$4,$5) ON CONFLICT(batch_id,return_id) DO NOTHING RETURNING return_id',
[batchId, driverId, centreId, r.id, r.distance_meters]
);

if (saved.rowCount)
io.to('driver-user:' + userId).emit('driver:nearby-pickup', {
batch_id: batchId,
return_id: r.id,
tracking_code: r.tracking_code,
area: r.area,
weight_grams: r.weight_grams,
pickup_address: r.pickup_address,
distance_meters: r.distance_meters
});
}
}

// ==========================================
// DRIVER ASSIGNMENTS
// ==========================================

app.get('/api/driver/assignments', auth, roles('driver'), asyncRoute(async (req, res) => {
const { rows } = await pool.query(
"SELECT b.*,d.id driver_id,c.id centre_id,c.name centre_name,c.address centre_address,c.latitude centre_latitude,c.longitude centre_longitude,co.name company_name,co.address company_address,co.latitude company_latitude,co.longitude company_longitude,r.id return_id,r.status return_status,r.tracking_code,r.pickup_address,r.contact_mobile,r.pickup_latitude,r.pickup_longitude,r.weight_grams expected_return_grams,r.area,l.latitude driver_latitude,l.longitude driver_longitude FROM drivers d JOIN pickup_batches b ON b.driver_id=d.id JOIN centres c ON c.id=b.centre_id LEFT JOIN companies co ON co.id=b.company_id JOIN batch_returns br ON br.batch_id=b.id JOIN returns r ON r.id=br.return_id LEFT JOIN LATERAL(SELECT latitude,longitude FROM driver_locations WHERE driver_id=d.id ORDER BY recorded_at DESC LIMIT 1) l ON true WHERE d.user_id=$1 AND b.status NOT IN('received','completed','cancelled') ORDER BY b.scheduled_at,br.stop_order NULLS LAST,r.created_at,r.id",
[req.user.id]
);

res.json({ assignments: rows });
}));

app.get('/api/driver/nearby', auth, roles('driver'), asyncRoute(async (req, res) => {
const { rows } = await pool.query(
"SELECT a.batch_id,a.return_id,a.distance_meters,a.created_at,r.tracking_code,r.area,r.weight_grams,r.pickup_address,r.pickup_latitude,r.pickup_longitude,c.name centre_name FROM driver_nearby_alerts a JOIN drivers d ON d.id=a.driver_id JOIN pickup_batches b ON b.id=a.batch_id JOIN returns r ON r.id=a.return_id JOIN centres c ON c.id=a.centre_id WHERE d.user_id=$1 AND a.status='suggested' AND b.status='in_progress' ORDER BY a.distance_meters,a.created_at",
[req.user.id]
);

res.json({ nearby: rows });
}));

app.post('/api/driver/batches/:id/nearby/:return_id/:action', auth, roles('driver'), asyncRoute(async (req, res) => {
const action = req.params.action;

if (!['accept', 'dismiss'].includes(action))
throw Error('Choose accept or dismiss for this nearby pickup.');

const cx = await pool.connect();
let batch, returnRow;

try {
await cx.query('BEGIN');

const b = await cx.query(
"SELECT b.id,b.driver_id,b.centre_id,b.vehicle_id,b.expected_grams,b.status,v.capacity_grams FROM pickup_batches b JOIN drivers d ON d.id=b.driver_id LEFT JOIN vehicles v ON v.id=b.vehicle_id WHERE b.id=$1 AND d.user_id=$2 AND b.status='in_progress' FOR UPDATE OF b",
[req.params.id, req.user.id]
);

if (!b.rowCount)
throw Error('This pickup route is no longer active. Refresh the driver workspace.');

batch = b.rows[0];

const alert = await cx.query(
"SELECT a.return_id,a.status,r.area,r.weight_grams FROM driver_nearby_alerts a JOIN returns r ON r.id=a.return_id WHERE a.batch_id=$1 AND a.return_id=$2 AND a.driver_id=$3 AND a.centre_id=$4 AND a.status='suggested' AND r.status='verified' AND r.centre_id=$4 AND NOT EXISTS(SELECT 1 FROM batch_returns br JOIN pickup_batches pb ON pb.id=br.batch_id WHERE br.return_id=r.id AND pb.status<>'cancelled') FOR UPDATE OF a,r",
[batch.id, req.params.return_id, batch.driver_id, batch.centre_id]
);

if (!alert.rowCount)
throw Error('That nearby return is no longer available on this centre’s queue.');

returnRow = alert.rows[0];

if (action === 'accept') {
const newWeight = Number(batch.expected_grams) + Number(returnRow.weight_grams);

if (batch.capacity_grams == null || newWeight > Number(batch.capacity_grams))
throw Error('This return exceeds the vehicle’s remaining capacity. Ask the centre to assign another route.');

await cx.query(
'INSERT INTO batch_returns(batch_id,return_id,stop_order) SELECT $1,$2,COALESCE(MAX(stop_order),0)+1 FROM batch_returns WHERE batch_id=$1',
[batch.id, returnRow.return_id]
);

await cx.query(
'UPDATE pickup_batches SET expected_grams=$2 WHERE id=$1',
[batch.id, newWeight]
);

await cx.query(
"UPDATE driver_nearby_alerts SET status='accepted' WHERE batch_id=$1 AND return_id=$2",
[batch.id, returnRow.return_id]
);

} else {
await cx.query(
"UPDATE driver_nearby_alerts SET status='dismissed' WHERE batch_id=$1 AND return_id=$2",
[batch.id, returnRow.return_id]
);
}

await cx.query('COMMIT');

} catch (e) {
await cx.query('ROLLBACK');
throw e;
} finally {
cx.release();
}

if (action === 'accept')
io.to('centre:' + batch.centre_id).emit('centre:route-update', {
batch_id: batch.id,
area: returnRow.area,
return_id: returnRow.return_id
});

res.json({
ok: true,
status: action === 'accept' ? 'accepted' : 'dismissed'
});
}));

// ==========================================
// DRIVER JOURNEY ACTIONS
// ==========================================

app.post('/api/driver/batches/:id/:action', auth, roles('driver'), asyncRoute(async (req, res) => {
const action = req.params.action;

if (action === 'start') {
const latitude = Number(req.body.latitude);
const longitude = Number(req.body.longitude);

if (req.body.latitude == null || req.body.longitude == null ||
!Number.isFinite(latitude) || latitude < -90 || latitude > 90 ||
!Number.isFinite(longitude) || longitude < -180 || longitude > 180)
throw Error('Get a valid current GPS fix before starting live tracking.');

const cx = await pool.connect();
let batch, point;

try {
await cx.query('BEGIN');

const changed = await cx.query(
"UPDATE pickup_batches SET status=CASE status WHEN 'accepted' THEN 'in_progress' WHEN 'company_accepted' THEN 'company_in_transit' END WHERE id=$1 AND driver_id IN(SELECT id FROM drivers WHERE user_id=$2) AND status IN('accepted','company_accepted') RETURNING id,driver_id,centre_id,company_id,status",
[req.params.id, req.user.id]
);

if (!changed.rowCount)
throw Error('Assignment cannot start from its current status. Refresh the driver page and try again.');

batch = changed.rows[0];

await cx.query("UPDATE drivers SET status='on_route' WHERE id=$1", [batch.driver_id]);

const saved = await cx.query(
'INSERT INTO driver_locations(driver_id,latitude,longitude) VALUES($1,$2,$3) RETURNING recorded_at',
[batch.driver_id, latitude, longitude]
);

point = {
driver_id: batch.driver_id,
label: req.user.full_name || 'Active driver',
latitude,
longitude,
recorded_at: saved.rows[0].recorded_at
};

await cx.query('COMMIT');

} catch (e) {
await cx.query('ROLLBACK');
throw e;
} finally {
cx.release();
}

if (batch.status === 'in_progress')
await notifyNearbyStops(batch.driver_id, req.user.id, batch.id, batch.centre_id, latitude, longitude)
.catch(e => console.error('Nearby pickup lookup failed:', e.message));

if (batch.centre_id)
io.to('centre:' + batch.centre_id).emit('driver:location', point);

if (batch.company_id)
io.to('company:' + batch.company_id).emit('driver:location', point);

io.to('driver-user:' + req.user.id).emit('driver:location', point);
io.to('operations-admin').emit('driver:location', point);

return res.json({ ok: true, status: batch.status, location: point });
}

const actions = {
accept: {
assigned: 'accepted',
company_assigned: 'company_accepted'
},
deliver: {
in_progress: 'delivered',
company_in_transit: 'company_delivered'
}
};

const transitions = actions[action];

if (!transitions)
throw Error('Unknown action.');

let changed = null, updatedBatch = null;

for (const [from, to] of Object.entries(transitions)) {
const q = await pool.query(
"UPDATE pickup_batches SET status=$1,accepted_at=CASE WHEN $1='accepted' THEN now() ELSE accepted_at END WHERE id=$2 AND driver_id IN(SELECT id FROM drivers WHERE user_id=$3) AND status=$4 RETURNING id,centre_id,company_id",
[to, req.params.id, req.user.id, from]
);

if (q.rowCount) {
changed = to;
updatedBatch = q.rows[0];
break;
}
}

if (!changed)
throw Error('Assignment cannot transition from its current state.');

if (action === 'deliver') {
await pool.query("UPDATE drivers SET status='available' WHERE user_id=$1", [req.user.id]);

await pool.query(
"UPDATE vehicles SET status='available' WHERE id IN(SELECT vehicle_id FROM drivers WHERE user_id=$1)",
[req.user.id]
);

if (updatedBatch?.centre_id)
io.to('centre:' + updatedBatch.centre_id).emit('centre:batch-update', {
reason: 'driver_delivered',
batch_id: updatedBatch.id
});

if (updatedBatch?.company_id)
io.to('company:' + updatedBatch.company_id).emit('company:batch-update', {
reason: 'driver_delivered',
batch_id: updatedBatch.id
});
}

res.json({ ok: true, status: changed });
}));

app.post('/api/driver/returns/:id/outcome', auth, roles('driver'), asyncRoute(async (req, res) => {
const grams = Number(req.body.collected_grams);
const status = grams > 0 ? 'collected' : 'unsuccessful';

const q = await pool.query(
"UPDATE returns r SET status=$1,collected_grams=$2,collected_at=now() FROM batch_returns br JOIN pickup_batches b ON b.id=br.batch_id JOIN drivers d ON d.id=b.driver_id WHERE r.id=br.return_id AND br.return_id=$3 AND b.status='in_progress' AND d.user_id=$4 RETURNING r.id,b.centre_id",
[status, grams || 0, req.params.id, req.user.id]
);

if (!q.rowCount)
throw Error('Return is not assigned to your active journey.');

if (q.rows[0]?.centre_id)
io.to('centre:' + q.rows[0].centre_id).emit('centre:batch-update', {
reason: 'return_outcome',
return_id: q.rows[0].id
});

res.json({ ok: true });
}));

app.post('/api/driver/location', auth, roles('driver'), asyncRoute(async (req, res) => {
const { latitude, longitude } = req.body;

if (!Number.isFinite(Number(latitude)) || Number(latitude) < -90 || Number(latitude) > 90 ||
!Number.isFinite(Number(longitude)) || Number(longitude) < -180 || Number(longitude) > 180)
throw Error('Valid GPS coordinates are required.');

const q = await pool.query(
'SELECT id FROM drivers WHERE user_id=$1',
[req.user.id]
);

if (!q.rowCount)
throw Error('Driver profile unavailable.');

const point = {
driver_id: q.rows[0].id,
label: req.user.full_name || 'Active driver',
latitude: Number(latitude),
longitude: Number(longitude),
recorded_at: new Date().toISOString()
};

await pool.query(
'INSERT INTO driver_locations(driver_id,latitude,longitude) VALUES($1,$2,$3)',
[point.driver_id, point.latitude, point.longitude]
);

const access = await pool.query(
"SELECT DISTINCT centre_id,company_id FROM pickup_batches WHERE driver_id=$1 AND status IN('in_progress','company_in_transit')",
[point.driver_id]
);

for (const x of access.rows) {
if (x.centre_id)
io.to('centre:' + x.centre_id).emit('driver:location', point);

if (x.company_id)
io.to('company:' + x.company_id).emit('driver:location', point);
}

const activeRoute = await pool.query(
"SELECT id,centre_id FROM pickup_batches WHERE driver_id=$1 AND status='in_progress' ORDER BY scheduled_at DESC LIMIT 1",
[point.driver_id]
);

if (activeRoute.rows[0])
await notifyNearbyStops(point.driver_id, req.user.id, activeRoute.rows[0].id, activeRoute.rows[0].centre_id, point.latitude, point.longitude)
.catch(e => console.error('Nearby pickup lookup failed:', e.message));

io.to('driver-user:' + req.user.id).emit('driver:location', point);
io.to('operations-admin').emit('driver:location', point);

res.json({ ok: true });
}));

// ==========================================
// COLLECTION CENTRE LIVE MAP
// ==========================================

app.get('/api/centre/map', auth, roles('collection_center', 'admin'), asyncRoute(async (req, res) => {
const params = [req.user.role, req.user.id];

const [centres, drivers, pickups, destinations] = await Promise.all([
pool.query(
"SELECT 'centre' kind,name label,latitude,longitude,id FROM centres WHERE operating_status='active' AND ($1='admin' OR id IN(SELECT centre_id FROM centre_managers WHERE user_id=$2))",
params
),
pool.query(
"SELECT DISTINCT ON(d.id) 'driver' kind,d.id,u.full_name label,l.latitude,l.longitude FROM drivers d JOIN users u ON u.id=d.user_id JOIN pickup_batches b ON b.driver_id=d.id JOIN driver_locations l ON l.driver_id=d.id WHERE d.status='on_route' AND b.status IN('in_progress','company_in_transit') AND ($1='admin' OR b.centre_id IN(SELECT centre_id FROM centre_managers WHERE user_id=$2)) ORDER BY d.id,l.recorded_at DESC",
params
),
pool.query(
"SELECT 'pickup' kind,r.id,r.tracking_code label,r.pickup_latitude latitude,r.pickup_longitude longitude FROM returns r WHERE r.status IN('pending','verified') AND r.pickup_latitude IS NOT NULL AND ($1='admin' OR r.centre_id IN(SELECT centre_id FROM centre_managers WHERE user_id=$2) OR r.centre_id IS NULL)",
params
),
pool.query(
"SELECT DISTINCT 'company' kind,c.id,c.name label,c.latitude,c.longitude FROM pickup_batches b JOIN companies c ON c.id=b.company_id WHERE b.status IN('company_assigned','company_accepted','company_in_transit','company_delivered') AND c.latitude IS NOT NULL AND ($1='admin' OR b.centre_id IN(SELECT centre_id FROM centre_managers WHERE user_id=$2))",
params
)
]);

res.json({
locations: [...centres.rows, ...drivers.rows, ...pickups.rows, ...destinations.rows]
});
}));

// ==========================================
// ADMIN
// ==========================================

app.post('/api/admin/centres', auth, roles('admin'), asyncRoute(async (req, res) => {
const b = req.body;

if (!b.name || !b.address || !b.contact_info ||
!Number.isFinite(Number(b.latitude)) || !Number.isFinite(Number(b.longitude)))
throw Error('Verified centre name, full address, contact and coordinates are required.');

const cx = await pool.connect();

try {
await cx.query('BEGIN');

const c = await cx.query(
"INSERT INTO centres(name,address,latitude,longitude,contact_info,operating_status) VALUES($1,$2,$3,$4,$5,'inactive') RETURNING *",
[b.name, b.address, b.latitude, b.longitude, b.contact_info]
);

for (const a of (b.areas || [])) {
if (AREAS.includes(a))
await cx.query(
'INSERT INTO centre_areas(centre_id,area) VALUES($1,$2) ON CONFLICT DO NOTHING',
[c.rows[0].id, a]
);
}

if (b.manager_user_id)
await cx.query(
'INSERT INTO centre_managers(centre_id,user_id) VALUES($1,$2)',
[c.rows[0].id, b.manager_user_id]
);

await cx.query('COMMIT');

res.status(201).json(c.rows[0]);

} catch (e) {
await cx.query('ROLLBACK');
throw e;
} finally {
cx.release();
}
}));

app.patch('/api/admin/centres/:id/status', auth, roles('admin'), asyncRoute(async (req, res) => {
if (!['active', 'inactive', 'suspended'].includes(req.body.operating_status))
throw Error('Invalid operating status.');

const q = await pool.query(
'UPDATE centres SET operating_status=$1 WHERE id=$2 RETURNING id,operating_status',
[req.body.operating_status, req.params.id]
);

if (!q.rowCount)
return fail(res, new Error('Centre not found.'), 404);

res.json(q.rows[0]);
}));

app.post('/api/admin/batches/:id/company', auth, roles('admin'), asyncRoute(async (req, res) => {
const q = await pool.query(
"UPDATE pickup_batches SET company_id=$1 WHERE id=$2 AND status IN('assigned','accepted','in_progress','delivered') RETURNING id",
[req.body.company_id, req.params.id]
);

if (!q.rowCount)
throw Error('Received batch not found.');

res.json({ ok: true });
}));

app.get('/api/analytics/report', auth, roles('company', 'collection_center', 'admin'), asyncRoute(async (req, res) => {
const { rows } = await pool.query(
"SELECT r.id,r.tracking_code,r.area,r.plastic_type,r.weight_grams,r.status,r.created_at,r.collected_grams,r.collected_at,b.id batch_id FROM returns r LEFT JOIN LATERAL(SELECT p.id FROM batch_returns br JOIN pickup_batches p ON p.id=br.batch_id WHERE br.return_id=r.id AND p.status<>'cancelled' ORDER BY p.created_at DESC LIMIT 1) b ON true ORDER BY r.created_at DESC"
);
const reportRows = await attachPickupEstimates(pool, rows);
res.json({ csv: buildCsvReport(reportRows) });
}));

app.post('/api/admin/companies', auth, roles('admin'), asyncRoute(async (req, res) => {
const { name, user_id } = req.body;

if (!name || !user_id)
throw Error('Company name and company user are required.');

const cx = await pool.connect();

try {
await cx.query('BEGIN');

const c = await cx.query(
'INSERT INTO companies(name) VALUES($1) RETURNING id,name',
[name]
);

await cx.query(
'INSERT INTO company_users(company_id,user_id) VALUES($1,$2)',
[c.rows[0].id, user_id]
);

await cx.query('COMMIT');

res.status(201).json(c.rows[0]);

} catch (e) {
await cx.query('ROLLBACK');
throw e;
} finally {
cx.release();
}
}));

app.post('/api/admin/vehicles', auth, roles('admin'), asyncRoute(async (req, res) => {
const { registration, capacity_grams } = req.body;

if (!registration || !(Number(capacity_grams) > 0))
throw Error('Vehicle registration and positive capacity in grams are required.');

const { rows } = await pool.query(
'INSERT INTO vehicles(registration,capacity_grams) VALUES($1,$2) RETURNING *',
[registration, capacity_grams]
);

res.status(201).json(rows[0]);
}));

app.post('/api/admin/drivers', auth, roles('admin'), asyncRoute(async (req, res) => {
const { user_id, area, vehicle_id } = req.body;

if (!user_id || !AREAS.includes(area) || !vehicle_id)
throw Error('Driver user, service locality and vehicle are required.');

const cx = await pool.connect();

try {
await cx.query('BEGIN');

const d = await cx.query(
'INSERT INTO drivers(user_id,area,vehicle_id) VALUES($1,$2,$3) RETURNING *',
[user_id, area, vehicle_id]
);

await cx.query('COMMIT');

res.status(201).json(d.rows[0]);

} catch (e) {
await cx.query('ROLLBACK');
throw e;
} finally {
cx.release();
}
}));

// ==========================================
// ERROR HANDLING
// ==========================================

app.use((err, req, res, next) => {
console.error(err);

if (!res.headersSent)
fail(res, err, 500);
});

// ==========================================
// SOCKET.IO AUTHENTICATION AND LIVE ROOMS
// ==========================================

io.use((socket, next) => {
try {
socket.user = jwt.verify(socket.handshake.auth?.token, process.env.JWT_SECRET);
next();
} catch {
next(new Error('Unauthorized'));
}
});

io.on('connection', async s => {
try {
const u = s.user;

if (u.role === 'driver')
s.join('driver-user:' + u.id);

if (u.role === 'admin')
s.join('operations-admin');

if (u.role === 'collection_center') {
const q = await pool.query(
'SELECT centre_id FROM centre_managers WHERE user_id=$1',
[u.id]
);

q.rows.forEach(x => s.join('centre:' + x.centre_id));
}

if (u.role === 'company') {
const q = await pool.query(
'SELECT company_id FROM company_users WHERE user_id=$1',
[u.id]
);

q.rows.forEach(x => s.join('company:' + x.company_id));
}

} catch (e) {
console.error('Live map room setup failed:', e.message);
}
});

// ==========================================
// DATABASE SCHEMA UPDATES
// ==========================================

async function ensureReturnTrackingSchema() {
const exists = await pool.query(
"SELECT to_regclass('public.returns') AS table_name"
);

if (exists.rows[0]?.table_name) {
await pool.query('ALTER TABLE returns ADD COLUMN IF NOT EXISTS centre_id uuid');
await pool.query('ALTER TABLE returns ALTER COLUMN centre_id DROP NOT NULL');
await pool.query('ALTER TABLE returns ADD COLUMN IF NOT EXISTS tracking_code text');

await pool.query(`WITH names AS (
SELECT r.id,COALESCE(NULLIF(lower(trim(both '-' from regexp_replace(left(COALESCE(NULLIF(u.full_name,''),split_part(u.email,'@',1)),24),'[^a-zA-Z0-9]+','-','g'))),''),'customer') AS slug
FROM returns r JOIN users u ON u.id=r.customer_id WHERE r.tracking_code IS NULL
), numbered AS (
SELECT id,slug,row_number() OVER(PARTITION BY slug ORDER BY id) AS n FROM names
)
UPDATE returns r SET tracking_code=numbered.slug||'-'||lpad((1000+((numbered.n-1)%9000))::text,4,'0')
FROM numbered WHERE r.id=numbered.id`);

await pool.query('CREATE UNIQUE INDEX IF NOT EXISTS returns_tracking_code_uq ON returns(tracking_code)');
await pool.query('ALTER TABLE returns ALTER COLUMN tracking_code SET NOT NULL');
}

const companies = await pool.query(
"SELECT to_regclass('public.companies') AS table_name"
);

if (companies.rows[0]?.table_name) {
await pool.query('ALTER TABLE companies ADD COLUMN IF NOT EXISTS address text');
await pool.query('ALTER TABLE companies ADD COLUMN IF NOT EXISTS latitude numeric(9,6)');
await pool.query('ALTER TABLE companies ADD COLUMN IF NOT EXISTS longitude numeric(9,6)');
}
}

// ==========================================
// DEMO PUNE CENTRES
// ==========================================

// These are public Pune civic-service reference addresses, used only as DEMO map
// pins. PMC's property-tax directory does not state that these sites accept
// ReLoop plastic. Coordinates are approximate area pins, not surveyed entrances.

const demoCentres = [
{
area: 'Katraj',
name: 'DEMO ReLoop Centre - Katraj',
previousName: null,
address: 'DEMO map point near P.I.C.T. College Road, Bharati Vidyapeeth Back Gate, Katraj, Pune 411046 (PMC kiosk reference; not a confirmed ReLoop plastic facility).',
lat: 18.4575,
lon: 73.8677
},
{
area: 'Kondhwa',
name: 'DEMO ReLoop Centre - Kondhwa',
previousName: null,
address: 'DEMO map point near Katraj-Kondhwa Road, Kondhwa Budruk, Pune 411036 (PMC kiosk reference; not a confirmed ReLoop plastic facility).',
lat: 18.4651,
lon: 73.8894
},
{
area: 'Bibwewadi',
name: 'DEMO ReLoop Centre - Bibwewadi',
previousName: null,
address: 'DEMO map point near Sathe Smarak, Bibwewadi, Pune 411042 (PMC kiosk reference; not a confirmed ReLoop plastic facility).',
lat: 18.4698,
lon: 73.8648
},
{
area: 'Dhankawadi',
name: 'DEMO ReLoop Centre - Dhankawadi',
previousName: null,
address: 'DEMO map point near Survey No. 2, behind Sawant Corner, Katraj, Pune 411046 (PMC service-point reference; not a confirmed ReLoop plastic facility).',
lat: 18.4628,
lon: 73.8502
},
{
area: 'Warje',
name: 'DEMO ReLoop Centre - Warje',
previousName: null,
address: 'DEMO map point near Swpnashilp Commercial Building, Warje-Karvenagar, Pune 411038 (PMC ward-office reference; not a confirmed ReLoop plastic facility).',
lat: 18.4834,
lon: 73.8020
},
{
area: 'Baner',
name: 'DEMO ReLoop Centre - Aundh Baner',
previousName: 'DEMO ReLoop Centre - Baner',
address: 'DEMO map point near Indo Brehman Chowk, Aundh Bodygate, Pune 411007 (PMC ward-office reference; not a confirmed ReLoop plastic facility).',
lat: 18.5600,
lon: 73.8070
},
{
area: 'Viman Nagar',
name: 'DEMO ReLoop Centre - Yerawada',
previousName: 'DEMO ReLoop Centre - Wakad',
address: 'DEMO map point near Nagar Road, opposite Hotel Sargam, Yerawada, Pune 411006 (PMC ward-office reference; not a confirmed ReLoop plastic facility).',
lat: 18.5500,
lon: 73.8780
},
{
area: 'Hadapsar',
name: 'DEMO ReLoop Centre - Hadapsar',
previousName: null,
address: 'DEMO map point near Pandit J. Nehru Market, Hadapsar, Pune 411028 (PMC ward-office reference; not a confirmed ReLoop plastic facility).',
lat: 18.5089,
lon: 73.9260
}
];

async function ensureEightDemoCentres() {
if (!demoAccountsEnabled()) return;

for (const item of demoCentres) {
let centre = await pool.query(
'SELECT id FROM centres WHERE name=$1',
[item.name]
);

if (!centre.rowCount && item.previousName) {
centre = await pool.query(
'UPDATE centres SET name=$1 WHERE name=$2 RETURNING id',
[item.name, item.previousName]
);
}

if (!centre.rowCount) {
centre = await pool.query(
"INSERT INTO centres(name,address,latitude,longitude,contact_info,operating_status) VALUES($1,$2,$3,$4,$5,'active') RETURNING id",
[item.name, item.address, item.lat, item.lon, 'DEMO ONLY — no real collection contact']
);
} else {
await pool.query(
"UPDATE centres SET address=$2,latitude=$3,longitude=$4,contact_info='DEMO ONLY — no real collection contact',operating_status='active' WHERE id=$1",
[centre.rows[0].id, item.address, item.lat, item.lon]
);
}

await pool.query(
'DELETE FROM centre_areas WHERE centre_id=$1',
[centre.rows[0].id]
);

await pool.query(
'INSERT INTO centre_areas(centre_id,area) VALUES($1,$2) ON CONFLICT DO NOTHING',
[centre.rows[0].id, item.area]
);

item.id = centre.rows[0].id;
}
}

function demoAccountsEnabled() {
return process.env.ENABLE_DEMO_ACCOUNTS === 'true';
}

function demoAccountPassword() {
const password = process.env.DEMO_ACCOUNT_PASSWORD;
if (!password || password.length < 12)
throw Error('ENABLE_DEMO_ACCOUNTS=true requires DEMO_ACCOUNT_PASSWORD with at least 12 characters.');
if (Buffer.byteLength(password, 'utf8') > 72)
throw Error('DEMO_ACCOUNT_PASSWORD must not exceed 72 UTF-8 bytes for bcrypt.');
return password;
}

async function ensureDemoStaff() {
if (!demoAccountsEnabled()) return;

const password = demoAccountPassword();
const hash = await bcrypt.hash(password, 12);
const logins = [];
const companyEmail = 'company.demo@demo.reloop.test';
const cx = await pool.connect();

try {
await cx.query('BEGIN');

for (const item of demoCentres) {
const slug = item.area.toLowerCase().replace(/[^a-z0-9]+/g, '.');

const managerEmail = 'manager.' + slug + '@demo.reloop.test';
const driverEmail = 'driver.' + slug + '@demo.reloop.test';

for (const [email, role, fullName] of [
[managerEmail, 'collection_center', 'Demo Manager - ' + item.area],
[driverEmail, 'driver', 'Demo Driver - ' + item.area]
]) {
await cx.query(
'INSERT INTO users(email,password_hash,role,full_name,email_verified) VALUES($1,$2,$3,$4,true) ON CONFLICT(email) DO UPDATE SET password_hash=EXCLUDED.password_hash,role=EXCLUDED.role,full_name=EXCLUDED.full_name,email_verified=true',
[email, hash, role, fullName]
);
}

const manager = await cx.query(
'SELECT id FROM users WHERE email=$1',
[managerEmail]
);

await cx.query(
'INSERT INTO centre_managers(centre_id,user_id) VALUES($1,$2) ON CONFLICT DO NOTHING',
[item.id, manager.rows[0].id]
);

const vehicle = await cx.query(
'INSERT INTO vehicles(registration,capacity_grams) VALUES($1,100000) ON CONFLICT(registration) DO UPDATE SET registration=EXCLUDED.registration RETURNING id',
['DEMO-' + slug.toUpperCase().replaceAll('.', '-')]
);

const driver = await cx.query(
'SELECT id,user_id FROM drivers WHERE user_id=(SELECT id FROM users WHERE email=$1)',
[driverEmail]
);

if (!driver.rowCount) {
await cx.query(
'INSERT INTO drivers(user_id,area,vehicle_id,status) VALUES((SELECT id FROM users WHERE email=$1),$2,$3,\'available\') ON CONFLICT(user_id) DO NOTHING',
[driverEmail, item.area, vehicle.rows[0].id]
);
}

const linkedDriver = await cx.query(
"UPDATE drivers d SET area=$2,vehicle_id=COALESCE(d.vehicle_id,$3),status=CASE WHEN EXISTS(SELECT 1 FROM pickup_batches b WHERE b.driver_id=d.id AND b.status IN('assigned','accepted','in_progress','company_assigned','company_accepted','company_in_transit')) THEN CASE WHEN EXISTS(SELECT 1 FROM pickup_batches b WHERE b.driver_id=d.id AND b.status IN('in_progress','company_in_transit')) THEN 'on_route' ELSE 'assigned' END ELSE 'available' END WHERE d.user_id=(SELECT id FROM users WHERE email=$1) RETURNING d.id,d.vehicle_id",
[driverEmail, item.area, vehicle.rows[0].id]
);

await cx.query(
"UPDATE vehicles v SET status=CASE WHEN EXISTS(SELECT 1 FROM pickup_batches b WHERE b.vehicle_id=v.id AND b.status IN('assigned','accepted','in_progress','company_assigned','company_accepted','company_in_transit')) THEN 'assigned' ELSE 'available' END WHERE v.id=$1",
[linkedDriver.rows[0].vehicle_id]
);

logins.push({ managerEmail, driverEmail });
}

await cx.query(
"INSERT INTO users(email,password_hash,role,full_name,email_verified) VALUES($1,$2,'company','DEMO Pune Recycler',true) ON CONFLICT(email) DO UPDATE SET password_hash=EXCLUDED.password_hash,role=EXCLUDED.role,full_name=EXCLUDED.full_name,email_verified=true",
[companyEmail, hash]
);

const company = await cx.query(
"INSERT INTO companies(name,address,latitude,longitude) VALUES('DEMO Pune Recycler','DEMO receiving map point near central Pune; not a real recycling facility.',18.5204,73.8567) ON CONFLICT(name) DO UPDATE SET address=EXCLUDED.address,latitude=EXCLUDED.latitude,longitude=EXCLUDED.longitude RETURNING id"
);

const companyUser = await cx.query(
'SELECT id FROM users WHERE email=$1',
[companyEmail]
);

await cx.query(
'INSERT INTO company_users(company_id,user_id) VALUES($1,$2) ON CONFLICT DO NOTHING',
[company.rows[0].id, companyUser.rows[0].id]
);

await cx.query('COMMIT');
} catch (e) {
await cx.query('ROLLBACK');
throw e;
} finally {
cx.release();
}

console.log('\nReLoop DEMO workspace: 17 accounts initialized.');

for (const item of logins) {
console.log('Centre: ' + item.managerEmail + ' | Driver: ' + item.driverEmail);
}

console.log('Company: ' + companyEmail + ' (demo destination pre-set)');
console.log('These accounts and Pune map points are demonstrations; replace with authorized real accounts and confirmed receiving sites before real operations.\n');
}

// ==========================================
// DATABASE STARTUP
// ==========================================

async function applyDatabaseSetup() {
await pool.query('SELECT 1');

await pool.query(
fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8')
);

await pool.query(
fs.readFileSync(path.join(__dirname, 'migration.sql'), 'utf8')
);

await ensureReturnTrackingSchema();

const unlinked = await pool.query(
"SELECT u.id,u.full_name,u.email FROM users u LEFT JOIN company_users cu ON cu.user_id=u.id WHERE u.role='company' AND cu.user_id IS NULL"
);

for (const u of unlinked.rows) {
const name = String(u.full_name || u.email.split('@')[0]).trim() || 'Company';

const c = await pool.query(
'INSERT INTO companies(name) VALUES($1) ON CONFLICT(name) DO UPDATE SET name=EXCLUDED.name RETURNING id',
[name]
);

await pool.query(
'INSERT INTO company_users(company_id,user_id) VALUES($1,$2) ON CONFLICT DO NOTHING',
[c.rows[0].id, u.id]
);
}
}

// ==========================================
// START SERVER
// ==========================================

const port = Number(process.env.PORT || 3000);

Promise.resolve()
.then(() => {
if (demoAccountsEnabled()) demoAccountPassword();
})
.then(applyDatabaseSetup)
.then(ensureEightDemoCentres)
.then(ensureDemoStaff)
.then(() => server.listen(port, () => console.log(`ReLoop API listening on ${port}`)))
.catch(e => {
if (String(e.message).includes('client password must be a string')) {
console.error('Database startup failed: PostgreSQL did not receive a password.');
console.error('Create or edit the local .env file in the project folder.');
console.error('Set DATABASE_URL to your PostgreSQL connection URL, then run npm start again.');
} else {
console.error('Database startup setup failed:', e.message);
}
process.exitCode = 1;
pool.end().catch(() => {});
});
