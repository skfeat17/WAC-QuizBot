// worldQuizRedis.js
require("dotenv").config();

const { Redis } = require("@upstash/redis");

const redis = new Redis({
    url: process.env.UPSTASH_REDIS_REST_URL,
    token: process.env.UPSTASH_REDIS_REST_TOKEN,
});

// ==========================================
// SETTINGS
// ==========================================

const PREFIX = "wac:mysteryevent:";

const EVENT_TTL_SECONDS = 365 * 24 * 60 * 60;
const ACTIVE_ATTEMPT_TTL_SECONDS = 5 * 60;

// A fact can be reused once its previous use is at least 14 days old.
const QUESTION_HISTORY_DAYS = 14;
const QUESTION_HISTORY_WINDOW_MS = QUESTION_HISTORY_DAYS * 24 * 60 * 60 * 1000;

// Random player cooldown: 12–16 hours.
const MIN_COOLDOWN_SECONDS = 5 * 60 * 60;
const MAX_COOLDOWN_SECONDS = 7 * 60 * 60;

// Fixed cooldown applied after an incorrect answer (5 minutes).
const Incorrect_Answer_Cooldown = 0.2*60;

// Question pool.
const QUESTION_POOL_TARGET = 30;
const QUESTION_POOL_MINIMUM = 5;

// Users who never receive a Mystery Event cooldown.
const MYSTERY_EVENT_COOLDOWN_IMMUNE = [
    "1295671787375296542",
    // "1242132608574292118",
    // "759810328791482428"  //kairi
];

// ==========================================
// KEY HELPERS
// ==========================================

function eventKey(eventId) {
    return `${PREFIX}event:${eventId}`;
}

function cooldownKey(userId) {
    return `${PREFIX}cooldown:${userId}`;
}

function incorrectAnswerCooldownKey(userId) {
    return `${PREFIX}incorrect-cooldown:${userId}`;
}

function answerCooldownSettingsKey() {
    return `${PREFIX}answer-cooldown-settings`;
}

function attemptKey(attemptId) {
    return `${PREFIX}attempt:${attemptId}`;
}

function activeAttemptKey(userId) {
    return `${PREFIX}active-attempt:${userId}`;
}

function questionHistoryKey() {
    return `${PREFIX}questions`;
}

function questionSubjectHistoryKey() {
    return `${PREFIX}subjects`;
}

function questionHistoryDatedKey() {
    return `${PREFIX}questions:dated`;
}

function questionSubjectHistoryDatedKey() {
    return `${PREFIX}subjects:dated`;
}

function questionHistoryMigrationKey() {
    return `${PREFIX}history:14d:migrated:v2`;
}

function questionPoolKey() {
    return `${PREFIX}pool`;
}

// ==========================================
// RANDOM COOLDOWN
// ==========================================

function generateRandomCooldownSeconds(
    minSeconds = MIN_COOLDOWN_SECONDS,
    maxSeconds = MAX_COOLDOWN_SECONDS
) {
    const range =
        maxSeconds -
        minSeconds +
        1;

    return (
        Math.floor(Math.random() * range) +
        minSeconds
    );
}

async function getMysteryAnswerCooldownRange() {
    try {
        const saved = await redis.get(answerCooldownSettingsKey());
        const minSeconds = Number(saved?.minSeconds);
        const maxSeconds = Number(saved?.maxSeconds);
        if (Number.isSafeInteger(minSeconds) && Number.isSafeInteger(maxSeconds) && minSeconds > 0 && maxSeconds >= minSeconds) {
            return { minSeconds, maxSeconds };
        }
        return { minSeconds: MIN_COOLDOWN_SECONDS, maxSeconds: MAX_COOLDOWN_SECONDS };
    } catch (error) {
        console.error("❌ Mystery answer-cooldown settings read error:", error.message);
        throw error;
    }
}

async function setMysteryAnswerCooldownRange(minSeconds, maxSeconds) {
    if (!Number.isSafeInteger(minSeconds) || !Number.isSafeInteger(maxSeconds) || minSeconds <= 0 || maxSeconds < minSeconds || maxSeconds > 10 * 365 * 24 * 60 * 60) {
        throw new Error("Invalid answer-cooldown range. Max must be at least min and no more than 10 years.");
    }
    const settings = { minSeconds, maxSeconds, updatedAt: Date.now() };
    await redis.set(answerCooldownSettingsKey(), settings);
    return settings;
}

// ==========================================
// COOLDOWN
// ==========================================

async function getMysteryCooldown(userId) {
    try {
        return await redis.ttl(
            cooldownKey(userId)
        );
    } catch (error) {
        console.error(
            "❌ Mystery cooldown read error:",
            error.message
        );

        throw error;
    }
}

async function hasMysteryCooldown(userId) {
    if (
        MYSTERY_EVENT_COOLDOWN_IMMUNE.includes(
            String(userId)
        )
    ) {
        return false;
    }

    try {
        return (
            await getMysteryCooldown(userId)
        ) > 0;
    } catch (error) {
        console.error(
            "❌ Mystery cooldown check error:",
            error.message
        );

        throw error;
    }
}

/**
 * Atomically claims a random cooldown.
 *
 * Returns:
 *
 * {
 *     claimed: true,
 *     cooldownSeconds: 12345
 * }
 *
 * OR:
 *
 * {
 *     claimed: false,
 *     cooldownSeconds: null
 * }
 *
 * NX prevents rapid double-clicks from
 * creating/replacing the cooldown.
 */
async function claimMysteryCooldown(userId) {
    if (
        MYSTERY_EVENT_COOLDOWN_IMMUNE.includes(
            String(userId)
        )
    ) {
        return {
            claimed: true,
            cooldownSeconds: 0,
        };
    }

    const { minSeconds, maxSeconds } = await getMysteryAnswerCooldownRange();
    const cooldownSeconds = generateRandomCooldownSeconds(minSeconds, maxSeconds);

    try {
        const result = await redis.set(
            cooldownKey(userId),
            {
                userId: String(userId),
                createdAt: Date.now(),
                cooldownSeconds,
            },
            {
                nx: true,
                ex: cooldownSeconds,
            }
        );

        return {
            claimed: result === "OK",
            cooldownSeconds:
                result === "OK"
                    ? cooldownSeconds
                    : null,
        };
    } catch (error) {
        console.error(
            "❌ Mystery cooldown claim error:",
            error.message
        );

        throw error;
    }
}

async function setMysteryCooldown(
    userId,
    cooldownSeconds = null
) {
    if (
        MYSTERY_EVENT_COOLDOWN_IMMUNE.includes(
            String(userId)
        )
    ) {
        return {
            cooldownSeconds: 0,
        };
    }

    const seconds =
        Number.isInteger(cooldownSeconds) &&
            cooldownSeconds > 0
            ? cooldownSeconds
            : generateRandomCooldownSeconds();

    try {
        await redis.set(
            cooldownKey(userId),
            {
                userId: String(userId),
                createdAt: Date.now(),
                cooldownSeconds: seconds,
            },
            {
                ex: seconds,
            }
        );

        return {
            cooldownSeconds: seconds,
        };
    } catch (error) {
        console.error(
            "❌ Mystery cooldown set error:",
            error.message
        );

        throw error;
    }
}

async function clearMysteryCooldown(userId) {
    try {
        const deleted = await redis.del(
            cooldownKey(userId)
        );

        return Number(deleted) > 0;
    } catch (error) {
        console.error(
            "❌ Mystery cooldown clear error:",
            error.message
        );

        throw error;
    }
}

async function listAllMysteryCooldowns() {
    let cursor = 0;
    const cooldowns = [];

    try {
        do {
            const result = await redis.scan(
                cursor,
                {
                    match: `${PREFIX}cooldown:*`,
                    count: 200,
                }
            );

            let nextCursor;
            let keys;

            if (Array.isArray(result)) {
                nextCursor = result[0];
                keys = result[1] || [];
            } else {
                nextCursor = result?.cursor ?? 0;
                keys = result?.keys || [];
            }

            cursor = Number(nextCursor) || 0;
            keys = Array.isArray(keys) ? keys : [];

            for (const key of keys) {
                const ttl = Number(await redis.ttl(key));

                if (ttl <= 0) {
                    continue;
                }

                const prefix = `${PREFIX}cooldown:`;
                const userId = String(key).startsWith(prefix)
                    ? String(key).slice(prefix.length)
                    : null;

                if (!userId) {
                    continue;
                }

                cooldowns.push({
                    userId,
                    ttl,
                    expiresAt: Date.now() + ttl * 1000,
                });
            }
        } while (cursor !== 0);

        cooldowns.sort((a, b) => a.ttl - b.ttl);

        return cooldowns;
    } catch (error) {
        console.error(
            "❌ Failed to list Mystery Event cooldowns:",
            error.message
        );

        throw error;
    }
}

async function clearAllMysteryCooldowns() {
    let cursor = 0;
    let deleted = 0;

    try {
        do {
            const result = await redis.scan(
                cursor,
                {
                    match: `${PREFIX}cooldown:*`,
                    count: 200,
                }
            );

            let nextCursor;
            let keys;

            if (Array.isArray(result)) {
                nextCursor = result[0];
                keys = result[1] || [];
            } else {
                nextCursor =
                    result?.cursor ?? 0;

                keys =
                    result?.keys || [];
            }

            cursor =
                Number(nextCursor) || 0;

            keys = Array.isArray(keys)
                ? keys
                : [];

            if (keys.length > 0) {
                for (
                    let i = 0;
                    i < keys.length;
                    i += 100
                ) {
                    const chunk =
                        keys.slice(
                            i,
                            i + 100
                        );

                    await redis.del(
                        ...chunk
                    );

                    deleted +=
                        chunk.length;
                }
            }
        } while (cursor !== 0);

        console.log(
            `🧹 Cleared ${deleted} Mystery Event cooldown(s).`
        );

        return deleted;
    } catch (error) {
        console.error(
            "❌ Failed to clear Mystery Event cooldowns:",
            error.message
        );

        throw error;
    }
}

// ==========================================
// INCORRECT-ANSWER COOLDOWN (SEPARATE KEY)
// ==========================================

async function getIncorrectAnswerCooldown(userId) {
    try {
        return await redis.ttl(incorrectAnswerCooldownKey(userId));
    } catch (error) {
        console.error("❌ Incorrect-answer cooldown read error:", error.message);
        throw error;
    }
}

async function claimIncorrectAnswerCooldown(userId) {
    try {
        const result = await redis.set(
            incorrectAnswerCooldownKey(userId),
            {
                userId: String(userId),
                createdAt: Date.now(),
                cooldownSeconds: Incorrect_Answer_Cooldown,
            },
            {
                nx: true,
                ex: Incorrect_Answer_Cooldown,
            }
        );

        return {
            claimed: result === "OK",
            cooldownSeconds: result === "OK" ? Incorrect_Answer_Cooldown : null,
        };
    } catch (error) {
        console.error("❌ Incorrect-answer cooldown claim error:", error.message);
        throw error;
    }
}

// ==========================================
// ACTIVE EVENT
// ==========================================

const ACTIVE_EVENT_KEY =
    `${PREFIX}active`;

async function getActiveMysteryEventId() {
    try {
        return await redis.get(
            ACTIVE_EVENT_KEY
        );
    } catch (error) {
        console.error(
            "❌ Mystery active event read error:",
            error.message
        );

        return null;
    }
}

async function acquireMysteryEvent(
    eventId
) {
    try {
        const result = await redis.set(
            ACTIVE_EVENT_KEY,
            String(eventId),
            {
                nx: true,
                ex: EVENT_TTL_SECONDS,
            }
        );

        return result === "OK";
    } catch (error) {
        console.error(
            "❌ Mystery active event lock error:",
            error.message
        );

        throw error;
    }
}

async function releaseMysteryEvent(
    eventId
) {
    try {
        const currentEventId =
            await redis.get(
                ACTIVE_EVENT_KEY
            );

        if (
            currentEventId !== null &&
            String(currentEventId) ===
            String(eventId)
        ) {
            await redis.del(
                ACTIVE_EVENT_KEY
            );

            return true;
        }

        return false;
    } catch (error) {
        console.error(
            "❌ Mystery active event release error:",
            error.message
        );

        return false;
    }
}

// ==========================================
// EVENT STORAGE
// ==========================================

async function saveMysteryEvent(
    eventId,
    event
) {
    try {
        await redis.set(
            eventKey(eventId),
            event,
            {
                ex: EVENT_TTL_SECONDS,
            }
        );

        return true;
    } catch (error) {
        console.error(
            "❌ Mystery event save error:",
            error.message
        );

        throw error;
    }
}

async function getMysteryEvent(
    eventId
) {
    try {
        return await redis.get(
            eventKey(eventId)
        );
    } catch (error) {
        console.error(
            "❌ Mystery event read error:",
            error.message
        );

        throw error;
    }
}

async function updateMysteryEvent(
    eventId,
    event
) {
    try {
        await redis.set(
            eventKey(eventId),
            event,
            {
                ex: EVENT_TTL_SECONDS,
            }
        );

        return true;
    } catch (error) {
        console.error(
            "❌ Mystery event update error:",
            error.message
        );

        throw error;
    }
}

async function deleteMysteryEvent(
    eventId
) {
    try {
        await redis.del(
            eventKey(eventId)
        );

        return true;
    } catch (error) {
        console.error(
            "❌ Mystery event delete error:",
            error.message
        );

        throw error;
    }
}

// ==========================================
// QUESTION NORMALIZATION
// ==========================================

function normalizeContextPart(value) {
    return String(value ?? "")
        .toLowerCase()
        .normalize("NFD")
        .replace(
            /[\u0300-\u036f]/g,
            ""
        )
        .replace(
            /\s+/g,
            " "
        )
        .trim();
}

// ==========================================
// QUESTION CONTEXT
// ==========================================

function createQuestionContext({
    category,
    question,
    answers,
    correctAnswer,
}) {
    const normalizedAnswers =
        Array.isArray(answers)
            ? answers
                .map(
                    normalizeContextPart
                )
                .sort()
            : [];

    return [
        normalizeContextPart(category),
        normalizeContextPart(question),
        normalizedAnswers.join("|"),
        normalizeContextPart(
            correctAnswer
        ),
    ].join(" :: ");
}

// ==========================================
// QUESTION HISTORY (ROLLING 14-DAY WINDOW)
// ==========================================

// Legacy Set entries have no reliable timestamps. This v2 migration resets
// that undated legacy history to score 0 so it does not block generation.
// From this migration onward, every newly saved entry gets a real timestamp
// and is blocked for exactly 14 days.
let questionHistoryMigrationPromise = null;

async function ensureQuestionHistoryMigrated() {
    if (questionHistoryMigrationPromise) return questionHistoryMigrationPromise;

    questionHistoryMigrationPromise = (async () => {
        const migrationKey = questionHistoryMigrationKey();
        const alreadyMigrated = await redis.get(migrationKey);
        if (alreadyMigrated) return;

        const migrationTimestamp = 0;
        const legacyContexts = await redis.smembers(questionHistoryKey());
        const legacySubjects = await redis.smembers(questionSubjectHistoryKey());

        const migrateMembers = async (key, members) => {
            const values = Array.isArray(members) ? members.filter(Boolean) : [];
            for (let i = 0; i < values.length; i += 100) {
                const chunk = values.slice(i, i + 100);
                await Promise.all(
                    chunk.map((member) =>
                        redis.zadd(key, {
                            score: migrationTimestamp,
                            member: String(member),
                        })
                    )
                );
            }
        };

        await migrateMembers(questionHistoryDatedKey(), legacyContexts);
        await migrateMembers(questionSubjectHistoryDatedKey(), legacySubjects);

        await redis.set(migrationKey, "1", { ex: EVENT_TTL_SECONDS });
    })();

    try {
        await questionHistoryMigrationPromise;
    } catch (error) {
        questionHistoryMigrationPromise = null;
        throw error;
    }
}

async function pruneOldQuestionHistory(key) {
    // Keep the sorted sets intact; all reads/checks apply this cutoff.
    return Date.now() - QUESTION_HISTORY_WINDOW_MS;
}

async function hasQuestionBeenUsed(context) {
    if (!context) return false;

    try {
        await ensureQuestionHistoryMigrated();
        const cutoff = await pruneOldQuestionHistory(questionHistoryDatedKey());
        const score = await redis.zscore(questionHistoryDatedKey(), String(context));
        return score !== null && score !== undefined && Number(score) >= cutoff;
    } catch (error) {
        console.error(
            "❌ Mystery question history check error:",
            error.message
        );
        throw error;
    }
}

async function saveQuestionContext(context) {
    if (!context) return true;

    try {
        await ensureQuestionHistoryMigrated();
        const timestamp = Date.now();
        await redis.zadd(questionHistoryDatedKey(), {
            score: timestamp,
            member: String(context),
        });
        // Keep the legacy set populated for compatibility with older code.
        await redis.sadd(questionHistoryKey(), String(context));
        return true;
    } catch (error) {
        console.error(
            "❌ Mystery question history save error:",
            error.message
        );
        throw error;
    }
}

async function saveQuestionContexts(contexts) {
    if (!Array.isArray(contexts) || contexts.length === 0) return;

    const uniqueContexts = [...new Set(contexts.filter(Boolean).map(String))];
    if (!uniqueContexts.length) return;

    try {
        await ensureQuestionHistoryMigrated();
        const timestamp = Date.now();

        await Promise.all(
            uniqueContexts.map((member) =>
                redis.zadd(questionHistoryDatedKey(), {
                    score: timestamp,
                    member,
                })
            )
        );

        // Keep the legacy set populated for compatibility with older code.
        await redis.sadd(questionHistoryKey(), ...uniqueContexts);
    } catch (error) {
        console.error(
            "❌ Mystery question histories save error:",
            error.message
        );
        throw error;
    }
}

async function getStoredQuestionContexts() {
    try {
        await ensureQuestionHistoryMigrated();
        const cutoff = await pruneOldQuestionHistory(questionHistoryDatedKey());
        const contexts = await redis.zrange(
            questionHistoryDatedKey(),
            cutoff,
            "+inf",
            { byScore: true }
        );
        return Array.isArray(contexts) ? contexts : [];
    } catch (error) {
        console.error(
            "❌ Mystery question history read error:",
            error.message
        );
        throw error;
    }
}

// ==========================================
// SUBJECT HISTORY
// ==========================================

async function hasQuestionSubjectBeenUsed(subject) {
    const normalizedSubject = normalizeContextPart(subject);
    if (!normalizedSubject) return false;

    try {
        await ensureQuestionHistoryMigrated();
        const cutoff = await pruneOldQuestionHistory(questionSubjectHistoryDatedKey());
        const score = await redis.zscore(
            questionSubjectHistoryDatedKey(),
            normalizedSubject
        );
        return score !== null && score !== undefined && Number(score) >= cutoff;
    } catch (error) {
        console.error(
            "❌ Mystery subject history check error:",
            error.message
        );
        throw error;
    }
}

async function saveQuestionSubject(subject) {
    const normalizedSubject = normalizeContextPart(subject);
    if (!normalizedSubject) return;

    try {
        await ensureQuestionHistoryMigrated();
        await redis.zadd(questionSubjectHistoryDatedKey(), {
            score: Date.now(),
            member: normalizedSubject,
        });
        // Keep the legacy set populated for compatibility with older code.
        await redis.sadd(questionSubjectHistoryKey(), normalizedSubject);
    } catch (error) {
        console.error(
            "❌ Mystery subject history save error:",
            error.message
        );
        throw error;
    }
}

async function saveQuestionSubjects(subjects) {
    if (!Array.isArray(subjects) || subjects.length === 0) return;

    const normalizedSubjects = [
        ...new Set(subjects.map(normalizeContextPart).filter(Boolean)),
    ];
    if (!normalizedSubjects.length) return;

    try {
        await ensureQuestionHistoryMigrated();
        const timestamp = Date.now();

        await Promise.all(
            normalizedSubjects.map((member) =>
                redis.zadd(questionSubjectHistoryDatedKey(), {
                    score: timestamp,
                    member,
                })
            )
        );

        // Keep the legacy set populated for compatibility with older code.
        await redis.sadd(questionSubjectHistoryKey(), ...normalizedSubjects);
    } catch (error) {
        console.error(
            "❌ Mystery subjects save error:",
            error.message
        );
        throw error;
    }
}

async function getStoredQuestionSubjects() {
    try {
        await ensureQuestionHistoryMigrated();
        const cutoff = await pruneOldQuestionHistory(questionSubjectHistoryDatedKey());
        const subjects = await redis.zrange(
            questionSubjectHistoryDatedKey(),
            cutoff,
            "+inf",
            { byScore: true }
        );
        return Array.isArray(subjects) ? subjects : [];
    } catch (error) {
        console.error(
            "❌ Mystery subject history read error:",
            error.message
        );
        throw error;
    }
}

// ==========================================
// QUESTION POOL
// ==========================================

async function getMysteryQuestionPool() {
    try {
        const pool = await redis.lrange(
            questionPoolKey(),
            0,
            -1
        );

        if (!Array.isArray(pool)) {
            return [];
        }

        return pool
            .map((item) => {
                if (
                    typeof item ===
                    "string"
                ) {
                    try {
                        return JSON.parse(
                            item
                        );
                    } catch {
                        return null;
                    }
                }

                return item;
            })
            .filter(Boolean);
    } catch (error) {
        console.error(
            "❌ Mystery question pool read error:",
            error.message
        );

        throw error;
    }
}

async function getMysteryQuestionPoolSize() {
    try {
        return await redis.llen(
            questionPoolKey()
        );
    } catch (error) {
        console.error(
            "❌ Mystery question pool size error:",
            error.message
        );

        throw error;
    }
}

/**
 * Adds validated questions to the pool.
 */
async function addMysteryQuestionsToPool(
    questions
) {
    if (
        !Array.isArray(questions) ||
        questions.length === 0
    ) {
        return 0;
    }

    try {
        const serializedQuestions =
            questions.map((question) =>
                JSON.stringify(question)
            );

        await redis.rpush(
            questionPoolKey(),
            ...serializedQuestions
        );

        console.log(
            `📦 Added ${questions.length} question(s) to Mystery Event pool.`
        );

        return questions.length;
    } catch (error) {
        console.error(
            "❌ Mystery question pool save error:",
            error.message
        );

        throw error;
    }
}

/**
 * Atomically removes ONE question
 * from the pool.
 *
 * Redis LPOP guarantees that two
 * simultaneous reveal clicks cannot
 * receive the same question.
 */
async function claimMysteryQuestion() {
    try {
        const rawQuestion =
            await redis.lpop(
                questionPoolKey()
            );

        if (!rawQuestion) {
            return null;
        }

        try {
            return typeof rawQuestion ===
                "string"
                ? JSON.parse(rawQuestion)
                : rawQuestion;
        } catch (error) {
            console.error(
                "❌ Invalid question found in Mystery Event pool:",
                error.message
            );

            return null;
        }
    } catch (error) {
        console.error(
            "❌ Mystery question claim error:",
            error.message
        );

        throw error;
    }
}

async function clearMysteryQuestionPool() {
    try {
        const deleted =
            await redis.del(
                questionPoolKey()
            );

        console.log(
            "🧹 Mystery Event question pool cleared."
        );

        return deleted;
    } catch (error) {
        console.error(
            "❌ Mystery question pool clear error:",
            error.message
        );

        throw error;
    }
}

// ==========================================
// ATTEMPT STORAGE
// ==========================================

async function saveMysteryAttempt(
    attemptId,
    attempt
) {
    try {
        await redis.set(
            attemptKey(attemptId),
            attempt,
            {
                ex: EVENT_TTL_SECONDS,
            }
        );

        return true;
    } catch (error) {
        console.error(
            "❌ Mystery attempt save error:",
            error.message
        );

        throw error;
    }
}

async function getMysteryAttempt(
    attemptId
) {
    try {
        return await redis.get(
            attemptKey(attemptId)
        );
    } catch (error) {
        console.error(
            "❌ Mystery attempt read error:",
            error.message
        );

        throw error;
    }
}

// One answer claim per attempt. Redis NX makes duplicate clicks safe even
// when the bot is running in multiple processes or reads stale attempt data.
async function claimMysteryQuestionAnswer(attemptId, questionId) {
    try {
        const result = await redis.set(
            `${attemptKey(attemptId)}:answer-claimed`,
            { questionId: String(questionId), claimedAt: Date.now() },
            { nx: true, ex: EVENT_TTL_SECONDS }
        );
        return result === "OK";
    } catch (error) {
        console.error("❌ Mystery answer claim error:", error.message);
        throw error;
    }
}

async function reserveMysteryUserAttempt(userId, attemptId) {
    try {
        const result = await redis.set(
            activeAttemptKey(userId),
            String(attemptId),
            { nx: true, ex: ACTIVE_ATTEMPT_TTL_SECONDS }
        );
        return result === "OK";
    } catch (error) {
        console.error("❌ Mystery attempt reservation error:", error.message);
        throw error;
    }
}

async function releaseMysteryUserAttempt(userId, attemptId) {
    try {
        const key = activeAttemptKey(userId);
        if (String(await redis.get(key) || "") !== String(attemptId)) return false;
        await redis.del(key);
        return true;
    } catch (error) {
        console.error("❌ Mystery attempt release error:", error.message);
        throw error;
    }
}

async function refreshMysteryUserAttempt(userId, attemptId) {
    try {
        const key = activeAttemptKey(userId);
        if (String(await redis.get(key) || "") !== String(attemptId)) return false;
        await redis.set(key, String(attemptId), { ex: ACTIVE_ATTEMPT_TTL_SECONDS });
        return true;
    } catch (error) {
        console.error("❌ Mystery attempt refresh error:", error.message);
        throw error;
    }
}

async function getMysteryUserAttempt(userId) {
    return await redis.get(activeAttemptKey(userId));
}

async function clearMysteryUserAttempt(userId) {
    try {
        const key = activeAttemptKey(userId);
        const attemptId = await redis.get(key);
        if (!attemptId) return null;
        await redis.del(key);
        return String(attemptId);
    } catch (error) {
        console.error("❌ Mystery active attempt clear error:", error.message);
        throw error;
    }
}

// ==========================================
// EXPORTS
// ==========================================

module.exports = {
    PREFIX,

    EVENT_TTL_SECONDS,
    QUESTION_HISTORY_DAYS,

    MIN_COOLDOWN_SECONDS,
    MAX_COOLDOWN_SECONDS,
    Incorrect_Answer_Cooldown,

    QUESTION_POOL_TARGET,
    QUESTION_POOL_MINIMUM,

    MYSTERY_EVENT_COOLDOWN_IMMUNE,

    generateRandomCooldownSeconds,
    getMysteryAnswerCooldownRange,
    setMysteryAnswerCooldownRange,

    getMysteryCooldown,
    getIncorrectAnswerCooldown,
    claimIncorrectAnswerCooldown,
    listAllMysteryCooldowns,
    hasMysteryCooldown,
    claimMysteryCooldown,
    setMysteryCooldown,
    clearMysteryCooldown,
    clearAllMysteryCooldowns,

    getActiveMysteryEventId,
    acquireMysteryEvent,
    releaseMysteryEvent,

    saveMysteryEvent,
    getMysteryEvent,
    updateMysteryEvent,
    deleteMysteryEvent,

    normalizeContextPart,

    createQuestionContext,

    hasQuestionBeenUsed,
    saveQuestionContext,
    saveQuestionContexts,
    getStoredQuestionContexts,
    getStoredQuestionSubjects,

    hasQuestionSubjectBeenUsed,
    saveQuestionSubject,
    saveQuestionSubjects,

    getMysteryQuestionPool,
    getMysteryQuestionPoolSize,
    addMysteryQuestionsToPool,
    claimMysteryQuestion,
    clearMysteryQuestionPool,

    saveMysteryAttempt,
    getMysteryAttempt,
    claimMysteryQuestionAnswer,
    reserveMysteryUserAttempt,
    releaseMysteryUserAttempt,
    refreshMysteryUserAttempt,
    getMysteryUserAttempt,
    clearMysteryUserAttempt,
};
