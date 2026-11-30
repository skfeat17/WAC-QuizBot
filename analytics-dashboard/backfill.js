// One-way, idempotent Redis -> Supabase analytics backfill.
// This file only issues Redis reads (SCAN/GET/HGETALL/SMEMBERS/ZRANGE/ZSCORE).
const path = require("path");
const { Redis } = require("@upstash/redis");
const { Pool } = require("pg");

require("dotenv").config({ path: path.join(__dirname, ".env") });
require("dotenv").config({ path: path.resolve(__dirname, "..", ".env") });

const APPLY = process.argv.includes("--apply");
const hasDryRun = process.argv.includes("--dry-run");
const TIERS = ["explorer", "voyager", "pathfinder", "discoverer", "celestial"];
const MYSTERY_PREFIX = "wac:mysteryevent:";
const PAYMENT_PREFIX = "wac:payment:transaction:";
const WORLD_PASS_PREFIX = "wac:worldpass:";
const MORA_LEDGER_KEY = "wac:leaderboard:v1:mora:activity";
const MORA_LEDGER_DATA_KEY = "wac:leaderboard:v1:mora:entries";
const MYSTERY_DAYS_KEY = "wac:stats:mystery:days";
const WORLD_PASS_WINNERS_KEY = `${WORLD_PASS_PREFIX}rankings:winners`;

if (APPLY && hasDryRun) throw new Error("Choose either --apply or --dry-run, not both.");

const missing = [
    ["UPSTASH_REDIS_REST_URL", process.env.UPSTASH_REDIS_REST_URL],
    ["UPSTASH_REDIS_REST_TOKEN", process.env.UPSTASH_REDIS_REST_TOKEN],
    ["DATABASE_URL", process.env.DATABASE_URL],
].filter(([, value]) => !value).map(([key]) => key);

if (missing.length) {
    throw new Error(`Missing required environment values: ${missing.join(", ")}`);
}

const redis = new Redis({
    url: process.env.UPSTASH_REDIS_REST_URL,
    token: process.env.UPSTASH_REDIS_REST_TOKEN,
});

const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: process.env.DATABASE_SSL === "false" ? false : { rejectUnauthorized: false },
    max: 3,
    connectionTimeoutMillis: 10000,
});

function parseObject(value) {
    if (value == null) return null;
    if (typeof value === "object") return value;
    try { return JSON.parse(value); }
    catch { return null; }
}

function numeric(value, fallback = 0) {
    const result = Number(value);
    return Number.isFinite(result) ? result : fallback;
}

function timestamp(value) {
    if (value == null || value === "") return null;
    const numberValue = Number(value);
    const date = Number.isFinite(numberValue)
        ? new Date(numberValue < 100000000000 ? numberValue * 1000 : numberValue)
        : new Date(value);
    return Number.isNaN(date.getTime()) ? null : date;
}

function idText(value) {
    return value == null ? "" : String(value);
}

function utcDay(date) {
    return date ? date.toISOString().slice(0, 10) : "unknown";
}

function answerText(answer, options = []) {
    if (answer == null) return null;
    const string = String(answer);
    if (/^\d+$/.test(string)) return options[Number(string)] ?? string;
    return string;
}

async function scanKeys(pattern) {
    const found = new Set();
    let cursor = "0";
    do {
        const result = await redis.scan(cursor, { match: pattern, count: 500 });
        if (!Array.isArray(result) || result.length < 2) {
            throw new Error(`Unexpected Upstash SCAN response for ${pattern}.`);
        }
        const [nextCursor, keys] = result;
        cursor = String(nextCursor);
        for (const key of keys || []) found.add(String(key));
    } while (cursor !== "0");
    return [...found];
}

async function pipelineCommand(keys, command, ...args) {
    const values = [];
    for (let offset = 0; offset < keys.length; offset += 100) {
        const batch = keys.slice(offset, offset + 100);
        const pipeline = redis.pipeline();
        for (const key of batch) pipeline[command](key, ...args);
        values.push(...await pipeline.exec());
    }
    return values;
}

async function pipelineHget(hashKey, ids) {
    const values = [];
    for (let offset = 0; offset < ids.length; offset += 100) {
        const batch = ids.slice(offset, offset + 100);
        const pipeline = redis.pipeline();
        for (const id of batch) pipeline.hget(hashKey, id);
        values.push(...await pipeline.exec());
    }
    return values;
}

async function loadJsonKeys(pattern) {
    const keys = await scanKeys(pattern);
    const values = await pipelineCommand(keys, "get");
    return values.map(parseObject).filter(Boolean);
}

async function loadMoraLedger() {
    const ids = [];
    for (let start = 0; ; start += 500) {
        const page = await redis.zrange(MORA_LEDGER_KEY, start, start + 499);
        if (!page?.length) break;
        ids.push(...page.map(idText));
        if (page.length < 500) break;
    }
    const entries = await pipelineHget(MORA_LEDGER_DATA_KEY, ids);
    return entries.map(parseObject)
        .map((entry, index) => entry ? { ...entry, ledgerId: ids[index] } : null)
        .filter(entry => entry?.userId && entry.event === "mystery");
}

async function loadMysteryDayHashes() {
    const days = (await redis.smembers(MYSTERY_DAYS_KEY) || []).map(String);
    const keys = days.flatMap(day => [
        `wac:stats:mystery:day:${day}:counts`,
        `wac:stats:mystery:day:${day}:mora`,
    ]);
    const hashes = await pipelineCommand(keys, "hgetall");
    const result = [];
    days.forEach((day, index) => {
        result.push({ day, counts: hashes[index * 2] || {}, mora: hashes[index * 2 + 1] || {} });
    });
    return result;
}

async function loadWorldPassInventories() {
    const [inventoryKeys, lifetimeKeys, indexedUsers] = await Promise.all([
        scanKeys(`${WORLD_PASS_PREFIX}inventory:*`),
        scanKeys(`${WORLD_PASS_PREFIX}lifetime:*`),
        redis.smembers(`${WORLD_PASS_PREFIX}lifetime:users`),
    ]);
    const ids = new Set((indexedUsers || []).map(String));
    for (const key of inventoryKeys) ids.add(key.slice(`${WORLD_PASS_PREFIX}inventory:`.length));
    for (const key of lifetimeKeys) {
        const id = key.slice(`${WORLD_PASS_PREFIX}lifetime:`.length);
        if (id && id !== "users") ids.add(id);
    }

    const userIds = [...ids].filter(Boolean);
    const inventories = [];
    for (let offset = 0; offset < userIds.length; offset += 50) {
        const batch = userIds.slice(offset, offset + 50);
        const inventoryHashKeys = batch.map(id => `${WORLD_PASS_PREFIX}inventory:${id}`);
        const lifetimeHashKeys = batch.map(id => `${WORLD_PASS_PREFIX}lifetime:${id}`);
        const reservedHashKeys = batch.map(id => `${WORLD_PASS_PREFIX}reserved:${id}`);
        const [owned, lifetime, reserved] = await Promise.all([
            pipelineCommand(inventoryHashKeys, "hgetall"),
            pipelineCommand(lifetimeHashKeys, "hgetall"),
            pipelineCommand(reservedHashKeys, "hgetall"),
        ]);
        batch.forEach((userId, index) => {
            const currentOwned = owned[index] || {};
            const lifetimeRaw = lifetime[index] || {};
            const reservedRaw = reserved[index] || {};
            const lifetimeCounts = {};
            const available = {};
            let estimated = false;

            for (const tier of TIERS) {
                const hasLifetime = Object.hasOwn(lifetimeRaw, tier);
                const lifetimeValue = hasLifetime ? numeric(lifetimeRaw[tier]) : 0;
                const ownedValue = numeric(currentOwned[tier]);
                if (!hasLifetime) estimated = true;
                lifetimeCounts[tier] = Math.max(lifetimeValue, ownedValue);
                available[tier] = Math.max(0, ownedValue - numeric(reservedRaw[tier]));
            }

            const total = Object.values(lifetimeCounts).reduce((sum, amount) => sum + amount, 0);
            if (total > 0 || Object.keys(currentOwned).length || Object.keys(lifetimeRaw).length) {
                inventories.push({
                    userId,
                    lifetime: lifetimeCounts,
                    total,
                    owned: Object.fromEntries(TIERS.map(tier => [tier, numeric(currentOwned[tier])])),
                    available,
                    reserved: Object.fromEntries(TIERS.map(tier => [tier, numeric(reservedRaw[tier])])),
                    estimated,
                });
            }
        });
    }
    return inventories;
}

async function loadWorldPassWinners() {
    const ids = [];
    for (let start = 0; ; start += 500) {
        const page = await redis.zrange(WORLD_PASS_WINNERS_KEY, start, start + 499);
        if (!page?.length) break;
        ids.push(...page.map(idText));
        if (page.length < 500) break;
    }
    // ZSCORE is a key/member command; request each score in pipeline batches.
    const actualScores = [];
    for (let offset = 0; offset < ids.length; offset += 100) {
        const batch = ids.slice(offset, offset + 100);
        const pipeline = redis.pipeline();
        for (const id of batch) pipeline.zscore(WORLD_PASS_WINNERS_KEY, id);
        actualScores.push(...await pipeline.exec());
    }
    return ids.map((userId, index) => ({ userId, wins: Math.max(0, Math.trunc(numeric(actualScores[index]))) }))
        .filter(entry => entry.wins > 0);
}

function normalizeMysteryAttempt(item) {
    const options = Array.isArray(item.answers) ? item.answers : Array.isArray(item.options) ? item.options : [];
    const isAnswered = item.answered === true || item.answeredAt != null || typeof item.correct === "boolean";
    return {
        attemptId: idText(item.attemptId || item.id),
        eventType: "mystery",
        eventName: "Mystery Event",
        userId: idText(item.userId),
        username: item.username || null,
        displayName: item.displayName || null,
        avatarUrl: item.avatarUrl || null,
        category: item.category || item.subject || null,
        questionId: item.questionId == null ? null : String(item.questionId),
        question: item.question || null,
        options,
        correctAnswer: answerText(item.correctAnswer, options),
        selectedAnswer: answerText(item.selectedAnswer, options),
        isCorrect: typeof item.correct === "boolean" ? item.correct : null,
        reward: numeric(item.reward),
        tier: null,
        passCost: null,
        startedAt: timestamp(item.createdAt || item.startedAt),
        answeredAt: isAnswered ? timestamp(item.answeredAt) || timestamp(item.createdAt || item.startedAt) : null,
        transactionId: item.transactionId || null,
        metadata: { explanation: item.explanation || null, cooldownSeconds: item.cooldownSeconds ?? null, legacy: true },
    };
}

function normalizeWorldPassAttempt(item) {
    const options = Array.isArray(item.options) ? item.options : [];
    const status = String(item.status || "").toLowerCase();
    const result = String(item.result || "").toLowerCase();
    const correct = result === "correct" || status === "reward_pending" || status === "submitted";
    const wrong = result === "incorrect" || status === "incorrect";
    const wasAnswered = correct || wrong;
    return {
        attemptId: idText(item.attemptId || item.id),
        eventType: "world_pass",
        eventName: "World Pass Challenge",
        userId: idText(item.userId),
        username: item.username || null,
        displayName: item.displayName || null,
        avatarUrl: item.avatarUrl || null,
        category: item.tier || null,
        questionId: item.questionId == null ? null : String(item.questionId),
        question: item.question || null,
        options,
        correctAnswer: answerText(item.correctAnswer || item.answer, options),
        selectedAnswer: answerText(item.selectedAnswer, options),
        isCorrect: wasAnswered ? correct : null,
        reward: correct ? numeric(item.reward) : 0,
        tier: item.tier || null,
        passCost: Number.isFinite(Number(item.passCost)) ? numeric(item.passCost) : null,
        startedAt: timestamp(item.createdAt || item.startedAt),
        answeredAt: wasAnswered ? timestamp(item.answeredAt) || timestamp(item.createdAt || item.startedAt) : null,
        transactionId: item.transactionId || null,
        metadata: { explanation: item.explanation || null, expiresAt: item.expiresAt || null, status, legacy: true },
    };
}

function addProfile(profiles, userId, details = {}) {
    const id = idText(userId);
    if (!id) return;
    const existing = profiles.get(id) || { userId: id };
    profiles.set(id, {
        ...existing,
        username: details.username || existing.username || id,
        displayName: details.displayName || details.globalName || existing.displayName || details.username || id,
        avatarUrl: details.avatarUrl || details.avatar_url || existing.avatarUrl || null,
        isBot: Boolean(details.bot || existing.isBot),
    });
}

function attemptFromMoraLedger(entry) {
    const at = timestamp(entry.timestamp) || new Date();
    return {
        attemptId: `redis-mora:${entry.ledgerId}`,
        eventType: "mystery",
        eventName: "Mystery Event",
        userId: idText(entry.userId),
        category: null,
        questionId: null,
        question: null,
        options: [],
        correctAnswer: null,
        selectedAnswer: null,
        isCorrect: true,
        reward: numeric(entry.amount),
        tier: null,
        passCost: null,
        startedAt: at,
        answeredAt: at,
        transactionId: null,
        metadata: { legacy: true, backfillSource: "mora_ledger", sourceId: entry.ledgerId },
    };
}

function syntheticParticipation(day, userId, sequence) {
    const at = new Date(`${day}T12:00:00.000Z`);
    return {
        attemptId: `redis-count:${day}:${userId}:${sequence}`,
        eventType: "mystery",
        eventName: "Mystery Event",
        userId: idText(userId),
        category: null,
        questionId: null,
        question: null,
        options: [],
        correctAnswer: null,
        selectedAnswer: null,
        isCorrect: null,
        reward: 0,
        tier: null,
        passCost: null,
        startedAt: at,
        answeredAt: at,
        transactionId: null,
        metadata: { legacy: true, backfillSource: "daily_participation_count", exactTimeUnavailable: true },
    };
}

function syntheticDailyMora(day, userId, amount) {
    const at = new Date(`${day}T12:00:00.000Z`);
    return {
        attemptId: `redis-day-mora:${day}:${userId}`,
        eventType: "mystery",
        eventName: "Mystery Event",
        userId: idText(userId),
        category: null,
        questionId: null,
        question: null,
        options: [],
        correctAnswer: null,
        selectedAnswer: null,
        isCorrect: true,
        reward: numeric(amount),
        tier: null,
        passCost: null,
        startedAt: at,
        answeredAt: at,
        transactionId: null,
        metadata: { legacy: true, backfillSource: "daily_mora_aggregate", exactAttemptUnavailable: true },
    };
}

function normalizePayment(transaction) {
    return {
        transactionId: idText(transaction.transactionId),
        winnerId: idText(transaction.winnerId),
        username: transaction.username || transaction.winnerId || "Unknown",
        displayName: transaction.displayName || transaction.username || transaction.winnerId || "Unknown",
        eventName: transaction.eventName || "Unknown Event",
        eventType: transaction.eventType || "unknown",
        reward: numeric(transaction.reward),
        status: ["unpaid", "processing", "paid"].includes(transaction.status) ? transaction.status : "unpaid",
        paidBy: transaction.paidBy || null,
        paidAt: timestamp(transaction.paidAt),
        sourceChannelId: transaction.sourceChannelId || null,
        sourceMessageId: transaction.sourceMessageId || null,
        createdAt: timestamp(transaction.createdAt) || new Date(),
        updatedAt: timestamp(transaction.updatedAt) || timestamp(transaction.createdAt) || new Date(),
        metadata: { staffMessages: transaction.staffMessages || [], legacy: true },
    };
}

function normalizePassReward(reward) {
    const at = timestamp(reward.createdAt || reward.updatedAt) || new Date();
    return {
        attemptId: idText(reward.attemptId),
        eventType: "world_pass",
        eventName: "World Pass Challenge",
        userId: idText(reward.userId),
        category: reward.tier || null,
        questionId: null,
        question: null,
        options: [],
        correctAnswer: null,
        selectedAnswer: null,
        isCorrect: true,
        reward: numeric(reward.reward),
        tier: reward.tier || null,
        passCost: null,
        startedAt: at,
        answeredAt: at,
        transactionId: reward.transactionId || null,
        metadata: { legacy: true, backfillSource: "worldpass_reward", rewardStatus: reward.status || null },
    };
}

function addAttempt(attempts, record) {
    if (!record?.attemptId || !record.userId) return;
    const existing = attempts.get(record.attemptId);
    if (!existing) {
        attempts.set(record.attemptId, record);
        return;
    }
    attempts.set(record.attemptId, {
        ...existing,
        ...record,
        username: record.username || existing.username,
        displayName: record.displayName || existing.displayName,
        avatarUrl: record.avatarUrl || existing.avatarUrl,
        question: record.question || existing.question,
        options: record.options?.length ? record.options : existing.options,
        correctAnswer: record.correctAnswer || existing.correctAnswer,
        selectedAnswer: record.selectedAnswer || existing.selectedAnswer,
        isCorrect: typeof record.isCorrect === "boolean" ? record.isCorrect : existing.isCorrect,
        reward: Math.max(numeric(existing.reward), numeric(record.reward)),
        startedAt: existing.startedAt || record.startedAt,
        answeredAt: record.answeredAt || existing.answeredAt,
        transactionId: record.transactionId || existing.transactionId,
        metadata: { ...(existing.metadata || {}), ...(record.metadata || {}) },
    });
}

function matchAndSupplementMora(attempts, ledgerEntries) {
    const rewardBuckets = new Map();
    for (const attempt of attempts.values()) {
        if (attempt.eventType !== "mystery" || attempt.isCorrect !== true || !attempt.answeredAt || numeric(attempt.reward) <= 0) continue;
        const key = `${attempt.userId}:${numeric(attempt.reward)}`;
        if (!rewardBuckets.has(key)) rewardBuckets.set(key, []);
        rewardBuckets.get(key).push(attempt);
    }
    for (const bucket of rewardBuckets.values()) bucket.sort((a, b) => a.answeredAt - b.answeredAt);
    const claimed = new Set();
    let supplemental = 0;

    for (const entry of ledgerEntries) {
        const amount = numeric(entry.amount);
        const at = timestamp(entry.timestamp);
        let closest = null;
        let closestDelta = Infinity;
        if (amount > 0 && at) {
            const bucket = rewardBuckets.get(`${idText(entry.userId)}:${amount}`) || [];
            for (const attempt of bucket) {
                if (claimed.has(attempt.attemptId)) continue;
                const delta = Math.abs(attempt.answeredAt.getTime() - at.getTime());
                if (delta <= 10 * 60 * 1000 && delta < closestDelta) {
                    closest = attempt;
                    closestDelta = delta;
                }
            }
        }
        if (closest) {
            claimed.add(closest.attemptId);
            closest.reward = amount;
            closest.answeredAt ||= at;
        } else {
            const synthetic = attemptFromMoraLedger(entry);
            addAttempt(attempts, synthetic);
            supplemental += 1;
        }
    }
    return supplemental;
}

function reconcileMysteryDailyStats(attempts, dailyHashes) {
    const moraByDay = new Map();
    for (const attempt of attempts.values()) {
        if (attempt.eventType !== "mystery" || !attempt.answeredAt) continue;
        const day = utcDay(attempt.answeredAt);
        const key = `${day}:${attempt.userId}`;
        if (attempt.isCorrect === true) moraByDay.set(key, (moraByDay.get(key) || 0) + numeric(attempt.reward));
    }

    let syntheticMora = 0;
    for (const dayEntry of dailyHashes) {
        for (const [userId, rawMora] of Object.entries(dayEntry.mora || {})) {
            const key = `${dayEntry.day}:${userId}`;
            const expected = Math.max(0, numeric(rawMora));
            const existing = moraByDay.get(key) || 0;
            const difference = Math.max(0, Math.round((expected - existing) * 100) / 100);
            if (difference > 0) {
                addAttempt(attempts, syntheticDailyMora(dayEntry.day, userId, difference));
                syntheticMora += 1;
                moraByDay.set(key, existing + difference);
            }
        }
    }

    const participationByDay = new Map();
    for (const attempt of attempts.values()) {
        if (attempt.eventType !== "mystery" || !attempt.answeredAt) continue;
        const key = `${utcDay(attempt.answeredAt)}:${attempt.userId}`;
        participationByDay.set(key, (participationByDay.get(key) || 0) + 1);
    }

    let syntheticCounts = 0;
    for (const dayEntry of dailyHashes) {
        for (const [userId, rawCount] of Object.entries(dayEntry.counts || {})) {
            const key = `${dayEntry.day}:${userId}`;
            const expected = Math.max(0, Math.trunc(numeric(rawCount)));
            const existing = participationByDay.get(key) || 0;
            for (let i = 1; i <= Math.max(0, expected - existing); i += 1) {
                addAttempt(attempts, syntheticParticipation(dayEntry.day, userId, i));
                syntheticCounts += 1;
                participationByDay.set(key, (participationByDay.get(key) || 0) + 1);
            }
        }
    }

    return { syntheticCounts, syntheticMora };
}

async function fetchDiscordProfile(userId) {
    if (!process.env.DISCORD_TOKEN) return null;
    const response = await fetch(`https://discord.com/api/v10/users/${encodeURIComponent(userId)}`, {
        headers: { Authorization: `Bot ${process.env.DISCORD_TOKEN}` },
    });
    if (response.status === 429) {
        const wait = Math.max(1000, Number(response.headers.get("retry-after") || 1) * 1000);
        await new Promise(resolve => setTimeout(resolve, wait));
        return fetchDiscordProfile(userId);
    }
    if (!response.ok) return null;
    const user = await response.json();
    let avatarUrl = null;
    if (user.avatar) {
        const extension = String(user.avatar).startsWith("a_") ? "gif" : "png";
        avatarUrl = `https://cdn.discordapp.com/avatars/${user.id}/${user.avatar}.${extension}?size=256`;
    } else if (user.id) {
        const index = Number((BigInt(user.id) >> 22n) % 6n);
        avatarUrl = `https://cdn.discordapp.com/embed/avatars/${index}.png`;
    }
    return {
        username: user.username,
        displayName: user.global_name || user.username,
        avatarUrl,
        bot: Boolean(user.bot),
    };
}

async function hydrateProfiles(profiles) {
    if (!process.env.DISCORD_TOKEN || !APPLY) return;
    const ids = [...profiles.keys()];
    for (let offset = 0; offset < ids.length; offset += 4) {
        const batch = ids.slice(offset, offset + 4);
        const lookedUp = await Promise.all(batch.map(async userId => {
            try { return [userId, await fetchDiscordProfile(userId)]; }
            catch (error) {
                console.warn(`[Backfill] Discord profile lookup skipped for ${userId}: ${error.message}`);
                return [userId, null];
            }
        }));
        for (const [userId, profile] of lookedUp) if (profile) addProfile(profiles, userId, profile);
        if (offset + 4 < ids.length) await new Promise(resolve => setTimeout(resolve, 250));
        if ((offset + batch.length) % 100 === 0) console.log(`[Backfill] Profile lookup ${Math.min(offset + batch.length, ids.length)}/${ids.length}`);
    }
}

async function collectRedisData() {
    console.log("[Backfill] Scanning Upstash keys (read-only)…");
    const [mysteryRaw, worldPassRaw, worldPassRewardsRaw, paymentRaw, moraLedger, dailyHashes, passInventories, worldPassWinners] = await Promise.all([
        loadJsonKeys(`${MYSTERY_PREFIX}attempt:*`),
        loadJsonKeys(`${WORLD_PASS_PREFIX}attempt:*`),
        loadJsonKeys(`${WORLD_PASS_PREFIX}reward:*`),
        loadJsonKeys(`${PAYMENT_PREFIX}*`),
        loadMoraLedger(),
        loadMysteryDayHashes(),
        loadWorldPassInventories(),
        loadWorldPassWinners(),
    ]);

    const attempts = new Map();
    const profiles = new Map();
    for (const item of mysteryRaw) {
        const normalized = normalizeMysteryAttempt(item);
        addAttempt(attempts, normalized);
        addProfile(profiles, normalized.userId, normalized);
    }
    for (const item of worldPassRaw) {
        const normalized = normalizeWorldPassAttempt(item);
        addAttempt(attempts, normalized);
        addProfile(profiles, normalized.userId, normalized);
    }

    let rewardAttempts = 0;
    for (const reward of worldPassRewardsRaw) {
        const normalized = normalizePassReward(reward);
        if (!normalized.attemptId || !normalized.userId) continue;
        addAttempt(attempts, normalized);
        addProfile(profiles, normalized.userId, normalized);
        rewardAttempts += 1;
    }

    const ledgerSupplemental = matchAndSupplementMora(attempts, moraLedger);
    const dailyReconciliation = reconcileMysteryDailyStats(attempts, dailyHashes);

    const payments = paymentRaw.map(normalizePayment).filter(payment => payment.transactionId && payment.winnerId);
    for (const payment of payments) {
        addProfile(profiles, payment.winnerId, { username: payment.username, displayName: payment.displayName });
    }
    for (const entry of moraLedger) addProfile(profiles, entry.userId, {});
    for (const inventory of passInventories) addProfile(profiles, inventory.userId, {});
    for (const winner of worldPassWinners) addProfile(profiles, winner.userId, {});

    for (const attempt of attempts.values()) {
        if (attempt.userId) addProfile(profiles, attempt.userId, attempt);
    }

    await hydrateProfiles(profiles);

    return {
        attempts: [...attempts.values()],
        profiles: [...profiles.values()],
        payments,
        passInventories,
        worldPassWinners,
        counts: {
            mysteryAttemptKeys: mysteryRaw.length,
            worldPassAttemptKeys: worldPassRaw.length,
            worldPassRewardKeys: worldPassRewardsRaw.length,
            worldPassRewardAttempts: rewardAttempts,
            moraLedgerEntries: moraLedger.length,
            unmatchedMoraEntries: ledgerSupplemental,
            dailyCountPlaceholders: dailyReconciliation.syntheticCounts,
            dailyMoraPlaceholders: dailyReconciliation.syntheticMora,
            paymentTransactions: payments.length,
            passInventories: passInventories.length,
            lifetimeChallengeWinners: worldPassWinners.length,
            players: profiles.size,
        },
    };
}

function placeholders(rowCount, columnCount, startingIndex = 1) {
    const rows = [];
    let parameter = startingIndex;
    for (let row = 0; row < rowCount; row += 1) {
        const items = [];
        for (let col = 0; col < columnCount; col += 1) items.push(`$${parameter++}`);
        rows.push(`(${items.join(",")})`);
    }
    return rows.join(",");
}

async function insertBatches(client, table, columns, rows, batchSize, onConflict = "") {
    for (let offset = 0; offset < rows.length; offset += batchSize) {
        const batch = rows.slice(offset, offset + batchSize);
        const flat = batch.flat();
        const query = `insert into ${table} (${columns.join(",")}) values ${placeholders(batch.length, columns.length)} ${onConflict}`;
        await client.query(query, flat);
    }
}

const attemptConflict = `on conflict (attempt_id) do update set
    category=coalesce(excluded.category,analytics_event_attempts.category),
    question_id=coalesce(excluded.question_id,analytics_event_attempts.question_id),
    question=coalesce(excluded.question,analytics_event_attempts.question),
    options=case when excluded.options='[]'::jsonb then analytics_event_attempts.options else excluded.options end,
    correct_answer=coalesce(excluded.correct_answer,analytics_event_attempts.correct_answer),
    selected_answer=coalesce(excluded.selected_answer,analytics_event_attempts.selected_answer),
    is_correct=coalesce(excluded.is_correct,analytics_event_attempts.is_correct),
    reward=greatest(excluded.reward,analytics_event_attempts.reward),
    tier=coalesce(excluded.tier,analytics_event_attempts.tier),
    pass_cost=coalesce(excluded.pass_cost,analytics_event_attempts.pass_cost),
    answered_at=coalesce(excluded.answered_at,analytics_event_attempts.answered_at),
    transaction_id=coalesce(excluded.transaction_id,analytics_event_attempts.transaction_id),
    metadata=analytics_event_attempts.metadata || excluded.metadata`;

async function applyBackfill(data) {
    const client = await pool.connect();
    const profileById = new Map(data.profiles.map(profile => [profile.userId, profile]));
    try {
        await client.query("begin");

        const playerRows = data.profiles.map(player => [
            player.userId,
            player.username || player.userId,
            player.displayName || player.username || player.userId,
            player.avatarUrl || null,
            Boolean(player.isBot),
        ]);
        await insertBatches(client, "public.analytics_players",
            ["user_id", "username", "display_name", "avatar_url", "is_bot"], playerRows, 100,
            `on conflict (user_id) do update set
                username=case when excluded.username=excluded.user_id then analytics_players.username else excluded.username end,
                display_name=case when excluded.display_name=excluded.user_id then analytics_players.display_name else excluded.display_name end,
                avatar_url=coalesce(excluded.avatar_url,analytics_players.avatar_url),
                is_bot=excluded.is_bot,last_seen_at=now(),profile_updated_at=now()`);

        const attemptRows = data.attempts.map(attempt => [
            attempt.attemptId,
            attempt.eventType,
            attempt.eventName,
            attempt.userId,
            attempt.category,
            attempt.questionId,
            attempt.question,
            JSON.stringify(attempt.options || []),
            attempt.correctAnswer == null ? null : String(attempt.correctAnswer),
            attempt.selectedAnswer == null ? null : String(attempt.selectedAnswer),
            typeof attempt.isCorrect === "boolean" ? attempt.isCorrect : null,
            numeric(attempt.reward),
            attempt.tier,
            attempt.passCost,
            attempt.startedAt || new Date(),
            attempt.answeredAt,
            attempt.transactionId,
            JSON.stringify(attempt.metadata || {}),
        ]);
        await insertBatches(client, "public.analytics_event_attempts", [
            "attempt_id", "event_type", "event_name", "user_id", "category", "question_id", "question",
            "options", "correct_answer", "selected_answer", "is_correct", "reward", "tier", "pass_cost",
            "started_at", "answered_at", "transaction_id", "metadata",
        ], attemptRows, 45, attemptConflict);

        const activityRows = [];
        for (const attempt of data.attempts) {
            const player = profileById.get(attempt.userId) || {};
            if (attempt.startedAt) activityRows.push([
                `redis-backfill:${attempt.eventType}:${attempt.attemptId}:started`,
                attempt.eventType,
                attempt.eventType === "mystery" ? "QUESTION REVEALED" : "CHALLENGE ENTRY CREATED",
                attempt.userId,
                player.username || null,
                player.displayName || null,
                player.avatarUrl || null,
                attempt.startedAt,
                JSON.stringify({ attemptId: attempt.attemptId, category: attempt.category, tier: attempt.tier, question: attempt.question, backfilled: true }),
            ]);
            if (attempt.answeredAt) activityRows.push([
                `redis-backfill:${attempt.eventType}:${attempt.attemptId}:answered`,
                attempt.eventType,
                typeof attempt.isCorrect === "boolean" ? (attempt.isCorrect ? "CORRECT ANSWER" : "INCORRECT ANSWER") : "HISTORICAL PARTICIPATION",
                attempt.userId,
                player.username || null,
                player.displayName || null,
                player.avatarUrl || null,
                attempt.answeredAt,
                JSON.stringify({ attemptId: attempt.attemptId, selectedAnswer: attempt.selectedAnswer, correctAnswer: attempt.correctAnswer, reward: attempt.reward, backfilled: true }),
            ]);
        }
        for (const payment of data.payments) {
            const eventType = /mystery/i.test(payment.eventType) ? "mystery" : /world.?pass/i.test(payment.eventType) ? "world_pass" : "system";
            const player = profileById.get(payment.winnerId) || {};
            activityRows.push([
                `redis-backfill:payment:${payment.transactionId}:created`, eventType, "PAYMENT CREATED",
                payment.winnerId, player.username || payment.username, player.displayName || payment.displayName,
                player.avatarUrl || null, payment.createdAt,
                JSON.stringify({ transactionId: payment.transactionId, eventName: payment.eventName, reward: payment.reward, status: payment.status, backfilled: true }),
            ]);
            if (payment.status === "paid" && payment.paidAt) activityRows.push([
                `redis-backfill:payment:${payment.transactionId}:paid`, eventType, "PAYMENT MARKED PAID",
                payment.winnerId, player.username || payment.username, player.displayName || payment.displayName,
                player.avatarUrl || null, payment.paidAt,
                JSON.stringify({ transactionId: payment.transactionId, paidBy: payment.paidBy, reward: payment.reward, backfilled: true }),
            ]);
        }
        await insertBatches(client, "public.analytics_activity", [
            "source_key", "event_type", "activity", "user_id", "username", "display_name", "avatar_url", "occurred_at", "details",
        ], activityRows, 75,
        "on conflict do nothing");

        const paymentRows = data.payments.map(payment => [
            payment.transactionId, payment.winnerId, payment.username, payment.displayName,
            payment.eventName, payment.eventType, payment.reward, payment.status,
            payment.paidBy, payment.paidAt, payment.sourceChannelId, payment.sourceMessageId,
            payment.createdAt, payment.updatedAt, JSON.stringify(payment.metadata || {}),
        ]);
        await insertBatches(client, "public.analytics_payments", [
            "transaction_id", "winner_id", "username", "display_name", "event_name", "event_type", "reward",
            "status", "paid_by", "paid_at", "source_channel_id", "source_message_id", "created_at", "updated_at", "metadata",
        ], paymentRows, 50,
        `on conflict (transaction_id) do update set
            status=excluded.status,paid_by=coalesce(excluded.paid_by,analytics_payments.paid_by),
            paid_at=coalesce(excluded.paid_at,analytics_payments.paid_at),
            updated_at=greatest(excluded.updated_at,analytics_payments.updated_at),
            metadata=analytics_payments.metadata || excluded.metadata`);

        const tierValues = TIERS.map(tier =>
            `greatest(coalesce((analytics_worldpass_pass_inventory.lifetime->>'${tier}')::integer,0),coalesce((excluded.lifetime->>'${tier}')::integer,0))`);
        const lifetimeObject = `jsonb_build_object(${TIERS.map((tier, index) => `'${tier}',${tierValues[index]}`).join(",")})`;
        const lifetimeTotal = `(${tierValues.join("+")})`;
        const inventoryRows = data.passInventories.map(entry => [
            entry.userId,
            JSON.stringify(entry.lifetime),
            entry.total,
            JSON.stringify(entry.owned),
            JSON.stringify(entry.available),
            JSON.stringify(entry.reserved),
            entry.estimated,
            new Date(),
        ]);
        await insertBatches(client, "public.analytics_worldpass_pass_inventory", [
            "user_id", "lifetime", "total_lifetime", "current_owned", "current_available", "current_reserved", "lifetime_estimated", "snapshot_at",
        ], inventoryRows, 45,
        `on conflict (user_id) do update set
            lifetime=${lifetimeObject},total_lifetime=${lifetimeTotal},
            current_owned=excluded.current_owned,current_available=excluded.current_available,
            current_reserved=excluded.current_reserved,
            lifetime_estimated=analytics_worldpass_pass_inventory.lifetime_estimated and excluded.lifetime_estimated,
            snapshot_at=greatest(analytics_worldpass_pass_inventory.snapshot_at,excluded.snapshot_at)`);

        const winnerRows = data.worldPassWinners.map(entry => [entry.userId, entry.wins, new Date()]);
        await insertBatches(client, "public.analytics_worldpass_winner_stats", ["user_id", "wins_total", "snapshot_at"], winnerRows, 100,
            `on conflict (user_id) do update set wins_total=greatest(analytics_worldpass_winner_stats.wins_total,excluded.wins_total),
                snapshot_at=greatest(analytics_worldpass_winner_stats.snapshot_at,excluded.snapshot_at)`);

        await client.query("commit");
    } catch (error) {
        await client.query("rollback").catch(() => {});
        throw error;
    } finally {
        client.release();
    }
}

async function checkSchema() {
    const result = await pool.query(
        `select to_regclass('public.analytics_players') as players,
                to_regclass('public.analytics_event_attempts') as attempts,
                to_regclass('public.analytics_activity') as activity,
                to_regclass('public.analytics_payments') as payments,
                to_regclass('public.analytics_worldpass_pass_inventory') as inventory,
                to_regclass('public.analytics_worldpass_winner_stats') as winners`);
    const missingTables = Object.entries(result.rows[0]).filter(([, value]) => !value).map(([name]) => name);
    const sourceColumn = await pool.query(
        `select 1 from information_schema.columns
         where table_schema='public' and table_name='analytics_activity' and column_name='source_key'`);
    if (missingTables.length || !sourceColumn.rowCount) {
        throw new Error("Apply migrations 001_analytics.sql and 002_backfill_support.sql to Supabase before running this backfill.");
    }
}

async function main() {
    console.log(`[Backfill] Mode: ${APPLY ? "APPLY" : "DRY RUN (no Supabase writes)"}`);
    await checkSchema();
    const data = await collectRedisData();

    console.log("\nRedis data found:");
    for (const [name, count] of Object.entries(data.counts)) console.log(`  ${name}: ${count}`);
    console.log(`  normalized attempts: ${data.attempts.length}`);
    console.log(`  normalized payments: ${data.payments.length}`);
    console.log(`  Discord profile lookup: ${APPLY && process.env.DISCORD_TOKEN ? "enabled" : "not requested"}`);

    if (!APPLY) {
        console.log("\nDry run complete. Review counts, then run with --apply to write to Supabase.");
        return;
    }

    await applyBackfill(data);
    console.log("\nBackfill committed to Supabase. Redis was only read; no keys were changed or deleted.");
}

main()
    .catch(error => {
        console.error("[Backfill] Failed:", error.message);
        process.exitCode = 1;
    })
    .finally(async () => {
        await pool.end().catch(() => {});
    });
