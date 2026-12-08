require("dotenv").config();
const fs = require("fs");
const path = require("path");
const { Redis } = require("@upstash/redis");
const { GoogleGenAI } = require("@google/genai");

const redis = new Redis({ url: process.env.UPSTASH_REDIS_REST_URL, token: process.env.UPSTASH_REDIS_REST_TOKEN });
const ai = process.env.GEMINI_API_KEY ? new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY }) : null;
const POOL_KEY = "wac:worldpuzzle:puzzle-pool:v1";
const LOCK_KEY = `${POOL_KEY}:refill-lock`;
const TARGET_SIZE = 30;
const BATCH_SIZE = 10;
const POOL_CACHE_TTL_MS = 60 * 1000;
let poolCache = null;
let poolCacheAt = 0;
let poolRefreshPromise = null;
let seedCache = null;

function imageKey(rawUrl) {
    try {
        const url = new URL(rawUrl);
        return `${url.origin}${url.pathname}`;
    } catch { return String(rawUrl || "").trim(); }
}

function mergeSeedPuzzles(pool) {
    if (!Array.isArray(pool)) pool = [];
    const unique = [];
    const known = new Set();
    const knownImages = new Set();
    for (const puzzle of pool) {
        if (!puzzle?.url) continue;
        const id = `${puzzle.country}:${puzzle.title}`.toLowerCase();
        const picture = imageKey(puzzle.url);
        if (known.has(id) || knownImages.has(picture)) continue;
        unique.push(puzzle);
        known.add(id);
        knownImages.add(picture);
    }
    for (const seed of getSeedPuzzles()) {
        const id = `${seed.country}:${seed.title}`.toLowerCase();
        const picture = imageKey(seed.url);
        if (!known.has(id) && !knownImages.has(picture)) {
            unique.push(seed);
            known.add(id);
            knownImages.add(picture);
        }
    }
    return unique;
}

function cachePool(pool) {
    poolCache = mergeSeedPuzzles(Array.isArray(pool) ? [...pool] : []);
    poolCacheAt = Date.now();
    return poolCache;
}

function getSeedPuzzles() {
    if (seedCache) return seedCache;
    const html = fs.readFileSync(path.join(__dirname, "worldPuzzle.html"), "utf8");
    const match = html.match(/const puzzles = (\[[\s\S]*?\n\]);/);
    if (!match) return (seedCache = []);
    try { return Function(`"use strict"; return (${match[1]});`)(); } catch (error) { console.error("🧩 [WORLD PUZZLE] Seed pool parse failed:", error); return []; }
}

async function getPool() {
    if (!poolCache) poolCache = mergeSeedPuzzles([]);
    if (Date.now() - poolCacheAt >= POOL_CACHE_TTL_MS) {
        if (!poolRefreshPromise) {
            poolRefreshPromise = (async () => {
                const latest = mergeSeedPuzzles(await redis.get(POOL_KEY));
                cachePool(latest);
                if (latest.length > 0) await redis.set(POOL_KEY, latest);
                if (latest.length < 50) refillPool({ minimum: Math.max(TARGET_SIZE, latest.length + BATCH_SIZE) }).catch(error => console.error("World Puzzle background refill failed:", error));
            })().catch(error => console.error("World Puzzle pool refresh failed:", error)).finally(() => { poolRefreshPromise = null; });
        }
        return [...poolCache];
    }
    if (poolCache && Date.now() - poolCacheAt < POOL_CACHE_TTL_MS) return [...poolCache];
    let pool = mergeSeedPuzzles(await redis.get(POOL_KEY));
    cachePool(pool);
    if (pool.length > 0) await redis.set(POOL_KEY, pool);
    if (pool.length < 50) refillPool({ minimum: Math.max(TARGET_SIZE, pool.length + BATCH_SIZE) }).catch(error => console.error("🧩 [WORLD PUZZLE] Background refill failed:", error));
    return pool;
}

async function findImage(query, fallback, existingImages = []) {
    if (!process.env.PEXELS_API_KEY) return fallback;
    try {
        const params = new URLSearchParams({ query, orientation: "landscape", size: "medium", per_page: "15" });
        const response = await fetch(`https://api.pexels.com/v1/search?${params}`, { headers: { Authorization: process.env.PEXELS_API_KEY } });
        if (!response.ok) throw new Error(`Pexels returned ${response.status}`);
        const data = await response.json();
        const existing = new Set(existingImages.map(imageKey));
        const choices = (data.photos || []).map(photo => photo?.src?.large).filter(url => url && !existing.has(imageKey(url)));
        return choices.length ? choices[Math.floor(Math.random() * choices.length)] : fallback;
    } catch (error) {
        console.warn(`🧩 [WORLD PUZZLE] Image lookup failed for ${query}:`, error.message);
        return fallback;
    }
}

async function generateBatch(existing) {
    if (!ai) throw new Error("GEMINI_API_KEY is not configured.");
    const excluded = existing.map(p => `${p.country}: ${p.title}`).slice(-120).join("\n");
    const response = await ai.models.generateContent({
        model: "gemini-3.1-flash-lite",
        contents: `Create ${BATCH_SIZE} distinct, accurate, family-friendly world geography and culture jigsaw puzzle entries as JSON. Each item must have country, category, title, fact, and imageQuery. Facts should be 1-2 concise sentences, specific and reliable. imageQuery should describe a real visual subject to find in a stock photo search. Avoid these existing entries:\n${excluded}\nReturn only a JSON array.`,
        config: { responseMimeType: "application/json" },
    });
    const parsed = JSON.parse(response.text || "[]");
    if (!Array.isArray(parsed)) throw new Error("AI did not return a puzzle array.");
    const fallbackImages = getSeedPuzzles().map(p => p.url).filter(Boolean);
    const additions = parsed.slice(0, BATCH_SIZE).filter(p => p.country && p.category && p.title && p.fact && p.imageQuery);
    const existingImages = new Set(existing.map(p => imageKey(p.url)));
    const enriched = await Promise.all(additions.map(async (p, index) => ({
        country: String(p.country).slice(0, 60),
        category: String(p.category).slice(0, 100),
        title: String(p.title).slice(0, 100),
        fact: String(p.fact).slice(0, 500),
        url: await findImage(String(p.imageQuery).slice(0, 120), fallbackImages[(existing.length + index) % Math.max(1, fallbackImages.length)], [...existingImages]),
    })));
    const batchImages = new Set();
    return enriched.filter(p => {
        const picture = imageKey(p.url);
        if (!p.url || existingImages.has(picture) || batchImages.has(picture)) return false;
        batchImages.add(picture);
        return true;
    });
}

let refillPromise = null;
async function refillPool({ minimum = TARGET_SIZE, force = false } = {}) {
    if (refillPromise) return refillPromise;
    refillPromise = (async () => {
        const lock = await redis.set(LOCK_KEY, String(Date.now()), { nx: true, ex: 180 });
        if (lock !== "OK") return getPoolWithoutRefill();
        try {
            let pool = await getPoolWithoutRefill();
            if (!force && pool.length >= minimum) return pool;
            while (pool.length < minimum || (force && pool.length < minimum + BATCH_SIZE)) {
                const previousSize = pool.length;
                const additions = await generateBatch(pool);
                if (!additions.length) break;
                const known = new Set(pool.map(p => `${p.country}:${p.title}`.toLowerCase()));
                const knownImages = new Set(pool.map(p => imageKey(p.url)));
                for (const entry of additions) {
                    const id = `${entry.country}:${entry.title}`.toLowerCase();
                    const picture = imageKey(entry.url);
                    if (!known.has(id) && !knownImages.has(picture)) { pool.push(entry); known.add(id); knownImages.add(picture); }
                }
                await redis.set(POOL_KEY, pool);
                cachePool(pool);
                if (pool.length === previousSize) break;
                if (pool.length >= minimum && !force) break;
            }
            return pool;
        } finally {
            await redis.del(LOCK_KEY);
        }
    })().finally(() => { refillPromise = null; });
    return refillPromise;
}

async function getPoolWithoutRefill() {
    const pool = mergeSeedPuzzles(await redis.get(POOL_KEY));
    cachePool(pool);
    return [...pool];
}

async function ensurePuzzlePool() {
    try { return await refillPool({ minimum: TARGET_SIZE }); }
    catch (error) {
        console.error("🧩 [WORLD PUZZLE] Could not reach target puzzle pool size:", error);
        return getPoolWithoutRefill();
    }
}

async function addMorePuzzles() {
    const current = await getPoolWithoutRefill();
    return refillPool({ minimum: current.length, force: true });
}

function startPoolRefillWorker() {
    ensurePuzzlePool().catch(error => console.error("🧩 [WORLD PUZZLE] Initial AI pool fill failed:", error));
    const dailyRefill = setInterval(async () => {
        try {
            const current = await getPoolWithoutRefill();
            await refillPool({ minimum: current.length, force: true });
        } catch (error) {
            console.error("🧩 [WORLD PUZZLE] Daily AI pool refill failed:", error);
        }
    }, 24 * 60 * 60 * 1000);
    dailyRefill.unref?.();
}

module.exports = { getPool, ensurePuzzlePool, addMorePuzzles, startPoolRefillWorker, getSeedPuzzles, imageKey, TARGET_SIZE };
