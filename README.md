# ✈️ Where's Dad?

A lightweight, zero-dependency, family-friendly live flight tracker for airline pilots — built with pure Python stdlib.

Syncs your published airline/iCloud `.ics` crew schedule and combines it with live ADS-B flight tracking so your spouse and kids can always see where you are, when you're coming home, and what you're flying.

## Features

- **Kid-Friendly Default View (`/`):**
  - Automatic **Day / Sunset / Starry Night sky** tied to Dad's current time zone
  - **Live Weather Comparison:** Dad's current city vs. the viewer's device location (with automatic Home fallback)
  - **Live Flight Map:** Updates every **5 seconds** in flight via free ADS-B (`adsb.lol`) and relaxes to 30 seconds on the ground, with full-screen mode & selectable map styles
  - **Live In-Flight Progress Bar** + **👋 Wave to Dad!** confetti button (persisted on server)
  - **🏆 Dad's Explorer Passport:** Total miles flown, Earth laps, % of the way to the Moon, clickable **Cities Visited** (`/cities`) with fun facts, and clickable **States Visited** (`/states`) with US state flags and per-state city popups
  - **💬 Note from Dad:** Speech bubble at the top of the Kids View
  - **Tappable Pilot & City Fun Facts**
- **Parent View (`/parent`):**
  - Detailed trip legs, layover hotel info, FlightAware / FlightRadar24 quick links, full-screen route map, **Leave a Note for the Kids** box, and **Waves from the Kids** counter with Reset button
- **Dashboard Widget Endpoint (`/api/summary`):**
  - Clean JSON summary ready for [Homepage](https://gethomepage.dev) `customapi` tiles

## Zero API Keys Required

Everything works out of the box using free, no-key services:
- **Map Tiles:** OpenStreetMap (Standard) + Esri World Imagery (Satellite). *(Optional: set `CARTO_API_KEY` in `.env` to enable CARTO Voyager / Dark / Light `@2x` styles.)*
- **Live ADS-B:** `adsb.lol`
- **Weather:** Open-Meteo
- **Device City Lookup:** BigDataCloud
- **State Flags:** FlagCDN

## Quick Start (Python)

Requires Python 3.9+ (no `pip install` needed!).

```bash
git clone https://github.com/bt4y1or/wheres-dad.git
cd wheres-dad
cp .env.example .env
# Edit .env with your ICAL_URL and HOME_* settings
python3 server.py
```

Open `http://localhost:8090` (Kids View) or `http://localhost:8090/parent` (Parent View).

## Quick Start (Docker)

```bash
cp .env.example .env
# Edit .env with your ICAL_URL and HOME_* settings
docker compose up -d
```

## Configuration

All settings can be provided via `.env` or standard environment variables (environment variables take precedence, making it easy to deploy on Docker, systemd, or Google Cloud Run):

| Variable | Default | Description |
|---|---|---|
| `ICAL_URL` | *(required)* | Published WebCal / ICS schedule URL |
| `HOME_CITY` | `Atlanta, GA` | Home city label |
| `HOME_IATA` | `ATL` | Home base airport code |
| `HOME_LAT` | `33.6407` | Home latitude (for fallback weather & map pin) |
| `HOME_LON` | `-84.4277` | Home longitude |
| `HOME_TZ` | `America/New_York` | IANA time zone for home times |
| `BIND_HOST` | `0.0.0.0` | Interface to bind |
| `PORT` | `8090` | HTTP port |
| `DATA_DIR` | *(script dir)* | Where `.dad-note.json` and `.waves.json` are stored |
| `CARTO_API_KEY` | *(blank)* | Optional CARTO API key for `@2x` Dark/Light/Voyager tiles |
| `HOMEPAGE_URL` | *(blank)* | Optional back-link URL shown on `/parent` |
