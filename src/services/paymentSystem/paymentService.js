
// src/services/paymentService.js

const {
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    EmbedBuilder,
} = require("discord.js");

const {
    savePaymentTransaction,
    getPaymentTransaction,
    updatePaymentTransaction,
    getPaymentTransactions,
} = require("./paymentRedis");

const PAYMENT_GROUP_WINDOW_MS = 10 * 60 * 1000;
const pendingPaymentTimers = new Map();



// ==========================================
// PAYMENT STAFF
// ==========================================

const ID = process.env.CLIENT_ID;

const PAYMENT_STAFF = ID == "1551252240986149016"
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
                    `/club payout club:World Adventure Club user:@${transaction.username} amount:${transaction.reward} message:Reward for ${[...new Set(transaction.eventNames || [transaction.eventName])].filter(Boolean).map(cleanEventName).join(" + ")}`,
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
    const dueAt = Number(transaction.notifyAt) || Date.now() + PAYMENT_GROUP_WINDOW_MS;
    const timer = setTimeout(async () => {
        pendingPaymentTimers.delete(transaction.transactionId);
        try {
            const current = await getPaymentTransaction(transaction.transactionId);
            if (current && current.status === "unpaid") await sendPaymentNotifications(client, current);
        } catch (error) {
            console.error("Delayed payment notification failed:", error?.message || error);
        }
    }, Math.max(0, dueAt - Date.now()));
    pendingPaymentTimers.set(transaction.transactionId, timer);
}
function cleanEventName(name) {
    const original = String(name || "Unknown Event").trim();
    const normalized = original.toLowerCase().replace(/\s+/g, " ");
    if (normalized === "world quiz event") return "Quiz";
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
    const sentStaffIds = new Set(
        (transaction.staffMessages || []).map(
            message => message.staffId
        )
    );

    for (const staffId of PAYMENT_STAFF) {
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
            console.error(
                `❌ Payment DM failed for staff ${staffId}:`,
                error?.message || error
            );
        }
    }

    return transaction;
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
    const recentTransactions = await getPaymentTransactions();
    const recent = recentTransactions.find(item =>
        item.winnerId === winnerId && item.status === "unpaid" && Number(item.createdAt) >= now - PAYMENT_GROUP_WINDOW_MS
    );
    if (recent) {
        const merged = {
            ...recent,
            reward: Number(recent.reward) + amount,
            eventNames: [...new Set([...eventNamesFor(recent), eventName || "Unknown Event"])],
            notifyAt: Number(recent.notifyAt) || Number(recent.createdAt) + PAYMENT_GROUP_WINDOW_MS,
            updatedAt: now,
        };
        await savePaymentTransaction(merged);
        schedulePaymentNotification(client, merged);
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
        eventType: eventType || "Unknown",
        reward: amount,
        status: "unpaid",
        paidBy: null,
        paidAt: null,
        sourceChannelId,
        sourceMessageId,
        staffMessages: [],
        createdAt: Date.now(),
        updatedAt: Date.now(),
    };

    // Save before sending staff DMs.
    await savePaymentTransaction(transaction);

    schedulePaymentNotification(client, transaction);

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

    if (!PAYMENT_STAFF.includes(interaction.user.id)) {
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
    createPaymentTransaction,
    getPaymentTransaction,
    handlePaymentButton,
    buildPaymentEmbed,
    buildPaymentButtons,
};
