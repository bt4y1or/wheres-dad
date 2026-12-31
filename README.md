# ✈️ Where's My Pilot?

A free, zero-setup, kid-friendly live flight tracker for airline pilot families — runs right in your browser!

**Open the app:** https://bt4y1or.github.io/wheres-my-pilot/

## Features

- **Kid-Friendly Default View:**
  - Personalizable between **Where's My Pilot?**, **Where's Dad?**, and **Where's Mom?**
  - Automatic **Day / Sunset / Starry Night sky** tied to your pilot's current time zone
  - **Report-Time Sleep Indicator:** Shows *"Shh... your pilot is sleeping"* from 10 hours to 1 hour before report time
  - **Live Weather Comparison:** Your pilot's current city vs. the viewer's device location (with Home fallback)
  - **Live Flight Map:** Adaptive polling (5s near airports / 15s in cruise with smooth dead-reckoning glide) via free ADS-B (`adsb.lol` / `adsb.fi`), with full-screen mode & Standard/Satellite styles
  - **Live In-Flight Progress Bar** + **👋 Wave to My Pilot!** confetti button
  - **Two-Way End-to-End Encrypted Notes** (AES-256-GCM in the browser) with *"Roger!"* acknowledgements
  - **🏆 Pilot's Explorer Passport:** Miles flown, Earth laps, % to the Moon, clickable **Cities**, **States**, and **International** destinations with **All Time** / **This Year** filter
- **Parent View:** Detailed trip legs, layover hotel info, FlightAware / FlightRadar24 links, two-way notes, and wave counter.

## Quick Setup (30 Seconds)

1. Open **https://bt4y1or.github.io/wheres-my-pilot/**.
2. Paste your published iCloud crew calendar URL (`webcal://...`), enter your home city & base airport, and tap **💾 Save & Launch**.
3. Tap **📋 Copy Family Link** to text a one-tap auto-configuring link to your spouse and kids!

---

## Self-Hosting / Forking Your Own Copy

Everything runs on free tiers (GitHub Pages + Cloudflare Workers/D1 + optional Vercel ADS-B failover):

### 1. Deploy the Backend (Cloudflare Worker + D1)
```bash
cd cloudflare-worker
npx wrangler login
npx wrangler d1 create wheres-my-pilot-db
# Copy the returned database_id into cloudflare-worker/wrangler.toml
npx wrangler d1 execute wheres-my-pilot-db --remote --file=schema.sql
npx wrangler deploy
```

### 2. (Optional) Deploy the Vercel ADS-B Failover
Import your forked repo into [Vercel](https://vercel.com) — `api/adsb.js` automatically deploys as `/api/adsb` to serve as a backup proxy if Cloudflare's egress IP is ever rate-limited.

### 3. Point the Frontend to Your Backend & Publish on GitHub Pages
1. In `docs/app.js`, update `WORKER_URL` (line 1) to your deployed Cloudflare Worker URL, and `VERCEL_ADSB_URL` (line 2) to your Vercel URL (or `""` if not using Vercel).
2. In your forked repo on GitHub, go to **Settings → Pages**, set **Source** to `Deploy from a branch`, branch `main`, folder `/docs`, and save.
