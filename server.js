// PentLux hub content API
// Serves media (photos + EN/MK video IDs) to the guest hub, and saves it from the panel.
//
// Deploy on Railway (new service, or alongside the Lara bot).
// Env vars required:
//   DATABASE_URL     - your Neon connection string (the same one the bot uses is fine)
//   ADMIN_TOKEN      - a long random password; the panel must send it to save
//
// Env vars for Shelly light control (each apartment is a separate Shelly account):
//   SHELLY_AUTH_KEY_49 / SHELLY_SERVER_49  - Apt 49's "Get key" + server URL
//   SHELLY_AUTH_KEY_50 / SHELLY_SERVER_50  - Apt 50's "Get key" + server URL
//   CONTROL_TOKEN    - a long random password gating who can flip lights (temporary,
//                      replaced by per-stay guest tokens later)
//
// Routes:
//   GET  /api/media/:apt   -> public, returns the media JSON for that apartment
//   POST /api/media/:apt   -> protected by ADMIN_TOKEN, saves the media JSON
//   GET  /api/lights/:apt  -> lists the lights configured for that apartment
//   POST /api/light        -> flips a light on/off via Shelly Cloud (needs CONTROL_TOKEN)

const express = require('express');
const { Pool } = require('pg');
const crypto = require('crypto');

const app = express();
app.set('trust proxy', true);   // Railway runs behind a proxy — makes req.ip the real client IP
app.use(express.json({ limit: '1mb' }));

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },     // Neon needs SSL
});

const ADMIN_TOKEN = process.env.ADMIN_TOKEN || '';

// --- CORS (the hub & panel are served from your Hostinger domain) ---
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');           // media is public content
  res.header('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

const VALID_APTS = ['apt49', 'apt50'];

// --- action audit: who fired what, from which IP ------------------------
// Kept in memory (last 500) for /api/audit, and printed to the Railway logs
// with an [audit] prefix so there's a durable trail across restarts.
const AUDIT = [];
function clientIp(req){
  const xf = (req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return xf || req.ip || (req.socket && req.socket.remoteAddress) || '';
}
function audit(req, action, detail){
  const row = Object.assign({ t: new Date().toISOString(), ip: clientIp(req), action }, detail || {});
  AUDIT.push(row);
  if (AUDIT.length > 500) AUDIT.shift();
  try { console.log('[audit]', JSON.stringify(row)); } catch(e){}
}

// ====== SHELLY LIGHTS ======
// Fill in each light once you have the Device IDs from the Shelly app.
// type: 'relay' for on/off lights (most common), 'light' for dimmers.
// channel: usually 0 (use 1 for the second output on a 2-channel device).
const LIGHTS = {
  apt49: [
    { key: 'kitchen',    name: 'Kitchen',          deviceId: '8caab54c4cc3', type: 'light', room: 'Kitchen' },
    { key: 'hallway',    name: 'Hallway',          deviceId: '8caab54cf39f', type: 'light', room: 'Kitchen' },
    { key: 'bar',        name: 'Bar',              deviceId: '483fda9198d3', type: 'light', room: 'Kitchen' },
    { key: 'shower',     name: 'Shower',           deviceId: '8caab54cf67e', type: 'light', room: 'Spa' },
    { key: 'bed',        name: 'Bed lights',       deviceId: '30c9224b7fd0', type: 'switch', gen2: true, room: 'Living room & bedroom' }, // Shelly Plus 1 = on/off switch
    { key: 'living',     name: 'Living room',      deviceId: '441793a852c0', type: 'switch', gen2: true, room: 'Living room & bedroom' }, // Shelly Plus 1PM = on/off switch
    { key: 'mainled',    name: 'Main LED',         deviceId: 'a5b52b',       type: 'rgb', room: 'Living room & bedroom' },
    { key: 'kitchenled', name: 'Kitchen LED',      deviceId: 'a68c2d',       type: 'rgb', room: 'Kitchen' },
    { key: 'mirrorled',  name: 'Mirror LED',       deviceId: 'a57450',       type: 'rgb', room: 'Kitchen' },
    { key: 'stairsled',  name: 'Stairs LED',       deviceId: 'a6afec',       type: 'rgb', room: 'Spa' },
    { key: 'logoled',    name: 'Logo LED',         deviceId: 'a5b535',       type: 'rgb', room: 'Living room & bedroom' },
    { key: 'saunaled',   name: 'Sauna LED',        deviceId: 'a56b06',       type: 'rgb', room: 'Spa' },
    // Projector screen buttons back (Dec 25) as a guest backup for when the projector plug drops.
    { key: 'projector',  name: 'Projector screen', deviceId: '10061cfad170', type: 'cover', favPos: 51, maxOpen: 60, room: 'Cinema' },
    { key: 'starsky',    name: 'Star sky',         deviceId: 'b0a732488eb0', type: 'switch', gen2: true, channel: 0, room: 'Spa' },   // Plus 2PM, output 1 (check channel)
    { key: 'hottub',     name: 'Hot tub lights',   deviceId: 'b0a732488eb0', type: 'switch', gen2: true, channel: 1, room: 'Spa' },   // Plus 2PM, output 2
    { key: 'entrance',   name: 'Building entrance', deviceId: 'b0a73246c130', type: 'relay', acct: 'entrance', channel: 1, room: 'Entrance' },
  ],
  apt50: [
    { key: 'bar',          name: 'Bar lights',           deviceId: '8caab54cf1e5', type: 'light', room: 'Kitchen' },
    // Living room lights: old id 483fda91a886 is no longer in the account. New device is a Shelly 1 (on PentLux_IoT).
    // TODO: put its device id here, then uncomment:
    // { key: 'living',    name: 'Living room lights',   deviceId: 'NEW_ID_HERE', type: 'switch', room: 'Living room' },
    { key: 'hallway',      name: 'Hallway lights',       deviceId: '8caab54c508d', type: 'light', room: 'Kitchen' },  // Dimmer 2
    // TODO: Balcony 3 lights (Shelly Plus 1PM): put its device id here, then uncomment:
    // { key: 'balcony3',  name: 'Balcony lights 3',     deviceId: 'NEW_ID_HERE', type: 'switch', gen2: true, room: 'Bedroom' },
    { key: 'fireplacelight', name: 'Fireplace light',     deviceId: '483fda91a232', type: 'light', room: 'Living room' },
    { key: 'kitchenrad',   name: 'Kitchen radiator light', deviceId: '8caab54c5210', type: 'light', room: 'Kitchen' },
    { key: 'balcony',      name: 'Wall balcony lights',  deviceId: '8caab54cf1e3', type: 'light', room: 'Bedroom' },
    { key: 'bedroom',      name: 'Bedroom lights',       deviceId: '3494547aa257', type: 'switch', channel: 0, room: 'Bedroom' },
    { key: 'hottub',       name: 'Hot tub lights',       deviceId: '3494547aa257', type: 'switch', channel: 1, room: 'Spa' },
    { key: 'fireplaceled', name: 'Fireplace LED',        deviceId: 'a696dc', type: 'rgb', room: 'Living room' },
    { key: 'livingled',    name: 'Living room LED',       deviceId: 'a69425', type: 'rgb', room: 'Living room' },
    { key: 'mirrorled',    name: 'Mirror LED',            deviceId: 'a695b3', type: 'rgb', room: 'Living room' },
    { key: 'barled',       name: 'Bar LED',              deviceId: '6f4a9b', type: 'rgb', room: 'Kitchen' },
    { key: 'kitchenled',   name: 'Kitchen LED',          deviceId: 'a5b16e', type: 'rgb', room: 'Kitchen' },
    { key: 'bedroomled',   name: 'Bedroom LED',          deviceId: 'a57440', type: 'rgb', room: 'Bedroom' },
    { key: 'stairsled',    name: 'Stairs LED',           deviceId: 'e868e7f38cf4', type: 'rgb', room: 'Spa' },
    { key: 'saunaled',     name: 'Sauna LED',            deviceId: 'a56a3c', type: 'rgb', room: 'Spa' },
    { key: 'wardrobeled',  name: 'Wardrobe LED',         deviceId: 'a69c16', type: 'rgb', room: 'Bedroom' },
    // Projector screen buttons back (Dec 25), same as Apt 49.
    { key: 'projector',    name: 'Projector screen',     deviceId: 'a0dd6c59a3e8', type: 'cover', favPos: 72, maxOpen: 75, room: 'Cinema' },
    { key: 'entrance', name: 'Building entrance', deviceId: 'b0a73246c130', type: 'relay', acct: 'entrance', channel: 1, room: 'Entrance' },
  ],
};

function findLight(apt, key) {
  return (LIGHTS[apt] || []).find(l => l.key === key);
}

// Each apartment is a separate Shelly account, with its own key + server.
// Shared devices (the building entrance) must use their OWNER account's key.
// Set these in Railway Variables:
//   apt49    -> SHELLY_SERVER_49, SHELLY_AUTH_KEY_49
//   apt50    -> SHELLY_SERVER_50, SHELLY_AUTH_KEY_50
//   entrance -> SHELLY_SERVER_ENTRANCE, SHELLY_AUTH_KEY_ENTRANCE  (the account that OWNS the door)
function shellyCreds(acct) {
  if (acct === 'apt49')    return { server: process.env.SHELLY_SERVER_49, key: process.env.SHELLY_AUTH_KEY_49 };
  if (acct === 'apt50')    return { server: process.env.SHELLY_SERVER_50, key: process.env.SHELLY_AUTH_KEY_50 };
  if (acct === 'entrance') return { server: process.env.SHELLY_SERVER_ENTRANCE, key: process.env.SHELLY_AUTH_KEY_ENTRANCE };
  return {};
}

// Shelly Cloud allows about 1 request per second per account. Every call to Shelly goes
// through this queue, so taps in quick succession wait their turn instead of being refused.
const SHELLY_GAP_MS = 1150;
const shellyQueue = {};
function shellyTurn(acct) {
  const prev = shellyQueue[acct] || Promise.resolve();
  const next = prev.then(() => new Promise(r => setTimeout(r, SHELLY_GAP_MS)));
  shellyQueue[acct] = next.catch(() => {});
  return prev.catch(() => {});
}
const isRateLimited = j => !!j && j.isok === false && /limit|too.?many|max_req/i.test(JSON.stringify(j.errors || j));

// Calls Shelly Cloud to switch a device. For covers, "on" = open, "off" = close.
async function shellyControl(apt, dev, turnOn) {
  const { server, key } = shellyCreds(apt);
  if (!server || !key) throw new Error('Shelly not configured for ' + apt);

  let path, params;
  if (dev.type === 'cover') {
    path = '/device/relay/roller/control';
    params = { id: dev.deviceId, auth_key: key, direction: turnOn ? 'open' : 'close' };
  } else if (dev.type === 'relay') {
    path = '/device/relay/control';
    params = { id: dev.deviceId, channel: String(dev.channel ?? 0), turn: turnOn ? 'on' : 'off', auth_key: key };
  } else { // 'light', dimmers, RGB
    path = '/device/light/control';
    params = { id: dev.deviceId, channel: String(dev.channel ?? 0), turn: turnOn ? 'on' : 'off', auth_key: key };
  }

  await shellyTurn(apt);
  const r = await fetch(server.replace(/\/+$/, '') + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params),
  });
  return r.json();
}

// ===== Shelly v2 cloud API (status + smart control) =====
async function shellyV2(apt, endpoint, bodyObj, _retry) {
  const { server, key } = shellyCreds(apt);
  if (!server || !key) throw new Error('Shelly not configured for ' + apt);
  const base = server.startsWith('http') ? server : 'https://' + server;
  const url = base.replace(/\/+$/, '') + endpoint + '?auth_key=' + encodeURIComponent(key);
  await shellyTurn(apt);
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(bodyObj),
  });
  const txt = await r.text();
  let j; try { j = JSON.parse(txt); } catch { j = { _raw: txt.slice(0, 300), _http: r.status }; }
  if (!_retry && isRateLimited(j)) return shellyV2(apt, endpoint, bodyObj, true); // one retry, after its turn in the queue
  if (j && j.isok === false) console.error('[shelly]', apt, endpoint, JSON.stringify(bodyObj && bodyObj.id || bodyObj && bodyObj.ids), JSON.stringify(j.errors || j).slice(0, 300));
  return j;
}

// Reads one device object (from v2 get) into a simple shape: what it is + on/off + colour.
// Returns an ARRAY of per-channel states for a device, each with its channel id,
// plus whether the device is online/reachable. This lets a single multi-channel
// device (e.g. an RGBW driving several LED strips) report every channel, and lets
// the hub show an "offline" state when a device is unreachable.
function parseDeviceState(dev) {
  const st = (dev && dev.status) || {};
  // Shelly's `online` flag is unreliable (cloud devices often report online:0 even
  // when returning fresh, valid status). So: a device is considered online if it
  // EITHER has online:1 OR returned real status data (it clearly just answered).
  const hasStatus = st && Object.keys(st).length > 0 && (
    st.lights || st.relays || st.rollers ||
    Object.keys(st).some(k => k.startsWith('switch:') || k.startsWith('light:') || k.startsWith('rgb') || k.startsWith('cover:'))
  );
  const flag = dev && (dev.online === undefined ? true : !!dev.online);
  const online = flag || !!hasStatus;
  const channels = [];

  for (const k of Object.keys(st)) {
    const c = st[k] || {};
    if (k.startsWith('cover:'))  channels.push({ kind: 'cover',  channel: c.id || 0, state: c.state, pos: c.current_pos, online });
    else if (k.startsWith('switch:')) channels.push({ kind: 'switch', channel: c.id || 0, on: !!c.output, online });
    else if (k.startsWith('rgbw:'))   channels.push({ kind: 'rgbw',   channel: c.id || 0, on: !!c.output, rgb: c.rgb, white: c.white, gain: c.gain, brightness: c.brightness, online });
    else if (k.startsWith('rgb:'))    channels.push({ kind: 'rgb',    channel: c.id || 0, on: !!c.output, rgb: c.rgb, gain: c.gain, brightness: c.brightness, online });
    else if (k.startsWith('light:'))  channels.push({ kind: 'light',  channel: c.id || 0, on: !!c.output, brightness: c.brightness, online });
  }

  // Gen1 shapes (arrays of relays / lights / rollers, indexed by channel)
  if (!channels.length) {
    if (Array.isArray(st.relays))  st.relays.forEach((r, i)  => channels.push({ kind: 'switch', channel: i, on: !!r.ison, online }));
    if (Array.isArray(st.lights))  st.lights.forEach((l, i)  => channels.push({ kind: (l.red !== undefined ? 'rgb' : 'light'), channel: i, on: !!l.ison, rgb: [l.red, l.green, l.blue], gain: l.gain, brightness: l.brightness, online }));
    if (Array.isArray(st.rollers)) st.rollers.forEach((ro, i) => channels.push({ kind: 'cover', channel: i, state: ro.state, pos: ro.current_pos, online }));
  }

  if (!channels.length) channels.push({ kind: 'unknown', channel: 0, online });
  return channels;
}

// --- READ (public) ---
app.get('/api/media/:apt', async (req, res) => {
  const apt = req.params.apt;
  if (!VALID_APTS.includes(apt)) return res.status(404).json({ error: 'unknown apartment' });
  try {
    const { rows } = await pool.query('SELECT data FROM media WHERE apt = $1', [apt]);
    res.json(rows[0] ? rows[0].data : {});
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'database error' });
  }
});

// --- WRITE (token-protected) ---
app.post('/api/media/:apt', async (req, res) => {
  const apt = req.params.apt;
  if (!VALID_APTS.includes(apt)) return res.status(404).json({ error: 'unknown apartment' });

  const auth = req.headers.authorization || '';
  if (!ADMIN_TOKEN || auth !== 'Bearer ' + ADMIN_TOKEN) {
    return res.status(401).json({ error: 'unauthorized' });
  }

  const data = (req.body && typeof req.body === 'object') ? req.body : {};
  try {
    await pool.query(
      `INSERT INTO media (apt, data, updated_at) VALUES ($1, $2, now())
       ON CONFLICT (apt) DO UPDATE SET data = $2, updated_at = now()`,
      [apt, data]
    );
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'database error' });
  }
});

// ===== RESERVATIONS =====
const onlyDigits = s => String(s || '').replace(/[^\d]/g, '');
const TOKEN_CHARS = 'abcdefghijkmnpqrstuvwxyz23456789'; // no ambiguous 0/o/1/l
function makeToken(n = 7) {
  let t = '';
  for (let i = 0; i < n; i++) t += TOKEN_CHARS[Math.floor(Math.random() * TOKEN_CHARS.length)];
  return t;
}
const isAdmin = req => ADMIN_TOKEN && (req.headers.authorization === 'Bearer ' + ADMIN_TOKEN);

// hours offset helper for defaults
function defReveal(checkin) { return checkin ? new Date(new Date(checkin).getTime() - 3600e3) : null; }
function defUnveal(checkout) { return checkout ? new Date(new Date(checkout).getTime() + 3600e3) : null; }

// CREATE (admin)
app.post('/api/reservations', async (req, res) => {
  if (!isAdmin(req)) return res.status(401).json({ error: 'unauthorized' });
  const b = req.body || {};
  const apt = VALID_APTS.includes(b.apt) ? b.apt : 'apt49';
  const token = makeToken(7);
  const reveal = b.reveal_at || defReveal(b.checkin);
  const unveal = b.unveal_at || defUnveal(b.checkout);
  // Auto keypad code = apt number + last 6 of phone, unless the admin typed one.
  const door_code = (b.door_code || '').trim() || autoCode(apt, b.guest_phone);
  try {
    const { rows } = await pool.query(
      `INSERT INTO guest_links (token, guest_name, guest_phone, apt, checkin, checkout, reveal_at, unveal_at, door_code, notes, welcome_color, lang, status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'active') RETURNING *`,
      [token, b.guest_name || '', onlyDigits(b.guest_phone), apt, b.checkin || null, b.checkout || null,
       reveal, unveal, door_code, b.notes || '', b.welcome_color || null, b.lang || null]);
    let pin = null;
    if (AUTO_PIN) { pin = await programReservationPin(rows[0]); audit(req, 'pin-program', { apt, token, ok: pin.ok, via: 'create' }); }
    res.json({ ok: true, reservation: rows[0], pin });
  } catch (e) { console.error(e); res.status(500).json({ error: 'database error' }); }
});

// EDIT (admin) — any subset of fields; recomputes reveal/unveal only if explicitly sent
app.put('/api/reservations/:id', async (req, res) => {
  if (!isAdmin(req)) return res.status(401).json({ error: 'unauthorized' });
  const b = req.body || {};
  const fields = [], vals = []; let i = 1;
  const set = (col, val) => { fields.push(`${col} = $${i++}`); vals.push(val); };
  if (b.guest_name != null) set('guest_name', b.guest_name);
  if (b.guest_phone != null) set('guest_phone', onlyDigits(b.guest_phone));
  if (b.apt != null && VALID_APTS.includes(b.apt)) set('apt', b.apt);
  if (b.checkin != null) set('checkin', b.checkin || null);
  if (b.checkout != null) set('checkout', b.checkout || null);
  if (b.reveal_at != null) set('reveal_at', b.reveal_at || null);
  if (b.unveal_at != null) set('unveal_at', b.unveal_at || null);
  // If check-in/out changed but reveal/unveal weren't explicitly provided, recompute them
  // from the new dates — otherwise the hub keeps reading the OLD gate times (e.g. a past
  // unveal makes an edited-to-future reservation still show the "ended / thank you" state).
  if (b.checkin != null && b.reveal_at == null)  set('reveal_at', b.checkin  ? defReveal(b.checkin)   : null);
  if (b.checkout != null && b.unveal_at == null) set('unveal_at', b.checkout ? defUnveal(b.checkout) : null);
  if (b.door_code != null) set('door_code', b.door_code);
  if (b.welcome_color != null) set('welcome_color', b.welcome_color || null);
  if (b.lang != null) set('lang', b.lang || null);
  if (b.notes != null) set('notes', b.notes);
  if (b.status != null) set('status', b.status === 'cancelled' ? 'cancelled' : 'active');
  if (!fields.length) return res.json({ ok: true, unchanged: true });
  vals.push(req.params.id);
  try {
    const { rows } = await pool.query(
      `UPDATE guest_links SET ${fields.join(', ')}, updated_at = now() WHERE id = $${i} RETURNING *`, vals);
    if (!rows[0]) return res.status(404).json({ error: 'not found' });
    let row = rows[0];

    // If phone or apartment changed and no explicit code was given, regenerate the auto code.
    const regen = (b.guest_phone != null || b.apt != null) && b.door_code == null;
    if (regen) {
      const ac = autoCode(row.apt, row.guest_phone);
      if (ac && ac !== row.door_code) {
        await pool.query('UPDATE guest_links SET door_code = $1 WHERE id = $2', [ac, row.id]);
        row.door_code = ac;
      }
    }
    // Keep the lock in sync.
    let pin = null;
    if (b.status === 'cancelled') {
      pin = await revokeReservationPin(row); audit(req, 'pin-revoke', { apt: row.apt, token: row.token, ok: pin.ok, via: 'cancel' });
    } else if (AUTO_PIN && (regen || b.checkin != null || b.checkout != null || b.reveal_at != null || b.unveal_at != null || b.door_code != null || b.status === 'active')) {
      pin = await programReservationPin(row); audit(req, 'pin-program', { apt: row.apt, token: row.token, ok: pin.ok, via: 'edit' });
    }
    res.json({ ok: true, reservation: row, pin });
  } catch (e) { console.error(e); res.status(500).json({ error: 'database error' }); }
});

// MANUAL: (re)program or revoke a reservation's keypad PIN — works even with AUTO_PIN off,
// so you can test one real reservation on-site. Admin-gated.
//   POST /api/reservations/:id/program-pin   ·   POST /api/reservations/:id/revoke-pin
app.post('/api/reservations/:id/program-pin', async (req, res) => {
  if (!isAdmin(req)) return res.status(401).json({ error: 'unauthorized' });
  try {
    const { rows } = await pool.query('SELECT * FROM guest_links WHERE id = $1', [req.params.id]);
    if (!rows[0]) return res.status(404).json({ error: 'not found' });
    const out = await programReservationPin(rows[0]);
    audit(req, 'pin-program', { apt: rows[0].apt, token: rows[0].token, ok: out.ok, via: 'manual' });
    res.json(out);
  } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});
app.post('/api/reservations/:id/revoke-pin', async (req, res) => {
  if (!isAdmin(req)) return res.status(401).json({ error: 'unauthorized' });
  try {
    const { rows } = await pool.query('SELECT * FROM guest_links WHERE id = $1', [req.params.id]);
    if (!rows[0]) return res.status(404).json({ error: 'not found' });
    const out = await revokeReservationPin(rows[0]);
    audit(req, 'pin-revoke', { apt: rows[0].apt, token: rows[0].token, ok: out.ok, via: 'manual' });
    res.json(out);
  } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});

// LIST (admin)
app.get('/api/reservations', async (req, res) => {
  if (!isAdmin(req)) return res.status(401).json({ error: 'unauthorized' });
  try {
    const { rows } = await pool.query('SELECT * FROM guest_links ORDER BY checkin DESC NULLS LAST, created_at DESC');
    res.json(rows);
  } catch (e) { console.error(e); res.status(500).json({ error: 'database error' }); }
});

// GUEST PORTAL read (public, by link token) — time-gated, never leaks code early
app.get('/api/reservation/:token', async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT * FROM guest_links WHERE token = $1', [req.params.token]);
    const r = rows[0];
    if (!r) return res.status(404).json({ error: 'not found' });
    const now = Date.now();
    const cancelled = r.status === 'cancelled';
    const revealed = !cancelled && r.reveal_at && r.unveal_at &&
      now >= new Date(r.reveal_at).getTime() && now <= new Date(r.unveal_at).getTime();
    const expired = r.unveal_at && now > new Date(r.unveal_at).getTime();
    res.json({
      guest_name: r.guest_name, apt: r.apt,
      checkin: r.checkin, checkout: r.checkout,
      reveal_at: r.reveal_at, unveal_at: r.unveal_at,
      status: r.status, cancelled, revealed, expired,
      door_code: revealed ? r.door_code : null,
      controls: revealed,
      welcome_color: r.welcome_color || null,
      lang: r.lang || null,
    });
  } catch (e) { console.error(e); res.status(500).json({ error: 'database error' }); }
});

// LARA read (by phone) — returns context for the bot. Protected by ADMIN_TOKEN.
app.get('/api/reservation/by-phone/:phone', async (req, res) => {
  if (!isAdmin(req)) return res.status(401).json({ error: 'unauthorized' });
  try {
    const phone = onlyDigits(req.params.phone);
    const { rows } = await pool.query(
      `SELECT * FROM guest_links WHERE guest_phone = $1 AND status = 'active'
       ORDER BY checkin DESC NULLS LAST LIMIT 1`, [phone]);
    const r = rows[0];
    if (!r) return res.json({ found: false });
    res.json({ found: true, guest_name: r.guest_name, apt: r.apt,
      checkin: r.checkin, checkout: r.checkout, door_code: r.door_code, notes: r.notes, token: r.token });
  } catch (e) { console.error(e); res.status(500).json({ error: 'database error' }); }
});

// --- LIGHTS: list what's configured for an apartment (public; just names) ---
app.get('/api/lights/:apt', (req, res) => {
  const apt = req.params.apt;
  if (!VALID_APTS.includes(apt)) return res.status(404).json({ error: 'unknown apartment' });
  res.json((LIGHTS[apt] || []).map(l => ({ key: l.key, name: l.name, id: l.deviceId, type: l.type || 'switch', fav: l.favPos, max: l.maxOpen, room: l.room || 'Other', channel: l.channel })));
});

// --- LIGHTS: flip one on/off (gated by CONTROL_TOKEN for now) ---
app.post('/api/light', async (req, res) => {
  const { apt, key, turn, token } = req.body || {};
  const need = process.env.CONTROL_TOKEN || '';
  if (need && token !== need) return res.status(401).json({ error: 'unauthorized' });
  if (!VALID_APTS.includes(apt)) return res.status(404).json({ error: 'unknown apartment' });
  const dev = findLight(apt, key);
  if (!dev) return res.status(404).json({ error: 'unknown light' });
  try {
    const out = await shellyControl(apt, dev, !!turn);
    if (out && out.isok === false) {
      return res.status(502).json({ error: 'Shelly refused: ' + JSON.stringify(out.errors || out) });
    }
    res.json({ ok: true, shelly: out });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: String(e.message || e) });
  }
});

// --- LIGHTS: live status for every device in an apartment (on/off, colour, type) ---
// DEBUG: returns the RAW Shelly response for one apartment so we can map the exact shape.
// Safe to leave in — returns device status only, same data as /api/status.
app.get('/api/status-raw/:apt', async (req, res) => {
  const apt = req.params.apt;
  if (!VALID_APTS.includes(apt)) return res.status(404).json({ error: 'unknown apartment' });
  const devs = LIGHTS[apt] || [];
  const byAcct = {};
  devs.forEach(d => { const a = d.acct || apt; (byAcct[a] = byAcct[a] || []).push(d.deviceId); });
  try {
    const dump = {};
    for (const acct of Object.keys(byAcct)) {
      const ids = byAcct[acct];
      const { server, key } = shellyCreds(acct);
      if (!server || !key) { dump[acct] = { error: 'account not configured' }; continue; }
      const batch = ids.slice(0, 3); // just first few devices to keep it small
      const resp = await shellyV2(acct, '/v2/devices/api/get', { ids: batch, select: ['status'] });
      dump[acct] = { requestedIds: batch, responseType: Array.isArray(resp) ? 'array' : typeof resp, raw: resp };
    }
    res.json(dump);
  } catch (e) {
    res.status(500).json({ error: String(e.message || e) });
  }
});

app.get('/api/status/:apt', async (req, res) => {
  const apt = req.params.apt;
  if (!VALID_APTS.includes(apt)) return res.status(404).json({ error: 'unknown apartment' });
  const devs = LIGHTS[apt] || [];
  const byAcct = {};
  devs.forEach(d => { const a = d.acct || apt; (byAcct[a] = byAcct[a] || []).push(d.deviceId); });
  const out = {};
  try {
    for (const acct of Object.keys(byAcct)) {
      const ids = byAcct[acct];
      const { server, key } = shellyCreds(acct);
      if (!server || !key) continue; // account not configured yet
      for (let i = 0; i < ids.length; i += 10) {
        const batch = ids.slice(i, i + 10);
        const resp = await shellyV2(acct, '/v2/devices/api/get', { ids: batch, select: ['status'] });
        // Shelly may return an array OR an object keyed by device id. Normalize to an array of {id, status, online}.
        let arr;
        if (Array.isArray(resp)) {
          arr = resp;
        } else if (resp && Array.isArray(resp.data)) {
          arr = resp.data;
        } else if (resp && Array.isArray(resp.devices)) {
          arr = resp.devices;
        } else if (resp && typeof resp === 'object') {
          // object keyed by device id -> [{id, ...fields}]
          arr = Object.keys(resp).map(id => {
            const v = resp[id] || {};
            // some shapes nest under .status already; keep id attached
            return Object.assign({ id }, v);
          });
        } else {
          arr = [];
        }
        const seen = new Set();
        arr.forEach(d => {
          const devId = d.id || d.device_id || d._id;
          if (!devId) return;
          seen.add(devId);
          const chans = parseDeviceState(d);        // array, one per channel
          chans.forEach(cs => {
            out[devId] = out[devId] || cs;             // back-compat: bare id = first channel
            out[devId + ':' + cs.channel] = cs;        // precise: id:channel
          });
        });
        // any requested device that didn't come back = unreachable/offline
        batch.forEach(id => { if (!seen.has(id)) out[id] = { kind: 'unknown', channel: 0, online: false }; });
        // spacing between Shelly calls is handled by shellyTurn()
      }
    }
    res.json(out);
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: String(e.message || e) });
  }
});

// --- LIGHTS: smart control (switch / light / rgb / cover), gated by CONTROL_TOKEN ---
// Every command goes through here, so each one (and its result) lands in the hub log.
async function controlDevice(apt, opts) {
  const o = opts || {};
  const source = o.source || 'unknown';
  const action = o.kind === 'cover' ? ('cover ' + o.cover) : (o.color ? 'colour' : (o.on === false ? 'off' : 'on'));
  try {
    const out = await controlDeviceInner(apt, o);
    hubEvent({ apt, device_id: o.id, channel: Number.isInteger(o.channel) ? o.channel : null, event: 'command', source, action, ok: true });
    return out;
  } catch (e) {
    hubEvent({ apt, device_id: o.id, channel: Number.isInteger(o.channel) ? o.channel : null, event: 'command', source, action, ok: false, detail: String(e.message || e).slice(0, 300) });
    throw e;
  }
}

async function controlDeviceInner(apt, opts) {
  const { id, kind, on, channel, color, cover, pulse } = opts || {};
  if (!VALID_APTS.includes(apt)) { const e = new Error('unknown apartment'); e.status = 404; throw e; }
  if (!id) { const e = new Error('missing device id'); e.status = 400; throw e; }
  // Two buttons can share one device on different outputs (e.g. Star sky = output 0,
  // Hot tub lights = output 1), so match the device AND the channel that was asked for.
  const list = LIGHTS[apt] || [];
  const devRec = (Number.isInteger(channel) && list.find(x => x.deviceId === id && (x.channel ?? 0) === channel))
              || list.find(x => x.deviceId === id);
  const acct = (devRec && devRec.acct) || apt;
  const ch = Number.isInteger(channel) ? channel
           : ((devRec && Number.isInteger(devRec.channel)) ? devRec.channel : 0);
  let resp;
  if (kind === 'cover') {
    let pos = cover;
    if (devRec && devRec.maxOpen != null && typeof pos === 'number' && pos > devRec.maxOpen) pos = devRec.maxOpen;
    resp = await shellyV2(acct, '/v2/devices/api/set/cover', { id, channel: ch, position: pos });
  } else if (kind === 'rgb' || kind === 'rgbw') {
    const body = { id, channel: ch, on: on !== false };
    if (color) {
      body.mode = 'color';
      if (color.r != null) body.red = color.r;
      if (color.g != null) body.green = color.g;
      if (color.b != null) body.blue = color.b;
      if (color.w != null) body.white = color.w;
      if (color.gain != null) body.gain = color.gain;
    }
    resp = await shellyV2(acct, '/v2/devices/api/set/light', body);
  } else if (kind === 'light') {
    const body = { id, channel: ch, on: !!on };
    if (color && color.brightness != null) body.brightness = color.brightness;
    resp = await shellyV2(acct, '/v2/devices/api/set/light', body);
  } else if (devRec && devRec.gen2) {
    // Plus / Pro on-off switches (e.g. Plus 1, Plus 1PM, Plus 2PM)
    resp = await shellyV2(acct, '/v2/devices/api/set/switch', { id, channel: ch, on: on !== false });
  } else {
    // Plain relay. The building entrance is a Gen1 Shelly (SHSW-25), which the Gen2
    // /set/switch endpoint doesn't reliably drive — so relays go through the Gen1
    // cloud control path (turn=on). The relay is configured to auto-close itself.
    const { server, key } = shellyCreds(acct);
    if (!server || !key) { const e = new Error('Shelly not configured for ' + acct); e.status = 500; throw e; }
    const base = server.startsWith('http') ? server : 'https://' + server;
    const params = new URLSearchParams({ id, channel: String(ch), turn: (on === false ? 'off' : 'on'), auth_key: key });
    await shellyTurn(acct);
    const rr = await fetch(base.replace(/\/+$/, '') + '/device/relay/control', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: params,
    });
    const t = await rr.text();
    try { resp = JSON.parse(t); } catch { resp = { _raw: t.slice(0, 300), _http: rr.status }; }
  }
  if (resp && resp.isok === false) { const e = new Error('Shelly refused: ' + JSON.stringify(resp.errors || resp)); e.status = 502; throw e; }
  let state = null;
  try {
    const fresh = await shellyV2(acct, '/v2/devices/api/get', { ids: [id], select: ['status'] });
    const arr = Array.isArray(fresh) ? fresh : (fresh.data || fresh.devices || []);
    if (arr[0]) state = parseDeviceState(arr[0]);
  } catch (_) { /* best effort */ }
  return { ok: true, state };
}

app.post('/api/control', async (req, res) => {
  const { token } = req.body || {};
  const need = process.env.CONTROL_TOKEN || '';
  if (need && token !== need) return res.status(401).json({ error: 'unauthorized' });
  try {
    const out = await controlDevice(req.body.apt, Object.assign({}, req.body, { source: 'admin' }));
    res.json(out);
  } catch (e) {
    console.error(e);
    res.status(e.status || 500).json({ error: String(e.message || e) });
  }
});

// ===== TUYA (SmartLife) IR control =====
// Env vars:
//   TUYA_ACCESS_ID, TUYA_SECRET  - from your Tuya Cloud project (Overview tab)
//   TUYA_REGION                  - us | eu | weu | in  (yours is 'us')
const TUYA_HOSTS = { us: 'https://openapi.tuyaus.com', eu: 'https://openapi.tuyaeu.com', weu: 'https://openapi-weaz.tuyaeu.com', in: 'https://openapi.tuyain.com' };
const TUYA_HOST = TUYA_HOSTS[process.env.TUYA_REGION || 'us'] || TUYA_HOSTS.us;
let _tuyaTok = { token: null, exp: 0 };

// IR devices per apartment. Projector: On=PowerOn x1, Off=PowerOff x2 (Optoma/Epson confirm-press).
// Fireplace: single toggle (Power). Surround has no library power key, so it rides with the projector.
const IR = {
  apt49: {
    blaster: 'eba8d2c7eaf3305853ici8',
    devices: [
      // Projector + Surround buttons removed (Dec 22); guests use the projector's own remote.
      { key: 'fireplace', name: 'Fireplace', kind: 'diy', remote: 'eb63a3783f3f9f702aqsnl',
        onCode: 'fd22e211f4015102f4017102d4017102f4015202f3017102f4015102f4017102f4015102f401d506d501f406d501d506f401d506d501f406d501f406d501d506f401d506d4019002f401b606f4017102d401f506f4015102f4015102f4017102f4015102f401d606f3017102d501d506f4017102f301d606d401d506d501f506f301d606f301439ec7222709f4013075',
        offCode: '7e220312d60190029501b002b5019102b501b002b6019102d3017302d401b002b5017202b5011607d401f606d501f506b601160795011607d401f606b501f606b60155079501f606b501b102b501900296011507f4017102b601b002b5019102b601ce0297019002b601f606b5011507b6019102d401150797013507b501f60695011707d3015e9ead222909d4013075' },
    ],
  },
  apt50: {
    blaster: 'eb876e291c2bb888944hxa',
    devices: [
      // Projector + Surround buttons removed (Dec 22); guests use the projector's own remote.
      { key: 'fireplace_living', name: 'Living room fireplace', kind: 'diy', remote: 'eb747321792483fb6f4zln',
        onCode: 'fc22a81133023302f30173021302320214025202f4015202f4017102f3015502120232021502b7061202b8061402b806f401b5061402b606f501d806f401d606f401b806f401710212029906130252021302b806f4015102f40152021402510216023202f401b50614027102f401b80614025102f401d606f501b7061302b706f401d706f4013c9e0a230909f4013075',
        offCode: '2023871132025402f4015102f40153021302530215023202f4017102f4015202f40153021502b7061302b706f401d70614029906f401d606f501d6061602b606f501b706f401b80613027202f5015002f601d60614023302f4017102f5015202f4015202130252021502b806f401b8061202530213029a061202b806f401d8061202b806f401429e0823e908f4013075' },
      { key: 'fireplace_bedroom', name: 'Bedroom fireplace', kind: 'diy', blaster: 'eb872d016fa30912d5a912', remote: 'eb4e047b055307dba6ku23',
        onCode: '1a23881112025302120253021202320215027102d3015302f401710213023202f3017302f301b7061302d606f501b60632029706f401b8061402b50633029806f301d606140233021202b706150230021402b706f5017102d301710233023202d6017102f401d406f4015202f401d70612025302f301b6061502b506330278061502d506f401509e2a23c90812023075',
        offCode: '1c23c311f40153021202530212023302f3017202f40153021202320215025002f50150021502b5061402b7061202b706f401b7061402b506f401d706f301d6061302b706d601d4061302520213023202330299061202320232023302130232021502500215025002f401b8061202b70613025202f401b7061202b70615029506330297061302539e2723c908f4013075' },
    ],
  },
};

async function irSend(blaster, dev, action) {
  const bl = dev.blaster || blaster;
  const endpoint = dev.raw ? 'raw/command' : 'command';
  const fire = (remote, idx, key) => tuyaRequest('POST',
    `/v2.0/infrareds/${bl}/remotes/${remote}/${endpoint}`,
    { categoryId: dev.cat, remoteIndex: idx, key });
  let out;
  if (dev.kind === 'projector') {
    if (action === 'off') {
      const n = dev.offTimes || 1;
      for (let i = 0; i < n; i++) { out = await fire(dev.remote, dev.idx, dev.offKey); if (i < n - 1) await new Promise(r => setTimeout(r, 1200)); }
    } else out = await fire(dev.remote, dev.idx, dev.onKey);
  } else if (dev.kind === 'diy') {
    const code = action === 'off' ? dev.offCode : dev.onCode;
    out = await tuyaRequest('POST', `/v2.0/infrareds/${bl}/remotes/${dev.remote}/learning-codes`, { code });
  } else if (dev.kind === 'pair') {
    const side = action === 'off' ? dev.off : dev.on;
    out = await fire(side.remote, side.idx, side.key);
  } else { // toggle
    out = await fire(dev.remote, dev.idx, dev.toggleKey);
  }
  return out;
}

const _sha256 = s => crypto.createHash('sha256').update(s, 'utf8').digest('hex');
const _hmac = (s, secret) => crypto.createHmac('sha256', secret).update(s, 'utf8').digest('hex').toUpperCase();

// Two Tuya accounts: the default "ir" account (SmartLife, IR devices) and the
// "lock" account (Tuya app, Central Europe, door locks). Each has its own creds,
// host, and cached token.
const TUYA_ACCTS = {
  ir:   { id: () => process.env.TUYA_ACCESS_ID,      secret: () => process.env.TUYA_SECRET,      host: TUYA_HOSTS[process.env.TUYA_REGION || 'us'] || TUYA_HOSTS.us, tok: { token: null, exp: 0 } },
  lock: { id: () => process.env.TUYA_LOCK_ACCESS_ID, secret: () => process.env.TUYA_LOCK_SECRET, host: TUYA_HOSTS[process.env.TUYA_LOCK_REGION || 'eu'] || TUYA_HOSTS.eu, tok: { token: null, exp: 0 } },
};

async function tuyaRequest(method, path, body, acct = 'ir') {
  const A = TUYA_ACCTS[acct] || TUYA_ACCTS.ir;
  const id = A.id(), secret = A.secret();
  if (!id || !secret) throw new Error('Tuya not configured for account "' + acct + '"');
  const isToken = path.startsWith('/v1.0/token');
  const access = isToken ? '' : await tuyaToken(acct);
  const t = Date.now().toString();
  const bodyStr = body ? JSON.stringify(body) : '';
  const stringToSign = `${method}\n${_sha256(bodyStr)}\n\n${path}`;
  const sign = _hmac(id + access + t + stringToSign, secret);
  const headers = { client_id: id, sign, t, sign_method: 'HMAC-SHA256', 'Content-Type': 'application/json' };
  if (!isToken) headers.access_token = access;
  const r = await fetch(A.host + path, { method, headers, body: bodyStr || undefined });
  return r.json();
}

async function tuyaToken(acct = 'ir') {
  const A = TUYA_ACCTS[acct] || TUYA_ACCTS.ir;
  if (A.tok.token && Date.now() < A.tok.exp) return A.tok.token;
  const res = await tuyaRequest('GET', '/v1.0/token?grant_type=1', null, acct);
  if (res && res.success && res.result) {
    A.tok.token = res.result.access_token;
    A.tok.exp = Date.now() + (res.result.expire_time - 60) * 1000;
    return A.tok.token;
  }
  throw new Error('Tuya token failed (' + acct + '): ' + JSON.stringify(res));
}

// ===== TUYA DOOR LOCKS =====
// Lock devices per apartment (Tuya app account, Central Europe).
const LOCKS = {
  apt49: 'bf8cb61dc88a4826a4gxvu',
  apt50: 'bf63532bf824eb293657zh',
};

// Unlock a Tuya lock. These "WBRL" locks use the temporary-password/remote-unlock
// family of commands. The reliable path: request a remote-unlock "ticket", then
// send the open command with it. We try the simple switch first, then the ticket flow.
async function tuyaUnlock(deviceId) {
  // Ticket-based remote unlock (videolock / WBRL, supports remote_no_dp_key):
  // get a password-ticket, then open the door with that ticket. Confirmed working
  // via the v1.1 password-free open-door endpoint; others kept as fallbacks.
  const ticket = await tuyaRequest('POST', `/v1.0/devices/${deviceId}/door-lock/password-ticket`, {}, 'lock');
  const ticketId = ticket && ticket.result && ticket.result.ticket_id;
  if (!ticketId) return { ok: false, method: 'no-ticket', ticket };

  // 1) v1.1 password-free open-door (confirmed working on these locks)
  let open = await tuyaRequest('POST', `/v1.1/devices/${deviceId}/door-lock/password-free/open-door`,
    { ticket_id: ticketId }, 'lock');
  if (open && open.success) return { ok: true, method: 'v1.1-open-door', raw: open };

  // 2) v1.0 password-free open-door
  open = await tuyaRequest('POST', `/v1.0/devices/${deviceId}/door-lock/password-free/open-door`,
    { ticket_id: ticketId }, 'lock');
  if (open && open.success) return { ok: true, method: 'v1.0-open-door', raw: open };

  // 3) smart-lock door-operate (open:true) with its own ticket
  const t2 = await tuyaRequest('POST', `/v1.0/smart-lock/devices/${deviceId}/password-ticket`, {}, 'lock');
  const t2id = t2 && t2.result && t2.result.ticket_id;
  if (t2id) {
    open = await tuyaRequest('POST', `/v1.0/smart-lock/devices/${deviceId}/password-free/door-operate`,
      { ticket_id: t2id, open: true }, 'lock');
    if (open && open.success) return { ok: true, method: 'door-operate', raw: open };
  }
  return { ok: false, method: 'all-failed', raw: open, ticket };
}

// ===== TUYA TEMPORARY PASSWORD (chosen keypad PIN per reservation) =====
// Tuya makes you encrypt the PIN with a one-time key: get a password-ticket
// (ticket_id + encrypted ticket_key), decrypt the ticket_key with the account
// secret, then AES-ECB-encrypt the PIN with that real key. The exact key for the
// first decrypt is the fiddly bit — we try the account secret. The pin-test
// endpoint returns the raw Tuya response so we can confirm/iterate.
function aesEcbDecryptHex(keyStr, hexData) {
  const key = Buffer.from(keyStr, 'utf8');
  const algo = key.length === 32 ? 'aes-256-ecb' : 'aes-128-ecb';
  const d = crypto.createDecipheriv(algo, key, null);
  d.setAutoPadding(false);
  return Buffer.concat([d.update(Buffer.from(hexData, 'hex')), d.final()]);
}
function aesEcbEncryptToHex(keyBuf, plainStr) {
  const algo = keyBuf.length === 32 ? 'aes-256-ecb' : 'aes-128-ecb';
  const c = crypto.createCipheriv(algo, keyBuf, null); // PKCS7 padding on by default
  return Buffer.concat([c.update(Buffer.from(plainStr, 'utf8')), c.final()]).toString('hex');
}

// Create a temporary keypad password on the lock, valid effTs..invTs (unix seconds).
// Returns { ok, pwd_id, raw } so callers can store pwd_id for later deletion.
async function tuyaCreateTempPassword(deviceId, pin, effTs, invTs, name, opts = {}) {
  const secret = (TUYA_ACCTS.lock.secret && TUYA_ACCTS.lock.secret()) || '';
  const ticket = await tuyaRequest('POST', `/v1.0/devices/${deviceId}/door-lock/password-ticket`, {}, 'lock');
  const tr = ticket && ticket.result;
  if (!tr || !tr.ticket_id || !tr.ticket_key) return { ok: false, step: 'ticket', raw: ticket };
  let encPin, realKeyLen;
  try {
    const realKey = aesEcbDecryptHex(secret, tr.ticket_key);
    realKeyLen = realKey.length;
    // Tuya expects AES-128-ECB with the FIRST 16 bytes of the decrypted ticket key,
    // hex output (confirmed via /api/pin-diag2 — scheme tkHex·k16·hex).
    encPin = aesEcbEncryptToHex(realKey.slice(0, 16), String(pin));
  } catch (e) {
    return { ok: false, step: 'encrypt', error: String(e.message || e) };
  }
  const nowSec = Math.floor(Date.now() / 1000);
  const effSafe = (effTs && effTs > nowSec + 60) ? effTs : nowSec + 60;   // must be slightly in the future
  const body = {
    password: encPin,
    password_type: 'ticket',
    ticket_id: tr.ticket_id,
    effective_time: effSafe,
    invalid_time: invTs,
    name: name || 'guest',
  };
  // Do NOT send `type` — this lock returns 1109 when it's present (confirmed via diag2).
  if (opts.timeZone) body.time_zone = opts.timeZone;
  const res = await tuyaRequest('POST', `/v1.0/devices/${deviceId}/door-lock/temp-password`, body, 'lock');
  const pwd_id = res && res.result && (res.result.id || res.result.pwd_id);
  return { ok: !!(res && res.success && pwd_id), pwd_id, realKeyLen, raw: res };
}

// Delete a temp password by its id.
async function tuyaDeleteTempPassword(deviceId, pwdId) {
  const res = await tuyaRequest('DELETE', `/v1.0/devices/${deviceId}/door-lock/temp-passwords/${pwdId}`, {}, 'lock');
  return { ok: !!(res && res.success), raw: res };
}

// ===== AUTO-PIN per reservation =====
// Keypad code = apartment number (49/50) + last 6 digits of the guest's phone.
// Programmed into the lock for the stay window (reveal..unveal), revoked on cancel.
// SAFETY: actual lock programming only runs when AUTO_PIN=1 in Railway — so this
// can be deployed now and switched on once the pin-test confirms the encryption.
const AUTO_PIN = process.env.AUTO_PIN === '1';
function last6(phone) { return onlyDigits(phone).slice(-6); }
function aptNum(apt) { return apt === 'apt50' ? '50' : '49'; }
function autoCode(apt, phone) { const l6 = last6(phone); return l6 ? (aptNum(apt) + l6) : ''; }
function pinWindow(r) {
  const eff = r.reveal_at ? Math.floor(new Date(r.reveal_at).getTime() / 1000)
            : r.checkin   ? Math.floor(new Date(r.checkin).getTime() / 1000) : null;
  const inv = r.unveal_at ? Math.floor(new Date(r.unveal_at).getTime() / 1000)
            : r.checkout  ? Math.floor(new Date(r.checkout).getTime() / 1000) : null;
  return { eff, inv };
}
// (Re)program a reservation's keypad PIN. Deletes any previous one first, then
// stores the new pwd_id + door_code on the row. Best-effort: returns the result,
// never throws into the request.
async function programReservationPin(r) {
  try {
    const lockId = LOCKS[r.apt]; if (!lockId) return { ok: false, error: 'no lock for ' + r.apt };
    const code = (r.door_code || '').trim() || autoCode(r.apt, r.guest_phone);
    if (!code) return { ok: false, error: 'no door_code / phone to build a code' };
    const { eff, inv } = pinWindow(r);
    if (!eff || !inv) return { ok: false, error: 'no stay window (checkin/checkout)' };
    if (r.door_pwd_id) { try { await tuyaDeleteTempPassword(lockId, r.door_pwd_id); } catch (e) {} }
    const out = await tuyaCreateTempPassword(lockId, code, eff, inv, String(code));
    if (out.ok) {
      await pool.query('UPDATE guest_links SET door_pwd_id = $1, door_code = $2 WHERE id = $3', [String(out.pwd_id), code, r.id]);
    }
    return out;
  } catch (e) { return { ok: false, error: String(e.message || e) }; }
}
async function revokeReservationPin(r) {
  try {
    const lockId = LOCKS[r.apt];
    if (!lockId || !r.door_pwd_id) return { ok: true, skipped: true };
    const out = await tuyaDeleteTempPassword(lockId, r.door_pwd_id);
    await pool.query('UPDATE guest_links SET door_pwd_id = NULL WHERE id = $1', [r.id]);
    return out;
  } catch (e) { return { ok: false, error: String(e.message || e) }; }
}

// Read a lock's CURRENT public IP from Tuya (self-updating, so a dynamic ISP IP
// is always fresh). Tuya's device-detail returns an `ip` field = the device's
// public IP, which is the apartment's public IP. Cached ~2 min to avoid spamming.
const _lockIpCache = {}; // { deviceId: { ip, exp } }
async function lockPublicIp(deviceId, fresh = false) {
  const c = _lockIpCache[deviceId];
  if (!fresh && c && Date.now() < c.exp) return c.ip;   // fresh=true always re-reads
  const res = await tuyaRequest('GET', `/v1.0/devices/${deviceId}`, null, 'lock');
  const ip = res && res.result && res.result.ip ? String(res.result.ip).trim() : null;
  _lockIpCache[deviceId] = { ip, exp: Date.now() + 120000 };
  return ip;
}

// Get the caller's real public IP from the proxy headers (Railway sits behind a proxy).
function clientIp(req) {
  const xf = (req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return xf || req.socket.remoteAddress || '';
}

// Normalise an IP for comparison (strip IPv6 ::ffff: prefix, whitespace).
function normIp(ip) { return String(ip || '').replace(/^::ffff:/, '').trim(); }

// ===== PRESENCE CHECK (GPS location OR scanned QR) =====
// The door opens only if the guest proves they're at the apartment, by EITHER
// being within `radius` metres of it (phone GPS) OR scanning the QR code at the
// door. Both are verified server-side so the client can't fake them.
const APT_GEO = {
  // Both apartments are the same building (Bul. Ilinden 5, 12th floor).
  apt49: { lat: 41.999164, lng: 21.428068, radius: 150 },
  apt50: { lat: 41.999164, lng: 21.428068, radius: 150 },
};
// The secret each door's QR encodes. The QR at apt49's door shows QR_SECRETS.apt49, etc.
// Backed by the live guest link + stay dates, so this isn't a high-value secret.
const QR_SECRETS = {
  apt49: process.env.QR_SECRET_49 || 'PENTLUX-49-7Kq3mXe',
  apt50: process.env.QR_SECRET_50 || 'PENTLUX-50-9Vn2pLr',
};
// Distance between two lat/lng points in metres (haversine).
function distMeters(lat1, lng1, lat2, lng2) {
  const toRad = d => d * Math.PI / 180;
  const R = 6371000;
  const dLat = toRad(lat2 - lat1), dLng = toRad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}
// Returns { ok, method, detail } — true if GPS is within radius OR qr matches.
function checkPresence(apt, body) {
  const geo = APT_GEO[apt];
  // QR path
  if (body && body.qr != null) {
    const want = QR_SECRETS[apt];
    if (want && String(body.qr).trim() === want) return { ok: true, method: 'qr' };
    return { ok: false, method: 'qr', detail: 'qr-mismatch' };
  }
  // GPS path
  if (body && body.lat != null && body.lng != null && geo) {
    const d = distMeters(geo.lat, geo.lng, Number(body.lat), Number(body.lng));
    if (d <= geo.radius) return { ok: true, method: 'gps', detail: { meters: Math.round(d) } };
    return { ok: false, method: 'gps', detail: { meters: Math.round(d), radius: geo.radius } };
  }
  return { ok: false, method: 'none', detail: 'no-proof' };
}

// Is the guest on the apartment's internet? Their ISP uses CGNAT, so a guest on the
// apartment WiFi and the lock can show DIFFERENT public IPs that still sit in the same
// ISP block (seen: 77.28.x and 77.29.x on WiFi; 46.x on mobile). So we match a /15
// around the lock's current IP (same 1st octet, 2nd octet paired as 28/29, 30/31, …):
// this groups 77.28+77.29 (every IP we've actually observed), excludes mobile (46.x)
// and any other ISP, and needs no hardcoded IP — it adapts to the lock's current block.
// NOTE: matching the first TWO octets exactly (/16) does NOT work here — the ISP moves
// between 77.28 and 77.29, so the guest and lock often differ in the 2nd octet while
// both on the apartment WiFi; that's the failure this pairing fixes.
function sameIspBlock(a, b) {
  if (!a || !b) return false;
  const pa = a.split('.').map(Number), pb = b.split('.').map(Number);
  if (pa.length < 2 || pb.length < 2) return false;
  return pa[0] === pb[0] && (pa[1] & 0xFE) === (pb[1] & 0xFE);
}
function onApartmentNet(guestIp, aptIp) {
  return !!guestIp && !!aptIp && (guestIp === aptIp || sameIspBlock(guestIp, aptIp));
}

// DIAGNOSTIC (open in a browser): list the remotes under an IR blaster
app.get('/api/tuya/remotes/:blaster', async (req, res) => {
  try { res.json(await tuyaRequest('GET', `/v2.0/infrareds/${req.params.blaster}/remotes`, null)); }
  catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});

// DIAGNOSTIC: list the keys (buttons) of one remote
app.get('/api/tuya/keys/:blaster/:remote', async (req, res) => {
  try { res.json(await tuyaRequest('GET', `/v2.0/infrareds/${req.params.blaster}/remotes/${req.params.remote}/keys`, null)); }
  catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});

// SEND an IR key (gated by CONTROL_TOKEN). times=2 sends it twice (projector off).
app.post('/api/tuya/send', async (req, res) => {
  const { blaster, remote, key, category_id, remote_index, times, token } = req.body || {};
  const need = process.env.CONTROL_TOKEN || '';
  if (need && token !== need) return res.status(401).json({ error: 'unauthorized' });
  if (!blaster || !remote || !key) return res.status(400).json({ error: 'need blaster, remote, key' });
  const path = `/v2.0/infrareds/${blaster}/remotes/${remote}/command`;
  const payload = { key };
  if (category_id != null) payload.categoryId = category_id;
  if (remote_index != null) payload.remoteIndex = remote_index;
  try {
    const n = Math.max(1, Math.min(3, times || 1));
    let out;
    for (let i = 0; i < n; i++) {
      out = await tuyaRequest('POST', path, payload);
      if (i < n - 1) await new Promise(r => setTimeout(r, 500));
    }
    if (out && out.success === false) return res.status(502).json({ error: 'Tuya refused: ' + JSON.stringify(out) });
    res.json({ ok: true, tuya: out });
  } catch (e) {
    res.status(500).json({ error: String(e.message || e) });
  }
});

// DIAGNOSTIC: list learned codes for a DIY remote (category 999)
app.get('/api/tuya/learn/:blaster/:remote', async (req, res) => {
  try { res.json(await tuyaRequest('GET', `/v2.0/infrareds/${req.params.blaster}/remotes/${req.params.remote}/learning-codes`, null)); }
  catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});

// DIAGNOSTIC (open in a browser): fire one key, see if the device reacts
// optional query: ?cat=6&idx=12270  (categoryId and remoteIndex)
// optional query: ?raw=1  -> use the raw/command endpoint (for non-standard keys like some power toggles)
app.get('/api/tuya/fire/:blaster/:remote/:key', async (req, res) => {
  const { blaster, remote, key } = req.params;
  const body = { key };
  if (req.query.cat != null) body.categoryId = Number(req.query.cat);
  if (req.query.idx != null) body.remoteIndex = Number(req.query.idx);
  const endpoint = req.query.raw ? 'raw/command' : 'command';
  try {
    const out = await tuyaRequest('POST', `/v2.0/infrareds/${blaster}/remotes/${remote}/${endpoint}`, body);
    res.json(out);
  } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});

// BROWSER TEST: fire an IR device through the full logic (DIY/projector/surround handled).
// e.g. /api/irtest/apt49/fireplace/on  ·  /api/irtest/apt50/projector/off
app.get('/api/irtest/:apt/:key/:action', async (req, res) => {
  const grp = IR[req.params.apt];
  if (!grp) return res.status(404).json({ error: 'unknown apartment' });
  const dev = grp.devices.find(d => d.key === req.params.key);
  if (!dev) return res.status(404).json({ error: 'unknown device', available: grp.devices.map(d => d.key) });
  try {
    const out = await irSend(grp.blaster, dev, req.params.action);
    res.json({ ok: !(out && out.success === false), tuya: out });
  } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});

// LIST the IR devices for an apartment (for the panel)
app.get('/api/ir/:apt', (req, res) => {
  const grp = IR[req.params.apt];
  if (!grp) return res.json([]);
  res.json(grp.devices.map(d => ({ key: d.key, name: d.name, kind: d.kind })));
});

// CONTROL an IR device (gated by CONTROL_TOKEN). action: 'on' | 'off' | 'toggle'
app.post('/api/ir', async (req, res) => {
  const { apt, key, action, token } = req.body || {};
  const need = process.env.CONTROL_TOKEN || '';
  if (need && token !== need) return res.status(401).json({ error: 'unauthorized' });
  const grp = IR[apt];
  if (!grp) return res.status(404).json({ error: 'unknown apartment' });
  const dev = grp.devices.find(d => d.key === key);
  if (!dev) return res.status(404).json({ error: 'unknown device' });
  try {
    const out = await irSend(grp.blaster, dev, action);
    if (out && out.success === false) return res.status(502).json({ error: 'Tuya refused: ' + JSON.stringify(out) });
    res.json({ ok: true, tuya: out });
  } catch (e) {
    res.status(500).json({ error: String(e.message || e) });
  }
});

// ===== GUEST CONTROL (authorized by reservation token, time-gated) =====
// A guest's link token becomes their control key — but only while the stay is live.
async function liveReservation(token) {
  if (!token) return null;
  const { rows } = await pool.query('SELECT * FROM guest_links WHERE token = $1', [token]);
  const r = rows[0];
  if (!r || r.status === 'cancelled') return null;
  const now = Date.now();
  const reveal = r.reveal_at ? new Date(r.reveal_at).getTime() : null;
  const unveal = r.unveal_at ? new Date(r.unveal_at).getTime() : null;
  if (reveal && now < reveal) return null;          // before reveal
  if (unveal && now > unveal) return null;          // after unveal
  return r;                                          // live → controllable
}

// which devices count as colour LEDs (rgb), and movie-night picks per apt
const isLed = l => l.type === 'rgb' || l.type === 'rgbw' || /led$/i.test(l.key);
const MOVIE_LEDS = { apt49: ['logoled', 'mainled', 'stairsled'], apt50: ['fireplaceled', 'livingled', 'mirrorled'] };
const TURQUOISE = { r: 64, g: 224, b: 208 };

// run a scene for an apartment. Shelly's 1 req/sec limit means this takes a little while.
async function runScene(apt, scene, opts = {}) {
  const lights = (LIGHTS[apt] || []).filter(l => l.key !== 'entrance' && l.type !== 'cover');
  const leds = lights.filter(isLed);
  const whites = lights.filter(l => !isLed(l));
  const gap = () => new Promise(r => setTimeout(r, 1100)); // respect rate limit
  const src = opts._source || ('scene:' + scene);
  const setDev = async (l, body) => { try { await controlDevice(apt, Object.assign({ id: l.deviceId, channel: l.channel, source: src }, body)); } catch (e) { /* keep going */ } await gap(); };
  const irFire = async (key, action) => {
    const grp = IR[apt]; if (!grp) return;
    const dev = grp.devices.find(d => d.key === key); if (!dev) return;
    try { await irSend(grp.blaster, dev, action); } catch (e) { /* keep going */ }
    await gap();
  };

  if (scene === 'all_off' || scene === 'all_on') {
    const on = scene === 'all_on';
    for (const l of lights) await setDev(l, { kind: isLed(l) ? 'rgb' : (l.type === 'light' ? 'light' : 'switch'), on });
  } else if (scene === 'leds_off' || scene === 'leds_on') {
    const on = scene === 'leds_on';
    for (const l of leds) await setDev(l, { kind: 'rgb', on });
  } else if (scene === 'leds_set') {
    const color = { r: opts.r, g: opts.g, b: opts.b, gain: opts.gain != null ? opts.gain : 100 };
    for (const l of leds) await setDev(l, { kind: 'rgb', on: true, color });
  } else if (scene === 'movie') {
    const picks = (MOVIE_LEDS[apt] || []);
    const movieLeds = leds.filter(l => picks.includes(l.key));
    // 1) all whites + non-movie LEDs off
    for (const l of whites) await setDev(l, { kind: l.type === 'light' ? 'light' : 'switch', on: false });
    for (const l of leds.filter(l => !picks.includes(l.key))) await setDev(l, { kind: 'rgb', on: false });
    // 2) movie LEDs → turquoise @ 50%
    for (const l of movieLeds) await setDev(l, { kind: 'rgb', on: true, color: { r: TURQUOISE.r, g: TURQUOISE.g, b: TURQUOISE.b, gain: 50 } });
    // 3) projector on, surround on
    await irFire('projector', 'on');
    await irFire('surround', 'toggle');
    // 4) projector screen down to favourite position
    const screen = (LIGHTS[apt] || []).find(l => l.type === 'cover');
    if (screen) { try { await controlDevice(apt, { id: screen.deviceId, kind: 'cover', cover: screen.favPos != null ? screen.favPos : 50, source: src }); } catch (e) {} }
  } else if (scene === 'welcome') {
    // Arrival state: all white lights OFF, all LEDs ON at 100% in the welcome colour.
    // Gives a known starting colour (default turquoise, or the reservation's chosen colour).
    const col = { r: opts.r != null ? opts.r : TURQUOISE.r, g: opts.g != null ? opts.g : TURQUOISE.g, b: opts.b != null ? opts.b : TURQUOISE.b, gain: 100 };
    for (const l of whites) await setDev(l, { kind: l.type === 'light' ? 'light' : 'switch', on: false });
    for (const l of leds) await setDev(l, { kind: 'rgb', on: true, color: col });
  } else {
    const e = new Error('unknown scene'); e.status = 400; throw e;
  }
  return { ok: true };
}

// GUEST: control one device (token = reservation token)
app.post('/api/guest/control', async (req, res) => {
  try {
    const r = await liveReservation((req.body || {}).token);
    if (!r) return res.status(403).json({ error: 'reservation not active' });
    audit(req, 'guest-control', { apt: r.apt, guest: r.guest_name, token: r.token, dev: (req.body||{}).id, kind: (req.body||{}).kind, on: (req.body||{}).on });
    const out = await controlDevice(r.apt, Object.assign({}, req.body, { source: 'guest' }));
    res.json(out);
  } catch (e) {
    console.error('[guest-control error]', JSON.stringify({ id: (req.body||{}).id, kind: (req.body||{}).kind, error: String(e.message || e) }));
    res.status(e.status || 500).json({ error: String(e.message || e) });
  }
});

// GUEST: fire an IR device
app.post('/api/guest/ir', async (req, res) => {
  try {
    const r = await liveReservation((req.body || {}).token);
    if (!r) return res.status(403).json({ error: 'reservation not active' });
    const grp = IR[r.apt]; if (!grp) return res.status(404).json({ error: 'no IR' });
    const dev = grp.devices.find(d => d.key === (req.body || {}).key);
    if (!dev) return res.status(404).json({ error: 'unknown device' });
    audit(req, 'guest-ir', { apt: r.apt, guest: r.guest_name, token: r.token, key: dev.key, action: (req.body||{}).action });
    const out = await irSend(grp.blaster, dev, (req.body || {}).action);
    if (out && out.success === false) return res.status(502).json({ error: 'Tuya refused' });
    res.json({ ok: true });
  } catch (e) { res.status(e.status || 500).json({ error: String(e.message || e) }); }
});

// GUEST: run a scene
app.post('/api/guest/scene', async (req, res) => {
  try {
    const r = await liveReservation((req.body || {}).token);
    if (!r) return res.status(403).json({ error: 'reservation not active' });
    audit(req, 'guest-scene', { apt: r.apt, guest: r.guest_name, token: r.token, scene: (req.body||{}).scene });
    const out = await runScene(r.apt, (req.body || {}).scene, req.body || {});
    res.json(out);
  } catch (e) { res.status(e.status || 500).json({ error: String(e.message || e) }); }
});

// MASTER: run a scene from the admin panel (CONTROL_TOKEN)
app.post('/api/scene', async (req, res) => {
  const need = process.env.CONTROL_TOKEN || '';
  if (need && (req.body || {}).token !== need) return res.status(401).json({ error: 'unauthorized' });
  audit(req, 'admin-scene', { apt: (req.body||{}).apt, scene: (req.body||{}).scene });
  try {
    const out = await runScene((req.body || {}).apt, (req.body || {}).scene, req.body || {});
    res.json(out);
  } catch (e) { res.status(e.status || 500).json({ error: String(e.message || e) }); }
});

// VIEW the recent action audit (who fired what, from which IP). Admin-gated.
//   /api/audit?token=ADMIN_TOKEN            -> last 100, newest first
//   /api/audit?token=...&apt=apt49&n=200    -> filter by apartment
app.get('/api/audit', (req, res) => {
  const tok = req.query.token || '';
  if (ADMIN_TOKEN && tok !== ADMIN_TOKEN && tok !== (process.env.CONTROL_TOKEN || '')) return res.status(401).json({ error: 'unauthorized' });
  let rows = AUDIT.slice();
  if (req.query.apt) rows = rows.filter(r => r.apt === req.query.apt);
  const n = Math.min(Number(req.query.n) || 100, 500);
  res.json({ count: Math.min(rows.length, n), rows: rows.slice(-n).reverse() });
});

// ── TRANSLATION (free Google endpoint, in-memory cached) ──────────────
// The hub sends an array of English strings + a target language; we translate
// and cache so only the first guest per language waits. No API key needed.
const _trCache = {}; // { lang: { sourceText: translated } }

async function gTranslate(text, to) {
  // Google's free web endpoint — no key. Returns translated text for one string.
  const url = 'https://translate.googleapis.com/translate_a/single?client=gtx&sl=en&tl=' +
    encodeURIComponent(to) + '&dt=t&q=' + encodeURIComponent(text);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);   // never hang on one string
  try {
    const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: ctrl.signal });
    if (!r.ok) throw new Error('translate http ' + r.status);
    const data = await r.json();
    // data[0] is an array of [translatedChunk, originalChunk, ...]; join the chunks.
    return (data[0] || []).map(seg => seg[0]).join('');
  } finally { clearTimeout(timer); }
}

app.post('/api/translate', async (req, res) => {
  try {
    const { lang, texts } = req.body || {};
    if (!lang || !Array.isArray(texts)) return res.status(400).json({ error: 'lang and texts[] required' });
    // remember the latest full English string set, so /api/i18n-prewarm can do every language
    try { await pool.query('INSERT INTO i18n_manifest(id,texts) VALUES (1,$1) ON CONFLICT (id) DO UPDATE SET texts=EXCLUDED.texts', [JSON.stringify(texts)]); } catch (e) {}
    if (lang === 'en') return res.json({ lang, translations: texts }); // no-op
    _trCache[lang] = _trCache[lang] || {};
    const cache = _trCache[lang];
    const out = new Array(texts.length);
    const todo = [];
    texts.forEach((t, idx) => {
      const key = (t || '').trim();
      if (!key) { out[idx] = t; }
      else if (cache[key] != null) { out[idx] = cache[key]; }
      else { todo.push({ idx, key }); }
    });
    // Translate uncached strings in parallel, in small batches, each isolated so
    // one slow/failed phrase can't block the rest (it just stays English).
    const CONC = 6;
    for (let i = 0; i < todo.length; i += CONC) {
      const slice = todo.slice(i, i + CONC);
      await Promise.all(slice.map(async item => {
        try {
          const tr = await gTranslate(item.key, lang);
          cache[item.key] = tr; out[item.idx] = tr;
          // persist immediately so this phrase is never translated again
          try { await pool.query('INSERT INTO i18n_cache(lang,src,tr) VALUES ($1,$2,$3) ON CONFLICT (lang,src) DO UPDATE SET tr=EXCLUDED.tr', [lang, item.key, tr]); } catch (e) {}
        } catch (e) { out[item.idx] = texts[item.idx]; } // fall back to English
      }));
    }
    res.json({ lang, translations: out });
  } catch (e) {
    console.error('[translate]', e.message);
    res.status(500).json({ error: 'translate error' });
  }
});

// PRE-WARM: translate the whole hub into every language once and store it, so
// guests always load instantly from the database. Open the hub in ANY non-English
// language once first (so the server learns the text), then visit:
//   /api/i18n-prewarm?token=ADMIN_TOKEN          (all languages)
//   /api/i18n-prewarm?token=...&langs=el,de,fr   (only these)
app.get('/api/i18n-prewarm', async (req, res) => {
  const tok = req.query.token || '';
  if (ADMIN_TOKEN && tok !== ADMIN_TOKEN && tok !== (process.env.CONTROL_TOKEN || '')) return res.status(401).json({ error: 'unauthorized' });
  const ALL = ['mk','sq','tr','de','sr','it','es','ro','nl','fr','bg','el','ru','pl','pt','hr','sl','hu','cs','uk','no','sv','ar','zh-CN','ja','ko'];
  const langs = req.query.langs ? req.query.langs.split(',').map(s => s.trim()).filter(Boolean) : ALL;
  let manifest = [];
  try { const { rows } = await pool.query('SELECT texts FROM i18n_manifest WHERE id=1'); manifest = rows[0] ? rows[0].texts : []; } catch (e) {}
  if (!manifest || !manifest.length) return res.json({ error: 'No text learned yet — open the guest hub once in any non-English language, then retry this link.' });
  const summary = [];
  for (const lang of langs) {
    _trCache[lang] = _trCache[lang] || {};
    const cache = _trCache[lang];
    const todo = manifest.map(t => (t || '').trim()).filter(k => k && cache[k] == null);
    let done = 0;
    const CONC = 6;
    for (let i = 0; i < todo.length; i += CONC) {
      const slice = todo.slice(i, i + CONC);
      await Promise.all(slice.map(async key => {
        try {
          const tr = await gTranslate(key, lang); cache[key] = tr; done++;
          await pool.query('INSERT INTO i18n_cache(lang,src,tr) VALUES ($1,$2,$3) ON CONFLICT (lang,src) DO UPDATE SET tr=EXCLUDED.tr', [lang, key, tr]);
        } catch (e) {}
      }));
    }
    summary.push({ lang, newly: done, total: Object.keys(cache).length });
  }
  res.json({ ok: true, phrases: manifest.length, prewarmed: summary });
});

// DEBUG: fire the entrance relay directly and return the raw Shelly response,
// so we can see exactly what the door controller says. Visit in a browser:
//   /api/entrance-test/apt50
app.get('/api/entrance-test/:apt', async (req, res) => {
  try {
    const apt = req.params.apt;
    const dev = (LIGHTS[apt] || []).find(d => d.key === 'entrance');
    if (!dev) return res.json({ error: 'no entrance device configured for ' + apt });
    const { server, key } = shellyCreds(dev.acct || apt);
    if (!server || !key) return res.json({ error: 'entrance Shelly not configured (missing SHELLY_SERVER_ENTRANCE / SHELLY_AUTH_KEY_ENTRANCE?)', haveServer: !!server, haveKey: !!key });
    const base = server.startsWith('http') ? server : 'https://' + server;
    const params = new URLSearchParams({ id: dev.deviceId, channel: String(dev.channel ?? 0), turn: 'on', auth_key: key });
    const rr = await fetch(base.replace(/\/+$/, '') + '/device/relay/control', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: params,
    });
    const txt = await rr.text();
    let parsed; try { parsed = JSON.parse(txt); } catch { parsed = txt.slice(0, 500); }
    res.json({ sent: { deviceId: dev.deviceId, channel: dev.channel, turn: 'on' }, httpStatus: rr.status, shellyResponse: parsed });
  } catch (e) {
    res.status(500).json({ error: String(e.message || e) });
  }
});

// GUEST: unlock the apartment door. Gated to an active reservation (within stay dates).
// The hub also checks the guest is on the apartment WiFi before calling this.
app.post('/api/guest/unlock', async (req, res) => {
  try {
    const { token } = req.body || {};
    if (!token) return res.status(400).json({ error: 'token required' });
    const { rows } = await pool.query('SELECT * FROM guest_links WHERE token = $1', [token]);
    const r = rows[0];
    if (!r) return res.status(404).json({ error: 'reservation not found' });
    if (r.status === 'cancelled') return res.status(403).json({ error: 'reservation cancelled' });
    // must be within the stay window (same gate as the door code reveal)
    const now = Date.now();
    const reveal = r.reveal_at ? new Date(r.reveal_at).getTime() : null;
    const unveal = r.unveal_at ? new Date(r.unveal_at).getTime() : null;
    if (reveal && now < reveal) return res.status(403).json({ error: 'stay not started yet' });
    if (unveal && now > unveal) return res.status(403).json({ error: 'stay has ended' });
    const lockId = LOCKS[r.apt];
    if (!lockId) return res.status(404).json({ error: 'no lock for this apartment' });

    // PRESENCE GATE: guest must prove they're at the apartment — GPS within range
    // OR a matching QR scan. (Replaces the old IP check, which this building's
    // network — CGNAT + separate ISP lines for lock vs guest WiFi — made unusable.)
    const pres = checkPresence(r.apt, req.body || {});
    audit(req, 'guest-unlock', { apt: r.apt, guest: r.guest_name, token: r.token, method: pres.method, allowed: pres.ok });
    if (!pres.ok) {
      return res.status(403).json({ error: 'presence-required', presence: pres });
    }

    const out = await tuyaUnlock(lockId);
    if (out.ok) return res.json({ ok: true });
    return res.status(502).json({ error: 'lock did not open', detail: out });
  } catch (e) {
    console.error('[unlock]', e.message);
    res.status(500).json({ error: String(e.message || e) });
  }
});

// DEBUG: unlock a door directly and show the raw Tuya response. Visit in a browser:
//   /api/lock-test/apt50
app.get('/api/lock-test/:apt', async (req, res) => {
  try {
    const lockId = LOCKS[req.params.apt];
    if (!lockId) return res.json({ error: 'no lock for ' + req.params.apt });
    // also fetch the lock's spec so we can see what commands it actually supports
    const spec = await tuyaRequest('GET', `/v1.0/devices/${lockId}/functions`, null, 'lock');
    const out = await tuyaUnlock(lockId);
    res.json({ lockId, unlockResult: out, supportedFunctions: spec });
  } catch (e) {
    res.status(500).json({ error: String(e.message || e) });
  }
});

// DEBUG: test the GPS distance from a point. Open on your phone with your coords:
//   /api/geo-check/apt50?lat=41.999&lng=21.428
app.get('/api/geo-check/:apt', (req, res) => {
  const geo = APT_GEO[req.params.apt];
  if (!geo) return res.json({ error: 'no geo for ' + req.params.apt });
  const lat = Number(req.query.lat), lng = Number(req.query.lng);
  if (!isFinite(lat) || !isFinite(lng)) return res.json({ error: 'pass ?lat=..&lng=..', apartment: geo });
  const meters = Math.round(distMeters(geo.lat, geo.lng, lat, lng));
  res.json({ meters, radius: geo.radius, wouldUnlock: meters <= geo.radius, apartment: geo });
});

// INFO: the QR secret each door should encode (so you can print the QR). Admin-gated.
//   /api/qr-secret/apt50  (needs Authorization: Bearer ADMIN_TOKEN, or ?token=ADMIN_TOKEN)
app.get('/api/qr-secret/:apt', (req, res) => {
  const tok = (req.headers.authorization === 'Bearer ' + ADMIN_TOKEN) || (req.query.token === ADMIN_TOKEN);
  if (!ADMIN_TOKEN || !tok) return res.status(401).json({ error: 'unauthorized' });
  res.json({ apt: req.params.apt, qr_secret: QR_SECRETS[req.params.apt] || null });
});

// DEBUG: full lock status — online state, battery, link_mode, all settings.
// Answers "is the lock online / napping at night?" and shows battery. e.g. /api/lock-info/apt50
app.get('/api/lock-info/:apt', async (req, res) => {
  try {
    const lockId = LOCKS[req.params.apt];
    if (!lockId) return res.json({ error: 'no lock for ' + req.params.apt });
    const detail = await tuyaRequest('GET', `/v1.0/devices/${lockId}`, null, 'lock');       // online, ip, etc.
    const status = await tuyaRequest('GET', `/v1.0/devices/${lockId}/status`, null, 'lock'); // DPs: battery, link_mode…
    res.json({
      online: detail && detail.result ? detail.result.online : null,
      ip: detail && detail.result ? detail.result.ip : null,
      detail: detail && detail.result ? detail.result : detail,
      status: status && status.result ? status.result : status,
    });
  } catch (e) {
    res.status(500).json({ error: String(e.message || e) });
  }
});

// DEBUG: program a test keypad PIN valid for the next hour, return the raw Tuya
// response so we can confirm the encryption works. e.g. /api/pin-test/apt50/50773676
app.get('/api/pin-test/:apt/:code', async (req, res) => {
  try {
    const lockId = LOCKS[req.params.apt];
    if (!lockId) return res.json({ error: 'no lock for ' + req.params.apt });
    const now = Math.floor(Date.now() / 1000);
    const out = await tuyaCreateTempPassword(lockId, req.params.code, now, now + 3600, req.params.code);
    res.json({ apt: req.params.apt, code: req.params.code, result: out });
  } catch (e) {
    res.status(500).json({ error: String(e.message || e) });
  }
});

// DIAGNOSTIC: try several temp-password variants to find what this lock accepts.
// One call tests code length (8/7/6/4), future effective_time, type field, timezone.
// e.g. /api/pin-diag/apt50   (optional ?code=50999999)
app.get('/api/pin-diag/:apt', async (req, res) => {
  const lockId = LOCKS[req.params.apt];
  if (!lockId) return res.json({ error: 'no lock for ' + req.params.apt });
  const base = (req.query.code || '50999999').replace(/\D/g, '');
  const now = Math.floor(Date.now() / 1000);
  const variants = [
    { label: '8-digit · eff now · type0',        pin: base,            eff: now,       inv: now + 3600,  opts: {} },
    { label: '8-digit · eff +120 · noType',      pin: base,            eff: now + 120, inv: now + 86400, opts: { noType: true } },
    { label: '8-digit · eff +120 · tz+02 noType',pin: base,            eff: now + 120, inv: now + 86400, opts: { noType: true, timeZone: '+02:00' } },
    { label: '7-digit · eff +120 · noType',      pin: base.slice(-7),  eff: now + 120, inv: now + 86400, opts: { noType: true } },
    { label: '6-digit · eff +120 · noType',      pin: base.slice(-6),  eff: now + 120, inv: now + 86400, opts: { noType: true } },
    { label: '4-digit · eff +120 · noType',      pin: base.slice(-4),  eff: now + 120, inv: now + 86400, opts: { noType: true } },
  ];
  const out = [];
  for (const v of variants) {
    try {
      const r = await tuyaCreateTempPassword(lockId, v.pin, v.eff, v.inv, 'diag', v.opts);
      out.push({ variant: v.label, pin: v.pin, ok: r.ok, code: r.raw && r.raw.code, msg: r.raw && r.raw.msg, pwd_id: r.pwd_id });
    } catch (e) {
      out.push({ variant: v.label, pin: v.pin, error: String(e.message || e) });
    }
    await new Promise(r => setTimeout(r, 1300)); // Tuya rate limit
  }
  res.json({ apt: req.params.apt, tried: out });
});

// DIAGNOSTIC 2: the 1109 is almost certainly the password encryption. Try every
// combination of {ticket_key encoding} x {AES-128 vs AES-256} x {hex vs base64 out}.
// Also dumps the raw ticket so we can see the key format. e.g. /api/pin-diag2/apt50
async function tempPwdAttempt(deviceId, pin, eff, inv, sc) {
  const secret = (TUYA_ACCTS.lock.secret && TUYA_ACCTS.lock.secret()) || '';
  const ticket = await tuyaRequest('POST', `/v1.0/devices/${deviceId}/door-lock/password-ticket`, {}, 'lock');
  const tr = ticket && ticket.result;
  if (!tr || !tr.ticket_id || !tr.ticket_key) return { scheme: sc.label, step: 'ticket', raw: ticket };
  let realKey, encPin;
  try {
    const tkBuf = Buffer.from(tr.ticket_key, sc.tkEnc);
    const d = crypto.createDecipheriv(secret.length === 32 ? 'aes-256-ecb' : 'aes-128-ecb', Buffer.from(secret, 'utf8'), null);
    d.setAutoPadding(false);
    realKey = Buffer.concat([d.update(tkBuf), d.final()]);
  } catch (e) { return { scheme: sc.label, step: 'decrypt', error: String(e.message || e) }; }
  try {
    const keyBuf = sc.keyLen === 16 ? realKey.slice(0, 16) : realKey;
    const c = crypto.createCipheriv(keyBuf.length === 32 ? 'aes-256-ecb' : 'aes-128-ecb', keyBuf, null);
    encPin = Buffer.concat([c.update(Buffer.from(String(pin), 'utf8')), c.final()]).toString(sc.outEnc);
  } catch (e) { return { scheme: sc.label, step: 'encrypt', error: String(e.message || e), realKeyLen: realKey.length }; }
  const body = { name: 'diag', password: encPin, password_type: 'ticket', ticket_id: tr.ticket_id, effective_time: eff, invalid_time: inv };
  const res = await tuyaRequest('POST', `/v1.0/devices/${deviceId}/door-lock/temp-password`, body, 'lock');
  return { scheme: sc.label, tkLen: tr.ticket_key.length, realKeyLen: realKey.length, encLen: encPin.length, ok: !!(res && res.success), code: res && res.code, msg: res && res.msg };
}
app.get('/api/pin-diag2/:apt', async (req, res) => {
  const lockId = LOCKS[req.params.apt];
  if (!lockId) return res.json({ error: 'no lock for ' + req.params.apt });
  const pin = (req.query.code || '123456').replace(/\D/g, '');
  const now = Math.floor(Date.now() / 1000), eff = now + 120, inv = now + 86400;
  // raw ticket dump for inspection
  let rawTicket = null;
  try { const t = await tuyaRequest('POST', `/v1.0/devices/${lockId}/door-lock/password-ticket`, {}, 'lock'); rawTicket = t && t.result; } catch (e) {}
  await new Promise(r => setTimeout(r, 1300));
  const schemes = [
    { label: 'tkHex·k32·hex',  tkEnc: 'hex',    keyLen: 32, outEnc: 'hex' },
    { label: 'tkHex·k16·hex',  tkEnc: 'hex',    keyLen: 16, outEnc: 'hex' },
    { label: 'tkHex·k32·b64',  tkEnc: 'hex',    keyLen: 32, outEnc: 'base64' },
    { label: 'tkHex·k16·b64',  tkEnc: 'hex',    keyLen: 16, outEnc: 'base64' },
    { label: 'tkB64·k32·hex',  tkEnc: 'base64', keyLen: 32, outEnc: 'hex' },
    { label: 'tkB64·k16·hex',  tkEnc: 'base64', keyLen: 16, outEnc: 'hex' },
    { label: 'tkB64·k16·b64',  tkEnc: 'base64', keyLen: 16, outEnc: 'base64' },
  ];
  const tried = [];
  for (const sc of schemes) {
    try { tried.push(await tempPwdAttempt(lockId, pin, eff, inv, sc)); }
    catch (e) { tried.push({ scheme: sc.label, error: String(e.message || e) }); }
    await new Promise(r => setTimeout(r, 1300));
  }
  res.json({ apt: req.params.apt, pin, ticketKeyLen: rawTicket && rawTicket.ticket_key ? rawTicket.ticket_key.length : null, ticketKeySample: rawTicket && rawTicket.ticket_key ? String(rawTicket.ticket_key).slice(0, 24) : null, secretLen: ((TUYA_ACCTS.lock.secret && TUYA_ACCTS.lock.secret()) || '').length, tried });
});

app.get('/', (_req, res) => res.send('PentLux content API is running.'));

const port = process.env.PORT || 3000;
// Ensure newer columns exist (safe to run every boot — only adds if missing).
(async () => {
  try {
    await pool.query('ALTER TABLE guest_links ADD COLUMN IF NOT EXISTS welcome_color TEXT');
    await pool.query('ALTER TABLE guest_links ADD COLUMN IF NOT EXISTS welcome_done BOOLEAN DEFAULT false');
    await pool.query('ALTER TABLE guest_links ADD COLUMN IF NOT EXISTS door_pwd_id TEXT');
    await pool.query('ALTER TABLE guest_links ADD COLUMN IF NOT EXISTS lang TEXT');
    // translation cache (translate each language once, keep it forever)
    await pool.query('CREATE TABLE IF NOT EXISTS i18n_cache (lang TEXT, src TEXT, tr TEXT, PRIMARY KEY (lang, src))');
    await pool.query(`CREATE TABLE IF NOT EXISTS hub_events (id BIGSERIAL PRIMARY KEY, t TIMESTAMPTZ DEFAULT now(), apt TEXT, device_id TEXT,
      channel INT, name TEXT, event TEXT, source TEXT, action TEXT, ok BOOLEAN, detail TEXT, rssi INT)`);
    await pool.query('CREATE INDEX IF NOT EXISTS hub_events_t ON hub_events (t)');
    await pool.query('CREATE TABLE IF NOT EXISTS hub_signal (t TIMESTAMPTZ DEFAULT now(), apt TEXT, device_id TEXT, rssi INT)');
    await pool.query('CREATE INDEX IF NOT EXISTS hub_signal_t ON hub_signal (t)');
    await pool.query('CREATE TABLE IF NOT EXISTS i18n_manifest (id INT PRIMARY KEY, texts JSONB)');
    const { rows: crows } = await pool.query('SELECT lang, src, tr FROM i18n_cache');
    for (const r of crows) { _trCache[r.lang] = _trCache[r.lang] || {}; _trCache[r.lang][r.src] = r.tr; }
    console.log('[i18n] loaded ' + crows.length + ' cached translations');
  } catch (e) { console.error('[schema]', e.message); }
})();
// ===== AUTO WELCOME (Dec 22) =====
// One hour before check-in (when the guest link opens), turn all white lights off and all
// LEDs on in the welcome colour, without waiting for the guest to open the hub.
// Runs once per reservation (welcome_done). Checks every 5 minutes.
// The reservation's welcome colour (set when the booking is made; default turquoise).
// Accepts '#40e0d0', '40e0d0', '64,224,208' or '{"r":64,"g":224,"b":208}'.
function hexToRgb(h) {
  const t = String(h || '').trim();
  let m = /^#?([0-9a-f]{6})$/i.exec(t);
  if (m) { const n = parseInt(m[1], 16); return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 }; }
  m = /^(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})$/.exec(t);
  if (m) return { r: +m[1], g: +m[2], b: +m[3] };
  try { const o = JSON.parse(t); if (o && o.r != null) return { r: o.r, g: o.g, b: o.b }; } catch (_) {}
  return {}; // empty -> runScene uses turquoise
}
let autoWelcomeBusy = false;
async function autoWelcomeTick() {
  if (autoWelcomeBusy) return;
  autoWelcomeBusy = true;
  try {
    const { rows } = await pool.query(
      `SELECT token, apt, guest_name, welcome_color FROM guest_links
        WHERE COALESCE(welcome_done, false) = false
          AND COALESCE(status, '') <> 'cancelled'
          AND checkin IS NOT NULL
          AND COALESCE(reveal_at, checkin - interval '1 hour') <= now()
          AND checkin > now() - interval '2 hours'`);
    for (const r of rows) {
      if (!VALID_APTS.includes(r.apt)) continue;
      console.log('[auto-welcome]', r.apt, r.guest_name, r.token);
      try { await runScene(r.apt, 'welcome', Object.assign(hexToRgb(r.welcome_color), { _source: 'auto-welcome' })); }
      catch (e) { console.error('[auto-welcome error]', r.apt, String(e.message || e)); }
      await pool.query('UPDATE guest_links SET welcome_done = true WHERE token = $1', [r.token]);
    }
  } catch (e) { console.error('[auto-welcome]', String(e.message || e)); }
  finally { autoWelcomeBusy = false; }
}
setInterval(autoWelcomeTick, 5 * 60 * 1000);
setTimeout(autoWelcomeTick, 60 * 1000);

// ===== HUB LOG (Dec 22) =====
// Records every command (who sent it, result) and every Shelly going offline / coming back,
// plus each device's Wi-Fi signal at every check. Kept 14 days in Postgres, and each event
// is also printed to the Railway logs as a [hub-event] line.
const WATCH_EXTRA = {
  // Projector plug 49 runs the screen script; it must be shared with the pentlux49 Shelly account,
  // otherwise the log shows it as "no access".
  apt49: [{ deviceId: '907069730188', name: 'Projector plug 49' }],
};
function watchList(apt) {
  const byId = {};
  for (const d of (LIGHTS[apt] || []).concat(WATCH_EXTRA[apt] || [])) {
    const acct = d.acct || apt;
    const k = acct + '|' + d.deviceId;
    if (!byId[k]) byId[k] = { acct, id: d.deviceId, names: [] };
    if (!byId[k].names.includes(d.name)) byId[k].names.push(d.name);
  }
  return Object.values(byId).map(x => ({ acct: x.acct, id: x.id, name: x.names.join(' / ') }));
}
function deviceName(apt, id) {
  const w = watchList(apt).find(x => x.id === id);
  return w ? w.name : id;
}
async function hubEvent(ev) {
  const row = Object.assign({ t: new Date().toISOString() }, ev);
  if (!row.name && row.apt && row.device_id) row.name = deviceName(row.apt, row.device_id);
  try { console.log('[hub-event]', JSON.stringify(row)); } catch (_) {}
  try {
    await pool.query(
      `INSERT INTO hub_events (apt, device_id, channel, name, event, source, action, ok, detail, rssi)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [row.apt || null, row.device_id || null, row.channel ?? null, row.name || null, row.event,
       row.source || null, row.action || null, row.ok ?? null, row.detail || null, row.rssi ?? null]);
  } catch (e) { console.error('[hub-event] save failed', String(e.message || e)); }
}
function rssiOf(dev) {
  const st = (dev && dev.status) || {};
  const v = (st.wifi_sta && st.wifi_sta.rssi) ?? (st.wifi && st.wifi.rssi);
  return typeof v === 'number' ? v : null;
}
const WATCH = {};          // id -> { online (true / false / 'no-access'), misses, lastWeak }
// After a restart, pick up each device's last known state from the log, so a restart
// doesn't log the same drop (or the same "no access") again.
let watchRestored = false;
async function restoreWatchState() {
  try {
    const { rows } = await pool.query(
      `SELECT DISTINCT ON (device_id) device_id, event FROM hub_events
        WHERE event IN ('online','offline','no-access','access-ok') AND device_id IS NOT NULL
        ORDER BY device_id, t DESC`);
    for (const r of rows) {
      WATCH[r.device_id] = { online: r.event === 'offline' ? false : (r.event === 'no-access' ? 'no-access' : true), misses: 0, lastWeak: 0 };
    }
    watchRestored = true;
  } catch (e) { console.error('[watch] restore failed', String(e.message || e)); }
}
const ACCT_OK = {};        // acct -> true/false (last check worked?)
let watchBusy = false;
async function watchTick() {
  if (watchBusy) return;
  watchBusy = true;
  try {
    if (!watchRestored) await restoreWatchState();
    for (const apt of VALID_APTS) {
      const list = watchList(apt);
      const byAcct = {};
      list.forEach(d => (byAcct[d.acct] = byAcct[d.acct] || []).push(d));
      for (const acct of Object.keys(byAcct)) {
        const { server, key } = shellyCreds(acct);
        if (!server || !key) continue;
        const devs = byAcct[acct];
        for (let i = 0; i < devs.length; i += 10) {
          const batch = devs.slice(i, i + 10);
          let resp;
          try { resp = await shellyV2(acct, '/v2/devices/api/get', { ids: batch.map(d => d.id), select: ['status'] }); }
          catch (e) { resp = { isok: false, errors: String(e.message || e) }; }
          const arr = Array.isArray(resp) ? resp : (resp && (resp.data || resp.devices));
          if (!Array.isArray(arr)) {
            // the check itself failed (bad key, rate limit, Shelly down): don't count devices as offline
            if (ACCT_OK[acct] !== false) hubEvent({ apt, event: 'check-failed', source: 'watch', detail: (acct + ': ' + JSON.stringify((resp && (resp.errors || resp)) || '')).slice(0, 300) });
            ACCT_OK[acct] = false;
            continue;
          }
          if (ACCT_OK[acct] === false) hubEvent({ apt, event: 'check-ok-again', source: 'watch', detail: acct });
          ACCT_OK[acct] = true;
          const got = {};
          arr.forEach(d => { const id = d.id || d.device_id || d._id; if (id) got[id] = d; });
          const samples = [];
          for (const d of batch) {
            const w = WATCH[d.id] || (WATCH[d.id] = { online: null, misses: 0, lastWeak: 0 });
            const dev = got[d.id];
            if (!dev) {
              // The check worked, but Shelly didn't return this device at all: this account
              // can't see it (not shared with it, or wrong device id). That's not a Wi-Fi drop.
              if (w.online !== 'no-access') {
                hubEvent({ apt, device_id: d.id, name: d.name, event: 'no-access', source: 'watch',
                  detail: "Shelly account '" + acct + "' can't see this device (not shared with it, or wrong device id)" });
                w.online = 'no-access';
              }
              w.misses = 0;
              continue;
            }
            if (w.online === 'no-access') {
              hubEvent({ apt, device_id: d.id, name: d.name, event: 'access-ok', source: 'watch' });
              w.online = null;
            }
            const online = parseDeviceState(dev).some(c => c.online);
            const rssi = dev ? rssiOf(dev) : null;
            if (online) {
              if (w.online === false) hubEvent({ apt, device_id: d.id, name: d.name, event: 'online', source: 'watch', rssi });
              w.online = true; w.misses = 0;
              if (rssi != null) {
                samples.push([apt, d.id, rssi]);
                if (rssi <= -75 && Date.now() - w.lastWeak > 6 * 3600e3) {
                  hubEvent({ apt, device_id: d.id, name: d.name, event: 'weak-signal', source: 'watch', rssi });
                  w.lastWeak = Date.now();
                }
              }
            } else {
              w.misses++;
              // two missed checks in a row (about 10 minutes) before calling it a drop
              if (w.misses === 2 && w.online !== false) {
                hubEvent({ apt, device_id: d.id, name: d.name, event: 'offline', source: 'watch' });
                w.online = false;
              }
            }
          }
          for (const [a, id, r] of samples) {
            try { await pool.query('INSERT INTO hub_signal (apt, device_id, rssi) VALUES ($1,$2,$3)', [a, id, r]); } catch (_) {}
          }
        }
      }
    }
  } catch (e) { console.error('[watch]', String(e.message || e)); }
  finally { watchBusy = false; }
}
async function pruneHubLog() {
  try {
    await pool.query("DELETE FROM hub_events WHERE t < now() - interval '14 days'");
    await pool.query("DELETE FROM hub_signal WHERE t < now() - interval '14 days'");
  } catch (_) {}
}
setInterval(watchTick, 5 * 60 * 1000);
setTimeout(watchTick, 90 * 1000);
setInterval(pruneHubLog, 24 * 3600e3);

// READ the hub log (admin). /api/hub-log?token=ADMIN_TOKEN&days=7[&apt=apt49]
// Returns every event (newest first) and, per device: drops, failed commands, and signal (min / average / latest).
app.get('/api/hub-log', async (req, res) => {
  const tok = req.query.token || '';
  if (!ADMIN_TOKEN || tok !== ADMIN_TOKEN) return res.status(401).json({ error: 'unauthorized' });
  const days = Math.min(Math.max(Number(req.query.days) || 7, 1), 14);
  const apt = req.query.apt || null;
  try {
    const ev = await pool.query(
      `SELECT t, apt, device_id, channel, name, event, source, action, ok, detail, rssi FROM hub_events
        WHERE t > now() - ($1 || ' days')::interval AND ($2::text IS NULL OR apt = $2)
        ORDER BY t DESC LIMIT 5000`, [String(days), apt]);
    const sig = await pool.query(
      `SELECT apt, device_id, MIN(rssi) AS min_rssi, ROUND(AVG(rssi)) AS avg_rssi,
              (ARRAY_AGG(rssi ORDER BY t DESC))[1] AS last_rssi, COUNT(*) AS checks
         FROM hub_signal WHERE t > now() - ($1 || ' days')::interval AND ($2::text IS NULL OR apt = $2)
        GROUP BY apt, device_id`, [String(days), apt]);
    const per = {};
    const key = (a, id) => a + '|' + id;
    for (const a of VALID_APTS) for (const d of watchList(a)) per[key(a, d.id)] = { apt: a, device_id: d.id, name: d.name, drops: 0, failed_commands: 0, min_rssi: null, avg_rssi: null, last_rssi: null, online_now: WATCH[d.id] ? (WATCH[d.id].online === 'no-access' ? 'no access' : WATCH[d.id].online) : null };
    for (const r of ev.rows) {
      const p = per[key(r.apt, r.device_id)]; if (!p) continue;
      if (r.event === 'offline') p.drops++;
      if (r.event === 'command' && r.ok === false) p.failed_commands++;
    }
    for (const r of sig.rows) {
      const p = per[key(r.apt, r.device_id)]; if (!p) continue;
      p.min_rssi = r.min_rssi; p.avg_rssi = Number(r.avg_rssi); p.last_rssi = r.last_rssi;
    }
    res.json({ days, devices: Object.values(per), events: ev.rows });
  } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});

app.listen(port, () => console.log('PentLux content API listening on ' + port));
// ===== LICENCE PLATES (added Dec 26; reminders stay off until PLATE_REMINDERS=on) =====
// Guests add their car plate in the guest page; KEfo sees all plates for coming arrivals.
// Reminders are OFF unless env PLATE_REMINDERS=on AND PLATE_SEND_URL is set (a sender, e.g. Lara,
// that takes POST {phone, text, apt, token} and sends it on WhatsApp). Nothing is sent otherwise.
(async () => {
  try {
    await pool.query('ALTER TABLE guest_links ADD COLUMN IF NOT EXISTS plate TEXT');
    await pool.query('ALTER TABLE guest_links ADD COLUMN IF NOT EXISTS plate_at TIMESTAMPTZ');
    await pool.query('ALTER TABLE guest_links ADD COLUMN IF NOT EXISTS no_car BOOLEAN DEFAULT false');
    await pool.query('ALTER TABLE guest_links ADD COLUMN IF NOT EXISTS plate_rem1_at TIMESTAMPTZ');
    await pool.query('ALTER TABLE guest_links ADD COLUMN IF NOT EXISTS plate_rem2_at TIMESTAMPTZ');
  } catch (e) { console.error('[plates schema]', e.message); }
})();

const cleanPlate = s => String(s || '').toUpperCase().replace(/[^A-Z0-9ÀÁÂÃÄÅÆÇÈÉÊËÌÍÎÏÐÑÒÓÔÕÖØÙÚÛÜÝА-ЯЃЅЈЉЊЌЏ\- ]/g, '').replace(/\s+/g, ' ').trim();

// GUEST: save plate (or "no car") by reservation token. Allowed from booking until checkout.
app.post('/api/guest/plate', async (req, res) => {
  try {
    const b = req.body || {};
    const { rows } = await pool.query('SELECT * FROM guest_links WHERE token = $1', [b.token]);
    const r = rows[0];
    if (!r || r.status === 'cancelled') return res.status(404).json({ error: 'reservation not found' });
    if (r.checkout && Date.now() > new Date(r.checkout).getTime()) return res.status(403).json({ error: 'stay ended' });
    const noCar = !!b.no_car; const plate = noCar ? null : cleanPlate(b.plate);
    if (!noCar && (plate.length < 3 || plate.length > 14)) return res.status(400).json({ error: 'plate looks wrong' });
    await pool.query('UPDATE guest_links SET plate = $1, no_car = $2, plate_at = now() WHERE token = $3', [plate, noCar, r.token]);
    audit(req, 'plate', { apt: r.apt, token: r.token, plate, no_car: noCar });
    res.json({ ok: true, plate, no_car: noCar });
  } catch (e) { console.error(e); res.status(500).json({ error: 'database error' }); }
});

// GUEST: read own plate status (so the box shows "Saved: SK 1234 AB")
app.get('/api/guest/plate/:token', async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT plate, no_car FROM guest_links WHERE token = $1', [req.params.token]);
    if (!rows[0]) return res.status(404).json({ error: 'not found' });
    res.json({ plate: rows[0].plate || null, no_car: !!rows[0].no_car });
  } catch (e) { res.status(500).json({ error: 'database error' }); }
});

// KEFO: plates for arrivals in the next N days (default 3) and guests staying now.
//   GET /api/plates  with header  Authorization: Bearer ADMIN_TOKEN
app.get('/api/plates', async (req, res) => {
  if (!isAdmin(req)) return res.status(401).json({ error: 'unauthorized' });
  const days = Math.min(parseInt(req.query.days || '3', 10) || 3, 30);
  try {
    const { rows } = await pool.query(
      `SELECT apt, guest_name, guest_phone, checkin, checkout, plate, no_car, plate_at, plate_rem1_at, plate_rem2_at
         FROM guest_links
        WHERE status <> 'cancelled' AND checkout > now() AND checkin < now() + ($1 || ' days')::interval
        ORDER BY checkin`, [days]);
    res.json({ count: rows.length, missing: rows.filter(r => !r.plate && !r.no_car).length, rows });
  } catch (e) { console.error(e); res.status(500).json({ error: 'database error' }); }
});

// REMINDERS: first ~24 h before check-in, second ~4 h before if still missing. Off by default.
const PLATE_REMINDERS = process.env.PLATE_REMINDERS === 'on';
const PLATE_SEND_URL = process.env.PLATE_SEND_URL || '';
const PORTAL_BASE = process.env.PORTAL_BASE || '';           // e.g. guest page link base, set when turned on
const PARKING_GUIDE_URL = process.env.PARKING_GUIDE_URL || '';
const ENTRANCE_PIN = 'https://www.google.com/maps/dir/?api=1&destination=41.99962,21.42670&travelmode=driving';
function plateText(n, r) {
  const first = (r.guest_name || '').split(' ')[0] || 'there';
  const link = PORTAL_BASE ? PORTAL_BASE + r.token : '';
  if (n === 1) return `Hi ${first}, we look forward to welcoming you to PentLux. If you're coming by car, please send us your licence plate number${link ? ' or add it here: ' + link : ''}. Parking is resident street parking, and we buy a ticket for your plate, so without it you can get a fine. Drive to the parking entrance, not the apartment: ${ENTRANCE_PIN}${PARKING_GUIDE_URL ? '\nParking guide: ' + PARKING_GUIDE_URL : ''}`;
  return `Hi ${first}, we still don't have your car's licence plate number for today. Please reply with it${link ? ' or add it here: ' + link : ''}, so we can buy your parking ticket. If you're not coming by car, just reply "no car".`;
}
async function plateSend(r, n) {
  const resp = await fetch(PLATE_SEND_URL, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + ADMIN_TOKEN },
    body: JSON.stringify({ phone: r.guest_phone, text: plateText(n, r), apt: r.apt, token: r.token, kind: 'plate_reminder_' + n }) });
  if (!resp.ok) throw new Error('send ' + resp.status);
}
let plateBusy = false;
async function plateTick() {
  if (!PLATE_REMINDERS || !PLATE_SEND_URL || plateBusy) return;
  plateBusy = true;
  try {
    const due = await pool.query(
      `SELECT * FROM guest_links WHERE status = 'active' AND plate IS NULL AND COALESCE(no_car,false) = false
         AND guest_phone <> '' AND checkin > now()
         AND ((plate_rem1_at IS NULL AND checkin <= now() + interval '24 hours')
           OR (plate_rem1_at IS NOT NULL AND plate_rem2_at IS NULL AND checkin <= now() + interval '4 hours'
               AND plate_rem1_at <= now() - interval '2 hours'))`);
    for (const r of due.rows) {
      const n = r.plate_rem1_at ? 2 : 1;
      try { await plateSend(r, n); await pool.query(`UPDATE guest_links SET plate_rem${n}_at = now() WHERE token = $1`, [r.token]);
            console.log('[plate-reminder]', n, r.apt, r.token); }
      catch (e) { console.error('[plate-reminder error]', r.apt, r.token, String(e.message || e)); }
    }
  } catch (e) { console.error('[plate-reminder]', e.message); }
  finally { plateBusy = false; }
}
setInterval(plateTick, 10 * 60 * 1000);
