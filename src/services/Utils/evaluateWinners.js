const {
    ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder, MessageFlags,
    ModalBuilder, SlashCommandBuilder, TextInputBuilder, TextInputStyle,
} = require("discord.js");
const { hasCommandAccess } = require("../commandAccess/commandPermissions");
const { Redis } = require("@upstash/redis");

const redis = new Redis({ url: process.env.UPSTASH_REDIS_REST_URL, token: process.env.UPSTASH_REDIS_REST_TOKEN });
const KEY = "wac:evaluate:winners:v1";
const POINTS = [30, 25, 20, 15, 10];
const command = new SlashCommandBuilder().setName("evaluate").setDescription("Calculate and manage event winners")
    .addStringOption(o => o.setName("action").setDescription("Create or end a winner calculation").setRequired(true)
        .addChoices({ name: "Create New", value: "create-new" }, { name: "End", value: "end" }));

function parseBatch(raw) {
    // Discord mentions are authoritative IDs. For copied plaintext names, each non-empty line is one ranked entry.
    const mentions = [...raw.matchAll(/<@!?([0-9]{15,22})>/g)].map(match => match[1]);
    if (mentions.length) return mentions.slice(0, 5).map(userId => ({ userId }));
    return raw.split(/\r?\n/).map(line => line.trim()).filter(Boolean).slice(0, 5).map(username => ({ username }));
}

function totalsFor(state) {
    const totals = new Map();
    for (const batch of state.batches) for (const winner of batch.winners) {
        const key = winner.userId || winner.username.toLowerCase();
        const row = totals.get(key) || { ...winner, points: 0, wins: 0 };
        row.points += winner.points;
        row.wins += 1;
        totals.set(key, row);
    }
    return [...totals.values()].sort((a, b) => b.points - a.points || (a.username || "").localeCompare(b.username || ""));
}

function panel(state) {
    const totals = totalsFor(state);
    const description = totals.length ? totals.slice(0, 20).map((row, i) => `${i + 1}. ${row.userId ? `<@${row.userId}>` : row.username} — **${row.points}** points`).join("\n") : "No winner batches recorded yet.";
    const embed = new EmbedBuilder().setColor(0xF1C40F).setTitle("🏆 Calculate Winners")
        .setDescription(description).addFields({ name: "Batches", value: String(state.batches.length), inline: true }, { name: "Scoring", value: "30 · 25 · 20 · 15 · 10", inline: true });
    const row1 = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId("evaluate:add").setLabel("Paste Batch of Winners").setStyle(ButtonStyle.Primary),
        new ButtonBuilder().setCustomId("evaluate:delete").setLabel("Delete Last Batch of Winners").setStyle(ButtonStyle.Danger),
        new ButtonBuilder().setCustomId("evaluate:list").setLabel("Retrieve List of Winners").setStyle(ButtonStyle.Secondary),
    );
    const row2 = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId("evaluate:payments").setLabel("Send Payments to Staff").setStyle(ButtonStyle.Success),
        new ButtonBuilder().setCustomId("evaluate:bonus").setLabel("Add Additional Amount to All").setStyle(ButtonStyle.Secondary),
    );
    const row3 = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId("evaluate:places").setLabel("Edit Place Amounts").setStyle(ButtonStyle.Secondary),
    );
    return { embeds: [embed], components: [row1, row2, row3] };
}

function inputModal(id, title, label, placeholder, style = TextInputStyle.Paragraph) {
    const input = new TextInputBuilder().setCustomId("value").setLabel(label).setStyle(style).setRequired(true).setMaxLength(4000);
    if (placeholder) input.setPlaceholder(placeholder);
    return new ModalBuilder().setCustomId(id).setTitle(title).addComponents(new ActionRowBuilder().addComponents(input));
}

async function authorized(interaction) {
    if (await hasCommandAccess("evaluate", interaction.user.id)) return true;
    await interaction.reply({ content: "You are not authorized to manage event winners.", flags: MessageFlags.Ephemeral });
    return false;
}

async function handleCommand(interaction) {
    if (!await authorized(interaction)) return;
    const action = interaction.options.getString("action");
    if (action === "create-new") {
        const state = { active: true, createdBy: interaction.user.id, batches: [], bonus: 0, createdAt: Date.now() };
        await redis.set(KEY, state);
        await interaction.reply(panel(state));
        return;
    }
    const state = await redis.get(KEY);
    if (!state) return interaction.reply({ content: "There is no winner calculation to end.", flags: MessageFlags.Ephemeral });
    state.active = false;
    await redis.set(KEY, state);
    await interaction.reply({ content: `Winner calculation ended. Recorded ${state.batches.length} batch(es).`, embeds: panel(state).embeds, components: [] });
}

async function handleComponent(interaction, client) {
    const id = interaction.customId;
    if (!id?.startsWith("evaluate:")) return false;
    if (!await authorized(interaction)) return true;
    const state = await redis.get(KEY);
    if (!state) { await interaction.reply({ content: "No winner calculation exists. Run `/evaluate action:create-new` first.", flags: MessageFlags.Ephemeral }); return true; }
    if (id === "evaluate:add") { if (!state.active) { await interaction.reply({ content: "This calculation has ended.", flags: MessageFlags.Ephemeral }); return true; }
        await interaction.showModal(inputModal("evaluate:batch", "Paste Winner Batch", "Paste ranked winners", "One per line, or paste Discord mentions in rank order.")); return true; }
    if (id === "evaluate:bonus") { if (!state.active) { await interaction.reply({ content: "This calculation has ended.", flags: MessageFlags.Ephemeral }); return true; }
        await interaction.showModal(inputModal("evaluate:bonus-modal", "Add Bonus Points", "Additional points per winner", "Example: 5", TextInputStyle.Short)); return true; }
    if (id === "evaluate:places") {
        if (!state.active) { await interaction.reply({ content: "This calculation has ended.", flags: MessageFlags.Ephemeral }); return true; }
        const amounts = state.placeAmounts || POINTS;
        const modal = new ModalBuilder().setCustomId("evaluate:places-modal").setTitle("Edit Place Amounts");
        const labels = ["1st place amount", "2nd place amount", "3rd place amount", "4th place amount", "5th place amount"];
        labels.forEach((label, i) => modal.addComponents(new ActionRowBuilder().addComponents(
            new TextInputBuilder().setCustomId(`place-${i}`).setLabel(label).setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(10).setValue(String(amounts[i] ?? POINTS[i]))
        )));
        await interaction.showModal(modal);
        return true;
    }
    if (id === "evaluate:delete") {
        if (!state.active) { await interaction.reply({ content: "This calculation has ended.", flags: MessageFlags.Ephemeral }); return true; }
        if (!state.batches.length) { await interaction.reply({ content: "There are no batches to delete.", flags: MessageFlags.Ephemeral }); return true; }
        state.batches.pop(); await redis.set(KEY, state);
        await interaction.update(panel(state)); return true;
    }
    if (id === "evaluate:list") { await interaction.reply({ ...panel(state), flags: MessageFlags.Ephemeral }); return true; }
    if (id === "evaluate:payments") {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const totals = totalsFor(state);
        let created = 0, failed = 0;
        for (const winner of totals) {
            try {
                if (!winner.userId) { failed++; continue; }
                const user = await client.users.fetch(winner.userId);
                await require("../paymentSystem/paymentService").createPaymentTransaction({
                    client,
                    winnerId: winner.userId,
                    displayName: user.globalName || user.username,
                    username: user.username,
                    eventName: state.eventName || "Event Winners",
                    eventType: "Event Winner Payout",
                    reward: winner.points,
                    sourceChannelId: interaction.channelId,
                    deferNotifications: false,
                });
                created++;
            } catch (error) { console.error("[evaluate] payment creation failed:", error); failed++; }
        }
        await interaction.editReply(`Created ${created} payment transaction(s) and sent them to payment staff. ${failed} could not be created. Repeated clicks create new transactions.`); return true;
    }
    return true;
}

async function handleModal(interaction) {
    if (!interaction.customId?.startsWith("evaluate:")) return false;
    if (!await authorized(interaction)) return true;
    const state = await redis.get(KEY);
    if (!state?.active) { await interaction.reply({ content: "This calculation is missing or has ended.", flags: MessageFlags.Ephemeral }); return true; }
    const value = interaction.fields.getTextInputValue("value").trim();
    if (interaction.customId === "evaluate:batch") {
        const winners = parseBatch(value);
        if (!winners.length) { await interaction.reply({ content: "No Discord mentions or usernames were found.", flags: MessageFlags.Ephemeral }); return true; }
        if (winners.length > 5) { await interaction.reply({ content: "A batch can contain at most five winners.", flags: MessageFlags.Ephemeral }); return true; }
        const placeAmounts = state.placeAmounts || POINTS;
        for (let i = 0; i < winners.length; i++) winners[i].points = placeAmounts[i] + Number(state.bonus || 0);
        state.batches.push({ winners, createdAt: Date.now() });
    } else if (interaction.customId === "evaluate:bonus-modal") {
        const amount = Number(value);
        if (!Number.isInteger(amount) || amount < 0 || amount > 100000) { await interaction.reply({ content: "Enter a whole number from 0 to 100000.", flags: MessageFlags.Ephemeral }); return true; }
        state.bonus = Number(state.bonus || 0) + amount;
    } else if (interaction.customId === "evaluate:places-modal") {
        const amounts = Array.from({ length: 5 }, (_, i) => Number(interaction.fields.getTextInputValue(`place-${i}`).trim()));
        if (amounts.some(amount => !Number.isInteger(amount) || amount < 0 || amount > 100000)) {
            await interaction.reply({ content: "Each place amount must be a whole number from 0 to 100000.", flags: MessageFlags.Ephemeral });
            return true;
        }
        state.placeAmounts = amounts;
    } else return false;
    await redis.set(KEY, state);
    await interaction.reply({ ...panel(state), flags: MessageFlags.Ephemeral });
    return true;
}

module.exports = { command, handleCommand, handleComponent, handleModal };
