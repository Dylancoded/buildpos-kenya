import express from 'express';
import mysql from 'mysql2/promise';
import multer from 'multer';
import path from 'node:path';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import crypto from 'node:crypto';
import { isIP } from 'node:net';
import { fileURLToPath } from 'node:url';
import { schemaStatements } from '../database/schema.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const PORT = Number(process.env.PORT || 3001);
let CONFIG_PATH = process.env.BUILDPOS_CONFIG_PATH || path.join(process.env.LOCALAPPDATA || process.env.XDG_CONFIG_HOME || path.join(process.env.HOME || ROOT, '.config'), 'buildpos', 'database.json');
let UPLOAD_DIR = path.resolve(process.env.BUILDPOS_UPLOAD_DIR || path.join(ROOT, 'uploads'));
let DEMO_MODE = process.env.BUILDPOS_DEMO_MODE === '1' && !process.env.MYSQL_HOST && !process.env.MYSQL_DATABASE && !existsSync(CONFIG_PATH);
let STATIC_DIR = path.join(ROOT, 'dist');
let staticServingInstalled = false;
const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '1mb', strict: true }));
app.use((req, res, next) => { res.set('X-Content-Type-Options', 'nosniff'); res.set('Referrer-Policy', 'no-referrer'); next(); });

const nowIso = () => new Date().toISOString();
const demo = {
  settings: { businessName: 'BuildPOS Demo Hardware', currency: 'KES', vatRate: 16, taxEnabled: true, receiptPrefix: 'BP', address: '', phone: '', email: '' },
  products: [
    { id: 1, sku: 'CEM-001', barcode: '616110001001', name: 'Cement 50kg', description: 'Portland cement', category: 'Cement & aggregates', variant: '50kg bag', unit: 'bag', price: 850, cost: 720, stock: 48, lowStock: 10, taxClass: 'standard', active: true },
    { id: 2, sku: 'ROD-012', barcode: '616110001012', name: 'Steel Reinforcement Bar', description: 'High-yield reinforcement', category: 'Steel & roofing', variant: '12mm × 12m', unit: 'piece', price: 1250, cost: 980, stock: 6, lowStock: 8, taxClass: 'standard', active: true },
    { id: 3, sku: 'PLY-018', barcode: '616110001018', name: 'Plywood', category: 'Timber & boards', variant: '18mm sheet', unit: 'sheet', price: 2950, cost: 2400, stock: 18, lowStock: 5, taxClass: 'standard', active: true },
    { id: 4, sku: 'CHA-001', barcode: '616110001025', name: 'Dining Chair', category: 'Furniture', variant: 'Mahogany', unit: 'piece', price: 6800, cost: 4500, stock: 4, lowStock: 3, taxClass: 'standard', active: true }
  ], customers: [{ id: 1, name: 'Walk-in Customer', phone: '', email: '', address: '', creditLimit: 0, balance: 0 }], suppliers: [], sales: [], purchases: [], returns: [], quotes: [], customerPayments: [], movements: [], staff: [], shifts: [], audit: [], counters: { product: 5, customer: 2, supplier: 1, sale: 1, purchase: 1, return: 1, staff: 1, shift: 1, movement: 1, quote: 1, customerPayment: 1 },
};
let pool;
let activeConfig = null;
const sessions = new Map();
const loginFailures = new Map();

const HttpError = (status, message) => Object.assign(new Error(message), { status });
function text(v, name, max = 200, optional = false) {
  if (v === undefined || v === null || v === '') { if (optional) return null; throw HttpError(400, `${name} is required`); }
  if (typeof v !== 'string') throw HttpError(400, `${name} must be text up to ${max} characters`);
  const value = v.trim();
  if (!value) { if (optional) return null; throw HttpError(400, `${name} is required`); }
  if (value.length > max) throw HttpError(400, `${name} must be text up to ${max} characters`);
  return value;
}
function num(v, name, { min = 0, max = 1e12, fallback } = {}) {
  if (v === undefined && fallback !== undefined) return fallback;
  const n = Number(v);
  if (!Number.isFinite(n) || n < min || n > max) throw HttpError(400, `${name} must be a number between ${min} and ${max}`);
  return Math.round(n * 1000) / 1000;
}
function intId(v, name = 'id') { const n = Number(v); if (!Number.isSafeInteger(n) || n < 1) throw HttpError(400, `${name} must be a positive integer`); return n; }
function enumValue(v, values, name) { if (!values.includes(v)) throw HttpError(400, `${name} must be one of: ${values.join(', ')}`); return v; }
function pageParams(req) { const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 100)); const offset = Math.max(0, Number(req.query.offset) || 0); return { limit, offset }; }
function actorId(req) { return req.user?.id ?? null; }
function receipt(prefix) { return `${prefix}-${new Date().toISOString().slice(2,10).replaceAll('-', '')}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`; }
function safeProductInput(b) {
  if (!b || typeof b !== 'object' || Array.isArray(b)) throw HttpError(400, 'A product object is required');
  return { sku: text(b.sku, 'sku', 80), barcode: text(b.barcode, 'barcode', 120, true), name: text(b.name, 'name', 200), description: text(b.description, 'description', 5000, true), category: text(b.category, 'category', 120, true), variant: text(b.variant, 'variant', 160, true), unit: text(b.unit ?? 'piece', 'unit', 40), price: num(b.price, 'price'), cost: num(b.cost, 'cost', { fallback: 0 }), stock: num(b.stock, 'stock', { fallback: 0 }), lowStock: num(b.lowStock, 'lowStock', { fallback: 0 }), taxClass: enumValue(b.taxClass ?? 'standard', ['standard','zero','exempt'], 'taxClass'), active: b.active === undefined ? true : Boolean(b.active), imagePath: text(b.imagePath, 'imagePath', 500, true) };
}
function saleInput(b) {
  if (!b || !Array.isArray(b.items) || !b.items.length || b.items.length > 200) throw HttpError(400, 'items must contain 1 to 200 sale lines');
  const items = b.items.map(i => ({ productId: intId(i.productId, 'productId'), quantity: num(i.quantity, 'quantity', { min: 0.001, max: 1e7 }), unitPrice: i.unitPrice === undefined ? undefined : num(i.unitPrice, 'unitPrice'), discount: num(i.discount, 'line discount', { fallback: 0 }) }));
  const payments = b.payments === undefined ? [] : b.payments;
  if (!Array.isArray(payments) || payments.length > 10) throw HttpError(400, 'payments must be an array of at most 10 tenders');
  const dueDate = text(b.dueDate, 'dueDate', 10, true);
  if (dueDate && !/^\d{4}-\d{2}-\d{2}$/.test(dueDate)) throw HttpError(400, 'dueDate must use YYYY-MM-DD');
  return { items, payments: payments.map(p => ({ method: enumValue(p.method, ['cash','mpesa','card','credit','other'], 'payment method'), amount: num(p.amount, 'payment amount'), reference: text(p.reference, 'payment reference', 160, true) })), customerId: b.customerId ? intId(b.customerId, 'customerId') : null, discount: num(b.discount, 'discount', { fallback: 0 }), note: text(b.note, 'note', 2000, true), shiftId: b.shiftId ? intId(b.shiftId, 'shiftId') : null, dueDate };
}
function mapProduct(r) { return { id: Number(r.id), sku:r.sku, barcode:r.barcode, name:r.name, description:r.description, category:r.category_name, variant:r.variant, unit:r.unit, price:Number(r.price), cost:Number(r.cost), stock:Number(r.stock), lowStock:Number(r.low_stock), taxClass:r.tax_class, active:Boolean(r.active), imagePath:r.image_path, updatedAt:r.updated_at }; }
function mapCustomer(r) { return { id:Number(r.id), name:r.name, phone:r.phone, email:r.email, address:r.address, taxPin:r.tax_pin, creditLimit:Number(r.credit_limit), balance:Number(r.balance), notes:r.notes, createdAt:r.created_at }; }
function mapSupplier(r) { return { id:Number(r.id), name:r.name, phone:r.phone, email:r.email, address:r.address, taxPin:r.tax_pin, notes:r.notes, createdAt:r.created_at }; }
function hashPin(pin) { const salt=crypto.randomBytes(16).toString('hex'); const key=crypto.scryptSync(`${process.env.BUILDPOS_PIN_PEPPER || 'buildpos-local'}:${pin}`,salt,64).toString('hex'); return `scrypt$${salt}$${key}`; }
function checkPin(pin, stored) { try { const [scheme,salt,key]=String(stored).split('$'); if(scheme!=='scrypt'||!salt||!key)return false;const candidate=crypto.scryptSync(`${process.env.BUILDPOS_PIN_PEPPER || 'buildpos-local'}:${pin}`,salt,64);const expected=Buffer.from(key,'hex');return candidate.length===expected.length&&crypto.timingSafeEqual(candidate,expected); } catch { return false; } }
async function getConfigFromDisk() { try { return JSON.parse(await fs.readFile(CONFIG_PATH, 'utf8')); } catch { return null; } }
async function persistConfig(config) {
  await fs.mkdir(path.dirname(CONFIG_PATH), { recursive: true, mode: 0o700 });
  await fs.writeFile(CONFIG_PATH, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  try { await fs.chmod(CONFIG_PATH, 0o600); } catch {}
}
function assertLocalHost(host) { const h=String(host||'').trim().toLowerCase(); const v4=isIP(h)===4; const loopbackV4=v4&&Number(h.split('.')[0])===127; if(h!=='localhost'&&h!=='::1'&&!loopbackV4&&!h.startsWith('::ffff:127.')) throw HttpError(400,'MySQL host must be localhost or a loopback IP; remote database hosts are not supported.'); }
function mysqlOptions(c, includeDb = true) { return { host:c.host, port:Number(c.port || 3306), user:c.user, password:c.password, ...(includeDb ? { database:c.database } : {}), waitForConnections:true, connectionLimit:8, queueLimit:0, charset:'utf8mb4', connectTimeout:8000, decimalNumbers:true, dateStrings:true, multipleStatements:false, enableKeepAlive:true };
}
async function ensureSchema(connection) { for (const statement of schemaStatements) await connection.query(statement); }
async function setupTables(config) {
  const connection = await mysql.createConnection(mysqlOptions(config, true));
  try {
    await ensureSchema(connection);
    await connection.execute(`INSERT INTO settings (setting_key, setting_value) VALUES ('business', ?) ON DUPLICATE KEY UPDATE setting_value=setting_value`, [JSON.stringify({ businessName:config.businessName || 'BuildPOS', currency:'KES', vatRate:16, taxEnabled:true })]);
    if (config.ownerName && config.ownerPin) {
      const username = 'owner';
      const [rows] = await connection.execute('SELECT id FROM staff WHERE username=? LIMIT 1', [username]);
      if (!rows.length) await connection.execute('INSERT INTO staff (name, username, pin_hash, role) VALUES (?, ?, ?, ?)', [config.ownerName, username, hashPin(config.ownerPin), 'owner']);
    }
    await connection.execute(`INSERT INTO tills (name) SELECT 'Main Till' WHERE NOT EXISTS (SELECT 1 FROM tills)`);
  } finally { await connection.end(); }
}
async function initMysql(config) {
  assertLocalHost(config.host);
  const next = mysql.createPool(mysqlOptions(config, true));
  const conn = await next.getConnection();
  try { await ensureSchema(conn); } finally { conn.release(); }
  if (pool) await pool.end();
  pool = next; activeConfig = { ...config };
}
async function q(sql, params = []) { if (!pool) throw HttpError(503, 'MySQL is not configured. Use /api/setup/mysql or run in demo mode.'); return (await pool.execute(sql, params))[0]; }
async function tx(work) {
  if (!pool) throw HttpError(503, 'MySQL is not configured. Use /api/setup/mysql or run in demo mode.');
  const conn = await pool.getConnection();
  try { await conn.beginTransaction(); const out = await work(conn); await conn.commit(); return out; }
  catch (e) { await conn.rollback(); throw e; } finally { conn.release(); }
}
async function audit(req, action, entityType, entityId, details = {}) {
  if (DEMO_MODE && !pool) { demo.audit.unshift({ id: demo.audit.length+1, staffId:actorId(req), action, entityType, entityId, details, createdAt:nowIso() }); return; }
  if (pool) await q('INSERT INTO audit_log (staff_id, action, entity_type, entity_id, details) VALUES (?, ?, ?, ?, ?)', [actorId(req), action, entityType, entityId == null ? null : String(entityId), JSON.stringify(details)]);
}
const publicUser = (u) => ({ id:Number(u.id), name:u.name, username:u.username, role:u.role });
function authenticated(req, res, next) {
  if (['/api/setup/status','/api/setup/mysql','/api/login','/api/health'].includes(req.path)) return next();
  const write = !['GET','HEAD','OPTIONS'].includes(req.method);
  const token = String(req.get('authorization') || '').replace(/^Bearer\s+/i, '');
  const session = token && sessions.get(token);
  if (session && session.expires > Date.now()) {
    req.user=session.user;
    if (write) {
      const resource=req.path.split('/').filter(Boolean)[1]||'';
      const ownerAdmin=['staff','settings','tills'];
      const stockRoles=['owner','admin','manager','stock'];
      const managerRoles=['owner','admin','manager'];
      const cashierRoles=['owner','admin','manager','cashier'];
      const allowed=ownerAdmin.includes(resource)?['owner','admin']:
        (resource==='products'||resource==='categories')?stockRoles:
        resource==='purchases'||resource==='suppliers'||resource==='adjustments'?stockRoles:
        resource==='reports'||resource==='audit'?managerRoles:
        resource==='customers'||resource==='sales'||resource==='quotes'||resource==='returns'||resource==='shifts'||resource==='upload'?cashierRoles:null;
      if(allowed&&!allowed.includes(session.user.role))return res.status(403).json({error:'Your staff role is not permitted to perform this action.'});
    }
    return next();
  }
  if (token) sessions.delete(token);
  if (write && !DEMO_MODE && pool) return res.status(401).json({ error:'Sign in with a staff PIN before making changes.' });
  return next();
}
app.use(authenticated);
app.get('/api/health', (req,res) => res.json({ ok:true, mode:pool ? 'mysql' : (DEMO_MODE ? 'demo' : 'unconfigured'), databaseConnected:Boolean(pool), currency:'KES', time:nowIso() }));
app.get('/api/setup/status', (req,res) => res.json({ configured:Boolean(pool || activeConfig), demo:DEMO_MODE, mode:pool?'mysql':DEMO_MODE?'demo':'unconfigured' }));
app.post('/api/setup/mysql', async (req,res) => {
  if (pool) throw HttpError(409, 'MySQL is already configured for this server process.');
  if (!req.body || typeof req.body !== 'object') throw HttpError(400, 'Setup data is required');
  const host=text(req.body.host,'host',255), port=num(req.body.port ?? 3306,'port',{min:1,max:65535}), database=text(req.body.database,'database',64), user=text(req.body.user,'user',128), password=text(req.body.password,'password',256);
  if (!/^[A-Za-z0-9_$-]+$/.test(database)) throw HttpError(400, 'database may contain only letters, numbers, underscore, dollar sign, and hyphen');
  const businessName=text(req.body.businessName,'businessName',180), ownerName=text(req.body.ownerName,'ownerName',160), ownerPin=text(req.body.ownerPin,'ownerPin',12);
  if (!/^\d{4,12}$/.test(ownerPin)) throw HttpError(400, 'ownerPin must be 4 to 12 digits');
  assertLocalHost(host);
  const config={ host,port,database,user,password,businessName,ownerName,ownerPin };
  // Verify credentials against the server before any schema creation.
  const verify=await mysql.createConnection({ ...mysqlOptions(config,true), multipleStatements:false }); await verify.ping(); await verify.end();
  await setupTables(config);
  const { ownerPin: _ownerPin, ...savedConfig } = config;
  await persistConfig(savedConfig);
  await initMysql(savedConfig);
  res.status(201).json({ configured:true, mode:'mysql', database, businessName, owner:{ username:'owner', role:'owner' }, message:'Local MySQL connection configured and tables initialized.' });
});
app.post('/api/login', async (req,res) => {
  const username=text(req.body?.username ?? 'owner','username',80), pin=text(req.body?.pin,'pin',12);
  const ip=req.ip || 'local'; const recent=loginFailures.get(ip) || { count:0, at:0 };
  if (recent.count>=8 && Date.now()-recent.at<60000) throw HttpError(429,'Too many PIN attempts. Try again in one minute.');
  let user;
  if (DEMO_MODE && !pool && !demo.staff.length) {
    if (username !== 'owner' || pin !== (process.env.BUILDPOS_DEMO_PIN || '1234')) { loginFailures.set(ip,{count:recent.count+1,at:Date.now()}); throw HttpError(401,'Invalid username or PIN'); }
    user={id:0,name:'Demo Owner',username:'owner',role:'owner'};
  } else {
    const rows=pool ? await q('SELECT * FROM staff WHERE username=? AND active=1 LIMIT 1',[username]) : demo.staff.filter(x=>x.username===username && x.active);
    const row=rows[0]; if (!row || !checkPin(pin,row.pin_hash ?? row.pinHash)) { loginFailures.set(ip,{count:recent.count+1,at:Date.now()}); throw HttpError(401,'Invalid username or PIN'); }
    user=publicUser(row);
  }
  loginFailures.delete(ip);
  const token=crypto.randomBytes(32).toString('hex'); sessions.set(token,{user,expires:Date.now()+12*60*60*1000});
  res.json({ token, expiresIn:43200, user });
});

// Products and inventory
app.get('/api/products', async (req,res) => {
  const {limit,offset}=pageParams(req), search=String(req.query.search||'').trim();
  if (pool) { const rows=await q(`SELECT p.*, c.name AS category_name FROM products p LEFT JOIN categories c ON p.category_id=c.id WHERE (?='' OR p.name LIKE ? OR p.sku LIKE ? OR p.barcode LIKE ?) AND (?='1' OR p.active=1) ORDER BY p.name LIMIT ? OFFSET ?`,[search,`%${search}%`,`%${search}%`,`%${search}%`,String(req.query.includeInactive||''),limit,offset]); return res.json(rows.map(mapProduct)); }
  const rows=demo.products.filter(p=>(req.query.includeInactive==='1'||p.active)&&(!search||[p.name,p.sku,p.barcode].some(x=>String(x||'').toLowerCase().includes(search.toLowerCase())))); res.json(rows.slice(offset,offset+limit));
});
app.get('/api/products/:id', async (req,res) => { const id=intId(req.params.id); if(pool){const r=await q('SELECT p.*, c.name AS category_name FROM products p LEFT JOIN categories c ON p.category_id=c.id WHERE p.id=?',[id]); if(!r[0])throw HttpError(404,'Product not found'); return res.json(mapProduct(r[0]));} const p=demo.products.find(x=>x.id===id);if(!p)throw HttpError(404,'Product not found');res.json(p); });
app.post('/api/products', async (req,res) => { const p=safeProductInput(req.body); if(pool){const result=await tx(async c=>{let categoryId=null;if(p.category){await c.execute('INSERT INTO categories (name) VALUES (?) ON DUPLICATE KEY UPDATE id=LAST_INSERT_ID(id)',[p.category]);const [[cat]]=await c.execute('SELECT id FROM categories WHERE name=?',[p.category]);categoryId=cat.id;} const [r]=await c.execute('INSERT INTO products (sku,barcode,name,description,category_id,category_name,variant,unit,price,cost,stock,low_stock,tax_class,active,image_path) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',[p.sku,p.barcode,p.name,p.description,categoryId,p.category,p.variant,p.unit,p.price,p.cost,p.stock,p.lowStock,p.taxClass,p.active,p.imagePath]);if(p.stock)await c.execute('INSERT INTO stock_movements (product_id,quantity_delta,reason,staff_id) VALUES (?,?,?,?)',[r.insertId,p.stock,'Opening stock',actorId(req)]);return r.insertId;});await audit(req,'create','product',result);return res.status(201).json({id:result,...p});} const created={id:demo.counters.product++,...p};demo.products.push(created);if(p.stock)demo.movements.unshift({id:demo.counters.movement++,productId:created.id,quantityDelta:p.stock,reason:'Opening stock',createdAt:nowIso()});await audit(req,'create','product',created.id);res.status(201).json(created); });
app.put('/api/products/:id', async (req,res) => { const id=intId(req.params.id),p=safeProductInput(req.body);if(pool){await tx(async c=>{let categoryId=null;if(p.category){await c.execute('INSERT INTO categories(name) VALUES(?) ON DUPLICATE KEY UPDATE id=LAST_INSERT_ID(id)',[p.category]);const [[cat]]=await c.execute('SELECT id FROM categories WHERE name=?',[p.category]);categoryId=cat.id;}const [[before]]=await c.execute('SELECT stock FROM products WHERE id=? FOR UPDATE',[id]);if(!before)throw HttpError(404,'Product not found');const [r]=await c.execute('UPDATE products SET sku=?,barcode=?,name=?,description=?,category_id=?,category_name=?,variant=?,unit=?,price=?,cost=?,stock=?,low_stock=?,tax_class=?,active=?,image_path=? WHERE id=?',[p.sku,p.barcode,p.name,p.description,categoryId,p.category,p.variant,p.unit,p.price,p.cost,p.stock,p.lowStock,p.taxClass,p.active,p.imagePath,id]);if(!r.affectedRows)throw HttpError(404,'Product not found');const stockDelta=p.stock-Number(before.stock);if(stockDelta)await c.execute(`INSERT INTO stock_movements(product_id,quantity_delta,reason,reference_type,staff_id) VALUES(?,?,?,'adjustment',?)`,[id,stockDelta,'Product edit stock adjustment',actorId(req)]);});await audit(req,'update','product',id);return res.json({id,...p});}const i=demo.products.findIndex(x=>x.id===id);if(i<0)throw HttpError(404,'Product not found');const oldStock=Number(demo.products[i].stock);demo.products[i]={id,...p};if(p.stock!==oldStock)demo.movements.unshift({id:demo.counters.movement++,productId:id,quantityDelta:p.stock-oldStock,reason:'Product edit stock adjustment',createdAt:nowIso()});await audit(req,'update','product',id);res.json(demo.products[i]); });
app.delete('/api/products/:id', async (req,res) => { const id=intId(req.params.id);if(pool){const [r]=await q('UPDATE products SET active=0 WHERE id=?',[id]);if(!r.affectedRows)throw HttpError(404,'Product not found');}else{const p=demo.products.find(x=>x.id===id);if(!p)throw HttpError(404,'Product not found');p.active=false;}await audit(req,'archive','product',id);res.json({id,active:false}); });

app.get('/api/categories',async(req,res)=>{if(pool){const rows=await q('SELECT id,name FROM categories ORDER BY name');return res.json(rows.map(r=>({id:Number(r.id),name:r.name})));}res.json([...new Set(demo.products.map(p=>p.category).filter(Boolean))].sort().map((name,i)=>({id:i+1,name})));});

// Customers and suppliers
const contactInput=(b,label,customer=false)=>({name:text(b?.name,'name',180),phone:text(b?.phone,'phone',40,true),email:text(b?.email,'email',190,true),address:text(b?.address,'address',2000,true),taxPin:text(b?.taxPin,'taxPin',40,true),notes:text(b?.notes,'notes',3000,true),...(customer?{creditLimit:num(b.creditLimit,'creditLimit',{fallback:0})}:{})});
async function listContacts(req,res,table,isCustomer){const {limit,offset}=pageParams(req),s=String(req.query.search||'').trim();if(pool){const rows=await q(`SELECT * FROM ${table} WHERE (?='' OR name LIKE ? OR phone LIKE ?) ORDER BY name LIMIT ? OFFSET ?`,[s,`%${s}%`,`%${s}%`,limit,offset]);return res.json(rows.map(isCustomer?mapCustomer:mapSupplier));}const key=isCustomer?'customers':'suppliers';const rows=demo[key].filter(x=>!s||`${x.name} ${x.phone||''}`.toLowerCase().includes(s.toLowerCase()));res.json(rows.slice(offset,offset+limit));}
function contactsRoutes(base,table,isCustomer){app.get(base,(req,res)=>listContacts(req,res,table,isCustomer));app.get(`${base}/:id`,async(req,res)=>{const id=intId(req.params.id);if(pool){const r=await q(`SELECT * FROM ${table} WHERE id=?`,[id]);if(!r[0])throw HttpError(404,'Record not found');return res.json(isCustomer?mapCustomer(r[0]):mapSupplier(r[0]));}const row=demo[isCustomer?'customers':'suppliers'].find(x=>x.id===id);if(!row)throw HttpError(404,'Record not found');res.json(row);});app.post(base,async(req,res)=>{const p=contactInput(req.body,'contact',isCustomer);if(pool){const [r]=await q(`INSERT INTO ${table} (name,phone,email,address,tax_pin,notes${isCustomer?',credit_limit':''}) VALUES (?,?,?,?,?,?${isCustomer?',?':''})`,[p.name,p.phone,p.email,p.address,p.taxPin,p.notes,...(isCustomer?[p.creditLimit]:[])]);await audit(req,'create',isCustomer?'customer':'supplier',r.insertId);return res.status(201).json({id:r.insertId,...p,balance:0});}const key=isCustomer?'customers':'suppliers',id=demo.counters[isCustomer?'customer':'supplier']++,row={id,...p,...(isCustomer?{balance:0}:{})};demo[key].push(row);await audit(req,'create',key,id);res.status(201).json(row);});app.put(`${base}/:id`,async(req,res)=>{const id=intId(req.params.id),p=contactInput(req.body,'contact',isCustomer);if(pool){const [r]=await q(`UPDATE ${table} SET name=?,phone=?,email=?,address=?,tax_pin=?,notes=?${isCustomer?',credit_limit=?':''} WHERE id=?`,[p.name,p.phone,p.email,p.address,p.taxPin,p.notes,...(isCustomer?[p.creditLimit]:[]),id]);if(!r.affectedRows)throw HttpError(404,'Record not found');const [rows]=await q(`SELECT * FROM ${table} WHERE id=?`,[id]);await audit(req,'update',isCustomer?'customer':'supplier',id);return res.json(isCustomer?mapCustomer(rows[0]):mapSupplier(rows[0]));}const row=demo[isCustomer?'customers':'suppliers'].find(x=>x.id===id);if(!row)throw HttpError(404,'Record not found');Object.assign(row,p);await audit(req,'update',isCustomer?'customer':'supplier',id);res.json(row);});}

contactsRoutes('/api/customers','customers',true);contactsRoutes('/api/suppliers','suppliers',false);
app.get('/api/customers/:id/history',async(req,res)=>{const id=intId(req.params.id);if(pool){const [customer]=await q('SELECT * FROM customers WHERE id=?',[id]);if(!customer)throw HttpError(404,'Customer not found');const sales=await q('SELECT id,receipt_no,status,total,paid,balance,due_date,created_at FROM sales WHERE customer_id=? ORDER BY created_at DESC LIMIT 200',[id]);const payments=await q('SELECT id,method,amount,reference,note,created_at FROM customer_payments WHERE customer_id=? ORDER BY created_at DESC LIMIT 200',[id]);return res.json({customer:mapCustomer(customer),sales:sales.map(x=>({...x,id:Number(x.id),receiptNo:x.receipt_no,total:Number(x.total),paid:Number(x.paid),balance:Number(x.balance),dueDate:x.due_date})),payments});}const customer=demo.customers.find(c=>c.id===id);if(!customer)throw HttpError(404,'Customer not found');res.json({customer,sales:demo.sales.filter(x=>x.customerId===id),payments:demo.customerPayments.filter(x=>x.customerId===id)});});
app.post('/api/customers/:id/payments',async(req,res)=>{
  const id=intId(req.params.id),amount=num(req.body?.amount,'amount',{min:.01}),method=enumValue(req.body?.method,['cash','mpesa','card','other'],'method'),reference=text(req.body?.reference,'reference',160,true),note=text(req.body?.note,'note',500,true);
  let out;
  if(pool){
    out=await tx(async c=>{
      const [rows]=await c.execute('SELECT balance FROM customers WHERE id=? FOR UPDATE',[id]);
      if(!rows[0])throw HttpError(404,'Customer not found');
      if(amount>Number(rows[0].balance)+.01)throw HttpError(409,'Payment exceeds the customer account balance');
      const [r]=await c.execute('INSERT INTO customer_payments(customer_id,staff_id,method,amount,reference,note) VALUES(?,?,?,?,?,?)',[id,actorId(req),method,amount,reference,note]);
      const [invoices]=await c.execute("SELECT id,balance FROM sales WHERE customer_id=? AND balance>0 ORDER BY due_date IS NULL,due_date,created_at,id FOR UPDATE",[id]);
      let remaining=amount;const allocations=[];
      for(const invoice of invoices){
        if(remaining<=.001)break;
        const allocated=Math.min(remaining,Number(invoice.balance));
        await c.execute('UPDATE sales SET paid=paid+?,balance=GREATEST(0,balance-?) WHERE id=?',[allocated,allocated,invoice.id]);
        allocations.push({saleId:Number(invoice.id),amount:allocated});remaining-=allocated;
      }
      await c.execute('UPDATE customers SET balance=GREATEST(0,balance-?) WHERE id=?',[amount,id]);
      return{id:r.insertId,customerId:id,amount,method,reference,note,allocations,createdAt:nowIso()};
    });
  }else{
    const customer=demo.customers.find(c=>c.id===id);if(!customer)throw HttpError(404,'Customer not found');
    if(amount>customer.balance+.01)throw HttpError(409,'Payment exceeds the customer account balance');
    let remaining=amount;const allocations=[];
    const invoices=demo.sales.filter(s=>s.customerId===id&&Number(s.balance)>0).sort((a,b)=>String(a.dueDate||'9999-12-31').localeCompare(String(b.dueDate||'9999-12-31'))||String(a.createdAt).localeCompare(String(b.createdAt)));
    for(const invoice of invoices){if(remaining<=.001)break;const allocated=Math.min(remaining,Number(invoice.balance));invoice.paid=Number(invoice.paid||0)+allocated;invoice.balance=Math.max(0,Number(invoice.balance)-allocated);allocations.push({saleId:invoice.id,amount:allocated});remaining-=allocated;}
    customer.balance=Math.max(0,customer.balance-amount);out={id:demo.counters.customerPayment++,customerId:id,amount,method,reference,note,allocations,createdAt:nowIso()};demo.customerPayments.unshift(out);
  }
  await audit(req,'payment','customer',id,{amount,method});res.status(201).json(out);
});


// Sales: prices/tax are calculated server-side. Payment records do not call external processors.
app.get('/api/sales',async(req,res)=>{const {limit,offset}=pageParams(req);if(pool){const rows=await q('SELECT * FROM sales ORDER BY created_at DESC LIMIT ? OFFSET ?',[limit,offset]);return res.json(rows.map(r=>({...r,id:Number(r.id),customerId:r.customer_id==null?null:Number(r.customer_id),staffId:r.staff_id==null?null:Number(r.staff_id),receiptNo:r.receipt_no,subtotal:Number(r.subtotal),discount:Number(r.discount),tax:Number(r.tax),total:Number(r.total),paid:Number(r.paid),balance:Number(r.balance)})));}res.json(demo.sales.slice(offset,offset+limit));});
app.get('/api/sales/:id',async(req,res)=>{const id=intId(req.params.id);if(pool){const [s]=await q('SELECT * FROM sales WHERE id=?',[id]);if(!s)throw HttpError(404,'Sale not found');const items=await q('SELECT * FROM sale_items WHERE sale_id=?',[id]);const payments=await q('SELECT * FROM sale_payments WHERE sale_id=?',[id]);return res.json({...s,id:Number(s.id),receiptNo:s.receipt_no,subtotal:Number(s.subtotal),discount:Number(s.discount),tax:Number(s.tax),total:Number(s.total),paid:Number(s.paid),balance:Number(s.balance),items,payments});}const s=demo.sales.find(x=>x.id===id);if(!s)throw HttpError(404,'Sale not found');res.json(s);});
app.post('/api/sales',async(req,res)=>{const input=saleInput(req.body),settings=pool?await getBusinessSettings():demo.settings,vat=Number(settings.vatRate??16)/100;let lines=[],subtotal=0,tax=0;for(const it of input.items){const p=pool?(await q('SELECT * FROM products WHERE id=? AND active=1',[it.productId]))[0]:demo.products.find(x=>x.id===it.productId&&x.active);if(!p)throw HttpError(400,`Product ${it.productId} is unavailable`);const available=Number(p.stock);if(available<it.quantity)throw HttpError(409,`Insufficient stock for ${p.name} (${available} ${p.unit} available)`);const price=it.unitPrice??Number(p.price);if(price>Number(p.price))throw HttpError(400,`Sale price for ${p.name} exceeds its configured price`);const lineGross=Math.max(0,price*it.quantity-it.discount);subtotal+=lineGross;const taxAmount=p.tax_class==='standard'||p.taxClass==='standard'?lineGross*vat:0;tax+=taxAmount;lines.push({id:lines.length+1,productId:Number(p.id),sku:p.sku,name:p.name,variant:p.variant,unit:p.unit,quantity:it.quantity,unitPrice:price,unitCost:Number(p.cost),taxClass:p.tax_class||p.taxClass||'standard',discount:it.discount,lineTotal:lineGross+taxAmount});}
  const discount=input.discount;if(discount>subtotal)throw HttpError(400,'Order discount cannot exceed subtotal');if(discount){const ratio=(subtotal-discount)/subtotal;for(const line of lines)line.lineTotal*=ratio;tax*=ratio;subtotal-=discount;}const total=Math.round((subtotal+tax)*100)/100;const paid=Math.round(input.payments.reduce((s,p)=>s+p.amount,0)*100)/100;const dueDate=input.dueDate||(paid<total-0.01?new Date(Date.now()+30*86400000).toISOString().slice(0,10):null);if(paid>total+0.01)throw HttpError(400,'Tender total cannot exceed sale total');if(paid<total-0.01&&!input.customerId)throw HttpError(400,'A customer is required for a credit balance');if(paid<total-0.01){const customer=pool?(await q('SELECT * FROM customers WHERE id=?',[input.customerId]))[0]:demo.customers.find(c=>c.id===input.customerId);if(!customer)throw HttpError(400,'Customer not found');if(Number(customer.balance)+total-paid>Number(customer.credit_limit??customer.creditLimit??0))throw HttpError(409,'Customer credit limit would be exceeded');}
  const receiptNo=receipt(settings.receiptPrefix||'BP');let sale;
  if(pool){sale=await tx(async c=>{if(total>paid&&input.customerId){const [cr]=await c.execute('SELECT balance,credit_limit FROM customers WHERE id=? FOR UPDATE',[input.customerId]);if(!cr[0])throw HttpError(400,'Customer not found');if(Number(cr[0].balance)+total-paid>Number(cr[0].credit_limit))throw HttpError(409,'Customer credit limit would be exceeded');}const [r]=await c.execute('INSERT INTO sales (receipt_no,customer_id,staff_id,shift_id,subtotal,discount,tax,total,paid,balance,due_date,note) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',[receiptNo,input.customerId,actorId(req),input.shiftId,subtotal,discount,tax,total,paid,total-paid,dueDate,input.note]);for(const line of lines){const [saleItem]=await c.execute('INSERT INTO sale_items (sale_id,product_id,sku,name,variant,unit,quantity,unit_price,unit_cost,tax_class,line_discount,line_total) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',[r.insertId,line.productId,line.sku,line.name,line.variant,line.unit,line.quantity,line.unitPrice,line.unitCost,line.taxClass,line.discount,line.lineTotal]);line.id=saleItem.insertId;const [stock]=await c.execute('UPDATE products SET stock=stock-? WHERE id=? AND stock>=?',[line.quantity,line.productId,line.quantity]);if(!stock.affectedRows)throw HttpError(409,`Stock changed while completing ${line.name}`);await c.execute('INSERT INTO stock_movements (product_id,quantity_delta,reason,reference_type,reference_id,staff_id) VALUES (?,?,?,?,?,?)',[line.productId,-line.quantity,'Sale', 'sale',r.insertId,actorId(req)]);}for(const p of input.payments)await c.execute('INSERT INTO sale_payments (sale_id,method,amount,reference) VALUES (?,?,?,?)',[r.insertId,p.method,p.amount,p.reference]);if(total-paid>0)await c.execute('INSERT INTO sale_payments (sale_id,method,amount,reference) VALUES (?,?,?,?)',[r.insertId,'credit',total-paid,'Credit balance']);if(input.customerId)await c.execute('UPDATE customers SET balance=balance+? WHERE id=?',[total-paid,input.customerId]);return {id:r.insertId,receiptNo,status:'completed',customerId:input.customerId,staffId:actorId(req),subtotal,discount,tax,total,paid,balance:total-paid,dueDate,items:lines,payments:input.payments,createdAt:nowIso()};});}else{for(const line of lines){const p=demo.products.find(x=>x.id===line.productId);p.stock-=line.quantity;demo.movements.unshift({id:demo.counters.movement++,productId:p.id,quantityDelta:-line.quantity,reason:'Sale',referenceType:'sale',createdAt:nowIso()});}sale={id:demo.counters.sale++,receiptNo,status:'completed',customerId:input.customerId,subtotal,discount,tax,total,paid,balance:total-paid,dueDate,items:lines,payments:input.payments,createdAt:nowIso()};demo.sales.unshift(sale);if(input.customerId){const c=demo.customers.find(x=>x.id===input.customerId);if(c)c.balance+=total-paid;}}await audit(req,'complete','sale',sale.id,{total});res.status(201).json(sale);});
async function getBusinessSettings(){if(pool){const [r]=await q("SELECT setting_value FROM settings WHERE setting_key='business'");return r?{...demo.settings,...(typeof r.setting_value==='string'?JSON.parse(r.setting_value):r.setting_value)}:demo.settings;}return demo.settings;}


// Quotes are saved estimates and never reserve stock; invoices are completed-sale documents.
app.get('/api/quotes',async(req,res)=>{const {limit,offset}=pageParams(req);if(pool){const rows=await q('SELECT * FROM quotes ORDER BY created_at DESC LIMIT ? OFFSET ?',[limit,offset]);return res.json(rows.map(r=>({...r,id:Number(r.id),quoteNo:r.quote_no,customerId:r.customer_id==null?null:Number(r.customer_id),subtotal:Number(r.subtotal),discount:Number(r.discount),tax:Number(r.tax),total:Number(r.total)})));}res.json(demo.quotes.slice(offset,offset+limit));});
app.post('/api/quotes',async(req,res)=>{const input=saleInput({...req.body,payments:[]}),settings=pool?await getBusinessSettings():demo.settings,vat=Number(settings.vatRate??16)/100;let subtotal=0,tax=0,items=[];for(const it of input.items){const p=pool?(await q('SELECT * FROM products WHERE id=? AND active=1',[it.productId]))[0]:demo.products.find(x=>x.id===it.productId&&x.active);if(!p)throw HttpError(400,`Product ${it.productId} is unavailable`);const price=it.unitPrice??Number(p.price);if(price>Number(p.price))throw HttpError(400,'Quote price cannot exceed configured price');const gross=Math.max(0,price*it.quantity-it.discount),lineTax=(p.tax_class==='standard'||p.taxClass==='standard')?gross*vat:0;subtotal+=gross;tax+=lineTax;items.push({productId:Number(p.id),name:p.name,sku:p.sku,variant:p.variant,unit:p.unit,quantity:it.quantity,unitPrice:price,taxClass:p.tax_class||p.taxClass||'standard',lineTotal:gross+lineTax});}if(input.discount>subtotal)throw HttpError(400,'Discount cannot exceed subtotal');if(input.discount){const ratio=(subtotal-input.discount)/subtotal;subtotal-=input.discount;tax*=ratio;items=items.map(i=>({...i,lineTotal:i.lineTotal*ratio}));}const total=Math.round((subtotal+tax)*100)/100,quoteNo=receipt('QT'),expiresAt=req.body.expiresAt?text(req.body.expiresAt,'expiresAt',10):null;if(expiresAt&&!/^\d{4}-\d{2}-\d{2}$/.test(expiresAt))throw HttpError(400,'expiresAt must use YYYY-MM-DD');let out;if(pool){out=await tx(async c=>{const [r]=await c.execute(`INSERT INTO quotes(quote_no,customer_id,staff_id,status,subtotal,discount,tax,total,expires_at,note) VALUES(?,?,?,'draft',?,?,?,?,?,?)`,[quoteNo,input.customerId,actorId(req),subtotal,input.discount,tax,total,expiresAt,input.note]);for(const i of items)await c.execute('INSERT INTO quote_items(quote_id,product_id,name,sku,variant,unit,quantity,unit_price,tax_class,line_total) VALUES(?,?,?,?,?,?,?,?,?,?)',[r.insertId,i.productId,i.name,i.sku,i.variant,i.unit,i.quantity,i.unitPrice,i.taxClass,i.lineTotal]);return{id:r.insertId,quoteNo,customerId:input.customerId,status:'draft',subtotal,discount:input.discount,tax,total,expiresAt,note:input.note,items,createdAt:nowIso()};});}else{out={id:demo.counters.quote++,quoteNo,customerId:input.customerId,status:'draft',subtotal,discount:input.discount,tax,total,expiresAt,note:input.note,items,createdAt:nowIso()};demo.quotes.unshift(out);}await audit(req,'create','quote',out.id);res.status(201).json(out);});
app.get('/api/quotes/:id',async(req,res)=>{const id=intId(req.params.id);if(pool){const [r]=await q('SELECT * FROM quotes WHERE id=?',[id]);if(!r)throw HttpError(404,'Quote not found');const items=await q('SELECT * FROM quote_items WHERE quote_id=?',[id]);return res.json({...r,id:Number(r.id),quoteNo:r.quote_no,customerId:r.customer_id,subtotal:Number(r.subtotal),discount:Number(r.discount),tax:Number(r.tax),total:Number(r.total),items});}const row=demo.quotes.find(x=>x.id===id);if(!row)throw HttpError(404,'Quote not found');res.json(row);});
app.put('/api/quotes/:id/status',async(req,res)=>{const id=intId(req.params.id),status=enumValue(req.body?.status,['draft','sent','accepted','expired','cancelled'],'status');if(pool){const [r]=await q(`UPDATE quotes SET status=? WHERE id=? AND status<>'converted'`,[status,id]);if(!r.affectedRows)throw HttpError(404,'Quote not found or already converted');const [rows]=await q('SELECT id,quote_no,status FROM quotes WHERE id=?',[id]);await audit(req,'update','quote',id,{status});return res.json({id,status:rows[0].status,quoteNo:rows[0].quote_no});}const row=demo.quotes.find(x=>x.id===id);if(!row)throw HttpError(404,'Quote not found');if(row.status==='converted')throw HttpError(409,'Quote already converted');row.status=status;await audit(req,'update','quote',id,{status});res.json(row);});
app.get('/api/invoices',async(req,res)=>{const {limit,offset}=pageParams(req);if(pool){const rows=await q('SELECT id,receipt_no,customer_id,status,subtotal,discount,tax,total,paid,balance,created_at FROM sales ORDER BY created_at DESC LIMIT ? OFFSET ?',[limit,offset]);return res.json(rows.map(r=>({...r,id:Number(r.id),invoiceNo:r.receipt_no,customerId:r.customer_id,total:Number(r.total),paid:Number(r.paid),balance:Number(r.balance)})));}res.json(demo.sales.slice(offset,offset+limit).map(s=>({...s,invoiceNo:s.receiptNo})));});
app.get('/api/invoices/:id',async(req,res)=>{const id=intId(req.params.id);if(pool){const [sale]=await q('SELECT * FROM sales WHERE id=?',[id]);if(!sale)throw HttpError(404,'Invoice not found');const items=await q('SELECT * FROM sale_items WHERE sale_id=?',[id]);const payments=await q('SELECT * FROM sale_payments WHERE sale_id=?',[id]);return res.json({...sale,id:Number(sale.id),invoiceNo:sale.receipt_no,receiptNo:sale.receipt_no,subtotal:Number(sale.subtotal),discount:Number(sale.discount),tax:Number(sale.tax),total:Number(sale.total),paid:Number(sale.paid),balance:Number(sale.balance),items,payments});}const sale=demo.sales.find(x=>x.id===id);if(!sale)throw HttpError(404,'Invoice not found');res.json({...sale,invoiceNo:sale.receiptNo});});

// Purchases with atomic receiving, costs included in the purchase record.
app.get('/api/purchases',async(req,res)=>{const {limit,offset}=pageParams(req);if(pool){const rows=await q('SELECT * FROM purchases ORDER BY created_at DESC LIMIT ? OFFSET ?',[limit,offset]);return res.json(rows.map(r=>({...r,id:Number(r.id),purchaseNo:r.purchase_no,supplierId:r.supplier_id==null?null:Number(r.supplier_id),subtotal:Number(r.subtotal),costs:Number(r.costs),total:Number(r.total)})));}res.json(demo.purchases.slice(offset,offset+limit));});
app.post('/api/purchases',async(req,res)=>{const b=req.body;if(!Array.isArray(b?.items)||!b.items.length||b.items.length>200)throw HttpError(400,'items must contain 1 to 200 purchase lines');const items=b.items.map(i=>({productId:intId(i.productId,'productId'),quantity:num(i.quantity,'quantity',{min:.001}),unitCost:num(i.unitCost,'unitCost')}));const supplierId=b.supplierId?intId(b.supplierId,'supplierId'):null,costs=num(b.costs,'costs',{fallback:0}),note=text(b.note,'note',2000,true);let products=[];for(const i of items){const p=pool?(await q('SELECT id,name FROM products WHERE id=?',[i.productId]))[0]:demo.products.find(x=>x.id===i.productId);if(!p)throw HttpError(400,`Product ${i.productId} not found`);products.push({...i,name:p.name,lineTotal:i.quantity*i.unitCost});}const subtotal=products.reduce((s,i)=>s+i.lineTotal,0),purchaseNo=receipt('PO');let out;if(pool){out=await tx(async c=>{const [r]=await c.execute('INSERT INTO purchases (purchase_no,supplier_id,status,subtotal,costs,total,note) VALUES (?,?,?,?,?,?,?)',[purchaseNo,supplierId,'draft',subtotal,costs,subtotal+costs,note]);for(const i of products)await c.execute('INSERT INTO purchase_items (purchase_id,product_id,name,quantity,unit_cost,line_total) VALUES (?,?,?,?,?,?)',[r.insertId,i.productId,i.name,i.quantity,i.unitCost,i.lineTotal]);return{id:r.insertId,purchaseNo,supplierId,status:'draft',subtotal,costs,total:subtotal+costs,note,items:products,createdAt:nowIso()};});}else{out={id:demo.counters.purchase++,purchaseNo,supplierId,status:'draft',subtotal,costs,total:subtotal+costs,note,items:products,createdAt:nowIso()};demo.purchases.unshift(out);}await audit(req,'create','purchase',out.id);res.status(201).json(out);});
app.post('/api/purchases/:id/receive',async(req,res)=>{const id=intId(req.params.id);if(pool){const out=await tx(async c=>{const [pr]=await c.execute('SELECT * FROM purchases WHERE id=? FOR UPDATE',[id]);if(!pr[0])throw HttpError(404,'Purchase not found');if(pr[0].status!=='draft')throw HttpError(409,'Only draft purchases can be received');const items=await c.execute('SELECT * FROM purchase_items WHERE purchase_id=?',[id]);for(const i of items[0]){await c.execute('UPDATE products SET stock=stock+?,cost=? WHERE id=?',[i.quantity,i.unit_cost,i.product_id]);await c.execute('INSERT INTO stock_movements (product_id,quantity_delta,reason,reference_type,reference_id,staff_id) VALUES (?,?,?,?,?,?)',[i.product_id,i.quantity,'Purchase received','purchase',id,actorId(req)]);}await c.execute("UPDATE purchases SET status='received',received_at=CURRENT_TIMESTAMP WHERE id=?",[id]);return{id,status:'received',purchaseNo:pr[0].purchase_no};});await audit(req,'receive','purchase',id);return res.json(out);}const p=demo.purchases.find(x=>x.id===id);if(!p)throw HttpError(404,'Purchase not found');if(p.status!=='draft')throw HttpError(409,'Only draft purchases can be received');for(const i of p.items){const product=demo.products.find(x=>x.id===i.productId);product.stock+=i.quantity;product.cost=i.unitCost;demo.movements.unshift({id:demo.counters.movement++,productId:product.id,quantityDelta:i.quantity,reason:'Purchase received',referenceType:'purchase',createdAt:nowIso()});}p.status='received';p.receivedAt=nowIso();await audit(req,'receive','purchase',id);res.json(p);});

// Returns/exchanges; restock only when disposition is explicitly restock.
app.get('/api/returns',async(req,res)=>{const {limit,offset}=pageParams(req);if(pool){const r=await q('SELECT * FROM returns ORDER BY created_at DESC LIMIT ? OFFSET ?',[limit,offset]);return res.json(r.map(x=>({...x,id:Number(x.id),saleId:Number(x.sale_id),returnNo:x.return_no,refundTotal:Number(x.refund_total)})));}res.json(demo.returns.slice(offset,offset+limit));});
app.post('/api/returns',async(req,res)=>{const b=req.body;if(!Array.isArray(b?.items)||!b.items.length)throw HttpError(400,'items are required');const saleId=intId(b.saleId,'saleId'),reason=text(b.reason,'reason',300),disposition=enumValue(b.disposition||'restock',['restock','damaged','exchange'],'disposition'),items=b.items.map(x=>({saleItemId:intId(x.saleItemId,'saleItemId'),quantity:num(x.quantity,'quantity',{min:.001})}));const refundMethod=enumValue(b.refundMethod||'cash',['cash','mpesa','card','credit','other'],'refundMethod');let result;if(pool){result=await tx(async c=>{const [saleRows]=await c.execute('SELECT * FROM sales WHERE id=? FOR UPDATE',[saleId]);if(!saleRows[0])throw HttpError(404,'Sale not found');let refund=0,returnLines=[];for(const it of items){const [r]=await c.execute('SELECT * FROM sale_items WHERE id=? AND sale_id=? FOR UPDATE',[it.saleItemId,saleId]);const line=r[0];if(!line)throw HttpError(400,'Sale item does not belong to the sale');if(Number(line.returned_quantity)+it.quantity>Number(line.quantity))throw HttpError(409,'Return quantity exceeds unreturned quantity');const unitTotal=Number(line.line_total)/Number(line.quantity);const amount=Math.round(unitTotal*it.quantity*100)/100;refund+=amount;returnLines.push({line,quantity:it.quantity,amount});}const no=receipt('RT');const [rr]=await c.execute('INSERT INTO returns (return_no,sale_id,staff_id,reason,refund_total,disposition,refund_method) VALUES (?,?,?,?,?,?,?)',[no,saleId,actorId(req),reason,refund,disposition,refundMethod]);for(const x of returnLines){await c.execute('INSERT INTO return_items (return_id,sale_item_id,product_id,quantity,amount) VALUES (?,?,?,?,?)',[rr.insertId,x.line.id,x.line.product_id,x.quantity,x.amount]);await c.execute('UPDATE sale_items SET returned_quantity=returned_quantity+? WHERE id=?',[x.quantity,x.line.id]);if(disposition==='restock'&&x.line.product_id){await c.execute('UPDATE products SET stock=stock+? WHERE id=?',[x.quantity,x.line.product_id]);await c.execute('INSERT INTO stock_movements (product_id,quantity_delta,reason,reference_type,reference_id,staff_id) VALUES (?,?,?,?,?,?)',[x.line.product_id,x.quantity,`Return: ${reason}`,'return',rr.insertId,actorId(req)]);}}const [tot]=await c.execute('SELECT SUM(quantity-returned_quantity) AS remain FROM sale_items WHERE sale_id=?',[saleId]);const status=Number(tot[0].remain)<=0?'returned':'partially_returned';await c.execute('UPDATE sales SET status=? WHERE id=?',[status,saleId]);if(saleRows[0].customer_id&&refundMethod==='credit')await c.execute('UPDATE customers SET balance=GREATEST(0,balance-?) WHERE id=?',[refund,saleRows[0].customer_id]);return{id:rr.insertId,returnNo:no,saleId,reason,disposition,refundTotal:refund,refundMethod,items:items.map(x=>({...x})),createdAt:nowIso()};});}else{const s=demo.sales.find(x=>x.id===saleId);if(!s)throw HttpError(404,'Sale not found');let refund=0,lines=[];for(const it of items){const line=s.items.find(x=>x.id===it.saleItemId)||s.items[Number(it.saleItemId)-1];if(!line)throw HttpError(400,'Sale item not found');const returned=Number(line.returnedQuantity||0);if(returned+it.quantity>line.quantity)throw HttpError(409,'Return quantity exceeds unreturned quantity');line.returnedQuantity=returned+it.quantity;const amount=Math.round(line.lineTotal/line.quantity*it.quantity*100)/100;refund+=amount;lines.push({line,quantity:it.quantity,amount});}const no=receipt('RT');for(const x of lines)if(disposition==='restock'){const p=demo.products.find(y=>y.id===x.line.productId);if(p)p.stock+=x.quantity;}result={id:demo.counters.return++,returnNo:no,saleId,reason,disposition,refundTotal:refund,refundMethod,items:lines.map(x=>({saleItemId:x.line.id,quantity:x.quantity,amount:x.amount})),createdAt:nowIso()};demo.returns.unshift(result);}await audit(req,'create','return',result.id,{saleId,disposition,refundTotal:result.refundTotal});res.status(201).json(result);});

// Manual stock adjustments; all movements require a reason.
app.get('/api/adjustments',async(req,res)=>{const {limit,offset}=pageParams(req);if(pool){const rows=await q('SELECT m.*,p.name AS product_name FROM stock_movements m JOIN products p ON p.id=m.product_id ORDER BY m.created_at DESC LIMIT ? OFFSET ?',[limit,offset]);return res.json(rows.map(r=>({...r,id:Number(r.id),productId:Number(r.product_id),productName:r.product_name,quantityDelta:Number(r.quantity_delta),reason:r.reason,createdAt:r.created_at})));}res.json(demo.movements.slice(offset,offset+limit));});
app.post('/api/adjustments',async(req,res)=>{const productId=intId(req.body?.productId,'productId'),delta=num(req.body?.quantityDelta,'quantityDelta',{min:-1e7,max:1e7}),reason=text(req.body?.reason,'reason',300);if(delta===0)throw HttpError(400,'quantityDelta cannot be zero');let out;if(pool){out=await tx(async c=>{const [pr]=await c.execute('SELECT id,stock FROM products WHERE id=? FOR UPDATE',[productId]);if(!pr[0])throw HttpError(404,'Product not found');if(Number(pr[0].stock)+delta<0)throw HttpError(409,'Adjustment would result in negative stock');await c.execute('UPDATE products SET stock=stock+? WHERE id=?',[delta,productId]);const [r]=await c.execute('INSERT INTO stock_movements (product_id,quantity_delta,reason,reference_type,staff_id) VALUES (?,?,?,\'adjustment\',?)',[productId,delta,reason,actorId(req)]);return{id:r.insertId,productId,quantityDelta:delta,reason,createdAt:nowIso()};});}else{const p=demo.products.find(x=>x.id===productId);if(!p)throw HttpError(404,'Product not found');if(p.stock+delta<0)throw HttpError(409,'Adjustment would result in negative stock');p.stock+=delta;out={id:demo.counters.movement++,productId,quantityDelta:delta,reason,createdAt:nowIso()};demo.movements.unshift(out);}await audit(req,'adjust','stock',productId,{delta,reason});res.status(201).json(out);});

// Reports, settings and bootstrap
app.get('/api/reports',async(req,res)=>{
  const from=String(req.query.from||new Date(Date.now()-30*86400000).toISOString().slice(0,10));
  const to=String(req.query.to||new Date().toISOString().slice(0,10));
  if(!/^\d{4}-\d{2}-\d{2}$/.test(from)||!/^\d{4}-\d{2}-\d{2}$/.test(to))throw HttpError(400,'from and to must use YYYY-MM-DD');
  const productId=req.query.productId?intId(req.query.productId,'productId'):null;
  if(pool){
    let where="DATE(s.created_at) BETWEEN ? AND ? AND s.status IN ('completed','partially_returned')";
    const args=[from,to];
    if(productId){where+=' AND EXISTS (SELECT 1 FROM sale_items f WHERE f.sale_id=s.id AND f.product_id=?)';args.push(productId);}
    const [sum]=await q(`SELECT COUNT(*) AS count,COALESCE(SUM(s.total),0) AS gross,COALESCE(SUM(s.discount),0) AS discounts,COALESCE(SUM(s.tax),0) AS tax,COALESCE(SUM(s.paid),0) AS paid FROM sales s WHERE ${where}`,args);
    let profitWhere="DATE(s.created_at) BETWEEN ? AND ? AND s.status IN ('completed','partially_returned')";
    const profitArgs=[from,to];
    if(productId){profitWhere+=' AND si.product_id=?';profitArgs.push(productId);}
    const [profit]=await q(`SELECT COALESCE(SUM(((si.unit_price*(si.quantity-si.returned_quantity)-si.line_discount)*CASE WHEN s.subtotal>0 THEN (s.subtotal-s.discount)/s.subtotal ELSE 1 END)-(si.unit_cost*(si.quantity-si.returned_quantity))),0) AS gross_profit FROM sale_items si JOIN sales s ON s.id=si.sale_id WHERE ${profitWhere}`,profitArgs);
    const payments=await q(`SELECT sp.method,COALESCE(SUM(sp.amount),0) AS amount FROM sale_payments sp JOIN sales s ON s.id=sp.sale_id WHERE ${where} GROUP BY sp.method ORDER BY sp.method`,args);
    if(!productId){const collections=await q('SELECT method,COALESCE(SUM(amount),0) AS amount FROM customer_payments WHERE DATE(created_at) BETWEEN ? AND ? GROUP BY method',[from,to]);for(const c of collections){const row=payments.find(x=>x.method===c.method);if(row)row.amount=Number(row.amount)+Number(c.amount);else payments.push({method:c.method,amount:Number(c.amount)});}}
    const top=await q(`SELECT si.product_id,si.name,SUM(si.quantity-si.returned_quantity) AS quantity,SUM(si.line_total) AS revenue FROM sale_items si JOIN sales s ON s.id=si.sale_id WHERE DATE(s.created_at) BETWEEN ? AND ? AND s.status IN ('completed','partially_returned') ${productId?'AND si.product_id=?':''} GROUP BY si.product_id,si.name ORDER BY quantity DESC LIMIT 10`,productId?[from,to,productId]:[from,to]);
    const low=await q('SELECT id,name,sku,stock,low_stock FROM products WHERE active=1 AND stock<=low_stock ORDER BY stock ASC LIMIT 100');
    const [moves]=await q(`SELECT COUNT(*) AS count FROM stock_movements m WHERE DATE(m.created_at) BETWEEN ? AND ? ${productId?'AND m.product_id=?':''}`,productId?[from,to,productId]:[from,to]);
    const [inventory]=await q('SELECT COALESCE(SUM(stock*cost),0) AS stock_at_cost FROM products WHERE active=1');
    return res.json({from,to,productId,sales:{count:Number(sum.count),gross:Number(sum.gross),discounts:Number(sum.discounts),tax:Number(sum.tax),paid:Number(sum.paid),grossProfit:Number(profit.gross_profit)},payments:payments.map(p=>({method:p.method,amount:Number(p.amount)})),topProducts:top.map(p=>({id:Number(p.product_id),name:p.name,quantity:Number(p.quantity),revenue:Number(p.revenue)})),lowStock:low.map(p=>({id:Number(p.id),name:p.name,sku:p.sku,stock:Number(p.stock),lowStock:Number(p.low_stock)})),stockMovements:Number(moves.count),inventory:{stockAtCost:Number(inventory.stock_at_cost)}});
  }
  const rows=demo.sales.filter(s=>String(s.createdAt||'').slice(0,10)>=from&&String(s.createdAt||'').slice(0,10)<=to).filter(s=>!productId||(s.items||[]).some(i=>Number(i.productId)===productId));
  const payMap=new Map();
  for(const sale of rows)for(const payment of sale.payments||[]){const method=payment.method||'other';payMap.set(method,(payMap.get(method)||0)+Number(payment.amount||0));}
  if(!productId)for(const payment of demo.customerPayments.filter(p=>String(p.createdAt||'').slice(0,10)>=from&&String(p.createdAt||'').slice(0,10)<=to)){const method=payment.method||'other';payMap.set(method,(payMap.get(method)||0)+Number(payment.amount||0));}
  const topMap=new Map();
  for(const sale of rows)for(const item of sale.items||[]){if(productId&&Number(item.productId)!==productId)continue;const key=String(item.productId);const row=topMap.get(key)||{id:item.productId,name:item.name,quantity:0,revenue:0};row.quantity+=Number(item.quantity||0)-Number(item.returnedQuantity||0);row.revenue+=Number(item.lineTotal||Number(item.unitPrice||0)*Number(item.quantity||0));topMap.set(key,row);}
  const lowStock=demo.products.filter(p=>p.active&&p.stock<=Number(p.lowStock||0));
  const grossProfit=rows.reduce((n,s)=>n+(s.items||[]).filter(i=>!productId||Number(i.productId)===productId).reduce((m,i)=>m+(Number(i.unitPrice||0)-Number(i.cost??i.unitCost??0))*Number(i.quantity||0),0),0);
  res.json({from,to,productId,sales:{count:rows.length,gross:rows.reduce((a,s)=>a+Number(s.total||0),0),discounts:rows.reduce((a,s)=>a+Number(s.discount||0),0),tax:rows.reduce((a,s)=>a+Number(s.tax??s.vat??0),0),paid:rows.reduce((a,s)=>a+Number(s.paid||0),0),grossProfit},payments:[...payMap].map(([method,amount])=>({method,amount})),topProducts:[...topMap.values()].sort((a,b)=>b.quantity-a.quantity).slice(0,10),lowStock,stockMovements:demo.movements.filter(m=>String(m.createdAt||'').slice(0,10)>=from&&String(m.createdAt||'').slice(0,10)<=to&&(!productId||Number(m.productId)===productId)).length,inventory:{stockAtCost:demo.products.filter(p=>p.active).reduce((a,p)=>a+Number(p.stock)*Number(p.cost),0)}});
});
app.get('/api/settings',async(req,res)=>res.json(await getBusinessSettings()));
app.put('/api/settings',async(req,res)=>{const allowed=['businessName','currency','vatRate','taxEnabled','receiptPrefix','address','phone','email'];const current=await getBusinessSettings(),next={...current};for(const [k,v] of Object.entries(req.body||{})){if(!allowed.includes(k))throw HttpError(400,`Setting ${k} cannot be changed`);if(k==='vatRate')next[k]=num(v,k,{min:0,max:100});else if(k==='taxEnabled')next[k]=Boolean(v);else if(k==='currency'){if(v!=='KES')throw HttpError(400,'Only KES is supported');next[k]='KES';}else next[k]=text(v,k,k==='businessName'?180:300,true);}if(pool)await q("INSERT INTO settings(setting_key,setting_value) VALUES('business',?) ON DUPLICATE KEY UPDATE setting_value=VALUES(setting_value)",[JSON.stringify(next)]);Object.assign(demo.settings,next);await audit(req,'update','settings','business');res.json(next);});
app.get('/api/bootstrap',async(req,res)=>{
  let products,customers,suppliers,sales,staff,openShifts,settings,todaySummary,overdueSales=[];
  if(pool){
    products=(await q('SELECT p.*,c.name AS category_name FROM products p LEFT JOIN categories c ON c.id=p.category_id WHERE p.active=1 ORDER BY p.name LIMIT 100')).map(mapProduct);
    customers=(await q('SELECT * FROM customers ORDER BY name LIMIT 100')).map(mapCustomer);
    suppliers=(await q('SELECT * FROM suppliers ORDER BY name LIMIT 100')).map(mapSupplier);
    const saleRows=await q('SELECT s.*,c.name AS customer_name FROM sales s LEFT JOIN customers c ON c.id=s.customer_id ORDER BY s.created_at DESC LIMIT 20');
    sales=saleRows.map(r=>({id:Number(r.id),receiptNo:r.receipt_no,customerId:r.customer_id==null?null:Number(r.customer_id),customerName:r.customer_name||null,status:r.status,createdAt:r.created_at,subtotal:Number(r.subtotal),discount:Number(r.discount),tax:Number(r.tax),vat:Number(r.tax),total:Number(r.total),paid:Number(r.paid),balance:Number(r.balance),dueDate:r.due_date,items:[]}));
    if(saleRows.length){
      const itemRows=await q(`SELECT * FROM sale_items WHERE sale_id IN (${saleRows.map(()=>'?').join(',')}) ORDER BY id`,saleRows.map(r=>r.id));
      const byId=new Map(sales.map(s=>[s.id,s]));
      for(const r of itemRows){const sale=byId.get(Number(r.sale_id));if(sale)sale.items.push({id:Number(r.id),productId:r.product_id==null?null:Number(r.product_id),name:r.name,sku:r.sku,quantity:Number(r.quantity),unit:r.unit,unitPrice:Number(r.unit_price),cost:Number(r.unit_cost),taxClass:r.tax_class});}
    }
    staff=(await q('SELECT id,name,username,role,active FROM staff WHERE active=1 ORDER BY name')).map(r=>({id:Number(r.id),name:r.name,username:r.username,role:r.role,active:Boolean(r.active)}));
    openShifts=await q("SELECT * FROM shifts WHERE status='open' ORDER BY opened_at DESC");
    settings=await getBusinessSettings();
    overdueSales=(await q('SELECT s.id,s.receipt_no,s.balance,s.due_date,c.name AS customer_name FROM sales s JOIN customers c ON c.id=s.customer_id WHERE s.balance>0 AND s.due_date<CURDATE() ORDER BY s.due_date LIMIT 20')).map(r=>({id:Number(r.id),receiptNo:r.receipt_no,balance:Number(r.balance),dueDate:r.due_date,customerName:r.customer_name}));
    const [summary]=await q("SELECT COUNT(*) AS orders,COALESCE(SUM(total),0) AS sales FROM sales WHERE DATE(created_at)=CURDATE() AND status IN ('completed','partially_returned')");
    const [profit]=await q("SELECT COALESCE(SUM(si.line_total-si.unit_cost*si.quantity),0) AS gross_profit FROM sale_items si JOIN sales s ON s.id=si.sale_id WHERE DATE(s.created_at)=CURDATE() AND s.status IN ('completed','partially_returned')");
    todaySummary={todaySales:Number(summary.sales),todayOrders:Number(summary.orders),grossProfit:Number(profit.gross_profit)};
  }else{
    products=demo.products.filter(p=>p.active).map(p=>({...p,lowStock:Number(p.lowStock??p.reorderLevel??0)}));
    customers=demo.customers;suppliers=demo.suppliers;
    sales=demo.sales.slice(0,20).map(s=>({id:s.id,receiptNo:s.receiptNo,customerId:s.customerId??null,customerName:s.customerName??demo.customers.find(c=>c.id===s.customerId)?.name??null,status:s.status,createdAt:s.createdAt,subtotal:Number(s.subtotal??0),discount:Number(s.discount??0),tax:Number(s.tax??s.vat??0),vat:Number(s.vat??s.tax??0),total:Number(s.total??0),paid:Number(s.paid??0),balance:Number(s.balance??0),dueDate:s.dueDate,items:(s.items||[]).map(i=>({id:i.id,productId:i.productId??null,name:i.name,sku:i.sku,quantity:Number(i.quantity),unit:i.unit,unitPrice:Number(i.unitPrice),cost:Number(i.cost??i.unitCost??0),taxClass:i.taxClass}))}));
    const todayDate=new Date().toISOString().slice(0,10);overdueSales=demo.sales.filter(s=>Number(s.balance||0)>0&&s.dueDate&&s.dueDate<todayDate).map(s=>({id:s.id,receiptNo:s.receiptNo,balance:Number(s.balance),dueDate:s.dueDate,customerName:demo.customers.find(c=>c.id===s.customerId)?.name||'Customer'}));
    staff=demo.staff.map(u=>({...publicUser(u),active:u.active!==false}));
    openShifts=demo.shifts.filter(s=>s.status==='open');settings=demo.settings;
    const today=new Date().toISOString().slice(0,10),todaySales=demo.sales.filter(s=>String(s.createdAt||'').slice(0,10)===today);
    todaySummary={todaySales:todaySales.reduce((n,s)=>n+Number(s.total||0),0),todayOrders:todaySales.length,grossProfit:todaySales.reduce((n,s)=>n+(s.items||[]).reduce((m,i)=>m+(Number(i.unitPrice||0)-Number(i.cost??i.unitCost??0))*Number(i.quantity||0),0),0)};
  }
  const categories=[...new Set(products.map(p=>p.category).filter(Boolean))].sort();
  const lowStock=products.filter(p=>Number(p.stock)<=Number(p.lowStock??p.reorderLevel??p.low_stock??0));
  const alerts=[...lowStock.map(p=>({id:`low-stock-${p.id}`,title:'Low stock',detail:`${p.name}: ${p.stock} remaining (reorder at ${p.lowStock??p.reorderLevel??p.low_stock})`,level:'warning'})),...overdueSales.map(s=>({id:`overdue-${s.id}`,title:'Overdue customer balance',detail:`${s.customerName} · ${s.receiptNo} · ${s.balance} KES due ${String(s.dueDate).slice(0,10)}`,level:'danger'}))];
  const shift=openShifts[0]||null;
  const mappedShift=shift?{...shift,id:Number(shift.id),tillId:shift.tillId??(shift.till_id==null?null:Number(shift.till_id)),staffId:shift.staffId??(shift.staff_id==null?null:Number(shift.staff_id)),openingCash:Number(shift.openingCash??shift.opening_cash??0),closingCash:shift.closingCash??(shift.closing_cash==null?null:Number(shift.closing_cash)),openedAt:shift.openedAt??shift.opened_at,closedAt:shift.closedAt??shift.closed_at}:null;
  if(mappedShift?.openedAt&&Date.now()-new Date(mappedShift.openedAt).getTime()>12*60*60*1000)alerts.push({id:`long-shift-${mappedShift.id}`,title:'Till shift still open',detail:'This shift has been open for more than 12 hours. Review and close it if the counter is finished.',level:'warning'});
  res.json({mode:pool?'live':DEMO_MODE?'demo':'live',demo:Boolean(DEMO_MODE&&!pool),shopName:settings.businessName||'BuildPOS',business:settings,currency:settings.currency||'KES',vatRate:Number(settings.vatRate??16),taxClasses:['standard','zero','exempt'],products:products.map(p=>({...p,lowStock:Number(p.lowStock??p.reorderLevel??p.low_stock??0)})),customers,suppliers,sales,staff,categories,user:req.user||null,authRequired:Boolean(pool),shift:mappedShift,shifts:openShifts,alerts,summary:todaySummary,capabilities:{tenders:['cash','mpesa','card','credit'],paymentProcessing:false,documentPrinting:'frontend',localUploads:true}});
});

// Staff/PIN management
app.get('/api/staff',async(req,res)=>{if(pool){const rows=await q('SELECT id,name,username,role,active,created_at FROM staff ORDER BY name');return res.json(rows.map(r=>({...r,id:Number(r.id),active:Boolean(r.active)})));}res.json(demo.staff.map(publicUser));});
app.post('/api/staff',async(req,res)=>{const name=text(req.body?.name,'name',160),username=text(req.body?.username,'username',80),pin=text(req.body?.pin,'pin',12),role=enumValue(req.body?.role||'cashier',['owner','admin','manager','cashier','stock'],'role');if(!/^\d{4,12}$/.test(pin))throw HttpError(400,'pin must be 4 to 12 digits');let out;if(pool){const [r]=await q('INSERT INTO staff (name,username,pin_hash,role) VALUES (?,?,?,?)',[name,username,hashPin(pin),role]);out={id:r.insertId,name,username,role,active:true};}else{if(demo.staff.some(x=>x.username===username))throw HttpError(409,'Username already exists');if(!demo.staff.length)demo.staff.push({id:demo.counters.staff++,name:'Demo Owner',username:'owner',pinHash:hashPin(process.env.BUILDPOS_DEMO_PIN||'1234'),role:'owner',active:true});out={id:demo.counters.staff++,name,username,pinHash:hashPin(pin),role,active:true};demo.staff.push(out);out=publicUser(out);}await audit(req,'create','staff',out.id);res.status(201).json(out);});
app.put('/api/staff/:id',async(req,res)=>{const id=intId(req.params.id),role=req.body?.role===undefined?undefined:enumValue(req.body.role,['owner','admin','manager','cashier','stock'],'role'),active=req.body?.active===undefined?undefined:Boolean(req.body.active),pin=req.body?.pin===undefined?undefined:text(req.body.pin,'pin',12);if(pin!==undefined&&!/^\d{4,12}$/.test(pin))throw HttpError(400,'pin must be 4 to 12 digits');if(pool){const fields=[],args=[];if(role!==undefined){fields.push('role=?');args.push(role);}if(active!==undefined){fields.push('active=?');args.push(active);}if(pin!==undefined){fields.push('pin_hash=?');args.push(hashPin(pin));}if(!fields.length)throw HttpError(400,'Provide role, active, or pin');args.push(id);const [r]=await q(`UPDATE staff SET ${fields.join(',')} WHERE id=?`,args);if(!r.affectedRows)throw HttpError(404,'Staff member not found');const [rows]=await q('SELECT id,name,username,role,active FROM staff WHERE id=?',[id]);await audit(req,'update','staff',id);return res.json({...rows[0],id:Number(rows[0].id),active:Boolean(rows[0].active)});}const u=demo.staff.find(x=>x.id===id);if(!u)throw HttpError(404,'Staff member not found');if(role)u.role=role;if(active!==undefined)u.active=active;if(pin)u.pinHash=hashPin(pin);await audit(req,'update','staff',id);res.json({...publicUser(u),active:u.active!==false});});

// Tills and shift operations
app.get('/api/shifts',async(req,res)=>{const status=req.query.status;if(pool){const rows=await q(`SELECT * FROM shifts ${status?'WHERE status=?':''} ORDER BY opened_at DESC LIMIT 100`,status?[enumValue(status,['open','closed'],'status')]:[]);return res.json(rows.map(r=>({...r,id:Number(r.id),tillId:r.till_id,staffId:r.staff_id,openingCash:Number(r.opening_cash),closingCash:r.closing_cash==null?null:Number(r.closing_cash)})));}res.json(status?demo.shifts.filter(s=>s.status===status):demo.shifts);});
app.post('/api/shifts/open',async(req,res)=>{const openingCash=num(req.body?.openingCash,'openingCash',{fallback:0}),tillId=req.body?.tillId?intId(req.body.tillId,'tillId'):null;if(pool){const out=await tx(async c=>{const [open]=await c.execute("SELECT id FROM shifts WHERE status='open' FOR UPDATE");if(open.length)throw HttpError(409,'A till shift is already open');let id=tillId;if(!id){const [t]=await c.execute('SELECT id FROM tills WHERE active=1 ORDER BY id LIMIT 1');if(!t[0])throw HttpError(409,'No active till is configured');id=t[0].id;}const [r]=await c.execute('INSERT INTO shifts (till_id,staff_id,opening_cash) VALUES (?,?,?)',[id,actorId(req),openingCash]);return{id:r.insertId,tillId:Number(id),staffId:actorId(req),openingCash,status:'open',openedAt:nowIso()};});await audit(req,'open','shift',out.id);return res.status(201).json(out);}if(demo.shifts.some(s=>s.status==='open'))throw HttpError(409,'A till shift is already open');const out={id:demo.counters.shift++,tillId:tillId||1,staffId:actorId(req),openingCash,status:'open',openedAt:nowIso()};demo.shifts.unshift(out);await audit(req,'open','shift',out.id);res.status(201).json(out);});
app.post('/api/shifts/:id/close',async(req,res)=>{const id=intId(req.params.id),closingCash=num(req.body?.closingCash,'closingCash',{min:0}),notes=text(req.body?.notes,'notes',2000,true);if(pool){const out=await tx(async c=>{const [s]=await c.execute('SELECT * FROM shifts WHERE id=? FOR UPDATE',[id]);if(!s[0])throw HttpError(404,'Shift not found');if(s[0].status!=='open')throw HttpError(409,'Shift is already closed');const [r]=await c.execute("SELECT COALESCE(SUM(sp.amount),0) AS cash FROM sale_payments sp JOIN sales sa ON sa.id=sp.sale_id WHERE sa.shift_id=? AND sp.method='cash'",[id]);const expected=Number(s[0].opening_cash)+Number(r[0].cash);await c.execute("UPDATE shifts SET status='closed',closing_cash=?,expected_cash=?,notes=?,closed_at=CURRENT_TIMESTAMP WHERE id=?",[closingCash,expected,notes,id]);return{id,status:'closed',closingCash,expectedCash:expected,variance:closingCash-expected,closedAt:nowIso()};});await audit(req,'close','shift',id,{closingCash});return res.json(out);}const s=demo.shifts.find(x=>x.id===id);if(!s)throw HttpError(404,'Shift not found');if(s.status!=='open')throw HttpError(409,'Shift is already closed');const cash=demo.sales.filter(x=>x.shiftId===id).flatMap(x=>x.payments||[]).filter(x=>x.method==='cash').reduce((a,p)=>a+p.amount,0),expected=s.openingCash+cash;Object.assign(s,{status:'closed',closingCash,expectedCash:expected,variance:closingCash-expected,notes,closedAt:nowIso()});await audit(req,'close','shift',id,{closingCash});res.json(s);});
app.get('/api/tills',async(req,res)=>{if(pool){const rows=await q('SELECT * FROM tills ORDER BY id');return res.json(rows.map(r=>({...r,id:Number(r.id),active:Boolean(r.active)})));}res.json([{id:1,name:'Main Till',active:true}]);});
app.post('/api/tills',async(req,res)=>{const name=text(req.body?.name,'name',100);if(pool){const [r]=await q('INSERT INTO tills(name) VALUES(?)',[name]);return res.status(201).json({id:r.insertId,name,active:true});}res.status(201).json({id:1,name,active:true});});
app.get('/api/audit',async(req,res)=>{const {limit,offset}=pageParams(req);if(pool){const rows=await q('SELECT * FROM audit_log ORDER BY created_at DESC LIMIT ? OFFSET ?',[limit,offset]);return res.json(rows.map(r=>({...r,id:Number(r.id),staffId:r.staff_id,entityType:r.entity_type,entityId:r.entity_id,createdAt:r.created_at})));}res.json(demo.audit.slice(offset,offset+limit));});

// Local, randomized filenames; strict image/document allow-list; uploads never serve executable content.
const allowedMime=new Set(['image/jpeg','image/png','image/webp','application/pdf']);
const storage=multer.diskStorage({destination:async(req,file,cb)=>{try{await fs.mkdir(UPLOAD_DIR,{recursive:true,mode:0o700});cb(null,UPLOAD_DIR);}catch(e){cb(e);}},filename:(req,file,cb)=>{const ext=({ 'image/jpeg':'.jpg','image/png':'.png','image/webp':'.webp','application/pdf':'.pdf' })[file.mimetype];cb(null,`${crypto.randomUUID()}${ext}`);}});
const upload=multer({storage,limits:{fileSize:5*1024*1024,files:1},fileFilter:(req,file,cb)=>cb(null,allowedMime.has(file.mimetype))});
app.post('/api/upload',upload.single('file'),async(req,res)=>{if(!req.file)throw HttpError(400,'Provide one JPEG, PNG, WebP, or PDF file in multipart field "file"');const ext=path.extname(req.file.filename).toLowerCase(),handle=await fs.open(req.file.path,'r'),head=Buffer.alloc(16);try{await handle.read(head,0,16,0);}finally{await handle.close();}const signature=ext==='.jpg'?head[0]===0xff&&head[1]===0xd8&&head[2]===0xff:ext==='.png'?head.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])):ext==='.webp'?head.toString('ascii',0,4)==='RIFF'&&head.toString('ascii',8,12)==='WEBP':ext==='.pdf'?head.toString('ascii',0,5)==='%PDF-':false;if(!signature){await fs.unlink(req.file.path).catch(()=>{});throw HttpError(400,'File content does not match an allowed image or PDF type');}const stored=`uploads/${path.basename(req.file.filename)}`;await audit(req,'upload','file',req.file.filename,{mimetype:req.file.mimetype,size:req.file.size});res.status(201).json({path:stored,filename:req.file.filename,mimeType:req.file.mimetype,size:req.file.size});});
app.get('/api/uploads/:filename',async(req,res)=>{const filename=path.basename(req.params.filename);if(filename!==req.params.filename||filename.includes('..'))throw HttpError(400,'Invalid filename');const target=path.resolve(UPLOAD_DIR,filename);if(!target.startsWith(`${UPLOAD_DIR}${path.sep}`))throw HttpError(400,'Invalid path');try{await fs.access(target);}catch{throw HttpError(404,'File not found');}const ext=path.extname(filename).toLowerCase();res.type(ext==='.pdf'?'application/pdf':ext==='.png'?'image/png':ext==='.webp'?'image/webp':'image/jpeg').set('Content-Disposition','inline').sendFile(target);});

// API 404 and errors are JSON for the application client.
app.use('/api', (req,res)=>res.status(404).json({error:'API endpoint not found'}));
app.use((err,req,res,next)=>{if(res.headersSent)return next(err);const status=err.status||((err instanceof multer.MulterError)?400:500);const message=status===500?'Internal server error':err.message; if(status===500)console.error('BuildPOS API error:',err);else console.warn(`BuildPOS request ${status}: ${err.message}`);res.status(status).json({error:message});});

// In production/package, serve the Vite build from the app; during development Vite remains separate.
// Installed once but reads the mutable configured directory so Electron can supply staticDir.
app.use((req,res,next)=>{
  if(req.path.startsWith('/api/')) return next();
  express.static(STATIC_DIR,{index:false,fallthrough:true})(req,res,async err=>{
    if(err)return next(err);
    if(req.method!=='GET'&&req.method!=='HEAD')return next();
    try{await fs.access(path.join(STATIC_DIR,'index.html'));return res.sendFile(path.join(STATIC_DIR,'index.html'));}catch{return next();}
  });
});

export async function startServer(options={}) {
  if(options.configPath!==undefined) CONFIG_PATH=path.resolve(options.configPath);
  if(options.dataDir!==undefined) UPLOAD_DIR=path.resolve(options.dataDir,'uploads');
  if(options.port!==undefined){const n=Number(options.port);if(!Number.isInteger(n)||n<0||n>65535)throw new Error('port must be an integer from 0 to 65535');}
  if(options.host!==undefined&&typeof options.host!=='string')throw new Error('host must be a string');
  if(options.staticDir!==undefined) STATIC_DIR=path.resolve(options.staticDir);
  DEMO_MODE=options.demoMode===undefined
    ? process.env.BUILDPOS_DEMO_MODE==='1'&&!process.env.MYSQL_HOST&&!process.env.MYSQL_DATABASE&&!existsSync(CONFIG_PATH)
    : Boolean(options.demoMode);
  if(!DEMO_MODE){
    let config=await getConfigFromDisk();
    if(!config&&process.env.MYSQL_HOST&&process.env.MYSQL_DATABASE&&process.env.MYSQL_USER)config={host:process.env.MYSQL_HOST,port:Number(process.env.MYSQL_PORT||3306),database:process.env.MYSQL_DATABASE,user:process.env.MYSQL_USER,password:process.env.MYSQL_PASSWORD||'',businessName:process.env.BUILDPOS_BUSINESS_NAME||'BuildPOS'};
    if(config){try{await initMysql(config);console.log(`BuildPOS connected to configured local MySQL database '${config.database}'`);}catch(e){console.error('MySQL connection failed; local POS API remains available for setup:',e.message);}}
  }
  const bindAddress=options.host!==undefined?options.host:(process.env.BUILDPOS_BIND||(DEMO_MODE?'0.0.0.0':'127.0.0.1'));
  const listenPort=options.port===undefined?PORT:Number(options.port);
  const server=app.listen(listenPort,bindAddress);
  await new Promise((resolve,reject)=>{server.once('listening',resolve);server.once('error',reject);});
  const address=server.address();
  const url=`http://${bindAddress.includes(':')&&!bindAddress.startsWith('[')?`[${bindAddress}]`:bindAddress}:${typeof address==='object'&&address?address.port:listenPort}`;
  const close=async()=>{await new Promise(resolve=>{if(!server.listening)return resolve();server.close(()=>resolve());});if(pool){const current=pool;pool=null;activeConfig=null;await current.end();}};
  return {server,url,close};
}

if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  startServer({port:PORT}).then(({server})=>{
    const shutdown=async()=>{await new Promise(resolve=>server.close(resolve));if(pool){const current=pool;pool=null;await current.end();}process.exit(0);};
    process.on('SIGINT',shutdown);process.on('SIGTERM',shutdown);
  }).catch(err=>{console.error('BuildPOS server failed to start:',err);process.exitCode=1;});
}
