require("dotenv").config();
const { Redis } = require("@upstash/redis");
const { COMMAND_ACCESS } = require("./COMMAND_ACCESS");

const redis = new Redis({ url: process.env.UPSTASH_REDIS_REST_URL, token: process.env.UPSTASH_REDIS_REST_TOKEN });
const KEY = "wac:command-access:v1";

async function readPermissions() {
    let saved = await redis.get(KEY);
    if (!saved) {
        const initial = Object.fromEntries(Object.entries(COMMAND_ACCESS).map(([command, ids]) => [command, [...new Set((ids || []).map(String))]]));
        await redis.set(KEY, initial, { nx: true });
        saved = await redis.get(KEY);
    }
    return saved || {};
}

async function hasCommandAccess(command, userId) {
    const permissions = await readPermissions();
    return (permissions[command] || []).map(String).includes(String(userId));
}

async function updateCommandAccess(action, command, userId) {
    const permissions = await readPermissions();
    const current = new Set((permissions[command] || []).map(String));
    const existed = current.has(String(userId));
    if (action === "grant") current.add(String(userId));
    else current.delete(String(userId));
    permissions[command] = [...current].sort();
    await redis.set(KEY, permissions);
    return { changed: action === "grant" ? !existed : existed, permissions };
}

module.exports = { KEY, readPermissions, hasCommandAccess, updateCommandAccess };
