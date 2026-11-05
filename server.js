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
  leadDays: { standard: 14, urgent: 7 }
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
    delivery: physical ? (hyd ? P.hydDelivery : P.outsideDelivery) : 0, creative: P.creative };
  r.deliveryToBeQuoted = physical && !!d.city && !hyd && !P.outsideDelivery;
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
app.get('/media/:name', serve('media'));
app.get('/api/config', w(async (q, res) => res.json({ pricing: await get('pricing'), payment: await get('payment'), contact: await get('contact'), statuses: STATUSES, lead: await get('leadDays'), maxMb: MAXMB })));
app.post('/api/price', w(async (req, res) => res.json(await price(req.body || {}))));
app.get('/api/samples', w(async (q, res) => res.json(await must(sb.from('samples').select('*').order('featured', { ascending: false }).order('date', { ascending: false }).order('id', { ascending: false })))));

app.post('/api/orders', lim(20, 60), up.array('photos', 8), w(async (req, res) => {
  let d; try { d = JSON.parse(req.body.data); } catch { return res.status(400).json({ error: 'Invalid order data' }); }
  const err = validate(d); if (err) return res.status(400).json({ error: err });
  d.consentAt = new Date().toISOString();
  const pr = await price(d), photos = []; for (const f of req.files || []) photos.push(await store('private', f));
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
const ART_CATS = ['Drawings & Sketches', 'Paintings', 'Cartoon Illustrations', 'Handmade Art', 'Custom Artwork', 'Other Creative Works'], ART_ST = ['Available', 'Sold', 'Reserved', 'Made to order'];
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
  const newCover = await one(f.cover), newPdf = await one(f.pdf), cover = newCover || old?.cover, pdf = newPdf || old?.pdf || null;
  let pages = old ? old.pages : [];
  if (b.clearPages === '1') { pages.forEach(p => del('media', p)); pages = []; }
  for (const x of f.pages || []) pages.push('/media/' + await store('media', x));
  if (old && newCover) del('media', old.cover); if (old && newPdf) del('media', old.pdf);
  const row = { title: b.title, description: b.description || '', category: b.category, date: b.date || new Date().toISOString().slice(0, 10), featured: b.featured === '1' ? 1 : 0, cover, pages, pdf };
  await must(old ? sb.from('samples').update(row).eq('id', id) : sb.from('samples').insert(row));
  res.json({ ok: true });
});
A.post('/samples', sf, sampleSave); A.put('/samples/:id', sf, sampleSave);
A.delete('/samples/:id', w(async (req, res) => {
  const s = await must(sb.from('samples').select('*').eq('id', req.params.id).maybeSingle());
  if (s) { del('media', s.cover); del('media', s.pdf); s.pages.forEach(p => del('media', p)); await must(sb.from('samples').delete().eq('id', s.id)); }
  res.json({ ok: true });
}));
const artSave = w(async (req, res) => {
  const b = req.body, id = req.params.id, old = id ? await must(sb.from('artworks').select('*').eq('id', id).maybeSingle()) : null;
  if (!String(b.title || '').trim() || !ART_CATS.includes(b.category) || !ART_ST.includes(b.status) || (!old && !req.file)) return res.status(400).json({ error: 'Title, category, status and an image are required' });
  const price = b.price === '' || b.price == null ? null : +b.price; if (price !== null && !(price >= 0)) return res.status(400).json({ error: 'Price must be a number' });
  const image = req.file ? '/media/' + await store('media', req.file) : old.image; if (old && req.file) del('media', old.image);
  const row = { title: b.title.trim(), description: b.description || '', category: b.category, price, status: b.status, dimensions: b.dimensions || '', image };
  await must(old ? sb.from('artworks').update(row).eq('id', id) : sb.from('artworks').insert({ ...row, created: new Date().toISOString() }));
  res.json({ ok: true });
});
A.post('/artworks', up.single('image'), artSave); A.put('/artworks/:id', up.single('image'), artSave);
A.delete('/artworks/:id', w(async (req, res) => { const a = await must(sb.from('artworks').select('*').eq('id', req.params.id).maybeSingle()); if (a) { del('media', a.image); await must(sb.from('artworks').delete().eq('id', a.id)); } res.json({ ok: true }); }));
A.get('/enquiries', w(async (q, res) => res.json(await must(sb.from('enquiries').select('*').order('id', { ascending: false })))));
A.put('/settings', w(async (req, res) => {
  for (const k of ['pricing', 'payment', 'contact', 'leadDays']) if (req.body[k]) {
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
app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'] }));

(async () => {
  for (const [b, pub] of [['media', true], ['private', false]]) await sb.storage.createBucket(b, { public: pub }).catch(() => {});
  SECRET = E.SESSION_SECRET || await get('secret');
  if (!SECRET) { SECRET = crypto.randomBytes(32).toString('hex'); await set('secret', SECRET); }
  app.listen(PORT, () => console.log(`Memoir & Magic running at ${BASE}`));
})().catch(e => { console.error('Startup failed:', e.message); process.exit(1); });
