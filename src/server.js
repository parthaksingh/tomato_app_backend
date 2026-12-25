'use strict';
const express = require('express');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { Pool } = require('pg');
const { createClient } = require('redis');

const app = express();
const pool = new Pool({ connectionString: process.env.DATABASE_URL || 'postgres://tomato:tomato@localhost:5432/tomato' });
const redis = createClient({ url: process.env.REDIS_URL || 'redis://localhost:6379' });
const secret = process.env.JWT_SECRET || 'local-development-secret-change-me';
const webhookSecret = process.env.PAYMENT_WEBHOOK_SECRET || 'whsec_aiopen_r2_test';
const radiusKm = Number(process.env.DISPATCH_RADIUS_KM || 5);
const offerSeconds = Number(process.env.OFFER_TIMEOUT_SECONDS || 30);
const hubs = new Map();
const streams = new Map();
const uid = (prefix) => `${prefix}_${crypto.randomUUID()}`;

function token(actor) {
  const head = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify({ sub: actor.id, role: actor.role, exp: Math.floor(Date.now() / 1000) + 86400 })).toString('base64url');
  const signature = crypto.createHmac('sha256', secret).update(`${head}.${body}`).digest('base64url');
  return `${head}.${body}.${signature}`;
}
function auth(req, res, next) {
  const value = req.get('authorization') || '';
  const jwt = value.startsWith('Bearer ') ? value.slice(7) : '';
  try {
    const [head, body, sig] = jwt.split('.');
    const expected = crypto.createHmac('sha256', secret).update(`${head}.${body}`).digest();
    const actual = Buffer.from(sig, 'base64url');
    if (!sig || actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) throw Error();
    const claims = JSON.parse(Buffer.from(body, 'base64url').toString());
    if (claims.exp < Date.now() / 1000) throw Error();
    req.actor = { id: claims.sub, role: claims.role };
    next();
  } catch { fail(res, 401, 'UNAUTHENTICATED', 'A valid bearer token is required.'); }
}
const requireRole = (...roles) => (req, res, next) => roles.includes(req.actor.role) ? next() : fail(res, 403, 'FORBIDDEN', 'This role cannot perform that action.');
function fail(res, status, code, message, details) { return res.status(status).json({ error: { code, message, ...(details ? { details } : {}) } }); }
function bad(res, message, details) { return fail(res, 400, 'VALIDATION_ERROR', message, details); }
function coords(lat, lng) { return Number.isFinite(Number(lat)) && Number.isFinite(Number(lng)) && Math.abs(Number(lat)) <= 90 && Math.abs(Number(lng)) <= 180; }
async function tx(fn) { const c = await pool.connect(); try { await c.query('BEGIN'); const out = await fn(c); await c.query('COMMIT'); return out; } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); } }
function publish(orderId, event) {
  const set = streams.get(orderId); if (set) for (const res of set) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
}
async function event(c, orderId, type, payload = {}) {
  const value = { type, order_id: orderId, at: new Date().toISOString(), ...payload };
  await c.query('INSERT INTO order_events(order_id,event) VALUES($1,$2)', [orderId, value]);
  publish(orderId, value);
}
function orderJson(row) { return { id: row.id, status: row.status, total: row.total, restaurant_id: row.restaurant_id, customer_id: row.customer_id, rider_id: row.rider_id, created_at: row.created_at, updated_at: row.updated_at }; }
function etaMinutes(fromLat, fromLng, toLat, toLng) {
  const rad = x => x * Math.PI / 180;
  const dLat = rad(toLat - fromLat), dLng = rad(toLng - fromLng);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(rad(fromLat)) * Math.cos(rad(toLat)) * Math.sin(dLng / 2) ** 2;
  const km = 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return Math.max(1, Math.ceil(km / 20 * 60));
}
async function getOrder(id) { const { rows } = await pool.query('SELECT * FROM orders WHERE id=$1', [id]); return rows[0]; }

app.use(express.json({ limit: '1mb', verify: (req, res, buf) => { req.rawBody = Buffer.from(buf); } }));
app.get('/', (req, res) => res.redirect(302, '/docs'));
app.get('/health', async (req, res) => res.json({ ok: true }));
app.get('/docs', (req, res) => res.type('html').send('<!doctype html><html><head><title>Tomato API</title><link rel="stylesheet" href="https://unpkg.com/swagger-ui-dist@5/swagger-ui.css"></head><body><div id="swagger-ui"></div><script src="https://unpkg.com/swagger-ui-dist@5/swagger-ui-bundle.js"></script><script>SwaggerUIBundle({url:"/openapi.json",dom_id:"#swagger-ui"})</script></body></html>'));
app.get('/openapi.json', (req, res) => res.sendFile(path.join(__dirname, '..', 'openapi.json')));

app.post('/api/eval/actors', async (req, res) => {
  if (process.env.ENABLE_EVAL_ACTORS !== 'true') return fail(res, 404, 'NOT_FOUND', 'Not found.');
  const { riders, restaurants, customers, near, rider_capacity = 2 } = req.body || {};
  if (![riders, restaurants, customers].every(Number.isInteger) || [riders, restaurants, customers].some(n => n < 0 || n > 1000) || !near || !coords(near.lat, near.lng) || !Number.isInteger(rider_capacity) || rider_capacity < 1) return bad(res, 'Invalid actor seed request.');
  const result = { riders: [], restaurants: [], customers: [] };
  await tx(async c => {
    for (const [role, count, key] of [['rider', riders, 'riders'], ['restaurant', restaurants, 'restaurants'], ['customer', customers, 'customers']]) {
      for (let i = 0; i < count; i++) {
        const id = uid(role); const capacity = role === 'rider' ? rider_capacity : 0;
        const lat = Number(near.lat) + (Math.random() - .5) * .01, lng = Number(near.lng) + (Math.random() - .5) * .01;
        await c.query('INSERT INTO actors(id,role,name,capacity,lat,lng,location_at) VALUES($1,$2,$3,$4,$5,$6,now())', [id, role, `${role}-${i + 1}`, capacity, lat, lng]);
        if (role === 'rider') { await redis.geoAdd('riders:geo', { longitude: lng, latitude: lat, member: id }); await redis.set(`rider:${id}:seen`, Date.now()); }
        result[key].push({ id, token: token({ id, role }), ...(role === 'rider' ? { capacity } : {}) });
      }
    }
  });
  res.status(201).json(result);
});

app.post('/api/orders', auth, requireRole('customer'), async (req, res) => {
  const key = req.get('idempotency-key');
  const { restaurant_id, total, lat, lng, delivery_location } = req.body || {};
  const point = delivery_location || { lat, lng };
  if (!key || key.length > 200) return bad(res, 'Idempotency-Key header is required (max 200 characters).');
  if (typeof restaurant_id !== 'string' || !Number.isInteger(total) || total < 0 || !point || !coords(point.lat, point.lng)) return bad(res, 'restaurant_id, non-negative integer total, and valid delivery coordinates are required.');
  try {
    const order = await tx(async c => {
      const { rows: restaurants } = await c.query("SELECT id FROM actors WHERE id=$1 AND role='restaurant'", [restaurant_id]);
      if (!restaurants[0]) throw Object.assign(Error('Restaurant not found.'), { status: 404, code: 'NOT_FOUND' });
      const { rows } = await c.query('INSERT INTO orders(id,customer_id,restaurant_id,status,total,lat,lng,idempotency_key) VALUES($1,$2,$3,\'PLACED\',$4,$5,$6,$7) ON CONFLICT(idempotency_key) DO NOTHING RETURNING *', [uid('ord'), req.actor.id, restaurant_id, total, Number(point.lat), Number(point.lng), key]);
      if (rows[0]) { await event(c, rows[0].id, 'order.status', { status: 'PLACED' }); return rows[0]; }
      const existing = await c.query('SELECT * FROM orders WHERE idempotency_key=$1', [key]);
      if (existing.rows[0].customer_id !== req.actor.id) throw Object.assign(Error('Idempotency key belongs to another customer.'), { status: 409, code: 'IDEMPOTENCY_CONFLICT' });
      return existing.rows[0];
    });
    res.status(201).json(orderJson(order));
  } catch (e) { if (e.status) return fail(res, e.status, e.code, e.message); throw e; }
});

app.post('/api/payments/webhook', async (req, res) => {
  const header = req.get('x-signature') || ''; const match = /^t=(\d+),v1=([a-f0-9]{64})$/.exec(header);
  if (!match) return fail(res, 401, 'INVALID_SIGNATURE', 'Invalid webhook signature.');
  const seconds = Number(match[1]); if (Math.abs(Date.now() / 1000 - seconds) > 300) return fail(res, 401, 'STALE_SIGNATURE', 'Webhook timestamp is outside the allowed window.');
  const expected = crypto.createHmac('sha256', webhookSecret).update(`${match[1]}.`).update(req.rawBody || '').digest(); const actual = Buffer.from(match[2], 'hex');
  if (!crypto.timingSafeEqual(expected, actual)) return fail(res, 401, 'INVALID_SIGNATURE', 'Invalid webhook signature.');
  const { id, type, data } = req.body || {};
  if (typeof id !== 'string' || type !== 'payment.succeeded' || !data || typeof data.order_id !== 'string' || !Number.isInteger(data.amount)) return bad(res, 'Invalid payment event.');
  try {
    const status = await tx(async c => {
      const prior = await c.query('SELECT id FROM payment_events WHERE id=$1', [id]); if (prior.rows[0]) throw Object.assign(Error('Payment event was already processed.'), { status: 409, code: 'REPLAYED_EVENT' });
      const { rows } = await c.query('SELECT * FROM orders WHERE id=$1 FOR UPDATE', [data.order_id]); const order = rows[0];
      if (!order) throw Object.assign(Error('Order not found.'), { status: 404, code: 'NOT_FOUND' });
      if (order.total !== data.amount) throw Object.assign(Error('Payment amount does not match order total.'), { status: 409, code: 'PAYMENT_AMOUNT_MISMATCH' });
      await c.query('INSERT INTO payment_events(id,order_id) VALUES($1,$2)', [id, order.id]);
      if (order.status === 'PLACED') { await c.query("UPDATE orders SET status='ACCEPTED',updated_at=now() WHERE id=$1", [order.id]); await event(c, order.id, 'order.status', { status: 'ACCEPTED' }); }
      return 'processed';
    });
    res.json({ ok: true, status });
  } catch (e) { if (e.status) return fail(res, e.status, e.code, e.message); throw e; }
});

const transitions = { ACCEPTED: ['READY'], READY: ['PICKED_UP'], PICKED_UP: ['DELIVERED'] };
app.post('/api/orders/:id/status', auth, async (req, res) => {
  const next = req.body?.status;
  if (!['READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'].includes(next)) return bad(res, 'status must be READY, PICKED_UP, DELIVERED, or CANCELLED.');
  try {
    const row = await tx(async c => {
      const { rows } = await c.query('SELECT * FROM orders WHERE id=$1 FOR UPDATE', [req.params.id]); const order = rows[0];
      if (!order) throw Object.assign(Error('Order not found.'), { status: 404, code: 'NOT_FOUND' });
      const authorized = req.actor.role === 'admin' || (req.actor.role === 'restaurant' && req.actor.id === order.restaurant_id && ['READY', 'CANCELLED'].includes(next)) || (req.actor.role === 'rider' && req.actor.id === order.rider_id && ['PICKED_UP', 'DELIVERED'].includes(next)) || (req.actor.role === 'customer' && req.actor.id === order.customer_id && next === 'CANCELLED');
      if (!authorized) throw Object.assign(Error('This actor cannot update this order.'), { status: 403, code: 'FORBIDDEN' });
      const legal = (transitions[order.status] || []).includes(next) || (next === 'CANCELLED' && ['PLACED', 'ACCEPTED'].includes(order.status));
      if (!legal) throw Object.assign(Error(`Illegal order transition ${order.status} -> ${next}.`), { status: 409, code: 'ILLEGAL_TRANSITION' });
      const updated = (await c.query('UPDATE orders SET status=$2,updated_at=now() WHERE id=$1 RETURNING *', [order.id, next])).rows[0];
      await event(c, order.id, 'order.status', { status: next });
      if (next === 'READY') await c.query('INSERT INTO dispatch_jobs(order_id) VALUES($1) ON CONFLICT DO NOTHING', [order.id]);
      if (next === 'CANCELLED') {
        if (order.rider_id) await c.query('UPDATE actors SET active_orders=GREATEST(0,active_orders-1) WHERE id=$1', [order.rider_id]);
        const { rows: pending } = await c.query("UPDATE offers SET status='REJECTED' WHERE order_id=$1 AND status='PENDING' RETURNING rider_id", [order.id]);
        for (const offer of pending) await c.query('UPDATE actors SET active_orders=GREATEST(0,active_orders-1) WHERE id=$1', [offer.rider_id]);
        await c.query('DELETE FROM dispatch_jobs WHERE order_id=$1', [order.id]);
      }
      if (next === 'DELIVERED' && order.rider_id) await c.query('UPDATE actors SET active_orders=GREATEST(0,active_orders-1) WHERE id=$1', [order.rider_id]);
      return updated;
    });
    if (next === 'READY') { try { await redis.lPush('dispatch:ready', req.params.id); } catch {} }
    res.json(orderJson(row));
  } catch (e) { if (e.status) return fail(res, e.status, e.code, e.message); throw e; }
});

app.post('/api/riders/:id/location', auth, requireRole('rider'), async (req, res) => {
  if (req.actor.id !== req.params.id) return fail(res, 403, 'FORBIDDEN', 'Riders may update only their own location.');
  const { lat, lng } = req.body || {}; if (!coords(lat, lng)) return bad(res, 'Valid lat and lng are required.');
  await pool.query('UPDATE actors SET lat=$2,lng=$3,location_at=now() WHERE id=$1 AND role=\'rider\'', [req.params.id, Number(lat), Number(lng)]);
  await redis.geoAdd('riders:geo', { longitude: Number(lng), latitude: Number(lat), member: req.params.id }); await redis.set(`rider:${req.params.id}:seen`, Date.now());
  await pool.query("INSERT INTO dispatch_jobs(order_id) SELECT id FROM orders WHERE status='READY' AND rider_id IS NULL AND NOT EXISTS (SELECT 1 FROM offers WHERE offers.order_id=orders.id AND offers.status='PENDING' AND offers.expires_at>now()) ORDER BY created_at LIMIT 100 ON CONFLICT DO NOTHING");
  const { rows } = await pool.query('SELECT id FROM orders WHERE rider_id=$1 AND status IN (\'READY\',\'PICKED_UP\')', [req.params.id]);
  for (const r of rows) {
    const order = await getOrder(r.id); const eta = etaMinutes(Number(lat), Number(lng), order.lat, order.lng);
    const update = { type: 'rider.location', order_id: r.id, lat: Number(lat), lng: Number(lng), eta_minutes: eta, at: new Date().toISOString() };
    await pool.query('INSERT INTO order_events(order_id,event) VALUES($1,$2)', [r.id, update]); publish(r.id, update);
  }
  res.json({ ok: true });
});

app.get('/api/riders/:id/offers', auth, async (req, res) => {
  if (req.actor.role !== 'admin' && !(req.actor.role === 'rider' && req.actor.id === req.params.id)) return fail(res, 403, 'FORBIDDEN', 'Riders may view only their own offers.');
  const { rows } = await pool.query("SELECT id AS offer_id,order_id FROM offers WHERE rider_id=$1 AND status='PENDING' AND expires_at>now() ORDER BY created_at", [req.params.id]);
  res.json({ offers: rows });
});
app.post('/api/riders/:id/offers/:offerId/accept', auth, requireRole('rider'), async (req, res) => {
  if (req.actor.id !== req.params.id) return fail(res, 403, 'FORBIDDEN', 'Riders may accept only their own offers.');
  try {
    const order = await tx(async c => {
      const { rows: offers } = await c.query('SELECT * FROM offers WHERE id=$1 AND rider_id=$2 FOR UPDATE', [req.params.offerId, req.actor.id]); const offer = offers[0];
      if (!offer || offer.status !== 'PENDING' || new Date(offer.expires_at) <= new Date()) throw Object.assign(Error('Offer expired or unavailable.'), { status: 409, code: 'OFFER_EXPIRED' });
      const { rows } = await c.query('SELECT * FROM orders WHERE id=$1 FOR UPDATE', [offer.order_id]); const o = rows[0];
      if (!o || o.status !== 'READY' || o.rider_id) throw Object.assign(Error('Order is no longer available.'), { status: 409, code: 'OFFER_UNAVAILABLE' });
      await c.query("UPDATE offers SET status='ACCEPTED' WHERE id=$1", [offer.id]); await c.query('UPDATE orders SET rider_id=$2,updated_at=now() WHERE id=$1', [o.id, req.actor.id]);
      await c.query("DELETE FROM offers WHERE order_id=$1 AND status='PENDING' AND id<>$2", [o.id, offer.id]);
      await c.query('DELETE FROM dispatch_jobs WHERE order_id=$1', [o.id]); await event(c, o.id, 'rider.assigned', { rider_id: req.actor.id });
      return (await c.query('SELECT * FROM orders WHERE id=$1', [o.id])).rows[0];
    });
    res.json(orderJson(order));
  } catch (e) { if (e.status) return fail(res, e.status, e.code, e.message); throw e; }
});

app.get('/api/orders/:id', auth, async (req, res) => {
  const order = await getOrder(req.params.id); if (!order) return fail(res, 404, 'NOT_FOUND', 'Order not found.');
  if (req.actor.role !== 'admin' && ![order.customer_id, order.restaurant_id, order.rider_id].includes(req.actor.id)) return fail(res, 403, 'FORBIDDEN', 'This order is not visible to this actor.');
  res.json(orderJson(order));
});
app.get('/api/orders/:id/track', auth, async (req, res) => {
  const order = await getOrder(req.params.id); if (!order) return fail(res, 404, 'NOT_FOUND', 'Order not found.');
  if (req.actor.role !== 'admin' && ![order.customer_id, order.restaurant_id, order.rider_id].includes(req.actor.id)) return fail(res, 403, 'FORBIDDEN', 'This order is not visible to this actor.');
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' }); res.flushHeaders();
  const set = streams.get(order.id) || new Set(); set.add(res); streams.set(order.id, set);
  let eta = null;
  if (order.rider_id && ['READY', 'PICKED_UP'].includes(order.status)) {
    const { rows } = await pool.query('SELECT lat,lng,location_at FROM actors WHERE id=$1', [order.rider_id]);
    const rider = rows[0];
    if (rider?.lat != null && rider.location_at && Date.now() - new Date(rider.location_at).getTime() <= 60000) eta = etaMinutes(rider.lat, rider.lng, order.lat, order.lng);
  }
  res.write(`event: order.snapshot\ndata: ${JSON.stringify({ type: 'order.snapshot', ...orderJson(order), eta_minutes: eta })}\n\n`);
  const heartbeat = setInterval(() => res.write(': heartbeat\n\n'), 15000);
  req.on('close', () => { clearInterval(heartbeat); set.delete(res); if (!set.size) streams.delete(order.id); });
});

app.post('/api/support/ask', auth, async (req, res) => {
  if (!['customer', 'admin'].includes(req.actor.role)) return fail(res, 403, 'FORBIDDEN', 'Support is available to customers and admins.');
  const question = String(req.body?.question || '').toLowerCase(); const orderId = req.body?.order_id;
  if (typeof orderId !== 'string') return bad(res, 'order_id and question are required.');
  const order = await getOrder(orderId); if (!order) return fail(res, 404, 'NOT_FOUND', 'Order not found.');
  if (req.actor.role === 'customer' && order.customer_id !== req.actor.id) return fail(res, 403, 'FORBIDDEN', 'This order is not visible to this actor.');
  let answer;
  if (question.includes('where') || question.includes('location')) {
    if (!order.rider_id) answer = `Order ${order.id} is ${order.status}. A rider has not been assigned yet.`;
    else {
      const { rows } = await pool.query('SELECT lat,lng,location_at FROM actors WHERE id=$1', [order.rider_id]); const rider = rows[0];
      if (rider?.lat == null || !rider.location_at || Date.now() - new Date(rider.location_at).getTime() > 60000) answer = `Order ${order.id} is ${order.status}. Rider location is not available yet.`;
      else answer = `Order ${order.id} is ${order.status}. The rider is at ${rider.lat}, ${rider.lng}; estimated arrival is about ${etaMinutes(rider.lat, rider.lng, order.lat, order.lng)} minutes.`;
    }
  } else if (question.includes('late') || question.includes('delay')) {
    const age = Math.max(0, Math.floor((Date.now() - new Date(order.updated_at).getTime()) / 60000));
    answer = ['DELIVERED', 'CANCELLED'].includes(order.status) ? `This order is ${order.status}.` : `Order ${order.id} is ${order.status}; it has been in this state for about ${age} minutes. The system has no recorded delay reason.`;
  } else return bad(res, 'Ask where the order is or why it is late.');
  res.json({ answer, order: orderJson(order), source: 'order_and_rider_records' });
});

app.get('/api/ops/delays', auth, requireRole('admin'), async (req, res) => {
  const { rows } = await pool.query("SELECT id,status,created_at,updated_at,rider_id FROM orders WHERE status NOT IN ('DELIVERED','CANCELLED') AND updated_at < now()-interval '15 minutes' ORDER BY updated_at LIMIT 200");
  res.json({ delays: rows.map(o => ({ order_id: o.id, status: o.status, minutes_in_status: Math.floor((Date.now() - new Date(o.updated_at).getTime()) / 60000), reason: o.status === 'READY' && !o.rider_id ? 'NO_AVAILABLE_RIDER' : o.status === 'PICKED_UP' ? 'DELIVERY_IN_PROGRESS' : o.status === 'PLACED' ? 'PAYMENT_OR_ACCEPTANCE_PENDING' : 'RESTAURANT_PREPARATION', confidence: 'heuristic_from_order_state' })) });
});

app.use((req, res) => fail(res, 404, 'NOT_FOUND', 'Route not found.'));
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  if (err instanceof SyntaxError && err.status === 400 && 'body' in err) return fail(res, 400, 'VALIDATION_ERROR', 'Request body must be valid JSON.');
  console.error(err); fail(res, 500, 'INTERNAL_ERROR', 'An unexpected error occurred.');
});

async function createOffer(orderId, tried = []) {
  const { rows: orderRows } = await pool.query("SELECT * FROM orders WHERE id=$1 AND status='READY' AND rider_id IS NULL", [orderId]); const order = orderRows[0]; if (!order) { await pool.query('DELETE FROM dispatch_jobs WHERE order_id=$1', [orderId]); return; }
  let nearby = [];
  try { nearby = await redis.geoSearch('riders:geo', { longitude: order.lng, latitude: order.lat }, { radius: radiusKm, unit: 'km' }, { SORT: 'ASC', COUNT: 100 }); } catch (e) { console.error('geo query failed', e.message); }
  for (const riderId of nearby) {
    if (tried.includes(riderId)) continue;
    const placed = await tx(async c => {
      const lockedOrder = await c.query("SELECT id FROM orders WHERE id=$1 AND status='READY' AND rider_id IS NULL FOR UPDATE", [orderId]);
      if (!lockedOrder.rows[0]) return 'done';
      const { rows } = await c.query("SELECT * FROM actors WHERE id=$1 AND role='rider' AND location_at>now()-interval '60 seconds' FOR UPDATE", [riderId]); const rider = rows[0];
      if (!rider || rider.active_orders >= rider.capacity) return false;
      const previous = await c.query('SELECT id FROM offers WHERE order_id=$1 AND rider_id=$2', [orderId, riderId]); if (previous.rows.length) return false;
      const pending = await c.query("SELECT id FROM offers WHERE order_id=$1 AND status='PENDING' AND expires_at>now()", [orderId]); if (pending.rows.length) return false;
      await c.query('UPDATE actors SET active_orders=active_orders+1 WHERE id=$1', [riderId]);
      await c.query("INSERT INTO offers(id,order_id,rider_id,status,expires_at) VALUES($1,$2,$3,'PENDING',now()+($4 * interval '1 second'))", [uid('off'), orderId, riderId, offerSeconds]);
      await event(c, orderId, 'rider.offer', { rider_id: riderId, expires_in_seconds: offerSeconds }); return true;
    });
    if (placed === 'done' || placed) return;
  }
  await pool.query('DELETE FROM dispatch_jobs WHERE order_id=$1', [orderId]);
}

async function workerTick() {
  // Expire timed-out offers and release their reserved capacity before trying the next rider.
  const expired = await pool.query("UPDATE offers SET status='EXPIRED' WHERE status='PENDING' AND expires_at<=now() RETURNING id,order_id,rider_id");
  for (const offer of expired.rows) {
    await tx(async c => {
      await c.query('UPDATE actors SET active_orders=GREATEST(0,active_orders-1) WHERE id=$1', [offer.rider_id]);
      await c.query("INSERT INTO dispatch_jobs(order_id) SELECT $1 WHERE EXISTS (SELECT 1 FROM orders WHERE id=$1 AND status='READY' AND rider_id IS NULL) ON CONFLICT DO NOTHING", [offer.order_id]);
      await event(c, offer.order_id, 'rider.offer_expired', { rider_id: offer.rider_id });
    });
  }
  const jobs = await pool.query('SELECT order_id FROM dispatch_jobs ORDER BY created_at LIMIT 50');
  for (const job of jobs.rows) await createOffer(job.order_id);
}

async function start() {
  await redis.connect();
  await pool.query(fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8'));
  setInterval(() => workerTick().catch(e => console.error('dispatch worker error', e)), 300);
  const port = Number(process.env.PORT || 3000);
  app.listen(port, () => console.log(`Tomato API listening on ${port}`));
}
start().catch(e => { console.error('startup failed', e); process.exit(1); });
