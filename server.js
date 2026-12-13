require("dotenv").config();

const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || "0.0.0.0";
const API_KEY = process.env.PEXELS_API_KEY;
const HTML_PATH = path.join(__dirname, "worldtile.html");
const FINISH_PATH = path.join(__dirname, "worldtile-finish.html");
const GAME_CONFIG_PATH = path.join(__dirname, "worldtile-config.json");
const COUNTRY_INFO_PATH = path.join(__dirname, "country-info.json");

function readGameConfig() {
  try {
    const config = JSON.parse(fs.readFileSync(GAME_CONFIG_PATH, "utf8"));
    for (const name of ["easy", "medium", "hard"]) {
      const mode = config[name];
      if (!mode || !Number.isInteger(mode.timerSeconds) || mode.timerSeconds < 1 || !Number.isInteger(mode.startingMora) || mode.startingMora < 1 || !Number.isInteger(mode.tileCost) || mode.tileCost < 1 || !Number.isInteger(mode.gridSize) || mode.gridSize < 1) {
        throw new Error(`Invalid ${name} difficulty configuration.`);
      }
    }
    return config;
  } catch (error) {
    console.error("World Reveal config error:", error.message);
    return null;
  }
}

function send(res, status, body, contentType = "application/json; charset=utf-8") {
  res.writeHead(status, {
    "Content-Type": contentType,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "strict-origin-when-cross-origin",
  });
  res.end(body);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);

  if (url.pathname === "/api/pexels/search") {
    if (req.method !== "GET") {
      res.setHeader("Allow", "GET");
      return send(res, 405, JSON.stringify({ error: "Method not allowed." }));
    }

    const query = (url.searchParams.get("query") || "").trim().slice(0, 120);
    if (!query) return send(res, 400, JSON.stringify({ error: "A search query is required." }));
    if (!API_KEY) return send(res, 503, JSON.stringify({ error: "Pexels is not configured. Set PEXELS_API_KEY in the server environment." }));

    try {
      const params = new URLSearchParams({ query, per_page: "30", orientation: "landscape" });
      const upstream = await fetch(`https://api.pexels.com/v1/search?${params}`, {
        headers: { Authorization: API_KEY },
        signal: AbortSignal.timeout(12000),
      });
      if (!upstream.ok) {
        console.error(`Pexels search failed with status ${upstream.status}`);
        return send(res, 502, JSON.stringify({ error: "Pexels could not load pictures right now." }));
      }

      const data = await upstream.json();
      const photos = (data.photos || []).map(({ id, alt, src, photographer, photographer_url, url }) => ({
        id,
        alt,
        src: { large: src?.large, large2x: src?.large2x },
        photographer,
        photographer_url,
        url,
      })).filter((photo) => photo.src.large || photo.src.large2x);
      return send(res, 200, JSON.stringify({ photos }));
    } catch (error) {
      console.error("Pexels request error:", error.message);
      return send(res, 502, JSON.stringify({ error: "Could not reach Pexels. Please try again." }));
    }
  }

  if (url.pathname === "/api/worldtile/config") {
    if (req.method !== "GET") {
      res.setHeader("Allow", "GET");
      return send(res, 405, JSON.stringify({ error: "Method not allowed." }));
    }
    const config = readGameConfig();
    if (!config) return send(res, 500, JSON.stringify({ error: "World Reveal difficulty config is invalid." }));
    return send(res, 200, JSON.stringify(config), "application/json; charset=utf-8");
  }

  if (url.pathname === "/api/country-info") {
    if (req.method !== "GET") {
      res.setHeader("Allow", "GET");
      return send(res, 405, JSON.stringify({ error: "Method not allowed." }));
    }
    try {
      const info = JSON.parse(fs.readFileSync(COUNTRY_INFO_PATH, "utf8"));
      return send(res, 200, JSON.stringify(info), "application/json; charset=utf-8");
    } catch (error) {
      console.error("Country info database error:", error.message);
      return send(res, 500, JSON.stringify({ error: "Country information is unavailable." }));
    }
  }

  if (req.method !== "GET" && req.method !== "HEAD") {
    res.setHeader("Allow", "GET, HEAD");
    return send(res, 405, JSON.stringify({ error: "Method not allowed." }));
  }

  if (!["/", "/worldtile.html", "/worldtile-finish.html"].includes(url.pathname)) {
    return send(res, 404, JSON.stringify({ error: "Not found." }));
  }

  const pagePath = url.pathname === "/worldtile-finish.html" ? FINISH_PATH : HTML_PATH;
  fs.readFile(pagePath, (error, html) => {
    if (error) return send(res, 500, JSON.stringify({ error: "Could not read the requested page." }));
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "strict-origin-when-cross-origin",
    });
    res.end(req.method === "HEAD" ? undefined : html);
  });
});

server.listen(PORT, HOST, () => {
  console.log(`World Reveal is running at http://localhost:${PORT}`);
  if (!API_KEY) console.warn("PEXELS_API_KEY is missing. Add it to .env to load puzzle pictures.");
});
