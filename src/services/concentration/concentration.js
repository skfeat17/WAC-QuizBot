const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { redis, key } = require("../crossword/crosswordStore");
const { ActionRowBuilder, AttachmentBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder, MessageFlags, WebhookClient } = require("discord.js");
const { createCanvas, loadImage } = require("@napi-rs/canvas");
const { isQuizBanned, createBanNoticeEmbed } = require("../Utils/quizBan");
const eventRotation = require("../Utils/eventRotation");

const PREFIX = "concentration:";
const SESSION_PREFIX = `${PREFIX}session:`;
const PANEL = `${PREFIX}panel`;
const START = `${PREFIX}start`;
const LEADERBOARD = `${PREFIX}leaderboard`;
const OPEN = `${PREFIX}open:`;
const WORDS_PER_TURN = 10;
const MAX_LIVES = 3;
const GAME_CONFIG = require("./concentrationConfig.json");
const WORD_DATABASE = require("./word-list-database.json");
const categories = WORD_DATABASE.wordLists;
const normalizedPools = Object.fromEntries(Object.entries(categories).map(([name, groups]) => {
  const words = [...new Set(Object.values(groups).flat().map(normalize).filter(word => word.length >= 2))];
  const starts = new Map();
  for (const word of words) { if (!starts.has(word[0])) starts.set(word[0], []); starts.get(word[0]).push(word); }
  const chainStarts = [...starts.keys()].filter(letter => words.some(word => word[0] === letter && starts.has(word.at(-1))));
  return [name, { words, set: new Set(words), starts, chainStarts, allStarts: [...starts.keys()] }];
}));
const runInteractions = new Map();
const baseUrl = () => (process.env.WORLD_PUZZLE_URL || process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || (process.env.RAILWAY_PUBLIC_DOMAIN ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}` : `http://localhost:${process.env.PORT || 3000}`)).replace(/\/$/, "");
const dbKey = suffix => key(`${PREFIX}${suffix}`);
function getCooldownConfig() { const raw = GAME_CONFIG.rewardCooldown || {}; const minHours = Math.max(0, Math.floor(Number(raw.minHours ?? 5) || 0)); return { enabled: raw.enabled !== false, minHours, maxHours: Math.max(minHours, Math.floor(Number(raw.maxHours ?? 6) || 0)), immuneUserIds: Array.isArray(raw.immuneUserIds) ? raw.immuneUserIds.map(String) : [] }; }
function isCooldownImmune(userId) { return getCooldownConfig().immuneUserIds.includes(String(userId)); }
function moraPerCorrectWord() { return Math.max(1, Math.floor(Number(GAME_CONFIG.moraPerCorrectWord ?? 1) || 1)); }
function maxRewardedWordsPerSession() { return Math.max(0, Math.floor(Number(GAME_CONFIG.maxRewardedWordsPerSession ?? 10) || 0)); }
function cooldownKey(userId) { return dbKey(`cooldown:${userId}`); }
async function getCooldownSeconds(userId) { return Math.max(0, Number(await redis.ttl(cooldownKey(userId))) || 0); }
async function claimCooldown(userId, sessionId) { const config = getCooldownConfig(); if (!config.enabled || isCooldownImmune(userId)) return { claimed: true, hours: 0 }; const hours = config.maxHours <= config.minHours ? config.minHours : crypto.randomInt(config.minHours, config.maxHours + 1); if (hours <= 0) return { claimed: true, hours: 0 }; const created = await redis.set(cooldownKey(userId), { createdAt: Date.now(), hours, sessionId: String(sessionId) }, { nx: true, ex: hours * 3600 }); return { claimed: Boolean(created), hours: created ? hours : 0 }; }
async function clearCooldown(userId) { return Number(await redis.del(cooldownKey(userId))) > 0; }
async function listActiveCooldowns() { let cursor = 0; const entries = []; do { const result = await redis.scan(cursor, { match: dbKey("cooldown:*"), count: 200 }); const found = Array.isArray(result) ? result[1] || [] : result?.keys || []; cursor = Number(Array.isArray(result) ? result[0] : result?.cursor) || 0; for (const redisKey of found) { const ttl = Number(await redis.ttl(redisKey)); if (ttl > 0) entries.push({ userId: String(redisKey).slice(dbKey("cooldown:").length), ttl }); } } while (cursor !== 0); return entries.sort((a, b) => a.ttl - b.ttl); }
function log(activity, user, details = {}) {
  const username = user?.username || "unknown", globalName = user?.globalName || user?.displayName || username;
  console.log("💭 [CONCENTRATION]", activity, `${globalName} (${username})`, JSON.stringify(details));
}
function sign(userId, username, id) {
  if (!process.env.WORLD_PUZZLE_SECRET) throw new Error("WORLD_PUZZLE_SECRET must be configured.");
  const payload = Buffer.from(JSON.stringify({ userId: String(userId), username: String(username || "Player").slice(0, 60), id, exp: Date.now() + 30 * 60 * 1000 })).toString("base64url");
  return `${payload}.${crypto.createHmac("sha256", process.env.WORLD_PUZZLE_SECRET).update(payload).digest("base64url")}`;
}
function verify(token) {
  if (!process.env.WORLD_PUZZLE_SECRET || typeof token !== "string") return null;
  const [payload, signature] = token.split("."); if (!payload || !signature) return null;
  const expected = crypto.createHmac("sha256", process.env.WORLD_PUZZLE_SECRET).update(payload).digest();
  let received; try { received = Buffer.from(signature, "base64url"); } catch { return null; }
  if (expected.length !== received.length || !crypto.timingSafeEqual(expected, received)) return null;
  try { const data = JSON.parse(Buffer.from(payload, "base64url").toString()); return data.exp > Date.now() ? data : null; } catch { return null; }
}
function normalize(value) { return String(value || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z]/gi, "").toUpperCase(); }
function panel() {
  const embed = new EmbedBuilder().setColor(0x5865F2).setTitle("🌎 World Concentration Challenge").setDescription("Pick a category from `World Geography` , `World Food & Cuisines` and `World History`, follow the letter chain, and see how many answers you can name before you run out of lives.").addFields({ name: "⏱️ Time", value: "10 seconds per word", inline: true }, { name: "💚 Lives", value: "3 lives per game", inline: true }, { name: "🎁 Reward", value: `${moraPerCorrectWord()} Mora per correct word`, inline: true }).setFooter({ text: "Each answer sets the first letter of your next word." });
  return { embeds: [embed], components: [new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId(START).setLabel("💭 Start").setStyle(ButtonStyle.Success), new ButtonBuilder().setCustomId(LEADERBOARD).setLabel("🏆 Leaderboard").setStyle(ButtonStyle.Secondary))] };
}
function rememberRunInteraction(id, interaction) { const item = { interaction, expiresAt: Date.now() + 14 * 60 * 1000 }; runInteractions.set(String(id), item); const cleanup = setTimeout(() => { if (runInteractions.get(String(id)) === item) runInteractions.delete(String(id)); }, 14 * 60 * 1000); cleanup.unref?.(); }
async function followUp(session, payload, client) {
  const cached = runInteractions.get(String(session.id));
  if (cached && Date.now() < cached.expiresAt) { try { await cached.interaction.followUp(payload); runInteractions.delete(String(session.id)); return; } catch { runInteractions.delete(String(session.id)); } }
  if (session.applicationId && session.interactionToken && Date.now() < Number(session.interactionExpiresAt || 0)) {
    const webhook = new WebhookClient({ id: session.applicationId, token: session.interactionToken });
    try { await webhook.send(payload); } finally { webhook.destroy(); }
    return;
  }
  const user = await client.users.fetch(String(session.userId)).catch(() => null);
  if (!user) throw new Error("Could not fetch the player for the private challenge follow-up.");
  await user.send(payload);
}
function resultMessage(session) {
  const reward = Number(session.score) * moraPerCorrectWord();
  if (session.mode === "practice") return `\u{1F389} <@${session.userId}>! completed **${session.score}** Words in **${session.category}** in **Practice** mode. No Mora was earned.`;
  return session.score > 0
    ? `\u{1F389} <@${session.userId}>! spelled **${session.score}** Words in **${session.category}** and earned <:mora:1503931162525962333> \x60${reward} Mora\x60.`
    : `\u{231B} Thanks for playing the World Concentration Challenge in **${session.category}**, <@${session.userId}>.`;
}
async function saveFinalResult(session, client) {
  const stored = await redis.get(`${SESSION_PREFIX}${session.id}`);
  if (stored?.privateFollowUpSent) return;
  const lock = await redis.set(dbKey(`finish-lock:${session.id}`), "1", { nx: true, ex: 120 });
  if (!lock) return;
  try {
    const paymentKey = dbKey(`payment:${session.id}`);
    let existingPayment = await redis.get(paymentKey);
    if (session.score > 0 && session.mode !== "practice") {
      if (existingPayment?.transactionId) { session.rewardCooldownChecked = true; session.rewardCooldownGranted = true; }
      if (!session.rewardCooldownChecked) {
        const rewardActive = await eventRotation.isRewardActive("concentration");
        const cooldownResult = rewardActive ? await claimCooldown(session.userId, session.id) : { claimed: false, hours: 0 };
        const eligible = rewardActive && cooldownResult.claimed;
        session.rewardCooldownChecked = true; session.rewardCooldownGranted = Boolean(eligible); session.rewardCooldownHours = eligible ? cooldownResult.hours : 0;
        if (!eligible) { session.mode = "practice"; session.modeReason = rewardActive ? "cooldown" : "rotation"; }
        await redis.set(`${SESSION_PREFIX}${session.id}`, session, { ex: 3600 });
      }
    }
    if (session.score > 0 && session.mode !== "practice") {
      existingPayment = await redis.get(paymentKey);
      if (!existingPayment?.transactionId) {
        const { createPaymentTransaction } = require("../paymentSystem/paymentService");
        const reward = Number(session.score) * moraPerCorrectWord();
        const transaction = await createPaymentTransaction({ client, winnerId: session.userId, displayName: session.globalName || session.username, username: session.username, eventName: "World Concentration Challenge", eventType: "Concentration Challenge", reward, sourceChannelId: session.sourceChannelId, transactionId: `CONC-${session.id.slice(0, 10)}` });
        await redis.set(paymentKey, { transactionId: transaction.transactionId, reward, createdAt: Date.now() }, { ex: 315360000 });
        log("REWARD QUEUED", { username: session.username, globalName: session.globalName }, { score: session.score, transactionId: transaction.transactionId });
      }
    }
    session.paymentQueued = session.score > 0 && session.mode !== "practice";
    await redis.set(`${SESSION_PREFIX}${session.id}`, session, { ex: 3600 });
    const day = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit" }).format(session.startedAt || session.finishedAt || Date.now());
    const leaderboardKey = dbKey(`leaderboard:${day}`);
    const firstRecord = await redis.set(dbKey(`daily-recorded:${session.id}`), "1", { nx: true, ex: 45 * 24 * 60 * 60 });
    if (firstRecord) {
      const previous = await redis.hget(leaderboardKey, session.userId) || {};
      const mode = session.mode === "practice" ? "practice" : "rewarded";
      const bestScore = Math.max(Number(previous.bestScore ?? previous.score) || 0, Number(session.score) || 0);
      const nextRecord = {
        userId: session.userId, username: session.username, globalName: session.globalName || session.username,
        score: bestScore, bestScore, bestMode: (Number(session.score) || 0) >= (Number(previous.bestScore ?? previous.score) || 0) ? mode : (previous.bestMode || "rewarded"),
        attempts: Number(previous.attempts) || 0, words: (Number(previous.words) || 0) + (Number(session.score) || 0),
        mora: (Number(previous.mora) || 0) + (mode === "rewarded" ? (Number(session.score) || 0) * moraPerCorrectWord() : 0),
        rewardedAttempts: Math.max(0, (Number(previous.rewardedAttempts) || 0) - (session.dailyModeRecorded === "rewarded" ? 1 : 0) + (mode === "rewarded" ? 1 : 0)),
        practiceAttempts: Math.max(0, (Number(previous.practiceAttempts) || 0) - (session.dailyModeRecorded === "practice" ? 1 : 0) + (mode === "practice" ? 1 : 0)), category: session.category, updatedAt: session.finishedAt || Date.now()
      };
      await redis.hset(leaderboardKey, { [session.userId]: nextRecord });
      session.dailyModeRecorded = mode;
      await redis.expire(leaderboardKey, 45 * 24 * 60 * 60);
    }
    if (session.mode === "practice") {
      // Practice runs are saved locally but do not send a Discord result announcement.
      session.privateFollowUpSent = true;
    } else if (!session.privateFollowUpSent) {
      await followUp(session, { content: resultMessage(session), allowedMentions: { users: [session.userId] } }, client);
      session.privateFollowUpSent = true;
      log("PRIVATE RESULT SENT", { username: session.username, globalName: session.globalName }, { score: session.score, category: session.category });
    }
    await redis.set(`${SESSION_PREFIX}${session.id}`, session, { ex: 3600 });
  } finally { await redis.del(dbKey(`finish-lock:${session.id}`)).catch(() => {}); }
}
async function leaderboardImage(client) {
  const day = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit" }).format(Date.now());
  const scores = await redis.hgetall(dbKey(`leaderboard:${day}`));
  const records = Object.values(scores || {}).sort((a, b) => (Number(b.bestScore ?? b.score) || 0) - (Number(a.bestScore ?? a.score) || 0)).slice(0, 10);
  const allRecords = Object.values(scores || {});
  const totals = allRecords.reduce((sum, record) => ({ attempts: sum.attempts + (Number(record.attempts) || 0), mora: sum.mora + (Number(record.mora) || 0) }), { attempts: 0, mora: 0 });
  const avatars = new Map(), usernames = new Map();
  await Promise.all(records.map(async record => {
    try {
      const user = await client.users.fetch(String(record.userId));
      usernames.set(String(record.userId), user.username || record.username || "Player");
      try { avatars.set(String(record.userId), await loadImage(user.displayAvatarURL({ extension: "png", size: 64 }))); } catch {}
    } catch { usernames.set(String(record.userId), record.username || record.globalName || "Player"); }
  }));
  const width = 1020, top = 112, left = 24, rowHeight = 58, slots = 10, panelHeight = 52 + slots * rowHeight, height = top + panelHeight + 58;
  const canvas = createCanvas(width, height), ctx = canvas.getContext("2d");
  const bg = ctx.createLinearGradient(0, 0, width, height); bg.addColorStop(0, "#0b1425"); bg.addColorStop(0.55, "#172944"); bg.addColorStop(1, "#101b31"); ctx.fillStyle = bg; ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = "#f5f7ff"; ctx.font = "700 29px Sans"; ctx.fillText("WORLD CONCENTRATION CHALLENGE", 42, 54);
  ctx.fillStyle = "#9eafca"; ctx.font = "500 14px Sans"; ctx.fillText("DAILY CONCENTRATION SCORES  |  RESETS AT 00:00 IST  |  " + day, 44, 80);
  ctx.fillStyle = "rgba(13,23,40,.86)"; ctx.fillRect(left, top, width - 2 * left, panelHeight);
  ctx.fillStyle = "#7487a4"; ctx.font = "600 10px Sans";
  ctx.fillText("RANK", 48, top + 33); ctx.fillText("PLAYER", 116, top + 33);
  ctx.textAlign = "center"; ctx.fillText("MODE", 398, top + 33); ctx.fillText("ATTEMPTS", 520, top + 33); ctx.fillText("BEST SCORE", 724, top + 33); ctx.fillText("MORA", 900, top + 33); ctx.textAlign = "left";
  for (let i = 0; i < slots; i++) {
    const y = top + 42 + i * rowHeight, entry = records[i];
    ctx.fillStyle = entry ? (i < 3 ? ["rgba(255,211,95,.13)", "rgba(205,218,235,.10)", "rgba(210,145,105,.10)"][i] : (i % 2 ? "rgba(255,255,255,.025)" : "rgba(255,255,255,.05)")) : "rgba(255,255,255,.018)";
    ctx.fillRect(left + 12, y, width - 2 * left - 24, 50);
    if (!entry) { ctx.fillStyle = "#596b84"; ctx.font = "600 12px Sans"; ctx.fillText(String(i + 1).padStart(2, "0") + "    Open spot", 50, y + 31); continue; }
    ctx.fillStyle = i < 3 ? ["#ffe39a", "#d5e0f0", "#d4a17d"][i] : "#8b9bb5"; ctx.font = "700 13px Sans"; ctx.textAlign = "center"; ctx.fillText(String(i + 1).padStart(2, "0"), 52, y + 30); ctx.textAlign = "left";
    const id = String(entry.userId), avatar = avatars.get(id); ctx.save(); ctx.beginPath(); ctx.arc(88, y + 25, 16, 0, Math.PI * 2); ctx.clip();
    if (avatar) ctx.drawImage(avatar, 72, y + 9, 32, 32); else { ctx.fillStyle = "#324766"; ctx.fillRect(72, y + 9, 32, 32); ctx.fillStyle = "#f0d89f"; ctx.font = "700 14px Sans"; ctx.textAlign = "center"; ctx.fillText(String(usernames.get(id) || "P").slice(0, 1).toUpperCase(), 88, y + 30); ctx.textAlign = "left"; } ctx.restore();
    ctx.fillStyle = i === 0 ? "#ffe39a" : "#edf2fb"; ctx.font = "600 14px Sans"; ctx.fillText(String(usernames.get(id) || entry.username || "Player"), 116, y + 30, 250);
    const bestMode = entry.bestMode === "practice" ? "PRACTICE" : "REWARDED";
    const badge = (x, w, text, color) => { ctx.fillStyle = "rgba(160,183,220,.06)"; ctx.fillRect(x, y + 12, w, 26); ctx.strokeStyle = "rgba(160,183,220,.15)"; ctx.strokeRect(x, y + 12, w, 26); ctx.fillStyle = color || "#c1cde0"; ctx.font = "600 11px Sans"; ctx.textAlign = "center"; ctx.fillText(String(text), x + w / 2, y + 29, w - 8); ctx.textAlign = "left"; };
    badge(354, 88, bestMode, bestMode === "PRACTICE" ? "#b9c8db" : "#f0d89f");
    badge(468, 104, entry.attempts || 0); badge(660, 128, entry.bestScore ?? entry.score ?? 0, "#9be7bc"); badge(834, 132, (entry.mora || 0) + " Mora", "#f0d89f");
  }
  ctx.fillStyle = "#c1cde0"; ctx.font = "600 12px Sans"; ctx.textAlign = "center";
  ctx.fillText("Users: " + allRecords.length + "  |  Attempts: " + totals.attempts + "  |  Mora: " + totals.mora, width / 2, height - 25);
  ctx.fillStyle = "#7385a0"; ctx.font = "500 10px Sans"; ctx.fillText("Today in India Standard Time  |  Updated " + new Date().toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit" }) + " IST", width / 2, height - 9);
  return canvas.toBuffer("image/png");
}
async function handleButton(interaction) {
  if (!interaction.isButton()) return false;
  if (interaction.customId === PANEL) { await interaction.reply({ ...panel(), flags: MessageFlags.Ephemeral }); return true; }
  if (interaction.customId === LEADERBOARD) { await interaction.deferReply({ flags: MessageFlags.Ephemeral }); const image = await leaderboardImage(interaction.client); await interaction.editReply({ content: "World Concentration Challenge · Leaderboard", files: [new AttachmentBuilder(image, { name: "concentration-leaderboard.png" })] }); return true; }
  if (interaction.customId === START) {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const event = await redis.get(dbKey("event"));
    if (!event?.active) { await interaction.editReply({ content: "The Concentration Challenge is not active right now." }); return true; }
    const ban = await isQuizBanned(redis, interaction.user.id);
    if (ban.banned) { await interaction.editReply({ embeds: [createBanNoticeEmbed(ban, "Concentration Challenge")] }); return true; }
    const cooldownConfig = getCooldownConfig(), immune = isCooldownImmune(interaction.user.id);
    const remainingCooldown = cooldownConfig.enabled && !immune ? await getCooldownSeconds(interaction.user.id) : 0;
    const rewardActive = await eventRotation.isRewardActive("concentration");
    const mode = remainingCooldown > 0 || !rewardActive ? "practice" : "rewarded";
    const modeReason = remainingCooldown > 0 ? "cooldown" : !rewardActive ? "rotation" : null;
    const cooldownUntil = remainingCooldown > 0 ? Date.now() + remainingCooldown * 1000 : null;
    const cooldownTimestamp = cooldownUntil ? Math.floor(cooldownUntil / 1000) : 0;
    const description = modeReason === "cooldown"
      ? `You are on Reward Mode cooldown until <t:${cooldownTimestamp}:F> (<t:${cooldownTimestamp}:R>). Play Practice Mode (No Reward) now.`
      : modeReason === "rotation"
        ? "Reward Mode is off rotation right now. Play Practice Mode (No Reward) now."
      : "Pick a category, then name an item starting with each letter.";
    const embed = new EmbedBuilder().setColor(mode === "practice" ? 0xF1C40F : 0x5865F2).setTitle(modeReason === "cooldown" ? "Reward Mode Cooldown" : modeReason === "rotation" ? "Concentration is off Rotation" : String.fromCodePoint(0x1F30E) + " Concentration Challenge").setDescription(description).addFields({ name: "⏱️ Time", value: "10 seconds per answer", inline: true }, { name: "💚 Lives", value: "3 mistakes", inline: true }, { name: "<:mora:1503931162525962333> Reward", value: mode === "practice" ? "No Mora in Practice" : `${moraPerCorrectWord()} Mora per correct answer`, inline: true }).setFooter({ text: "Good Luck" });
    await redis.set(dbKey(`pending:${interaction.user.id}`), { sourceChannelId: interaction.channelId || null, mode, modeReason, cooldownUntil }, { ex: 900 });
    await interaction.editReply({ embeds: [embed], components: [new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId(`${OPEN}new`).setLabel(mode === "practice" ? "Create Practice Challenge (No Reward)" : "Create Concentration Challenge").setStyle(ButtonStyle.Primary))] });
    log("CHALLENGE REQUESTED", interaction.user, { mode, modeReason });
    return true;
  }
  if (!interaction.customId.startsWith(OPEN)) return false;
  const id = interaction.customId.slice(OPEN.length);
  if (id === "new") await interaction.deferUpdate();
  const activeEvent = await redis.get(dbKey("event"));
  if (!activeEvent?.active) { const payload = { content: "The Concentration Challenge is not active right now.", flags: MessageFlags.Ephemeral }; if (id === "new") await interaction.followUp(payload); else await interaction.reply(payload); return true; }
  if (id === "new") {
    const ban = await isQuizBanned(redis, interaction.user.id); if (ban.banned) { await interaction.followUp({ embeds: [createBanNoticeEmbed(ban, "Concentration Challenge")], flags: MessageFlags.Ephemeral }); return true; }
    const launch = await redis.set(dbKey(`launch:${interaction.user.id}`), "1", { nx: true, ex: 60 });
    if (!launch) { await interaction.followUp({ content: "Your challenge is already being prepared. Please wait a moment.", flags: MessageFlags.Ephemeral }); return true; }
    try {
      const pending = await redis.get(dbKey(`pending:${interaction.user.id}`));
      const sessionId = crypto.randomUUID(), session = { id: sessionId, userId: String(interaction.user.id), username: interaction.user.username, globalName: interaction.user.globalName || interaction.user.username, sourceChannelId: pending?.sourceChannelId || interaction.channelId || null, applicationId: interaction.applicationId, interactionToken: interaction.token, interactionExpiresAt: (interaction.createdTimestamp || Date.now()) + 14 * 60 * 1000, mode: pending?.mode || "rewarded", modeReason: pending?.modeReason || null, cooldownUntil: pending?.cooldownUntil || null, status: "setup", score: 0, lives: MAX_LIVES, usedWords: [], createdAt: Date.now() };
      await redis.set(`${SESSION_PREFIX}${sessionId}`, session, { ex: 3600 });
      await redis.del(dbKey(`pending:${interaction.user.id}`));
      const token = sign(interaction.user.id, interaction.user.username, sessionId);
      rememberRunInteraction(sessionId, interaction);
      await interaction.editReply({ components: [new ActionRowBuilder().addComponents(new ButtonBuilder().setLabel("Open Concentration").setStyle(ButtonStyle.Link).setURL(`${baseUrl()}/concentration?session=${encodeURIComponent(token)}`))] });
      log("SESSION CREATED", interaction.user, { sessionId, sourceChannelId: session.sourceChannelId });
    } catch (error) { log("SESSION SETUP FAILED", interaction.user, { reason: error.message }); await interaction.followUp({ content: `Could not prepare this challenge: ${error.message}`, flags: MessageFlags.Ephemeral }).catch(() => {}); }
    finally { await redis.del(dbKey(`launch:${interaction.user.id}`)).catch(() => {}); }
    return true;
  }
  await interaction.deferUpdate();
  const session = await redis.get(`${SESSION_PREFIX}${id}`);
  if (!session || session.userId !== interaction.user.id) { await interaction.followUp({ content: "This concentration challenge has expired. Start again from the event panel.", flags: MessageFlags.Ephemeral }); return true; }
  if (!session.applicationId || !session.interactionToken) {
    session.applicationId = interaction.applicationId; session.interactionToken = interaction.token; session.interactionExpiresAt = (interaction.createdTimestamp || Date.now()) + 14 * 60 * 1000;
    rememberRunInteraction(id, interaction);
  }
  await redis.set(`${SESSION_PREFIX}${id}`, session, { ex: 3600 });
  await interaction.editReply({ components: [new ActionRowBuilder().addComponents(new ButtonBuilder().setLabel("Open Concentration").setStyle(ButtonStyle.Link).setURL(`${baseUrl()}/concentration?session=${encodeURIComponent(sign(interaction.user.id, interaction.user.username, id))}`))] });
  return true;
}
async function command(interaction) {
  const action = interaction.options.getString("action", true);
  if (action === "clearcooldown") {
    const target = interaction.options.getUser("user");
    if (!target) return interaction.editReply("Select a user whose Concentration reward cooldown should be cleared.");
    const cleared = await clearCooldown(target.id);
    return interaction.editReply(cleared ? `Cleared Concentration reward cooldown for <@${target.id}>.` : `<@${target.id}> has no active Concentration reward cooldown.`);
  }
  if (action === "listcooldowns") {
    const cooldowns = await listActiveCooldowns();
    if (!cooldowns.length) return interaction.editReply("There are no active Concentration reward cooldowns.");
    const lines = cooldowns.map((entry, index) => { const hours = Math.floor(entry.ttl / 3600), minutes = Math.floor((entry.ttl % 3600) / 60); return `**${index + 1}.** <@${entry.userId}> - ${hours}h ${minutes}m remaining`; });
    const pages = []; let pageText = `**Active Concentration reward cooldowns (${cooldowns.length})**\n`;
    for (const line of lines) { if (pageText.length + line.length + 1 > 1800) { pages.push(pageText); pageText = ""; } pageText += line + "\n"; }
    if (pageText) pages.push(pageText);
    await interaction.editReply({ content: pages[0], allowedMentions: { parse: [] } });
    for (const content of pages.slice(1)) await interaction.followUp({ content, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
    return;
  }
  if (action === "panel") return interaction.editReply(panel());
  if (action === "start") {
    const current = await redis.get(dbKey("event"));
    if (current?.active) return interaction.editReply("The Concentration Challenge is already active.");
    await redis.set(dbKey("event"), { active: true, startedAt: Date.now(), startedBy: interaction.user.id });
    return interaction.editReply(panel());
  }
  if (action === "end") {
    await redis.set(dbKey("event"), { active: false, endedAt: Date.now(), endedBy: interaction.user.id });
    return interaction.editReply("Concentration Challenge ended.");
  }
}
async function page(token) {
  const identity = verify(token);
  if (!identity) return null;
  const saved = await redis.get(`${SESSION_PREFIX}${identity.id}`);
  if (!saved || saved.userId !== identity.userId) return null;
  const [remainingCooldown, everPlayed] = await Promise.all([
    getCooldownConfig().enabled && !isCooldownImmune(identity.userId) ? getCooldownSeconds(identity.userId) : 0,
    redis.get(dbKey(`ever-played:${identity.userId}`)),
  ]);
  const trialAvailable = saved.status === "setup" && (GAME_CONFIG.trialMode?.availability === "always" || !everPlayed);
  return fs.readFileSync(path.join(__dirname, "concentration.html"), "utf8")
    .replace("__SESSION_JSON__", JSON.stringify(token))
    .replace("__SESSION_ID_JSON__", JSON.stringify(identity.id))
    .replace("__CATEGORIES_JSON__", JSON.stringify(categories))
    .replace("__GAME_CONFIG_JSON__", JSON.stringify({ inputIdleDelayMs: GAME_CONFIG.inputIdleDelayMs, moraPerCorrectWord: moraPerCorrectWord(), maxRewardedWordsPerSession: maxRewardedWordsPerSession() }))
    .replace("__TRIAL_AVAILABLE_JSON__", JSON.stringify(trialAvailable));
}
async function sessionFor(body) { const identity = verify(body.session); if (!identity) return { error: { status: 401, body: { error: "Session expired. Open Concentration from Discord again." } } }; const saved = await redis.get(`${SESSION_PREFIX}${identity.id}`); if (!saved || saved.userId !== identity.userId) return { error: { status: 404, body: { error: "This challenge session could not be found." } } }; return { identity, saved }; }
async function recordDailyStart(session) {
  await redis.set(dbKey(`ever-played:${session.userId}`), "1", { nx: true });
  const day = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit" }).format(session.startedAt || Date.now());
  const leaderboardKey = dbKey(`leaderboard:${day}`);
  const firstStart = await redis.set(dbKey(`daily-start-recorded:${session.id}`), "1", { nx: true, ex: 45 * 24 * 60 * 60 });
  if (!firstStart) return;
  const previous = await redis.hget(leaderboardKey, session.userId) || {}, mode = session.mode === "practice" ? "practice" : "rewarded";
  const record = { ...previous, userId: session.userId, username: session.username, globalName: session.globalName || session.username, attempts: (Number(previous.attempts) || 0) + 1, rewardedAttempts: (Number(previous.rewardedAttempts) || 0) + (mode === "rewarded" ? 1 : 0), practiceAttempts: (Number(previous.practiceAttempts) || 0) + (mode === "practice" ? 1 : 0), bestScore: Number(previous.bestScore ?? previous.score) || 0, score: Number(previous.bestScore ?? previous.score) || 0, bestMode: previous.bestMode || mode, words: Number(previous.words) || 0, mora: Number(previous.mora) || 0, category: session.category || previous.category };
  await redis.hset(leaderboardKey, { [session.userId]: record });
  session.dailyModeRecorded = mode;
  await redis.set(`${SESSION_PREFIX}${session.id}`, session, { ex: 3600 });
  await redis.expire(leaderboardKey, 45 * 24 * 60 * 60);
}
async function start(body) {
  const found = await sessionFor(body); if (found.error) return found.error;
  const { identity } = found;
  let saved = found.saved;
  const ban = await isQuizBanned(redis, identity.userId); if (ban.banned) return { status: 403, body: { error: `You are blocked from Concentration participation: ${ban.reason}` } };
  if (saved.status === "playing") { await recordDailyStart(saved); return { status: 200, body: { ...publicState(saved), deadline: saved.deadline } }; }
  if (["lost", "won"].includes(saved.status)) return { status: 200, body: { ...publicState(saved), ended: true, deadline: saved.deadline } };
  if (saved.status !== "setup") return { status: 409, body: { error: "This challenge has already ended." } };
  const category = String(body.category || ""), pool = normalizedPools[category];
  if (!pool?.words.length) { log("START REJECTED", saved, { reason: "unknown category", category }); return { status: 400, body: { error: "Choose one of the three listed categories." } }; }
  const cooldownConfig = getCooldownConfig();
  const immune = isCooldownImmune(identity.userId);
  const remainingCooldown = cooldownConfig.enabled && !immune ? await getCooldownSeconds(identity.userId) : 0;
  const trialRequested = body.trial === true;
  const everPlayed = await redis.get(dbKey(`ever-played:${identity.userId}`));
  const trialAlwaysAvailable = GAME_CONFIG.trialMode?.availability === "always";
  if (trialRequested && !trialAlwaysAvailable && everPlayed) return { status: 403, body: { error: "Trial Mode is only available before your first Concentration run." } };
  if (trialRequested) {
    saved = { ...saved, id: crypto.randomUUID(), mode: "practice", modeReason: remainingCooldown > 0 ? "cooldown" : "trial", cooldownUntil: remainingCooldown > 0 ? Date.now() + remainingCooldown * 1000 : null, status: "setup", score: 0, lives: MAX_LIVES, usedWords: [], createdAt: Date.now() };
    await redis.set(`${SESSION_PREFIX}${saved.id}`, saved, { ex: 3600 });
  }
  const rewardActive = await eventRotation.isRewardActive("concentration");
  let mode = saved.mode === "practice" ? "practice" : "rewarded", modeReason = saved.modeReason || null;
  if (trialRequested) { mode = "practice"; modeReason = remainingCooldown > 0 ? "cooldown" : "trial"; }
  else if (mode === "rewarded" && remainingCooldown > 0) { mode = "practice"; modeReason = "cooldown"; }
  else if (mode === "rewarded" && !rewardActive) { mode = "practice"; modeReason = "rotation"; }
  const cooldownUntil = modeReason === "cooldown" ? (saved.cooldownUntil || Date.now() + remainingCooldown * 1000) : null;
  const possibleLetters = pool.chainStarts;
  const priorLetter = await redis.get(dbKey(`last-start:${identity.userId}`)) || saved.lastStartingLetter;
  const choices = possibleLetters.filter(letter => letter !== priorLetter);
  const freshStarts = pool.allStarts.filter(letter => letter !== priorLetter);
  const startingChoices = choices.length ? choices : freshStarts;
  if (!startingChoices.length) { log("START REJECTED", saved, { reason: "no starting letters available", category }); return { status: 409, body: { error: "This category has no available starting letters. Please try again." } }; }
  const startingLetter = startingChoices[crypto.randomInt(startingChoices.length)];
  saved.category = category; saved.mode = mode; saved.modeReason = modeReason; saved.cooldownUntil = cooldownUntil; saved.subcategory = category; saved.dictionary = pool.words; saved.letter = startingLetter; saved.lastStartingLetter = startingLetter; saved.score = 0; saved.lives = MAX_LIVES; saved.usedWords = []; saved.status = "playing"; saved.deadline = Date.now() + WORDS_PER_TURN * 1000; saved.startedAt = Date.now();
  await Promise.all([redis.set(`${SESSION_PREFIX}${saved.id}`, saved, { ex: 3600 }), redis.set(dbKey(`last-start:${identity.userId}`), startingLetter, { ex: 90 * 24 * 60 * 60 })]);
  await recordDailyStart(saved);
  log("GAME STARTED", saved, { category, startingLetter, wordCount: pool.words.length });
  return { status: 200, body: { ...publicState(saved), deadline: saved.deadline, ...(trialRequested ? { sessionToken: sign(identity.userId, identity.username, saved.id) } : {}) } };
}
function publicState(saved) { return { category: saved.category, mode: saved.mode || "rewarded", modeReason: saved.modeReason || null, cooldownUntil: saved.cooldownUntil || null, rewardLimitReached: Boolean(saved.rewardLimitReached), subcategory: saved.subcategory, letter: saved.letter, score: saved.score, lives: saved.lives, timeLimitSeconds: WORDS_PER_TURN, status: saved.status, history: (saved.usedWords || []).slice(-8).map(item => ({ word: item.word, correct: item.correct })) }; }
async function submit(body, client) {
  const found = await sessionFor(body); if (found.error) return found.error;
  const { identity, saved } = found, ban = await isQuizBanned(redis, identity.userId); if (ban.banned) return { status: 403, body: { error: `You are blocked from Concentration participation: ${ban.reason}` } };
  if (saved.status !== "playing") return { status: 409, body: { error: "This challenge is no longer active." } };
  const now = Date.now(); if (now > Number(saved.deadline)) return loseLife(saved, "Time ran out.", now, client);
  const word = normalize(body.word); if (!word) return { status: 400, body: { error: "Type a word to submit." } };
  const valid = word[0] === saved.letter && normalizedPools[saved.category]?.set.has(word) && !saved.usedWords.some(item => item.word === word);
  if (valid) {
    const nextLetter = word[word.length - 1], canContinue = saved.dictionary.some(candidate => candidate[0] === nextLetter && !saved.usedWords.some(item => item.word === candidate));
    if (!canContinue) return loseLife(saved, "No unused answer continues that letter in this topic.", now, client, word);
    saved.score++; saved.usedWords.push({ word, correct: true, at: now }); saved.letter = word[word.length - 1]; saved.deadline = now + WORDS_PER_TURN * 1000;
    const wordCap = maxRewardedWordsPerSession();
    if (saved.mode !== "practice" && wordCap > 0 && saved.score >= wordCap) {
      saved.status = "won"; saved.rewardLimitReached = true; saved.finishedAt = now;
      await redis.set(`${SESSION_PREFIX}${saved.id}`, saved, { ex: 3600 });
      await saveFinalResult(saved, client);
      return { status: 200, body: { ...publicState(saved), deadline: saved.deadline, correct: true, acceptedWord: word, ended: true, rewardLimitReached: true } };
    }
    await redis.set(`${SESSION_PREFIX}${saved.id}`, saved, { ex: 3600 });
    log("CORRECT ANSWER", saved, { word: body.word, category: saved.category, nextLetter: saved.letter, score: saved.score, lives: saved.lives });
    return { status: 200, body: { ...publicState(saved), deadline: saved.deadline, correct: true, acceptedWord: word } };
  }
  log("INCORRECT ANSWER", saved, { word: body.word, category: saved.category, expectedLetter: saved.letter });
  return loseLife(saved, "That answer is not valid for this category and letter, or was already used.", now, client, word);
}
async function loseLife(saved, message, now, client, submittedWord = "") {
  if (submittedWord) saved.usedWords.push({ word: submittedWord, correct: false, at: now });
  saved.lives = Math.max(0, Number(saved.lives) - 1);
  let ended = false;
  if (saved.lives === 0) { saved.status = "lost"; saved.finishedAt = now; ended = true; await redis.set(`${SESSION_PREFIX}${saved.id}`, saved, { ex: 3600 }); await saveFinalResult(saved, client); }
  else {
    const unused = saved.dictionary.filter(candidate => !saved.usedWords.some(item => item.word === candidate));
    const startLetters = [...new Set(unused.map(candidate => candidate[0]))];
    if (startLetters.length) saved.letter = startLetters[crypto.randomInt(startLetters.length)];
    saved.deadline = now + WORDS_PER_TURN * 1000;
    await redis.set(`${SESSION_PREFIX}${saved.id}`, saved, { ex: 3600 });
  }
  log("LIFE LOST", saved, { reason: message, lives: saved.lives, score: saved.score, nextLetter: saved.letter, ended });
  return { status: 200, body: { ...publicState(saved), deadline: saved.deadline, correct: false, message, ended } };
}
async function finalize(body, client) {
  const found = await sessionFor(body); if (found.error) return found.error;
  const { saved } = found;
  if (["lost", "won"].includes(saved.status)) { await saveFinalResult(saved, client); return { status: 200, body: { ...publicState(saved), ended: true } }; }
  if (saved.status !== "playing" || !Array.isArray(body.history)) return { status: 409, body: { error: "The challenge has not ended yet." } };
  let expected = saved.letter, lives = MAX_LIVES, score = 0;
  const wordCap = maxRewardedWordsPerSession();
  const seen = new Set(), verified = [];
  for (let i = 0; i < body.history.length; i++) {
    const item = body.history[i] || {}, word = normalize(item.word), timedOut = item.timedOut === true;
    if (lives <= 0 || item.letter !== expected || (timedOut && word)) return { status: 400, body: { error: "The final word history could not be verified." } };
    const validWord = !timedOut && word && word[0] === expected && normalizedPools[saved.category]?.set.has(word) && !seen.has(word);
    let correct = Boolean(validWord);
    if (correct) { const afterUse = new Set(seen); afterUse.add(word); correct = saved.dictionary.some(candidate => candidate[0] === word.at(-1) && !afterUse.has(candidate)); }
    if (Boolean(item.correct) !== correct || (correct && item.nextLetter !== word.at(-1))) return { status: 400, body: { error: "The final word history could not be verified." } };
    if (word) seen.add(word);
    if (correct) {
      score++; expected = word.at(-1);
      if (saved.mode !== "practice" && wordCap > 0 && score >= wordCap && i < body.history.length - 1) return { status: 400, body: { error: "The Reward Mode word limit has already been reached." } };
    }
    else {
      lives--;
      if (lives > 0) {
        const starts = [...new Set(saved.dictionary.filter(candidate => !seen.has(candidate)).map(candidate => candidate[0]))];
        if (starts.length ? !starts.includes(item.nextLetter) : item.nextLetter !== expected) return { status: 400, body: { error: "The final word history could not be verified." } };
        if (starts.length) expected = item.nextLetter;
      }
    }
    verified.push({ word, correct, at: Date.now() });
  }
  const rewardLimitReached = saved.mode !== "practice" && wordCap > 0 && score === wordCap;
  if (lives !== 0 && !rewardLimitReached) return { status: 400, body: { error: "The challenge must use all lives or reach its Reward Mode word limit before results can be saved." } };
  if (saved.mode !== "practice" && wordCap > 0 && score > wordCap) return { status: 400, body: { error: "The Reward Mode word limit was exceeded." } };
  saved.score = score; saved.lives = lives; saved.usedWords = verified; saved.letter = expected; saved.status = rewardLimitReached ? "won" : "lost"; saved.rewardLimitReached = rewardLimitReached; saved.finishedAt = Date.now(); saved.deadline = saved.finishedAt;
  for (const item of verified) log(item.correct ? "CORRECT ANSWER" : item.word ? "INCORRECT ANSWER" : "TIMEOUT", saved, { word: item.word, category: saved.category });
  log("LIFE LOST", saved, { reason: "No lives remaining.", lives: 0, score });
  await redis.set(`${SESSION_PREFIX}${saved.id}`, saved, { ex: 3600 });
  await saveFinalResult(saved, client);
  return { status: 200, body: { ...publicState(saved), ended: true } };
}
async function leaderboard(client) {
  const day = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit" }).format(Date.now()), scores = await redis.hgetall(dbKey(`leaderboard:${day}`));
  const all = Object.values(scores || {}).sort((a, b) => Number(b.score) - Number(a.score)).slice(0, 10), width = 920, height = 190 + Math.max(1, all.length) * 54, canvas = createCanvas(width, height), ctx = canvas.getContext("2d");
  const bg = ctx.createLinearGradient(0, 0, width, height); bg.addColorStop(0, "#0b1425"); bg.addColorStop(1, "#172944"); ctx.fillStyle = bg; ctx.fillRect(0, 0, width, height); ctx.fillStyle = "#f5f7ff"; ctx.font = "700 30px Sans"; ctx.fillText("WORLD CONCENTRATION CHALLENGE", 42, 55); ctx.fillStyle = "#9eafca"; ctx.font = "500 15px Sans"; ctx.fillText(`TODAY'S TOP RUNS · ${day} IST`, 44, 82);
  for (let i = 0; i < Math.max(1, all.length); i++) { const row = all[i], y = 112 + i * 54; ctx.fillStyle = i < 3 ? ["rgba(255,211,95,.15)", "rgba(205,218,235,.12)", "rgba(210,145,105,.12)"][i] : "rgba(255,255,255,.045)"; ctx.fillRect(36, y, width - 72, 45); ctx.fillStyle = i < 3 ? ["#ffe39a", "#d5e0f0", "#d4a17d"][i] : "#bdc9da"; ctx.font = "700 16px Sans"; ctx.fillText(String(i + 1).padStart(2, "0"), 54, y + 28); ctx.fillStyle = "#edf2fb"; ctx.font = "600 15px Sans"; ctx.fillText(row?.username || "No scores yet today", 102, y + 28); if (row) { ctx.textAlign = "right"; ctx.fillStyle = "#c1cde0"; ctx.fillText(`${row.score} points · ${row.category}`, width - 54, y + 28); ctx.textAlign = "left"; } }
  return new AttachmentBuilder(canvas.toBuffer("image/png"), { name: "concentration-leaderboard.png" });
}
module.exports = { panel, command, handleButton, page, start, submit, finalize, leaderboard };
