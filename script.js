// ─────────────────────────────────────────────────────────────────────────────
// State
// ─────────────────────────────────────────────────────────────────────────────
let photos = [];
let submissions = [];
let currentFilter = 'artist';
let currentSort   = 'liked';
let serverUrl = '';
let analysisQueue = Promise.resolve();  // serialise API calls
let recentlyAddedIds = new Set();       // IDs of photos that finished analysis this session
let currentAllMode  = 'flat';         // 'grouped' | 'flat' — only applies when currentFilter === 'all'
let adminToken = null;  // set on successful login; null = view-only mode
const likedIds = new Set(); // track photos liked this session to prevent duplicates
const TIER_LABELS = { like: '👍 Like', okay: '😐 Okay', dislike: '👎 Dislike' };
let isLoading = true;  // true while initial DB fetch is in flight
let selectMode = false;
const selectedPhotoIds = new Set();

function authHeaders(extra) {
  const h = Object.assign({ 'content-type': 'application/json' }, extra || {});
  if (adminToken) h['Authorization'] = `Bearer ${adminToken}`;
  return h;
}

// ── Admin login UI ────────────────────────────────────────────────────────────
// True if the JWT's `exp` claim is in the past (or the token is unreadable).
function isTokenExpired(token) {
  try {
    const payload = JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
    return !payload.exp || payload.exp * 1000 <= Date.now() + 30000;
  } catch (_) { return true; }
}

// Called when the server rejects our admin token (401): log out cleanly and tell the user.
function handleSessionExpired() {
  if (!adminToken) return; // already handled
  adminToken = null;
  try { localStorage.removeItem('adminToken'); } catch (_) {}
  updateAdminUI();
  alert('Your admin session has expired, so your last change could not be saved. Please log in again and retry (re-upload the photo if it was an upload).');
}

// Any admin request the server rejects with 401 means our token is dead — log out
// cleanly instead of silently failing (covers delete, edit, pin, bulk edit, uploads…).
const _origFetch = window.fetch.bind(window);
window.fetch = async (...args) => {
  const res = await _origFetch(...args);
  const h = (args[1] && args[1].headers) || {};
  if (res.status === 401 && h['Authorization']) handleSessionExpired();
  return res;
};

function toggleAdminLogin() {
  if (adminToken) {
    // Already logged in — log out and clear persisted token
    adminToken = null;
    try { localStorage.removeItem('adminToken'); } catch (_) {}
    updateAdminUI();
  } else {
    document.getElementById('loginModalBg').classList.add('open');
    MobileUX.lockScroll('login');
    document.getElementById('adminPasswordInput').value = '';
    document.getElementById('adminUsernameInput').value = '';
    document.getElementById('loginError').style.display = 'none';
    setTimeout(() => document.getElementById('adminUsernameInput').focus(), 50);
  }
}

function closeLoginModal() {
  document.getElementById('loginModalBg').classList.remove('open');
  MobileUX.unlockScroll('login');
}

async function submitLogin() {
  const password = document.getElementById('adminPasswordInput').value;
  const errEl    = document.getElementById('loginError');
  errEl.style.display = 'none';
  try {
    const res  = await fetch(`${serverUrl}/api/login`, {
      method:  'POST',
      headers: { 'content-type': 'application/json' },
      body:    JSON.stringify({ username: document.getElementById('adminUsernameInput').value.trim(), password })
    });
    const data = await res.json();
    if (!res.ok) {
      errEl.textContent    = data.error || 'Login failed.';
      errEl.style.display  = 'block';
      return;
    }
    adminToken = data.token;
    try { localStorage.setItem('adminToken', adminToken); } catch (_) {}
    closeLoginModal();
    updateAdminUI();
    refreshTeamFields();
  } catch (err) {
    errEl.textContent   = 'Could not reach server. Check your server URL.';
    errEl.style.display = 'block';
  }
}

function toggleAdminTools() {
  const box = document.getElementById('adminTools');
  const btn = document.getElementById('adminToolsToggle');
  const open = box.classList.toggle('open');
  btn.setAttribute('aria-expanded', open ? 'true' : 'false');
}

function updateAdminUI() {
  const isAdmin = !!adminToken;

  // Show / hide admin-only controls
  document.querySelectorAll('.admin-only').forEach(el => {
    el.style.display = isAdmin ? '' : 'none';
  });
  // Show / hide delete buttons on existing cards
  document.querySelectorAll('.delete-btn').forEach(el => {
    el.dataset.adminVisible = isAdmin ? '1' : '0';
  });
  if (isAdmin) {
    loadSubmissions();
    updateLocationBanner();
  } else {
    document.getElementById('adminTools')?.classList.remove('open');
    document.getElementById('adminToolsToggle')?.setAttribute('aria-expanded', 'false');
    submissions = [];
    updateSubmissionsBadge();
    if (currentFilter === 'submissions') { currentFilter = 'all'; document.querySelector('.filter-btn').classList.add('active'); }
    const locBanner = document.getElementById('locationBanner');
    if (locBanner) locBanner.style.display = 'none';
  }
  Auth.apply();   // after the .admin-only pass above: hides super-admin-only controls from editors
  render();
}

// ── Location permission banner ─────────────────────────────────────────────
async function updateLocationBanner() {
  const banner = document.getElementById('locationBanner');
  if (!banner) return;
  if (!navigator.geolocation || !window.isSecureContext) {
    banner.style.display = 'none';
    return;
  }
  try {
    const perm = await navigator.permissions.query({ name: 'geolocation' });
    applyLocationBannerState(perm.state);
    perm.addEventListener('change', () => applyLocationBannerState(perm.state));
  } catch {
    banner.style.display = 'none'; // Permissions API unsupported — fail silently
  }
}

function applyLocationBannerState(state) {
  const banner = document.getElementById('locationBanner');
  if (!banner) return;
  banner.className = 'location-banner';
  if (state === 'granted') {
    banner.style.display = 'none';
    if (!_deviceLocationPromise) getDeviceLocation(); // pre-warm the cache
  } else if (state === 'denied') {
    banner.classList.add('state-denied');
    banner.innerHTML = `<span>🚫 Location access is blocked — GPS won't be used for museum detection.</span>
      <button class="location-banner-btn" onclick="showLocationHelp()">How to fix in Chrome</button>`;
    banner.style.display = '';
  } else {
    // 'prompt' state — not yet asked
    banner.classList.add('state-prompt');
    banner.innerHTML = `<span>📍 Enable location so GPS coordinates help identify the museum or gallery.</span>
      <button class="location-banner-btn" onclick="requestLocationFromBanner()">Enable Location</button>`;
    banner.style.display = '';
  }
}

function requestLocationFromBanner() {
  // Called directly from a click — Chrome treats this as a user gesture and
  // shows the full permission dialog rather than just the address-bar icon.
  _deviceLocationPromise   = null;
  _deviceLocationTimestamp = 0;
  getDeviceLocation().then(coords => {
    if (coords) {
      applyLocationBannerState('granted');
    } else {
      // Denied or dismissed — re-query actual state
      navigator.permissions.query({ name: 'geolocation' })
        .then(p => applyLocationBannerState(p.state))
        .catch(() => {});
    }
  });
}

function showLocationHelp() {
  const banner = document.getElementById('locationBanner');
  if (!banner) return;
  banner.className = 'location-banner state-denied';
  banner.innerHTML = `<span>Click the 🔒 lock icon in Chrome's address bar → <strong>Site settings</strong> → set <strong>Location</strong> to <em>Allow</em>, then refresh the page.</span>
    <button class="location-banner-btn" onclick="applyLocationBannerState('denied')">↩ Back</button>`;
}

// ─────────────────────────────────────────────────────────────────────────────
// Places autocomplete (location edit field)
// ─────────────────────────────────────────────────────────────────────────────
let placesDebounce = null;
let placesActiveIdx = -1;
let placesSuggestions = [];
let placesSessionToken = crypto.randomUUID ? crypto.randomUUID() : String(Math.random());

let bulkPlacesDebounce = null;
let bulkPlacesActiveIdx = -1;
let bulkPlacesSuggestions = [];
let bulkPlacesSessionToken = crypto.randomUUID ? crypto.randomUUID() : String(Math.random());

function onPlacesInput() {
  const val = document.getElementById('editLocation').value.trim();
  clearTimeout(placesDebounce);
  if (val.length < 2) { closePlacesDropdown(); return; }
  placesDebounce = setTimeout(() => fetchPlacesSuggestions(val), 300);
}

async function fetchPlacesSuggestions(input) {
  if (!serverUrl) return;
  try {
    const res  = await fetch(`${serverUrl}/api/places?input=${encodeURIComponent(input)}&sessiontoken=${encodeURIComponent(placesSessionToken)}`);
    const data = await res.json();
    placesSuggestions = data.suggestions || [];
    renderPlacesDropdown();
  } catch { closePlacesDropdown(); }
}

function renderPlacesDropdown() {
  const dropdown = document.getElementById('placesDropdown');
  if (!placesSuggestions.length) { closePlacesDropdown(); return; }
  dropdown.innerHTML = placesSuggestions.map((s, i) => {
    const pred  = s.placePrediction || {};
    const text  = pred.text?.text || '';
    const parts = text.split(',');
    const main  = parts[0] || text;
    const sub   = parts.slice(1).join(',').trim();
    return `<div class="places-option" data-idx="${i}" onmousedown="selectPlace(${i})">
      <div class="places-main">${escHtml(main)}</div>
      ${sub ? `<div class="places-sub">${escHtml(sub)}</div>` : ''}
    </div>`;
  }).join('');
  placesActiveIdx = -1;
  dropdown.classList.add('open');
}

async function selectPlace(idx) {
  const s    = placesSuggestions[idx];
  const pred = s?.placePrediction;
  if (!pred) return;

  const fullText = pred.text?.text || '';
  document.getElementById('editLocation').value = fullText;
  closePlacesDropdown();

  // Fetch place details to get country and store coords in geocache
  if (!pred.placeId) return;
  try {
    const res  = await fetch(`${serverUrl}/api/place-details?place_id=${encodeURIComponent(pred.placeId)}&sessiontoken=${encodeURIComponent(placesSessionToken)}`);
    const data = await res.json();

    // Auto-fill country from address components
    const countryComp = (data.addressComponents || []).find(c => c.types?.includes('country'));
    if (countryComp) document.getElementById('editCountry').value = countryComp.longText || '';

    // Cache coords so the map can use them without a second geocode call
    if (data.location) {
      geocodeCache[fullText] = [data.location.latitude, data.location.longitude];
    }
  } catch { /* non-critical */ }

  // Rotate session token after a complete autocomplete session
  placesSessionToken = crypto.randomUUID ? crypto.randomUUID() : String(Math.random());
}

function onPlacesKeydown(e) {
  const dropdown = document.getElementById('placesDropdown');
  const options  = dropdown.querySelectorAll('.places-option');
  if (!options.length) return;
  if (e.key === 'ArrowDown') {
    e.preventDefault();
    placesActiveIdx = Math.min(placesActiveIdx + 1, options.length - 1);
    options.forEach((o, i) => o.classList.toggle('active', i === placesActiveIdx));
  } else if (e.key === 'ArrowUp') {
    e.preventDefault();
    placesActiveIdx = Math.max(placesActiveIdx - 1, 0);
    options.forEach((o, i) => o.classList.toggle('active', i === placesActiveIdx));
  } else if (e.key === 'Enter' && placesActiveIdx >= 0) {
    e.preventDefault();
    selectPlace(placesActiveIdx);
  } else if (e.key === 'Escape') {
    closePlacesDropdown();
  }
}

function closePlacesDropdown() {
  document.getElementById('placesDropdown')?.classList.remove('open');
  placesSuggestions = [];
  placesActiveIdx   = -1;
}

// Close dropdown when clicking outside
document.addEventListener('click', e => {
  if (!e.target.closest('.places-wrap')) {
    closePlacesDropdown();
    closeBulkPlacesDropdown();
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// Bulk edit — Places autocomplete (mirrors the single-edit version)
// ─────────────────────────────────────────────────────────────────────────────
function onBulkPlacesInput() {
  const val = document.getElementById('bulkLocation').value.trim();
  clearTimeout(bulkPlacesDebounce);
  if (val.length < 2) { closeBulkPlacesDropdown(); return; }
  bulkPlacesDebounce = setTimeout(() => fetchBulkPlacesSuggestions(val), 300);
}

async function fetchBulkPlacesSuggestions(input) {
  if (!serverUrl) return;
  try {
    const res  = await fetch(`${serverUrl}/api/places?input=${encodeURIComponent(input)}&sessiontoken=${encodeURIComponent(bulkPlacesSessionToken)}`);
    const data = await res.json();
    bulkPlacesSuggestions = data.suggestions || [];
    renderBulkPlacesDropdown();
  } catch { closeBulkPlacesDropdown(); }
}

function renderBulkPlacesDropdown() {
  const dropdown = document.getElementById('bulkPlacesDropdown');
  if (!bulkPlacesSuggestions.length) { closeBulkPlacesDropdown(); return; }
  dropdown.innerHTML = bulkPlacesSuggestions.map((s, i) => {
    const pred  = s.placePrediction || {};
    const text  = pred.text?.text || '';
    const parts = text.split(',');
    const main  = parts[0] || text;
    const sub   = parts.slice(1).join(',').trim();
    return `<div class="places-option" data-idx="${i}" onmousedown="selectBulkPlace(${i})">
      <div class="places-main">${escHtml(main)}</div>
      ${sub ? `<div class="places-sub">${escHtml(sub)}</div>` : ''}
    </div>`;
  }).join('');
  bulkPlacesActiveIdx = -1;
  dropdown.classList.add('open');
}

async function selectBulkPlace(idx) {
  const s    = bulkPlacesSuggestions[idx];
  const pred = s?.placePrediction;
  if (!pred) return;

  const fullText = pred.text?.text || '';
  document.getElementById('bulkLocation').value = fullText;
  closeBulkPlacesDropdown();

  if (!pred.placeId) return;
  try {
    const res  = await fetch(`${serverUrl}/api/place-details?place_id=${encodeURIComponent(pred.placeId)}&sessiontoken=${encodeURIComponent(bulkPlacesSessionToken)}`);
    const data = await res.json();
    const countryComp = (data.addressComponents || []).find(c => c.types?.includes('country'));
    if (countryComp) document.getElementById('bulkCountry').value = countryComp.longText || '';
    if (data.location) geocodeCache[fullText] = [data.location.latitude, data.location.longitude];
  } catch { /* non-critical */ }

  bulkPlacesSessionToken = crypto.randomUUID ? crypto.randomUUID() : String(Math.random());
}

function onBulkPlacesKeydown(e) {
  const dropdown = document.getElementById('bulkPlacesDropdown');
  const options  = dropdown.querySelectorAll('.places-option');
  if (!options.length) return;
  if (e.key === 'ArrowDown') {
    e.preventDefault();
    bulkPlacesActiveIdx = Math.min(bulkPlacesActiveIdx + 1, options.length - 1);
    options.forEach((o, i) => o.classList.toggle('active', i === bulkPlacesActiveIdx));
  } else if (e.key === 'ArrowUp') {
    e.preventDefault();
    bulkPlacesActiveIdx = Math.max(bulkPlacesActiveIdx - 1, 0);
    options.forEach((o, i) => o.classList.toggle('active', i === bulkPlacesActiveIdx));
  } else if (e.key === 'Enter' && bulkPlacesActiveIdx >= 0) {
    e.preventDefault();
    selectBulkPlace(bulkPlacesActiveIdx);
  } else if (e.key === 'Escape') {
    closeBulkPlacesDropdown();
  }
}

function closeBulkPlacesDropdown() {
  document.getElementById('bulkPlacesDropdown')?.classList.remove('open');
  bulkPlacesSuggestions = [];
  bulkPlacesActiveIdx   = -1;
}

// ─────────────────────────────────────────────────────────────────────────────
// File handling
// ─────────────────────────────────────────────────────────────────────────────
function triggerUpload() {
  document.getElementById('fileInput').click();
}

function handleFiles(files) {
  // Kick off location permission request immediately — before analysis queues up.
  // The browser permission prompt fires now (while the user is still looking at
  // the UI), rather than mid-analysis. The cached promise is reused by every
  // analysePhoto() call so there is never a second permission prompt.
  // Kick off location permission request — show a brief hint so the user
  // notices the Chrome address-bar prompt before it auto-dismisses.
  if (window.isSecureContext && navigator.geolocation) {
    const qEl = document.getElementById('queueStatus');
    if (qEl && !_deviceLocationPromise) {
      qEl.textContent = '📍 Requesting location…';
      getDeviceLocation().then(coords => {
        if (qEl.textContent === '📍 Requesting location…') qEl.textContent = '';
        // Update the banner to reflect the outcome (granted → hide it, denied → show help)
        if (coords) {
          applyLocationBannerState('granted');
        } else if (navigator.permissions) {
          navigator.permissions.query({ name: 'geolocation' })
            .then(p => applyLocationBannerState(p.state)).catch(() => {});
        }
      });
    } else {
      getDeviceLocation();
    }
  }

  Array.from(files).forEach(file => {
    if (!file.type.startsWith('image/') && !/\.(heic|heif)$/i.test(file.name)) return;
    const id = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const url = URL.createObjectURL(file);
    const photo = { id, file, url, name: file.name, status: 'queue', aiData: null, error: null };
    photos.push(photo);
    enqueueAnalysis(photo);
  });
  document.getElementById('fileInput').value = '';
  render();
}

function clearAll() {
  if (!confirm('Remove all photos? This will also delete them from the database.')) return;
  fetch(`${serverUrl}/api/photos`, { method: 'DELETE', headers: authHeaders() }).catch(() => {});
  photos = [];
  selectedLocation = null;
  Object.values(mapMarkers).forEach(({ marker, infoWindow }) => { marker.setMap(null); infoWindow?.close(); });
  mapMarkers = {};
  renderSidebarList([]);
  renderMapGallery(null, []);
  render();
}

async function normalizeAllLocations() {
  if (!adminToken) return;
  const btn = document.getElementById('normalizeBtn');
  btn.disabled = true;
  btn.textContent = '⏳ Normalizing…';

  const done = photos.filter(p => p.status === 'done' && p.aiData?.location && p.aiData.location !== 'Unknown Location');
  const uniqueLocations = [...new Set(done.map(p => p.aiData.location))];

  // Step 1: Resolve every unique location string to a placeId.
  // Two different strings that share a placeId are the same venue and must be merged.
  const locToPlaceId = {}; // loc → placeId
  for (const loc of uniqueLocations) {
    try {
      const sessionToken = crypto.randomUUID ? crypto.randomUUID() : String(Math.random());
      const res  = await fetch(`${serverUrl}/api/places?input=${encodeURIComponent(loc)}&sessiontoken=${encodeURIComponent(sessionToken)}`);
      const data = await res.json();
      const placeId = data.suggestions?.[0]?.placePrediction?.placeId;
      if (placeId) locToPlaceId[loc] = placeId;
    } catch { /* skip unresolvable locations */ }
  }

  // Step 2: Group location strings by placeId.
  const placeGroups = {}; // placeId → [loc, ...]
  for (const [loc, placeId] of Object.entries(locToPlaceId)) {
    if (!placeGroups[placeId]) placeGroups[placeId] = [];
    placeGroups[placeId].push(loc);
  }

  // Step 3: For each placeId group, elect the most-used location string as canonical
  // and build a replacement map for all the others.
  const replacements = {}; // old loc → { location, country, coords }
  for (const [placeId, locs] of Object.entries(placeGroups)) {
    if (locs.length < 2) continue; // nothing to merge for this place

    // Pick whichever string the most photos already use; break ties by string length (shorter wins)
    const photoCount = loc => done.filter(p => p.aiData.location === loc).length;
    const canonical  = locs.reduce((a, b) => {
      const diff = photoCount(b) - photoCount(a);
      return diff !== 0 ? (diff > 0 ? b : a) : (a.length <= b.length ? a : b);
    });

    // Fetch coords and country for the canonical name if not already cached
    let coords  = geocodeCache[canonical] || null;
    let country = null;
    if (!coords) {
      try {
        const sessionToken = crypto.randomUUID ? crypto.randomUUID() : String(Math.random());
        const res = await fetch(`${serverUrl}/api/place-details?place_id=${encodeURIComponent(placeId)}&sessiontoken=${encodeURIComponent(sessionToken)}`);
        const det = await res.json();
        const countryComp = (det.addressComponents || []).find(c => c.types?.includes('country'));
        if (countryComp) country = countryComp.longText;
        if (det.location)  coords = [det.location.latitude, det.location.longitude];
      } catch { /* non-critical */ }
    }

    for (const loc of locs) {
      if (loc !== canonical) replacements[loc] = { location: canonical, country, coords };
    }
  }

  // Step 4: Apply replacements and persist to DB
  let updateCount = 0;
  for (const photo of done) {
    const norm = replacements[photo.aiData.location];
    if (norm) {
      photo.aiData.location = norm.location;
      if (norm.country) photo.aiData.country = norm.country;
      if (norm.coords)  geocodeCache[norm.location] = norm.coords;
      updatePhotoDB(photo, { source: 'normalize' });
      updateCount++;
    }
  }

  render();
  btn.disabled = false;
  btn.textContent = updateCount ? `✓ ${updateCount} updated` : '✓ Already normalized';
  setTimeout(() => { btn.textContent = '🔧 Normalize Locations'; }, 3000);
}

// Creates the compact gallery thumbnail for saved photos that don't have one yet.
// Runs in the browser (canvas) so the server needs no image-processing dependency.
async function optimizeImages() {
  if (!adminToken) return;
  const btn = document.getElementById('optimizeImagesBtn');
  const todo = photos.filter(p => p.fromDB && !p.hasSmall);
  if (!todo.length) {
    btn.textContent = '✓ All images optimized';
    setTimeout(() => { btn.textContent = '🖼 Optimize Images'; }, 3000);
    return;
  }
  btn.disabled = true;
  let done = 0, failed = 0, i = 0;
  const label = () => { btn.textContent = `⏳ Optimizing ${done + failed}/${todo.length}…`; };
  label();

  async function worker() {
    while (i < todo.length) {
      const p = todo[i++];
      try {
        const full = await (await fetch(p.url)).blob();
        const { base64 } = await compressAndConvert(full, { maxDimension: SMALL_THUMB_PX, quality: 0.75 });
        const res = await fetch(`${serverUrl}/api/photos/${encodeURIComponent(p.id)}/thumb-small`, {
          method: 'PUT', headers: authHeaders(), body: JSON.stringify({ thumbSmall: base64 })
        });
        if (res.status === 401) { handleSessionExpired(); i = todo.length; throw new Error('session expired'); }
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        p.hasSmall = true;
        p.thumbUrl = p.thumbUrl.replace(/v=([^&]*)$/, (_, v) => `v=${v.replace(/s$/, '')}s`);
        done++;
      } catch (err) {
        failed++;
        console.warn('Optimize image failed for', p.id, err.message);
      }
      label();
    }
  }
  await Promise.all([worker(), worker(), worker()]);
  btn.disabled = false;
  btn.textContent = failed ? `✓ ${done} optimized · ${failed} failed` : `✓ ${done} optimized`;
  setTimeout(() => { btn.textContent = '🖼 Optimize Images'; }, 5000);
  render();
}

async function consolidateStyles() {
  if (!adminToken) return;
  const btn = document.getElementById('consolidateStylesBtn');
  btn.disabled = true;
  btn.textContent = '⏳ Consolidating…';
  const reset = (label, ms) => {
    btn.disabled = false;
    btn.textContent = label;
    if (ms) setTimeout(() => { btn.textContent = '🎨 Consolidate Styles'; }, ms);
  };

  const done = photos.filter(p => p.status === 'done' && p.aiData?.style);
  const uniqueStyles = [...new Set(done.map(p => p.aiData.style).filter(s => s && s !== 'Unknown Style'))];
  if (uniqueStyles.length < 2) return reset('🎨 Consolidate Styles');

  // A single request for hundreds of tags makes Claude spend its whole token budget
  // "thinking" and return nothing, so work in small batches. Canonical names chosen in
  // earlier batches are passed to later ones so the same movement gets the same name.
  const BATCH = 25;
  const canonical = new Set(uniqueStyles.filter(s => !/[\/(]/.test(s) && s.length <= 30));
  const mapping = {};
  let skipped = 0;

  async function mapBatch(tags) {
    const known = [...canonical].slice(0, 60);
    const prompt = `You are an art historian. These style tags were auto-generated and are too specific — many use a compound "Primary / Secondary" format. Map every tag to one concise, museum-standard canonical art movement name (e.g. "Cubism", "Surrealism", "Abstract Expressionism", "Pop Art", "Minimalism", "Contemporary Art"), aiming for roughly 15–20 core movements overall.

Rules:
1. For compound "X / Y" tags, pick the most historically significant primary movement.
2. Collapse overly specific sub-variants into their parent movement.
3. Group regional or era qualifiers under the core movement.
4. Keep genuinely distinct movements separate (Impressionism vs Post-Impressionism).
5. Prefer reusing a name from this list of already-chosen canonical names when it fits: ${JSON.stringify(known)}

Return ONLY a valid JSON object mapping every input tag to its canonical name. Raw JSON only — no markdown fences, no explanation.

Tags: ${JSON.stringify(tags)}`;

    try {
      const res = await fetchWithRetry(`${serverUrl}/api/analyze`, {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({
          model: 'claude-opus-5-6',
          max_tokens: 4096,
          messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }]
        })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error?.message || `HTTP ${res.status}`);
      // Skip any leading "thinking" block; a reply cut off by the token limit has no
      // balanced JSON object, which triggers the split-and-retry below.
      const text = data.content?.find(b => b.type === 'text')?.text || '';
      const objText = extractJsonObject(text);
      if (!objText) throw new Error(data.stop_reason === 'max_tokens' ? 'truncated' : 'no JSON in reply');
      const part = JSON.parse(objText);
      for (const t of tags) {
        const c = typeof part[t] === 'string' ? part[t].trim() : '';
        if (c) { mapping[t] = c; canonical.add(c); }
        else skipped++;
      }
    } catch (err) {
      if (err.message && /HTTP 4|not permitted|Too many|Network connection lost/.test(err.message)) throw err; // real API errors: stop
      if (tags.length > 1) {                // truncated / unreadable → retry in two smaller halves
        const mid = Math.ceil(tags.length / 2);
        await mapBatch(tags.slice(0, mid));
        await mapBatch(tags.slice(mid));
      } else {
        skipped++;
        console.warn('Style consolidation: could not map', tags[0], err.message);
      }
    }
  }

  try {
    const batches = [];
    for (let i = 0; i < uniqueStyles.length; i += BATCH) batches.push(uniqueStyles.slice(i, i + BATCH));
    for (let i = 0; i < batches.length; i++) {
      btn.textContent = `⏳ Consolidating ${i + 1}/${batches.length}…`;
      await mapBatch(batches[i]);
    }

    // Apply only entries where the canonical name differs from the current one
    const changed = done.filter(p => {
      const c = mapping[p.aiData.style];
      return c && c !== p.aiData.style;
    });
    changed.forEach(p => { p.aiData.style = mapping[p.aiData.style]; });
    render();

    // Persist in small parallel chunks so we don't fire hundreds of requests at once
    for (let i = 0; i < changed.length; i += 5) {
      await Promise.all(changed.slice(i, i + 5).map(p => updatePhotoDB(p, { source: 'normalize' })));
    }

    const label = changed.length
      ? `✓ ${changed.length} updated${skipped ? ` (${skipped} tags skipped)` : ''}`
      : '✓ Already consolidated';
    reset(label, 4000);
  } catch (err) {
    console.error('Style consolidation error:', err);
    reset(`⚠ Error: ${err.message.slice(0, 40)}`, 5000);
  }
}

function deletePhoto(id) {
  const idx = photos.findIndex(p => p.id === id);
  if (idx === -1) return;
  const photo = photos[idx];
  // Revoke object URL for locally uploaded photos to free browser memory
  if (photo.file && photo.url) URL.revokeObjectURL(photo.url);
  photos.splice(idx, 1);
  // Remove from server if backend is available
  fetch(`${serverUrl}/api/photos/${id}`, { method: 'DELETE', headers: authHeaders() }).catch(() => {});
  // Remove map marker if present
  if (mapMarkers[id]) {
    mapMarkers[id].marker.setMap(null);
    mapMarkers[id].infoWindow?.close();
    delete mapMarkers[id];
  }
  // If the deleted photo was selected in the sidebar, clear it
  if (selectedLocation) {
    const remaining = photos.filter(p => p.status === 'done' && p.aiData.location === selectedLocation);
    if (!remaining.length) selectedLocation = null;
    updateLocationList();
  }
  render();
}

// ─────────────────────────────────────────────────────────────────────────────
// Database — load, save, update, delete
// ─────────────────────────────────────────────────────────────────────────────
// After logging in, pull the team-only fields (description rating, added/edited/verified by) for photos already on screen
async function refreshTeamFields() {
  if (!adminToken) return;
  try {
    const res  = await fetch(`${serverUrl}/api/photos`, { headers: { Authorization: `Bearer ${adminToken}` } });
    const rows = await res.json();
    if (!Array.isArray(rows)) return;
    rows.forEach(row => {
      const p = photos.find(x => String(x.id) === String(row.id));
      if (!p) return;
      p.descRating = row.description_rating || null;
      p.addedBy = row.added_by || null; p.editedBy = row.edited_by || null; p.verifiedBy = row.verified_by || null;
    });
    const open = activeModalId && photos.find(x => x.id === activeModalId);
    if (open) refreshModalView(open);
  } catch (_) {}
}

async function loadSavedPhotos() {
  try {
    // Send the login token (when there is one) so team-only fields — ratings, who added/edited/verified — come back too
    const res  = await fetch(`${serverUrl}/api/photos`, adminToken ? { headers: { Authorization: `Bearer ${adminToken}` } } : undefined);
    const rows = await res.json();
    if (!Array.isArray(rows)) return;

    rows.forEach(row => {
      // Avoid duplicates if user already uploaded the same photo this session
      if (photos.find(p => p.id === row.id)) return;

      const photo = {
        id:             row.id,
        name:           row.name,
        // Images are fetched by URL (browser-cached), not embedded in the list response.
        // ?v= changes whenever the stored image does, so long caching is safe.
        url:            `${serverUrl}/api/photos/${encodeURIComponent(row.id)}/thumb?v=${row.img_v || 0}`,
        thumbUrl:       `${serverUrl}/api/photos/${encodeURIComponent(row.id)}/thumb?size=small&v=${row.img_v || 0}${row.has_small ? 's' : ''}`,
        hasSmall:       !!row.has_small,
        file:           null,   // no File object for saved photos
        status:         'done',
        locationSource: row.location_source || 'ai',
        gpsCoords:      (row.gps_lat && row.gps_lng) ? [row.gps_lat, row.gps_lng] : null,
        fromDB:         true,
        likes:          row.likes || 0,
        pinned:         row.pinned || false,
        descRating:     row.description_rating || null,
        rating:         row.rating ?? null,
        tier:           row.tier || null,
        eloScore:       row.elo_score ?? 1500,
        userSubmitted:  row.user_submitted || false,
        verified:       !!row.verified,
        addedBy:        row.added_by || null,
        editedBy:       row.edited_by || null,
        verifiedBy:     row.verified_by || null,
        firstConfidence: row.ai_confidence ?? null,   // the AI's first score; never changed by Re-analyze
        promptVersion:  row.prompt_version || null,
        aiData: {
          paintingName:   row.painting_name  || '',
          artist:         row.artist         || '',
          location:       row.location       || '',
          country:        row.country        || '',
          style:          row.style          || '',
          medium:         row.medium         || '',
          period:         row.period         || '',
          confidence:     row.confidence     ?? 75,
          description:    row.description    || '',
          artistHint:     row.artist_hint    || '',
          manuallyEdited: row.manually_edited || false,
          model:          row.ai_model       || 'Claude'
        }
      };
      photos.push(photo);
    });

    isLoading = false;
    render();
    openPhotoFromHash(); // honour shared links like …/index.html#photo=<id>
  } catch (err) {
    console.warn('Could not load saved photos:', err.message);
    isLoading = false;
    render();
  }
}

// Shared image decode → resize → JPEG export pipeline.
// heic2any handles HEIC/HEIF in all browsers; createImageBitmap handles everything else.
async function compressAndConvert(file, { maxDimension = 1920, quality = 0.85 } = {}) {
  // 0. Pre-convert HEIC/HEIF → JPEG blob using heic2any (works in Chrome, Firefox, Edge, Safari)
  const isHeic = file.type === 'image/heic' || file.type === 'image/heif' ||
                 /\.(heic|heif)$/i.test(file.name);
  if (isHeic) {
    try {
      const converted = await heic2any({ blob: file, toType: 'image/jpeg', quality: 0.95 });
      file = Array.isArray(converted) ? converted[0] : converted;
    } catch (e) {
      throw new Error('Could not decode this HEIC file. Please try saving it as JPEG and uploading again.');
    }
  }

  // 1. Decode
  let source;
  try {
    source = await createImageBitmap(file);
  } catch (_) {
    source = await new Promise((resolve, reject) => {
      const img = new Image();
      const url = URL.createObjectURL(file);
      img.onload  = () => { URL.revokeObjectURL(url); resolve(img); };
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error(
        'Could not decode this image format. Please try saving it as JPEG and uploading again.'
      )); };
      img.src = url;
    });
  }

  // 2. Scale to fit within maxDimension
  const srcW  = source.width  || source.naturalWidth;
  const srcH  = source.height || source.naturalHeight;
  const scale = Math.min(1, maxDimension / Math.max(srcW, srcH));
  const outW  = Math.round(srcW * scale);
  const outH  = Math.round(srcH * scale);

  // 3. Draw onto canvas
  const canvas = document.createElement('canvas');
  canvas.width  = outW;
  canvas.height = outH;
  canvas.getContext('2d').drawImage(source, 0, 0, outW, outH);
  if (source.close) source.close();

  // 4. Export as JPEG blob → base64
  const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', quality));
  if (!blob) throw new Error('Image export failed.');

  const base64 = await new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload  = () => resolve(r.result.split(',')[1]);
    r.onerror = reject;
    r.readAsDataURL(blob);
  });

  return { base64, mediaType: 'image/jpeg' };
}

// Thumbnail variant: smaller footprint for DB storage / gallery cards
const SMALL_THUMB_PX = 480; // longest side of gallery-card thumbnails
// Longest side of the copy of a photo that is sent to Claude. Smaller than the stored gallery
// image (which stays at 1920px source / 900px thumbnail) because every extra pixel is billed as
// input tokens. ~1280px ≈ 1,600 tokens vs ~3,600 at 1920px. Raise it if labels/signage get hard to read.
const ANALYSIS_PX = 1280;

async function compressThumbnail(file) {
  try {
    const { base64 } = await compressAndConvert(file, { maxDimension: 900, quality: 0.82 });
    return base64;
  } catch (_) {
    return null;
  }
}

async function savePhotoToDB(photo) {
  if (!photo.file) return; // already came from DB
  try {
    // Prefer the JPEG we already decoded for analysis — re-decoding a HEIC a second
    // time on iPhone Safari is slow and often runs out of memory, which silently
    // skipped the save.
    let source = photo.file;
    if (photo.jpegBase64) {
      source = await (await fetch(`data:image/jpeg;base64,${photo.jpegBase64}`)).blob();
    }
    const thumbnail = await compressThumbnail(source);
    if (!thumbnail) throw new Error('Could not create a thumbnail for this image.');
    // Compact version for gallery cards (best-effort; the server falls back to the full one)
    let thumbSmall = null;
    try { thumbSmall = (await compressAndConvert(source, { maxDimension: SMALL_THUMB_PX, quality: 0.75 })).base64; } catch (_) {}

    const res = await fetchWithRetry(`${serverUrl}/api/photos`, {
      method:  'POST',
      headers: authHeaders(),
      body: JSON.stringify({
        id:             photo.id,
        name:           photo.name,
        thumbnail,
        thumbSmall,
        aiData:         photo.aiData,
        locationSource: photo.locationSource,
        gpsCoords:      photo.gpsCoords || null,
        promptVersion:  photo.promptVersion || null
      })
    });
    if (res.status === 401) { handleSessionExpired(); return; }
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err?.error || `HTTP ${res.status}`);
    }
    photo.jpegBase64 = null; // free memory once saved
  } catch (err) {
    console.warn('Could not save photo to DB:', err.message);
    const qEl = document.getElementById('queueStatus');
    if (qEl) qEl.textContent = `⚠ Photo not saved: ${err.message.slice(0, 60)}`;
  }
}

// opts.verified: true/false to set the verified flag; opts.source: 'edit' | 'verify' (for the corrections log)
async function updatePhotoDB(photo, opts = {}) {
  try {
    const body = { aiData: photo.aiData };
    if (typeof opts.verified === 'boolean') body.verified = opts.verified;
    if (opts.source) body.source = opts.source;
    const res = await fetch(`${serverUrl}/api/photos/${photo.id}`, {
      method:  'PUT',
      headers: authHeaders(),
      body: JSON.stringify(body)
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return true;
  } catch (err) {
    console.warn('Could not update photo in DB:', err.message);
    return false;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// EXIF GPS extraction
// ─────────────────────────────────────────────────────────────────────────────
async function extractGPS(file) {
  try {
    const gps = await exifr.gps(file);
    if (gps && typeof gps.latitude === 'number' && typeof gps.longitude === 'number') {
      return [gps.latitude, gps.longitude];
    }
  } catch (_) {}
  return null;
}

// Device location — cached as a Promise so concurrent calls share the same
// in-flight request (no duplicate browser permission prompts).
// After DEVICE_LOCATION_TTL milliseconds a fresh position is requested, so
// photos taken at different venues within the same session get accurate coords.
const DEVICE_LOCATION_TTL      = 10 * 60 * 1000;  // 10 minutes
let   _deviceLocationPromise   = null;
let   _deviceLocationTimestamp = 0;

async function getDeviceLocation() {
  const now = Date.now();
  // Return the cached promise if it was created within the TTL window
  if (_deviceLocationPromise && (now - _deviceLocationTimestamp) < DEVICE_LOCATION_TTL) {
    return _deviceLocationPromise;
  }
  // Geolocation requires a secure context (HTTPS or localhost).
  // Chrome silently errors without a prompt on plain HTTP — detect early.
  if (!navigator.geolocation || !window.isSecureContext) {
    _deviceLocationPromise   = Promise.resolve(null);
    _deviceLocationTimestamp = now;
    return null;
  }
  // Cache the Promise immediately so any concurrent callers get the same
  // in-flight request rather than triggering a second permission prompt.
  _deviceLocationTimestamp = now;
  _deviceLocationPromise   = new Promise(resolve => {
    Promise.race([
      new Promise((res, rej) =>
        navigator.geolocation.getCurrentPosition(res, rej, {
          enableHighAccuracy: true,
          timeout: 10000,
          maximumAge: 300000   // reuse an OS-level cached fix up to 5 min old
        })
      ),
      new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 12000))
    ])
    .then(pos => resolve([pos.coords.latitude, pos.coords.longitude]))
    .catch(() => {
      // Don't cache failures — clear so the next upload can try again
      // (e.g. user denied then re-enables permission in Chrome settings)
      _deviceLocationPromise   = null;
      _deviceLocationTimestamp = 0;
      resolve(null);
    });
  });
  return _deviceLocationPromise;
}

const reverseGeocodeCache = {};
async function reverseGeocode(lat, lng) {
  const key = `${lat.toFixed(5)},${lng.toFixed(5)}`;
  if (reverseGeocodeCache[key]) return reverseGeocodeCache[key];

  // ── 1. Try Google Places Nearby Search — venue-aware and accurate ─────────
  // Searches within 100 m for museums, galleries, concert halls, auction houses,
  // arts centres, and performing arts theatres. Falls back to Nominatim if no
  // matching place is found (e.g. outdoor murals, street art, etc.).
  if (serverUrl) {
    try {
      const res   = await fetch(`${serverUrl}/api/reverse-geocode-places?lat=${encodeURIComponent(lat)}&lng=${encodeURIComponent(lng)}`);
      const data  = await res.json();
      const place = data.places?.[0];
      if (place?.displayName?.text) {
        const countryComp = (place.addressComponents || [])
          .find(c => c.types?.includes('country'));
        const result = {
          name:    place.displayName.text,
          country: countryComp?.longText || ''
        };
        reverseGeocodeCache[key] = result;
        return result;
      }
    } catch (_) {}
  }

  // ── 2. Fall back to Nominatim ─────────────────────────────────────────────
  // Field priority: named cultural venues first; a.amenity covers arts_centre,
  // concert_hall, theatre, and auction_house OSM tags; a.building is last
  // resort before the city/country generic fallback.
  try {
    const res  = await fetch(`${serverUrl}/api/reverse-geocode?lat=${encodeURIComponent(lat)}&lng=${encodeURIComponent(lng)}`);
    const data = await res.json();
    if (data && data.address) {
      const a = data.address;
      const name = a.museum || a.gallery || a.attraction ||
                   a.amenity || a.historic || a.tourism ||
                   a.leisure || a.building ||
                   [a.city || a.town || a.village, a.country].filter(Boolean).join(', ');
      const result = {
        name:    name || data.display_name || 'Unknown Location',
        country: a.country || ''
      };
      reverseGeocodeCache[key] = result;
      return result;
    }
  } catch (_) {}
  return null;
}

// ─────────────────────────────────────────────────────────────────────────────
// Claude API Analysis
// ─────────────────────────────────────────────────────────────────────────────
// fetch() that survives flaky mobile networks. Safari reports a dropped connection
// (e.g. page backgrounded while switching to the Camera app, weak signal) as
// "TypeError: Load failed". Only these network-level failures are retried — waiting for
// the page to be visible again first — real HTTP responses are returned untouched.
// Only used for idempotent calls (analysis, upsert-save).
async function fetchWithRetry(url, opts, tries = 3) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try {
      return await fetch(url, opts);
    } catch (err) {
      lastErr = err;
      if (i === tries - 1) break;
      if (document.visibilityState === 'hidden') {
        await new Promise(r => {
          const onVis = () => { if (document.visibilityState === 'visible') { document.removeEventListener('visibilitychange', onVis); r(); } };
          document.addEventListener('visibilitychange', onVis);
        });
      }
      await new Promise(r => setTimeout(r, 1500 * (i + 1)));
    }
  }
  throw new Error('Network connection lost while contacting the server. Check your signal and tap Retry.');
}

// Coerce an AI-supplied confidence (85, "85", "85%") to an integer 0–100; default 75.
function parseConfidence(v) {
  if (v === null || v === undefined || v === '') return 75;
  const n = Number(String(v).replace('%', '').trim());
  return Number.isFinite(n) ? Math.max(0, Math.min(100, Math.round(n))) : 75;
}

// ── Robust AI-response handling ───────────────────────────────────────────────
// Pull the first *balanced* {...} object out of text (ignores braces inside strings,
// stray prose before/after, and ```json fences). Returns the object text or null.
// Reduce whatever the model returned for "artist" to a clean name: "First Last".
// Keeps attribution qualifiers ("School of X", "Workshop of X", "After X"…) and suffixes
// ("the Elder", "the Younger", "Jr.", "Sr."). Strips every expression of uncertainty,
// confidence and commentary, converts "Last, First", and returns "Unknown Artist" when unknown.
function cleanArtistName(raw) {
  let s = String(raw == null ? '' : raw).trim();
  if (!s) return '';
  const UNKNOWN = /^(unknown|anonymous|unattributed|unidentified|n\/a|none)\b/i;
  const HEDGE_PREFIX = /^(?:(?:attributed to|possibly|probably|probable|presumably|likely|perhaps|maybe)\s+)+/i;
  s = s.replace(/\([^)]*\)|\[[^\]]*\]/g, ' ');                       // (attributed), [c. 1889], (85%)
  s = s.split(/\s+[—–-]\s+|\s*;\s*|\s+\|\s+|\s\/\s/)[0];            // " — likely …", "; …"
  s = s.replace(/\b\d{1,3}\s*%|\bconfiden\w*[^,.;]*/gi, '');          // "85%", "confidence high"
  s = s.replace(/[?!*"“”]/g, '').replace(/\s{2,}/g, ' ').trim();
  s = s.replace(HEDGE_PREFIX, '');
  if (UNKNOWN.test(s)) return 'Unknown Artist';

  // Attribution qualifier ("School of", "After", …) — kept, in standard capitalisation
  let qualifier = '';
  const q = s.match(/^(school of|workshop of|studio of|circle of|follower of|style of|manner of|copy after|after)\s+/i);
  if (q) {
    const key = q[1].toLowerCase();
    qualifier = key === 'copy after' ? 'After' : key.charAt(0).toUpperCase() + key.slice(1);
    s = s.slice(q[0].length).replace(HEDGE_PREFIX, '').trim();
  }

  // Suffix ("the Elder", "the Younger", "Jr.", "Sr.") — kept
  let suffix = '';
  const sx = s.match(/^(.*?)[,\s]+(the elder|the younger|jr\.?|sr\.?)$/i);
  if (sx && sx[1].trim()) {
    const k = sx[2].toLowerCase().replace(/\.$/, '');
    suffix = { 'the elder': 'the Elder', 'the younger': 'the Younger', jr: 'Jr.', sr: 'Sr.' }[k];
    s = sx[1].trim();
  }

  const lastFirst = s.match(/^([^,]+),\s*([^,\d]+)$/);                  // "Gogh, Vincent van" → "Vincent van Gogh"
  if (lastFirst) s = `${lastFirst[2].trim()} ${lastFirst[1].trim()}`;
  s = s.replace(/[.,:;]+$/, '').trim();
  if (s && s === s.toLowerCase()) {                                     // "caravaggio" → "Caravaggio", keeping "van", "de"…
    s = s.replace(/[\p{L}'’-]+/gu, (w, i) => (i > 0 && /^(van|von|de|da|di|del|della|der|den|la|le|ter|ten|y)$/.test(w)) ? w : w.charAt(0).toUpperCase() + w.slice(1));
  }
  if (!s) return UNKNOWN.test(raw) ? 'Unknown Artist' : '';
  return [qualifier, s, suffix].filter(Boolean).join(' ');
}

function extractJsonObject(text) {
  const start = text.indexOf('{');
  if (start === -1) return null;
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
    } else if (c === '"') inStr = true;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) return text.slice(start, i + 1);
  }
  return null; // unbalanced → truncated
}

// Calls /api/analyze and returns the parsed artwork JSON. Retries (up to 3 tries) when
// the reply was cut off by the token limit, came back empty, was a refusal, or was
// prose instead of JSON — each retry adjusts the request, and the final error says
// exactly what Claude returned instead of a generic "could not parse".
async function requestArtworkJson({ systemPrompt, userPrompt, base64, mediaType }) {
  const attempts = [
    { max_tokens: 2048, extra: '' },
    { max_tokens: 4096, extra: '' },
    { max_tokens: 4096, extra: '\n\nIMPORTANT: Reply with ONLY the JSON object — no commentary. If you are unsure or cannot identify the work, still fill every field with your best estimate or "Unknown" and set a low confidence.' }
  ];
  let lastProblem = '';
  for (const a of attempts) {
    const response = await fetchWithRetry(`${serverUrl}/api/analyze`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({
        model: 'claude-opus-5-6',
        max_tokens: a.max_tokens,
        system: systemPrompt,
        messages: [{
          role: 'user',
          content: [
            { type: 'image', source: { type: 'base64', media_type: mediaType, data: base64 } },
            { type: 'text', text: userPrompt + a.extra }
          ]
        }]
      })
    });
    if (!response.ok) {
      const err = await response.json().catch(() => ({}));
      throw new Error(err?.error?.message || `HTTP ${response.status}`); // real API errors: don't retry blindly
    }
    const data = await response.json();
    const text = data.content?.find(b => b.type === 'text')?.text || '';
    const stop = data.stop_reason || 'unknown';
    const objText = extractJsonObject(text);
    if (objText) {
      try { return { parsed: JSON.parse(objText), data }; }
      catch (e) { lastProblem = `invalid JSON (${e.message})`; continue; }
    }
    lastProblem = !text
      ? `empty reply (stop reason: ${stop})`
      : stop === 'max_tokens' ? 'reply was cut off before the JSON finished'
      : stop === 'refusal'    ? 'Claude declined to analyze this image'
      : `Claude replied with text instead of JSON: "${text.slice(0, 80).replace(/\s+/g, ' ')}…"`;
    console.warn('Analysis attempt failed:', lastProblem, data);
  }
  throw new Error(`AI response could not be read — ${lastProblem}. Try re-uploading this photo.`);
}

// Re-queue a photo whose analysis failed (network drop, unreadable reply, etc.)
function retryAnalysis(id) {
  const photo = photos.find(p => p.id === id);
  if (!photo || !photo.file) return;
  photo.status = 'queue';
  photo.error  = null;
  enqueueAnalysis(photo);
  render();
}

function enqueueAnalysis(photo) {
  analysisQueue = analysisQueue
    .then(() => analysePhoto(photo))
    .catch(err => console.error('Queue error:', err));
}

async function analysePhoto(photo) {
  photo.status = 'analyzing';
  render();

  try {
    // ── 1. Extract GPS — EXIF first, then live device location as fallback ──
    let gpsCoords = await extractGPS(photo.file);
    let gpsLocation = null;
    if (!gpsCoords) {
      // No EXIF GPS (common when using the browser camera directly).
      // Ask the browser for the device's current position instead.
      gpsCoords = await getDeviceLocation();
    }
    if (gpsCoords) {
      photo.gpsCoords = gpsCoords;
      photo.locationSource = 'gps';
      gpsLocation = await reverseGeocode(gpsCoords[0], gpsCoords[1]);
    } else {
      photo.locationSource = 'ai';
    }

    // ── 2. Build Claude prompts ────────────────────────────────────────────
    // Full-size JPEG: kept for the gallery. savePhotoToDB derives the stored thumbnails from it
    // (and it avoids a 2nd HEIC decode), so gallery image quality is unchanged.
    const full = await compressAndConvert(photo.file, { maxDimension: 1920 });
    photo.jpegBase64 = full.base64;
    // Smaller copy used ONLY for the Claude request, to cut input tokens.
    const fullBlob = await (await fetch(`data:image/jpeg;base64,${full.base64}`)).blob();
    const { base64, mediaType } = await compressAndConvert(fullBlob, { maxDimension: ANALYSIS_PX, quality: 0.8 });

    // Prompts live in prompts.js (shared with eval.js); bump PROMPT_VERSION there when you change them.
    const systemPrompt = ArtPrompts.SYSTEM_PROMPT;
    const userPrompt   = ArtPrompts.buildUserPrompt(gpsCoords, gpsLocation ? gpsLocation.name : null);

    const { parsed, data } = await requestArtworkJson({ systemPrompt, userPrompt, base64, mediaType });

    // Normalize Claude's location string to a canonical Google Places name so it
    // matches what the manual-edit Places autocomplete produces.
    const normalized = await normalizeLocation(parsed.location);
    if (normalized) {
      parsed.location = normalized.location;
      if (normalized.country) parsed.country = normalized.country;
      if (normalized.coords)  geocodeCache[normalized.location] = normalized.coords;
    }

    photo.aiData = {
      paintingName: parsed.paintingName || '',
      artist:       cleanArtistName(parsed.artist),
      // Location is now canonicalized via Google Places (falls back to Claude's value)
      location:     parsed.location  || 'Unknown Location',
      country:      parsed.country   || 'Unknown',
      style:        parsed.style        || 'Unknown Style',
      medium:       parsed.medium       || 'Unknown Medium',
      period:       parsed.period       || 'Unknown Period',
      confidence:   parseConfidence(parsed.confidence), // tolerates 85, "85", "85%"
      description:  parsed.description  || '',
      artistHint:   parsed.artistHint   || '',
      model:        data.model          || 'claude-opus-5-6',
      locationSource: photo.locationSource || 'ai'
    };
    photo.promptVersion = ArtPrompts.PROMPT_VERSION;
    photo.firstConfidence = photo.aiData.confidence;   // saved once on the server too; Re-analyze never changes it
    photo.addedBy = Auth.name();
    photo.status = 'done';
    recentlyAddedIds.add(photo.id); // spotlight it at the top of the gallery
    savePhotoToDB(photo); // persist asynchronously — don't block the UI

  } catch (err) {
    photo.status = 'error';
    photo.error  = err.message;
    console.error('Analysis error for', photo.name, ':', err.message);
  }

  render();
}

// Resolve a free-text location string to a canonical Google Places name.
// Returns { location, country, coords } or null if no confident match found.
async function normalizeLocation(locationStr) {
  if (!serverUrl || !locationStr || locationStr === 'Unknown Location') return null;
  try {
    const sessionToken = crypto.randomUUID ? crypto.randomUUID() : String(Math.random());
    const res  = await fetch(`${serverUrl}/api/places?input=${encodeURIComponent(locationStr)}&sessiontoken=${encodeURIComponent(sessionToken)}`);
    const data = await res.json();
    const first = data.suggestions?.[0];
    if (!first?.placePrediction) return null;

    const pred          = first.placePrediction;
    const canonicalName = pred.text?.text || locationStr;
    let country = null;
    let coords  = null;

    if (pred.placeId) {
      const detRes = await fetch(`${serverUrl}/api/place-details?place_id=${encodeURIComponent(pred.placeId)}&sessiontoken=${encodeURIComponent(sessionToken)}`);
      const det    = await detRes.json();
      const countryComp = (det.addressComponents || []).find(c => c.types?.includes('country'));
      if (countryComp) country = countryComp.longText || null;
      if (det.location) coords = [det.location.latitude, det.location.longitude];
    }

    return { location: canonicalName, country, coords };
  } catch {
    return null;
  }
}


// ─────────────────────────────────────────────────────────────────────────────
// Re-analyze from edit mode — regenerates description/confidence/artistHint
// using whatever the curator has already filled in as confirmed facts
// ─────────────────────────────────────────────────────────────────────────────
async function reanalyzeFromEdit() {
  const p = photos.find(x => x.id === activeModalId);
  if (!p || !adminToken) return;

  const btn    = document.getElementById('reanalyzeBtn');
  const status = document.getElementById('reanalyzeStatus');

  // Read current values from the edit form
  const paintingName = document.getElementById('editPaintingName').value.trim();
  const artist       = document.getElementById('editArtistName').value.trim();
  const location     = document.getElementById('editLocation').value.trim();
  const style        = document.getElementById('editStyle').value.trim();
  const medium       = document.getElementById('editMedium').value.trim();
  const period       = document.getElementById('editPeriod').value.trim();

  // Get image as base64 — prefer original file, fall back to stored thumbnail
  let base64    = null;
  let mediaType = 'image/jpeg';
  if (p.file) {
    ({ base64, mediaType } = await compressAndConvert(p.file, { maxDimension: ANALYSIS_PX, quality: 0.8 }));
  } else if (p.url && p.url.startsWith('data:')) {
    // Stored thumbnail: data:image/jpeg;base64,<data>
    const parts = p.url.split(',');
    base64 = parts[1] || null;
    const mimeMatch = parts[0].match(/data:([^;]+);/);
    if (mimeMatch) mediaType = mimeMatch[1];
  } else if (p.url) {
    // Saved photo: download the stored image from the server and encode it
    try {
      const blob = await (await fetch(p.url)).blob();
      mediaType = blob.type || 'image/jpeg';
      base64 = await new Promise((resolve, reject) => {
        const r = new FileReader();
        r.onload  = () => resolve(String(r.result).split(',')[1]);
        r.onerror = reject;
        r.readAsDataURL(blob);
      });
    } catch (_) { base64 = null; }
  }

  if (!base64) {
    status.style.display = '';
    status.textContent   = '⚠ Could not retrieve image data for re-analysis.';
    return;
  }

  // Show loading state
  btn.disabled  = true;
  btn.innerHTML = `<span class="reanalyze-spinner"></span> Analyzing…`;
  status.style.display = '';
  status.textContent   = 'Sending to Claude — this takes a few seconds…';

  const userPrompt = ArtPrompts.buildReanalyzePrompt({ paintingName, artist, location, style, medium, period });

  try {
    const res = await fetch(`${serverUrl}/api/analyze`, {
      method:  'POST',
      headers: authHeaders(),
      body: JSON.stringify({
        model:      'claude-opus-5-6',
        max_tokens: 4096,   // thinking tokens count against this too
        messages: [{
          role: 'user',
          content: [
            { type: 'image', source: { type: 'base64', media_type: mediaType, data: base64 } },
            { type: 'text',  text: userPrompt }
          ]
        }]
      })
    });

    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err?.error?.message || `HTTP ${res.status}`);
    }

    const data = await res.json();
    // See note above: skip past any leading "thinking" block to find the actual answer.
    const text = data.content?.find(b => b.type === 'text')?.text || '';
    const objText = extractJsonObject(text);
    if (!objText) {
      throw new Error(data.stop_reason === 'max_tokens'
        ? 'AI reply was cut off before finishing — please try again.'
        : 'AI reply did not contain readable JSON — please try again.');
    }
    const parsed = JSON.parse(objText);

    // Update only the regeneratable fields in the edit form
    // (never overwrite paintingName, artist, location, country — those are confirmed by the curator)
    if (parsed.description) {
      document.getElementById('editDesc').value = parsed.description;
      p.regen = { text: parsed.description.trim(), version: ArtPrompts.REANALYZE_PROMPT_VERSION,
                confidence: typeof parsed.confidence === 'number' ? Math.max(0, Math.min(100, Math.round(parsed.confidence))) : null };
    }
    if (parsed.artistHint)  document.getElementById('editArtist').value      = parsed.artistHint;

    // Only fill style/medium/period if the form field was blank
    if (!style  && parsed.style)  document.getElementById('editStyle').value  = parsed.style;
    if (!medium && parsed.medium) document.getElementById('editMedium').value = parsed.medium;
    if (!period && parsed.period) document.getElementById('editPeriod').value = parsed.period;

    // Update confidence slider
    if (typeof parsed.confidence === 'number') {
      const conf = Math.max(0, Math.min(100, parsed.confidence));
      document.getElementById('editConfidence').value      = conf;
      document.getElementById('editConfidenceVal').textContent = conf + '%';
    }

    status.style.color   = 'var(--ok-text)';
    status.textContent   = '✓ Description and context updated — review and save when ready.';

  } catch (err) {
    status.style.color = 'var(--bad-text)';
    status.textContent = `⚠ Re-analysis failed: ${err.message}`;
    console.error('Re-analyze error:', err);
  }

  btn.disabled  = false;
  btn.innerHTML = '🔄 Re-analyze with AI';
}


// ─────────────────────────────────────────────────────────────────────────────
// Bulk selection
// ─────────────────────────────────────────────────────────────────────────────
function toggleSelectMode() {
  selectMode = !selectMode;
  if (!selectMode) clearSelection();
  document.body.classList.toggle('select-mode', selectMode);
  const btn = document.getElementById('selectModeBtn');
  btn.textContent = selectMode ? '✕ Done' : '☑ Select';
  btn.classList.toggle('active', selectMode);
  render();
}

function handleCardClick(id) {
  if (selectMode && adminToken) {
    toggleCardSelection(id);
  } else {
    openModal(id);
  }
}

function toggleCardSelection(id) {
  if (selectedPhotoIds.has(id)) {
    selectedPhotoIds.delete(id);
  } else {
    selectedPhotoIds.add(id);
  }
  // Update card DOM directly to avoid a full re-render
  document.querySelectorAll(`.photo-card[data-id="${id}"]`).forEach(card => {
    card.classList.toggle('selected', selectedPhotoIds.has(id));
    card.querySelector('.select-checkbox')?.classList.toggle('checked', selectedPhotoIds.has(id));
  });
  updateSelectionBar();
}

function clearSelection() {
  selectedPhotoIds.clear();
  document.querySelectorAll('.photo-card.selected').forEach(c => c.classList.remove('selected'));
  document.querySelectorAll('.select-checkbox.checked').forEach(c => c.classList.remove('checked'));
  updateSelectionBar();
}

function updateSelectionBar() {
  const n   = selectedPhotoIds.size;
  const bar = document.getElementById('selectionBar');
  bar.classList.toggle('visible', n > 0 && selectMode);
  document.getElementById('selectionCount').textContent = `${n} photo${n === 1 ? '' : 's'} selected`;
}

function openBulkEditModal() {
  if (!selectedPhotoIds.size) return;
  const n = selectedPhotoIds.size;
  document.getElementById('bulkEditCount').textContent = `${n} photo${n === 1 ? '' : 's'}`;
  document.getElementById('bulkLocation').value = '';
  document.getElementById('bulkCountry').value  = '';
  closeBulkPlacesDropdown();
  document.getElementById('bulkEditModalBg').classList.add('open');
  MobileUX.lockScroll('bulk');
}

function closeBulkEditModal() {
  document.getElementById('bulkEditModalBg').classList.remove('open');
  MobileUX.unlockScroll('bulk');
  const btn = document.getElementById('bulkSaveBtn');
  btn.disabled    = false;
  btn.textContent = 'Save Changes';
}

function bulkBgClick(e) {
  if (e.target === document.getElementById('bulkEditModalBg')) closeBulkEditModal();
}

async function saveBulkEdit() {
  const newLocation = document.getElementById('bulkLocation').value.trim();
  const newCountry  = document.getElementById('bulkCountry').value.trim();
  if (!newLocation && !newCountry) { closeBulkEditModal(); return; }

  const btn = document.getElementById('bulkSaveBtn');
  btn.disabled    = true;
  btn.textContent = 'Saving…';

  await Promise.all([...selectedPhotoIds].map(id => {
    const photo = photos.find(p => p.id === id);
    if (!photo?.aiData) return Promise.resolve();
    if (newLocation) {
      if (newLocation !== photo.aiData.location) photo.locationEdited = true;
      photo.aiData.location = newLocation;
    }
    if (newCountry)  photo.aiData.country  = newCountry;
    photo.aiData.manuallyEdited = true;
    return updatePhotoDB(photo);
  }));

  closeBulkEditModal();
  clearSelection();
  toggleSelectMode();
  render();
}

// ─────────────────────────────────────────────────────────────────────────────
// Rendering
// ─────────────────────────────────────────────────────────────────────────────
function render() {
  updateStats();

  const mapView = document.getElementById('mapView');
  const content = document.getElementById('content');
  const loading = document.getElementById('loadingScreen');

  loading.classList.toggle('hidden', !isLoading);

  if (!photos.length) {
    content.innerHTML = '';
    mapView.classList.remove('active');
    return;
  }

  const donephotos = photos.filter(p => p.status === 'done');

  if (currentFilter === 'submissions' || (currentFilter === 'location' && donephotos.length > 0)) armLoadMore(0);

  if (currentFilter === 'submissions') {
    mapView.classList.remove('active');
    content.style.display = '';
    renderSubmissions(content);
    return;
  }

  if (currentFilter === 'location' && donephotos.length > 0) {
    mapView.classList.add('active');
    content.style.display = 'none';
    renderPendingErrors(content);
    updateMap();
  } else {
    mapView.classList.remove('active');
    content.style.display = '';
    if (currentFilter === 'style') {
      renderGrouped(content, 'style', '🎨', p => p.aiData.style);
    } else if (currentFilter === 'artist') {
      renderGrouped(content, 'artist', '🖌️', p => p.aiData.artist || 'Unknown Artist');
    } else if (currentFilter === 'all' && currentAllMode === 'flat') {
      renderFlat(content);
    } else {
      renderGrouped(content, 'location', '📍', p => p.aiData.location);
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Submissions (admin review panel)
// ─────────────────────────────────────────────────────────────────────────────
async function loadSubmissions() {
  if (!adminToken || !serverUrl) return;
  try {
    const res  = await fetch(`${serverUrl}/api/submissions`, { headers: authHeaders() });
    if (!res.ok) return;
    submissions = await res.json();
    updateSubmissionsBadge();
    if (currentFilter === 'submissions') render();
  } catch (err) {
    console.warn('Could not load submissions:', err.message);
  }
}

function updateSubmissionsBadge() {
  const badge = document.getElementById('submissionsBadge');
  if (!badge) return;
  if (submissions.length > 0) {
    badge.textContent = submissions.length;
    badge.style.display = '';
  } else {
    badge.style.display = 'none';
  }
}

function renderSubmissions(container) {
  if (!adminToken) { container.innerHTML = ''; return; }
  if (submissions.length === 0) {
    container.innerHTML = `
      <div style="text-align:center; padding:60px 24px; color:var(--muted);">
        <div style="font-size:36px; margin-bottom:12px">📬</div>
        <div style="font-size:15px; font-weight:600; color:var(--ink-2); margin-bottom:6px">No pending submissions</div>
        <div style="font-size:13px">Submissions from the public will appear here for review.</div>
      </div>`;
    return;
  }
  container.innerHTML = `
    <div style="padding: 24px 0 12px; display:flex; align-items:center; gap:12px; flex-wrap:wrap;">
      <h2 style="font-family:var(--font); font-size:20px; font-weight:600; color:var(--ink);">
        Pending Submissions
      </h2>
      <span style="font-size:12px; background:var(--bad-bg); color:var(--brand-text); border-radius:20px; padding:3px 10px; font-weight:600;">
        ${submissions.length} awaiting review
      </span>
    </div>
    <div style="display:flex; flex-direction:column; gap:16px; padding-bottom:40px;">
      ${submissions.map(submissionCard).join('')}
    </div>`;
  container.onclick = event => {
    const button = event.target.closest('[data-submission-action]');
    if (!button) return;
    const id = button.dataset.submissionId;
    if (!id) return;
    if (button.dataset.submissionAction === 'approve') approveSubmission(id);
    if (button.dataset.submissionAction === 'reject') rejectSubmission(id);
  };
}

function submissionCard(s) {
  const safeId = escHtml(s.id);
  const thumb = s.thumbnail ? `data:image/jpeg;base64,${s.thumbnail}` : '';
  const conf  = s.confidence != null ? s.confidence : '–';
  const confPct = s.confidence != null ? s.confidence + '%' : '0%';
  const ago = (() => {
    const d = new Date(s.created_at);
    const diff = Date.now() - d.getTime();
    const mins = Math.floor(diff / 60000);
    if (mins < 60) return mins + 'm ago';
    const hrs = Math.floor(mins / 60);
    if (hrs < 24) return hrs + 'h ago';
    return d.toLocaleDateString();
  })();

  return `<div id="subcard-${safeId}" class="sub-card" style="
    background:var(--surface); border-radius:12px; border:1px solid var(--line);
    display:grid; overflow:hidden;
    box-shadow:0 1px 4px rgba(0,0,0,0.06);">
    <!-- Thumbnail -->
    <div class="sub-card-thumb" style="background:#111; display:flex; align-items:center; justify-content:center; min-height:180px; max-height:260px; overflow:hidden;">
      ${thumb ? `<img src="${thumb}" alt="" style="width:100%; height:100%; object-fit:cover; display:block;" />` : '<span style="color:var(--ink-2);font-size:32px">🖼️</span>'}
    </div>
    <!-- Details -->
    <div style="padding:20px 22px; display:flex; flex-direction:column; gap:0;">
      <div style="display:flex; align-items:flex-start; justify-content:space-between; gap:12px; margin-bottom:12px; flex-wrap:wrap;">
        <div>
          <div style="font-family:var(--font); font-size:17px; font-weight:600; color:var(--ink); margin-bottom:2px;">
            ${escHtml(s.painting_name || 'Untitled')}
          </div>
          <div style="font-size:13px; color:var(--ink-2);">${escHtml(s.artist || 'Unknown Artist')}</div>
        </div>
        <div style="font-size:11px; color:var(--faint); white-space:nowrap;">${ago}</div>
      </div>

      <div style="display:grid; grid-template-columns:1fr 1fr; gap:6px 16px; font-size:12px; color:var(--muted); margin-bottom:12px;">
        <div><span style="color:var(--faint);text-transform:uppercase;letter-spacing:.6px;font-size:10px;font-weight:600">Location</span><br>${escHtml(s.location || '–')}</div>
        <div><span style="color:var(--faint);text-transform:uppercase;letter-spacing:.6px;font-size:10px;font-weight:600">Style</span><br>${escHtml(s.style || '–')}</div>
        <div><span style="color:var(--faint);text-transform:uppercase;letter-spacing:.6px;font-size:10px;font-weight:600">Medium</span><br>${escHtml(s.medium || '–')}</div>
        <div><span style="color:var(--faint);text-transform:uppercase;letter-spacing:.6px;font-size:10px;font-weight:600">Period</span><br>${escHtml(s.period || '–')}</div>
      </div>

      ${s.description ? `<div style="font-size:12px; color:var(--ink-2); line-height:1.55; margin-bottom:12px; font-style:italic;">"${escHtml(s.description.slice(0, 180))}${s.description.length > 180 ? '…' : ''}"</div>` : ''}

      <!-- Confidence bar -->
      <div style="display:flex; align-items:center; gap:8px; margin-bottom:12px;">
        <div style="flex:1; height:5px; background:var(--track); border-radius:3px; overflow:hidden;">
          <div style="height:100%; width:${confPct}; background:linear-gradient(90deg,var(--accent),var(--brand)); border-radius:3px;"></div>
        </div>
        <span style="font-size:11px; font-weight:700; color:var(--brand-text); min-width:30px; text-align:right;">${conf}${s.confidence != null ? '%' : ''}</span>
      </div>

      <!-- Submitter info -->
      <div style="font-size:12px; color:var(--muted); margin-bottom:${s.note ? '8px' : '16px'};">
        Submitted by <strong style="color:var(--ink-2)">${escHtml(s.submitter_name)}</strong>
        &lt;${escHtml(s.submitter_email)}&gt;
      </div>
      ${s.note ? `<div style="font-size:12px; color:var(--muted); background:var(--surface-alt); border-radius:6px; padding:8px 12px; margin-bottom:16px; line-height:1.5;"><em>Note: ${escHtml(s.note)}</em></div>` : ''}

      <!-- Action buttons -->
      <div style="display:flex; gap:10px; margin-top:auto;">
        <button type="button" data-submission-action="approve" data-submission-id="${safeId}"
          style="flex:1; padding:9px; background:var(--brand); color:#fff; border:none; border-radius:8px;
                 font-size:13px; font-weight:600; font-family:inherit; cursor:pointer; transition:background .2s;"
          onmouseover="this.style.background='var(--brand-hover)'" onmouseout="this.style.background='var(--brand)'">
          ✓ Approve & Add to Gallery
        </button>
        <button type="button" data-submission-action="reject" data-submission-id="${safeId}"
          style="padding:9px 16px; background:none; color:var(--muted); border:1.5px solid var(--line-strong);
                 border-radius:8px; font-size:13px; font-weight:500; font-family:inherit; cursor:pointer; transition:all .2s;"
          onmouseover="this.style.borderColor='var(--bad-text)';this.style.color='var(--bad-text)'"
          onmouseout="this.style.borderColor='var(--line-strong)';this.style.color='var(--muted)'">
          ✕ Reject
        </button>
      </div>
    </div>
  </div>`;
}

async function approveSubmission(id) {
  const card = document.getElementById('subcard-' + id);
  if (card) card.style.opacity = '0.5';
  try {
    const res = await fetch(`${serverUrl}/api/submissions/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: authHeaders(),
      body: JSON.stringify({ action: 'approve' })
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err?.error || `HTTP ${res.status}`);
    }
    submissions = submissions.filter(s => s.id !== id);
    updateSubmissionsBadge();
    // Reload photos so the approved photo appears in the gallery
    await loadSavedPhotos();
    if (currentFilter === 'submissions') render();
  } catch (err) {
    if (card) card.style.opacity = '';
    alert('Could not approve submission: ' + err.message);
  }
}

async function rejectSubmission(id) {
  if (!confirm('Reject this submission? This cannot be undone.')) return;
  const card = document.getElementById('subcard-' + id);
  if (card) card.style.opacity = '0.5';
  try {
    const res = await fetch(`${serverUrl}/api/submissions/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: authHeaders(),
      body: JSON.stringify({ action: 'reject' })
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err?.error || `HTTP ${res.status}`);
    }
    submissions = submissions.filter(s => s.id !== id);
    updateSubmissionsBadge();
    if (currentFilter === 'submissions') render();
  } catch (err) {
    if (card) card.style.opacity = '';
    alert('Could not reject submission: ' + err.message);
  }
}

function renderPendingErrors(container) {
  const pending = photos.filter(p => p.status === 'analyzing' || p.status === 'queue');
  const errors  = photos.filter(p => p.status === 'error');
  let html = '';
  if (pending.length) {
    html += `<div class="location-group" style="margin-top:16px">
      <div class="location-header"><span class="location-icon">⏳</span>
      <span class="location-name">Analyzing…</span>
      <span class="location-sub">${pending.length} photo${pending.length>1?'s':''}</span></div>
      <div class="photo-grid">${pending.map(p => photoCard(p)).join('')}</div></div>`;
  }
  if (errors.length) {
    html += `<div class="location-group" style="margin-top:16px">
      <div class="location-header"><span class="location-icon">⚠️</span>
      <span class="location-name" style="color:var(--bad-text)">Analysis Failed</span>
      <span class="location-sub">${errors.length} photo${errors.length>1?'s':''}</span></div>
      <div class="photo-grid">${errors.map(p => photoCard(p)).join('')}</div></div>`;
  }
  container.innerHTML = html;
  container.style.display = html ? '' : 'none';
}

// ── Lazy loading ─────────────────────────────────────────────────────────────
// Only the first PAGE_SIZE cards are put in the DOM; a sentinel at the bottom loads
// the next page as the user scrolls near it. Changing filter/sort starts over.
const lazyPageSize = () => (MobileUX.isMobile() ? 24 : 48);
let renderLimit = 0;
function resetRenderLimit() { renderLimit = lazyPageSize(); }
function cardBudget() {
  if (!renderLimit) resetRenderLimit();
  let left = renderLimit;
  return { take(arr) { const part = arr.slice(0, Math.max(0, left)); left -= part.length; return part; } };
}
function loadMoreSentinelHtml(hidden) {
  return `<div class="load-more-sentinel" id="loadMoreSentinel">Loading more… ${hidden} left</div>`;
}
function armLoadMore(hidden) {
  MobileUX.observeLoadMore(hidden ? document.getElementById('loadMoreSentinel') : null, () => {
    renderLimit += lazyPageSize();
    render();
  });
}

function renderGrouped(container, _key, icon, keyFn) {
  const analyzing = photos.filter(p => p.status === 'analyzing');
  const queued    = photos.filter(p => p.status === 'queue');
  const errors    = photos.filter(p => p.status === 'error');
  const done      = photos.filter(p => p.status === 'done');

  // ── Sort photos within each group ────────────────────────────────────────
  function sortedPhotos(arr) {
    const a = [...arr];
    switch (currentSort) {
      case 'oldest':
        return a.reverse();
      case 'liked':
        return a.sort((x, y) => (y.rating ?? 0) - (x.rating ?? 0));
      case 'confidence':
        return a.sort((x, y) => (y.aiData?.confidence || 0) - (x.aiData?.confidence || 0));
      case 'title':
        return a.sort((x, y) => (x.aiData?.paintingName || x.name).localeCompare(y.aiData?.paintingName || y.name));
      case 'artist':
        return a.sort((x, y) => (x.aiData?.artist || '').localeCompare(y.aiData?.artist || ''));
      default: // newest — DB already returns newest first
        return a;
    }
  }

  const groups = {};
  done.forEach(p => {
    const k = keyFn(p);
    if (!groups[k]) groups[k] = [];
    groups[k].push(p);
  });

  // ── Sort groups ───────────────────────────────────────────────────────────
  function sortedGroups(entries) {
    switch (currentSort) {
      case 'liked':
        // Groups with the highest-rated photo first
        return entries.sort(([, a], [, b]) => {
          const maxA = Math.max(...a.map(p => p.rating ?? 0));
          const maxB = Math.max(...b.map(p => p.rating ?? 0));
          return maxB - maxA;
        });
      case 'confidence':
        // Groups with the highest average confidence first
        return entries.sort(([, a], [, b]) => {
          const avgA = a.reduce((s, p) => s + (p.aiData?.confidence || 0), 0) / a.length;
          const avgB = b.reduce((s, p) => s + (p.aiData?.confidence || 0), 0) / b.length;
          return avgB - avgA;
        });
      case 'oldest':
        // Group whose oldest photo was added first (last in array = oldest from DB)
        return entries.sort(([, a], [, b]) => {
          const idxA = done.indexOf(a[a.length - 1]);
          const idxB = done.indexOf(b[b.length - 1]);
          return idxB - idxA;
        });
      case 'newest':
        // Group whose most recently added photo was added first
        return entries.sort(([, a], [, b]) => {
          const idxA = done.indexOf(a[0]);
          const idxB = done.indexOf(b[0]);
          return idxA - idxB;
        });
      default:
        // title, artist → alphabetical by group name
        return entries.sort(([a], [b]) => a.localeCompare(b));
    }
  }

  let html = '';

  // ── Just Added spotlight (photos that finished analysis this session) ────────
  const justAdded = done.filter(p => recentlyAddedIds.has(p.id));
  if (justAdded.length > 0) {
    const sub = justAdded.length === 1
      ? '1 photo · freshly processed'
      : `${justAdded.length} photos · freshly processed`;
    html += `<div class="just-added-section">
      <div class="just-added-header">
        <span class="just-added-header-icon">✨</span>
        <span class="just-added-header-title">Just Added</span>
        <span class="just-added-header-sub">${sub}</span>
        <button class="just-added-dismiss" onclick="dismissJustAdded()" title="Dismiss">×</button>
      </div>
      <div class="just-added-grid-wrap">
        <div class="photo-grid">
          ${justAdded.map(p => photoCard(p)).join('')}
        </div>
      </div>
    </div>`;
  }

  if (analyzing.length || queued.length) {
    const pending = [...analyzing, ...queued];
    html += `<div class="location-group">
      <div class="location-header">
        <span class="location-icon">⏳</span>
        <span class="location-name">Analyzing with Claude AI</span>
        <span class="location-sub">${pending.length} photo${pending.length > 1 ? 's' : ''}</span>
      </div>
      <div class="photo-grid">${pending.map(p => photoCard(p)).join('')}</div>
    </div>`;
  }

  if (errors.length) {
    html += `<div class="location-group">
      <div class="location-header">
        <span class="location-icon">⚠️</span>
        <span class="location-name" style="color:var(--bad-text)">Analysis Failed</span>
        <span class="location-sub">${errors.length} photo${errors.length > 1 ? 's' : ''}</span>
      </div>
      <div class="photo-grid">${errors.map(p => photoCard(p)).join('')}</div>
    </div>`;
  }

  const budget = cardBudget();
  let hiddenCount = 0;

  sortedGroups(Object.entries(groups)).forEach(([groupName, items]) => {
    const sorted = sortedPhotos(items);

    // Build a sort-aware subtitle for each group header
    let sortNote = '';
    if (currentSort === 'liked') {
      const top = Math.max(...items.map(p => p.rating ?? 0));
      sortNote = top > 0 ? ` · top rating ${top.toFixed(1)}` : '';
    } else if (currentSort === 'confidence') {
      const avg = Math.round(items.reduce((s, p) => s + (p.aiData?.confidence || 0), 0) / items.length);
      sortNote = ` · avg ${avg}% confidence`;
    }

    const sub = _key === 'location'
      ? `${escHtml(items[0].aiData.country)} · ${items.length} photo${items.length > 1 ? 's' : ''}${sortNote}`
      : _key === 'artist'
      ? `${escHtml(items[0].aiData.period || '')} · ${items.length} photo${items.length > 1 ? 's' : ''}${sortNote}`
      : `${items.length} photo${items.length > 1 ? 's' : ''}${sortNote}`;

    // Put any pinned photo first in the group, then apply normal sort order for the rest
    const pinnedFirst = [
      ...sorted.filter(p => p.pinned),
      ...sorted.filter(p => !p.pinned)
    ];

    // Lazy loading: only render as many cards as the current budget allows
    const shown = budget.take(pinnedFirst);
    hiddenCount += pinnedFirst.length - shown.length;
    if (!shown.length) return;

    html += `<div class="location-group">
      <div class="location-header">
        <span class="location-name">${escHtml(groupName)}</span>
        <span class="location-sub">${sub}</span>
      </div>
      <div class="photo-grid">${shown.map((p, i) => photoCard(p, i === 0 && pinnedFirst.length >= 3)).join('')}</div>
    </div>`;
  });

  if (hiddenCount) html += loadMoreSentinelHtml(hiddenCount);
  container.innerHTML = html;
  armLoadMore(hiddenCount);
}

function dismissJustAdded() {
  recentlyAddedIds.clear();
  render();
}

// ─────────────────────────────────────────────────────────────────────────────
// Flat (ungrouped) renderer — used by "All › Ungrouped"
// ─────────────────────────────────────────────────────────────────────────────
function sortAllPhotos(arr) {
  const a = [...arr];
  switch (currentSort) {
    case 'oldest':     return a.reverse();
    case 'liked':      return a.sort((x, y) => (y.rating ?? 0) - (x.rating ?? 0));
    case 'confidence': return a.sort((x, y) => (y.aiData?.confidence || 0) - (x.aiData?.confidence || 0));
    case 'title':      return a.sort((x, y) => (x.aiData?.paintingName || x.name).localeCompare(y.aiData?.paintingName || y.name));
    case 'artist':     return a.sort((x, y) => (x.aiData?.artist || '').localeCompare(y.aiData?.artist || ''));
    default:           return a; // newest — DB already returns newest first
  }
}

function renderFlat(container) {
  const analyzing = photos.filter(p => p.status === 'analyzing');
  const queued    = photos.filter(p => p.status === 'queue');
  const errors    = photos.filter(p => p.status === 'error');
  const done      = photos.filter(p => p.status === 'done');

  let html = '';

  // Just Added spotlight
  const justAdded = done.filter(p => recentlyAddedIds.has(p.id));
  if (justAdded.length > 0) {
    const sub = justAdded.length === 1 ? '1 photo · freshly processed' : `${justAdded.length} photos · freshly processed`;
    html += `<div class="just-added-section">
      <div class="just-added-header">
        <span class="just-added-header-icon">✨</span>
        <span class="just-added-header-title">Just Added</span>
        <span class="just-added-header-sub">${sub}</span>
        <button class="just-added-dismiss" onclick="dismissJustAdded()" title="Dismiss">×</button>
      </div>
      <div class="just-added-grid-wrap">
        <div class="photo-grid">
          ${justAdded.map(p => photoCard(p)).join('')}
        </div>
      </div>
    </div>`;
  }

  // Analyzing / queued
  if (analyzing.length || queued.length) {
    const pending = [...analyzing, ...queued];
    html += `<div class="location-group">
      <div class="location-header">
        <span class="location-icon">⏳</span>
        <span class="location-name">Analyzing with Claude AI</span>
        <span class="location-sub">${pending.length} photo${pending.length > 1 ? 's' : ''}</span>
      </div>
      <div class="photo-grid">${pending.map(p => photoCard(p)).join('')}</div>
    </div>`;
  }

  // Errors
  if (errors.length) {
    html += `<div class="location-group">
      <div class="location-header">
        <span class="location-icon">⚠️</span>
        <span class="location-name" style="color:var(--bad-text)">Analysis Failed</span>
        <span class="location-sub">${errors.length} photo${errors.length > 1 ? 's' : ''}</span>
      </div>
      <div class="photo-grid">${errors.map(p => photoCard(p)).join('')}</div>
    </div>`;
  }

  // Flat grid — all done photos sorted by current sort option
  const sorted = sortAllPhotos(done);
  const visible = cardBudget().take(sorted);
  const hiddenCount = sorted.length - visible.length;
  if (visible.length) {
    html += `<div class="photo-grid">${visible.map((p, i) => photoCard(p, i === 0)).join('')}</div>`;
  }
  if (hiddenCount) html += loadMoreSentinelHtml(hiddenCount);

  container.innerHTML = html;
  armLoadMore(hiddenCount);
}

function photoCard(p, featured = false) {
  let overlay = '';
  if (p.status === 'analyzing') {
    overlay = `<div class="status-overlay overlay-analyzing"><div class="spinner"></div><span>Claude is analyzing…</span></div>`;
  } else if (p.status === 'queue') {
    overlay = `<div class="status-overlay overlay-queue"><span>⏳</span><span>Queued</span></div>`;
  } else if (p.status === 'error') {
    overlay = `<div class="status-overlay overlay-error"><span>⚠️</span><span>Analysis failed</span></div>`;
  }

  // GPS overlay badge — appears on the photo image
  const gpsBadge = (p.status === 'done' && p.locationSource === 'gps')
    ? `<div class="card-gps-badge">GPS</div>` : '';
  const communityBadge = p.userSubmitted ? `<div class="card-community-badge">Community</div>` : '';

  const cardTitle = (p.status === 'done' && p.aiData?.paintingName) ? p.aiData.paintingName : p.name;
  let infoHtml = `<div class="photo-info"><div class="photo-title">${escHtml(cardTitle)}</div>`;

  if (p.status === 'done' && p.aiData) {
    const d = p.aiData;
    const confClass = d.confidence >= 80 ? 'confidence-high' : d.confidence >= 55 ? 'confidence-med' : 'confidence-low';
    const verifiedBadge = p.verified ? `<span class="verified-badge" title="Reviewed and confirmed">✓ verified</span>` : '';
    const artistHtml = d.artist ? `<div class="card-artist">${escHtml(d.artist)}</div>` : '';
    // Movement · medium on one italic line
    const movementHtml = d.style ? `<div class="card-movement">${escHtml(d.style)}${d.medium ? ' · ' + escHtml(d.medium) : ''}</div>` : '';
    const locationHtml = d.location ? `<div class="card-location">${escHtml(d.location)}</div>` : '';
    infoHtml += `
      ${artistHtml}
      ${movementHtml}
      ${locationHtml}
      <div class="photo-meta">
        <div class="photo-meta-left">
          <span>${escHtml(d.period)}${verifiedBadge}</span>
        </div>
        <div class="photo-meta-right">
          <span class="${confClass}">✓ ${d.confidence}%</span>
          ${p.rating != null ? `<span class="card-rating${p.tier ? ' tier-' + p.tier : ''}">${p.rating % 1 === 0 ? p.rating : p.rating.toFixed(1)}</span>` : ''}
          <button class="like-btn${likedIds.has(p.id) ? ' liked' : ''}"
                  onclick="event.stopPropagation(); likePhoto('${p.id}', event)">
            <span class="heart">♡</span>${p.likes || 0}
          </button>
        </div>
      </div>`;
  } else if (p.status === 'error') {
    infoHtml += `<p class="error-msg">Error: ${escHtml(p.error || 'Unknown error')}</p>`;
    if (p.file) {
      infoHtml += `<button type="button" class="retry-btn" onclick="event.stopPropagation(); retryAnalysis('${p.id}')">↻ Retry</button>`;
    }
  }

  infoHtml += '</div>';

  const clickable = p.status === 'done';
  const featuredClass  = featured ? ' featured' : '';
  const pinnedClass    = p.pinned  ? ' pinned'   : '';
  const selectedClass  = (selectMode && selectedPhotoIds.has(p.id)) ? ' selected' : '';
  return `<div class="photo-card ${p.status}${featuredClass}${pinnedClass}${selectedClass}" data-id="${p.id}" ${clickable ? `onclick="handleCardClick('${p.id}')"` : ''}>
    ${(adminToken && Auth.isSuper()) ? `<button type="button" class="delete-btn" title="Remove photo" onclick="event.stopPropagation(); deletePhoto('${p.id}')">✕</button>` : ''}
    ${adminToken ? `<div class="select-checkbox${selectedPhotoIds.has(p.id) ? ' checked' : ''}" onclick="event.stopPropagation(); toggleCardSelection('${p.id}')">✓</div>` : ''}
    <div class="card-img-wrap">
      <img src="${p.thumbUrl || p.url}" alt="${escHtml(p.name)}" loading="lazy" decoding="async" />
      ${p.pinned ? `<div class="pinned-badge">★ FEATURED</div>` : ''}
      ${communityBadge}
      ${gpsBadge}
      ${overlay}
    </div>
    ${infoHtml}
  </div>`;
}

// ── Country names: merge spelling variants (Turkey / Türkiye, USA / United States …) so each country counts once ──
const COUNTRY_ALIASES = {
  'united states': 'United States', 'united states of america': 'United States', 'usa': 'United States', 'us': 'United States', 'u s': 'United States', 'u s a': 'United States', 'america': 'United States',
  'united kingdom': 'United Kingdom', 'uk': 'United Kingdom', 'u k': 'United Kingdom', 'great britain': 'United Kingdom', 'britain': 'United Kingdom', 'england': 'United Kingdom', 'scotland': 'United Kingdom', 'wales': 'United Kingdom', 'northern ireland': 'United Kingdom',
  'turkey': 'Türkiye', 'turkiye': 'Türkiye',
  'czechia': 'Czechia', 'czech republic': 'Czechia',
  'netherlands': 'Netherlands', 'the netherlands': 'Netherlands', 'holland': 'Netherlands',
  'russia': 'Russia', 'russian federation': 'Russia',
  'south korea': 'South Korea', 'republic of korea': 'South Korea', 'korea': 'South Korea',
  'united arab emirates': 'United Arab Emirates', 'uae': 'United Arab Emirates', 'u a e': 'United Arab Emirates',
  'china': 'China', 'peoples republic of china': 'China', 'prc': 'China',
  'vietnam': 'Vietnam', 'viet nam': 'Vietnam',
  'ivory coast': "Côte d'Ivoire", 'cote d ivoire': "Côte d'Ivoire",
  'myanmar': 'Myanmar', 'burma': 'Myanmar',
  'eswatini': 'Eswatini', 'swaziland': 'Eswatini',
  'north macedonia': 'North Macedonia', 'macedonia': 'North Macedonia'
};
function canonicalCountry(name) {
  const raw = String(name || '').trim();
  if (!raw) return '';
  const key = raw.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  return COUNTRY_ALIASES[key] || raw.replace(/\s+/g, ' ');
}
// [{ name, count }] for every country in the collection, most photos first
function countryList() {
  const m = new Map();
  photos.filter(p => p.status === 'done').forEach(p => {
    const c = canonicalCountry(p.aiData.country);
    if (c) m.set(c.toLowerCase(), { name: c, count: ((m.get(c.toLowerCase()) || {}).count || 0) + 1 });
  });
  return [...m.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
}
function toggleCountryList(force) {
  const box = document.getElementById('countryList');
  if (!box) return;
  const open = typeof force === 'boolean' ? force : box.style.display === 'none';
  if (open) {
    box.innerHTML = countryList().map(c => `<span class="country-chip">${escHtml(c.name)} <b>${c.count}</b></span>`).join('') || '<span class="country-chip">No countries yet</span>';
  }
  box.style.display = open ? '' : 'none';
  document.getElementById('countryStat')?.setAttribute('aria-expanded', open);
}

function dismissWelcome() {
  const w = document.getElementById('welcomeStrip');
  if (w) w.style.display = 'none';
  try { localStorage.setItem('welcomeDismissed', '1'); } catch (_) {}
}

function updateStats() {
  updateReviewBtn();
  const done = photos.filter(p => p.status === 'done');
  const places    = new Set(done.map(p => (p.aiData.location || '').trim().toLowerCase()).filter(Boolean)).size;
  const countries = countryList().length;
  const styles    = new Set(done.map(p => (p.aiData.style    || '').trim().toLowerCase()).filter(Boolean)).size;
  const set = (id, n, one, many) => {
    document.getElementById(id + 'Count').textContent = n;
    document.getElementById(id + 'Label').textContent = n === 1 ? one : many;
  };
  set('total', photos.length, 'work', 'works');
  set('location', places, 'place', 'places');
  set('country', countries, 'country', 'countries');
  set('style', styles, 'style', 'styles');
  // Welcome strip: shown until dismissed, once there is something to show
  const w = document.getElementById('welcomeStrip');
  if (w) {
    let dismissed = false;
    try { dismissed = localStorage.getItem('welcomeDismissed') === '1'; } catch (_) {}
    if (!dismissed && done.length && places) {
      document.getElementById('welcomeCounts').textContent =
        `${done.length} works of art found across ${places} ${places === 1 ? 'place' : 'places'}` +
        (countries ? ` in ${countries} ${countries === 1 ? 'country' : 'countries'}.` : '.');
      w.style.display = '';
    }
  }

  const pending = photos.filter(p => p.status === 'queue' || p.status === 'analyzing').length;
  document.getElementById('queueStatus').textContent = pending ? `⚡ ${pending} analyzing…` : '';
}

// ─────────────────────────────────────────────────────────────────────────────
// Filter & Sort
// ─────────────────────────────────────────────────────────────────────────────
function setFilter(filter, btn) {
  currentFilter = filter;
  resetRenderLimit();
  document.querySelectorAll('.filter-btn').forEach(b => b.classList.remove('active'));
  btn.classList.add('active');
  // Show the grouped/ungrouped toggle only for the "All" view
  const toggle = document.getElementById('groupingToggle');
  if (toggle) toggle.style.display = (filter === 'all') ? '' : 'none';
  // Selecting "All" always starts ungrouped (the toggle can still switch to Grouped afterwards)
  if (filter === 'all') {
    currentAllMode = 'flat';
    document.getElementById('groupedBtn')?.classList.remove('active');
    document.getElementById('flatBtn')?.classList.add('active');
  }
  render();
  if (filter === 'location' && googleMap) {
    setTimeout(() => google.maps.event.trigger(googleMap, 'resize'), 50);
  }
}

function setAllMode(mode) {
  currentAllMode = mode;
  resetRenderLimit();
  document.getElementById('groupedBtn').classList.toggle('active', mode === 'grouped');
  document.getElementById('flatBtn').classList.toggle('active', mode === 'flat');
  render();
}

function setSort(value) {
  currentSort = value;
  resetRenderLimit();
  render();
}

// ─────────────────────────────────────────────────────────────────────────────
// Modal
// ─────────────────────────────────────────────────────────────────────────────
let activeModalId = null;

function openModal(id) {
  const p = photos.find(x => x.id === id);
  if (!p || p.status !== 'done') return;
  activeModalId = id;

  refreshModalView(p);

  // Always start in view mode
  document.getElementById('viewMode').style.display = '';
  document.getElementById('editMode').style.display = 'none';

  document.getElementById('modalBg').classList.add('open');
  // Phones: full-page view that scrolls with the page. Larger screens: classic modal.
  if (!MobileUX.photoPage.enter(id)) {
    MobileUX.lockScroll('modal');
    try { history.replaceState(null, '', `#photo=${encodeURIComponent(id)}`); } catch (_) {}
  }
}

function refreshModalView(p) {
  const d = p.aiData;
  document.getElementById('modalImg').src = p.url;
  const displayTitle = d.paintingName || p.name;
  document.getElementById('modalTitle').innerHTML =
    escHtml(displayTitle) + (d.manuallyEdited ? ' <span class="manually-edited-badge">✎ edited</span>' : '')
    + (p.verified ? ' <span class="verified-badge">✓ verified</span>' : '');

  document.getElementById('modalTags').innerHTML = `
    <span class="tag location" style="font-size:13px">📍 ${escHtml(d.location)}</span>
    <span class="tag style"    style="font-size:13px">🎨 ${escHtml(d.style)}</span>
    <span class="tag medium"   style="font-size:13px">🖌️ ${escHtml(d.medium)}</span>
  `;
  document.getElementById('modalDesc').textContent = d.description;
  const descEl = document.getElementById('modalDesc');
  descEl.parentElement.querySelectorAll('.modal-artist-hint, .modal-artist-header').forEach(el => el.remove());
  if (d.artistHint) {
    const hintEl = document.createElement('p');
    hintEl.className = 'modal-artist-hint';
    hintEl.textContent = d.artistHint;
    const hintHeader = document.createElement('p');
    hintHeader.className = 'modal-section-title modal-artist-header';
    hintHeader.textContent = 'About the Artist';
    descEl.insertAdjacentElement('afterend', hintEl);
    descEl.insertAdjacentElement('afterend', hintHeader);
  }

  const confClass = d.confidence >= 80 ? 'confidence-high' : d.confidence >= 55 ? 'confidence-med' : 'confidence-low';
  document.getElementById('modalDetails').innerHTML = `
    ${d.paintingName ? `<div class="modal-detail" style="grid-column:1/-1"><label>Painting Name</label><span>${escHtml(d.paintingName)}</span></div>` : ''}
    ${d.artist       ? `<div class="modal-detail" style="grid-column:1/-1"><label>Artist</label><span>${escHtml(d.artist)}</span></div>` : ''}
    <div class="modal-detail"><label>Location</label><span>${escHtml(d.location)}</span></div>
    <div class="modal-detail"><label>Country</label><span>${escHtml(d.country)}</span></div>
    <div class="modal-detail"><label>Location Type</label><span>${escHtml(LocationType.classifyLocation(d.location))}</span></div>
    <div class="modal-detail"><label>Art Style</label><span>${escHtml(d.style)}</span></div>
    <div class="modal-detail"><label>Medium</label><span>${escHtml(d.medium)}</span></div>
    <div class="modal-detail"><label>Period</label><span>${escHtml(d.period)}</span></div>
    <div class="modal-detail"><label>First AI Confidence</label><span>${p.firstConfidence != null ? p.firstConfidence + '%' : '—'}</span></div>
    <div class="modal-detail"><label>Latest AI Confidence</label><span class="${confClass}">${d.confidence}%</span></div>
  `;
  const locSource = p.locationSource === 'gps'
    ? '🛰 Location from GPS metadata'
    : '✦ Location identified by Claude AI';
  const noteText = d.manuallyEdited
    ? `Originally analyzed by ${d.model || 'Claude'} · edited · ${locSource}`
    : `Analyzed by ${d.model || 'Claude'} · ${locSource}`;
  // Who added / last edited / verified it — shown to logged-in team members only
  const who = !adminToken ? '' : [
    p.addedBy    ? `Added by ${p.addedBy}` : '',
    p.editedBy   ? `edited by ${p.editedBy}` : '',
    p.verifiedBy ? `verified by ${p.verifiedBy}` : ''
  ].filter(Boolean).join(' · ');
  document.getElementById('modalNote').textContent = noteText + (who ? `\n${who}` : '');
  renderDescRating(p);

  // ── Rating section ────────────────────────────────────────────────────────
  // Plain text value — score is set via ELO comparisons on the Top Works page.
  const r = p.rating;
  const ratingValueHtml = r != null
    ? `<span class="modal-rating-value">${r.toFixed(1)}</span>`
    : `<span class="modal-rating-value unrated">Not rated</span>`;

  document.getElementById('modalRating').innerHTML = `
    <div class="modal-rating-row">
      <div class="modal-rating-label">My Rating</div>
      ${ratingValueHtml}
    </div>`;

  // Sticky action row: Like · Share (· Verify · Edit · Delete for admins)
  const liked = likedIds.has(p.id);
  document.getElementById('modalTitleLike').innerHTML = '';
  const bar = document.getElementById('modalActionBar');
  if (adminToken && review.active) {
    // Review mode: one-tap confirm / fix / skip, with progress
    bar.innerHTML = `
      <span class="review-progress">Review ${review.index + 1} of ${review.ids.length}</span>
      <button class="modal-action-btn verify" onclick="reviewConfirm()">✓ Looks right</button>
      <button class="modal-action-btn" onclick="startEdit()">✏️ Fix</button>
      <button class="modal-action-btn" onclick="reviewSkip()">Skip →</button>
      <button class="modal-action-btn" onclick="exitReview()">Done</button>`;
  } else {
    bar.innerHTML = `
    <button class="modal-action-btn${liked ? ' liked' : ''}" id="modalLikeBtn"
      onclick="likePhoto('${p.id}', event)">${liked ? '♥' : '♡'} ${p.likes || 0}</button>
    <button class="modal-action-btn" onclick="sharePhoto('${p.id}')">⤴ Share</button>
    ${adminToken ? `<span class="spacer"></span>
    <button class="modal-action-btn${p.pinned ? ' featured' : ''}" onclick="pinPhoto('${p.id}', ${p.pinned ? 'false' : 'true'})">${p.pinned ? '★ Featured' : '☆ Feature'}</button>
    <button class="modal-action-btn${p.verified ? ' verified' : ' verify'}" onclick="toggleVerify('${p.id}')">${p.verified ? '✓ Verified' : '✓ Verify'}</button>
    <button class="modal-action-btn" onclick="startEdit()">✏️ Edit</button>
    ${Auth.isSuper() ? `<button class="modal-action-btn danger" onclick="deleteFromModal()">🗑 Delete</button>` : ''}` : ''}`;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Verification & review — lets the admin confirm (or fix) the AI's answers.
// Every confirmed/fixed photo becomes training + evaluation data (see eval.js).
// ─────────────────────────────────────────────────────────────────────────────
const review = { active: false, ids: [], index: 0 };

function unverifiedIds() {
  return photos.filter(p => p.status === 'done' && !p.verified && !p.userSubmitted && p.aiData).map(p => p.id);
}

function updateReviewBtn() {
  const btn = document.getElementById('reviewBtn');
  if (!btn) return;
  const n = unverifiedIds().length;
  btn.textContent = n ? `✅ Review AI results (${n})` : '✅ All reviewed';
  btn.disabled = !n;
}

async function setVerified(p, value, source = 'verify') {
  const prev = p.verified;
  p.verified = value;
  const ok = await updatePhotoDB(p, { verified: value, source });
  if (!ok) { p.verified = prev; MobileUX.toast('Could not save — try again'); return false; }
  p.verifiedBy = value ? Auth.name() : null;
  updateReviewBtn();
  return true;
}

async function toggleVerify(id) {
  const p = photos.find(x => x.id === id);
  if (!p || !adminToken) return;
  if (await setVerified(p, !p.verified)) {
    refreshModalView(p);
    render();
    MobileUX.toast(p.verified ? 'Marked as verified' : 'Verification removed');
  }
}

function startReview() {
  if (!adminToken) return;
  const ids = unverifiedIds();
  if (!ids.length) { MobileUX.toast('Everything is already reviewed'); return; }
  review.active = true; review.ids = ids; review.index = 0;
  reviewShow();
}

function reviewShow() {
  const id = review.ids[review.index];
  if (!id) { exitReview(true); return; }
  if (!document.getElementById('modalBg').classList.contains('open')) {
    openModal(id);                       // first photo: open the usual photo view
  } else {
    activeModalId = id;
    const p = photos.find(x => x.id === id);
    refreshModalView(p);
    document.getElementById('viewMode').style.display = '';
    document.getElementById('editMode').style.display = 'none';
    document.getElementById('modal').scrollTop = 0;
    window.scrollTo?.(0, 0);
  }
}

function reviewNext() { review.index++; reviewShow(); }
function reviewSkip() { reviewNext(); }

async function reviewConfirm() {
  const p = photos.find(x => x.id === activeModalId);
  if (!p) return;
  if (await setVerified(p, true)) { render(); reviewNext(); }
}

function exitReview(finished) {
  const wasActive = review.active;
  review.active = false;
  if (wasActive && finished) MobileUX.toast('Review complete 🎉');
  const p = photos.find(x => x.id === activeModalId);
  if (p && document.getElementById('modalBg').classList.contains('open') && !finished) refreshModalView(p);
  else if (finished) closeModal();
  updateReviewBtn();
}


// Share via the native share sheet when available, else copy a deep link
async function sharePhoto(id) {
  const p = photos.find(x => x.id === id);
  if (!p) return;
  const d = p.aiData || {};
  const title = d.paintingName || p.name || 'Artwork';
  const text  = [title, d.artist, d.location].filter(Boolean).join(' — ');
  const url   = `${location.origin}${location.pathname}#photo=${encodeURIComponent(id)}`;
  try {
    if (navigator.share) { await navigator.share({ title, text, url }); return; }
  } catch (err) {
    if (err && err.name === 'AbortError') return; // user dismissed the sheet
  }
  try {
    await navigator.clipboard.writeText(url);
    MobileUX.toast('Link copied');
  } catch (_) {
    window.prompt('Copy this link', url);
  }
}

// Open a photo from a shared link (#photo=<id>)
function openPhotoFromHash() {
  const m = location.hash.match(/^#photo=(.+)$/);
  if (!m) return;
  const id = decodeURIComponent(m[1]);
  if (photos.some(x => x.id === id && x.status === 'done')) openModal(id);
}
window.addEventListener('hashchange', () => { if (!activeModalId) openPhotoFromHash(); });

document.addEventListener('keydown', e => {
  if (review.active && activeModalId && !/^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName)
      && document.getElementById('editMode').style.display === 'none') {
    if (e.key === 'Enter' || e.key.toLowerCase() === 'v') { e.preventDefault(); reviewConfirm(); return; }
    if (e.key === 'ArrowRight') { e.preventDefault(); reviewSkip(); return; }
  }
  if (e.key === 'Escape' && activeModalId && !/^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName)) closeModal();
});

function startEdit() {
  const p = photos.find(x => x.id === activeModalId);
  if (!p) return;
  const d = p.aiData;

  // Pre-fill edit fields
  document.getElementById('editPaintingName').value = d.paintingName || '';
  document.getElementById('editArtistName').value   = d.artist       || '';
  document.getElementById('editLocation').value     = d.location     || '';
  document.getElementById('editCountry').value      = d.country      || '';
  document.getElementById('editStyle').value        = d.style        || '';
  document.getElementById('editMedium').value       = d.medium       || '';
  document.getElementById('editPeriod').value       = d.period       || '';
  document.getElementById('editArtist').value       = d.artistHint   || '';
  document.getElementById('editDesc').value         = d.description  || '';
  p.regen = null;

  const conf = typeof d.confidence === 'number' ? d.confidence : 75;
  document.getElementById('editConfidence').value      = conf;
  document.getElementById('editConfidenceVal').textContent = conf + '%';

  document.getElementById('viewMode').style.display = 'none';
  document.getElementById('editMode').style.display = '';
  // Reset re-analyze status from any previous run
  const reanalyzeStatus = document.getElementById('reanalyzeStatus');
  if (reanalyzeStatus) { reanalyzeStatus.style.display = 'none'; reanalyzeStatus.textContent = ''; }
  const reanalyzeBtn = document.getElementById('reanalyzeBtn');
  if (reanalyzeBtn) { reanalyzeBtn.disabled = false; reanalyzeBtn.innerHTML = '🔄 Re-analyze with AI'; }
  document.getElementById('editLocation').focus();
}

function saveEdit() {
  const p = photos.find(x => x.id === activeModalId);
  if (!p) return;

  p.aiData.paintingName = document.getElementById('editPaintingName').value.trim() || p.aiData.paintingName;
  p.aiData.artist       = document.getElementById('editArtistName').value.trim()   || p.aiData.artist;
  const prevLocation    = p.aiData.location;
  p.aiData.location     = document.getElementById('editLocation').value.trim()     || p.aiData.location;
  if (p.aiData.location !== prevLocation) p.locationEdited = true; // original GPS no longer describes it
  p.aiData.country      = document.getElementById('editCountry').value.trim()      || p.aiData.country;
  p.aiData.style        = document.getElementById('editStyle').value.trim()        || p.aiData.style;
  p.aiData.medium       = document.getElementById('editMedium').value.trim()       || p.aiData.medium;
  p.aiData.period       = document.getElementById('editPeriod').value.trim()       || p.aiData.period;
  p.aiData.artistHint   = document.getElementById('editArtist').value.trim();
  const prevDesc = p.aiData.description, prevRating = p.descRating || null;
  p.aiData.description  = document.getElementById('editDesc').value.trim() || p.aiData.description;
  const descChanged = String(p.aiData.description || '').trim() !== String(prevDesc || '').trim();
  if (descChanged) {
    p.descRating = null; // a new description hasn't been rated yet
    // Regenerated text saved as is carries its prompt version; anything typed or tweaked does not
    p.aiData.descriptionPromptVersion = p.regen && p.regen.text === p.aiData.description ? p.regen.version : null;
    p.aiData.descriptionConfidence = p.regen && p.regen.text === p.aiData.description ? p.regen.confidence : null;
  }
  p.aiData.confidence   = parseInt(document.getElementById('editConfidence').value, 10);
  p.aiData.manuallyEdited = true;

  // Saving an edit means the admin has reviewed this photo, so it counts as verified.
  // Set this BEFORE refreshing the view so the ✓ badge and Verified button show immediately.
  p.verified = true;
  p.editedBy = p.verifiedBy = Auth.name();

  // Return to view mode and refresh
  document.getElementById('viewMode').style.display = '';
  document.getElementById('editMode').style.display = 'none';
  refreshModalView(p);

  updatePhotoDB(p, { verified: true, source: 'edit' }).then(ok => {
    if (!ok) {                       // save failed: don't claim it's verified
      p.verified = false;
      if (descChanged) p.descRating = prevRating;
      if (activeModalId === p.id) refreshModalView(p);
      render();
      MobileUX.toast('Could not save — try again');
    }
    updateReviewBtn();
  });

  // Re-render cards so grouping updates to reflect new location/style
  render();
  if (review.active) { reviewNext(); return; }
  // If map is visible, refresh it too (location may have changed)
  if (currentFilter === 'location') {
    selectedLocation = p.aiData.location;
    updateMap().then(() => {
      const entry = mapMarkers[p.aiData.location];
      if (entry) selectLocation(p.aiData.location, entry.marker, entry.infoWindow);
    });
  }
}

function cancelEdit() {
  document.getElementById('viewMode').style.display = '';
  document.getElementById('editMode').style.display = 'none';
}

function closeModal(opts) {
  document.getElementById('modalBg').classList.remove('open');
  MobileUX.unlockScroll('modal');
  if (MobileUX.photoPage.active) {
    MobileUX.photoPage.leave(opts && opts.fromPop);
  } else if (location.hash.startsWith('#photo=')) {
    try { history.replaceState(null, '', location.pathname + location.search); } catch (_) {}
  }
  activeModalId = null;
  review.active = false;
  updateReviewBtn();
}
MobileUX.photoPage.onPop = () => { if (activeModalId) closeModal({ fromPop: true }); };
function deleteFromModal() {
  const id = activeModalId;
  if (!id) return;
  closeModal();
  deletePhoto(id);
}
// ── AI description quality: a small happy / neutral / sad row in the photo window (team members only) ──
const DESC_RATINGS = [['good', '😊', 'Good'], ['ok', '😐', 'OK'], ['bad', '🙁', 'Bad']];
function renderDescRating(p) {
  const el = document.getElementById('descRatingRow');
  if (!el) return;
  if (!adminToken || !p || p.status !== 'done') { el.style.display = 'none'; return; }
  el.style.display = '';
  el.innerHTML = `<span class="desc-rating-label">How good is the AI description?</span>
    <span class="desc-rating-btns" role="group" aria-label="Rate the AI description">${DESC_RATINGS.map(([k, face, label]) =>
      `<button type="button" class="desc-rating-btn${p.descRating === k ? ' selected ' + k : ''}" title="${label}" aria-label="${label}" aria-pressed="${p.descRating === k}" onclick="setDescRating('${p.id}', '${k}')">${face}</button>`).join('')}</span>`;
}
async function setDescRating(id, rating) {
  const p = photos.find(x => String(x.id) === String(id));
  if (!p || !adminToken) return;
  const prev = p.descRating || null;
  const next = prev === rating ? null : rating;          // tap the selected face again to clear it
  p.descRating = next; renderDescRating(p);
  try {
    const res = await fetch(`${serverUrl}/api/photos/${encodeURIComponent(id)}/description-rating`, {
      method: 'PATCH', headers: authHeaders(), body: JSON.stringify({ rating: next })
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
  } catch (err) {
    p.descRating = prev; renderDescRating(p);
    const why = /HTTP 404/.test(err.message) ? 'the server needs to be redeployed with the latest server.js' : /HTTP 401/.test(err.message) ? 'please log in again' : err.message;
    MobileUX.toast('Could not save the rating: ' + why);
    console.error('Description rating failed:', err);
  }
}

async function pinPhoto(id, shouldPin) {
  const photo = photos.find(p => p.id === id);
  if (!photo || !adminToken) return;

  // Snapshot ALL pinned states before touching anything — needed for full rollback
  const prevStates = new Map(photos.map(p => [p.id, !!p.pinned]));

  // Optimistic update: if pinning, unpin everything else in the same group first
  if (shouldPin) {
    const groupKey = p => `${p.aiData?.location}|${p.aiData?.style}|${p.aiData?.artist}`;
    const group    = groupKey(photo);
    photos.forEach(p => { if (groupKey(p) === group) p.pinned = false; });
  }
  photo.pinned = shouldPin;
  render();
  if (activeModalId === id) refreshModalView(photo);

  // Sync with server
  try {
    const res = await fetch(`${serverUrl}/api/photos/${id}/pin`, {
      method:  'PATCH',
      headers: authHeaders(),
      body:    JSON.stringify({ pinned: shouldPin })
    });
    // Treat any non-2xx as an error so the catch block can roll back
    if (!res.ok) {
      const errData = await res.json().catch(() => ({}));
      throw new Error(errData.error || `Server returned ${res.status}`);
    }
    const data = await res.json();
    photo.pinned = !!data.pinned;
    render();
    if (activeModalId === id) refreshModalView(photo);
  } catch (err) {
    console.warn('Pin sync failed:', err.message);
    // Full rollback — restore every photo to its pre-click pinned state
    photos.forEach(p => { p.pinned = prevStates.get(p.id) ?? false; });
    render();
    if (activeModalId === id) refreshModalView(photo);
  }
}

async function likePhoto(id, event) {
  if (event) event.stopPropagation();
  const photo   = photos.find(p => p.id === id);
  const isLiked = likedIds.has(id);

  // Optimistic update
  if (isLiked) {
    likedIds.delete(id);
    if (photo) photo.likes = Math.max((photo.likes || 1) - 1, 0);
  } else {
    likedIds.add(id);
    if (photo) photo.likes = (photo.likes || 0) + 1;
  }
  render();
  if (activeModalId === id) refreshModalLikeBtn(photo);

  // Sync with server
  try {
    const res  = await fetch(`${serverUrl}/api/photos/${id}/like`, {
      method: isLiked ? 'DELETE' : 'POST'
    });
    const data = await res.json();
    if (photo && data.likes !== undefined) {
      photo.likes = data.likes;
      render();
      if (activeModalId === id) refreshModalLikeBtn(photo);
    }
  } catch { /* optimistic update already applied */ }
}

function refreshModalLikeBtn(photo) {
  const btn = document.getElementById('modalLikeBtn');
  if (!btn || !photo) return;
  const liked = likedIds.has(photo.id);
  btn.className = 'modal-action-btn' + (liked ? ' liked' : '');
  btn.innerHTML = `${liked ? '♥' : '♡'} ${photo.likes || 0}`;
}


function bgClick(e) { if (e.target === document.getElementById('modalBg')) closeModal(); }

// Close mobile menu when tapping outside
document.addEventListener('click', e => {
  const menu = document.getElementById('headerMobileMenu');
  if (!menu) return;
  if (!e.target.closest('#headerMobileMenu') && !e.target.closest('.header-hamburger')) {
    menu.classList.remove('open');
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// Map
// ─────────────────────────────────────────────────────────────────────────────
let googleMap = null;
let mapMarkers = {};       // loc → { marker, coords, infoWindow }
let selectedLocation = null;
let _mapFitDone = false;
const geocodeCache = {};

// Coordinate lookup for 60+ known venues (no API call needed for these)
async function geocodeLocation(locationStr) {
  if (geocodeCache[locationStr]) return geocodeCache[locationStr];
  if (!serverUrl) return null;
  try {
    const res  = await fetch(`${serverUrl}/api/places?input=${encodeURIComponent(locationStr)}&sessiontoken=geocode`);
    const data = await res.json();
    const first = data.suggestions?.[0];
    if (first?.placePrediction?.placeId) {
      const det = await fetch(`${serverUrl}/api/place-details?place_id=${encodeURIComponent(first.placePrediction.placeId)}&sessiontoken=geocode`);
      const d   = await det.json();
      if (d.location) {
        const coords = [d.location.latitude, d.location.longitude];
        geocodeCache[locationStr] = coords;
        return coords;
      }
    }
  } catch (_) { /* ignore */ }
  return null;
}

// ── Google Maps bootstrap ─────────────────────────────────────────────────────
let mapsReady = false;
let mapsLoadPromise = null;

function loadGoogleMaps() {
  if (mapsReady) return Promise.resolve();
  if (mapsLoadPromise) return mapsLoadPromise;
  if (!serverUrl) return Promise.resolve();

  mapsLoadPromise = fetch(`${serverUrl}/api/config`)
    .then(r => r.json())
    .then(cfg => {
      if (!cfg.mapsApiKey) throw new Error('No Maps API key');
      return new Promise((resolve, reject) => {
        window._gmapsReady = () => { mapsReady = true; resolve(); };
        const s = document.createElement('script');
        s.src = `https://maps.googleapis.com/maps/api/js?key=${encodeURIComponent(cfg.mapsApiKey)}&callback=_gmapsReady`;
        s.async = true;
        s.onerror = reject;
        document.head.appendChild(s);
      });
    })
    .catch(e => { console.warn('Google Maps failed to load:', e.message); mapsLoadPromise = null; });

  return mapsLoadPromise;
}

function initMap(view = { center: { lat: 40.7831, lng: -73.9712 }, zoom: 13 }) {
  if (googleMap || !window.google?.maps) return;
  googleMap = new google.maps.Map(document.getElementById('map'), {
    ...view,
    colorScheme: Theme.isDark() ? 'DARK' : 'LIGHT',
    gestureHandling: MobileUX.isMobile() ? 'greedy' : 'auto',
    mapTypeControl: false,
    streetViewControl: false,
    fullscreenControl: false,
  });
  // Refresh sidebar list whenever the map is panned or zoomed
  googleMap.addListener('idle', updateLocationList);
}

// Google Maps can't change its color scheme after creation, so rebuild it in place and move the markers over
window.addEventListener('themechange', () => {
  if (!googleMap) return;
  const view = { center: googleMap.getCenter(), zoom: googleMap.getZoom() };
  const el = document.getElementById('map');
  el.replaceWith(el.cloneNode(false));
  googleMap = null;
  initMap(view);
  Object.values(mapMarkers).forEach(({ marker, infoWindow }) => { infoWindow?.close(); marker.setMap(googleMap); });
});

async function updateMap() {
  await loadGoogleMaps();
  initMap();
  if (!googleMap) return;

  // Group completed photos by their AI-identified location
  const done = photos.filter(p => p.status === 'done' && p.aiData?.location);
  const groups = {};
  done.forEach(p => {
    const loc = p.aiData.location;
    if (!groups[loc]) groups[loc] = [];
    groups[loc].push(p);
  });

  // Remove markers for locations no longer present
  const currentLocations = new Set(Object.keys(groups));
  Object.keys(mapMarkers).forEach(loc => {
    if (!currentLocations.has(loc)) {
      mapMarkers[loc].marker.setMap(null);
      mapMarkers[loc].infoWindow?.close();
      delete mapMarkers[loc];
    }
  });

  const bounds = new google.maps.LatLngBounds();
  let hasCoords = false;

  for (const [loc, items] of Object.entries(groups)) {
    // Re-use cached coords if marker already exists for this location
    let coords = mapMarkers[loc]?.coords;
    if (!coords) {
      // The marker must match the (possibly edited) location name, so geocode that name
      // first. Original photo GPS is only a fallback, because it describes where the photo
      // was taken, not where the user says the artwork is.
      coords = await geocodeLocation(loc);
      if (!coords) {
        const photoWithGPS = items.find(p => p.gpsCoords && !p.locationEdited);
        coords = photoWithGPS ? photoWithGPS.gpsCoords : null;
      }
    }
    if (!coords) continue;

    const latLng = { lat: coords[0], lng: coords[1] };
    bounds.extend(latLng);
    hasCoords = true;

    if (mapMarkers[loc]) {
      // Just refresh the photo count on the existing marker
      const pin = mapMarkers[loc].el;
      if (pin) pin.textContent = items.length;
      // Refresh infoWindow content
      mapMarkers[loc].infoWindow.setContent(
        `<div class="map-popup"><strong>${escHtml(loc)}</strong><span>${items.length} photo${items.length > 1 ? 's' : ''}</span></div>`
      );
    } else {
      const isSelected = selectedLocation === loc;

      // Build a custom styled marker using a circle + label
      const marker = new google.maps.Marker({
        position: latLng,
        map: googleMap,
        title: loc,
        label: { text: String(items.length), color: '#ffffff', fontWeight: '700', fontSize: '12px' },
        icon: {
          path: google.maps.SymbolPath.CIRCLE,
          scale: 18,
          fillColor:   isSelected ? '#8f0101' : '#e05c2e',
          fillOpacity: 1,
          strokeColor: '#ffffff',
          strokeWeight: 2,
        },
        zIndex: isSelected ? 10 : 1,
      });

      const infoWindow = new google.maps.InfoWindow({
        content: `<div class="map-popup"><strong>${escHtml(loc)}</strong><span>${items.length} photo${items.length > 1 ? 's' : ''}</span></div>`
      });

      marker.addListener('click', () => selectLocation(loc, marker, infoWindow));
      mapMarkers[loc] = { marker, coords, el: marker.label, infoWindow };
    }
  }

  // Clear selected location if it was deleted
  if (selectedLocation && !groups[selectedLocation]) {
    selectedLocation = null;
  }

  // Always refresh the sidebar list after markers are updated
  updateLocationList();

  // On first load, if all markers are far from the default Manhattan view, fit to them.
  if (hasCoords && !selectedLocation && !_mapFitDone) {
    _mapFitDone = true;
    const manhatLat = 40.7831, manhatLng = -73.9712;
    const anyNearManhattan = Object.values(mapMarkers).some(({ coords }) =>
      coords && Math.abs(coords[0] - manhatLat) < 5 && Math.abs(coords[1] - manhatLng) < 10
    );
    if (!anyNearManhattan) {
      if (Object.keys(groups).length === 1) {
        const only = Object.values(mapMarkers)[0];
        googleMap.setCenter({ lat: only.coords[0], lng: only.coords[1] });
        googleMap.setZoom(12);
      } else {
        googleMap.fitBounds(bounds, { top: 40, right: 40, bottom: 40, left: 40 });
      }
    }
  }
}

function selectLocation(loc, marker, infoWindow) {
  // Deselect all markers (reset to orange)
  Object.values(mapMarkers).forEach(({ marker: m, infoWindow: iw }) => {
    m.setIcon({ ...m.getIcon(), fillColor: '#e05c2e', scale: 18 });
    m.setZIndex(1);
    iw?.close();
  });

  selectedLocation = loc;

  // Highlight selected marker (dark red)
  marker.setIcon({ ...marker.getIcon(), fillColor: '#8f0101', scale: 21 });
  marker.setZIndex(10);
  infoWindow.open({ map: googleMap, anchor: marker });

  // Refresh sidebar list with updated active state
  updateLocationList();
  collapseSheet(); // phones: tuck the list away so the map and gallery stay in view

  // Render gallery below the map
  const items = photos.filter(p => p.status === 'done' && p.aiData.location === loc);
  renderMapGallery(loc, items);

  const coords = mapMarkers[loc]?.coords;
  if (coords) {
    googleMap.panTo({ lat: coords[0], lng: coords[1] });
    if (googleMap.getZoom() < 12) googleMap.setZoom(12);
  }

  // Scroll gallery into view smoothly
  setTimeout(() => {
    document.getElementById('mapGallery')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }, 350);
}

function updateLocationList() {
  if (!googleMap) return;
  const bounds = googleMap.getBounds();
  const center = googleMap.getCenter();
  // Bounds can be null before tiles finish loading — retry once after a tick
  if (!bounds || !center) {
    setTimeout(updateLocationList, 200);
    return;
  }

  // Build groups from done photos
  const done = photos.filter(p => p.status === 'done' && p.aiData?.location);
  const groups = {};
  done.forEach(p => {
    const loc = p.aiData.location;
    if (!groups[loc]) groups[loc] = [];
    groups[loc].push(p);
  });

  // Keep only locations whose marker is within the current map bounds
  const visible = Object.entries(groups).filter(([loc]) => {
    const coords = mapMarkers[loc]?.coords;
    return coords && bounds.contains({ lat: coords[0], lng: coords[1] });
  });

  // Sort by distance from map center (Euclidean — fine for city-scale)
  const clat = center.lat(), clng = center.lng();
  visible.sort(([locA], [locB]) => {
    const cA = mapMarkers[locA].coords;
    const cB = mapMarkers[locB].coords;
    const dA = (cA[0] - clat) ** 2 + (cA[1] - clng) ** 2;
    const dB = (cB[0] - clat) ** 2 + (cB[1] - clng) ** 2;
    return dA - dB;
  });

  renderSidebarList(visible.slice(0, 5));
}

function renderSidebarList(entries) {
  const list = document.getElementById('sidebarList');
  if (!list) return;

  if (!entries.length) {
    list.innerHTML = '<div class="sidebar-empty-msg">No locations visible<br>in current map view.<br>Try zooming out.</div>';
    return;
  }

  list.innerHTML = entries.map(([loc, items]) => {
    const isActive = selectedLocation === loc;
    const country = items[0]?.aiData?.country || '';
    const meta = `${country}${country ? ' · ' : ''}${items.length} photo${items.length > 1 ? 's' : ''}`;
    const thumbsHtml = items.slice(0, 3).map(p =>
      `<img class="sidebar-loc-thumb" src="${p.thumbUrl || p.url}" alt="${escHtml(p.aiData?.paintingName || p.name)}" loading="lazy" />`
    ).join('');
    const moreHtml = items.length > 3
      ? `<div class="sidebar-loc-thumb sidebar-loc-more">+${items.length - 3}</div>` : '';

    return `
      <div class="sidebar-loc-row${isActive ? ' active' : ''}" onclick="selectLocationByName(${escHtml(JSON.stringify(loc))})">
        <div class="sidebar-loc-name">${escHtml(loc)}</div>
        <div class="sidebar-loc-meta">${escHtml(meta)}</div>
        <div class="sidebar-loc-thumbs">${thumbsHtml}${moreHtml}</div>
      </div>`;
  }).join('');
}

// ── Phone map: draggable bottom sheet (peek ↔ half ↔ full) ───────────────────
const SHEET_PEEK_PX = 104;
const SHEET_STATES = ['sheet-peek', 'sheet-half', 'sheet-full'];
function setSheetState(state) {
  const sheet = document.getElementById('mapSidebar');
  if (!sheet) return;
  SHEET_STATES.forEach(c => sheet.classList.toggle(c, c === state));
  sheet.style.transform = '';
}
function collapseSheet() { if (MobileUX.isMobile()) setSheetState('sheet-peek'); }

(function initMapSheet() {
  const sheet  = document.getElementById('mapSidebar');
  const grips  = [document.getElementById('sheetHandle'), document.getElementById('sidebarHeader')].filter(Boolean);
  if (!sheet || !grips.length) return;
  let startY = 0, startT = 0, lastT = 0, dragging = false, moved = false;
  const currentState = () => SHEET_STATES.find(c => sheet.classList.contains(c)) || 'sheet-peek';
  const translateOf = state => {
    const h = sheet.offsetHeight;
    return state === 'sheet-full' ? 0 : state === 'sheet-half' ? h * 0.46 : h - SHEET_PEEK_PX;
  };

  grips.forEach(el => {
    el.addEventListener('touchstart', e => {
      if (!MobileUX.isMobile() || e.touches.length !== 1) return;
      dragging = true; moved = false;
      startY = e.touches[0].clientY;
      startT = translateOf(currentState());
      lastT = startT;
      sheet.classList.add('dragging');
    }, { passive: true });
    el.addEventListener('touchmove', e => {
      if (!dragging) return;
      const dy = e.touches[0].clientY - startY;
      if (Math.abs(dy) > 4) moved = true;
      lastT = Math.min(sheet.offsetHeight - SHEET_PEEK_PX, Math.max(0, startT + dy));
      sheet.style.transform = `translateY(${lastT}px)`;
    }, { passive: true });
    const finish = () => {
      if (!dragging) return;
      dragging = false;
      sheet.classList.remove('dragging');
      if (!moved) { // a tap toggles peek ↔ half
        setSheetState(currentState() === 'sheet-peek' ? 'sheet-half' : 'sheet-peek');
        return;
      }
      const nearest = SHEET_STATES
        .map(st => [st, Math.abs(translateOf(st) - lastT)])
        .sort((a, b) => a[1] - b[1])[0][0];
      setSheetState(nearest);
    };
    el.addEventListener('touchend', finish, { passive: true });
    el.addEventListener('touchcancel', finish, { passive: true });
  });

  // Keyboard access for the handle
  const handle = document.getElementById('sheetHandle');
  if (handle) {
    handle.tabIndex = 0;
    handle.addEventListener('keydown', e => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      e.preventDefault();
      const i = SHEET_STATES.indexOf(currentState());
      setSheetState(SHEET_STATES[(i + 1) % SHEET_STATES.length]);
    });
  }
  // Leaving phone width: drop any inline drag transform
  matchMedia('(max-width: 767px)').addEventListener?.('change', ev => { if (!ev.matches) sheet.style.transform = ''; });
})();

function selectLocationByName(loc) {
  const entry = mapMarkers[loc];
  if (!entry) return;
  selectLocation(loc, entry.marker, entry.infoWindow);
}

function renderMapGallery(loc, items) {
  const gallery = document.getElementById('mapGallery');
  if (!gallery) return;

  if (!loc || !items.length) {
    gallery.style.display = 'none';
    return;
  }

  const country = items[0]?.aiData?.country || '';
  const sub = `${country}${country ? ' · ' : ''}${items.length} photo${items.length > 1 ? 's' : ''}`;

  // Pinned first, then by likes descending
  const sorted = [...items].sort((a, b) => {
    if (a.pinned && !b.pinned) return -1;
    if (!a.pinned && b.pinned) return 1;
    return (b.likes || 0) - (a.likes || 0);
  });

  gallery.innerHTML = `
    <div class="location-group" style="margin-bottom:0">
      <div class="location-header">
        <span class="location-icon">📍</span>
        <span class="location-name">${escHtml(loc)}</span>
        <span class="location-sub">${escHtml(sub)}</span>
      </div>
      <div class="photo-grid">
        ${sorted.map((p, i) => photoCard(p, i === 0 && sorted.length >= 3)).join('')}
      </div>
    </div>`;
  gallery.style.display = '';
}

window.addEventListener('dragover', e => e.preventDefault());
window.addEventListener('drop', e => {
  e.preventDefault();
  if (adminToken) handleFiles(e.dataTransfer.files);
});

// ─────────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────────
function escHtml(str) {
  return String(str || '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}

// Proxy server URL — update this if you redeploy to a new Railway URL
serverUrl = 'https://art-pokedex-production.up.railway.app';

// Sync currentFilter from whichever filter button has the 'active' class in the HTML.
// This makes the HTML the single source of truth so the two never get out of sync
// (e.g. if the browser has a cached version of this script).
(function syncFilterFromDOM() {
  const activeBtn = document.querySelector('.filter-btn.active');
  if (activeBtn) {
    const m = activeBtn.getAttribute('onclick')?.match(/setFilter\('(\w+)'/);
    if (m && m[1]) currentFilter = m[1];
  }
  // Ensure the grouping toggle is hidden for any non-'all' filter
  const toggle = document.getElementById('groupingToggle');
  if (toggle) toggle.style.display = currentFilter === 'all' ? '' : 'none';
})();

// Restore admin session from localStorage (persists across page refreshes)
// (Skips tokens whose JWT has expired — the server rejects those with 401, which
// used to make uploads silently fail to save while the UI still looked logged in.)
try {
  const saved = localStorage.getItem('adminToken');
  if (saved && !isTokenExpired(saved)) {
    adminToken = saved;
    updateAdminUI();
  } else if (saved) {
    localStorage.removeItem('adminToken');
  }
} catch (_) {}


// Sliding session: swap the current admin token for a fresh one so it never lapses
// while the site is in use. Runs on load and whenever the tab becomes visible again.
async function refreshAdminToken() {
  if (!adminToken) return;
  try {
    const res = await fetch(`${serverUrl}/api/refresh`, { method: 'POST', headers: { 'content-type': 'application/json', 'Authorization': `Bearer ${adminToken}` } });
    if (!res.ok) return; // 401 is handled by the global fetch wrapper
    const data = await res.json();
    if (data.token) { adminToken = data.token; try { localStorage.setItem('adminToken', adminToken); } catch (_) {} }
  } catch (_) {}
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') refreshAdminToken(); });
refreshAdminToken();

// Load any previously saved photos from the database
loadSavedPhotos();
