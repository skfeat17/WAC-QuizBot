require('dotenv').config();

const fs = require('node:fs/promises');
const path = require('node:path');
const redis = require('../src/services/goldenTicket/goldenTicketRedis');
const { keys } = require('../src/services/goldenTicket/goldenTicketLoyaltyConfig');

async function readGiveaway(id) {
    const giveaway = await redis.get(keys.giveaway(id));
    if (!giveaway || !['active', 'awaiting_draw'].includes(giveaway.status)) return null;

    const userIds = (await redis.smembers(keys.participants(id))) || [];
    const participants = (await Promise.all(userIds.map((userId) =>
        redis.get(keys.participant(id, userId))
    ))).filter(Boolean).map((participant) => ({
        userId: String(participant.userId),
        username: participant.username || 'Unknown',
        entries: Number(participant.entries) || 0,
        eventsParticipated: Number(participant.participations) || 0,
        eventEntries: participant.eventEntries || {},
        joinedAt: participant.joinedAt ? new Date(Number(participant.joinedAt)).toISOString() : null,
    })).sort((a, b) => b.entries - a.entries || a.username.localeCompare(b.username));

    return {
        giveawayId: String(id),
        status: giveaway.status,
        guildId: giveaway.guildId,
        channelId: giveaway.announcementChannelId || giveaway.channelId,
        entriesCloseAt: giveaway.joinEndsAt ? new Date(Number(giveaway.joinEndsAt)).toISOString() : null,
        participantCount: participants.length,
        totalEntries: participants.reduce((total, participant) => total + participant.entries, 0),
        participants,
    };
}

async function main() {
    const ids = [...new Set([
        ...((await redis.smembers(keys.active)) || []),
        ...((await redis.smembers(keys.awaitingDraw)) || []),
    ].map(String))];
    const giveaways = (await Promise.all(ids.map(readGiveaway))).filter(Boolean);

    if (!giveaways.length) {
        giveaways.push({ message: 'No active or awaiting-draw Golden Ticket giveaways found.' });
    }
    const reportPath = path.join(__dirname, 'golden-ticket-report.json');
    await fs.writeFile(reportPath, `${JSON.stringify({ generatedAt: new Date().toISOString(), giveaways }, null, 2)}\n`, 'utf8');
    console.log(`Golden Ticket report saved to ${reportPath}`);
}

main().catch((error) => {
    console.error('Could not read Golden Ticket giveaway data:', error.message || error);
    process.exitCode = 1;
});
