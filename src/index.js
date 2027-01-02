// WAC-QuizBot - index.js

// ==============================
// USERS WHO CAN ACCESS COMMANDS
// ==============================
// ==============================
// BOSS MODE
// ==============================
const {
    handleBossCommand,
    handleBossButton,
} = require("../src/services/boss/boss.js");
// ==============================
// BLOCKED QUIZ USERS
// ==============================
const BLOCKED_QUIZ_USERS = new Set([]);
const {
    handleBanCommand,
    isQuizBanned,
} = require("./services/Utils/quizBan");
const {
    handleKahootCommand,
    handleKahootInteraction,
} = require("./services/kahoot/kahoot");
const {
    handlePaymentButton,
    createPaymentTransaction,
    paymentCommand,
    handlePaymentCommand,
} = require("./services/paymentSystem/paymentService");
const { handleEconomyCommand } = require("./services/Utils/economy");
const { handleAccessCommand } = require("./services/commandAccess/accessCommand");
const { hasCommandAccess, readPermissions } = require("./services/commandAccess/commandPermissions");
const goldenTicket = require("./services/goldenTicket/goldenTicketLoyalty");
const ticketCooldown = require("./services/goldenTicket/ticketCooldown");
const participationReward = require("./services/participationReward/participationReward");
const worldBattle = require("./services/worldBattle/worldBattle");
const evaluateWinners = require("./services/Utils/evaluateWinners");

require("dotenv").config();
const { Redis } = require("@upstash/redis");

const redis = new Redis({
    url: process.env.UPSTASH_REDIS_REST_URL,
    token: process.env.UPSTASH_REDIS_REST_TOKEN,
});
const {
    LEADERBOARD_BUTTON_ID,
    handleLeaderboardButton,
} = require("./services/leaderboard/leaderboard");
// ==========================================
// QUIZ BAN RESPONSE EMBED
// ==========================================
function createQuizBanNoticeEmbed(ban, eventLabel = "quiz") {
    // Redis TTL is returned as whole seconds and starts counting immediately.
    // Round up to the next minute so a newly applied 10-year ban still reads
    // as 10 years instead of 9 years, 364 days, 23 hours, 59 minutes.
    const ttlSeconds = Math.max(0, Number(ban.ttl) || 0);
    const totalSeconds = Math.ceil(ttlSeconds / 60) * 60;
    const units = [
        ["year", 365 * 24 * 60 * 60],
        ["month", 30 * 24 * 60 * 60],
        ["day", 24 * 60 * 60],
        ["hour", 60 * 60],
        ["minute", 60],
        ["second", 1],
    ];
    let remainder = totalSeconds;
    const timeRemaining = units
        .map(([unit, size]) => {
            const amount = Math.floor(remainder / size);
            remainder %= size;
            return amount ? `${amount} ${unit}${amount === 1 ? "" : "s"}` : null;
        })
        .filter(Boolean)
        .join(" ") || "0 seconds";

    return new EmbedBuilder()
        .setColor(0xE74C3C)
        .setTitle("🚫 Participation Restricted")
        .setDescription(
            `You are temporarily blocked from participating in the **${eventLabel}**.`
        )
        .addFields(
            {
                name: "⏳ Time Remaining",
                value: `**${timeRemaining}**`,
                inline: true,
            },
            {
                name: "📝 Ban Reason",
                value: ban.reason || "No reason provided.",
                inline: false,
            }
        )
        .setFooter({ text: "World Adventure Club • Quiz Moderation" })
        .setTimestamp();
}
const http = require("http");
const worldPuzzle = require("./services/worldPuzzle/worldPuzzle");
const eventRotation = require("./services/Utils/eventRotation");
const crossword = require("./services/crossword/crossword");
const concentration = require("./services/concentration/concentration");
const flipAndMatch = require("./services/flipAndMatch/flipAndMatch");
const weekly = require("./services/weekly/weekly");

const PORT = process.env.PORT || 3000;

http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
    const sendJson = (status, body) => { res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store, no-cache, must-revalidate, private", "pragma": "no-cache", "expires": "0", "access-control-allow-origin": "*" }); res.end(JSON.stringify(body)); };
    if (req.method === "OPTIONS" && url.pathname.startsWith("/api/world-puzzle/")) {
        res.writeHead(204, { "access-control-allow-origin": "*", "access-control-allow-methods": "POST, OPTIONS", "access-control-allow-headers": "content-type" }); res.end(); return;
    }
    if (req.method === "OPTIONS" && url.pathname.startsWith("/api/crossword/")) {
        res.writeHead(204, { "access-control-allow-origin": "*", "access-control-allow-methods": "POST, OPTIONS", "access-control-allow-headers": "content-type" }); res.end(); return;
    }
    if (req.method === "OPTIONS" && url.pathname.startsWith("/api/concentration/")) {
        res.writeHead(204, { "access-control-allow-origin": "*", "access-control-allow-methods": "POST, OPTIONS", "access-control-allow-headers": "content-type" }); res.end(); return;
    }
    if (req.method === "OPTIONS" && url.pathname.startsWith("/api/weekly/")) {
        res.writeHead(204, { "access-control-allow-origin": "*", "access-control-allow-methods": "GET, POST, OPTIONS", "access-control-allow-headers": "content-type" }); res.end(); return;
    }
    if (req.method === "GET" && url.pathname === "/weekly") {
        const html = weekly.page();
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }); res.end(html); return;
    }
    if (req.method === "GET" && url.pathname === "/api/weekly/state") {
        try {
            const result = await weekly.getWebState(
                url.searchParams.get("session") || "",
                url.searchParams.get("start") === "1"
            );
            sendJson(result.status, result.body);
        } catch (error) {
            console.error("[WEEKLY] State request failed:", error);
            sendJson(500, { error: "World Quiz service is temporarily unavailable." });
        }
        return;
    }
    if (req.method === "POST" && ["/api/weekly/answer", "/api/weekly/timeout"].includes(url.pathname)) {
        let raw = ""; req.on("data", chunk => { raw += chunk; if (raw.length > 10000) req.destroy(); });
        req.on("end", async () => {
            try {
                const body = JSON.parse(raw || "{}");
                const result = url.pathname.endsWith("/timeout")
                    ? await weekly.submitWebTimeout(body)
                    : await weekly.submitWebAnswer(body);
                sendJson(result.status, result.body);
            } catch (error) {
                console.error("[WEEKLY] HTTP request failed:", error);
                sendJson(500, { error: "World Quiz service is temporarily unavailable." });
            }
        });
        return;
    }
    if (req.method === "GET" && url.pathname === "/concentration") {
        const html = await concentration.page(url.searchParams.get("session") || "");
        if (!html) { res.writeHead(401, { "content-type": "text/plain; charset=utf-8" }); res.end("Open this challenge from the private Discord panel."); return; }
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" }); res.end(html); return;
    }
    if (req.method === "GET" && url.pathname === "/flip-and-match") {
        const html = await flipAndMatch.page(url.searchParams.get("session") || "");
        if (!html) { res.writeHead(410, { "content-type": "text/plain; charset=utf-8" }); res.end("Your session expired. Please click Start again in Discord and create a new challenge to play."); return; }
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store, no-cache, must-revalidate, private", "pragma": "no-cache", "expires": "0", "x-content-type-options": "nosniff", "referrer-policy": "strict-origin-when-cross-origin" }); res.end(html); return;
    }
    if (req.method === "GET" && url.pathname === "/crossword") {
        const html = crossword.page(url.searchParams.get("session") || "");
        if (!html) { res.writeHead(401, { "content-type": "text/plain; charset=utf-8" }); res.end("Open this crossword from the Discord event panel."); return; }
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" }); res.end(html); return;
    }
    if (req.method === "GET" && url.pathname === "/puzzle") {
        const session = url.searchParams.get("session") || "";
        if (!worldPuzzle.isSessionValid(session)) { res.writeHead(401, { "content-type": "text/plain; charset=utf-8" }); res.end("Open this puzzle from the Discord Solve button."); return; }
        worldPuzzle.logPageOpened(session);
        const html = worldPuzzle.makePuzzleHtml(session, await worldPuzzle.getPuzzlePool());
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" }); res.end(html); return;
    }
    if (req.method === "GET" && url.pathname === "/api/world-puzzle/history") {
        try {
            const result = await worldPuzzle.getAttemptHistory(
                url.searchParams.get("session") || "",
                url.searchParams.get("view") || "my-recent",
                url.searchParams.get("difficulty") || "all",
            );
            sendJson(result.status, result.body);
        } catch (error) {
            console.error("🧩 [WORLD PUZZLE] Attempt history request failed:", error);
            sendJson(500, { error: "Attempt history is temporarily unavailable." });
        }
        return;
    }
    if (req.method === "POST" && ["/api/world-puzzle/start", "/api/world-puzzle/ready", "/api/world-puzzle/solve", "/api/world-puzzle/abandon"].includes(url.pathname)) {
        let raw = ""; req.on("data", chunk => { raw += chunk; if (raw.length > 10000) req.destroy(); });
        req.on("end", async () => {
            try {
                const body = JSON.parse(raw || "{}");
                const result = url.pathname.endsWith("/start")
                    ? await worldPuzzle.startAttempt(body, await worldPuzzle.getPuzzlePool())
                    : url.pathname.endsWith("/ready")
                        ? await worldPuzzle.markAttemptReady(body)
                    : url.pathname.endsWith("/abandon")
                        ? await worldPuzzle.abandonAttempt(body)
                        : await worldPuzzle.completeAttempt(body);
                sendJson(result.status, result.body);
            }
            catch (error) { console.error("🧩 [WORLD PUZZLE] HTTP request failed:", error); sendJson(500, { error: "Puzzle service is temporarily unavailable." }); }
        }); return;
    }
    if (req.method === "POST" && ["/api/crossword/start", "/api/crossword/solve", "/api/crossword/submit", "/api/crossword/finish", "/api/crossword/reset", "/api/crossword/hint", "/api/crossword/abandon", "/api/crossword/new", "/api/crossword/retry"].includes(url.pathname)) {
        let raw = ""; req.on("data", chunk => { raw += chunk; if (raw.length > 10000) req.destroy(); });
        req.on("end", async () => {
            try {
                const body = JSON.parse(raw || "{}");
                const result = url.pathname.endsWith("/start") ? await crossword.startAttempt(body)
                    : url.pathname.endsWith("/new") ? await crossword.newRun(body)
                    : url.pathname.endsWith("/retry") ? await crossword.retryLevel(body)
                        : url.pathname.endsWith("/submit") ? await crossword.submitLevel(body, client)
                        : url.pathname.endsWith("/finish") ? await crossword.finishRun(body, client)
                        : url.pathname.endsWith("/reset") ? await crossword.resetLevel(body)
                        : url.pathname.endsWith("/hint") ? await crossword.requestHint(body)
                            : url.pathname.endsWith("/abandon") ? await crossword.abandon(body)
                                : await crossword.completeLevel(body, client);
                sendJson(result.status, result.body);
            } catch (error) { console.error("[CROSSWORD] HTTP request failed:", error); sendJson(500, { error: "Crossword service is temporarily unavailable." }); }
        }); return;
    }
    if (req.method === "POST" && ["/api/concentration/start", "/api/concentration/submit", "/api/concentration/finalize"].includes(url.pathname)) {
        let raw = ""; req.on("data", chunk => { raw += chunk; if (raw.length > 100000) req.destroy(); });
        req.on("end", async () => {
            try {
                const body = JSON.parse(raw || "{}");
                const result = url.pathname.endsWith("/start") ? await concentration.start(body) : url.pathname.endsWith("/finalize") ? await concentration.finalize(body, client) : await concentration.submit(body, client);
                sendJson(result.status, result.body);
            } catch (error) { console.error("[CONCENTRATION] HTTP request failed:", error); sendJson(500, { error: "Concentration Challenge is temporarily unavailable." }); }
        }); return;
    }
    if (req.method === "POST" && ["/api/flip-match/start", "/api/flip-match/begin", "/api/flip-match/reveal", "/api/flip-match/complete", "/api/flip-match/share-fact"].includes(url.pathname)) {
        let raw = ""; req.on("data", chunk => { raw += chunk; if (raw.length > 10000) req.destroy(); });
        req.on("end", async () => {
            try {
                const body = JSON.parse(raw || "{}");
                const result = url.pathname.endsWith("/start") ? await flipAndMatch.startAttempt(body)
                    : url.pathname.endsWith("/begin") ? await flipAndMatch.beginAttempt(body)
                    : url.pathname.endsWith("/reveal") ? await flipAndMatch.revealCard(body)
                        : url.pathname.endsWith("/complete") ? await flipAndMatch.completeAttempt(body)
                            : await flipAndMatch.shareFact(body);
                sendJson(result.status, result.body);
            } catch (error) { console.error("[FLIP & MATCH] HTTP request failed:", error); sendJson(500, { error: "Flip & Match is temporarily unavailable." }); }
        }); return;
    }
    res.writeHead(200);
    res.end("WAC-QuizBot is running");
}).listen(PORT, () => {
    console.log(`🌐 HTTP server running on port ${PORT}`);
});
const {
    handleWeeklyCommand,
    handleWeeklyButton,
    startWeeklyScheduler,
} = require("./services/weekly/weekly.js");
// ==============================
// UTILITIES FUNCTION IMPORTS
// ==============================

const {
    handleResolve,
} = require("./services/Utils/resolve");

const {
    handleCountUsernames,
    handleCountUsernamesCopy,
} = require("./services/Utils/countUsernames");
const {
    Client,
    GatewayIntentBits,
    Events,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    EmbedBuilder,
    MessageFlags
} = require("discord.js");

const { generateQuiz } = require("./services/ai");
const {
    startMysteryEvent,
    killMysteryEvent,
    postWorldQuizPanel,
    parseDurationSeconds,
    formatDurationSeconds,
    handleMysteryReveal,
    handleMysteryAnswer,
    handleMysteryNewQuestion,
    getWorldQuizRewardSettings,
    setWorldQuizRewardSettings,

    listAllMysteryUserCooldowns,
    setMysteryUserCooldownSeconds,
    getMysteryAnswerCooldownRange,
    setMysteryAnswerCooldownRange,
    checkMysteryCooldown,
    clearMysteryUserCooldown,
    clearMysteryActiveQuestion,
} = require("./services/worldQuiz/worldQuiz");

const {
    handleStatsCommand,
    handleStatsButton,
} = require("./services/stats");
// ==============================
// CLIENT
// ==============================

const client = new Client({
    intents: [GatewayIntentBits.Guilds],
});
worldPuzzle.setDiscordClient(client);
flipAndMatch.setDiscordClient(client);

// ==============================
// QUIZ SETTINGS
// ==============================

const activeQuizzes = new Map();

const QUIZ_RECORD_TZ = "Asia/Calcutta";
const quizWinnersRedisKey = (date) => `wac:quiz:winners:${date}`;
const quizRecordGenerationKey = (date) => `wac:quiz:winners:${date}:generation`;
function getQuizRecordDate(date = new Date()) {
    return new Intl.DateTimeFormat("en-CA", {
        timeZone: QUIZ_RECORD_TZ,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
    }).format(date);
}
// 30 seconds
const QUIZ_DURATION = 30_000;

const MAX_WINNERS = 5;

// ==============================
// BOT READY
// ==============================

client.once(Events.ClientReady, async (client) => {
    console.log(`✅ ${client.user.tag} is online!`);
    worldPuzzle.startPoolRefillWorker();
    startWeeklyScheduler(client);
    await goldenTicket.recover(client);
});


// ==============================
// INTERACTIONS
// ==============================

client.on(Events.InteractionCreate, async (interaction) => {

    if (interaction.isButton() || interaction.isStringSelectMenu()) {
        if (interaction.customId?.startsWith("goldenticket:")) {
            try {
                if (interaction.isButton()) await goldenTicket.handleButton(interaction);
                else await goldenTicket.handleSelectMenu(interaction);
            }
            catch (error) { console.error("[Golden Ticket] button failed:", error); if (!interaction.replied && !interaction.deferred) await interaction.reply({ content: "Golden Ticket action failed. Please try again.", flags: MessageFlags.Ephemeral }).catch(() => {}); }
            return;
        }
    }
    if (interaction.isButton()) {
        try { if (await worldBattle.handleButton(interaction)) return; }
        catch (error) { console.error("[World Battle] button failed:", error); if (!interaction.replied && !interaction.deferred) await interaction.reply({ content: "World Battle action failed. Please try again.", flags: MessageFlags.Ephemeral }).catch(() => {}); return; }
        try { if (await participationReward.handleButton(interaction)) return; }
        catch (error) { console.error("[Participation Reward] button failed:", error); if (!interaction.replied && !interaction.deferred) await interaction.reply({ content: "Could not process this reward claim.", flags: MessageFlags.Ephemeral }).catch(() => {}); return; }
        try { if (await worldPuzzle.handlePuzzleComponent(interaction)) return; }
        catch (error) { console.error("🧩 [WORLD PUZZLE] component failed:", error); if (!interaction.replied && !interaction.deferred) await interaction.reply({ content: "World Puzzle action failed.", flags: MessageFlags.Ephemeral }).catch(() => {}); return; }
        try { if (await flipAndMatch.handleButton(interaction)) return; }
        catch (error) { console.error("[FLIP & MATCH] component failed:", error); if (!interaction.replied && !interaction.deferred) await interaction.reply({ content: "Could not prepare Flip & Match.", flags: MessageFlags.Ephemeral }).catch(() => {}); return; }
        try { if (await crossword.handleButton(interaction)) return; }
        catch (error) { console.error("[CROSSWORD] component failed:", error); if (!interaction.replied && !interaction.deferred) await interaction.reply({ content: "Crossword action failed.", flags: MessageFlags.Ephemeral }).catch(() => {}); return; }
        try { if (await concentration.handleButton(interaction)) return; }
        catch (error) { console.error("[CONCENTRATION] component failed:", error); if (!interaction.replied && !interaction.deferred) await interaction.reply({ content: "Concentration Challenge action failed.", flags: MessageFlags.Ephemeral }).catch(() => {}); return; }
    }
    if (interaction.isModalSubmit()) {
        try { if (await worldPuzzle.handlePuzzleModal(interaction)) return; }
        catch (error) { console.error("🧩 [WORLD PUZZLE] claim failed:", error); if (!interaction.replied && !interaction.deferred) await interaction.reply({ content: "Could not process that reward claim.", flags: MessageFlags.Ephemeral }).catch(() => {}); return; }
    }

    // ==========================================
    // /quiz COMMAND
    // ==========================================

    if (interaction.isChatInputCommand()) {

        if (interaction.commandName === "ticket-giveaway") {
            await goldenTicket.handleCommand(interaction);
            return;
        }

        if (interaction.commandName === "ticket-cooldown") {
            await ticketCooldown.handleCooldown(interaction);
            return;
        }

        if (interaction.commandName === "ticket-manager") {
            await ticketCooldown.handleManager(interaction);
            return;
        }

        if (interaction.commandName === "participate-reward") {
            await participationReward.handleCommand(interaction);
            return;
        }

        if (interaction.commandName === "battle") {
            await worldBattle.handleCommand(interaction);
            return;
        }

        if (interaction.commandName === "evaluate") {
            await evaluateWinners.handleCommand(interaction);
            return;
        }

        if (interaction.commandName === "access") {
            await handleAccessCommand(interaction);
            return;
        }

        if (interaction.commandName === "economy") {
            await handleEconomyCommand(interaction);
            return;
        }

        if (interaction.commandName === "payment") {
            try {
                await handlePaymentCommand(interaction);
            } catch (error) {
                console.error("[PAYMENT] Payment command failed:", error);
                if (interaction.deferred || interaction.replied) {
                    await interaction.editReply("Payment command failed. Please try again.").catch(() => {});
                } else {
                    await interaction.reply({ content: "Payment command failed. Please try again.", flags: MessageFlags.Ephemeral }).catch(() => {});
                }
            }
            return;
        }

        if (interaction.commandName === "record") {
            if (!await hasCommandAccess("record", interaction.user.id)) {
                await interaction.reply({
                    content: "You are not authorized to view records or create payment transactions.",
                    flags: MessageFlags.Ephemeral,
                });
                return;
            }
            await interaction.deferReply({ flags: MessageFlags.Ephemeral });
            try {
                const requestedDate = interaction.options.getString("date");
                const date = requestedDate || getQuizRecordDate();
                const sendPaymentDMs = interaction.options.getBoolean("dm") ?? false;
                const multiplier = interaction.options.getNumber("multiplier") ?? 1;
                if (!/^\d{4}-\d{2}-\d{2}$/.test(date) ||
                    new Date(`${date}T00:00:00Z`).toISOString().slice(0, 10) !== date) {
                    await interaction.editReply("Use a valid date in YYYY-MM-DD format.");
                    return;
                }

                const winners = await redis.get(quizWinnersRedisKey(date));
                const list = Array.isArray(winners) ? winners : [];
                const totals = new Map();
                for (const entry of list) {
                    const existing = totals.get(entry.userId) || {
                        userId: entry.userId,
                        username: entry.username,
                        wins: 0,
                    };
                    existing.wins += 1;
                    existing.username = entry.username || existing.username;
                    totals.set(entry.userId, existing);
                }
                const ranking = [...totals.values()]
                    .sort((a, b) => b.wins - a.wins || a.username.localeCompare(b.username));
                const payoutResults = [];
                if (sendPaymentDMs) {
                    const payoutRunId = `${Date.now().toString(36)}-${interaction.id}`;
                    let created = 0, failed = 0, processed = 0, dmSent = 0;
                    await interaction.editReply({ content: `Starting payment DMs: 0/${ranking.length} processed (0 created, 0 delivered, 0 transaction failures).` });
                    for (const entry of ranking) {
                        const buffPercent = await weekly.getWorldQuizEventBuffPercent(entry.userId);
                        const reward = Math.floor(entry.wins * multiplier * (1 + buffPercent / 100));
                        const transactionId = `WQE-${date.replace(/-/g, "")}-${entry.userId}-${payoutRunId}`;
                        try {
                            const transaction = await createPaymentTransaction({
                                client,
                                winnerId: entry.userId,
                                displayName: entry.username,
                                username: entry.username,
                                eventName: "World Trivia Event",
                                eventType: "World Trivia Event",
                                reward,
                                sourceChannelId: interaction.channelId,
                                transactionId,
                                skipPaymentWindow: true,
                                paymentMessage: "Event Rewards",
                                economySource: "live-events",
                            });
                            created++;
                            const delivered = transaction.staffMessages?.length || 0;
                            dmSent += delivered;
                            const deliveryNote = transaction.notificationFailures?.length
                                ? `; DM failed: ${transaction.notificationFailures.join("; ")}`
                                : delivered ? `; ${delivered} staff DM(s) delivered` : "; no staff DM delivered";
                            const buffNote = buffPercent > 0 ? ` (+${buffPercent}% buff)` : "";
                            payoutResults.push(`${entry.username}: ${transaction.reward} Mora recorded${buffNote}${deliveryNote}`);
                        } catch (error) {
                            console.error(`[record] Payment transaction failed for ${entry.userId}:`, error);
                            failed++;
                            payoutResults.push(`${entry.username}: payment transaction failed (${error?.message || "unknown error"})`);
                        }
                        processed++;
                        await interaction.editReply({ content: `Payment DMs: ${processed}/${ranking.length} processed (${created} created, ${dmSent} delivered, ${failed} transaction failures).` });
                    }
                }
                const description = ranking.length
                    ? ranking.map((entry, index) => `${getMedal(index)} **${entry.username}** — ${entry.wins} ${entry.wins === 1 ? "win" : "wins"}`).join("\n")
                    : `No winners have been recorded for **${date}**.`;
                const payoutSummary = payoutResults.length
                    ? `\n\n**Payment transactions**\n${payoutResults.join("\n")}`
                    : "";
                await interaction.editReply({
                    embeds: [new EmbedBuilder()
                        .setColor(0x5865F2)
                        .setTitle(`World Trivia Event — ${date}`)
                        .setDescription(`${description}${payoutSummary}`)
                        .setFooter({ text: `${ranking.length} players · ${list.length} top-five finishes · multiplier ${multiplier}` })],
                });
            } catch (error) {
                console.error("Could not retrieve quiz winner records:", error);
                await interaction.editReply("I couldn't retrieve the recorded winners. Check Redis and try again.");
            }
            return;
        }

        // ==========================================
        // WORLD QUIZ — ACKNOWLEDGE IMMEDIATELY
        // This must run before generic command routing/access checks.
        // ==========================================
        if (interaction.commandName === "competition") {
            const action = interaction.options.getString("action", true);
            const isAuthorizedStart = (action === "start" || action === "panel") &&
                await hasCommandAccess("weekly", interaction.user.id);

            try {
                await interaction.deferReply(
                    isAuthorizedStart ? {} : { flags: MessageFlags.Ephemeral }
                );
            } catch (ackError) {
                console.error("[competition] Could not acknowledge command:", ackError);
                return;
            }

            try {
                await handleWeeklyCommand(interaction, client);
            } catch (error) {
                console.error("[competition] Command failed:", error);

                const response = {
                    content: "❌ The competition command failed. Please try again.",
                    embeds: [],
                    components: [],
                };

                try {
                    if (interaction.deferred) {
                        await interaction.editReply(response);
                    } else if (interaction.replied) {
                        await interaction.followUp({
                            ...response,
                            flags: MessageFlags.Ephemeral,
                        });
                    } else {
                        await interaction.reply({
                            ...response,
                            flags: MessageFlags.Ephemeral,
                        });
                    }
                } catch (responseError) {
                    console.error("[competition] Could not send command error:", responseError);
                }
            }

            return;
        }

        // ==========================================
        // COMMAND ACCESS CONTROL
        // ==========================================

        let accessKey = interaction.commandName;

        if (interaction.commandName === "kill") {

            const subcommand =
                interaction.options.getSubcommand();

            accessKey = `kill:${subcommand}`;
        }

        if (interaction.commandName === "world-trivia") accessKey = "world-trivia";

        if (interaction.commandName === "rotation") accessKey = "rotation";

        if (["puzzle", "crossword"].includes(interaction.commandName)) accessKey = "puzzle";
        if (interaction.commandName === "concentration") accessKey = "concentration";
        if (interaction.commandName === "flipandmatch") accessKey = "flipandmatch";

        const allowedUsers = (await readPermissions())[accessKey] || [];

        if (["puzzle", "crossword", "concentration", "flipandmatch"].includes(interaction.commandName) && !allowedUsers.includes(interaction.user.id)) {
            const eventName = interaction.commandName === "puzzle" ? "World Puzzle" : interaction.commandName === "crossword" ? "Crossword Challenge" : interaction.commandName === "flipandmatch" ? "Flip & Match" : "Concentration Challenge";
            await interaction.reply({ content: `You are not authorized to manage the ${eventName} event.`, flags: MessageFlags.Ephemeral }); return;
        }

        if (!allowedUsers.map(String).includes(String(interaction.user.id))) {

            await interaction.reply({
                content:
                    "❌ You are not authorized to use this command.",
                flags: MessageFlags.Ephemeral,
            });

            return;
        }
        if (interaction.commandName === "puzzle") {
            try {
                const action = interaction.options.getString("action");
                if (action === "start" || action === "panel") await interaction.deferReply();
                else await interaction.deferReply({ flags: MessageFlags.Ephemeral });
                await worldPuzzle.command(interaction);
            }
            catch (error) { console.error("🧩 [WORLD PUZZLE] Command failed:", error); await interaction.editReply("World Puzzle command failed. Please try again.").catch(() => {}); }
            return;
        }

        if (interaction.commandName === "rotation") {
            try {
                await interaction.deferReply({ flags: MessageFlags.Ephemeral });
                const group = interaction.options.getString("group", true);
                const action = interaction.options.getString("action", true);
                if (action === "switch") {
                    const current = await eventRotation.switchCurrentEvent(group);
                    const activeGame = current.activeGames[group];
                    const offGames = eventRotation.GROUPS[group].games.filter(game => game !== activeGame).map(game => eventRotation.GAME_NAMES[game]);
                    await interaction.editReply(`Rotation within **${eventRotation.GROUPS[group].name}** switched. **${eventRotation.GAME_NAMES[activeGame]}** rewards are now ON; **${offGames.join("** and **")}** rewards are OFF until the next switch or daily rotation.`);
                    return;
                }
                const enabled = action === "on";
                await eventRotation.setGroupEnabled(group, enabled);
                const current = await eventRotation.currentWindow();
                const allGames = eventRotation.GROUPS[group].games.map(game => eventRotation.GAME_NAMES[game]);
                await interaction.editReply(`Rotation for **${eventRotation.GROUPS[group].name}** is now **${enabled ? "ON" : "OFF"}**. ${enabled ? `Active game: **${eventRotation.GAME_NAMES[current.activeGames[group]]}**.` : `All games in this group can reward players: ${allGames.join(", ")}.`}`);
            } catch (error) {
                console.error("[ROTATION] Command failed:", error);
                await interaction.editReply("Could not update the reward rotation. Please try again.").catch(() => {});
            }
            return;
        }
        if (interaction.commandName === "concentration") {
            try {
                const action = interaction.options.getString("action", true);
                if (action === "start" || action === "panel") await interaction.deferReply();
                else await interaction.deferReply({ flags: MessageFlags.Ephemeral });
                await concentration.command(interaction);
            } catch (error) { console.error("[CONCENTRATION] Command failed:", error); await interaction.editReply("Concentration Challenge command failed. Please try again.").catch(() => {}); }
            return;
        }
        if (interaction.commandName === "flipandmatch") {
            try {
                const action = interaction.options.getString("action", true);
                if (action === "start" || action === "panel") await interaction.deferReply();
                else await interaction.deferReply({ flags: MessageFlags.Ephemeral });
                await flipAndMatch.command(interaction);
            } catch (error) { console.error("[FLIP & MATCH] Command failed:", error); await interaction.editReply("Flip & Match command failed. Please try again.").catch(() => {}); }
            return;
        }
        if (interaction.commandName === "crossword") {
            try {
                const action = interaction.options.getString("action", true);
                if (action === "start" || action === "panel") await interaction.deferReply();
                else await interaction.deferReply({ flags: MessageFlags.Ephemeral });
                await crossword.command(interaction);
            } catch (error) { console.error("[CROSSWORD] Command failed:", error); await interaction.editReply("Crossword Challenge command failed. Please try again.").catch(() => {}); }
            return;
        }
        // ==========================================
        // WORLD BOSS MODE
        // ==========================================
        if (interaction.commandName === "boss") {
            try {
                const action = interaction.options.getString("action", true);

                // Same authorization convention as World Quiz.
                const isAdmin = await hasCommandAccess("boss", interaction.user.id);

                const adminActions = [
                    "start",
                    "end",
                    "reset",
                    "participants",
                ];

                if (adminActions.includes(action) && !isAdmin) {
                    return interaction.reply({
                        content: "❌ You are not authorized to manage Boss Mode.",
                        flags: MessageFlags.Ephemeral,
                    });
                }

                await handleBossCommand(interaction, client);

            } catch (error) {
                console.error("[boss] Command failed:", error);

                const response = {
                    content: "❌ Boss Mode command failed.",
                    embeds: [],
                    components: [],
                };

                if (interaction.deferred || interaction.replied) {
                    await interaction.editReply(response).catch(() => { });
                } else {
                    await interaction.reply({
                        ...response,
                        flags: MessageFlags.Ephemeral,
                    }).catch(() => { });
                }
            }

            return;
        }


        // ==========================================
        // /ping COMMAND
        // ==========================================

        if (interaction.isChatInputCommand() && interaction.commandName === "ping") {
            try {
                const start = Date.now();

                await interaction.deferReply();

                const responseTime = Date.now() - start;
                const apiLatency = Math.round(client.ws.ping);

                const { EmbedBuilder } = require("discord.js");

                const embed = new EmbedBuilder()
                    .setColor(0x5865F2)
                    .setTitle("🏓 Pong!")
                    .addFields(
                        {
                            name: "⚡ Response Time",
                            value: `\`${responseTime}ms\``,
                            inline: true
                        },
                        {
                            name: "📡 Gateway Latency",
                            value: `\`${apiLatency}ms\``,
                            inline: true
                        }
                    )
                    .setFooter({
                        text: "World Adventure Club"
                    })
                    .setTimestamp();

                await interaction.editReply({
                    embeds: [embed]
                });
            } catch (error) {
                console.error("[PING] Error:", error);
                const msg = `❌ Error in \`/ping\`: \`${error?.message || error}\``;
                if (interaction.deferred || interaction.replied) {
                    await interaction.editReply({ content: msg, embeds: [] }).catch(() => {});
                } else {
                    await interaction.reply({ content: msg, flags: MessageFlags.Ephemeral }).catch(() => {});
                }
            }

            return;
        }


        // ==========================================
        // /Moderation COMMAND
        // ==========================================
        if (interaction.commandName === "ban") {
            await handleBanCommand(interaction, redis);
            return;
        }
        // ==========================================
        // /stats
        // ==========================================

        if (interaction.commandName === "stats") {
            await handleStatsCommand(interaction);
            return;
        }
        // ==========================================
        // /trivia
        // ==========================================

        if (interaction.commandName === "world-trivia") {
            const action = interaction.options.getString("action", true);

            // /trivia action:start
            if (action === "start") {
                try {
                    await interaction.deferReply();

                    const result = await startMysteryEvent(interaction);

                    if (!result.success && result.reason === "already_active") {
                        await interaction.editReply({
                            content: "⚠️ A World Trivia Event is already active.",
                        });
                    }
                } catch (error) {
                    console.error("❌ World Quiz start failed:", error);

                    if (interaction.deferred || interaction.replied) {
                        await interaction.editReply({
                            content: "❌ Failed to start the World Trivia Event.",
                        });
                    }
                }

                return;
            }

            // /trivia action:kill
            if (action === "kill") {
                try {
                    await interaction.deferReply({
                        flags: MessageFlags.Ephemeral,
                    });

                    const result = await killMysteryEvent();

                    if (!result.success) {
                        await interaction.editReply({
                            content: "ℹ️ There is no active World Trivia Event to terminate.",
                        });
                        return;
                    }

                    await interaction.editReply({
                        content:
                            "🛑 **World Trivia Event forcefully terminated.**\n\n" +
                            "📦 Question pool and question history were preserved.",
                    });
                } catch (error) {
                    console.error("❌ World Quiz kill failed:", error);

                    if (interaction.deferred || interaction.replied) {
                        await interaction.editReply({
                            content: "❌ Failed to terminate the World Trivia Event.",
                        });
                    }
                }

                return;
            }

            // /trivia action:panel
            if (action === "panel") {
                try {
                    await interaction.deferReply();
                    await postWorldQuizPanel(interaction);
                } catch (error) {
                    if (error?.code === 10062) {
                        console.warn("[World Quiz] Panel command interaction expired before acknowledgement.");
                        return;
                    }
                    console.error("❌ World Quiz panel post failed:", error);

                    if (interaction.deferred || interaction.replied) {
                        await interaction.editReply({
                            content: "❌ Failed to post the World Trivia Event panel.",
                        });
                    }
                }

                return;
            }

            // /trivia action:reward
            if (action === "reward") {
                try {
                    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

                    const rewardMode = interaction.options.getString("reward-mode");
                    const value = interaction.options.getInteger("value");
                    const settings = await getWorldQuizRewardSettings();

                    if (rewardMode === "custom" && value === null && settings.mode !== "custom") {
                        await interaction.editReply({
                            content: "❌ Custom reward mode needs a **value** in Mora.",
                        });
                        return;
                    }

                    if (rewardMode) settings.mode = rewardMode;
                    if (value !== null) settings.value = value;
                    await setWorldQuizRewardSettings(settings);

                    const modeLabel = settings.mode === "custom"
                        ? `Custom: **${settings.value} Mora**`
                        : "RNG Based (current reward algorithm)";
                    await interaction.editReply({
                        content:
                            `✅ **World Quiz reward settings updated**\n` +
                            `Mode: ${modeLabel}`,
                    });
                } catch (error) {
                    console.error("❌ World Quiz reward settings failed:", error);
                    await interaction.editReply({
                        content: "❌ Failed to update World Quiz reward settings.",
                    });
                }

                return;
            }

            // /trivia action:cooldown
            if (action === "answer-cooldown") {
                try {
                    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
                    const minInput = interaction.options.getString("min");
                    const maxInput = interaction.options.getString("max");

                    if (minInput === null && maxInput === null) {
                        const range = await getMysteryAnswerCooldownRange();
                        await interaction.editReply({
                            content:
                                "🌍 **World Quiz Answer-Cooldown**\n" +
                                `⏳ Current range: **${formatDurationSeconds(range.minSeconds)} to ${formatDurationSeconds(range.maxSeconds)}**`,
                        });
                        return;
                    }

                    if (minInput === null || maxInput === null) {
                        await interaction.editReply({
                            content: "❌ Provide both **min** and **max**, or leave both empty to view the current timer.",
                        });
                        return;
                    }

                    const minSeconds = parseDurationSeconds(minInput);
                    const maxSeconds = parseDurationSeconds(maxInput);
                    if (!minSeconds || !maxSeconds) {
                        await interaction.editReply({
                            content: "❌ Invalid duration. Use formats like `10s`, `10m`, `5h`, `2d`, or `1h 30m`.",
                        });
                        return;
                    }

                    const range = await setMysteryAnswerCooldownRange(minSeconds, maxSeconds);
                    await interaction.editReply({
                        content:
                            "✅ **World Quiz Answer-Cooldown updated**\n" +
                            `⏳ New range: **${formatDurationSeconds(range.minSeconds)} to ${formatDurationSeconds(range.maxSeconds)}**`,
                    });
                } catch (error) {
                    console.error("❌ World Quiz answer-cooldown command failed:", error);
                    await interaction.editReply({
                        content: "❌ Failed to process the answer-cooldown settings. Check that max is at least min and both are no more than 10 years.",
                    });
                }
                return;
            }

            if (action === "remove-active") {
                try {
                    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
                    const target = interaction.options.getUser("user") || interaction.user;
                    const removedAttemptId = await clearMysteryActiveQuestion(target.id);
                    await interaction.editReply(removedAttemptId
                        ? `🧹 Removed the active World Quiz question for <@${target.id}>. Its answer buttons are now expired.`
                        : `ℹ️ <@${target.id}> has no active World Quiz question.`);
                } catch (error) {
                    console.error("[World Quiz] Could not remove active question:", error);
                    await interaction.editReply("❌ Could not remove that active World Quiz question.").catch(() => {});
                }
                return;
            }

            // /trivia action:cooldown
            if (action === "cooldown") {
                try {
                    await interaction.deferReply({
                        flags: MessageFlags.Ephemeral,
                    });

                    const cooldownAction = interaction.options.getString("cooldown-action");
                    const user = interaction.options.getUser("user");
                    const timeInput = interaction.options.getString("time");

                    if (!cooldownAction) {
                        await interaction.editReply({
                            content: "❌ Please select a **cooldown-action**: `list`, `set`, or `remove`.",
                        });
                        return;
                    }

                    if (cooldownAction === "list") {
                        if (user) {
                            const cooldown = Number(await checkMysteryCooldown(user.id));

                            if (cooldown <= 0) {
                                await interaction.editReply({
                                    content: `🌍 <@${user.id}> has **no active World Quiz cooldown**.`,
                                });
                                return;
                            }

                            const expiresUnix = Math.floor(Date.now() / 1000) + cooldown;
                            await interaction.editReply({
                                content:
                                    "🌍 **World Quiz Cooldown**\n" +
                                    `👤 User: <@${user.id}>\n` +
                                    `⏳ Remaining: **${formatDurationSeconds(cooldown)}**\n` +
                                    `🕐 Expires: <t:${expiresUnix}:F> (<t:${expiresUnix}:R>)`,
                            });
                            return;
                        }

                        const cooldowns = await listAllMysteryUserCooldowns();

                        if (!cooldowns.length) {
                            await interaction.editReply({
                                content:
                                    "🌍 **WORLD QUIZ ACTIVE COOLDOWNS**\n\n" +
                                    "No users currently have an active World Quiz cooldown.",
                            });
                            return;
                        }

                        const lines = ["🌍 **WORLD QUIZ ACTIVE COOLDOWNS**\n"];

                        for (const cooldown of cooldowns) {
                            lines.push(`👤 <@${cooldown.userId}> — ⏳ **${formatDurationSeconds(cooldown.ttl)}**`);
                        }

                        lines.push(`\n👥 **Active Cooldowns: ${cooldowns.length}**`);

                        const chunks = [];
                        let current = "";
                        for (const line of lines) {
                            const next = current ? `${current}\n${line}` : line;
                            if (next.length > 1900) {
                                chunks.push(current);
                                current = line;
                            } else {
                                current = next;
                            }
                        }
                        if (current) chunks.push(current);

                        await interaction.editReply({ content: chunks.shift() });
                        for (const chunk of chunks) {
                            await interaction.followUp({
                                content: chunk,
                                flags: MessageFlags.Ephemeral,
                            });
                        }
                        return;
                    }

                    if (cooldownAction === "set") {
                        if (!user || !timeInput) {
                            await interaction.editReply({
                                content: "❌ For **set**, provide both **user** and **time** (e.g. `10s`, `10m`, `10h`, `2d`, `1mo`, `1y`).",
                            });
                            return;
                        }

                        const seconds = parseDurationSeconds(timeInput);
                        if (!seconds) {
                            await interaction.editReply({
                                content:
                                    "❌ Invalid **time** format. Examples: `10s`, `10m`, `10h`, `2d`, `1mo`, `1y`, or `1h 30m`.\n" +
                                    "(`m` = minutes, `mo` = months, max `10y`)",
                            });
                            return;
                        }

                        const result = await setMysteryUserCooldownSeconds(user.id, seconds);

                        if (result.cooldownSeconds === 0) {
                            await interaction.editReply({
                                content: `ℹ️ <@${user.id}> is immune to World Quiz cooldowns.`,
                            });
                            return;
                        }

                        const expiresUnix = Math.floor(Date.now() / 1000) + Number(result.cooldownSeconds);

                        await interaction.editReply({
                            content:
                                "🌍 **World Quiz Cooldown Set**\n" +
                                `👤 User: <@${user.id}>\n` +
                                `⏳ Duration: **${formatDurationSeconds(result.cooldownSeconds)}**\n` +
                                `🕐 Expires: <t:${expiresUnix}:F> (<t:${expiresUnix}:R>)`,
                        });
                        return;
                    }

                    if (cooldownAction === "remove") {
                        if (!user) {
                            await interaction.editReply({
                                content: "❌ Please select a **user** whose cooldown you want to remove.",
                            });
                            return;
                        }

                        const deleted = await clearMysteryUserCooldown(user.id);

                        await interaction.editReply({
                            content: deleted
                                ? `🧹 Removed World Quiz cooldown for <@${user.id}>.`
                                : `ℹ️ <@${user.id}> did not have an active World Quiz cooldown.`,
                        });
                        return;
                    }
                } catch (error) {
                    console.error("❌ World Quiz cooldown command failed:", error);

                    await interaction.editReply({
                        content: "❌ Failed to process the World Quiz cooldown command.",
                    });
                }

                return;
            }
        }

        // ==========================================
        // /testdm @username COMMAND
        // ==========================================  

        if (interaction.commandName === "testdm") {
            try {
                const user = interaction.options.getUser("user");

                await user.send(
                    `🧪 Test DM\nTime: ${new Date().toLocaleTimeString()}`
                );

                await interaction.reply({
                    content: `✅ DM sent to ${user.tag}`,
                    flags: MessageFlags.Ephemeral,
                });
            } catch (error) {
                console.error("❌ DM failed:", error);

                if (!interaction.replied && !interaction.deferred) {
                    await interaction.reply({
                        content: `❌ DM failed: ${error.message}`,
                        flags: MessageFlags.Ephemeral,
                    });
                }
            }

            return;
        }


        // ==========================================
        // /resolve
        // ==========================================

        if (interaction.commandName === "resolve") {

            await handleResolve(interaction);

            return;
        }

        // ==========================================
        // /countusernames
        // ==========================================

        if (interaction.commandName === "countusernames") {

            await handleCountUsernames(interaction);

            return;
        }

        // ==========================================
        // /quiz
        // ==========================================



        if (
            interaction.commandName !==
            "quiz"
        ) {
            return;
        }

        // ==========================================
        // NORMAL /QUIZ
        // ==========================================

        const region =
            interaction.options.getString(
                "region"
            );

        const topic =
            interaction.options.getString(
                "topic"
            );

        const difficulty =
            interaction.options.getString(
                "difficulty"
            );
        const reset =
            interaction.options.getBoolean("reset") || false;
        const record =
            interaction.options.getBoolean("record") || false;

        await interaction.deferReply();

        try {

            const recordDate = getQuizRecordDate();
            let recordGeneration = await redis.get(quizRecordGenerationKey(recordDate));
            if (record) {
                recordGeneration = Number(recordGeneration || 0) + 1;
                await redis.set(quizRecordGenerationKey(recordDate), recordGeneration);
                await redis.set(quizWinnersRedisKey(recordDate), []);
            }

            // ==========================================
            // GENERATE QUESTION
            // ==========================================

            const quiz =
                await generateQuiz(
                    region,
                    topic,
                    difficulty
                );


            // Reset counter when reset:true
            if (reset) {
                await redis.set(
                    "wac:stats:questions_asked",
                    0
                );
            }

            // Get next question number
            const questionNumber =
                await redis.incr(
                    "wac:stats:questions_asked"
                );




            const quizId =
                interaction.id;

            const startedAt =
                Date.now();

            const endsAt =
                startedAt +
                QUIZ_DURATION;

            const endUnix =
                Math.floor(
                    endsAt / 1000
                );

            // ==========================================
            // STORE QUIZ
            // ==========================================

            activeQuizzes.set(
                quizId,
                {
                    question:
                        quiz.question,
                    questionNumber,

                    options:
                        quiz.options,

                    correctAnswer:
                        quiz.correctAnswer,

                    explanation:
                        quiz.explanation,

                    answers:
                        new Map(),

                    startedAt,
                    endsAt,

                    interaction,
                    recordDate,
                    recordGeneration: Number(recordGeneration || 0),
                }
            );

            // ==========================================
            // QUIZ EMBED
            // ==========================================

            const embed =
                new EmbedBuilder()
                    .setColor(
                        0x5865F2
                    )
                    .setAuthor({
                        name:
                            "🌍 WORLD ADVENTURE CLUB QUIZ",
                    })
                    .setDescription(
                        `### Question No. ${questionNumber}\n\n` +
                        `### ${quiz.question}\n\n` +
                        `⏱️ **Time Remaining:** <t:${endUnix}:R>`
                    )
                    .setFooter({
                        text:
                            "WAC • World Adventure Club",
                    });

            // ==========================================
            // ANSWER BUTTONS
            // ==========================================

            const buttons =
                quiz.options.map(
                    (option, index) => {

                        return new ButtonBuilder()
                            .setCustomId(
                                `quiz_${quizId}_${index}`
                            )
                            .setLabel(
                                option
                            )
                            .setStyle(
                                ButtonStyle.Primary
                            );
                    }
                );

            // ==========================================
            // 2 × 2 LAYOUT
            // ==========================================

            const row1 =
                new ActionRowBuilder()
                    .addComponents(
                        buttons[0],
                        buttons[1]
                    );

            const row2 =
                new ActionRowBuilder()
                    .addComponents(
                        buttons[2],
                        buttons[3]
                    );

            // ==========================================
            // SEND QUIZ
            // ==========================================

            await interaction.editReply({
                embeds: [
                    embed,
                ],

                components: [
                    row1,
                    row2,
                ],
            });

            // ==========================================
            // START TIMESTAMP UPDATER
            // ==========================================

            startTimestampUpdater(
                quizId
            );

            // ==========================================
            // FINISH AFTER 30 SECONDS
            // ==========================================

            setTimeout(
                () =>
                    finishQuiz(
                        quizId
                    ),
                QUIZ_DURATION
            );

        } catch (error) {

            console.error(
                "Quiz generation failed:",
                error
            );

            try {

                await interaction.editReply({
                    content:
                        "❌ I couldn't generate the quiz question. Please try again.",

                    embeds: [],

                    components: [],
                });

            } catch (replyError) {

                console.error(
                    "Failed to send error message:",
                    replyError
                );
            }
        }

        return;
    }


    // ==========================================
    // BUTTON INTERACTION
    // ==========================================

    if (interaction.isButton() ||
        interaction.isStringSelectMenu() ||
        interaction.isModalSubmit()) {
        if (interaction.isModalSubmit() && interaction.customId?.startsWith("evaluate:")) {
            try { await evaluateWinners.handleModal(interaction); }
            catch (error) { console.error("[evaluate] modal failed:", error); if (!interaction.replied) await interaction.reply({ content: "Could not process this winner batch.", flags: MessageFlags.Ephemeral }).catch(() => {}); }
            return;
        }
        if (interaction.isButton() && interaction.customId?.startsWith("evaluate:")) {
            try { await evaluateWinners.handleComponent(interaction, client); }
            catch (error) { console.error("[evaluate] button failed:", error); if (!interaction.replied) await interaction.reply({ content: "Could not process this winner action.", flags: MessageFlags.Ephemeral }).catch(() => {}); }
            return;
        }
        // ==========================================
        // WORLD QUIZ BUTTONS
        // ==========================================

        if (
            interaction.isButton() &&
            interaction.customId?.startsWith("weekly:")
        ) {
            try {
                await handleWeeklyButton(interaction, client);
            } catch (error) {
                console.error("[competition] Button failed:", error);

                if (!interaction.replied && !interaction.deferred) {
                    await interaction.reply({
                        content: "❌ Something went wrong. Please try again.",
                        flags: MessageFlags.Ephemeral,
                    }).catch(console.error);
                }
            }

            return;
        }
        // ==========================================
        // BOSS MODE BUTTONS
        // ==========================================
        if (
            interaction.isButton() &&
            interaction.customId.startsWith("boss:")
        ) {
            try {
                await handleBossButton(interaction);
            } catch (error) {
                console.error("[boss] Button failed:", error);

                const response = {
                    content: "❌ Could not process this Boss Mode interaction.",
                    embeds: [],
                    components: [],
                };

                if (interaction.deferred || interaction.replied) {
                    await interaction.followUp({
                        ...response,
                        flags: MessageFlags.Ephemeral,
                    }).catch(() => { });
                } else {
                    await interaction.reply({
                        ...response,
                        flags: MessageFlags.Ephemeral,
                    }).catch(() => { });
                }
            }

            return;
        }
        // ==========================================
        // KAHOOT BUTTON INTERACTION
        // ==========================================
        const isKahootInteraction =
            interaction.customId?.startsWith("kahoot:");

        if (isKahootInteraction) {
            await handleKahootInteraction(interaction);
            return;
        }

        // ------------------------------------------
        // MYSTERY EVENT
        // ------------------------------------------

        if (
            interaction.customId.startsWith("stats_")
        ) {
            await handleStatsButton(
                interaction
            );

            return;
        }
        // ------------------------------------------
        // MORA LEADERBOARD BUTTON
        // ------------------------------------------

        if (
            interaction.isButton() &&
            interaction.customId === LEADERBOARD_BUTTON_ID
        ) {
            await handleLeaderboardButton(interaction);
            return;
        }
        if (
            interaction.customId ===
            "mysteryevent_reveal"
        ) {
            const ban = await isQuizBanned(redis, interaction.user.id);
            if (ban.banned) {
                await interaction.reply({
                    embeds: [createQuizBanNoticeEmbed(ban, "World Trivia Event")],
                    flags: MessageFlags.Ephemeral,
                });
                return;
            }

            await handleMysteryReveal(interaction);
            return;
        }

        if (
            interaction.customId.startsWith("mysteryevent_new_question:")
        ) {
            const ban = await isQuizBanned(redis, interaction.user.id);
            if (ban.banned) {
                await interaction.reply({
                    embeds: [createQuizBanNoticeEmbed(ban, "World Trivia Event")],
                    flags: MessageFlags.Ephemeral,
                });
                return;
            }

            await handleMysteryNewQuestion(interaction);
            return;
        }

        if (
            interaction.customId.startsWith(
                "mysteryevent_answer:"
            )
        ) {
            try {
                await interaction.deferUpdate();
                const ban = await isQuizBanned(redis, interaction.user.id);
                if (ban.banned) {
                    await interaction.followUp({
                        embeds: [createQuizBanNoticeEmbed(ban, "World Trivia Event")],
                        flags: MessageFlags.Ephemeral,
                    });
                    return;
                }

                await handleMysteryAnswer(interaction);
            } catch (error) {
                // A component interaction may expire while earlier work (such
                // as the ban lookup) is running. Log handler failures and only
                // try a fallback response while the interaction is still open.
                console.error("[MYSTERY] Answer interaction failed:", error);
                if (interaction.deferred || interaction.replied) {
                    await interaction.followUp({
                        content: "Could not process that answer. Please try again or request a new question.",
                        flags: MessageFlags.Ephemeral,
                    }).catch(() => {});
                } else {
                    await interaction.reply({
                        content: "This question interaction expired. Please request a new question.",
                        flags: MessageFlags.Ephemeral,
                    }).catch(() => {});
                }
            }
            return;
        }
        // ------------------------------------------
        // Payment BUTTON
        // ------------------------------------------        
        if (
            interaction.customId.startsWith("payment_paid_")
        ) {
            await handlePaymentButton(interaction);
            return;
        }
        // ------------------------------------------
        // COPY USERNAMES BUTTON
        // ------------------------------------------

        if (
            interaction.customId ===
            "countusernames_copy"
        ) {

            await handleCountUsernamesCopy(
                interaction
            );

            return;
        }

        // ------------------------------------------
        // NORMAL QUIZ
        // ------------------------------------------

        if (
            !interaction.customId.startsWith(
                "quiz_"
            )
        ) {
            return;
        }

        const parts =
            interaction.customId.split(
                "_"
            );

        const quizId =
            parts[1];

        const selectedAnswer =
            Number(parts[2]);

        const quiz =
            activeQuizzes.get(
                quizId
            );

        // ==========================================
        // QUIZ DOESN'T EXIST
        // ==========================================

        if (!quiz) {

            try {

                await interaction.reply({
                    content:
                        "❌ This quiz has ended.",

                    flags:
                        MessageFlags.Ephemeral,
                });

            } catch (error) {

                console.error(
                    "Failed to respond to expired interaction:",
                    error
                );
            }

            return;
        }

        // ==========================================
        // TIMER EXPIRED
        // ==========================================

        if (
            Date.now() >=
            quiz.endsAt
        ) {

            try {

                await interaction.reply({
                    content:
                        "⏱️ **The 30-seconds timer has ended!**\n\n" +
                        "Please wait for the **rankings and answer reveal**.",

                    flags:
                        MessageFlags.Ephemeral,
                });

            } catch (error) {

                console.error(
                    "Failed to respond to expired timer interaction:",
                    error
                );
            }

            await finishQuiz(
                quizId
            );

            return;
        }

        // ==========================================
        // USER ALREADY ANSWERED
        // ==========================================

        if (
            quiz.answers.has(
                interaction.user.id
            )
        ) {

            try {

                await interaction.reply({
                    content:
                        "⚠️ You have already answered this quiz!",

                    flags:
                        MessageFlags.Ephemeral,
                });

            } catch (error) {

                console.error(
                    "Failed to respond to duplicate answer:",
                    error
                );
            }

            return;
        }
        // ==========================================
        // REDIS QUIZ BAN CHECK
        // ==========================================

        const ban = await isQuizBanned(
            redis,
            interaction.user.id
        );

        if (ban.banned) {
            await interaction.reply({
                embeds: [createQuizBanNoticeEmbed(ban, "quizzes")],
                flags: MessageFlags.Ephemeral,
            });

            return;
        }
        // ==========================================
        // CHECK ANSWER
        // ==========================================

        const isCorrect =
            selectedAnswer ===
            quiz.correctAnswer;

        if (BLOCKED_QUIZ_USERS.has(interaction.user.id)) {
            await interaction.reply({
                content: "🚫 You are not allowed to participate in this quiz.",
                flags: MessageFlags.Ephemeral,
            });



            return;
        }



        quiz.answers.set(
            interaction.user.id,
            {
                selectedAnswer,

                isCorrect,

                userId:
                    interaction.user.id,

                username:
                    interaction.user.username,

                answeredAt:
                    Date.now(),
            }
        );

        const displayName =
            interaction.user.globalName || interaction.user.username;
        const optionEmoji = ["1️⃣", "2️⃣", "3️⃣", "4️⃣"][selectedAnswer] || "🔘";
        const resultEmoji = isCorrect ? "✅" : "❌";
        const resultLabel = isCorrect ? "Correct" : "Incorrect";

        console.log(
            `🌍 [QUIZ #${quiz.questionNumber}] 👤 ${displayName} ➜ ` +
            `${optionEmoji} "${quiz.options[selectedAnswer]}" | ${resultEmoji} ${resultLabel}`
        );

        // ==========================================
        // ANSWER SUBMITTED
        // ==========================================
        // IMPORTANT:
        // We still calculate and store whether the
        // answer is correct above.
        //
        // We simply DO NOT reveal the result to the
        // participant until the quiz finishes.

        try {


            await interaction.reply({
                content:
                    "📝 **Answer submitted!**\n" +
                    "⏳ Wait for the reveal — you'll be **pinged if you're in the Top 5!**",
                flags:
                    MessageFlags.Ephemeral,
            });

        } catch (error) {

            console.error(
                "Failed to send answer submission confirmation:",
                error
            );
        }
    }
});

// ==================================================
// TIMESTAMP UPDATER
// ==================================================

function startTimestampUpdater(
    quizId
) {

    const update = async () => {

        const quiz =
            activeQuizzes.get(
                quizId
            );

        // Quiz already finished
        if (!quiz) {
            return;
        }

        const remaining =
            quiz.endsAt -
            Date.now();

        // Stop updater when time expires
        if (
            remaining <= 0
        ) {
            return;
        }

        const endUnix =
            Math.floor(
                quiz.endsAt / 1000
            );

        try {

            const embed =
                new EmbedBuilder()
                    .setColor(
                        0x5865F2
                    )
                    .setAuthor({
                        name:
                            "🌍 WORLD ADVENTURE CLUB QUIZ",
                    })
                    .setDescription(
                        `### Question No. ${quiz.questionNumber}\n\n` +
                        `### ${quiz.question}\n\n` +
                        `⏱️ **Time Remaining:** <t:${endUnix}:R>`
                    )
                    .setFooter({
                        text:
                            "WAC • World Adventure Club",
                    });

            await quiz.interaction.editReply({
                embeds: [
                    embed,
                ],
            });

        } catch (error) {

            // Don't crash the bot if Discord rejects
            // an old/stale interaction.
            console.error(
                "Timestamp update failed:",
                error.message
            );
        }

        // Update again after 1 second
        setTimeout(
            update,
            1000
        );
    };

    update();
}

// ==================================================
// FINISH QUIZ
// ==================================================

async function finishQuiz(
    quizId
) {

    const quiz =
        activeQuizzes.get(
            quizId
        );

    if (!quiz) {
        return;
    }

    // Remove from active quizzes
    activeQuizzes.delete(
        quizId
    );

    try {

        // ==========================================
        // GET FIRST 5 WINNERS
        // ==========================================

        const winners =
            [
                ...quiz.answers.values(),
            ]
                .filter(
                    answer =>
                        answer.isCorrect
                )
                .sort(
                    (a, b) =>
                        a.answeredAt -
                        b.answeredAt
                )
                .slice(
                    0,
                    MAX_WINNERS
                );

        if (winners.length > 0) {
            const recordKey = quizWinnersRedisKey(quiz.recordDate || getQuizRecordDate());
            const currentGeneration = Number(
                await redis.get(quizRecordGenerationKey(quiz.recordDate || getQuizRecordDate())) || 0
            );
            if (currentGeneration !== Number(quiz.recordGeneration || 0)) {
                // A later /quiz record:true started a fresh recording period.
                // Do not allow this older quiz to restore cleared entries.
            } else {
            const recorded = await redis.get(recordKey);
            const entries = Array.isArray(recorded) ? recorded : [];
            const completedAt = new Date().toISOString();
            for (const winner of winners) {
                entries.push({
                    userId: winner.userId,
                    username: winner.username,
                    date: completedAt,
                    questionNumber: quiz.questionNumber,
                });
            }
            await redis.set(recordKey, entries);
            }
        }

        // ==========================================
        // WINNER TEXT
        // ==========================================

        let winnerText;

        if (
            winners.length ===
            0
        ) {

            winnerText =
                "No one answered correctly.";

        } else {

            winnerText =
                winners
                    .map(
                        (
                            winner,
                            index
                        ) =>
                            `${getMedal(index)} <@${winner.userId}>`
                    )
                    .join("\n");
        }

        // ==========================================
        // DISABLE BUTTONS
        // ==========================================

        const disabledButtons =
            quiz.options.map(
                (
                    option,
                    index
                ) => {

                    return new ButtonBuilder()
                        .setCustomId(
                            `quiz_${quizId}_${index}`
                        )
                        .setLabel(
                            option
                        )
                        .setStyle(
                            index ===
                                quiz.correctAnswer
                                ? ButtonStyle.Success
                                : ButtonStyle.Secondary
                        )
                        .setDisabled(
                            true
                        );
                }
            );

        const disabledRow1 =
            new ActionRowBuilder()
                .addComponents(
                    disabledButtons[0],
                    disabledButtons[1]
                );

        const disabledRow2 =
            new ActionRowBuilder()
                .addComponents(
                    disabledButtons[2],
                    disabledButtons[3]
                );

        // ==========================================
        // UPDATE ORIGINAL QUIZ MESSAGE
        // ==========================================

        await quiz.interaction.editReply({
            components: [
                disabledRow1,
                disabledRow2,
            ],
        });

        // ==========================================
        // OPTION SELECTION COUNTS
        // ==========================================

        const optionCounts = quiz.options.map((option, index) => {
            const count = [...quiz.answers.values()].filter(
                answer => answer.selectedAnswer === index
            ).length;

            return `**${option}** — ${count} ${count === 1 ? "vote" : "votes"}`;
        });

        const totalParticipants = quiz.answers.size;

        // ==========================================
        // RESULTS EMBED
        // ==========================================

        const resultsEmbed =
            new EmbedBuilder()
                .setColor(
                    0x57F287
                )
                .setAuthor({
                    name:
                        "🌍 WORLD ADVENTURE CLUB QUIZ",
                })
                .setTitle(
                    "🏆 QUIZ WINNERS"
                )
                .addFields(

                    {
                        name:
                            "🏆 Winners",

                        value:
                            winnerText,

                        inline:
                            false,
                    },

                    {
                        name:
                            "✅ Correct Answer",

                        value:
                            `**${quiz.options[quiz.correctAnswer]}**`,

                        inline:
                            false,
                    },


                    {
                        name:
                            "📚 Did You Know?",

                        value:
                            quiz.explanation,

                        inline:
                            false,
                    },
                    {
                        name:
                            "👥 **Quiz Participants**",

                        value:
                            ` ${totalParticipants} Users\n`,

                        inline:
                            false,
                    },

                )
                .setFooter({
                    text:
                        "WAC • World Adventure Club",
                });

        // ==========================================
        // SEND RESULTS MESSAGE
        // ==========================================

        await quiz.interaction.followUp({
            content:
                winners.length > 0
                    ? winners
                        .map(winner => `<@${winner.userId}>`)
                        .join(" ")
                    : undefined,
            embeds: [
                resultsEmbed,
            ],
        });

    } catch (error) {

        console.error(
            "Failed to finish quiz:",
            error
        );
    }
}

// ==================================================
// MEDALS
// ==================================================

function getMedal(
    index
) {

    const medals = [
        "🥇",
        "🥈",
        "🥉",
        "4️⃣",
        "5️⃣",
    ];

    return (
        medals[index] ||
        "🏅"
    );
}

// ==================================================
// LOGIN
// ==================================================

async function startBot() {
    await client.login(process.env.DISCORD_TOKEN);

}

startBot();
