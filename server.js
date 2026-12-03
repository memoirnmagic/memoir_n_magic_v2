try { process.loadEnvFile(); } catch {}
const express = require('express'), { createClient } = require('@supabase/supabase-js'), multer = require('multer'),
  crypto = require('crypto'), path = require('path'), ExcelJS = require('exceljs'),
  helmet = require('helmet'), rateLimit = require('express-rate-limit'), nodemailer = require('nodemailer');
const E = process.env, PORT = E.PORT || 3000, BASE = (E.BASE_URL || `http://localhost:${PORT}`).replace(/\/$/, '');
if (!E.SUPABASE_URL || !E.SUPABASE_SERVICE_KEY) { console.error('Set SUPABASE_URL and SUPABASE_SERVICE_KEY'); process.exit(1); }
const sb = createClient(E.SUPABASE_URL, E.SUPABASE_SERVICE_KEY, { auth: { persistSession: false, autoRefreshToken: false } });
const must = async p => { const { data, error } = await p; if (error) throw new Error(error.message); return data; };
const w = fn => (q, s, n) => Promise.resolve(fn(q, s, n)).catch(n);

const DEF = {
  pricing: { character: 60, creative: 100, premiumPerPage: 10, urgent: 50, hydDelivery: 80, outsideDelivery: 0,
    printPerPage: { '6x6': 50, '8x8': 50, A5: 50, A4: 50, custom: 50 } },
  payment: { bank: 'Account name: [ADD]\nAccount no: [ADD]\nIFSC: [ADD]\nBank: [ADD]', upi: '[ADD UPI ID]', qr: '',
    instructions: 'Pay the total shown, then upload your screenshot and transaction ID. We verify every payment by hand before work begins.' },
  contact: { whatsapp: '', instagram: 'memoir_and_magic', instagramUrl: '', igqr: '', logo: '', hours: 'Mon–Sat, 10:00 am – 7:00 pm IST' },
  leadDays: { standard: 14, urgent: 7 },
  shipping: { mode: 'fixed', fixedCharge: 0, localCharge: 80, localCity: 'Hyderabad', weightG: 500, perPageG: 0, lengthCm: 22, breadthCm: 22, heightCm: 3, originPin: '', pickupName: '' }
};
const get = async k => { const r = await must(sb.from('settings').select('v').eq('k', k).maybeSingle()); return r ? r.v : DEF[k]; };
const set = (k, v) => must(sb.from('settings').upsert({ k, v }));
let SECRET;
const STATUSES = ['Order Received', 'Payment Verification', 'Story Development', 'Character Design', 'Illustration in Progress', 'Customer Approval', 'Printing', 'Quality Check', 'Dispatched', 'Delivered'];
const BIZ_EMAIL = E.BUSINESS_EMAIL || 'memoirnmagic@gmail.com';
const SC = ["Children's Stories", 'Friendship Stories', 'Love Stories'];

async function price(d) {
  const P = await get('pricing'), L = await get('leadDays'), n = +d.characters || 0, pg = +d.pages || 0;
  const physical = d.format !== 'pdf', hyd = /hyderabad/i.test(d.city || '');
  const r = { characters: n * P.character, printing: physical ? pg * (P.printPerPage[d.size] ?? P.printPerPage.custom) : 0,
    premium: physical && d.quality === 'premium' ? pg * P.premiumPerPage : 0, urgent: d.urgent ? P.urgent : 0,
    delivery: 0, creative: P.creative };
  r.deliveryToBeQuoted = false;
  if (physical) { const sh = /^\d{6}$/.test(d.pin || '') ? await shippingFor(d, pg) : { charge: 0, source: 'pending' }; r.delivery = sh.charge; r.deliveryToBeQuoted = !!sh.quote; r.shipping = { source: sh.source, serviceable: sh.serviceable ?? null, note: sh.note || '' }; }
  r.customSizeNote = d.size === 'custom';
  r.total = r.characters + r.printing + r.premium + r.urgent + r.delivery + r.creative;
  const dt = new Date(); dt.setDate(dt.getDate() + (d.urgent ? L.urgent : L.standard) + (physical ? 0 : -2));
  r.estDelivery = dt.toISOString().slice(0, 10);
  return r;
}
function validate(d) {
  const need = ['category', 'characters', 'story', 'pages', 'size', 'format', 'deliveryDate', 'name', 'phone', 'email'];
  for (const k of need) if (!String(d[k] ?? '').trim()) return `Please fill in: ${k}`;
  if (!(d.characters >= 1 && d.characters <= 12)) return 'Characters must be between 1 and 12';
  if (!Array.isArray(d.characterList) || d.characterList.length != d.characters || d.characterList.some(c => !String(c.name || '').trim())) return 'Please enter every character name';
  if (!(d.pages >= 4 && d.pages <= 100)) return 'Pages must be between 4 and 100';
  if (!/^\S+@\S+\.\S+$/.test(d.email)) return 'Enter a valid email address';
  if (String(d.phone).replace(/\D/g, '').length < 10) return 'Enter a valid phone number';
  if (d.format !== 'pdf') for (const k of ['address', 'city', 'state', 'pin']) if (!String(d[k] || '').trim()) return `Delivery ${k} is required for printed books`;
  if (d.pin && !/^\d{6}$/.test(d.pin)) return 'PIN code must be 6 digits';
  if (!d.consent) return 'Consent is required to submit photographs and details';
  return null;
}

// ---------- Delhivery (official API; every call stays on the server) ----------
const DLV_BASE = E.DELHIVERY_ENV === 'production' ? 'https://track.delhivery.com' : 'https://staging-express.delhivery.com';
const dlvOn = () => !!E.DELHIVERY_TOKEN, dlvCache = new Map();
const dlvFetch = async (p, opt = {}) => {
  const r = await fetch(DLV_BASE + p, { ...opt, headers: { Authorization: 'Token ' + E.DELHIVERY_TOKEN, Accept: 'application/json', ...opt.headers }, signal: AbortSignal.timeout(10000) });
  const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = t; }
  if (!r.ok) throw new Error(`Delhivery ${r.status}: ${String(t).slice(0, 160)}`); return j;
};
const cached = async (k, fn) => { const h = dlvCache.get(k); if (h && h.t > Date.now()) return h.v; const v = await fn(); if (v !== null) dlvCache.set(k, { v, t: Date.now() + 6 * 36e5 }); return v; };
const dlv = {
  serviceable: pin => cached('sv' + pin, async () => { try { const j = await dlvFetch(`/c/api/pin-codes/json/?filter_codes=${pin}`); const pc = j.delivery_codes?.[0]?.postal_code; return !!pc && (pc.pre_paid === 'Y' || pc.pre_paid === true); } catch (e) { console.error('delhivery serviceability:', e.message); return null; } }),
  rate: (o, d, g) => cached(`r${o}-${d}-${g}`, async () => { try { const j = await dlvFetch(`/api/kinko/v1/invoice/charges/.json?md=S&ss=Delivered&d_pin=${d}&o_pin=${o}&cgm=${g}&pt=Pre-paid&cod=0`); const v = +(Array.isArray(j) ? j[0] : j)?.total_amount; return v > 0 ? v : null; } catch (e) { console.error('delhivery rate:', e.message); return null; } })
};
const chargeG = (S, pages) => Math.max((+S.weightG || 500) + (pages || 0) * (+S.perPageG || 0), Math.round((+S.lengthCm || 0) * (+S.breadthCm || 0) * (+S.heightCm || 0) / 5), 1);
async function shippingFor(d, pages) {
  const S = await get('shipping'), pin = String(d.pin), hyd = (d.city || '').toLowerCase().includes((S.localCity || 'hyderabad').toLowerCase());
  const fixed = () => { const c = hyd && S.localCharge !== '' && S.localCharge != null ? +S.localCharge : +S.fixedCharge; return c > 0 ? { charge: c, source: 'fixed' } : { charge: 0, source: 'quote', quote: true }; };
  if (S.mode !== 'delhivery') return fixed();
  if (!dlvOn()) return { ...fixed(), note: 'Live courier rates are not connected yet, so our standard shipping charge applies' };
  const sv = await dlv.serviceable(pin);
  if (sv === false) return { charge: 0, source: 'unserviceable', serviceable: false, note: 'Delhivery cannot deliver to this PIN code yet. Please contact us and we will arrange another courier' };
  if (sv === null) return { ...fixed(), note: 'We could not reach Delhivery just now, so our standard shipping charge applies' };
  const rate = S.originPin ? await dlv.rate(S.originPin, pin, chargeG(S, pages)) : null;
  return rate ? { charge: Math.ceil(rate), source: 'delhivery', serviceable: true } : { ...fixed(), serviceable: true, note: 'Live rate unavailable, standard shipping charge applied' };
}

// ---------- notifications (real integrations; skipped unless configured) ----------
const mailer = E.SMTP_HOST ? nodemailer.createTransport({ host: E.SMTP_HOST, port: +E.SMTP_PORT || 587, secure: +E.SMTP_PORT === 465, auth: { user: E.SMTP_USER, pass: E.SMTP_PASS } }) : null;
const waPhone = p => { const x = String(p).replace(/\D/g, ''); return x.length === 10 ? '91' + x : x; };
async function sendMail(to, subject, text) {
  if (!mailer) return 'email: not configured (set SMTP_* in environment)';
  try { await mailer.sendMail({ from: E.MAIL_FROM || `Memoir & Magic <${BIZ_EMAIL}>`, to, subject, text }); return `email to ${to}: sent`; }
  catch (e) { return `email to ${to}: FAILED ${e.message}`; }
}
async function sendWA(to, params) {
  if (!E.WA_TOKEN || !E.WA_PHONE_ID || !E.WA_TEMPLATE) return 'whatsapp: not configured (set WA_* in environment)';
  try {
    const r = await fetch(`https://graph.facebook.com/v20.0/${E.WA_PHONE_ID}/messages`, { method: 'POST',
      headers: { Authorization: `Bearer ${E.WA_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ messaging_product: 'whatsapp', to: waPhone(to), type: 'template',
        template: { name: E.WA_TEMPLATE, language: { code: E.WA_LANG || 'en' }, components: [{ type: 'body', parameters: params.map(t => ({ type: 'text', text: String(t) })) }] } }) });
    return r.ok ? `whatsapp to ${to}: sent` : `whatsapp to ${to}: FAILED ${r.status} ${(await r.text()).slice(0, 120)}`;
  } catch (e) { return `whatsapp to ${to}: FAILED ${e.message}`; }
}
async function notify(id, event) {
  const o = await must(sb.from('orders').select('*').eq('id', id).single()), d = o.data, p = o.pricing;
  const summary = `Order ${id}\nCustomer: ${d.name}\nCategory: ${d.category}\nTotal: ₹${p.total}\nPayment: ${o.payment_status}\nTrack: ${BASE}/#track`;
  const log = [];
  log.push(await sendMail(BIZ_EMAIL, `[${event}] ${id} – ${d.name}`, `${summary}\n\nFull details:\n${JSON.stringify(d, null, 2)}`));
  log.push(await sendMail(d.email, `Memoir & Magic – ${event} (${id})`, `Hi ${d.name},\n\nThank you for choosing Memoir & Magic!\n\n${summary}\n\nWe verify payments manually and will update your tracking page as your story progresses.`));
  log.push(E.BUSINESS_WHATSAPP ? await sendWA(E.BUSINESS_WHATSAPP, [id, d.name, d.category, '₹' + p.total]) : 'whatsapp to business: BUSINESS_WHATSAPP not set');
  log.push(await sendWA(d.phone, [id, d.name, d.category, '₹' + p.total]));
  await must(sb.from('orders').update({ notify_log: [...(o.notify_log || []), { at: new Date().toISOString(), event, log }] }).eq('id', id));
}

// ---------- app ----------
const app = express(); app.set('trust proxy', 1);
app.use(helmet({ contentSecurityPolicy: { directives: { defaultSrc: ["'self'"], scriptSrc: ["'self'", "'unsafe-inline'"], styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'], fontSrc: ['https://fonts.gstatic.com'], imgSrc: ["'self'", 'data:', 'blob:'], frameSrc: ["'self'"], objectSrc: ["'none'"] } } }));
app.use(express.json({ limit: '100kb' }));
const lim = (n, m) => rateLimit({ windowMs: m * 60000, limit: n, standardHeaders: true, legacyHeaders: false });
const MAXMB = +E.MAX_UPLOAD_MB || 25;
const okExt = /\.(jpe?g|png|webp|pdf)$/i;
const up = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAXMB * 1024 * 1024, files: 30 },
  fileFilter: (q, f, cb) => cb(okExt.test(f.originalname) && /^(image\/(jpeg|png|webp)|application\/pdf)$/.test(f.mimetype) ? null : new Error(`Only JPG, PNG, WEBP or PDF files up to ${MAXMB} MB are allowed`), true) });
const store = async (bucket, f) => { const name = crypto.randomBytes(12).toString('hex') + path.extname(f.originalname).toLowerCase(); await must(sb.storage.from(bucket).upload(name, f.buffer, { contentType: f.mimetype })); return name; };
const del = (bucket, url) => { if (url) sb.storage.from(bucket).remove([path.basename(url)]).catch(() => {}); };
const serve = bucket => w(async (req, res) => {
  const { data, error } = await sb.storage.from(bucket).download(path.basename(req.params.name));
  if (error) return res.sendStatus(404);
  res.type(data.type || 'application/octet-stream'); res.set('Cache-Control', bucket === 'media' ? 'public, max-age=86400' : 'private, no-store');
  res.send(Buffer.from(await data.arrayBuffer()));
});

const sign = e => e + '.' + crypto.createHmac('sha256', SECRET).update('' + e).digest('hex');
const cookie = req => Object.fromEntries((req.headers.cookie || '').split(/;\s*/).map(c => c.split('=')).filter(c => c[1]));
const isAdmin = req => { const t = cookie(req).mm_admin || ''; const [e] = t.split('.'); return !!e && +e > Date.now() && t.length === sign(e).length && crypto.timingSafeEqual(Buffer.from(t), Buffer.from(sign(e))); };
const admin = (req, res, next) => isAdmin(req) ? next() : res.status(401).json({ error: 'Please log in' });
const sha = s => crypto.createHash('sha256').update(String(s)).digest();
app.post('/api/admin/login', lim(10, 15), (req, res) => {
  if (!E.ADMIN_PASSWORD) return res.status(500).json({ error: 'ADMIN_PASSWORD is not set' });
  if (!crypto.timingSafeEqual(sha(req.body.password), sha(E.ADMIN_PASSWORD))) return res.status(401).json({ error: 'Wrong password' });
  res.setHeader('Set-Cookie', `mm_admin=${sign(Date.now() + 8 * 3600e3)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=28800${BASE.startsWith('https') ? '; Secure' : ''}`);
  res.json({ ok: true });
});
app.post('/api/admin/logout', (q, res) => { res.setHeader('Set-Cookie', 'mm_admin=; HttpOnly; Path=/; Max-Age=0'); res.json({ ok: true }); });
app.get('/api/admin/me', (req, res) => res.json({ admin: isAdmin(req) }));

// ---------- public API ----------
app.get('/media/:name', (q, res, next) => /\.pdf$/i.test(q.params.name) ? res.sendStatus(404) : next(), serve('media')); // PDFs are never served publicly
app.get('/api/config', w(async (q, res) => res.json({ pricing: await get('pricing'), payment: await get('payment'), contact: await get('contact'), statuses: STATUSES, lead: await get('leadDays'), maxMb: MAXMB })));
app.post('/api/price', w(async (req, res) => res.json(await price(req.body || {}))));
const pubSample = s => { const n = (s.reader_pages?.length || s.pages?.length || 0); return { id: s.id, title: s.title, description: s.description, category: s.category, date: s.date, featured: s.featured, cover: s.cover, readable: n > 0, pageCount: n }; };
app.get('/api/samples', w(async (q, res) => res.json((await must(sb.from('samples').select('*').order('featured', { ascending: false }).order('date', { ascending: false }).order('id', { ascending: false }))).filter(s => s.published !== false).map(pubSample))));
const rTok = (id, e) => e + '.' + crypto.createHmac('sha256', SECRET).update(`r${id}.${e}`).digest('hex');
const rOk = (id, t) => { t = String(t || ''); const e = +t.split('.')[0]; return e > Date.now() && t.length === rTok(id, e).length && crypto.timingSafeEqual(Buffer.from(t), Buffer.from(rTok(id, e))); };
const pubBook = async id => { const s = await must(sb.from('samples').select('*').eq('id', id).maybeSingle()); return s && s.published !== false ? s : null; };
app.get('/api/samples/:id/read', lim(60, 15), w(async (req, res) => {
  const s = await pubBook(req.params.id), n = s ? (s.reader_pages?.length || s.pages?.length || 0) : 0;
  if (!n) return res.status(404).json({ error: 'This book is not available to read yet' });
  res.set('Cache-Control', 'no-store'); res.json({ token: rTok(s.id, Date.now() + 3600e3), count: n });
}));
app.get('/api/samples/:id/page/:n', lim(2000, 15), w(async (req, res) => {
  if (!rOk(req.params.id, req.query.t)) return res.sendStatus(403);
  const s = await pubBook(req.params.id); if (!s) return res.sendStatus(404);
  const priv = s.reader_pages?.length > 0, list = priv ? s.reader_pages : s.pages, name = list[+req.params.n]; if (!name) return res.sendStatus(404);
  const { data, error } = await sb.storage.from(priv ? 'private' : 'media').download(path.basename(name)); if (error) return res.sendStatus(404);
  res.set({ 'Content-Type': data.type || 'image/jpeg', 'Cache-Control': 'private, max-age=600', 'Content-Disposition': 'inline', 'X-Content-Type-Options': 'nosniff' });
  res.send(Buffer.from(await data.arrayBuffer()));
}));

app.post('/api/orders', lim(20, 60), up.array('photos', 8), w(async (req, res) => {
  let d; try { d = JSON.parse(req.body.data); } catch { return res.status(400).json({ error: 'Invalid order data' }); }
  const err = validate(d); if (err) return res.status(400).json({ error: err });
  d.consentAt = new Date().toISOString();
  const pr = await price(d); if (pr.shipping?.serviceable === false) return res.status(400).json({ error: pr.shipping.note }); const photos = []; for (const f of req.files || []) photos.push(await store('private', f));
  const id = 'MM-' + new Date().toISOString().slice(2, 10).replace(/-/g, '') + '-' + crypto.randomBytes(3).toString('hex').toUpperCase();
  await must(sb.from('orders').insert({ id, created: new Date().toISOString(), data: d, pricing: pr, payment_status: 'Awaiting payment', order_status: 'Order Received', est_delivery: pr.estDelivery, photos }));
  notify(id, 'New order').catch(e => console.error('notify', e.message));
  res.json({ id, pricing: pr });
}));
app.post('/api/orders/:id/payment', lim(20, 60), up.single('screenshot'), w(async (req, res) => {
  const o = await must(sb.from('orders').select('id,data').eq('id', req.params.id).maybeSingle());
  if (!o || o.data.email.toLowerCase() !== String(req.body.email || '').toLowerCase()) return res.status(404).json({ error: 'Order not found' });
  if (!req.file || !String(req.body.txn || '').trim()) return res.status(400).json({ error: 'Add your transaction ID and a payment screenshot' });
  const name = await store('private', req.file);
  await must(sb.from('orders').update({ txn_id: req.body.txn.trim().slice(0, 80), screenshot: name, payment_status: 'Submitted – awaiting verification', order_status: 'Payment Verification' }).eq('id', o.id));
  notify(o.id, 'Payment submitted').catch(e => console.error('notify', e.message));
  res.json({ ok: true });
}));
app.post('/api/track', lim(30, 15), w(async (req, res) => {
  const c = String(req.body.contact || '').trim().toLowerCase(), digits = c.replace(/\D/g, '');
  const o = await must(sb.from('orders').select('*').eq('id', String(req.body.id || '').trim().toUpperCase()).maybeSingle()), d = o && o.data;
  if (!o || !c || !(d.email.toLowerCase() === c || (digits.length >= 10 && d.phone.replace(/\D/g, '').slice(-10) === digits.slice(-10)))) return res.status(404).json({ error: 'We could not find an order with those details.' });
  const p = o.pricing;
  res.json({ id: o.id, category: d.category, characters: d.characters, pages: d.pages, size: d.size, quality: d.quality, format: d.format, total: p.total, deliveryToBeQuoted: p.deliveryToBeQuoted,
    payment_status: o.payment_status, order_status: o.order_status, est_delivery: o.est_delivery, tracking_no: o.tracking_no });
}));
const ART = { Art: ['Drawings & Sketches', 'Paintings', 'Cartoon Illustrations', 'Handmade Art', 'Custom Artwork', 'Other Creative Works'], Digital: ['Digital Illustrations', 'Mythological Art', 'Cartoon Illustrations', 'Character Designs', 'Digital Portraits', 'Custom Digital Artwork'] }, ART_ST = ['Available', 'Sold', 'Reserved', 'Made to order'];
app.get('/api/artworks', w(async (q, res) => res.json(await must(sb.from('artworks').select('*').order('id', { ascending: false })))));
app.post('/api/enquiries', lim(15, 60), up.single('reference'), w(async (req, res) => {
  const b = req.body, c = (v, n = 200) => String(v || '').trim().slice(0, n);
  if (!c(b.name) || !/^\S+@\S+\.\S+$/.test(b.email || '') || String(b.phone || '').replace(/\D/g, '').length < 10 || !c(b.description)) return res.status(400).json({ error: 'Please add your name, a valid email, a phone number and a description of your idea' });
  const d = { name: c(b.name), email: c(b.email), phone: c(b.phone), artwork: c(b.artwork) || 'Custom artwork', description: c(b.description, 3000), budget: c(b.budget), date: c(b.date) };
  const ref = req.file ? await store('private', req.file) : null;
  await must(sb.from('enquiries').insert({ created: new Date().toISOString(), data: d, ref_file: ref }));
  sendMail(BIZ_EMAIL, `Art enquiry from ${d.name}`, Object.entries(d).map(([k, v]) => `${k}: ${v}`).join('\n') + (ref ? '\n\n(Reference image saved: view it in the admin dashboard)' : ''));
  res.json({ ok: true });
}));
app.post('/api/contact', lim(10, 60), w(async (req, res) => {
  const { name, email, message } = req.body || {};
  if (!name || !/^\S+@\S+\.\S+$/.test(email || '') || !message) return res.status(400).json({ error: 'Please fill in your name, a valid email and a message' });
  await must(sb.from('messages').insert({ created: new Date().toISOString(), name: name.slice(0, 100), email: email.slice(0, 120), body: message.slice(0, 3000) }));
  sendMail(BIZ_EMAIL, `Website enquiry from ${name}`, `${email}\n\n${message}`);
  res.json({ ok: true });
}));

// ---------- admin API ----------
const A = express.Router(); A.use(admin); app.use('/api/admin', A);
const allOrders = () => must(sb.from('orders').select('*').order('created', { ascending: false }));
A.get('/stats', w(async (q, res) => {
  const all = await allOrders(), paid = all.filter(o => o.payment_status === 'Verified (paid)'), mon = new Date().toISOString().slice(0, 7);
  res.json({ total: all.length, fresh: all.filter(o => o.order_status === 'Order Received' && o.payment_status === 'Awaiting payment').length,
    pendingPayments: all.filter(o => o.payment_status.startsWith('Submitted')).length,
    inProgress: all.filter(o => ['Story Development', 'Character Design', 'Illustration in Progress', 'Customer Approval', 'Printing', 'Quality Check'].includes(o.order_status)).length,
    completed: all.filter(o => o.order_status === 'Delivered').length, dispatched: all.filter(o => o.order_status === 'Dispatched').length,
    sales: paid.reduce((s, o) => s + o.pricing.total, 0), monthSales: paid.filter(o => o.created.startsWith(mon)).reduce((s, o) => s + o.pricing.total, 0),
    messages: await must(sb.from('messages').select('*').order('id', { ascending: false }).limit(50)) });
}));
A.get('/orders', w(async (req, res) => {
  const f = req.query, q = (f.q || '').toLowerCase();
  res.json((await allOrders()).filter(o => (!q || o.id.toLowerCase().includes(q) || o.data.name.toLowerCase().includes(q)) && (!f.category || o.data.category === f.category) &&
    (!f.payment || o.payment_status === f.payment) && (!f.status || o.order_status === f.status) && (!f.from || o.created.slice(0, 10) >= f.from) && (!f.to || o.created.slice(0, 10) <= f.to)));
}));
A.get('/file/:name', serve('private'));
A.patch('/orders/:id', w(async (req, res) => {
  const o = await must(sb.from('orders').select('*').eq('id', req.params.id).maybeSingle()); if (!o) return res.sendStatus(404);
  const b = req.body, pr = o.pricing;
  if (b.delivery !== undefined && b.delivery !== '') { pr.total += +b.delivery - pr.delivery; pr.delivery = +b.delivery; pr.deliveryToBeQuoted = false; }
  await must(sb.from('orders').update({ payment_status: b.payment_status ?? o.payment_status, order_status: b.order_status ?? o.order_status, est_delivery: b.est_delivery ?? o.est_delivery,
    tracking_no: b.tracking_no ?? o.tracking_no, notes: b.notes ?? o.notes, pricing: pr }).eq('id', o.id));
  res.json({ ok: true });
}));
A.get('/export.xlsx', w(async (q, res) => {
  const wb = new ExcelJS.Workbook(), ws = wb.addWorksheet('Orders');
  const cols = ['Order ID', 'Order date', 'Customer name', 'Email', 'Phone', 'Category', 'Character count', 'Character names', 'Page count', 'Book size', 'Print quality', 'Format', 'Delivery date', 'Delivery address', 'Character charges', 'Printing charges', 'Premium charges', 'Urgent charges', 'Delivery charges', 'Creative charges', 'Total amount', 'Payment status', 'Order status'];
  ws.columns = cols.map(h => ({ header: h, width: Math.max(14, h.length + 2) })); ws.getRow(1).font = { bold: true };
  (await allOrders()).reverse().forEach(({ id, created, data: d, pricing: p, payment_status, order_status }) =>
    ws.addRow([id, created.slice(0, 10), d.name, d.email, d.phone, d.category, d.characters, d.characterList.map(c => c.name + (c.age ? ` (${c.age})` : '')).join(', '), d.pages, d.size, d.quality, d.format, d.deliveryDate,
      [d.address, d.city, d.state, d.pin].filter(Boolean).join(', '), p.characters, p.printing, p.premium, p.urgent, p.delivery, p.creative, p.total, payment_status, order_status]));
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', 'attachment; filename="memoir-and-magic-orders.xlsx"');
  await wb.xlsx.write(res); res.end();
}));
const sf = up.fields([{ name: 'cover', maxCount: 1 }, { name: 'pages', maxCount: 20 }, { name: 'pdf', maxCount: 1 }]);
const sampleSave = w(async (req, res) => {
  const b = req.body, f = req.files || {}, id = req.params.id, old = id ? await must(sb.from('samples').select('*').eq('id', id).maybeSingle()) : null;
  if (!b.title || !SC.includes(b.category) || (!old && !f.cover)) return res.status(400).json({ error: 'Title, category and a cover image are required' });
  const one = async a => a?.[0] ? '/media/' + await store('media', a[0]) : null;
  const newCover = await one(f.cover), newPdfPriv = f.pdf?.[0] ? await store('private', f.pdf[0]) : null, cover = newCover || old?.cover, pdf = old?.pdf || null;
  let pages = old ? old.pages : [];
  if (b.clearPages === '1') { pages.forEach(p => del('media', p)); pages = []; }
  for (const x of f.pages || []) pages.push('/media/' + await store('media', x));
  if (old && newCover) del('media', old.cover); if (old && newPdfPriv) { del('private', old.pdf_private); (old.reader_pages || []).forEach(p => del('private', p)); }
  const row = { title: b.title, description: b.description || '', category: b.category, date: b.date || new Date().toISOString().slice(0, 10), featured: b.featured === '1' ? 1 : 0, cover, pages, pdf, pdf_private: newPdfPriv || old?.pdf_private || null, ...(newPdfPriv ? { reader_pages: [], published: false } : {}) };
  const saved = await must(old ? sb.from('samples').update(row).eq('id', id).select('id').single() : sb.from('samples').insert(row).select('id').single());
  res.json({ ok: true, id: saved.id, needsPages: !!newPdfPriv });
});
A.post('/samples', sf, sampleSave); A.put('/samples/:id', sf, sampleSave);
A.get('/samples', w(async (q, res) => res.json(await must(sb.from('samples').select('*').order('id', { ascending: false })))));
A.post('/samples/:id/pages', up.array('pages', 12), w(async (req, res) => { const names = []; for (const f of req.files || []) names.push(await store('private', f)); res.json({ names }); }));
A.post('/samples/:id/finish', w(async (req, res) => {
  const names = (req.body.pages || []).map(n => path.basename(String(n))); if (!names.length || names.some(n => !/^[a-f0-9]+\.jpe?g$/.test(n))) return res.status(400).json({ error: 'No valid pages received. Nothing was published.' });
  await must(sb.from('samples').update({ reader_pages: names, published: true }).eq('id', req.params.id)); res.json({ ok: true, pages: names.length });
}));
A.delete('/samples/:id', w(async (req, res) => {
  const s = await must(sb.from('samples').select('*').eq('id', req.params.id).maybeSingle());
  if (s) { del('media', s.cover); del('media', s.pdf); del('private', s.pdf_private); (s.reader_pages || []).forEach(p => del('private', p)); s.pages.forEach(p => del('media', p)); await must(sb.from('samples').delete().eq('id', s.id)); }
  res.json({ ok: true });
}));
const artSave = w(async (req, res) => {
  const b = req.body, id = req.params.id, old = id ? await must(sb.from('artworks').select('*').eq('id', id).maybeSingle()) : null;
  if (!String(b.title || '').trim() || !ART[b.section === 'Digital' ? 'Digital' : 'Art'].includes(b.category) || !ART_ST.includes(b.status) || (!old && !req.file)) return res.status(400).json({ error: 'Title, category, status and an image are required' });
  const price = b.price === '' || b.price == null ? null : +b.price; if (price !== null && !(price >= 0)) return res.status(400).json({ error: 'Price must be a number' });
  const image = req.file ? '/media/' + await store('media', req.file) : old.image; if (old && req.file) del('media', old.image);
  const row = { title: b.title.trim(), description: b.description || '', section: b.section === 'Digital' ? 'Digital' : 'Art', category: b.category, price, status: b.status, dimensions: b.dimensions || '', image };
  await must(old ? sb.from('artworks').update(row).eq('id', id) : sb.from('artworks').insert({ ...row, created: new Date().toISOString() }));
  res.json({ ok: true });
});
A.post('/artworks', up.single('image'), artSave); A.put('/artworks/:id', up.single('image'), artSave);
A.delete('/artworks/:id', w(async (req, res) => { const a = await must(sb.from('artworks').select('*').eq('id', req.params.id).maybeSingle()); if (a) { del('media', a.image); await must(sb.from('artworks').delete().eq('id', a.id)); } res.json({ ok: true }); }));
A.get('/enquiries', w(async (q, res) => res.json(await must(sb.from('enquiries').select('*').order('id', { ascending: false })))));
A.get('/shipping', w(async (q, res) => res.json({ settings: await get('shipping'), configured: dlvOn(), env: E.DELHIVERY_ENV === 'production' ? 'production' : 'staging' })));
A.get('/shipping/check', w(async (req, res) => {
  if (!dlvOn()) return res.status(400).json({ error: 'Delhivery is not connected. Add DELHIVERY_TOKEN to your environment.' });
  const pin = String(req.query.pin || ''); if (!/^\d{6}$/.test(pin)) return res.status(400).json({ error: 'Enter a 6-digit PIN code' });
  const S = await get('shipping'), sv = await dlv.serviceable(pin); res.json({ serviceable: sv, rate: sv && S.originPin ? await dlv.rate(S.originPin, pin, chargeG(S, 20)) : null });
}));
const needDlv = (res) => { if (dlvOn()) return false; res.status(400).json({ error: 'Delhivery is not connected. Add DELHIVERY_TOKEN to your environment, or type the tracking number in manually.' }); return true; };
A.post('/orders/:id/shipment', w(async (req, res) => {
  if (needDlv(res)) return;
  const o = await must(sb.from('orders').select('*').eq('id', req.params.id).maybeSingle()), S = await get('shipping'); if (!o) return res.sendStatus(404);
  const d = o.data; if (d.format === 'pdf') return res.status(400).json({ error: 'This is a PDF-only order, so there is nothing to ship' });
  if (!S.pickupName) return res.status(400).json({ error: 'Add your registered Delhivery pickup location name in Shipping settings first' });
  const sv = await dlv.serviceable(d.pin); if (sv !== true) return res.status(400).json({ error: sv === false ? 'Delhivery does not serve this PIN code' : 'Could not verify serviceability right now. Try again, or enter a tracking number manually' });
  const g = chargeG(S, d.pages), data = { shipments: [{ name: d.name, add: d.address, pin: d.pin, city: d.city, state: d.state, country: 'India', phone: String(d.phone).replace(/\D/g, '').slice(-10), order: o.id, payment_mode: 'Prepaid', products_desc: 'Personalised illustrated storybook', quantity: '1', total_amount: String(o.pricing.total), cod_amount: '0', weight: String(g), shipment_length: String(S.lengthCm), shipment_width: String(S.breadthCm), shipment_height: String(S.heightCm) }], pickup_location: { name: S.pickupName } };
  const r = await dlvFetch('/api/cmu/create.json', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ format: 'json', data: JSON.stringify(data) }) });
  const pk = r.packages?.[0]; if (!r.success || !pk?.waybill) return res.status(400).json({ error: 'Delhivery rejected the shipment: ' + String(pk?.remarks || r.rmk || JSON.stringify(r)).slice(0, 200) });
  await must(sb.from('orders').update({ tracking_no: pk.waybill }).eq('id', o.id)); res.json({ ok: true, waybill: pk.waybill });
}));
A.get('/orders/:id/label', w(async (req, res) => {
  if (needDlv(res)) return;
  const o = await must(sb.from('orders').select('tracking_no').eq('id', req.params.id).maybeSingle()); if (!o?.tracking_no) return res.status(400).json({ error: 'No tracking number on this order yet' });
  const r = await fetch(DLV_BASE + `/api/p/packing_slip?wbns=${encodeURIComponent(o.tracking_no)}&pdf=true`, { headers: { Authorization: 'Token ' + E.DELHIVERY_TOKEN } });
  if ((r.headers.get('content-type') || '').includes('pdf')) { res.type('pdf'); return res.send(Buffer.from(await r.arrayBuffer())); }
  const j = await r.json().catch(() => null), link = j?.packages?.[0]?.pdf_download_link || j?.pdf_download_link;
  if (link) return res.redirect(link); res.status(502).json({ error: 'Delhivery did not return a label. Check the waybill and your account.' });
}));
A.post('/orders/:id/track', w(async (req, res) => {
  if (needDlv(res)) return;
  const o = await must(sb.from('orders').select('tracking_no,order_status').eq('id', req.params.id).maybeSingle()); if (!o?.tracking_no) return res.status(400).json({ error: 'No tracking number on this order yet' });
  const j = await dlvFetch(`/api/v1/packages/json/?waybill=${encodeURIComponent(o.tracking_no)}`), st = String(j.ShipmentData?.[0]?.Shipment?.Status?.Status || '');
  if (!st) return res.status(404).json({ error: 'Delhivery has no status for this waybill yet' });
  let next = /^delivered$/i.test(st) ? 'Delivered' : /in transit|dispatched|out for delivery|picked up/i.test(st) && !/undelivered/i.test(st) ? 'Dispatched' : null;
  if (next && STATUSES.indexOf(next) > STATUSES.indexOf(o.order_status)) await must(sb.from('orders').update({ order_status: next }).eq('id', req.params.id));
  res.json({ status: st });
}));
A.put('/settings', w(async (req, res) => {
  for (const k of ['pricing', 'payment', 'contact', 'leadDays', 'shipping']) if (req.body[k]) {
    const cur = await get(k), nv = { ...cur, ...req.body[k] };
    if (k === 'pricing') nv.printPerPage = { ...cur.printPerPage, ...(req.body[k].printPerPage || {}) };
    await set(k, nv);
  }
  res.json({ ok: true });
}));
A.post('/asset/:kind', up.single('file'), w(async (req, res) => {
  const map = { qr: ['payment', 'qr'], logo: ['contact', 'logo'], igqr: ['contact', 'igqr'] }[req.params.kind];
  if (!map || !req.file) return res.status(400).json({ error: 'Choose an image' });
  const s = await get(map[0]); del('media', s[map[1]]); s[map[1]] = '/media/' + await store('media', req.file); await set(map[0], s); res.json({ ok: true });
}));

app.use((err, q, res, n) => { console.error(err.message); res.status(400).json({ error: err.message || 'Something went wrong' }); });
app.use('/vendor/pdfjs', express.static(path.join(__dirname, 'node_modules/pdfjs-dist/build'), { index: false }));
app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'] }));

(async () => {
  for (const [b, pub] of [['media', true], ['private', false]]) await sb.storage.createBucket(b, { public: pub }).catch(() => {});
  SECRET = E.SESSION_SECRET || await get('secret');
  if (!SECRET) { SECRET = crypto.randomBytes(32).toString('hex'); await set('secret', SECRET); }
  app.listen(PORT, () => console.log(`Memoir & Magic running at ${BASE}`));
})().catch(e => { console.error('Startup failed:', e.message); process.exit(1); });
