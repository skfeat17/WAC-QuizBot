
require("dotenv").config();
const crypto = require("node:crypto");

const { Redis } = require("@upstash/redis");

const redis = new Redis({
    url: process.env.UPSTASH_REDIS_REST_URL,
    token: process.env.UPSTASH_REDIS_REST_TOKEN,
});

const PREFIX = "wac:payment:";
const TRANSACTION_TTL_SECONDS = 400 * 24 * 60 * 60;
const TRANSACTION_INDEX_KEY = `${PREFIX}transaction-ids`;
const PAYMENT_STAFF_KEY = `${PREFIX}staff-dm-ids`;
const PAYMENT_WINDOW_KEY = `${PREFIX}group-window-ms`;
const ECONOMY_ENTRY_INDEX_KEY = `${PREFIX}economy-entry-ids`;
const MANUAL_ECONOMY_SOURCES = {
    "world-quiz": "World Quiz Event",
    "world-puzzle": "World Puzzle Event",
    crossword: "World Crossword Event",
    "flip-match": "World Flip & Match Event",
    concentration: "World Concentration Challenge",
    "live-events": "Weekly Live Event",
    salary: "Salary Payments",
    other: "Other Event",
};

function transactionKey(transactionId) {
    return `${PREFIX}transaction:${transactionId}`;
}

function economySourceFor(transaction) {
    if (/^(WQE-|PART-)/i.test(String(transaction.transactionId || ""))) return "live-events";
    if (String(transaction.eventType || "").toLowerCase() === "event winner payout") return "live-events";
    if (Object.hasOwn(MANUAL_ECONOMY_SOURCES, transaction.economySource)) return transaction.economySource;
    const text = `${transaction.eventType || ""} ${transaction.eventName || ""}`.toLowerCase();
    if (text.includes("salary")) return "salary";
    if (text.includes("world quiz") || text.includes("quiz event") || text.includes("daily event") || text.includes("mystery event")) return "world-quiz";
    if (text.includes("crossword")) return "crossword";
    if (text.includes("flip & match") || text.includes("flip and match") || text.includes("flipandmatch")) return "flip-match";
    if (text.includes("puzzle")) return "world-puzzle";
    if (text.includes("concentration")) return "concentration";
    if (text.includes("live event") || text.includes("weekly live")) return "live-events";
    return "other";
}

async function savePaymentTransaction(transaction) {
    const economyEntry = {
        ...transaction,
        economySource: economySourceFor(transaction),
        manual: false,
        replacesSourceTotal: false,
    };
    await Promise.all([
        redis.set(transactionKey(transaction.transactionId), transaction, {
            ex: TRANSACTION_TTL_SECONDS,
        }),
        redis.sadd(TRANSACTION_INDEX_KEY, transaction.transactionId),
        redis.set(`${PREFIX}economy-entry:${transaction.transactionId}`, economyEntry, {
            ex: TRANSACTION_TTL_SECONDS,
        }),
        redis.sadd(ECONOMY_ENTRY_INDEX_KEY, transaction.transactionId),
    ]);

    return true;
}

async function getPaymentTransactions() {
    const knownIds = new Set((await redis.smembers(TRANSACTION_INDEX_KEY)) || []);
    let cursor = "0";
    do {
        const result = await redis.scan(cursor, { match: `${PREFIX}transaction:*`, count: 500 });
        const foundKeys = Array.isArray(result) ? result[1] || [] : result?.keys || [];
        cursor = String(Array.isArray(result) ? result[0] : result?.cursor ?? "0");
        const discoveredIds = foundKeys.map(key => String(key).slice(`${PREFIX}transaction:`.length));
        const newIds = discoveredIds.filter(id => !knownIds.has(id));
        if (newIds.length) {
            await Promise.all([
                redis.sadd(TRANSACTION_INDEX_KEY, ...newIds),
                ...newIds.map(id => redis.expire(transactionKey(id), TRANSACTION_TTL_SECONDS)),
            ]);
        }
        for (const id of discoveredIds) knownIds.add(id);
    } while (cursor !== "0");

    const ids = [...knownIds];
    const transactions = [];
    for (let offset = 0; offset < ids.length; offset += 100) {
        const batch = ids.slice(offset, offset + 100);
        const rows = await redis.mget(...batch.map(transactionKey));
        transactions.push(...(rows || []).filter(Boolean));
    }
    return transactions;
}

async function addEconomyEntry({ source, amount, createdBy, createdAt = Date.now() }) {
    const transactionId = `ECON-${crypto.randomUUID()}`;
    const eventName = MANUAL_ECONOMY_SOURCES[source] || "Other Event";
    const entry = {
        transactionId,
        eventName,
        eventType: eventName,
        economySource: source,
        source,
        reward: Number(amount),
        replacesSourceTotal: true,
        status: "paid",
        manual: true,
        createdBy: String(createdBy),
        createdAt: Number(createdAt),
    };
    await Promise.all([
        redis.set(`${PREFIX}economy-entry:${transactionId}`, entry),
        redis.sadd(ECONOMY_ENTRY_INDEX_KEY, transactionId),
    ]);
    return entry;
}

async function setEconomyEntry({ source, amount, createdBy, createdAt = Date.now() }) {
    if (!MANUAL_ECONOMY_SOURCES[source]) throw new TypeError("A valid economy source is required.");
    const dateKey = new Intl.DateTimeFormat("en-CA", {
        timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit",
    }).format(new Date(Number(createdAt)));
    const existing = (await getEconomyEntries()).filter(entry => {
        if (!entry.manual || entry.source !== source) return false;
        const entryDate = new Intl.DateTimeFormat("en-CA", {
            timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit",
        }).format(new Date(Number(entry.createdAt)));
        return entryDate === dateKey;
    });
    if (!existing.length) return addEconomyEntry({ source, amount, createdBy, createdAt });
    const eventName = MANUAL_ECONOMY_SOURCES[source];
    const updated = await updateEconomyEntry(existing[0].transactionId, {
        reward: Number(amount), createdBy: String(createdBy), createdAt: Number(createdAt),
        source, economySource: source, eventName, eventType: eventName, replacesSourceTotal: true,
    });
    for (const duplicate of existing.slice(1)) {
        await updateEconomyEntry(duplicate.transactionId, { reward: 0, replacesSourceTotal: false });
    }
    return updated;
}

async function getEconomyEntries() {
    const ids = (await redis.smembers(ECONOMY_ENTRY_INDEX_KEY)) || [];
    const entries = [];
    for (let offset = 0; offset < ids.length; offset += 100) {
        const batch = ids.slice(offset, offset + 100);
        const rows = await redis.mget(...batch.map(id => `${PREFIX}economy-entry:${id}`));
        entries.push(...(rows || []).filter(Boolean));
    }
    return entries;
}

async function backfillEconomyEntriesThrough(cutoffExclusive, options = {}) {
    const cutoff = Number(cutoffExclusive);
    if (!Number.isFinite(cutoff)) throw new TypeError("A valid cutoff timestamp is required.");
    const transactions = await getPaymentTransactions();
    const byId = new Map(transactions.filter(entry => entry?.transactionId).map(entry => [String(entry.transactionId), entry]));
    for (const entry of options.additionalEntries || []) {
        if (entry?.transactionId && !byId.has(String(entry.transactionId))) byId.set(String(entry.transactionId), entry);
    }
    const history = [...byId.values()];
    for (const entry of history) {
        if (Number(entry.createdAt) < cutoff && (!options.isEligible || !options.isEligible(entry))) {
            options.onSkipped?.(entry);
        }
    }
    const eligible = history.filter(entry => Number(entry.createdAt) < cutoff && entry.transactionId && (!options.isEligible || options.isEligible(entry)));
    let inserted = 0;
    for (let offset = 0; offset < eligible.length; offset += 50) {
        const batch = eligible.slice(offset, offset + 50);
        const ids = batch.map(entry => String(entry.transactionId));
        const existing = await redis.mget(...ids.map(id => `${PREFIX}economy-entry:${id}`));
        const duplicates = [];
        const missing = [];
        batch.forEach((entry, index) => (existing?.[index] ? duplicates : missing).push(entry));
        if (!missing.length) {
            for (const entry of duplicates) options.onEntry?.(entry, "duplicate");
            continue;
        }
        const pipeline = redis.pipeline();
        for (const entry of missing) {
            const id = String(entry.transactionId);
            const economyEntry = options.transform ? options.transform(entry) : entry;
            pipeline.set(`${PREFIX}economy-entry:${id}`, { ...economyEntry, backfilled: true });
            pipeline.sadd(ECONOMY_ENTRY_INDEX_KEY, id);
        }
        await pipeline.exec();
        inserted += missing.length;
        for (const entry of duplicates) options.onEntry?.(entry, "duplicate");
        for (const entry of missing) options.onEntry?.(entry, "added");
    }
    return { eligible: eligible.length, inserted };
}

async function backfillAllEconomyEntries() {
    return backfillEconomyEntriesThrough(Number.MAX_SAFE_INTEGER);
}

async function getPaymentTransaction(transactionId) {
    return await redis.get(transactionKey(transactionId));
}

async function getConfiguredPaymentStaff() {
    const staff = await redis.get(PAYMENT_STAFF_KEY);
    return Array.isArray(staff) ? [...new Set(staff.map(String))] : null;
}

async function saveConfiguredPaymentStaff(staffIds) {
    const normalized = [...new Set((staffIds || []).map(String))];
    await redis.set(PAYMENT_STAFF_KEY, normalized);
    return normalized;
}

async function getConfiguredPaymentWindowMs(defaultMs) {
    const value = Number(await redis.get(PAYMENT_WINDOW_KEY));
    return Number.isSafeInteger(value) && value > 0 ? value : defaultMs;
}

async function saveConfiguredPaymentWindowMs(milliseconds) {
    if (!Number.isSafeInteger(milliseconds) || milliseconds <= 0) {
        throw new TypeError("Payment window must be a positive whole number of milliseconds.");
    }
    await redis.set(PAYMENT_WINDOW_KEY, milliseconds);
    return milliseconds;
}

async function updateEconomyEntry(transactionId, updates) {
    const key = `${PREFIX}economy-entry:${transactionId}`;
    const entry = await redis.get(key);
    if (!entry) return null;
    const updated = { ...entry, ...updates, updatedAt: Date.now() };
    await redis.set(key, updated);
    return updated;
}

async function updatePaymentTransaction(transactionId, updates) {
    const transaction = await getPaymentTransaction(transactionId);

    if (!transaction) return null;

    const updated = {
        ...transaction,
        ...updates,
        updatedAt: Date.now(),
    };

    await savePaymentTransaction(updated);

    return updated;
}

async function deletePaymentTransaction(transactionId) {
    await redis.del(transactionKey(transactionId));
    return true;
}

module.exports = {
    TRANSACTION_TTL_SECONDS,
    savePaymentTransaction,
    getPaymentTransaction,
    getPaymentTransactions,
    updateEconomyEntry,
    addEconomyEntry,
    setEconomyEntry,
    getEconomyEntries,
    backfillEconomyEntriesThrough,
    backfillAllEconomyEntries,
    updatePaymentTransaction,
    deletePaymentTransaction,
    getConfiguredPaymentStaff,
    saveConfiguredPaymentStaff,
    getConfiguredPaymentWindowMs,
    saveConfiguredPaymentWindowMs,
};
