require("dotenv").config();

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { ActionRowBuilder, AttachmentBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder, MessageFlags, WebhookClient } = require("discord.js");
const { createCanvas, loadImage } = require("@napi-rs/canvas");
const { redis } = require("../crossword/crosswordStore");
const { isQuizBanned, createBanNoticeEmbed } = require("../Utils/quizBan");
const eventRotation = require("../Utils/eventRotation");
const goldenTicketLoyalty = require("../goldenTicket/goldenTicketLoyalty");

const PREFIX = "flip-and-match:";
const START_BUTTON = `${PREFIX}start`;
const CREATE_BUTTON = `${PREFIX}create:`;
const LEADERBOARD_BUTTON = `${PREFIX}leaderboard`;
const CONFIG = require("./flipAndMatchConfig.json");
const SESSION_TTL = Math.max(60, Number(CONFIG.sessionLifetimeSeconds) || 600);
const SESSION_TTL_MS = SESSION_TTL * 1000;
function getCooldownConfig() {
  const defaults = {
    reward: { easy: { min: 5, max: 6 }, medium: { min: 7, max: 10 }, hard: { min: 12, max: 16 } },
    practice: { easy: { min: 0, max: 0 }, medium: { min: 0, max: 0 }, hard: { min: 0, max: 0 } },
  };
  const saved = CONFIG.cooldowns || {};
  const modes = Object.fromEntries(Object.entries(defaults).map(([mode, difficulties]) => [mode,
    Object.fromEntries(Object.entries(difficulties).map(([difficulty, fallback]) => {
      const value = saved[mode]?.[difficulty] || {};
      const minValue = Number(value.min), maxValue = Number(value.max);
      const min = Math.max(0, Math.floor(Number.isFinite(minValue) ? minValue : fallback.min));
      return [difficulty, { min, max: Math.max(min, Math.floor(Number.isFinite(maxValue) ? maxValue : fallback.max)) }];
    })),
  ]));
  return { enabled: saved.enabled !== false, modes, immuneUserIds: Array.isArray(saved.immuneUserIds) ? saved.immuneUserIds.map(String) : [] };
}
function cooldownHours(difficulty, mode = "reward") { const range = getCooldownConfig().modes[mode === "practice" ? "practice" : "reward"][difficulty]; return range.max <= range.min ? range.min : crypto.randomInt(range.min, range.max + 1); }
const dbKey = suffix => `wac:${PREFIX}${suffix}`;
const cooldownKey = (userId, mode = "reward") => dbKey(mode === "practice" ? `cooldown:practice:${userId}` : `cooldown:${userId}`);
async function getCooldownSeconds(userId, mode = "reward") { return Math.max(0, Number(await redis.ttl(cooldownKey(userId, mode))) || 0); }
async function claimCooldown(userId, mode, hours) { if (hours <= 0) return true; return Boolean(await redis.set(cooldownKey(userId, mode), JSON.stringify({ createdAt: Date.now(), hours, mode }), { nx: true, ex: hours * 3600 })); }
async function clearCooldown(userId) { return Number(await redis.del(cooldownKey(userId, "reward"), cooldownKey(userId, "practice"))) > 0; }
async function listCooldowns() {
  let cursor = 0; const rows = [];
  do {
    const result = await redis.scan(cursor, { match: dbKey("cooldown:*"), count: 200 });
    const keys = Array.isArray(result) ? result[1] || [] : result?.keys || [];
    cursor = Number(Array.isArray(result) ? result[0] : result?.cursor) || 0;
    for (const key of keys) {
      const ttl = Number(await redis.ttl(key));
      if (ttl <= 0) continue;
      const suffix = String(key).slice(dbKey("cooldown:").length);
      const practice = suffix.startsWith("practice:");
      rows.push({ userId: practice ? suffix.slice("practice:".length) : suffix, mode: practice ? "practice" : "reward", ttl });
    }
  } while (cursor !== 0);
  return rows;
}
const countryInfoPath = path.join(__dirname, "country-info.json");
const baseUrl = () => (process.env.WORLD_PUZZLE_URL || process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || (process.env.RAILWAY_PUBLIC_DOMAIN ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}` : `http://localhost:${process.env.PORT || 3000}`)).replace(/\/$/, "");
let discordClient = null;
const announcementInteractions = new Map();
const activeSessionByUser = new Map();

function logActivity(activity, session, details = "") {
  const displayName = session?.globalName || session?.username || "Unknown player";
  const username = session?.username || "unknown";
  const userId = session?.userId || "unknown";
  const sessionId = session?.id || "unknown";
  console.log(`🎴 [FLIP & MATCH] ${activity} | ${displayName} (@${username}) | user=${userId} | session=${sessionId}${details ? ` | ${details}` : ""}`);
}
function withTimeout(promise, label, milliseconds = 10000) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${label} timed out.`)), milliseconds); }),
  ]).finally(() => clearTimeout(timer));
}
function sign(userId, username, sessionId) {
  const secret = process.env.WORLD_PUZZLE_SECRET;
  if (!secret) throw new Error("WORLD_PUZZLE_SECRET must be configured.");
  const payload = Buffer.from(JSON.stringify({ userId: String(userId), username: String(username || "Player").slice(0, 60), sessionId, exp: Date.now() + SESSION_TTL_MS })).toString("base64url");
  return `${payload}.${crypto.createHmac("sha256", secret).update(payload).digest("base64url")}`;
}
function verify(token) {
  const secret = process.env.WORLD_PUZZLE_SECRET;
  if (!secret || typeof token !== "string") return null;
  const [payload, signature] = token.split(".");
  if (!payload || !signature) return null;
  const expected = crypto.createHmac("sha256", secret).update(payload).digest();
  let received;
  try { received = Buffer.from(signature, "base64url"); } catch { return null; }
  if (expected.length !== received.length || !crypto.timingSafeEqual(expected, received)) return null;
  try { const data = JSON.parse(Buffer.from(payload, "base64url").toString()); return data.exp > Date.now() ? data : null; } catch { return null; }
}
function publicConfig() {
  return {
    ...Object.fromEntries(Object.entries(CONFIG.difficulties).map(([name, values]) => [name, { pairs: values.pairs, timeLimitSeconds: values.timeLimitSeconds, reward: values.reward }])),
    antiSpam: { enabled: CONFIG.antiSpam?.enabled !== false, minimumPressIntervalMs: Math.max(0, Number(CONFIG.antiSpam?.minimumPressIntervalMs) || 0), violationsBeforeReset: Math.max(1, Number(CONFIG.antiSpam?.violationsBeforeReset) || 3) },
  };
}
function durationLabel(seconds) {
  const minutes = Math.floor(seconds / 60);
  const remainder = seconds % 60;
  if (!remainder) return `${minutes} minute${minutes === 1 ? "" : "s"}`;
  return `${minutes}:${String(remainder).padStart(2, "0")}`;
}
function shuffle(items) {
  const values = [...items];
  for (let index = values.length - 1; index > 0; index--) {
    const swap = crypto.randomInt(index + 1);
    [values[index], values[swap]] = [values[swap], values[index]];
  }
  return values;
}
function panel() {
  const config = CONFIG.difficulties;
  const embed = new EmbedBuilder().setColor(0x5865f2).setTitle("🎴 Country Flip & Match")
    .setDescription("Match every country with its national flag before time runs out. Choose your difficulty in the game.")
    .addFields(
      { name: "Easy", value: `${config.easy.pairs} pairs · ${config.easy.reward} <:mora:772774919607025665>`, inline: true },
      { name: "Medium", value: `${config.medium.pairs} pairs · ${config.medium.reward} <:mora:772774919607025665>`, inline: true },
      { name: "Hard", value: `${config.hard.pairs} pairs · ${config.hard.reward} <:mora:772774919607025665>`, inline: true },
    ).setFooter({ text: "Choose Reward Mode when eligible, or keep playing in Practice Mode." });
  return { embeds: [embed], components: [new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId(START_BUTTON).setLabel("Start").setStyle(ButtonStyle.Success), new ButtonBuilder().setCustomId(LEADERBOARD_BUTTON).setLabel("🏆 Leaderboard").setStyle(ButtonStyle.Secondary))] };
}
function setDiscordClient(client) { discordClient = client; }
function leaderboardDay(timestamp = Date.now()) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit" }).format(timestamp);
}
async function recordLeaderboardResult(session) {
  const solvedAt = Number(session.finishedAt) || Date.now();
  const record = {
    userId: String(session.userId), username: String(session.username || "Player"), globalName: String(session.globalName || session.username || "Player"),
    difficulty: String(session.difficulty || "easy"), mode: session.mode === "practice" ? "practice" : "rewarded",
    moves: Math.max(0, Number(session.moves) || 0), timeSeconds: Math.max(1, Math.ceil((solvedAt - Number(session.startedAt || solvedAt)) / 1000)),
    reward: Math.max(0, Number(session.reward) || 0), solvedAt,
  };
  const ttl = 45 * 24 * 60 * 60;
  const onceKey = dbKey(`leaderboard-recorded:${session.id}`);
  const claimed = await redis.set(onceKey, "1", { nx: true, ex: ttl });
  if (!claimed) return;
  const boardKey = dbKey(`leaderboard:${leaderboardDay(solvedAt)}`);
  try {
    const previousValue = await redis.hget(boardKey, record.userId);
    const previous = typeof previousValue === "string" ? JSON.parse(previousValue) : previousValue || {};
    const rank = { easy: 1, medium: 2, hard: 3 };
    const previousRank = rank[previous.bestDifficulty] || 0, nextRank = rank[record.difficulty] || 0;
    const isBetter = nextRank > previousRank
      || (nextRank === previousRank && (record.timeSeconds < (Number(previous.bestTimeSeconds) || Infinity)
        || (record.timeSeconds === Number(previous.bestTimeSeconds) && record.moves < (Number(previous.bestMoves) || Infinity))));
    const row = {
      ...previous, userId: record.userId, username: record.username, globalName: record.globalName,
      attempts: (Number(previous.attempts) || 0) + 1, totalReward: (Number(previous.totalReward) || 0) + record.reward,
      ...(isBetter ? { bestDifficulty: record.difficulty, bestMode: record.mode, bestMoves: record.moves, bestTimeSeconds: record.timeSeconds, bestSolvedAt: record.solvedAt } : {}),
    };
    await redis.hset(boardKey, { [record.userId]: row });
    await redis.expire(boardKey, ttl);
    logActivity("LEADERBOARD RESULT SAVED", session, `day=${leaderboardDay(solvedAt)} difficulty=${record.difficulty} time=${record.timeSeconds}s moves=${record.moves}`);
  } catch (error) {
    await redis.del(onceKey).catch(() => {});
    throw error;
  }
}
async function leaderboardImage(client) {
  const day = leaderboardDay();
  const stored = await redis.hgetall(dbKey(`leaderboard:${day}`));
  const compare = (a, b) => ({ hard: 0, medium: 1, easy: 2 }[a.bestDifficulty] ?? 3) - ({ hard: 0, medium: 1, easy: 2 }[b.bestDifficulty] ?? 3)
    || (Number(a.bestTimeSeconds) || Infinity) - (Number(b.bestTimeSeconds) || Infinity)
    || (Number(a.bestMoves) || Infinity) - (Number(b.bestMoves) || Infinity);
  const all = Object.values(stored || {}).map(value => typeof value === "string" ? JSON.parse(value) : value).filter(Boolean);
  console.log(`[FLIP & MATCH] LEADERBOARD DATA LOADED | day=${day} players=${all.length}`);
  const entries = all.sort(compare).slice(0, 10);
  const avatars = new Map(), names = new Map();
  await Promise.all(entries.map(async entry => {
    const id = String(entry.userId);
    try {
      const user = await client.users.fetch(id);
      names.set(id, user.username || entry.username || "Player");
      try { avatars.set(id, await loadImage(user.displayAvatarURL({ extension: "png", size: 64 }))); } catch {}
    } catch { names.set(id, entry.username || "Player"); }
  }));
  const width = 1000, top = 112, rowHeight = 58, slots = 10, height = top + 54 + slots * rowHeight + 48;
  const canvas = createCanvas(width, height), ctx = canvas.getContext("2d");
  const bg = ctx.createLinearGradient(0, 0, width, height); bg.addColorStop(0, "#0b1425"); bg.addColorStop(.55, "#172944"); bg.addColorStop(1, "#101b31"); ctx.fillStyle = bg; ctx.fillRect(0, 0, width, height);
  const glow = ctx.createRadialGradient(650, 0, 10, 650, 0, 600); glow.addColorStop(0, "rgba(87,132,211,.20)"); glow.addColorStop(1, "rgba(87,132,211,0)"); ctx.fillStyle = glow; ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = "#f5f7ff"; ctx.font = "700 29px Sans"; ctx.fillText("COUNTRY FLIP & MATCH", 42, 54);
  ctx.fillStyle = "#9eafca"; ctx.font = "500 14px Sans"; ctx.fillText(`DAILY TOP 10 · HARD, THEN FASTEST · ${day} IST`, 44, 82);
  const left = 38, rowWidth = width - 76, panelHeight = 54 + slots * rowHeight;
  ctx.fillStyle = "rgba(13,23,40,.86)"; ctx.fillRect(left, top, rowWidth, panelHeight);
  ctx.fillStyle = "#7487a4"; ctx.font = "600 10px Sans"; ctx.fillText("RANK", 68, top + 35); ctx.fillText("PLAYER", 136, top + 35);
  ctx.textAlign = "center"; ctx.fillText("BEST DIFFICULTY", 500, top + 35); ctx.fillText("MODE", 635, top + 35); ctx.fillText("MOVES", 745, top + 35); ctx.fillText("TIME", 850, top + 35); ctx.fillText("WINS", 930, top + 35); ctx.textAlign = "left";
  for (let index = 0; index < slots; index++) {
    const y = top + 48 + index * rowHeight, entry = entries[index];
    ctx.fillStyle = entry ? (index < 3 ? ["rgba(255,211,95,.13)", "rgba(205,218,235,.10)", "rgba(210,145,105,.10)"][index] : (index % 2 ? "rgba(255,255,255,.025)" : "rgba(255,255,255,.05)")) : "rgba(255,255,255,.018)";
    ctx.fillRect(left + 12, y, rowWidth - 24, 50);
    if (!entry) { ctx.fillStyle = "#62728b"; ctx.font = "500 12px Sans"; ctx.fillText(String(index + 1).padStart(2, "0"), 68, y + 30); ctx.fillText(entries.length ? "Open spot" : "No completed boards today", 136, y + 30); continue; }
    const id = String(entry.userId), avatar = avatars.get(id);
    ctx.fillStyle = index < 3 ? ["#ffe39a", "#d5e0f0", "#d4a17d"][index] : "#8b9bb5"; ctx.font = "700 13px Sans"; ctx.textAlign = "center"; ctx.fillText(String(index + 1).padStart(2, "0"), 68, y + 30); ctx.textAlign = "left";
    ctx.save(); ctx.beginPath(); ctx.arc(112, y + 25, 16, 0, Math.PI * 2); ctx.clip();
    if (avatar) ctx.drawImage(avatar, 96, y + 9, 32, 32); else { ctx.fillStyle = "#324766"; ctx.fillRect(96, y + 9, 32, 32); ctx.fillStyle = "#f0d89f"; ctx.font = "700 14px Sans"; ctx.textAlign = "center"; ctx.fillText(String((names.get(id) || "P").slice(0, 1)).toUpperCase(), 112, y + 30); ctx.textAlign = "left"; }
    ctx.restore(); ctx.fillStyle = index === 0 ? "#ffe39a" : "#edf2fb"; ctx.font = "600 14px Sans"; ctx.fillText(String(names.get(id) || entry.username || "Player"), 136, y + 30, 300);
    const badge = (x, text, color = "#c1cde0") => { ctx.fillStyle = color; ctx.font = "600 11px Sans"; ctx.textAlign = "center"; ctx.fillText(String(text), x, y + 30); ctx.textAlign = "left"; };
    badge(500, String(entry.bestDifficulty || "easy").toUpperCase(), "#b8cde8"); badge(635, entry.bestMode === "practice" ? "PRACTICE" : "REWARDED"); badge(745, entry.bestMoves); badge(850, `${entry.bestTimeSeconds}s`); badge(930, entry.attempts);
  }
  const totalAttempts = all.reduce((sum, entry) => sum + (Number(entry.attempts) || 0), 0);
  const totalMora = all.reduce((sum, entry) => sum + (Number(entry.totalReward) || 0), 0);
  ctx.fillStyle = "#c1cde0"; ctx.font = "600 11px Sans"; ctx.textAlign = "center"; ctx.fillText(`Players: ${all.length}  |  Completed boards: ${totalAttempts}  |  Mora awarded: ${totalMora}  |  Rankings reset daily at midnight IST`, width / 2, height - 18);
  return canvas.toBuffer("image/png");
}
function rememberAnnouncementInteraction(sessionId, interaction) {
  const entry = { interaction, expiresAt: (interaction.createdTimestamp || Date.now()) + 14 * 60 * 1000 };
  announcementInteractions.set(String(sessionId), entry);
  const cleanup = setTimeout(() => {
    if (announcementInteractions.get(String(sessionId)) === entry) announcementInteractions.delete(String(sessionId));
  }, 14 * 60 * 1000);
  cleanup.unref?.();
}
async function createUserSession(interaction) {
  const userId = String(interaction.user.id);
  const oldSessionId = activeSessionByUser.get(userId) || await redis.get(dbKey(`active:${userId}`)).catch(() => null);
  if (oldSessionId) {
    const old = await redis.get(dbKey(`session:${oldSessionId}`)).catch(() => null);
    if (old && !["complete", "expired"].includes(old.status)) {
      await redis.del(dbKey(`session:${old.id}`)).catch(() => {});
      logActivity("SESSION REPLACED", old, "reason=new-challenge-created");
    }
  }
  const id = crypto.randomUUID();
  const session = { id, userId, username: interaction.user.username, globalName: interaction.user.globalName || interaction.user.username, status: "issued", createdAt: Date.now(), expiresAt: Date.now() + SESSION_TTL_MS, channelId: interaction.channelId || null, applicationId: null, interactionToken: null, interactionExpiresAt: null };
  await withTimeout(redis.set(dbKey(`session:${id}`), session, { ex: SESSION_TTL }), "Challenge setup");
  await redis.set(dbKey(`active:${userId}`), id, { ex: SESSION_TTL });
  activeSessionByUser.set(userId, id);
  logActivity("SESSION CREATED", session, `channel=${session.channelId || "unknown"}`);
  return session;
}
async function command(interaction) {
  const action = interaction.options.getString("action", true);
  logActivity("COMMAND", { userId: interaction.user.id, username: interaction.user.username, globalName: interaction.user.globalName }, `action=${action}`);
  const current = await redis.get(dbKey("event")) || { active: false };
  if (action === "panel") return interaction.editReply(panel());
  if (action === "start") {
    await redis.set(dbKey("event"), { active: true, startedAt: Date.now(), startedBy: interaction.user.id });
    // The three-event daily rotation is controlled by /rotation. Starting this
    // event must not enable rewards when another event owns the current slot.
    return interaction.editReply({ content: "", ...panel() });
  }
  if (action === "end") {
    await redis.set(dbKey("event"), { active: false, endedAt: Date.now(), endedBy: interaction.user.id });
    // Ending the event leaves the daily rotation schedule unchanged.
    return interaction.editReply("Country Flip & Match reward mode is now off. Existing sessions may finish until their links expire.");
  }
  if (action === "clearcooldown") {
    const user = interaction.options.getUser("user");
    if (!user) return interaction.editReply("Select the user whose Flip & Match cooldown you want to clear.");
    return interaction.editReply(await clearCooldown(user.id) ? `Cleared Flip & Match Reward and Practice cooldowns for **${user.username}**.` : `**${user.username}** has no active Flip & Match cooldown.`);
  }
  if (action === "listcooldowns") {
    const rows = await listCooldowns();
    return interaction.editReply(rows.length ? `**Active Flip & Match cooldowns (${rows.length})**\n${rows.slice(0, 30).map(row => `<@${row.userId}> (${row.mode === "practice" ? "Practice" : "Reward"}) — <t:${Math.floor((Date.now() + row.ttl * 1000) / 1000)}:R>`).join("\n")}` : "There are no active Flip & Match cooldowns.");
  }
  return interaction.editReply(current.active ? panel() : "Country Flip & Match is not active.");
}
async function handleButton(interaction) {
  if (!interaction.isButton()) return false;
  if (interaction.customId === LEADERBOARD_BUTTON) {
    logActivity("LEADERBOARD OPENED", { userId: interaction.user.id, username: interaction.user.username, globalName: interaction.user.globalName }, `day=${leaderboardDay()}`);
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    try {
      const image = await leaderboardImage(interaction.client);
      await interaction.editReply({ content: `Country Flip & Match · Daily top 10 · ${leaderboardDay()} IST`, files: [new AttachmentBuilder(image, { name: "flip-and-match-leaderboard.png" })] });
    } catch (error) {
      console.error("[FLIP & MATCH] Could not prepare the leaderboard:", error);
      await interaction.editReply("The Flip & Match leaderboard is temporarily unavailable.").catch(() => {});
    }
    return true;
  }
  if (interaction.customId.startsWith(CREATE_BUTTON)) {
    const sessionId = interaction.customId.slice(CREATE_BUTTON.length);
    await interaction.deferUpdate();
    try {
      const ban = await isQuizBanned(redis, interaction.user.id);
      if (ban.banned) {
        await interaction.followUp({ embeds: [createBanNoticeEmbed(ban, "Country Flip & Match")], flags: MessageFlags.Ephemeral });
        return true;
      }
      const session = await withTimeout(redis.get(dbKey(`session:${sessionId}`)), "Challenge lookup");
      if (!session || session.userId !== String(interaction.user.id) || session.status !== "issued" || Date.now() >= Number(session.expiresAt || (session.createdAt + SESSION_TTL_MS))) {
        logActivity("CHALLENGE CREATE REJECTED", session || { id: sessionId, userId: interaction.user.id, username: interaction.user.username, globalName: interaction.user.globalName }, `reason=${!session ? "missing-session" : session.userId !== String(interaction.user.id) ? "user-mismatch" : `status-${session.status}`}`);
        await interaction.followUp({ content: "This Flip & Match challenge expired. Start again from the event panel.", flags: MessageFlags.Ephemeral });
        return true;
      }
      session.applicationId = interaction.applicationId;
      session.interactionToken = interaction.token;
      session.interactionExpiresAt = (interaction.createdTimestamp || Date.now()) + 14 * 60 * 1000;
      await withTimeout(redis.set(dbKey(`session:${session.id}`), session, { ex: SESSION_TTL }), "Game link setup");
      logActivity("CHALLENGE CREATED", session, `channel=${session.channelId || "unknown"}`);
      rememberAnnouncementInteraction(session.id, interaction);
      const token = sign(interaction.user.id, interaction.user.username, session.id);
      const link = `${baseUrl()}/flip-and-match?session=${encodeURIComponent(token)}`;
      await interaction.editReply({ content: session.mode === "practice" ? "Practice Mode — no reward will be paid for this challenge." : "Reward Mode — complete the board before time runs out to earn Mora.", components: [new ActionRowBuilder().addComponents(new ButtonBuilder().setLabel("Open Flip & Match").setStyle(ButtonStyle.Link).setURL(link))] });
    } catch (error) {
      logActivity("CHALLENGE CREATE FAILED", { userId: interaction.user.id, username: interaction.user.username, globalName: interaction.user.globalName, id: sessionId }, `error=${error.message}`);
      console.error("[FLIP & MATCH] Could not prepare the private game link:", error);
      await interaction.followUp({ content: "Could not prepare your game link. Please press **Create Challenge** again.", flags: MessageFlags.Ephemeral }).catch(() => {});
    }
    return true;
  }
  if (interaction.customId !== START_BUTTON) return false;
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  try {
    const ban = await isQuizBanned(redis, interaction.user.id);
    if (ban.banned) {
      await interaction.editReply({ embeds: [createBanNoticeEmbed(ban, "Country Flip & Match")] });
      return true;
    }
    const event = await withTimeout(redis.get(dbKey("event")), "Event lookup");
    if (!event?.active) { logActivity("START REJECTED", { userId: interaction.user.id, username: interaction.user.username, globalName: interaction.user.globalName }, "reason=event-inactive"); await interaction.editReply("Country Flip & Match is not available right now."); return true; }
    const cooldown = getCooldownConfig();
    const remaining = cooldown.enabled && !cooldown.immuneUserIds.includes(String(interaction.user.id)) ? await getCooldownSeconds(interaction.user.id, "reward") : 0;
    const rewardActive = await eventRotation.isRewardActive("flipandmatch");
    const mode = remaining > 0 || !rewardActive ? "practice" : "play";
    const session = await createUserSession(interaction);
    logActivity("CHALLENGE REQUESTED", session, `channel=${session.channelId || "unknown"}`);
    if (session.status !== "issued") {
      const token = sign(interaction.user.id, interaction.user.username, session.id);
      const link = `${baseUrl()}/flip-and-match?session=${encodeURIComponent(token)}`;
      const existingEmbed = new EmbedBuilder().setColor(0xe8b85d).setTitle("🌍 Your Flip & Match challenge is already in progress")
        .setDescription("Continue your current challenge. Starting another one right now could interrupt it.");
      await interaction.editReply({ embeds: [existingEmbed], components: [new ActionRowBuilder().addComponents(new ButtonBuilder().setLabel("Open Existing Challenge").setStyle(ButtonStyle.Link).setURL(link))] });
      return true;
    }
    const id = session.id;
    const resetTimestamp = Math.floor((Date.now() + remaining * 1000) / 1000);
    const rotationPractice = !rewardActive;
    const readyEmbed = new EmbedBuilder().setColor(mode === "practice" ? 0xf1c40f : 0x5865f2).setTitle(rotationPractice ? "Flip & Match is off rotation" : remaining ? "You are on Flip & Match reward cooldown" : "Your Flip & Match challenge is ready")
      .setDescription(rotationPractice ? await eventRotation.notice("flipandmatch") : remaining ? `Practice is ready. Your reward cooldown resets <t:${resetTimestamp}:F> (<t:${resetTimestamp}:R>).` : "Open your private game and match every country with its national flag before time runs out.")
      .setFooter(mode === "practice" ? null : { text: "Your verified reward announcement will be posted when you finish." });
    session.mode = mode;
    await redis.set(dbKey(`session:${id}`), session, { ex: SESSION_TTL });
    rememberAnnouncementInteraction(id, interaction);
    await interaction.editReply({ embeds: [readyEmbed], components: [new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId(`${CREATE_BUTTON}${id}`).setLabel("Create Challenge").setStyle(ButtonStyle.Primary))] });
  } catch (error) {
    logActivity("CHALLENGE SETUP FAILED", { userId: interaction.user.id, username: interaction.user.username, globalName: interaction.user.globalName }, `error=${error.message}`);
    console.error("[FLIP & MATCH] Challenge setup failed:", error);
    await interaction.editReply("Could not prepare Flip & Match right now. Please try again.").catch(() => {});
  }
  return true;
}
async function page(token) {
  const identity = verify(token);
  if (!identity) { logActivity("PAGE ACCESS DENIED", null, "reason=invalid-or-expired-link"); return null; }
  const session = await redis.get(dbKey(`session:${identity.sessionId}`));
  if (!session || session.userId !== identity.userId || session.status === "complete" || session.status === "replaced" || Date.now() >= Number(session.expiresAt || (session.createdAt + SESSION_TTL_MS))) {
    const reason = !session ? "session-not-found" : session.userId !== identity.userId ? "user-mismatch" : session.status === "replaced" ? "replaced-by-new-session" : session.status === "complete" ? "already-complete" : "session-expired";
    if (session && reason === "session-expired") {
      session.status = "expired"; session.expiredAt = Date.now();
      await redis.set(dbKey(`session:${session.id}`), session, { ex: SESSION_TTL }).catch(() => {});
      if (activeSessionByUser.get(String(session.userId)) === String(session.id)) activeSessionByUser.delete(String(session.userId));
    }
    logActivity("PAGE ACCESS DENIED", session || { id: identity.sessionId, userId: identity.userId, username: identity.username }, `reason=${reason}`);
    return null;
  }
  const clientId = crypto.randomUUID();
  await redis.set(dbKey(`page-owner:${session.id}`), clientId, { ex: SESSION_TTL });
  logActivity("PAGE OPENED", session, `status=${session.status}`);
  const html = fs.readFileSync(path.join(__dirname, "flipAndMatch.html"), "utf8");
  const countryInfo = JSON.parse(fs.readFileSync(countryInfoPath, "utf8"));
  const safeJson = value => JSON.stringify(value).replace(/</g, "\\u003c");
  return html.replace("__FLIP_MATCH_SESSION_JSON__", safeJson(token)).replace("__FLIP_MATCH_CLIENT_JSON__", safeJson(clientId)).replace("__FLIP_MATCH_CONFIG_JSON__", safeJson(publicConfig())).replace("__COUNTRY_INFO_JSON__", safeJson(countryInfo));
}
async function sessionFrom(body) {
  const identity = verify(body?.session);
  if (!identity) return { error: { status: 401, body: { error: "This game link expired. Start a new game from Discord." } } };
  const session = await redis.get(dbKey(`session:${identity.sessionId}`));
  if (!session || session.userId !== identity.userId) return { error: { status: 404, body: { error: "Game session not found." } } };
  const [pageOwner, ban] = await Promise.all([
    redis.get(dbKey(`page-owner:${session.id}`)),
    isQuizBanned(redis, identity.userId),
  ]);
  if (!body?.clientId || body.clientId !== pageOwner) return { error: { status: 409, body: { error: "This game is open in a newer page. Continue playing in the latest tab." } } };
  if (ban.banned) return { error: { status: 403, body: { error: `You are blocked from Country Flip & Match participation: ${ban.reason}` } } };
  if (session.status === "replaced") return { error: { status: 410, body: { error: "This session was replaced by a newer challenge. Please open the latest Flip & Match link." } } };
  if (Date.now() >= Number(session.expiresAt || (session.createdAt + SESSION_TTL_MS))) {
    session.status = "expired"; session.expiredAt = Date.now();
    await redis.set(dbKey(`session:${session.id}`), session, { ex: SESSION_TTL }).catch(() => {});
    if (activeSessionByUser.get(String(session.userId)) === String(session.id)) activeSessionByUser.delete(String(session.userId));
    await redis.del(dbKey(`active:${session.userId}`)).catch(() => {});
    return { error: { status: 410, body: { error: "Your session expired. Please click Start in Discord again and create a new challenge to play." } } };
  }
  if (["expired", "complete"].includes(session.status)) return { error: { status: 410, body: { error: "Your session expired. Please click Start in Discord again and create a new challenge to play." } } };
  return { identity, session };
}
async function startAttempt(body) {
  const found = await sessionFrom(body);
  if (found.error) return found.error;
  const { session } = found;
  const difficulty = CONFIG.difficulties[body.difficulty];
  if (!difficulty) { logActivity("BOARD REQUEST REJECTED", session, `difficulty=${body.difficulty || "missing"}`); return { status: 400, body: { error: "Choose Easy, Medium, or Hard." } }; }
  if (session.status === "complete") { logActivity("BOARD REQUEST REJECTED", session, "reason=already-complete"); return { status: 409, body: { error: "This game link has already earned its reward. Start another game from Discord." } }; }
  if (["expired", "replaced"].includes(session.status)) return { status: 410, body: { error: "Your session expired. Please click Start in Discord again and create a new challenge to play." } };
  const cooldown = getCooldownConfig();
  const remaining = cooldown.enabled && !cooldown.immuneUserIds.includes(String(session.userId)) ? await getCooldownSeconds(session.userId, "reward") : 0;
  const rewardActive = await eventRotation.isRewardActive("flipandmatch");
  // Mode is set at challenge creation and cannot be upgraded by waiting out a cooldown or rotation.
  session.mode = session.mode === "play" && (remaining > 0 || !rewardActive) ? "practice" : (session.mode || "practice");
  if (session.mode === "practice" && cooldown.enabled && !cooldown.immuneUserIds.includes(String(session.userId))) {
    const practiceRemaining = await getCooldownSeconds(session.userId, "practice");
    if (practiceRemaining > 0) return { status: 429, body: { error: `Practice Mode is on cooldown. It resets <t:${Math.floor((Date.now() + practiceRemaining * 1000) / 1000)}:R>.` } };
  }
  session.difficulty = body.difficulty;
  const countryInfo = JSON.parse(fs.readFileSync(countryInfoPath, "utf8"));
  if (!session.shareFact) {
    try {
      session.shareFact = await prepareShareFact(session, countryInfo);
      logActivity("SHARE FACT PREPARED", session, `cycle=${session.shareFact.cycle} country=${session.shareFact.code}`);
    } catch (error) {
      console.error("[FLIP & MATCH] Could not prepare the session share fact:", error);
      return { status: 503, body: { error: "Could not prepare your country fact yet. Please try starting the board again." } };
    }
  }
  const codes = shuffle(Object.keys(countryInfo)).slice(0, difficulty.pairs);
  const board = shuffle(codes.flatMap(code => [{ code, kind: "country" }, { code, kind: "flag" }]));
  session.status = "ready"; session.difficulty = body.difficulty; session.startedAt = null; session.board = board;
  session.roundId = crypto.randomUUID();
  session.pendingCardIndex = null; session.matchedCardIndexes = []; session.matchedCodes = []; session.moves = 0;
  if (await redis.get(dbKey(`page-owner:${session.id}`)) !== body.clientId) return { status: 409, body: { error: "This game is open in a newer page. Continue playing in the latest tab." } };
  await redis.set(dbKey(`session:${session.id}`), session, { ex: SESSION_TTL });
  logActivity("BOARD PREPARED", session, `difficulty=${body.difficulty} pairs=${difficulty.pairs} reward=${difficulty.reward}`);
  return { status: 200, body: { difficulty: body.difficulty, ...difficulty, mode: session.mode, reward: session.mode === "play" ? difficulty.reward : 0, roundId: session.roundId, shareFact: session.shareFact, board: board.map(card => ({ ...card, name: countryInfo[card.code].name, flagUrl: `https://flags.restcountries.com/v5/w320/${encodeURIComponent(card.code)}.png` })) } };
}
async function shareFact(body) {
  const identity = verify(body?.session);
  if (!identity) return { status: 401, body: { error: "This game link expired. Start a new game from Discord." } };
  const session = await redis.get(dbKey(`session:${identity.sessionId}`));
  if (!session || session.userId !== identity.userId) return { status: 404, body: { error: "Game session not found." } };
  const pageOwner = await redis.get(dbKey(`page-owner:${session.id}`));
  if (!body?.clientId || body.clientId !== pageOwner || !body?.roundId || body.roundId !== session.roundId) return { status: 409, body: { error: "This board was replaced. Start a new game in the latest tab." } };
  const ban = await isQuizBanned(redis, identity.userId);
  if (ban.banned) return { status: 403, body: { error: `You are blocked from Country Flip & Match participation: ${ban.reason}` } };
  const settings = CONFIG.difficulties[session.difficulty];
  const canShare = session.status === "complete" || (session.status === "playing" && settings && session.matchedCodes?.length === settings.pairs);
  if (!canShare) return { status: 409, body: { error: "Complete the board before copying a country fact." } };
  const countryInfo = JSON.parse(fs.readFileSync(countryInfoPath, "utf8"));
  try {
    session.shareFact = session.shareFact || await prepareShareFact(session, countryInfo);
    await redis.set(dbKey(`session:${session.id}`), session, { ex: SESSION_TTL });
    const country = session.shareFact;
    logActivity("SHARE FACT ISSUED", session, `cycle=${country.cycle} country=${country.code}`);
    return { status: 200, body: country };
  } catch (error) {
    console.error("[FLIP & MATCH] Could not load the session share fact:", error);
    return { status: 503, body: { error: "Could not load the country fact saved for this game. Please try again." } };
  }
}
async function prepareShareFact(session, countryInfo) {
  const codes = Object.keys(countryInfo);
  const factCounts = Object.fromEntries(codes.map(code => [code, Math.max(1, Array.isArray(countryInfo[code].facts) ? countryInfo[code].facts.length : 1)]));
  const ttl = 10 * 365 * 24 * 60 * 60;
  const script = "local countries=cjson.decode(ARGV[1]); local factCounts=cjson.decode(ARGV[2]); local ttl=tonumber(ARGV[4]); local cycle=tonumber(redis.call('GET',KEYS[2])); if not cycle then cycle=1; redis.call('SET',KEYS[2],cycle) end; local used=redis.call('SMEMBERS',KEYS[1]); local usedSet={}; for _,code in ipairs(used) do usedSet[code]=true end; local available={}; for _,code in ipairs(countries) do if not usedSet[code] then table.insert(available,code) end end; if #available==0 then redis.call('DEL',KEYS[1]); for _,code in ipairs(countries) do redis.call('DEL',ARGV[3]..code) end; cycle=redis.call('INCR',KEYS[2]); available=countries end; local country=available[math.random(1,#available)]; redis.call('SADD',KEYS[1],country); local factKey=ARGV[3]..country; local count=tonumber(factCounts[country]) or 1; local usedFacts=redis.call('SMEMBERS',factKey); local factSet={}; for _,index in ipairs(usedFacts) do factSet[tonumber(index)]=true end; local facts={}; for index=0,count-1 do if not factSet[index] then table.insert(facts,index) end end; if #facts==0 then redis.call('DEL',factKey); for index=0,count-1 do table.insert(facts,index) end end; local factIndex=facts[math.random(1,#facts)]; redis.call('SADD',factKey,factIndex); redis.call('EXPIRE',KEYS[1],ttl); redis.call('EXPIRE',KEYS[2],ttl); redis.call('EXPIRE',factKey,ttl); return {country,factIndex,cycle}";
  const result = await redis.eval(script, [dbKey("share-cycle:used-countries"), dbKey("share-cycle:number")], [JSON.stringify(codes), JSON.stringify(factCounts), dbKey("share-cycle:used-facts:"), String(ttl)]);
  const [code, factIndex, cycle] = Array.isArray(result) ? result : [];
  const country = countryInfo[String(code)];
  if (!country) throw new Error("The unique country fact selector returned no country.");
  const facts = Array.isArray(country.facts) && country.facts.length ? country.facts : [country.fact || `${country.name} is known for its distinctive culture, history, and landscapes.`];
  const fact = facts[Number(factIndex)] || facts[0];
  return { code: String(code), name: country.name, fact, flagUrl: `https://flags.restcountries.com/v5/w160/${encodeURIComponent(String(code))}.png`, cycle: Number(cycle) || 1 };
}
async function beginAttempt(body) {
  const found = await sessionFrom(body);
  if (found.error) return found.error;
  const { session } = found;
  if (!body.roundId || body.roundId !== session.roundId) return { status: 409, body: { error: "This board was replaced by a newer round. Start a new game." } };
  if (session.status === "playing" && session.startedAt) { logActivity("ROUND RESUMED", session, `difficulty=${session.difficulty}`); return { status: 200, body: { startedAt: session.startedAt, expiresAt: session.expiresAt } }; }
  if (session.status !== "ready") { logActivity("ROUND START REJECTED", session, `status=${session.status}`); return { status: 409, body: { error: "Prepare a new board before starting this round." } }; }
  session.status = "playing"; session.startedAt = Date.now();
  if (await redis.get(dbKey(`page-owner:${session.id}`)) !== body.clientId) return { status: 409, body: { error: "This game is open in a newer page. Continue playing in the latest tab." } };
  await redis.set(dbKey(`session:${session.id}`), session, { ex: SESSION_TTL });
  logActivity("ROUND STARTED", session, `difficulty=${session.difficulty} timeLimit=${CONFIG.difficulties[session.difficulty].timeLimitSeconds}s`);
  return { status: 200, body: { startedAt: session.startedAt, expiresAt: session.expiresAt } };
}
async function revealCard(body) {
  const found = await sessionFrom(body);
  if (found.error) return found.error;
  const { session } = found;
  if (!body.roundId || body.roundId !== session.roundId) return { status: 409, body: { error: "This board was replaced by a newer round. Start a new game." } };
  if (session.status !== "playing" || !session.startedAt) { logActivity("CARD SELECTION REJECTED", session, `status=${session.status}`); return { status: 409, body: { error: "Start the round before selecting cards." } }; }
  const settings = CONFIG.difficulties[session.difficulty];
  if (Date.now() - session.startedAt > settings.timeLimitSeconds * 1000) { logActivity("TIME EXPIRED", session, `difficulty=${session.difficulty} moves=${session.moves} matches=${session.matchedCodes.length}`); return { status: 409, body: { error: "Time is up. Start a new round." } }; }
  const indexes = Array.isArray(body.cardIndexes) ? body.cardIndexes.map(Number) : [];
  if (indexes.length !== 2 || indexes[0] === indexes[1] || indexes.some(index => !Number.isInteger(index) || index < 0 || index >= session.board.length || session.matchedCardIndexes.includes(index))) {
    logActivity("CARD SELECTION REJECTED", session, `indexes=${JSON.stringify(indexes)} reason=invalid-selection`);
    return { status: 400, body: { error: "Select two available cards to verify the match." } };
  }
  const [firstIndex, secondIndex] = indexes;
  const first = session.board[firstIndex], second = session.board[secondIndex];
  session.moves++;
  const matched = first.code === second.code && first.kind !== second.kind;
  if (matched) {
    session.matchedCardIndexes.push(firstIndex, secondIndex);
    session.matchedCodes.push(first.code);
  }
  if (await redis.get(dbKey(`page-owner:${session.id}`)) !== body.clientId) return { status: 409, body: { error: "This game is open in a newer page. Continue playing in the latest tab." } };
  await redis.set(dbKey(`session:${session.id}`), session, { ex: SESSION_TTL });
  logActivity(matched ? "PAIR MATCHED" : "PAIR MISSED", session, `difficulty=${session.difficulty} moves=${session.moves} matches=${session.matchedCodes.length}/${settings.pairs}`);
  return { status: 200, body: { selected: true, matched, matchedCount: session.matchedCodes.length, moves: session.moves } };
}
async function announceWinner(session) {
  if (!discordClient) { logActivity("ANNOUNCEMENT FAILED", session, "reason=discord-client-unavailable"); return false; }
  if (!session.channelId) { logActivity("ANNOUNCEMENT FAILED", session, "reason=source-channel-missing"); return false; }
  const announcementKey = dbKey(`announcement:${session.id}`);
  const lock = await redis.set(announcementKey, "sending", { nx: true, ex: 60 });
  if (!lock) { logActivity("ANNOUNCEMENT SKIPPED", session, "reason=announcement-lock-held"); return false; }
  try {
    const difficulty = `${session.difficulty[0].toUpperCase()}${session.difficulty.slice(1)}`;
    const payload = {
      content: `🎉 <@${session.userId}> completed **Country Flip & Match** on **${difficulty}** and earned <:mora:1503931162525962333> \`${session.reward} Mora\`.`,
      allowedMentions: { users: [session.userId] },
    };
    const cached = announcementInteractions.get(String(session.id));
    if (cached && Date.now() < cached.expiresAt && Date.now() < Number(session.interactionExpiresAt || 0)) {
      try {
        await cached.interaction.followUp(payload);
        announcementInteractions.delete(String(session.id));
        await redis.set(announcementKey, "sent", { ex: 30 * 24 * 60 * 60 });
        logActivity("ANNOUNCEMENT SENT", session, "delivery=interaction-follow-up");
        return true;
      } catch (error) {
        announcementInteractions.delete(String(session.id));
        console.warn("[FLIP & MATCH] Cached interaction follow-up failed; using its webhook token:", error.message);
      }
    }
    if (session.applicationId && session.interactionToken && Date.now() < Number(session.interactionExpiresAt || 0)) {
      const webhook = new WebhookClient({ id: session.applicationId, token: session.interactionToken });
      try {
        await webhook.send(payload);
        logActivity("ANNOUNCEMENT SENT", session, "delivery=interaction-webhook");
      } catch (error) {
        console.warn("[FLIP & MATCH] Interaction webhook follow-up failed; falling back to source channel:", error.message);
        const channel = await discordClient.channels.fetch(session.channelId).catch(() => null);
        if (!channel?.isTextBased?.()) throw error;
        await channel.send(payload);
        logActivity("ANNOUNCEMENT SENT", session, "delivery=source-channel-fallback");
      } finally { webhook.destroy(); }
    } else {
      const channel = await discordClient.channels.fetch(session.channelId).catch(() => null);
      if (!channel?.isTextBased?.()) throw new Error("The challenge follow-up expired and its announcement channel is unavailable.");
      await channel.send(payload);
      logActivity("ANNOUNCEMENT SENT", session, "delivery=source-channel");
    }
    await redis.set(announcementKey, "sent", { ex: 30 * 24 * 60 * 60 });
  } catch (error) {
    await redis.del(announcementKey).catch(() => {});
    logActivity("ANNOUNCEMENT FAILED", session, `error=${error.message}`);
    console.error(`[FLIP & MATCH] Winner announcement failed for session=${session.id}:`, error);
    return false;
  }
}
async function completeAttempt(body) {
  const found = await sessionFrom(body);
  if (found.error) return found.error;
  const { session } = found;
  if (!body.roundId || body.roundId !== session.roundId) return { status: 409, body: { error: "This board was replaced by a newer round. Start a new game." } };
  if (await redis.get(dbKey(`page-owner:${session.id}`)) !== body.clientId) return { status: 409, body: { error: "This game is open in a newer page. Continue playing in the latest tab." } };
  if (session.status === "complete") {
    if (session.mode !== "practice") await goldenTicketLoyalty.recordCompletion({ event: "flipandmatch", userId: session.userId, completionId: session.id, completedAt: session.finishedAt, reward: session.reward, transactionId: session.transactionId });
    logActivity("COMPLETION RETRIED", session, `reward=${session.reward} tx=${session.transactionId}`);
    if (session.reward > 0) void announceWinner(session);
    return { status: 200, body: { completed: true, practiceComplete: session.reward === 0, reward: session.reward || 0, transactionId: session.transactionId || null } };
  }
  if (session.status !== "playing") return { status: 409, body: { error: "Start this game from its Discord link first." } };
  const settings = CONFIG.difficulties[session.difficulty];
  const elapsedMs = Date.now() - Number(session.startedAt);
  if (body.difficulty !== session.difficulty || elapsedMs > settings.timeLimitSeconds * 1000 || elapsedMs < 1000) {
    session.status = "incomplete";
    await redis.set(dbKey(`session:${session.id}`), session, { ex: SESSION_TTL });
    logActivity("COMPLETION REJECTED", session, `difficulty=${session.difficulty} elapsed=${Math.floor(elapsedMs / 1000)}s matches=${session.matchedCodes.length}/${settings.pairs}`);
    return { status: 400, body: { error: "The completed board could not be verified within the selected mode's time limit." } };
  }
  if (Array.isArray(body.moveHistory)) {
    if (body.moveHistory.length < settings.pairs || body.moveHistory.length > 300) return { status: 400, body: { error: "The completed board's move history is invalid. Start a new game to try again." } };
    const used = new Set(), matchedCardIndexes = [], matchedCodes = [];
    for (const [moveIndex, pair] of body.moveHistory.entries()) {
      const indexes = Array.isArray(pair) ? pair.map(Number) : [];
      if (indexes.length !== 2 || indexes[0] === indexes[1] || indexes.some(index => !Number.isInteger(index) || index < 0 || index >= session.board.length || used.has(index))) {
        logActivity("COMPLETION REJECTED", session, "reason=invalid-move-history");
        return { status: 400, body: { error: "The completed board's move history is invalid. Start a new game to try again." } };
      }
      const first = session.board[indexes[0]], second = session.board[indexes[1]];
      if (first.code === second.code && first.kind !== second.kind) {
        used.add(indexes[0]); used.add(indexes[1]);
        matchedCardIndexes.push(indexes[0], indexes[1]);
        matchedCodes.push(first.code);
      }
      logActivity(first.code === second.code && first.kind !== second.kind ? "PAIR MATCHED" : "PAIR MISSED", session, `difficulty=${session.difficulty} moves=${moveIndex + 1} matches=${matchedCodes.length}/${settings.pairs}`);
    }
    session.moves = body.moveHistory.length;
    session.matchedCardIndexes = matchedCardIndexes;
    session.matchedCodes = matchedCodes;
  }
  if (session.matchedCodes.length !== settings.pairs) {
    session.status = "incomplete";
    await redis.set(dbKey(`session:${session.id}`), session, { ex: SESSION_TTL });
    logActivity("COMPLETION REJECTED", session, `difficulty=${session.difficulty} elapsed=${Math.floor(elapsedMs / 1000)}s matches=${session.matchedCodes.length}/${settings.pairs}`);
    return { status: 400, body: { error: "The completed board could not be verified within the selected mode's time limit." } };
  }
  if (Array.isArray(body.moveHistory)) logActivity("MOVE HISTORY VERIFIED", session, `moves=${session.moves} matches=${session.matchedCodes.length}/${settings.pairs}`);
  const cooldown = getCooldownConfig();
  const immune = cooldown.immuneUserIds.includes(String(session.userId));
  const rewardActive = await eventRotation.isRewardActive("flipandmatch");
  if (session.mode !== "practice" && !rewardActive) session.mode = "practice";
  if (session.mode === "practice") {
    if (cooldown.enabled && !immune && !session.cooldownHours) {
      const hours = cooldownHours(session.difficulty, "practice");
      if (hours > 0 && await claimCooldown(session.userId, "practice", hours)) session.cooldownHours = hours;
    }
    session.status = "complete"; session.finishedAt = Date.now(); session.reward = 0;
    await redis.set(dbKey(`session:${session.id}`), session, { ex: 30 * 24 * 60 * 60 });
    await recordLeaderboardResult(session).catch(error => console.error("[FLIP & MATCH] Could not save practice leaderboard result:", error));
    logActivity("PRACTICE COMPLETED", session, `difficulty=${session.difficulty}`);
    return { status: 200, body: { completed: true, practiceComplete: true, reward: 0, transactionId: null } };
  }
  const lockKey = dbKey(`finish-lock:${session.id}`);
  const lock = await redis.set(lockKey, "1", { nx: true, ex: 60 });
  if (!lock) return { status: 409, body: { error: "Your reward is being prepared. Please wait." } };
  try {
    const latest = await redis.get(dbKey(`session:${session.id}`));
    if (latest?.status === "complete") {
      if (latest.reward > 0) void announceWinner(latest);
      return { status: 200, body: { completed: true, practiceComplete: latest.reward === 0, reward: latest.reward || 0, transactionId: latest.transactionId || null } };
    }
    const stillRewardActive = await eventRotation.isRewardActive("flipandmatch");
    if (session.mode !== "practice" && !stillRewardActive) {
      session.mode = "practice"; session.status = "complete"; session.finishedAt = Date.now(); session.reward = 0;
      await redis.set(dbKey(`session:${session.id}`), session, { ex: 30 * 24 * 60 * 60 });
      await recordLeaderboardResult(session).catch(error => console.error("[FLIP & MATCH] Could not save practice leaderboard result:", error));
      return { status: 200, body: { completed: true, practiceComplete: true, reward: 0, transactionId: null } };
    }
    const { createPaymentTransaction, getPaymentTransaction } = require("../paymentSystem/paymentService");
    const transactionId = `FAM-${session.id.slice(0, 12)}`;
    // The payment record may have been saved just before a process restart.
    // Reuse it on retry so one completed board cannot create a second payout.
    const existingTransaction = await getPaymentTransaction(transactionId);
    const transaction = existingTransaction || await createPaymentTransaction({
      client: discordClient,
      winnerId: session.userId,
      displayName: session.globalName,
      username: session.username,
      eventName: "Country Flip & Match",
      eventType: "Country Flip & Match",
      reward: settings.reward,
      sourceChannelId: session.channelId,
      transactionId: `${transactionId}-${crypto.randomBytes(4).toString("hex")}`,
      deferNotifications: true,
    });
    if (session.mode !== "practice" && cooldown.enabled && !immune && !session.cooldownHours) {
      const hours = cooldownHours(session.difficulty, "reward");
      if (hours > 0 && !(await claimCooldown(session.userId, "reward", hours))) {
        // Refund the queued duplicate payout if another simultaneous game claimed first.
        await redis.del(dbKey(`session:${session.id}`));
        throw new Error("Another Flip & Match reward claimed cooldown first; transaction remains queued for admin review.");
      }
      session.cooldownHours = hours;
    }
    session.status = "complete"; session.finishedAt = Date.now(); session.reward = settings.reward; session.transactionId = transaction.transactionId;
    await redis.set(dbKey(`session:${session.id}`), session, { ex: 30 * 24 * 60 * 60 });
    await goldenTicketLoyalty.recordCompletion({ event: "flipandmatch", userId: session.userId, completionId: session.id, completedAt: session.finishedAt, reward: session.reward, transactionId: transaction.transactionId });
    void recordLeaderboardResult(session).catch(error => console.error("[FLIP & MATCH] Could not save reward leaderboard result:", error));
    void announceWinner(session);
    logActivity("CHALLENGE WON / REWARD QUEUED", session, `difficulty=${session.difficulty} reward=${settings.reward} tx=${transaction.transactionId}`);
    return { status: 200, body: { completed: true, reward: settings.reward, transactionId: transaction.transactionId } };
  } finally {
    await redis.del(lockKey).catch(() => {});
  }
}

module.exports = { setDiscordClient, panel, command, handleButton, page, startAttempt, shareFact, beginAttempt, revealCard, completeAttempt };
