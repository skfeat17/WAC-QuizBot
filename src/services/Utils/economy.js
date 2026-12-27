const { AttachmentBuilder, MessageFlags, SlashCommandBuilder } = require("discord.js");
const { createCanvas } = require("@napi-rs/canvas");
const { hasCommandAccess } = require("../commandAccess/commandPermissions");
const { setEconomyEntry, getEconomyEntries, getPaymentTransactions } = require("../paymentSystem/paymentRedis");

const TIME_ZONE = "Asia/Kolkata";
const SOURCES = [
    { id: "world-quiz", label: "World Quiz Event" },
    { id: "world-puzzle", label: "World Puzzle Event" },
    { id: "crossword", label: "World Crossword Event" },
    { id: "flip-match", label: "World Flip & Match Event" },
    { id: "live-events", label: "Weekly Live Event" },
    { id: "salary", label: "Salary Payments" },
];
const PERIODS = [
    { id: "today", label: "Today" },
    { id: "yesterday", label: "Yesterday" },
    { id: "thisWeek", label: "This Week" },
    { id: "lastWeek", label: "Last Week" },
    { id: "thisMonth", label: "This Month" },
    { id: "lastMonth", label: "Last Month" },
];
const numberFormat = new Intl.NumberFormat("en-IN", { maximumFractionDigits: 0 });

function economyCommand() {
    return new SlashCommandBuilder()
        .setName("economy")
        .setDescription("View the club Mora economy dashboard or set a manual payment amount")
        .addStringOption(option => option
            .setName("source")
            .setDescription("Payment source to set")
            .setRequired(false)
            .addChoices(...SOURCES.map(source => ({ name: source.label, value: source.id })))
        )
        .addIntegerOption(option => option
            .setName("set")
            .setDescription("Set the source amount for the chosen date")
            .setRequired(false)
            .setMinValue(0)
            .setMaxValue(2_147_483_647)
        )
        .addStringOption(option => option
            .setName("date")
            .setDescription("Payment date in DD-MM-YYYY format (defaults to today)")
            .setRequired(false)
        );
}

function localDate(timestamp) {
    return new Intl.DateTimeFormat("en-CA", {
        timeZone: TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit",
    }).format(new Date(timestamp));
}

function shiftDate(dateKey, days) {
    const date = new Date(`${dateKey}T00:00:00.000Z`);
    date.setUTCDate(date.getUTCDate() + days);
    return date.toISOString().slice(0, 10);
}

function monthStart(dateKey, monthOffset = 0) {
    const [year, month] = dateKey.split("-").map(Number);
    return new Date(Date.UTC(year, month - 1 + monthOffset, 1)).toISOString().slice(0, 10);
}

function getDateRanges(now = Date.now()) {
    const today = localDate(now);
    const day = new Date(`${today}T00:00:00.000Z`);
    const mondayOffset = (day.getUTCDay() + 6) % 7;
    const thisWeek = shiftDate(today, -mondayOffset);
    const lastWeekEnd = shiftDate(thisWeek, -1);
    return {
        today: [today, today],
        yesterday: [shiftDate(today, -1), shiftDate(today, -1)],
        thisWeek: [thisWeek, today],
        lastWeek: [shiftDate(thisWeek, -7), lastWeekEnd],
        thisMonth: [monthStart(today), today],
        lastMonth: [monthStart(today, -1), shiftDate(monthStart(today), -1)],
    };
}

function sourceFor(entry) {
    if (entry.manual && SOURCES.some(source => source.id === entry.source)) return entry.source;
    if (/^WJP-/i.test(String(entry.transactionId || ""))) return "world-puzzle";
    if (/^(WQE-|PART-)/i.test(String(entry.transactionId || ""))) return "live-events";
    if (String(entry.eventType || "").toLowerCase() === "event winner payout") return "live-events";
    if (SOURCES.some(source => source.id === entry.economySource)) return entry.economySource;
    const text = `${entry.eventType || ""} ${entry.eventName || ""}`.toLowerCase();
    if (text.includes("salary")) return "salary";
    // Quiz markers take precedence over generic live-event wording in combined event names.
    if (text.includes("world quiz") || text.includes("quiz event") || text.includes("daily event") || text.includes("mystery event")) return "world-quiz";
    if (text.includes("crossword")) return "crossword";
    if (text.includes("flip & match") || text.includes("flip and match") || text.includes("flipandmatch")) return "flip-match";
    if (text.includes("puzzle")) return "world-puzzle";
    if (text.includes("concentration")) return "concentration";
    if (text.includes("live event") || text.includes("weekly live")) return "live-events";
    return "other";
}

function amountFor(entry) {
    const amount = Number(entry.reward ?? entry.amount);
    return Number.isFinite(amount) && amount > 0 ? amount : 0;
}

function summarize(entries, now = Date.now()) {
    const ranges = getDateRanges(now);
    const dates = Array.from({ length: 7 }, (_, index) => shiftDate(localDate(now), index - 6));
    const sourceDays = new Map();
    for (const entry of entries) {
        if (sourceFor(entry) === "concentration") continue;
        const normalizedEntry = {
            source: sourceFor(entry),
            amount: amountFor(entry),
            date: localDate(Number(entry.createdAt) || now),
            override: entry.replacesSourceTotal === true,
        };
        const key = `${normalizedEntry.source}|${normalizedEntry.date}`;
        const current = sourceDays.get(key) || { ...normalizedEntry, amount: 0, override: false };
        if (normalizedEntry.override) {
            sourceDays.set(key, { ...normalizedEntry, override: true });
        } else if (!current.override) {
            current.amount += normalizedEntry.amount;
            sourceDays.set(key, current);
        }
    }
    const normalized = [...sourceDays.values()].filter(entry => entry.amount > 0);
    const total = (start, end) => normalized.reduce((sum, entry) => sum + (entry.date >= start && entry.date <= end ? entry.amount : 0), 0);
    const sourceTotals = Object.fromEntries(SOURCES.map(source => [source.id, Object.fromEntries(PERIODS.map(period => {
        const [start, end] = ranges[period.id];
        return [period.id, normalized.reduce((sum, entry) => sum + (entry.source === source.id && entry.date >= start && entry.date <= end ? entry.amount : 0), 0)];
    }))]));
    const dailyTotals = dates.map(date => ({ date, total: total(date, date) }));
    return {
        ranges,
        sourceTotals,
        dailyTotals,
        periodTotals: Object.fromEntries(PERIODS.map(period => [period.id, total(...ranges[period.id])])),
        allTime: normalized.reduce((sum, entry) => sum + entry.amount, 0),
        // Count retained payment records, even when a manual daily total replaces their contribution.
        entryCount: entries.filter(entry => amountFor(entry) > 0 && sourceFor(entry) !== "concentration").length,
    };
}

function drawEconomyDashboard(summary) {
    const width = 1040, height = 850;
    const canvas = createCanvas(width, height), ctx = canvas.getContext("2d");
    const bg = ctx.createLinearGradient(0, 0, width, height);
    bg.addColorStop(0, "#10223b"); bg.addColorStop(.55, "#0b1729"); bg.addColorStop(1, "#12152a");
    ctx.fillStyle = bg; ctx.fillRect(0, 0, width, height);

    const palette = {
        cyan: "#54d8f0", purple: "#b39aff", orange: "#ffb86b",
        mint: "#5ee2b7", pink: "#ff7da4", gold: "#ffd166",
        text: "#f4f7fc", muted: "#93a7c1", green: "#72e5bd",
    };
    // Keep source rows visually consistent; in particular, Salary is not singled out.
    const sourceColor = palette.cyan;
    const periodColors = [palette.mint, palette.cyan, palette.purple, palette.orange, palette.gold, palette.pink];
    const panel = (x, y, w, h, accent) => {
        ctx.save(); ctx.shadowColor = "#0008"; ctx.shadowBlur = 16; ctx.shadowOffsetY = 5;
        ctx.beginPath(); ctx.roundRect(x, y, w, h, 16); ctx.fillStyle = "#14243a"; ctx.fill(); ctx.restore();
        ctx.beginPath(); ctx.roundRect(x, y, w, h, 16); ctx.strokeStyle = accent || "#354963"; ctx.globalAlpha = .55; ctx.lineWidth = 1; ctx.stroke(); ctx.globalAlpha = 1;
    };
    const text = (value, x, y, color = palette.muted, size = 12, weight = 600, maxWidth) => {
        ctx.fillStyle = color; ctx.font = `${weight} ${size}px Sans`;
        ctx.fillText(String(value), x, y, maxWidth);
    };
    const money = value => `${numberFormat.format(value)} Mora`;

    text("WORLD ADVENTURE CLUB ECONOMY", 30, 42, palette.text, 23, 750, 540);
    text(`${numberFormat.format(summary.entryCount)} recorded payments  ·  ASIA/KOLKATA`, 32, 66, palette.muted, 10, 600, 530);
    const statCards = [
        ["TODAY", summary.periodTotals.today, palette.mint],
        ["THIS WEEK", summary.periodTotals.thisWeek, palette.cyan],
        ["THIS MONTH", summary.periodTotals.thisMonth, palette.gold],
    ];
    statCards.forEach(([title, amount, color], index) => {
        const x = 602 + index * 142;
        panel(x, 17, 132, 66, color);
        text(title, x + 12, 39, color, 9, 750, 110);
        text(money(amount), x + 12, 62, palette.text, 12, 750, 110);
    });

    panel(26, 104, 610, 278, palette.cyan);
    text("LAST 7 DAYS", 48, 135, palette.text, 13, 750);
    text("Mora distributed", 48, 153, palette.muted, 9, 500);
    const chart = { x: 84, y: 171, w: 526, h: 158 };
    const max = Math.max(1, ...summary.dailyTotals.map(row => row.total));
    ctx.strokeStyle = "#ffffff17"; ctx.lineWidth = 1;
    for (let tick = 0; tick <= 3; tick++) {
        const y = chart.y + chart.h - tick * chart.h / 3;
        ctx.beginPath(); ctx.moveTo(chart.x, y); ctx.lineTo(chart.x + chart.w, y); ctx.stroke();
        text(numberFormat.format(max * tick / 3), 42, y + 3, "#8194ad", 8, 500, 38);
    }
    const points = summary.dailyTotals.map((row, index) => ({
        x: chart.x + index * chart.w / 6,
        y: chart.y + chart.h - row.total / max * chart.h,
        ...row,
    }));
    const area = ctx.createLinearGradient(0, chart.y, 0, chart.y + chart.h);
    area.addColorStop(0, "rgba(84,216,240,.38)"); area.addColorStop(.65, "rgba(94,226,183,.14)"); area.addColorStop(1, "rgba(94,226,183,.01)");
    ctx.beginPath(); ctx.moveTo(points[0].x, chart.y + chart.h);
    points.forEach(point => ctx.lineTo(point.x, point.y));
        ctx.lineTo(points[points.length - 1].x, chart.y + chart.h); ctx.closePath(); ctx.fillStyle = area; ctx.fill();
    ctx.beginPath(); points.forEach((point, index) => index ? ctx.lineTo(point.x, point.y) : ctx.moveTo(point.x, point.y));
    ctx.strokeStyle = palette.mint; ctx.lineWidth = 3; ctx.lineJoin = "round"; ctx.stroke();
    points.forEach((point, index) => {
        ctx.beginPath(); ctx.arc(point.x, point.y, 4, 0, Math.PI * 2); ctx.fillStyle = periodColors[index % periodColors.length]; ctx.fill();
        ctx.strokeStyle = "#14243a"; ctx.lineWidth = 2; ctx.stroke();
        const dayLabel = new Date(`${point.date}T00:00:00Z`).toLocaleDateString("en-IN", { timeZone: "UTC", weekday: "short", day: "numeric" });
        text(dayLabel, point.x - 18, chart.y + chart.h + 22, palette.muted, 9, 550, 44);
    });

    panel(652, 104, 362, 278, palette.purple);
    text("SPENDING BY PERIOD", 674, 135, palette.text, 13, 750);
    text("MORA", 948, 135, palette.muted, 9, 750);
    PERIODS.forEach((period, index) => {
        const y = 171 + index * 31;
        ctx.beginPath(); ctx.arc(679, y - 4, 3, 0, Math.PI * 2); ctx.fillStyle = periodColors[index]; ctx.fill();
        text(period.label, 691, y, palette.muted, 10, 600, 168);
        text(numberFormat.format(summary.periodTotals[period.id]), 950, y, periodColors[index], 11, 750, 54);
        if (index < PERIODS.length - 1) { ctx.strokeStyle = "#ffffff12"; ctx.beginPath(); ctx.moveTo(674, y + 10); ctx.lineTo(992, y + 10); ctx.stroke(); }
    });

    panel(26, 400, 988, 428, palette.pink);
    text("DISTRIBUTION BY SOURCE", 48, 433, palette.text, 13, 750);
    text("MORA BY SOURCE AND PERIOD", 48, 451, palette.muted, 9, 500);
    const left = 48, sourceWidth = 204, colWidth = 124, headerY = 482;
    text("SOURCE", left, headerY, palette.muted, 8, 750, sourceWidth - 12);
    PERIODS.forEach((period, index) => {
        const x = left + sourceWidth + index * colWidth;
        text(period.label.toUpperCase(), x, headerY, periodColors[index], 8, 750, colWidth - 8);
    });
    SOURCES.forEach((source, index) => {
        const y = 521 + index * 43;
        const color = sourceColor;
        if (index % 2 === 0) {
            ctx.beginPath(); ctx.roundRect(40, y - 20, 960, 32, 7); ctx.fillStyle = "#ffffff08"; ctx.fill();
        }
        ctx.beginPath(); ctx.roundRect(48, y - 12, 4, 15, 2); ctx.fillStyle = color; ctx.fill();
        text(source.label, 62, y, palette.text, 10, 650, sourceWidth - 22);
        PERIODS.forEach((period, col) => {
            text(numberFormat.format(summary.sourceTotals[source.id][period.id]), left + sourceWidth + col * colWidth, y, color, 9, 700, colWidth - 8);
        });
    });
    text("Includes retained payment history and manually recorded entries.", 48, 803, palette.muted, 9, 500, 900);
    return canvas.toBuffer("image/png");
}
async function handleEconomyCommand(interaction) {
    const allowed = await hasCommandAccess("economy", interaction.user.id);
    if (!allowed) {
        await interaction.reply({ content: "You are not authorized to view or update the club economy report.", flags: MessageFlags.Ephemeral });
        return;
    }

    const source = interaction.options.getString("source");
    const amount = interaction.options.getInteger("set");
    const date = interaction.options.getString("date");
    if (Boolean(source) !== (amount !== null) || (date && !source)) {
        await interaction.reply({ content: "To set a daily source total, choose **source** and provide **set**. Add **date** as DD-MM-YYYY, or leave all options empty to view the dashboard.", flags: MessageFlags.Ephemeral });
        return;
    }
    let createdAt;
    if (date) {
        const match = /^(\d{2})-(\d{2})-(\d{4})$/.exec(date);
        if (!match) {
            await interaction.reply({ content: "Use a valid payment date in DD-MM-YYYY format.", flags: MessageFlags.Ephemeral });
            return;
        }
        const [, day, month, year] = match;
        const dateKey = `${year}-${month}-${day}`;
        createdAt = Date.parse(`${dateKey}T06:30:00.000Z`);
        if (!Number.isFinite(createdAt) || localDate(createdAt) !== dateKey) {
            await interaction.reply({ content: "Use a valid payment date in DD-MM-YYYY format.", flags: MessageFlags.Ephemeral });
            return;
        }
    }

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    try {
        if (source) {
            const entry = await setEconomyEntry({ source, amount, createdBy: interaction.user.id, createdAt });
            const label = SOURCES.find(item => item.id === source)?.label || source;
            await interaction.editReply(`Set the **${label}** daily total to **${numberFormat.format(entry.reward)} Mora** on <t:${Math.floor(entry.createdAt / 1000)}:D>. This replaces that source's recorded total for the date in Economy; payment records remain unchanged.`);
            return;
        }

        const [transactions, manualEntries] = await Promise.all([getPaymentTransactions(), getEconomyEntries()]);
        const uniqueEntries = new Map();
        for (const entry of [...transactions, ...manualEntries]) {
            if (entry?.transactionId) {
                const key = String(entry.transactionId);
                const previous = uniqueEntries.get(key);
                uniqueEntries.set(key, { ...previous, ...entry });
            }
        }
        const summary = summarize([...uniqueEntries.values()]);
        const image = drawEconomyDashboard(summary);
        const attachment = new AttachmentBuilder(image, { name: "wac-economy-dashboard.png" });
        await interaction.editReply({ files: [attachment] });
    } catch (error) {
        console.error("[ECONOMY] Could not build the economy report:", error);
        await interaction.editReply("Could not load the economy report. Check Redis and the payment history, then try again.").catch(() => {});
    }
}

module.exports = { economyCommand, handleEconomyCommand };
