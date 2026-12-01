
const {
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

    getMysteryCooldown,
    getIncorrectAnswerCooldown,
    claimIncorrectAnswerCooldown,
    Incorrect_Answer_Cooldown,
    listAllMysteryCooldowns,
    claimMysteryCooldown,
    setMysteryCooldown,
    clearMysteryCooldown,
    clearAllMysteryCooldowns,

    getMysteryQuestionPoolSize,
    claimMysteryQuestion,

    saveMysteryAttempt,
    getMysteryAttempt,

    MYSTERY_EVENT_COOLDOWN_IMMUNE,
} = require("./mysteryDailyEventRedis");

const {
    generateMysteryQuestionBatch,
} = require("./mysteryDailyEventAI");

// ============================================================
// WORLD PASS
// ============================================================

const {
    generateRandomPassTier,
    WORLD_PASS_CONFIG,
} = require("./worldPass/worldPassConfig");

const {
    awardPass,
} = require("./worldPass/worldPassRedis");

// ============================================================
// PAYMENT & STATISTICS
// ============================================================

const {
    createPaymentTransaction,
} = require("./paymentService");

const {
    recordParticipation,
    recordMora,
} = require("./statsService");

const analyticsStore = require("./analyticsStore");

// ============================================================
// CONFIG
// ============================================================

let formattedTime;

const MYSTERY_EVENT_ID = "daily-world-mystery";

const EVENT_NAME = "🌍 Daily World Event";

const EVENT_TYPE = "Mystery Event";

const REWARD_MIN = 10;
const REWARD_MAX = 20;

const MORA_EMOJI = "<:mora:1503931162525962333>";

const PAYMENT_STAFF_ID = "1295671787375296542";

const REVEAL_BUTTON_ID = "mysteryevent_reveal";

const ANSWER_BUTTON_PREFIX = "mysteryevent_answer";
const NEW_QUESTION_BUTTON_PREFIX = "mysteryevent_new_question";
const MAX_NEW_QUESTION_REQUESTS = 3;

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
        common: 55,
        uncommon: 25,
        rare: 19,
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

function buildMysteryEventEmbed() {
    return new EmbedBuilder()
        .setColor(0x5865f2)
        .setTitle("🌍 DAILY WORLD EVENT!")
        .setDescription(
            [
                "━━━━━━━━━━━━━━━━━━━━",
                "",
                "🌍 **Daily World Question**",
                "",
                "A question about somewhere around the",
                "world is waiting to be answered...",
                "",
                `🎁 **Reward: Up to ${REWARD_MAX} ${MORA_EMOJI}**`,
                `⚠️ **Incorrect answer cooldown: ${Incorrect_Answer_Cooldown / 60} minutes**`,
                "",
                "<:paimonThink:1505801467435548752> Think you know the answer?",
                "",
                "━━━━━━━━━━━━━━━━━━━━",
            ].join("\n")
        )
        .setFooter({
            text:
                "Daily question • Up to 20 Mora per attempt • Certain Cooldown after every attempt • Earn upto 100 Mora",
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
    return new EmbedBuilder()
        .setColor(0x5865f2)
        .setTitle("🌍 YOUR DAILY QUESTION")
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
                `Category: ${question.category} • ` +
                "1 Minute Cooldown for Incorrect Answers",
        });
}

function buildAnswerButtons(question, attemptId, newQuestionRequests = 0) {
    const row = new ActionRowBuilder();

    question.answers.forEach((answer, index) => {
        row.addComponents(
            new ButtonBuilder()
                .setCustomId(
                    `${ANSWER_BUTTON_PREFIX}:${attemptId}:${index}`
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
        updatedAt: Date.now(),
    };
}

async function handleMysteryNewQuestion(interaction) {
    const attemptId = interaction.customId.split(":")[1];
    const userId = interaction.user.id;
    await interaction.deferUpdate();

    const attempt = await getMysteryAttempt(attemptId);
    if (!attempt || attempt.userId !== userId) {
        await interaction.followUp({
            content: attempt ? "❌ This question belongs to another player." : "❌ This daily question attempt could not be found.",
            flags: MessageFlags.Ephemeral,
        });
        return true;
    }
    if (attempt.answered) return true;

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
    analyticsStore.recordActivity({
        eventType: "mystery",
        activity: "NEW QUESTION REQUESTED",
        user: interaction.user,
        member: interaction.member,
        details: { attemptId, requestCount: updatedAttempt.newQuestionRequests, question: question.question },
    }).catch(error => console.error("[Analytics] Mystery replacement question log failed:", error.message));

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
        .setTitle("✅ MYSTERY SOLVED!")
        .setDescription([
            "You answered the daily question correctly!",
            "",
            `🎁 **Reward:** ${attempt.reward} ${MORA_EMOJI}`,
            `🎟️ **Bonus Unlocked:** 1 World Pass`,
            "",
            "Your World Pass can be used to enter the **World Pass Event** and earn additional rewards!",
            "Check out **World Pass Event → Guide** to learn more.",
            "",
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
            `⏳ A **${Incorrect_Answer_Cooldown / 60}-minute cooldown** has been applied for incorrect answers.`,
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
            "Your next daily question is waiting",
            "for you.",
            "",
            `⏱️ **Time Remaining:** ${formattedTime}`,
            "",
            "Come back later for your next daily question! <:waiting:1505801859502178305>",
        ].join("\n"));
}

function buildNoQuestionEmbed() {
    return new EmbedBuilder()
        .setColor(0xfee75c)
        .setTitle("🌍 DAILY QUESTIONS ARE RESTOCKING...")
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
                    `${ANSWER_BUTTON_PREFIX}:${attempt.attemptId}:${index}`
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
    console.log("🌍 STARTING DAILY WORLD EVENT");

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
                buildMysteryEventEmbed(),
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

    analyticsStore.recordActivity({
        eventType: "mystery",
        activity: "QUESTION REVEAL REQUESTED",
        user: interaction.user,
        member: interaction.member,
        details: { username: interaction.user.username },
    }).catch(error => console.error("[Analytics] Mystery reveal log write failed:", error.message));

    await interaction.deferReply({
        flags: MessageFlags.Ephemeral,
    });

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

    startMysteryPoolRestockInBackground("question reveal");

    const question = await claimMysteryQuestion();

    if (!question) {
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

    const attemptId = createAttemptId();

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
    };

    await saveMysteryAttempt(
        attemptId,
        attempt
    );

    analyticsStore.saveEventAttempt({
        eventType: "mystery",
        eventName: "Mystery Event",
        attempt,
        user: interaction.user,
        member: interaction.member,
    }).catch(error => console.error("[Analytics] Mystery attempt write failed:", error.message));

    analyticsStore.recordActivity({
        eventType: "mystery",
        activity: "QUESTION REVEALED",
        user: interaction.user,
        member: interaction.member,
        details: {
            attemptId,
            category: question.category,
            question: question.question,
        },
        occurredAt: attempt.createdAt,
        sourceKey: `redis-backfill:mystery:${attemptId}:started`,
    }).catch(error => console.error("[Analytics] Mystery activity write failed:", error.message));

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

    const selectedAnswer = Number(parts[2]);

    const userId = interaction.user.id;

    console.log("\n========================================");
    console.log("🌍 DAILY QUESTION ANSWER");
    console.log(
        `👤 ${interaction.user.username} | ${userId}`
    );
    console.log(`🔢 Selected: ${selectedAnswer}`);
    console.log("========================================");

    analyticsStore.recordActivity({
        eventType: "mystery",
        activity: "ANSWER SUBMITTED",
        user: interaction.user,
        member: interaction.member,
        details: { attemptId, selectedAnswer },
    }).catch(error => console.error("[Analytics] Mystery answer log write failed:", error.message));

    // Acknowledge the button immediately.
    await interaction.deferUpdate();

    // --------------------------------------------------------
    // LOAD ATTEMPT
    // --------------------------------------------------------

    const attempt = await getMysteryAttempt(attemptId);

    if (!attempt) {
        await interaction.followUp({
            content:
                "❌ This daily question attempt could not be found.",
            flags: MessageFlags.Ephemeral,
        });

        return true;
    }

    // --------------------------------------------------------
    // USER OWNERSHIP
    // --------------------------------------------------------

    if (attempt.userId !== userId) {
        await interaction.followUp({
            content:
                "❌ This question belongs to another player.",
            flags: MessageFlags.Ephemeral,
        });

        return true;
    }

    // --------------------------------------------------------
    // INCORRECT-ANSWER COOLDOWN
    // --------------------------------------------------------

    const incorrectCooldown =
        await getIncorrectAnswerCooldown(userId);

    if (Number(incorrectCooldown) > 0) {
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

    // --------------------------------------------------------
    // VALIDATE OPTION
    // --------------------------------------------------------

    if (
        !Number.isInteger(selectedAnswer) ||
        selectedAnswer < 0 ||
        selectedAnswer >= attempt.answers.length
    ) {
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

    let cooldownSeconds = 0;

    if (isCorrect) {
        const immune =
            MYSTERY_EVENT_COOLDOWN_IMMUNE.includes(userId);

        if (!immune) {
            const cooldownResult =
                await claimMysteryCooldown(userId);

            if (!cooldownResult.claimed) {
                const remaining = Math.max(
                    0,
                    Number(await getMysteryCooldown(userId)) || 0
                );

                const nextAttemptTimestamp =
                    Math.floor(Date.now() / 1000) + remaining;

                await interaction.followUp({
                    content: remaining > 0
                        ? `⏳ You're on cooldown. Try again <t:${nextAttemptTimestamp}:R>.`
                        : "⏳ Your cooldown is active. Please try again shortly.",
                    flags: MessageFlags.Ephemeral,
                });

                return true;
            }

            cooldownSeconds =
                Number(cooldownResult.cooldownSeconds) || 0;

            console.log(
                `⏱️ COOLDOWN CREATED | ${formatDuration(cooldownSeconds)} | ${userId}`
            );
        } else {
            console.log(`🛡️ COOLDOWN IMMUNE | ${userId}`);
        }
    } else {
        const incorrectCooldownResult =
            await claimIncorrectAnswerCooldown(userId);

        if (!incorrectCooldownResult.claimed) {
            const remaining = Math.max(
                0,
                Number(await getIncorrectAnswerCooldown(userId)) ||
                Incorrect_Answer_Cooldown
            );

            const nextAttemptTimestamp =
                Math.floor(Date.now() / 1000) + remaining;

            await interaction.followUp({
                content:
                    `❌ Incorrect-answer cooldown is active. You can try again <t:${nextAttemptTimestamp}:R>.`,
                flags: MessageFlags.Ephemeral,
            });

            return true;
        }

        cooldownSeconds =
            Number(incorrectCooldownResult.cooldownSeconds) ||
            Incorrect_Answer_Cooldown;

        console.log(
            `⏱️ INCORRECT-ANSWER COOLDOWN CREATED | ${cooldownSeconds}s | ${userId}`
        );
    }

    // --------------------------------------------------------
    // REWARD
    // --------------------------------------------------------

    const reward = isCorrect
        ? generateReward()
        : 0;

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
    // RECORD PARTICIPATION
    // --------------------------------------------------------

    try {
        await recordParticipation(
            "mystery",
            userId
        );

        console.log(
            `📊 STATS RECORDED | DAILY EVENT | ${userId} | ${isCorrect ? "CORRECT" : "INCORRECT"
            }`
        );
    } catch (error) {
        console.error(
            "❌ DAILY EVENT STATS RECORD FAILED:",
            error.message
        );
    }

    // --------------------------------------------------------
    // SAVE ANSWERED ATTEMPT
    // --------------------------------------------------------

    const answeredAttempt = {
        ...attempt,

        selectedAnswer,

        correct: isCorrect,

        reward,

        cooldownSeconds,

        answered: true,

        answeredAt: Date.now(),
    };

    // Save immediately to prevent repeated reward processing.
    await saveMysteryAttempt(
        attemptId,
        answeredAttempt
    );

    analyticsStore.saveEventAttempt({
        eventType: "mystery",
        eventName: "Mystery Event",
        attempt: answeredAttempt,
        user: interaction.user,
        member: interaction.member,
    }).catch(error => console.error("[Analytics] Mystery answer write failed:", error.message));

    analyticsStore.recordActivity({
        eventType: "mystery",
        activity: isCorrect ? "CORRECT ANSWER" : "INCORRECT ANSWER",
        user: interaction.user,
        member: interaction.member,
        details: {
            attemptId,
            category: attempt.category,
            question: attempt.question,
            selected: attempt.answers[selectedAnswer],
            correctAnswer: attempt.answers[attempt.correctAnswer],
            reward,
        },
        occurredAt: answeredAttempt.answeredAt,
        sourceKey: `redis-backfill:mystery:${attemptId}:answered`,
    }).catch(error => console.error("[Analytics] Mystery answer activity write failed:", error.message));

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
    // the World Pass drop.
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
    }).catch(error => {
        console.error(
            "❌ BACKGROUND ANSWER PROCESSING FAILED:",
            error
        );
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
}) {
    try {
        // ----------------------------------------------------
        // SAVE ANSWER
        // ----------------------------------------------------

        await saveMysteryAttempt(
            attemptId,
            attempt
        );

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

        console.log(`🎁 Reward: ${reward} Mora`);

        console.log(
            `⏱️ Cooldown: ${formatDuration(attempt.cooldownSeconds)}`
        );

        // ----------------------------------------------------
        // WORLD PASS DROP + COMBINED PUBLIC ANNOUNCEMENT
        //
        // Correct answer announcement is delayed until the
        // World Pass award has been processed.
        //
        // This produces ONE public message containing:
        // Mora reward + World Pass reward.
        // ----------------------------------------------------

        if (isCorrect) {
            let passAnnouncement = "";

            try {
                // Reuse an already saved tier if one exists.
                const passTier =
                    attempt.worldPassTier ||
                    generateRandomPassTier();

                const awarded = await awardPass(
                    interaction.user.id,
                    passTier,
                    attemptId
                );

                if (awarded) {
                    attempt.worldPassTier = passTier;

                    analyticsStore.recordPassAward(
                        interaction.user,
                        passTier
                    ).catch(error => console.error("[Analytics] Pass inventory write failed:", error.message));

                    await saveMysteryAttempt(
                        attemptId,
                        attempt
                    );

                    console.log(
                        `🎟️ WORLD PASS AWARDED | ${interaction.user.id} | ${passTier} | Mystery Attempt: ${attemptId}`
                    );
                }

                // Announce the pass only when it was awarded
                // or its tier was already saved on the attempt.
                if (awarded || attempt.worldPassTier) {
                    const savedTier =
                        attempt.worldPassTier || passTier;

                    const passConfig =
                        WORLD_PASS_CONFIG.CHALLENGES[savedTier];

                    const passEmojis = {
                        explorer: "🧭",
                        voyager: "🌊",
                        pathfinder: "🗺️",
                        discoverer: "💎",
                        celestial: "🌟",
                    };

                    if (passConfig) {
                        const passEmoji =
                            passEmojis[savedTier] || "🎟️";

                        passAnnouncement =
                            ` and ${passEmoji} **${passConfig.name} Pass**`;
                    }
                }
            } catch (error) {
                console.error(
                    "❌ WORLD PASS DROP FAILED:",
                    error
                );
            }

            // ONE combined public announcement.
            // If the pass award fails, the Mora result
            // is still announced.
            try {
                await interaction.followUp({
                    content:
                        `🎉 <@${interaction.user.id}> answered correctly ` +
                        `earned **\`${reward} Mora\` ${MORA_EMOJI}**${passAnnouncement}`,
                    allowedMentions: {
                        users: [interaction.user.id],
                    },
                });
            } catch (error) {
                console.error(
                    "❌ PUBLIC RESULT FAILED:",
                    error.message
                );
            }
        }

        // ----------------------------------------------------
        // PAYMENT
        // ----------------------------------------------------

        if (isCorrect) {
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

                analyticsStore.saveEventAttempt({
                    eventType: "mystery",
                    eventName: "Mystery Event",
                    attempt,
                    user: interaction.user,
                    member: interaction.member,
                }).catch(error => console.error("[Analytics] Mystery payment link write failed:", error.message));

                console.log(
                    `💳 PAYMENT CREATED | ${transaction.transactionId}`
                );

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

    const result = await setMysteryCooldown(
        userId,
        seconds
    );

    return {
        success: true,
        userId,
        hours: numericHours,
        minutes: numericMinutes,
        seconds,
        duration: [
            numericHours > 0
                ? `${numericHours} hour${numericHours === 1 ? "" : "s"}`
                : null,

            numericMinutes > 0
                ? `${numericMinutes} minute${numericMinutes === 1 ? "" : "s"}`
                : null,
        ].filter(Boolean).join(" "),
        result,
    };
}

async function checkMysteryCooldown(userId) {
    const ttl = await getMysteryCooldown(userId);

    return ttl > 0 ? ttl : 0;
}

async function clearMysteryUserCooldown(userId) {
    return clearMysteryCooldown(userId);
}

async function clearAllMysteryUserCooldowns() {
    return clearAllMysteryCooldowns();
}

// ============================================================
// EXPORTS
// ============================================================

module.exports = {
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
    checkMysteryCooldown,
    clearMysteryUserCooldown,
    clearAllMysteryUserCooldowns,

    buildMysteryEventEmbed,
    buildRevealButton,
};
