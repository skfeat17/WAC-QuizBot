
const {
    SlashCommandBuilder,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    EmbedBuilder,
    MessageFlags,
} = require("discord.js");

const {
    getActiveMysteryEventId,
    acquireMysteryEvent,
    releaseMysteryEvent,
    saveMysteryEvent,
    getMysteryEvent,
    updateMysteryEvent,

    getMysteryCooldown,
    getIncorrectAnswerCooldown,
    claimIncorrectAnswerCooldown,
    Incorrect_Answer_Cooldown,
    listAllMysteryCooldowns,
    claimMysteryCooldown,
    getMysteryAnswerCooldownRange,
    setMysteryAnswerCooldownRange,
    setMysteryCooldown,
    clearMysteryCooldown,
    clearAllMysteryCooldowns,

    getMysteryQuestionPoolSize,
    claimMysteryQuestion,

    saveMysteryAttempt,
    getMysteryAttempt,
    claimMysteryQuestionAnswer,
    reserveMysteryUserAttempt,
    releaseMysteryUserAttempt,
    refreshMysteryUserAttempt,
    getMysteryUserAttempt,
    clearMysteryUserAttempt,

    MYSTERY_EVENT_COOLDOWN_IMMUNE,
} = require("./worldQuizRedis");
const eventRotation = require("../Utils/eventRotation");
const goldenTicketLoyalty = require("../goldenTicket/goldenTicketLoyalty");

const {
    generateMysteryQuestionBatch,
} = require("./worldQuizAI");

// ============================================================
// PAYMENT & STATISTICS
// ============================================================

const {
    createPaymentTransaction,
} = require("../paymentSystem/paymentService");

const {
    recordParticipation,
    recordMora,
} = require("../statsService");


// ============================================================
// CONFIG
// ============================================================

let formattedTime;

const MYSTERY_EVENT_ID = "daily-world-mystery";

const EVENT_NAME = "🌍 World Trivia Event";

const EVENT_TYPE = "World Trivia Event";

const REWARD_MIN = 10;
const REWARD_MAX = 20;
const DEFAULT_REWARD_SETTINGS = {
    mode: "rng",
    value: 10,
};

const MORA_EMOJI = "<:mora:1503931162525962333>";

const PAYMENT_STAFF_ID = "1295671787375296542";

const REVEAL_BUTTON_ID = "mysteryevent_reveal";

const ANSWER_BUTTON_PREFIX = "mysteryevent_answer";
const NEW_QUESTION_BUTTON_PREFIX = "mysteryevent_new_question";
const MAX_NEW_QUESTION_REQUESTS = 3;
const ACTIVE_QUESTION_TTL_MS = 5 * 60 * 1000;
const MYSTERY_ANSWER_CLAIM_TTL_MS = 24 * 60 * 60 * 1000;
const mysteryAnswerClaims = new Map();

function claimMysteryAnswerInProcess(attemptId) {
    const now = Date.now();
    for (const [id, claimedAt] of mysteryAnswerClaims) {
        if (now - claimedAt >= MYSTERY_ANSWER_CLAIM_TTL_MS) mysteryAnswerClaims.delete(id);
    }
    if (mysteryAnswerClaims.has(attemptId)) return false;
    mysteryAnswerClaims.set(attemptId, now);
    return true;
}

function releaseMysteryAnswerInProcess(attemptId) {
    mysteryAnswerClaims.delete(attemptId);
}

// ============================================================
// QUESTION POOL RESTOCK
// ============================================================

const MYSTERY_POOL_RESTOCK_THRESHOLD = 10;

let mysteryPoolRestockInProgress = false;

/**
 * Restocks the question pool in the background
 * whenever 5 or fewer questions remain.
 */
function startMysteryPoolRestockInBackground(source = "unknown") {
    if (mysteryPoolRestockInProgress) {
        console.log(`🔄 POOL RESTOCK ALREADY RUNNING | ${source}`);
        return;
    }

    mysteryPoolRestockInProgress = true;

    (async () => {
        try {
            const poolSize = await getMysteryQuestionPoolSize();

            console.log(
                `📦 QUESTION POOL CHECK | ${poolSize} questions | ${source}`
            );

            if (poolSize > MYSTERY_POOL_RESTOCK_THRESHOLD) {
                console.log(
                    `✅ POOL ABOVE RESTOCK THRESHOLD | ${poolSize}`
                );

                return;
            }

            console.log(
                `🔄 BACKGROUND RESTOCK STARTED | Pool: ${poolSize}`
            );

            await generateMysteryQuestionBatch();

            const updatedPoolSize =
                await getMysteryQuestionPoolSize();

            console.log(
                `✅ BACKGROUND RESTOCK COMPLETE | Pool: ${updatedPoolSize}`
            );
        } catch (error) {
            console.error(
                "❌ BACKGROUND MYSTERY POOL RESTOCK FAILED:",
                error
            );
        } finally {
            mysteryPoolRestockInProgress = false;
        }
    })();
}

// ============================================================
// RANDOM HELPERS
// ============================================================

function randomInt(min, max) {
    return Math.floor(Math.random() * (max - min + 1)) + min;
}

function formatDuration(seconds) {
    seconds = Math.max(0, Number(seconds) || 0);

    const hours = Math.floor(seconds / 3600);
    const minutes = Math.floor((seconds % 3600) / 60);
    const remainingSeconds = seconds % 60;

    return [
        hours > 0 ? `${hours}h` : null,
        minutes > 0 ? `${minutes}m` : null,
        remainingSeconds > 0 ? `${remainingSeconds}s` : null,
    ].filter(Boolean).join(" ") || "0s";
}

function generateReward() {
    const DROP_RATES = {
        common: 85,
        uncommon: 10,
        rare: 4,
        jackpot: 1,
    };

    const roll = Math.random() * 100;

    if (roll < DROP_RATES.common) {
        return randomInt(10, 12);
    }

    if (roll < DROP_RATES.common + DROP_RATES.uncommon) {
        return randomInt(13, 14);
    }

    if (
        roll <
        DROP_RATES.common +
        DROP_RATES.uncommon +
        DROP_RATES.rare
    ) {
        const rareRewards = [
            { chance: 60, reward: 15 },
            { chance: 20, reward: 16 },
            { chance: 13, reward: 17 },
            { chance: 5, reward: 18 },
            { chance: 2, reward: 19 },
        ];

        const rareRoll = Math.random() * 100;
        let cumulative = 0;

        for (const item of rareRewards) {
            cumulative += item.chance;

            if (rareRoll < cumulative) {
                return item.reward;
            }
        }
    }

    return 20;
}

async function getRewardSettings() {
    const saved = await getMysteryEvent("reward-settings");
    return {
        ...DEFAULT_REWARD_SETTINGS,
        ...(saved && typeof saved === "object" ? saved : {}),
    };
}

async function saveRewardSettings(settings) {
    await updateMysteryEvent("reward-settings", {
        ...DEFAULT_REWARD_SETTINGS,
        ...settings,
    });
}

async function setWorldQuizRewardSettings(settings) {
    if (!settings || !["rng", "custom"].includes(settings.mode)) {
        throw new Error("Reward mode must be rng or custom.");
    }
    const value = Number(settings.value);
    if (!Number.isSafeInteger(value) || value < 1 || value > 100000) {
        throw new Error("Custom reward must be between 1 and 100000 Mora.");
    }
    const next = { mode: settings.mode, value };
    await saveRewardSettings(next);
    return next;
}

function createAttemptId() {
    return (
        `MYSTERY-${Date.now().toString(36).toUpperCase()}-` +
        Math.random()
            .toString(36)
            .slice(2, 8)
            .toUpperCase()
    );
}

// ============================================================
// PUBLIC EVENT EMBED
// This message is never edited by the bot.
// ============================================================

async function buildMysteryEventEmbed() {
    return new EmbedBuilder()
        .setColor(0x5865f2)
        .setTitle("🌍 World Trivia Event!")
        .setDescription(
            [
                "━━━━━━━━━━━━━━━━━━━━",
                "",
                "🗺️ **Test Your World Knowledge!**",
                "",
                "Click **Answer** below to get a random",
                "geography, history,culture etc.. trivia question.",
                "",
                `🎁 **Reward: Up to ${REWARD_MAX} ${MORA_EMOJI}**`,
                "",
                "<:paimonThink:1505801467435548752> Ready to prove you know the world?",
                "",
                "━━━━━━━━━━━━━━━━━━━━",
            ].join("\n")
        )
        .setFooter({
            text:
                "World Trivia Event • Earn up to 100 Mora",
        });
}

function buildRevealButton() {
    return new ActionRowBuilder().addComponents(
        new ButtonBuilder()
            .setCustomId(REVEAL_BUTTON_ID)
            .setLabel("Answer")
            .setEmoji("🔮")
            .setStyle(ButtonStyle.Primary),

        new ButtonBuilder()
            .setCustomId("wac:leaderboard:open")
            .setLabel("Leaderboard")
            .setEmoji("🏆")
            .setStyle(ButtonStyle.Secondary)
    );
}

// ============================================================
// EPHEMERAL QUESTION
// ============================================================

function buildQuestionEmbed(question, attemptId, newQuestionRequests = 0) {
    const rotationPromise = eventRotation.notice("mystery");
    return new EmbedBuilder()
        .setColor(0x5865f2)
        .setTitle("🌍 YOUR WORLD TRIVIA QUESTION")
        .setDescription(
            [
                `**${question.question}**`,
                "",
                "Choose the correct answer below.",
                "",
            ].join("\n")
        )
        .setFooter({
            text:
                `Category: ${question.category}`,
        });
}

function buildAnswerButtons(question, attemptId, newQuestionRequests = 0) {
    const row = new ActionRowBuilder();

    question.answers.forEach((answer, index) => {
        row.addComponents(
            new ButtonBuilder()
                .setCustomId(
                    `${ANSWER_BUTTON_PREFIX}:${attemptId}:${question.id}:${index}`
                )
                .setLabel(
                    `${String.fromCharCode(65 + index)}. ${answer}`
                )
                .setStyle(ButtonStyle.Secondary)
        );
    });

    const requestRow = new ActionRowBuilder().addComponents(
        new ButtonBuilder()
            .setCustomId(`${NEW_QUESTION_BUTTON_PREFIX}:${attemptId}`)
            .setLabel(`Request New Question (${Math.max(0, MAX_NEW_QUESTION_REQUESTS - newQuestionRequests)} left)`)
            .setEmoji("🔄")
            .setStyle(ButtonStyle.Primary)
            .setDisabled(newQuestionRequests >= MAX_NEW_QUESTION_REQUESTS)
    );

    return [row, requestRow];
}

function buildAttemptQuestion(attempt, question) {
    return {
        ...attempt,
        questionId: question.id,
        category: question.category,
        subject: question.subject,
        question: question.question,
        answers: question.answers,
        correctAnswer: question.correctAnswer,
        explanation: question.explanation,
        selectedAnswer: null,
        correct: null,
        reward: null,
        cooldownSeconds: null,
        answered: false,

        newQuestionRequests: 0,
        answeredAt: null,
        questionStartedAt: Date.now(),
        updatedAt: Date.now(),
    };
}

async function handleMysteryNewQuestion(interaction) {
    const attemptId = interaction.customId.split(":")[1];
    const userId = interaction.user.id;
    await interaction.deferUpdate();

    if (!(await eventRotation.isRewardActive("mystery"))) {
        const unlock = eventRotation.windowAt().end;
        await interaction.editReply({ embeds: [new EmbedBuilder().setColor(0x5865f2).setTitle("🌍 Trivia Event is Off Rotation").setDescription(`**World Trivia** rewards are currently off rotation. They unlock <t:${Math.floor(unlock / 1000)}:F> (<t:${Math.floor(unlock / 1000)}:R>).`) ], components: [] });
        return true;
    }

    const attempt = await getMysteryAttempt(attemptId);
    if (!attempt || attempt.userId !== userId) {
        await interaction.followUp({
            content: attempt ? "❌ This question belongs to another player." : "❌ This daily question attempt could not be found.",
            flags: MessageFlags.Ephemeral,
        });
        return true;
    }
    if (attempt.answered) return true;

    const startedAt = Number(attempt.questionStartedAt) || Number(attempt.createdAt) || 0;
    if (Date.now() - startedAt >= ACTIVE_QUESTION_TTL_MS) {
        await interaction.editReply({
            content: "This World Trivia question expired after 5 minutes. Start a new question from the event panel.",
            embeds: [],
            components: [],
        });
        await releaseMysteryUserAttempt(userId, attemptId);
        return true;
    }
    if (!await refreshMysteryUserAttempt(userId, attemptId)) {
        await interaction.editReply({
            content: "This World Trivia question expired. Start a new question from the event panel.",
            embeds: [],
            components: [],
        });
        return true;
    }

    const requestCount = Number(attempt.newQuestionRequests) || 0;
    if (requestCount >= MAX_NEW_QUESTION_REQUESTS) {
        await interaction.editReply({
            embeds: [buildQuestionEmbed(attempt, attemptId, requestCount)],
            components: buildAnswerButtons(attempt, attemptId, requestCount),
        });
        return true;
    }

    startMysteryPoolRestockInBackground("new question request");
    const question = await claimMysteryQuestion();
    if (!question) {
        await interaction.followUp({
            embeds: [buildNoQuestionEmbed()],
            flags: MessageFlags.Ephemeral,
        });
        return true;
    }

    const updatedAttempt = buildAttemptQuestion(attempt, question);
    updatedAttempt.newQuestionRequests = requestCount + 1;
    await saveMysteryAttempt(attemptId, updatedAttempt);

    await interaction.editReply({
        embeds: [buildQuestionEmbed(question, attemptId, updatedAttempt.newQuestionRequests)],
        components: buildAnswerButtons(question, attemptId, updatedAttempt.newQuestionRequests),
    });
    return true;
}

// ============================================================
// RESULT EMBEDS
// ============================================================

function getNextAttemptText(attempt) {
    const cooldownSeconds =
        Number(attempt.cooldownSeconds) || 0;

    if (cooldownSeconds <= 0) {
        return "You can play again now.";
    }

    const nextAttemptTimestamp = Math.floor(
        (
            Number(attempt.answeredAt || Date.now()) +
            cooldownSeconds * 1000
        ) / 1000
    );

    return `⏳ **Next attempt:** <t:${nextAttemptTimestamp}:R>`;
}

function buildCorrectEmbed(attempt) {
    return new EmbedBuilder()
        .setColor(0x57f287)
        .setTitle("✅ ANSWERED CORRECTLY")
        .setDescription([
            "You answered the trivia question correctly!",
            "",
            `🎁 **Reward:** ${attempt.reward} ${MORA_EMOJI}`,
            "📖 **Did you know?**",
            attempt.explanation,
            "",
            getNextAttemptText(attempt),
            "",
            "**NOTE:** We'd appreciate it if you shared the fact from the next message! <:1EmojiCatSalute:936530415177576458>",
        ].join("\n"));
}

function buildIncorrectEmbed(attempt) {
    return new EmbedBuilder()
        .setColor(0xed4245)
        .setTitle("❌ INCORRECT ANSWER")
        .setDescription([
            "That's not the correct answer.",
            "",
            `⏳ A **${Incorrect_Answer_Cooldown} seconds cooldown** has been applied for incorrect answers.`,
            "",
            getNextAttemptText(attempt),
            "",
            "📖 The fact is shared below so you can still learn something new!",
        ].join("\n"));
}

function buildCooldownEmbed() {
    return new EmbedBuilder()
        .setColor(0xfee75c)
        .setTitle("⏳ NOT YET...")
        .setDescription([
            "",
            `⏱️ **Time Remaining:** ${formattedTime}`,
            "",
            "Come back later for your next world trivia question! <:waiting:1505801859502178305>",
        ].join("\n"));
}

function buildNoQuestionEmbed() {
    return new EmbedBuilder()
        .setColor(0xfee75c)
        .setTitle("🌍 WORLD TRIVIA QUESTIONS ARE RESTOCKING...")
        .setDescription([
            "There are no fresh questions",
            "available right now.",
            "",
            "The question pool is being refilled.",
            "Please try again shortly!",
        ].join("\n"));
}

// ============================================================
// DISABLED ANSWER BUTTONS
// ============================================================

function buildDisabledAnswerButtons(attempt) {
    const row = new ActionRowBuilder();

    attempt.answers.forEach((answer, index) => {
        let style = ButtonStyle.Secondary;

        if (index === attempt.correctAnswer) {
            style = ButtonStyle.Success;
        } else if (index === attempt.selectedAnswer) {
            style = ButtonStyle.Danger;
        }

        row.addComponents(
            new ButtonBuilder()
                .setCustomId(
                    `${ANSWER_BUTTON_PREFIX}:${attempt.attemptId}:${attempt.questionId}:${index}`
                )
                .setLabel(
                    `${String.fromCharCode(65 + index)}. ${answer}`
                )
                .setStyle(style)
                .setDisabled(true)
        );
    });

    return [row];
}

// ============================================================
// START EVENT
// ============================================================

async function startMysteryEvent(interaction) {
    console.log("\n========================================");
    console.log("🌍 STARTING WORLD TRIVIA EVENT");

    const existing = await getActiveMysteryEventId();

    if (existing) {
        console.log(`⚠️ ALREADY ACTIVE | ${existing}`);

        return {
            success: false,
            reason: "already_active",
            event: await getMysteryEvent(existing),
        };
    }

    const acquired = await acquireMysteryEvent(
        MYSTERY_EVENT_ID
    );

    if (!acquired) {
        return {
            success: false,
            reason: "already_active",
        };
    }

    try {
        const poolSize =
            await getMysteryQuestionPoolSize();

        console.log(
            `📦 CURRENT QUESTION POOL: ${poolSize}`
        );

        startMysteryPoolRestockInBackground("event start");

        const event = {
            eventId: MYSTERY_EVENT_ID,
            active: true,
            createdAt: Date.now(),
            updatedAt: Date.now(),
        };

        await saveMysteryEvent(
            MYSTERY_EVENT_ID,
            event
        );

        await interaction.editReply({
            embeds: [
                await buildMysteryEventEmbed(),
            ],
            components: [
                buildRevealButton(),
            ],
        });

        console.log("✅ MYSTERY EVENT ACTIVE");
        console.log(`📦 Question Pool: ${poolSize}`);
        console.log("📢 Public Daily World Event embed created");
        console.log("========================================\n");

        return {
            success: true,
            event,
        };
    } catch (error) {
        await releaseMysteryEvent(MYSTERY_EVENT_ID);

        console.error(
            "❌ MYSTERY EVENT START FAILED:",
            error
        );

        throw error;
    }
}

// ============================================================
// KILL EVENT
// ============================================================

async function killMysteryEvent() {
    const eventId = await getActiveMysteryEventId();

    if (!eventId) {
        return {
            success: false,
            reason: "not_active",
        };
    }

    const event = await getMysteryEvent(eventId);

    await releaseMysteryEvent(eventId);

    if (event) {
        event.active = false;
        event.updatedAt = Date.now();

        await saveMysteryEvent(eventId, event);
    }

    console.log(
        `🛑 DAILY WORLD EVENT STOPPED | ${eventId}`
    );

    console.log("📦 QUESTION POOL PRESERVED");
    console.log("📚 QUESTION HISTORY PRESERVED");

    return {
        success: true,
        event,
    };
}

// ============================================================
// REVEAL BUTTON
// ============================================================

async function handleMysteryReveal(interaction) {
    const userId = interaction.user.id;

    console.log("\n========================================");
    console.log("🌍 DAILY QUESTION REVEAL");
    console.log(
        `👤 ${interaction.user.username} | ${userId}`
    );
    console.log("========================================");

    try {
        await interaction.deferReply({
            flags: MessageFlags.Ephemeral,
        });
    } catch (error) {
        console.warn("[MYSTERY] deferReply failed:", error?.message || error);
        return true;
    }

    if (!(await eventRotation.isRewardActive("mystery"))) {
        const unlock = eventRotation.windowAt().end;
        await interaction.editReply({ embeds: [new EmbedBuilder().setColor(0x5865f2).setTitle("🌍 Quiz Event Off Rotation").setDescription(`**World Trivia** rewards are currently off rotation. They unlock <t:${Math.floor(unlock / 1000)}:F> (<t:${Math.floor(unlock / 1000)}:R>).`) ], components: [] });
        return true;
    }

    // --------------------------------------------------------
    // EVENT CHECK
    // --------------------------------------------------------

    const activeEvent = await getActiveMysteryEventId();

    if (!activeEvent) {
        console.log(
            `❌ REVEAL BLOCKED | Event inactive | ${userId}`
        );

        await interaction.editReply({
            content:
                "❌ The Daily World Event is not currently active.",
        });

        return true;
    }

    // --------------------------------------------------------
    // INCORRECT-ANSWER COOLDOWN
    // --------------------------------------------------------

    const incorrectCooldown =
        await getIncorrectAnswerCooldown(userId);

    if (Number(incorrectCooldown) > 0) {
        const timestamp =
            Math.floor(Date.now() / 1000) +
            Number(incorrectCooldown);

        await interaction.editReply({
            embeds: [
                new EmbedBuilder()
                    .setColor(0xed4245)
                    .setTitle("⏳ Cooldown Active")
                    .setDescription(
                        `You can try again <t:${timestamp}:R>.`
                    ),
            ],
            components: [],
        });

        return true;
    }

    // --------------------------------------------------------
    // NORMAL COOLDOWN
    // --------------------------------------------------------

    const immune =
        MYSTERY_EVENT_COOLDOWN_IMMUNE.includes(userId);

    if (immune) {
        console.log(`🛡️ COOLDOWN IMMUNE | ${userId}`);
    } else {
        const cooldown =
            await getMysteryCooldown(userId);

        if (Number(cooldown) > 0) {
            console.log("⏳ COOLDOWN BLOCK");

            const remainingSeconds =
                Math.max(0, Number(cooldown));

            const hours =
                Math.floor(remainingSeconds / 3600);

            const minutes =
                Math.floor((remainingSeconds % 3600) / 60);

            const seconds =
                remainingSeconds % 60;

            formattedTime = hours > 0
                ? `${hours}h ${minutes}m ${seconds}s`
                : minutes > 0
                    ? `${minutes}m ${seconds}s`
                    : `${seconds}s`;

            console.log(
                `👤 Display Name: ${interaction.member?.displayName ||
                interaction.user.displayName ||
                interaction.user.username
                }`
            );

            console.log(
                `⏱️ Remaining Cooldown: ${formattedTime}`
            );

            await interaction.editReply({
                embeds: [
                    buildCooldownEmbed(),
                ],
            });

            return true;
        }
    }

    // --------------------------------------------------------
    // QUESTION POOL
    // --------------------------------------------------------

    const attemptId = createAttemptId();
    const attemptReserved = await reserveMysteryUserAttempt(userId, attemptId);
    if (!attemptReserved) {
        await interaction.editReply({
            content: "You already have a World Trivia question open. Answer that question before starting another.",
            embeds: [],
            components: [],
        });
        return true;
    }

    startMysteryPoolRestockInBackground("question reveal");

    const question = await claimMysteryQuestion();

    if (!question) {
        await releaseMysteryUserAttempt(userId, attemptId);
        console.log(
            "📦 QUESTION POOL EMPTY | BACKGROUND RESTOCK RUNNING"
        );

        console.log(
            `❌ NO DAILY QUESTION AVAILABLE | ${userId}`
        );

        await interaction.editReply({
            embeds: [
                buildNoQuestionEmbed(),
            ],
        });

        return true;
    }

    // --------------------------------------------------------
    // CREATE ATTEMPT
    // --------------------------------------------------------

    const attempt = {
        attemptId,

        userId,

        username: interaction.user.username,

        questionId: question.id,

        category: question.category,

        subject: question.subject,

        question: question.question,

        answers: question.answers,

        correctAnswer: question.correctAnswer,

        explanation: question.explanation,

        selectedAnswer: null,

        correct: null,

        reward: null,

        cooldownSeconds: null,

        answered: false,

        newQuestionRequests: 0,

        createdAt: Date.now(),

        answeredAt: null,

        transactionId: null,
        questionStartedAt: Date.now(),
    };

    try {
        await saveMysteryAttempt(attemptId, attempt);
    } catch (error) {
        await releaseMysteryUserAttempt(userId, attemptId).catch(() => {});
        throw error;
    }

    // --------------------------------------------------------
    // LOG QUESTION
    // --------------------------------------------------------

    console.log("🎯 DAILY QUESTION SELECTED");
    console.log(`👤 User: ${userId}`);
    console.log(`📚 Category: ${question.category}`);
    console.log(`❓ Question: ${question.question}`);
    console.log("🔢 Options:");

    question.answers.forEach((answer, index) => {
        console.log(
            `   ${String.fromCharCode(65 + index)}. ${answer}`
        );
    });

    console.log(
        `✅ Correct: ${String.fromCharCode(65 + question.correctAnswer)}. ${question.answers[question.correctAnswer]}`
    );

    console.log(
        `⏱️ Cooldown: ${immune
            ? "IMMUNE"
            : "NOT STARTED — starts after answer"
        }`
    );

    // --------------------------------------------------------
    // SHOW EPHEMERAL QUESTION
    // --------------------------------------------------------

    await interaction.editReply({
        embeds: [
            buildQuestionEmbed(
                question,
                attemptId,
                0
            ),
        ],
        components: buildAnswerButtons(
            question,
            attemptId,
            0
        ),
    });

    return true;
}

// ============================================================
// ANSWER BUTTON
// ============================================================

async function handleMysteryAnswer(interaction) {
    if (
        !interaction.customId.startsWith(
            `${ANSWER_BUTTON_PREFIX}:`
        )
    ) {
        return false;
    }

    const parts = interaction.customId.split(":");

    const attemptId = parts[1];

    const clickedQuestionId = parts[2];
    const selectedAnswer = Number(parts[3]);

    // Claim synchronously before any async lookups. Two rapid interactions can
    // otherwise both pass the initial attempt read before Redis responds.
    const localClaimId = `${attemptId}:${clickedQuestionId}`;
    if (!claimMysteryAnswerInProcess(localClaimId)) {
        if (!interaction.deferred && !interaction.replied) {
            await interaction.deferUpdate().catch(() => {});
        }
        await interaction.followUp({
            content: "This question has already been submitted. Please wait for the result.",
            flags: MessageFlags.Ephemeral,
        }).catch(() => {});
        return true;
    }

    const userId = interaction.user.id;

    console.log("\n========================================");
    console.log("🌍 DAILY QUESTION ANSWER");
    console.log(
        `👤 ${interaction.user.username} | ${userId}`
    );
    console.log(`🔢 Selected: ${selectedAnswer}`);
    console.log("========================================");

    // Acknowledge the button immediately. Discord invalidates component
    // interactions after the response window, and users can also click a
    // stale button. Treat that as an expired interaction instead of letting
    // the rejection escape through the client event listener.
    try {
        if (!interaction.deferred && !interaction.replied) await interaction.deferUpdate();
    } catch (error) {
        if (error?.code === 10062 || error?.code === 40060) {
            console.warn(`[MYSTERY] Ignoring expired/already-acknowledged answer interaction ${interaction.id} (code ${error.code}).`);
            return true;
        }
        throw error;
    }

    // --------------------------------------------------------
    // LOAD ATTEMPT
    // --------------------------------------------------------

    const attempt = await getMysteryAttempt(attemptId);

    if (!attempt) {
        releaseMysteryAnswerInProcess(localClaimId);
        await interaction.followUp({
            content:
                "❌ This daily question attempt could not be found.",
            flags: MessageFlags.Ephemeral,
        });

        return true;
    }

    if (!(await eventRotation.isRewardActive("mystery"))) {
        releaseMysteryAnswerInProcess(localClaimId);
        const unlock = eventRotation.windowAt().end;
        await interaction.followUp({ embeds: [new EmbedBuilder().setColor(0x5865f2).setTitle("🌍 World Trivia Event Off Rotation").setDescription(`World Trivia rewards are currently off rotation. They unlock <t:${Math.floor(unlock / 1000)}:F> (<t:${Math.floor(unlock / 1000)}:R>).`) ], flags: MessageFlags.Ephemeral });
        return true;
    }

    // --------------------------------------------------------
    // USER OWNERSHIP
    // --------------------------------------------------------

    if (attempt.userId !== userId) {
        releaseMysteryAnswerInProcess(localClaimId);
        await interaction.followUp({
            content:
                "❌ This question belongs to another player.",
            flags: MessageFlags.Ephemeral,
        });

        return true;
    }

    // Buttons from a replaced question must never answer the current one.
    if (String(attempt.questionId) !== String(clickedQuestionId)) {
        releaseMysteryAnswerInProcess(localClaimId);
        await interaction.followUp({
            content: "This question has expired. Please use the latest question shown.",
            flags: MessageFlags.Ephemeral,
        });
        return true;
    }

    const questionStartedAt = Number(attempt.questionStartedAt) || Number(attempt.createdAt) || 0;
    if (Date.now() - questionStartedAt >= ACTIVE_QUESTION_TTL_MS) {
        releaseMysteryAnswerInProcess(localClaimId);
        await interaction.editReply({
            content: "This World Trivia question expired after 5 minutes. Start a new question from the event panel.",
            embeds: [],
            components: [],
        }).catch(() => {});
        await releaseMysteryUserAttempt(userId, attemptId);
        return true;
    }
    if (String(await getMysteryUserAttempt(userId) || "") !== String(attemptId)) {
        releaseMysteryAnswerInProcess(localClaimId);
        await interaction.editReply({
            content: "This World Trivia question is no longer active. Start a new question from the event panel.",
            embeds: [],
            components: [],
        }).catch(() => {});
        return true;
    }

    // --------------------------------------------------------
    // INCORRECT-ANSWER COOLDOWN
    // --------------------------------------------------------

    const incorrectCooldown =
        await getIncorrectAnswerCooldown(userId);

    if (Number(incorrectCooldown) > 0) {
        releaseMysteryAnswerInProcess(localClaimId);
        const remainingSeconds =
            Number(incorrectCooldown);

        const embed = new EmbedBuilder()
            .setColor(0xff0000)
            .setTitle("❌ Incorrect Answer Cooldown")
            .setDescription(
                `You cannot answer another question yet!\nTry again <t:${Math.floor(Date.now() / 1000) + remainingSeconds}:R>.`
            );

        await interaction.followUp({
            embeds: [embed],
            flags: MessageFlags.Ephemeral,
        });

        return true;
    }

    // --------------------------------------------------------
    // ALREADY ANSWERED
    // --------------------------------------------------------

    if (attempt.answered) {
        return true;
    }

    // Atomically consume this question before starting cooldown or reward work.
    // Discord can deliver two rapid clicks before the first result is persisted.
    const answerClaimed = await claimMysteryQuestionAnswer(attemptId, clickedQuestionId);
    if (!answerClaimed) {
        await interaction.followUp({
            content: "This question has already been answered. Please wait for the result.",
            flags: MessageFlags.Ephemeral,
        });
        return true;
    }

    // --------------------------------------------------------
    // VALIDATE OPTION
    // --------------------------------------------------------

    if (
        !Number.isInteger(selectedAnswer) ||
        selectedAnswer < 0 ||
        selectedAnswer >= attempt.answers.length
    ) {
        releaseMysteryAnswerInProcess(localClaimId);
        await interaction.followUp({
            content: "❌ Invalid answer.",
            flags: MessageFlags.Ephemeral,
        });

        return true;
    }

    // --------------------------------------------------------
    // CHECK ANSWER
    // --------------------------------------------------------

    const isCorrect =
        selectedAnswer === attempt.correctAnswer;

    const rewardActive = await eventRotation.isRewardActive("mystery");
    const rewardSettings = await getRewardSettings();
    const baseReward = isCorrect && rewardActive
        ? (rewardSettings.mode === "custom"
            ? Number(rewardSettings.value)
            : generateReward())
        : 0;
    const { getWorldQuizEventBuffPercent } = require("../weekly/weekly");
    const buffPercent = baseReward > 0 ? await getWorldQuizEventBuffPercent(interaction.user.id) : 0;
    const reward = baseReward > 0 ? Math.floor(baseReward * (1 + buffPercent / 100)) : 0;

    const cooldownWork = (async () => {
        if (isCorrect) {
            if (MYSTERY_EVENT_COOLDOWN_IMMUNE.includes(userId)) return 0;
            const result = await claimMysteryCooldown(userId);
            return result.claimed ? Number(result.cooldownSeconds) || 0 : 0;
        }
        const result = await claimIncorrectAnswerCooldown(userId);
        return result.claimed ? Number(result.cooldownSeconds) || Incorrect_Answer_Cooldown : Incorrect_Answer_Cooldown;
    })().catch(error => {
        console.error("[MYSTERY] Background cooldown claim failed:", error);
        return 0;
    });

    if (isCorrect) {
        console.log(
            `🎁 DAILY REWARD GENERATED | ${reward} Mora`
        );
    } else {
        console.log(
            `❌ INCORRECT ANSWER | ${Incorrect_Answer_Cooldown / 60}-MINUTE SEPARATE COOLDOWN | ${userId}`
        );
    }

    // --------------------------------------------------------
    // Participation and attempt persistence run after the answer result is shown.

    const answeredAttempt = {
        ...attempt,

        selectedAnswer,

        correct: isCorrect,

        reward,

        cooldownSeconds: 0,

        answered: true,

        answeredAt: Date.now(),
    };

    const disabledButtons =
        buildDisabledAnswerButtons(answeredAttempt);

    // --------------------------------------------------------
    // PRIVATE RESULT
    // --------------------------------------------------------

    if (isCorrect) {
        await interaction.editReply({
            embeds: [
                buildCorrectEmbed(answeredAttempt),
            ],
            components: disabledButtons,
        });
    } else {
        await interaction.editReply({
            embeds: [
                buildIncorrectEmbed(answeredAttempt),
            ],
            components: disabledButtons,
        });
    }

    // --------------------------------------------------------
    // PRIVATE FACT MESSAGE
    // --------------------------------------------------------

    try {
        await interaction.followUp({
            content:
                `📚 **The fact:**\n\`\`\`\n${attempt.explanation}\n\`\`\``,
            flags: MessageFlags.Ephemeral,
        });
    } catch (error) {
        console.error(
            "❌ IMMEDIATE FACT MESSAGE FAILED:",
            error.message
        );
    }

    // --------------------------------------------------------
    // PUBLIC INCORRECT RESULT
    //
    // Correct results are announced later, together with

    // --------------------------------------------------------

    if (!isCorrect) {
        try {
            await interaction.followUp({
                content:
                    `🌟 <@${userId}> answered incorrectly! Give it another try ❤️!`,
                allowedMentions: {
                    users: [userId],
                },
            });
        } catch (error) {
            console.error(
                "❌ PUBLIC RESULT FAILED:",
                error.message
            );
        }
    }

    // --------------------------------------------------------
    // BACKGROUND PROCESSING
    // --------------------------------------------------------

    processMysteryAnswerAfterResponse({
        interaction,
        attempt: answeredAttempt,
        attemptId,
        selectedAnswer,
        isCorrect,
        reward,
        baseReward,
        buffPercent,
        rewardSettings,
        cooldownWork,
    }).catch(error => {
        console.error(
            "❌ BACKGROUND ANSWER PROCESSING FAILED:",
            error
        );
    }).finally(() => {
        releaseMysteryUserAttempt(interaction.user.id, attemptId).catch(error => {
            console.error("[MYSTERY] Could not release active attempt:", error?.message || error);
        });
    });

    return true;
}

// ============================================================
// BACKGROUND ANSWER PROCESSING
// ============================================================

async function processMysteryAnswerAfterResponse({
    interaction,
    attempt,
    attemptId,
    selectedAnswer,
    isCorrect,
    reward,
    baseReward = 0,
    buffPercent = 0,
    rewardSettings,
    cooldownWork,
}) {
    try {
        const cooldownSeconds = await cooldownWork;
        const answeredAttempt = {
            ...attempt,
            selectedAnswer,
            correct: isCorrect,
            reward,
            cooldownSeconds,
            answered: true,
            answeredAt: attempt.answeredAt || Date.now(),
        };
        await interaction.editReply({
            embeds: [isCorrect ? buildCorrectEmbed(answeredAttempt) : buildIncorrectEmbed(answeredAttempt)],
            components: buildDisabledAnswerButtons(answeredAttempt),
        }).catch(error => {
            console.error("[MYSTERY] Could not refresh result with cooldown:", error?.message || error);
        });
        Promise.allSettled([
            recordParticipation("mystery", interaction.user.id),
            saveMysteryAttempt(attemptId, answeredAttempt),
        ]).then(results => {
            for (const result of results) {
                if (result.status === "rejected") console.error("[MYSTERY] Background answer record failed:", result.reason);
            }
        });

        // ----------------------------------------------------
        // SAVE ANSWER
        // ----------------------------------------------------

        // ----------------------------------------------------
        // FULL ANSWER LOG
        // ----------------------------------------------------

        console.log(`❓ Question: ${attempt.question}`);

        console.log(
            `🔘 Selected: ${String.fromCharCode(65 + selectedAnswer)}. ${attempt.answers[selectedAnswer]}`
        );

        console.log(
            `✅ Correct: ${String.fromCharCode(65 + attempt.correctAnswer)}. ${attempt.answers[attempt.correctAnswer]}`
        );

        console.log(
            `📊 Result: ${isCorrect ? "CORRECT" : "INCORRECT"}`
        );

        console.log(`🎁 Reward: ${reward} Mora (base: ${baseReward} Mora, buff: +${buffPercent}%)`);

        console.log(
            `⏱️ Cooldown: ${formatDuration(attempt.cooldownSeconds)}`
        );

        // ----------------------------------------------------
        if (isCorrect && reward > 0) {
            try {
                const extraMora = Math.max(0, reward - baseReward);
                if (extraMora > 0) {
                    const { addBuffMora } = require("../weekly/weeklyRedis");
                    addBuffMora(interaction.user.id, extraMora).catch(() => {});
                }
                const buffsCfg = require("../weekly/weeklyConfig.json").buffs || {};
                const perkTier = buffPercent >= (buffsCfg.championPercent ?? 50)
                    ? "Winner"
                    : buffPercent >= (buffsCfg.top10Percent ?? 30)
                        ? "Top 10"
                        : "Participant";
                const rewardDisplay = extraMora > 0
                    ? `${MORA_EMOJI} **\`${baseReward} Mora\`** + ${MORA_EMOJI} **\`${extraMora} Mora\`** [Quiz Challenge **${perkTier}** Perk]`
                    : `${MORA_EMOJI} **\`${reward} Mora\`**`;
                await interaction.followUp({
                    content:
                        `🎉 <@${interaction.user.id}> answered correctly and earned ${rewardDisplay}.`,
                    allowedMentions: { users: [interaction.user.id], parse: [] },
                });
            } catch (error) {
                console.error("❌ PUBLIC RESULT FAILED:", error.message);
            }
        }
        // PAYMENT
        // ----------------------------------------------------

        if (isCorrect && reward > 0) {
            try {
                const transaction =
                    await createPaymentTransaction({
                        client: interaction.client,

                        winnerId: interaction.user.id,

                        displayName:
                            interaction.member?.displayName ||
                            interaction.user.displayName,

                        username:
                            interaction.user.username,

                        eventName: EVENT_NAME,

                        eventType: EVENT_TYPE,

                        reward,

                        sourceChannelId:
                            interaction.channelId,

                        sourceMessageId:
                            interaction.message?.id || null,
                    });

                attempt.transactionId =
                    transaction.transactionId;

                await saveMysteryAttempt(
                    attemptId,
                    attempt
                );

                console.log(
                    `💳 PAYMENT CREATED | ${transaction.transactionId}`
                );

                await goldenTicketLoyalty.recordCompletion({ event: "mystery", userId: interaction.user.id, completionId: attemptId, completedAt: attempt.answeredAt, reward, transactionId: transaction.transactionId });

                await recordMora(
                    "mystery",
                    interaction.user.id,
                    reward
                );
            } catch (error) {
                console.error(
                    "❌ DAILY EVENT PAYMENT CREATION FAILED",
                    error
                );
            }
        }

        console.log(
            `🏁 DAILY QUESTION COMPLETE | ${attemptId}`
        );

        console.log(
            "========================================\n"
        );
    } catch (error) {
        console.error(
            "❌ BACKGROUND ANSWER PROCESSING FAILED:",
            error
        );
    }
}

async function postWorldQuizPanel(interaction) {
    return interaction.editReply({
        embeds: [await buildMysteryEventEmbed()],
        components: [buildRevealButton()],
    });
}

// ============================================================
// SLASH COMMAND DEFINITION & DURATION PARSER
// ============================================================

const MAX_COOLDOWN_SECONDS = 10 * 365 * 24 * 60 * 60; // 10 years

const DURATION_UNITS_SECONDS = {
    s: 1,
    sec: 1,
    secs: 1,
    second: 1,
    seconds: 1,
    m: 60,
    min: 60,
    mins: 60,
    minute: 60,
    minutes: 60,
    h: 3600,
    hr: 3600,
    hrs: 3600,
    hour: 3600,
    hours: 3600,
    d: 86400,
    day: 86400,
    days: 86400,
    w: 7 * 86400,
    wk: 7 * 86400,
    wks: 7 * 86400,
    week: 7 * 86400,
    weeks: 7 * 86400,
    mo: 30 * 86400,
    mon: 30 * 86400,
    mos: 30 * 86400,
    month: 30 * 86400,
    months: 30 * 86400,
    y: 365 * 86400,
    yr: 365 * 86400,
    yrs: 365 * 86400,
    year: 365 * 86400,
    years: 365 * 86400,
};

function parseDurationSeconds(input) {
    const raw = String(input ?? "").trim().toLowerCase();
    if (!raw) return null;

    const tokenPattern = /(\d+)\s*([a-z]+)/g;
    let total = 0;
    let matchedAny = false;
    let cursor = 0;
    let match;

    while ((match = tokenPattern.exec(raw)) !== null) {
        const gap = raw.slice(cursor, match.index);
        if (gap.trim().length > 0) return null;

        const amount = Number(match[1]);
        const unitSeconds = DURATION_UNITS_SECONDS[match[2]];
        if (!Number.isSafeInteger(amount) || amount <= 0 || !unitSeconds) {
            return null;
        }

        total += amount * unitSeconds;
        if (!Number.isSafeInteger(total) || total > MAX_COOLDOWN_SECONDS) {
            return null;
        }

        cursor = match.index + match[0].length;
        matchedAny = true;
    }

    if (!matchedAny || raw.slice(cursor).trim().length > 0) {
        return null;
    }

    return total > 0 ? total : null;
}

function formatDurationSeconds(seconds) {
    let remaining = Math.max(0, Math.floor(Number(seconds) || 0));
    if (remaining === 0) return "0s";

    const units = [
        ["y", 365 * 86400],
        ["mo", 30 * 86400],
        ["d", 86400],
        ["h", 3600],
        ["m", 60],
        ["s", 1],
    ];

    const parts = [];
    for (const [label, size] of units) {
        if (remaining >= size) {
            const count = Math.floor(remaining / size);
            remaining %= size;
            parts.push(`${count}${label}`);
        }
    }

    return parts.join(" ");
}

function worldQuizCommand() {
    return new SlashCommandBuilder()
        .setName("world-trivia")
        .setDescription("Manage the 24/7 World Trivia Event")
        .addStringOption(option =>
            option
                .setName("action")
                .setDescription("Choose what to do with the World Trivia Event")
                .setRequired(true)
                .addChoices(
                    { name: "Start", value: "start" },
                    { name: "Kill", value: "kill" },
                    { name: "Post Panel", value: "panel" },
                    { name: "Cooldown", value: "cooldown" },
                    { name: "Answer-Cooldown", value: "answer-cooldown" },
                    { name: "Remove Active Question", value: "remove-active" },
                    { name: "Reward", value: "reward" }
                )
        )
        .addStringOption(option =>
            option
                .setName("cooldown-action")
                .setDescription("Cooldown action (used when action is Cooldown)")
                .setRequired(false)
                .addChoices(
                    { name: "List", value: "list" },
                    { name: "Set", value: "set" },
                    { name: "Remove", value: "remove" }
                )
        )
        .addUserOption(option =>
            option
                .setName("user")
                .setDescription("Target user for cooldown actions")
                .setRequired(false)
        )
        .addStringOption(option =>
            option
                .setName("time")
                .setDescription("Duration like 10s, 10m, 10h, 2d, 1mo, 1y (supports combos like 1h 30m)")
                .setRequired(false)
        )
        .addStringOption(option =>
            option
                .setName("min")
                .setDescription("Minimum answer cooldown (for Answer-Cooldown action)")
                .setRequired(false)
        )
        .addStringOption(option =>
            option
                .setName("max")
                .setDescription("Maximum answer cooldown (for Answer-Cooldown action)")
                .setRequired(false)
        )
        .addStringOption(option =>
            option
                .setName("reward-mode")
                .setDescription("Reward mode (used when action is Reward)")
                .setRequired(false)
                .addChoices(
                    { name: "RNG Based", value: "rng" },
                    { name: "Custom", value: "custom" }
                )
        )
        .addIntegerOption(option =>
            option
                .setName("value")
                .setDescription("Fixed Mora reward for Custom mode (1–100000)")
                .setMinValue(1)
                .setMaxValue(100000)
                .setRequired(false)
        );
}

// ============================================================
// COOLDOWN ADMIN HELPERS
// ============================================================

async function listAllMysteryUserCooldowns() {
    return listAllMysteryCooldowns();
}

async function listMysteryCooldown(userId) {
    const ttl = await getMysteryCooldown(userId);

    return ttl > 0 ? ttl : 0;
}

async function setMysteryUserCooldownSeconds(userId, seconds) {
    const numericSeconds = Math.floor(Number(seconds));

    if (
        !userId ||
        !Number.isSafeInteger(numericSeconds) ||
        numericSeconds <= 0 ||
        numericSeconds > MAX_COOLDOWN_SECONDS
    ) {
        throw new Error(
            "Invalid cooldown duration. Provide a duration between 1s and 10y."
        );
    }

    const result = await setMysteryCooldown(userId, numericSeconds);

    return {
        success: true,
        userId,
        seconds: result.cooldownSeconds,
        cooldownSeconds: result.cooldownSeconds,
        duration: formatDurationSeconds(result.cooldownSeconds),
        result,
    };
}

async function setMysteryUserCooldown(
    userId,
    hours = 0,
    minutes = 0
) {
    const numericHours = Number(hours);
    const numericMinutes = Number(minutes);

    if (
        !userId ||
        !Number.isFinite(numericHours) ||
        !Number.isInteger(numericHours) ||
        numericHours < 0 ||
        !Number.isFinite(numericMinutes) ||
        !Number.isInteger(numericMinutes) ||
        numericMinutes < 0 ||
        numericMinutes > 59 ||
        (numericHours === 0 && numericMinutes === 0)
    ) {
        throw new Error(
            "Invalid cooldown. Provide hours >= 0 and minutes between 0 and 59, with a total duration greater than 0."
        );
    }

    const seconds =
        (numericHours * 60 * 60) +
        (numericMinutes * 60);

    return setMysteryUserCooldownSeconds(userId, seconds);
}

async function checkMysteryCooldown(userId) {
    const ttl = await getMysteryCooldown(userId);

    return ttl > 0 ? ttl : 0;
}

async function clearMysteryUserCooldown(userId) {
    return clearMysteryCooldown(userId);
}

async function clearMysteryActiveQuestion(userId) {
    return clearMysteryUserAttempt(userId);
}

async function clearAllMysteryUserCooldowns() {
    return clearAllMysteryCooldowns();
}

// ============================================================
// EXPORTS
// ============================================================

module.exports = {
    worldQuizCommand,
    getWorldQuizRewardSettings: getRewardSettings,
    setWorldQuizRewardSettings,
    parseDurationSeconds,
    formatDurationSeconds,
    postWorldQuizPanel,

    MYSTERY_EVENT_ID,

    EVENT_NAME,
    EVENT_TYPE,

    REWARD_MIN,
    REWARD_MAX,

    REVEAL_BUTTON_ID,
    ANSWER_BUTTON_PREFIX,

    startMysteryEvent,
    killMysteryEvent,

    handleMysteryReveal,
    handleMysteryAnswer,
    handleMysteryNewQuestion,

    listAllMysteryUserCooldowns,
    listMysteryCooldown,
    setMysteryUserCooldown,
    setMysteryUserCooldownSeconds,
    getMysteryAnswerCooldownRange,
    setMysteryAnswerCooldownRange,
    checkMysteryCooldown,
    clearMysteryUserCooldown,
    clearAllMysteryUserCooldowns,
    clearMysteryActiveQuestion,

    buildMysteryEventEmbed,
    buildRevealButton,
};
