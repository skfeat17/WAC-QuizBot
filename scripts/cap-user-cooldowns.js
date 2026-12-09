require("dotenv").config();

const fs = require("fs");
const path = require("path");
const { Redis } = require("@upstash/redis");

const redis = new Redis({
    url: process.env.UPSTASH_REDIS_REST_URL,
    token: process.env.UPSTASH_REDIS_REST_TOKEN,
});

const MYSTERY_PREFIX = "wac:mysteryevent:cooldown:";
const WORLD_PUZZLE_PREFIX = "wac:worldpuzzle:cooldown:";
const MYSTERY_MAX_SECONDS = 7 * 60 * 60;
const WORLD_PUZZLE_CONFIG_PATH = path.join(__dirname, "..", "src", "services", "worldPuzzle", "worldPuzzleConfig.json");

function getPuzzleMaxSecondsByDifficulty() {
    const config = JSON.parse(fs.readFileSync(WORLD_PUZZLE_CONFIG_PATH, "utf8"));
    const defaults = { easy: { min: 8, max: 12 }, medium: { min: 12, max: 16 }, hard: { min: 16, max: 24 } };
    return Object.fromEntries(Object.entries(defaults).map(([difficulty, fallback]) => {
        const range = config.cooldownRanges?.[difficulty];
        const legacy = Number(config.cooldownHours?.[difficulty]);
        const maxHours = Number(range?.max ?? (Number.isFinite(legacy) && config.cooldownHours?.[difficulty] !== undefined ? legacy : fallback.max));
        return [difficulty, Math.max(0, Math.floor(maxHours * 60 * 60))];
    }));
}

async function scanKeys(pattern) {
    let cursor = 0;
    const keys = [];
    do {
        const result = await redis.scan(cursor, { match: pattern, count: 200 });
        if (Array.isArray(result)) {
            cursor = Number(result[0]) || 0;
            keys.push(...(result[1] || []));
        } else {
            cursor = Number(result?.cursor) || 0;
            keys.push(...(result?.keys || []));
        }
    } while (cursor !== 0);
    return [...new Set(keys.map(String))];
}

async function capKeys(keys, maxForKey) {
    let capped = 0;
    let skipped = 0;
    for (const key of keys) {
        const ttl = Number(await redis.ttl(key));
        const maximum = await maxForKey(key);
        if (ttl > maximum && maximum > 0) {
            const value = await redis.get(key);
            await redis.set(key, value, { ex: maximum });
            capped++;
            console.log(`Capped ${key} from ${ttl}s to ${maximum}s remaining.`);
        } else {
            skipped++;
        }
    }
    return { capped, skipped };
}

async function main() {
    if (!process.env.UPSTASH_REDIS_REST_URL || !process.env.UPSTASH_REDIS_REST_TOKEN) {
        throw new Error("UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN must be set.");
    }

    const puzzleMaxima = getPuzzleMaxSecondsByDifficulty();
    const mysteryKeys = await scanKeys(`${MYSTERY_PREFIX}*`);
    const puzzleKeys = await scanKeys(`${WORLD_PUZZLE_PREFIX}*`);

    const mystery = await capKeys(mysteryKeys, () => MYSTERY_MAX_SECONDS);
    const puzzle = await capKeys(puzzleKeys, key => {
        const userId = key.slice(WORLD_PUZZLE_PREFIX.length);
        const attemptKey = `${WORLD_PUZZLE_PREFIX}active:${userId}`;
        return redis.get(attemptKey).then(async attemptId => {
            if (!attemptId) return Math.max(...Object.values(puzzleMaxima));
            const attempt = await redis.get(`${WORLD_PUZZLE_PREFIX}attempt:${attemptId}`);
            const difficulty = String(attempt?.difficulty || "").toLowerCase();
            return puzzleMaxima[difficulty] || Math.max(...Object.values(puzzleMaxima));
        });
    });

    console.log(`Finished. Mystery: ${mystery.capped} capped, ${mystery.skipped} unchanged. Puzzle: ${puzzle.capped} capped, ${puzzle.skipped} unchanged.`);
}

main().catch(error => {
    console.error("Cooldown cap failed:", error);
    process.exitCode = 1;
});
