const { SlashCommandBuilder, MessageFlags } = require('discord.js');
const redis = require('./goldenTicketRedis');
const { hasCommandAccess } = require('../commandAccess/commandPermissions');
const COOLDOWN_KEY = 'wac:ticket-cooldown:v1:users';

const cooldownCommand = new SlashCommandBuilder()
    .setName('ticket-cooldown')
    .setDescription('Check your ticket eligibility cooldown');

const managerCommand = new SlashCommandBuilder()
    .setName('ticket-manager')
    .setDescription('Manage ticket eligibility cooldowns')
    .addStringOption(option => option.setName('action').setDescription('Cooldown action').setRequired(true)
        .addChoices({ name: 'Add', value: 'add' }, { name: 'Remove', value: 'remove' }, { name: 'List', value: 'list' }))
    .addStringOption(option => option.setName('duration').setDescription('Duration such as 1d, 2w, or 1m (required for add)').setRequired(false))
    .addUserOption(option => option.setName('user').setDescription('User to manage or inspect').setRequired(false));

function parseDuration(value) {
    const match = String(value || '').trim().match(/^(\d+)([dwm])$/i);
    if (!match) return null;
    const amount = Number(match[1]);
    if (!Number.isSafeInteger(amount) || amount < 1) return null;
    const multiplier = { d: 1, w: 7, m: 30 }[match[2].toLowerCase()];
    const days = amount * multiplier;
    return Number.isSafeInteger(days) && days <= 36500 ? days : null;
}

function formatRemaining(ms) {
    const days = Math.floor(ms / 86_400_000);
    const hours = Math.floor((ms % 86_400_000) / 3_600_000);
    const minutes = Math.floor((ms % 3_600_000) / 60_000);
    return [days && `${days}d`, hours && `${hours}h`, `${minutes}m`].filter(Boolean).join(' ');
}

async function handleCooldown(interaction) {
    try {
        const now = Date.now();
        const record = await redis.hget(COOLDOWN_KEY, String(interaction.user.id));
        const until = Number(record?.until) || 0;
        if (until <= now) return interaction.reply({ content: "You don't have any active :ticket: **Golden Ticket** cooldown", flags: MessageFlags.Ephemeral });
        return interaction.reply({ content: `You are eligible to win :tickets: **Golden Ticket** again after <t:${Math.floor(until / 1000)}:F> (<t:${Math.floor(until / 1000)}:R>).`, flags: MessageFlags.Ephemeral });
    } catch (error) {
        console.error('[Ticket cooldown] check failed:', error);
        return interaction.reply({ content: 'Could not check your ticket cooldown. Please try again.', flags: MessageFlags.Ephemeral });
    }
}

async function handleManager(interaction) {
    if (!await hasCommandAccess('ticket-manager', interaction.user.id)) {
        return interaction.reply({ content: 'You are not authorized to manage ticket cooldowns.', flags: MessageFlags.Ephemeral });
    }
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    try {
        const action = interaction.options.getString('action', true);
        const user = interaction.options.getUser('user');
        if (action === 'add') {
            if (!user) return interaction.editReply('Choose a **user** to add to the cooldown list.');
            const duration = interaction.options.getString('duration');
            const totalDays = parseDuration(duration);
            if (!totalDays) return interaction.editReply('For **add**, provide a valid **duration** such as `1d`, `2w`, or `1m`.');
            const record = { until: Date.now() + totalDays * 86_400_000, durationDays: totalDays, assignedBy: interaction.user.id, assignedAt: Date.now() };
            await redis.hset(COOLDOWN_KEY, { [String(user.id)]: record });
            return interaction.editReply(`Added <@${user.id}> to the ticket cooldown list for **${duration.trim()}**.`);
        }
        if (action === 'remove') {
            if (!user) return interaction.editReply('Choose a **user** to remove from the cooldown list.');
            const removed = await redis.hdel(COOLDOWN_KEY, String(user.id));
            return interaction.editReply(removed ? `Removed <@${user.id}> from the ticket cooldown list.` : `<@${user.id}> was not on the manual ticket cooldown list.`);
        }
        const entries = await redis.hgetall(COOLDOWN_KEY) || {};
        const now = Date.now();
        const active = Object.entries(entries).filter(([id, record]) => Number(record?.until) > now && (!user || String(user.id) === id));
        if (!active.length) return interaction.editReply('There are no active manual ticket cooldowns.');
        const lines = active.slice(0, 40).map(([id, record]) => `• <@${id}> — ${formatRemaining(Number(record.until) - now)} left`);
        return interaction.editReply(`**Active ticket cooldowns (${active.length})**\n${lines.join('\n')}`.slice(0, 1900));
    } catch (error) {
        console.error('[Ticket cooldown] manager failed:', error);
        return interaction.editReply('Could not update the ticket cooldown list. Check Redis and try again.');
    }
}

module.exports = { cooldownCommand, managerCommand, handleCooldown, handleManager };
