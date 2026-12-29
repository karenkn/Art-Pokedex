const express     = require('express');
const cors        = require('cors');
const bcrypt      = require('bcryptjs');
const jwt         = require('jsonwebtoken');
const rateLimit   = require('express-rate-limit');
const compression = require('compression');
const { Pool }    = require('pg');
const crypto      = require('crypto');
const ArtPrompts  = require('./prompts.js');   // the same prompts the website uses; the server builds public analysis requests from them

const app = express();
app.set('trust proxy', 1);   // behind Railway's proxy: rate limits must see each visitor's real IP, not the proxy's
app.use(compression()); // gzip all responses — cuts JSON payload by ~70%

// ── Middleware ────────────────────────────────────────────────────────────────
// Restrict CORS to the declared frontend origin(s).
// Set ALLOWED_ORIGINS env var to a comma-separated list, e.g.:
//   https://karennan.github.io,https://yourdomain.com
// Falls back to permissive '*' only if the env var is not set (dev convenience).
const allowedOrigins = process.env.ALLOWED_ORIGINS
  ? process.env.ALLOWED_ORIGINS.split(',').map(o => o.trim())
  : null;

app.use(cors({
  origin: (origin, callback) => {
    // Allow server-to-server requests (no Origin header) and localhost dev
    if (!origin || origin.startsWith('http://localhost') || origin.startsWith('http://127.0.0.1')) {
      return callback(null, true);
    }
    if (!allowedOrigins) return callback(null, true);  // no restriction configured
    if (allowedOrigins.includes(origin)) return callback(null, true);
    callback(new Error(`CORS: origin ${origin} not allowed`));
  },
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization'],
}));
app.use(express.json({ limit: '25mb' }));

// ── Database ──────────────────────────────────────────────────────────────────
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false }
});

pool.query(`
  CREATE TABLE IF NOT EXISTS photos (
    id             TEXT PRIMARY KEY,
    name           TEXT,
    thumbnail      TEXT,
    painting_name  TEXT,
    artist         TEXT,
    location       TEXT,
    country        TEXT,
    style          TEXT,
    medium         TEXT,
    period         TEXT,
    confidence     INTEGER,
    description    TEXT,
    artist_hint    TEXT,
    manually_edited BOOLEAN DEFAULT FALSE,
    location_source TEXT DEFAULT 'ai',
    gps_lat        FLOAT,
    gps_lng        FLOAT,
    ai_model       TEXT,
    likes          INTEGER DEFAULT 0,
    created_at     TIMESTAMPTZ DEFAULT NOW()
  )
`).then(() => {
  console.log('Database ready');
  // Add likes column if it doesn't exist yet (for existing databases)
  return pool.query(`ALTER TABLE photos ADD COLUMN IF NOT EXISTS likes INTEGER DEFAULT 0`);
}).then(() => {
  // Add pinned column if it doesn't exist yet (for existing databases)
  return pool.query(`ALTER TABLE photos ADD COLUMN IF NOT EXISTS pinned BOOLEAN DEFAULT FALSE`);
}).then(() => {
  // Add user_submitted column if it doesn't exist yet (for existing databases)
  return pool.query(`ALTER TABLE photos ADD COLUMN IF NOT EXISTS user_submitted BOOLEAN DEFAULT FALSE`);
}).then(() => {
  // Add rating column — stores the ELO-derived 1–10 score (null = unrated/uncompared)
  return pool.query(`ALTER TABLE photos ADD COLUMN IF NOT EXISTS rating FLOAT`);
}).then(() => {
  // Add raw ELO score column (default 1500 = mid-point)
  return pool.query(`ALTER TABLE photos ADD COLUMN IF NOT EXISTS elo_score INTEGER DEFAULT 1500`);
}).then(() => {
  // Back-fill any NULL elo_score rows (existing photos before this migration)
  return pool.query(`UPDATE photos SET elo_score = 1500 WHERE elo_score IS NULL`);
}).then(() => {
  // Tier column: 'like' | 'okay' | 'dislike' | NULL (untriaged)
  return pool.query(`ALTER TABLE photos ADD COLUMN IF NOT EXISTS tier TEXT`);
}).then(() => {
  // Small gallery thumbnail stored as raw bytes (not base64) — served by GET /api/photos/:id/thumb?size=small
  return pool.query(`ALTER TABLE photos ADD COLUMN IF NOT EXISTS thumb_small BYTEA`);
}).then(() => {
  // Model-improvement data: human verification flag, the AI's original answer, and which prompt made it
  return pool.query(`ALTER TABLE photos ADD COLUMN IF NOT EXISTS verified BOOLEAN DEFAULT FALSE`);
}).then(() => pool.query(`ALTER TABLE photos ADD COLUMN IF NOT EXISTS verified_at TIMESTAMPTZ`))
  .then(() => pool.query(`ALTER TABLE photos ADD COLUMN IF NOT EXISTS ai_original JSONB`))
  .then(() => pool.query(`ALTER TABLE photos ADD COLUMN IF NOT EXISTS prompt_version TEXT`))
  // Keep the AI's original confidence inside ai_original. For photos nobody has hand-edited, the live
  // value is still the original, so it is safe to copy (re-analysis can't have changed it yet).
  .then(() => pool.query(`
    UPDATE photos SET ai_original = ai_original || jsonb_build_object('confidence', confidence)
     WHERE ai_original IS NOT NULL AND NOT (ai_original ? 'confidence')
       AND confidence IS NOT NULL AND NOT COALESCE(manually_edited, FALSE)`))
  // The AI's FIRST confidence score, saved once and never changed by edits or "Re-analyze with AI".
  .then(() => pool.query(`ALTER TABLE photos ADD COLUMN IF NOT EXISTS ai_confidence INTEGER`))
  // Baseline: every photo that doesn't have one yet gets its score on file now (the recorded original
  // if there is one, otherwise the current value). Only ever fills blanks, so it is safe on every start.
  .then(() => pool.query(`
    UPDATE photos SET ai_confidence = COALESCE((ai_original->>'confidence')::numeric::int, confidence)
     WHERE ai_confidence IS NULL AND COALESCE((ai_original->>'confidence')::numeric::int, confidence) IS NOT NULL`))
  // Photos that were hand-edited before tracking began have no saved AI answer. Their CURRENT values become
  // the baseline ("original") from now on: verifying them unchanged counts as Unchanged, and any later edit
  // counts as Corrected. `legacyBaseline` marks them so the dashboard can say how many there are.
  // Only fills blanks, so it is safe on every start.
  .then(() => pool.query(`
    UPDATE photos SET ai_original =
        jsonb_build_object('paintingName', COALESCE(painting_name,''), 'artist', COALESCE(artist,''),
                           'location', COALESCE(location,''), 'country', COALESCE(country,''),
                           'style', COALESCE(style,''), 'medium', COALESCE(medium,''), 'period', COALESCE(period,''),
                           'description', COALESCE(description,''), 'artistHint', COALESCE(artist_hint,''),
                           'confidence', confidence)
        || CASE WHEN COALESCE(manually_edited, FALSE) THEN jsonb_build_object('legacyBaseline', TRUE) ELSE '{}'::jsonb END
     WHERE ai_original IS NULL AND NOT COALESCE(user_submitted, FALSE)`))
  .catch(err => console.error('Database init error:', err.message));

// Team accounts. The original ADMIN_PASSWORD_HASH login (no username) stays as the main super admin.
//   superadmin: everything, including managing accounts and deleting photos
//   editor:     add and edit photos, verify, rank — but no account management and no deleting
pool.query(`
  CREATE TABLE IF NOT EXISTS users (
    id            SERIAL PRIMARY KEY,
    username      TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    role          TEXT NOT NULL DEFAULT 'editor',
    active        BOOLEAN NOT NULL DEFAULT TRUE,
    created_at    TIMESTAMPTZ DEFAULT NOW()
  )
`).catch(err => console.error('Users table init error:', err.message));

// Who added / last edited / verified each photo (stored as usernames)
pool.query(`ALTER TABLE photos ADD COLUMN IF NOT EXISTS added_by TEXT`)
  .then(() => pool.query(`ALTER TABLE photos ADD COLUMN IF NOT EXISTS edited_by TEXT`))
  .then(() => pool.query(`ALTER TABLE photos ADD COLUMN IF NOT EXISTS edited_at TIMESTAMPTZ`))
  .then(() => pool.query(`ALTER TABLE photos ADD COLUMN IF NOT EXISTS verified_by TEXT`))
  .catch(err => console.error('Attribution columns error:', err.message));

// Quality rating of the AI-written description: 'good' | 'ok' | 'bad' (NULL = not rated). Set explicitly by a team member.
pool.query(`ALTER TABLE photos ADD COLUMN IF NOT EXISTS description_rating TEXT`)
  .then(() => pool.query(`ALTER TABLE photos ADD COLUMN IF NOT EXISTS description_rated_by TEXT`))
  .then(() => pool.query(`ALTER TABLE photos ADD COLUMN IF NOT EXISTS description_rated_at TIMESTAMPTZ`))
  .catch(err => console.error('Description rating columns error:', err.message));

// Description rating history — one row per rated description text, so editing or regenerating never erases a rating.
//   source: 'original' (the AI's first text) | 'regenerated' (Re-analyze, saved unchanged) | 'edited' (typed or tweaked by a person)
pool.query(`ALTER TABLE photos ADD COLUMN IF NOT EXISTS description_source TEXT`)
  .then(() => pool.query(`ALTER TABLE photos ADD COLUMN IF NOT EXISTS description_prompt_version TEXT`))
  .then(() => pool.query(`
    CREATE TABLE IF NOT EXISTS description_ratings (
      id             SERIAL PRIMARY KEY,
      photo_id       TEXT NOT NULL,
      rating         TEXT NOT NULL,
      description    TEXT NOT NULL,
      source         TEXT NOT NULL,
      prompt_version TEXT,
      user_name      TEXT,
      created_at     TIMESTAMPTZ DEFAULT NOW()
    )`))
  .then(() => pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_desc_ratings_text ON description_ratings(photo_id, md5(description))`))
  // The confidence score Re-analyze gave with a regenerated description
  .then(() => pool.query(`ALTER TABLE photos ADD COLUMN IF NOT EXISTS description_confidence INTEGER`))
  .then(() => pool.query(`ALTER TABLE description_ratings ADD COLUMN IF NOT EXISTS confidence INTEGER`))
  // Regenerations saved before the score was tracked: the photo's saved score is the one that came with them
  .then(() => pool.query(`
    UPDATE photos SET description_confidence = confidence::numeric::int
     WHERE description_source = 'regenerated' AND description_confidence IS NULL AND confidence IS NOT NULL`))
  .then(() => pool.query(`
    UPDATE description_ratings d SET confidence = p.description_confidence
      FROM photos p
     WHERE p.id = d.photo_id AND d.source = 'regenerated' AND d.confidence IS NULL AND p.description = d.description`))
  // Carry over earlier ratings, only where the text is still the AI's original (otherwise we can't know what was rated)
  .then(() => pool.query(`
    INSERT INTO description_ratings (photo_id, rating, description, source, prompt_version, user_name, created_at)
    SELECT id, description_rating, description, 'original', prompt_version, description_rated_by, COALESCE(description_rated_at, NOW())
      FROM photos
     WHERE description_rating IS NOT NULL AND NOT COALESCE(user_submitted, FALSE)
       AND ai_original->>'description' = description
    ON CONFLICT (photo_id, md5(description)) DO NOTHING`))
  .catch(err => console.error('Description ratings init error:', err.message));

// Where did a photo's current description come from, and which prompt version wrote it?
function descriptionOrigin(p) {
  const first = p.ai_original && p.ai_original.description;
  if (first && String(first).trim() === String(p.description || '').trim()) return { source: 'original', version: p.prompt_version || null };
  if (p.description_source === 'regenerated') return { source: 'regenerated', version: p.description_prompt_version || null, confidence: p.description_confidence ?? null };
  return { source: 'edited', version: null };
}

// Corrections log — one row per field the admin changed (ai_value → human_value)
pool.query(`
  CREATE TABLE IF NOT EXISTS corrections (
    id             SERIAL PRIMARY KEY,
    photo_id       TEXT NOT NULL,
    field          TEXT NOT NULL,
    ai_value       TEXT,
    human_value    TEXT,
    model          TEXT,
    prompt_version TEXT,
    source         TEXT DEFAULT 'edit',
    created_at     TIMESTAMPTZ DEFAULT NOW()
  )
`).then(() => pool.query(`ALTER TABLE corrections ADD COLUMN IF NOT EXISTS user_name TEXT`))
  .then(() => pool.query(`CREATE INDEX IF NOT EXISTS idx_corrections_photo ON corrections(photo_id)`))
  .catch(err => console.error('Corrections table init error:', err.message));

// Comparisons log — one row per head-to-head decision
pool.query(`
  CREATE TABLE IF NOT EXISTS comparisons (
    id          SERIAL PRIMARY KEY,
    photo_a_id  TEXT NOT NULL,
    photo_b_id  TEXT NOT NULL,
    winner_id   TEXT,             -- NULL means "same / tie"
    created_at  TIMESTAMPTZ DEFAULT NOW()
  )
`).then(() => {
  return pool.query(`
    CREATE INDEX IF NOT EXISTS idx_comparisons_a ON comparisons(photo_a_id);
  `);
}).then(() => {
  return pool.query(`
    CREATE INDEX IF NOT EXISTS idx_comparisons_b ON comparisons(photo_b_id);
  `);
}).catch(err => console.error('Comparisons table init error:', err.message));

pool.query(`
  CREATE TABLE IF NOT EXISTS submissions (
    id              TEXT PRIMARY KEY,
    name            TEXT,
    thumbnail       TEXT,
    painting_name   TEXT DEFAULT '',
    artist          TEXT DEFAULT '',
    location        TEXT DEFAULT '',
    country         TEXT DEFAULT '',
    style           TEXT DEFAULT '',
    medium          TEXT DEFAULT '',
    period          TEXT DEFAULT '',
    confidence      INTEGER,
    description     TEXT DEFAULT '',
    artist_hint     TEXT DEFAULT '',
    submitter_name  TEXT NOT NULL,
    submitter_email TEXT NOT NULL,
    note            TEXT DEFAULT '',
    status          TEXT DEFAULT 'pending',
    created_at      TIMESTAMPTZ DEFAULT NOW()
  )
`).catch(err => console.error('Submissions table init error:', err.message));

pool.query(`
  CREATE TABLE IF NOT EXISTS posts (
    id           TEXT PRIMARY KEY,
    title        TEXT NOT NULL DEFAULT '',
    slug         TEXT NOT NULL DEFAULT '',
    content      TEXT NOT NULL DEFAULT '',
    excerpt      TEXT NOT NULL DEFAULT '',
    published    BOOLEAN DEFAULT TRUE,
    created_at   TIMESTAMPTZ DEFAULT NOW(),
    updated_at   TIMESTAMPTZ DEFAULT NOW()
  )
`).catch(err => console.error('Posts table init error:', err.message));
// Manual ordering set by admins (lower = earlier). NULL = never reordered → falls back to newest first.
pool.query(`ALTER TABLE posts ADD COLUMN IF NOT EXISTS sort_order INTEGER`)
  .catch(err => console.error('Posts sort_order init error:', err.message));

// ── Auth helpers ──────────────────────────────────────────────────────────────
const JWT_SECRET = process.env.JWT_SECRET;
const ADMIN_TOKEN_TTL = '14d';

// Middleware: verify JWT on write requests and work out who is calling.
// Tokens carry { uid, role, name }. Older tokens ({ role: 'admin' }) and the no-username
// login count as the main super admin. Team accounts are re-checked in the database on every
// request, so deactivating someone takes effect immediately.
async function authenticate(req, res, next) {
  if (!JWT_SECRET) {
    return res.status(500).json({ error: 'JWT_SECRET is not configured on the server.' });
  }
  const header = req.headers['authorization'] || '';
  const token  = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) {
    return res.status(401).json({ error: 'Not authenticated. Please log in as admin.' });
  }
  let payload;
  try { payload = jwt.verify(token, JWT_SECRET); }
  catch { return res.status(401).json({ error: 'Session expired or invalid. Please log in again.' }); }

  if (payload.uid == null) {                       // main admin (shared password login)
    req.user = { id: null, role: 'superadmin', name: 'admin' };
    return next();
  }
  try {
    const u = (await pool.query('SELECT id, username, role, active FROM users WHERE id = $1', [payload.uid])).rows[0];
    if (!u || !u.active) return res.status(401).json({ error: 'This account is no longer active.' });
    req.user = { id: u.id, role: u.role, name: u.username };
    next();
  } catch (err) {
    console.error('Auth lookup error:', err.message);
    res.status(500).json({ error: 'Could not verify your account.' });
  }
}
// Only super admins (account management, deleting photos)
function requireSuper(req, res, next) {
  if (req.user && req.user.role === 'superadmin') return next();
  res.status(403).json({ error: 'Only a super admin can do this.' });
}
const signToken = u => jwt.sign({ uid: u.id, role: u.role, name: u.name }, JWT_SECRET, { expiresIn: ADMIN_TOKEN_TTL });
// Is this request from someone holding a valid login token? (decides whether to reveal who edited what)
function hasValidToken(req) {
  try {
    const h = req.headers['authorization'] || '';
    return !!(JWT_SECRET && h.startsWith('Bearer ') && jwt.verify(h.slice(7), JWT_SECRET));
  } catch { return false; }
}

// ── Rate limiting ─────────────────────────────────────────────────────────────
const analyzeLimit = rateLimit({
  windowMs: 15 * 60 * 1000,   // 15 minutes
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: { message: 'Too many analysis requests. Please try again in 15 minutes.' } }
});
const submitLimit = rateLimit({
  windowMs: 60 * 60 * 1000,   // 1 hour
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many submissions. Please try again later.' }
});
// Brute-force protection on login: 10 attempts per 15 minutes per IP
const loginLimit = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many login attempts. Please try again in 15 minutes.' }
});
// Throttle public like endpoint to prevent artificial inflation
const likeLimit = rateLimit({
  windowMs: 60 * 1000,   // 1 minute
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests.' }
});

// Middleware factory: apply the given limiter only if the request is NOT from
// a verified admin (i.e. no valid Bearer JWT).  Admins bypass entirely.
function publicRateLimit(limiter) {
  return (req, res, next) => {
    if (JWT_SECRET) {
      const header = req.headers['authorization'] || '';
      const token  = header.startsWith('Bearer ') ? header.slice(7) : null;
      if (token) {
        try { jwt.verify(token, JWT_SECRET); return next(); } catch {}
      }
    }
    return limiter(req, res, next);
  };
}

// ── Health check ──────────────────────────────────────────────────────────────
app.get('/', (_req, res) => {
  res.json({ status: 'ok', service: 'Art Photo Organizer Proxy' });
});

// ── GET /api/config — returns public client config (Maps key is domain-restricted) ──
app.get('/api/config', (_req, res) => {
  res.json({ mapsApiKey: process.env.GOOGLE_MAPS_API_KEY || '' });
});

// Public Google / geocoding endpoints: throttled per visitor and capped per day (team members are exempt).
const googleLimit = (max) => rateLimit({ windowMs: 60 * 1000, max, standardHeaders: true, legacyHeaders: false, message: { error: 'Too many requests. Please slow down.' } });
const placesAutoLimit    = googleLimit(40);   // typing in the location box
const placeDetailsLimit  = googleLimit(20);
const nearbyLimit        = googleLimit(15);
const geocodeLimit       = googleLimit(15);   // OpenStreetMap's policy is ~1 request/second
const validCoord = (lat, lng) => { const a = Number(lat), o = Number(lng); return Number.isFinite(a) && Number.isFinite(o) && Math.abs(a) <= 90 && Math.abs(o) <= 180; };
const validToken = t => t === undefined || (typeof t === 'string' && /^[A-Za-z0-9._-]{1,100}$/.test(t));

// ── GET /api/places?input=<query>&sessiontoken=<token> — Places Autocomplete ──
app.get('/api/places', publicGoogleGate(placesAutoLimit), async (req, res) => {
  const { input, sessiontoken } = req.query;
  if (typeof input !== 'string' || input.length < 2) return res.json({ suggestions: [] });
  if (input.length > 150 || !validToken(sessiontoken)) return res.status(400).json({ error: 'Invalid request.' });
  const key = process.env.GOOGLE_MAPS_API_KEY;
  if (!key) return res.status(500).json({ error: 'GOOGLE_MAPS_API_KEY not set on server.' });
  try {
    const response = await fetch('https://places.googleapis.com/v1/places:autocomplete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': key },
      body: JSON.stringify({ input, sessionToken: sessiontoken || undefined })
    });
    recordUsage('places');
    const data = await response.json();
    res.json(data);
  } catch (err) {
    console.error('Places autocomplete error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── GET /api/place-details?place_id=<id>&sessiontoken=<token> — Place Details ──
app.get('/api/place-details', publicGoogleGate(placeDetailsLimit), async (req, res) => {
  const { place_id, sessiontoken } = req.query;
  if (!place_id) return res.status(400).json({ error: 'place_id required' });
  if (typeof place_id !== 'string' || !/^[A-Za-z0-9_-]{10,300}$/.test(place_id) || !validToken(sessiontoken)) return res.status(400).json({ error: 'Invalid request.' });
  const key = process.env.GOOGLE_MAPS_API_KEY;
  if (!key) return res.status(500).json({ error: 'GOOGLE_MAPS_API_KEY not set on server.' });
  try {
    const url = `https://places.googleapis.com/v1/places/${encodeURIComponent(place_id)}` +
                `?fields=location,addressComponents,displayName` +
                (sessiontoken ? `&sessionToken=${encodeURIComponent(sessiontoken)}` : '');
    const response = await fetch(url, {
      headers: { 'X-Goog-Api-Key': key, 'Content-Type': 'application/json' }
    });
    recordUsage('places');
    const data = await response.json();
    res.json(data);
  } catch (err) {
    console.error('Place details error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── GET /api/reverse-geocode?lat=<lat>&lng=<lng> — Nominatim proxy ───────────
app.get('/api/reverse-geocode', publicGoogleGate(geocodeLimit), async (req, res) => {
  const { lat, lng } = req.query;
  if (!lat || !lng) return res.status(400).json({ error: 'lat and lng required' });
  if (!validCoord(lat, lng)) return res.status(400).json({ error: 'Invalid coordinates.' });
  try {
    const url = `https://nominatim.openstreetmap.org/reverse?lat=${encodeURIComponent(Number(lat))}&lon=${encodeURIComponent(Number(lng))}&format=json&accept-language=en`;
    const response = await fetch(url, {
      headers: { 'User-Agent': 'ArtPhotoOrganizer/1.0' }
    });
    const data = await response.json();
    res.json(data);
  } catch (err) {
    console.error('Reverse geocode error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── GET /api/reverse-geocode-places?lat=<lat>&lng=<lng> — Google Places Nearby ──
// Uses the Places API (New) Nearby Search to find the closest cultural venue
// (museum, gallery, concert hall, auction house, etc.) within 100 m.
// Much more accurate for indoor art venues than Nominatim street-address lookup.
app.get('/api/reverse-geocode-places', publicGoogleGate(nearbyLimit), async (req, res) => {
  const { lat, lng } = req.query;
  if (!lat || !lng) return res.status(400).json({ error: 'lat and lng required' });
  if (!validCoord(lat, lng)) return res.status(400).json({ error: 'Invalid coordinates.' });
  const key = process.env.GOOGLE_MAPS_API_KEY;
  if (!key) return res.status(500).json({ error: 'GOOGLE_MAPS_API_KEY not set on server.' });
  try {
    const response = await fetch('https://places.googleapis.com/v1/places:searchNearby', {
      method: 'POST',
      headers: {
        'Content-Type':    'application/json',
        'X-Goog-Api-Key':  key,
        'X-Goog-FieldMask': 'places.displayName,places.formattedAddress,places.addressComponents'
      },
      body: JSON.stringify({
        locationRestriction: {
          circle: {
            center: { latitude: parseFloat(lat), longitude: parseFloat(lng) },
            radius: 100   // metres — tight enough to pin an indoor venue
          }
        },
        rankPreference:  'DISTANCE',
        maxResultCount:  1,
        includedTypes: [
          'museum',
          'art_gallery',
          'tourist_attraction',
          'performing_arts_theater',  // covers concert halls and opera houses
          'cultural_center',           // covers arts centres
          'auction_house'
        ]
      })
    });
    recordUsage('places');
    const data = await response.json();
    res.json(data);
  } catch (err) {
    console.error('Google Places nearby error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── POST /api/login ───────────────────────────────────────────────────────────
// Body: { username?, password }
//   with a username → team account (super admin or editor)
//   without         → the main admin password (ADMIN_PASSWORD_HASH): always a super admin, and the
//                     emergency way back in if team accounts are ever misconfigured
// Returns: { token, role, name }  (valid 14 days; renewed via /api/refresh)
app.post('/api/login', loginLimit, async (req, res) => {
  if (!JWT_SECRET) {
    return res.status(500).json({ error: 'JWT_SECRET is not configured on the server.' });
  }
  const { username, password } = req.body || {};
  const uname = typeof username === 'string' ? username.trim().toLowerCase() : '';
  try {
    if (uname) {
      const u = (await pool.query('SELECT id, username, password_hash, role, active FROM users WHERE username = $1', [uname])).rows[0];
      const ok = u && u.active && await bcrypt.compare(String(password || ''), u.password_hash);
      if (!ok) return res.status(401).json({ error: 'Incorrect username or password.' });
      const user = { id: u.id, role: u.role, name: u.username };
      return res.json({ token: signToken(user), role: user.role, name: user.name });
    }
    const hash = process.env.ADMIN_PASSWORD_HASH;
    if (!hash) {
      return res.status(500).json({ error: 'ADMIN_PASSWORD_HASH is not configured on the server.' });
    }
    if (!(await bcrypt.compare(String(password || ''), hash))) {
      return res.status(401).json({ error: 'Incorrect password.' });
    }
    const user = { id: null, role: 'superadmin', name: 'admin' };
    res.json({ token: signToken(user), role: user.role, name: user.name });
  } catch (err) {
    console.error('Login error:', err.message);
    res.status(500).json({ error: 'Login failed.' });
  }
});

// ── POST /api/refresh — logged-in users: swap a still-valid token for a fresh one ──
// The pages call this on load / when the tab becomes visible, so someone who
// keeps using the site never hits an expired token (sliding session).
app.post('/api/refresh', authenticate, (req, res) => {
  res.json({ token: signToken(req.user), role: req.user.role, name: req.user.name });
});

// ── Team accounts (super admin only) ─────────────────────────────────────────
const USERNAME_RE = /^[a-z0-9._-]{3,30}$/;
const ROLES = new Set(['superadmin', 'editor']);

app.get('/api/users', authenticate, requireSuper, async (_req, res) => {
  try {
    const rows = (await pool.query(
      `SELECT u.id, u.username, u.role, u.active, u.created_at,
              (SELECT COUNT(*)::int FROM photos p WHERE p.added_by = u.username) AS photos_added
         FROM users u ORDER BY u.created_at`)).rows;
    res.json(rows);
  } catch (err) {
    console.error('List users error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/users', authenticate, requireSuper, async (req, res) => {
  const username = String(req.body?.username || '').trim().toLowerCase();
  const password = String(req.body?.password || '');
  const role     = req.body?.role || 'editor';
  if (!USERNAME_RE.test(username)) return res.status(400).json({ error: 'Username must be 3–30 characters: letters, numbers, dots, dashes or underscores.' });
  if (username === 'admin')        return res.status(400).json({ error: '"admin" is reserved for the main admin login.' });
  if (password.length < 8)         return res.status(400).json({ error: 'Password must be at least 8 characters.' });
  if (!ROLES.has(role))            return res.status(400).json({ error: 'Role must be superadmin or editor.' });
  try {
    const hash = await bcrypt.hash(password, 10);
    const r = await pool.query(
      'INSERT INTO users (username, password_hash, role) VALUES ($1,$2,$3) RETURNING id, username, role, active, created_at',
      [username, hash, role]);
    res.status(201).json(r.rows[0]);
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: 'That username is already taken.' });
    console.error('Create user error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Change role, deactivate/reactivate, or reset the password. You can't change your own role or status.
app.patch('/api/users/:id', authenticate, requireSuper, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  const { role, active, password } = req.body || {};
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid user.' });
  if (req.user.id === id && (role !== undefined || active !== undefined)) {
    return res.status(400).json({ error: "You can't change your own role or status." });
  }
  if (role !== undefined && !ROLES.has(role)) return res.status(400).json({ error: 'Role must be superadmin or editor.' });
  if (password !== undefined && String(password).length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters.' });
  try {
    const hash = password !== undefined ? await bcrypt.hash(String(password), 10) : null;
    const r = await pool.query(
      `UPDATE users SET
         role          = COALESCE($1, role),
         active        = COALESCE($2::boolean, active),
         password_hash = COALESCE($3, password_hash)
       WHERE id = $4 RETURNING id, username, role, active`,
      [role ?? null, typeof active === 'boolean' ? active : null, hash, id]);
    if (!r.rowCount) return res.status(404).json({ error: 'User not found.' });
    res.json(r.rows[0]);
  } catch (err) {
    console.error('Update user error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── POST /api/photos/:id/like — public: add a like ───────────────────────────
app.post('/api/photos/:id/like', likeLimit, async (req, res) => {
  try {
    const result = await pool.query(
      'UPDATE photos SET likes = likes + 1 WHERE id = $1 RETURNING likes',
      [req.params.id]
    );
    if (result.rowCount === 0) return res.status(404).json({ error: 'Photo not found.' });
    res.json({ likes: result.rows[0].likes });
  } catch (err) {
    console.error('Like error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── DELETE /api/photos/:id/like — public: remove a like ──────────────────────
app.delete('/api/photos/:id/like', likeLimit, async (req, res) => {
  try {
    const result = await pool.query(
      'UPDATE photos SET likes = GREATEST(likes - 1, 0) WHERE id = $1 RETURNING likes',
      [req.params.id]
    );
    if (result.rowCount === 0) return res.status(404).json({ error: 'Photo not found.' });
    res.json({ likes: result.rows[0].likes });
  } catch (err) {
    console.error('Unlike error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── PATCH /api/photos/:id/pin — admin: pin/unpin a photo ─────────────────────
// Body: { pinned: true | false }
// Pinning a photo marks it as the featured card in its group.
// When pinning, any other photo in the same group (same location+style+artist)
// is automatically unpinned so only one pin exists per group.
// ── PATCH /api/photos/:id/description-rating — team: rate the AI description good / ok / bad (null clears) ──
app.patch('/api/photos/:id/description-rating', authenticate, async (req, res) => {
  const rating = req.body ? req.body.rating : undefined;
  if (rating !== null && !['good', 'ok', 'bad'].includes(rating)) {
    return res.status(400).json({ error: "rating must be 'good', 'ok', 'bad' or null." });
  }
  try {
    const r = await pool.query(
      `UPDATE photos SET description_rating = $1, description_rated_by = $2, description_rated_at = NOW() WHERE id = $3
       RETURNING description, ai_original, prompt_version, description_source, description_prompt_version, description_confidence, user_submitted`,
      [rating, req.user.name, req.params.id]);
    if (!r.rowCount) return res.status(404).json({ error: 'Photo not found.' });
    const p = r.rows[0];
    if (!p.user_submitted && String(p.description || '').trim()) {
      if (rating === null) {                       // the rater took their rating back
        await pool.query('DELETE FROM description_ratings WHERE photo_id = $1 AND md5(description) = md5($2)', [req.params.id, p.description]);
      } else {
        const { source, version, confidence = null } = descriptionOrigin(p);
        await pool.query(
          `INSERT INTO description_ratings (photo_id, rating, description, source, prompt_version, user_name, confidence)
           VALUES ($1,$2,$3,$4,$5,$6,$7)
           ON CONFLICT (photo_id, md5(description)) DO UPDATE SET rating = EXCLUDED.rating, user_name = EXCLUDED.user_name, created_at = NOW()`,
          [req.params.id, rating, p.description, source, version, req.user.name, confidence]);
      }
    }
    res.json({ ok: true, rating });
  } catch (err) {
    console.error('Description rating error:', err.message);
    res.status(500).json({ error: 'Could not save the rating.' });
  }
});

app.patch('/api/photos/:id/pin', authenticate, async (req, res) => {
  try {
    const { pinned } = req.body;
    const isPinning = !!pinned;

    if (isPinning) {
      // Find the group key (location + style + artist) of the target photo
      const photoRes = await pool.query(
        'SELECT location, style, artist FROM photos WHERE id = $1',
        [req.params.id]
      );
      if (photoRes.rowCount === 0) return res.status(404).json({ error: 'Photo not found.' });
      const { location, style, artist } = photoRes.rows[0];

      // Unpin any existing pin in the same group, then pin this photo
      await pool.query(
        `UPDATE photos SET pinned = FALSE
         WHERE id != $1
           AND COALESCE(location, '') = COALESCE($2, '')
           AND COALESCE(style,    '') = COALESCE($3, '')
           AND COALESCE(artist,   '') = COALESCE($4, '')`,
        [req.params.id, location, style, artist]
      );
    }

    const result = await pool.query(
      'UPDATE photos SET pinned = $1 WHERE id = $2 RETURNING pinned',
      [isPinning, req.params.id]
    );
    if (result.rowCount === 0) return res.status(404).json({ error: 'Photo not found.' });
    res.json({ ok: true, pinned: result.rows[0].pinned });
  } catch (err) {
    console.error('Pin error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── PATCH /api/photos/:id/rating — admin only: set or clear a 1–10 rating ────
// Body: { rating: <number 1–10> }  or  { rating: null }  to clear
app.patch('/api/photos/:id/rating', authenticate, async (req, res) => {
  const { rating } = req.body;
  if (rating !== null && (typeof rating !== 'number' || rating < 1 || rating > 10)) {
    return res.status(400).json({ error: 'rating must be a number between 1 and 10, or null to clear.' });
  }
  try {
    const result = await pool.query(
      'UPDATE photos SET rating = $1 WHERE id = $2 RETURNING rating',
      [rating ?? null, req.params.id]
    );
    if (result.rowCount === 0) return res.status(404).json({ error: 'Photo not found.' });
    res.json({ ok: true, rating: result.rows[0].rating });
  } catch (err) {
    console.error('Rating error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── Claude proxy — public (rate-limited) / admin (unlimited) ─────────────────
// ── Daily usage tracking + spending caps ──────────────────────────────────────
// Every Anthropic / Google call is counted per UTC day in `api_usage` (survives restarts). Public (logged-out)
// traffic is capped per day; logged-in team members are never blocked, only counted.
//   PUBLIC_ANALYZE_DAILY_USD   estimated $ cap for public AI analysis       (default 2)
//   PUBLIC_ANALYZE_DAILY_CALLS hard call cap for public AI analysis         (default 100)
//   PUBLIC_ANALYZE_EST_USD     $ assumed per in-flight call while waiting   (default 0.10)
//   ANALYZE_USD_PER_MTOK_IN / _OUT   price used to estimate cost            (default 5 / 25)
//   PUBLIC_PLACES_DAILY_CALLS  cap on public Google Places/Geocoding calls  (default 1500)
//   PUBLIC_ANALYZE_MODEL       model used for public analysis               (default claude-opus-5-6)
pool.query(`
  CREATE TABLE IF NOT EXISTS api_usage (
    day           DATE   NOT NULL,
    kind          TEXT   NOT NULL,
    calls         INTEGER NOT NULL DEFAULT 0,
    input_tokens  BIGINT  NOT NULL DEFAULT 0,
    output_tokens BIGINT  NOT NULL DEFAULT 0,
    cost_usd      NUMERIC(12,4) NOT NULL DEFAULT 0,
    PRIMARY KEY (day, kind)
  )`).catch(err => console.error('api_usage init error:', err.message));
const envNum = (name, dflt) => { const n = Number(process.env[name]); return Number.isFinite(n) && n >= 0 ? n : dflt; };
const CAPS = {
  analyzeUsd:   envNum('PUBLIC_ANALYZE_DAILY_USD', 2),
  analyzeCalls: envNum('PUBLIC_ANALYZE_DAILY_CALLS', 100),
  analyzeEst:   envNum('PUBLIC_ANALYZE_EST_USD', 0.10),
  placesCalls:  envNum('PUBLIC_PLACES_DAILY_CALLS', 1500)
};
const PRICE_IN = envNum('ANALYZE_USD_PER_MTOK_IN', 5), PRICE_OUT = envNum('ANALYZE_USD_PER_MTOK_OUT', 25);
const PUBLIC_ANALYZE_MODEL = process.env.PUBLIC_ANALYZE_MODEL || 'claude-opus-5-6';
const utcDay = () => new Date().toISOString().slice(0, 10);
const usageCache = new Map();         // `${day}|${kind}` -> { calls, cost, inflight }
async function usageFor(kind) {
  const day = utcDay(), k = `${day}|${kind}`;
  for (const key of usageCache.keys()) if (!key.startsWith(day)) usageCache.delete(key);    // drop yesterday
  if (!usageCache.has(k)) {
    let row = {};
    try { row = (await pool.query('SELECT calls, cost_usd FROM api_usage WHERE day = $1 AND kind = $2', [day, kind])).rows[0] || {}; } catch (_) {}
    if (!usageCache.has(k)) usageCache.set(k, { calls: Number(row.calls) || 0, cost: Number(row.cost_usd) || 0, inflight: 0 });
  }
  return usageCache.get(k);
}
async function recordUsage(kind, { inTok = 0, outTok = 0, cost = 0 } = {}) {
  const u = await usageFor(kind); u.calls += 1; u.cost += cost;
  try {
    await pool.query(
      `INSERT INTO api_usage (day, kind, calls, input_tokens, output_tokens, cost_usd) VALUES ($1,$2,1,$3,$4,$5)
       ON CONFLICT (day, kind) DO UPDATE SET calls = api_usage.calls + 1, input_tokens = api_usage.input_tokens + $3,
         output_tokens = api_usage.output_tokens + $4, cost_usd = api_usage.cost_usd + $5`,
      [utcDay(), kind, Math.round(inTok), Math.round(outTok), cost.toFixed(4)]);
  } catch (err) { console.error('usage write failed:', err.message); }
}
const estimateCost = usage => ((usage?.input_tokens || 0) * PRICE_IN + (usage?.output_tokens || 0) * PRICE_OUT) / 1e6;

// Is the caller a logged-in team member? (valid token; team accounts must still be active)
async function isTeamRequest(req) {
  try {
    const h = req.headers['authorization'] || '';
    if (!JWT_SECRET || !h.startsWith('Bearer ')) return false;
    const payload = jwt.verify(h.slice(7), JWT_SECRET);
    if (payload.uid == null) return true;
    const u = (await pool.query('SELECT active FROM users WHERE id = $1', [payload.uid])).rows[0];
    return !!(u && u.active);
  } catch { return false; }
}
// Throttle + cap helper for the public Google endpoints. Team members bypass both.
function publicGoogleGate(limiter) {
  return async (req, res, next) => {
    if (await isTeamRequest(req)) return next();
    limiter(req, res, async () => {
      const u = await usageFor('places');
      if (u.calls >= CAPS.placesCalls) return res.status(429).json({ error: 'Daily location-lookup limit reached. Please try again tomorrow.' });
      next();
    });
  };
}

// ── POST /api/analyze ─────────────────────────────────────────────────────────
// Two kinds of caller:
//  • Logged-in team members: the original flexible request (their own prompts, bulk tools). Counted, never capped.
//  • Everyone else (the public Submit page): they send ONLY { mode, image, gps?, confirmed? }. The server picks the
//    model and builds every prompt itself from prompts.js, so the endpoint can't be used as a general-purpose
//    Claude. Exactly one image is required; any client-sent model / system / messages / max_tokens is ignored
//    (requests in the old format are rejected). A daily spending cap applies to this path.
const ALLOWED_MODELS = new Set([
  'claude-opus-5-6',
]);
const MAX_TOKENS_CAP = 4096;   // covers per-photo analysis (~800) and bulk-mapping calls like style consolidation, which return one JSON entry per unique tag
const IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp']);
const MAX_IMAGE_B64 = 6_900_000;                    // ≈ 5 MB image, Anthropic's per-image limit
const B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const cleanText = (v, max) => String(v ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, max);

const analyzeGate = async (req, res, next) => {
  req.isTeam = await isTeamRequest(req);
  if (req.isTeam) return next();
  return analyzeLimit(req, res, next);               // 20 calls / 15 min / IP for the public
};

// Opus 5.6 rejects `temperature` and can't switch thinking off; it thinks adaptively (thinking tokens bill as
// output). Keep it to a minimum with low effort to cut cost/latency. Any other PUBLIC_ANALYZE_MODEL keeps temperature 0.
const modelSettings = model => model === 'claude-opus-5-6'
  ? { thinking: { type: 'adaptive' }, output_config: { effort: 'low' } }
  : { temperature: 0 };

// Validate a public request and build the Anthropic payload. Returns { error } or { payload }.
function buildPublicAnalyzePayload(body) {
  const b = body && typeof body === 'object' ? body : {};
  if (b.messages !== undefined || b.system !== undefined || b.model !== undefined) {
    return { error: 'This page is out of date. Please refresh and try again.' };
  }
  if (b.mode !== 'identify' && b.mode !== 'refine') return { error: "mode must be 'identify' or 'refine'." };
  const img = b.image;
  if (!img || typeof img !== 'object' || Array.isArray(img)) return { error: 'Exactly one image is required.' };
  if (!IMAGE_TYPES.has(img.media_type)) return { error: 'Unsupported image type.' };
  if (typeof img.data !== 'string' || img.data.length < 100 || img.data.length > MAX_IMAGE_B64 || !B64_RE.test(img.data)) {
    return { error: 'The image is missing, too large, or not valid base64.' };
  }
  let text;
  if (b.mode === 'identify') {
    let coords = null, hint = null;
    if (b.gps) {
      const lat = Number(b.gps.lat), lng = Number(b.gps.lng);
      if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return { error: 'Invalid GPS coordinates.' };
      coords = [lat, lng];
      hint = b.gps.hint ? cleanText(b.gps.hint, 200) : null;
    }
    text = ArtPrompts.buildUserPrompt(coords, hint);
  } else {
    const confirmed = {};
    const src = b.confirmed && typeof b.confirmed === 'object' ? b.confirmed : {};
    for (const [k] of ArtPrompts.REFINE_FIELDS) {
      const v = cleanText(src[k], k === 'description' ? 1500 : 200);
      if (v) confirmed[k] = v;
    }
    text = ArtPrompts.buildRefinePrompt(confirmed);
  }
  return {
    payload: {
      model: PUBLIC_ANALYZE_MODEL,
      max_tokens: MAX_TOKENS_CAP,                    // thinking tokens count against this too, so leave headroom
      ...modelSettings(PUBLIC_ANALYZE_MODEL),
      ...(b.mode === 'identify' ? { system: ArtPrompts.SYSTEM_PROMPT } : {}),
      messages: [{ role: 'user', content: [
        { type: 'image', source: { type: 'base64', media_type: img.media_type, data: img.data } },
        { type: 'text', text }
      ] }]
    }
  };
}

app.post('/api/analyze', analyzeGate, async (req, res) => {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    return res.status(500).json({
      error: { message: 'ANTHROPIC_API_KEY is not set on the server.' }
    });
  }
  const callAnthropic = payload => fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify(payload)
  });

  // ── Public caller: server-built prompt, one image, daily cap ──────────────
  if (!req.isTeam) {
    const built = buildPublicAnalyzePayload(req.body);
    if (built.error) return res.status(400).json({ error: { message: built.error } });
    const u = await usageFor('public_analyze');
    if (u.calls >= CAPS.analyzeCalls || u.cost + u.inflight * CAPS.analyzeEst >= CAPS.analyzeUsd) {
      return res.status(429).json({ error: { type: 'daily_limit', message: 'The AI has reached its daily limit for public photos. Please try again tomorrow.' } });
    }
    u.inflight += 1;
    try {
      const r = await callAnthropic(built.payload);
      const data = await r.json();
      if (r.ok) await recordUsage('public_analyze', { inTok: data.usage?.input_tokens, outTok: data.usage?.output_tokens, cost: estimateCost(data.usage) });
      // Return only what the page needs (no request ids / usage details)
      return res.status(r.status).json(r.ok ? { content: data.content, stop_reason: data.stop_reason, model: data.model } : { error: { message: data.error?.message || 'The AI request failed.' } });
    } catch (err) {
      console.error('Public analyze error:', err.message);
      return res.status(500).json({ error: { message: 'The AI request failed. Please try again.' } });
    } finally { u.inflight -= 1; }
  }

  // ── Logged-in team member: original whitelist-validated request ───────────
  // SECURITY: the Anthropic request is rebuilt from a strict whitelist of fields rather than forwarding
  // req.body, so a caller can't inflate max_tokens, inject extra messages or use other API features.
  const { model, max_tokens, temperature, system, messages } = req.body;

  if (!ALLOWED_MODELS.has(model)) {
    return res.status(400).json({ error: { message: `Model '${model}' is not permitted.` } });
  }
  if (!Array.isArray(messages) || messages.length !== 1) {
    return res.status(400).json({ error: { message: 'messages must be an array with exactly one entry.' } });
  }

  const msg = messages[0];
  if (msg.role !== 'user' || !Array.isArray(msg.content)) {
    return res.status(400).json({ error: { message: 'Invalid message structure.' } });
  }
  // Allow only image + text blocks. Reject any other content block types.
  const allowedTypes = new Set(['image', 'text']);
  for (const block of msg.content) {
    if (!allowedTypes.has(block.type)) {
      return res.status(400).json({ error: { message: `Content block type '${block.type}' is not permitted.` } });
    }
    if (block.type === 'image') {
      // Only base64-encoded images (no URL sources that could make Anthropic fetch remote URLs for us).
      if (!block.source || block.source.type !== 'base64') {
        return res.status(400).json({ error: { message: 'Only base64 image sources are permitted.' } });
      }
      if (!IMAGE_TYPES.has(block.source.media_type)) {
        return res.status(400).json({ error: { message: `Media type '${block.source.media_type}' is not permitted.` } });
      }
    }
  }

  const safePayload = {
    model,
    max_tokens: Math.min(Number(max_tokens) || MAX_TOKENS_CAP, MAX_TOKENS_CAP),
    messages: [{ role: 'user', content: msg.content }],
  };
  // Opus 5.6 rejects an explicit `temperature` outright, so only forward it when supplied.
  if (typeof temperature === 'number') {
    safePayload.temperature = Math.max(0, Math.min(1, temperature));
  }
  if (typeof system === 'string' && system.length > 0) {
    safePayload.system = system.slice(0, 4000);  // cap system prompt length
  }
  if (model === 'claude-opus-5-6') Object.assign(safePayload, modelSettings(model));

  try {
    const anthropicRes = await callAnthropic(safePayload);
    const data = await anthropicRes.json();
    if (anthropicRes.ok) recordUsage('admin_analyze', { inTok: data.usage?.input_tokens, outTok: data.usage?.output_tokens, cost: estimateCost(data.usage) });
    res.status(anthropicRes.status).json(data);
  } catch (err) {
    console.error('Proxy error:', err.message);
    res.status(500).json({ error: { message: err.message } });
  }
});

// ── POST /api/submit — public (rate-limited): submit a photo for review ───────
app.post('/api/submit', publicRateLimit(submitLimit), async (req, res) => {
  const {
    name, thumbnail,
    paintingName, artist, location, country, style, medium, period,
    confidence, description, artistHint,
    submitterName, submitterEmail, note,
    _hp, _t   // spam-protection fields
  } = req.body;

  // ── Spam protection ────────────────────────────────────────────────────────
  // Honeypot: a hidden field that only bots fill in.
  // Respond with 200 (fake success) so the bot doesn't know it was rejected.
  if (_hp) {
    console.warn('Spam blocked (honeypot):', submitterEmail || '(no email)');
    return res.json({ ok: true });
  }
  // Timing gate: real users take at least 4 seconds to read the form.
  // Allow a generous margin (3 s) in case of slow connections / fast readers.
  const MIN_MS = 3000;
  if (typeof _t === 'number' && _t < MIN_MS) {
    console.warn('Spam blocked (too fast):', _t + 'ms', submitterEmail || '(no email)');
    return res.json({ ok: true });
  }
  // ──────────────────────────────────────────────────────────────────────────

  // ── Input validation ───────────────────────────────────────────────────────
  if (!submitterName || !submitterEmail) {
    return res.status(400).json({ error: 'Name and email are required.' });
  }
  // Basic email format check
  if (typeof submitterEmail !== 'string' || !submitterEmail.includes('@') || !submitterEmail.includes('.')) {
    return res.status(400).json({ error: 'Please provide a valid email address.' });
  }
  if (!thumbnail) {
    return res.status(400).json({ error: 'Photo data is required.' });
  }
  // Thumbnail size cap: client now compresses to ≤1920 px JPEG before upload,
  // so worst-case base64 is ~2.7 MB. Cap at 3.5 MB to give a comfortable margin.
  if (typeof thumbnail !== 'string' || thumbnail.length > 3_500_000) {
    return res.status(400).json({ error: 'Thumbnail is too large. Please try a different photo.' });
  }
  // Field length caps (prevents oversized payloads that slip under the 25 MB JSON limit)
  const clean = s => (typeof s === 'string' ? s : '');
  const trunc  = (s, n) => clean(s).slice(0, n);
  const submissionId = crypto.randomUUID();

  try {
    await pool.query(
      `INSERT INTO submissions
         (id, name, thumbnail, painting_name, artist, location, country,
          style, medium, period, confidence, description, artist_hint,
          submitter_name, submitter_email, note, status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,'pending')
       ON CONFLICT (id) DO NOTHING`,
      [
         submissionId,        trunc(name, 255), thumbnail,
        trunc(paintingName, 500), trunc(artist, 300),
        trunc(location, 300),     trunc(country, 100),
        trunc(style, 200),        trunc(medium, 200),
        trunc(period, 100),       (typeof confidence === 'number' ? Math.min(Math.max(Math.round(confidence), 0), 100) : null),
        trunc(description, 5000), trunc(artistHint, 1000),
        trunc(submitterName, 200), trunc(submitterEmail, 254), trunc(note, 2000)
      ]
    );
    res.json({ ok: true });
  } catch (err) {
    console.error('Submit error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── GET /api/submissions — admin only: list pending submissions ───────────────
app.get('/api/submissions', authenticate, async (_req, res) => {
  try {
    const result = await pool.query(
      `SELECT * FROM submissions WHERE status = 'pending' ORDER BY created_at ASC`
    );
    res.json(result.rows);
  } catch (err) {
    console.error('Load submissions error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── PATCH /api/submissions/:id — admin only: approve or reject ────────────────
// Body: { action: 'approve' | 'reject' }
app.patch('/api/submissions/:id', authenticate, async (req, res) => {
  const { action } = req.body;
  if (action !== 'approve' && action !== 'reject') {
    return res.status(400).json({ error: "action must be 'approve' or 'reject'." });
  }
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(req.params.id)) {
    return res.status(400).json({ error: 'Invalid submission ID.' });
  }
  try {
    if (action === 'approve') {
      // Copy submission into photos table, then mark approved
      const sel = await pool.query('SELECT * FROM submissions WHERE id = $1', [req.params.id]);
      if (sel.rowCount === 0) return res.status(404).json({ error: 'Submission not found.' });
      const s = sel.rows[0];
      await pool.query(
        `INSERT INTO photos
           (id, name, thumbnail, painting_name, artist, location, country,
            style, medium, period, confidence, description, artist_hint,
            manually_edited, location_source, user_submitted, ai_confidence)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,FALSE,'ai',TRUE,$11)
         ON CONFLICT (id) DO NOTHING`,
        [
          s.id, s.name, s.thumbnail,
          s.painting_name, s.artist,   s.location, s.country,
          s.style,         s.medium,   s.period,   s.confidence,
          s.description,   s.artist_hint
        ]
      );
    }
    await pool.query(
      `UPDATE submissions SET status = $1 WHERE id = $2`,
      [action === 'approve' ? 'approved' : 'rejected', req.params.id]
    );
    res.json({ ok: true });
  } catch (err) {
    console.error('Review submission error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── Model-improvement helpers ────────────────────────────────────────────────
const TRACKED_FIELDS = ['paintingName', 'artist', 'location', 'country', 'style', 'medium', 'period', 'description', 'artistHint'];
function snapshotFields(d) {
  const o = {};
  for (const f of TRACKED_FIELDS) o[f] = (d && typeof d[f] === 'string') ? d[f] : '';
  // The AI's own confidence at analysis time — kept so it isn't lost when "Re-analyze with AI" or
  // the confidence slider later overwrites the live value.
  o.confidence = (d && typeof d.confidence === 'number') ? d.confidence : null;
  if (d && d.legacyBaseline) o.legacyBaseline = true;   // baseline taken from an already hand-edited photo
  return o;
}
// Loose equality used for accuracy: ignore case, accents, punctuation and spacing
function normCompare(v) {
  return String(v ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ').trim();
}
// Fields where `next` differs from `prev`; the AI value is the stored original when known.
function diffCorrections(original, prev, next) {
  const out = [];
  for (const f of TRACKED_FIELDS) {
    if ((prev[f] || '') === (next[f] || '')) continue;
    out.push({ field: f, ai: (original && original[f] !== undefined ? original[f] : prev[f]) || '', human: next[f] || '' });
  }
  return out;
}

// ── GET /health — lightweight keep-alive ping (use with UptimeRobot etc.) ─────
app.get('/health', (_req, res) => res.json({ ok: true }));

// ── GET /api/photos — public: anyone can view ─────────────────────────────────
// Metadata only: image bytes are NOT included (they made this response >150 MB).
// Images load separately from GET /api/photos/:id/thumb, which browsers cache.
// has_image / has_small / img_v let the client build cache-busting image URLs.
app.get('/api/photos', async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT id, name, painting_name, artist, location, country, style, medium, period,
              confidence, description, artist_hint, manually_edited, location_source,
              gps_lat, gps_lng, ai_model, likes, pinned, user_submitted, rating,
              elo_score, tier, created_at, verified, verified_at, prompt_version,
              added_by, edited_by, edited_at, verified_by, ai_confidence, description_rating,
              (thumbnail IS NOT NULL AND thumbnail <> '') AS has_image,
              (thumb_small IS NOT NULL)                   AS has_small,
              COALESCE(length(thumbnail), 0)              AS img_v
         FROM photos
        ORDER BY created_at DESC`
    );
    // Who added/edited/verified a photo is only shown to logged-in team members
    if (!hasValidToken(req)) {
      for (const r of result.rows) { delete r.added_by; delete r.edited_by; delete r.edited_at; delete r.verified_by; delete r.description_rating; }
    }
    res.json(result.rows);
  } catch (err) {
    console.error('Load photos error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── GET /api/photos/:id/thumb — public: the photo as a cacheable JPEG ─────────
// ?size=small returns the compact gallery thumbnail when one exists, else the full one.
// URLs carry a ?v= version, so responses can be cached by the browser "forever".
app.get('/api/photos/:id/thumb', async (req, res) => {
  try {
    const wantSmall = req.query.size === 'small';
    const result = await pool.query(
      `SELECT ${wantSmall ? 'thumb_small,' : ''} thumbnail FROM photos WHERE id = $1`,
      [req.params.id]
    );
    const row = result.rows[0];
    if (!row) return res.status(404).json({ error: 'Not found' });
    let buf = wantSmall && row.thumb_small ? row.thumb_small : null;
    if (!buf && row.thumbnail) buf = Buffer.from(row.thumbnail, 'base64');
    if (!buf || !buf.length) return res.status(404).json({ error: 'No image' });
    res.set({
      'Content-Type':  'image/jpeg',
      'Cache-Control': 'public, max-age=31536000, immutable',
      // img tags don't need CORS, but the admin "Optimize Images" tool reads these as blobs
      'Cross-Origin-Resource-Policy': 'cross-origin'
    });
    res.send(buf);
  } catch (err) {
    console.error('Load thumb error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── PUT /api/photos/:id/thumb-small — admin only: store the compact gallery thumbnail
app.put('/api/photos/:id/thumb-small', authenticate, async (req, res) => {
  const { thumbSmall } = req.body || {};
  if (typeof thumbSmall !== 'string' || !thumbSmall || thumbSmall.length > 700_000) {
    return res.status(400).json({ error: 'thumbSmall (base64 JPEG, max ~500 KB) is required.' });
  }
  try {
    const r = await pool.query(
      'UPDATE photos SET thumb_small = $1 WHERE id = $2',
      [Buffer.from(thumbSmall, 'base64'), req.params.id]
    );
    if (!r.rowCount) return res.status(404).json({ error: 'Not found' });
    res.json({ ok: true });
  } catch (err) {
    console.error('Save thumb-small error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── POST /api/photos — admin only ────────────────────────────────────────────
app.post('/api/photos', authenticate, async (req, res) => {
  const { id, name, thumbnail, thumbSmall, aiData, locationSource, gpsCoords, promptVersion } = req.body;
  const d = aiData || {};
  try {
    await pool.query(
      `INSERT INTO photos
         (id, name, thumbnail, painting_name, artist, location, country,
          style, medium, period, confidence, description, artist_hint,
          manually_edited, location_source, gps_lat, gps_lng, ai_model,
          ai_original, prompt_version, added_by, ai_confidence)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$11)
       ON CONFLICT (id) DO UPDATE SET
         painting_name   = EXCLUDED.painting_name,
         artist          = EXCLUDED.artist,
         location        = EXCLUDED.location,
         country         = EXCLUDED.country,
         style           = EXCLUDED.style,
         medium          = EXCLUDED.medium,
         period          = EXCLUDED.period,
         confidence      = EXCLUDED.confidence,
         description     = EXCLUDED.description,
         description_rating = CASE WHEN photos.description IS DISTINCT FROM EXCLUDED.description THEN NULL ELSE photos.description_rating END,
         artist_hint     = EXCLUDED.artist_hint,
         manually_edited = EXCLUDED.manually_edited,
         location_source = EXCLUDED.location_source,
         gps_lat         = EXCLUDED.gps_lat,
         gps_lng         = EXCLUDED.gps_lng,
         ai_original     = COALESCE(photos.ai_original, EXCLUDED.ai_original),
         prompt_version  = COALESCE(photos.prompt_version, EXCLUDED.prompt_version),
         added_by        = COALESCE(photos.added_by, EXCLUDED.added_by),
         ai_confidence   = COALESCE(photos.ai_confidence, EXCLUDED.ai_confidence)`,
      [
        id, name, thumbnail,
        d.paintingName || '', d.artist    || '',
        d.location     || '', d.country   || '',
        d.style        || '', d.medium    || '',
        d.period       || '', d.confidence ?? null,
        d.description  || '', d.artistHint || '',
        d.manuallyEdited || false,
        locationSource || 'ai',
        gpsCoords ? gpsCoords[0] : null,
        gpsCoords ? gpsCoords[1] : null,
        d.model || null,
        // Snapshot of what the AI said, before any human edits (used to measure accuracy)
        JSON.stringify(snapshotFields(d)),
        typeof promptVersion === 'string' ? promptVersion.slice(0, 40) : null,
        req.user.name
      ]
    );
    // Optional compact gallery thumbnail sent by the uploader
    if (typeof thumbSmall === 'string' && thumbSmall && thumbSmall.length <= 700_000) {
      await pool.query('UPDATE photos SET thumb_small = $1 WHERE id = $2', [Buffer.from(thumbSmall, 'base64'), id]);
    }
    res.json({ ok: true });
  } catch (err) {
    console.error('Save photo error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── PUT /api/photos/:id — admin only ─────────────────────────────────────────
// Besides saving the edit, this records every field the admin changed in the
// `corrections` table and (optionally) marks the photo verified/unverified.
//   body: { aiData, verified?: boolean, source?: 'edit' | 'normalize' | 'verify' }
app.put('/api/photos/:id', authenticate, async (req, res) => {
  const { aiData, verified, source } = req.body || {};
  const d = aiData || {};
  try {
    const cur = (await pool.query(
      `SELECT painting_name, artist, location, country, style, medium, period, description,
              artist_hint, ai_model, manually_edited, ai_original, prompt_version, confidence
         FROM photos WHERE id = $1`, [req.params.id])).rows[0];
    if (!cur) return res.status(404).json({ error: 'Not found' });

    const next = {
      paintingName: d.paintingName || '', artist: d.artist || '', location: d.location || '',
      country: d.country || '', style: d.style || '', medium: d.medium || '',
      period: d.period || '', description: d.description || '', artistHint: d.artistHint || ''
    };
    const prev = {
      paintingName: cur.painting_name || '', artist: cur.artist || '', location: cur.location || '',
      country: cur.country || '', style: cur.style || '', medium: cur.medium || '',
      period: cur.period || '', description: cur.description || '', artistHint: cur.artist_hint || '',
      confidence: cur.confidence ?? null          // current stored value = the AI's original, until this save
    };
    // First touch of a photo that has no stored original: its values right now become the baseline.
    // If it was hand-edited before tracking, the true AI answer is unknown, so the current values stand in
    // for it (verified unchanged = Unchanged; edited later = Corrected).
    const baseline = cur.ai_original || (cur.manually_edited ? { ...prev, legacyBaseline: true } : prev);
    // An older snapshot without confidence: fill it in now, but only if the live value is still the original
    const backfillConf = (cur.ai_original && cur.ai_original.confidence === undefined && !cur.manually_edited && typeof cur.confidence === 'number')
      ? cur.confidence : null;
    const rows = diffCorrections(baseline, prev, next);
    // A new description starts unrated; the old rating stays in description_ratings
    const descChanged = next.description.trim() !== prev.description.trim();
    const regenVersion = typeof d.descriptionPromptVersion === 'string' && d.descriptionPromptVersion
      ? d.descriptionPromptVersion.slice(0, 40) : null;
    const regenConfidence = regenVersion && Number.isFinite(d.descriptionConfidence)
      ? Math.max(0, Math.min(100, Math.round(d.descriptionConfidence))) : null;

    await pool.query(
      `UPDATE photos SET
         painting_name   = $1, artist     = $2, location  = $3,
         country         = $4, style      = $5, medium    = $6,
         period          = $7, confidence = $8, description = $9,
         artist_hint     = $10, manually_edited = $11,
         ai_original     = CASE WHEN ai_original IS NULL THEN $13::jsonb
                                WHEN $17::numeric IS NOT NULL AND NOT (ai_original ? 'confidence')
                                  THEN ai_original || jsonb_build_object('confidence', $17::numeric)
                                ELSE ai_original END,
         verified        = COALESCE($14::boolean, verified),
         verified_at     = CASE WHEN $14::boolean IS TRUE THEN NOW()
                                WHEN $14::boolean IS FALSE THEN NULL ELSE verified_at END,
         verified_by     = CASE WHEN $14::boolean IS TRUE THEN $15
                                WHEN $14::boolean IS FALSE THEN NULL ELSE verified_by END,
         edited_by       = CASE WHEN $16::boolean THEN $15 ELSE edited_by END,
         edited_at       = CASE WHEN $16::boolean THEN NOW() ELSE edited_at END,
         description_source         = CASE WHEN $18::boolean THEN $19::text ELSE description_source END,
         description_prompt_version = CASE WHEN $18::boolean THEN $20::text ELSE description_prompt_version END,
         description_confidence     = CASE WHEN $18::boolean THEN $21::int ELSE description_confidence END,
         description_rating         = CASE WHEN $18::boolean THEN NULL ELSE description_rating END,
         description_rated_by       = CASE WHEN $18::boolean THEN NULL ELSE description_rated_by END,
         description_rated_at       = CASE WHEN $18::boolean THEN NULL ELSE description_rated_at END
       WHERE id = $12`,
      [
        d.paintingName || '', d.artist   || '', d.location  || '',
        d.country      || '', d.style    || '', d.medium    || '',
        d.period       || '', d.confidence ?? null, d.description || '',
        d.artistHint   || '', d.manuallyEdited || false,
        req.params.id,
        JSON.stringify(snapshotFields(baseline)),
        typeof verified === 'boolean' ? verified : null,
        req.user.name,
        rows.length > 0 || source === 'edit',         // a real edit (not just a verify click)
        backfillConf,
        descChanged,
        regenVersion ? 'regenerated' : 'edited',
        regenVersion,
        regenConfidence
      ]
    );
    const src = ['edit', 'normalize', 'verify'].includes(source) ? source : 'edit';
    for (const r of rows) {
      await pool.query(
        `INSERT INTO corrections (photo_id, field, ai_value, human_value, model, prompt_version, source, user_name)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [req.params.id, r.field, r.ai, r.human, cur.ai_model || null, cur.prompt_version || null, src, req.user.name]
      );
    }
    res.json({ ok: true, corrections: rows.length });
  } catch (err) {
    console.error('Update photo error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── GET /api/quality — admin only: aggregated metrics on how the AI's answers fare in review ──
// Only counts and rates are returned (no photo text), for the Model Quality dashboard.
const QUALITY_FIELDS = ['paintingName', 'artist', 'style', 'period', 'location'];   // fields shown on the dashboard
const CORE_FIELDS = ['artist', 'style', 'period', 'location'];                      // "fully correct" = all of these matched
function tokenSet(v) { return new Set(normCompare(v).split(' ').filter(t => t.length > 1 && t !== 'the' && t !== 'of')); }
// Why did a value change? → 'format' | 'filled' | 'different'
function classifyCorrection(field, ai, human) {
  if (!ai || /^unknown/i.test(String(ai).trim())) return 'filled';
  if (normCompare(ai) === normCompare(human)) return 'format';
  const a = tokenSet(ai), h = tokenSet(human);
  if (a.size && h.size) {
    const inter = [...a].filter(t => h.has(t)).length;
    if (field === 'artist') {
      const suffix = ['elder', 'younger', 'jr', 'sr'].some(x => a.has(x) !== h.has(x));
      if (!suffix && inter === Math.min(a.size, h.size)) return 'format';   // e.g. "Van Gogh" → "Vincent van Gogh"
    } else { const j = inter / (a.size + h.size - inter); if (field === 'location' ? j >= 0.5 : j > 0.5) return 'format'; }    // mostly the same words
  }
  return 'different';
}
// Location grouping lives in location-type.js (shared with the website).
const { LOCATION_TYPES, classifyLocation } = require('./location-type.js');
// ── GET /api/corrections.csv ── admin: every logged correction as a CSV download ───────────────
function csvCell(v) {
  if (v === null || v === undefined) return '';
  let t = String(v);
  if (/^[=+\-@\t\r]/.test(t)) t = "'" + t;          // stop spreadsheet formula injection
  return /[",\n\r]/.test(t) ? '"' + t.replace(/"/g, '""') + '"' : t;
}
app.get('/api/corrections.csv', authenticate, async (_req, res) => {
  try {
    const iso = v => v instanceof Date ? v.toISOString() : v;
    const { rows } = await pool.query(
      `SELECT c.created_at, c.photo_id, p.painting_name, p.location AS current_location, c.field,
              c.ai_value, c.human_value, c.source, c.user_name, c.model, c.prompt_version,
              p.ai_confidence AS first_ai_confidence, COALESCE(p.verified, FALSE) AS photo_verified,
              p.description_rating, p.description_rated_by, p.description_rated_at
         FROM corrections c LEFT JOIN photos p ON p.id = c.photo_id
        ORDER BY c.created_at DESC, c.id DESC`);
    // Feedback rows: every photo with an AI description rating, one row per tracked field (AI answer vs. current value)
    const rated = (await pool.query(
      `SELECT id, painting_name, artist, location, country, style, medium, period, description, artist_hint,
              ai_original, ai_model, prompt_version, ai_confidence, COALESCE(verified, FALSE) AS verified,
              description_rating, description_rated_by, description_rated_at
         FROM photos WHERE description_rating IS NOT NULL AND NOT COALESCE(user_submitted, FALSE)
        ORDER BY description_rated_at DESC NULLS LAST`)).rows;
    const cur = { paintingName: 'painting_name', artist: 'artist', location: 'location', country: 'country', style: 'style',
                  medium: 'medium', period: 'period', description: 'description', artistHint: 'artist_hint' };
    const fb = [];
    for (const p of rated) {
      const orig = p.ai_original || {};
      for (const f of TRACKED_FIELDS) {
        const ai = orig[f] !== undefined ? orig[f] : null;
        fb.push({
          created_at: p.description_rated_at, photo_id: p.id, painting_name: p.painting_name, current_location: p.location,
          field: f, ai_value: ai, human_value: p[cur[f]] || '',
          source: 'rating', user_name: p.description_rated_by, model: p.ai_model, prompt_version: p.prompt_version,
          first_ai_confidence: p.ai_confidence, photo_verified: p.verified,
          description_rating: p.description_rating, description_rated_by: p.description_rated_by, description_rated_at: p.description_rated_at,
          row_type: 'rated photo (current vs AI)'
        });
      }
    }
    const all = rows.map(r => ({ ...r, row_type: 'correction' })).concat(fb);
    const cols = ['created_at','photo_id','painting_name','current_location','field','ai_value','human_value',
                  'source','user_name','model','prompt_version','first_ai_confidence','photo_verified',
                  'description_rating','description_rated_by','description_rated_at','row_type'];
    const csv = [cols.join(',')].concat(all.map(r => cols.map(k => csvCell(iso(r[k]))).join(','))).join('\r\n');
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="corrections-and-feedback.csv"');
    res.send('\ufeff' + csv);
  } catch (err) {
    console.error('corrections.csv error:', err.message);
    res.status(500).json({ error: 'Could not export corrections and feedback' });
  }
});

async function buildQuality(promptVersion = null) {
  try {
    const normalizeVersionSql = column => `(CASE WHEN ${column} IS NULL OR trim(${column}) = '' OR lower(trim(${column})) = 'unknown' THEN 'v1' ELSE lower(trim(${column})) END)`;
    const photoVersion = normalizeVersionSql('prompt_version');
    const ratingVersion = normalizeVersionSql('d.prompt_version');
    const correctionPhotoVersion = normalizeVersionSql('p.prompt_version');
    // Reconciliation of every photo in the gallery:
    //   gallery = community + verified + unverified
    // `legacy` = verified photos whose baseline is their values when tracking began (they were hand-edited before then).
    const rc = (await pool.query(
      `SELECT COUNT(*)::int AS gallery,
              COUNT(*) FILTER (WHERE COALESCE(user_submitted, FALSE))::int AS community,
              COUNT(*) FILTER (WHERE NOT COALESCE(user_submitted, FALSE) AND COALESCE(verified, FALSE) AND ai_original->>'legacyBaseline' = 'true')::int AS legacy,
              COUNT(*) FILTER (WHERE NOT COALESCE(user_submitted, FALSE) AND COALESCE(verified, FALSE))::int AS verified,
              COUNT(*) FILTER (WHERE NOT COALESCE(user_submitted, FALSE) AND NOT COALESCE(verified, FALSE))::int AS unverified,
              COUNT(*) FILTER (WHERE NOT COALESCE(user_submitted, FALSE) AND NOT COALESCE(verified, FALSE) AND COALESCE(manually_edited, FALSE))::int AS unverified_edited
         FROM photos
        WHERE ($1::text IS NULL OR ${photoVersion} = $1)`, [promptVersion])).rows[0] || {};
    const counts = { total: (rc.verified || 0) + (rc.unverified || 0), verified: rc.verified || 0, measurable: rc.verified || 0, legacy: rc.legacy || 0 };
    const recon = { gallery: rc.gallery || 0, community: rc.community || 0, legacy: rc.legacy || 0,
                    verified: rc.verified || 0, unverified: rc.unverified || 0, unverifiedEdited: rc.unverified_edited || 0 };

    // Accuracy: compare the AI's original answer to the final (verified) value
    const rows = (await pool.query(
      `SELECT ai_original, manually_edited, painting_name, artist, style, period, location, confidence, ai_confidence, prompt_version, verified_by
         FROM photos
        WHERE verified AND NOT COALESCE(user_submitted, FALSE)
          AND ($1::text IS NULL OR ${photoVersion} = $1)`, [promptVersion])).rows;
    const versionRows = (await pool.query(
      `SELECT DISTINCT ${photoVersion} AS version
         FROM photos
        WHERE NOT COALESCE(user_submitted, FALSE)
        ORDER BY version`)).rows;
    const col = { paintingName: 'painting_name', artist: 'artist', style: 'style', period: 'period', location: 'location' };
    const fields = {}, ver = {};
    const conf = { low: { n: 0, ok: 0 }, mid: { n: 0, ok: 0 }, high: { n: 0, ok: 0 } };
    let fullyRight = 0, confFallback = 0;
    const locTypes = Object.fromEntries(LOCATION_TYPES.map(k => [k, { type: k, verified: 0, unchanged: 0, corrected: 0 }]));
    // Per person, counted in PHOTOS so the numbers tie out:  verified = unchanged + corrected.
    //   unchanged = verified photos where the AI's artist, style, period and location were all kept
    //   corrected = verified photos where at least one of them was changed
    // Photos hand-edited before tracking use their values at that time as the baseline (see the startup migration).
    // Work with no username recorded (done before accounts existed) counts as the main admin;
    // '__normalize' = the Normalize tools (photos they changed).
    const people = {};
    const person = k => {
      if (k === '__earlier') k = 'admin';
      return (people[k] = people[k] || { key: k, verified: 0, unchanged: 0, corrected: 0 });
    };
    for (const f of QUALITY_FIELDS) fields[f] = { checked: 0, matched: 0, corrected: 0, rate: null };
    for (const r of rows) {
      let all = true;
      const pk = person(r.verified_by || '__earlier');
      pk.verified++;
      for (const f of QUALITY_FIELDS) {
        const a = (r.ai_original || {})[f];
        if (a === undefined) continue;
        const ok = normCompare(a) === normCompare(r[col[f]]);
        fields[f].checked++; if (ok) fields[f].matched++;
        if (!ok) fields[f].corrected++;
        if (!ok && CORE_FIELDS.includes(f)) all = false;
      }
      if (all) fullyRight++;
      if (all) pk.unchanged++; else pk.corrected++;
      // Every photo so far was made with the first prompt, so unlabeled ones count as Version 1
      const k = !r.prompt_version || String(r.prompt_version).trim().toLowerCase() === 'unknown' ? 'v1' : String(r.prompt_version).trim().toLowerCase();
      ver[k] = ver[k] || { version: k, photos: 0, fullyRight: 0 };
      ver[k].photos++; if (all) ver[k].fullyRight++;
      const lt = locTypes[classifyLocation(r.location)];      // by the photo's final (verified) location
      lt.verified++; if (all) lt.unchanged++; else lt.corrected++;
      // The AI's FIRST confidence score (saved once; edits and "Re-analyze with AI" never change it).
      // Compared with whether every scored field (artist, style, period, location) was kept.
      const cv = typeof r.ai_confidence === 'number' ? r.ai_confidence : null;
      if (cv == null && typeof r.confidence === 'number') confFallback++;      // should be none after the baseline runs
      const cvUse = cv ?? (typeof r.confidence === 'number' ? r.confidence : null);
      if (cvUse != null) {
        const b = cvUse >= 80 ? conf.high : cvUse >= 55 ? conf.mid : conf.low;
        b.n++; if (all) b.ok++;
      }
    }
    for (const f of QUALITY_FIELDS) fields[f].rate = fields[f].checked ? fields[f].matched / fields[f].checked : null;

    // Corrections: aggregated by field, type, source and week
    const cor = (await pool.query(
      `SELECT c.field, c.ai_value, c.human_value, c.source, c.user_name
         FROM corrections c LEFT JOIN photos p ON p.id = c.photo_id
        WHERE c.source IN ('edit','normalize') AND c.field = ANY($1) AND c.ai_value IS DISTINCT FROM c.human_value
          AND ($2::text IS NULL OR ${correctionPhotoVersion} = $2)`,
      [QUALITY_FIELDS, promptVersion])).rows;
    const byField = {}, byType = { format: 0, filled: 0, different: 0 }, typeByField = {};
    for (const c of cor) {
      const t = classifyCorrection(c.field, c.ai_value, c.human_value);
      byField[c.field] = (byField[c.field] || 0) + 1;
      byType[t]++;
      typeByField[c.field] = typeByField[c.field] || { format: 0, filled: 0, different: 0 };
      typeByField[c.field][t]++;
    }

    // Photos changed by the Normalize tools
    const norm = (await pool.query(
      `SELECT COUNT(DISTINCT photo_id)::int AS n FROM corrections
         WHERE source = 'normalize' AND field = ANY($1) AND ai_value IS DISTINCT FROM human_value
           AND ($2::text IS NULL OR photo_id IN (
             SELECT id FROM photos
              WHERE ${photoVersion} = $2
           ))`, [QUALITY_FIELDS, promptVersion])).rows[0];
    if (norm && norm.n) person('__normalize').corrected = norm.n;
    // AI description quality, from the rating history. `original` = the AI's first text, `regenerated` = Re-analyze output
    // saved unchanged; hand-edited text is left out. Ratings stay counted after the description is later changed.
    const blank = () => ({ n: 0, good: 0, ok: 0, bad: 0 });
    const bands = () => ({ low: blank(), mid: blank(), high: blank() });
    const dq = { total: blank(), byConfidence: bands(), byRegenConfidence: bands(), byVersion: {}, byRegenVersion: {} };
    const dqRows = (await pool.query(
      `SELECT d.rating AS r, d.source, d.prompt_version, d.confidence AS regen_confidence, p.ai_confidence, p.confidence
         FROM description_ratings d JOIN photos p ON p.id = d.photo_id
        WHERE d.source IN ('original', 'regenerated') AND NOT COALESCE(p.user_submitted, FALSE)
          AND ($1::text IS NULL OR d.source = 'regenerated'
            OR ${ratingVersion} = $1)`,
      [promptVersion])).rows;
    for (const r of dqRows) {
      if (!['good', 'ok', 'bad'].includes(r.r)) continue;
      const vk = !r.prompt_version || String(r.prompt_version).trim().toLowerCase() === 'unknown' ? 'v1' : String(r.prompt_version).trim().toLowerCase();
      const versions = r.source === 'original' ? dq.byVersion : dq.byRegenVersion;
      const buckets = [versions[vk] = versions[vk] || { version: vk, ...blank() }];
      if (r.source === 'original') buckets.push(dq.total);
      // original text is grouped by the AI's first score; regenerated text by the score that came with it
      const cv = r.source === 'regenerated' ? r.regen_confidence
        : typeof r.ai_confidence === 'number' ? r.ai_confidence : (typeof r.confidence === 'number' ? r.confidence : null);
      const byConf = r.source === 'original' ? dq.byConfidence : dq.byRegenConfidence;
      if (typeof cv === 'number') buckets.push(cv >= 80 ? byConf.high : cv >= 55 ? byConf.mid : byConf.low);
      for (const b of buckets) { b.n++; b[r.r]++; }
    }
    const sorted = o => Object.values(o).sort((x, y) => String(x.version).localeCompare(String(y.version), undefined, { numeric: true }));
    const descriptionQuality = {
      total: dq.total, byConfidence: dq.byConfidence, byRegenConfidence: dq.byRegenConfidence, byVersion: sorted(dq.byVersion), byRegenVersion: sorted(dq.byRegenVersion)
    };
    const roles = {};
    (await pool.query('SELECT username, role FROM users')).rows.forEach(u => { roles[u.username] = u.role; });
    roles.admin = 'superadmin';                                  // the main admin login
    const byUser = Object.values(people).map(p => ({
      ...p, role: roles[p.key] || null,
      accuracy: p.verified ? p.unchanged / p.verified : null
    }));

    return ({
      ...counts, recon, fields, fullyRight,
      correctionTotal: cor.length, descriptionQuality, byField, byType, byUser, byLocationType: LOCATION_TYPES.map(k => locTypes[k]), typeByField, confidence: conf, confidenceFallback: confFallback,
      promptVersions: versionRows.map(r => r.version).sort((x, y) => String(x).localeCompare(String(y), undefined, { numeric: true })),
      byVersion: Object.values(ver).sort((x, y) => String(x.version).localeCompare(String(y.version), undefined, { numeric: true }))
    });
  } catch (err) {
    console.error('Quality error:', err.message);
    throw err;
  }
}

// Admin: the full dashboard data (includes each reviewer's username and role)
function parseQualityVersion(req, res) {
  const raw = req.query.version;
  if (raw === undefined || raw === 'all') return null;
  if (typeof raw !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,39}$/i.test(raw)) {
    res.status(400).json({ error: 'Invalid prompt version.' });
    return undefined;
  }
  return raw.toLowerCase();
}

app.get('/api/quality', authenticate, async (req, res) => {
  const promptVersion = parseQualityVersion(req, res);
  if (promptVersion === undefined) return;
  try { res.json(await buildQuality(promptVersion)); }
  catch (err) { res.status(500).json({ error: err.message }); }
});

// Public: numbers only. An explicit allow-list of aggregate counts — no usernames, photo ids, titles,
// artists, locations, images or any row-level data. Only admin and muse are named; other reviewers are combined.
function publicQuality(q) {
  // admin and muse stay broken out; every other reviewer is combined so no other usernames are shown
  const SHOWN = ['admin', 'muse'];
  const mk = (key, list, role) => {
    const verified = list.reduce((a, p) => a + (p.verified || 0), 0);
    const unchanged = list.reduce((a, p) => a + (p.unchanged || 0), 0);
    const corrected = list.reduce((a, p) => a + (p.corrected || 0), 0);
    return { key, role, verified, unchanged, corrected, accuracy: verified ? unchanged / verified : null };
  };
  const people = (q.byUser || []).filter(p => p.key !== '__normalize');
  const byUser = [];
  for (const k of SHOWN) {
    const p = people.filter(x => x.key === k);
    if (p.length) byUser.push(mk(k, p, k === 'admin' ? 'superadmin' : (p[0].role || 'editor')));
  }
  const others = people.filter(p => !SHOWN.includes(p.key));
  if (others.some(p => p.verified || p.corrected)) byUser.push(mk('__others', others, null));
  const norm = (q.byUser || []).find(p => p.key === '__normalize');
  if (norm && norm.corrected) byUser.push({ key: '__normalize', corrected: norm.corrected });
  const num = v => (typeof v === 'number' && isFinite(v) ? v : 0);
  const r = q.recon || {};
  return {
    total: num(q.total), verified: num(q.verified), measurable: num(q.measurable), legacy: num(q.legacy),
    recon: { gallery: num(r.gallery), community: num(r.community), legacy: num(r.legacy), verified: num(r.verified),
             unverified: num(r.unverified), unverifiedEdited: num(r.unverifiedEdited) },
    fields: Object.fromEntries(Object.entries(q.fields || {}).map(([k, v]) => [k, { checked: num(v.checked), matched: num(v.matched), corrected: num(v.corrected), rate: v.rate }])),
    fullyRight: num(q.fullyRight), correctionTotal: num(q.correctionTotal),
    byField: q.byField || {}, byType: q.byType || {}, typeByField: q.typeByField || {},
    byLocationType: (q.byLocationType || []).map(l => ({ type: l.type, verified: num(l.verified), unchanged: num(l.unchanged), corrected: num(l.corrected) })),
    confidence: q.confidence || {}, confidenceFallback: num(q.confidenceFallback),
    byVersion: (q.byVersion || []).map(v => ({ version: v.version, photos: num(v.photos), fullyRight: num(v.fullyRight) })),
    promptVersions: (q.promptVersions || []).filter(v => /^[a-z0-9][a-z0-9._-]{0,39}$/i.test(String(v))),
    descriptionQuality: (() => {
      const d = q.descriptionQuality || {}, one = o => ({ n: num(o && o.n), good: num(o && o.good), ok: num(o && o.ok), bad: num(o && o.bad) });
      const bands = b => ({ low: one(b && b.low), mid: one(b && b.mid), high: one(b && b.high) });
      return {
        total: one(d.total),
        byConfidence: bands(d.byConfidence),
        byRegenConfidence: bands(d.byRegenConfidence),
        byVersion: (d.byVersion || []).map(v => ({ version: v.version, ...one(v) })),
        byRegenVersion: (d.byRegenVersion || []).map(v => ({ version: v.version, ...one(v) }))
      };
    })(),
    byUser
  };
}
const publicQualityLimit = rateLimit({ windowMs: 60 * 1000, max: 30, standardHeaders: true, legacyHeaders: false, message: { error: 'Too many requests.' } });
const publicQualityCache = new Map();
app.get('/api/quality/public', publicQualityLimit, async (req, res) => {
  const promptVersion = parseQualityVersion(req, res);
  if (promptVersion === undefined) return;
  try {
    for (const [key, entry] of publicQualityCache) {
      if (Date.now() - entry.at > 5 * 60 * 1000) publicQualityCache.delete(key);
    }
    const cacheKey = promptVersion || 'all';
    const cached = publicQualityCache.get(cacheKey);
    if (!cached || Date.now() - cached.at > 5 * 60 * 1000) {      // recompute at most every 5 minutes
      publicQualityCache.set(cacheKey, { at: Date.now(), data: publicQuality(await buildQuality(promptVersion)) });
    }
    res.set('Cache-Control', 'public, max-age=300');
    res.json(publicQualityCache.get(cacheKey).data);
  } catch (err) {
    res.status(500).json({ error: 'Could not load model quality.' });
  }
});

const qualityDrillLimit = rateLimit({ windowMs: 60 * 1000, max: 30, standardHeaders: true, legacyHeaders: false, message: { error: 'Too many requests.' } });
app.get('/api/quality/reviews', qualityDrillLimit, (req, res, next) => {
  if (req.query.browse === 'all') return authenticate(req, res, next);
  next();
}, async (req, res) => {
  const promptVersion = parseQualityVersion(req, res);
  if (promptVersion === undefined) return;
  const allowedFields = { paintingName: 'painting_name', artist: 'artist', style: 'style', period: 'period', location: 'location' };
  const { match, locationType, confidence, kind, rating, source, browse } = req.query;
  const fieldKey = req.query.field;
  const rawItemVersion = req.query.itemVersion;
  if (fieldKey !== undefined && (typeof fieldKey !== 'string' || !Object.hasOwn(allowedFields, fieldKey))) return res.status(400).json({ error: 'Invalid field.' });
  if (rawItemVersion !== undefined && (typeof rawItemVersion !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,39}$/i.test(rawItemVersion))) {
    return res.status(400).json({ error: 'Invalid prompt version.' });
  }
  if (match !== undefined && (typeof match !== 'string' || !['matched', 'corrected'].includes(match))) return res.status(400).json({ error: 'Invalid match filter.' });
  if (locationType !== undefined && (typeof locationType !== 'string' || !LOCATION_TYPES.includes(locationType))) return res.status(400).json({ error: 'Invalid location type.' });
  if (confidence !== undefined && (typeof confidence !== 'string' || !['low', 'mid', 'high'].includes(confidence))) return res.status(400).json({ error: 'Invalid confidence band.' });
  if (kind !== undefined && (typeof kind !== 'string' || kind !== 'description')) return res.status(400).json({ error: 'Invalid review type.' });
  if (rating !== undefined && (typeof rating !== 'string' || !['good', 'ok', 'bad'].includes(rating))) return res.status(400).json({ error: 'Invalid description rating.' });
  if (source !== undefined && (typeof source !== 'string' || !['original', 'regenerated'].includes(source))) return res.status(400).json({ error: 'Invalid description source.' });
  if (browse !== undefined && browse !== 'all') return res.status(400).json({ error: 'Invalid browse mode.' });
  const limit = Math.min(50, Math.max(1, Number.parseInt(req.query.limit, 10) || 20));
  const offset = Math.max(0, Math.min(100000, Number.parseInt(req.query.offset, 10) || 0));
  const normalizeVersionSql = column => `(CASE WHEN ${column} IS NULL OR trim(${column}) = '' OR lower(trim(${column})) = 'unknown' THEN 'v1' ELSE lower(trim(${column})) END)`;
  const photoVersion = normalizeVersionSql('p.prompt_version');
  const ratingVersion = normalizeVersionSql('d.prompt_version');
  try {
    if (kind === 'description') {
      const filters = [`d.source IN ('original', 'regenerated')`, `NOT COALESCE(p.user_submitted, FALSE)`];
      const params = [];
      const add = value => { params.push(value); return `$${params.length}`; };
      if (rating) filters.push(`d.rating = ${add(rating)}`);
      if (source) filters.push(`d.source = ${add(source)}`);
      if (rawItemVersion) {
        filters.push(`${ratingVersion} = ${add(rawItemVersion.toLowerCase())}`);
      } else if (promptVersion) {
        const versionParam = add(promptVersion);
        filters.push(`(d.source = 'regenerated' OR ${ratingVersion} = ${versionParam})`);
      }
      const where = filters.join(' AND ');
      const count = await pool.query(
        `SELECT COUNT(*)::int AS total FROM description_ratings d JOIN photos p ON p.id = d.photo_id WHERE ${where}`, params);
      const pageParams = [...params, limit, offset];
      const result = await pool.query(
        `SELECT d.photo_id, p.painting_name, p.location, d.rating, d.description, d.source,
                d.prompt_version AS rating_prompt_version, d.confidence AS rating_confidence,
                p.ai_confidence, p.confidence AS current_confidence,
                p.verified, p.verified_by, p.verified_at, (p.thumbnail IS NOT NULL AND p.thumbnail <> '') AS has_image
           FROM description_ratings d JOIN photos p ON p.id = d.photo_id
          WHERE ${where}
          ORDER BY d.created_at DESC, d.id DESC
          LIMIT $${params.length + 1} OFFSET $${params.length + 2}`, pageParams);
      const items = result.rows.map(row => ({
        photoId: row.photo_id, title: row.painting_name || 'Untitled artwork', location: row.location || '',
        rating: row.rating, description: String(row.description || '').slice(0, 1000), source: row.source,
        promptVersion: row.rating_prompt_version || 'v1',
        confidence: row.source === 'regenerated' ? row.rating_confidence : (row.ai_confidence ?? row.current_confidence),
        reviewer: row.verified_by === 'muse' ? 'Agent review' : row.verified_by ? 'Human review' : 'Review recorded',
        verified: !!row.verified, verifiedAt: row.verified_at, hasImage: !!row.has_image
      }));
      res.set('Cache-Control', 'private, no-store');
      return res.json({ items, total: count.rows[0].total, offset, limit });
    }

    const confidenceSql = `COALESCE(p.ai_confidence, p.confidence)`;
    const filters = [`COALESCE(p.verified, FALSE)`, `NOT COALESCE(p.user_submitted, FALSE)`];
    const params = [];
    const add = value => { params.push(value); return `$${params.length}`; };
    if (promptVersion) filters.push(`${photoVersion} = ${add(promptVersion)}`);
    if (confidence === 'low') filters.push(`${confidenceSql} < 55`);
    if (confidence === 'mid') filters.push(`${confidenceSql} >= 55 AND ${confidenceSql} < 80`);
    if (confidence === 'high') filters.push(`${confidenceSql} >= 80`);
    const result = await pool.query(
      `SELECT p.id, p.painting_name, p.artist, p.style, p.period, p.location,
              p.ai_original, p.ai_confidence, p.confidence, p.prompt_version,
              p.verified_by, p.verified_at, (p.thumbnail IS NOT NULL AND p.thumbnail <> '') AS has_image
         FROM photos p
        WHERE ${filters.join(' AND ')}
        ORDER BY p.verified_at DESC NULLS LAST, p.id`, params);
    const field = allowedFields[fieldKey];
    const items = result.rows.map(row => {
      const original = row.ai_original && typeof row.ai_original === 'object' ? row.ai_original : {};
      const current = {
        paintingName: row.painting_name, artist: row.artist, style: row.style, period: row.period, location: row.location
      };
      const matches = {};
      for (const [key, column] of Object.entries(allowedFields)) {
        matches[key] = Object.hasOwn(original, key) ? normCompare(original[key]) === normCompare(row[column]) : null;
      }
      const legacyBaseline = !!original.legacyBaseline;
      return {
        photoId: row.id, title: row.painting_name || 'Untitled artwork', location: row.location || '',
        original: Object.fromEntries(Object.keys(allowedFields).map(key => [key, Object.hasOwn(original, key) ? original[key] : null])),
        current, matches, fullyCorrect: CORE_FIELDS.every(key => matches[key] !== false),
        legacyBaseline, confidence: row.ai_confidence ?? row.confidence,
        promptVersion: row.prompt_version || 'v1',
        reviewer: row.verified_by === 'muse' ? 'Agent review' : row.verified_by ? 'Human review' : 'Review recorded',
        verifiedAt: row.verified_at, hasImage: !!row.has_image
      };
    }).filter(row => {
      if (locationType && classifyLocation(row.location) !== locationType) return false;
      if (field && row.matches[fieldKey] === null) return false;
      if (field && match === 'matched' && !row.matches[fieldKey]) return false;
      if (field && match === 'corrected' && row.matches[fieldKey]) return false;
      if (match && !field && match === 'matched' && !row.fullyCorrect) return false;
      if (match && !field && match === 'corrected' && row.fullyCorrect) return false;
      return true;
    });
    res.set('Cache-Control', 'private, no-store');
    res.json({ items: items.slice(offset, offset + limit), total: items.length, offset, limit });
  } catch (err) {
    console.error('Quality review drill-down error:', err.message);
    res.status(500).json({ error: 'Could not load review examples.' });
  }
});

// ── DELETE /api/photos/:id — admin only ──────────────────────────────────────
app.delete('/api/photos/:id', authenticate, requireSuper, async (req, res) => {
  try {
    await pool.query('DELETE FROM photos WHERE id = $1', [req.params.id]);
    res.json({ ok: true });
  } catch (err) {
    console.error('Delete photo error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── DELETE /api/photos — admin only ──────────────────────────────────────────
app.delete('/api/photos', authenticate, requireSuper, async (_req, res) => {
  try {
    await pool.query('DELETE FROM photos');
    res.json({ ok: true });
  } catch (err) {
    console.error('Clear photos error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── GET /api/posts — public: list all published posts ────────────────────────
app.get('/api/posts', async (_req, res) => {
  try {
    const result = await pool.query(
      'SELECT id, title, slug, excerpt, published, created_at, updated_at FROM posts WHERE published = TRUE ORDER BY sort_order ASC NULLS LAST, created_at DESC'
    );
    res.json(result.rows);
  } catch (err) {
    console.error('Load posts error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── GET /api/posts/all — admin only: list all posts including drafts ──────────
app.get('/api/posts/all', authenticate, async (_req, res) => {
  try {
    const result = await pool.query(
      'SELECT id, title, slug, excerpt, published, created_at, updated_at FROM posts ORDER BY sort_order ASC NULLS LAST, created_at DESC'
    );
    res.json(result.rows);
  } catch (err) {
    console.error('Load all posts error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── PUT /api/posts/reorder — admin only: save a manual post order ─────────────
// Body: { ids: [postId, ...] } — the full list in the desired order. Must be declared before /api/posts/:id.
app.put('/api/posts/reorder', authenticate, async (req, res) => {
  const ids = req.body && req.body.ids;
  if (!Array.isArray(ids) || !ids.length || ids.some(i => typeof i !== 'string') || new Set(ids).size !== ids.length) {
    return res.status(400).json({ error: 'ids must be a non-empty array of unique post ids.' });
  }
  try {
    await pool.query(
      `UPDATE posts SET sort_order = o.ord
       FROM unnest($1::text[]) WITH ORDINALITY AS o(id, ord)
       WHERE posts.id = o.id`,
      [ids]
    );
    res.json({ ok: true });
  } catch (err) {
    console.error('Reorder posts error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── GET /api/posts/:id — public: single post with full content ────────────────
app.get('/api/posts/:id', async (req, res) => {
  try {
    const result = await pool.query(
      'SELECT * FROM posts WHERE id = $1',
      [req.params.id]
    );
    if (result.rowCount === 0) return res.status(404).json({ error: 'Post not found.' });
    const post = result.rows[0];
    // Only return unpublished posts to admins
    if (!post.published) {
      const header = req.headers['authorization'] || '';
      const token  = header.startsWith('Bearer ') ? header.slice(7) : null;
      if (!token) return res.status(404).json({ error: 'Post not found.' });
      try { jwt.verify(token, JWT_SECRET); } catch { return res.status(404).json({ error: 'Post not found.' }); }
    }
    res.json(post);
  } catch (err) {
    console.error('Get post error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── POST /api/posts — admin only: create post ────────────────────────────────
app.post('/api/posts', authenticate, async (req, res) => {
  const { id, title, slug, content, excerpt, published } = req.body;
  try {
    await pool.query(
      `INSERT INTO posts (id, title, slug, content, excerpt, published)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (id) DO UPDATE SET
         title = EXCLUDED.title, slug = EXCLUDED.slug,
         content = EXCLUDED.content, excerpt = EXCLUDED.excerpt,
         published = EXCLUDED.published, updated_at = NOW()`,
      [id, title || '', slug || '', content || '', excerpt || '', published !== false]
    );
    res.json({ ok: true });
  } catch (err) {
    console.error('Create post error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── PUT /api/posts/:id — admin only: update post ─────────────────────────────
app.put('/api/posts/:id', authenticate, async (req, res) => {
  const { title, slug, content, excerpt, published } = req.body;
  try {
    const result = await pool.query(
      `UPDATE posts SET
         title = $1, slug = $2, content = $3, excerpt = $4,
         published = $5, updated_at = NOW()
       WHERE id = $6`,
      [title || '', slug || '', content || '', excerpt || '', published !== false, req.params.id]
    );
    if (result.rowCount === 0) return res.status(404).json({ error: 'Post not found.' });
    res.json({ ok: true });
  } catch (err) {
    console.error('Update post error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── DELETE /api/posts/:id — admin only ───────────────────────────────────────
app.delete('/api/posts/:id', authenticate, requireSuper, async (req, res) => {
  try {
    await pool.query('DELETE FROM posts WHERE id = $1', [req.params.id]);
    res.json({ ok: true });
  } catch (err) {
    console.error('Delete post error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── Shared: ELO → 1–10 rating clamped to tier range ──────────────────────────
// Tier bounds:  dislike → 1.0–3.9 | okay → 4.0–6.9 | like → 7.0–10.0
// ELO 1500 (fresh tier assignment) maps to the midpoint of each range.
// ELO walks up/down from there via within-tier comparisons (K=32).
const TIER_BOUNDS = { dislike: [1.0, 3.9], okay: [4.0, 6.9], like: [7.0, 10.0] };
function eloToRating(elo, tier) {
  const [min, max] = TIER_BOUNDS[tier] || [1.0, 10.0];
  // map elo 1200–1800 → 0–1, then scale to [min, max]
  const t = Math.max(0, Math.min(1, (elo - 1200) / 600));
  return Math.round((min + t * (max - min)) * 10) / 10;
}

// ── GET /api/triage/next — admin only: next untriaged photo ──────────────────
// Returns one photo that hasn't been assigned a tier yet, plus progress stats.
app.get('/api/triage/next', authenticate, async (_req, res) => {
  try {
    const photoRes = await pool.query(`
      SELECT id, thumbnail, painting_name, artist, location, style, elo_score
        FROM photos
       WHERE tier IS NULL
       ORDER BY created_at ASC
       LIMIT 1
    `);

    const totalRes     = await pool.query(`SELECT COUNT(*) AS n FROM photos`);
    const untrigedRes  = await pool.query(`SELECT COUNT(*) AS n FROM photos WHERE tier IS NULL`);
    const total        = parseInt(totalRes.rows[0].n, 10);
    const untriaged    = parseInt(untrigedRes.rows[0].n, 10);

    if (photoRes.rowCount === 0) {
      return res.json({ done: true, stats: { total, untriaged: 0, triaged: total } });
    }

    const row = photoRes.rows[0];
    res.json({
      done: false,
      photo: {
        id:        row.id,
        thumbnail: row.thumbnail,
        title:     row.painting_name,
        artist:    row.artist,
        location:  row.location,
        style:     row.style,
        elo:       row.elo_score
      },
      stats: { total, untriaged, triaged: total - untriaged }
    });
  } catch (err) {
    console.error('Triage next error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── PATCH /api/photos/:id/tier — admin only: assign a tier ───────────────────
// Body: { tier: 'like' | 'okay' | 'dislike' }
// Resets elo_score to 1500 (neutral start within the tier) and recalculates rating.
app.patch('/api/photos/:id/tier', authenticate, async (req, res) => {
  const { tier } = req.body;
  if (!['like', 'okay', 'dislike'].includes(tier)) {
    return res.status(400).json({ error: "tier must be 'like', 'okay', or 'dislike'." });
  }
  const freshElo = 1500;
  const rating   = eloToRating(freshElo, tier);
  try {
    const result = await pool.query(
      'UPDATE photos SET tier = $1, elo_score = $2, rating = $3 WHERE id = $4 RETURNING tier, elo_score, rating',
      [tier, freshElo, rating, req.params.id]
    );
    if (result.rowCount === 0) return res.status(404).json({ error: 'Photo not found.' });
    res.json({ ok: true, tier, elo: freshElo, rating });
  } catch (err) {
    console.error('Tier error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── GET /api/triage/placement-opponents?photoId=X ────────────────────────────
// After a photo is triaged, returns up to 3 photos from the same tier to do
// immediate placement comparisons against. Picks photos spread across the ELO
// range (min / median / max) so the new photo gets bracketed quickly.
// Skips pairs already compared so re-triaging is safe.
app.get('/api/triage/placement-opponents', authenticate, async (req, res) => {
  const { photoId } = req.query;
  if (!photoId) return res.status(400).json({ error: 'photoId required' });

  try {
    // Get the tier of the newly-triaged photo
    const tierRes = await pool.query('SELECT tier FROM photos WHERE id = $1', [photoId]);
    if (tierRes.rowCount === 0) return res.status(404).json({ error: 'Photo not found.' });
    const tier = tierRes.rows[0].tier;
    if (!tier) return res.json({ opponents: [] });

    // All other tiered photos in the same bucket that haven't been compared yet
    const oppsRes = await pool.query(`
      SELECT id, thumbnail, painting_name AS title, artist, location, style, elo_score AS elo
        FROM photos
       WHERE tier = $1
         AND id != $2
         AND NOT EXISTS (
               SELECT 1 FROM comparisons c
                WHERE (c.photo_a_id = $2 AND c.photo_b_id = photos.id)
                   OR (c.photo_a_id = photos.id AND c.photo_b_id = $2)
             )
       ORDER BY elo_score ASC
    `, [tier, photoId]);

    const all = oppsRes.rows;
    if (all.length === 0) return res.json({ opponents: [] });

    // Pick up to 3 spread evenly across the ELO range: first, middle, last
    let picks = [];
    if (all.length === 1) {
      picks = [all[0]];
    } else if (all.length === 2) {
      picks = [all[0], all[all.length - 1]];
    } else {
      const mid = Math.floor((all.length - 1) / 2);
      picks = [all[0], all[mid], all[all.length - 1]];
    }

    res.json({ opponents: picks });
  } catch (err) {
    console.error('Placement opponents error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── GET /api/compare/next — admin only: next uncompared pair ─────────────────
// Returns two photos whose ELO scores are closest and haven't been compared yet.
// Also returns a "stats" object so the client can show progress.
app.get('/api/compare/next', authenticate, async (_req, res) => {
  try {
    // Find the pair with the smallest ELO gap that hasn't been compared yet.
    // We canonicalise the pair so a.id < b.id, matching the insert convention.
    const pairRes = await pool.query(`
      SELECT a.id          AS a_id,
             a.thumbnail   AS a_thumb,
             a.painting_name AS a_title,
             a.artist      AS a_artist,
             a.location    AS a_location,
             a.style       AS a_style,
             a.elo_score   AS a_elo,
             a.tier        AS a_tier,
             b.id          AS b_id,
             b.thumbnail   AS b_thumb,
             b.painting_name AS b_title,
             b.artist      AS b_artist,
             b.location    AS b_location,
             b.style       AS b_style,
             b.elo_score   AS b_elo,
             b.tier        AS b_tier
        FROM photos a
        JOIN photos b ON a.id < b.id
       WHERE a.tier IS NOT NULL
         AND a.tier = b.tier
         AND NOT EXISTS (
               SELECT 1 FROM comparisons c
                WHERE (c.photo_a_id = a.id AND c.photo_b_id = b.id)
                   OR (c.photo_a_id = b.id AND c.photo_b_id = a.id)
             )
       ORDER BY ABS(a.elo_score - b.elo_score) ASC, RANDOM()
       LIMIT 1
    `);

    if (pairRes.rowCount === 0) {
      return res.json({ done: true });
    }

    const row = pairRes.rows[0];

    // Stats: total possible pairs vs. comparisons done
    const totalRes = await pool.query(`SELECT COUNT(*) AS n FROM photos`);
    const n = parseInt(totalRes.rows[0].n, 10);
    const totalPairs = n * (n - 1) / 2;
    const doneRes = await pool.query(`SELECT COUNT(*) AS n FROM comparisons`);
    const donePairs = parseInt(doneRes.rows[0].n, 10);

    res.json({
      done: false,
      a: {
        id: row.a_id, thumbnail: row.a_thumb,
        title: row.a_title, artist: row.a_artist,
        location: row.a_location, style: row.a_style, elo: row.a_elo, tier: row.a_tier
      },
      b: {
        id: row.b_id, thumbnail: row.b_thumb,
        title: row.b_title, artist: row.b_artist,
        location: row.b_location, style: row.b_style, elo: row.b_elo, tier: row.b_tier
      },
      stats: { totalPairs, donePairs }
    });
  } catch (err) {
    console.error('Compare next error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── POST /api/compare — admin only: record a comparison result ────────────────
// Body: { photoAId, photoBId, winnerId }
//   winnerId = photoAId  → A won
//   winnerId = photoBId  → B won
//   winnerId = null      → tie / same
// Updates both photos' elo_score and derived rating, then logs the comparison.
app.post('/api/compare', authenticate, async (req, res) => {
  const { photoAId, photoBId, winnerId } = req.body;
  if (!photoAId || !photoBId) {
    return res.status(400).json({ error: 'photoAId and photoBId are required.' });
  }
  if (winnerId !== null && winnerId !== photoAId && winnerId !== photoBId) {
    return res.status(400).json({ error: 'winnerId must be photoAId, photoBId, or null.' });
  }

  try {
    // Fetch current ELO scores and tier
    const photosRes = await pool.query(
      'SELECT id, elo_score, tier FROM photos WHERE id = ANY($1)',
      [[photoAId, photoBId]]
    );
    if (photosRes.rowCount !== 2) {
      return res.status(404).json({ error: 'One or both photos not found.' });
    }

    const byId = {};
    photosRes.rows.forEach(r => { byId[r.id] = { elo: r.elo_score, tier: r.tier }; });
    const eloA  = byId[photoAId].elo;
    const eloB  = byId[photoBId].elo;
    const tierA = byId[photoAId].tier;
    const tierB = byId[photoBId].tier;

    // ELO update — K=32
    const K = 32;
    const expectedA = 1 / (1 + Math.pow(10, (eloB - eloA) / 400));
    const expectedB = 1 - expectedA;

    let scoreA, scoreB;
    if (winnerId === photoAId)    { scoreA = 1; scoreB = 0; }
    else if (winnerId === photoBId) { scoreA = 0; scoreB = 1; }
    else                          { scoreA = 0.5; scoreB = 0.5; }   // tie

    const newEloA = Math.round(eloA + K * (scoreA - expectedA));
    const newEloB = Math.round(eloB + K * (scoreB - expectedB));

    // Map ELO → rating within tier range using shared helper
    const ratingA = eloToRating(newEloA, tierA);
    const ratingB = eloToRating(newEloB, tierB);

    // Write updated scores
    await pool.query(
      'UPDATE photos SET elo_score = $1, rating = $2 WHERE id = $3',
      [newEloA, ratingA, photoAId]
    );
    await pool.query(
      'UPDATE photos SET elo_score = $1, rating = $2 WHERE id = $3',
      [newEloB, ratingB, photoBId]
    );

    // Canonicalise pair order (smaller id first) for the log
    const [canonA, canonB] = photoAId < photoBId
      ? [photoAId, photoBId]
      : [photoBId, photoAId];

    await pool.query(
      'INSERT INTO comparisons (photo_a_id, photo_b_id, winner_id) VALUES ($1, $2, $3)',
      [canonA, canonB, winnerId]
    );

    res.json({
      ok: true,
      a: { id: photoAId, elo: newEloA, rating: ratingA },
      b: { id: photoBId, elo: newEloB, rating: ratingB }
    });
  } catch (err) {
    console.error('Compare submit error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── Start ─────────────────────────────────────────────────────────────────────
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Art Photo Organizer proxy running on port ${PORT}`);
});
