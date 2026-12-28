// deploy-commands.js
require("dotenv").config();
const { banCommand } = require("./src/services/Utils/quizBan");
const {
    REST,
    Routes,
    SlashCommandBuilder,
} = require("discord.js");

const {
    resolveCommand,
} = require("./src/services/Utils/resolve");

const {
    countUsernamesCommand,
} = require("./src/services/Utils/countUsernames");
const { weeklyCommand } = require("./src/services/weekly/weekly");
const { economyCommand } = require("./src/services/Utils/economy");
const { accessCommand } = require("./src/services/commandAccess/accessCommand");
const { command: evaluateCommand } = require("./src/services/Utils/evaluateWinners");
const { command: ticketGiveawayCommand } = require("./src/services/goldenTicket/goldenTicketLoyalty");
const { cooldownCommand: ticketCooldownCommand, managerCommand: ticketManagerCommand } = require("./src/services/goldenTicket/ticketCooldown");
const participationReward = require("./src/services/participationReward/participationReward");
const worldBattle = require("./src/services/worldBattle/worldBattle");
const { worldQuizCommand } = require("./src/services/worldQuiz/worldQuiz");
const { paymentCommand } = require("./src/services/paymentSystem/paymentService");
const {
    bossCommand,
} = require("./src/services/boss/boss");
const commands = [

    // ==========================================
    // PING
    // ==========================================

    new SlashCommandBuilder()
        .setName("ping")
        .setDescription("Check the bot's response time")
        .toJSON(),


    // ==========================================
    // NORMAL QUIZ
    // ==========================================

    new SlashCommandBuilder()
        .setName("quiz")
        .setDescription(
            "Start a World Adventure Club quiz"
        )

        .addStringOption(option =>
            option
                .setName("region")
                .setDescription(
                    "Choose a region"
                )
                .setRequired(true)
                .addChoices(
                    {
                        name: "World",
                        value: "world",
                    },
                    {
                        name: "South Asia",
                        value: "south_asia",
                    },
                    {
                        name: "East Asia",
                        value: "east_asia",
                    },
                    {
                        name: "Southeast Asia",
                        value: "southeast_asia",
                    },
                    {
                        name: "Europe",
                        value: "europe",
                    },
                    {
                        name: "North America",
                        value: "north_america",
                    },
                    {
                        name: "South America",
                        value: "south_america",
                    },
                    {
                        name: "Africa",
                        value: "africa",
                    },
                    {
                        name: "Oceania",
                        value: "oceania",
                    },
                    {
                        name: "Antarctica",
                        value: "antarctica",
                    }
                )
        )

        .addStringOption(option =>
            option
                .setName("topic")
                .setDescription(
                    "Choose a topic"
                )
                .setRequired(true)
                .addChoices(
                    {
                        name: "Mixed",
                        value: "mixed",
                    },
                    {
                        name: "Geography",
                        value: "geography",
                    },
                    {
                        name: "Food",
                        value: "food",
                    },
                    {
                        name: "History",
                        value: "history",
                    },
                    {
                        name: "Culture",
                        value: "culture",
                    },
                    {
                        name: "Language",
                        value: "language",
                    },
                    {
                        name: "Nature",
                        value: "nature",
                    },
                    {
                        name: "Landmarks",
                        value: "landmarks",
                    }
                )
        )

        .addStringOption(option =>
            option
                .setName("difficulty")
                .setDescription(
                    "Choose difficulty"
                )
                .setRequired(true)
                .addChoices(
                    {
                        name: "Mixed",
                        value: "mixed",
                    },
                    {
                        name: "Easy",
                        value: "easy",
                    },
                    {
                        name: "Medium",
                        value: "medium",
                    },
                    {
                        name: "Hard",
                        value: "hard",
                    }
                )
        )

        .addBooleanOption(option =>
            option
                .setName("reset")
                .setDescription(
                    "Reset question numbering to 1"
                )
                .setRequired(false)
        )

        .addBooleanOption(option =>
            option
                .setName("record")
                .setDescription("Start a fresh daily list of top-five quiz winners")
                .setRequired(false)
        )

        .toJSON(),

    new SlashCommandBuilder()
        .setName("record")
        .setDescription("View the top-five winners recorded for a date")
        .addStringOption(option =>
            option
                .setName("date")
                .setDescription("Date in YYYY-MM-DD format (defaults to today)")
                .setRequired(false)
        )
        .addBooleanOption(option =>
            option
                .setName("dm")
                .setDescription("Send payment transaction details to payment staff")
                .setRequired(false)
        )
        .addNumberOption(option =>
            option
                .setName("multiplier")
                .setDescription("Mora per top-five finish (defaults to 1)")
                .setMinValue(0.01)
                .setRequired(false)
        )
        .toJSON(),
    economyCommand().toJSON(),
    accessCommand().toJSON(),

    // ==========================================
    // WORLD QUIZ EVENT
    // ==========================================

    new SlashCommandBuilder()
        .setName("rotation")
        .setDescription("Manage reward rotation groups")
        .addStringOption(option => option.setName("group").setDescription("Choose a rotation group").setRequired(true).addChoices({ name: "Puzzle + Crossword + Flip & Match", value: "puzzle" }))
        .addStringOption(option => option.setName("action").setDescription("Turn the group on/off or switch the active game").setRequired(true).addChoices({ name: "On", value: "on" }, { name: "Off", value: "off" }, { name: "Switch", value: "switch" }))
        .toJSON(),

    worldQuizCommand().toJSON(),
    paymentCommand().toJSON(),

    // ==========================================
    // OTHER COMMANDS
    // ==========================================

    resolveCommand.toJSON(),

    countUsernamesCommand.toJSON(),

    // ==========================================
    // STATS
    // ==========================================

    new SlashCommandBuilder()
        .setName("stats")
        .setDescription(
            "View World Adventure Club participation statistics"
        )
        .addStringOption(option =>
            option
                .setName("event")
                .setDescription("Choose which event statistics to view")
                .setRequired(true)
                .addChoices(
                    {
                        name: "Daily World Event",
                        value: "mystery",
                    },
                    {
                        name: "World Quiz Challenge",
                        value: "weekly",
                    }
                )
        )
        .toJSON(),

    new SlashCommandBuilder()
        .setName("puzzle")
        .setDescription("Manage the World Jigsaw Puzzle event")
        .addStringOption(option => option
            .setName("action")
            .setDescription("Choose what to do with the World Puzzle event")
            .setRequired(true)
            .addChoices(
                { name: "Start", value: "start" },
                { name: "End", value: "end" },
                { name: "Post Panel", value: "panel" },
                { name: "Clear Cooldown", value: "clearcooldown" },
                { name: "List Active Cooldowns", value: "cooldowns" },
                { name: "Statistics", value: "statistics" },
                { name: "Search", value: "search" },
            )
        )
        .addStringOption(option => option
            .setName("query")
            .setDescription("Discord user ID or username (for Search)")
            .setRequired(false)
        )
        .addUserOption(option => option
            .setName("user")
            .setDescription("User whose World Puzzle reward cooldown should be cleared")
            .setRequired(false)
        )
        .toJSON(),
    new SlashCommandBuilder()
        .setName("concentration")
        .setDescription("Manage the World Concentration Challenge event")
        .addStringOption(option => option
            .setName("action")
            .setDescription("Choose what to do with the Concentration Challenge")
            .setRequired(true)
            .addChoices(
                { name: "Start", value: "start" },
                { name: "End", value: "end" },
                { name: "Post Panel", value: "panel" },
                { name: "Clear Cooldown", value: "clearcooldown" },
                { name: "List Active Cooldowns", value: "listcooldowns" },
            )
        )
        .addUserOption(option => option
            .setName("user")
            .setDescription("User whose Concentration reward cooldown should be cleared")
            .setRequired(false)
        )
        .toJSON(),
    new SlashCommandBuilder()
        .setName("flipandmatch")
        .setDescription("Manage Country Flip & Match rewards")
        .addStringOption(option => option
            .setName("action")
            .setDescription("Start, end, or post the Flip & Match game panel")
            .setRequired(true)
            .addChoices(
                { name: "Start rewards and post panel", value: "start" },
                { name: "End rewards", value: "end" },
                { name: "Post panel", value: "panel" },
                { name: "Clear Cooldown", value: "clearcooldown" },
                { name: "List Active Cooldowns", value: "listcooldowns" },
            )
        )
        .addUserOption(option => option
            .setName("user")
            .setDescription("User whose Flip & Match cooldown should be cleared")
            .setRequired(false)
        )
        .toJSON(),
    new SlashCommandBuilder()
        .setName("crossword")
        .setDescription("Manage the World Crossword Challenge event")
        .addStringOption(option => option
            .setName("action")
            .setDescription("Choose what to do with the Crossword Challenge")
            .setRequired(true)
            .addChoices(
                { name: "Start", value: "start" },
                { name: "End", value: "end" },
                { name: "Post Panel", value: "panel" },
                { name: "Clear Cooldown", value: "clearcooldown" },
                { name: "List Active Cooldowns", value: "listcooldowns" },
                { name: "Statistics", value: "statistics" },
                { name: "Search Rewards", value: "search" },
            )
        )
        .addStringOption(option => option
            .setName("query")
            .setDescription("Discord user ID or username (for Search Rewards)")
            .setRequired(false)
        )
        .addUserOption(option => option
            .setName("user")
            .setDescription("User whose Reward Mode cooldown should be cleared")
            .setRequired(false)
        )
        .toJSON(),
    // ==========================================
    // KAHOOT
    // ==========================================

    new SlashCommandBuilder()
        .setName("kahoot")
        .setDescription(
            "Manage World Adventure Club Kahoot quizzes"
        )
        .toJSON(),
    // ==========================================
    // WORLD QUIZ COMPETITION
    // ==========================================

    weeklyCommand().toJSON(),
    bossCommand().toJSON(),
    // ticketGiveawayCommand.toJSON(),
    ticketCooldownCommand.toJSON(),
    ticketManagerCommand.toJSON(),
    participationReward.command.toJSON(),
    worldBattle.command.toJSON(),
    evaluateCommand.toJSON(),
];
commands.push(banCommand.toJSON());
// ==========================================
// REGISTER COMMANDS GLOBALLY
// ==========================================

const rest = new REST({
    version: "10",
}).setToken(process.env.DISCORD_TOKEN);

(async () => {
    try {
        console.log(
            `🔄 Registering ${commands.length} global slash commands...`
        );

        const existing = await rest.get(
            Routes.applicationCommands(process.env.CLIENT_ID)
        );

        const entryPointCommands = Array.isArray(existing)
            ? existing.filter(cmd => cmd.type === 4)
            : [];

        const payload = [...commands];
        for (const entryCmd of entryPointCommands) {
            if (!payload.some(cmd => cmd.type === 4 && cmd.name === entryCmd.name)) {
                payload.push(entryCmd);
            }
        }

        await rest.put(
            Routes.applicationCommands(
                process.env.CLIENT_ID
            ),
            {
                body: payload,
            }
        );

        console.log(
            "✅ Global slash commands registered successfully!"
        );
    } catch (error) {
        console.error(
            "❌ Failed to register commands:",
            error
        );
    }
})();
