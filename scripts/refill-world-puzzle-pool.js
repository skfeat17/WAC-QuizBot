require("dotenv").config();

const { Redis } = require("@upstash/redis");
const { GoogleGenAI } = require("@google/genai");

const POOL_KEY = "wac:worldpuzzle:puzzle-pool:v1";
const LOCK_KEY = `${POOL_KEY}:refill-lock`;
const BATCH_SIZE = 10;

function imageKey(rawUrl) {
    try {
        const url = new URL(rawUrl);
        return `${url.origin}${url.pathname}`;
    } catch {
        return String(rawUrl || "").trim();
    }
}

async function findImage(query, existingImages) {
    if (!process.env.PEXELS_API_KEY) return null;
    const params = new URLSearchParams({ query, orientation: "landscape", size: "medium", per_page: "15" });
    const response = await fetch(`https://api.pexels.com/v1/search?${params}`, {
        headers: { Authorization: process.env.PEXELS_API_KEY },
    });
    if (!response.ok) throw new Error(`Pexels returned HTTP ${response.status}`);
    const data = await response.json();
    const used = new Set(existingImages);
    const choices = (data.photos || []).map(photo => photo?.src?.large).filter(url => url && !used.has(imageKey(url)));
    return choices.length ? choices[Math.floor(Math.random() * choices.length)] : null;
}

async function main() {
    const missing = ["UPSTASH_REDIS_REST_URL", "UPSTASH_REDIS_REST_TOKEN", "GEMINI_API_KEY"]
        .filter(name => !process.env[name]);
    if (missing.length) throw new Error(`Missing .env setting(s): ${missing.join(", ")}`);

    const redis = new Redis({
        url: process.env.UPSTASH_REDIS_REST_URL,
        token: process.env.UPSTASH_REDIS_REST_TOKEN,
    });
    const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
    const batchCount = Math.max(1, Math.min(20, Number.parseInt(process.argv[2] || "1", 10) || 1));
    const lock = await redis.set(LOCK_KEY, `manual-${Date.now()}`, { nx: true, ex: 180 });
    if (lock !== "OK") throw new Error("Another puzzle pool refill is already running. Wait for it to finish and retry.");

    try {
        const pool = Array.isArray(await redis.get(POOL_KEY)) ? await redis.get(POOL_KEY) : [];
        const known = new Set(pool.map(p => `${p.country}:${p.title}`.toLowerCase()));
        const knownImages = new Set(pool.map(p => imageKey(p.url)));
        let added = 0;

        for (let batch = 0; batch < batchCount; batch++) {
            const existing = pool.map(p => `${p.country}: ${p.title}`).slice(-120).join("\n") || "(none yet)";
            let response;
            try {
                response = await ai.models.generateContent({
                    model: "gemini-3.1-flash-lite",
                    contents: `Create ${BATCH_SIZE} distinct, accurate, family-friendly world geography and culture picture puzzle entries as JSON. Each item must have country, category, title, fact, and imageQuery. Facts should be 1-2 concise sentences. imageQuery should describe a real visual subject to find in a stock photo search. Avoid these existing entries:\n${existing}\nReturn only a JSON array.`,
                    config: { responseMimeType: "application/json" },
                });
            } catch (error) {
                if (String(error.message).includes("503") || String(error.message).includes("UNAVAILABLE")) {
                    console.error("Gemini is temporarily at capacity. No new batch was saved; rerun this script later.");
                }
                throw error;
            }

            const parsed = JSON.parse(response.text || "[]");
            if (!Array.isArray(parsed)) throw new Error("Gemini did not return a JSON array.");
            const candidates = parsed.slice(0, BATCH_SIZE).filter(p => p?.country && p?.category && p?.title && p?.fact && p?.imageQuery);
            for (const entry of candidates) {
                const image = await findImage(String(entry.imageQuery).slice(0, 120), knownImages);
                if (!image) {
                    console.warn(`Skipping ${entry.title}: no unique Pexels image found.`);
                    continue;
                }
                const cleaned = {
                    country: String(entry.country).slice(0, 60),
                    category: String(entry.category).slice(0, 100),
                    title: String(entry.title).slice(0, 100),
                    fact: String(entry.fact).slice(0, 500),
                    url: image,
                };
                const id = `${cleaned.country}:${cleaned.title}`.toLowerCase();
                const picture = imageKey(cleaned.url);
                if (known.has(id) || knownImages.has(picture)) continue;
                pool.push(cleaned);
                known.add(id);
                knownImages.add(picture);
                added++;
            }
            await redis.set(POOL_KEY, pool);
            console.log(`Saved batch ${batch + 1}/${batchCount}. Pool: ${pool.length}; added this run: ${added}.`);
        }
        console.log(`Done. Added ${added} unique puzzle(s). Pool now has ${pool.length}.`);
    } finally {
        await redis.del(LOCK_KEY);
    }
}

main().catch(error => {
    console.error("Manual World Puzzle refill failed:", error.message || error);
    process.exitCode = 1;
});
