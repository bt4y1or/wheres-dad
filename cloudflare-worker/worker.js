const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

const ADSB_CACHE = new Map();
const ADSB_CACHE_TTL_MS = 8000;
const STATUS_CACHE = new Map();
const STATUS_CACHE_TTL_MS = 15 * 60 * 1000;
const LAST_FIX_WRITE_TS = new Map();
const LAST_FIX_WRITE_INTERVAL_MS = 5 * 60 * 1000; // max 1 D1 write per callsign per 5 min

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      ...CORS,
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...extraHeaders,
    },
  });
}

function validFid(fid) {
  return typeof fid === "string" && /^[a-f0-9]{16,64}$/i.test(fid);
}

function formatNow(tz) {
  try {
    return new Intl.DateTimeFormat("en-US", {
      timeZone: tz || "America/New_York",
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
      hour12: true,
    }).format(new Date());
  } catch {
    return new Date().toISOString().slice(0, 16).replace("T", " ") + " UTC";
  }
}

function defaultState() {
  return { dad_note: null, kid_note: null, custom_flight: null, waves: { count: 0, last_wave_at: null } };
}

async function getState(env, fid, registerIfNew = false) {
  const row = await env.DB.prepare("SELECT state FROM families WHERE fid = ?").bind(fid).first();
  if (row && row.state) {
    const st = { ...defaultState(), ...JSON.parse(row.state) };
    if (st.custom_flight && st.custom_flight.expires_at && (Date.now() / 1000) > st.custom_flight.expires_at) {
      st.custom_flight = null;
    }
    return st;
  }
  const st = defaultState();
  if (registerIfNew) {
    await env.DB.prepare("INSERT OR IGNORE INTO families (fid, state) VALUES (?, ?)").bind(fid, JSON.stringify(st)).run();
  }
  return st;
}

async function putState(env, fid, st) {
  await env.DB.prepare(
    "INSERT INTO families (fid, state) VALUES (?, ?) ON CONFLICT(fid) DO UPDATE SET state = excluded.state"
  ).bind(fid, JSON.stringify(st)).run();
}

function pruneAdsbCache(now) {
  if (ADSB_CACHE.size <= 400) return;
  for (const [k, v] of ADSB_CACHE) {
    if (now >= v.exp) ADSB_CACHE.delete(k);
  }
  if (ADSB_CACHE.size > 400) ADSB_CACHE.clear();
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS });
    }
    const url = new URL(request.url);
    const path = url.pathname;

    if (path === "/health") {
      return json({ ok: true, service: "wheres-my-pilot-api", storage: "d1" });
    }

    // Live ADS-B proxy with 8s per-callsign cache (dedupes simultaneous viewers; zero DB reads/writes)
    if (path === "/adsb" && request.method === "GET") {
      const cs = String(url.searchParams.get("callsign") || "").trim().toUpperCase();
      if (!/^[A-Z0-9]{3,10}$/.test(cs)) {
        return json({ error: "Invalid callsign" }, 400);
      }
      const now = Date.now();
      const cached = ADSB_CACHE.get(cs);
      if (cached && now < cached.exp) {
        return json(cached.payload, 200, {
          "Cache-Control": "public, max-age=5",
          "X-Adsb-Cache": "HIT",
        });
      }
      const urls = [
        `https://api.adsb.lol/v2/callsign/${encodeURIComponent(cs)}`,
        `https://opendata.adsb.fi/api/v2/callsign/${encodeURIComponent(cs)}`,
      ];
      let upstreamLimited = false;
      for (const u of urls) {
        try {
          const r = await fetch(u, {
            headers: { "User-Agent": "WheresMyPilot/1.0" },
            cf: { cacheTtl: 8, cacheEverything: true },
          });
          if (r.ok) {
            const d = await r.json();
            if (d && Array.isArray(d.ac) && d.ac.length > 0) {
              const payload = { ac: d.ac, source: u.includes("adsb.lol") ? "adsb.lol" : "adsb.fi" };
              // Persist airborne fix to D1 at most once every 5 min so fresh tabs opened mid-ocean share last live position
              const ac0 = d.ac[0];
              const isAirborne = ac0 && ac0.lat != null && ac0.lon != null && ac0.alt_baro !== "ground" && Number(ac0.alt_baro) >= 3000;
              if (isAirborne && (now - (LAST_FIX_WRITE_TS.get(cs) || 0)) >= LAST_FIX_WRITE_INTERVAL_MS) {
                LAST_FIX_WRITE_TS.set(cs, now);
                if (LAST_FIX_WRITE_TS.size > 500) LAST_FIX_WRITE_TS.clear();
                try {
                  await env.DB.prepare(
                    "INSERT INTO last_fix (callsign, lat, lon, alt_ft, gs_kt, ts) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(callsign) DO UPDATE SET lat=excluded.lat, lon=excluded.lon, alt_ft=excluded.alt_ft, gs_kt=excluded.gs_kt, ts=excluded.ts"
                  ).bind(cs, Number(ac0.lat), Number(ac0.lon), Number(ac0.alt_baro) || null, ac0.gs != null ? Number(ac0.gs) : null, Math.floor(now / 1000)).run();
                } catch {}
              }
              pruneAdsbCache(now);
              ADSB_CACHE.set(cs, { exp: now + ADSB_CACHE_TTL_MS, payload });
              return json(payload, 200, {
                "Cache-Control": "public, max-age=5",
                "X-Adsb-Cache": "MISS",
              });
            }
          } else if (r.status === 429 || r.status >= 500) {
            upstreamLimited = true;
          }
        } catch {
          upstreamLimited = true;
        }
      }
      let lastFix = null;
      try {
        const row = await env.DB.prepare("SELECT lat, lon, alt_ft, gs_kt, ts FROM last_fix WHERE callsign = ?").bind(cs).first();
        if (row && (Math.floor(now / 1000) - row.ts) <= 16 * 3600) {
          lastFix = { lat: row.lat, lon: row.lon, alt_ft: row.alt_ft, gs_kt: row.gs_kt, ts: row.ts };
        }
      } catch {}
      const emptyPayload = { ac: [], source: "none", upstream_limited: upstreamLimited, last_fix: lastFix };
      if (!upstreamLimited) {
        pruneAdsbCache(now);
        ADSB_CACHE.set(cs, { exp: now + ADSB_CACHE_TTL_MS, payload: emptyPayload });
      }
      return json(emptyPayload, 200, {
        "Cache-Control": upstreamLimited ? "no-store" : "public, max-age=5",
        "X-Adsb-Cache": "MISS",
      });
    }

    // Fallback-only flight status (AirLabs) for non-ADS-B departures & extended ground delays (15m cache)
    if (path === "/status" && request.method === "GET") {
      if (!env.AIRLABS_API_KEY) {
        return json({ enabled: false }, 200, { "Cache-Control": "public, max-age=300" });
      }
      const flt = String(url.searchParams.get("flight") || "").trim().toUpperCase();
      if (!/^[A-Z0-9]{3,8}$/.test(flt)) {
        return json({ error: "Invalid flight" }, 400);
      }
      const now = Date.now();
      const cached = STATUS_CACHE.get(flt);
      if (cached && now < cached.exp) {
        return json(cached.payload, 200, { "Cache-Control": "public, max-age=300", "X-Status-Cache": "HIT" });
      }
      try {
        const r = await fetch(`https://airlabs.co/api/v9/flight?flight_iata=${encodeURIComponent(flt)}&api_key=${encodeURIComponent(env.AIRLABS_API_KEY)}`, {
          headers: { "User-Agent": "WheresMyPilot/1.0" },
        });
        if (!r.ok) return json({ enabled: true, status: "unknown" }, 200);
        const d = await r.json();
        const resp = (d && d.response) || null;
        const delaySec = ((resp && resp.dep_delayed) || 0) * 60;
        const payload = resp ? {
          enabled: true,
          status: resp.status || "unknown",
          dep_iata: resp.dep_iata || null,
          arr_iata: resp.arr_iata || null,
          dep_delayed: resp.dep_delayed || 0,
          dep_estimated_utc: resp.dep_estimated_ts || (resp.dep_time_ts ? resp.dep_time_ts + delaySec : null),
          dep_actual_utc: resp.dep_actual_ts || null,
          arr_estimated_utc: resp.arr_estimated_ts || (resp.arr_time_ts ? resp.arr_time_ts + delaySec : null),
          arr_actual_utc: resp.arr_actual_ts || null,
          dep_gate: resp.dep_gate || null,
          arr_gate: resp.arr_gate || null,
        } : { enabled: true, status: "unknown" };
        if (STATUS_CACHE.size > 300) STATUS_CACHE.clear();
        STATUS_CACHE.set(flt, { exp: now + STATUS_CACHE_TTL_MS, payload });
        return json(payload, 200, { "Cache-Control": "public, max-age=300", "X-Status-Cache": "MISS" });
      } catch {
        return json({ enabled: true, status: "unknown" }, 200);
      }
    }

    // POST-only ICS proxy so calendar URLs never appear in query strings
    if (path === "/ics" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      let raw = String(body.url || "").trim();
      if (raw.startsWith("webcal://")) raw = "https://" + raw.slice(9);
      if (!/^https:\/\/p\d+-caldav\.icloud\.com\/published\/[A-Za-z0-9_\-\/.]+$/.test(raw)) {
        return json({ error: "Only published Apple iCloud calendar URLs are supported." }, 400);
      }
      const sep = raw.includes("?") ? "&" : "?";
      const fetchUrl = raw + sep + "_t=" + Date.now();
      const upstream = await fetch(fetchUrl, {
        headers: {
          "User-Agent": "WheresMyPilot/1.0",
          "Cache-Control": "no-cache",
          "Pragma": "no-cache",
        },
        cf: { cacheTtl: 0, cacheEverything: false },
      });
      if (!upstream.ok) {
        return json({ error: "Upstream calendar error", status: upstream.status }, 502);
      }
      return new Response(upstream.body, {
        status: 200,
        headers: {
          ...CORS,
          "Content-Type": "text/calendar; charset=utf-8",
          "Cache-Control": "no-store",
        },
      });
    }

    const fid = (url.searchParams.get("fid") || "").toLowerCase();
    if (path === "/state" && request.method === "GET") {
      if (!validFid(fid)) return json({ error: "Invalid family id" }, 400);
      return json(await getState(env, fid, true));
    }

    if (path === "/note" && request.method === "POST") {
      if (!validFid(fid)) return json({ error: "Invalid family id" }, 400);
      const body = await request.json().catch(() => ({}));
      const text = String(body.text || "").trim().slice(0, 1200);
      const tz = typeof body.tz === "string" ? body.tz : "America/New_York";
      const st = await getState(env, fid);
      st.dad_note = text ? { text, updated_at: formatNow(tz), acked_at: null } : null;
      await putState(env, fid, st);
      return json({ ok: true, dad_note: st.dad_note });
    }

    if (path === "/note/ack" && request.method === "POST") {
      if (!validFid(fid)) return json({ error: "Invalid family id" }, 400);
      const body = await request.json().catch(() => ({}));
      const tz = typeof body.tz === "string" ? body.tz : "America/New_York";
      const st = await getState(env, fid);
      if (st.dad_note) {
        st.dad_note.acked_at = formatNow(tz);
        await putState(env, fid, st);
      }
      return json({ ok: true, dad_note: st.dad_note });
    }

    if (path === "/kid-note" && request.method === "POST") {
      if (!validFid(fid)) return json({ error: "Invalid family id" }, 400);
      const body = await request.json().catch(() => ({}));
      const text = String(body.text || "").trim().slice(0, 1200);
      const tz = typeof body.tz === "string" ? body.tz : "America/New_York";
      const st = await getState(env, fid);
      st.kid_note = text ? { text, updated_at: formatNow(tz), acked_at: null } : null;
      await putState(env, fid, st);
      return json({ ok: true, kid_note: st.kid_note });
    }

    if (path === "/kid-note/ack" && request.method === "POST") {
      if (!validFid(fid)) return json({ error: "Invalid family id" }, 400);
      const body = await request.json().catch(() => ({}));
      const tz = typeof body.tz === "string" ? body.tz : "America/New_York";
      const st = await getState(env, fid);
      if (st.kid_note) {
        st.kid_note.acked_at = formatNow(tz);
        await putState(env, fid, st);
      }
      return json({ ok: true, kid_note: st.kid_note });
    }

    if (path === "/wave" && request.method === "POST") {
      if (!validFid(fid)) return json({ error: "Invalid family id" }, 400);
      const body = await request.json().catch(() => ({}));
      const delta = Math.max(1, Math.min(500, parseInt(body.delta, 10) || 1));
      const tz = typeof body.tz === "string" ? body.tz : "America/New_York";
      const st = await getState(env, fid);
      const cur = (st.waves && Number(st.waves.count)) || 0;
      st.waves = { count: cur + delta, last_wave_at: formatNow(tz) };
      await putState(env, fid, st);
      return json({ ok: true, ...st.waves });
    }

    if (path === "/wave/reset" && request.method === "POST") {
      if (!validFid(fid)) return json({ error: "Invalid family id" }, 400);
      const st = await getState(env, fid);
      st.waves = { count: 0, last_wave_at: null };
      await putState(env, fid, st);
      return json({ ok: true, ...st.waves });
    }

    if (path === "/custom-flight" && request.method === "POST") {
      if (!validFid(fid)) return json({ error: "Invalid family id" }, 400);
      const body = await request.json().catch(() => ({}));
      const data = String(body.data || "").trim().slice(0, 1200);
      const tz = typeof body.tz === "string" ? body.tz : "America/New_York";
      const nowSec = Math.floor(Date.now() / 1000);
      const exp = Math.min(nowSec + 16 * 3600, Number(body.expires_at) || (nowSec + 16 * 3600));
      const st = await getState(env, fid);
      st.custom_flight = data ? { data, updated_at: formatNow(tz), expires_at: exp } : null;
      await putState(env, fid, st);
      return json({ ok: true, custom_flight: st.custom_flight });
    }

    return json({ error: "Not found" }, 404);
  },
};
