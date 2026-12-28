const { SlashCommandBuilder, MessageFlags } = require("discord.js");
const { COMMAND_ACCESS } = require("./COMMAND_ACCESS");
const { readPermissions, hasCommandAccess, updateCommandAccess } = require("./commandPermissions");

const commandChoices = Object.keys(COMMAND_ACCESS).filter(name => name !== "access").map(name => ({ name: name === "weekly" ? "competition" : name, value: name }));
const ACTIONS = ["grant", "revoke", "search", "list"];
const permissionKey = name => name === "competition" ? "weekly" : name;
const displayCommand = name => name === "weekly" ? "competition" : name;

function accessCommand() {
    return new SlashCommandBuilder()
        .setName("access")
        .setDescription("Manage command permissions")
        .addStringOption(option => option.setName("action").setDescription("Permission action").setRequired(true).addChoices(...ACTIONS.map(value => ({ name: value, value }))))
        .addStringOption(option => option.setName("command").setDescription("Command permission (choose all to apply to all commands)").setRequired(false).addChoices({ name: "all", value: "all" }, ...commandChoices))
        .addStringOption(option => option.setName("command_name").setDescription("Manual command name, without the slash (for example: ticket-giveaway)").setRequired(false))
        .addUserOption(option => option.setName("user").setDescription("Discord user").setRequired(false));
}

async function handleAccessCommand(interaction) {
    if (!await hasCommandAccess("access", interaction.user.id)) {
        await interaction.reply({ content: "❌Access Denied! This is a Super Level Command only authorized to Adminstrator of the Bot", flags: MessageFlags.Ephemeral });
        return;
    }
    const action = interaction.options.getString("action", true);
    const selectedCommand = interaction.options.getString("command");
    const manualCommand = interaction.options.getString("command_name");
    const command = permissionKey(manualCommand?.trim().replace(/^\/+/, "").toLowerCase() || selectedCommand);
    const user = interaction.options.getUser("user");
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    try {
        if (action === "grant" || action === "revoke") {
            if (!command || !user) return interaction.editReply("For **grant** or **revoke**, choose both **command** and **user**.");
            if (manualCommand && !/^[a-z0-9][a-z0-9-]{0,31}$/.test(command)) return interaction.editReply("Use a valid command name: lowercase letters, numbers, and hyphens only.");
            const targets = command === "all" ? commandChoices.map(choice => choice.value) : [command];
            let changedCount = 0;
            for (const target of targets) {
                const result = await updateCommandAccess(action, target, user.id);
                if (result.changed) changedCount++;
            }
            const targetLabel = command === "all" ? `all ${targets.length} commands` : `**/${displayCommand(command)}**`;
            if (!changedCount) return interaction.editReply(`<@${user.id}> ${action === "grant" ? "already has" : "did not have"} access to ${targetLabel}.`);
            return interaction.editReply(`${action === "grant" ? "Granted" : "Revoked"} ${targetLabel} access for <@${user.id}>.`);
        }

        if (action === "search" && !command && !user) return interaction.editReply("For **search**, provide a **user** or **command**.");
        const permissions = await readPermissions();
        if (user) {
            const granted = Object.entries(permissions).filter(([, ids]) => (ids || []).map(String).includes(String(user.id))).map(([name]) => displayCommand(name));
            return interaction.editReply(granted.length ? `<@${user.id}> has access to:\n${granted.map(name => `• /${name}`).join("\n")}` : `<@${user.id}> has no command permissions.`);
        }
        if (command && command !== "all") {
            const ids = permissions[command] || [];
            return interaction.editReply(ids.length ? `Users with **/${displayCommand(command)}** access:\n${ids.map(id => `• <@${id}> — \`${id}\``).join("\n")}` : `No users currently have **/${displayCommand(command)}** access.`);
        }
        const lines = Object.entries(permissions).filter(([name]) => command === "all" || name !== "access").map(([name, ids]) => `**/${displayCommand(name)}** (${ids.length}): ${ids.map(id => `<@${id}>`).join(", ") || "none"}`);
        return interaction.editReply(lines.join("\n").slice(0, 1900) || "No command permissions are configured.");
    } catch (error) {
        console.error("[ACCESS] Permission management failed:", error);
        return interaction.editReply("Could not update or read command permissions. Check Redis and try again.");
    }
}

module.exports = { accessCommand, handleAccessCommand };
