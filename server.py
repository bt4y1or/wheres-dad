#!/usr/bin/env python3
import json
import math
import os
import re
import threading
import time
import urllib.parse
import urllib.request
from datetime import date, datetime, timedelta
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from zoneinfo import ZoneInfo

from airports import AIRPORTS, CITY_FACTS

BASE_DIR = Path(os.environ.get("DATA_DIR", str(Path(__file__).resolve().parent)))


def _load_dotenv(env_path: Path):
    if not env_path.exists():
        return
    for raw in env_path.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, v = line.split("=", 1)
        k = k.strip()
        v = v.strip().strip('"').strip("'")
        if k and k not in os.environ:
            os.environ[k] = v


_load_dotenv(Path(__file__).resolve().parent / ".env")

HOME_TZ = ZoneInfo(os.environ.get("HOME_TZ", "America/New_York"))
HOME_IATA = os.environ.get("HOME_IATA", "ATL").strip().upper()
HOME_CITY = os.environ.get("HOME_CITY", "Atlanta, GA").strip()
HOME_SHORT = HOME_CITY.split(",")[0].strip()
HOME_LAT = float(os.environ.get("HOME_LAT", "33.6407"))
HOME_LON = float(os.environ.get("HOME_LON", "-84.4277"))
HOMEPAGE_URL = os.environ.get("HOMEPAGE_URL", "").strip()
PORT = int(os.environ.get("PORT", "8090"))
BIND_HOST = os.environ.get("BIND_HOST", "0.0.0.0").strip()

ICAL_FILE = BASE_DIR / ".ical-url"
CARTO_KEY_FILE = BASE_DIR / ".carto-key"
DAD_NOTE_FILE = BASE_DIR / ".dad-note.json"
WAVES_FILE = BASE_DIR / ".waves.json"
WAVE_LOCK = threading.Lock()

ICS_CACHE = {"ts": 0.0, "events": []}
ICS_TTL = 900.0
ICS_LOCK = threading.Lock()

ADSB_CACHE = {}
ADSB_TTL = 5.0

WEATHER_CACHE = {}  # (round_lat, round_lon) -> (ts, data)
WEATHER_TTL = 900.0  # 15 minutes

TILE_CACHE = {}

MONTH_MAP = {
    "JAN": 1, "FEB": 2, "MAR": 3, "APR": 4, "MAY": 5, "JUN": 6,
    "JUL": 7, "AUG": 8, "SEP": 9, "OCT": 10, "NOV": 11, "DEC": 12,
}


def airport_info(iata):
    a = AIRPORTS.get(iata)
    if a:
        return {"iata": iata, **a}
    return {"iata": iata, "city": iata, "lat": None, "lon": None, "tz": "America/New_York"}


def haversine_miles(lat1, lon1, lat2, lon2):
    if None in (lat1, lon1, lat2, lon2):
        return 0.0
    r = 3958.8
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp = math.radians(lat2 - lat1)
    dl = math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * r * math.asin(min(1.0, math.sqrt(a)))


def wmo_desc(code, is_day=1):
    if code == 0:
        return ("☀️", "Clear & Sunny") if is_day else ("🌙", "Clear Night")
    if code in (1, 2):
        return ("⛅", "Partly Cloudy") if is_day else ("☁️", "Partly Cloudy")
    if code == 3:
        return ("☁️", "Cloudy")
    if code in (45, 48):
        return ("🌫️", "Foggy")
    if code in (51, 53, 55, 56, 57):
        return ("🌦️", "Drizzle")
    if code in (61, 63, 65, 66, 67, 80, 81, 82):
        return ("🌧️", "Rainy")
    if code in (71, 73, 75, 77, 85, 86):
        return ("❄️", "Snowy")
    if code in (95, 96, 99):
        return ("⛈️", "Stormy")
    return ("🌤️", "Fair")


def fetch_weather(lat, lon):
    if lat is None or lon is None:
        return None
    key = (round(lat, 2), round(lon, 2))
    now = time.time()
    cached = WEATHER_CACHE.get(key)
    if cached and (now - cached[0]) < WEATHER_TTL:
        return cached[1]
    res = None
    try:
        url = (
            f"https://api.open-meteo.com/v1/forecast?latitude={lat:.4f}&longitude={lon:.4f}"
            "&current=temperature_2m,weather_code,is_day&temperature_unit=fahrenheit"
        )
        req = urllib.request.Request(url, headers={"User-Agent": "WheresDad/1.0"})
        with urllib.request.urlopen(req, timeout=6) as r:
            d = json.loads(r.read().decode("utf-8"))
        cur = d.get("current") or {}
        if "temperature_2m" in cur:
            em, desc = wmo_desc(int(cur.get("weather_code", 0)), int(cur.get("is_day", 1)))
            res = {
                "temp_f": round(float(cur["temperature_2m"])),
                "emoji": em,
                "desc": desc,
            }
    except Exception:
        res = None
    WEATHER_CACHE[key] = (now, res)
    return res

GEO_CACHE = {}
GEO_TTL = 86400.0


def reverse_geocode(lat, lon):
    key = (round(lat, 2), round(lon, 2))
    now = time.time()
    cached = GEO_CACHE.get(key)
    if cached and (now - cached[0]) < GEO_TTL:
        return cached[1]
    label = ""
    try:
        url = (
            f"https://api.bigdatacloud.net/data/reverse-geocode-client"
            f"?latitude={lat:.4f}&longitude={lon:.4f}&localityLanguage=en"
        )
        req = urllib.request.Request(url, headers={"User-Agent": "WheresDad/1.0"})
        with urllib.request.urlopen(req, timeout=4) as r:
            d = json.loads(r.read().decode("utf-8"))
        city = (d.get("locality") or d.get("city") or "").strip()
        sub = (d.get("principalSubdivisionCode") or "").strip()
        if city and sub.startswith("US-") and len(sub) == 5:
            label = f"{city}, {sub[3:]}"
        elif city:
            label = city
    except Exception:
        label = ""
    GEO_CACHE[key] = (now, label)
    return label


def load_dad_note():
    if not DAD_NOTE_FILE.exists():
        return None
    try:
        d = json.loads(DAD_NOTE_FILE.read_text())
        if d.get("text", "").strip():
            return d
    except Exception:
        pass
    return None


def load_waves():
    with WAVE_LOCK:
        if not WAVES_FILE.exists():
            return {"count": 0, "last_wave_at": None}
        try:
            d = json.loads(WAVES_FILE.read_text())
            return {
                "count": max(0, int(d.get("count", 0))),
                "last_wave_at": d.get("last_wave_at") or None,
            }
        except Exception:
            return {"count": 0, "last_wave_at": None}


def increment_waves():
    with WAVE_LOCK:
        cur = 0
        if WAVES_FILE.exists():
            try:
                cur = max(0, int(json.loads(WAVES_FILE.read_text()).get("count", 0)))
            except Exception:
                cur = 0
        data = {
            "count": cur + 1,
            "last_wave_at": datetime.now(HOME_TZ).strftime("%b %d, %I:%M %p").replace(" 0", " "),
        }
        WAVES_FILE.write_text(json.dumps(data))
        return data


def reset_waves():
    with WAVE_LOCK:
        data = {"count": 0, "last_wave_at": None}
        WAVES_FILE.write_text(json.dumps(data))
        return data


def parse_ics_dt(raw):
    m = re.match(r"(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2}))?", raw or "")
    if not m:
        return None
    y, mo, d = int(m.group(1)), int(m.group(2)), int(m.group(3))
    hh, mm, ss = int(m.group(4) or 0), int(m.group(5) or 0), int(m.group(6) or 0)
    return datetime(y, mo, d, hh, mm, ss, tzinfo=HOME_TZ)


def parse_trip_description(desc, event_start_dt):
    text = (desc or "").replace("\\n", "\n").replace("\\,", ",").replace("\\;", ";")
    lines = [ln.strip() for ln in text.splitlines() if ln.strip()]

    legs = []
    layovers = []
    cur_date = event_start_dt.date() if event_start_dt else date.today()
    base_year = cur_date.year
    pending_rpt = None

    i = 0
    while i < len(lines):
        ln = lines[i]
        m_rpt = re.match(r"^Rpt-\s*(\d{2})(\d{2})(?:\s+(\d{1,2})([A-Z]{3}))?", ln, re.I)
        if m_rpt:
            rh, rm = int(m_rpt.group(1)), int(m_rpt.group(2))
            if m_rpt.group(3) and m_rpt.group(4):
                day_num = int(m_rpt.group(3))
                mon_num = MONTH_MAP.get(m_rpt.group(4).upper(), cur_date.month)
                yr = base_year
                if event_start_dt and event_start_dt.month == 12 and mon_num == 1:
                    yr = base_year + 1
                elif event_start_dt and event_start_dt.month == 1 and mon_num == 12:
                    yr = base_year - 1
                try:
                    cur_date = date(yr, mon_num, day_num)
                except ValueError:
                    pass
            pending_rpt = (cur_date, rh, rm)
            i += 1
            continue

        m_leg = re.match(
            r"^(DL\d+)\s+([A-Z]{3})-([A-Z]{3})\s+(\d{2}):(\d{2})-(\d{2}):(\d{2})(?:\s+(\S+))?",
            ln,
        )
        if m_leg:
            flt, org, dst = m_leg.group(1), m_leg.group(2), m_leg.group(3)
            dh, dm = int(m_leg.group(4)), int(m_leg.group(5))
            ah, am = int(m_leg.group(6)), int(m_leg.group(7))
            acft = m_leg.group(8) or "717"
            org_info = airport_info(org)
            dst_info = airport_info(dst)
            dep_dt = datetime(cur_date.year, cur_date.month, cur_date.day, dh, dm, tzinfo=ZoneInfo(org_info["tz"]))
            arr_dt = datetime(cur_date.year, cur_date.month, cur_date.day, ah, am, tzinfo=ZoneInfo(dst_info["tz"]))
            if arr_dt <= dep_dt:
                arr_dt += timedelta(days=1)
            report_utc = None
            report_local = None
            if pending_rpt is not None:
                r_date, rh, rm = pending_rpt
                try:
                    rpt_dt = datetime(r_date.year, r_date.month, r_date.day, rh, rm, tzinfo=ZoneInfo(org_info["tz"]))
                    report_utc = rpt_dt.astimezone(ZoneInfo("UTC")).timestamp()
                    report_local = rpt_dt.strftime("%I:%M %p").lstrip("0")
                except ValueError:
                    pass
                pending_rpt = None
            legs.append({
                "report_utc": report_utc,
                "report_local": report_local,
                "flight": flt,
                "callsign": "DAL" + flt[2:],
                "origin": org,
                "origin_city": org_info["city"],
                "dest": dst,
                "dest_city": dst_info["city"],
                "aircraft": acft,
                "dep_utc": dep_dt.astimezone(ZoneInfo("UTC")).timestamp(),
                "arr_utc": arr_dt.astimezone(ZoneInfo("UTC")).timestamp(),
                "dep_local": dep_dt.strftime("%I:%M %p").lstrip("0"),
                "arr_local": arr_dt.strftime("%I:%M %p").lstrip("0"),
                "dep_home": dep_dt.astimezone(HOME_TZ).strftime("%a %b %d, %I:%M %p").replace(" 0", " "),
                "arr_home": arr_dt.astimezone(HOME_TZ).strftime("%a %b %d, %I:%M %p").replace(" 0", " "),
                "dep_time_home": dep_dt.astimezone(HOME_TZ).strftime("%I:%M %p").lstrip("0"),
                "arr_time_home": arr_dt.astimezone(HOME_TZ).strftime("%I:%M %p").lstrip("0"),
                "date_str": cur_date.strftime("%a, %b %d"),
            })
            i += 1
            continue

        m_lay = re.match(r"^LAYOVER\s+(\d{1,2}:\d{2})/([A-Z]{3})", ln)
        if m_lay:
            dur, iata = m_lay.group(1), m_lay.group(2)
            hotel, phone = "", ""
            if i + 1 < len(lines) and not re.match(r"^(Rpt-|DL\d+|LAYOVER|TOTALS)", lines[i + 1]):
                hline = lines[i + 1]
                pm = re.search(r"(\d{3}[-.\s]\d{3}[-.\s]\d{4})", hline)
                if pm:
                    phone = pm.group(1)
                    hotel = hline[:pm.start()].rstrip(": \t")
                else:
                    hotel = hline.rstrip(": \t")
                i += 1
            info = airport_info(iata)
            layovers.append({
                "iata": iata,
                "city": info["city"],
                "duration": dur,
                "hotel": hotel,
                "phone": phone,
                "after_leg_index": len(legs) - 1,
            })
            i += 1
            continue

        i += 1

    return legs, layovers


def load_events(force=False):
    now = time.time()
    with ICS_LOCK:
        if not force and ICS_CACHE["events"] and (now - ICS_CACHE["ts"]) < ICS_TTL:
            return ICS_CACHE["events"]

    url = os.environ.get("ICAL_URL", "").strip()
    if not url and ICAL_FILE.exists():
        url = ICAL_FILE.read_text().strip()
    if not url:
        return []
    if url.startswith("webcal://"):
        url = "https://" + url[len("webcal://"):]
    req = urllib.request.Request(url, headers={"User-Agent": "WheresDad/1.0"})
    raw = urllib.request.urlopen(req, timeout=20).read().decode("utf-8", errors="replace")
    raw = re.sub(r"\r?\n[ \t]", "", raw)

    events = []
    for block in re.findall(r"BEGIN:VEVENT(.*?)END:VEVENT", raw, re.S):
        def get_field(name):
            m = re.search(rf"^{name}(?:;[^:]*)?:(.*)$", block, re.M)
            return m.group(1).strip() if m else ""

        dtstart = parse_ics_dt(get_field("DTSTART"))
        dtend = parse_ics_dt(get_field("DTEND"))
        if not dtstart:
            continue
        if not dtend:
            dtend = dtstart + timedelta(hours=24)
        summary = get_field("SUMMARY").replace("\\,", ",")
        desc = get_field("DESCRIPTION")
        legs, layovers = parse_trip_description(desc, dtstart)

        kind = "other"
        if legs:
            kind = "trip"
        elif summary == "XX" or "DAY OFF" in desc.upper():
            kind = "off"
        elif summary == "**" or "GOLDEN" in desc.upper():
            kind = "golden"
        elif summary == "LC" or "LONG CALL" in desc.upper():
            kind = "reserve"
        elif "VACATION" in desc.upper() or summary.startswith("VAC"):
            kind = "vacation"

        events.append({
            "summary": summary,
            "kind": kind,
            "start_utc": dtstart.astimezone(ZoneInfo("UTC")).timestamp(),
            "end_utc": dtend.astimezone(ZoneInfo("UTC")).timestamp(),
            "start_str": dtstart.strftime("%a, %b %d"),
            "end_str": dtend.strftime("%a, %b %d"),
            "start_iso": dtstart.strftime("%Y-%m-%d"),
            "legs": legs,
            "layovers": layovers,
        })

    events.sort(key=lambda e: e["start_utc"])
    with ICS_LOCK:
        ICS_CACHE["ts"] = time.time()
        ICS_CACHE["events"] = events
    return events


def fetch_adsb(callsign):
    now = time.time()
    cached = ADSB_CACHE.get(callsign)
    if cached and (now - cached[0]) < ADSB_TTL:
        return cached[1]
    result = None
    try:
        url = f"https://api.adsb.lol/v2/callsign/{callsign}"
        req = urllib.request.Request(url, headers={"User-Agent": "WheresDad/1.0"})
        with urllib.request.urlopen(req, timeout=6) as r:
            d = json.loads(r.read().decode("utf-8"))
        ac_list = d.get("ac") or []
        if ac_list:
            ac = ac_list[0]
            if ac.get("lat") is not None and ac.get("lon") is not None:
                result = {
                    "live": True,
                    "callsign": callsign,
                    "lat": ac["lat"],
                    "lon": ac["lon"],
                    "alt_ft": ac.get("alt_baro") if isinstance(ac.get("alt_baro"), (int, float)) else None,
                    "gs_kt": round(ac["gs"]) if isinstance(ac.get("gs"), (int, float)) else None,
                    "track": ac.get("track") or 0,
                    "reg": ac.get("r") or "",
                    "type": ac.get("t") or "B712",
                }
    except Exception:
        result = None
    ADSB_CACHE[callsign] = (now, result)
    return result


US_STATES = {
    "AL": "Alabama", "AK": "Alaska", "AZ": "Arizona", "AR": "Arkansas",
    "CA": "California", "CO": "Colorado", "CT": "Connecticut", "DE": "Delaware",
    "DC": "District of Columbia", "FL": "Florida", "GA": "Georgia", "HI": "Hawaii",
    "ID": "Idaho", "IL": "Illinois", "IN": "Indiana", "IA": "Iowa",
    "KS": "Kansas", "KY": "Kentucky", "LA": "Louisiana", "ME": "Maine",
    "MD": "Maryland", "MA": "Massachusetts", "MI": "Michigan", "MN": "Minnesota",
    "MS": "Mississippi", "MO": "Missouri", "MT": "Montana", "NE": "Nebraska",
    "NV": "Nevada", "NH": "New Hampshire", "NJ": "New Jersey", "NM": "New Mexico",
    "NY": "New York", "NC": "North Carolina", "ND": "North Dakota", "OH": "Ohio",
    "OK": "Oklahoma", "OR": "Oregon", "PA": "Pennsylvania", "RI": "Rhode Island",
    "SC": "South Carolina", "SD": "South Dakota", "TN": "Tennessee", "TX": "Texas",
    "UT": "Utah", "VT": "Vermont", "VA": "Virginia", "WA": "Washington",
    "WV": "West Virginia", "WI": "Wisconsin", "WY": "Wyoming",
}


def compute_passport(events, now_ts):
    city_map = {}
    state_map = {}
    total_legs = 0
    total_miles = 0.0
    for ev in events:
        if ev["kind"] != "trip":
            continue
        for leg in ev["legs"]:
            if leg["dep_utc"] > now_ts:
                continue
            total_legs += 1
            o = airport_info(leg["origin"])
            d = airport_info(leg["dest"])
            total_miles += haversine_miles(o["lat"], o["lon"], d["lat"], d["lon"])
            for iata, info in ((leg["origin"], o), (leg["dest"], d)):
                cname = info["city"]
                m = re.search(r",\s*([A-Z]{2})$", cname)
                st_code = m.group(1) if m else ""
                if cname not in city_map:
                    city_map[cname] = {
                        "city": cname,
                        "iata": iata,
                        "state": st_code,
                        "state_name": US_STATES.get(st_code, st_code),
                        "visits": 0,
                        "fact": CITY_FACTS.get(iata, ""),
                    }
                city_map[cname]["visits"] += 1
                if st_code:
                    if st_code not in state_map:
                        state_map[st_code] = {
                            "code": st_code,
                            "name": US_STATES.get(st_code, st_code),
                            "cities": set(),
                            "visits": 0,
                        }
                    state_map[st_code]["cities"].add(cname)
                    state_map[st_code]["visits"] += 1
    miles_int = int(round(total_miles))
    cities_detail = sorted(city_map.values(), key=lambda x: x["city"])
    states_detail = sorted(
        [
            {
                "code": s["code"],
                "name": s["name"],
                "cities": sorted(s["cities"]),
                "cities_count": len(s["cities"]),
                "visits": s["visits"],
            }
            for s in state_map.values()
        ],
        key=lambda x: x["name"],
    )
    return {
        "total_legs": total_legs,
        "total_miles": miles_int,
        "earth_laps": round(total_miles / 24901.0, 2),
        "moon_pct": round((total_miles / 238855.0) * 100.0, 1),
        "cities_count": len(city_map),
        "states_count": len(state_map),
        "states": sorted(state_map.keys()),
        "cities_detail": cities_detail,
        "states_detail": states_detail,
    }


def compute_status(force=False):
    events = load_events(force=force)
    now_ts = time.time()
    now_home = datetime.fromtimestamp(now_ts, tz=HOME_TZ)

    active_trip = None
    for ev in events:
        if ev["kind"] == "trip" and (ev["start_utc"] - 3600) <= now_ts <= (ev["end_utc"] + 3600):
            active_trip = ev
            break

    status_mode = "home"
    headline = f"Home in {HOME_SHORT}!"
    subline = "Not currently on a trip."
    short_status = "Home"
    current_iata = HOME_IATA
    current_city = HOME_CITY
    current_lat, current_lon = HOME_LAT, HOME_LON
    dad_tz_name = "America/New_York"
    active_leg = None
    next_leg = None
    current_layover = None
    live_adsb = None
    flight_progress = None
    home_eta_str = "Home now"
    home_short = "Home now"

    today_ev = None
    for ev in events:
        if ev["kind"] != "trip" and ev["start_utc"] <= now_ts <= ev["end_utc"]:
            today_ev = ev
            break

    if active_trip:
        legs = active_trip["legs"]
        last_leg = legs[-1]
        home_dt = datetime.fromtimestamp(last_leg["arr_utc"], tz=HOME_TZ)
        day_label = (
            "Today"
            if home_dt.date() == now_home.date()
            else (
                "Tomorrow"
                if home_dt.date() == (now_home.date() + timedelta(days=1))
                else home_dt.strftime("%a, %b %d")
            )
        )
        home_eta_str = f"{day_label} at {home_dt.strftime('%I:%M %p').lstrip('0')} ET ({last_leg['flight']} into {last_leg['dest']})"
        home_short = f"{home_dt.strftime('%b %d')} {home_dt.strftime('%I:%M %p').lstrip('0')}"

        for idx, leg in enumerate(legs):
            if (leg["dep_utc"] - 900) <= now_ts <= (leg["arr_utc"] + 1500):
                adsb = fetch_adsb(leg["callsign"])
                if adsb or (leg["dep_utc"] <= now_ts <= leg["arr_utc"]):
                    status_mode = "inflight"
                    active_leg = leg
                    live_adsb = adsb
                    next_leg = legs[idx + 1] if idx + 1 < len(legs) else None
                    dst_info = airport_info(leg["dest"])
                    org_info = airport_info(leg["origin"])
                    dad_tz_name = dst_info["tz"]
                    headline = f"In Flight: {leg['flight']} ({leg['origin']} -> {leg['dest']})"
                    short_status = f"Flying {leg['origin']}->{leg['dest']}"
                    total_sec = max(60.0, leg["arr_utc"] - leg["dep_utc"])
                    pct = max(2, min(98, int(round(((now_ts - leg["dep_utc"]) / total_sec) * 100))))
                    mins_left = max(1, int(round((leg["arr_utc"] - now_ts) / 60.0)))
                    if adsb:
                        alt_s = f"{int(adsb['alt_ft']):,} ft" if adsb.get("alt_ft") else "Airborne"
                        spd_s = f"{adsb['gs_kt']} kts" if adsb.get("gs_kt") else ""
                        subline = f"LIVE ADS-B • {alt_s} • {spd_s} • Lands {leg['dest_city']} at {leg['arr_time_home']} ET"
                        current_lat, current_lon = adsb["lat"], adsb["lon"]
                        tot_mi = haversine_miles(org_info["lat"], org_info["lon"], dst_info["lat"], dst_info["lon"])
                        rem_mi = haversine_miles(adsb["lat"], adsb["lon"], dst_info["lat"], dst_info["lon"])
                        if tot_mi > 10:
                            pct = max(2, min(98, int(round((1.0 - rem_mi / tot_mi) * 100))))
                    else:
                        subline = f"{leg['origin_city']} to {leg['dest_city']} • Scheduled arrival {leg['arr_time_home']} ET"
                        current_lat, current_lon = dst_info["lat"], dst_info["lon"]
                    flight_progress = {
                        "pct": pct,
                        "mins_left": mins_left,
                        "origin_city": leg["origin_city"],
                        "dest_city": leg["dest_city"],
                    }
                    current_iata = leg["dest"]
                    current_city = leg["dest_city"]
                    break

        if status_mode != "inflight":
            last_done_idx = -1
            for idx, leg in enumerate(legs):
                if leg["arr_utc"] < now_ts:
                    last_done_idx = idx
                elif next_leg is None:
                    next_leg = leg

            if last_done_idx == -1 and next_leg:
                status_mode = "airport"
                info = airport_info(next_leg["origin"])
                current_iata = next_leg["origin"]
                current_city = info["city"]
                current_lat, current_lon = info["lat"], info["lon"]
                dad_tz_name = info["tz"]
                headline = f"Reporting at {info['city']} ({current_iata})"
                subline = f"Next flight: {next_leg['flight']} to {next_leg['dest_city']} at {next_leg['dep_time_home']} ET"
                short_status = f"At {current_iata}"
            elif last_done_idx == len(legs) - 1:
                status_mode = "home"
                headline = "Just Landed Home!"
                subline = f"Finished trip {active_trip['summary']} into {last_leg['dest']} at {last_leg['arr_time_home']} ET"
                short_status = "Home"
                home_eta_str = "Home now!"
                home_short = "Home now"
            else:
                done_leg = legs[last_done_idx]
                info = airport_info(done_leg["dest"])
                current_iata = done_leg["dest"]
                current_city = info["city"]
                current_lat, current_lon = info["lat"], info["lon"]
                dad_tz_name = info["tz"]
                lay = next((l for l in active_trip["layovers"] if l["after_leg_index"] == last_done_idx), None)
                if lay:
                    status_mode = "layover"
                    current_layover = lay
                    headline = f"On Layover in {info['city']} ({current_iata})"
                    short_status = f"Layover: {current_iata}"
                    nxt_s = f"Next: {next_leg['flight']} ({next_leg['origin']}->{next_leg['dest']}) {next_leg['dep_home']}" if next_leg else ""
                    subline = f"{lay['duration']} layover • {nxt_s}"
                else:
                    status_mode = "airport"
                    headline = f"At Airport in {info['city']} ({current_iata})"
                    short_status = f"Turn: {current_iata}"
                    if next_leg:
                        subline = f"Between legs • Next: {next_leg['flight']} to {next_leg['dest_city']} at {next_leg['dep_time_home']} ET"
    else:
        next_trip = next((ev for ev in events if ev["kind"] == "trip" and ev["start_utc"] > now_ts), None)
        if today_ev:
            labels = {"off": "Day Off", "golden": "Golden Day Off", "reserve": "Reserve (Long Call)", "vacation": "Vacation"}
            lbl = labels.get(today_ev["kind"], today_ev["summary"])
            headline = f"Home! ({lbl})"
            short_status = f"Home ({lbl})"
        if next_trip:
            first_leg = next_trip["legs"][0]
            next_leg = first_leg
            subline = f"Next trip: {next_trip['summary']} — {first_leg['flight']} ({first_leg['origin']}->{first_leg['dest']}) on {first_leg['dep_home']}"

    # Dad's local time & sky phase (tied strictly to Dad's current timezone!)
    dad_now = datetime.fromtimestamp(now_ts, tz=ZoneInfo(dad_tz_name))
    dh = dad_now.hour
    if 6 <= dh < 17:
        dad_sky_phase = "day"
    elif (17 <= dh < 20) or (5 <= dh < 6):
        dad_sky_phase = "sunset"
    else:
        dad_sky_phase = "night"
    dad_local_time = dad_now.strftime("%I:%M %p %Z").lstrip("0")

    dad_sleeping = False
    if status_mode == "layover" and next_leg:
        rpt_utc = next_leg.get("report_utc") or (next_leg["dep_utc"] - 3600)
        secs_to_report = rpt_utc - now_ts
        dad_sleeping = (3600 <= secs_to_report <= 36000)

    # Live weather: Dad's current city (or dest when airborne) vs Home
    weather_home = fetch_weather(HOME_LAT, HOME_LON)
    weather_dad = weather_home if status_mode == "home" else fetch_weather(current_lat, current_lon)

    map_trip = active_trip or next((ev for ev in events if ev["kind"] == "trip" and ev["start_utc"] > now_ts), None)
    map_airports = {}
    map_legs = []
    if map_trip:
        for leg in map_trip["legs"]:
            o = airport_info(leg["origin"])
            d = airport_info(leg["dest"])
            if o["lat"] is not None:
                map_airports[leg["origin"]] = o
            if d["lat"] is not None:
                map_airports[leg["dest"]] = d
            if leg["arr_utc"] < now_ts:
                lstate = "done"
            elif active_leg and leg["flight"] == active_leg["flight"] and leg["dep_utc"] == active_leg["dep_utc"]:
                lstate = "active"
            else:
                lstate = "upcoming"
            map_legs.append({
                **leg,
                "state": lstate,
                "origin_lat": o["lat"], "origin_lon": o["lon"],
                "dest_lat": d["lat"], "dest_lon": d["lon"],
            })

    horizon = now_ts + 14 * 86400
    upcoming = []
    for ev in events:
        if ev["end_utc"] >= now_ts and ev["start_utc"] <= horizon:
            upcoming.append({
                "summary": ev["summary"],
                "kind": ev["kind"],
                "start_str": ev["start_str"],
                "end_str": ev["end_str"],
                "leg_count": len(ev["legs"]),
                "layovers": [l["iata"] for l in ev["layovers"]],
            })

    city_facts = []
    seen_iata = set()

    def add_city_fact(iata, role):
        if not iata or iata in seen_iata:
            return
        fact = CITY_FACTS.get(iata)
        if fact:
            seen_iata.add(iata)
            city_facts.append({"iata": iata, "city": airport_info(iata)["city"], "role": role, "fact": fact})

    if current_layover:
        add_city_fact(current_layover["iata"], "Layover City")
    if active_leg:
        add_city_fact(active_leg["dest"], "Flying To")
        add_city_fact(active_leg["origin"], "Flying From")
    today_str = now_home.strftime("%a, %b %d")
    for leg in map_legs:
        if leg["date_str"] == today_str:
            add_city_fact(leg["dest"], "Today's Stop")
            add_city_fact(leg["origin"], "Today's Stop")
    for leg in map_legs:
        if leg["dest"] != HOME_IATA:
            add_city_fact(leg["dest"], "Trip Stop")
        if leg["origin"] != HOME_IATA:
            add_city_fact(leg["origin"], "Trip Stop")
    if not city_facts:
        add_city_fact(HOME_IATA, "Home Base")

    next_flt_short = f"{next_leg['flight']} {next_leg['dep_time_home']}" if next_leg else "None"
    return {
        "updated_at": now_home.strftime("%I:%M:%S %p ET").lstrip("0"),
        "status_mode": status_mode,
        "short_status": short_status,
        "headline": headline,
        "subline": subline,
        "current_iata": current_iata,
        "current_city": current_city,
        "current_lat": current_lat,
        "current_lon": current_lon,
        "dad_sky_phase": dad_sky_phase,
        "dad_sleeping": dad_sleeping,
        "dad_local_time": dad_local_time,
        "weather_dad": weather_dad,
        "weather_home": weather_home,
        "flight_progress": flight_progress,
        "passport": compute_passport(events, now_ts),
        "dad_note": load_dad_note(),
        "waves": load_waves(),
        "home_city": HOME_CITY,
        "home_eta": home_eta_str,
        "home_short": home_short,
        "home_arr_utc": active_trip["legs"][-1]["arr_utc"] if active_trip else None,
        "sleeps_until_home": max(
            0,
            (datetime.fromtimestamp(active_trip["legs"][-1]["arr_utc"], tz=HOME_TZ).date() - now_home.date()).days,
        ) if active_trip else 0,
        "next_flight_short": next_flt_short,
        "active_trip_summary": active_trip["summary"] if active_trip else None,
        "map_trip_summary": map_trip["summary"] if map_trip else None,
        "map_trip_is_active": active_trip is not None,
        "active_leg": active_leg,
        "next_leg": next_leg,
        "current_layover": current_layover,
        "live_adsb": live_adsb,
        "map_airports": list(map_airports.values()),
        "map_legs": map_legs,
        "upcoming": upcoming,
        "city_facts": city_facts,
    }


HTML = r"""<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Where's Dad? — Live Flight Tracker</title>
<link rel="stylesheet" href="https://unpkg.com/leaflet@1.9.4/dist/leaflet.css"/>
<script src="https://unpkg.com/leaflet@1.9.4/dist/leaflet.js"></script>
<style>
  :root { --bg:#0f172a; --card:#1e293b; --border:#334155; --text:#f1f5f9; --muted:#94a3b8; }
  * { box-sizing: border-box; }
  body { font-family: system-ui, -apple-system, sans-serif; background: var(--bg); color: var(--text); margin: 0; padding: 16px; }
  .wrap { max-width: 920px; margin: 0 auto; }
  .top { display: flex; justify-content: space-between; align-items: center; margin-bottom: 14px; gap: 10px; flex-wrap: wrap; }
  .title { font-size: 1.45rem; font-weight: 800; margin: 0; display: flex; align-items: center; gap: 8px; }
  .nav { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; }
  a { color: #60a5fa; text-decoration: none; font-size: 0.9rem; }
  button { background: #2563eb; color: #fff; border: 0; border-radius: 8px; padding: 7px 14px; font-size: 0.85rem; font-weight: 600; cursor: pointer; }
  button:disabled { opacity: 0.5; }
  .ghost { background: #334155; }
  .hero { background: var(--card); border: 1px solid var(--border); border-radius: 14px; padding: 18px; margin-bottom: 14px; border-left: 5px solid #38bdf8; }
  .hero.inflight { border-left-color: #38bdf8; background: linear-gradient(135deg, #0c2a42 0%, #1e293b 100%); }
  .hero.layover { border-left-color: #f59e0b; }
  .hero.airport { border-left-color: #a855f7; }
  .hero.home { border-left-color: #22c55e; }
  .pill { display: inline-block; padding: 3px 10px; border-radius: 999px; font-size: 0.75rem; font-weight: 700; text-transform: uppercase; letter-spacing: .05em; margin-bottom: 8px; }
  .pill.inflight { background: #0284c7; color: #e0f2fe; }
  .pill.layover { background: #92400e; color: #fef3c7; }
  .pill.airport { background: #6b21a8; color: #f3e8ff; }
  .pill.home { background: #166534; color: #dcfce7; }
  .headline { font-size: 1.35rem; font-weight: 700; margin: 0 0 6px; }
  .subline { color: #cbd5e1; font-size: 0.95rem; margin-bottom: 10px; }
  .home-eta { background: #0f172a; border: 1px solid var(--border); border-radius: 10px; padding: 10px 14px; display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 8px; font-size: 0.9rem; }
  .hotel-box { margin-top: 10px; background: rgba(245,158,11,0.1); border: 1px solid rgba(245,158,11,0.35); border-radius: 10px; padding: 10px 14px; font-size: 0.9rem; }
  .track-links { margin-top: 10px; display: flex; gap: 10px; flex-wrap: wrap; }
  .track-links a { background: #0f172a; border: 1px solid #334155; padding: 6px 12px; border-radius: 8px; font-weight: 600; font-size: 0.85rem; }
  .note-panel { background: var(--card); border: 1px solid var(--border); border-radius: 14px; padding: 14px 16px; margin-bottom: 14px; }
  .note-row { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 8px; }
  .note-row input { flex: 1; min-width: 200px; background: #0f172a; color: #f1f5f9; border: 1px solid #334155; border-radius: 8px; padding: 8px 12px; font-size: 0.9rem; }
  .map-wrap { margin-bottom: 14px; }
  .map-bar { display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px; gap: 8px; flex-wrap: wrap; }
  .map-bar-left { font-size: 0.85rem; color: var(--muted); font-weight: 600; }
  .fs-link { color: #60a5fa; cursor: pointer; font-size: 0.88rem; font-weight: 600; background: none; border: 0; padding: 2px 4px; }
  .fs-link:hover { text-decoration: underline; }
  #map { height: 340px; border-radius: 14px; border: 1px solid var(--border); background: #0b1220; }
  .map-wrap.fullscreen { position: fixed; inset: 0; z-index: 9999; margin: 0; background: #0f172a; display: flex; flex-direction: column; }
  .map-wrap.fullscreen .map-bar { padding: 10px 14px; margin: 0; background: rgba(15,23,42,0.95); border-bottom: 1px solid var(--border); }
  .map-wrap.fullscreen #map { flex: 1; height: auto !important; border-radius: 0; border: 0; }
  .style-picker { display: none; gap: 6px; flex-wrap: wrap; align-items: center; }
  .map-wrap.fullscreen .style-picker { display: flex; }
  .style-btn { background: #1e293b; color: #cbd5e1; border: 1px solid #334155; border-radius: 8px; padding: 5px 10px; font-size: 0.8rem; font-weight: 600; cursor: pointer; }
  .style-btn.active { background: #2563eb; color: #fff; border-color: #3b82f6; }
  .grid { display: grid; grid-template-columns: 1.3fr 1fr; gap: 14px; }
  @media (max-width: 760px) { .grid { grid-template-columns: 1fr; } #map { height: 280px; } }
  .panel { background: var(--card); border: 1px solid var(--border); border-radius: 14px; padding: 16px; }
  .panel h2 { font-size: 1rem; margin: 0 0 12px; color: #e2e8f0; }
  .leg { display: flex; justify-content: space-between; align-items: center; padding: 9px 10px; border-radius: 8px; margin-bottom: 6px; background: #0f172a; border: 1px solid #1e293b; font-size: 0.88rem; gap: 8px; }
  .leg.active { border-color: #38bdf8; background: #0c2a42; }
  .leg.done { opacity: 0.55; }
  .leg-route { font-weight: 700; font-size: 0.95rem; }
  .leg-meta { color: var(--muted); font-size: 0.8rem; }
  .up-item { display: flex; justify-content: space-between; padding: 8px 10px; border-radius: 8px; background: #0f172a; margin-bottom: 6px; font-size: 0.86rem; }
  .tag { font-size: 0.72rem; font-weight: 700; padding: 2px 7px; border-radius: 6px; }
  .tag.trip { background: #1d4ed8; color: #dbeafe; }
  .tag.off { background: #166534; color: #dcfce7; }
  .tag.golden { background: #a16207; color: #fef9c3; }
  .tag.reserve { background: #6b21a8; color: #f3e8ff; }
  .footer { text-align: center; color: var(--muted); font-size: 0.78rem; margin-top: 14px; }
</style>
</head>
<body>
<div class="wrap">
  <div class="top">
    <h1 class="title">✈️ Where's Dad?</h1>
    <div class="nav">
      <a href="/" style="background:#0284c7;color:#fff;padding:6px 12px;border-radius:8px;font-weight:700;">👧👦 Kids View</a>
      <button id="btnRef" onclick="load(true)">Refresh</button>
      __HOMEPAGE_LINK__
    </div>
  </div>

  <div id="hero" class="hero">
    <div id="pill" class="pill">Loading...</div>
    <div id="headline" class="headline">Checking Dad's schedule...</div>
    <div id="subline" class="subline"></div>
    <div class="home-eta">
      <span>🏡 <strong>Back Home in Atlanta:</strong></span>
      <span id="homeEta">...</span>
    </div>
    <div id="hotelBox" class="hotel-box" style="display:none;"></div>
    <div id="trackLinks" class="track-links" style="display:none;"></div>
  </div>

  <div class="note-panel">
    <div style="font-weight:700;font-size:0.95rem;">💬 Leave a Note for the Kids <span id="noteSavedMsg" style="color:#4ade80;font-size:0.82rem;margin-left:8px;"></span></div>
    <div class="note-row">
      <input id="dadNoteInput" type="text" maxlength="200" placeholder="e.g., Love you guys! Saw snow in Dayton today!"/>
      <button onclick="saveNote()">Post to Kids View</button>
      <button class="ghost" onclick="clearNote()">Clear</button>
    </div>
    <div style="margin-top:12px;padding-top:12px;border-top:1px solid rgba(148,163,184,0.2);display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;">
      <div style="font-size:0.92rem;">
        <span style="font-weight:700;">👋 Waves from the Kids:</span>
        <span id="parentWaveCount" style="font-weight:800;color:#38bdf8;margin-left:6px;">0</span>
        <span id="parentWaveLast" style="color:#94a3b8;font-size:0.82rem;margin-left:6px;"></span>
      </div>
      <button class="ghost" onclick="resetWaves()" style="padding:6px 12px;font-size:0.82rem;">Reset Waves</button>
    </div>
  </div>

  <div id="mapWrap" class="map-wrap">
    <div class="map-bar">
      <div class="map-bar-left">Live Route Map</div>
      <div class="style-picker">
        <button class="style-btn active" data-style="standard" onclick="setMapStyle('standard')">Standard</button>
        <button class="style-btn" data-style="dark" onclick="setMapStyle('dark')">Dark</button>
        <button class="style-btn" data-style="light" onclick="setMapStyle('light')">Light</button>
        <button class="style-btn" data-style="satellite" onclick="setMapStyle('satellite')">Satellite</button>
      </div>
      <button id="fsToggleBtn" class="fs-link" onclick="toggleFullscreen()">⛶ Full-Screen Map</button>
    </div>
    <div id="map"></div>
  </div>

  <div class="grid">
    <div class="panel">
      <h2 id="tripTitle">Current Rotation</h2>
      <div id="legsList">Loading...</div>
    </div>
    <div class="panel">
      <h2>Upcoming 14 Days</h2>
      <div id="upcomingList">Loading...</div>
    </div>
  </div>

  <div id="footer" class="footer">Auto-refreshes every 5s in flight (30s on ground) • Live ADS-B via adsb.lol</div>
</div>

<script>
let map = L.map('map', { zoomControl: true }).setView([35.5, -84.5], 5);
const TILE_LAYERS = {
  standard: L.tileLayer('/tiles/standard/{z}/{x}/{y}.png', { maxZoom: 18, attribution: '&copy; OpenStreetMap &copy; CARTO' }),
  dark: L.tileLayer('/tiles/dark/{z}/{x}/{y}.png', { maxZoom: 18, attribution: '&copy; OpenStreetMap &copy; CARTO' }),
  light: L.tileLayer('/tiles/light/{z}/{x}/{y}.png', { maxZoom: 18, attribution: '&copy; OpenStreetMap &copy; CARTO' }),
  satellite: L.tileLayer('/tiles/satellite/{z}/{x}/{y}.png', { maxZoom: 18, attribution: '&copy; Esri World Imagery' })
};
let activeTileLayer = TILE_LAYERS.dark.addTo(map);
let layerGroup = L.layerGroup().addTo(map);
let isFullscreen = false;
let lastBounds = null;

function setMapStyle(style) {
  if (!TILE_LAYERS[style]) return;
  if (activeTileLayer) map.removeLayer(activeTileLayer);
  activeTileLayer = TILE_LAYERS[style].addTo(map);
  document.querySelectorAll('.style-btn').forEach(b => b.classList.toggle('active', b.dataset.style === style));
}

function toggleFullscreen() {
  const wrap = document.getElementById('mapWrap');
  const btn = document.getElementById('fsToggleBtn');
  isFullscreen = !isFullscreen;
  wrap.classList.toggle('fullscreen', isFullscreen);
  document.body.style.overflow = isFullscreen ? 'hidden' : '';
  btn.textContent = isFullscreen ? '✕ Exit Full Screen' : '⛶ Full-Screen Map';
  setMapStyle(isFullscreen ? 'standard' : 'dark');
  setTimeout(() => {
    map.invalidateSize();
    if (lastBounds && lastBounds.length > 0) map.fitBounds(lastBounds, { padding: [35, 35], maxZoom: 9 });
  }, 120);
}

document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && isFullscreen) toggleFullscreen(); });

async function saveNote() {
  const text = document.getElementById('dadNoteInput').value.trim();
  await fetch('/api/dad-note', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text }) });
  document.getElementById('noteSavedMsg').textContent = text ? 'Posted to Kids View!' : 'Cleared!';
  setTimeout(() => { document.getElementById('noteSavedMsg').textContent = ''; }, 3000);
}

async function clearNote() {
  document.getElementById('dadNoteInput').value = '';
  await saveNote();
}

async function load(force=false) {
  const btn = document.getElementById('btnRef');
  btn.disabled = true;
  try {
    const r = await fetch('/api/status' + (force ? '?refresh=1' : ''));
    const d = await r.json();
    isFlying = (d.status_mode === 'flying');

    const hero = document.getElementById('hero');
    hero.className = 'hero ' + d.status_mode;
    const pill = document.getElementById('pill');
    const labels = { inflight: '✈️ In Flight', layover: '🏨 On Layover', airport: '🛫 At Airport', home: '🏡 Home' };
    pill.className = 'pill ' + d.status_mode;
    pill.textContent = labels[d.status_mode] || d.status_mode;

    document.getElementById('headline').textContent = d.headline;
    document.getElementById('subline').textContent = d.subline;
    document.getElementById('homeEta').textContent = d.home_eta;

    const noteIn = document.getElementById('dadNoteInput');
    if (document.activeElement !== noteIn && d.dad_note && d.dad_note.text) {
      noteIn.value = d.dad_note.text;
    }

    const hBox = document.getElementById('hotelBox');
    if (d.current_layover && d.current_layover.hotel) {
      const ph = d.current_layover.phone ? ` &nbsp;•&nbsp; <a href="tel:${d.current_layover.phone}">${d.current_layover.phone}</a>` : '';
      hBox.innerHTML = `🏨 <strong>Layover Hotel:</strong> ${d.current_layover.hotel}${ph}`;
      hBox.style.display = 'block';
    } else {
      hBox.style.display = 'none';
    }

    const tLinks = document.getElementById('trackLinks');
    const fltLeg = d.active_leg || d.next_leg;
    if (fltLeg) {
      const cs = fltLeg.callsign;
      tLinks.innerHTML = `
        <a href="https://www.flightaware.com/live/flight/${cs}" target="_blank">📡 Track ${fltLeg.flight} on FlightAware</a>
        <a href="https://www.flightradar24.com/${cs}" target="_blank">🗺️ Track on FlightRadar24</a>
      `;
      tLinks.style.display = 'flex';
    } else {
      tLinks.style.display = 'none';
    }

    layerGroup.clearLayers();
    let bounds = [];
    (d.map_legs || []).forEach(leg => {
      if (leg.origin_lat != null && leg.dest_lat != null) {
        const color = leg.state === 'active' ? '#38bdf8' : (leg.state === 'done' ? '#22c55e' : '#64748b');
        const dash = leg.state === 'active' ? '6,6' : (leg.state === 'upcoming' ? '4,6' : null);
        const weight = leg.state === 'active' ? 4 : 2.5;
        L.polyline([[leg.origin_lat, leg.origin_lon], [leg.dest_lat, leg.dest_lon]], { color, weight, dashArray: dash, opacity: leg.state === 'done' ? 0.55 : 0.9 }).addTo(layerGroup);
        bounds.push([leg.origin_lat, leg.origin_lon], [leg.dest_lat, leg.dest_lon]);
      }
    });

    (d.map_airports || []).forEach(a => {
      if (a.lat == null) return;
      const isCur = (d.status_mode !== 'inflight' && a.iata === d.current_iata);
      const marker = L.circleMarker([a.lat, a.lon], {
        radius: isCur ? 9 : 6,
        color: isCur ? '#fbbf24' : '#38bdf8',
        fillColor: isCur ? '#f59e0b' : '#0f172a',
        fillOpacity: 0.95,
        weight: 2.5
      }).bindPopup(`<strong>${a.iata}</strong><br>${a.city}`);
      marker.bindTooltip(a.iata, { permanent: true, direction: 'top', offset: [0, -6] });
      marker.addTo(layerGroup);
      bounds.push([a.lat, a.lon]);
    });

    if (d.live_adsb && d.live_adsb.lat != null) {
      const rot = d.live_adsb.track || 0;
      const planeIcon = L.divIcon({
        html: `<div style="font-size:24px;transform:rotate(${rot - 45}deg);filter:drop-shadow(0 0 6px #38bdf8);">✈️</div>`,
        className: '', iconSize: [28, 28], iconAnchor: [14, 14]
      });
      L.marker([d.live_adsb.lat, d.live_adsb.lon], { icon: planeIcon })
        .bindPopup(`<strong>${d.live_adsb.callsign} (LIVE)</strong><br>Alt: ${d.live_adsb.alt_ft || '?'} ft<br>Speed: ${d.live_adsb.gs_kt || '?'} kts<br>Tail: ${d.live_adsb.reg}`)
        .addTo(layerGroup);
      bounds.push([d.live_adsb.lat, d.live_adsb.lon]);
    } else if (d.status_mode === 'home') {
      L.circleMarker([d.current_lat, d.current_lon], { radius: 9, color: '#4ade80', fillColor: '#22c55e', fillOpacity: 0.9 })
        .bindPopup(`🏡 Home — ${d.home_city || 'Home'}`).addTo(layerGroup);
      bounds.push([d.current_lat, d.current_lon]);
    }

    lastBounds = bounds;
    if (bounds.length > 0 && (!hasFitBounds || force)) { map.fitBounds(bounds, { padding: [35, 35], maxZoom: 9 }); hasFitBounds = true; }

    document.getElementById('tripTitle').textContent = d.map_trip_summary
      ? (d.map_trip_is_active ? `Current Trip: ${d.map_trip_summary}` : `Next Trip: ${d.map_trip_summary}`)
      : 'No Upcoming Trips';

    const legsEl = document.getElementById('legsList');
    if (d.map_legs && d.map_legs.length) {
      legsEl.innerHTML = d.map_legs.map(l => `
        <div class="leg ${l.state}">
          <div>
            <div class="leg-route">${l.flight} &nbsp; ${l.origin} → ${l.dest}</div>
            <div class="leg-meta">${l.date_str} • ${l.origin_city} → ${l.dest_city}</div>
          </div>
          <div style="text-align:right;">
            <div style="font-weight:600;">${l.dep_time_home} – ${l.arr_time_home}</div>
            <div class="leg-meta">ET • B${l.aircraft}</div>
          </div>
        </div>
      `).join('');
    } else {
      legsEl.innerHTML = '<div class="leg-meta">No flights on the schedule right now.</div>';
    }

    const upEl = document.getElementById('upcomingList');
    const kindNames = { trip: 'Trip', off: 'Day Off', golden: 'Golden Off', reserve: 'Long Call', vacation: 'Vacation', other: 'Event' };
    upEl.innerHTML = (d.upcoming || []).map(u => `
      <div class="up-item">
        <div>
          <div style="font-weight:600;">${u.summary}</div>
          <div class="leg-meta">${u.start_str}${u.end_str !== u.start_str ? ' – ' + u.end_str : ''}${u.leg_count ? ' • ' + u.leg_count + ' legs' : ''}</div>
        </div>
        <div><span class="tag ${u.kind}">${kindNames[u.kind] || u.kind}</span></div>
      </div>
    `).join('') || '<div class="leg-meta">Nothing scheduled.</div>';

    const wv = d.waves || { count: 0, last_wave_at: null };
    document.getElementById('parentWaveCount').textContent = `${wv.count} ${wv.count === 1 ? 'wave' : 'waves'}`;
    document.getElementById('parentWaveLast').textContent = wv.last_wave_at ? `(last: ${wv.last_wave_at})` : '';

    document.getElementById('footer').textContent = `Updated ${d.updated_at} • Syncs iCloud schedule every 15m • Live ADS-B via adsb.lol`;
  } catch (e) {
    document.getElementById('headline').textContent = 'Error loading schedule';
  } finally {
    btn.disabled = false;
    schedulePoll();
  }
}

async function resetWaves() {
  try {
    const r = await fetch('/api/wave/reset', { method: 'POST' });
    if (r.ok) {
      document.getElementById('parentWaveCount').textContent = '0 waves';
      document.getElementById('parentWaveLast').textContent = '';
    }
  } catch (e) {}
}

let hasFitBounds = false;
let isFlying = false;
let pollTimer = null;
function schedulePoll() {
  if (pollTimer) clearTimeout(pollTimer);
  pollTimer = setTimeout(() => load(false), isFlying ? 5000 : 30000);
}
load(false);
</script>
</body>
</html>
"""


HTML_KIDS = r"""<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>✈️ Where's Dad? (Kids!)</title>
<link rel="stylesheet" href="https://unpkg.com/leaflet@1.9.4/dist/leaflet.css"/>
<script src="https://unpkg.com/leaflet@1.9.4/dist/leaflet.js"></script>
<style>
  * { box-sizing: border-box; }
  body {
    font-family: "Comic Sans MS", "Chalkboard SE", "Rounded Mplus 1c", system-ui, -apple-system, sans-serif;
    min-height: 100vh;
    color: #0f172a;
    margin: 0;
    padding: 16px;
    transition: background 0.6s ease;
  }
  body.sky-day { background: linear-gradient(180deg, #38bdf8 0%, #7dd3fc 40%, #e0f2fe 100%); }
  body.sky-sunset { background: linear-gradient(180deg, #312e81 0%, #c026d3 30%, #fb923c 72%, #fde68a 100%); }
  body.sky-night {
    background: radial-gradient(circle at 20% 15%, rgba(255,255,255,0.22) 1px, transparent 1.5px),
                radial-gradient(circle at 75% 10%, rgba(255,255,255,0.25) 1.5px, transparent 2px),
                radial-gradient(circle at 45% 25%, rgba(255,255,255,0.18) 1px, transparent 1.5px),
                linear-gradient(180deg, #0b1120 0%, #1e1b4b 55%, #312e81 100%);
    background-size: 160px 160px, 210px 210px, 130px 130px, 100% 100%;
  }
  .wrap { max-width: 860px; margin: 0 auto; position: relative; z-index: 2; }
  .top { display: flex; justify-content: space-between; align-items: center; margin-bottom: 14px; flex-wrap: wrap; gap: 10px; }
  .title { font-size: 1.85rem; font-weight: 900; margin: 0; color: #fff; text-shadow: 0 2px 8px rgba(15,23,42,0.35); }
  .nav { display: flex; gap: 8px; align-items: center; }
  .nav a, .nav button {
    background: rgba(255,255,255,0.94); color: #0369a1; border: 0; border-radius: 999px;
    padding: 8px 14px; font-size: 0.9rem; font-weight: 800; cursor: pointer; text-decoration: none;
    box-shadow: 0 3px 10px rgba(15,23,42,0.15);
  }
  .card {
    background: #ffffff;
    border-radius: 22px;
    padding: 20px;
    margin-bottom: 16px;
    box-shadow: 0 8px 24px rgba(15,23,42,0.18);
    border: 3px solid #bae6fd;
  }
  .dad-bubble {
    display: none;
    background: linear-gradient(135deg, #fdf2f8 0%, #fce7f3 100%);
    border: 3px solid #f472b6;
    border-radius: 22px;
    padding: 16px 20px;
    margin-bottom: 16px;
    color: #831843;
    box-shadow: 0 6px 18px rgba(244,114,182,0.22);
  }
  .dad-bubble-hdr { font-size: 0.85rem; font-weight: 900; text-transform: uppercase; letter-spacing: .04em; color: #be185d; margin-bottom: 4px; }
  .dad-bubble-txt { font-size: 1.2rem; font-weight: 800; }
  .big-status { text-align: center; }
  .big-emoji { font-size: 3.4rem; line-height: 1; margin-bottom: 8px; }
  .big-headline { font-size: 1.65rem; font-weight: 900; color: #0c4a6e; margin: 0 0 8px; }
  .big-sub { font-size: 1.05rem; color: #334155; margin: 0 0 12px; font-weight: 600; }
  .tz-pill { display: inline-block; background: #e0f2fe; color: #0369a1; border-radius: 999px; padding: 4px 12px; font-size: 0.84rem; font-weight: 800; margin-bottom: 12px; }
  .sleeps-box {
    background: linear-gradient(135deg, #fef08a 0%, #fde047 100%);
    border: 3px solid #facc15;
    border-radius: 18px;
    padding: 13px 18px;
    display: inline-block;
    font-size: 1.15rem;
    font-weight: 900;
    color: #713f12;
    box-shadow: 0 4px 12px rgba(234,179,8,0.25);
  }
  .sleeps-box.home { background: linear-gradient(135deg, #bbf7d0 0%, #86efac 100%); border-color: #4ade80; color: #14532d; }
  .progress-box { display: none; margin-top: 16px; background: #f0f9ff; border: 2px solid #7dd3fc; border-radius: 16px; padding: 14px; }
  .progress-labels { display: flex; justify-content: space-between; font-weight: 900; font-size: 0.9rem; color: #0369a1; margin-bottom: 8px; }
  .progress-track { position: relative; height: 14px; background: #bae6fd; border-radius: 999px; margin: 12px 0; }
  .progress-fill { height: 100%; background: linear-gradient(90deg, #0284c7, #38bdf8); border-radius: 999px; transition: width 0.5s ease; }
  .progress-plane { position: absolute; top: 50%; transform: translate(-50%, -50%); font-size: 1.55rem; transition: left 0.5s ease; }
  .sky-stats { display: none; grid-template-columns: 1fr 1fr; gap: 10px; margin-top: 12px; }
  .sky-stat { background: #f0f9ff; border: 2px solid #7dd3fc; border-radius: 14px; padding: 10px; font-weight: 800; color: #0369a1; font-size: 0.95rem; }
  .wave-row { margin-top: 14px; display: flex; justify-content: center; gap: 10px; align-items: center; flex-wrap: wrap; }
  .wave-btn {
    background: linear-gradient(135deg, #f97316 0%, #ec4899 100%);
    color: #fff; border: 0; border-radius: 999px; padding: 10px 20px;
    font-size: 1rem; font-weight: 900; cursor: pointer;
    box-shadow: 0 5px 15px rgba(236,72,153,0.35);
    transition: transform 0.1s ease;
  }
  .wave-btn:active { transform: scale(0.95); }
  .weather-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; margin-bottom: 16px; }
  .w-card {
    background: #fff; border-radius: 20px; padding: 14px 16px;
    border: 3px solid #7dd3fc; box-shadow: 0 6px 18px rgba(15,23,42,0.12);
    display: flex; align-items: center; gap: 12px;
  }
  .w-emoji { font-size: 2.3rem; line-height: 1; }
  .w-city { font-size: 0.82rem; font-weight: 900; color: #0369a1; text-transform: uppercase; }
  .w-temp { font-size: 1.35rem; font-weight: 900; color: #0f172a; }
  .w-desc { font-size: 0.86rem; font-weight: 700; color: #475569; }
  .map-wrap { margin-bottom: 16px; }
  .map-bar { display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px; gap: 8px; flex-wrap: wrap; }
  .map-title { font-size: 1.15rem; font-weight: 900; color: #fff; text-shadow: 0 2px 5px rgba(15,23,42,0.4); }
  .fs-btn { background: #0284c7; color: #fff; border: 0; border-radius: 999px; padding: 7px 14px; font-size: 0.9rem; font-weight: 800; cursor: pointer; box-shadow: 0 3px 10px rgba(15,23,42,0.2); }
  #map { height: 340px; border-radius: 20px; border: 3px solid #7dd3fc; box-shadow: 0 8px 24px rgba(15,23,42,0.2); }
  .map-wrap.fullscreen { position: fixed; inset: 0; z-index: 9999; margin: 0; background: #e0f2fe; display: flex; flex-direction: column; }
  .map-wrap.fullscreen .map-bar { padding: 10px 14px; margin: 0; background: #fff; border-bottom: 2px solid #bae6fd; }
  .map-wrap.fullscreen .map-title { color: #0c4a6e; text-shadow: none; }
  .map-wrap.fullscreen #map { flex: 1; height: auto !important; border-radius: 0; border: 0; }
  .style-picker { display: none; gap: 6px; flex-wrap: wrap; }
  .map-wrap.fullscreen .style-picker { display: flex; }
  .style-btn { background: #e0f2fe; color: #0369a1; border: 2px solid #7dd3fc; border-radius: 999px; padding: 5px 12px; font-size: 0.85rem; font-weight: 800; cursor: pointer; }
  .style-btn.active { background: #0284c7; color: #fff; border-color: #0284c7; }
  .stops-title { font-size: 1.2rem; font-weight: 900; color: #0c4a6e; margin: 0 0 12px; }
  .stop { display: flex; align-items: center; justify-content: space-between; padding: 12px 14px; border-radius: 14px; margin-bottom: 8px; background: #f8fafc; border: 2px solid #e2e8f0; font-size: 1rem; font-weight: 700; gap: 10px; }
  .stop.done { background: #f0fdf4; border-color: #86efac; color: #166534; }
  .stop.active { background: #e0f2fe; border-color: #38bdf8; color: #0c4a6e; }
  .stop-sub { font-size: 0.84rem; font-weight: 600; color: #64748b; }
  .pass-grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 10px; margin-bottom: 12px; text-align: center; }
  .pass-box { background: #f0fdf4; border: 2px solid #86efac; border-radius: 14px; padding: 10px; }
  .pass-num { font-size: 1.4rem; font-weight: 900; color: #15803d; }
  .pass-lbl { font-size: 0.78rem; font-weight: 800; color: #166534; }
  a.pass-link { display: block; text-decoration: none; cursor: pointer; transition: transform 0.14s, box-shadow 0.14s, border-color 0.14s; }
  a.pass-link:hover { transform: translateY(-2px); box-shadow: 0 6px 14px rgba(22,163,74,0.18); border-color: #22c55e; }
  a.pass-link:active { transform: scale(0.97); }
  .pass-tap { font-size: 0.72rem; font-weight: 800; color: #16a34a; margin-top: 3px; }
  .stamps { display: flex; flex-wrap: wrap; gap: 6px; }
  .stamp { background: #dcfce7; color: #166534; border: 2px dashed #4ade80; border-radius: 10px; padding: 4px 9px; font-size: 0.82rem; font-weight: 900; }
  .fun-fact {
    background: linear-gradient(135deg, #ede9fe 0%, #ddd6fe 100%);
    border: 3px solid #c4b5fd; color: #4c1d95; border-radius: 20px;
    padding: 15px 18px; font-size: 0.98rem; font-weight: 700; text-align: center;
    cursor: pointer; user-select: none;
  }
  .confetti { position: fixed; pointer-events: none; z-index: 10000; font-size: 1.8rem; animation: flyup 1.4s ease-out forwards; }
  @keyframes flyup {
    0% { opacity: 1; transform: translate(0, 0) scale(0.8) rotate(0deg); }
    100% { opacity: 0; transform: translate(var(--dx), -180px) scale(1.35) rotate(var(--rot)); }
  }
  @media (max-width: 600px) {
    .big-headline { font-size: 1.38rem; }
    .weather-grid, .sky-stats { grid-template-columns: 1fr; }
    .pass-grid { grid-template-columns: 1fr 1fr 1fr; }
    #map { height: 290px; }
  }
</style>
</head>
<body class="sky-day">
<div class="wrap">
  <div class="top">
    <h1 class="title">✈️ Where's Dad?</h1>
    <div class="nav">
      <button id="btnRef" onclick="load(true)">🔄 Refresh</button>
      <a href="/parent">Parent View</a>
    </div>
  </div>

  <div id="dadBubble" class="dad-bubble">
    <div class="dad-bubble-hdr">💬 Note from Dad!</div>
    <div id="dadBubbleTxt" class="dad-bubble-txt"></div>
  </div>

  <div class="card big-status">
    <div id="bigEmoji" class="big-emoji">✈️</div>
    <h2 id="bigHeadline" class="big-headline">Finding Dad...</h2>
    <p id="bigSub" class="big-sub"></p>
    <div id="tzPill" class="tz-pill">🕒 Checking Dad's clock...</div><br/>
    <div id="sleepsBox" class="sleeps-box">Checking countdown...</div>

    <div id="progressBox" class="progress-box">
      <div class="progress-labels">
        <span id="progOrg">Origin</span>
        <span id="progMid">Flying!</span>
        <span id="progDst">Dest</span>
      </div>
      <div class="progress-track">
        <div id="progFill" class="progress-fill" style="width:50%;"></div>
        <div id="progPlane" class="progress-plane" style="left:50%;">✈️</div>
      </div>
    </div>

    <div id="skyStats" class="sky-stats">
      <div id="statAlt" class="sky-stat"></div>
      <div id="statSpd" class="sky-stat"></div>
    </div>

    <div class="wave-row">
      <button class="wave-btn" onclick="waveToDad(event)">👋 Wave to Dad!</button>
      <span id="waveCount" style="font-weight:800;color:#be185d;font-size:0.9rem;"></span>
    </div>
  </div>

  <div id="weatherGrid" class="weather-grid" style="display:none;">
    <div class="w-card">
      <div id="wDadEmoji" class="w-emoji">☀️</div>
      <div>
        <div id="wDadCity" class="w-city">Where Dad Is</div>
        <div id="wDadTemp" class="w-temp">--°F</div>
        <div id="wDadDesc" class="w-desc">...</div>
      </div>
    </div>
    <div id="wHereCard" class="w-card" onclick="refreshDeviceWeather(true)" style="cursor:pointer;" title="Tap to use your device location">
      <div id="wHomeEmoji" class="w-emoji">🏡</div>
      <div>
        <div id="wHereCity" class="w-city">At Home</div>
        <div id="wHomeTemp" class="w-temp">--°F</div>
        <div id="wHomeDesc" class="w-desc">...</div>
        <div id="wHereHint" style="font-size:0.72rem;font-weight:800;color:#0284c7;margin-top:2px;">📍 Tap to use my location</div>
      </div>
    </div>
  </div>

  <div id="mapWrap" class="map-wrap">
    <div class="map-bar">
      <div class="map-title">🗺️ Dad's Adventure Map</div>
      <div class="style-picker">
        <button class="style-btn active" data-style="standard" onclick="setMapStyle('standard')">Standard</button>
        <button class="style-btn" data-style="satellite" onclick="setMapStyle('satellite')">Satellite</button>
        <button class="style-btn" data-style="light" onclick="setMapStyle('light')">Light</button>
        <button class="style-btn" data-style="dark" onclick="setMapStyle('dark')">Dark</button>
      </div>
      <button id="fsBtn" class="fs-btn" onclick="toggleFullscreen()">⛶ Full-Screen Map</button>
    </div>
    <div id="map"></div>
  </div>

  <div id="cityFactsCard" class="card" style="display:none;background:linear-gradient(135deg,#fff7ed 0%,#ffedd5 100%);border-color:#fdba74;">
    <h3 class="stops-title" style="color:#9a3412;">🌍 Cool Facts About Dad's Cities!</h3>
    <div id="cityFactsList"></div>
  </div>

  <div class="card">
    <h3 class="stops-title">🧭 Dad's Flying Stops</h3>
    <div id="stopsList">Loading...</div>
  </div>

  <div id="passportCard" class="card" style="display:none;border-color:#86efac;">
    <h3 class="stops-title" style="color:#15803d;">🏆 Dad's Explorer Passport</h3>
    <div class="pass-grid">
      <div class="pass-box"><div id="pMiles" class="pass-num">0</div><div class="pass-lbl">Miles Flown</div></div>
      <a href="/cities" class="pass-box pass-link"><div id="pCities" class="pass-num">0</div><div class="pass-lbl">Cities Visited</div><div class="pass-tap">Tap to view ▸</div></a>
      <a href="/states" class="pass-box pass-link"><div id="pStates" class="pass-num">0</div><div class="pass-lbl">States Visited</div><div class="pass-tap">Tap to view ▸</div></a>
    </div>
    <div id="pMoon" style="font-weight:800;color:#166534;font-size:0.95rem;margin-bottom:10px;text-align:center;"></div>
    <div id="pStamps" class="stamps"></div>
  </div>

  <div id="funFact" class="fun-fact" onclick="nextFact()">
    <div id="funFactText"></div>
    <div style="font-size:0.78rem;opacity:0.75;margin-top:6px;">👆 Tap for another fun fact!</div>
  </div>
</div>

<script>
const FACTS = [
  "✈️ Dad's Boeing 717 cruises at about 500 miles per hour — 7 times faster than a car on the highway!",
  "☁️ Airplanes cruise around 30,000 feet high — even higher than Mount Everest, the tallest mountain on Earth!",
  "🌍 At cruising speed, Dad can fly across an entire state in about 30 minutes!",
  "🛫 A Boeing 717 has two big Rolls-Royce jet engines mounted on the back near the tail!",
  "🎧 Pilots talk to Air Traffic Control the whole flight so every plane stays safely spaced in the sky!",
  "🌡️ Even in the middle of summer, the air outside Dad's plane at cruising altitude is around -60°F — colder than the North Pole!",
  "🍑 Dad's home airport in Atlanta (ATL) is the busiest airport in the entire world!",
  "💡 The green light is always on the airplane's right wing, and the red light is always on the left wing — just like ships at sea!",
  "☁️ Clouds look fluffy like cotton balls, but a single big puffy cumulus cloud can weigh over 1 million pounds!",
  "⚡ Airplanes are built like flying metal shields — if lightning ever touches a plane, it safely flows right around the outside!",
  "🛞 Airplane tires are filled with nitrogen gas (not regular air) and can handle landing at 150 mph without popping!",
  "🧭 Runway numbers tell pilots which compass direction they're pointing — Runway 27 points West (270 degrees)!",
  "🌅 Pilots get to see sunrises and sunsets above the clouds — even on rainy days, it's always sunny above the clouds!",
  "🦅 A Boeing 717's wingspan is 93 feet wide — longer than two school buses parked end-to-end!",
  "🚀 Before takeoff, pilots run through a careful checklist every single time, just like astronauts before a rocket launch!",
  "🌬️ High in the sky there are giant rivers of fast wind called the Jet Stream — flying with it gives Dad a turbo boost!",
  "🛰️ Modern airliners use GPS satellites in space AND ground radio beacons to navigate with pinpoint accuracy!",
  "🛫 When an airplane takes off, it always likes to fly INTO the wind — wind rushing over the wings gives it extra lift!",
  "❄️ The white streaks airplanes leave in the sky are called contrails — tiny ice crystals made from warm engine exhaust meeting freezing air!",
  "🪑 A Boeing 717 can carry about 110 passengers at once — that's about 4 full school classrooms!",
  "🔊 The T-shaped tail on Dad's Boeing 717 keeps the tail fins high above the jet engines so it flies super smoothly!",
  "🌧️ Airplanes have built-in weather radar in their nose cone so pilots can spot storms miles ahead and steer right around them!",
  "⛽ Jet fuel is stored right inside the airplane's wings — that helps keep the plane balanced like a seesaw!",
  "🛬 After touching down, Dad's engines open special doors called thrust reversers that blow air forward to help slow the plane down!",
  "🌙 At night, airport runways light up with thousands of colorful guide lights — white along the edges, green at the start, and red at the end!",
  "📏 Pilots measure speed in knots (nautical miles per hour) and height in feet — 1 knot is about 1.15 miles per hour!",
  "🐦 The highest-flying bird ever recorded was a vulture at 37,000 feet — right at airplane cruising altitude!",
  "⏱️ A commercial jet takes off or lands somewhere in the world almost every single second of the day!",
  "🗺️ Airplanes fly curved paths on flat maps because the Earth is a giant sphere — curved 'great circle' routes are actually the shortest!",
  "👨‍✈️ Both pilots in the cockpit work as a team, checking each other's instruments, radio calls, and checklists on every flight!"
];
let factIdx = Math.floor(Math.random() * FACTS.length);
function showFact() { document.getElementById('funFactText').textContent = '⭐ Fun Pilot Fact: ' + FACTS[factIdx]; }
function nextFact() { factIdx = (factIdx + 1) % FACTS.length; showFact(); }
showFact();

let waves = 0;
function renderWaveCount() {
  const el = document.getElementById('waveCount');
  if (!el) return;
  el.textContent = waves > 0 ? `Sent ${waves} wave${waves === 1 ? '' : 's'} to Dad! 💙` : '';
}
function waveToDad(ev) {
  waves++;
  renderWaveCount();
  fetch('/api/wave', { method: 'POST' })
    .then(r => r.ok ? r.json() : null)
    .then(w => { if (w && typeof w.count === 'number') { waves = w.count; renderWaveCount(); } })
    .catch(() => {});
  const icons = ['👋', '✈️', '⭐', '💙', '🎉', '☁️'];
  const x0 = ev.clientX || window.innerWidth / 2;
  const y0 = ev.clientY || window.innerHeight / 2;
  for (let i = 0; i < 12; i++) {
    const el = document.createElement('div');
    el.className = 'confetti';
    el.textContent = icons[i % icons.length];
    el.style.left = (x0 + (Math.random() - 0.5) * 80) + 'px';
    el.style.top = (y0 + (Math.random() - 0.5) * 20) + 'px';
    el.style.setProperty('--dx', ((Math.random() - 0.5) * 220) + 'px');
    el.style.setProperty('--rot', ((Math.random() - 0.5) * 90) + 'deg');
    document.body.appendChild(el);
    setTimeout(() => el.remove(), 1450);
  }
}

let map = L.map('map', { zoomControl: true }).setView([35.5, -84.5], 5);
const TILE_LAYERS = {
  standard: L.tileLayer('/tiles/standard/{z}/{x}/{y}.png', { maxZoom: 18, attribution: '&copy; OpenStreetMap &copy; CARTO' }),
  satellite: L.tileLayer('/tiles/satellite/{z}/{x}/{y}.png', { maxZoom: 18, attribution: '&copy; Esri World Imagery' }),
  light: L.tileLayer('/tiles/light/{z}/{x}/{y}.png', { maxZoom: 18, attribution: '&copy; OpenStreetMap &copy; CARTO' }),
  dark: L.tileLayer('/tiles/dark/{z}/{x}/{y}.png', { maxZoom: 18, attribution: '&copy; OpenStreetMap &copy; CARTO' })
};
let activeTileLayer = TILE_LAYERS.standard.addTo(map);
let layerGroup = L.layerGroup().addTo(map);
let isFullscreen = false;
let lastBounds = null;

function setMapStyle(style) {
  if (!TILE_LAYERS[style]) return;
  if (activeTileLayer) map.removeLayer(activeTileLayer);
  activeTileLayer = TILE_LAYERS[style].addTo(map);
  document.querySelectorAll('.style-btn').forEach(b => b.classList.toggle('active', b.dataset.style === style));
}

function toggleFullscreen() {
  const wrap = document.getElementById('mapWrap');
  const btn = document.getElementById('fsBtn');
  isFullscreen = !isFullscreen;
  wrap.classList.toggle('fullscreen', isFullscreen);
  document.body.style.overflow = isFullscreen ? 'hidden' : '';
  btn.textContent = isFullscreen ? '✕ Back' : '⛶ Full-Screen Map';
  if (isFullscreen) setMapStyle('standard');
  setTimeout(() => {
    map.invalidateSize();
    if (lastBounds && lastBounds.length > 0) map.fitBounds(lastBounds, { padding: [40, 40], maxZoom: 9 });
  }, 120);
}

document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && isFullscreen) toggleFullscreen(); });

function shortCity(city) { return (city || '').replace(/ \(.*?\)/g, ''); }

async function load(force=false) {
  if (force) refreshDeviceWeather(true);
  const btn = document.getElementById('btnRef');
  btn.disabled = true;
  try {
    const r = await fetch('/api/status' + (force ? '?refresh=1' : ''));
    const d = await r.json();
    isFlying = (d.status_mode === 'flying');

    // #2 Sky theme tied strictly to Dad's current time zone!
    document.body.className = 'sky-' + (d.dad_sky_phase || 'day');
    const skyLabel = d.dad_sky_phase === 'night' ? '🌙 Nighttime' : (d.dad_sky_phase === 'sunset' ? '🌅 Sunset' : '☀️ Daytime');
    document.getElementById('tzPill').textContent = `${skyLabel} where Dad is • ${d.dad_local_time}`;

    // Sync persisted wave count
    if (d.waves && typeof d.waves.count === 'number') {
      waves = d.waves.count;
      renderWaveCount();
    }

    // #5 Note from Dad speech bubble
    const bub = document.getElementById('dadBubble');
    if (d.dad_note && d.dad_note.text) {
      document.getElementById('dadBubbleTxt').textContent = `"${d.dad_note.text}"`;
      bub.style.display = 'block';
    } else {
      bub.style.display = 'none';
    }

    const emoji = document.getElementById('bigEmoji');
    const head = document.getElementById('bigHeadline');
    const sub = document.getElementById('bigSub');
    const sleeps = document.getElementById('sleepsBox');
    const sky = document.getElementById('skyStats');
    const prog = document.getElementById('progressBox');
    sky.style.display = 'none';
    prog.style.display = 'none';

    if (d.status_mode === 'inflight' && d.active_leg) {
      emoji.textContent = '✈️☁️';
      head.textContent = `Dad is FLYING to ${shortCity(d.active_leg.dest_city)}!`;
      sub.textContent = `He took off from ${shortCity(d.active_leg.origin_city)} and lands around ${d.active_leg.arr_time_home}!`;
      if (d.flight_progress) {
        prog.style.display = 'block';
        document.getElementById('progOrg').textContent = shortCity(d.flight_progress.origin_city).split(',')[0];
        document.getElementById('progDst').textContent = shortCity(d.flight_progress.dest_city).split(',')[0];
        document.getElementById('progMid').textContent = `${d.flight_progress.pct}% there (~${d.flight_progress.mins_left} min left!)`;
        document.getElementById('progFill').style.width = d.flight_progress.pct + '%';
        document.getElementById('progPlane').style.left = d.flight_progress.pct + '%';
      }
      if (d.live_adsb && (d.live_adsb.alt_ft || d.live_adsb.gs_kt)) {
        const mph = d.live_adsb.gs_kt ? Math.round(d.live_adsb.gs_kt * 1.15078) : null;
        document.getElementById('statAlt').textContent = d.live_adsb.alt_ft
          ? `☁️ Height: ${Number(d.live_adsb.alt_ft).toLocaleString()} feet up!`
          : '☁️ Flying high in the clouds!';
        document.getElementById('statSpd').textContent = mph ? `💨 Speed: ${mph} mph!` : '💨 Zooming across the sky!';
        sky.style.display = 'grid';
      }
    } else if (d.status_mode === 'layover') {
      emoji.textContent = d.dad_sleeping ? '🌙😴' : '🏨🧳';
      head.textContent = d.dad_sleeping
        ? `Shh... Dad is sleeping in ${shortCity(d.current_city)}!`
        : `Dad is resting in ${shortCity(d.current_city)}!`;
      sub.textContent = d.next_leg
        ? `Next he flies to ${shortCity(d.next_leg.dest_city)} (${d.next_leg.dep_home})!`
        : 'Taking a break before heading home!';
    } else if (d.status_mode === 'airport') {
      emoji.textContent = '🛫🧳';
      head.textContent = `Dad is at the airport in ${shortCity(d.current_city)}!`;
      sub.textContent = d.next_leg
        ? `Getting ready to fly to ${shortCity(d.next_leg.dest_city)} at ${d.next_leg.dep_time_home}!`
        : 'Getting ready for his next flight!';
    } else {
      emoji.textContent = '🏡🎉';
      head.textContent = 'Dad is HOME!';
      sub.textContent = d.next_leg
        ? `His next trip starts ${d.next_leg.dep_home} to ${shortCity(d.next_leg.dest_city)}.`
        : 'Enjoy time with Dad!';
    }

    if (d.status_mode === 'home') {
      sleeps.className = 'sleeps-box home';
      sleeps.textContent = '🎉 Dad is HOME right now! 🎉';
    } else {
      sleeps.className = 'sleeps-box';
      const s = d.sleeps_until_home || 0;
      const eta = d.home_eta.split('(')[0].trim();
      sleeps.textContent = s === 0
        ? `🎉 Dad comes home TODAY! (${eta})`
        : (s === 1 ? `🌙 Just 1 sleep until Dad's home! (${eta})` : `🌙 ${s} sleeps until Dad's home! (${eta})`);
    }

    // #1 Live Weather: Dad's City vs Device Location (fallback: Home)
    lastHomeWeather = d.weather_home || null;
    if (d.home_city) homeCityShort = d.home_city.split(',')[0].trim();
    if (d.weather_dad && (deviceWeather || d.weather_home)) {
      document.getElementById('weatherGrid').style.display = 'grid';
      document.getElementById('wDadEmoji').textContent = d.weather_dad.emoji;
      document.getElementById('wDadCity').textContent = d.status_mode === 'home' ? 'Where Dad Is (Home)' : `Where Dad Is (${shortCity(d.current_city)})`;
      document.getElementById('wDadTemp').textContent = `${d.weather_dad.temp_f}°F`;
      document.getElementById('wDadDesc').textContent = d.weather_dad.desc;
      applyHereWeather();
    }

    // Map
    layerGroup.clearLayers();
    let bounds = [];
    (d.map_legs || []).forEach(leg => {
      if (leg.origin_lat != null && leg.dest_lat != null) {
        const color = leg.state === 'active' ? '#0284c7' : (leg.state === 'done' ? '#16a34a' : '#f97316');
        const dash = leg.state === 'done' ? null : '8,8';
        L.polyline([[leg.origin_lat, leg.origin_lon], [leg.dest_lat, leg.dest_lon]], { color, weight: leg.state === 'active' ? 5 : 3.5, dashArray: dash, opacity: 0.9 }).addTo(layerGroup);
        bounds.push([leg.origin_lat, leg.origin_lon], [leg.dest_lat, leg.dest_lon]);
      }
    });

    (d.map_airports || []).forEach(a => {
      if (a.lat == null) return;
      const isHome = a.iata === 'ATL';
      const isHere = (d.status_mode !== 'inflight' && a.iata === d.current_iata);
      const em = isHere ? '⭐' : (isHome ? '🏡' : '📍');
      const icon = L.divIcon({
        html: `<div style="font-size:${isHere ? 28 : 22}px;line-height:1;filter:drop-shadow(0 2px 3px rgba(0,0,0,0.35));">${em}</div>`,
        className: '', iconSize: [28, 28], iconAnchor: [14, 14]
      });
      const label = isHere ? `Dad is here! (${shortCity(a.city)})` : (isHome ? '🏡 Home (Atlanta)' : shortCity(a.city));
      L.marker([a.lat, a.lon], { icon })
        .bindPopup(`<strong>${label}</strong>`)
        .bindTooltip(isHere ? '⭐ DAD!' : shortCity(a.city).split(',')[0], { permanent: true, direction: 'top', offset: [0, -10] })
        .addTo(layerGroup);
      bounds.push([a.lat, a.lon]);
    });

    if (d.live_adsb && d.live_adsb.lat != null) {
      const rot = d.live_adsb.track || 0;
      const planeIcon = L.divIcon({
        html: `<div style="font-size:32px;transform:rotate(${rot - 45}deg);filter:drop-shadow(0 2px 5px rgba(2,132,199,0.7));">✈️</div>`,
        className: '', iconSize: [34, 34], iconAnchor: [17, 17]
      });
      L.marker([d.live_adsb.lat, d.live_adsb.lon], { icon: planeIcon }).bindPopup('<strong>✈️ Dad\'s Plane!</strong>').addTo(layerGroup);
      bounds.push([d.live_adsb.lat, d.live_adsb.lon]);
    } else if (d.status_mode === 'home') {
      const homeIcon = L.divIcon({ html: '<div style="font-size:30px;">🏡</div>', className: '', iconSize: [30, 30], iconAnchor: [15, 15] });
      L.marker([d.current_lat, d.current_lon], { icon: homeIcon }).bindPopup('🏡 Dad is Home!').addTo(layerGroup);
      bounds.push([d.current_lat, d.current_lon]);
    }

    lastBounds = bounds;
    if (bounds.length > 0 && (!hasFitBounds || force)) { map.fitBounds(bounds, { padding: [40, 40], maxZoom: 9 }); hasFitBounds = true; }

    // City facts
    const cfCard = document.getElementById('cityFactsCard');
    const cfList = document.getElementById('cityFactsList');
    if (d.city_facts && d.city_facts.length) {
      cfCard.style.display = 'block';
      cfList.innerHTML = d.city_facts.map(cf => `
        <div style="background:#fff;border:2px solid #fed7aa;border-radius:14px;padding:11px 14px;margin-bottom:8px;">
          <div style="font-weight:900;color:#c2410c;font-size:0.95rem;margin-bottom:3px;">📍 ${shortCity(cf.city)} <span style="background:#ffedd5;color:#9a3412;padding:2px 8px;border-radius:999px;font-size:0.75rem;margin-left:4px;">${cf.role}</span></div>
          <div style="color:#334155;font-size:0.92rem;font-weight:600;line-height:1.4;">${cf.fact}</div>
        </div>
      `).join('');
    } else {
      cfCard.style.display = 'none';
    }

    // Stops list
    const stopsEl = document.getElementById('stopsList');
    if (d.map_legs && d.map_legs.length) {
      stopsEl.innerHTML = d.map_legs.map((l, idx) => {
        const isLast = idx === d.map_legs.length - 1;
        const badge = l.state === 'done' ? '✅ Done!' : (l.state === 'active' ? '✈️ Flying now!' : (isLast ? '🏡 Home flight!' : '🔜 Coming up'));
        const cls = l.state === 'done' ? 'done' : (l.state === 'active' ? 'active' : '');
        return `
          <div class="stop ${cls}">
            <div>
              <div>${shortCity(l.origin_city)} ➡️ ${shortCity(l.dest_city)}</div>
              <div class="stop-sub">${l.date_str} • ${l.dep_time_home} to ${l.arr_time_home}</div>
            </div>
            <div>${badge}</div>
          </div>
        `;
      }).join('');
    } else {
      stopsEl.innerHTML = '<div class="stop done"><div>🏡 No flights right now — Dad is home!</div><div>🎉</div></div>';
    }

    // #4 Dad's Explorer Passport
    if (d.passport && d.passport.total_miles > 0) {
      document.getElementById('passportCard').style.display = 'block';
      document.getElementById('pMiles').textContent = d.passport.total_miles.toLocaleString();
      document.getElementById('pCities').textContent = d.passport.cities_count;
      document.getElementById('pStates').textContent = d.passport.states_count;
      document.getElementById('pMoon').textContent = `🌍 That's ${d.passport.earth_laps}x around the Earth — and ${d.passport.moon_pct}% of the way to the Moon! 🚀`;
      document.getElementById('pStamps').innerHTML = (d.passport.states || []).map(st => `<a href="/states" class="stamp" style="text-decoration:none;">⭐ ${st}</a>`).join('');
    }
  } catch (e) {
    document.getElementById('bigHeadline').textContent = 'Oops! Try tapping Refresh!';
  } finally {
    btn.disabled = false;
    schedulePoll();
  }
}

let deviceWeather = null;
let deviceWeatherTs = 0;
let lastHomeWeather = null;
let homeCityShort = 'Home';

function applyHereWeather() {
  const w = deviceWeather || lastHomeWeather;
  if (!w) return;
  document.getElementById('wHomeEmoji').textContent = w.emoji;
  document.getElementById('wHereCity').textContent = deviceWeather
    ? (deviceWeather.city ? `Where You Are (${deviceWeather.city})` : 'Where You Are')
    : `At Home (${homeCityShort})`;
  document.getElementById('wHomeTemp').textContent = `${w.temp_f}°F`;
  document.getElementById('wHomeDesc').textContent = w.desc;
  const hint = document.getElementById('wHereHint');
  if (hint) {
    hint.textContent = deviceWeather ? '📍 Using your location' : '📍 Tap to use my location';
    hint.style.color = deviceWeather ? '#16a34a' : '#0284c7';
  }
}

function refreshDeviceWeather(force) {
  const hint = document.getElementById('wHereHint');
  if (!navigator.geolocation) {
    if (hint) hint.textContent = '📍 Location not supported';
    return;
  }
  if (!force && deviceWeather && (Date.now() - deviceWeatherTs) < 900000) return;
  if (force && hint) {
    hint.textContent = '📍 Finding your location...';
    hint.style.color = '#0284c7';
  }
  navigator.geolocation.getCurrentPosition(
    async (pos) => {
      try {
        const lat = pos.coords.latitude.toFixed(4);
        const lon = pos.coords.longitude.toFixed(4);
        const r = await fetch(`/api/weather?lat=${lat}&lon=${lon}`);
        if (!r.ok) return;
        const w = await r.json();
        if (w && w.temp_f !== undefined) {
          deviceWeather = w;
          deviceWeatherTs = Date.now();
          applyHereWeather();
        }
      } catch (e) {}
    },
    (err) => {
      if (hint && !deviceWeather) {
        if (err && err.code === 1) {
          hint.textContent = '📍 Location blocked (enable in browser)';
          hint.style.color = '#dc2626';
        } else {
          hint.textContent = '📍 Tap to retry location';
          hint.style.color = '#0284c7';
        }
      }
    },
    { enableHighAccuracy: false, timeout: 15000, maximumAge: 600000 }
  );
}

let hasFitBounds = false;
let isFlying = false;
let pollTimer = null;
function schedulePoll() {
  if (pollTimer) clearTimeout(pollTimer);
  pollTimer = setTimeout(() => { load(false); refreshDeviceWeather(false); }, isFlying ? 5000 : 30000);
}
load(false);
refreshDeviceWeather(false);
</script>
</body>
</html>
"""



HTML_CITIES = r"""<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Cities Dad Visited — Where's Dad?</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    font-family: 'Comic Sans MS', 'Chalkboard SE', 'Nunito', -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    min-height: 100vh; color: #1e293b; overflow-x: hidden; transition: background 0.6s ease;
    background: linear-gradient(180deg, #38bdf8 0%, #bae6fd 55%, #fef9c3 100%);
  }
  body.sky-day { background: linear-gradient(180deg, #38bdf8 0%, #bae6fd 55%, #fef9c3 100%); }
  body.sky-sunset { background: linear-gradient(180deg, #6366f1 0%, #ec4899 42%, #fb923c 78%, #fde68a 100%); }
  body.sky-night { background: linear-gradient(180deg, #0b1120 0%, #1e1b4b 55%, #312e81 100%); }
  .wrap { max-width: 820px; margin: 0 auto; padding: 18px 14px 48px; }
  .topbar { display: flex; justify-content: space-between; align-items: center; gap: 10px; margin-bottom: 16px; flex-wrap: wrap; }
  .btn {
    background: #fff; color: #0369a1; border: 3px solid #bae6fd; border-radius: 999px;
    padding: 8px 16px; font-weight: 800; font-size: 0.92rem; cursor: pointer;
    text-decoration: none; display: inline-flex; align-items: center; gap: 6px;
    box-shadow: 0 3px 0 rgba(2,132,199,0.2);
  }
  .btn:hover { background: #f0f9ff; }
  .hero {
    background: #fff; border-radius: 26px; padding: 20px; margin-bottom: 16px; text-align: center;
    border: 4px solid #7dd3fc; box-shadow: 0 10px 26px rgba(14,165,233,0.18);
  }
  .hero h1 { font-size: 1.7rem; color: #0c4a6e; margin-bottom: 4px; }
  .hero p { font-size: 0.96rem; color: #475569; font-weight: 700; }
  .city-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(230px, 1fr)); gap: 12px; }
  .city-card {
    background: #fff; border-radius: 20px; padding: 14px 16px;
    border: 3px solid #bae6fd; box-shadow: 0 6px 16px rgba(14,165,233,0.14);
    display: flex; flex-direction: column; gap: 6px;
  }
  .city-top { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
  .city-name { font-size: 1.05rem; font-weight: 900; color: #0f172a; }
  .iata-badge {
    background: #e0f2fe; color: #0369a1; border: 2px solid #7dd3fc;
    border-radius: 999px; padding: 2px 9px; font-size: 0.78rem; font-weight: 900; flex-shrink: 0;
  }
  .city-meta { font-size: 0.82rem; font-weight: 800; color: #16a34a; }
  .city-fact { font-size: 0.84rem; color: #475569; line-height: 1.38; margin-top: 2px; }
</style>
</head>
<body class="sky-day">
<div class="wrap">
  <div class="topbar">
    <a class="btn" href="/">⬅️ Back to Where's Dad?</a>
    <a class="btn" href="/states">🇺🇸 States Visited</a>
  </div>
  <div class="hero">
    <h1>🏙️ Cities Dad Has Visited</h1>
    <p id="sub">Loading Dad's explorer log...</p>
  </div>
  <div id="grid" class="city-grid"></div>
</div>
<script>
async function load() {
  try {
    const r = await fetch('/api/status');
    const d = await r.json();
    const phase = d.dad_sky_phase || 'day';
    document.body.classList.remove('sky-day', 'sky-sunset', 'sky-night');
    document.body.classList.add('sky-' + phase);
    const p = d.passport || {};
    const list = p.cities_detail || [];
    document.getElementById('sub').textContent = `${list.length} cities across ${p.states_count || 0} states (${(p.total_miles || 0).toLocaleString()} miles flown!)`;
    document.getElementById('grid').innerHTML = list.map(c => `
      <div class="city-card">
        <div class="city-top">
          <div class="city-name">✈️ ${c.city}</div>
          <span class="iata-badge">${c.iata}</span>
        </div>
        <div class="city-meta">${c.visits} ${c.visits === 1 ? 'visit' : 'visits'}</div>
        ${c.fact ? `<div class="city-fact">${c.fact}</div>` : ''}
      </div>
    `).join('');
  } catch (e) {
    document.getElementById('sub').textContent = 'Oops! Could not load cities right now.';
  }
}
load();
</script>
</body>
</html>
"""

HTML_STATES = r"""<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>States Dad Visited — Where's Dad?</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    font-family: 'Comic Sans MS', 'Chalkboard SE', 'Nunito', -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    min-height: 100vh; color: #1e293b; overflow-x: hidden; transition: background 0.6s ease;
    background: linear-gradient(180deg, #38bdf8 0%, #bae6fd 55%, #fef9c3 100%);
  }
  body.sky-day { background: linear-gradient(180deg, #38bdf8 0%, #bae6fd 55%, #fef9c3 100%); }
  body.sky-sunset { background: linear-gradient(180deg, #6366f1 0%, #ec4899 42%, #fb923c 78%, #fde68a 100%); }
  body.sky-night { background: linear-gradient(180deg, #0b1120 0%, #1e1b4b 55%, #312e81 100%); }
  .wrap { max-width: 820px; margin: 0 auto; padding: 18px 14px 48px; }
  .topbar { display: flex; justify-content: space-between; align-items: center; gap: 10px; margin-bottom: 16px; flex-wrap: wrap; }
  .btn {
    background: #fff; color: #0369a1; border: 3px solid #bae6fd; border-radius: 999px;
    padding: 8px 16px; font-weight: 800; font-size: 0.92rem; cursor: pointer;
    text-decoration: none; display: inline-flex; align-items: center; gap: 6px;
    box-shadow: 0 3px 0 rgba(2,132,199,0.2);
  }
  .btn:hover { background: #f0f9ff; }
  .hero {
    background: #fff; border-radius: 26px; padding: 20px; margin-bottom: 16px; text-align: center;
    border: 4px solid #86efac; box-shadow: 0 10px 26px rgba(22,163,74,0.16);
  }
  .hero h1 { font-size: 1.7rem; color: #15803d; margin-bottom: 4px; }
  .hero p { font-size: 0.96rem; color: #475569; font-weight: 700; margin-bottom: 10px; }
  .prog-track { height: 14px; background: #dcfce7; border-radius: 999px; overflow: hidden; max-width: 360px; margin: 0 auto; border: 2px solid #86efac; }
  .prog-fill { height: 100%; background: linear-gradient(90deg, #22c55e, #0ea5e9); border-radius: 999px; width: 0%; transition: width 0.5s ease; }
  .state-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(132px, 1fr)); gap: 12px; }
  .state-card {
    background: #fff; border-radius: 20px; padding: 14px 10px 12px; text-align: center;
    border: 3px solid #bbf7d0; box-shadow: 0 6px 16px rgba(22,163,74,0.13);
    display: flex; flex-direction: column; align-items: center; gap: 8px;
    cursor: pointer; transition: transform 0.14s, box-shadow 0.14s, border-color 0.14s;
    font-family: inherit;
  }
  .state-card:hover { transform: translateY(-3px); box-shadow: 0 10px 20px rgba(22,163,74,0.22); border-color: #22c55e; }
  .state-card:active { transform: scale(0.96); }
  .flag-wrap {
    width: 78px; height: 50px; border-radius: 8px; overflow: hidden;
    border: 2px solid #e2e8f0; box-shadow: 0 2px 6px rgba(15,23,42,0.12);
    background: #f8fafc; display: flex; align-items: center; justify-content: center;
  }
  .flag-wrap img { width: 100%; height: 100%; object-fit: cover; display: block; }
  .flag-fallback { font-weight: 900; color: #0369a1; font-size: 1rem; }
  .state-name { font-size: 0.96rem; font-weight: 900; color: #0f172a; line-height: 1.2; }
  .state-sub { font-size: 0.76rem; font-weight: 800; color: #16a34a; }

  .modal-bg {
    position: fixed; inset: 0; background: rgba(15,23,42,0.58); z-index: 1000;
    display: none; align-items: center; justify-content: center; padding: 16px;
    backdrop-filter: blur(3px);
  }
  .modal-bg.open { display: flex; }
  .modal-box {
    background: #fff; border-radius: 26px; width: 100%; max-width: 480px; max-height: 84vh;
    overflow-y: auto; padding: 20px; border: 4px solid #7dd3fc;
    box-shadow: 0 20px 45px rgba(15,23,42,0.32); position: relative;
  }
  .modal-head { display: flex; align-items: center; gap: 12px; margin-bottom: 14px; padding-right: 36px; }
  .modal-flag {
    width: 64px; height: 42px; border-radius: 8px; overflow: hidden; flex-shrink: 0;
    border: 2px solid #e2e8f0; box-shadow: 0 2px 6px rgba(15,23,42,0.12);
    background: #f8fafc; display: flex; align-items: center; justify-content: center;
  }
  .modal-flag img { width: 100%; height: 100%; object-fit: cover; display: block; }
  .modal-title { font-size: 1.35rem; font-weight: 900; color: #0c4a6e; line-height: 1.15; }
  .modal-sub { font-size: 0.85rem; font-weight: 700; color: #64748b; margin-top: 2px; }
  .modal-close {
    position: absolute; top: 14px; right: 14px; width: 34px; height: 34px;
    border-radius: 999px; border: 2px solid #cbd5e1; background: #f8fafc;
    color: #334155; font-size: 1.05rem; font-weight: 900; cursor: pointer;
    display: flex; align-items: center; justify-content: center;
  }
  .modal-close:hover { background: #e2e8f0; }
  .modal-list { display: flex; flex-direction: column; gap: 10px; }
  .modal-city {
    background: #f0f9ff; border: 2px solid #bae6fd; border-radius: 16px; padding: 12px 14px;
  }
  .modal-city-top { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
  .modal-city-name { font-size: 1.02rem; font-weight: 900; color: #0f172a; }
  .iata-badge {
    background: #fff; color: #0369a1; border: 2px solid #7dd3fc;
    border-radius: 999px; padding: 2px 9px; font-size: 0.76rem; font-weight: 900; flex-shrink: 0;
  }
  .modal-city-meta { font-size: 0.8rem; font-weight: 800; color: #16a34a; margin-top: 3px; }
  .modal-city-fact { font-size: 0.84rem; color: #475569; line-height: 1.38; margin-top: 6px; }
</style>
</head>
<body class="sky-day">
<div class="wrap">
  <div class="topbar">
    <a class="btn" href="/">⬅️ Back to Where's Dad?</a>
    <a class="btn" href="/cities">🏙️ Cities Visited</a>
  </div>
  <div class="hero">
    <h1>🇺🇸 States Dad Has Visited</h1>
    <p id="sub">Loading Dad's state flags...</p>
    <div class="prog-track"><div id="progFill" class="prog-fill"></div></div>
  </div>
  <div id="grid" class="state-grid"></div>
</div>

<div id="modalBg" class="modal-bg" onclick="if (event.target === this) closeStateModal()">
  <div class="modal-box" role="dialog" aria-modal="true">
    <button class="modal-close" onclick="closeStateModal()" aria-label="Close">✕</button>
    <div class="modal-head">
      <div id="mFlag" class="modal-flag"></div>
      <div>
        <div id="mTitle" class="modal-title"></div>
        <div id="mSub" class="modal-sub"></div>
      </div>
    </div>
    <div id="mList" class="modal-list"></div>
  </div>
</div>

<script>
let allStates = [];
let allCities = [];

function openStateModal(code) {
  const st = allStates.find(s => s.code === code);
  if (!st) return;
  const lc = st.code.toLowerCase();
  document.getElementById('mFlag').innerHTML =
    `<img src="https://flagcdn.com/w160/us-${lc}.png" alt="${st.name} flag" onerror="this.parentElement.innerHTML='<span class=flag-fallback>${st.code}</span>'">`;
  document.getElementById('mTitle').textContent = st.name;
  document.getElementById('mSub').textContent =
    `${st.cities_count} ${st.cities_count === 1 ? 'city' : 'cities'} visited • ${st.visits} ${st.visits === 1 ? 'flight visit' : 'flight visits'}`;
  const cities = allCities.filter(c => c.state === code);
  document.getElementById('mList').innerHTML = cities.map(c => `
    <div class="modal-city">
      <div class="modal-city-top">
        <div class="modal-city-name">✈️ ${c.city}</div>
        <span class="iata-badge">${c.iata}</span>
      </div>
      <div class="modal-city-meta">${c.visits} ${c.visits === 1 ? 'visit' : 'visits'}</div>
      ${c.fact ? `<div class="modal-city-fact">${c.fact}</div>` : ''}
    </div>
  `).join('');
  document.getElementById('modalBg').classList.add('open');
}

function closeStateModal() {
  document.getElementById('modalBg').classList.remove('open');
}

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') closeStateModal();
});

async function load() {
  try {
    const r = await fetch('/api/status');
    const d = await r.json();
    const phase = d.dad_sky_phase || 'day';
    document.body.classList.remove('sky-day', 'sky-sunset', 'sky-night');
    document.body.classList.add('sky-' + phase);
    const p = d.passport || {};
    allStates = p.states_detail || [];
    allCities = p.cities_detail || [];
    const usCount = allStates.filter(s => s.code !== 'DC').length;
    document.getElementById('sub').textContent = `${allStates.length} of 50 US states explored — tap any state!`;
    document.getElementById('progFill').style.width = `${Math.min(100, Math.round((usCount / 50) * 100))}%`;
    document.getElementById('grid').innerHTML = allStates.map(s => {
      const lc = s.code.toLowerCase();
      return `
        <button type="button" class="state-card" onclick="openStateModal('${s.code}')">
          <div class="flag-wrap">
            <img src="https://flagcdn.com/w160/us-${lc}.png" alt="${s.name} flag" loading="lazy"
                 onerror="this.parentElement.innerHTML='<span class=flag-fallback>${s.code}</span>'">
          </div>
          <div class="state-name">${s.name}</div>
          <div class="state-sub">${s.cities_count} ${s.cities_count === 1 ? 'city' : 'cities'} ▸</div>
        </button>
      `;
    }).join('');
  } catch (e) {
    document.getElementById('sub').textContent = 'Oops! Could not load states right now.';
  }
}
load();
</script>
</body>
</html>
"""

class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        pass

    def _send(self, code, ctype, body):
        data = body.encode("utf-8") if isinstance(body, str) else body
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def do_HEAD(self):
        self.send_response(200)
        self.end_headers()

    def do_POST(self):
        if self.path == "/api/dad-note":
            try:
                length = int(self.headers.get("Content-Length", "0"))
                body = json.loads(self.rfile.read(length).decode("utf-8") or "{}")
                text = str(body.get("text", "")).strip()[:200]
                if text:
                    DAD_NOTE_FILE.write_text(json.dumps({
                        "text": text,
                        "updated_at": datetime.now(HOME_TZ).strftime("%b %d, %I:%M %p").replace(" 0", " "),
                    }))
                elif DAD_NOTE_FILE.exists():
                    DAD_NOTE_FILE.unlink()
                self._send(200, "application/json", json.dumps({"ok": True}))
            except Exception as e:
                self._send(500, "application/json", json.dumps({"ok": False, "error": str(e)}))
        elif self.path == "/api/wave":
            try:
                w = increment_waves()
                self._send(200, "application/json", json.dumps({"ok": True, **w}))
            except Exception as e:
                self._send(500, "application/json", json.dumps({"ok": False, "error": str(e)}))
        elif self.path == "/api/wave/reset":
            try:
                w = reset_waves()
                self._send(200, "application/json", json.dumps({"ok": True, **w}))
            except Exception as e:
                self._send(500, "application/json", json.dumps({"ok": False, "error": str(e)}))
        else:
            self._send(404, "text/plain", "Not found")

    def do_GET(self):
        if self.path == "/" or self.path.startswith("/?") or self.path == "/kids" or self.path.startswith("/kids?"):
            self._send(200, "text/html; charset=utf-8", HTML_KIDS)
        elif self.path == "/parent" or self.path.startswith("/parent?"):
            hp_html = f'<a href="{HOMEPAGE_URL}">&larr; Homepage</a>' if HOMEPAGE_URL else ""
            self._send(200, "text/html; charset=utf-8", HTML.replace("__HOMEPAGE_LINK__", hp_html))
        elif self.path == "/cities" or self.path.startswith("/cities?"):
            self._send(200, "text/html; charset=utf-8", HTML_CITIES)
        elif self.path == "/states" or self.path.startswith("/states?"):
            self._send(200, "text/html; charset=utf-8", HTML_STATES)
        elif self.path.startswith("/api/status"):
            try:
                force = "refresh=1" in self.path
                self._send(200, "application/json", json.dumps(compute_status(force=force)))
            except Exception as e:
                self._send(500, "application/json", json.dumps({"error": str(e)}))
        elif self.path.startswith("/api/weather"):
            try:
                qs = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query)
                lat = float(qs.get("lat", [""])[0])
                lon = float(qs.get("lon", [""])[0])
                if not (-90.0 <= lat <= 90.0 and -180.0 <= lon <= 180.0):
                    self._send(400, "application/json", json.dumps({"error": "Invalid coordinates"}))
                    return
                w = fetch_weather(lat, lon)
                if not w:
                    self._send(502, "application/json", json.dumps({"error": "Weather unavailable"}))
                    return
                out = dict(w)
                out["city"] = reverse_geocode(lat, lon)
                self._send(200, "application/json", json.dumps(out))
            except Exception as e:
                self._send(400, "application/json", json.dumps({"error": str(e)}))
        elif self.path.startswith("/api/summary"):
            try:
                s = compute_status(force=False)
                self._send(200, "application/json", json.dumps({
                    "status": s["short_status"],
                    "next_flight": s["next_flight_short"],
                    "home": s["home_short"],
                }))
            except Exception as e:
                self._send(500, "application/json", json.dumps({"error": str(e)}))
        elif self.path.startswith("/tiles/"):
            m = re.match(r"^/tiles/(dark|standard|light|satellite)/(\d+)/(\d+)/(\d+)\.png", self.path)
            if not m:
                self._send(400, "text/plain", "Bad tile")
                return
            style, z, x, y = m.group(1), m.group(2), m.group(3), m.group(4)
            k = (style, z, x, y)
            ctype = "image/jpeg" if style == "satellite" else "image/png"
            if k in TILE_CACHE:
                self.send_response(200)
                self.send_header("Content-Type", ctype)
                self.send_header("Content-Length", str(len(TILE_CACHE[k])))
                self.send_header("Cache-Control", "public, max-age=86400")
                self.end_headers()
                self.wfile.write(TILE_CACHE[k])
                return
            try:
                api_key = os.environ.get("CARTO_API_KEY", "").strip()
                if not api_key and CARTO_KEY_FILE.exists():
                    api_key = CARTO_KEY_FILE.read_text().strip()
                sub = "abcd"[(int(x) + int(y)) % 4]
                if style == "satellite":
                    url = f"https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}"
                elif api_key:
                    carto_map = {"dark": "dark_all", "standard": "rastertiles/voyager", "light": "light_all"}[style]
                    url = f"https://{sub}.basemaps.cartocdn.com/{carto_map}/{z}/{x}/{y}@2x.png?key={api_key}"
                else:
                    url = f"https://tile.openstreetmap.org/{z}/{x}/{y}.png"
                req = urllib.request.Request(url, headers={"User-Agent": "WheresDad/1.0"})
                img = urllib.request.urlopen(req, timeout=8).read()
                if len(TILE_CACHE) < 1024:
                    TILE_CACHE[k] = img
                self.send_response(200)
                self.send_header("Content-Type", ctype)
                self.send_header("Content-Length", str(len(img)))
                self.send_header("Cache-Control", "public, max-age=86400")
                self.end_headers()
                self.wfile.write(img)
            except Exception as e:
                self._send(502, "text/plain", str(e))
        else:
            self._send(404, "text/plain", "Not found")


if __name__ == "__main__":
    print(f"Where's Dad? listening on http://{BIND_HOST}:{PORT}")
    ThreadingHTTPServer((BIND_HOST, PORT), Handler).serve_forever()
