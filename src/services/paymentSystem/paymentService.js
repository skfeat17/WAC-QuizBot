
// src/services/paymentService.js

const {
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    EmbedBuilder,
    SlashCommandBuilder,
} = require("discord.js");

const {
    savePaymentTransaction,
    getPaymentTransaction,
    updatePaymentTransaction,
    getPaymentTransactions,
    getConfiguredPaymentStaff,
    saveConfiguredPaymentStaff,
    getConfiguredPaymentWindowMs,
    saveConfiguredPaymentWindowMs,
} = require("./paymentRedis");

const DEFAULT_PAYMENT_GROUP_WINDOW_MS = 10 * 60 * 1000;
const MAX_NODE_TIMEOUT_MS = 2_147_000_000;
const pendingPaymentTimers = new Map();



// ==========================================
// PAYMENT STAFF
// ==========================================

const ID = process.env.CLIENT_ID;

const DEFAULT_PAYMENT_STAFF = ID == "1551252240986149016"
    ? [
        "1242132608574292118", // me
    ]
    : [
        "1242132608574292118", // me
        "759810328791482428",  // kairi
        "1295671787375296542", // ani
        "1161273612167295047", // zibai
        "1412675648400658502", // viiiii
        "1469951925976830068", // Freya
        "1156952775024984114", //ophi
    ];
const PAYMENT_STAFF = DEFAULT_PAYMENT_STAFF;

async function getPaymentStaffIds() {
    return await getConfiguredPaymentStaff() || [...DEFAULT_PAYMENT_STAFF];
}

async function getPaymentWindowMs() {
    return getConfiguredPaymentWindowMs(DEFAULT_PAYMENT_GROUP_WINDOW_MS);
}

function formatDuration(milliseconds) {
    let seconds = Math.max(0, Math.floor(Number(milliseconds) / 1000));
    const units = [["d", 86400], ["h", 3600], ["m", 60], ["s", 1]];
    const parts = [];
    for (const [label, size] of units) {
        const count = Math.floor(seconds / size);
        seconds %= size;
        if (count) parts.push(`${count}${label}`);
    }
    return parts.join(" ") || "0s";
}

function parseDuration(value) {
    const input = String(value || "").trim().toLowerCase();
    if (!input) return null;
    const units = { s: 1, sec: 1, second: 1, seconds: 1, m: 60, min: 60, minute: 60, minutes: 60, h: 3600, hr: 3600, hour: 3600, hours: 3600, d: 86400, day: 86400, days: 86400 };
    const pattern = /(\d+)\s*([a-z]+)/g;
    let total = 0;
    let cursor = 0;
    let match;
    while ((match = pattern.exec(input))) {
        if (input.slice(cursor, match.index).trim()) return null;
        const multiplier = units[match[2]];
        if (!multiplier) return null;
        total += Number(match[1]) * multiplier;
        cursor = pattern.lastIndex;
    }
    if (!cursor || input.slice(cursor).trim() || !Number.isSafeInteger(total) || total <= 0) return null;
    return total;
}

function paymentCommand() {
    return new SlashCommandBuilder()
        .setName("payment")
        .setDescription("Manage payment staff DMs and send or configure held payment notifications")
        .addStringOption(option => option.setName("action").setDescription("Payment setting to manage").setRequired(true).addChoices(
            { name: "Add Payment Staff", value: "add-staff" },
            { name: "Remove Payment Staff", value: "remove-staff" },
            { name: "List payment Staffs", value: "list-staff" },
            { name: "Clear Payment Window", value: "clear-window" },
            { name: "Set Payment Window", value: "set-window" },
            { name: "View Payment Window", value: "view-window" },
        ))
        .addUserOption(option => option.setName("user").setDescription("Staff member to add or remove").setRequired(false))
        .addStringOption(option => option.setName("time").setDescription("Payment grouping window, such as 10m or 1h").setRequired(false));
}

async function handlePaymentCommand(interaction) {
    const action = interaction.options.getString("action", true);
    const user = interaction.options.getUser("user");
    const timeInput = interaction.options.getString("time");
    await interaction.deferReply({ ephemeral: true });

    if (action === "list-staff") {
        const staffIds = await getPaymentStaffIds();
        await interaction.editReply({ content: staffIds.length
            ? `**Payment Staff DM Recipients**\n${staffIds.map(id => `• <@${id}>`).join("\n")}`
            : "No staff currently receive payment DMs." });
        return true;
    }
    if (action === "add-staff" || action === "remove-staff") {
        if (!user) {
            await interaction.editReply("Select a **user** for this staff DM action.");
            return true;
        }
        const staff = new Set(await getPaymentStaffIds());
        const hadUser = staff.has(user.id);
        if (action === "add-staff") staff.add(user.id);
        else staff.delete(user.id);
        await saveConfiguredPaymentStaff([...staff]);
        const changed = action === "add-staff" ? !hadUser : hadUser;
        await interaction.editReply(changed
            ? `${action === "add-staff" ? "✅ Added" : "🧹 Removed"} <@${user.id}> ${action === "add-staff" ? "to" : "from"} payment staff DMs.`
            : `ℹ️ <@${user.id}> was already ${action === "add-staff" ? "receiving" : "not receiving"} payment DMs.`);
        return true;
    }
    if (action === "view-window") {
        await interaction.editReply(`Current payment grouping window: **${formatDuration(await getPaymentWindowMs())}**.`);
        return true;
    }
    if (action === "clear-window") {
        const flushedCount = await flushPaymentWindow(interaction.client);
        await interaction.editReply(flushedCount
            ? `✅ Cleared the payment window and sent **${flushedCount}** held payment notification(s) to staff now.`
            : "ℹ️ No payment notifications are currently being held in the payment window.");
        return true;
    }
    if (action === "set-window") {
        const seconds = parseDuration(timeInput);
        if (!seconds || seconds > 365 * 24 * 60 * 60) {
            await interaction.editReply("Provide a valid window from `1s` to `365d` (for example `10m` or `1h 30m`).");
            return true;
        }
        await saveConfiguredPaymentWindowMs(seconds * 1000);
        await interaction.editReply(`✅ Payment grouping window set to **${formatDuration(seconds * 1000)}**.`);
        return true;
    }
    await interaction.editReply("Unknown payment action.");
    return true;
}

// ==========================================

const MORA_EMOJI = "<:mora:1503931162525962333>";

function createTransactionId() {
    return (
        `TX-${Date.now().toString(36).toUpperCase()}-` +
        Math.random().toString(36).slice(2, 8).toUpperCase()
    );
}

// ==========================================
// PAYMENT EMBED
// ==========================================

function buildPaymentEmbed(transaction) {
    const status =
        transaction.status === "paid"
            ? "✅ Paid"
            : transaction.status === "processing"
                ? "🟡 Processing"
                : "❌ Unpaid";

    const embed = new EmbedBuilder()
        .setColor(
            transaction.status === "paid"
                ? 0x57F287
                : transaction.status === "processing"
                    ? 0xFEE75C
                    : 0xED4245
        )
        .setTitle(
            transaction.status === "paid"
                ? "💰 TRANSACTION COMPLETED"
                : "💰 PENDING TRANSACTION"
        )
        .addFields(
            {
                name: "Winner",
                value: `<@${transaction.winnerId}>`,
                inline: true,
            },
            {
                name: "Winner Username",
                value: `${transaction.username}`,
                inline: true,
            },
            {
                name: "Reward",
                value: `**${transaction.reward} Mora**`,
                inline: true,
            },
            {
                name: "Payment Status",
                value: status,
                inline: true,
            },
            {
                name: "Payment Command",
                value:
                    `/club payout club:World Adventure Club user:@${transaction.username} amount:${transaction.reward} message:${transaction.paymentMessage || `Reward for ${[...new Set(transaction.eventNames || [transaction.eventName])].filter(Boolean).map(cleanEventName).join(" + ")}`}`,
                inline: false,
            }
        )
        .setFooter({
            text: `Transaction ${transaction.transactionId}`,
        })
        .setTimestamp(transaction.createdAt);

    if (transaction.paidBy && transaction.paidAt) {
        embed.addFields({
            name: "Paid By",
            value: `<@${transaction.paidBy}> at <t:${Math.floor(transaction.paidAt / 1000)}:f>`,
            inline: false,
        });
    }

    return embed;
}

function schedulePaymentNotification(client, transaction) {
    const previous = pendingPaymentTimers.get(transaction.transactionId);
    if (previous) clearTimeout(previous);
    const dueAt = Number(transaction.notifyAt) || Date.now() + DEFAULT_PAYMENT_GROUP_WINDOW_MS;
    const timer = setTimeout(async () => {
        pendingPaymentTimers.delete(transaction.transactionId);
        if (Date.now() < dueAt) {
            schedulePaymentNotification(client, transaction);
            return;
        }
        try {
            const current = await getPaymentTransaction(transaction.transactionId);
            if (current && current.status === "unpaid") await sendPaymentNotifications(client, current);
        } catch (error) {
            console.error("Delayed payment notification failed:", error?.message || error);
        }
    }, Math.min(MAX_NODE_TIMEOUT_MS, Math.max(0, dueAt - Date.now())));
    pendingPaymentTimers.set(transaction.transactionId, timer);
}
function cleanEventName(name) {
    const original = String(name || "Unknown Event").trim();
    const normalized = original.toLowerCase().replace(/\s+/g, " ");
    if (normalized === "World Trivia Event") return "Quiz";
    if (normalized === "world picture tile puzzle") return "Puzzle";
    if (normalized === "world crossword challenge") return "Crossword";
    if (normalized === "country flip & match" || normalized === "country flip and match") return "Flip&Match";
    return original
        .replace(/\p{Extended_Pictographic}/gu, "")
        .replace(/\uFE0F|\u200D/g, "")
        .replace(/\s+/g, " ")
        .trim();
}
function eventNamesFor(transaction) {
    return [...new Set([...(transaction.eventNames || []), transaction.eventName].filter(Boolean))];
}

// ==========================================
// PAYMENT BUTTONS
// ==========================================

function buildPaymentButtons(transaction) {
    const paid = transaction.status === "paid";

    return [
        new ActionRowBuilder().addComponents(
            new ButtonBuilder()
                .setLabel("Pay User")
                .setEmoji("💸")
                .setStyle(ButtonStyle.Link)
                .setURL(
                    "https://discordapp.com/channels/1116542113274929233/1538813984600227850"
                ),

            new ButtonBuilder()
                .setCustomId(
                    `payment_paid_${transaction.transactionId}`
                )
                .setLabel("Mark Paid")
                .setEmoji("✅")
                .setStyle(ButtonStyle.Success)
                .setDisabled(paid)
        ),
    ];
}

// ==========================================
// STAFF NOTIFICATIONS
// ==========================================

async function sendPaymentNotifications(client, transaction) {
    const paymentStaffIds = await getPaymentStaffIds();
    const failures = [];
    const sentStaffIds = new Set(
        (transaction.staffMessages || []).map(
            message => message.staffId
        )
    );

    for (const staffId of paymentStaffIds) {
        if (sentStaffIds.has(staffId)) {
            continue;
        }

        try {
            const staff = await client.users.fetch(staffId);

            const message = await staff.send({
                embeds: [buildPaymentEmbed(transaction)],
                components: buildPaymentButtons(transaction),
            });

            transaction.staffMessages.push({
                staffId,
                channelId: message.channelId,
                messageId: message.id,
            });

            // Save after each successful DM.
            await savePaymentTransaction(transaction);

        } catch (error) {
            failures.push(`${staffId}: ${error?.message || String(error) || "unknown error"}`);
            console.error(
                `❌ Payment DM failed for staff ${staffId}:`,
                error?.message || error
            );
        }
    }

    if (!paymentStaffIds.length) failures.push("No payment staff recipients are configured.");
    transaction.notificationFailures = failures;
    if (failures.length) await savePaymentTransaction(transaction);
    return transaction;
}

async function flushPaymentWindow(client) {
    const now = Date.now();
    const windowMs = await getPaymentWindowMs();
    const transactions = await getPaymentTransactions();
    const heldTransactions = transactions.filter(transaction => {
        if (transaction?.status !== "unpaid") return false;
        const dueAt = Number(transaction.notifyAt) || Number(transaction.createdAt) + windowMs;
        return dueAt > now;
    });

    for (const transaction of heldTransactions) {
        const timer = pendingPaymentTimers.get(transaction.transactionId);
        if (timer) clearTimeout(timer);
        pendingPaymentTimers.delete(transaction.transactionId);

        const flushed = { ...transaction, notifyAt: now, updatedAt: now };
        await savePaymentTransaction(flushed);
        await sendPaymentNotifications(client, flushed);
    }

    return heldTransactions.length;
}

// ==========================================
// CREATE PAYMENT TRANSACTION
// ==========================================

async function createPaymentTransaction({
    client,
    winnerId,
    displayName,
    username,
    eventName,
    eventType,
    reward,
    sourceChannelId = null,
    sourceMessageId = null,
    deferNotifications = false,
    skipPaymentWindow = false,
    paymentMessage = null,
    economySource = null,

    // Optional transaction ID; reused IDs are made unique for a fresh payout.
    transactionId = null,
}) {
    if (!client) {
        throw new Error("Payment service requires the Discord client.");
    }

    if (!winnerId) {
        throw new Error("Payment requires a winner ID.");
    }

    const amount = Number(reward);

    if (!Number.isFinite(amount) || amount <= 0) {
        throw new Error("Payment reward must be a positive number.");
    }

    const now = Date.now();
    const paymentWindowMs = await getPaymentWindowMs();
    const recentTransactions = await getPaymentTransactions();
    const recent = recentTransactions.find(item =>
        item.winnerId === winnerId && item.status === "unpaid" && Number(item.createdAt) >= now - paymentWindowMs
    );
    if (recent) {
        const merged = {
            ...recent,
            reward: Number(recent.reward) + amount,
            eventNames: [...new Set([...eventNamesFor(recent), eventName || "Unknown Event"])],
            paymentMessage: paymentMessage || recent.paymentMessage || null,
            economySource: economySource || recent.economySource || null,
            notifyAt: skipPaymentWindow ? now : (Number(recent.notifyAt) || Number(recent.createdAt) + paymentWindowMs),
            updatedAt: now,
        };
        await savePaymentTransaction(merged);
        if (skipPaymentWindow) await sendPaymentNotifications(client, merged);
        else schedulePaymentNotification(client, merged);
        return merged;
    }

    let finalTransactionId = transactionId || createTransactionId();
    if (await getPaymentTransaction(finalTransactionId)) {
        finalTransactionId = `${finalTransactionId}-${createTransactionId().slice(-8)}`;
    }

    // ======================================
    // CREATE NEW TRANSACTION
    // ======================================

    const transaction = {
        transactionId: finalTransactionId,
        winnerId,
        displayName: displayName || username || "Unknown User",
        username: username || "Unknown",
        eventName: eventName || "Unknown Event",
        eventNames: [eventName || "Unknown Event"],
        paymentMessage,
        economySource,
        eventType: eventType || "Unknown",
        reward: amount,
        status: "unpaid",
        paidBy: null,
        paidAt: null,
        sourceChannelId,
        sourceMessageId,
        staffMessages: [],
        createdAt: now,
        updatedAt: now,
        notifyAt: skipPaymentWindow ? now : now + paymentWindowMs,
    };

    // Save before sending staff DMs.
    await savePaymentTransaction(transaction);

    if (skipPaymentWindow) await sendPaymentNotifications(client, transaction);
    else schedulePaymentNotification(client, transaction);

    console.log(
        `💳 PAYMENT CREATED | ${transaction.transactionId} | ` +
        `Winner: ${username} | Reward: ${amount} Mora`
    );

    return transaction;
}

// ==========================================
// UPDATE ALL PAYMENT MESSAGES
// ==========================================

async function updateAllPaymentMessages(client, transaction) {
    await Promise.allSettled(
        (transaction.staffMessages || []).map(async (staffMessage) => {
            const channel = await client.channels.fetch(
                staffMessage.channelId
            );

            if (!channel) return;

            const message = await channel.messages.fetch(
                staffMessage.messageId
            );

            await message.edit({
                embeds: [buildPaymentEmbed(transaction)],
                components: buildPaymentButtons(transaction),
            });
        })
    );
}

// ==========================================
// MARK PAYMENT AS PAID
// ==========================================

async function handlePaymentButton(interaction) {
    if (!interaction.customId.startsWith("payment_paid_")) return;

    if (!(await getPaymentStaffIds()).includes(interaction.user.id)) {
        return interaction.reply({
            content: "❌ You are not authorized to mark payments as paid.",
            ephemeral: true,
        });
    }

    const transactionId = interaction.customId.replace(
        "payment_paid_",
        ""
    );

    try {
        const transaction = await getPaymentTransaction(
            transactionId
        );

        if (!transaction) {
            return interaction.reply({
                content: "❌ Transaction not found.",
                ephemeral: true,
            });
        }

        if (transaction.status === "paid") {
            return interaction.reply({
                content: "✅ This transaction has already been marked as paid.",
                ephemeral: true,
            });
        }

        const paidAt = Date.now();

        const updatedTransaction = {
            ...transaction,
            status: "paid",
            paidBy: interaction.user.id,
            paidAt,
            updatedAt: paidAt,
        };

        // Update the clicked message immediately.
        await interaction.update({
            embeds: [buildPaymentEmbed(updatedTransaction)],
            components: buildPaymentButtons(updatedTransaction),
        });

        // Update Redis and all staff messages in the background.
        setImmediate(async () => {
            try {
                await updatePaymentTransaction(transactionId, {
                    status: "paid",
                    paidBy: interaction.user.id,
                    paidAt,
                });

                await updateAllPaymentMessages(
                    interaction.client,
                    updatedTransaction
                );

                console.log(
                    `✅ PAYMENT MARKED PAID | ${transactionId}`
                );
            } catch (error) {
                console.error(
                    "[PAYMENT] Background update failed:",
                    error
                );
            }
        });

    } catch (error) {
        console.error("[PAYMENT] Button error:", error);

        if (!interaction.replied && !interaction.deferred) {
            await interaction.reply({
                content: "❌ Something went wrong while updating this payment.",
                ephemeral: true,
            }).catch(() => {});
        }
    }
}

// ==========================================
// EXPORTS
// ==========================================

module.exports = {
    PAYMENT_STAFF,
    paymentCommand,
    handlePaymentCommand,
    getPaymentStaffIds,
    getPaymentWindowMs,
    flushPaymentWindow,
    createPaymentTransaction,
    getPaymentTransaction,
    handlePaymentButton,
    buildPaymentEmbed,
    buildPaymentButtons,
};
