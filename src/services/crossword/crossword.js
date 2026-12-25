const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { redis, key } = require("./crosswordStore");
const { LEVEL_TIMES, generateLevel, shuffle, CrosswordAi } = require("./crosswordPool");
const CROSSWORD_CONFIG = require("./crosswordConfig.json");
const eventRotation = require("../Utils/eventRotation");
const { ActionRowBuilder, AttachmentBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder, MessageFlags, WebhookClient } = require("discord.js");
const { createCanvas, loadImage } = require("@napi-rs/canvas");
const { isQuizBanned, createBanNoticeEmbed } = require("../Utils/quizBan");
const { hasCommandAccess } = require("../commandAccess/commandPermissions");
const { getActiveRewardCooldowns, randomizeActiveRewardCooldowns, clearRewardCooldownsUnder12Hours } = require("./crosswordCooldownAdmin");
const goldenTicketLoyalty = require("../goldenTicket/goldenTicketLoyalty");

const PANEL = "crossword:play";
const REWARD_MODE = "crossword:play:reward";
const PRACTICE_MODE = "crossword:play:practice";
const LEADERBOARD = "crossword:leaderboard";
const LINK = "crossword:link:";
const CONTINUE = "crossword:continue:";
const runInteractions = new Map();
function modeConfig(mode = "reward") { return CROSSWORD_CONFIG.modes?.[mode] || { levelTimesSeconds: LEVEL_TIMES, levelRewardMora: CROSSWORD_CONFIG.levelRewardMora, cooldownSeconds: 0 }; }
function modeTimes(saved) { return modeConfig(saved?.mode).levelTimesSeconds; }
function levelReward(saved, index = Number(saved?.level) || 0) { const config = modeConfig(saved?.mode); return Number(config.levelRewardsMora?.[index] ?? config.levelRewardMora) || 0; }
function maxRunReward(saved) { return modeTimes(saved).reduce((sum, _, index) => sum + levelReward(saved, index), 0); }
function hintCost(saved) { return Number(modeConfig(saved?.mode).hintCostMora ?? CROSSWORD_CONFIG.hintCostMora) || 0; }
function cooldownFor(mode, randomize = true) {
  if (!CROSSWORD_CONFIG.cooldownEnabled) return 0;
  const config = modeConfig(mode);
  if (mode !== "reward" || config.cooldownRangeHours == null && CROSSWORD_CONFIG.cooldownRangeHours == null) {
    return Math.max(0, Number(config.cooldownSeconds) || 0);
  }
  const range = config.cooldownRangeHours || CROSSWORD_CONFIG.cooldownRangeHours;
  const min = Math.max(0, Number(range.min) || 0);
  const max = Math.max(min, Number(range.max) || min);
  return randomize ? Math.floor(min + Math.random() * (max - min + 1)) * 3600 : max * 3600;
}
const baseUrl = () => (process.env.WORLD_PUZZLE_URL || process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || (process.env.RAILWAY_PUBLIC_DOMAIN ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}` : `http://localhost:${process.env.PORT || 3000}`)).replace(/\/$/, "");
function log(action, user, extra = {}) { console.log("🔠 [CROSSWORD]", action, `${user?.username || "unknown"} (${user?.id || "unknown"})`, JSON.stringify(extra)); }
function rememberRunInteraction(sessionId, interaction) {
  const entry = { interaction, expiresAt: Date.now() + 14 * 60 * 1000 };
  runInteractions.set(String(sessionId), entry);
  const cleanup = setTimeout(() => { if (runInteractions.get(String(sessionId)) === entry) runInteractions.delete(String(sessionId)); }, 14 * 60 * 1000);
  cleanup.unref?.();
}
function sign(userId, username, id) {
  if (!process.env.WORLD_PUZZLE_SECRET) throw new Error("WORLD_PUZZLE_SECRET must be configured.");
  const payload = Buffer.from(JSON.stringify({ userId: String(userId), username: String(username || "Player").slice(0, 60), id, exp: Date.now() + 30 * 60 * 1000 })).toString("base64url");
  return `${payload}.${crypto.createHmac("sha256", process.env.WORLD_PUZZLE_SECRET).update(payload).digest("base64url")}`;
}
function verify(token) {
  if (!process.env.WORLD_PUZZLE_SECRET || typeof token !== "string") return null;
  const [payload, sig] = token.split("."); if (!payload || !sig) return null;
  const expected = crypto.createHmac("sha256", process.env.WORLD_PUZZLE_SECRET).update(payload).digest();
  let received; try { received = Buffer.from(sig, "base64url"); } catch { return null; }
  if (expected.length !== received.length || !crypto.timingSafeEqual(expected, received)) return null;
  try { const data = JSON.parse(Buffer.from(payload, "base64url").toString()); return data.exp > Date.now() ? data : null; } catch { return null; }
}
function panel() {
  const rewardMode = modeConfig("reward"), rewardList = rewardMode.levelRewardsMora || Array(rewardMode.levelTimesSeconds.length).fill(rewardMode.levelRewardMora || 0);
  const cooldownDescription = CROSSWORD_CONFIG.cooldownEnabled ? `${Math.round(rewardMode.cooldownSeconds / 3600)} hour cooldown` : "Cooldown disabled";
  const embed = new EmbedBuilder().setColor(0x5865F2).setTitle("🔠 World Crossword Challenge").setDescription("Explore the world through crosswords and earn Mora.").addFields({ name: "🎁 Reward ", value: `<:mora:772774919607025665> \`5 Mora\` per Level`, inline: true }, { name: "📝 Practice mode", value: "Available while Reward Mode is on cooldown.", inline: true }).setFooter({ text: "Drag letter tiles into the answer blocks, then submit each word." });
  return { embeds: [embed], components: [new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId(REWARD_MODE).setLabel("🔠 Start").setStyle(ButtonStyle.Success), new ButtonBuilder().setCustomId(LEADERBOARD).setLabel("🏆 Leaderboard").setStyle(ButtonStyle.Secondary))] };
}
function crosswordDateKey(timestamp = Date.now()) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit" }).format(timestamp);
}
async function recordDailyPlay(userId, timestamp = Date.now()) {
  const day = crosswordDateKey(timestamp), statsKey = key(`daily-stats:${day}`), playersKey = key(`daily-players:${day}`);
  await Promise.all([redis.hincrby(statsKey, "plays", 1), redis.zadd(playersKey, { score: timestamp, member: String(userId) })]);
  await Promise.all([redis.expire(statsKey, 45 * 24 * 60 * 60), redis.expire(playersKey, 45 * 24 * 60 * 60)]);
}
async function getDailySummary() {
  const day = crosswordDateKey(), statsKey = key(`daily-stats:${day}`);
  const [players, plays, mora] = await Promise.all([redis.zcard(key(`daily-players:${day}`)), redis.hget(statsKey, "plays"), redis.hget(statsKey, "mora")]);
  return { players: Number(players) || 0, plays: Number(plays) || 0, mora: Number(mora) || 0 };
}
async function recordDailyMora(session, reward, timestamp = Date.now()) {
  if (reward <= 0) return;
  const day = crosswordDateKey(timestamp), statsKey = key(`daily-stats:${day}`), onceKey = key(`daily-mora-recorded:${session.id}:${session.runNo || 0}`);
  const script = "if redis.call('SET', KEYS[1], '1', 'NX', 'EX', ARGV[2]) then redis.call('HINCRBY', KEYS[2], 'mora', ARGV[1]); redis.call('EXPIRE', KEYS[2], ARGV[3]); return 1 else return 0 end";
  await redis.eval(script, [onceKey, statsKey], [String(Math.floor(reward)), "315360000", String(45 * 24 * 60 * 60)]);
}
async function saveLeaderboardResult(session, clearedLevels, timeSeconds, timestamp = Date.now()) {
  if (clearedLevels < 1) return;
  const day = crosswordDateKey(timestamp), recordKey = key(`leaderboard:${day}:${session.userId}`), previous = await redis.get(recordKey);
  const current = { userId: String(session.userId), username: session.username || "Player", level: clearedLevels, timeSeconds, updatedAt: Date.now() };
  if (!previous || current.level > Number(previous.level) || (current.level === Number(previous.level) && current.timeSeconds < Number(previous.timeSeconds))) {
    await redis.set(recordKey, current, { ex: 45 * 24 * 60 * 60 });
  }
}
async function crosswordLeaderboardImage(client) {
  const day = crosswordDateKey(), ids = await redis.keys(key(`leaderboard:${day}:*`) );
  const records = (await Promise.all(ids.map(id => redis.get(id)))).filter(record => Number(record?.level) > 0 && Number(record?.timeSeconds) >= 0)
    .sort((a, b) => Number(b.level) - Number(a.level) || Number(a.timeSeconds) - Number(b.timeSeconds))
    .slice(0, 10);
  const avatars = new Map(), usernames = new Map();
  await Promise.all(records.map(async record => {
    try {
      const user = await client.users.fetch(String(record.userId));
      usernames.set(String(record.userId), user.username);
      try { avatars.set(String(record.userId), await loadImage(user.displayAvatarURL({ extension: "png", size: 64 }))); } catch {}
    } catch {}
  }));
  const stats = await getDailySummary();
  const width = 1000, top = 118, rowHeight = 54, slots = 10, panelHeight = 58 + slots * rowHeight, height = top + panelHeight + 48;
  const canvas = createCanvas(width, height), ctx = canvas.getContext("2d");
  const background = ctx.createLinearGradient(0, 0, width, height);
  background.addColorStop(0, "#0b1425"); background.addColorStop(0.55, "#15253e"); background.addColorStop(1, "#101b31");
  ctx.fillStyle = background; ctx.fillRect(0, 0, width, height);
  const glow = ctx.createRadialGradient(600, 0, 10, 600, 0, 650);
  glow.addColorStop(0, "rgba(87,132,211,.20)"); glow.addColorStop(1, "rgba(87,132,211,0)");
  ctx.fillStyle = glow; ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = "#263c5a"; ctx.fillRect(42, 25, 52, 52);
  ctx.strokeStyle = "#7188aa"; ctx.lineWidth = 1; ctx.strokeRect(42, 25, 52, 52);
  ctx.fillStyle = "#f5f7ff"; ctx.font = "700 28px Sans"; ctx.textAlign = "center"; ctx.fillText("A", 59, 59); ctx.fillText("文", 78, 59); ctx.textAlign = "left";
  ctx.fillStyle = "#f5f7ff"; ctx.font = "700 30px Sans"; ctx.fillText("WORLD CROSSWORD CHALLENGE", 110, 54);
  ctx.fillStyle = "#9eafca"; ctx.font = "500 16px Sans"; ctx.fillText("TODAY'S TOP 10  |  MOST LEVELS CLEARED, THEN FASTEST TIME", 112, 84);
  const left = 42, rowWidth = 916;
  ctx.fillStyle = "rgba(13,23,40,.86)"; ctx.fillRect(left, top, rowWidth, panelHeight);
  ctx.fillStyle = "#7487a4"; ctx.font = "600 12px Sans";
  ctx.fillText("RANK", left + 24, top + 38); ctx.fillText("PLAYER", left + 112, top + 38);
  ctx.textAlign = "right"; ctx.fillText("LEVELS CLEARED", left + 720, top + 38); ctx.fillText("TIME", left + 870, top + 38); ctx.textAlign = "left";
  for (let index = 0; index < slots; index++) {
    const y = top + 50 + index * rowHeight, record = records[index];
    ctx.fillStyle = record ? (index < 3 ? ["rgba(255,211,95,.13)", "rgba(205,218,235,.11)", "rgba(210,145,105,.11)"][index] : (index % 2 ? "rgba(255,255,255,.025)" : "rgba(255,255,255,.055)")) : "rgba(255,255,255,.018)";
    ctx.fillRect(left + 14, y, rowWidth - 28, 46);
    ctx.fillStyle = index < 3 ? ["#ffe39a", "#d5e0f0", "#d4a17d"][index] : "#8b9bb5";
    ctx.font = "700 14px Sans"; ctx.fillText(String(index + 1).padStart(2, "0"), left + 28, y + 29);
    if (!record) { ctx.fillStyle = "#62728b"; ctx.font = "500 13px Sans"; ctx.fillText(records.length ? "Open spot" : "No Reward Mode records yet", left + 112, y + 29); continue; }
    const avatar = avatars.get(String(record.userId));
    ctx.save(); ctx.beginPath(); ctx.arc(left + 88, y + 23, 17, 0, Math.PI * 2); ctx.clip();
    if (avatar) ctx.drawImage(avatar, left + 71, y + 6, 34, 34);
    else { ctx.fillStyle = "#324766"; ctx.fillRect(left + 71, y + 6, 34, 34); ctx.fillStyle = "#c4d3eb"; ctx.font = "700 16px Sans"; ctx.textAlign = "center"; ctx.fillText(String(record.username || "P").slice(0, 1).toUpperCase(), left + 88, y + 29); ctx.textAlign = "left"; }
    ctx.restore();
    ctx.fillStyle = index === 0 ? "#ffe39a" : "#edf2fb"; ctx.font = "600 15px Sans";
    ctx.fillText(String(usernames.get(String(record.userId)) || record.username || "Player").slice(0, 40), left + 122, y + 29, 460);
    ctx.fillStyle = "#c1cde0"; ctx.font = "600 14px Sans"; ctx.textAlign = "right";
    ctx.fillText(`${record.level} / ${modeTimes({ mode: "reward" }).length}`, left + 720, y + 29);
    ctx.fillText(`${record.timeSeconds}s`, left + 870, y + 29); ctx.textAlign = "left";
  }
  ctx.fillStyle = "#c1cde0"; ctx.font = "600 12px Sans"; ctx.textAlign = "center";
  ctx.fillText(`Players: ${stats.players}  |  Plays: ${stats.plays}  |  Mora distributed: ${stats.mora}`, width / 2, height - 31);
  ctx.fillStyle = "#7385a0"; ctx.font = "500 11px Sans";
  ctx.fillText(`Rankings reset daily at 00:00 IST  |  ${day} IST`, width / 2, height - 13);
  return canvas.toBuffer("image/png");
}
const USER_WORD_HISTORY_LIMIT = 5000;
async function getUserUsedWords(userId) {
  const saved = await redis.get(key(`used-words:${userId}`));
  return Array.isArray(saved) ? saved.map(word => String(word).toUpperCase()) : [];
}
async function rememberUserWords(userId, words) {
  if (!words.length) return;
  const prior = await getUserUsedWords(userId);
  const all = [...new Set([...prior, ...words.map(word => String(word).toUpperCase())])];
  await redis.set(key(`used-words:${userId}`), all.slice(-USER_WORD_HISTORY_LIMIT));
}
async function getUniqueLearntWord(session) {
  const entries = shuffle((session.layouts || []).flatMap(layout => layout.entries || []));
  let fallback = null;
  for (const entry of entries) {
    if (!/^[A-Z]{3,12}$/.test(String(entry.word || "").toUpperCase())) continue;
    const clue = typeof entry.clue === "string" && entry.clue.trim()
      ? learnedWordDefinition(entry.clue)
      : "A word from the World Crossword";
    const learned = { word: String(entry.word).toUpperCase(), clue };
    fallback ||= learned;
    try {
      const reservation = await redis.set(key(`learnt-word:${entry.word}`), session.userId, { nx: true, ex: 315360000 });
      if (reservation === "OK") return learned;
    } catch (error) {
      console.warn("[CROSSWORD] Could not reserve a unique learned word; using a puzzle answer:", error.message);
      return learned;
    }
  }
  // Reuse a previously shared answer when this run has no unclaimed words.
  return fallback;
}
function learnedWordDefinition(clue) {
  let text = String(clue).replace(/\s+/g, " ").trim().replace(/^(?:geography|history|landmarks?|food):\s*/i, "");
  text = text.replace(/^(?:which|what)\s+(?:country|city|river|continent|mountain|island|landmark|food|dish|place|region|nation)\s+(?:is|was)\s+/i, "");
  text = text.replace(/^(?:the\s+country\s+that\s+)?(?:is\s+)?home\s+to\s+/i, "Country home to ");
  text = text.replace(/^what\s+is\s+the\s+capital\s+of\s+/i, "Capital of ");
  text = text.replace(/[?!.]+$/, "");
  return text ? text[0].toUpperCase() + text.slice(1) : String(clue).trim();
}
async function generateRewardLayoutsForUser(userId) {
  const lockKey = key(`used-words-lock:${userId}`), lockId = crypto.randomUUID();
  const acquired = await redis.set(lockKey, lockId, { nx: true, ex: 180 });
  if (acquired !== "OK") throw new Error("Your reward crossword is already being prepared. Please try again in a moment.");
  try { return await generateRunLayouts("reward", userId); }
  finally {
    const unlockScript = "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) else return 0 end";
    await redis.eval(unlockScript, [lockKey], [lockId]).catch(() => { });
  }
}
async function generateRunLayouts(mode = "reward", userId = null) {
  const times = modeConfig(mode).levelTimesSeconds;
  // Practice runs deliberately don't read/write persistent used-word history.
  const used = new Set(mode === "reward" && userId ? await getUserUsedWords(userId) : []), newWords = [], layouts = [];
  for (let index = 0; index < times.length; index++) {
    let entries = [];
    try { entries = await CrosswordAi.generateLevel(index, { excludedWords: [...used] }); }
    catch (error) { console.warn("[CrosswordAi] Could not fetch generated words:", error.message); }
    const layout = generateLevel(index, entries, times[index], [...used]);
    for (const entry of layout.entries) { used.add(entry.word); if (mode === "reward") newWords.push(entry.word); }
    layouts.push(layout);
    console.log("🔠 [CROSSWORD] ANSWER KEY", JSON.stringify({ level: index + 1, answers: layout.entries.map(entry => entry.word) }));
  }
  if (mode === "reward" && userId) await rememberUserWords(userId, newWords);
  return layouts;
}
async function createSession(interaction, mode = "reward") {
  const id = crypto.randomUUID(), userId = String(interaction.user.id); const layouts = mode === "reward" ? await generateRewardLayoutsForUser(userId) : await generateRunLayouts(mode); const session = { id, mode, runNo: 0, userId, username: interaction.user.username, sourceChannelId: interaction.channelId || null, applicationId: interaction.applicationId, interactionToken: interaction.token, interactionExpiresAt: (interaction.createdTimestamp || Date.now()) + 14 * 60 * 1000, level: 0, layouts, solvedWordIds: [], hintDebt: 0, hintCount: 0, rewardQueued: 0, runElapsedSeconds: 0, hintedCells: [], status: "ready", createdAt: Date.now() };
  await redis.set(key(`session:${id}`), session, { ex: 3600 });
  await recordDailyPlay(userId).catch(error => console.warn("[CROSSWORD] Could not update daily play stats:", error.message));
  return session;
}
async function getSession(id) { return id ? redis.get(key(`session:${id}`)) : null; }
function runAnnouncementText(session, totalReward, endingLevel, elapsedSeconds, allLevelsCleared) {
  const levelToShow = allLevelsCleared ? endingLevel : Math.max(1, (session.clearedLevels || []).length);
  return allLevelsCleared
    ? `🎉 <@${session.userId}> completed **Level ${endingLevel} (${elapsedSeconds}s)** Crossword Challenge and earned <:mora:1503931162525962333> \`${totalReward} Mora\`.`
    : `🎉 <@${session.userId}> ended the Crossword Challenge after **Level ${levelToShow} (${elapsedSeconds}s)** and earned <:mora:1503931162525962333> \`${totalReward} Mora\``;
}
async function publishRunFollowup(session, payload, client) {
  const cached = runInteractions.get(String(session.id));
  if (cached && Date.now() < cached.expiresAt && Date.now() < Number(session.interactionExpiresAt || 0)) {
    try {
      await cached.interaction.followUp(payload);
      runInteractions.delete(String(session.id));
      return;
    } catch (error) {
      runInteractions.delete(String(session.id));
      console.warn("[CROSSWORD] Cached interaction follow-up failed; trying its webhook token:", error.message);
    }
  }
  if (session?.applicationId && session?.interactionToken && Date.now() < Number(session.interactionExpiresAt || 0)) {
    const webhook = new WebhookClient({ id: session.applicationId, token: session.interactionToken });
    try { await webhook.send(payload); }
    finally { webhook.destroy(); }
    return;
  }
  const channel = session.sourceChannelId && await client.channels.fetch(session.sourceChannelId).catch(() => null);
  if (!channel?.isTextBased?.()) throw new Error("The crossword follow-up interaction expired and its announcement channel is unavailable.");
  await channel.send(payload);
}
async function publishRunAnnouncement(session, { totalReward, endingLevel, elapsedSeconds, allLevelsCleared }, client) {
  await publishRunFollowup(session, { content: runAnnouncementText(session, totalReward, endingLevel, elapsedSeconds, allLevelsCleared), allowedMentions: { users: [session.userId] } }, client);
}
function publicLevel(layout) {
  const entries = layout.entries;
  const cells = {};
  for (const e of entries) for (let i = 0; i < e.word.length; i++) {
    const row = e.row + (e.direction === "down" ? i : 0), col = e.col + (e.direction === "across" ? i : 0), k = `${row},${col}`;
    cells[k] ||= { row, col, number: null, across: null, down: null };
    cells[k][e.direction] = { index: entries.indexOf(e), offset: i };
  }
  let num = 0;
  for (const cell of Object.values(cells)) {
    const a = entries.findIndex(e => e.row === cell.row && e.col === cell.col && e.direction === "across");
    const d = entries.findIndex(e => e.row === cell.row && e.col === cell.col && e.direction === "down");
    if (a >= 0 || d >= 0) { cell.number = ++num; if (a >= 0) cell.across = { ...cell.across, clue: entries[a].clue }; if (d >= 0) cell.down = { ...cell.down, clue: entries[d].clue }; }
  }
  const gridCells = Object.values(cells);
  const minRow = Math.min(...gridCells.map(cell => cell.row)), minCol = Math.min(...gridCells.map(cell => cell.col));
  const maxRow = Math.max(...gridCells.map(cell => cell.row)), maxCol = Math.max(...gridCells.map(cell => cell.col));
  return { entries: entries.map((e, i) => ({ id: i, number: gridCells.find(c => c.row === e.row && c.col === e.col)?.number, direction: e.direction, clue: e.clue, length: e.word.length, answer: e.word, wordTiles: shuffle([...e.word]), checkHash: crypto.createHash("sha256").update(e.word).digest("hex") })), cells: gridCells, grid: { minRow, minCol, rows: maxRow - minRow + 1, cols: maxCol - minCol + 1 } };
}
function solvedAnswers(layout, solvedWordIds) { return Object.fromEntries((solvedWordIds || []).filter(id => layout?.entries?.[id]).map(id => [id, layout.entries[id].word])); }
function revealedHints(layout, hintedCells, levelIndex) {
  const result = {};
  for (const item of hintedCells || []) {
    const [level, coord] = String(item).split(":"); if (Number(level) !== levelIndex || !coord) continue;
    const [row, col] = coord.split(",").map(Number);
    const entry = layout?.entries?.find(candidate => row >= candidate.row && col >= candidate.col && (candidate.direction === "across" ? row === candidate.row && col < candidate.col + candidate.word.length : col === candidate.col && row < candidate.row + candidate.word.length));
    if (entry) result[`${row},${col}`] = entry.word[entry.direction === "across" ? col - entry.col : row - entry.row];
  }
  return result;
}
async function startAttempt(body) {
  const identity = verify(body.session); if (!identity) return { status: 401, body: { error: "Session expired. Open the crossword from Discord again." } };
  const [saved, event] = await Promise.all([getSession(identity.id), redis.get(key("event"))]);
  if (!saved || saved.userId !== identity.userId || !event?.active) return { status: 403, body: { error: "This crossword session or event is no longer active." } };
  const times = modeTimes(saved), runReward = maxRunReward(saved);
  const ban = await isQuizBanned(redis, identity.userId); if (ban.banned) return { status: 403, body: { error: `You are blocked from Crossword participation: ${ban.reason}` } };
  if (saved.status === "pendingSubmit") return { status: 200, body: { pendingSubmit: true, mode: saved.mode, level: saved.level + 1, levelReward: saved.pendingReward || 0, finished: saved.level + 1 >= times.length, hintsUsed: saved.hintCount || 0, hintCostMora: hintCost(saved), completedReward: Number(saved.rewardQueued) || 0, rewardAvailable: Math.max(0, runReward - (saved.hintCount || 0) * hintCost(saved) - (saved.rewardQueued || 0)) } };
  if (saved.status === "playing" && Date.now() <= saved.levelDeadline) {
    const currentLayout = saved.layouts?.[saved.level];
    return { status: 200, body: { attemptId: saved.id, mode: saved.mode, level: saved.level + 1, timeLimitSeconds: currentLayout.timeLimitSeconds, hintCostMora: hintCost(saved), ...publicLevel(currentLayout), deadline: saved.levelDeadline, solvedWordIds: saved.solvedWordIds || [], solvedAnswers: solvedAnswers(currentLayout, saved.solvedWordIds), revealedHints: revealedHints(currentLayout, saved.hintedCells, saved.level), hintsUsed: saved.hintCount || 0, completedReward: Number(saved.rewardQueued) || 0, rewardAvailable: Math.max(0, runReward - (saved.hintCount || 0) * hintCost(saved) - (saved.rewardQueued || 0)) } };
  }
  if (saved.status === "playing") { saved.status = "failed"; await redis.set(key(`session:${saved.id}`), saved, { ex: 3600 }); return { status: 409, body: { error: "The level timer expired.", timedOut: true } }; }
  if (saved.status === "complete") return { status: 409, body: { error: "This run has ended. Start another run from Discord." } };
  if (saved.status === "failed") saved.status = "ready";
  const layout = saved.layouts?.[saved.level]; if (!layout) return { status: 500, body: { error: "This crossword layout could not be loaded. Start a new run." } };
  const level = publicLevel(layout), now = Date.now();
  saved.status = "playing"; saved.startedAt = now; saved.levelDeadline = now + layout.timeLimitSeconds * 1000;
  await redis.set(key(`session:${saved.id}`), saved, { ex: 3600 });
  log("LEVEL STARTED", { id: identity.userId, username: identity.username }, { level: saved.level + 1 });
  return { status: 200, body: { attemptId: saved.id, mode: saved.mode, level: saved.level + 1, timeLimitSeconds: layout.timeLimitSeconds, hintCostMora: hintCost(saved), ...level, deadline: saved.levelDeadline, solvedWordIds: saved.solvedWordIds || [], solvedAnswers: solvedAnswers(layout, saved.solvedWordIds), revealedHints: revealedHints(layout, saved.hintedCells, saved.level), hintsUsed: saved.hintCount || 0, completedReward: Number(saved.rewardQueued) || 0, rewardAvailable: Math.max(0, runReward - (saved.hintCount || 0) * hintCost(saved) - (saved.rewardQueued || 0)) } };
}
async function retryLevel(body) {
  const identity = verify(body.session); if (!identity) return { status: 401, body: { error: "Session expired." } };
  const [saved, event] = await Promise.all([getSession(identity.id), redis.get(key("event"))]);
  if (!saved || saved.userId !== identity.userId || saved.status !== "failed" || !event?.active) return { status: 409, body: { error: "This crossword cannot be retried now. Start a new one instead." } };
  const ban = await isQuizBanned(redis, identity.userId); if (ban.banned) return { status: 403, body: { error: `You are blocked from Crossword participation: ${ban.reason}` } };
  saved.status = "ready"; saved.levelDeadline = null; saved.startedAt = null; saved.solvedWordIds = [];
  saved.hintedCells = (saved.hintedCells || []).filter(cell => !String(cell).startsWith(`${saved.level}:`));
  await redis.set(key(`session:${saved.id}`), saved, { ex: 3600 });
  return { status: 200, body: { ready: true } };
}
async function resetLevel(body) {
  const identity = verify(body.session); if (!identity) return { status: 401, body: { error: "Session expired." } };
  const saved = await getSession(body.attemptId);
  if (!saved || saved.id !== identity.id || saved.userId !== identity.userId || saved.status !== "playing") return { status: 409, body: { error: "The current crossword cannot be reset now." } };
  const ban = await isQuizBanned(redis, identity.userId); if (ban.banned) return { status: 403, body: { error: `You are blocked from Crossword participation: ${ban.reason}` } };
  if (Date.now() > saved.levelDeadline) { saved.status = "failed"; await redis.set(key(`session:${saved.id}`), saved, { ex: 3600 }); return { status: 400, body: { error: "Time is up. Retry the same crossword or get a new one.", timedOut: true } }; }
  const layout = saved.layouts?.[saved.level]; if (!layout) return { status: 404, body: { error: "The current crossword could not be loaded." } };
  saved.solvedWordIds = [];
  saved.hintedCells = (saved.hintedCells || []).filter(cell => !String(cell).startsWith(`${saved.level}:`));
  await redis.set(key(`session:${saved.id}`), saved, { ex: 3600 });
  return { status: 200, body: { attemptId: saved.id, mode: saved.mode, level: saved.level + 1, timeLimitSeconds: layout.timeLimitSeconds, hintCostMora: hintCost(saved), ...publicLevel(layout), deadline: saved.levelDeadline, solvedWordIds: [], solvedAnswers: {}, revealedHints: {}, hintsUsed: saved.hintCount || 0, completedReward: Number(saved.rewardQueued) || 0, rewardAvailable: Math.max(0, maxRunReward(saved) - (saved.hintCount || 0) * hintCost(saved) - (saved.rewardQueued || 0)) } };
}
async function queueCrosswordRunPayment({ client, saved, totalReward, endingLevel, allLevelsCleared, now }) {
  if (totalReward <= 0) return { reward: 0, transactionId: null };
  const paymentKey = key(`run-payment:${saved.id}:${saved.runNo || 0}`);
  const existing = await redis.get(paymentKey);
  if (existing?.transactionId) return existing;
  const { createPaymentTransaction } = require("../paymentSystem/paymentService");
  const transaction = await createPaymentTransaction({ client, winnerId: saved.userId, displayName: saved.username, username: saved.username, eventName: "World Crossword Challenge", eventType: "Crossword Challenge", reward: totalReward, sourceChannelId: saved.sourceChannelId, transactionId: `CROSSWORD-${saved.id.slice(0, 8)}-${saved.runNo || 0}-FINAL` });
  const payment = { transactionId: transaction.transactionId, userId: saved.userId, reward: totalReward, level: endingLevel, allLevelsCleared, createdAt: now };
  await redis.set(paymentKey, payment, { ex: 315360000 });
  for (const level of saved.clearedLevels || []) {
    const claimKey = key(`claim:${saved.id}:${saved.runNo || 0}:${level}`);
    const claim = await redis.get(claimKey);
    if (claim) await redis.set(claimKey, { ...claim, paymentStatus: "queued", paymentTransactionId: transaction.transactionId }, { ex: 315360000 });
  }
  return payment;
}
async function completeLevel(body, client) {
  const identity = verify(body.session); if (!identity) return { status: 401, body: { error: "Session expired." } };
  const saved = await getSession(body.attemptId);
  if (!saved || saved.id !== identity.id || saved.userId !== identity.userId || saved.status !== "playing") return { status: 404, body: { error: "No active crossword level was found." } };
  const ban = await isQuizBanned(redis, identity.userId); if (ban.banned) return { status: 403, body: { error: `You are blocked from Crossword participation: ${ban.reason}` } };
  const now = Date.now();
  if (now > saved.levelDeadline) { saved.status = "failed"; await redis.set(key(`session:${saved.id}`), saved, { ex: 3600 }); log("LEVEL EXPIRED/REJECTED", identity, { level: saved.level + 1 }); return { status: 400, body: { error: "The level timer expired. This run is over; retry or start a new crossword.", timedOut: true } }; }
  const currentLayout = saved.layouts?.[saved.level];
  const wordId = Number(body.wordId), entry = currentLayout?.entries?.[wordId];
  if (!Number.isInteger(wordId) || !entry) return { status: 400, body: { error: "Choose a valid word to submit." } };
  const alreadySolved = new Set(saved.solvedWordIds || []);
  if (alreadySolved.has(wordId)) return { status: 200, body: { wordCorrect: true, alreadySolved: true, wordId, solvedWordIds: [...alreadySolved], levelComplete: alreadySolved.size >= currentLayout.entries.length } };
  const answer = String(body.answer || "").replace(/[^a-z]/gi, "").toUpperCase();
  if (answer !== entry.word) return { status: 200, body: { wordCorrect: false, wordId } };
  alreadySolved.add(wordId); saved.solvedWordIds = [...alreadySolved];
  if (alreadySolved.size < currentLayout.entries.length) {
    await redis.set(key(`session:${saved.id}`), saved, { ex: 3600 });
    log("WORD SOLVED", identity, { level: saved.level + 1, wordId });
    return { status: 200, body: { wordCorrect: true, wordId, solvedWordIds: saved.solvedWordIds, levelComplete: false } };
  }
  const times = modeTimes(saved), runReward = maxRunReward(saved), levelNumber = saved.level + 1, grossReward = levelReward(saved), costPerHint = hintCost(saved), hintDebtCost = Math.min(grossReward, Number(saved.hintDebt) || 0), reward = grossReward - hintDebtCost;
  const claimId = `${saved.id}:${saved.runNo || 0}:${levelNumber}`, claimKey = key(`claim:${claimId}`);
  const claimed = await redis.set(claimKey, { userId: saved.userId, username: saved.username, level: levelNumber, reward, grossReward, hintCost: hintDebtCost, claimedAt: now, status: reward ? "pending" : "deducted" }, { ex: 315360000, nx: true });
  if (!claimed) return { status: 409, body: { error: "This level reward was already recorded. Refresh the crossword to continue." } };
  saved.hintDebt = Math.max(0, (Number(saved.hintDebt) || 0) - grossReward);
  saved.rewardQueued = (Number(saved.rewardQueued) || 0) + reward;
  const levelElapsedSeconds = Math.max(0, Math.floor((now - Number(saved.startedAt || now)) / 1000));
  saved.runElapsedSeconds = (Number(saved.runElapsedSeconds) || 0) + levelElapsedSeconds;
  saved.clearedLevels = [...(saved.clearedLevels || []), levelNumber]; saved.pendingReward = reward; saved.pendingHintCost = hintDebtCost;
  const finished = levelNumber >= times.length; saved.status = "pendingSubmit"; saved.clearedAt = now;
  await redis.set(key(`session:${saved.id}`), saved, { ex: 3600 });
  log("LEVEL CLEARED", identity, { level: levelNumber, reward, finished });
  return { status: 200, body: { wordCorrect: true, wordId, solvedWordIds: saved.solvedWordIds, levelComplete: true, pendingSubmit: true, cleared: true, level: levelNumber, reward, hintCost: hintDebtCost, finished, levelElapsedSeconds, totalElapsedSeconds: saved.runElapsedSeconds, totalReward: Math.max(0, runReward - (Number(saved.hintCount) || 0) * costPerHint) } };
}
async function submitLevel(body, client) {
  const identity = verify(body.session); if (!identity) return { status: 401, body: { error: "Session expired." } };
  const saved = await getSession(body.attemptId);
  if (!saved || saved.id !== identity.id || saved.userId !== identity.userId || saved.status !== "pendingSubmit") return { status: 409, body: { error: "There is no cleared level waiting to advance." } };
  const ban = await isQuizBanned(redis, identity.userId); if (ban.banned) return { status: 403, body: { error: `You are blocked from Crossword participation: ${ban.reason}` } };
  const levelNumber = saved.level + 1, finished = levelNumber >= modeTimes(saved).length;
  saved.solvedWordIds = []; saved.pendingReward = 0; saved.pendingHintCost = 0;
  if (!finished) saved.level++;
  // The final cleared level remains endable so Submit and End can publish the only public announcement.
  saved.status = finished ? "pendingSubmit" : "ready"; saved.submittedAt = Date.now();
  await redis.set(key(`session:${saved.id}`), saved, { ex: 3600 });
  return { status: 200, body: { submitted: true, finished, level: levelNumber, totalReward: Number(saved.rewardQueued) || 0 } };
}
async function finishRun(body, client) {
  const identity = verify(body.session); if (!identity) return { status: 401, body: { error: "Session expired." } };
  const saved = await getSession(body.attemptId);
  if (!saved || saved.id !== identity.id || saved.userId !== identity.userId) return { status: 409, body: { error: "This run cannot be ended from its current state." } };
  const ban = await isQuizBanned(redis, identity.userId); if (ban.banned) return { status: 403, body: { error: `You are blocked from Crossword participation: ${ban.reason}` } };
  const finishResultKey = key(`run-finish:${saved.id}:${saved.runNo || 0}`), priorResult = await redis.get(finishResultKey);
  if (priorResult?.finished) {
    if (saved.mode === "reward" && !priorResult.learntWord) {
      saved.learntWord ||= await getUniqueLearntWord(saved);
      priorResult.learntWord = saved.learntWord || null;
      await redis.set(key(`session:${saved.id}`), saved, { ex: 3600 });
      await redis.set(finishResultKey, priorResult, { ex: 315360000 });
    }
    if ((saved.clearedLevels || []).length > 0 && saved.finishedAt && priorResult.transactionId) await goldenTicketLoyalty.recordCompletion({ event: "crossword", userId: saved.userId, completionId: `${saved.id}:${saved.runNo || 0}`, completedAt: saved.finishedAt, reward: priorResult.totalReward, transactionId: priorResult.transactionId });
    return { status: 200, body: priorResult };
  }
  if (!["playing", "ready", "pendingSubmit"].includes(saved.status)) return { status: 409, body: { error: "This run cannot be ended from its current state." } };
  if (saved.status === "playing" && Date.now() > saved.levelDeadline) { saved.status = "failed"; await redis.set(key(`session:${saved.id}`), saved, { ex: 3600 }); return { status: 400, body: { error: "Time is up. Retry the same crossword or get a new one.", timedOut: true } }; }
  if (saved.mode === "practice") { saved.status = "complete"; saved.finishedAt = Date.now(); const result = { finished: true, practice: true, totalReward: 0, level: saved.level + 1 }; await redis.set(key(`session:${saved.id}`), saved, { ex: 3600 }); await redis.set(finishResultKey, result, { ex: 315360000 }); return { status: 200, body: result }; }
  const announcementKey = key(`early-announcement:${saved.id}:${saved.runNo || 0}`);
  const claimed = await redis.set(announcementKey, { userId: saved.userId, level: saved.level + 1, submittedAt: Date.now() }, { ex: 315360000, nx: true });
  if (!claimed) return { status: 409, body: { error: "This run was already submitted." } };
  const totalReward = Number(saved.rewardQueued) || 0, endingLevel = saved.level + 1;
  const allLevelsCleared = (saved.clearedLevels || []).length >= modeTimes(saved).length;
  const elapsedSeconds = Math.max(1, (Number(saved.runElapsedSeconds) || 0) + (saved.status === "playing" && saved.startedAt ? Math.max(0, Math.floor((Date.now() - Number(saved.startedAt)) / 1000)) : 0));
  try {
    if (saved.mode === "reward" && !saved.learntWord) saved.learntWord = await getUniqueLearntWord(saved);
    await redis.set(key(`session:${saved.id}`), saved, { ex: 3600 });
    const payment = await queueCrosswordRunPayment({ client, saved, totalReward, endingLevel, allLevelsCleared, now: Date.now() });
    const publicAnnouncementKey = key(`public-announcement:${saved.id}:${saved.runNo || 0}`);
    if (!await redis.get(publicAnnouncementKey)) {
      await publishRunAnnouncement(saved, { totalReward, endingLevel, elapsedSeconds, allLevelsCleared }, client);
      await redis.set(publicAnnouncementKey, { userId: saved.userId, postedAt: Date.now() }, { ex: 315360000 });
    }
    saved.status = "complete"; saved.finishedEarly = true; saved.finishedAt = Date.now(); saved.finalAnnouncement = runAnnouncementText(saved, totalReward, endingLevel, elapsedSeconds, allLevelsCleared); saved.announcementRunNo = saved.runNo || 0; saved.publicAnnouncementSent = true;
    await redis.set(key(`session:${saved.id}`), saved, { ex: 3600 });
    try { await saveLeaderboardResult(saved, (saved.clearedLevels || []).length, Number(saved.runElapsedSeconds) || 0); }
    catch (leaderboardError) { console.warn("[CROSSWORD] Could not update leaderboard:", leaderboardError.message); }
    try { await recordDailyMora(saved, totalReward, payment.createdAt || Date.now()); }
    catch (statsError) { console.warn("[CROSSWORD] Could not update daily reward stats:", statsError.message); }
    const result = { finished: true, totalReward, level: endingLevel, elapsedSeconds, paymentQueued: true, transactionId: payment.transactionId || null, learntWord: saved.learntWord || null };
    await redis.set(finishResultKey, result, { ex: 315360000 });
    if ((saved.clearedLevels || []).length > 0) await goldenTicketLoyalty.recordCompletion({ event: "crossword", userId: saved.userId, completionId: `${saved.id}:${saved.runNo || 0}`, completedAt: saved.finishedAt, reward: totalReward, transactionId: payment.transactionId });
    return { status: 200, body: result };
  } catch (error) {
    await redis.del(announcementKey).catch(() => { });
    console.error("[CROSSWORD] Submit and End follow-up failed:", error.message);
    return { status: 502, body: { error: "Could not submit the reward and announcement. Please try again." } };
  }
}
async function requestHint(body) {
  const identity = verify(body.session); if (!identity) return { status: 401, body: { error: "Session expired." } };
  const currentSession = await getSession(identity.id);
  if (!currentSession || currentSession.userId !== identity.userId) return { status: 404, body: { error: "No active crossword level was found." } };
  const costPerHint = hintCost(currentSession), runReward = maxRunReward(currentSession);
  const script = `
    local banRaw = redis.call('GET', KEYS[2]);
    if banRaw then
      local ok, ban = pcall(cjson.decode, banRaw);
      if not ok or type(ban) ~= 'table' then ban = {} end;
      local created = tonumber(ban.createdAt); local duration = tonumber(ban.durationMinutes);
      if created and duration and duration > 0 then
        if created + duration * 60000 > tonumber(ARGV[3]) then return cjson.encode({status=403, error='You are blocked from Crossword participation: ' .. tostring(ban.reason or 'No reason provided.')}) end;
        redis.call('DEL', KEYS[2]);
      else
        local ttl = redis.call('TTL', KEYS[2]);
        if ttl > 0 or ttl == -1 then return cjson.encode({status=403, error='You are blocked from Crossword participation: ' .. tostring(ban.reason or 'No reason provided.')}) end;
      end;
    end;
    local raw = redis.call('GET', KEYS[1]);
    if not raw then return cjson.encode({status=404, error='No active crossword level was found.'}) end;
    local s = cjson.decode(raw);
    if s.id ~= ARGV[1] or s.userId ~= ARGV[2] or s.status ~= 'playing' then return cjson.encode({status=404, error='No active crossword level was found.'}) end;
    if tonumber(s.levelDeadline or 0) < tonumber(ARGV[3]) then return cjson.encode({status=400, error='The level timer expired.'}) end;
    local layout = s.layouts[tonumber(s.level) + 1];
    if not layout then return cjson.encode({status=409, error='This crossword level is unavailable.'}) end;
    local candidates = {}; local candidateMap = {}; local hinted = s.hintedCells or {};
    for _, entry in ipairs(layout.entries) do
      for i = 0, string.len(entry.word) - 1 do
        local row = tonumber(entry.row) + (entry.direction == 'down' and i or 0);
        local col = tonumber(entry.col) + (entry.direction == 'across' and i or 0);
        local coord = tostring(s.level) .. ':' .. tostring(row) .. ',' .. tostring(col);
        if not candidateMap[coord] then
          candidateMap[coord] = true;
          local already = false;
          for _, old in ipairs(hinted) do if old == coord then already = true; break end end;
          if not already then table.insert(candidates, {row=row, col=col, letter=string.sub(entry.word, i + 1, i + 1), coord=coord}) end;
        end;
      end;
    end;
    if #candidates == 0 then return cjson.encode({status=409, error='Every square has already received a hint.'}) end;
    local requested = tostring(s.level) .. ':' .. ARGV[4] .. ',' .. ARGV[5];
    local chosen = nil;
    for _, cell in ipairs(candidates) do if cell.coord == requested then chosen = cell; break end end;
    if not chosen then chosen = candidates[(tonumber(ARGV[6]) % #candidates) + 1] end;
    table.insert(hinted, chosen.coord); s.hintedCells = hinted;
    local hintCost = tonumber(ARGV[7]);
    s.hintCount = tonumber(s.hintCount or 0) + 1; s.hintDebt = tonumber(s.hintDebt or 0) + hintCost;
    redis.call('SET', KEYS[1], cjson.encode(s), 'EX', 3600);
    return cjson.encode({status=200, row=chosen.row, col=chosen.col, letter=chosen.letter, cost=hintCost, hintsUsed=s.hintCount, rewardAvailable=math.max(0, tonumber(ARGV[8]) - s.hintCount * hintCost - tonumber(s.rewardQueued or 0))});
  `;
  const rawResult = await redis.eval(script, [key(`session:${identity.id}`), `wac:quiz:ban:${identity.userId}`], [identity.id, identity.userId, String(Date.now()), String(Number.isInteger(Number(body.row)) ? Number(body.row) : -1), String(Number.isInteger(Number(body.col)) ? Number(body.col) : -1), String(crypto.randomInt(0, 1_000_000)), String(costPerHint), String(runReward)]);
  const result = typeof rawResult === "string" ? JSON.parse(rawResult) : rawResult;
  if (Number(result.status) !== 200) return { status: Number(result.status) || 500, body: { error: result.error || "Could not reveal a hint." } };
  log("HINT USED", identity, { hintCount: result.hintsUsed, cost: costPerHint, row: result.row, col: result.col, revealedLetter: result.letter });
  return { status: 200, body: result };
}
async function abandon(body) {
  const identity = verify(body.session); if (!identity) return { status: 401, body: { error: "Session expired." } };
  const saved = await getSession(body.attemptId);
  if (!saved || saved.userId !== identity.userId) return { status: 404, body: { error: "Session not found." } };
  if (saved.status === "playing") { saved.status = "failed"; await redis.set(key(`session:${saved.id}`), saved, { ex: 3600 }); }
  return { status: 200, body: { abandoned: true } };
}
async function newRun(body) {
  const identity = verify(body.session); if (!identity) return { status: 401, body: { error: "Session expired." } };
  const [saved, event] = await Promise.all([getSession(identity.id), redis.get(key("event"))]);
  if (!saved || saved.userId !== identity.userId || !["complete", "failed"].includes(saved.status) || !event?.active) return { status: 409, body: { error: "Finish or time out this crossword while the event is active before starting another." } };
  const ban = await isQuizBanned(redis, identity.userId); if (ban.banned) return { status: 403, body: { error: `You are blocked from Crossword participation: ${ban.reason}` } };
  const cooldownSeconds = cooldownFor(saved.mode), cooldownKey = key(`mode-cooldown:${saved.mode || "reward"}:${identity.userId}`);
  if (cooldownSeconds > 0) { const ttl = await redis.ttl(cooldownKey); if (ttl > 0) return { status: 429, body: { error: `Reward Mode is on cooldown. Try again in ${Math.ceil(ttl / 60)} minutes, or start Practice Mode.` } }; await redis.set(cooldownKey, "1", { ex: cooldownSeconds }); }
  saved.runNo = (Number(saved.runNo) || 0) + 1; saved.level = 0; saved.layouts = saved.mode === "reward" ? await generateRewardLayoutsForUser(saved.userId) : await generateRunLayouts(saved.mode || "practice"); saved.solvedWordIds = [];
  saved.hintDebt = 0; saved.hintCount = 0; saved.rewardQueued = 0; saved.runElapsedSeconds = 0; saved.hintedCells = []; saved.clearedLevels = []; saved.status = "ready"; saved.createdAt = Date.now();
  await redis.set(key(`session:${saved.id}`), saved, { ex: 3600 });
  return { status: 200, body: { ready: true } };
}
function page(sessionToken) {
  const session = verify(sessionToken);
  if (!session) return null;
  return fs.readFileSync(path.join(__dirname, "crossword.html"), "utf8")
    .replace("__SESSION_JSON__", JSON.stringify(sessionToken))
    .replace("__ATTEMPT_JSON__", JSON.stringify(session.id));
}
async function handleButton(interaction) {
  if (!interaction.isButton()) return false;
  if (interaction.customId.startsWith(CONTINUE)) { await interaction.deferUpdate(); return true; }
  if (interaction.customId === LEADERBOARD) {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const image = await crosswordLeaderboardImage(interaction.client);
    await interaction.editReply({ content: "World Crossword Challenge · Leaderboard", files: [new AttachmentBuilder(image, { name: "crossword-leaderboard.png" })] });
    return true;
  }
  if (interaction.customId !== PANEL && interaction.customId !== REWARD_MODE && interaction.customId !== PRACTICE_MODE && !interaction.customId.startsWith(LINK)) return false;
  if ([PANEL, REWARD_MODE, PRACTICE_MODE].includes(interaction.customId)) {
    const ban = await isQuizBanned(redis, interaction.user.id); if (ban.banned) { await interaction.reply({ embeds: [createBanNoticeEmbed(ban, "Crossword Challenge")], flags: MessageFlags.Ephemeral }); return true; }
    const event = await redis.get(key("event")); if (!event?.active) { await interaction.reply({ content: "The Crossword Challenge is not active right now.", flags: MessageFlags.Ephemeral }); return true; }
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    let mode = interaction.customId === PRACTICE_MODE ? "practice" : "reward";
    const rotationPractice = mode === "reward" && !(await eventRotation.isRewardActive("crossword"));
    if (rotationPractice) mode = "practice";
    const cooldownSeconds = cooldownFor(mode, false);
    const cooldownKey = key(`mode-cooldown:${mode}:${interaction.user.id}`);
    const launchKey = key(`mode-launch:${mode}:${interaction.user.id}`);
    if (cooldownSeconds > 0) {
      const ttl = await redis.ttl(cooldownKey);
      if (ttl > 0) {
        const embed = new EmbedBuilder().setColor(0xE8B85D).setTitle("⏳ Reward Mode cooldown").setDescription(`You can play Reward Mode again <t:${Math.ceil(Date.now() / 1000) + ttl}:R>. Practice Mode is available now.`);
        await interaction.editReply({ embeds: [embed], components: [new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId(PRACTICE_MODE).setLabel("Play Practice Mode").setStyle(ButtonStyle.Primary))] });
        return true;
      }
    }
    const launch = await redis.set(launchKey, "1", { ex: 180, nx: true });
    if (!launch) { await interaction.editReply("A crossword is already being prepared for you. Please wait a moment."); return true; }
    try {
      const session = await createSession(interaction, mode);
      if (cooldownSeconds > 0) await redis.set(cooldownKey, "1", { ex: cooldownFor(mode) });
      const readyEmbed = new EmbedBuilder().setColor(0x5865F2).setTitle(rotationPractice ? "Crossword is off Rotation" : "🔠 Your crossword is ready").setDescription(mode === "reward" ? `Solve the crossword to earn up to **${maxRunReward(session)} Mora**. Hints cost **${hintCost(session)} Mora** each.` : rotationPractice ? await eventRotation.notice("crossword") : "Practice mode is active. Solve with no Mora rewards or hint costs.");
      await interaction.editReply({ content: "", embeds: [readyEmbed], components: [new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId(`${LINK}${session.id}`).setLabel("Create Crossword Challenge").setStyle(ButtonStyle.Primary))] });
    } catch (error) { log("SESSION SETUP FAILED", interaction.user, { reason: error.message }); await interaction.editReply("Could not prepare this crossword. Please try again.").catch(() => { }); }
    finally { await redis.del(launchKey).catch(() => { }); }
    return true;
  }
  const id = interaction.customId.slice(LINK.length); const session = await getSession(id);
  if (!session || session.userId !== interaction.user.id) { await interaction.reply({ content: "This crossword session expired. Start again from the event panel.", flags: MessageFlags.Ephemeral }); return true; }
  await interaction.deferUpdate();
  session.applicationId = interaction.applicationId;
  session.interactionToken = interaction.token;
  session.interactionExpiresAt = (interaction.createdTimestamp || Date.now()) + 14 * 60 * 1000;
  await redis.set(key(`session:${session.id}`), session, { ex: 3600 });
  rememberRunInteraction(session.id, interaction);
  await interaction.editReply({ components: [new ActionRowBuilder().addComponents(new ButtonBuilder().setLabel("Open Crossword").setStyle(ButtonStyle.Link).setURL(`${baseUrl()}/crossword?session=${encodeURIComponent(sign(interaction.user.id, interaction.user.username, session.id))}`))] });
  return true;
}
async function command(interaction) {
  const action = interaction.options.getString("action", true);
  if (action === "panel") return interaction.editReply(panel());
  if (action === "start") { const current = await redis.get(key("event")); if (current?.active) return interaction.editReply("The Crossword Challenge is already active."); await redis.set(key("event"), { active: true, startedAt: Date.now(), startedBy: interaction.user.id }); log("EVENT STARTED", interaction.user); return interaction.editReply(panel()); }
  if (action === "end") { await redis.set(key("event"), { active: false, endedAt: Date.now(), endedBy: interaction.user.id }); log("EVENT ENDED", interaction.user); return interaction.editReply("Crossword Challenge ended."); }
  if (action === "clearcooldown") {
    const user = interaction.options.getUser("user");
    if (!user) return interaction.editReply("Select a user whose Reward Mode cooldown you want to clear.");
    const cleared = Number(await redis.del(key(`mode-cooldown:reward:${user.id}`))) > 0;
    return interaction.editReply(cleared ? `Cleared Reward Mode cooldown for <@${user.id}>.` : `<@${user.id}> has no active Reward Mode cooldown.`);
  }
  if (action === "listcooldowns") {
    const cooldowns = await getActiveRewardCooldowns();
    if (!cooldowns.length) return interaction.editReply("There are no active Crossword Reward Mode cooldowns.");
    const lines = await Promise.all(cooldowns.map(async ({ userId, ttl }) => {
      const hours = Math.floor(ttl / 3600), minutes = Math.floor((ttl % 3600) / 60);
      const user = await interaction.client.users.fetch(String(userId)).catch(() => null);
      const name = user?.globalName || user?.username || `Unknown user (${userId})`;
      return `• **${name}** — ${hours}h ${minutes}m remaining`;
    }));
    const pages = [];
    let page = `**Active Crossword Reward Mode cooldowns (${cooldowns.length})**\n`;
    for (const line of lines) {
      if (page.length + line.length + 1 > 1800) { pages.push(page); page = ""; }
      page += `${line}\n`;
    }
    if (page) pages.push(page);
    await interaction.editReply({ content: pages[0], allowedMentions: { parse: [] } });
    for (const content of pages.slice(1)) {
      await interaction.followUp({ content, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
    }
    return;
  }
  if (action === "statistics") { const ids = await redis.keys(key("claim:*")); const claims = await Promise.all(ids.map(id => redis.get(id))); const valid = claims.filter(Boolean); return interaction.editReply(`**Crossword Challenge statistics**\nLevels cleared: **${valid.length}**\nMora awarded: **${valid.reduce((sum, c) => sum + Number(c.reward || 0), 0)}**`); }
  if (action === "search") {
    const query = (interaction.options.getString("query") || "").trim().toLowerCase();
    if (!query) return interaction.editReply("Provide a Discord user ID or username for Search.");
    const ids = await redis.keys(key("claim:*"));
    const claims = (await Promise.all(ids.map(id => redis.get(id)))).filter(Boolean)
      .filter(claim => String(claim.userId) === query || String(claim.username || "").toLowerCase().includes(query))
      .slice(-15).reverse();
    return interaction.editReply(claims.length
      ? claims.map(c => `**${c.username || c.userId}** | Level ${c.level} | ${c.reward} Mora | <t:${Math.floor(c.claimedAt / 1000)}:R>`).join("\n")
      : `No Crossword Challenge rewards found for **${query}**.`);
  }
}
function isAdmin(userId) { return hasCommandAccess("puzzle", userId); }
module.exports = { panel, command, isAdmin, handleButton, verify, page, startAttempt, completeLevel, submitLevel, finishRun, resetLevel, requestHint, abandon, retryLevel, newRun, generateRunLayouts, randomizeActiveRewardCooldowns, clearRewardCooldownsUnder12Hours };
