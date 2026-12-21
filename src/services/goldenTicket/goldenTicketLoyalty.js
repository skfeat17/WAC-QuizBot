const crypto = require('node:crypto');
const { SlashCommandBuilder, MessageFlags } = require('discord.js');
const redis = require('./goldenTicketRedis');
const { weightedDraw, parseEndTime } = require('./goldenTicketUtils');
const { hasCommandAccess } = require('../commandAccess/commandPermissions');
const { isQuizBanned, createBanNoticeEmbed } = require('../Utils/quizBan');
const {
    keys, EVENTS, EVENT_LABELS, HISTORY_LIMIT, OWNER_ID, WINNER_COUNT,
} = require('./goldenTicketLoyaltyConfig');
const { announcement, challengeButtons, guideEmbed, profileCard, leaderboardEmbed, leaderboardButtons, winnersEmbed } = require('./goldenTicketLoyaltyEmbeds');
const { AttachmentBuilder } = require('discord.js');

const timers = new Map();
const refreshTimers = new Map();

function logActivity(activity, user, details = '') {
    const username = String(user?.username || user?.id || 'system').replace(/[\r\n|]/g, ' ').trim();
    const globalName = String(user?.globalName || user?.global_name || username).replace(/[\r\n|]/g, ' ').trim();
    const suffix = typeof details === 'string' ? details : JSON.stringify(details);
    console.log(`🎫 [GOLDEN TICKET GIVEAWAY] ${globalName}(${username}) | ${activity} | ${suffix}`);
}

function logActivityById(activity, userId, details = '') {
    const user = global.goldenTicketClient?.users?.cache?.get(String(userId));
    logActivity(activity, user || { id: String(userId), username: String(userId) }, details);
}

const command = new SlashCommandBuilder().setName('ticket-giveaway').setDescription('Manage the Golden Ticket giveaway')
    .addStringOption(o => o.setName('action').setDescription('Challenge action').setRequired(true).addChoices(
        { name: 'Start', value: 'start' }, { name: 'End', value: 'end' }, { name: 'List', value: 'list' }, { name: 'Reroll', value: 'reroll' }))
    .addStringOption(o => o.setName('end_date').setDescription('Entry closing date in India, DD-MM-YYYY (e.g. 18-12-2026)').setRequired(false))
    .addStringOption(o => o.setName('end_time').setDescription('Entry closing time in India, 24-hour HH:mm (e.g. 00:00)').setRequired(false));

async function getGiveaway(id) { return id ? redis.get(keys.giveaway(id)) : null; }
async function activeIds() { return (await redis.smembers(keys.active)) || []; }
async function save(g) { await redis.set(keys.giveaway(g.id), g); }

async function activeForGuild(guildId) {
    const records = await Promise.all((await activeIds()).map(getGiveaway));
    return records.filter((g) => g?.guildId === guildId && ['active', 'drawing'].includes(g.status));
}

async function channelFor(id) {
    if (!global.goldenTicketClient || !id) return null;
    return global.goldenTicketClient.channels.fetch(id).catch(() => null);
}

function decodeZsetRows(raw) {
    if (!Array.isArray(raw)) return [];
    const result = [];
    for (let i = 0; i < raw.length; i += 1) {
        if (Array.isArray(raw[i])) result.push({ userId: String(raw[i][0]), entries: Number(raw[i][1]) || 0 });
        else if (i + 1 < raw.length) result.push({ userId: String(raw[i]), entries: Number(raw[++i]) || 0 });
    }
    return result;
}

async function participantRecords(id) {
    const ids = (await redis.smembers(keys.participants(id))) || [];
    const records = await Promise.all(ids.map((userId) => redis.get(keys.participant(id, userId))));
    return records.filter(Boolean);
}

async function eligibleParticipantRecords(id) {
    const records = await participantRecords(id);
    const checks = await Promise.all(records.map(async (participant) => ({
        participant,
        ban: await isQuizBanned(redis, participant.userId),
    })));
    for (const { participant, ban } of checks) {
        if (ban.banned) logActivityById('WINNER ELIGIBILITY BLOCKED BY EVENT BAN', participant.userId, `giveaway=${id} reason=${ban.reason}`);
    }
    return checks.filter(({ ban }) => !ban.banned).map(({ participant }) => participant);
}

async function challengeStats(id) {
    const [participants, ranked] = await Promise.all([
        redis.scard(keys.participants(id)),
        redis.zrange(keys.entries(id), 0, -1, { withScores: true }),
    ]);
    const totalEntries = decodeZsetRows(ranked).reduce((sum, item) => sum + item.entries, 0);
    return { participants: Number(participants) || 0, entries: totalEntries };
}

async function priorWinnerCounts() {
    const giveawayIds = (await redis.smembers(keys.completed)) || [];
    const drawsByGiveaway = await Promise.all(giveawayIds.map(async (id) => {
        const draws = await redis.lrange(keys.draws(id), 0, -1) || [];
        const original = draws.length ? null : await redis.get(keys.originalDraw(id));
        const winners = new Set((draws.length ? draws : original ? [original] : [])
            .flatMap((draw) => (draw?.winners || []).map((winner) => String(winner.userId))));
        return winners;
    }));
    const counts = new Map();
    for (const winners of drawsByGiveaway) {
        for (const userId of winners) counts.set(userId, (counts.get(userId) || 0) + 1);
    }
    return counts;
}

async function drawWithPastWinnerPenalty(participants, winnerCount, excluded = []) {
    const wins = await priorWinnerCounts();
    const originalEntries = new Map(participants.map((person) => [String(person.userId), Math.max(0, Math.floor(Number(person.entries) || 0))]));
    const adjusted = participants.map((person) => {
        const userId = String(person.userId);
        const entries = originalEntries.get(userId) || 0;
        const pastWins = wins.get(userId) || 0;
        const penalty = Math.pow(0.95, pastWins);
        // Square-root weighting keeps entries valuable while reducing their advantage.
        const weight = entries > 0 ? Math.max(1, Math.round(Math.sqrt(entries) * penalty * 10_000)) : 0;
        return { ...person, entries, weight };
    });
    const result = weightedDraw(adjusted, winnerCount, excluded);
    const restoreActualEntries = (winner) => {
        const { weight, ...record } = winner;
        return {
            ...record,
            weightedEntries: (Number(weight) || 0) / 10_000,
            entries: originalEntries.get(String(winner.userId)) || 0,
            pastWins: wins.get(String(winner.userId)) || 0,
        };
    };
    result.winners = result.winners.map(restoreActualEntries);
    result.drawDetails = result.drawDetails.map(restoreActualEntries);
    return result;
}

async function editAnnouncement(g, stats) {
    if (!g.announcementMessageId) return;
    const channel = await channelFor(g.announcementChannelId);
    if (!channel?.isTextBased?.()) return;
    const message = await channel.messages.fetch(g.announcementMessageId).catch(() => null);
    if (!message) return;
    await message.edit({ embeds: [announcement(g, stats)], components: challengeButtons(g.id, g.status !== 'active') }).catch((error) => console.warn('[Golden Ticket] announcement update failed:', error.message));
}

function scheduleAnnouncementRefresh(id) {
    if (refreshTimers.has(id)) return;
    const timer = setTimeout(async () => {
        refreshTimers.delete(id);
        const g = await getGiveaway(id);
        if (g?.status === 'active') await editAnnouncement(g, await challengeStats(id));
    }, 4000);
    timer.unref?.();
    refreshTimers.set(id, timer);
}

async function handleJoin(interaction, id) {
    const g = await getGiveaway(id);
    if (!g || g.guildId !== interaction.guildId || g.announcementChannelId !== interaction.channelId) {
        logActivity('JOIN REJECTED', interaction.user, `giveaway=${id} reason=unavailable-channel`);
        return interaction.reply({ content: 'This challenge is not available in this server or thread.', flags: MessageFlags.Ephemeral });
    }
    const userId = String(interaction.user.id);
    const ban = await isQuizBanned(redis, userId);
    if (ban.banned) {
        logActivity('JOIN BLOCKED BY EVENT BAN', interaction.user, `giveaway=${id} reason=${ban.reason}`);
        return interaction.reply({ embeds: [createBanNoticeEmbed(ban, 'Golden Ticket Giveaway')], flags: MessageFlags.Ephemeral });
    }
    const now = Date.now();
    const result = Number(await redis.eval(
        "local raw=redis.call('GET',KEYS[1]); if not raw then return -1 end; local g=cjson.decode(raw); if g.status~='active' or tonumber(g.joinEndsAt)<=tonumber(ARGV[2]) then return -1 end; if redis.call('SISMEMBER',KEYS[2],ARGV[1])==1 then return 0 end; local p={userId=ARGV[1],username=ARGV[3],joinedAt=tonumber(ARGV[2]),entries=1,eventEntries={},participations=0}; redis.call('SADD',KEYS[2],ARGV[1]); redis.call('SET',KEYS[3],cjson.encode(p)); redis.call('ZADD',KEYS[4],1,ARGV[1]); return 1",
        [keys.giveaway(id), keys.participants(id), keys.participant(id, userId), keys.entries(id)],
        [userId, String(now), String(interaction.user.username || 'Player')],
    ));
    if (result === -1) {
        logActivity('JOIN REJECTED', interaction.user, `giveaway=${id} reason=entries-closed`);
        return interaction.reply({ content: 'The Golden Ticket Giveaway has ended and is no longer accepting participants', flags: MessageFlags.Ephemeral });
    }
    if (result === 0) {
        logActivity('ALREADY JOINED', interaction.user, `giveaway=${id}`);
        return interaction.reply({ content: 'You have already joined the Golden Ticket Giveaway', flags: MessageFlags.Ephemeral });
    }
    logActivity('PARTICIPANT JOINED', interaction.user, `giveaway=${id}`);
    const stats = await challengeStats(id);
    await interaction.update({ embeds: [announcement(g, stats)], components: challengeButtons(id, false) });
    await interaction.followUp({ content: 'You have joined the Golden Ticket GIveaway boost your chances to win by earning enteries through daily world event participation', flags: MessageFlags.Ephemeral });
}

async function showProfile(interaction, id) {
    const g = await getGiveaway(id);
    if (!g || g.guildId !== interaction.guildId || g.announcementChannelId !== interaction.channelId) {
        return interaction.reply({ content: 'This giveaway is not available in this server or channel.', flags: MessageFlags.Ephemeral });
    }
    const [participant, ranked] = await Promise.all([
        redis.get(keys.participant(id, interaction.user.id)),
        redis.zrange(keys.entries(id), 0, -1, { withScores: true }),
    ]);
    logActivity('JOINED ENTRIES PROFILE REQUESTED', interaction.user, `giveaway=${id}`);
    if (!participant) return interaction.reply({ content: 'Join the Golden Ticket Giveaway to view your profile.', flags: MessageFlags.Ephemeral });
    const totalEntries = decodeZsetRows(ranked).reduce((sum, row) => sum + row.entries, 0);
    const image = await profileCard(interaction.user, participant, totalEntries);
    return interaction.reply({ files: [new AttachmentBuilder(image, { name: 'golden-ticket-profile.jpg' })], flags: MessageFlags.Ephemeral });
}

async function showLeaderboard(interaction, id, page = 0, update = false) {
    const g = await getGiveaway(id);
    if (!g || g.guildId !== interaction.guildId || g.announcementChannelId !== interaction.channelId && interaction.message?.channelId !== g.announcementChannelId) {
        return interaction.reply({ content: 'This challenge is not available in this server or thread.', flags: MessageFlags.Ephemeral });
    }
    const totalParticipants = Number(await redis.scard(keys.participants(id))) || 0;
    const pageCount = Math.max(1, Math.ceil(totalParticipants / 10));
    const safePage = Math.max(0, Math.min(pageCount - 1, page));
    logActivity('ENTRIES LEADERBOARD VIEWED', interaction.user, `giveaway=${id} page=${safePage + 1}/${pageCount}`);
    const start = safePage * 10;
    const rows = decodeZsetRows(await redis.zrange(keys.entries(id), start, start + 9, { rev: true, withScores: true }));
    const ownRecord = await redis.get(keys.participant(id, interaction.user.id));
    const stats = await challengeStats(id);
    const payload = {
        embeds: [leaderboardEmbed(g, rows, safePage, pageCount, {
            participants: totalParticipants,
            totalEntries: stats.entries,
            entries: ownRecord ? Number(ownRecord.entries) || 1 : null,
            eventEntries: ownRecord?.eventEntries || {},
        })],
        components: leaderboardButtons(id, safePage, pageCount),
        flags: MessageFlags.Ephemeral,
    };
    if (update) {
        delete payload.flags;
        return interaction.update(payload);
    }
    return interaction.reply(payload);
}

async function handleButton(interaction) {
    const parts = String(interaction.customId || '').split(':');
    if (parts[0] !== 'goldenticket') return false;
    if (parts[1] === 'join') await handleJoin(interaction, parts[2]);
    else if (parts[1] === 'profile') await showProfile(interaction, parts[2]);
    else if (parts[1] === 'guide') {
        logActivity('GUIDE VIEWED', interaction.user, `giveaway=${parts[2]}`);
        await interaction.reply({ embeds: [guideEmbed()], flags: MessageFlags.Ephemeral });
    }
    else if (parts[1] === 'entries') {
        const isPrevious = parts[3] === 'prev';
        const page = isPrevious ? Number(parts[4]) - 1 : Number(parts[3]) || 0;
        await showLeaderboard(interaction, parts[2], page, parts.length > 3);
    }
    else return false;
    return true;
}

async function recordCompletion({ event, mode, reward, transactionId, userId, completionId, completedAt = Date.now() }) {
    if (String(mode || '').toLowerCase() === 'practice') return 0;
    const eventName = String(event || '').toLowerCase();
    const normalizedUserId = String(userId || '');
    const identity = String(completionId || '');
    const timestamp = Number(completedAt);
    if (!EVENTS.includes(eventName) || !normalizedUserId || !identity || !Number.isFinite(timestamp)) return 0;
    if (mode === 'practice' || !(Number(reward) > 0) || !transactionId) return 0;
    const ban = await isQuizBanned(redis, normalizedUserId);
    if (ban.banned) {
        logActivityById('EVENT ENTRY BLOCKED BY EVENT BAN', normalizedUserId, `event=${eventName} reason=${ban.reason}`);
        return 0;
    }
    let awards = 0;
    for (const id of await activeIds()) {
        const result = Number(await redis.eval(
            "local raw=redis.call('GET',KEYS[1]); if not raw then return 0 end; local g=cjson.decode(raw); if g.status~='active' then return 0 end; local pRaw=redis.call('GET',KEYS[2]); if not pRaw then return 0 end; local p=cjson.decode(pRaw); local ts=tonumber(ARGV[2]); if ts<=tonumber(p.joinedAt) or ts>tonumber(g.endsAt) then return 0 end; local field=ARGV[1]..':'..ARGV[3]..':'..ARGV[4]; if redis.call('HSETNX',KEYS[3],field,ARGV[5])==0 then return 0 end; p.entries=(tonumber(p.entries) or 1)+1; p.participations=(tonumber(p.participations) or 0)+1; p.eventEntries=p.eventEntries or {}; p.eventEntries[ARGV[3]]=(tonumber(p.eventEntries[ARGV[3]]) or 0)+1; p.lastParticipationAt=ts; redis.call('SET',KEYS[2],cjson.encode(p)); redis.call('ZINCRBY',KEYS[4],1,ARGV[1]); return 1",
            [keys.giveaway(id), keys.participant(id, normalizedUserId), keys.completions(id), keys.entries(id)],
            [normalizedUserId, String(timestamp), eventName, identity, JSON.stringify({ event: eventName, userId: normalizedUserId, completionId: identity, completedAt: timestamp })],
        ));
        awards += result;
        if (result === 1) {
            logActivityById('EVENT ENTRY AWARDED', normalizedUserId, `giveaway=${id} event=${eventName} completion=${identity}`);
            scheduleAnnouncementRefresh(id);
        }
    }
    return awards;
}

function scheduleEnd(g, deadline = Number(g.joinEndsAt || g.endsAt)) {
    const current = timers.get(g.id);
    if (current) clearTimeout(current);
    const delay = Math.max(0, Number(deadline) - Date.now());
    const timer = setTimeout(async () => {
        try {
            const current = await getGiveaway(g.id);
            if (current?.status !== 'active') return;
            if (Date.now() < Number(current.joinEndsAt)) return scheduleEnd(current, current.joinEndsAt);
            current.endsAt = Number(current.joinEndsAt);
            current.status = 'awaiting_draw';
            current.expiredAt = Date.now();
            await save(current);
            await redis.sadd(keys.awaitingDraw, g.id);
            await redis.srem(keys.active, g.id);
            logActivity('ENTRIES CLOSED', { username: 'system' }, `giveaway=${g.id} participants=${Number(await redis.scard(keys.participants(g.id))) || 0}`);
            await sendOwnerExpiryNotice(current);
        } catch (error) { console.error('[Golden Ticket] scheduled draw failed:', error); }
    }, Math.min(delay, 2_147_000_000));
    timer.unref?.();
    timers.set(g.id, timer);
}

async function sendOwnerResults(g, winners, stats) {
    // Owner DMs are disabled. Results are available in the giveaway channel and command response.
    return false;
    const lock = await redis.set(keys.dmLock(g.id), '1', { nx: true, ex: 120 });
    if (!lock || await redis.get(keys.dmSent(g.id))) return;
    try {
        const owner = await global.goldenTicketClient.users.fetch(OWNER_ID);
        const resultText = winners.length ? winners.map((winner, i) => `${i + 1}. ${winner.userId} — ${winner.entries} entries`).join('\n') : 'No eligible participants.';
        await owner.send(`🎟️ Golden Ticket challenge **${g.id}** ended.\nParticipants: **${stats.participants}**\nTotal entries: **${stats.entries}**\n\n${resultText}`);
        await redis.set(keys.dmSent(g.id), { sentAt: Date.now(), userId: OWNER_ID });
    } catch (error) {
        console.error(`[Golden Ticket] results DM to ${OWNER_ID} failed:`, error.message || error);
    } finally {
        await redis.del(keys.dmLock(g.id)).catch(() => {});
    }
}

async function sendOwnerExpiryNotice(g) {
    // Owner DMs are disabled. Staff can use /ticket-giveaway action:end when entries close.
    return false;
    const lock = await redis.set(keys.expiryDmLock(g.id), '1', { nx: true, ex: 120 });
    if (!lock || await redis.get(keys.expiryDmSent(g.id))) return;
    try {
        const [owner, stats] = await Promise.all([
            global.goldenTicketClient.users.fetch(OWNER_ID),
            challengeStats(g.id),
        ]);
        const channelId = g.announcementChannelId || g.channelId;
        const jumpUrl = g.guildId && channelId && g.announcementMessageId
            ? `https://discord.com/channels/${g.guildId}/${channelId}/${g.announcementMessageId}`
            : null;
        const expiredAt = Math.floor(Number(g.endsAt || Date.now()) / 1000);
        const content = [
            '**[⏰](https://discordapp.com/assets/d9505466edba0bff.svg) GIVEAWAY EXPIRED**',
            'Entries are now closed. The giveaway and its participant list are safely stored in Redis. Run **/ticket-giveaway action:end** in the server to select and announce the winner.',
            '',
            '**[🎁](https://discordapp.com/assets/949f113339307625.svg) Giveaway**',
            'Golden Ticket',
            '',
            '**[👥](https://discordapp.com/assets/be8706c9515e4e6e.svg) Participants**',
            String(stats.participants),
            '',
            '**[📢](https://discordapp.com/assets/7401aa22d4169631.svg) Channel**',
            channelId ? `<#${channelId}>` : 'Unknown channel',
            '',
            '**[🔗](https://discordapp.com/assets/ed3a958a3bb08d4a.svg) Giveaway Message**',
            jumpUrl ? `[Jump to giveaway](${jumpUrl})` : 'Message link unavailable',
            '',
            `**Staff action required • Use /ticket-giveaway action:end • <t:${expiredAt}:F>**`,
        ].join('\n');
        await owner.send({ content, allowedMentions: { parse: [] } });
        await redis.set(keys.expiryDmSent(g.id), { sentAt: Date.now(), userId: OWNER_ID });
    } catch (error) {
        console.error(`[Golden Ticket] expiry DM to ${OWNER_ID} failed:`, error.message || error);
    } finally {
        await redis.del(keys.expiryDmLock(g.id)).catch(() => {});
    }
}

function winnerAnnouncementContent(winners) {
    return winners.length
        ? winners.map(winner => `\u{1F389}Congratulations, **<@${winner.userId}>**  you have won the \u{1F3AB} Golden Ticket Giveaway`).join('\n')
        : 'No eligible participants were selected for the Golden Ticket Giveaway.';
}

async function finishChallenge(id, reason = 'admin_end', { postPublicResult = true } = {}) {
    let g = await getGiveaway(id);
    if (!g) return g;
    if (g.status === 'completed') {
        const [draw, stats] = await Promise.all([redis.get(keys.originalDraw(id)), challengeStats(id)]);
        if (draw) await sendOwnerResults(g, draw.winners, stats);
        return g;
    }
    if (g.status === 'active' || g.status === 'awaiting_draw') {
        const froze = Number(await redis.eval(
            "local raw=redis.call('GET',KEYS[1]); if not raw then return 0 end; local g=cjson.decode(raw); if g.status~='active' and g.status~='awaiting_draw' then return 0 end; g.status='drawing'; g.endedAt=tonumber(ARGV[1]); g.endReason=ARGV[2]; redis.call('SET',KEYS[1],cjson.encode(g)); return 1",
            [keys.giveaway(id)], [String(Date.now()), reason],
        ));
        if (!froze) g = await getGiveaway(id);
        else g = await getGiveaway(id);
    }
    if (!g || g.status !== 'drawing') return g;
    const stats = await challengeStats(id);
    let draw = await redis.get(keys.originalDraw(id));
    if (!draw) {
        const participants = await eligibleParticipantRecords(id);
        const drawn = await drawWithPastWinnerPenalty(participants, WINNER_COUNT);
        const candidate = { type: 'original', reason, timestamp: Date.now(), winners: drawn.winners, details: drawn.drawDetails, participantCount: stats.participants, totalEntries: stats.entries };
        await redis.set(keys.originalDraw(id), candidate, { nx: true });
        draw = await redis.get(keys.originalDraw(id));
    }
    await redis.set(keys.winners(id), draw.winners);
    await redis.eval("if redis.call('SET',KEYS[2],'1','NX') then redis.call('RPUSH',KEYS[1],ARGV[1]); return 1 end; return 0", [keys.draws(id), keys.originalDrawIndex(id)], [JSON.stringify(draw)]);
    const channel = await channelFor(g.announcementChannelId || g.channelId);
    let publicResultPosted = !postPublicResult;
    if (postPublicResult && channel?.isTextBased?.() && g.announcementMessageId) {
        const message = await channel.messages.fetch(g.announcementMessageId).catch(() => null);
        if (message) {
            await message.reply({
                content: winnerAnnouncementContent(draw.winners),
                embeds: [winnersEmbed(g, draw.winners, stats.participants, stats.entries, draw.timestamp)],
                allowedMentions: { users: draw.winners.map(winner => winner.userId) },
            })
                .then(() => { publicResultPosted = true; })
                .catch((error) => console.error('[Golden Ticket] public winner follow-up failed:', error.message));
            if (publicResultPosted) await message.edit({ components: [] }).catch(() => {});
        }
    }
    if (!publicResultPosted) console.warn(`[Golden Ticket] Could not update the public giveaway post for ${id}; results are saved in Redis and sent to the owner by DM.`);
    await sendOwnerResults(g, draw.winners, stats);
    g.status = 'completed'; g.completedAt = draw.timestamp;
    await save(g);
    await redis.sadd(keys.completed, id);
    await redis.srem(keys.awaitingDraw, id);
    await redis.eval("if redis.call('SET',KEYS[2],'1','NX') then redis.call('LPUSH',KEYS[1],ARGV[1]); redis.call('LTRIM',KEYS[1],0,ARGV[2]); return 1 end; return 0", [keys.recent, keys.recentIndex(id)], [id, String(HISTORY_LIMIT - 1)]);
    await redis.srem(keys.active, id);
    const timer = timers.get(id); if (timer) clearTimeout(timer); timers.delete(id);
    return g;
}

async function handleCommand(interaction) {
    if (!await hasCommandAccess('ticket-giveaway', interaction.user.id)) {
        logActivity('COMMAND DENIED', interaction.user, `command=/ticket-giveaway`);
        await interaction.reply({ content: 'You are not authorized to manage Golden Ticket challenges.', flags: MessageFlags.Ephemeral });
        return;
    }
    const action = interaction.options.getString('action');
    logActivity('COMMAND REQUESTED', interaction.user, `action=${action}`);
    await interaction.deferReply();
    try {
        if (action === 'start') {
            const endDate = interaction.options.getString('end_date');
            const endTime = interaction.options.getString('end_time');
            if (!endDate || !endTime) throw new Error('Set both end_date (DD-MM-YYYY) and end_time (HH:mm) in India time.');
            const joinEndsAt = parseEndTime(endDate, endTime);
            if (!interaction.guildId || !interaction.channelId) throw new Error('Start the challenge in a server channel or thread.');
            const lockToken = crypto.randomBytes(12).toString('hex');
            const lockKey = keys.startLock(interaction.guildId);
            const locked = await redis.set(lockKey, lockToken, { nx: true, ex: 60 });
            if (!locked) throw new Error('A Golden Ticket giveaway is already starting in this server.');
            try {
                const existing = await activeForGuild(interaction.guildId);
                if (existing.length) throw new Error('A Golden Ticket giveaway is already active in this server. End it before starting another.');
                const id = crypto.randomBytes(5).toString('hex');
                const createdAt = Date.now();
                const durationMs = joinEndsAt - createdAt;
                const g = { id, guildId: interaction.guildId, channelId: interaction.channelId, createdBy: interaction.user.id, status: 'active', createdAt, joinEndsAt, endsAt: joinEndsAt, durationMs, winnerCount: WINNER_COUNT };
                await save(g);
                await redis.sadd(keys.active, id);
                const payload = { embeds: [announcement(g, { participants: 0, entries: 0 })], components: challengeButtons(id) };
                const message = await interaction.editReply(payload);
                g.announcementChannelId = message.channelId || interaction.channelId;
                g.announcementMessageId = message.id;
                await save(g);
                scheduleEnd(g);
                logActivity('GIVEAWAY STARTED', interaction.user, `giveaway=${id} endsAt=${new Date(joinEndsAt).toISOString()}`);
                return;
            } finally {
                await redis.eval("if redis.call('GET',KEYS[1])==ARGV[1] then return redis.call('DEL',KEYS[1]) end; return 0", [lockKey], [lockToken]);
            }
        }
        if (action === 'list') {
            const ids = [...new Set([...(await activeIds()), ...((await redis.smembers(keys.awaitingDraw)) || []), ...((await redis.lrange(keys.recent, 0, 9)) || [])])];
            const rows = (await Promise.all(ids.map(getGiveaway))).filter(Boolean).filter((g) => g.guildId === interaction.guildId);
            logActivity('GIVEAWAY LIST VIEWED', interaction.user, `count=${rows.length}`);
            return interaction.editReply(rows.length ? rows.map((g) => `**${g.id}** — ${g.status} — <t:${Math.floor((g.endsAt || g.completedAt) / 1000)}:R>`).join('\n') : 'No active or recent challenges.');
        }
        if (action === 'end') {
            const target = (await activeForGuild(interaction.guildId))[0]
                || (await Promise.all(((await redis.smembers(keys.awaitingDraw)) || []).map(getGiveaway)))
                    .find((item) => item?.guildId === interaction.guildId && item.status === 'awaiting_draw');
            if (!target) throw new Error('There is no active Golden Ticket giveaway in this server.');
            await finishChallenge(target.id, 'admin_end', { postPublicResult: false });
            const [ended, draw, stats] = await Promise.all([getGiveaway(target.id), redis.get(keys.originalDraw(target.id)), challengeStats(target.id)]);
            logActivity('GIVEAWAY ENDED AND DRAWN', interaction.user, `giveaway=${target.id} participants=${stats.participants} entries=${stats.entries}`);
            for (const winner of draw?.winners || []) logActivityById('WINNER SELECTED', winner.userId, `giveaway=${target.id} entries=${winner.entries}`);
            return interaction.editReply({
                content: winnerAnnouncementContent(draw?.winners || []),
                embeds: draw ? [winnersEmbed(ended, draw.winners, stats.participants, stats.entries, draw.timestamp)] : [],
                allowedMentions: { users: draw?.winners?.map(winner => winner.userId) || [] },
            });
        }
        if (action === 'reroll') {
            const recentIds = await redis.lrange(keys.recent, 0, -1) || [];
            const g = (await Promise.all(recentIds.map(getGiveaway))).find((item) => item?.guildId === interaction.guildId && item.status === 'completed');
            if (!g) throw new Error('There is no completed Golden Ticket giveaway to reroll in this server.');
            const id = g.id;
            const draws = await redis.lrange(keys.draws(id), 0, -1) || [];
            const excluded = draws.flatMap(item => item.winners || []).map(winner => winner.userId);
            const participants = await eligibleParticipantRecords(id);
            const drawn = await drawWithPastWinnerPenalty(participants, 1, excluded);
            const record = { type: 'reroll', requestedBy: interaction.user.id, timestamp: Date.now(), winners: drawn.winners, details: drawn.drawDetails };
            await redis.rpush(keys.draws(id), record);
            const stats = await challengeStats(id);
            logActivity('WINNER REROLLED', interaction.user, `giveaway=${id} participants=${stats.participants} entries=${stats.entries}`);
            for (const winner of drawn.winners) logActivityById('REROLL WINNER SELECTED', winner.userId, `giveaway=${id} entries=${winner.entries}`);
            return interaction.editReply({
                content: winnerAnnouncementContent(drawn.winners),
                embeds: [winnersEmbed(g, drawn.winners, stats.participants, stats.entries, record.timestamp)],
                allowedMentions: { users: drawn.winners.map(winner => winner.userId) },
            });
        }
    } catch (error) {
        logActivity('COMMAND FAILED', interaction.user, `action=${action} error=${error.message || error}`);
        console.error('[Golden Ticket] command failed:', error);
        await interaction.deleteReply().catch(() => {});
        return interaction.followUp({ content: error.message || 'Golden Ticket action failed.', flags: MessageFlags.Ephemeral });
    }
}

async function recover(client) {
    global.goldenTicketClient = client;
    for (const id of await activeIds()) {
        const g = await getGiveaway(id);
        if (!g) { await redis.srem(keys.active, id); continue; }
        if (g.status === 'active') scheduleEnd(g);
        else if (g.status === 'drawing') finishChallenge(id, 'recovered_draw').catch((error) => console.error('[Golden Ticket] draw recovery failed:', error));
        else if (g.status === 'awaiting_draw') {
            await redis.sadd(keys.awaitingDraw, id);
            await redis.srem(keys.active, id);
            await sendOwnerExpiryNotice(g);
        }
        else if (g.status === 'completed') {
            await redis.sadd(keys.completed, id);
            await redis.srem(keys.active, id);
            await redis.eval("if redis.call('SET',KEYS[2],'1','NX') then redis.call('LPUSH',KEYS[1],ARGV[1]); redis.call('LTRIM',KEYS[1],0,ARGV[2]); return 1 end; return 0", [keys.recent, keys.recentIndex(id)], [id, String(HISTORY_LIMIT - 1)]);
        }
    }
    for (const id of await redis.smembers(keys.awaitingDraw)) {
        const g = await getGiveaway(id);
        if (g?.status === 'awaiting_draw') await sendOwnerExpiryNotice(g);
        else await redis.srem(keys.awaitingDraw, id);
    }
    for (const id of await redis.smembers(keys.completed)) {
        if (await redis.get(keys.dmSent(id))) continue;
        const g = await getGiveaway(id);
        const draw = await redis.get(keys.originalDraw(id));
        if (g?.status === 'completed' && draw) await sendOwnerResults(g, draw.winners, await challengeStats(id));
    }
}

module.exports = { command, handleCommand, handleButton, recordCompletion, recover };
