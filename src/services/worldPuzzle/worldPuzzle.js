const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { createHmac, timingSafeEqual } = crypto;
const {
    ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder,
    AttachmentBuilder, MessageFlags, WebhookClient,
} = require("discord.js");
const { createCanvas, loadImage } = require("@napi-rs/canvas");
const store = require("./worldPuzzleStore");
const puzzlePool = require("./worldPuzzlePool");
const eventRotation = require("../Utils/eventRotation");
const { isQuizBanned, createBanNoticeEmbed } = require("../Utils/quizBan");
const goldenTicketLoyalty = require("../goldenTicket/goldenTicketLoyalty");

function BASE_URL() {
    const configured = process.env.WORLD_PUZZLE_URL || process.env.PUBLIC_URL ||
        process.env.RENDER_EXTERNAL_URL ||
        (process.env.RAILWAY_PUBLIC_DOMAIN ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}` : "") ||
        `http://localhost:${process.env.PORT || 3000}`;
    return configured.replace(/\/$/, "");
}
const CLAIM_ID = "worldpuzzle:claim";
const OPEN_ID = "worldpuzzle:open";
const OPEN_LINK_PREFIX = "worldpuzzle:open-link:";
const GUIDE_ID = "worldpuzzle:guide";
const LEADERBOARD_ID = "worldpuzzle:leaderboard";
const PUZZLE_HTML_PATH = path.join(__dirname, "worldPuzzle.html");
let puzzleHtmlTemplate = null;
let discordClient = null;
const solveInteractions = new Map();
const historyProfileCache = new Map();

function setDiscordClient(client) { discordClient = client; }

function rememberSolveInteraction(sessionId, interaction) {
    const entry = { interaction, expiresAt: Date.now() + 14 * 60 * 1000 };
    solveInteractions.set(String(sessionId), entry);
    const cleanup = setTimeout(() => {
        if (solveInteractions.get(String(sessionId)) === entry) solveInteractions.delete(String(sessionId));
    }, 14 * 60 * 1000);
    cleanup.unref?.();
}

function logPuzzleActivity(activity, user = {}, details = {}) {
    const username = user.globalName || user.displayName || user.username || "Unknown user";
    const userId = user.id || user.userId || "unknown";
    const detailText = Object.entries(details)
        .map(([name, value]) => `${name}=${String(value ?? "none").replace(/[\r\n|]/g, " ")}`)
        .join(" | ");
    console.log(["\u{1F9E9} [WORLD PUZZLE]", activity, `${username} (${userId})`, detailText].filter(Boolean).join(" | "));
}

function cooldownNotice(seconds) {
    const remaining = Math.max(0, Math.ceil(Number(seconds) || 0));
    if (!remaining) return "";
    const hours = Math.ceil(remaining / 3600);
    const resetTimestamp = Math.floor((Date.now() + remaining * 1000) / 1000);
    return `Your reward cooldown is **${hours} hour${hours === 1 ? "" : "s"}**. It resets on <t:${resetTimestamp}:F>.\n\nYou can continue playing, but you won't receive any rewards until your cooldown expires.`;
}

async function puzzlePanel() {
    const embed = new EmbedBuilder().setColor(0x5865F2).setTitle("🧩 World Picture Tile Puzzle Event")
.setDescription(
    "🌍 Solve country picture tile puzzles and earn Mora!\n" 
)
.addFields(
    {
        name: "🎁 Rewards",
        value:
            "🟢 Easy: 10 <:mora:772774919607025665> (3×3)\n" +
            "🟡 Medium: 15 <:mora:772774919607025665> (4×4)\n" +
            "🔴 Hard: 20 <:mora:772774919607025665> (5×5)",
        inline: true
    }
).setFooter({
    text: "🔄 1 swap = 1 move • ⏳ Cooldown limits rewards, not play! • ⚠️ One difficulty rewarded per cooldown."
});;
    const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(OPEN_ID).setLabel("\u{1F9E9} Solve").setStyle(ButtonStyle.Primary),
        new ButtonBuilder().setCustomId(LEADERBOARD_ID).setLabel("\u{1F3C6} Leaderboard").setStyle(ButtonStyle.Secondary),
    );
    return { embeds: [embed], components: [row] };
}

function signSession(userId, username, sessionId, mode = "play") {
    if (!process.env.WORLD_PUZZLE_SECRET) throw new Error("WORLD_PUZZLE_SECRET must be configured for Discord identity verification.");
    const payload = Buffer.from(JSON.stringify({ userId: String(userId), username: String(username || "Player").slice(0, 60), sessionId: String(sessionId), mode: mode === "practice" ? "practice" : "play", expiresAt: Date.now() + 30 * 60 * 1000 })).toString("base64url");
    const signature = createHmac("sha256", process.env.WORLD_PUZZLE_SECRET).update(payload).digest("base64url");
    return `${payload}.${signature}`;
}

function verifySession(token) {
    if (!process.env.WORLD_PUZZLE_SECRET || typeof token !== "string") return null;
    const [payload, signature] = token.split(".");
    if (!payload || !signature) return null;
    const expected = createHmac("sha256", process.env.WORLD_PUZZLE_SECRET).update(payload).digest();
    let received;
    try { received = Buffer.from(signature, "base64url"); } catch { return null; }
    if (received.length !== expected.length || !timingSafeEqual(received, expected)) return null;
    try { const data = JSON.parse(Buffer.from(payload, "base64url").toString()); return data.expiresAt > Date.now() ? data : null; } catch { return null; }
}

function makePuzzleHtml(session, puzzles = puzzlePool.getSeedPuzzles()) {
    if (puzzleHtmlTemplate === null) puzzleHtmlTemplate = fs.readFileSync(PUZZLE_HTML_PATH, "utf8");
    const template = puzzleHtmlTemplate;
    const safePoolJson = JSON.stringify(puzzles).replace(/</g, "\\u003c");
    const dataScript = `const puzzles = ${safePoolJson};`;
    const withPool = template.replace(/const puzzles = \[[\s\S]*?\n\];/, dataScript);
    const identity = verifySession(session);
    const integration = `const session=${JSON.stringify(session)};\n${integrationScript(puzzles.length, identity?.mode === "practice")}`;
    return withPool.replace("</script>", `${integration}\n</script>`);
}

function integrationScript(puzzleCount, practiceMode = false) {
    return `
const practiceMode = ${Boolean(practiceMode)};
loadAttemptHistory();
const originalNewPuzzle = newPuzzle;
let attemptId = null;
let attemptStartedAt = 0;
let serverTimeLimit = 0;
let timeoutAbandonPromise = Promise.resolve();
let forcedPuzzleIndex = null;
const originalSetInterval = window.setInterval.bind(window);
window.setInterval = (callback, delay, ...args) => originalSetInterval(() => {
  if (attemptId && Date.now()-attemptStartedAt >= serverTimeLimit*1000) {
    const expiredAttemptId = attemptId;
    attemptId = null;
    clearInterval(clock);
    solved = true;
    seconds = serverTimeLimit;
    $('timer').textContent = '00:00';
    $('timer').className = 'timer-red';
    timeoutAbandonPromise = fetch('/api/world-puzzle/abandon', {method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify({attemptId:expiredAttemptId})}).catch(()=>{});
    $('timeoutOverlay').hidden = false;
    return;
  }
  callback(...args);
}, delay);

function limitsForSize(n) { return ({3:300,4:180,5:120})[n]; }
async function startTrackedPuzzle(preserveImage = false, excludeCurrent = false) {
  $('imageLoadingText').textContent = 'Starting your challenge...';
  $('imageLoadingOverlay').hidden = false;
  if (attemptId) {
    const abandonedId = attemptId;
    attemptId = null;
    await fetch('/api/world-puzzle/abandon', {method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify({attemptId:abandonedId})}).catch(()=>{});
  }
  const requestedPuzzleUrl = preserveImage && current >= 0 ? puzzles[current].url : null;
  const excludedPuzzleUrl = excludeCurrent && !preserveImage && current >= 0 ? puzzles[current].url : null;
  let response, data;
  try {
    response = await fetch('/api/world-puzzle/start', {method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify({difficulty:({3:'easy',4:'medium',5:'hard'})[size],session,puzzleUrl:requestedPuzzleUrl,excludePuzzleUrl:excludedPuzzleUrl,keepCurrentPicture:Boolean(requestedPuzzleUrl)})});
    data = await response.json();
  } catch {
    $('imageLoadingOverlay').hidden = true;
    alert('Could not connect to start this puzzle. Please try again.');
    return;
  }
  if (!response.ok) { $('imageLoadingOverlay').hidden = true; alert(data.error || 'Could not start this puzzle.'); return; }
  attemptId = data.attemptId;
  serverTimeLimit = data.timeLimitSeconds;
  window.puzzleTimeLimitSeconds = data.timeLimitSeconds;
  attemptStartedAt = 0;
  let selectedIndex = data.puzzle ? puzzles.findIndex(puzzle => puzzle.url === data.puzzle.url) : data.puzzleIndex;
  if (data.puzzle && selectedIndex < 0) {
    puzzles.push(data.puzzle);
    selectedIndex = puzzles.length - 1;
  }
  forcedPuzzleIndex = selectedIndex;
  solved = false;
  window.deferPuzzleClock = true;
  const imageReady = await originalNewPuzzle();
  if (!imageReady) {
    window.deferPuzzleClock = false;
    const failedAttemptId = attemptId;
    attemptId = null;
    fetch('/api/world-puzzle/abandon', {method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify({attemptId:failedAttemptId})}).catch(()=>{});
    return;
  }
  let readyResponse, readyData;
  try {
    readyResponse = await fetch('/api/world-puzzle/ready', {method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify({attemptId,session})});
    readyData = await readyResponse.json();
  } catch {
    readyResponse = {ok:false};
    readyData = {error:'Could not start the puzzle timer. Please try again.'};
  }
  if (!readyResponse.ok) {
    window.deferPuzzleClock = false;
    const failedAttemptId = attemptId;
    attemptId = null;
    $('imageLoadingOverlay').hidden = true;
    $('board').style.display = 'none';
    $('hint').style.display = 'none';
    fetch('/api/world-puzzle/abandon', {method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify({attemptId:failedAttemptId})}).catch(()=>{});
    alert(readyData.error || 'Could not start the puzzle timer. Please try again.');
    return;
  }
  attemptStartedAt = Date.now();
  window.deferPuzzleClock = false;
  $('imageLoadingOverlay').hidden = true;
  startPuzzleClock();
}
async function finishTrackedPuzzle() {
  if (!attemptId) {
    originalShowResult();
    $('copyFactStatus').textContent = 'Your fact is ready to copy. Reopen the puzzle from Discord if the solve was not recorded.';
    return;
  }
  const solvedAttempt = attemptId;
  attemptId = null;
  const elapsedSeconds = Math.max(1, Math.floor((Date.now()-attemptStartedAt)/1000));
  $('imageStatus').hidden = true;
  $('processingOverlay').hidden = false;
  setProcessingMessage(practiceMode ? 'Saving your practice result. Please wait...' : 'Saving your result. Processing reward and publishing the Discord announcement. Please wait...');
  for (let retry = 0; retry < 12; retry++) {
    try {
      const response = await fetch('/api/world-puzzle/solve', {method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify({attemptId:solvedAttempt,moves,timeSeconds:elapsedSeconds})});
      const data = await response.json();
      if (response.ok && data.practiceComplete) {
        $('processingOverlay').hidden = true;
        loadAttemptHistory();
        originalShowResult();
        $('copyFactStatus').textContent = 'Practice complete! No reward was claimed, and this puzzle remains available in Play Mode.';
        return;
      }
      if (response.ok && data.announcementSent) {
        setProcessingMessage('Announcement published on Discord. Opening your result...');
        await new Promise(resolve => setTimeout(resolve, 450));
        $('processingOverlay').hidden = true;
        loadAttemptHistory();
        originalShowResult();
        $('copyFactStatus').textContent = 'Reward claimed and announced in Discord!';
        return;
      }
      if (!response.ok) {
        setProcessingMessage((data.error || 'Could not save your result.') + ' Retrying...');
      } else if (data.autoClaimed) {
        setProcessingMessage(data.claimMessage || 'Reward processed. Publishing announcement on Discord...');
      } else {
        setProcessingMessage(data.claimMessage || 'Processing your reward. Please wait...');
      }
    } catch {
      setProcessingMessage('Could not reach the server. Retrying your result...');
    }
    await new Promise(resolve => setTimeout(resolve, 1500));
  }
  setProcessingMessage('Your result is saved. Still waiting for the Discord announcement; please keep this page open.');
}
function setProcessingMessage(message) {
  $('processingMessage').textContent = message;
}
const originalShowResult = showResult;
showResult = function() { clearInterval(clock); solved = true; void finishTrackedPuzzle(); };
let preservePuzzleOnStart = false;
$('startGame').onclick = () => { $('difficultyOverlay').style.display='none'; const keepImage=preservePuzzleOnStart; preservePuzzleOnStart=false; startTrackedPuzzle(keepImage); };
$('newPuzzle').onclick = () => { preservePuzzleOnStart=false; $('difficultyOverlay').style.display='flex'; };
$('changeDifficulty').onclick = () => {
  preservePuzzleOnStart=current>=0;
  clearInterval(clock);
  $('difficultyOverlay').style.display='none';
  $('imageLoadingText').textContent='Preparing difficulty options...';
  $('imageLoadingOverlay').hidden=false;
  setTimeout(() => {
    $('imageLoadingOverlay').hidden=true;
    $('difficultyOverlay').style.display='flex';
  }, 300);
};
$('retrySamePuzzle').onclick = async () => {
  $('timeoutOverlay').hidden = true;
  await timeoutAbandonPromise;
  startTrackedPuzzle(true);
};
$('retryAnotherPuzzle').onclick = async () => {
  $('timeoutOverlay').hidden = true;
  await timeoutAbandonPromise;
  startTrackedPuzzle(false, true);
};
`;
}

async function startAttempt(body, availablePuzzles = puzzlePool.getSeedPuzzles()) {
    const difficulty = String(body.difficulty || "").toLowerCase();
    const config = store.DIFFICULTIES[difficulty];
    if (!config) return { status: 400, body: { error: "Choose easy, medium, or hard." } };
    const identity = verifySession(body.session);
    if (!identity) { logPuzzleActivity("START BLOCKED", {}, { reason: "invalid session" }); return { status: 401, body: { error: "This puzzle session expired. Reopen the Solve link in Discord." } }; }
    const logUser = { id: identity.userId, username: identity.username };
    const ban = await isQuizBanned(store.redis, identity.userId);
    if (ban.banned) return { status: 403, body: { error: `You are blocked from World Puzzle participation: ${ban.reason}` } };
    const [event, savedSession] = await Promise.all([store.getEvent(), store.getSession(identity.sessionId)]);
    if (!event.active) { logPuzzleActivity("START BLOCKED", logUser, { difficulty, reason: "event inactive" }); return { status: 403, body: { error: "The puzzle event is not active." } }; }
    if (!savedSession || savedSession.userId !== identity.userId) { logPuzzleActivity("START BLOCKED", logUser, { reason: "session expired" }); return { status: 401, body: { error: "This Discord puzzle session is no longer active. Reopen Solve in Discord." } }; }
    const attemptId = crypto.randomUUID();
    const practiceMode = savedSession.mode === "practice";
    const rewardMode = !practiceMode && await eventRotation.isRewardActive("puzzle");
    const uniqueKeysFor = candidate => [
        `puzzle:${`${candidate.country}:${candidate.title}`.toLowerCase()}`,
        `image:${puzzlePool.imageKey(candidate.url)}`,
    ];
    const requestedPuzzleUrl = typeof body.puzzleUrl === "string" ? body.puzzleUrl : "";
    const excludedPuzzleUrl = typeof body.excludePuzzleUrl === "string" ? body.excludePuzzleUrl : "";
    let puzzleIndex = -1;
    let reservedKeys = null;
    if (!availablePuzzles.length) return { status: 503, body: { error: "No puzzle pictures are available right now. Please try again shortly." } };
    if (practiceMode && body.keepCurrentPicture && requestedPuzzleUrl) {
        puzzleIndex = availablePuzzles.findIndex(candidate => candidate.url === requestedPuzzleUrl);
    } else if (practiceMode) {
        const practiceIndexes = availablePuzzles.map((candidate, index) => ({ candidate, index }))
            .filter(entry => !excludedPuzzleUrl || entry.candidate.url !== excludedPuzzleUrl)
            .map(entry => entry.index);
        if (practiceIndexes.length) puzzleIndex = practiceIndexes[crypto.randomInt(0, practiceIndexes.length)];
    } else if (body.keepCurrentPicture && requestedPuzzleUrl) {
        const candidateIndex = availablePuzzles.findIndex(candidate => candidate.url === requestedPuzzleUrl);
        if (candidateIndex >= 0) {
            const keys = uniqueKeysFor(availablePuzzles[candidateIndex]);
            if (await store.reservePuzzle(keys, attemptId, config.timeLimitSeconds + 60)) {
                puzzleIndex = candidateIndex;
                reservedKeys = keys;
            }
        }
    } else {
        const usedKeys = new Set((await store.getGloballyUsedPuzzleKeys() || []).map(String));
        const candidates = availablePuzzles.map((candidate, index) => ({ candidate, index, keys: uniqueKeysFor(candidate) }))
            .filter(entry => entry.candidate.url !== excludedPuzzleUrl && entry.keys.every(key => !usedKeys.has(key)))
            .sort(() => Math.random() - 0.5);
        for (const entry of candidates) {
            if (await store.reservePuzzle(entry.keys, attemptId, config.timeLimitSeconds + 60)) {
                puzzleIndex = entry.index;
                reservedKeys = entry.keys;
                break;
            }
        }
        if (puzzleIndex < 0) {
            puzzlePool.addMorePuzzles().catch(error => console.error("🧩 [WORLD PUZZLE] Could not add fresh pictures:", error));
            return { status: 409, body: { error: "All available puzzles have already been solved or are in progress. New unique puzzles are being added; please try again shortly." } };
        }
    }
    if (puzzleIndex < 0) {
        puzzlePool.addMorePuzzles().catch(error => console.error("🧩 [WORLD PUZZLE] Could not add fresh pictures:", error));
        return { status: 409, body: { error: "No other picture is available right now. New puzzles are being added; please try again shortly." } };
    }
    const puzzle = availablePuzzles[puzzleIndex];
    const attempt = { id: attemptId, mode: rewardMode ? "play" : "practice", rotationPractice: !practiceMode && !rewardMode, puzzleUniqueKeys: reservedKeys, userId: identity.userId, username: identity.username, globalName: savedSession.globalName || identity.username, discordUsername: savedSession.discordUsername || identity.username, difficulty, reward: rewardMode ? config.reward : 0, startedAt: Date.now(), timeLimitSeconds: config.timeLimitSeconds, size: config.size, puzzleIndex, puzzle: puzzle ? { country: puzzle.country, category: puzzle.category, title: puzzle.title, fact: puzzle.fact, url: puzzle.url } : null, status: "playing" };
    attempt.sessionId = identity.sessionId;
    if (!(await store.registerActiveAttempt(attempt))) {
        await store.releasePuzzleReservation(reservedKeys, attempt.id);
        logPuzzleActivity("START BLOCKED", logUser, { reason: "attempt already active" });
        return { status: 409, body: { error: "You already have a puzzle in progress. Finish it or wait for its timer to expire." } };
    }
    await Promise.all([
        store.createAttempt(attempt),
        store.setSessionAttempt(attempt.sessionId, attempt.id),
        store.recordDailyPlay(identity.userId, attempt.mode, attempt.startedAt),
    ]);
    logPuzzleActivity(practiceMode ? "PRACTICE STARTED" : "PUZZLE STARTED", logUser, { difficulty, reward: attempt.reward, size: `${config.size}x${config.size}`, timeLimitSeconds: config.timeLimitSeconds, attemptId: attempt.id });
    return { status: 200, body: { attemptId: attempt.id, size: config.size, timeLimitSeconds: config.timeLimitSeconds, puzzleIndex, puzzle: attempt.puzzle } };
}

async function markAttemptReady(body) {
    const identity = verifySession(body.session);
    if (!identity) return { status: 401, body: { error: "This puzzle session expired. Reopen the Solve link in Discord." } };
    const attempt = await store.getAttempt(String(body.attemptId || ""));
    if (!attempt || attempt.status !== "playing" || attempt.sessionId !== identity.sessionId || attempt.userId !== identity.userId) {
        return { status: 404, body: { error: "This puzzle attempt is no longer active. Start another challenge." } };
    }
    if (attempt.readyAt) {
        return { status: 200, body: { startedAt: attempt.startedAt } };
    }
    const activeRefreshed = await store.refreshActiveAttempt(attempt.userId, attempt.id, attempt.timeLimitSeconds + 60);
    if (!Number(activeRefreshed)) return { status: 409, body: { error: "This puzzle attempt expired before it was ready. Start another challenge." } };
    if (attempt.mode !== "practice" && !attempt.rotationPractice && attempt.puzzleUniqueKeys?.length && !(await store.reservePuzzle(attempt.puzzleUniqueKeys, attempt.id, attempt.timeLimitSeconds + 60))) {
        attempt.status = "expired";
        attempt.expiredAt = Date.now();
        await Promise.all([store.saveAttempt(attempt), store.clearActiveAttempt(attempt.userId, attempt.id)]);
        return { status: 409, body: { error: "This picture is no longer available. Start a new puzzle to continue." } };
    }
    attempt.startedAt = Date.now();
    attempt.readyAt = attempt.startedAt;
    await store.saveAttempt(attempt);
    logPuzzleActivity(attempt.mode === "practice" ? "PRACTICE READY" : "PUZZLE READY", { id: identity.userId, username: identity.username }, { difficulty: attempt.difficulty, attemptId: attempt.id });
    return { status: 200, body: { startedAt: attempt.startedAt } };
}

function isSessionValid(session) { return Boolean(verifySession(session)); }
function logPageOpened(sessionToken) {
    const identity = verifySession(sessionToken);
    if (identity) logPuzzleActivity("PUZZLE PAGE OPENED", { id: identity.userId, username: identity.username }, {});
}

async function getAttemptHistory(sessionToken, view, difficulty) {
    const identity = verifySession(sessionToken);
    if (!identity) return { status: 401, body: { error: "Your puzzle session expired. Reopen Solve in Discord." } };
    const savedSession = await store.getSession(identity.sessionId);
    if (!savedSession || String(savedSession.userId) !== identity.userId) return { status: 401, body: { error: "Your puzzle session expired. Reopen Solve in Discord." } };
    const validViews = new Set(["my-recent", "global-recent", "global-best", "my-best"]);
    const validDifficulties = new Set(["all", "easy", "medium", "hard"]);
    if (!validViews.has(view) || !validDifficulties.has(difficulty)) return { status: 400, body: { error: "Choose a valid attempt-history view and difficulty." } };
    const items = await store.getAttemptHistory({ view, userId: identity.userId, difficulty, limit: view.endsWith("best") ? 10 : 25 });
    const profilePromises = new Map();
    const profiles = await Promise.all(items.map(async item => {
        const cacheKey = String(item.userId);
        if (!profilePromises.has(cacheKey)) profilePromises.set(cacheKey, (async () => {
            const cached = historyProfileCache.get(cacheKey);
            if (cached && cached.expiresAt > Date.now()) return cached.profile;
            let profile = { globalName: item.globalName || item.username, avatarUrl: null };
            if (discordClient && cacheKey) {
                try {
                    const user = discordClient.users.cache.get(cacheKey) || await discordClient.users.fetch(cacheKey);
                    profile = {
                        globalName: user.globalName || item.globalName || item.username,
                        avatarUrl: user.displayAvatarURL({ size: 64, extension: "png" }),
                    };
                } catch { /* Use the name saved with the attempt when Discord cannot resolve this profile. */ }
            }
            historyProfileCache.set(cacheKey, { profile, expiresAt: Date.now() + 30 * 60 * 1000 });
            if (historyProfileCache.size > 500) historyProfileCache.delete(historyProfileCache.keys().next().value);
            return profile;
        })());
        return { ...item, ...await profilePromises.get(cacheKey) };
    }));
    return { status: 200, body: { items: profiles } };
}

async function completeAttempt(body) {
    const attempt = await store.getAttempt(String(body.attemptId || ""));
    if (attempt && ["practice-completed", "rotation-practice-completed"].includes(attempt.status)) {
        return { status: 200, body: { completed: true, attemptId: attempt.id, practiceComplete: true } };
    }
    if (attempt?.status === "claimed") {
        const claim = await store.getClaim(attempt.id);
        if (claim?.announcementSentAt) return { status: 200, body: { completed: true, attemptId: attempt.id, autoClaimed: true, announcementSent: true } };
        try {
            const session = await store.getSession(attempt.sessionId);
            if (!claim) return { status: 200, body: { completed: true, attemptId: attempt.id, autoClaimed: true, announcementSent: false, claimMessage: "Your reward is claimed; the announcement is still pending." } };
            await publishSolveFollowup(session, claim);
            return { status: 200, body: { completed: true, attemptId: attempt.id, autoClaimed: true, announcementSent: true } };
        } catch (error) {
            console.error("[WORLD PUZZLE] Announcement retry failed:", error);
            return { status: 200, body: { completed: true, attemptId: attempt.id, autoClaimed: true, announcementSent: false, claimMessage: "Your reward is claimed; the Discord announcement is still pending." } };
        }
    }
    if (attempt?.status === "solved") {
        let autoClaim = { claimed: false };
        try { autoClaim = await claimSolvedAttemptAutomatically(attempt); }
        catch (error) { console.error("[WORLD PUZZLE] Automatic reward claim retry failed:", error); }
        return { status: 200, body: { completed: true, attemptId: attempt.id, autoClaimed: autoClaim.claimed === true, announcementSent: autoClaim.announcementSent === true, claimMessage: autoClaim.message || null } };
    }
    if (!attempt || attempt.status !== "playing") {
        if (attempt) logPuzzleActivity("SOLVE REJECTED", { id: attempt.userId, username: attempt.username }, { reason: attempt.status, attemptId: attempt.id });
        return { status: 404, body: { error: "This puzzle attempt is invalid or already finished." } };
    }
    const ban = await isQuizBanned(store.redis, attempt.userId);
    if (ban.banned) return { status: 403, body: { error: `You are blocked from World Puzzle participation: ${ban.reason}` } };
    const moves = Number(body.moves), timeSeconds = Number(body.timeSeconds);
    if (Date.now() < attempt.startedAt + 1000) { logPuzzleActivity("SOLVE REJECTED", { id: attempt.userId, username: attempt.username }, { reason: "too fast", attemptId: attempt.id }); return { status: 400, body: { error: "This puzzle was completed too quickly." } }; }
    if (!Number.isInteger(moves) || moves < 0 || moves > 100000 || !Number.isInteger(timeSeconds) || timeSeconds < 1 || timeSeconds > attempt.timeLimitSeconds || Date.now() - attempt.startedAt > (attempt.timeLimitSeconds + 15) * 1000) { logPuzzleActivity("SOLVE REJECTED", { id: attempt.userId, username: attempt.username }, { reason: "invalid solve stats", moves, timeSeconds, attemptId: attempt.id }); return { status: 400, body: { error: "The solve time or move count is invalid." } }; }
    if (Math.abs((Date.now() - attempt.startedAt) / 1000 - timeSeconds) > 5) { logPuzzleActivity("SOLVE REJECTED", { id: attempt.userId, username: attempt.username }, { reason: "time mismatch", moves, timeSeconds, attemptId: attempt.id }); return { status: 400, body: { error: "The recorded time does not match this attempt." } }; }
    if (attempt.mode === "practice") {
        Object.assign(attempt, { status: attempt.rotationPractice ? "rotation-practice-completed" : "practice-completed", moves, timeSeconds, solvedAt: Date.now() });
        await store.saveAttempt(attempt);
        await store.clearActiveAttempt(attempt.userId, attempt.id);
        try { await store.saveAttemptHistory(attempt); }
        catch (error) { console.error("🧩 [WORLD PUZZLE] Could not save practice history:", error); }
        logPuzzleActivity(attempt.rotationPractice ? "ROTATION PRACTICE COMPLETED" : "PRACTICE COMPLETED", { id: attempt.userId, username: attempt.username }, { difficulty: attempt.difficulty, moves, timeSeconds, attemptId: attempt.id });
        return { status: 200, body: { practiceComplete: true, rotationPractice: Boolean(attempt.rotationPractice), attemptId: attempt.id } };
    }
    const code = crypto.randomBytes(5).toString("hex").toUpperCase();
    Object.assign(attempt, { status: "solved", moves, timeSeconds, solvedAt: Date.now(), code });
    await store.saveAttempt(attempt);
    if (attempt.puzzleUniqueKeys?.length) await store.markPuzzleSolved(attempt.puzzleUniqueKeys, attempt.id);
    await store.clearActiveAttempt(attempt.userId, attempt.id);
    try { await store.saveAttemptHistory(attempt); }
    catch (error) { console.error("🧩 [WORLD PUZZLE] Could not save attempt history:", error); }
    await store.saveAnswerCode(code, attempt);
    await store.setSessionAttempt(attempt.sessionId, attempt.id);
    logPuzzleActivity("PUZZLE SOLVED", { id: attempt.userId, username: attempt.username }, { difficulty: attempt.difficulty, moves, timeSeconds, reward: attempt.reward, attemptId: attempt.id });
    let autoClaim = { claimed: false };
    try { autoClaim = await claimSolvedAttemptAutomatically(attempt); }
    catch (error) { console.error("🧩 [WORLD PUZZLE] Automatic reward claim failed:", error); }
    return { status: 200, body: { code, attemptId: attempt.id, reward: attempt.reward, autoClaimed: autoClaim.claimed, announcementSent: autoClaim.announcementSent === true, claimMessage: autoClaim.message || null } };
}

async function abandonAttempt(body) {
    const attempt = await store.getAttempt(String(body.attemptId || ""));
    if (!attempt || attempt.status !== "playing") return { status: 200, body: { abandoned: false } };
    attempt.status = "expired";
    attempt.expiredAt = Date.now();
    await store.saveAttempt(attempt);
    await store.clearActiveAttempt(attempt.userId, attempt.id);
    if (attempt.puzzleUniqueKeys?.length) await store.releasePuzzleReservation(attempt.puzzleUniqueKeys, attempt.id);
    logPuzzleActivity("PUZZLE ABANDONED", { id: attempt.userId, username: attempt.username }, { difficulty: attempt.difficulty, attemptId: attempt.id });
    return { status: 200, body: { abandoned: true } };
}

async function redeemCode({ userId, username, displayName, client, channelId = null, messageId = null }, code) {
    code = String(code || "").trim().toUpperCase();
    const ban = await isQuizBanned(store.redis, userId);
    if (ban.banned) return { error: `You are blocked from World Puzzle participation: ${ban.reason}` };
    const attempt = await store.getAnswerCode(code);
    if (!attempt) { logPuzzleActivity("REWARD CLAIM FAILED", { id: userId, username }, { reason: "code missing or expired" }); return { error: "That code is invalid or expired. Codes last 5 minutes after a solve." }; }
    if (attempt.userId !== String(userId)) { logPuzzleActivity("REWARD CLAIM FAILED", { id: userId, username }, { reason: "different player" }); return { error: "This answer code belongs to another Discord account." }; }
    if (!(await eventRotation.isRewardActive("puzzle"))) return { error: `Puzzle rewards are currently off rotation. ${await eventRotation.notice("puzzle")} You can keep playing for practice.` };
    const cooldownConfig = store.getCooldownConfig();
    const immune = store.isCooldownImmune(attempt.userId);
    const cooldownHours = store.getRandomCooldownHours(attempt.difficulty);
    if (cooldownConfig.enabled && !immune && cooldownHours > 0) {
        const claimed = await store.claimCooldown(attempt.userId, cooldownHours);
        if (!claimed) {
            const remaining = await store.getCooldownSeconds(attempt.userId);
            logPuzzleActivity("REWARD CLAIM FAILED", { id: userId, username }, { reason: "cooldown", difficulty: attempt.difficulty, remainingSeconds: remaining });
            return { error: cooldownNotice(remaining) || "Your reward cooldown is active. Try again after it resets." };
        }
    }
    const claim = await store.claimAnswerCode(code, userId, Date.now(), username || displayName);
    if (!claim) { logPuzzleActivity("REWARD CLAIM FAILED", { id: userId, username }, { reason: "already claimed or expired" }); return { error: "That code is invalid, expired, or already claimed." }; }
    if (claim.wrongUser) { logPuzzleActivity("REWARD CLAIM FAILED", { id: userId, username }, { reason: "different player" }); return { error: "This answer code belongs to another Discord account." }; }
    try {
        const { createPaymentTransaction } = require("../paymentSystem/paymentService");
        const paymentUsername = username || claim.username;
        const transaction = await createPaymentTransaction({ client, winnerId: userId, displayName: paymentUsername, username: paymentUsername, eventName: "World Picture Tile Puzzle", eventType: "World Puzzle", reward: claim.reward, sourceChannelId: channelId, sourceMessageId: messageId, transactionId: `WJP-${claim.id}` });
        claim.transactionId = transaction.transactionId;
        await goldenTicketLoyalty.recordCompletion({ event: "puzzle", userId, completionId: claim.id, completedAt: claim.solvedAt, reward: claim.reward, transactionId: transaction.transactionId });
    } catch (error) {
        console.error("\u{1F9E9} [WORLD PUZZLE] Payment queue failed:", error);
        return { error: "Could not queue the Mora reward. Please try claiming it again." };
    }
    logPuzzleActivity("REWARD CLAIMED", { id: userId, username: displayName || username }, { difficulty: claim.difficulty, moves: claim.moves, timeSeconds: claim.timeSeconds, reward: claim.reward, attemptId: claim.id });
    return { claim };
}

function claimAnnouncementText(claim) {
    const difficulty = claim.difficulty.charAt(0).toUpperCase() + claim.difficulty.slice(1);
    return `🎉 <@${claim.userId}> solved the World Puzzle **${difficulty} Mode** in **${claim.moves} moves (${claim.timeSeconds}s)** and earned <:mora:1503931162525962333> \`${claim.reward} Mora\` `;
}

async function publishSolveFollowup(session, claim) {
    if (Date.now() >= Number(session?.interactionExpiresAt || 0)) {
        throw new Error("The Solve interaction follow-up token has expired.");
    }
    const payload = {
        content: claimAnnouncementText(claim),
        allowedMentions: { users: [claim.userId] },
    };
    const cached = solveInteractions.get(String(session.id));
    if (cached && Date.now() < cached.expiresAt) {
        await cached.interaction.followUp(payload);
        solveInteractions.delete(String(session.id));
    } else {
        if (!discordClient || !session?.applicationId || !session?.interactionToken) {
            throw new Error("The Solve interaction is not available for a follow-up.");
        }
        const webhook = new WebhookClient({ id: session.applicationId, token: session.interactionToken });
        try {
            await webhook.send(payload);
        } finally {
            webhook.destroy();
        }
    }
    await store.markClaimAnnouncementSent(claim.id);
}

async function claimSolvedAttemptAutomatically(attempt) {
    const session = await store.getSession(attempt.sessionId);
    if (!session?.interactionToken || Date.now() >= Number(session.interactionExpiresAt || 0)) {
        return { claimed: false, message: "Use Claim Reward in Discord to finish claiming." };
    }
    let discordUsername = session.discordUsername || discordClient?.users?.cache?.get(attempt.userId)?.username;
    if (!discordUsername && discordClient) {
        try { discordUsername = (await discordClient.users.fetch(attempt.userId)).username; }
        catch { discordUsername = attempt.username; }
    }
    const result = await redeemCode({
        userId: attempt.userId,
        username: discordUsername || attempt.username,
        displayName: discordUsername || attempt.username,
        client: discordClient,
        channelId: session.sourceChannelId || null,
        messageId: session.sourceMessageId || null,
    }, attempt.code);
    if (result.error) return { claimed: false, message: result.error };
    try {
        await publishSolveFollowup(session, result.claim);
        return { claimed: true, announcementSent: true };
    } catch (error) {
        console.error("🧩 [WORLD PUZZLE] Automatic public follow-up failed:", error);
        return { claimed: true, announcementSent: false, message: "Your reward was claimed. Use Claim Reward in Discord to post the announcement." };
    }
}

async function claimCode(interaction, code) {
    return redeemCode({
        userId: interaction.user.id,
        username: interaction.user.username,
        displayName: interaction.member?.displayName || interaction.user.globalName || interaction.user.username,
        client: interaction.client,
        channelId: interaction.channelId,
        messageId: interaction.message?.id || null,
    }, code);
}

async function claimSessionReward(interaction, sessionId) {
    logPuzzleActivity("REWARD CLAIM PRESSED", interaction.user, {});
    const session = await store.getSession(sessionId);
    if (!session || session.userId !== interaction.user.id) return { error: "Your puzzle controls expired. Press Solve again to start a fresh challenge." };
    const attemptId = await store.getSessionAttempt(sessionId);
    if (!attemptId) return { error: "No completed puzzle is linked to this session yet. Solve a puzzle first." };
    const attempt = await store.getAttempt(attemptId);
    if (!attempt || attempt.sessionId !== sessionId || attempt.userId !== interaction.user.id) return { error: "No completed puzzle is linked to this session yet. Solve a puzzle first." };
    if (attempt.status === "claimed") {
        const claim = await store.getClaim(attempt.id);
        if (!claim || claim.announcementSentAt) return { alreadyClaimed: true };
        return { claim, announcementPending: true };
    }
    if (attempt.status === "playing" || (attempt.status === "solved" && !attempt.code)) {
        return { error: "Your completed result may still be saving. Please wait a moment, then press **Claim Reward** again." };
    }
    if (attempt.status !== "solved") return { error: "Finish a puzzle first, then press Claim Reward." };
    if (!(await store.getAnswerCode(attempt.code))) return { error: "That solve has expired. Start another challenge and try again." };
    return redeemCode({
        userId: interaction.user.id,
        username: interaction.user.username,
        displayName: interaction.member?.displayName || interaction.user.globalName || interaction.user.username,
        client: interaction.client,
        channelId: interaction.channelId,
        messageId: interaction.message?.id || null,
    }, attempt.code);
}

function guideEmbed() {
    const cooldownConfig = store.getCooldownConfig();
    const cooldownText = !cooldownConfig.enabled
        ? "Cooldowns are currently disabled."
        : `Easy: ${cooldownConfig.ranges.easy.min}-${cooldownConfig.ranges.easy.max}h | Medium: ${cooldownConfig.ranges.medium.min}-${cooldownConfig.ranges.medium.max}h | Hard: ${cooldownConfig.ranges.hard.min}-${cooldownConfig.ranges.hard.max}h.`;
    return new EmbedBuilder().setColor(0x57F287).setTitle("\u{1F4D6} Picture Tile Puzzle Guide")
    .setDescription("Open the puzzle from the Discord event panel, choose a difficulty, and drag pieces or tap two tiles until the picture is restored. Each swap counts as one move. A valid solve automatically claims and announces its reward; the Claim Reward button is a backup.")
    .addFields(
        { name: "\u{1F381} Difficulties & rewards", value: "Easy | 3x3 | 5 minutes | 10 Mora\nMedium | 4x4 | 3 minutes | 20 Mora\nHard | 5x5 | 2 minutes | 30 Mora" },
        { name: "\u{1F91D} Claiming", value: "Rewards are claimed and announced automatically after a valid solve. Use **Claim Reward** only if automatic claiming or its announcement needs a retry." },
        { name: "\u{23F3} Cooldown", value: cooldownText },
        { name: "\u{1F3C6} Leaderboard", value: "See the top 10 solvers. Rankings refresh daily." },
    ).setFooter({ text: "World Adventure Club | Play fairly and claim your own solve" });
}

const PUZZLE_LEADERBOARD_SVGS = {
    medal: {
        gold: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><path d="M14 3h15l7 25H20Z" fill="#e45a63"/><path d="M35 3h15l-7 25H29Z" fill="#5d8de0"/><circle cx="32" cy="40" r="19" fill="#ffd45a" stroke="#c78d2b" stroke-width="3"/><path d="m32 28 3.5 7 7.5 1-5.5 5.3 1.3 7.7-6.8-3.6-6.8 3.6 1.3-7.7L21 36l7.5-1Z" fill="#fff4c5"/></svg>',
        silver: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><path d="M14 3h15l7 25H20Z" fill="#e45a63"/><path d="M35 3h15l-7 25H29Z" fill="#5d8de0"/><circle cx="32" cy="40" r="19" fill="#dfe8f4" stroke="#8e9db1" stroke-width="3"/><path d="m32 28 3.5 7 7.5 1-5.5 5.3 1.3 7.7-6.8-3.6-6.8 3.6 1.3-7.7L21 36l7.5-1Z" fill="#fff"/></svg>',
        bronze: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><path d="M14 3h15l7 25H20Z" fill="#e45a63"/><path d="M35 3h15l-7 25H29Z" fill="#5d8de0"/><circle cx="32" cy="40" r="19" fill="#ce9068" stroke="#925b3b" stroke-width="3"/><path d="m32 28 3.5 7 7.5 1-5.5 5.3 1.3 7.7-6.8-3.6-6.8 3.6 1.3-7.7L21 36l7.5-1Z" fill="#ffead9"/></svg>'
    },
    puzzle: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><path d="M8 8h16a8 8 0 1 1 16 0h16v16a8 8 0 1 0 0 16v16H40a8 8 0 1 0-16 0H8V40a8 8 0 1 0 0-16Z" fill="#9bbcff" stroke="#d8e5ff" stroke-width="3"/></svg>'
};
let puzzleLeaderboardIcons;

async function getPuzzleLeaderboardIcons() {
    if (!puzzleLeaderboardIcons) {
        puzzleLeaderboardIcons = Promise.all([
            ...Object.entries(PUZZLE_LEADERBOARD_SVGS.medal).map(async ([rank, svg]) => [rank, await loadImage(Buffer.from(svg))]),
            loadImage(Buffer.from(PUZZLE_LEADERBOARD_SVGS.puzzle)).then(image => ["puzzle", image])
        ]).then(entries => Object.fromEntries(entries));
    }
    return puzzleLeaderboardIcons;
}

function roundedLeaderboardRect(ctx, x, y, width, height, radius) {
    ctx.beginPath();
    ctx.roundRect(x, y, width, height, radius);
}

async function leaderboardImage(client) {
    const completedAttempts = await store.getDailyCompletedAttempts();
    const playStats = await store.getDailyPlayStats();
    const moraDistributed = (await store.getDailyClaims()).reduce((total, claim) => total + (Number(claim.reward) || 0), 0);
    const icons = await getPuzzleLeaderboardIcons();
    const difficultyPriority = { hard: 0, medium: 1, easy: 2 };
    const comparePuzzleClaims = (a, b) =>
        (difficultyPriority[String(a.difficulty).toLowerCase()] ?? 3) - (difficultyPriority[String(b.difficulty).toLowerCase()] ?? 3) ||
        a.timeSeconds - b.timeSeconds || a.moves - b.moves;
    const bestByPlayer = new Map();
    for (const attempt of completedAttempts) {
        const current = bestByPlayer.get(String(attempt.userId));
        if (!current || comparePuzzleClaims(attempt, current) < 0) {
            bestByPlayer.set(String(attempt.userId), attempt);
        }
    }
    const entries = [...bestByPlayer.values()]
        .map(entry => ({ ...entry, daily: playStats.byUser?.[String(entry.userId)] || { attempts: 0, play: 0, practice: 0 } }))
        .sort(comparePuzzleClaims)
        .slice(0, 10);
    const avatars = new Map();
    const usernames = new Map();
    await Promise.all(entries.map(async entry => {
        let user;
        try {
            user = await client.users.fetch(String(entry.userId));
            usernames.set(String(entry.userId), user.username);
        } catch { return; /* Fall back to the username stored with the claim. */ }
        try { avatars.set(String(entry.userId), await loadImage(user.displayAvatarURL({ extension: "png", size: 64 }))); }
        catch { /* Draw the SVG fallback avatar when the profile image is unavailable. */ }
    }));

    const width = 1000, top = 112, rowHeight = 58;
    const leaderboardSlots = 10;
    const panelHeight = 54 + leaderboardSlots * rowHeight;
    const height = top + panelHeight + 48;
    const canvas = createCanvas(width, height), ctx = canvas.getContext("2d");
    const bg = ctx.createLinearGradient(0, 0, width, height);
    bg.addColorStop(0, "#0b1425"); bg.addColorStop(0.55, "#15253e"); bg.addColorStop(1, "#101b31");
    ctx.fillStyle = bg; ctx.fillRect(0, 0, width, height);
    const glow = ctx.createRadialGradient(600, 0, 10, 600, 0, 650);
    glow.addColorStop(0, "rgba(87,132,211,.20)"); glow.addColorStop(1, "rgba(87,132,211,0)");
    ctx.fillStyle = glow; ctx.fillRect(0, 0, width, height);
    ctx.drawImage(icons.puzzle, 42, 28, 52, 52);
    ctx.fillStyle = "#f5f7ff"; ctx.font = "700 30px Sans"; ctx.fillText("WORLD PICTURE TILE PUZZLE", 108, 56);
    ctx.fillStyle = "#9eafca"; ctx.font = "500 16px Sans"; ctx.fillText("DAILY TOP 10 · BEST DIFFICULTY, THEN FASTEST TIME", 110, 82);

    const left = 42, rowWidth = 916;
    roundedLeaderboardRect(ctx, left, top, rowWidth, panelHeight, 20);
    ctx.fillStyle = "rgba(13,23,40,.86)"; ctx.fill();
    ctx.strokeStyle = "rgba(160,183,220,.16)"; ctx.lineWidth = 1; ctx.stroke();
    ctx.fillStyle = "#7487a4"; ctx.font = "600 11px Sans";
    ctx.fillText("RANK", left + 24, top + 35);
    ctx.fillText("USERNAME", left + 100, top + 35);
    ctx.fillText("DIFFICULTY", left + 405, top + 35);
    ctx.fillText("MODES", left + 510, top + 35);
    ctx.textAlign = "center"; ctx.fillText("ATTEMPTS", left + 668, top + 35); ctx.fillText("MOVES", left + 770, top + 35); ctx.fillText("TIME", left + 870, top + 35); ctx.textAlign = "left";

    for (let i = 0; i < leaderboardSlots; i++) {
        const y = top + 48 + i * rowHeight;
        roundedLeaderboardRect(ctx, left + 14, y, rowWidth - 28, 50, 10);
        const entry = entries[i];
        ctx.fillStyle = entry
            ? (i < 3 ? ["rgba(255,211,95,.12)", "rgba(205,218,235,.10)", "rgba(210,145,105,.10)"][i] : (i % 2 ? "rgba(255,255,255,.025)" : "rgba(255,255,255,.055)"))
            : "rgba(255,255,255,.018)";
        ctx.fill();
        if (!entry) {
            ctx.fillStyle = "#53647e"; ctx.font = "600 12px Sans"; ctx.textAlign = "center";
            ctx.fillText(String(i + 1).padStart(2, "0"), left + 36, y + 31);
            ctx.textAlign = "left"; ctx.fillStyle = "#62728b"; ctx.font = "500 12px Sans";
            ctx.fillText(entries.length ? "Open spot" : (i === 0 ? "No puzzle solves claimed today" : "Open spot"), left + 115, y + 31);
            continue;
        }
        if (i < 3) ctx.drawImage(icons[["gold", "silver", "bronze"][i]], left + 22, y + 7, 28, 28);
        else { ctx.fillStyle = "#8b9bb5"; ctx.font = "700 13px Sans"; ctx.textAlign = "center"; ctx.fillText(String(i + 1).padStart(2, "0"), left + 36, y + 27); ctx.textAlign = "left"; }

        const avatar = avatars.get(String(entry.userId));
        ctx.save(); ctx.beginPath(); ctx.arc(left + 86, y + 25, 16, 0, Math.PI * 2); ctx.clip();
        if (avatar) ctx.drawImage(avatar, left + 70, y + 9, 32, 32);
        else { ctx.fillStyle = "#324766"; ctx.fillRect(left + 70, y + 9, 32, 32); ctx.drawImage(icons.puzzle, left + 75, y + 14, 22, 22); }
        ctx.restore();
        ctx.fillStyle = i === 0 ? "#ffe39a" : "#edf2fb"; ctx.font = "600 15px Sans";
        ctx.fillText(String(usernames.get(String(entry.userId)) || entry.username || "Unknown player"), left + 115, y + 23, 270);
        const bestMode = entry.mode === "practice" ? "Practice" : "Reward";
        ctx.fillStyle = "#9eafca"; ctx.font = "500 10px Sans";
        ctx.fillText(`Best: ${bestMode}`, left + 115, y + 40, 270);

        const difficulty = String(entry.difficulty || "easy").toLowerCase();
        const neutralFill = "rgba(160,183,220,.035)", neutralStroke = "rgba(160,183,220,.12)";
        const drawBadge = (x, w, text, color = "#c1cde0") => {
            roundedLeaderboardRect(ctx, x, y + 11, w, 28, 8);
            ctx.fillStyle = neutralFill; ctx.fill(); ctx.strokeStyle = neutralStroke; ctx.lineWidth = 1; ctx.stroke();
            ctx.fillStyle = color; ctx.font = "600 11px Sans"; ctx.textAlign = "center";
            ctx.fillText(text, x + w / 2, y + 29, w - 10);
        };
        const diffColors = { easy: "#a9c4b5", medium: "#aebed0", hard: "#d0aaa7" };
        drawBadge(left + 405, 92, difficulty.toUpperCase(), diffColors[difficulty] || "#b8c2d1");
        drawBadge(left + 510, 130, bestMode, "#b8c2d1");
        drawBadge(left + 650, 72, String(entry.daily.attempts));
        drawBadge(left + 735, 72, String(entry.moves));
        drawBadge(left + 820, 76, `${entry.timeSeconds}s`);
        ctx.textAlign = "left";
    }
    ctx.fillStyle = "#c1cde0"; ctx.font = "600 13px Sans"; ctx.textAlign = "center";
    ctx.fillText(`Players: ${playStats.players}  |  Puzzles played: ${playStats.plays}  |  Mora distributed: ${moraDistributed}`, width / 2, height - 31);
    ctx.fillStyle = "#7385a0"; ctx.font = "500 11px Sans";
    const updatedAt = new Date().toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit" });
    ctx.fillText(`Rankings reset daily  |  Updated ${updatedAt} IST`, width / 2, height - 13);
    return canvas.toBuffer("image/png");
}
async function handlePuzzleComponent(interaction) {
    if (!interaction.isButton()) return false;
    if (interaction.customId.startsWith(OPEN_LINK_PREFIX)) {
        const sessionId = interaction.customId.slice(OPEN_LINK_PREFIX.length);
        await interaction.deferUpdate();
        try {
            const session = await store.getSession(sessionId);
            if (!session || session.userId !== interaction.user.id) {
                await interaction.followUp({ content: "This puzzle link expired. Press **Solve** again to get a fresh one.", flags: MessageFlags.Ephemeral });
                return true;
            }
            const ban = await isQuizBanned(store.redis, interaction.user.id);
            if (ban.banned) {
                await interaction.followUp({ embeds: [createBanNoticeEmbed(ban, "World Puzzle")], flags: MessageFlags.Ephemeral });
                return true;
            }
            session.applicationId = interaction.applicationId;
            session.interactionToken = interaction.token;
            session.interactionExpiresAt = (interaction.createdTimestamp || Date.now()) + 14 * 60 * 1000;
            await store.updateSession(session);
            rememberSolveInteraction(sessionId, interaction);
            const sessionToken = signSession(session.userId, session.username, sessionId, session.mode);
            const row = new ActionRowBuilder().addComponents(
                new ButtonBuilder()
                    .setLabel("Open Puzzle")
                    .setStyle(ButtonStyle.Link)
                    .setURL(`${BASE_URL()}/puzzle?session=${encodeURIComponent(sessionToken)}`),
            );
            await interaction.editReply({ components: [row] });
        } catch (error) {
            console.error("[WORLD PUZZLE] Private puzzle link setup failed:", error);
            await interaction.followUp({ content: "Could not prepare the puzzle link. Press **Solve** again and retry.", flags: MessageFlags.Ephemeral }).catch(() => {});
        }
        return true;
    }
    if (interaction.customId === OPEN_ID) {
        logPuzzleActivity("SOLVE BUTTON PRESSED", interaction.user, {});
        await interaction.reply({ content: "🧩 Preparing your puzzle challenge...", flags: MessageFlags.Ephemeral });
        try {
        const ban = await isQuizBanned(store.redis, interaction.user.id);
        if (ban.banned) {
            await interaction.editReply({ content: "", embeds: [createBanNoticeEmbed(ban, "World Puzzle")], components: [] });
            return true;
        }
        const sessionId = interaction.id;
        rememberSolveInteraction(sessionId, interaction);
        const username = interaction.member?.displayName || interaction.user.globalName || interaction.user.username;
        const cooldownConfig = store.getCooldownConfig();
        const remainingCooldown = cooldownConfig.enabled && !store.isCooldownImmune(interaction.user.id)
            ? await store.getCooldownSeconds(interaction.user.id)
            : 0;
        const rewardActive = await eventRotation.isRewardActive("puzzle");
        const mode = remainingCooldown > 0 ? "practice" : "play";
        const sessionMode = mode === "play" && !rewardActive ? "practice" : mode;
        await store.createSession({
            id: sessionId,
            userId: interaction.user.id,
            username,
            globalName: interaction.user.globalName || username,
            discordUsername: interaction.user.username,
            mode: sessionMode,
            createdAt: Date.now(),
            applicationId: interaction.applicationId,
            interactionToken: interaction.token,
            interactionExpiresAt: (interaction.createdTimestamp || Date.now()) + 14 * 60 * 1000,
            sourceChannelId: interaction.channelId,
            sourceMessageId: interaction.message?.id || null,
        });
        await store.setUserSession(interaction.user.id, sessionId);
        const cooldownResetTimestamp = Math.floor((Date.now() + remainingCooldown * 1000) / 1000);
        const rotationPractice = await eventRotation.isEnabled() && !rewardActive;
        const readyEmbed = new EmbedBuilder()
        .setColor(rotationPractice ? 0x5865F2 : remainingCooldown > 0 ? 0xF1C40F : 0x5865F2)
            .setTitle(rotationPractice
                ? "⌛ Puzzle Event is off rotation"
                : remainingCooldown > 0
                    ? "⌛ You are on Puzzle Reward Mode Cooldown"
                    : "🧩 Your puzzle is ready")
            .setDescription(rotationPractice
                ? await eventRotation.notice("puzzle")
                : remainingCooldown > 0
                ? `You're on reward cooldown until <t:${cooldownResetTimestamp}:F> (<t:${cooldownResetTimestamp}:R>). Try **Practice Mode** while you wait.`
                : "After solving, your fact appears on the completion screen. Copy it there, then paste it in the club!\n\nYou will be only **rewarded** for **First Attempt** of any difficulty you Solve per Cooldown\n\nHigher rewards have higher cooldown");
        const row = new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId(`${OPEN_LINK_PREFIX}${sessionId}`).setLabel(remainingCooldown > 0 || rotationPractice ? "Play Practice Mode (No Reward)" : "Play Reward Mode").setStyle(ButtonStyle.Primary),
        );
        await interaction.editReply({ content: "", embeds: [readyEmbed], components: [row] });
        } catch (error) {
            logPuzzleActivity("SOLVE LINK FAILED", interaction.user, { reason: error.message });
            await interaction.editReply("Could not prepare your puzzle link. Please press **Solve Puzzle** again.").catch(() => {});
        }
        return true;
    }
    if (interaction.customId === CLAIM_ID || interaction.customId.startsWith(`${CLAIM_ID}:`)) {
        // Acknowledge before touching Redis; a slow lookup can otherwise expire
        // the Discord component interaction and make the claim button appear dead.
        await interaction.reply({ content: "🎁 Claiming your reward...", flags: MessageFlags.Ephemeral });
        let result;
        try {
            const ban = await isQuizBanned(store.redis, interaction.user.id);
            if (ban.banned) {
                await interaction.editReply({ content: "", embeds: [createBanNoticeEmbed(ban, "World Puzzle")], components: [] });
                return true;
            }
            const sessionId = interaction.customId.startsWith(`${CLAIM_ID}:`)
                ? interaction.customId.slice(`${CLAIM_ID}:`.length)
                : await store.getUserSession(interaction.user.id);
            if (!sessionId) {
                await interaction.editReply("Press **Solve Puzzle** first so I can connect your solve to your Discord account.");
                return true;
            }
            result = await claimSessionReward(interaction, sessionId);
        } catch (error) {
            console.error("[WORLD PUZZLE] Claim button processing failed:", error);
            await interaction.editReply("I couldn't check your puzzle claim just now. Please try again.").catch(() => {});
            return true;
        }
        if (result.alreadyClaimed) await interaction.editReply("This puzzle reward was already claimed automatically.");
        else if (result.error) await interaction.editReply(`Claim not completed: ${result.error}`);
        else {
            try {
                await interaction.followUp({
                    content: claimAnnouncementText(result.claim),
                    allowedMentions: { users: [interaction.user.id] },
                });
                await store.markClaimAnnouncementSent(result.claim.id);
                await interaction.editReply("Reward claimed! Your solve has been posted in the event channel.");
            } catch (error) {
                console.error("[WORLD PUZZLE] Public claim announcement failed:", error);
                await interaction.editReply("Your reward was claimed successfully, but Discord could not post the public announcement in this channel.").catch(() => {});
            }
        }
        return true;
    }
    if (![CLAIM_ID, GUIDE_ID, LEADERBOARD_ID].includes(interaction.customId)) return false;
    if (interaction.customId === CLAIM_ID) {
        const { ModalBuilder, TextInputBuilder, TextInputStyle, ActionRowBuilder: Row } = require("discord.js");
        const modal = new ModalBuilder().setCustomId(CLAIM_ID).setTitle("Claim your puzzle reward");
        const input = new TextInputBuilder().setCustomId("code").setLabel("Answer code").setPlaceholder("Example: A1B2C3D4E5").setStyle(TextInputStyle.Short).setMinLength(10).setMaxLength(10).setRequired(true);
        modal.addComponents(new Row().addComponents(input));
        await interaction.showModal(modal);
        return true;
    }
    if (interaction.customId === GUIDE_ID) { logPuzzleActivity("GUIDE OPENED", interaction.user, {}); await interaction.reply({ embeds: [guideEmbed()], flags: MessageFlags.Ephemeral }); return true; }
    if (interaction.customId === LEADERBOARD_ID) { logPuzzleActivity("LEADERBOARD OPENED", interaction.user, {}); await interaction.deferReply({ flags: MessageFlags.Ephemeral }); const image = await leaderboardImage(interaction.client); await interaction.editReply({ content: "Picture Tile Puzzle · Today's rankings", files: [new AttachmentBuilder(image, { name: "world-puzzle-leaderboard.png" })] }); return true; }
    return true;
}

async function handlePuzzleModal(interaction) {
    if (interaction.customId !== CLAIM_ID) return false;
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const result = await claimCode(interaction, interaction.fields.getTextInputValue("code"));
    if (result.error) await interaction.editReply(`âŒ ${result.error}`);
    else await interaction.editReply(`ðŸŽ‰ <@${interaction.user.id}> claimed **${result.claim.reward} Mora** for a **${result.claim.difficulty}** solve in **${result.claim.moves} moves** (${result.claim.timeSeconds}s)!`);
    return true;
}

async function postPanel(interaction) {
    await interaction.editReply(await puzzlePanel());
    return true;
}

async function command(interaction) {
    const action = interaction.options.getString("action", true);
    if (action === "panel") {
        await postPanel(interaction);
        logPuzzleActivity("EVENT PANEL POSTED", interaction.user, {});
        return;
    }
    if (action === "clearcooldown") {
        const target = interaction.options.getUser("user");
        if (!target) return interaction.editReply("Select the user whose World Puzzle reward cooldown you want to clear.");
        const cleared = await store.clearCooldown(target.id);
        logPuzzleActivity("COOLDOWN CLEARED", interaction.user, { target: `${target.username} (${target.id})`, cleared });
        return interaction.editReply(cleared
            ? `Cleared the World Puzzle reward cooldown for **${target.username}**.`
            : `**${target.username}** does not have an active World Puzzle reward cooldown.`);
    }
    if (action === "cooldowns") {
        const cooldowns = await store.listActiveCooldowns();
        if (!cooldowns.length) return interaction.editReply("There are no active World Puzzle reward cooldowns.");
        const lines = cooldowns.map((item, index) => `**${index + 1}.** <@${item.userId}> — <t:${Math.floor(item.expiresAt / 1000)}:R>`);
        const pages = [];
        for (let i = 0; i < lines.length; i += 40) pages.push(lines.slice(i, i + 40).join("\n"));
        await interaction.editReply({ content: `**Active World Puzzle cooldowns (${cooldowns.length})**\n${pages[0]}`, allowedMentions: { parse: [] } });
        for (const page of pages.slice(1)) await interaction.followUp({ content: page, allowedMentions: { parse: [] }, flags: MessageFlags.Ephemeral });
        return;
    }
    if (action === "start") {
        const current = await store.getEvent();
        if (current.active) return interaction.editReply("A World Picture Tile Puzzle event is already active.");
        const pool = await puzzlePool.ensurePuzzlePool();
        await store.setEvent({ active: true, startedAt: Date.now(), startedBy: interaction.user.id });
        logPuzzleActivity("EVENT STARTED", interaction.user, { puzzlePoolSize: pool.length });
        const posted = await postPanel(interaction);
        if (!posted) await store.setEvent({ active: false, endedAt: Date.now(), endedBy: "panel-post-failed" });
        return;
    }
    if (action === "end") { await store.setEvent({ active: false, endedAt: Date.now(), endedBy: interaction.user.id }); logPuzzleActivity("EVENT ENDED", interaction.user, {}); return interaction.editReply("World Picture Tile Puzzle event ended."); }
    if (action === "statistics") { logPuzzleActivity("STATISTICS VIEWED", interaction.user, {}); const claims = await store.getClaims(); const by = Object.fromEntries(Object.keys(store.DIFFICULTIES).map(d => [d, claims.filter(c => c.difficulty === d)])); return interaction.editReply(`**World Puzzle statistics**\nTotal claimed rewards: **${claims.length}**\nEasy: ${by.easy.length} | ${by.easy.reduce((n,c)=>n+c.reward,0)} Mora\nMedium: ${by.medium.length} | ${by.medium.reduce((n,c)=>n+c.reward,0)} Mora\nHard: ${by.hard.length} | ${by.hard.reduce((n,c)=>n+c.reward,0)} Mora`); }
    if (action === "search") {
        const query = (interaction.options.getString("query") || "").trim().toLowerCase();
        if (!query) return interaction.editReply("Provide `query` with a Discord user ID or username when using Search.");
        logPuzzleActivity("PLAYER SEARCHED", interaction.user, { query });
        const claims = await store.getClaims();
        const hits = claims.filter(c => c.userId === query || c.username.toLowerCase().includes(query)).slice(-10).reverse();
        return interaction.editReply(hits.length
            ? hits.map(c => `**${c.username}** | ${c.country || "World puzzle"} | ${c.difficulty} | ${c.moves} moves | ${c.timeSeconds}s | ${c.reward} Mora | <t:${Math.floor(c.claimedAt/1000)}:R>`).join("\n")
            : `No claimed puzzle solves found for **${query}**.`);
    }
}

module.exports = { CLAIM_ID, makePuzzleHtml, getPuzzlePool: puzzlePool.getPool, startPoolRefillWorker: puzzlePool.startPoolRefillWorker, setDiscordClient, isSessionValid, logPageOpened, getAttemptHistory, startAttempt, markAttemptReady, completeAttempt, abandonAttempt, handlePuzzleComponent, handlePuzzleModal, command, puzzlePanel, guideEmbed };
