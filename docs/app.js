const WORKER_URL = "https://wheres-dad-api.bt4y1or.workers.dev";
const VERCEL_ADSB_URL = "https://wheres-my-pilot-rho.vercel.app/api/adsb";
const CFG_KEY = "wheres_dad_cfg_v1";
const AIRBORNE_MEM_KEY = "wmp_airborne_mem_v2";
const NO_ADSB_AIRPORTS = new Set(["LOS", "ACC", "DSS", "DKR", "ABJ", "ROB", "FNA", "FIH", "LAD", "NBO", "ADD"]);
let cfAdsbCooldownUntil = 0;
let lastSeenNearDest = { key: "", ts: 0 };
let statusCache = {}; // keyed by legKey -> { ts, data }
let serverLastFix = {}; // keyed by callsign -> { lat, lon, alt_ft, gs_kt, ts } from Worker D1
const STATUS_POLL_MS = 15 * 60 * 1000; // max 1 flight-status API call per 15 min per leg

let activeFacts = (window.GENERAL_PILOT_FACTS || []).slice();
let activeAircraftFamily = null;

function detectAircraftFamily(code) {
  const c = String(code || "").trim().toUpperCase();
  if (!c) return null;
  if (/^(B?717|712)/.test(c)) return "717";
  if (/^(A?22[013]|BCS[13])/.test(c)) return "220";
  if (/^(A?319|A?32[A-Z0-9]|3N[A-Z0-9])/.test(c)) return "320";
  if (/^(B?73[789]|73[HJR])/.test(c)) return "737";
  if (/^(B?75[237]|75[DGHSY])/.test(c)) return "757";
  if (/^(B?76[347]|76[DKLZ])/.test(c)) return "767";
  if (/^(A?33[0239]|3M[23])/.test(c)) return "330";
  if (/^(A?35[09]|35[HL])/.test(c)) return "350";
  return null;
}

function updatePilotFactsPool(events, activeLeg, nextLeg) {
  let fam = detectAircraftFamily(activeLeg && activeLeg.aircraft) || detectAircraftFamily(nextLeg && nextLeg.aircraft);
  if (!fam && events && events.length) {
    const counts = {};
    for (const ev of events) {
      if (ev.kind !== "trip") continue;
      for (const leg of (ev.legs || [])) {
        const f = detectAircraftFamily(leg.aircraft);
        if (f) counts[f] = (counts[f] || 0) + 1;
      }
    }
    let best = null, bestN = 0;
    for (const [k, n] of Object.entries(counts)) {
      if (n > bestN) { best = k; bestN = n; }
    }
    fam = best;
  }
  if (fam === activeAircraftFamily && activeFacts.length) return;
  activeAircraftFamily = fam;
  const gen = window.GENERAL_PILOT_FACTS || [];
  const spec = (fam && window.AIRCRAFT_FACTS && window.AIRCRAFT_FACTS[fam]) ? window.AIRCRAFT_FACTS[fam] : [];
  activeFacts = gen.concat(spec);
  if (factIdx >= activeFacts.length) factIdx = Math.floor(Math.random() * Math.max(1, activeFacts.length));
  showFact();
}

const MONTH_MAP = { JAN:0, FEB:1, MAR:2, APR:3, MAY:4, JUN:5, JUL:6, AUG:7, SEP:8, OCT:9, NOV:10, DEC:11 };

const PILOT_PERSONAS = {
  pilot: {
    appTitle: "Where's My Pilot?",
    subject: "Your pilot",
    subjectLower: "your pilot",
    poss: "Your pilot's",
    possLower: "your pilot's",
    nextSubj: "Next up: flying to",
    nextTrip: "Next trip starts",
    waveBtn: "👋 Wave to My Pilot!",
    waveTo: "to your pilot",
    noteFrom: "💬 Note from Your Pilot",
    sendTo: "📻 Send a Message to Your Pilot",
    whereIs: "Where My Pilot Is",
    tripPlaces: "📍 Places on This Trip",
    passport: "🏆 Pilot's Explorer Passport",
    citiesTitle: "🏙️ Cities Visited",
    statesTitle: "🇺🇸 States Visited",
    parentIcon: "🧑‍✈️",
    setupTitle: "✈️ Set Up Where's My Pilot?",
    noIntl: (s) => `No international stamps yet${s} — stay tuned for the next overseas adventure! ✈️`,
  },
  dad: {
    appTitle: "Where's Dad?",
    subject: "Dad",
    subjectLower: "Dad",
    poss: "Dad's",
    possLower: "Dad's",
    nextSubj: "Next he flies to",
    nextTrip: "His next trip starts",
    waveBtn: "👋 Wave to Dad!",
    waveTo: "to Dad",
    noteFrom: "💬 Note from Dad",
    sendTo: "📻 Send a Message to Dad",
    whereIs: "Where Dad Is",
    tripPlaces: "📍 Places on Dad's Trip",
    passport: "🏆 Dad's Explorer Passport",
    citiesTitle: "🏙️ Cities Dad Has Visited",
    statesTitle: "🇺🇸 States Dad Has Visited",
    parentIcon: "👨‍✈️",
    setupTitle: "✈️ Set Up Where's Dad?",
    noIntl: (s) => `No international stamps yet${s} — stay tuned for Dad's next overseas adventure! ✈️`,
  },
  mom: {
    appTitle: "Where's Mom?",
    subject: "Mom",
    subjectLower: "Mom",
    poss: "Mom's",
    possLower: "Mom's",
    nextSubj: "Next she flies to",
    nextTrip: "Her next trip starts",
    waveBtn: "👋 Wave to Mom!",
    waveTo: "to Mom",
    noteFrom: "💬 Note from Mom",
    sendTo: "📻 Send a Message to Mom",
    whereIs: "Where Mom Is",
    tripPlaces: "📍 Places on Mom's Trip",
    passport: "🏆 Mom's Explorer Passport",
    citiesTitle: "🏙️ Cities Mom Has Visited",
    statesTitle: "🇺🇸 States Mom Has Visited",
    parentIcon: "👩‍✈️",
    setupTitle: "✈️ Set Up Where's Mom?",
    noIntl: (s) => `No international stamps yet${s} — stay tuned for Mom's next overseas adventure! ✈️`,
  },
};

function getPersona() {
  return PILOT_PERSONAS[cfg.persona] || PILOT_PERSONAS.pilot;
}

function applyPersona() {
  const P = getPersona();
  document.title = `✈️ ${P.appTitle}`;
  const setTxt = (id, t) => { const el = document.getElementById(id); if (el) el.textContent = t; };
  setTxt("brandTitle", `✈️ ${P.appTitle}`);
  setTxt("btnViewParent", `${P.parentIcon} Parent View`);
  setTxt("dadNoteLbl", P.noteFrom);
  setTxt("waveBtn", P.waveBtn);
  setTxt("kidMsgTitle", P.sendTo);
  setTxt("tripPlacesTitle", P.tripPlaces);
  setTxt("passportTitle", P.passport);
  setTxt("citiesTitle", P.citiesTitle);
  setTxt("statesTitle", P.statesTitle);
  setTxt("setupTitle", P.setupTitle);
  document.querySelectorAll(".back-home-btn").forEach(b => { b.textContent = `⬅️ Back to ${P.appTitle}`; });
  showFact();
}

let cfg = {
  icalUrl: "",
  homeCity: "Atlanta, GA",
  homeIata: "ATL",
  homeLat: 33.6407,
  homeLon: -84.4277,
  homeTz: Intl.DateTimeFormat().resolvedOptions().timeZone || "America/New_York",
  persona: "pilot",
};

let currentView = "kids";
let passportScope = "all";
let familyId = null;
let lastData = null;
let waves = 0;
let factIdx = Math.floor(Math.random() * Math.max(1, activeFacts.length));
let deviceWeather = null;
let deviceWeatherTs = 0;
let lastHomeWeather = null;
let icsCache = { ts: 0, events: [] };
let weatherCache = {};
let hasFitBounds = false;
let lastMapMode = null;
let lastFocusCenter = null;
let lastFocusPts = [];
let lastFocusZoom = null;
let isFlying = false;
let pollIntervalMs = 60000;
let pollTimer = null;
let planeMarker = null;
let glideTimer = null;
let glideState = null;

function stepLatLon(lat, lon, headingDeg, gsKt, dtSec) {
  const distKm = (gsKt * 1.852 / 3600) * dtSec;
  const rad = headingDeg * Math.PI / 180;
  const dLat = (distKm * Math.cos(rad)) / 111.32;
  const dLon = (distKm * Math.sin(rad)) / (111.32 * Math.max(0.1, Math.cos(lat * Math.PI / 180)));
  return [lat + dLat, lon + dLon];
}

function stopPlaneGlide() {
  if (glideTimer) { clearInterval(glideTimer); glideTimer = null; }
  glideState = null;
}

function startPlaneGlide(marker, lat, lon, heading, gsKt, destInfo) {
  stopPlaneGlide();
  if (!marker || heading == null || !gsKt || gsKt < 80) return;
  const initDistD = destInfo ? haversineMiles(lat, lon, destInfo.lat, destInfo.lon) : null;
  glideState = { marker, lat, lon, heading, gsKt, tsMs: Date.now(), destInfo, lastDistD: initDistD };
  glideTimer = setInterval(() => {
    if (document.hidden || !glideState || !glideState.marker) return;
    const dtSec = Math.min(25, (Date.now() - glideState.tsMs) / 1000);
    if (dtSec <= 0) return;
    const [nLat, nLon] = stepLatLon(glideState.lat, glideState.lon, glideState.heading, glideState.gsKt, dtSec);
    if (glideState.destInfo) {
      const dNow = haversineMiles(nLat, nLon, glideState.destInfo.lat, glideState.destInfo.lon);
      if (dNow > glideState.lastDistD + 0.5 && glideState.lastDistD < 15) return;
      glideState.lastDistD = dNow;
    }
    glideState.marker.setLatLng([nLat, nLon]);
  }, 250);
}

// Twinkling stars
(() => {
  const box = document.getElementById("stars");
  for (let i = 0; i < 55; i++) {
    const s = document.createElement("div");
    s.className = "star";
    s.style.left = (Math.random() * 100) + "%";
    s.style.top = (Math.random() * 75) + "%";
    s.style.animationDelay = (Math.random() * 2.5) + "s";
    box.appendChild(s);
  }
})();

// Leaflet map setup (zero API keys: OSM Standard + Esri Satellite)
let map = L.map("map", { zoomControl: true, minZoom: 2 }).setView([35.5, -84.5], 5);
const TILE_LAYERS = {
  standard: L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", { maxZoom: 18, attribution: "&copy; OpenStreetMap" }),
  satellite: L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}", { maxZoom: 18, attribution: "&copy; Esri World Imagery" }),
};
let activeTile = TILE_LAYERS.standard.addTo(map);
let layerGroup = L.layerGroup().addTo(map);

function setMapStyle(style) {
  if (!TILE_LAYERS[style]) return;
  map.removeLayer(activeTile);
  activeTile = TILE_LAYERS[style].addTo(map);
  document.querySelectorAll(".style-btn[data-style]").forEach(b => b.classList.toggle("active", b.dataset.style === style));
}

function applyMapFocus(mode, center, pts, zoom, pad = 42) {
  map.invalidateSize(false);
  if (mode === "taxi" && center && center[0] != null) {
    map.setView(center, zoom || 14);
    return;
  }
  if (mode === "airborne" && pts && pts.length >= 2) {
    map.fitBounds(pts, { padding: [pad, pad], maxZoom: 10 });
    return;
  }
  const cLat = (center && center[0] != null) ? center[0] : cfg.homeLat;
  const cLon = (center && center[1] != null) ? center[1] : cfg.homeLon;
  let maxDLat = 0, maxDLon = 0;
  for (const [lat, lon] of (pts || [])) {
    if (lat == null || lon == null) continue;
    maxDLat = Math.max(maxDLat, Math.abs(lat - cLat));
    maxDLon = Math.max(maxDLon, Math.abs(lon - cLon));
  }
  if (maxDLat < 0.05 && maxDLon < 0.05) {
    map.setView([cLat, cLon], 7);
    return;
  }
  map.fitBounds([
    [cLat - maxDLat, cLon - maxDLon],
    [cLat + maxDLat, cLon + maxDLon],
  ], { padding: [pad, pad], maxZoom: 10 });
}

function toggleFullscreen() {
  const wrap = document.getElementById("mapWrap");
  const isFs = wrap.classList.toggle("fullscreen");
  document.getElementById("fsBtn").textContent = isFs ? "✕ Exit Full Screen" : "⛶ Full Screen";
  setTimeout(() => {
    map.invalidateSize();
    applyMapFocus(lastMapMode, lastFocusCenter, lastFocusPts, lastFocusZoom, 38);
  }, 120);
}

function personalizeFact(text) {
  const key = (cfg && cfg.persona) || "pilot";
  if (key === "dad") return text;
  if (key === "mom") {
    return text.replace(/\bDad's\b/g, "Mom's").replace(/\bDad\b/g, "Mom").replace(/\bhis\b/g, "her");
  }
  return text
    .replace(/^([^\w]*)\bDad's\b/, "$1Your pilot's")
    .replace(/^([^\w]*)\bDad\b/, "$1Your pilot")
    .replace(/\bDad's\b/g, "your pilot's")
    .replace(/\bDad\b/g, "your pilot")
    .replace(/\bhis\b/g, "their");
}
function showFact() { if (!activeFacts.length) return; document.getElementById("funFactText").textContent = "⭐ Fun Pilot Fact: " + personalizeFact(activeFacts[factIdx % activeFacts.length]); }
function nextFact() { if (!activeFacts.length) return; factIdx = (factIdx + 1) % activeFacts.length; showFact(); }
showFact();

function shortCity(c) { return (c || "").split(",")[0].trim() || c || ""; }

function airportInfo(iata) {
  const a = window.AIRPORTS && window.AIRPORTS[iata];
  if (a) return a;
  return { city: iata, lat: cfg.homeLat, lon: cfg.homeLon, tz: cfg.homeTz };
}

function nearestAirportCode(lat, lon, maxMiles = 25) {
  if (!window.AIRPORTS || lat == null || lon == null) return "";
  let best = "", bestD = maxMiles;
  for (const [code, info] of Object.entries(window.AIRPORTS)) {
    if (!info || info.lat == null || info.lon == null) continue;
    const d = haversineMiles(lat, lon, info.lat, info.lon);
    if (d < bestD) { bestD = d; best = code; }
  }
  return best;
}

function haversineMiles(lat1, lon1, lat2, lon2) {
  const R = 3958.8;
  const toRad = d => d * Math.PI / 180;
  const dLat = toRad(lat2 - lat1), dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat/2)**2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon/2)**2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

function bearingDeg(lat1, lon1, lat2, lon2) {
  const toRad = d => d * Math.PI / 180;
  const p1 = toRad(lat1), p2 = toRad(lat2), dl = toRad(lon2 - lon1);
  const y = Math.sin(dl) * Math.cos(p2);
  const x = Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl);
  return ((Math.atan2(y, x) * 180 / Math.PI) + 360) % 360;
}

// Great-circle interpolation (returns [lat, lon] at fraction f in [0, 1])
function greatCirclePoint(lat1, lon1, lat2, lon2, f) {
  const toRad = d => d * Math.PI / 180, toDeg = r => r * 180 / Math.PI;
  const p1 = toRad(lat1), l1 = toRad(lon1), p2 = toRad(lat2), l2 = toRad(lon2);
  const x1 = Math.cos(p1) * Math.cos(l1), y1 = Math.cos(p1) * Math.sin(l1), z1 = Math.sin(p1);
  const x2 = Math.cos(p2) * Math.cos(l2), y2 = Math.cos(p2) * Math.sin(l2), z2 = Math.sin(p2);
  const dot = Math.max(-1, Math.min(1, x1 * x2 + y1 * y2 + z1 * z2));
  const omega = Math.acos(dot);
  if (omega < 1e-5) return [lat1 + (lat2 - lat1) * f, lon1 + (lon2 - lon1) * f];
  const sinO = Math.sin(omega);
  const a = Math.sin((1 - f) * omega) / sinO;
  const b = Math.sin(f * omega) / sinO;
  const x = a * x1 + b * x2, y = a * y1 + b * y2, z = a * z1 + b * z2;
  return [toDeg(Math.atan2(z, Math.sqrt(x * x + y * y))), toDeg(Math.atan2(y, x))];
}

function unwrapLon(lon, refLon) {
  let l = lon;
  while (l - refLon > 180) l -= 360;
  while (l - refLon < -180) l += 360;
  return l;
}

function greatCircleArc(lat1, lon1, lat2, lon2, steps = 32) {
  const dist = haversineMiles(lat1, lon1, lat2, lon2);
  const uLon2 = unwrapLon(lon2, lon1);
  if (dist < 1000) return [[lat1, lon1], [lat2, uLon2]];
  const pts = [];
  let prevLon = lon1;
  for (let i = 0; i <= steps; i++) {
    const [la, lo] = greatCirclePoint(lat1, lon1, lat2, lon2, i / steps);
    const uLo = unwrapLon(lo, prevLon);
    pts.push([la, uLo]);
    prevLon = uLo;
  }
  return pts;
}

function loadAirborneMem(legKey) {
  try {
    const m = JSON.parse(localStorage.getItem(AIRBORNE_MEM_KEY) || "null");
    if (m && m.key === legKey && (Date.now() / 1000 - m.ts) < 20 * 3600) return m;
  } catch {}
  return null;
}

function saveAirborneMem(legKey, data) {
  try {
    localStorage.setItem(AIRBORNE_MEM_KEY, JSON.stringify({ key: legKey, ts: Math.floor(Date.now() / 1000), ...data }));
  } catch {}
}

function getBestAirborneMem(legKey, callsign, minDepUtc, dInfo) {
  const local = loadAirborneMem(legKey);
  const srv = serverLastFix[callsign];
  if (srv && srv.ts >= (minDepUtc - 1800) && (!local || local.source !== "adsb" || srv.ts > local.ts)) {
    const distD = dInfo ? haversineMiles(srv.lat, srv.lon, dInfo.lat, dInfo.lon) : null;
    return { key: legKey, ts: srv.ts, lat: srv.lat, lon: srv.lon, alt_ft: srv.alt_ft, gs_kt: srv.gs_kt, distD, source: "adsb" };
  }
  return local;
}

function isGateReturnStatus(st, oInfo, dInfo) {
  if (!st || !oInfo || !dInfo) return false;
  const depT = st.dep_actual_utc || st.dep_estimated_utc;
  const arrT = st.arr_actual_utc || st.arr_estimated_utc;
  if (!depT || !arrT || arrT <= depT) return false;
  const miles = haversineMiles(oInfo.lat, oInfo.lon, dInfo.lat, dInfo.lon);
  const minPossibleSec = (miles / 680) * 3600;
  return miles > 150 && (arrT - depT) < minPossibleSec * 0.65;
}

function estimateOceanicArrivalUtc(airMem, oInfo, dInfo, depUtc, schedArrUtc, preferPhysics = false) {
  if (airMem && airMem.source === "adsb" && airMem.distD != null) {
    const etaMph = (airMem.gs_kt && airMem.gs_kt >= 250) ? (airMem.gs_kt * 1.15078) : 500;
    const physArr = airMem.ts + Math.round((airMem.distD / etaMph) * 3600) + 900; // +15m descent/approach
    if (preferPhysics || !schedArrUtc || physArr > schedArrUtc + 900) return physArr;
  }
  if (schedArrUtc) return schedArrUtc;
  const miles = (oInfo && dInfo) ? haversineMiles(oInfo.lat, oInfo.lon, dInfo.lat, dInfo.lon) : 1500;
  return depUtc + Math.max(2400, Math.round((miles / 500) * 3600) + 1500);
}

async function fetchFlightStatus(flightIata, legKey) {
  const c = statusCache[legKey];
  if (c && (Date.now() - c.ts) < STATUS_POLL_MS) return c.data;
  try {
    const clean = String(flightIata || "").replace(/^DH\s+/i, "").trim().toUpperCase();
    const r = await fetch(`${WORKER_URL}/status?flight=${encodeURIComponent(clean)}`);
    if (!r.ok) return c ? c.data : null;
    const data = await r.json();
    statusCache[legKey] = { ts: Date.now(), data };
    return data;
  } catch {
    return c ? c.data : null;
  }
}

// Convert wall-clock (y, m0, d, hh, mm) in a specific IANA timezone to epoch seconds
function zonedToUtcSec(y, m0, d, hh, mm, tz) {
  const guess = Date.UTC(y, m0, d, hh, mm, 0);
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false
  });
  const parts = Object.fromEntries(fmt.formatToParts(new Date(guess)).map(p => [p.type, p.value]));
  const hr = parts.hour === "24" ? 0 : Number(parts.hour);
  const asUtc = Date.UTC(Number(parts.year), Number(parts.month)-1, Number(parts.day), hr, Number(parts.minute), Number(parts.second));
  return Math.floor((guess - (asUtc - guess)) / 1000);
}

function fmtInTz(sec, tz, opts) {
  return new Intl.DateTimeFormat("en-US", { timeZone: tz, ...opts }).format(new Date(sec * 1000));
}

function ymdInTz(sec, tz) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", {
    timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit"
  }).formatToParts(new Date(sec * 1000)).map(x => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}`;
}

function parseIcsDate(val, tz) {
  const clean = val.trim();
  const m = clean.match(/^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?/);
  if (!m) return null;
  const y = +m[1], mo = +m[2]-1, d = +m[3], hh = +(m[4]||0), mm = +(m[5]||0);
  if (m[7] === "Z") return Math.floor(Date.UTC(y, mo, d, hh, mm, 0) / 1000);
  return zonedToUtcSec(y, mo, d, hh, mm, tz);
}

function parseTripDescription(desc, startUtc) {
  const text = (desc || "").replace(/\\n/g, "\n").replace(/\\,/g, ",").replace(/\\;/g, ";");
  const lines = text.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  const legs = [], layovers = [];

  const startParts = Object.fromEntries(new Intl.DateTimeFormat("en-US", {
    timeZone: cfg.homeTz, year: "numeric", month: "numeric", day: "numeric"
  }).formatToParts(new Date(startUtc * 1000)).map(x => [x.type, +x.value]));

  let curY = startParts.year, curM0 = startParts.month - 1, curD = startParts.day;
  const baseY = curY, startM0 = curM0;
  let pendingRpt = null;

  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i];
    const mRpt = ln.match(/^Rpt-\s*(\d{2})(\d{2})(?:\s+(\d{1,2})([A-Z]{3}))?/i);
    if (mRpt) {
      const rh = +mRpt[1], rm = +mRpt[2];
      if (mRpt[3] && mRpt[4]) {
        const dayNum = +mRpt[3];
        const monNum = MONTH_MAP[mRpt[4].toUpperCase()];
        if (monNum !== undefined) {
          let yr = baseY;
          if (startM0 === 11 && monNum === 0) yr = baseY + 1;
          else if (startM0 === 0 && monNum === 11) yr = baseY - 1;
          curY = yr; curM0 = monNum; curD = dayNum;
        }
      }
      pendingRpt = { y: curY, m0: curM0, d: curD, rh, rm };
      continue;
    }

    const mLeg = ln.match(/^(D\s+)?([A-Z]{2}\d+)\s+([A-Z]{3})-([A-Z]{3})\s+(\d{2}):(\d{2})-(\d{2}):(\d{2})(?:\s+(\S+))?/);
    if (mLeg) {
      const [, dhFlag, flt, org, dst, dh, dm, ah, am, acft] = mLeg;
      const oInfo = airportInfo(org), dInfo = airportInfo(dst);
      const depUtc = zonedToUtcSec(curY, curM0, curD, +dh, +dm, oInfo.tz);
      let arrUtc = zonedToUtcSec(curY, curM0, curD, +ah, +am, dInfo.tz);
      if (arrUtc <= depUtc) arrUtc += 86400;

      let reportUtc = null, reportLocal = null;
      if (pendingRpt) {
        reportUtc = zonedToUtcSec(pendingRpt.y, pendingRpt.m0, pendingRpt.d, pendingRpt.rh, pendingRpt.rm, oInfo.tz);
        reportLocal = fmtInTz(reportUtc, oInfo.tz, { hour: "numeric", minute: "2-digit", hour12: true });
        pendingRpt = null;
      }
      const prefix = flt.slice(0, 2), num = flt.slice(2);
      const icaoMap = { DL: "DAL", AA: "AAL", UA: "UAL", WN: "SWA", AS: "ASA", B6: "JBU", NK: "NKS", F9: "FFT" };
      const callsign = (icaoMap[prefix] || prefix) + num;

      legs.push({
        flight: dhFlag ? `DH ${flt}` : flt, callsign, deadhead: Boolean(dhFlag), origin: org, origin_city: oInfo.city,
        dest: dst, dest_city: dInfo.city, aircraft: acft || "",
        report_utc: reportUtc, report_local: reportLocal,
        dep_utc: depUtc, arr_utc: arrUtc,
        dep_local: fmtInTz(depUtc, oInfo.tz, { hour: "numeric", minute: "2-digit", hour12: true }),
        arr_local: fmtInTz(arrUtc, dInfo.tz, { hour: "numeric", minute: "2-digit", hour12: true }),
        dep_home: fmtInTz(depUtc, cfg.homeTz, { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", hour12: true }),
        arr_home: fmtInTz(arrUtc, cfg.homeTz, { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", hour12: true }),
        dep_time_home: fmtInTz(depUtc, cfg.homeTz, { hour: "numeric", minute: "2-digit", hour12: true }),
        arr_time_home: fmtInTz(arrUtc, cfg.homeTz, { hour: "numeric", minute: "2-digit", hour12: true }),
        date_str: fmtInTz(depUtc, cfg.homeTz, { weekday: "short", month: "short", day: "numeric" }),
      });
      continue;
    }

    const mLay = ln.match(/^LAYOVER\s+(\d{1,2}:\d{2})\/([A-Z]{3})/);
    if (mLay) {
      const [, dur, iata] = mLay;
      let hotel = "", phone = "";
      if (i + 1 < lines.length && !/^(Rpt-|(?:D\s+)?[A-Z]{2}\d+|LAYOVER|TOTALS)/.test(lines[i+1])) {
        const hline = lines[++i];
        const pm = hline.match(/(\d{3}[-.\s]\d{3}[-.\s]\d{4})/);
        if (pm) { phone = pm[1]; hotel = hline.slice(0, pm.index).replace(/[:\s]+$/, ""); }
        else { hotel = hline.replace(/[:\s]+$/, ""); }
      }
      layovers.push({ iata, city: airportInfo(iata).city, duration: dur, hotel, phone, after_leg_index: legs.length - 1 });
    }
  }
  return { legs, layovers };
}

function parseMiCrewDateToken(hh, mm, dayNum, monStr, refUtc, tz) {
  const monNum = MONTH_MAP[String(monStr || "").toUpperCase()];
  if (monNum === undefined) return null;
  const refParts = Object.fromEntries(new Intl.DateTimeFormat("en-US", {
    timeZone: tz || cfg.homeTz, year: "numeric", month: "numeric"
  }).formatToParts(new Date(refUtc * 1000)).map(x => [x.type, +x.value]));
  let yr = refParts.year;
  const refM0 = refParts.month - 1;
  if (refM0 === 11 && monNum === 0) yr += 1;
  else if (refM0 === 0 && monNum === 11) yr -= 1;
  return zonedToUtcSec(yr, monNum, +dayNum, +hh, +mm, tz || cfg.homeTz);
}

function parseSingleFlightEvent(summary, desc, dtstart, dtend) {
  const mSum = summary.match(/^(D[H]?\s+)?([A-Z]{2}\d+)\s*:\s*([A-Z]{3})\s*-\s*([A-Z]{3})\b/i);
  if (!mSum || !dtstart || dtend <= dtstart) return null;
  const dhFlag = Boolean(mSum[1]);
  const flt = mSum[2].toUpperCase();
  const org = mSum[3].toUpperCase();
  const dst = mSum[4].toUpperCase();
  const oInfo = airportInfo(org), dInfo = airportInfo(dst);
  const text = (desc || "").replace(/\\n/g, "\n").replace(/\\,/g, ",").replace(/\\;/g, ";");
  const lines = text.split(/\r?\n/).map(s => s.trim()).filter(Boolean);

  let acft = "", reportUtc = null, reportLocal = null, layover = null;
  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i];
    const mEqp = ln.match(/Eqp\/Ship-\s*([A-Z0-9]+)/i);
    if (mEqp) acft = mEqp[1].toUpperCase();
    const mRpt = ln.match(/\bRpt-\s*(\d{2})(\d{2})\s+(\d{1,2})([A-Z]{3})/i);
    if (mRpt && !reportUtc) {
      reportUtc = parseMiCrewDateToken(mRpt[1], mRpt[2], mRpt[3], mRpt[4], dtstart, oInfo.tz);
      if (reportUtc) reportLocal = fmtInTz(reportUtc, oInfo.tz, { hour: "numeric", minute: "2-digit", hour12: true });
    }
    const mLay = ln.match(/^LAYOVER\s+(\d{1,2}:\d{2})\/([A-Z]{3})/i);
    if (mLay) {
      const dur = mLay[1], iata = mLay[2].toUpperCase();
      let hotel = "", phone = "";
      if (i + 1 < lines.length && !/^(This data|Rpt-|Dep-|Arr-|Blk-|LAYOVER|TOTALS)/i.test(lines[i + 1])) {
        const hline = lines[++i];
        const pm = hline.match(/(\d{3}[-.\s]\d{3}[-.\s]\d{4})/);
        if (pm) { phone = pm[1]; hotel = hline.slice(0, pm.index).replace(/[:\s]+$/, ""); }
        else { hotel = hline.replace(/[:\s]+$/, ""); }
      }
      layover = { iata, city: airportInfo(iata).city, duration: dur, hotel, phone };
    }
  }

  const prefix = flt.slice(0, 2), num = flt.slice(2);
  const icaoMap = { DL: "DAL", AA: "AAL", UA: "UAL", WN: "SWA", AS: "ASA", B6: "JBU", NK: "NKS", F9: "FFT" };
  const callsign = (icaoMap[prefix] || prefix) + num;
  const depUtc = dtstart, arrUtc = dtend;
  const leg = {
    flight: dhFlag ? `DH ${flt}` : flt, callsign, deadhead: dhFlag, origin: org, origin_city: oInfo.city,
    dest: dst, dest_city: dInfo.city, aircraft: acft,
    report_utc: reportUtc, report_local: reportLocal,
    dep_utc: depUtc, arr_utc: arrUtc,
    dep_local: fmtInTz(depUtc, oInfo.tz, { hour: "numeric", minute: "2-digit", hour12: true }),
    arr_local: fmtInTz(arrUtc, dInfo.tz, { hour: "numeric", minute: "2-digit", hour12: true }),
    dep_home: fmtInTz(depUtc, cfg.homeTz, { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", hour12: true }),
    arr_home: fmtInTz(arrUtc, cfg.homeTz, { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", hour12: true }),
    dep_time_home: fmtInTz(depUtc, cfg.homeTz, { hour: "numeric", minute: "2-digit", hour12: true }),
    arr_time_home: fmtInTz(arrUtc, cfg.homeTz, { hour: "numeric", minute: "2-digit", hour12: true }),
    date_str: fmtInTz(depUtc, cfg.homeTz, { weekday: "short", month: "short", day: "numeric" }),
  };
  return { leg, layover };
}

function parseRotationReport(summary, desc, dtstart, dtend) {
  const m = summary.match(/^Rotation\s+Report\s+([A-Z]{3})\s+(\S+)/i);
  if (!m) return null;
  const base = m[1].toUpperCase(), rotNum = m[2];
  const text = (desc || "").replace(/\\n/g, "\n").replace(/\\,/g, ",").replace(/\\;/g, ";");
  const baseTz = airportInfo(base).tz || cfg.homeTz;
  let rlsUtc = null;
  const mRls = text.match(/Rls-\s*(\d{2})(\d{2})\s+(\d{1,2})([A-Z]{3})/i);
  if (mRls) rlsUtc = parseMiCrewDateToken(mRls[1], mRls[2], mRls[3], mRls[4], dtstart, baseTz);
  const mDays = text.match(/(\d+)\s+Days?/i);
  if (!rlsUtc) rlsUtc = dtstart + (mDays ? Number(mDays[1]) * 86400 : 4 * 86400);
  const mLay = text.match(/Layover-\s*([^\n]+)/i);
  const layStr = mLay ? mLay[1].trim() : "";
  const label = layStr ? `${rotNum} ${layStr}` : `${rotNum} (${base})`;
  return { rotNum, base, label, start_utc: dtstart, rls_utc: Math.max(rlsUtc, dtend), legs: [], layovers: [] };
}

function parseIcs(rawText) {
  const unfolded = rawText.replace(/\r\n[ \t]/g, "").replace(/\n[ \t]/g, "");
  const blocks = unfolded.split("BEGIN:VEVENT").slice(1);
  const events = [];
  const rotReports = [];
  const singleFlights = [];
  const existingLegKeys = new Set();

  for (const b of blocks) {
    const body = b.split("END:VEVENT")[0];
    const getField = name => {
      const m = body.match(new RegExp(`^${name}(?:;[^:]*)?:(.*)$`, "m"));
      return m ? m[1].trim() : "";
    };
    const getFieldTz = name => {
      const m = body.match(new RegExp(`^${name}(;[^:]*)?:(.*)$`, "m"));
      if (!m) return { val: "", tz: cfg.homeTz };
      const tzM = (m[1] || "").match(/TZID=([^;:]+)/i);
      return { val: m[2].trim(), tz: tzM ? tzM[1].trim() : cfg.homeTz };
    };
    const summary = getField("SUMMARY").replace(/\\,/g, ",");
    const sRaw = getFieldTz("DTSTART"), eRaw = getFieldTz("DTEND");
    const dtstart = parseIcsDate(sRaw.val, sRaw.tz);
    const dtend = parseIcsDate(eRaw.val, eRaw.tz) || dtstart;
    if (!dtstart) continue;
    const desc = getField("DESCRIPTION");

    // MiCrew Format #2: Rotation Report anchor
    const rot = parseRotationReport(summary, desc, dtstart, dtend);
    if (rot) { rotReports.push(rot); continue; }

    // MiCrew Format #1: Grouped multi-leg trip in DESCRIPTION
    const { legs, layovers } = parseTripDescription(desc, dtstart);
    if (legs.length) {
      for (const l of legs) existingLegKeys.add(`${l.callsign}:${Math.round(l.dep_utc / 900)}`);
      const startUtc = Math.min(dtstart, legs[0].dep_utc - 3600);
      const endUtc = Math.max(dtend, legs[legs.length - 1].arr_utc + 1800);
      events.push({ summary, kind: "trip", start_utc: startUtc, end_utc: endUtc, legs, layovers });
      continue;
    }

    // MiCrew Format #2: Individual flight leg event (DL3069 : ATL - BNA)
    const sf = parseSingleFlightEvent(summary, desc, dtstart, dtend);
    if (sf) { singleFlights.push(sf); continue; }

    let kind = "other";
    if (/golden/i.test(summary)) kind = "golden";
    else if (/off|x-day/i.test(summary)) kind = "off";
    else if (/\b(?:res|lc|sc|reserve)\b/i.test(summary)) kind = "reserve";
    else if (/vac/i.test(summary)) kind = "vacation";
    events.push({ summary, kind, start_utc: dtstart, end_utc: dtend, legs: [], layovers: [] });
  }

  // Stitch MiCrew Format #2 individual legs into multi-day trip objects
  if (singleFlights.length) {
    singleFlights.sort((a, b) => a.leg.dep_utc - b.leg.dep_utc);
    rotReports.sort((a, b) => a.start_utc - b.start_utc);
    const deduped = singleFlights.filter(sf => {
      const k = `${sf.leg.callsign}:${Math.round(sf.leg.dep_utc / 900)}`;
      if (existingLegKeys.has(k)) return false;
      existingLegKeys.add(k);
      return true;
    });

    const ungrouped = [];
    for (const sf of deduped) {
      const rot = rotReports.find(r => (r.start_utc - 7200) <= sf.leg.dep_utc && sf.leg.dep_utc <= (r.rls_utc + 7200));
      if (rot) {
        const idx = rot.legs.length;
        if (idx === 0 && !sf.leg.report_utc) {
          sf.leg.report_utc = rot.start_utc;
          sf.leg.report_local = fmtInTz(rot.start_utc, airportInfo(sf.leg.origin).tz, { hour: "numeric", minute: "2-digit", hour12: true });
        }
        rot.legs.push(sf.leg);
        if (sf.layover) rot.layovers.push({ ...sf.layover, after_leg_index: idx });
      } else {
        ungrouped.push(sf);
      }
    }

    for (const rot of rotReports) {
      if (!rot.legs.length) continue;
      const startUtc = Math.min(rot.start_utc, rot.legs[0].dep_utc - 3600);
      const endUtc = Math.max(rot.rls_utc, rot.legs[rot.legs.length - 1].arr_utc + 1800);
      events.push({ summary: rot.label, kind: "trip", start_utc: startUtc, end_utc: endUtc, legs: rot.legs, layovers: rot.layovers });
    }

    // Fallback: chain ungrouped individual legs into trips (e.g., if Rotation Report was omitted)
    let curTrip = null;
    const flushTrip = () => {
      if (!curTrip || !curTrip.legs.length) return;
      const layCities = curTrip.layovers.map(l => l.iata).filter(Boolean);
      const dests = curTrip.legs.map(l => l.dest).filter(d => d !== cfg.homeIata);
      const label = layCities.length ? `Trip: ${[...new Set(layCities)].join(", ")}` : `${curTrip.legs[0].flight} (${curTrip.legs[0].origin}→${dests[dests.length - 1] || curTrip.legs[curTrip.legs.length - 1].dest})`;
      events.push({
        summary: label, kind: "trip",
        start_utc: (curTrip.legs[0].report_utc || (curTrip.legs[0].dep_utc - 3600)),
        end_utc: curTrip.legs[curTrip.legs.length - 1].arr_utc + 1800,
        legs: curTrip.legs, layovers: curTrip.layovers,
      });
      curTrip = null;
    };
    for (const sf of ungrouped) {
      if (curTrip) {
        const prev = curTrip.legs[curTrip.legs.length - 1];
        const gap = sf.leg.dep_utc - prev.arr_utc;
        const returnedHome = (prev.dest === cfg.homeIata && gap >= 6 * 3600);
        if (gap > 36 * 3600 || gap < -3600 || returnedHome) flushTrip();
      }
      if (!curTrip) curTrip = { legs: [], layovers: [] };
      const idx = curTrip.legs.length;
      curTrip.legs.push(sf.leg);
      if (sf.layover) curTrip.layovers.push({ ...sf.layover, after_leg_index: idx });
    }
    flushTrip();
  }

  events.sort((a, b) => a.start_utc - b.start_utc);
  return events;
}

function wmoDesc(code, isDay) {
  if (code === 0) return [isDay ? "☀️" : "🌙", isDay ? "Clear & Sunny" : "Clear Night"];
  if (code <= 2) return [isDay ? "⛅" : "☁️", "Partly Cloudy"];
  if (code === 3) return ["☁️", "Cloudy"];
  if (code === 45 || code === 48) return ["🌫️", "Foggy"];
  if (code >= 51 && code <= 67) return ["🌧️", "Rainy"];
  if (code >= 71 && code <= 77) return ["❄️", "Snowy"];
  if (code >= 80 && code <= 82) return ["🌦️", "Rain Showers"];
  if (code >= 95) return ["⛈️", "Thunderstorm"];
  return ["🌤️", "Mild"];
}

async function fetchWeather(lat, lon) {
  const key = `${lat.toFixed(2)},${lon.toFixed(2)}`;
  const c = weatherCache[key];
  if (c && Date.now() - c.ts < 900000) return c.data;
  try {
    const r = await fetch(`https://api.open-meteo.com/v1/forecast?latitude=${lat.toFixed(4)}&longitude=${lon.toFixed(4)}&current=temperature_2m,weather_code,is_day&temperature_unit=fahrenheit`);
    const d = await r.json();
    const cur = d.current || {};
    if (cur.temperature_2m === undefined) return null;
    const [emoji, desc] = wmoDesc(Number(cur.weather_code || 0), Number(cur.is_day ?? 1));
    const data = { temp_f: Math.round(Number(cur.temperature_2m)), emoji, desc };
    weatherCache[key] = { ts: Date.now(), data };
    return data;
  } catch { return null; }
}

function parseAdsbAc(d, callsign) {
  const ac = (d && d.ac || [])[0];
  if (!ac || ac.lat == null) return null;
  const onGround = ac.alt_baro === "ground" || ac.alt_baro === 0 || (ac.alt_baro == null && (ac.gs || 0) < 50);
  const hdg = ac.track ?? ac.true_heading ?? ac.mag_heading ?? ac.nav_heading ?? null;
  return {
    callsign: (ac.flight || callsign).trim(),
    lat: ac.lat, lon: ac.lon,
    alt_ft: onGround ? 0 : ac.alt_baro,
    on_ground: onGround,
    gs_kt: ac.gs, track: hdg, reg: ac.r || ""
  };
}

async function fetchAdsbFrom(url, callsign) {
  const r = await fetch(`${url}?callsign=${encodeURIComponent(callsign)}`);
  if (!r.ok) return { ok: false, status: r.status, data: null };
  const data = await r.json();
  return { ok: true, status: r.status, data };
}

async function fetchAdsb(callsign) {
  const tryVercel = async () => {
    try {
      const v = await fetchAdsbFrom(VERCEL_ADSB_URL, callsign);
      return v.ok ? parseAdsbAc(v.data, callsign) : null;
    } catch { return null; }
  };
  if (Date.now() < cfAdsbCooldownUntil) return tryVercel();
  try {
    const cf = await fetchAdsbFrom(`${WORKER_URL}/adsb`, callsign);
    if (!cf.ok) {
      if (cf.status === 429) cfAdsbCooldownUntil = Date.now() + 10 * 60 * 1000;
      return tryVercel();
    }
    const parsed = parseAdsbAc(cf.data, callsign);
    if (parsed) return parsed;
    if (cf.data && cf.data.last_fix && cf.data.last_fix.lat != null) {
      serverLastFix[callsign] = cf.data.last_fix;
    }
    if (cf.data && cf.data.upstream_limited) {
      cfAdsbCooldownUntil = Date.now() + 3 * 60 * 1000;
      return tryVercel();
    }
    return null;
  } catch {
    return tryVercel();
  }
}

function yearInTz(sec, tz) {
  return Number(new Intl.DateTimeFormat("en-US", { timeZone: tz, year: "numeric" }).format(new Date(sec * 1000)));
}

function computePassport(events, nowSec, filterYear = null) {
  const cityMap = {}, stateMap = {};
  let totalLegs = 0, totalMiles = 0;
  for (const ev of events) {
    if (ev.kind !== "trip") continue;
    for (const leg of ev.legs) {
      if (leg.dep_utc > nowSec) continue;
      if (filterYear != null && yearInTz(leg.dep_utc, cfg.homeTz) !== filterYear) continue;
      totalLegs++;
      const o = airportInfo(leg.origin), d = airportInfo(leg.dest);
      totalMiles += haversineMiles(o.lat, o.lon, d.lat, d.lon);
      for (const [iata, info] of [[leg.origin, o], [leg.dest, d]]) {
        const cname = info.city;
        const m = cname.match(/,\s*([A-Z]{2})$/);
        const stCode = m ? m[1] : "";
        if (!cityMap[cname]) {
          cityMap[cname] = {
            city: cname, iata, state: stCode,
            state_name: (window.US_STATES && window.US_STATES[stCode]) || stCode,
            visits: 0, fact: (window.CITY_FACTS && window.CITY_FACTS[iata]) || ""
          };
        }
        cityMap[cname].visits++;
        if (stCode && window.US_STATES && window.US_STATES[stCode]) {
          if (!stateMap[stCode]) {
            stateMap[stCode] = { code: stCode, name: (window.US_STATES && window.US_STATES[stCode]) || stCode, cities: new Set(), visits: 0 };
          }
          stateMap[stCode].cities.add(cname);
          stateMap[stCode].visits++;
        }
      }
    }
  }
  const citiesDetail = Object.values(cityMap).sort((a, b) => a.city.localeCompare(b.city));
  const statesDetail = Object.values(stateMap).map(s => ({
    code: s.code, name: s.name, cities: [...s.cities].sort(), cities_count: s.cities.size, visits: s.visits
  })).sort((a, b) => a.name.localeCompare(b.name));
  const COUNTRY_LABELS = { PR: "Puerto Rico", VI: "U.S. Virgin Islands", UK: "United Kingdom" };
  const countryMap = {};
  const intlDetail = citiesDetail
    .filter(c => !(c.state && window.US_STATES && window.US_STATES[c.state]) && c.city !== c.iata)
    .map(c => {
      const parts = c.city.split(",");
      const rawCountry = (parts.length > 1 ? parts[parts.length - 1] : parts[0]).trim();
      const country = COUNTRY_LABELS[rawCountry] || rawCountry;
      const iso = (window.COUNTRY_CODES && (window.COUNTRY_CODES[rawCountry] || window.COUNTRY_CODES[country])) || "";
      const item = { ...c, country, iso };
      if (!countryMap[country]) {
        countryMap[country] = { name: country, iso, cities: [], cities_count: 0, visits: 0 };
      }
      countryMap[country].cities.push(item);
      countryMap[country].cities_count = countryMap[country].cities.length;
      countryMap[country].visits += c.visits;
      return item;
    });
  const countriesDetail = Object.values(countryMap).sort((a, b) => a.name.localeCompare(b.name));
  return {
    total_legs: totalLegs, total_miles: Math.round(totalMiles),
    earth_laps: Number((totalMiles / 24901).toFixed(2)),
    moon_pct: Number(((totalMiles / 238855) * 100).toFixed(1)),
    moon_trips: Number((totalMiles / 238855).toFixed(2)),
    cities_count: citiesDetail.length, states_count: statesDetail.length,
    intl_count: intlDetail.length, countries_count: countriesDetail.length,
    states: Object.keys(stateMap).sort(), cities_detail: citiesDetail, states_detail: statesDetail,
    intl_detail: intlDetail, countries_detail: countriesDetail
  };
}

async function computeFamilyId(url) {
  const enc = new TextEncoder().encode(url.trim().toLowerCase());
  const buf = await crypto.subtle.digest("SHA-256", enc);
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, "0")).join("").slice(0, 32);
}

// Client-side AES-256-GCM E2E encryption for family notes (key stays in #cfg= fragment & localStorage, never sent to server)
function bytesToB64u(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function b64uToBytes(str) {
  const pad = str.length % 4 ? "=".repeat(4 - (str.length % 4)) : "";
  const bin = atob(str.replace(/-/g, "+").replace(/_/g, "/") + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
function generateNoteKey() {
  const raw = new Uint8Array(32);
  crypto.getRandomValues(raw);
  return bytesToB64u(raw);
}
function ensureNoteKey() {
  if (!cfg.noteKey) {
    cfg.noteKey = generateNoteKey();
    if (cfg.icalUrl) localStorage.setItem(CFG_KEY, JSON.stringify(cfg));
  }
  return cfg.noteKey;
}
async function importNoteKey(keyB64) {
  const raw = b64uToBytes(keyB64);
  return crypto.subtle.importKey("raw", raw, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}
async function encryptNoteText(plain) {
  const trimmed = (plain || "").trim();
  if (!trimmed) return "";
  const key = await importNoteKey(ensureNoteKey());
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(trimmed));
  return `enc:v1:${bytesToB64u(iv)}.${bytesToB64u(new Uint8Array(ct))}`;
}
async function decryptNoteText(stored) {
  if (!stored) return "";
  if (!stored.startsWith("enc:v1:")) return stored; // backward-compatible with legacy plaintext notes
  if (!cfg.noteKey) return "🔒 Open the latest Family Link to read this encrypted message.";
  try {
    const parts = stored.slice(7).split(".");
    if (parts.length !== 2) return "🔒 Unable to decrypt message.";
    const key = await importNoteKey(cfg.noteKey);
    const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: b64uToBytes(parts[0]) }, key, b64uToBytes(parts[1]));
    return new TextDecoder().decode(pt);
  } catch {
    return "🔒 Open the latest Family Link to read this encrypted message.";
  }
}
async function decryptNoteObj(note) {
  if (!note || !note.text) return null;
  const plain = await decryptNoteText(note.text);
  return { ...note, text: plain, encrypted: note.text.startsWith("enc:v1:") };
}

function parseFlightCallsign(raw) {
  let clean = String(raw || "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (!clean) return null;
  if (/^\d{1,5}$/.test(clean)) clean = "DL" + clean;
  const icaoMap = { DL: "DAL", AA: "AAL", UA: "UAL", WN: "SWA", AS: "ASA", B6: "JBU", NK: "NKS", F9: "FFT", AC: "ACA", BA: "BAW", AF: "AFR", KL: "KLM", LH: "DLH", VS: "VIR", KE: "KAL", JL: "JAL", NH: "ANA" };
  const m2 = clean.match(/^([A-Z]{2})(\d{1,5})$/);
  if (m2) return { flight: clean, callsign: (icaoMap[m2[1]] || m2[1]) + m2[2] };
  const m3 = clean.match(/^([A-Z]{3})(\d{1,5})$/);
  if (m3) return { flight: clean, callsign: clean };
  return null;
}

async function decryptCustomFlight(cf) {
  if (!cf || !cf.data) return null;
  const nowSec = Math.floor(Date.now() / 1000);
  if (cf.expires_at && nowSec > cf.expires_at) return null;
  try {
    const plain = await decryptNoteText(cf.data);
    if (!plain || plain.startsWith("🔒")) return null;
    const obj = JSON.parse(plain);
    if (!obj || !obj.callsign || !obj.dest) return null;
    if (obj.expires_utc && nowSec > obj.expires_utc) return null;
    return { ...obj, updated_at: cf.updated_at || null };
  } catch {
    return null;
  }
}

let kvCache = { ts: 0, fid: null, data: null };
const KV_CACHE_TTL_MS = 150 * 1000; // 2.5 min between background /state (KV) checks

async function fetchKvState(force = false) {
  if (!familyId) return null;
  if (!force && kvCache.fid === familyId && kvCache.data && (Date.now() - kvCache.ts) < KV_CACHE_TTL_MS) {
    return kvCache.data;
  }
  try {
    const r = await fetch(`${WORKER_URL}/state?fid=${familyId}`);
    if (!r.ok) return kvCache.fid === familyId ? kvCache.data : null;
    const data = await r.json();
    kvCache = { ts: Date.now(), fid: familyId, data };
    return data;
  } catch {
    return kvCache.fid === familyId ? kvCache.data : null;
  }
}

async function load(force = false) {
  if (!cfg.icalUrl) { openSetup(); return; }
  if (force) refreshDeviceWeather(true);
  const btn = document.getElementById("btnRef");
  btn.disabled = true;
  try {
    // 1. Fetch & parse ICS (15m cache unless force) + family state in parallel
    const icsPromise = (force || !icsCache.events.length || Date.now() - icsCache.ts > 900000)
      ? fetch(`${WORKER_URL}/ics`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ url: cfg.icalUrl }) })
          .then(async r => { if (!r.ok) throw new Error("Could not load calendar (" + r.status + ")"); return r.text(); })
          .then(txt => { icsCache = { ts: Date.now(), events: parseIcs(txt) }; })
      : Promise.resolve();
    const [, kvState] = await Promise.all([icsPromise, fetchKvState(force)]);
    const events = icsCache.events;
    const nowSec = Math.floor(Date.now() / 1000);
    let customFlight = await decryptCustomFlight(kvState ? kvState.custom_flight : null);
    if (customFlight) {
      const cfKey = `${customFlight.callsign}:${customFlight.created_utc}`;
      if (lastSeenNearDest.key === cfKey && (nowSec - lastSeenNearDest.ts) > 1800) {
        customFlight = null; // Auto-expired 30m after landing
      }
    }

    // 2. Determine active trip & status
    let activeTrip = events.find(ev => ev.kind === "trip" && (ev.start_utc - 3600) <= nowSec && nowSec <= (ev.end_utc + 3600)) || null;
    let statusMode = "home", headline = `Home in ${shortCity(cfg.homeCity)}!`, subline = "Not currently on a trip.";
    let currentIata = cfg.homeIata, currentCity = cfg.homeCity, currentLat = cfg.homeLat, currentLon = cfg.homeLon, dadTz = cfg.homeTz;
    let activeLeg = null, nextLeg = null, currentLayover = null, liveAdsb = null, estimatedPos = null, flightStatus = null;
    let earlyArrivalLikely = false, sawNearDest = false, isOceanicEstimated = false;
    let homeEta = "Home now", sleeps = 0;

    if (customFlight) {
      const dInfo = airportInfo(customFlight.dest);
      const cfKey = `${customFlight.callsign}:${customFlight.created_utc}`;
      const adsb = await fetchAdsb(customFlight.callsign);
      let origCode = customFlight.orig || "";
      if (!origCode && adsb && adsb.lat != null && adsb.on_ground) {
        const near = nearestAirportCode(adsb.lat, adsb.lon, 25);
        if (near && near !== customFlight.dest) origCode = near;
      }
      let depUtc = customFlight.dep_utc || (customFlight.created_utc - 600);
      let statusArrUtc = customFlight.arr_utc || null;
      if (!adsb) {
        const st = await fetchFlightStatus(customFlight.flight, cfKey);
        if (st && st.enabled) {
          flightStatus = st;
          if (!origCode && st.dep_iata) origCode = st.dep_iata;
          const stDep = st.dep_actual_utc || st.dep_estimated_utc;
          const stArr = st.arr_estimated_utc || st.arr_actual_utc;
          const stEnRoute = (st.status === "en-route" || st.status === "active");
          if (stDep && !customFlight.dep_utc && (!stEnRoute || stDep <= nowSec + 1800)) depUtc = stDep;
          if (stArr && !customFlight.arr_utc && (!stEnRoute || (stArr > depUtc && (stArr - depUtc) <= 22 * 3600))) statusArrUtc = stArr;
        }
      }
      const oInfo = origCode ? airportInfo(origCode) : (adsb ? { city: "En Route", lat: adsb.lat, lon: adsb.lon, tz: cfg.homeTz } : airportInfo(cfg.homeIata));
      const estMiles = haversineMiles(oInfo.lat, oInfo.lon, dInfo.lat, dInfo.lon);
      const arrUtc = statusArrUtc || (depUtc + Math.max(2400, Math.round((estMiles / 500) * 3600) + 1500));
      const cLeg = {
        flight: customFlight.flight, callsign: customFlight.callsign, deadhead: false, custom: true,
        origin: origCode || "LIVE", origin_city: oInfo.city, dest: customFlight.dest, dest_city: dInfo.city,
        aircraft: "", dep_utc: depUtc, arr_utc: arrUtc,
        dep_time_home: fmtInTz(depUtc, cfg.homeTz, { hour: "numeric", minute: "2-digit", hour12: true }),
        arr_time_home: fmtInTz(arrUtc, cfg.homeTz, { hour: "numeric", minute: "2-digit", hour12: true }),
        date_str: fmtInTz(nowSec, cfg.homeTz, { weekday: "short", month: "short", day: "numeric" }),
      };
      statusMode = "inflight"; activeLeg = cLeg; liveAdsb = adsb;
      currentIata = customFlight.dest; currentCity = dInfo.city; currentLat = dInfo.lat; currentLon = dInfo.lon; dadTz = dInfo.tz;
      homeEta = `Custom flight ${cLeg.flight} → ${cLeg.dest}`;
      sleeps = 0;
      if (adsb) {
        const distO = haversineMiles(adsb.lat, adsb.lon, oInfo.lat, oInfo.lon);
        const distD = haversineMiles(adsb.lat, adsb.lon, dInfo.lat, dInfo.lon);
        if (distD <= 20 || (adsb.on_ground && distD < distO)) lastSeenNearDest = { key: cfKey, ts: nowSec };
        if (!adsb.on_ground && ((adsb.alt_ft != null && adsb.alt_ft >= 3000) || distD > 25)) {
          saveAirborneMem(cfKey, { lat: adsb.lat, lon: adsb.lon, alt_ft: adsb.alt_ft, gs_kt: adsb.gs_kt, distD, source: "adsb" });
        }
        if (adsb.on_ground) {
          const mph = adsb.gs_kt ? Math.round(adsb.gs_kt * 1.15078) : 0;
          if (!origCode || distD < distO) {
            headline = `Landed at ${cLeg.dest}: ${cLeg.flight}`;
            subline = mph >= 50 ? `Landing rollout (${mph} mph) in ${dInfo.city}` : `Taxiing to the gate in ${dInfo.city}`;
          } else {
            headline = mph >= 50 ? `Taking off from ${cLeg.origin}: ${cLeg.flight} → ${cLeg.dest}` : `Taxiing at ${cLeg.origin}: ${cLeg.flight} → ${cLeg.dest}`;
            subline = mph >= 50 ? `Takeoff roll (${mph} mph) in ${oInfo.city}` : `On the ground in ${oInfo.city} • Waiting for takeoff`;
          }
        } else {
          headline = `In Flight: ${cLeg.flight}${origCode ? ` (${origCode} → ${cLeg.dest})` : ` → ${cLeg.dest}`}`;
          subline = `Live radar (unscheduled flight) • Flying to ${dInfo.city}`;
        }
      } else {
        let airMem = getBestAirborneMem(cfKey, customFlight.callsign, depUtc, dInfo);
        const gateReturn = isGateReturnStatus(flightStatus, oInfo, dInfo);
        const isNoAdsbOrigin = Boolean(origCode && NO_ADSB_AIRPORTS.has(origCode));
        const isLongHaulEnRoute = estMiles >= 2500 && (nowSec - depUtc) >= 2700 && (!flightStatus || !flightStatus.arr_actual_utc);
        if (!gateReturn && !airMem && (isNoAdsbOrigin || isLongHaulEnRoute) && flightStatus && (flightStatus.status === "en-route" || flightStatus.status === "active")) {
          saveAirborneMem(cfKey, { lat: oInfo.lat, lon: oInfo.lon, distD: estMiles, source: "status", dep_actual_utc: depUtc, arr_est_utc: statusArrUtc || arrUtc });
          airMem = loadAirborneMem(cfKey);
        }
        sawNearDest = (lastSeenNearDest.key === cfKey);
        if (flightStatus && flightStatus.status === "cancelled") {
          headline = `Flight Cancelled: ${cLeg.flight} → ${cLeg.dest}`;
          subline = `Reported cancelled`;
        } else if (gateReturn) {
          flightStatus = { ...flightStatus, status: "gate_return" };
          headline = `Gate Return: ${cLeg.flight}${origCode ? ` (${origCode} → ${cLeg.dest})` : ` → ${cLeg.dest}`}`;
          subline = `Returned to the gate${origCode ? ` in ${oInfo.city}` : ""} • Waiting for new departure`;
        } else if (flightStatus && flightStatus.status === "landed") {
          sawNearDest = true;
          headline = `Landed at ${cLeg.dest}: ${cLeg.flight}`;
          subline = `Confirmed landed in ${dInfo.city}`;
        } else if (sawNearDest) {
          headline = `Landed at ${cLeg.dest}: ${cLeg.flight}`;
          subline = `Tracked approach into ${dInfo.city} • At or heading to the gate`;
        } else if (airMem && (airMem.distD == null || airMem.distD > 50)) {
          isOceanicEstimated = true;
          const refLat = airMem.lat != null ? airMem.lat : oInfo.lat;
          const refLon = airMem.lon != null ? airMem.lon : oInfo.lon;
          const refTs = airMem.source === "adsb" ? airMem.ts : (airMem.dep_actual_utc || depUtc);
          const targetArr = estimateOceanicArrivalUtc(airMem, oInfo, dInfo, depUtc, airMem.arr_est_utc || statusArrUtc, true);
          const frac = Math.max(0.02, Math.min(0.95, (nowSec - refTs) / Math.max(300, targetArr - refTs)));
          const [eLat, eLon] = greatCirclePoint(refLat, refLon, dInfo.lat, dInfo.lon, frac);
          const eHeading = bearingDeg(eLat, eLon, dInfo.lat, dInfo.lon);
          const remMiles = haversineMiles(eLat, eLon, dInfo.lat, dInfo.lon);
          const totMiles = haversineMiles(oInfo.lat, oInfo.lon, dInfo.lat, dInfo.lon);
          const pct = (origCode && totMiles > 10)
            ? Math.max(2, Math.min(95, Math.round(((totMiles - remMiles) / totMiles) * 100)))
            : Math.round(frac * 100);
          estimatedPos = {
            lat: eLat, lon: eLon, heading: eHeading, pct,
            mins_left: Math.max(1, Math.round((targetArr - nowSec) / 60)), reason: "oceanic",
            last_live_str: airMem.source === "adsb" ? fmtInTz(airMem.ts, cfg.homeTz, { hour: "numeric", minute: "2-digit", hour12: true }) : null,
          };
          headline = `In Flight (Estimated): ${cLeg.flight} → ${cLeg.dest}`;
          subline = `Out of terrestrial ADS-B range • Live radar resumes near ${cLeg.dest}`;
        } else if (flightStatus && (flightStatus.status === "delayed" || (flightStatus.dep_delayed && flightStatus.dep_delayed >= 15))) {
          const estDep = flightStatus.dep_estimated_utc ? fmtInTz(flightStatus.dep_estimated_utc, cfg.homeTz, { hour: "numeric", minute: "2-digit", hour12: true }) : null;
          headline = `Delayed: ${cLeg.flight} → ${cLeg.dest}`;
          subline = estDep ? `Estimated departure ${estDep}` : `Delayed • Waiting for takeoff`;
        } else {
          headline = `Tracking: ${cLeg.flight} → ${cLeg.dest}`;
          subline = `Waiting for live radar signal for ${cLeg.callsign}…`;
        }
      }
    } else if (activeTrip && activeTrip.legs.length) {
      const legs = activeTrip.legs;
      const lastLeg = legs[legs.length - 1];
      const todayYmd = ymdInTz(nowSec, cfg.homeTz);
      const tmrYmd = ymdInTz(nowSec + 86400, cfg.homeTz);
      const homeYmd = ymdInTz(lastLeg.arr_utc, cfg.homeTz);
      const dayLabel = homeYmd === todayYmd ? "Today" : (homeYmd === tmrYmd ? "Tomorrow" : fmtInTz(lastLeg.arr_utc, cfg.homeTz, { weekday: "short", month: "short", day: "numeric" }));
      homeEta = `${dayLabel} at ${lastLeg.arr_time_home} (${lastLeg.flight} into ${lastLeg.dest})`;
      sleeps = Math.max(0, Math.round((new Date(homeYmd) - new Date(todayYmd)) / 86400000));

      for (let i = 0; i < legs.length; i++) {
        const leg = legs[i];
        const legDurSec = Math.max(1, leg.arr_utc - leg.dep_utc);
        // Start checking ADS-B 10 minutes before scheduled push-back; allow up to 2h past arr for delays
        if (leg.dep_utc - 600 <= nowSec && nowSec <= leg.arr_utc + 7200) {
          const adsb = await fetchAdsb(leg.callsign);
          if (adsb || (leg.dep_utc <= nowSec && nowSec <= leg.arr_utc)) {
            statusMode = "inflight"; activeLeg = leg; liveAdsb = adsb;
            nextLeg = legs[i + 1] || null;
            const oInfo = airportInfo(leg.origin), dInfo = airportInfo(leg.dest);
            const legKey = `${leg.callsign}:${leg.dep_utc}`;
            currentIata = leg.dest; currentCity = dInfo.city; currentLat = dInfo.lat; currentLon = dInfo.lon; dadTz = dInfo.tz;
            if (adsb) {
              const distO = haversineMiles(adsb.lat, adsb.lon, oInfo.lat, oInfo.lon);
              const distD = haversineMiles(adsb.lat, adsb.lon, dInfo.lat, dInfo.lon);
              if (distD <= 20 || (adsb.on_ground && distD < distO)) {
                lastSeenNearDest = { key: legKey, ts: nowSec };
              }
              if (!adsb.on_ground && ((adsb.alt_ft != null && adsb.alt_ft >= 3000) || distO >= 25)) {
                saveAirborneMem(legKey, { lat: adsb.lat, lon: adsb.lon, alt_ft: adsb.alt_ft, gs_kt: adsb.gs_kt, distD, source: "adsb" });
              }
              if (adsb.on_ground) {
                const mph = adsb.gs_kt ? Math.round(adsb.gs_kt * 1.15078) : 0;
                if (distO <= distD) {
                  headline = mph >= 50 ? `Taking off from ${leg.origin}: ${leg.flight} → ${leg.dest}` : `Taxiing at ${leg.origin}: ${leg.flight} → ${leg.dest}`;
                  subline = mph >= 50 ? `Takeoff roll (${mph} mph) in ${oInfo.city}` : `On the ground in ${oInfo.city} • Waiting for takeoff`;
                } else {
                  headline = `Landed at ${leg.dest}: ${leg.flight}`;
                  subline = mph >= 50 ? `Landing rollout (${mph} mph) in ${dInfo.city}` : `Taxiing to the gate in ${dInfo.city}`;
                }
              } else {
                headline = `In Flight: ${leg.flight} (${leg.origin} → ${leg.dest})`;
                subline = `Live radar • Flying to ${leg.dest_city}`;
              }
            } else {
              let airMem = getBestAirborneMem(legKey, leg.callsign, leg.dep_utc, dInfo);
              const isNoAdsbOrigin = NO_ADSB_AIRPORTS.has(leg.origin);
              const isLongHaul = legDurSec >= 5 * 3600;
              const secsPastDep = nowSec - leg.dep_utc;
              sawNearDest = (lastSeenNearDest.key === legKey);

              // Fallback-only flight-status check (AirLabs via Worker, max once/15m) if not yet confirmed airborne
              let gateReturn = false;
              if (!sawNearDest && !airMem && (isNoAdsbOrigin || secsPastDep >= 900)) {
                const st = await fetchFlightStatus(leg.flight, legKey);
                if (st && st.enabled) {
                  flightStatus = st;
                  gateReturn = isGateReturnStatus(st, oInfo, dInfo);
                  if (gateReturn) {
                    flightStatus = { ...st, status: "gate_return" };
                  } else if ((isNoAdsbOrigin || (isLongHaul && secsPastDep >= 2700 && !st.arr_actual_utc)) && (st.status === "en-route" || st.status === "active")) {
                    const depTs = st.dep_actual_utc || leg.dep_utc;
                    saveAirborneMem(legKey, { lat: oInfo.lat, lon: oInfo.lon, distD: haversineMiles(oInfo.lat, oInfo.lon, dInfo.lat, dInfo.lon), source: "status", dep_actual_utc: depTs, arr_est_utc: st.arr_estimated_utc || leg.arr_utc });
                    airMem = loadAirborneMem(legKey);
                  }
                }
              }

              const secsToArr = leg.arr_utc - nowSec;
              const schedFrac = secsPastDep / legDurSec;
              const confirmedAirborneFar = Boolean(!gateReturn && airMem && (airMem.distD == null || airMem.distD > 50));
              earlyArrivalLikely = sawNearDest || (!gateReturn && !confirmedAirborneFar && (secsToArr <= 2100 || (legDurSec <= 7200 && schedFrac >= 0.85)));

              if (flightStatus && flightStatus.status === "cancelled") {
                headline = `Flight Cancelled: ${leg.flight} (${leg.origin} → ${leg.dest})`;
                subline = `Reported cancelled • Check with ${getPersona().subjectLower} for updates`;
              } else if (gateReturn) {
                headline = `Gate Return: ${leg.flight} (${leg.origin} → ${leg.dest})`;
                subline = `Returned to the gate in ${oInfo.city} • Waiting for new departure`;
              } else if (flightStatus && flightStatus.status === "landed") {
                sawNearDest = true;
                headline = `Landed at ${leg.dest}: ${leg.flight}`;
                subline = `Confirmed landed in ${dInfo.city}`;
              } else if (sawNearDest) {
                headline = `Landed at ${leg.dest}: ${leg.flight}`;
                subline = `Tracked approach into ${dInfo.city} • At or heading to the gate`;
              } else if (confirmedAirborneFar || (isNoAdsbOrigin && (!flightStatus || !flightStatus.enabled))) {
                isOceanicEstimated = true;
                const refLat = (airMem && airMem.lat != null) ? airMem.lat : oInfo.lat;
                const refLon = (airMem && airMem.lon != null) ? airMem.lon : oInfo.lon;
                const refTs = (airMem && airMem.source === "adsb") ? airMem.ts : ((airMem && airMem.dep_actual_utc) || leg.dep_utc);
                const targetArr = estimateOceanicArrivalUtc(airMem, oInfo, dInfo, leg.dep_utc, (airMem && airMem.arr_est_utc) || leg.arr_utc, false);
                const frac = Math.max(0.02, Math.min(0.95, (nowSec - refTs) / Math.max(300, targetArr - refTs)));
                const [eLat, eLon] = greatCirclePoint(refLat, refLon, dInfo.lat, dInfo.lon, frac);
                const eHeading = bearingDeg(eLat, eLon, dInfo.lat, dInfo.lon);
                const remMiles = haversineMiles(eLat, eLon, dInfo.lat, dInfo.lon);
                const totMiles = haversineMiles(oInfo.lat, oInfo.lon, dInfo.lat, dInfo.lon);
                const pct = totMiles > 10 ? Math.max(2, Math.min(95, Math.round(((totMiles - remMiles) / totMiles) * 100))) : Math.round(frac * 100);
                const minsLeft = Math.max(1, Math.round((targetArr - nowSec) / 60));
                estimatedPos = {
                  lat: eLat, lon: eLon, heading: eHeading, pct, mins_left: minsLeft,
                  reason: isNoAdsbOrigin && !(airMem && airMem.source === "adsb") ? "no_origin_radar" : "oceanic",
                  last_live_str: (airMem && airMem.source === "adsb") ? fmtInTz(airMem.ts, cfg.homeTz, { hour: "numeric", minute: "2-digit", hour12: true }) : null,
                };
                headline = `In Flight (Estimated): ${leg.flight} (${leg.origin} → ${leg.dest})`;
                subline = estimatedPos.reason === "no_origin_radar"
                  ? `No local radar at ${leg.origin} • Estimated along route • Live radar resumes in range`
                  : `Out of terrestrial ADS-B range${estimatedPos.last_live_str ? ` (last live ${estimatedPos.last_live_str})` : ""} • Live radar resumes near ${leg.dest}`;
              } else if (flightStatus && (flightStatus.status === "delayed" || (flightStatus.dep_delayed && flightStatus.dep_delayed >= 15))) {
                const estDep = flightStatus.dep_estimated_utc ? fmtInTz(flightStatus.dep_estimated_utc, cfg.homeTz, { hour: "numeric", minute: "2-digit", hour12: true }) : null;
                headline = `Delayed: ${leg.flight} (${leg.origin} → ${leg.dest})`;
                subline = estDep ? `Estimated departure ${estDep}${flightStatus.dep_delayed ? ` (+${flightStatus.dep_delayed}m)` : ""}` : `Delayed${flightStatus.dep_delayed ? ` by ~${flightStatus.dep_delayed} min` : ""} • Waiting for takeoff`;
              } else if (earlyArrivalLikely) {
                headline = `Arriving at ${leg.dest}: ${leg.flight}`;
                subline = `Scheduled arrival ${leg.arr_time_home} • May have already landed early`;
              } else if (isLongHaul && secsPastDep >= 2700) {
                headline = `En Route or Delayed: ${leg.flight} (${leg.origin} → ${leg.dest})`;
                subline = `Outside radar coverage or delayed at ${leg.origin} • Scheduled arrival ${leg.arr_time_home}`;
              } else {
                headline = `Scheduled: ${leg.flight} (${leg.origin} → ${leg.dest})`;
                subline = `Waiting for takeoff / live radar signal • Scheduled ${leg.dep_time_home} – ${leg.arr_time_home}`;
              }
            }
            break;
          }
        }
      }

      if (statusMode !== "inflight") {
        let lastDone = -1;
        for (let i = 0; i < legs.length; i++) {
          if (legs[i].arr_utc < nowSec) lastDone = i;
          else if (!nextLeg) nextLeg = legs[i];
        }
        if (lastDone === -1 && nextLeg) {
          statusMode = "airport";
          const oInfo = airportInfo(nextLeg.origin);
          currentIata = nextLeg.origin; currentCity = oInfo.city; currentLat = oInfo.lat; currentLon = oInfo.lon; dadTz = oInfo.tz;
          headline = `Reporting at ${oInfo.city} (${currentIata})`;
          subline = `Next flight: ${nextLeg.flight} to ${nextLeg.dest_city} at ${nextLeg.dep_time_home}`;
        } else if (lastDone === legs.length - 1) {
          statusMode = "home"; headline = `Back Home in ${shortCity(cfg.homeCity)}!`;
          subline = `Just finished ${activeTrip.summary}.`; homeEta = "Home now!"; sleeps = 0;
        } else {
          const doneLeg = legs[lastDone];
          const info = airportInfo(doneLeg.dest);
          currentIata = doneLeg.dest; currentCity = info.city; currentLat = info.lat; currentLon = info.lon; dadTz = info.tz;
          const lay = activeTrip.layovers.find(l => l.after_leg_index === lastDone);
          const rptUtc = nextLeg ? (nextLeg.report_utc || (nextLeg.dep_utc - 3600)) : null;
          if (lay && (!rptUtc || nowSec < rptUtc)) {
            statusMode = "layover"; currentLayover = lay;
            headline = `On Layover in ${info.city} (${currentIata})`;
            subline = `${lay.duration} layover${nextLeg ? ` • Next: ${nextLeg.flight} (${nextLeg.origin}→${nextLeg.dest}) ${nextLeg.dep_home}` : ""}`;
          } else {
            statusMode = "airport";
            headline = `At Airport in ${info.city} (${currentIata})`;
            subline = nextLeg ? `${lay ? "Reported for duty" : "Between legs"} • Next: ${nextLeg.flight} to ${nextLeg.dest_city} at ${nextLeg.dep_time_home}` : "Between legs";
          }
        }
      }
    } else {
      const nextTrip = events.find(ev => ev.kind === "trip" && ev.start_utc > nowSec);
      if (nextTrip && nextTrip.legs.length) {
        nextLeg = nextTrip.legs[0];
        subline = `Next trip: ${nextTrip.summary} — ${nextLeg.flight} (${nextLeg.origin}→${nextLeg.dest}) on ${nextLeg.dep_home}`;
      }
    }

    // 3. Sky phase in Dad's local TZ + Report-time sleep window (10h -> 1h before report)
    const dadHour = Number(new Intl.DateTimeFormat("en-US", { timeZone: dadTz, hour: "numeric", hour12: false }).format(new Date(nowSec * 1000))) % 24;
    const dadSkyPhase = (dadHour >= 6 && dadHour < 17) ? "day" : ((dadHour >= 17 && dadHour < 20) || dadHour === 5) ? "sunset" : "night";
    const dadLocalTime = fmtInTz(nowSec, dadTz, { hour: "numeric", minute: "2-digit", hour12: true, timeZoneName: "short" });
    let dadSleeping = false;
    if (statusMode === "layover" && nextLeg) {
      const rptUtc = nextLeg.report_utc || (nextLeg.dep_utc - 3600);
      const secsToRpt = rptUtc - nowSec;
      dadSleeping = (secsToRpt >= 3600 && secsToRpt <= 36000);
    }

    // 4. Flight progress (strictly live ADS-B driven — never fake progress from schedule during ground delays)
    let flightProgress = null;
    if (statusMode === "inflight" && activeLeg && liveAdsb) {
      const o = airportInfo(activeLeg.origin), d = airportInfo(activeLeg.dest);
      const tot = haversineMiles(o.lat, o.lon, d.lat, d.lon);
      const distO = haversineMiles(liveAdsb.lat, liveAdsb.lon, o.lat, o.lon);
      const rem = haversineMiles(liveAdsb.lat, liveAdsb.lon, d.lat, d.lon);
      if (liveAdsb.on_ground && distO <= rem) {
        flightProgress = { phase: "taxi_out", pct: 0, mins_left: null, origin: activeLeg.origin, dest: activeLeg.dest };
      } else if (liveAdsb.on_ground && rem < distO) {
        flightProgress = { phase: "taxi_in", pct: 100, mins_left: 0, origin: activeLeg.origin, dest: activeLeg.dest };
      } else {
        const pct = tot > 10 ? Math.max(1, Math.min(99, Math.round(((tot - rem) / tot) * 100))) : 50;
        const rawMph = liveAdsb.gs_kt && liveAdsb.gs_kt >= 80 ? liveAdsb.gs_kt * 1.15078 : null;
        const climbingLow = (liveAdsb.alt_ft != null && liveAdsb.alt_ft < 10000) || pct < 10;
        const etaMph = rawMph ? (climbingLow ? Math.max(rawMph, 420) : rawMph) : null;
        const minsLeft = etaMph ? Math.max(1, Math.round((rem / etaMph) * 60)) : null;
        flightProgress = { phase: "airborne", pct, mins_left: minsLeft, origin: activeLeg.origin, dest: activeLeg.dest };
      }
    } else if (statusMode === "inflight" && activeLeg && estimatedPos) {
      flightProgress = { phase: "estimated", pct: estimatedPos.pct, mins_left: estimatedPos.mins_left, origin: activeLeg.origin, dest: activeLeg.dest };
    }

    // 5. Parallel fetch: Weather (kvState already loaded in step 1)
    const [wHome, wDad] = await Promise.all([
      fetchWeather(cfg.homeLat, cfg.homeLon),
      statusMode === "home" ? Promise.resolve(null) : fetchWeather(currentLat, currentLon),
    ]);

    const mapTrip = customFlight && activeLeg
      ? { summary: `Custom Flight: ${activeLeg.flight}`, kind: "trip", legs: [activeLeg], layovers: [] }
      : (activeTrip || events.find(ev => ev.kind === "trip" && ev.start_utc > nowSec) || null);
    const cityFacts = [];
    const seenFact = new Set();
    const addCityFact = (iata, role) => {
      if (!iata || seenFact.has(iata)) return;
      const fact = window.CITY_FACTS && window.CITY_FACTS[iata];
      if (fact) { seenFact.add(iata); cityFacts.push({ iata, city: airportInfo(iata).city, role, fact }); }
    };
    if (currentLayover) addCityFact(currentLayover.iata, "Layover City");
    if (activeLeg) addCityFact(activeLeg.dest, "Flying To");
    if (mapTrip) {
      for (const leg of mapTrip.legs) {
        if (leg.dest !== cfg.homeIata) addCityFact(leg.dest, "Trip Stop");
        if (leg.origin !== cfg.homeIata) addCityFact(leg.origin, "Trip Stop");
      }
    }
    if (!cityFacts.length) addCityFact(cfg.homeIata, "Home Base");

    const upcoming = events.filter(ev => ev.end_utc >= nowSec).slice(0, 8).map(ev => ({
      summary: ev.summary, kind: ev.kind, leg_count: ev.legs.length,
      start_str: fmtInTz(ev.start_utc, cfg.homeTz, { weekday: "short", month: "short", day: "numeric" }),
      end_str: fmtInTz(ev.end_utc, cfg.homeTz, { weekday: "short", month: "short", day: "numeric" }),
    }));

    const [decDadNote, decKidNote] = await Promise.all([
      decryptNoteObj(kvState ? kvState.dad_note : null),
      decryptNoteObj(kvState ? kvState.kid_note : null),
    ]);

    const curYear = yearInTz(nowSec, cfg.homeTz);
    const passportAll = computePassport(events, nowSec, null);
    const passportYear = computePassport(events, nowSec, curYear);

    lastData = {
      status_mode: statusMode, headline, subline, home_eta: homeEta, sleeps_until_home: sleeps,
      current_iata: currentIata, current_city: currentCity, current_lat: currentLat, current_lon: currentLon,
      dad_sky_phase: dadSkyPhase, dad_local_time: dadLocalTime, dad_sleeping: dadSleeping,
      active_leg: activeLeg, next_leg: nextLeg, current_layover: currentLayover, live_adsb: liveAdsb,
      custom_flight: customFlight,
      estimated_pos: estimatedPos, flight_status: flightStatus, is_oceanic_estimated: isOceanicEstimated,
      early_arrival_likely: earlyArrivalLikely, saw_near_dest: sawNearDest, flight_progress: flightProgress,
      weather_home: wHome, weather_dad: statusMode === "home" ? wHome : (wDad || wHome),
      dad_note: decDadNote,
      kid_note: decKidNote,
      waves: kvState && kvState.waves ? kvState.waves : { count: waves, last_wave_at: null },
      map_trip: mapTrip, city_facts: cityFacts,
      passport: passportAll, passport_all: passportAll, passport_year: passportYear, passport_year_num: curYear, upcoming,
      updated_at: fmtInTz(nowSec, cfg.homeTz, { hour: "numeric", minute: "2-digit", second: "2-digit", hour12: true }),
    };

    updatePilotFactsPool(events, activeLeg, nextLeg);
    isFlying = (statusMode === "inflight");
    if (statusMode !== "inflight") {
      pollIntervalMs = 60000;
    } else if (liveAdsb && activeLeg) {
      const oInfo = airportInfo(activeLeg.origin), dInfo = airportInfo(activeLeg.dest);
      const distO = haversineMiles(liveAdsb.lat, liveAdsb.lon, oInfo.lat, oInfo.lon);
      const distD = haversineMiles(liveAdsb.lat, liveAdsb.lon, dInfo.lat, dInfo.lon);
      const nearAirportOrLow = liveAdsb.on_ground || (liveAdsb.alt_ft != null && liveAdsb.alt_ft < 10000) || distO <= 30 || distD <= 30;
      pollIntervalMs = nearAirportOrLow ? 5000 : 15000;
    } else if (isOceanicEstimated || (activeLeg && (activeLeg.arr_utc - activeLeg.dep_utc) >= 5 * 3600 && (nowSec - activeLeg.dep_utc) >= 2700)) {
      pollIntervalMs = 60000; // Out of terrestrial radar range — check once/min until coastal radar picks up
    } else {
      pollIntervalMs = 15000;
    }
    renderAll(lastData, force);
  } catch (e) {
    document.getElementById("bigHeadline").textContent = "Oops! Could not load schedule";
    document.getElementById("bigSub").textContent = e.message || "Check your iCloud calendar URL in Setup.";
  } finally {
    btn.disabled = false;
    schedulePoll();
  }
}

const DC_FLAG_SVG = "data:image/svg+xml," + encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 160 80">' +
  '<rect width="160" height="80" fill="#ffffff"/>' +
  '<rect y="36" width="160" height="16" fill="#E81B39"/>' +
  '<rect y="60" width="160" height="16" fill="#E81B39"/>' +
  '<g fill="#E81B39">' +
  '<polygon points="36,6 38.9,14.9 48.3,14.9 40.7,20.4 43.6,29.3 36,23.8 28.4,29.3 31.3,20.4 23.7,14.9 33.1,14.9"/>' +
  '<polygon points="80,6 82.9,14.9 92.3,14.9 84.7,20.4 87.6,29.3 80,23.8 72.4,29.3 75.3,20.4 67.7,14.9 77.1,14.9"/>' +
  '<polygon points="124,6 126.9,14.9 136.3,14.9 128.7,20.4 131.6,29.3 124,23.8 116.4,29.3 119.3,20.4 111.7,14.9 121.1,14.9"/>' +
  '</g></svg>'
);
function stateFlagUrl(code) {
  return code === "DC" ? DC_FLAG_SVG : `https://flagcdn.com/w160/us-${code.toLowerCase()}.png`;
}

function activePassport(d = lastData) {
  if (!d) return null;
  return passportScope === "year" ? (d.passport_year || d.passport) : (d.passport_all || d.passport);
}

function setPassportScope(scope) {
  passportScope = scope === "year" ? "year" : "all";
  document.querySelectorAll(".pass-filter").forEach(sel => { sel.value = passportScope; });
  if (lastData) renderPassport(lastData);
}

function renderPassport(d) {
  const pAll = d.passport_all || d.passport;
  const p = activePassport(d);
  const yr = d.passport_year_num || new Date().getFullYear();
  document.querySelectorAll(".pass-filter").forEach(sel => {
    const yrOpt = sel.querySelector('option[value="year"]');
    if (yrOpt) yrOpt.textContent = `This Year (${yr})`;
    sel.value = passportScope;
  });
  if (pAll && pAll.total_miles > 0 && p) {
    document.getElementById("passportCard").classList.remove("hidden");
    document.getElementById("pMiles").textContent = p.total_miles.toLocaleString();
    document.getElementById("pCities").textContent = p.cities_count;
    document.getElementById("pStates").textContent = p.states_count;
    document.getElementById("pIntl").textContent = p.intl_count || 0;
    const moonTxt = p.moon_pct >= 100
      ? `${p.moon_trips ?? Number((p.total_miles / 238855).toFixed(2))}x to the Moon!`
      : `${p.moon_pct}% of the way to the Moon!`;
    document.getElementById("pMoon").textContent = p.total_miles > 0
      ? `🌍 That's ${p.earth_laps}x around the Earth — and ${moonTxt} 🚀`
      : `✈️ No flights logged yet for ${yr} — stay tuned!`;

    // Cities & States subviews
    const scopeLbl = passportScope === "year" ? ` in ${yr}` : "";
    document.getElementById("citiesSub").textContent = `${p.cities_count} cities across ${p.states_count} states${scopeLbl} (${p.total_miles.toLocaleString()} miles flown!)`;
    document.getElementById("citiesGrid").innerHTML = p.cities_detail.map(c => `
      <div class="city-card">
        <div class="city-top"><div class="city-name">✈️ ${c.city}</div><span class="iata-badge">${c.iata}</span></div>
        <div class="city-meta">${c.visits} ${c.visits === 1 ? "visit" : "visits"}</div>
        ${c.fact ? `<div class="city-fact">${c.fact}</div>` : ""}
      </div>`).join("");

    const usCount = p.states_detail.filter(s => s.code !== "DC").length;
    document.getElementById("statesSub").textContent = `${p.states_count} of 50 US states explored${scopeLbl} — tap any state!`;
    document.getElementById("statesProgFill").style.width = `${Math.min(100, Math.round((usCount / 50) * 100))}%`;
    document.getElementById("statesGrid").innerHTML = p.states_detail.map(s => `
      <button type="button" class="state-card" onclick="openStateModal('${s.code}')">
        <div class="flag-wrap"><img src="${stateFlagUrl(s.code)}" alt="${s.name} flag" loading="lazy" onerror="this.parentElement.innerHTML='<b>${s.code}</b>'"></div>
        <div class="state-name">${s.name}</div>
        <div class="state-sub">${s.cities_count} ${s.cities_count === 1 ? "city" : "cities"} ▸</div>
      </button>`).join("");

    const cList = p.countries_detail || [];
    const P = getPersona();
    document.getElementById("intlSub").textContent = cList.length
      ? `${cList.length} ${cList.length === 1 ? "country" : "countries"} (${p.intl_count} ${p.intl_count === 1 ? "city" : "cities"}) explored${scopeLbl} — tap any country!`
      : P.noIntl(scopeLbl);
    document.getElementById("intlGrid").innerHTML = cList.map(co => `
      <button type="button" class="state-card" onclick="openCountryModal(${JSON.stringify(co.name).replace(/"/g, '&quot;')})">
        <div class="flag-wrap">${co.iso ? `<img src="https://flagcdn.com/w160/${co.iso}.png" alt="${co.name} flag" loading="lazy" onerror="this.parentElement.innerHTML='🌎'">` : "🌎"}</div>
        <div class="state-name">${co.name}</div>
        <div class="state-sub">${co.cities_count} ${co.cities_count === 1 ? "city" : "cities"} ▸</div>
      </button>`).join("");
  }
}

function renderAll(d, force) {
  const P = getPersona();
  applyPersona();
  // Sky theme
  document.body.classList.remove("sky-day", "sky-sunset", "sky-night");
  document.body.classList.add("sky-" + (d.dad_sky_phase || "day"));
  const skyLbl = d.dad_sky_phase === "night" ? "🌙 Nighttime" : (d.dad_sky_phase === "sunset" ? "🌅 Sunset" : "☀️ Daytime");
  document.getElementById("dadClockPill").textContent = `${skyLbl} where ${P.subjectLower} is • ${d.dad_local_time}`;

  // Waves sync (preserve unsent batched waves until 5-min flush)
  serverWaves = (d.waves && d.waves.count) || 0;
  waves = serverWaves + pendingWaves;
  renderWaveCount();

  // Pilot Note (Kids View + Parent Ack Status)
  const noteEl = document.getElementById("dadNoteBubble");
  const parentPilotAck = document.getElementById("parentPilotNoteAck");
  if (d.dad_note && d.dad_note.text) {
    noteEl.style.display = "block";
    document.getElementById("dadNoteText").textContent = d.dad_note.text;
    document.getElementById("dadNoteTs").textContent = d.dad_note.updated_at ? `Posted ${d.dad_note.updated_at}` : "";
    const kidRogerBtn = document.getElementById("btnKidRoger");
    const kidAckLbl = document.getElementById("dadNoteAckStatus");
    if (d.dad_note.acked_at) {
      kidRogerBtn.textContent = "✅ Roger Sent!";
      kidRogerBtn.classList.add("acked");
      kidAckLbl.textContent = `Acknowledged ${d.dad_note.acked_at}`;
      parentPilotAck.textContent = `✅ Kids replied "Roger!" (${d.dad_note.acked_at})`;
      parentPilotAck.className = "p-ack ok";
    } else {
      kidRogerBtn.textContent = "📻 Roger!";
      kidRogerBtn.classList.remove("acked");
      kidAckLbl.textContent = `Tap Roger to let ${P.subjectLower} know you saw this!`;
      parentPilotAck.textContent = `⏳ Posted ${d.dad_note.updated_at || ""} • Waiting for "Roger!"`;
      parentPilotAck.className = "p-ack";
    }
    const inp = document.getElementById("dadNoteInput");
    if (document.activeElement !== inp && !d.dad_note.text.startsWith("🔒")) inp.value = d.dad_note.text;
  } else {
    noteEl.style.display = "none";
    parentPilotAck.textContent = "";
    parentPilotAck.className = "p-ack";
  }

  // Kids Message (Kids View Status + Parent View Display & Roger)
  const kidStatusEl = document.getElementById("kidNoteStatus");
  const pKidText = document.getElementById("parentKidNoteText");
  const pKidTs = document.getElementById("parentKidNoteTs");
  const pKidRogerRow = document.getElementById("parentKidRogerRow");
  const pKidRogerBtn = document.getElementById("btnParentRoger");
  const pKidAck = document.getElementById("parentKidNoteAck");
  if (d.kid_note && d.kid_note.text) {
    const kInp = document.getElementById("kidNoteInput");
    if (document.activeElement !== kInp && !d.kid_note.text.startsWith("🔒")) kInp.value = d.kid_note.text;
    pKidText.textContent = d.kid_note.text;
    pKidTs.textContent = d.kid_note.updated_at ? `Sent ${d.kid_note.updated_at}` : "";
    pKidRogerRow.classList.remove("hidden");
    if (d.kid_note.acked_at) {
      kidStatusEl.textContent = `✅ ${P.subject} replied "Roger!" (${d.kid_note.acked_at})`;
      kidStatusEl.style.color = "#15803d";
      pKidRogerBtn.textContent = "✅ Roger Sent!";
      pKidRogerBtn.classList.add("acked");
      pKidAck.textContent = `Acknowledged ${d.kid_note.acked_at}`;
      pKidAck.className = "p-ack ok";
    } else {
      kidStatusEl.textContent = `📨 Sent ${d.kid_note.updated_at || ""} • Waiting for Roger...`;
      kidStatusEl.style.color = "#0369a1";
      pKidRogerBtn.textContent = "📻 Roger!";
      pKidRogerBtn.classList.remove("acked");
      pKidAck.textContent = "Tap Roger to let the kids know you saw this!";
      pKidAck.className = "p-ack";
    }
  } else {
    kidStatusEl.textContent = "";
    pKidText.textContent = "No message from the kids yet.";
    pKidTs.textContent = "";
    pKidRogerRow.classList.add("hidden");
  }

  // Kids Hero
  const emoji = document.getElementById("bigEmoji"), head = document.getElementById("bigHeadline"), sub = document.getElementById("bigSub");
  const stats = document.getElementById("skyStats"), prog = document.getElementById("progWrap");
  if (d.status_mode === "inflight" && d.active_leg) {
    const fp = d.flight_progress;
    if (fp && fp.phase === "taxi_out") {
      const gMph = d.live_adsb && d.live_adsb.gs_kt ? Math.round(d.live_adsb.gs_kt * 1.15078) : 0;
      const hasOrig = d.active_leg.origin && d.active_leg.origin !== "LIVE";
      emoji.textContent = "🛫";
      head.textContent = gMph >= 50
        ? (hasOrig ? `${P.subject} is taking off from ${shortCity(d.active_leg.origin_city)}!` : `${P.subject} is taking off!`)
        : (hasOrig ? `${P.subject} is taxiing at ${shortCity(d.active_leg.origin_city)}!` : `${P.subject} is taxiing for takeoff!`);
      sub.textContent = gMph >= 50
        ? `Flight ${d.active_leg.flight} to ${shortCity(d.active_leg.dest_city)} • Rolling down the runway!`
        : `Flight ${d.active_leg.flight} to ${shortCity(d.active_leg.dest_city)} • Waiting for takeoff!`;
    } else if (fp && fp.phase === "taxi_in") {
      emoji.textContent = "🛬";
      head.textContent = `${P.subject} just landed in ${shortCity(d.active_leg.dest_city)}!`;
      sub.textContent = `Flight ${d.active_leg.flight} • Taxiing to the gate!`;
    } else if (d.live_adsb) {
      emoji.textContent = "✈️☁️";
      head.textContent = `${P.subject} is flying to ${shortCity(d.active_leg.dest_city)}!`;
      sub.textContent = fp && fp.mins_left ? `Flight ${d.active_leg.flight} • About ${fp.mins_left} min left (live radar)!` : `Flight ${d.active_leg.flight} • Live on radar!`;
    } else if (d.flight_status && d.flight_status.status === "cancelled") {
      emoji.textContent = "🛑✈️";
      head.textContent = `${P.poss} flight to ${shortCity(d.active_leg.dest_city)} was cancelled`;
      sub.textContent = `Flight ${d.active_leg.flight} • Waiting for new trip plans!`;
    } else if (d.flight_status && d.flight_status.status === "gate_return") {
      emoji.textContent = "🔧🛫";
      head.textContent = `${P.poss} flight returned to the gate!`;
      sub.textContent = `Flight ${d.active_leg.flight} • Back at ${d.active_leg.origin !== "LIVE" ? shortCity(d.active_leg.origin_city) : "the gate"} waiting for a new departure`;
    } else if (d.saw_near_dest) {
      emoji.textContent = "🛬✨";
      head.textContent = `${P.subject} just landed in ${shortCity(d.active_leg.dest_city)}!`;
      sub.textContent = `Flight ${d.active_leg.flight} • At or heading to the gate!`;
    } else if (d.estimated_pos) {
      emoji.textContent = "✈️🌊";
      head.textContent = `${P.subject} is flying to ${shortCity(d.active_leg.dest_city)}!`;
      const hrs = Math.floor((d.estimated_pos.mins_left || 0) / 60), mins = (d.estimated_pos.mins_left || 0) % 60;
      const etaTxt = hrs > 0 ? `${hrs}h ${mins}m` : `${mins} min`;
      sub.textContent = d.estimated_pos.reason === "no_origin_radar"
        ? `Flight ${d.active_leg.flight} • No local radar at ${d.active_leg.origin} • Est. ~${etaTxt} left (live radar resumes in range)`
        : `Flight ${d.active_leg.flight} • Out of radar range — est. ~${etaTxt} left!`;
    } else if (d.flight_status && (d.flight_status.status === "delayed" || (d.flight_status.dep_delayed && d.flight_status.dep_delayed >= 15))) {
      const estDep = d.flight_status.dep_estimated_utc ? fmtInTz(d.flight_status.dep_estimated_utc, cfg.homeTz, { hour: "numeric", minute: "2-digit", hour12: true }) : null;
      emoji.textContent = "⏳🛫";
      head.textContent = `${P.poss} flight to ${shortCity(d.active_leg.dest_city)} is delayed`;
      sub.textContent = estDep ? `Flight ${d.active_leg.flight} • New est. departure: ${estDep}` : `Flight ${d.active_leg.flight} • Delayed at ${shortCity(d.active_leg.origin_city)}`;
    } else if (d.early_arrival_likely) {
      emoji.textContent = "🛬✨";
      head.textContent = `${P.subject} is arriving in ${shortCity(d.active_leg.dest_city)}!`;
      sub.textContent = `Flight ${d.active_leg.flight} • Landing soon (or already at the gate!)`;
    } else {
      emoji.textContent = "🛫⏳";
      head.textContent = `${P.poss} flight to ${shortCity(d.active_leg.dest_city)} is getting ready!`;
      sub.textContent = `Flight ${d.active_leg.flight} • Waiting for takeoff / live radar signal…`;
    }
    if (d.live_adsb && !d.live_adsb.on_ground && (d.live_adsb.alt_ft || d.live_adsb.gs_kt)) {
      stats.classList.remove("hidden");
      const mph = d.live_adsb.gs_kt ? Math.round(d.live_adsb.gs_kt * 1.15078) : null;
      document.getElementById("statAlt").textContent = d.live_adsb.alt_ft ? `☁️ Height: ${Number(d.live_adsb.alt_ft).toLocaleString()} ft up!` : "☁️ Climbing!";
      document.getElementById("statSpd").textContent = mph ? `💨 Speed: ${mph} mph!` : "💨 Zooming!";
    } else if (d.live_adsb && d.live_adsb.on_ground) {
      stats.classList.remove("hidden");
      const mph = d.live_adsb.gs_kt ? Math.round(d.live_adsb.gs_kt * 1.15078) : 0;
      document.getElementById("statAlt").textContent = "🛞 On the ground";
      if (fp && fp.phase === "taxi_out" && mph >= 50) document.getElementById("statSpd").textContent = `🛫 Taking off: ${mph} mph!`;
      else if (fp && fp.phase === "taxi_in" && mph >= 50) document.getElementById("statSpd").textContent = `🛬 Landing rollout: ${mph} mph`;
      else document.getElementById("statSpd").textContent = mph > 2 ? `🚕 Taxiing: ${mph} mph` : (fp && fp.phase === "taxi_in" ? "🏁 At the gate" : "⏳ Holding for takeoff");
    } else stats.classList.add("hidden");
    if (fp) {
      prog.style.display = "block";
      document.getElementById("progFrom").textContent = fp.origin;
      document.getElementById("progTo").textContent = fp.dest;
      document.getElementById("progFill").style.width = fp.pct + "%";
      document.getElementById("progPlane").style.left = fp.pct + "%";
      if (fp.phase === "taxi_out") document.getElementById("progMeta").textContent = fp.origin && fp.origin !== "LIVE" ? `Taxiing at ${fp.origin} • Waiting for takeoff!` : `Taxiing • Waiting for takeoff!`;
      else if (fp.phase === "taxi_in") document.getElementById("progMeta").textContent = `Landed at ${fp.dest} • Taxiing to the gate!`;
      else if (fp.phase === "estimated") {
        const hrs = Math.floor((fp.mins_left || 0) / 60), mins = (fp.mins_left || 0) % 60;
        const etaTxt = hrs > 0 ? `${hrs}h ${mins}m` : `${mins} min`;
        document.getElementById("progMeta").textContent = `~${fp.pct}% there • about ${etaTxt} left (estimated — out of radar range)`;
      }
      else document.getElementById("progMeta").textContent = fp.mins_left ? `${fp.pct}% there • about ${fp.mins_left} min left (live radar)!` : `${fp.pct}% there (live radar)!`;
    } else prog.style.display = "none";
  } else {
    stats.classList.add("hidden"); prog.style.display = "none";
    if (d.status_mode === "layover") {
      emoji.textContent = d.dad_sleeping ? "🌙😴" : "🏨🧳";
      head.textContent = d.dad_sleeping ? `Shh... ${P.subjectLower} is sleeping in ${shortCity(d.current_city)}!` : `${P.subject} is resting in ${shortCity(d.current_city)}!`;
      sub.textContent = d.next_leg ? `${P.nextSubj} ${shortCity(d.next_leg.dest_city)} (${d.next_leg.dep_home})!` : "Taking a break before heading home!";
    } else if (d.status_mode === "airport") {
      emoji.textContent = "🛫🧳";
      head.textContent = `${P.subject} is at the airport in ${shortCity(d.current_city)}!`;
      sub.textContent = d.next_leg ? `Getting ready to fly to ${shortCity(d.next_leg.dest_city)} at ${d.next_leg.dep_time_home}!` : "Getting the plane ready!";
    } else {
      emoji.textContent = "🏡💙";
      head.textContent = `${P.subject} is HOME!`;
      sub.textContent = d.next_leg ? `${P.nextTrip} ${d.next_leg.dep_home} to ${shortCity(d.next_leg.dest_city)}.` : "No trips coming up right now!";
    }
  }

  const sp = document.getElementById("sleepsPill");
  if (d.status_mode === "home") sp.classList.add("hidden");
  else {
    sp.classList.remove("hidden");
    const eta = d.home_eta.split("(")[0].trim();
    sp.textContent = d.sleeps_until_home === 0 ? `🎉 ${P.subject} comes home TODAY! (${eta})` :
      (d.sleeps_until_home === 1 ? `🌙 Just 1 sleep until ${P.possLower} home! (${eta})` : `🌙 ${d.sleeps_until_home} sleeps until ${P.possLower} home! (${eta})`);
  }

  // Weather
  lastHomeWeather = d.weather_home || null;
  if (d.weather_dad && (deviceWeather || d.weather_home)) {
    document.getElementById("weatherGrid").classList.remove("hidden");
    document.getElementById("wDadEmoji").textContent = d.weather_dad.emoji;
    document.getElementById("wDadCity").textContent = d.status_mode === "home" ? `${P.whereIs} (Home)` : `${P.whereIs} (${shortCity(d.current_city)})`;
    document.getElementById("wDadTemp").textContent = `${d.weather_dad.temp_f}°F`;
    document.getElementById("wDadDesc").textContent = d.weather_dad.desc;
    applyHereWeather();
  }

  // City fun facts
  const cfCard = document.getElementById("cityFactsCard");
  if (d.city_facts.length) {
    cfCard.classList.remove("hidden");
    document.getElementById("cityFactsList").innerHTML = d.city_facts.map(cf =>
      `<div class="city-fact-row"><span class="city-fact-tag">${cf.role}</span>${cf.fact}</div>`
    ).join("");
  } else cfCard.classList.add("hidden");

  // Passport
  renderPassport(d);

  // Parent View
  const pHero = document.getElementById("pHero"), pPill = document.getElementById("pPill");
  pHero.className = "p-card p-hero " + d.status_mode;
  pPill.className = "p-pill " + d.status_mode;
  const pLabels = { inflight: "✈️ In Flight", layover: "🏨 On Layover", airport: "🛫 At Airport", home: "🏡 Home" };
  pPill.textContent = pLabels[d.status_mode] || d.status_mode;
  document.getElementById("pHeadline").textContent = d.headline;
  document.getElementById("pSubline").textContent = d.subline;
  document.getElementById("pHomeEta").textContent = d.home_eta;

  const hBox = document.getElementById("pHotelBox");
  if (d.current_layover && d.current_layover.hotel) {
    hBox.classList.remove("hidden");
    const ph = d.current_layover.phone ? ` • <a href="tel:${d.current_layover.phone}" style="color:#38bdf8;">${d.current_layover.phone}</a>` : "";
    hBox.innerHTML = `🏨 <strong>Layover Hotel:</strong> ${d.current_layover.hotel}${ph}`;
  } else hBox.classList.add("hidden");

  const tLinks = document.getElementById("pTrackLinks");
  const flt = d.active_leg || d.next_leg;
  if (flt) {
    tLinks.classList.remove("hidden");
    tLinks.innerHTML = `
      <a class="p-link" target="_blank" href="https://www.flightaware.com/live/flight/${flt.callsign}">📡 Track ${flt.flight} on FlightAware</a>
      <a class="p-link" target="_blank" href="https://www.flightradar24.com/${flt.callsign}">🗺️ Track on FlightRadar24</a>`;
  } else tLinks.classList.add("hidden");

  document.getElementById("parentWaveCount").textContent = `${waves} ${waves === 1 ? "wave" : "waves"}`;
  document.getElementById("parentWaveLast").textContent = d.waves && d.waves.last_wave_at ? `(last: ${d.waves.last_wave_at})` : "";

  // Custom unscheduled flight UI sync
  const cfStatus = document.getElementById("cfStatus");
  const cfClearBtn = document.getElementById("cfClearBtn");
  if (cfStatus && cfClearBtn) {
    if (d.custom_flight) {
      cfClearBtn.classList.remove("hidden");
      cfStatus.textContent = `📡 Active: ${d.custom_flight.flight}${d.custom_flight.orig ? ` (${d.custom_flight.orig} → ${d.custom_flight.dest})` : ` → ${d.custom_flight.dest}`} • Synced to Kids View`;
      const fInp = document.getElementById("cfFlight"), dInp = document.getElementById("cfDest"), oInp = document.getElementById("cfOrig");
      if (document.activeElement !== fInp) fInp.value = d.custom_flight.flight;
      if (document.activeElement !== dInp) dInp.value = d.custom_flight.dest;
      if (document.activeElement !== oInp) oInp.value = d.custom_flight.orig || "";
    } else {
      cfClearBtn.classList.add("hidden");
      if (cfStatus.textContent.startsWith("📡 Active:")) cfStatus.textContent = "";
    }
  }

  document.getElementById("pTripTitle").textContent = d.map_trip ? `Trip: ${d.map_trip.summary}` : "No Active Trip";
  document.getElementById("pLegsList").innerHTML = (d.map_trip ? d.map_trip.legs : []).map(l => `
    <div class="leg-item">
      <div><strong>${l.flight}</strong> ${l.origin} → ${l.dest}<div class="leg-meta">${l.date_str} • ${l.origin_city} → ${l.dest_city}</div></div>
      <div style="text-align:right;">${l.dep_time_home} – ${l.arr_time_home}<div class="leg-meta">${l.aircraft}</div></div>
    </div>`).join("") || '<div class="leg-meta">No flights scheduled.</div>';

  document.getElementById("pUpcomingList").innerHTML = d.upcoming.map(u => `
    <div class="leg-item">
      <div><strong>${u.summary}</strong><div class="leg-meta">${u.start_str}${u.end_str !== u.start_str ? " – " + u.end_str : ""}${u.leg_count ? " • " + u.leg_count + " legs" : ""}</div></div>
      <div class="leg-meta">${u.kind.toUpperCase()}</div>
    </div>`).join("") || '<div class="leg-meta">Nothing scheduled.</div>';
  document.getElementById("pFooter").textContent = `Updated ${d.updated_at} • v31 • Auto-refreshes every 5s near airports / 15s in cruise (60s on ground) • Live ADS-B via adsb.lol / adsb.fi`;

  // Map
  const mapWrap = document.getElementById("mapWrap");
  mapWrap.classList.remove("hidden");
  stopPlaneGlide();
  planeMarker = null;
  layerGroup.clearLayers();
  const bounds = [];
  const drawn = new Set();
  const mapRefLon = (d.active_leg && d.active_leg.origin !== "LIVE")
    ? airportInfo(d.active_leg.origin).lon
    : (d.live_adsb && d.live_adsb.lon != null ? d.live_adsb.lon : cfg.homeLon);

  if (d.map_trip) {
    const nowSec = Math.floor(Date.now() / 1000);
    for (const l of d.map_trip.legs) {
      const o = l.origin === "LIVE" ? (d.live_adsb ? { city: "Live", lat: d.live_adsb.lat, lon: d.live_adsb.lon } : null) : airportInfo(l.origin);
      const dst = airportInfo(l.dest);
      const isAct = d.active_leg && d.active_leg.flight === l.flight && d.active_leg.dep_utc === l.dep_utc;
      const isDone = l.arr_utc < nowSec;
      const oLon = o ? unwrapLon(o.lon, mapRefLon) : null;
      const dLon = unwrapLon(dst.lon, oLon != null ? oLon : mapRefLon);
      if (o) {
        const arcPts = greatCircleArc(o.lat, oLon, dst.lat, dst.lon, 32);
        L.polyline(arcPts, {
          color: isAct ? "#0284c7" : (isDone ? "#16a34a" : "#f97316"),
          weight: isAct ? 5 : 3.5, dashArray: isDone ? null : "8,8", opacity: 0.9
        }).addTo(layerGroup);
        for (const p of arcPts) bounds.push(p);
      } else {
        bounds.push([dst.lat, dLon]);
      }
      for (const [code, info, uLon] of [[l.origin, o, oLon], [l.dest, dst, dLon]]) {
        if (!info || code === "LIVE" || drawn.has(code)) continue;
        drawn.add(code);
        L.circleMarker([info.lat, uLon], { radius: 7, color: "#fff", weight: 2, fillColor: code === d.current_iata ? "#f59e0b" : "#0284c7", fillOpacity: 1 })
          .bindTooltip(code, { permanent: true, direction: "top", offset: [0, -8] })
          .bindPopup(`<strong>${code}</strong> — ${info.city}`).addTo(layerGroup);
      }
    }
  }
  L.circleMarker([cfg.homeLat, unwrapLon(cfg.homeLon, mapRefLon)], { radius: 6, color: "#fff", weight: 2, fillColor: "#22c55e", fillOpacity: 1 })
    .bindPopup(`🏡 Home — ${cfg.homeCity}`).addTo(layerGroup);
  bounds.push([cfg.homeLat, unwrapLon(cfg.homeLon, mapRefLon)]);

  if (d.live_adsb && d.live_adsb.lat != null) {
    let heading = d.live_adsb.track;
    if (heading == null && d.active_leg) {
      const dstInfo = airportInfo(d.active_leg.dest);
      heading = bearingDeg(d.live_adsb.lat, d.live_adsb.lon, dstInfo.lat, dstInfo.lon);
    }
    const rot = Math.round(heading || 0);
    const planeSvg = `<svg viewBox="0 0 24 24" width="32" height="32" style="display:block;transform:rotate(${rot}deg);transform-origin:50% 50%;filter:drop-shadow(0 2px 4px rgba(0,0,0,0.55));"><path d="M12 2L14.2 9.2L21 13.5V15.5L14.2 13.2L13.8 18.8L16.5 20.5V22L12 20.8L7.5 22V20.5L10.2 18.8L9.8 13.2L3 15.5V13.5L9.8 9.2L12 2Z" fill="#0284c7" stroke="#ffffff" stroke-width="1.4" stroke-linejoin="round"/></svg>`;
    const planeIcon = L.divIcon({
      className: "",
      html: planeSvg,
      iconSize: [32, 32], iconAnchor: [16, 16]
    });
    const pLon = unwrapLon(d.live_adsb.lon, mapRefLon);
    planeMarker = L.marker([d.live_adsb.lat, pLon], { icon: planeIcon })
      .bindPopup(`<strong>${d.live_adsb.callsign} (LIVE)</strong><br>${d.live_adsb.on_ground ? "On ground" : `Alt: ${d.live_adsb.alt_ft != null ? Number(d.live_adsb.alt_ft).toLocaleString() + " ft" : "?"}`}<br>Speed: ${d.live_adsb.gs_kt != null ? Math.round(d.live_adsb.gs_kt) + " kts" : "?"}${heading != null ? `<br>Heading: ${rot}°` : ""}`)
      .addTo(layerGroup);
    if (!d.live_adsb.on_ground) {
      startPlaneGlide(planeMarker, d.live_adsb.lat, pLon, heading, d.live_adsb.gs_kt, d.active_leg ? airportInfo(d.active_leg.dest) : null);
    }
    bounds.push([d.live_adsb.lat, pLon]);
  } else if (d.estimated_pos && d.estimated_pos.lat != null) {
    const rot = Math.round(d.estimated_pos.heading || 0);
    const estSvg = `<svg viewBox="0 0 24 24" width="32" height="32" style="display:block;transform:rotate(${rot}deg);transform-origin:50% 50%;opacity:0.82;filter:drop-shadow(0 2px 4px rgba(0,0,0,0.45));"><path d="M12 2L14.2 9.2L21 13.5V15.5L14.2 13.2L13.8 18.8L16.5 20.5V22L12 20.8L7.5 22V20.5L10.2 18.8L9.8 13.2L3 15.5V13.5L9.8 9.2L12 2Z" fill="#6366f1" stroke="#ffffff" stroke-width="1.4" stroke-dasharray="2,1" stroke-linejoin="round"/></svg>`;
    const estIcon = L.divIcon({ className: "", html: estSvg, iconSize: [32, 32], iconAnchor: [16, 16] });
    const eLon = unwrapLon(d.estimated_pos.lon, mapRefLon);
    L.marker([d.estimated_pos.lat, eLon], { icon: estIcon })
      .bindPopup(`<strong>${d.active_leg ? d.active_leg.flight : "Flight"} (ESTIMATED)</strong><br>Out of terrestrial ADS-B range${d.estimated_pos.last_live_str ? `<br>Last live fix: ${d.estimated_pos.last_live_str}` : ""}<br>Live radar resumes near ${d.active_leg ? d.active_leg.dest : "destination"}`)
      .addTo(layerGroup);
    bounds.push([d.estimated_pos.lat, eLon]);
  }
  // Map framing:
  // - Taxiing (ADS-B on ground): zoom tightly onto the airport around Dad's plane (zoom 14)
  // - Airborne (ADS-B in flight): frame departure + arrival + live aircraft
  // - Other states: center on Dad's current location zoomed to include next destination
  let mapMode = "default";
  let dadCenter = [d.current_lat != null ? d.current_lat : cfg.homeLat, unwrapLon(d.current_lon != null ? d.current_lon : cfg.homeLon, mapRefLon)];
  const focusPts = [];
  let focusZoom = null;

  if (d.live_adsb && d.live_adsb.lat != null && d.live_adsb.on_ground) {
    mapMode = "taxi";
    dadCenter = [d.live_adsb.lat, unwrapLon(d.live_adsb.lon, mapRefLon)];
    focusPts.push(dadCenter);
    focusZoom = 14;
  } else if (d.live_adsb && d.live_adsb.lat != null && d.active_leg) {
    mapMode = "airborne";
    const oInfo = d.active_leg.origin === "LIVE" ? { lat: d.live_adsb.lat, lon: d.live_adsb.lon } : airportInfo(d.active_leg.origin);
    const dstInfo = airportInfo(d.active_leg.dest);
    const oLon = unwrapLon(oInfo.lon, mapRefLon);
    const dLon = unwrapLon(dstInfo.lon, oLon);
    dadCenter = [d.live_adsb.lat, unwrapLon(d.live_adsb.lon, oLon)];
    focusPts.push([oInfo.lat, oLon], [dstInfo.lat, dLon], dadCenter);
  } else if (d.estimated_pos && d.estimated_pos.lat != null && d.active_leg) {
    mapMode = "airborne";
    const oInfo = d.active_leg.origin === "LIVE" ? { lat: d.estimated_pos.lat, lon: d.estimated_pos.lon } : airportInfo(d.active_leg.origin);
    const dstInfo = airportInfo(d.active_leg.dest);
    const oLon = unwrapLon(oInfo.lon, mapRefLon);
    const dLon = unwrapLon(dstInfo.lon, oLon);
    dadCenter = [d.estimated_pos.lat, unwrapLon(d.estimated_pos.lon, oLon)];
    focusPts.push([oInfo.lat, oLon], [dstInfo.lat, dLon], dadCenter);
  } else {
    if (d.active_leg) {
      const oInfo = airportInfo(d.active_leg.origin);
      dadCenter = [oInfo.lat, oInfo.lon];
    }
    focusPts.push(dadCenter);
    const destLeg = d.active_leg || d.next_leg;
    if (destLeg) {
      const dstInfo = airportInfo(destLeg.dest);
      focusPts.push([dstInfo.lat, dstInfo.lon]);
    }
  }
  const modeChanged = mapMode !== lastMapMode;
  lastMapMode = mapMode;
  lastFocusCenter = dadCenter;
  lastFocusPts = focusPts;
  lastFocusZoom = focusZoom;
  if (!hasFitBounds || force || modeChanged) {
    hasFitBounds = true;
    applyMapFocus(lastMapMode, lastFocusCenter, lastFocusPts, lastFocusZoom, 42);
    setTimeout(() => applyMapFocus(lastMapMode, lastFocusCenter, lastFocusPts, lastFocusZoom, 42), 100);
  }
}

function setView(v) {
  currentView = v;
  document.body.classList.toggle("parent-mode", v === "parent");
  document.getElementById("viewKids").classList.toggle("hidden", v !== "kids");
  document.getElementById("viewParent").classList.toggle("hidden", v !== "parent");
  document.getElementById("viewCities").classList.toggle("hidden", v !== "cities");
  document.getElementById("viewStates").classList.toggle("hidden", v !== "states");
  document.getElementById("viewIntl").classList.toggle("hidden", v !== "intl");
  document.getElementById("btnViewKids").classList.toggle("hidden", v === "kids");
  document.getElementById("btnViewParent").classList.toggle("hidden", v === "parent");
  const mw = document.getElementById("mapWrap");
  if (v === "kids") { document.getElementById("mapSlotKids").appendChild(mw); setTimeout(() => map.invalidateSize(), 60); }
  else if (v === "parent") { document.getElementById("mapSlotParent").appendChild(mw); setTimeout(() => map.invalidateSize(), 60); }
  window.scrollTo(0, 0);
}

function openStateModal(code) {
  const p = activePassport();
  if (!p) return;
  const st = p.states_detail.find(s => s.code === code);
  if (!st) return;
  document.getElementById("mFlag").innerHTML = `<img src="${stateFlagUrl(st.code)}" alt="${st.name} flag">`;
  document.getElementById("mTitle").textContent = st.name;
  document.getElementById("mSub").textContent = `${st.cities_count} ${st.cities_count === 1 ? "city" : "cities"} visited • ${st.visits} flight visits`;
  const cities = p.cities_detail.filter(c => c.state === code);
  document.getElementById("mList").innerHTML = cities.map(c => `
    <div style="background:#f0f9ff;border:2px solid #bae6fd;border-radius:16px;padding:12px 14px;">
      <div class="city-top"><div class="city-name">✈️ ${c.city}</div><span class="iata-badge">${c.iata}</span></div>
      <div class="city-meta" style="margin-top:3px;">${c.visits} ${c.visits === 1 ? "visit" : "visits"}</div>
      ${c.fact ? `<div class="city-fact" style="margin-top:5px;">${c.fact}</div>` : ""}
    </div>`).join("");
  document.getElementById("stateModal").classList.add("open");
}
function openCountryModal(countryName) {
  const p = activePassport();
  if (!p) return;
  const co = (p.countries_detail || []).find(c => c.name === countryName);
  if (!co) return;
  document.getElementById("mFlag").innerHTML = co.iso
    ? `<img src="https://flagcdn.com/w160/${co.iso}.png" alt="${co.name} flag" onerror="this.parentElement.innerHTML='🌎'">`
    : "🌎";
  document.getElementById("mTitle").textContent = co.name;
  document.getElementById("mSub").textContent = `${co.cities_count} ${co.cities_count === 1 ? "city" : "cities"} visited • ${co.visits} flight visits`;
  document.getElementById("mList").innerHTML = co.cities.map(c => `
    <div style="background:#f0f9ff;border:2px solid #bae6fd;border-radius:16px;padding:12px 14px;">
      <div class="city-top"><div class="city-name">✈️ ${c.city}</div><span class="iata-badge">${c.iata}</span></div>
      <div class="city-meta" style="margin-top:3px;">${c.visits} ${c.visits === 1 ? "visit" : "visits"}</div>
      ${c.fact ? `<div class="city-fact" style="margin-top:5px;">${c.fact}</div>` : ""}
    </div>`).join("");
  document.getElementById("stateModal").classList.add("open");
}
function closeStateModal() { document.getElementById("stateModal").classList.remove("open"); }

let serverWaves = 0;
let pendingWaves = 0;
let waveFlushTimer = null;
const WAVE_BATCH_DELAY_MS = 10 * 1000; // 10s debounce: batches rapid taps into 1 D1 write without risking lost waves

function renderWaveCount() {
  document.getElementById("waveCount").textContent = waves > 0 ? `Sent ${waves} wave${waves === 1 ? "" : "s"} ${getPersona().waveTo}! 💙` : "";
}

function flushWaves(useKeepalive = false) {
  if (waveFlushTimer) { clearTimeout(waveFlushTimer); waveFlushTimer = null; }
  if (!familyId || pendingWaves <= 0) return;
  const delta = pendingWaves;
  pendingWaves = 0;
  const payload = JSON.stringify({ delta, tz: cfg.homeTz });
  const url = `${WORKER_URL}/wave?fid=${familyId}`;
  kvCache.ts = 0;
  if (useKeepalive && navigator.sendBeacon) {
    // text/plain is CORS-safelisted (no preflight), so Safari/Chrome reliably deliver it on tab close
    navigator.sendBeacon(url, new Blob([payload], { type: "text/plain;charset=UTF-8" }));
    return;
  }
  fetch(url, { method: "POST", headers: { "Content-Type": "text/plain;charset=UTF-8" }, body: payload, keepalive: useKeepalive })
    .then(r => r.ok ? r.json() : null)
    .then(w => {
      if (w && typeof w.count === "number") {
        serverWaves = w.count;
        waves = serverWaves + pendingWaves;
        renderWaveCount();
      }
    })
    .catch(() => { pendingWaves += delta; });
}

window.addEventListener("pagehide", () => flushWaves(true));
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") {
    flushWaves(true);
    stopPlaneGlide();
    if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; }
  } else if (cfg.icalUrl) {
    if ((Date.now() - kvCache.ts) > 30000) kvCache.ts = 0;
    load(false);
    refreshDeviceWeather(false);
  }
});

function waveToDad(ev) {
  pendingWaves++;
  waves = serverWaves + pendingWaves;
  renderWaveCount();
  if (waveFlushTimer) clearTimeout(waveFlushTimer);
  waveFlushTimer = setTimeout(() => flushWaves(false), WAVE_BATCH_DELAY_MS);
  const icons = ["👋", "✈️", "⭐", "💙", "🎉", "☁️"];
  const x0 = ev.clientX || window.innerWidth / 2, y0 = ev.clientY || window.innerHeight / 2;
  for (let i = 0; i < 12; i++) {
    const el = document.createElement("div"); el.className = "confetti"; el.textContent = icons[i % icons.length];
    el.style.left = (x0 + (Math.random() - 0.5) * 80) + "px"; el.style.top = (y0 + (Math.random() - 0.5) * 20) + "px";
    el.style.setProperty("--dx", ((Math.random() - 0.5) * 220) + "px");
    el.style.setProperty("--rot", ((Math.random() - 0.5) * 90) + "deg");
    document.body.appendChild(el); setTimeout(() => el.remove(), 1450);
  }
}

async function saveNote() {
  if (!familyId) return;
  const plain = document.getElementById("dadNoteInput").value.trim();
  const text = plain ? await encryptNoteText(plain) : "";
  const r = await fetch(`${WORKER_URL}/note?fid=${familyId}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text, tz: cfg.homeTz }) });
  if (r.ok) { kvCache.ts = 0; document.getElementById("noteSavedMsg").textContent = plain ? "Saved 🔒!" : "Cleared!"; load(false); setTimeout(() => document.getElementById("noteSavedMsg").textContent = "", 2500); }
}
async function clearNote() { document.getElementById("dadNoteInput").value = ""; await saveNote(); }
async function ackPilotNote() {
  if (!familyId) return;
  const r = await fetch(`${WORKER_URL}/note/ack?fid=${familyId}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ tz: cfg.homeTz }) });
  if (r.ok) { kvCache.ts = 0; load(false); }
}
async function saveKidNote() {
  if (!familyId) return;
  const plain = document.getElementById("kidNoteInput").value.trim();
  const text = plain ? await encryptNoteText(plain) : "";
  const r = await fetch(`${WORKER_URL}/kid-note?fid=${familyId}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text, tz: cfg.homeTz }) });
  if (r.ok) { kvCache.ts = 0; document.getElementById("kidNoteSavedMsg").textContent = plain ? "Sent 🔒!" : "Cleared!"; load(false); setTimeout(() => document.getElementById("kidNoteSavedMsg").textContent = "", 2500); }
}
async function clearKidNote() { document.getElementById("kidNoteInput").value = ""; await saveKidNote(); }
async function ackKidNote() {
  if (!familyId) return;
  const r = await fetch(`${WORKER_URL}/kid-note/ack?fid=${familyId}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ tz: cfg.homeTz }) });
  if (r.ok) { kvCache.ts = 0; load(false); }
}
async function resetWaves() {
  if (!familyId) return;
  const r = await fetch(`${WORKER_URL}/wave/reset?fid=${familyId}`, { method: "POST" });
  if (r.ok) { kvCache.ts = 0; serverWaves = 0; pendingWaves = 0; waves = 0; if (waveFlushTimer) { clearTimeout(waveFlushTimer); waveFlushTimer = null; } renderWaveCount(); document.getElementById("parentWaveCount").textContent = "0 waves"; document.getElementById("parentWaveLast").textContent = ""; }
}

async function saveCustomFlight() {
  if (!familyId) return;
  const statusEl = document.getElementById("cfStatus");
  const parsed = parseFlightCallsign(document.getElementById("cfFlight").value);
  const dest = document.getElementById("cfDest").value.trim().toUpperCase().replace(/[^A-Z]/g, "");
  const orig = document.getElementById("cfOrig").value.trim().toUpperCase().replace(/[^A-Z]/g, "");
  if (!parsed) { statusEl.textContent = "⚠️ Enter a flight # (e.g. DL777 or 777)."; return; }
  if (dest.length !== 3) { statusEl.textContent = "⚠️ Enter a 3-letter destination airport (e.g. ATL)."; return; }
  if (orig && orig.length !== 3) { statusEl.textContent = "⚠️ Origin must be a 3-letter airport code (or leave blank)."; return; }
  const nowSec = Math.floor(Date.now() / 1000);
  const expSec = nowSec + 16 * 3600;
  statusEl.textContent = "Looking up flight & starting live tracking...";
  let lockedOrig = orig || "", lockedDep = null, lockedArr = null;
  try {
    const stRes = await fetch(`${WORKER_URL}/status?flight=${encodeURIComponent(parsed.flight)}`);
    if (stRes.ok) {
      const st = await stRes.json();
      if (st && st.enabled) {
        if (!lockedOrig && st.dep_iata) lockedOrig = st.dep_iata;
        const oInf = lockedOrig ? airportInfo(lockedOrig) : null;
        const dInf = airportInfo(dest);
        if (!isGateReturnStatus(st, oInf, dInf)) {
          const stDep = st.dep_actual_utc || st.dep_estimated_utc;
          const stArr = st.arr_estimated_utc || st.arr_actual_utc;
          if (stDep && Math.abs(nowSec - stDep) <= 18 * 3600) lockedDep = stDep;
          if (stArr && lockedDep && stArr > lockedDep && (stArr - lockedDep) <= 22 * 3600) lockedArr = stArr;
        }
      }
    }
  } catch {}
  const payloadObj = { flight: parsed.flight, callsign: parsed.callsign, dest, orig: lockedOrig, created_utc: nowSec, expires_utc: expSec, dep_utc: lockedDep, arr_utc: lockedArr };
  const enc = await encryptNoteText(JSON.stringify(payloadObj));
  const r = await fetch(`${WORKER_URL}/custom-flight?fid=${familyId}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ data: enc, expires_at: expSec, tz: cfg.homeTz }),
  });
  if (r.ok) {
    kvCache.ts = 0;
    hasFitBounds = false;
    load(true);
  } else {
    statusEl.textContent = "⚠️ Could not save custom flight.";
  }
}

async function clearCustomFlight() {
  if (!familyId) return;
  const r = await fetch(`${WORKER_URL}/custom-flight?fid=${familyId}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ data: "", tz: cfg.homeTz }),
  });
  if (r.ok) {
    document.getElementById("cfFlight").value = "";
    document.getElementById("cfDest").value = "";
    document.getElementById("cfOrig").value = "";
    document.getElementById("cfStatus").textContent = "Cleared — back to MiCrew schedule.";
    setTimeout(() => { const el = document.getElementById("cfStatus"); if (el && el.textContent.startsWith("Cleared")) el.textContent = ""; }, 2500);
    kvCache.ts = 0;
    hasFitBounds = false;
    load(true);
  }
}

function applyHereWeather() {
  const w = deviceWeather || lastHomeWeather;
  if (!w) return;
  document.getElementById("wHomeEmoji").textContent = w.emoji;
  document.getElementById("wHereCity").textContent = deviceWeather
    ? (deviceWeather.city ? `Where You Are (${deviceWeather.city})` : "Where You Are")
    : `At Home (${shortCity(cfg.homeCity)})`;
  document.getElementById("wHomeTemp").textContent = `${w.temp_f}°F`;
  document.getElementById("wHomeDesc").textContent = w.desc;
  const hint = document.getElementById("wHereHint");
  hint.textContent = deviceWeather ? "📍 Using your location" : "📍 Tap to use my location";
  hint.style.color = deviceWeather ? "#16a34a" : "#0284c7";
}

function refreshDeviceWeather(force) {
  const hint = document.getElementById("wHereHint");
  if (!navigator.geolocation) { hint.textContent = "📍 Location not supported"; return; }
  if (!force && deviceWeather && (Date.now() - deviceWeatherTs) < 900000) return;
  if (force) { hint.textContent = "📍 Finding your location..."; hint.style.color = "#0284c7"; }
  navigator.geolocation.getCurrentPosition(async pos => {
    const lat = pos.coords.latitude, lon = pos.coords.longitude;
    const [w, geo] = await Promise.all([
      fetchWeather(lat, lon),
      fetch(`https://api.bigdatacloud.net/data/reverse-geocode-client?latitude=${lat.toFixed(4)}&longitude=${lon.toFixed(4)}&localityLanguage=en`).then(r => r.json()).catch(() => ({})),
    ]);
    if (w) {
      const c = (geo.locality || geo.city || "").trim();
      const sub = (geo.principalSubdivisionCode || "").trim();
      deviceWeather = { ...w, city: (c && sub.startsWith("US-") && sub.length === 5) ? `${c}, ${sub.slice(3)}` : c };
      deviceWeatherTs = Date.now();
      applyHereWeather();
    }
  }, err => {
    if (!deviceWeather) {
      hint.textContent = err && err.code === 1 ? "📍 Location blocked (enable in browser)" : "📍 Tap to retry location";
      hint.style.color = err && err.code === 1 ? "#dc2626" : "#0284c7";
    }
  }, { enableHighAccuracy: false, timeout: 15000, maximumAge: 600000 });
}

function schedulePoll() {
  if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; }
  if (document.hidden) return;
  pollTimer = setTimeout(() => { load(false); refreshDeviceWeather(false); }, pollIntervalMs);
}

// Setup & Shareable Family Link (#cfg=...)
const US_STATE_NAMES = {
  AL:"Alabama",AK:"Alaska",AZ:"Arizona",AR:"Arkansas",CA:"California",CO:"Colorado",CT:"Connecticut",DE:"Delaware",
  DC:"District of Columbia",FL:"Florida",GA:"Georgia",HI:"Hawaii",ID:"Idaho",IL:"Illinois",IN:"Indiana",IA:"Iowa",
  KS:"Kansas",KY:"Kentucky",LA:"Louisiana",ME:"Maine",MD:"Maryland",MA:"Massachusetts",MI:"Michigan",MN:"Minnesota",
  MS:"Mississippi",MO:"Missouri",MT:"Montana",NE:"Nebraska",NV:"Nevada",NH:"New Hampshire",NJ:"New Jersey",
  NM:"New Mexico",NY:"New York",NC:"North Carolina",ND:"North Dakota",OH:"Ohio",OK:"Oklahoma",OR:"Oregon",
  PA:"Pennsylvania",RI:"Rhode Island",SC:"South Carolina",SD:"South Dakota",TN:"Tennessee",TX:"Texas",UT:"Utah",
  VT:"Vermont",VA:"Virginia",WA:"Washington",WV:"West Virginia",WI:"Wisconsin",WY:"Wyoming",PR:"Puerto Rico",
  AB:"Alberta",BC:"British Columbia",MB:"Manitoba",NB:"New Brunswick",NL:"Newfoundland and Labrador",
  NS:"Nova Scotia",ON:"Ontario",PE:"Prince Edward Island",QC:"Quebec",SK:"Saskatchewan"
};
const US_STATE_TZ = {
  AL:"America/Chicago",AK:"America/Anchorage",AZ:"America/Phoenix",AR:"America/Chicago",CA:"America/Los_Angeles",
  CO:"America/Denver",CT:"America/New_York",DE:"America/New_York",DC:"America/New_York",FL:"America/New_York",
  GA:"America/New_York",HI:"Pacific/Honolulu",ID:"America/Boise",IL:"America/Chicago",IN:"America/Indiana/Indianapolis",
  IA:"America/Chicago",KS:"America/Chicago",KY:"America/New_York",LA:"America/Chicago",ME:"America/New_York",
  MD:"America/New_York",MA:"America/New_York",MI:"America/Detroit",MN:"America/Chicago",MS:"America/Chicago",
  MO:"America/Chicago",MT:"America/Denver",NE:"America/Chicago",NV:"America/Los_Angeles",NH:"America/New_York",
  NJ:"America/New_York",NM:"America/Denver",NY:"America/New_York",NC:"America/New_York",ND:"America/Chicago",
  OH:"America/New_York",OK:"America/Chicago",OR:"America/Los_Angeles",PA:"America/New_York",RI:"America/New_York",
  SC:"America/New_York",SD:"America/Chicago",TN:"America/Chicago",TX:"America/Chicago",UT:"America/Denver",
  VT:"America/New_York",VA:"America/New_York",WA:"America/Los_Angeles",WV:"America/New_York",WI:"America/Chicago",
  WY:"America/Denver",PR:"America/Puerto_Rico"
};
let cityLookupTimer = null;
let cityLookupSeq = 0;
let lastResolvedCity = "";
let tzManualOverride = false;
let pendingLat = 33.6407;
let pendingLon = -84.4277;

function openSetup() {
  document.getElementById("cfgPersona").value = cfg.persona || "pilot";
  document.getElementById("cfgIcal").value = cfg.icalUrl || "";
  document.getElementById("cfgCity").value = cfg.homeCity || "";
  document.getElementById("cfgIata").value = cfg.homeIata || "ATL";
  pendingLat = cfg.homeLat ?? 33.6407;
  pendingLon = cfg.homeLon ?? -84.4277;
  document.getElementById("cfgTz").value = cfg.homeTz || "America/New_York";
  document.getElementById("setupMsg").textContent = "";
  lastResolvedCity = (cfg.homeCity || "").trim().toLowerCase();
  tzManualOverride = false;
  document.getElementById("setupCloseBtn").style.display = cfg.icalUrl ? "block" : "none";
  document.getElementById("setupModal").classList.add("open");
}
function closeSetup() { document.getElementById("setupModal").classList.remove("open"); }

function onHomeCityInput() {
  tzManualOverride = false;
  if (cityLookupTimer) clearTimeout(cityLookupTimer);
  cityLookupTimer = setTimeout(() => syncHomeCityLocation(false), 450);
}

function onHomeIataChange() {
  const iata = document.getElementById("cfgIata").value.trim().toUpperCase();
  const ap = window.AIRPORTS && window.AIRPORTS[iata];
  if (!ap) return;
  const cityEl = document.getElementById("cfgCity");
  if (!cityEl.value.trim()) {
    cityEl.value = ap.city;
    pendingLat = Number(ap.lat.toFixed(4));
    pendingLon = Number(ap.lon.toFixed(4));
    if (!tzManualOverride && ap.tz) document.getElementById("cfgTz").value = ap.tz;
    lastResolvedCity = ap.city.toLowerCase();
  }
}

async function syncHomeCityLocation(silent = false) {
  if (cityLookupTimer) { clearTimeout(cityLookupTimer); cityLookupTimer = null; }
  const raw = document.getElementById("cfgCity").value.trim();
  if (!raw || raw.length < 2) return;
  const key = raw.toLowerCase();
  const seq = ++cityLookupSeq;
  const parts = raw.split(",").map(s => s.trim()).filter(Boolean);
  const cityQuery = parts[0] || raw;
  const regionRaw = parts[1] || "";
  const regionUpper = regionRaw.toUpperCase();
  const regionFull = US_STATE_NAMES[regionUpper] || regionRaw;

  // Instant offline timezone hint from US state code while geocoder loads
  if (!tzManualOverride && US_STATE_TZ[regionUpper]) {
    document.getElementById("cfgTz").value = US_STATE_TZ[regionUpper];
  }

  try {
    const url = `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(cityQuery)}&count=10&language=en&format=json`;
    const data = await fetch(url).then(r => r.json());
    if (seq !== cityLookupSeq) return;
    const results = (data && data.results) || [];
    let hit = null;
    if (regionFull) {
      const rl = regionFull.toLowerCase();
      hit = results.find(r =>
        (r.admin1 && r.admin1.toLowerCase() === rl) ||
        (r.country && r.country.toLowerCase() === rl) ||
        (r.country_code && r.country_code.toUpperCase() === regionUpper)
      );
    }
    if (!hit) hit = results[0];
    if (hit) {
      if (hit.latitude != null) pendingLat = Number(Number(hit.latitude).toFixed(4));
      if (hit.longitude != null) pendingLon = Number(Number(hit.longitude).toFixed(4));
      if (!tzManualOverride && hit.timezone) {
        document.getElementById("cfgTz").value = hit.timezone;
      }
      lastResolvedCity = key;
      if (!silent && hit.timezone) {
        document.getElementById("setupMsg").textContent = `🕒 Linked to ${hit.name}${hit.admin1 ? ", " + hit.admin1 : ""} (${hit.timezone})`;
      }
      return;
    }
  } catch {}

  // Offline fallback: match against built-in AIRPORTS table
  if (seq !== cityLookupSeq) return;
  const apMatch = window.AIRPORTS && Object.values(window.AIRPORTS).find(a => a.city && a.city.toLowerCase() === key);
  if (apMatch) {
    pendingLat = Number(apMatch.lat.toFixed(4));
    pendingLon = Number(apMatch.lon.toFixed(4));
    if (!tzManualOverride && apMatch.tz) document.getElementById("cfgTz").value = apMatch.tz;
    lastResolvedCity = key;
  }
}

function autofillHomeFromGPS() {
  if (!navigator.geolocation) return;
  document.getElementById("setupMsg").textContent = "Finding your location...";
  navigator.geolocation.getCurrentPosition(async pos => {
    pendingLat = Number(pos.coords.latitude.toFixed(4));
    pendingLon = Number(pos.coords.longitude.toFixed(4));
    document.getElementById("cfgTz").value = Intl.DateTimeFormat().resolvedOptions().timeZone || "America/New_York";
    try {
      const g = await fetch(`https://api.bigdatacloud.net/data/reverse-geocode-client?latitude=${pendingLat}&longitude=${pendingLon}&localityLanguage=en`).then(r => r.json());
      const c = (g.locality || g.city || "").trim();
      const sub = (g.principalSubdivisionCode || "").trim();
      if (c) {
        const cityStr = (sub.startsWith("US-") && sub.length === 5) ? `${c}, ${sub.slice(3)}` : c;
        document.getElementById("cfgCity").value = cityStr;
        lastResolvedCity = cityStr.toLowerCase();
      }
    } catch {}
    document.getElementById("setupMsg").textContent = "Location filled in!";
  }, () => { document.getElementById("setupMsg").textContent = "Could not read GPS — enter your city manually."; });
}

function buildCfgHash(c) {
  if (!c || !c.icalUrl) return "";
  const payload = {
    u: c.icalUrl,
    c: c.homeCity || "Atlanta, GA",
    i: (c.homeIata || "ATL").toUpperCase(),
    la: c.homeLat || 33.6407,
    lo: c.homeLon || -84.4277,
    tz: c.homeTz || "America/New_York",
    k: c.noteKey || ensureNoteKey(),
    p: c.persona || "pilot",
  };
  const b64 = btoa(unescape(encodeURIComponent(JSON.stringify(payload)))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return `#cfg=${b64}`;
}

function syncCfgHash() {
  const h = buildCfgHash(cfg);
  if (h && location.hash !== h) {
    try { history.replaceState(null, "", `${location.pathname}${h}`); } catch {}
  }
}

async function saveSetup() {
  const icalUrl = document.getElementById("cfgIcal").value.trim();
  if (!icalUrl) { document.getElementById("setupMsg").textContent = "Please paste your iCloud calendar URL."; return; }
  const curCity = document.getElementById("cfgCity").value.trim().toLowerCase();
  if (curCity && curCity !== lastResolvedCity) await syncHomeCityLocation(true);
  const urlChanged = (cfg.icalUrl || "").trim().toLowerCase() !== icalUrl.toLowerCase();
  cfg = {
    icalUrl,
    homeCity: document.getElementById("cfgCity").value.trim() || "Atlanta, GA",
    homeIata: (document.getElementById("cfgIata").value.trim() || "ATL").toUpperCase(),
    homeLat: pendingLat || 33.6407,
    homeLon: pendingLon || -84.4277,
    homeTz: document.getElementById("cfgTz").value.trim() || "America/New_York",
    noteKey: (!urlChanged && cfg.noteKey) ? cfg.noteKey : generateNoteKey(),
    persona: document.getElementById("cfgPersona").value || "pilot",
  };
  localStorage.setItem(CFG_KEY, JSON.stringify(cfg));
  syncCfgHash();
  applyPersona();
  familyId = await computeFamilyId(cfg.icalUrl);
  icsCache = { ts: 0, events: [] };
  kvCache = { ts: 0, fid: null, data: null };
  hasFitBounds = false;
  closeSetup();
  load(true);
}

async function copyShareLink(fromTopbar = false) {
  let payload;
  const noteKey = ensureNoteKey();
  if (fromTopbar) {
    if (!cfg.icalUrl) {
      openSetup();
      document.getElementById("setupMsg").textContent = "Paste your iCloud calendar URL first!";
      return;
    }
    payload = {
      u: cfg.icalUrl,
      c: cfg.homeCity || "Atlanta, GA",
      i: (cfg.homeIata || "ATL").toUpperCase(),
      la: cfg.homeLat || 33.6407,
      lo: cfg.homeLon || -84.4277,
      tz: cfg.homeTz || "America/New_York",
      k: noteKey,
      p: cfg.persona || "pilot",
    };
  } else {
    const icalUrl = document.getElementById("cfgIcal").value.trim();
    if (!icalUrl) { document.getElementById("setupMsg").textContent = "Paste your iCloud calendar URL first!"; return; }
    const curCity = document.getElementById("cfgCity").value.trim().toLowerCase();
    if (curCity && curCity !== lastResolvedCity) await syncHomeCityLocation(true);
    payload = {
      u: icalUrl,
      c: document.getElementById("cfgCity").value.trim() || "Atlanta, GA",
      i: (document.getElementById("cfgIata").value.trim() || "ATL").toUpperCase(),
      la: pendingLat || 33.6407,
      lo: pendingLon || -84.4277,
      tz: document.getElementById("cfgTz").value.trim() || "America/New_York",
      k: noteKey,
      p: document.getElementById("cfgPersona").value || "pilot",
    };
  }
  const b64 = btoa(unescape(encodeURIComponent(JSON.stringify(payload)))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const shareUrl = `${location.origin}${location.pathname}#cfg=${b64}`;
  navigator.clipboard.writeText(shareUrl).then(() => {
    if (fromTopbar) {
      const btn = document.getElementById("btnShare");
      if (btn) {
        btn.textContent = "✅ Link Copied!";
        setTimeout(() => { btn.textContent = "📋 Copy Family Link"; }, 2500);
      }
    } else {
      document.getElementById("setupMsg").textContent = "✅ Family link copied! Text it to your spouse/kids — it auto-configures on tap!";
    }
  }).catch(() => {
    prompt("Copy this family link:", shareUrl);
  });
}

// Boot: check #cfg= hash first, then localStorage
(async () => {
  document.getElementById("mapSlotKids").appendChild(document.getElementById("mapWrap"));
  const hashMatch = location.hash.match(/cfg=([A-Za-z0-9\-_]+)/);
  if (hashMatch) {
    try {
      const b64 = hashMatch[1].replace(/-/g, "+").replace(/_/g, "/");
      const obj = JSON.parse(decodeURIComponent(escape(atob(b64))));
      if (obj.u) {
        cfg = { icalUrl: obj.u, homeCity: obj.c || "Atlanta, GA", homeIata: obj.i || "ATL", homeLat: obj.la || 33.6407, homeLon: obj.lo || -84.4277, homeTz: obj.tz || "America/New_York", noteKey: obj.k || generateNoteKey(), persona: obj.p || "pilot" };
        localStorage.setItem(CFG_KEY, JSON.stringify(cfg));
        syncCfgHash();
      }
    } catch {}
  } else {
    try {
      const saved = JSON.parse(localStorage.getItem(CFG_KEY) || "null");
      if (saved && saved.icalUrl) {
        cfg = saved;
        if (!cfg.noteKey) { cfg.noteKey = generateNoteKey(); localStorage.setItem(CFG_KEY, JSON.stringify(cfg)); }
        if (!cfg.persona) cfg.persona = "pilot";
        syncCfgHash();
      }
    } catch {}
  }
  applyPersona();
  if (cfg.icalUrl) {
    familyId = await computeFamilyId(cfg.icalUrl);
    load(false);
    refreshDeviceWeather(false);
  } else {
    openSetup();
  }
})();
