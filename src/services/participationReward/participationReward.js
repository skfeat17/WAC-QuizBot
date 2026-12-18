const crypto = require('node:crypto');
const { SlashCommandBuilder, EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags, InteractionContextType, ApplicationIntegrationType } = require('discord.js');
const { Redis } = require('@upstash/redis');
const { createPaymentTransaction } = require('../paymentService');
const { hasCommandAccess } = require('../commandPermissions');

const redis = new Redis({ url: process.env.UPSTASH_REDIS_REST_URL, token: process.env.UPSTASH_REDIS_REST_TOKEN });
const PREFIX = 'wac:participation-reward:v1:';
const eventKey = id => `${PREFIX}event:${id}`;
const participantKey = id => `${PREFIX}participants:${id}`;

const command = new SlashCommandBuilder()
    .setName('participate-reward')
    .setDescription('Create an event participation reward')
    .setIntegrationTypes(ApplicationIntegrationType.GuildInstall, ApplicationIntegrationType.UserInstall)
    .setContexts(InteractionContextType.Guild, InteractionContextType.BotDM, InteractionContextType.PrivateChannel)
    .addIntegerOption(option => option.setName('amount').setDescription('Mora reward per participant').setMinValue(1).setRequired(true))
    .addStringOption(option => option.setName('event').setDescription('Event name').setMaxLength(100).setRequired(true))
    .addStringOption(option => option.setName('expires').setDescription('Claim duration such as 30m, 2h, or 1d').setRequired(true));

function parseDuration(value) {
    const match = String(value || '').trim().match(/^(\d+)(m|h|d)$/i);
    if (!match) return null;
    const amount = Number(match[1]);
    const multiplier = { m: 60_000, h: 3_600_000, d: 86_400_000 }[match[2].toLowerCase()];
    const ms = amount * multiplier;
    return Number.isSafeInteger(ms) && ms > 0 && ms <= 365 * 86_400_000 ? ms : null;
}

function buildEmbed(event, participantCount) {
    return new EmbedBuilder()
        .setColor(0xF1C40F)
        .setTitle('🎉 Event Participation Reward')
        .setDescription(`**🏷️ Event:** ${event.eventName}\n\n🙏 Thank you for participating in our event! Please claim your reward below.`)
        .addFields(
            { name: '⏳ Expires', value: `<t:${Math.floor(event.expiresAt / 1000)}:R>`, inline: true },
            { name: '👥 Participants', value: String(participantCount), inline: true },
        )
        .setFooter({ text: `🎟️ Event ID: ${event.id}` });
}

function buildComponents(event) {
    return [new ActionRowBuilder().addComponents(new ButtonBuilder()
        .setCustomId(`participation_reward_claim:${event.id}`)
        .setLabel(`Claim ${event.amount} Mora Reward`)
        .setEmoji('🎁')
        .setStyle(ButtonStyle.Success)
        .setDisabled(Date.now() >= event.expiresAt))];
}

async function handleCommand(interaction) {
    if (!await hasCommandAccess('participate-reward', interaction.user.id)) {
        return interaction.reply({ content: 'You are not authorized to create participation rewards.', flags: MessageFlags.Ephemeral });
    }
    const amount = interaction.options.getInteger('amount', true);
    const eventName = interaction.options.getString('event', true).trim();
    const durationInput = interaction.options.getString('expires', true);
    const durationMs = parseDuration(durationInput);
    if (!durationMs) return interaction.reply({ content: 'Enter a valid expiry such as `30m`, `2h`, or `1d` (up to 365 days).', flags: MessageFlags.Ephemeral });
    if (!interaction.channelId) return interaction.reply({ content: 'Could not determine where to post this participation reward.', flags: MessageFlags.Ephemeral });

    await interaction.deferReply();
    try {
        const id = crypto.randomBytes(8).toString('hex');
        const event = { id, guildId: interaction.guildId || null, channelId: interaction.channelId, eventName, amount, createdBy: interaction.user.id, createdAt: Date.now(), expiresAt: Date.now() + durationMs, status: 'active', participantCount: 0 };
        const message = await interaction.editReply({ embeds: [buildEmbed(event, 0)], components: buildComponents(event) });
        event.messageId = message.id;
        await redis.set(eventKey(id), event);
    } catch (error) {
        console.error('[Participation Reward] create failed:', error);
        await interaction.editReply('Could not create the participation reward. Check Redis and try again.');
    }
}

async function handleButton(interaction) {
    const match = String(interaction.customId || '').match(/^participation_reward_claim:([a-f0-9]+)$/i);
    if (!match) return false;
    const id = match[1];
    await interaction.deferUpdate();
    processClaim(interaction, id).catch(error => console.error('[Participation Reward] background claim failed:', error));
    return true;
}

async function processClaim(interaction, id) {
    try {
        const event = await redis.get(eventKey(id));
        if (!event || String(event.guildId || '') !== String(interaction.guildId || '') || event.channelId !== interaction.channelId || event.messageId !== interaction.message.id) {
            await interaction.followUp({ content: 'This participation reward is unavailable.', flags: MessageFlags.Ephemeral }).catch(() => {});
            return true;
        }
        if (Date.now() >= event.expiresAt || event.status !== 'active') {
            await interaction.followUp({ content: 'This participation reward has expired.', flags: MessageFlags.Ephemeral }).catch(() => {});
            return true;
        }

        const user = interaction.user;
        const username = user.username;
        const transactionId = `PART-${id}-${user.id}`;
        const claimKey = `${PREFIX}claim:${id}:${user.id}`;
        const lock = await redis.set(claimKey, { status: 'processing', transactionId }, { nx: true, ex: 31_536_000 });
        if (!lock) {
            await interaction.followUp({ content: '✅ You have already claimed your participation reward.', flags: MessageFlags.Ephemeral }).catch(() => {});
            return true;
        }
        let paymentCreated = false;
        try {
            await createPaymentTransaction({
                client: interaction.client,
                winnerId: user.id,
                displayName: user.globalName || username,
                username,
                eventName: event.eventName,
                eventType: 'Event Participation Reward',
                reward: event.amount,
                sourceChannelId: event.channelId,
                sourceMessageId: event.messageId,
                transactionId,
                deferNotifications: true,
            });
            paymentCreated = true;
            event.participantCount = Number(await redis.eval(
                "redis.call('SET',KEYS[1],ARGV[1],'EX',ARGV[3]); redis.call('SADD',KEYS[2],ARGV[2]); return redis.call('SCARD',KEYS[2])",
                [claimKey, participantKey(id)],
                [JSON.stringify({ status: 'claimed', transactionId, userId: user.id, claimedAt: Date.now() }), String(user.id), '31536000'],
            )) || 0;
            await redis.set(eventKey(id), event);
            await interaction.editReply({ embeds: [buildEmbed(event, event.participantCount)], components: buildComponents(event) });
            await interaction.followUp({ content: '🎉 Thank you for participating! You will receive your participation reward shortly.', flags: MessageFlags.Ephemeral });
        } catch (error) {
            if (!paymentCreated) await redis.del(claimKey).catch(() => {});
            else await redis.set(claimKey, { status: 'claimed', transactionId, userId: user.id, claimedAt: Date.now() }, { ex: 31_536_000 }).catch(() => {});
            throw error;
        }
    } catch (error) {
        console.error('[Participation Reward] claim failed:', error);
        await interaction.followUp({ content: 'Your claim could not be completed. Please try again later.', flags: MessageFlags.Ephemeral }).catch(() => {});
    }
}

module.exports = { command, handleCommand, handleButton };
