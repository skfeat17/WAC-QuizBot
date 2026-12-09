const { Redis } = require("@upstash/redis");

const redis = new Redis({ url: process.env.UPSTASH_REDIS_REST_URL, token: process.env.UPSTASH_REDIS_REST_TOKEN });
const KEY = "wac:event-rotation:enabled";
const OVERRIDE_KEY = "wac:event-rotation:override";
const ZONE = "Asia/Kolkata";
const SLOT_MS = 24 * 60 * 60 * 1000;

function windowAt(now = Date.now()) {
    const parts = new Intl.DateTimeFormat("en-CA", { timeZone: ZONE, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(now);
    const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
    const day = `${values.year}-${values.month}-${values.day}`;
    const midnight = new Date(`${day}T00:00:00+05:30`).getTime();
    const start = now < midnight ? midnight - SLOT_MS : midnight;
    const end = start + SLOT_MS;
    const dayNumber = Math.floor(start / SLOT_MS);
    const defaultEvent = dayNumber % 2 === 1 ? "puzzle" : "mystery";
    return { activeEvent: defaultEvent, start, end, nextEvent: defaultEvent === "puzzle" ? "mystery" : "puzzle" };
}

async function currentWindow(now = Date.now()) {
    const base = windowAt(now);
    const override = await redis.get(OVERRIDE_KEY);
    const saved = typeof override === "string" ? JSON.parse(override) : override;
    const activeEvent = saved?.start === base.start && ["mystery", "puzzle"].includes(saved.event) ? saved.event : base.activeEvent;
    return { ...base, activeEvent, nextEvent: activeEvent === "puzzle" ? "mystery" : "puzzle" };
}

async function switchCurrentEvent() {
    const current = await currentWindow();
    const activeEvent = current.activeEvent === "puzzle" ? "mystery" : "puzzle";
    await redis.set(OVERRIDE_KEY, JSON.stringify({ start: current.start, event: activeEvent }));
    return { ...current, activeEvent, nextEvent: current.activeEvent };
}

async function isEnabled() { return String(await redis.get(KEY) || "off") === "on"; }
async function setEnabled(enabled) { await redis.set(KEY, enabled ? "on" : "off"); }
async function isRewardActive(event) { return !(await isEnabled()) || (await currentWindow()).activeEvent === event; }
async function notice(event) {
    if (!(await isEnabled())) return "";
    const current = await currentWindow();
    const ts = Math.floor(current.end / 1000);
    if (current.activeEvent === event) return `Reward rotation: **${event === "puzzle" ? "Puzzle" : "Mystery"}** rewards are active until <t:${ts}:F> (<t:${ts}:R>).`;
    return `Practice is available, but **${event === "puzzle" ? "Puzzle" : "Mystery"}** rewards are off rotation. ${current.nextEvent === event ? "Rewards unlock" : "Rewards return"} <t:${ts}:F> (<t:${ts}:R>).`;
}

module.exports = { isEnabled, setEnabled, isRewardActive, notice, windowAt, currentWindow, switchCurrentEvent };
