const crypto = require('node:crypto');

function secureIndex(max) {
    if (!Number.isSafeInteger(max) || max < 1) throw new Error('Invalid lottery range.');
    return crypto.randomInt(max);
}

function shuffle(items) {
    const result = [...items];
    for (let i = result.length - 1; i > 0; i -= 1) {
        const j = secureIndex(i + 1);
        [result[i], result[j]] = [result[j], result[i]];
    }
    return result;
}

function weightedDraw(participants, winnerCount, excluded = []) {
    const excludedIds = new Set(excluded.map(String));
    const pool = participants
        .map((p) => ({
            userId: String(p.userId),
            entries: Math.max(0, Math.floor(Number(p.entries) || 0)),
            weight: Math.max(0, Math.floor(Number(p.weight ?? p.entries) || 0)),
        }))
        .filter((p) => p.weight > 0 && !excludedIds.has(p.userId));
    const winners = [];
    const drawDetails = [];

    for (let position = 0; position < winnerCount && pool.length; position += 1) {
        const totalWeight = pool.reduce((sum, p) => sum + p.weight, 0);
        const totalEntries = pool.reduce((sum, p) => sum + p.entries, 0);
        if (!Number.isSafeInteger(totalWeight) || totalWeight <= 0) break;
        const index = secureIndex(totalWeight);
        let cursor = index;
        const chosenIndex = pool.findIndex((p) => {
            cursor -= p.weight;
            return cursor < 0;
        });
        const [chosen] = pool.splice(chosenIndex, 1);
        const winner = { position: winners.length + 1, userId: chosen.userId, entries: chosen.entries, weight: chosen.weight };
        winners.push(winner);
        drawDetails.push({ ...winner, totalEntriesAtDraw: totalEntries, totalWeightAtDraw: totalWeight, winningEntryIndex: index + 1 });
    }
    return { winners, drawDetails };
}

function parseEndTime(dateValue, timeValue, now = Date.now()) {
    const dateText = String(dateValue || '').trim();
    const timeText = String(timeValue || '').trim();
    const dateMatch = dateText.match(/^(\d{2})-(\d{2})-(\d{4})$/);
    const timeMatch = timeText.match(/^(\d{2}):(\d{2})$/);
    if (!dateMatch) throw new Error('Enter the date as DD-MM-YYYY, e.g. 18-12-2026.');
    if (!timeMatch) throw new Error('Enter the time as HH:mm in 24-hour format, e.g. 00:00 or 18:30.');
    const [, dayText, monthText, yearText] = dateMatch;
    const [, hourText, minuteText] = timeMatch;
    const day = Number(dayText), month = Number(monthText), year = Number(yearText);
    const hour = Number(hourText), minute = Number(minuteText);
    const localDate = new Date(Date.UTC(year, month - 1, day));
    const validDate = localDate.getUTCFullYear() === year
        && localDate.getUTCMonth() === month - 1
        && localDate.getUTCDate() === day;
    if (!validDate || hour > 23 || minute > 59) {
        throw new Error('Enter a valid date and time in India time.');
    }
    const timestamp = Date.UTC(year, month - 1, day, hour, minute) - (5 * 60 + 30) * 60_000;
    if (!Number.isSafeInteger(timestamp) || timestamp <= now) {
        throw new Error('End time must be a valid date and time in the future.');
    }
    return timestamp;
}

module.exports = { secureIndex, shuffle, weightedDraw, parseEndTime };
