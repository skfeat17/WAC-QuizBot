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
    easy: { reward: 10, timeLimitSeconds: 200, size: 3 },
    medium: { reward: 20, timeLimitSeconds: 150, size: 4 },
    hard: { reward: 30, timeLimitSeconds: 105, size: 5 },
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
async function listActiveCooldowns() {
    let cursor = 0;
    const rows = [];
    do {
        const result = await redis.scan(cursor, { match: key("cooldown:*"), count: 200 });
        const keys = Array.isArray(result) ? result[1] || [] : result?.keys || [];
        cursor = Number(Array.isArray(result) ? result[0] : result?.cursor) || 0;
        for (const cooldownKey of keys) {
            const ttl = Number(await redis.ttl(cooldownKey));
            if (ttl <= 0) continue;
            const userId = String(cooldownKey).slice(key("cooldown:").length);
            rows.push({ userId, ttl, expiresAt: Date.now() + ttl * 1000 });
        }
    } while (cursor !== 0);
    return rows.sort((a, b) => a.ttl - b.ttl);
}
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
async function recordDailyPlay(userId, mode = "play", timestamp = Date.now()) {
    if (typeof mode === "number") { timestamp = mode; mode = "play"; }
    const day = dateKey(timestamp);
    const playsKey = key(`daily-plays:${day}`);
    const playersKey = key(`daily-players:${day}`);
    const normalizedMode = mode === "practice" ? "practice" : "play";
    const playerKey = key(`daily-player:${day}:${userId}`);
    await Promise.all([
        redis.hincrby(playsKey, "total", 1),
        redis.hincrby(playsKey, normalizedMode, 1),
        redis.zadd(playersKey, { score: timestamp, member: String(userId) }),
        redis.hincrby(playerKey, "attempts", 1),
        redis.hincrby(playerKey, normalizedMode, 1),
    ]);
    await Promise.all([
        redis.expire(playsKey, 45 * 24 * 60 * 60),
        redis.expire(playersKey, 45 * 24 * 60 * 60),
        redis.expire(playerKey, 45 * 24 * 60 * 60),
    ]);
}
async function getDailyPlayStats() {
    const day = dateKey();
    const [playerIds, plays] = await Promise.all([
        redis.zrange(key(`daily-players:${day}`), 0, -1),
        redis.hgetall(key(`daily-plays:${day}`)),
    ]);
    const records = await Promise.all((playerIds || []).map(userId => redis.hgetall(key(`daily-player:${day}:${userId}`))));
    const players = (playerIds || []).map((userId, index) => ({
        userId: String(userId),
        attempts: Number(records[index]?.attempts) || 0,
        play: Number(records[index]?.play) || 0,
        practice: Number(records[index]?.practice) || 0,
    }));
    return {
        players: players.length,
        plays: Number(plays?.total) || 0,
        play: Number(plays?.play) || 0,
        practice: Number(plays?.practice) || 0,
        byUser: Object.fromEntries(players.map(player => [player.userId, player])),
    };
}
async function getDailyClaims() {
    const ids = await redis.zrange(key(`daily:${dateKey()}`), 0, -1);
    const claims = await Promise.all((ids || []).map((id) => redis.get(key(`claim:${id}`))));
    return claims.filter(Boolean);
}
async function getDailyCompletedAttempts() {
    const day = dateKey();
    const [historyIds, claims] = await Promise.all([
        redis.zrange(key("attempt-history:recent"), 0, -1, { rev: true }),
        getDailyClaims(),
    ]);
    const history = await Promise.all((historyIds || []).map(id => redis.get(key(`attempt-history:record:${id}`))));
    const todayRecords = history.filter(record => record && dateKey(Number(record.solvedAt)) === day);
    const byId = new Map(todayRecords.map(record => [String(record.id), record]));
    for (const claim of claims) byId.set(String(claim.id), claim);
    return [...byId.values()];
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
function reservationKey(uniqueKey) {
    return `puzzle-reservation:${crypto.createHash("sha256").update(String(uniqueKey)).digest("hex")}`;
}
async function getGloballyUsedPuzzleKeys() {
    return redis.smembers(key("puzzles:solved"));
}
function historyRetentionSeconds() { return 315360000; }
function bestScore(attempt, includeDifficulty = false) {
    const difficultyRank = { easy: 0, medium: 1, hard: 2 }[attempt.difficulty] || 0;
    const quality = -(Number(attempt.moves) * 1000000) - Number(attempt.timeSeconds);
    return (includeDifficulty ? difficultyRank * 1000000000000 : 0) + quality;
}
async function saveAttemptHistory(attempt) {
    const record = {
        id: String(attempt.id),
        userId: String(attempt.userId),
        username: String(attempt.discordUsername || attempt.username || "Player"),
        globalName: String(attempt.globalName || attempt.username || attempt.discordUsername || "Player"),
        difficulty: String(attempt.difficulty),
        moves: Number(attempt.moves) || 0,
        timeSeconds: Number(attempt.timeSeconds) || 0,
        reward: attempt.mode === "practice" ? 0 : Number(attempt.reward) || 0,
        mode: attempt.mode === "practice" ? "practice" : "play",
        solvedAt: Number(attempt.solvedAt) || Date.now(),
        country: String(attempt.puzzle?.country || "World"),
        title: String(attempt.puzzle?.title || "Picture puzzle"),
    };
    const retention = historyRetentionSeconds();
    await Promise.all([
        redis.set(key(`attempt-history:record:${record.id}`), record, { ex: retention }),
        redis.zadd(key("attempt-history:recent"), { score: record.solvedAt, member: record.id }),
        redis.zadd(key(`attempt-history:user-recent:${record.userId}`), { score: record.solvedAt, member: record.id }),
    ]);
    await Promise.all([
        redis.expire(key("attempt-history:recent"), retention),
        redis.expire(key(`attempt-history:user-recent:${record.userId}`), retention),
    ]);
    if (record.mode !== "practice") {
        const difficulty = record.difficulty;
        const bestKey = key(`attempt-history:best-record:${record.userId}:${difficulty}`);
        const allBestIndex = key("attempt-history:best-all");
        const difficultyBestIndex = key(`attempt-history:best:${difficulty}`);
        const member = `${record.userId}:${difficulty}`;
        const scoreAll = String(bestScore(record, true));
        const scoreDifficulty = String(bestScore(record));
        const script = "local current = redis.call('GET', KEYS[1]); local next = cjson.decode(ARGV[1]); local better = true; if current then local old = cjson.decode(current); better = next.moves < old.moves or (next.moves == old.moves and next.timeSeconds < old.timeSeconds) end; if better then redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[2]); redis.call('ZADD', KEYS[2], ARGV[3], ARGV[4]); redis.call('ZADD', KEYS[3], ARGV[5], ARGV[4]); redis.call('EXPIRE', KEYS[2], ARGV[2]); redis.call('EXPIRE', KEYS[3], ARGV[2]); return 1 end; return 0";
        await redis.eval(script, [bestKey, allBestIndex, difficultyBestIndex], [JSON.stringify(record), String(retention), scoreAll, member, scoreDifficulty]);
    }
    return record;
}
async function readAttemptHistoryRecord(id) { return redis.get(key(`attempt-history:record:${id}`)); }
async function getAttemptHistory({ view, userId, difficulty = "all", limit = 25 }) {
    const safeLimit = Math.max(1, Math.min(50, Number(limit) || 25));
    let members = [];
    let records = [];
    if (view === "my-recent" || view === "global-recent") {
        const index = view === "my-recent" ? key(`attempt-history:user-recent:${userId}`) : key("attempt-history:recent");
        members = await redis.zrange(index, 0, difficulty === "all" ? safeLimit - 1 : 1999, { rev: true });
        records = await Promise.all((members || []).map(readAttemptHistoryRecord));
        records = records.filter(Boolean).filter(record => difficulty === "all" || record.difficulty === difficulty).slice(0, safeLimit);
    } else if (view === "global-best") {
        const index = difficulty === "all" ? key("attempt-history:best-all") : key(`attempt-history:best:${difficulty}`);
        members = await redis.zrange(index, 0, safeLimit - 1, { rev: true });
        records = await Promise.all((members || []).map(member => {
            const [recordUserId, recordDifficulty] = String(member).split(":");
            return redis.get(key(`attempt-history:best-record:${recordUserId}:${recordDifficulty}`));
        }));
    } else if (view === "my-best") {
        const difficulties = difficulty === "all" ? ["hard", "medium", "easy"] : [difficulty];
        records = await Promise.all(difficulties.map(level => redis.get(key(`attempt-history:best-record:${userId}:${level}`))));
        records = records.filter(Boolean).sort((a, b) => bestScore(b, true) - bestScore(a, true)).slice(0, safeLimit);
    } else {
        return [];
    }
    return records.filter(Boolean).map(record => typeof record === "string" ? JSON.parse(record) : record);
}
async function reservePuzzle(uniqueKeys, attemptId, ttlSeconds) {
    const values = [...new Set((uniqueKeys || []).map(String).filter(Boolean))];
    if (!values.length) return false;
    const reservationKeys = values.map(value => key(reservationKey(value)));
    const keys = [key("puzzles:solved"), ...reservationKeys];
    const args = [String(attemptId), String(Math.max(60, Math.ceil(Number(ttlSeconds) || 60))), ...values];
    const script = "local n = #KEYS - 1; for i = 1, n do if redis.call('SISMEMBER', KEYS[1], ARGV[i + 2]) == 1 then return 0 end; local owner = redis.call('GET', KEYS[i + 1]); if owner and owner ~= ARGV[1] then return 0 end end; for i = 1, n do redis.call('SET', KEYS[i + 1], ARGV[1], 'EX', ARGV[2]) end; return 1";
    return Number(await redis.eval(script, keys, args)) === 1;
}
async function releasePuzzleReservation(uniqueKeys, attemptId) {
    const reservationKeys = [...new Set((uniqueKeys || []).map(String).filter(Boolean))].map(value => key(reservationKey(value)));
    if (!reservationKeys.length) return 0;
    const script = "local removed = 0; for i = 1, #KEYS do if redis.call('GET', KEYS[i]) == ARGV[1] then removed = removed + redis.call('DEL', KEYS[i]) end end; return removed";
    return Number(await redis.eval(script, reservationKeys, [String(attemptId)])) || 0;
}
async function markPuzzleSolved(uniqueKeys, attemptId) {
    const values = [...new Set((uniqueKeys || []).map(String).filter(Boolean))];
    if (!values.length) return 0;
    const reservationKeys = values.map(value => key(reservationKey(value)));
    const script = "for i = 1, #KEYS - 1 do redis.call('SADD', KEYS[1], ARGV[i + 1]); if redis.call('GET', KEYS[i + 1]) == ARGV[1] then redis.call('DEL', KEYS[i + 1]) end end; return #ARGV - 1";
    return Number(await redis.eval(script, [key("puzzles:solved"), ...reservationKeys], [String(attemptId), ...values])) || 0;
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

module.exports = { redis, DIFFICULTIES, getCooldownConfig, getRandomCooldownHours, isCooldownImmune, getEvent, setEvent, createSession, getSession, updateSession, setUserSession, setSessionAttempt, getSessionAttempt, createAttempt, registerActiveAttempt, clearActiveAttempt, refreshActiveAttempt, getAttempt, saveAttempt, saveAttemptHistory, getAttemptHistory, saveAnswerCode, getAnswerCode, takeAnswerCode, claimCooldown, getCooldownSeconds, listActiveCooldowns, clearCooldown, addClaim, addDailyClaim, recordDailyPlay, getDailyPlayStats, getClaims, getDailyClaims, getDailyCompletedAttempts, getClaim, markClaimAnnouncementSent, getSeenPuzzleImages, markPuzzleImageSeen, markPuzzleSeen, getGloballyUsedPuzzleKeys, reservePuzzle, releasePuzzleReservation, markPuzzleSolved, claimAnswerCode };
