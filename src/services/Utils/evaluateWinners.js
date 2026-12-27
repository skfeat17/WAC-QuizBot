const {
    ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder, MessageFlags,
    ModalBuilder, SlashCommandBuilder, TextInputBuilder, TextInputStyle,
} = require("discord.js");
const { hasCommandAccess } = require("../commandAccess/commandPermissions");
const { Redis } = require("@upstash/redis");

const redis = new Redis({ url: process.env.UPSTASH_REDIS_REST_URL, token: process.env.UPSTASH_REDIS_REST_TOKEN });
const KEY = "wac:evaluate:winners:v1";
const POINTS = [30, 25, 20, 15, 10];
const paymentRuns = new Map();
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
    // The all-winners bonus is a one-time addition per distinct winner, not per batch entry.
    const bonus = Number(state.bonus) || 0;
    if (bonus) for (const row of totals.values()) row.points += bonus;
    return [...totals.values()].sort((a, b) => b.points - a.points || (a.username || "").localeCompare(b.username || ""));
}

async function panel(state, client) {
    const totals = totalsFor(state);
    const names = await Promise.all(totals.slice(0, 20).map(async row => {
        if (!row.userId) return row.username;
        try {
            const user = await client?.users.fetch(row.userId);
            return user?.username || row.username || "Unknown user";
        } catch {
            return row.username || "Unknown user";
        }
    }));
    const description = totals.length ? totals.slice(0, 20).map((row, i) => `${i + 1}. **${names[i]}** — **${row.points} <:mora:1503931162525962333>**`).join("\n") : "No winner batches recorded yet.";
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
        await interaction.reply(await panel(state, interaction.client));
        return;
    }
    const state = await redis.get(KEY);
    if (!state) return interaction.reply({ content: "There is no winner calculation to end.", flags: MessageFlags.Ephemeral });
    state.active = false;
    await redis.set(KEY, state);
    const finalPanel = await panel(state, interaction.client);
    await interaction.reply({ content: `Winner calculation ended. Recorded ${state.batches.length} batch(es).`, embeds: finalPanel.embeds, components: [] });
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
        await interaction.update(await panel(state, client)); return true;
    }
    if (id === "evaluate:list") { await interaction.reply({ ...await panel(state, client), flags: MessageFlags.Ephemeral }); return true; }
    if (id === "evaluate:payments") {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const totals = totalsFor(state);
        const runId = interaction.id;
        paymentRuns.set(runId, { stopped: false });
        const stopRow = new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId(`evaluate:payments-stop:${runId}`).setLabel("Stop Sending DMs").setStyle(ButtonStyle.Danger)
        );
        let created = 0, failed = 0, dmSent = 0;
        const failureDetails = [];
        let processed = 0, stopped = false;
        await interaction.editReply({ content: `Starting payment DMs: 0/${totals.length} processed.`, components: [stopRow] });
        for (const winner of totals) {
            if (paymentRuns.get(runId)?.stopped) { stopped = true; break; }
            try {
                if (!winner.userId) {
                    failed++;
                    failureDetails.push(`${winner.username || "Unknown winner"}: missing Discord user ID`);
                    processed++;
                    await interaction.editReply({ content: `Payment DMs: ${processed}/${totals.length} processed (${created} created, ${dmSent} delivered, ${failed} transaction failures).`, components: [stopRow] });
                    continue;
                }
                const user = await client.users.fetch(winner.userId);
                const transaction = await require("../paymentSystem/paymentService").createPaymentTransaction({
                    client,
                    winnerId: winner.userId,
                    displayName: user.globalName || user.username,
                    username: user.username,
                    eventName: state.eventName || "Event Winners",
                    eventType: "Event Winner Payout",
                    reward: winner.points,
                    sourceChannelId: interaction.channelId,
                    skipPaymentWindow: true,
                    paymentMessage: "Event Rewards",
                });
                created++;
                const delivered = transaction.staffMessages?.length || 0;
                dmSent += delivered;
                if (transaction.notificationFailures?.length) {
                    failureDetails.push(`${winner.username || winner.userId}: DM failed (${transaction.notificationFailures.join("; ")})`);
                } else if (!delivered) {
                    failureDetails.push(`${winner.username || winner.userId}: no payment staff DM was delivered`);
                }
            } catch (error) {
                console.error("[evaluate] payment creation failed:", error);
                failed++;
                const winnerLabel = winner.username || winner.userId || "Unknown winner";
                const reason = error?.message || String(error) || "Unknown error";
                failureDetails.push(`${winnerLabel}: ${reason}`);
            }
            processed++;
            await interaction.editReply({ content: `Payment DMs: ${processed}/${totals.length} processed (${created} created, ${dmSent} delivered, ${failed} transaction failures).`, components: [stopRow] });
        }
        paymentRuns.delete(runId);
        const summary = `${stopped ? "Stopped" : "Finished"}: ${created} payment transaction(s) created; ${dmSent} staff DM(s) delivered; ${failed} transaction failure(s); ${totals.length - processed} not processed.`;
        const details = failureDetails.length ? `\n\nFailure details:\n${failureDetails.slice(0, 10).map(detail => `• ${detail}`).join("\n")}${failureDetails.length > 10 ? `\n…and ${failureDetails.length - 10} more.` : ""}` : "";
        await interaction.editReply({ content: `${summary}${details}`.slice(0, 2000), components: [] }); return true;
    }
    if (id.startsWith("evaluate:payments-stop:")) {
        const runId = id.slice("evaluate:payments-stop:".length);
        const run = paymentRuns.get(runId);
        if (!run) { await interaction.reply({ content: "This payment DM run has already finished.", flags: MessageFlags.Ephemeral }); return true; }
        run.stopped = true;
        await interaction.reply({ content: "Stop requested. The current payment will finish, then no more DMs will be sent.", flags: MessageFlags.Ephemeral });
        return true;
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
        for (let i = 0; i < winners.length; i++) winners[i].points = placeAmounts[i];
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
    await interaction.reply({ ...await panel(state, interaction.client), flags: MessageFlags.Ephemeral });
    return true;
}

module.exports = { command, handleCommand, handleComponent, handleModal };
