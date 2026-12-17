const { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');

const { createCanvas, loadImage } = require('@napi-rs/canvas');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { EVENT_LABELS } = require('./goldenTicketLoyaltyConfig');
const GOLD = 0xD4AF37;
const TICKET = '\u{1F39F}\uFE0F';
const TROPHY = '\u{1F3C6}';
const PARTY = '\u{1F389}';
const PEOPLE = '\u{1F465}';

function announcement(g, stats = {}) {
    return new EmbedBuilder()
        .setColor(GOLD)
        .setTitle(`${TICKET} GOLDEN TICKET GIVEAWAY`)
        .setDescription(
            'The Golden Ticket gives the winner **10% off on their next store purchase**. It can be used once and expires at the start of the next week.(Sunday UTC)\n\n' +
            'Join and get **1 Entry**.\n' +
            'Earn **+1 entry** for every **WAC Daily World Event** you complete after joining!'
        )
        .addFields(
            { name: `${PEOPLE} Participants`, value: String(stats.participants ?? 0), inline: true },
            { name: '⌛Ends', value: `<t:${Math.floor(g.joinEndsAt / 1000)}:F> (<t:${Math.floor(g.joinEndsAt / 1000)}:R>)`, inline: true },
        )
        .setFooter({ text: 'No daily entry cap \u2022 More entries = better odds' })
        .setTimestamp(new Date(g.createdAt));
}

function challengeButtons(id, disabled = false) {
    return [new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`goldenticket:join:${id}`).setLabel(`${TICKET} Participate`).setStyle(ButtonStyle.Success).setDisabled(disabled),
        new ButtonBuilder().setCustomId(`goldenticket:entries:${id}`).setLabel(`${TROPHY} View Entries`).setStyle(ButtonStyle.Secondary),
            new ButtonBuilder().setCustomId(`goldenticket:profile:${id}`).setLabel('My Entries').setEmoji('🎟️').setStyle(ButtonStyle.Secondary),
        new ButtonBuilder().setCustomId(`goldenticket:guide:${id}`).setLabel('Guide').setEmoji('📘').setStyle(ButtonStyle.Secondary),
    )];
}

function guideEmbed() {
    return new EmbedBuilder().setColor(GOLD).setTitle(`${TICKET} How the Golden Ticket Giveaway Works`)
.setDescription([
    '**🎟️ HOW TO EARN ENTRIES**',
    'Press **Participate** to join and receive **1 entry** instantly.',
    '',
    '**🌍 EARN MORE ENTRIES**',
    'Complete WAC daily events after joining to earn **+1 entry per event**:',
    '• World Quiz Event',
    '• World Picture Tile Puzzle',
    '• Country Flip & Match',
    '• World Crossword',
    '',
    '**📋 IMPORTANT RULES**',
    '• Only completions after joining count.',
    '• Each eligible event completion counts once.',
    '• Participation counts until entries close.',
    '',
    '**🏆 WINNER SELECTION**',
    'The winner is selected randomly. Every entry increases your chances of winning.',
    '',
    '**👤 MY PROFILE**',
    'Check your entries, completed events, and winning odds anytime using **My Profile**.'
].join('\n')).setFooter({ text: 'World Adventure Club • Golden Ticket Giveaway' });
}

const avatarCache = new Map();
let ticketSvgImage;

async function profileCard(user, participant, totalEntries) {
    const entries = Number(participant?.entries) || 0;
    const participations = Number(participant?.participations) || 0;
    const odds = totalEntries > 0 ? entries / totalEntries * 100 : 0;
    const width = 1100, height = 700, name = String(user.globalName || user.username || 'Player').slice(0, 26);
    const canvas = createCanvas(width, height), ctx = canvas.getContext('2d');
    const bg = ctx.createLinearGradient(0, 0, width, height);
    bg.addColorStop(0, '#111318'); bg.addColorStop(0.55, '#171b22'); bg.addColorStop(1, '#101217');
    ctx.fillStyle = bg; ctx.fillRect(0, 0, width, height);
    const glow = ctx.createRadialGradient(900, 90, 5, 900, 90, 520);
    glow.addColorStop(0, 'rgba(242,198,93,0.12)'); glow.addColorStop(1, 'rgba(242,198,93,0)');
    ctx.fillStyle = glow; ctx.fillRect(0, 0, width, height);
    ctx.fillStyle = 'rgba(25,29,37,0.99)'; roundedRect(ctx, 24, 24, 1052, 652, 28, true);
    ctx.strokeStyle = 'rgba(190,198,211,0.22)'; ctx.lineWidth = 2; roundedRect(ctx, 24, 24, 1052, 652, 28, false); ctx.stroke();

    const ax = 68, ay = 62, size = 116;
    ctx.save(); ctx.beginPath(); ctx.arc(ax + size/2, ay + size/2, size/2 + 7, 0, Math.PI * 2);
    ctx.strokeStyle = '#e9bd59'; ctx.lineWidth = 4; ctx.stroke();
    ctx.beginPath(); ctx.arc(ax + size/2, ay + size/2, size/2, 0, Math.PI * 2); ctx.clip();
    try {
        const url = user.displayAvatarURL({ extension: 'png', size: 128 });
        let image = avatarCache.get(url);
        if (!image) {
            image = loadImage(url); avatarCache.set(url, image);
            if (avatarCache.size > 250) avatarCache.delete(avatarCache.keys().next().value);
        }
        ctx.drawImage(await image, ax, ay, size, size);
    } catch {
        ctx.fillStyle = '#252b36'; ctx.fillRect(ax, ay, size, size);
        ctx.fillStyle = '#fff'; ctx.font = 'bold 54px Sans'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.fillText(name[0].toUpperCase(), ax + size/2, ay + size/2);
    }
    ctx.restore();
    ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
    ctx.fillStyle = '#f2f3f6'; ctx.font = 'bold 42px Sans'; ctx.fillText(name, 218, 108);
    ctx.fillStyle = '#aeb5c1'; ctx.font = 'bold 18px Sans'; ctx.fillText('GOLDEN TICKET  •  PLAYER PROFILE', 220, 146);
    ctx.textAlign = 'right'; ctx.fillStyle = '#efc65e'; ctx.font = 'bold 16px Sans'; ctx.fillText('PLAYER OVERVIEW', 1028, 82);
    ctx.fillStyle = '#a3aab6'; ctx.font = '16px Sans'; ctx.fillText('Your giveaway progress', 1028, 110);
    try {
        if (!ticketSvgImage) ticketSvgImage = loadImage(readFileSync(path.join(__dirname, 'golden-ticket.svg')));
        ctx.drawImage(await ticketSvgImage, 990, 128, 48, 48);
    } catch { /* Header text remains visible if the decorative SVG cannot load. */ }

    drawCard(ctx, 68, 218, 300, 156, 'GOLDEN ENTRIES', entries.toLocaleString(), '#efc65e', 'Your current entries in the draw');
    drawCard(ctx, 400, 218, 300, 156, 'EVENTS COMPLETED', participations.toLocaleString(), '#f1f2f5', 'Eligible daily world events');
    drawCard(ctx, 732, 218, 300, 156, 'CURRENT ODDS', `${odds.toFixed(2)}%`, '#efc65e', 'Share of all active entries');
    panel(ctx, 68, 410, 964, 218, 'EVENTS YOU HAVE COMPLETED SINCE JOINING');
    const eventRows = Object.entries(EVENT_LABELS);
    eventRows.forEach(([event, label], index) => {
        const col = index % 2, row = Math.floor(index / 2);
        const x = 100 + col * 460, y = 480 + row * 58;
        ctx.textAlign = 'left'; ctx.fillStyle = '#b7bec9'; ctx.font = '18px Sans';
        ctx.fillText(label, x, y);
        ctx.textAlign = 'right'; ctx.fillStyle = '#efc65e'; ctx.font = 'bold 20px Sans';
        ctx.fillText(String(Number(participant?.eventEntries?.[event]) || 0), x + 390, y);
    });
    ctx.textAlign = 'left'; ctx.fillStyle = '#929aa7'; ctx.font = '15px Sans';
    ctx.fillText(`${entries} of ${Number(totalEntries) || 0} total entries • Each entry is one chance closer to ticket.`, 98, 602, 900);
    ctx.textAlign = 'center'; ctx.fillStyle = '#929aa7'; ctx.font = '14px Sans';
    ctx.fillText('WORLD ADVENTURE CLUB  •  KEEP EXPLORING, KEEP EARNING', width / 2, 654);
    return canvas.toBuffer('image/jpeg', { quality: 0.88, progressive: true });
}

function roundedRect(ctx, x, y, width, height, radius, fill = false) {
    ctx.beginPath(); ctx.moveTo(x + radius, y); ctx.arcTo(x + width, y, x + width, y + height, radius);
    ctx.arcTo(x + width, y + height, x, y + height, radius); ctx.arcTo(x, y + height, x, y, radius);
    ctx.arcTo(x, y, x + width, y, radius); ctx.closePath(); if (fill) ctx.fill();
}

function panel(ctx, x, y, width, height, title) {
    ctx.fillStyle = 'rgba(30,35,44,0.98)'; roundedRect(ctx, x, y, width, height, 20, true);
    ctx.strokeStyle = 'rgba(164,174,191,0.20)'; ctx.lineWidth = 1.5; roundedRect(ctx, x, y, width, height, 20, false); ctx.stroke();
    ctx.textAlign = 'left'; ctx.fillStyle = '#dfe3ea'; ctx.font = 'bold 17px Sans'; ctx.fillText(title, x + 28, y + 38);
}

function drawCard(ctx, x, y, width, height, label, value, valueColor, subtitle) {
    ctx.fillStyle = 'rgba(34,40,51,0.99)'; roundedRect(ctx, x, y, width, height, 20, true);
    ctx.strokeStyle = 'rgba(164,174,191,0.22)'; ctx.lineWidth = 1.5; roundedRect(ctx, x, y, width, height, 20, false); ctx.stroke();
    ctx.textAlign = 'left'; ctx.fillStyle = '#dfe3ea'; ctx.font = 'bold 16px Sans'; ctx.fillText(label, x + 26, y + 38);
    ctx.fillStyle = valueColor; ctx.font = 'bold 38px Sans'; ctx.fillText(String(value), x + 26, y + 91, width - 52);
    ctx.fillStyle = '#a5adba'; ctx.font = '15px Sans'; ctx.fillText(subtitle, x + 26, y + 126, width - 52);
}

function leaderboardEmbed(g, rows, page, pageCount, viewer) {
    const startRank = page * 10;
    const body = rows.length
        ? rows.map((record, index) => `**${startRank + index + 1}.** <@${record.userId}> \u2014 ${TICKET} **${record.entries}**`).join('\n')
        : 'No participants have joined yet.';
    return new EmbedBuilder().setColor(GOLD).setTitle(`${TROPHY} Golden Ticket Entries`)
        .setDescription(body)
        .setFooter({ text: `👥 Joins: ${viewer.participants} • 🎟️ Entries: ${viewer.totalEntries} • 📄 Page ${page + 1}/${Math.max(1, pageCount)}` });
}

function leaderboardButtons(id, page, pageCount) {
    return [new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`goldenticket:entries:${id}:prev:${page}`).setLabel('Previous').setEmoji('⬅️').setStyle(ButtonStyle.Secondary).setDisabled(page <= 0),
        new ButtonBuilder().setCustomId(`goldenticket:entries:${id}:${Math.min(pageCount - 1, page + 1)}`).setLabel('Next').setEmoji('➡️').setStyle(ButtonStyle.Secondary).setDisabled(page >= pageCount - 1),
    )];
}

function winnersEmbed(g, winners, participantCount, totalEntries, completedAt) {
    const results = winners.length
        ? winners.map((winner, index) => `🏆 <@${winner.userId}> \u2014 **${winner.entries} entries**`).join('\n')
        : 'No participants were eligible for the draw.';
    return new EmbedBuilder().setColor(GOLD).setTitle(`${PARTY} GOLDEN TICKET WINNER`)
        .setDescription(results)
        .addFields(
            { name: '👥 Participants', value: String(participantCount), inline: true },
            { name: '🎟️ Total entries', value: String(totalEntries), inline: true },
        )
        .setFooter({ text: 'World Adventure Club \u2022 Golden Ticket Giveaway' })
        .setTimestamp(new Date(completedAt));
}

module.exports = { announcement, challengeButtons, guideEmbed, profileCard, leaderboardEmbed, leaderboardButtons, winnersEmbed };
