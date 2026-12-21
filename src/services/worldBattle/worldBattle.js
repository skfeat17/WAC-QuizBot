const crypto = require('node:crypto');
const { Redis } = require('@upstash/redis');
const {
    SlashCommandBuilder, EmbedBuilder, ActionRowBuilder, ButtonBuilder,
    ButtonStyle, MessageFlags, WebhookClient,
} = require('discord.js');
const { hasCommandAccess } = require('../commandAccess/commandPermissions');
const { generateQuiz } = require('../ai');

const redis = new Redis({ url: process.env.UPSTASH_REDIS_REST_URL, token: process.env.UPSTASH_REDIS_REST_TOKEN });
const PREFIX = 'wac:world-battle:v1:';
const matchKey = id => `${PREFIX}match:${id}`;
const roundTimer = new Map();
const publicMessages = new Map();
const playerResponses = new Map();
const busyMatches = new Set();
const pendingAnswers = new Set();
const statusUpdateQueues = new Map();
const statusSnapshots = new Map();
const answeredThisRound = new Map();
const MAX_QUESTIONS = 30;
const RESULT_PAUSE_MS = 1800;
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

const TOPICS = [
    { name: 'Mixed World Topics', value: 'mixed' },
    { name: 'Geography', value: 'geography' },
    { name: 'History', value: 'history' },
    { name: 'Food', value: 'food' },
    { name: 'Culture', value: 'culture' },
    { name: 'Language', value: 'language' },
    { name: 'Nature', value: 'nature' },
    { name: 'Famous Landmarks', value: 'landmarks' },
];
const REGIONS = [
    { name: 'World', value: 'world' },
    { name: 'South Asia', value: 'south_asia' },
    { name: 'East Asia', value: 'east_asia' },
    { name: 'Southeast Asia', value: 'southeast_asia' },
    { name: 'Europe', value: 'europe' },
    { name: 'North America', value: 'north_america' },
    { name: 'South America', value: 'south_america' },
    { name: 'Africa', value: 'africa' },
    { name: 'Oceania', value: 'oceania' },
    { name: 'Antarctica', value: 'antarctica' },
];
const DIFFICULTIES = [
    { name: 'Mixed', value: 'mixed' },
    { name: 'Easy', value: 'easy' },
    { name: 'Medium', value: 'medium' },
    { name: 'Hard', value: 'hard' },
];

const command = new SlashCommandBuilder()
    .setName('battle')
    .setDescription('Start a real-time World Battle')
    .addStringOption(o => o.setName('region').setDescription('World region').setRequired(true).addChoices(...REGIONS))
    .addStringOption(o => o.setName('topic').setDescription('World topic').setRequired(true).addChoices(...TOPICS))
    .addStringOption(o => o.setName('difficulty').setDescription('Question difficulty').setRequired(true).addChoices(...DIFFICULTIES))
    .addIntegerOption(o => o.setName('questions').setDescription('Number of questions (default 10)').setMinValue(1).setMaxValue(MAX_QUESTIONS).setRequired(false))
    .addIntegerOption(o => o.setName('time_limit').setDescription('Seconds allowed per question (default 15)').setMinValue(5).setMaxValue(120).setRequired(false))
    .addUserOption(o => o.setName('user1').setDescription('Eligible player 1').setRequired(false))
    .addUserOption(o => o.setName('user2').setDescription('Eligible player 2').setRequired(false))
    .addUserOption(o => o.setName('user3').setDescription('Eligible player 3').setRequired(false))
    .addUserOption(o => o.setName('user4').setDescription('Eligible player 4').setRequired(false))
    .addUserOption(o => o.setName('user5').setDescription('Eligible player 5').setRequired(false))


function optionText(option) { return typeof option === 'object' ? String(option.label ?? option.text ?? option.name ?? '') : String(option); }
function topicLabel(value) { return TOPICS.find(t => t.value === value)?.name || 'Mixed World Topics'; }
function regionLabel(value) { return REGIONS.find(r => r.value === value)?.name || 'World'; }
function difficultyLabel(value) { return DIFFICULTIES.find(d => d.value === value)?.name || 'Mixed'; }
async function save(match) { await redis.set(matchKey(match.id), match, { ex: 86_400 }); }
async function recordAnswer(matchId, questionIndex, userId, answer) {
    const result = await redis.eval(
        "local raw=redis.call('GET',KEYS[1]); if not raw then return nil end; local m=cjson.decode(raw); if m.status~='active' or tonumber(m.questionIndex)~=tonumber(ARGV[1]) then return nil end; m.answers=m.answers or {}; if m.answers[ARGV[2]] then return cjson.encode({duplicate=true}) end; m.answers[ARGV[2]]=cjson.decode(ARGV[3]); redis.call('SET',KEYS[1],cjson.encode(m),'EX',ARGV[4]); return cjson.encode(m)",
        [matchKey(matchId)],
        [String(questionIndex), String(userId), JSON.stringify(answer), '86400'],
    );
    if (!result) return null;
    const value = typeof result === 'string' ? JSON.parse(result) : result;
    return value?.duplicate ? null : value;
}
function playerWebhook(matchId, userId) { return playerResponses.get(`${matchId}:${userId}`); }
function hasAnswered(match, userId) {
    return Boolean(match.answers?.[userId] || answeredThisRound.get(match.id)?.has(String(userId)));
}
async function editPlayer(matchId, userId, payload) {
    const response = playerWebhook(matchId, userId);
    if (!response) return false;
    try { await response.webhook.editMessage(response.messageId, payload); return true; }
    catch (error) { console.warn(`[World Battle] Could not update private question (${matchId}/${userId}):`, error.message || error); return false; }
}
async function editPublic(matchId, payload) {
    const response = publicMessages.get(matchId);
    if (!response) return false;
    try { await response.webhook.editMessage(response.messageId, payload); return true; }
    catch (error) { console.warn(`[World Battle] Could not update lobby (${matchId}):`, error.message || error); return false; }
}

function lobbyEmbed(match) {
    const humans = match.players.filter(p => !p.isBot);
    const accepted = humans.filter(p => p.joined).length;
    const firstPlayer = humans[0];
    return new EmbedBuilder().setColor(0x5865F2).setTitle('🌍 World Battle')
        .setDescription(`**Region:** ${regionLabel(match.region)}\n**Topic:** ${topicLabel(match.topic)}\n**Difficulty:** ${difficultyLabel(match.difficulty)}\n**Questions:** ${match.questionCount}\n**Time per question:** ${match.timeLimitSeconds}s\n\nEligible players: ${humans.map(p => `<@${p.userId}>`).join(', ')}${match.developmentMode ? ', 🤖 WAC Bot' : ''}\n\nEach listed player must press **Accept**. Then the first player ${firstPlayer ? `<@${firstPlayer.userId}>` : ''} can press **Begin**. Questions and answers are private.`)
        .addFields({ name: '✅ Accepted', value: `${accepted}/${humans.length}`, inline: true })
        .setFooter({ text: `Battle ${match.id}` });
}
function lobbyButtons(match) {
    return [new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`worldbattle:accept:${match.id}`).setLabel('Accept').setEmoji('✅').setStyle(ButtonStyle.Success).setDisabled(match.status !== 'lobby'),
        new ButtonBuilder().setCustomId(`worldbattle:begin:${match.id}`).setLabel('Begin').setEmoji('⚔️').setStyle(ButtonStyle.Primary).setDisabled(match.status !== 'lobby'),
    )];
}
function privateQuestionEmbed(match, userId) {
    const q = match.currentQuestion;
    const playerAnswer = match.answers?.[userId];
    const playerStatus = match.players.map(player => {
        const label = player.isBot ? '🤖 WAC Bot' : String(player.userId) === String(userId) ? 'You' : `<@${player.userId}>`;
        return `${label}: ${hasAnswered(match, player.userId) ? '✅ Answered' : '⏳ Waiting'}`;
    }).join('\n');
    const loading = match.status === 'between_questions';
    const completed = match.status === 'completed';
    return new EmbedBuilder().setColor(loading || completed ? 0xF1C40F : 0x5865F2).setTitle(completed ? '🏁 Battle Complete' : loading ? '⏳ Loading Next Question' : `⚔️ World Battle · Question ${match.questionIndex + 1}/${match.questionCount}`)
        .setDescription(completed ? 'The battle is complete. The winner has been announced publicly.' : loading ? 'Your answers are recorded. Preparing the next question…' : `### ${q.question}\n\n**Region:** ${regionLabel(match.region)}\n**Topic:** ${topicLabel(match.topic)}\n**Time Left:** <t:${Math.floor(match.deadlineAt / 1000)}:R>\n\n${playerAnswer ? '✅ You answered. Please wait for your opponents.' : 'Choose your answer below.'}\n\n**Player status**\n${playerStatus}`)
        .setFooter({ text: 'Correct answers earn more points when answered quickly.' });
}
function answerComponents(match, userId) {
    const letters = ['A', 'B', 'C', 'D', 'E'];
    const disabled = hasAnswered(match, userId);
    return [new ActionRowBuilder().addComponents(match.currentQuestion.options.slice(0, 5).map((option, index) => new ButtonBuilder()
        .setCustomId(`worldbattle:answer:${match.id}:${match.questionIndex}:${index}`)
        .setLabel(`${letters[index]}. ${optionText(option)}`.slice(0, 80)).setStyle(ButtonStyle.Secondary).setDisabled(disabled)))];
}
function speedPoints(match, answer) {
    const elapsed = Math.max(0, Number(answer.answeredAt) - Number(match.questionStartedAt));
    return Math.max(1, Math.ceil((match.timeLimitMs - elapsed) / match.timeLimitMs * 100));
}
function finalEmbed(match) {
    const rows = [...match.players].sort((a, b) => b.score - a.score || b.correct - a.correct);
    const winner = rows[0];
    const tied = rows.filter(p => p.score === winner?.score && p.correct === winner?.correct);
    const label = p => p.isBot ? '🤖 WAC Bot' : `<@${p.userId}>`;
    const winnerLine = tied.length > 1 ? `🤝 It's a tie between ${tied.map(label).join(' and ')}!` : `🏆 Winner: ${label(winner)}!`;
    return new EmbedBuilder().setColor(0xF1C40F).setTitle('🏁 World Battle Results')
        .setDescription(`${winnerLine}\n\n${rows.map((p, i) => `**${i + 1}.** ${label(p)} — **${p.score} pts** · ✅ ${p.correct}`).join('\n')}`)
        .setFooter({ text: `${topicLabel(match.topic)} · ${match.questionCount} questions` }).setTimestamp();
}

async function startQuestion(match) {
    const question = await generateQuiz(match.region, match.topic, match.difficulty);
    if (!question || typeof question.question !== 'string' || !Array.isArray(question.options) || question.options.length < 2 || !Number.isInteger(Number(question.correctAnswer))) {
        throw new Error('The shared quiz pool returned an invalid battle question.');
    }
    match.currentQuestion = { ...question, correctAnswer: Number(question.correctAnswer) };
    match.usedQuestionIds.push(String(question.id ?? question.question));
    match.answers = {};
    answeredThisRound.set(match.id, new Set());
    match.questionStartedAt = Date.now();
    match.deadlineAt = match.questionStartedAt + match.timeLimitMs;
    match.status = 'active';
    await save(match);
    await Promise.all(match.players.filter(p => !p.isBot).map(p => editPlayer(match.id, p.userId, { content: '', embeds: [privateQuestionEmbed(match, p.userId)], components: answerComponents(match, p.userId) })));
    const old = roundTimer.get(match.id);
    if (old) clearTimeout(old);
    const timer = setTimeout(() => finishRound(match.id).catch(error => console.error('[World Battle] round timer failed:', error)), match.timeLimitMs);
    timer.unref?.();
    roundTimer.set(match.id, timer);
    if (match.developmentMode) {
        const delay = Math.min(match.timeLimitMs - 500, 2500 + crypto.randomInt(Math.max(1, Math.floor(match.timeLimitMs * 0.5))));
        const botTimer = setTimeout(async () => {
            while (busyMatches.has(match.id)) await wait(20);
            busyMatches.add(match.id);
            try {
                const current = await redis.get(matchKey(match.id));
                if (!current || current.status !== 'active' || current.questionIndex !== match.questionIndex || current.answers?.BOT) return;
                const correctIndex = Number(current.currentQuestion.correctAnswer);
                const wrong = current.currentQuestion.options.map((_, i) => i).filter(i => i !== correctIndex);
                const updated = await recordAnswer(current.id, current.questionIndex, 'BOT', { choice: crypto.randomInt(100) < 75 ? correctIndex : wrong[crypto.randomInt(wrong.length)], answeredAt: Date.now() });
                if (!updated) return;
                for (const userId of Object.keys(updated.answers || {})) answeredThisRound.get(current.id)?.add(String(userId));
                refreshPrivateStatuses(updated).catch(error => console.warn('[World Battle] opponent status refresh failed:', error.message || error));
            } finally { busyMatches.delete(match.id); }
        }, Math.max(0, delay));
        botTimer.unref?.();
    }
}

function queuePrivateStatusUpdate(matchId, userId) {
    const key = `${matchId}:${userId}`;
    const previous = statusUpdateQueues.get(key) || Promise.resolve();
    const update = previous.catch(() => {}).then(async () => {
        const latest = statusSnapshots.get(matchId);
        if (!latest || latest.status !== 'active') return;
        await editPlayer(matchId, userId, {
            content: '',
            embeds: [privateQuestionEmbed(latest, userId)],
            components: answerComponents(latest, userId),
        });
    });
    statusUpdateQueues.set(key, update);
    update.finally(() => { if (statusUpdateQueues.get(key) === update) statusUpdateQueues.delete(key); }).catch(() => {});
    return update;
}
function refreshPrivateStatuses(match) {
    statusSnapshots.set(match.id, match);
    return Promise.all(match.players.filter(p => !p.isBot).map(p => queuePrivateStatusUpdate(match.id, p.userId)));
}

async function finishRound(matchId) {
    while (busyMatches.has(matchId)) await wait(20);
    if (busyMatches.has(matchId)) return;
    busyMatches.add(matchId);
    try {
        const match = await redis.get(matchKey(matchId));
        if (!match || match.status !== 'active') return;
        const timer = roundTimer.get(matchId);
        if (timer) clearTimeout(timer);
        roundTimer.delete(matchId);
        match.status = 'between_questions';
        await save(match);
        await Promise.all(match.players.filter(p => !p.isBot).map(p => editPlayer(match.id, p.userId, { content: '', embeds: [privateQuestionEmbed(match, p.userId)], components: [] })));
        for (const player of match.players) {
            const answer = match.answers?.[player.userId];
            if (!answer || Number(answer.choice) !== Number(match.currentQuestion.correctAnswer)) continue;
            player.score += speedPoints(match, answer);
            player.correct += 1;
        }
        await save(match);
        if (match.questionIndex + 1 >= match.questionCount) {
            match.status = 'completed';
            match.completedAt = Date.now();
            await save(match);
            await Promise.all(match.players.filter(p => !p.isBot).map(p => editPlayer(match.id, p.userId, { content: '', embeds: [privateQuestionEmbed(match, p.userId)], components: [] })));
            const result = finalEmbed(match);
            const live = publicMessages.get(match.id);
            if (live) await live.webhook.send({ embeds: [result], allowedMentions: { users: match.players.filter(p => !p.isBot).map(p => p.userId) } }).catch(error => console.warn('[World Battle] final announcement failed:', error.message || error));
            return;
        }
        await wait(RESULT_PAUSE_MS);
        const latest = await redis.get(matchKey(match.id));
        if (latest?.status === 'between_questions') { latest.questionIndex += 1; await startQuestion(latest); }
    } finally { busyMatches.delete(matchId); }
}

async function handleCommand(interaction) {
    if (!await hasCommandAccess('battle', interaction.user.id)) return interaction.reply({ content: 'You are not authorized to create a World Battle.', flags: MessageFlags.Ephemeral });
    const developmentMode = interaction.options.getBoolean('development_mode') ?? false;
    const region = interaction.options.getString('region', true);
    const topic = interaction.options.getString('topic', true);
    const difficulty = interaction.options.getString('difficulty', true);
    const questionCount = interaction.options.getInteger('questions') || 10;
    const timeLimitSeconds = interaction.options.getInteger('time_limit') || 15;
    const selected = [1, 2, 3, 4, 5].map(n => interaction.options.getUser(`user${n}`)).filter(Boolean);
    const players = [...new Map(selected.map(user => [String(user.id), { userId: String(user.id), username: user.username, score: 0, correct: 0, joined: false }])).values()];
    if (developmentMode && !players.some(p => p.userId === String(interaction.user.id))) players.unshift({ userId: String(interaction.user.id), username: interaction.user.username, score: 0, correct: 0, joined: false });
    if (developmentMode) players.push({ userId: 'BOT', username: 'WAC Bot', isBot: true, score: 0, correct: 0, joined: true });
    const humans = players.filter(p => !p.isBot);
    if (humans.length < 1 || (humans.length < 2 && !developmentMode)) return interaction.reply({ content: 'Choose at least two players, or set **development_mode** to true to play against WAC Bot.', flags: MessageFlags.Ephemeral });
    if (humans.length > 5) return interaction.reply({ content: 'A World Battle supports up to five human players.', flags: MessageFlags.Ephemeral });
    if (!interaction.guildId) return interaction.reply({ content: 'Start World Battle in a server channel.', flags: MessageFlags.Ephemeral });
    await interaction.deferReply();
    try {
        const id = crypto.randomBytes(8).toString('hex');
        const match = { id, guildId: interaction.guildId, channelId: interaction.channelId, createdBy: interaction.user.id, region, topic, difficulty, questionCount, timeLimitSeconds, timeLimitMs: timeLimitSeconds * 1000, developmentMode, players, status: 'lobby', questionIndex: 0, usedQuestionIds: [], createdAt: Date.now() };
        const message = await interaction.editReply({ embeds: [lobbyEmbed(match)], components: lobbyButtons(match) });
        match.messageId = message.id;
        await save(match);
        publicMessages.set(id, { webhook: new WebhookClient({ id: interaction.applicationId, token: interaction.token }), messageId: message.id });
    } catch (error) {
        console.error('[World Battle] create failed:', error);
        await interaction.editReply({ content: 'Could not create World Battle. Check Redis and try again.', embeds: [], components: [] });
    }
}

async function handleButton(interaction) {
    const parts = String(interaction.customId || '').split(':');
    if (parts[0] !== 'worldbattle') return false;
    const [, action, matchId, questionNo, choiceText] = parts;
    const clickedAt = action === 'answer' ? Date.now() : null;
    let acknowledged = false;
    try {
        if (action === 'answer' || action === 'begin') await interaction.deferUpdate();
        else if (action === 'accept') await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        acknowledged = true;
    } catch (error) {
        console.warn(`[World Battle] Could not acknowledge ${action} interaction:`, error.message || error);
        return true;
    }
    const sendPrivate = content => {
        if (action === 'answer' || action === 'begin') return interaction.followUp({ content, flags: MessageFlags.Ephemeral }).catch(() => {});
        return interaction.editReply({ content }).catch(() => {});
    };
    const match = await redis.get(matchKey(matchId));
    if (!match || match.guildId !== interaction.guildId || match.channelId !== interaction.channelId || match.messageId !== interaction.message.id && action !== 'answer') {
        await sendPrivate('This World Battle is unavailable.');
        return true;
    }
    const player = match.players.find(p => !p.isBot && p.userId === String(interaction.user.id));
    if (!player && action !== 'begin') { await sendPrivate('You are not listed as a player in this World Battle.'); return true; }

    if (action === 'accept') {
        if (match.status !== 'lobby') return sendPrivate('This World Battle has already started.');
        if (player.joined) return sendPrivate('You have already accepted this World Battle.');
        player.joined = true;
        await save(match);
        playerResponses.set(`${matchId}:${player.userId}`, { webhook: new WebhookClient({ id: interaction.applicationId, token: interaction.token }), messageId: '@original' });
        await interaction.editReply({ content: '✅ You have accepted the challenge. Wait for the host to start.' });
        await editPublic(matchId, { embeds: [lobbyEmbed(match)], components: lobbyButtons(match) });
        return true;
    }
    if (action === 'begin') {
        const firstPlayer = match.players.find(p => !p.isBot);
        if (String(interaction.user.id) !== String(firstPlayer?.userId)) return sendPrivate('Only the first listed player can begin this World Battle.');
        if (match.status !== 'lobby') return sendPrivate('This World Battle has already started.');
        if (!match.players.filter(p => !p.isBot).every(p => p.joined)) return sendPrivate('Wait until every listed player accepts before beginning.');
        match.status = 'active';
        match.questionIndex = 0;
        await editPublic(matchId, { components: [] });
        for (const participant of match.players.filter(p => !p.isBot)) {
            const response = playerWebhook(matchId, participant.userId);
            if (!response) continue;
            try {
                const questionMessage = await response.webhook.send({
                    content: '⚠️ **DO NOT DISMISS THIS MESSAGE. YOUR QUESTION WILL APPEAR HERE.**',
                    embeds: [],
                    components: [],
                    flags: MessageFlags.Ephemeral,
                    wait: true,
                });
                const messageId = questionMessage?.id;
                if (messageId) response.messageId = messageId;
            } catch (error) {
                console.warn(`[World Battle] Could not create separate private question message (${matchId}/${participant.userId}):`, error.message || error);
            }
        }
        await startQuestion(match);
        return true;
    }
    if (action !== 'answer') return false;
    if (match.status !== 'active' || Number(questionNo) !== match.questionIndex) return sendPrivate('This question is no longer active.');
    if (match.answers?.[player.userId]) return sendPrivate('Your answer has already been recorded.');
    const pendingKey = `${matchId}:${questionNo}:${player.userId}`;
    if (pendingAnswers.has(pendingKey)) return sendPrivate('Your answer has already been submitted.');
    pendingAnswers.add(pendingKey);
    const submittedPlayers = answeredThisRound.get(matchId) || new Set();
    submittedPlayers.add(player.userId);
    answeredThisRound.set(matchId, submittedPlayers);
    const instantMatch = {
        ...match,
        answers: { ...(match.answers || {}), [player.userId]: { choice: Number(choiceText), answeredAt: clickedAt } },
    };
    playerResponses.set(`${matchId}:${player.userId}`, { webhook: new WebhookClient({ id: interaction.applicationId, token: interaction.token }), messageId: '@original' });
    const instantUiUpdate = interaction.editReply({
        content: '',
        embeds: [privateQuestionEmbed(instantMatch, player.userId)],
        components: answerComponents(instantMatch, player.userId),
    }).catch(error => console.warn(`[World Battle] Immediate answer UI update failed (${matchId}/${player.userId}):`, error.message || error));
    await instantUiUpdate;
    try {
        while (busyMatches.has(matchId)) await wait(25);
        busyMatches.add(matchId);
        try {
            const fresh = await recordAnswer(matchId, Number(questionNo), player.userId, { choice: Number(choiceText), answeredAt: clickedAt });
            if (!fresh) return true;
            for (const userId of Object.keys(fresh.answers || {})) answeredThisRound.get(matchId)?.add(String(userId));
            refreshPrivateStatuses(fresh).catch(error => console.warn('[World Battle] player status refresh failed:', error.message || error));
        } finally { busyMatches.delete(matchId); }
    } finally {
        pendingAnswers.delete(pendingKey);
    }
    return true;
}

module.exports = { command, handleCommand, handleButton };
