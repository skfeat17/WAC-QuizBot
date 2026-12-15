const { Redis } = require("@upstash/redis");

const redis = new Redis({ url: process.env.UPSTASH_REDIS_REST_URL, token: process.env.UPSTASH_REDIS_REST_TOKEN });
const KEY = "wac:event-rotation:enabled";
const OVERRIDE_KEY = "wac:event-rotation:override";
const ZONE = "Asia/Kolkata";
// Change to "00:05" temporarily to verify the daily automatic rotation in development.
const ROTATION_SWITCH_TIME = "00:00";
// Keep this at one minute only for a short development rollover test.
const SLOT_MS = 24 * 60 * 60 * 1000;
const GROUPS = {
    puzzle: { name: "Puzzle + Quiz", games: ["puzzle", "mystery"] },
    concentration: { name: "Crossword + Flip & Match", games: ["crossword", "flipandmatch"] },
};
const GAME_NAMES = { puzzle: "Puzzle", mystery: "Quiz", crossword: "Crossword", concentration: "Concentration", flipandmatch: "Flip & Match" };

function dayWindow(now = Date.now()) {
    const [switchHour, switchMinute] = ROTATION_SWITCH_TIME.split(":").map(Number);
    const parts = new Intl.DateTimeFormat("en-CA", { timeZone: ZONE, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(now);
    const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
    const day = `${values.year}-${values.month}-${values.day}`;
    const boundary = new Date(`${day}T${String(switchHour).padStart(2, "0")}:${String(switchMinute).padStart(2, "0")}:00+05:30`).getTime();
    const dayStart = new Date(`${day}T00:00:00+05:30`).getTime();
    const start = now < boundary ? dayStart - SLOT_MS + ((now - (dayStart - SLOT_MS)) % SLOT_MS) : boundary + Math.floor((now - boundary) / SLOT_MS) * SLOT_MS;
    return { start, end: start + SLOT_MS };
}

// Backward-compatible alias used by the Quiz off-rotation responses.
function windowAt(now = Date.now()) { return dayWindow(now); }

function normalizeGame(value) {
    const game = String(value).toLowerCase();
    if (["puzzle"].includes(game)) return "puzzle";
    if (["quiz", "mystery"].includes(game)) return "mystery";
    if (["crossword"].includes(game)) return "crossword";
    if (["concentration"].includes(game)) return "concentration";
    if (["flipandmatch", "flip-and-match"].includes(game)) return "flipandmatch";
    throw new Error(`Unknown rotation game: ${value}`);
}

function groupForGame(game) { return ["puzzle", "mystery"].includes(game) ? "puzzle" : "concentration"; }

function normalizeGroup(value) {
    const group = String(value).toLowerCase();
    if (["puzzle", "quiz", "mystery", "puzzle_quiz", "puzzle-and-quiz"].includes(group)) return "puzzle";
    // Keep the persisted/internal group key for compatibility with existing callers.
    if (["concentration", "crossword", "flipandmatch", "flip-and-match", "crossword_concentration", "concentration-and-crossword", "crossword_flipandmatch"].includes(group)) return "concentration";
    throw new Error(`Unknown rotation group: ${value}`);
}

async function currentWindow(now = Date.now()) {
    const base = dayWindow(now);
    const override = await redis.get(OVERRIDE_KEY);
    let saved;
    try { saved = typeof override === "string" ? JSON.parse(override) : override; } catch { saved = null; }
    const defaults = {
        puzzle: Math.floor(base.start / SLOT_MS) % 2 === 1 ? "puzzle" : "mystery",
        concentration: Math.floor(base.start / SLOT_MS) % 2 === 1 ? "crossword" : "flipandmatch",
    };
    const activeGames = { ...defaults };
    if (saved?.start === base.start && saved.games && typeof saved.games === "object") {
        for (const group of Object.keys(GROUPS)) {
            const savedGame = saved.games[group] === "concentration" && group === "concentration" ? "flipandmatch" : saved.games[group];
            if (GROUPS[group].games.includes(savedGame)) activeGames[group] = savedGame;
        }
    }
    return { ...base, activeGames };
}

async function isEnabled() { return String(await redis.get(KEY) || "off") === "on"; }
async function setEnabled(enabled) { await redis.set(KEY, enabled ? "on" : "off"); }
async function setGroupEnabled(group, enabled) {
    const selected = normalizeGroup(group);
    await redis.set(`wac:event-rotation:group:${selected}:enabled`, enabled ? "on" : "off");
    return currentWindow();
}
async function isGroupEnabled(group) {
    const selected = normalizeGroup(group);
    const saved = await redis.get(`wac:event-rotation:group:${selected}:enabled`);
    // Legacy global rotation enabled both groups until individually configured.
    return saved == null ? isEnabled() : String(saved) === "on";
}
async function isRewardActive(event) {
    const game = normalizeGame(event);
    const group = groupForGame(game);
    if (!(await isGroupEnabled(group))) return true;
    return (await currentWindow()).activeGames[group] === game;
}
async function notice(event) {
    const game = normalizeGame(event);
    const group = groupForGame(game);
    if (!(await isGroupEnabled(group))) return "";
    const current = await currentWindow();
    const ts = Math.floor(current.end / 1000);
    if (current.activeGames[group] === game) return `Reward rotation: **${GAME_NAMES[game]}** rewards are active until <t:${ts}:F> (<t:${ts}:R>).`;
    return `Practice is available, but **${GAME_NAMES[game]}** rewards are off rotation. Rewards return <t:${ts}:F> (<t:${ts}:R>).`;
}
async function switchCurrentEvent(group) {
    const selected = normalizeGroup(group);
    const current = await currentWindow();
    const games = { ...current.activeGames };
    const [first, second] = GROUPS[selected].games;
    games[selected] = games[selected] === first ? second : first;
    await redis.set(OVERRIDE_KEY, JSON.stringify({ start: current.start, games }));
    await setGroupEnabled(selected, true);
    return { ...current, activeGames: games, selectedGroup: selected };
}

module.exports = { GROUPS, GAME_NAMES, normalizeGroup, isEnabled, setEnabled, setGroupEnabled, isGroupEnabled, isRewardActive, notice, windowAt, currentWindow, switchCurrentEvent };
