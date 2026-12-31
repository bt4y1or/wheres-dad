const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

module.exports = async (req, res) => {
  for (const [k, v] of Object.entries(CORS)) res.setHeader(k, v);
  if (req.method === "OPTIONS") return res.status(204).end();
  if (req.method !== "GET") return res.status(405).json({ error: "Method not allowed" });

  const cs = String((req.query && req.query.callsign) || "").trim().toUpperCase();
  if (!/^[A-Z0-9]{3,10}$/.test(cs)) {
    return res.status(400).json({ error: "Invalid callsign" });
  }

  const urls = [
    `https://api.adsb.lol/v2/callsign/${encodeURIComponent(cs)}`,
    `https://opendata.adsb.fi/api/v2/callsign/${encodeURIComponent(cs)}`,
  ];

  for (const u of urls) {
    try {
      const r = await fetch(u, { headers: { "User-Agent": "WheresMyPilot/1.0" } });
      if (r.ok) {
        const d = await r.json();
        if (d && Array.isArray(d.ac) && d.ac.length > 0) {
          res.setHeader("Cache-Control", "s-maxage=8, stale-while-revalidate=8");
          return res.status(200).json({
            ac: d.ac,
            source: u.includes("adsb.lol") ? "adsb.lol" : "adsb.fi",
            proxy: "vercel",
          });
        }
      }
    } catch {}
  }

  res.setHeader("Cache-Control", "s-maxage=8");
  return res.status(200).json({ ac: [], source: "none", proxy: "vercel" });
};
