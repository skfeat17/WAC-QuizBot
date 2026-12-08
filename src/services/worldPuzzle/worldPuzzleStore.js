require("dotenv").config();
const { Redis } = require("@upstash/redis");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const redis = new Redis({
    url: process.env.UPSTASH_REDIS_REST_URL,
    token: process.env.UPSTASH_REDIS_REST_TOKEN,
});

const PREFIX = "wac:worldpuzzle:";
const DIFFICULTIES = {
    easy: { reward: 10, timeLimitSeconds: 300, size: 3 },
    medium: { reward: 20, timeLimitSeconds: 180, size: 4 },
    hard: { reward: 30, timeLimitSeconds: 120, size: 5 },
};

const CONFIG_PATH = path.join(__dirname, "worldPuzzleConfig.json");
function getCooldownConfig() {
    try {
        const config = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
        const defaults = { easy: { min: 8, max: 12 }, medium: { min: 12, max: 16 }, hard: { min: 16, max: 24 } };
        const ranges = Object.fromEntries(Object.entries(defaults).map(([difficulty, fallback]) => {
            const configured = config.cooldownRanges?.[difficulty];
            const legacyHours = Number(config.cooldownHours?.[difficulty]);
            const hasLegacyHours = config.cooldownHours?.[difficulty] !== undefined && Number.isFinite(legacyHours);
            const oldValue = hasLegacyHours ? Math.max(0, legacyHours) : null;
            const min = Math.max(0, Math.floor(Number(configured?.min ?? oldValue ?? fallback.min)));
            const max = Math.max(min, Math.floor(Number(configured?.max ?? oldValue ?? fallback.max)));
            return [difficulty, { min, max }];
        }));
        return {
            enabled: config.cooldownsEnabled !== false,
            ranges,
            immuneUserIds: Array.isArray(config.immuneUserIds) ? config.immuneUserIds.map(String) : [],
        };
    } catch (error) {
        console.error("🧩 [WORLD PUZZLE] Could not load cooldown config:", error);
        return { enabled: true, ranges: { easy: { min: 8, max: 12 }, medium: { min: 12, max: 16 }, hard: { min: 16, max: 24 } }, immuneUserIds: [] };
    }
}
function getRandomCooldownHours(difficulty) {
    const range = getCooldownConfig().ranges[difficulty];
    if (!range) return 0;
    return range.max <= range.min ? range.min : crypto.randomInt(range.min, range.max + 1);
}
function isCooldownImmune(userId) {
    return getCooldownConfig().immuneUserIds.includes(String(userId));
}

const key = (suffix) => `${PREFIX}${suffix}`;
const userCooldownKey = (userId) => key(`cooldown:${userId}`);

async function getEvent() { return (await redis.get(key("event"))) || { active: false }; }
async function setEvent(event) { await redis.set(key("event"), event); return event; }
async function createSession(session) { await redis.set(key(`session:${session.id}`), session, { ex: 30 * 60 }); return session; }
async function getSession(sessionId) { return redis.get(key(`session:${sessionId}`)); }
async function updateSession(session) { await redis.set(key(`session:${session.id}`), session, { ex: 30 * 60 }); return session; }
async function setUserSession(userId, sessionId) { await redis.set(key(`user-session:${userId}`), String(sessionId), { ex: 30 * 60 }); }
async function getUserSession(userId) { return redis.get(key(`user-session:${userId}`)); }
async function setSessionAttempt(sessionId, attemptId) { await redis.set(key(`session-attempt:${sessionId}`), attemptId, { ex: 30 * 60 }); }
async function getSessionAttempt(sessionId) { return redis.get(key(`session-attempt:${sessionId}`)); }
async function createAttempt(attempt) {
    await redis.set(key(`attempt:${attempt.id}`), attempt, { ex: 6 * 60 * 60 });
    return attempt;
}
async function registerActiveAttempt(attempt) {
    const result = await redis.eval(
        "local old = redis.call('GET', KEYS[1]); if old then local oldKey = ARGV[3] .. old; local raw = redis.call('GET', oldKey); if raw then local a = cjson.decode(raw); a.status = 'abandoned'; a.abandonedAt = tonumber(ARGV[4]); redis.call('SET', oldKey, cjson.encode(a), 'EX', 21600) end end; redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[2]); return 1",
        [key(`active:${attempt.userId}`)],
        [attempt.id, String(attempt.timeLimitSeconds + 60), key("attempt:"), String(Date.now())]
    );
    return Number(result) === 1;
}
async function clearActiveAttempt(userId, attemptId) {
    return redis.eval("if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) else return 0 end", [key(`active:${userId}`)], [attemptId]);
}
async function refreshActiveAttempt(userId, attemptId, ttlSeconds) {
    return redis.eval("if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('EXPIRE', KEYS[1], ARGV[2]) else return 0 end", [key(`active:${userId}`)], [attemptId, String(ttlSeconds)]);
}
async function getAttempt(id) { return redis.get(key(`attempt:${id}`)); }
async function saveAttempt(attempt) { await redis.set(key(`attempt:${attempt.id}`), attempt, { ex: 6 * 60 * 60 }); }
async function saveAnswerCode(code, attempt) {
    await redis.set(key(`code:${code}`), attempt, { ex: 300, nx: true });
}
async function getAnswerCode(code) { return redis.get(key(`code:${code}`)); }
async function claimCooldown(userId, hours) {
    const value = await redis.eval(
        "if redis.call('EXISTS', KEYS[1]) == 1 then return 0 end; redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[2]); return 1",
        [userCooldownKey(userId)],
        [JSON.stringify({ createdAt: Date.now(), hours }), String(hours * 3600)]
    );
    return Number(value) === 1;
}
async function getCooldownSeconds(userId) { return Math.max(0, Number(await redis.ttl(userCooldownKey(userId))) || 0); }
async function clearCooldown(userId) { return Number(await redis.del(userCooldownKey(userId))) > 0; }
async function addClaim(claim) {
    const result = await redis.eval(
        "if redis.call('EXISTS', KEYS[1]) == 1 then return 0 end; redis.call('SET', KEYS[1], ARGV[1], 'EX', 315360000); redis.call('ZADD', KEYS[2], ARGV[2], ARGV[3]); return 1",
        [key(`claim:${claim.id}`), key("claims:records")],
        [JSON.stringify(claim), String(claim.claimedAt), claim.id]
    );
    return Number(result) === 1;
}
async function takeAnswerCode(code) {
    const result = await redis.eval("local v = redis.call('GET', KEYS[1]); if v then redis.call('DEL', KEYS[1]); end; return v", [key(`code:${code}`)], []);
    if (!result) return null;
    return typeof result === "string" ? JSON.parse(result) : result;
}
async function getClaims() {
    const ids = await redis.zrange(key("claims:records"), 0, -1);
    const claims = await Promise.all((ids || []).map((id) => redis.get(key(`claim:${id}`))));
    return claims.filter(Boolean);
}
function dateKey(timestamp = Date.now()) {
    const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit" }).format(timestamp);
    return parts;
}
async function addDailyClaim(claim) {
    const dailyKey = key(`daily:${dateKey(claim.claimedAt)}`);
    await redis.zadd(dailyKey, { score: claim.claimedAt, member: claim.id });
    await redis.expire(dailyKey, 45 * 24 * 60 * 60);
}
async function recordDailyPlay(userId, timestamp = Date.now()) {
    const day = dateKey(timestamp);
    const playsKey = key(`daily-plays:${day}`);
    const playersKey = key(`daily-players:${day}`);
    await Promise.all([
        redis.hincrby(playsKey, "total", 1),
        redis.zadd(playersKey, { score: timestamp, member: String(userId) }),
    ]);
    await Promise.all([
        redis.expire(playsKey, 45 * 24 * 60 * 60),
        redis.expire(playersKey, 45 * 24 * 60 * 60),
    ]);
}
async function getDailyPlayStats() {
    const day = dateKey();
    const [players, plays] = await Promise.all([
        redis.zcard(key(`daily-players:${day}`)),
        redis.hget(key(`daily-plays:${day}`), "total"),
    ]);
    return { players: Number(players) || 0, plays: Number(plays) || 0 };
}
async function getDailyClaims() {
    const ids = await redis.zrange(key(`daily:${dateKey()}`), 0, -1);
    const claims = await Promise.all((ids || []).map((id) => redis.get(key(`claim:${id}`))));
    return claims.filter(Boolean);
}
async function getClaim(attemptId) { return redis.get(key(`claim:${attemptId}`)); }
async function markClaimAnnouncementSent(attemptId) {
    const announcementSentAt = Date.now();
    const [claim, attempt] = await Promise.all([
        getClaim(attemptId),
        getAttempt(attemptId),
    ]);
    if (!claim || !attempt) return false;
    claim.announcementSentAt = announcementSentAt;
    attempt.announcementSentAt = announcementSentAt;
    await Promise.all([
        redis.set(key(`claim:${attemptId}`), claim, { ex: 315360000 }),
        redis.set(key(`attempt:${attemptId}`), attempt, { ex: 6 * 60 * 60 }),
    ]);
    return true;
}
async function getSeenPuzzleImages(userId) {
    return redis.smembers(key(`seen-puzzle-images:${userId}`));
}
async function markPuzzleImageSeen(userId, imageKey) {
    return redis.sadd(key(`seen-puzzle-images:${userId}`), String(imageKey));
}
async function markPuzzleSeen(userId, keys) {
    const values = [...new Set((keys || []).map(String).filter(Boolean))];
    if (!values.length) return 0;
    return redis.sadd(key(`seen-puzzle-images:${userId}`), ...values);
}
async function claimAnswerCode(code, userId, claimedAt, username) {
    const codeKey = key(`code:${code}`);
    const current = await redis.get(codeKey);
    if (!current) return null;
    if (String(current.userId) !== String(userId)) return { wrongUser: true };
    const result = await redis.eval(
        "local raw = redis.call('GET', KEYS[1]); if not raw then return nil end; local a = cjson.decode(raw); if tostring(a.userId) ~= ARGV[1] then return 'WRONG_USER' end; a.claimedAt = tonumber(ARGV[2]); a.status = 'claimed'; a.username = ARGV[3]; local saved = cjson.encode(a); redis.call('SET', KEYS[2], saved, 'EX', 315360000); redis.call('ZADD', KEYS[3], ARGV[2], a.id); redis.call('ZADD', KEYS[4], ARGV[2], a.id); redis.call('SET', KEYS[5], saved, 'EX', 315360000); redis.call('EXPIRE', KEYS[4], 3888000); redis.call('DEL', KEYS[1]); return saved",
        [codeKey, key(`claim:${current.id}`), key("claims:records"), key(`daily:${dateKey(claimedAt)}`), key(`attempt:${current.id}`)],
        [String(userId), String(claimedAt), String(username || "Player")]
    );
    if (!result) return null;
    if (result === "WRONG_USER") return { wrongUser: true };
    return typeof result === "string" ? JSON.parse(result) : result;
}

module.exports = { redis, DIFFICULTIES, getCooldownConfig, getRandomCooldownHours, isCooldownImmune, getEvent, setEvent, createSession, getSession, updateSession, setUserSession, getUserSession, setSessionAttempt, getSessionAttempt, createAttempt, registerActiveAttempt, clearActiveAttempt, refreshActiveAttempt, getAttempt, saveAttempt, saveAnswerCode, getAnswerCode, takeAnswerCode, claimCooldown, getCooldownSeconds, clearCooldown, addClaim, addDailyClaim, recordDailyPlay, getDailyPlayStats, getClaims, getDailyClaims, getClaim, markClaimAnnouncementSent, getSeenPuzzleImages, markPuzzleImageSeen, markPuzzleSeen, claimAnswerCode };
