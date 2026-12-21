require("dotenv").config();

const { Redis } = require("@upstash/redis");
const { backfillEconomyEntriesThrough } = require("../src/services/paymentSystem/paymentRedis");
const redis = new Redis({
    url: process.env.UPSTASH_REDIS_REST_URL,
    token: process.env.UPSTASH_REDIS_REST_TOKEN,
});

const TIME_ZONE = "Asia/Kolkata";
const SOURCES = [
    ["world-quiz", "World Quiz Event"],
    ["world-puzzle", "World Puzzle Event"],
    ["crossword", "World Crossword Event"],
    ["flip-match", "World Flip & Match Event"],
    ["concentration", "World Concentration Challenge"],
    ["live-events", "Weekly Live Events"],
    ["salary", "Salary Payments"],
];

function cutoffTimestamp(date) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error("Use --through YYYY-MM-DD.");
    const next = new Date(`${date}T00:00:00.000Z`);
    if (!Number.isFinite(next.getTime()) || next.toISOString().slice(0, 10) !== date) throw new Error("Invalid --through date.");
    next.setUTCDate(next.getUTCDate() + 1);
    // Asia/Kolkata is UTC+05:30; this exclusive bound includes the full --through day.
    return next.getTime() - 5.5 * 60 * 60 * 1000;
}

function paymentSource(payment) {
    const text = `${payment.eventType || ""} ${payment.eventName || ""}`.toLowerCase();
    if (text.includes("mystery event") || text.includes("daily event") || text.includes("quiz")) return "world-quiz";
    if (text.includes("concentration")) return "concentration";
    if (text.includes("flip & match") || text.includes("flip and match") || text.includes("flipandmatch")) return "flip-match";
    if (text.includes("crossword")) return "crossword";
    if (text.includes("puzzle")) return "world-puzzle";
    if (text.includes("live event") || text.includes("weekly live")) return "live-events";
    if (text.includes("salary")) return "salary";
    return null;
}

function dateInClubTimezone(timestamp) {
    return new Intl.DateTimeFormat("en-CA", {
        timeZone: TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit",
    }).format(new Date(Number(timestamp)));
}

function getThroughDate() {
    const args = process.argv.slice(2);
    const index = args.indexOf("--through");
    return index >= 0 ? args[index + 1] : new Intl.DateTimeFormat("en-CA", {
        timeZone: TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit",
    }).format(new Date());
}

async function getMysteryAttemptEntries(cutoff) {
    const prefix = "wac:mysteryevent:attempt:";
    let cursor = "0";
    const keys = [];
    do {
        const result = await redis.scan(cursor, { match: `${prefix}*`, count: 500 });
        keys.push(...(Array.isArray(result) ? result[1] || [] : result?.keys || []));
        cursor = String(Array.isArray(result) ? result[0] : result?.cursor ?? "0");
    } while (cursor !== "0");

    const attempts = [];
    for (let offset = 0; offset < keys.length; offset += 100) {
        attempts.push(...((await redis.mget(...keys.slice(offset, offset + 100))) || []).filter(Boolean));
    }

    const recoverable = attempts.filter(attempt => {
        const timestamp = Number(attempt.answeredAt || attempt.createdAt);
        return timestamp < cutoff && attempt.correct === true && attempt.transactionId && Number(attempt.reward) > 0;
    }).map(attempt => ({
        transactionId: String(attempt.transactionId),
        eventName: "Mystery Event",
        eventType: "World Quiz Event",
        economySource: "world-quiz",
        reward: Number(attempt.reward),
        status: "paid",
        winnerId: attempt.userId || null,
        username: attempt.username || null,
        createdAt: Number(attempt.answeredAt || attempt.createdAt),
        recoveredFromAttempt: true,
    }));
    return { scanned: attempts.length, recoverable };
}

async function getWorldPuzzleClaimEntries(cutoff) {
    const ids = await redis.zrange("wac:worldpuzzle:claims:records", 0, -1);
    const claims = [];
    for (let offset = 0; offset < ids.length; offset += 100) {
        claims.push(...((await redis.mget(...ids.slice(offset, offset + 100).map(id => `wac:worldpuzzle:claim:${id}`))) || []).filter(Boolean));
    }
    const recoverable = claims.filter(claim => {
        const timestamp = Number(claim.claimedAt || claim.solvedAt);
        return timestamp < cutoff && claim.status === "claimed" && Number(claim.reward) > 0;
    }).map(claim => ({
        transactionId: String(claim.transactionId || `WJP-${claim.id}`),
        eventName: "World Picture Tile Puzzle",
        eventType: "World Puzzle",
        economySource: "world-puzzle",
        reward: Number(claim.reward),
        status: "paid",
        winnerId: claim.userId || null,
        username: claim.username || null,
        createdAt: Number(claim.claimedAt || claim.solvedAt),
        recoveredFromClaim: true,
    }));
    return { scanned: claims.length, recoverable };
}

async function main() {
    const through = getThroughDate();
    const cutoff = cutoffTimestamp(through);
    const { scanned, recoverable } = await getMysteryAttemptEntries(cutoff);
    const puzzleHistory = await getWorldPuzzleClaimEntries(cutoff);
    const result = await backfillEconomyEntriesThrough(cutoff, {
        additionalEntries: [...recoverable, ...puzzleHistory.recoverable],
        isEligible: payment => Number(payment.reward) > 0,
        transform: payment => {
            const source = paymentSource(payment);
            const sourceLabel = SOURCES.find(([id]) => id === source)?.[1];
            return {
                ...payment,
                economySource: source,
                // Mystery Event is the World Quiz Event in the economy report.
                eventType: source === "world-quiz" ? "World Quiz Event" : (payment.eventType || sourceLabel || "Uncategorized Payment"),
            };
        },
        onEntry: (payment, status) => {
            const source = paymentSource(payment);
            const label = SOURCES.find(([id]) => id === source)?.[1] || "Unmapped source";
            console.log(`${status.toUpperCase()} | ${dateInClubTimezone(payment.createdAt)} | ${payment.transactionId} | ${label} | ${Number(payment.reward)} Mora`);
        },
        onSkipped: payment => {
            console.log(`SKIPPED (${payment.status || "missing status"}) | ${payment.transactionId || "no transaction ID"} | not a confirmed paid entry`);
        },
    });
    console.log(`Mystery attempts scanned: ${scanned}; recoverable through cutoff: ${recoverable.length}.`);
    console.log(`World Puzzle claims scanned: ${puzzleHistory.scanned}; recoverable through cutoff: ${puzzleHistory.recoverable.length}.`);
    console.log(`Finished through ${through}: ${result.inserted} added, ${result.eligible - result.inserted} duplicate(s), ${result.eligible} payments considered.`);
}

main().catch(error => {
    console.error("Economy payment-history backfill failed:", error.message);
    process.exitCode = 1;
});
