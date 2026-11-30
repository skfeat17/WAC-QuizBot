const http = require("http");
const fs = require("fs");
const path = require("path");
const { Pool } = require("pg");

require("dotenv").config({ path: path.join(__dirname, ".env") });
require("dotenv").config({ path: path.resolve(__dirname, "..", ".env") });

const HOST = process.env.ANALYTICS_HOST || "127.0.0.1";
const PORT = Number(process.env.ANALYTICS_PORT || 4173);
const ACCESS_KEY = process.env.ANALYTICS_API_KEY || "";
const PUBLIC_DIR = path.join(__dirname, "public");
const IST_OFFSET_MS = 330 * 60 * 1000;

if (HOST !== "127.0.0.1" && HOST !== "localhost" && HOST !== "::1" && !ACCESS_KEY) {
    throw new Error("Set ANALYTICS_API_KEY before exposing the analytics server on a non-localhost interface.");
}

let pool;
function getPool() {
    if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is not configured.");
    if (!pool) {
        pool = new Pool({
            connectionString: process.env.DATABASE_URL,
            ssl: process.env.DATABASE_SSL === "false" ? false : { rejectUnauthorized: false },
            max: 10,
            idleTimeoutMillis: 30000,
            connectionTimeoutMillis: 5000,
        });
    }
    return pool;
}

function json(res, status, body) {
    res.writeHead(status, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
    });
    res.end(JSON.stringify(body));
}

function istParts(date) {
    const shifted = new Date(date.getTime() + IST_OFFSET_MS);
    return {
        year: shifted.getUTCFullYear(),
        month: shifted.getUTCMonth(),
        day: shifted.getUTCDate(),
        weekday: shifted.getUTCDay(),
    };
}

function istMidnight(year, month, day) {
    return new Date(Date.UTC(year, month, day) - IST_OFFSET_MS);
}

function dateFromParam(value) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value || "")) return null;
    const [year, month, day] = value.split("-").map(Number);
    const date = istMidnight(year, month - 1, day);
    const parts = istParts(date);
    return parts.year === year && parts.month === month - 1 && parts.day === day ? date : null;
}

function periodRange(period, startText, endText, now = new Date()) {
    const p = istParts(now);
    const today = istMidnight(p.year, p.month, p.day);
    const weekdayFromMonday = (p.weekday + 6) % 7;
    const thisMonday = new Date(today.getTime() - weekdayFromMonday * 86400000);
    let start;
    let end;

    switch (period) {
        case "yesterday":
            start = new Date(today.getTime() - 86400000);
            end = today;
            break;
        case "this_week":
            start = thisMonday;
            end = new Date(thisMonday.getTime() + 7 * 86400000);
            break;
        case "last_week":
            start = new Date(thisMonday.getTime() - 7 * 86400000);
            end = thisMonday;
            break;
        case "this_month":
            start = istMidnight(p.year, p.month, 1);
            end = istMidnight(p.year, p.month + 1, 1);
            break;
        case "last_month":
            start = istMidnight(p.year, p.month - 1, 1);
            end = istMidnight(p.year, p.month, 1);
            break;
        case "custom": {
            start = dateFromParam(startText);
            const finalDay = dateFromParam(endText);
            if (!start || !finalDay || finalDay < start) {
                const error = new Error("Choose a valid custom date range.");
                error.status = 400;
                throw error;
            }
            end = new Date(finalDay.getTime() + 86400000);
            break;
        }
        case "today":
        default:
            start = today;
            end = new Date(today.getTime() + 86400000);
            period = "today";
    }

    return { period, start, end };
}

function eventFilter(value) {
    if (["mystery", "world_pass", "all"].includes(value)) return value;
    return "all";
}

function requireAccess(req, res) {
    if (!ACCESS_KEY) return true;
    const provided = req.headers["x-analytics-key"] || "";
    if (provided === ACCESS_KEY) return true;
    json(res, 401, { error: "Enter the analytics access key to continue." });
    return false;
}

async function readBody(req) {
    let body = "";
    for await (const chunk of req) {
        body += chunk;
        if (body.length > 100_000) {
            const error = new Error("Request body is too large.");
            error.status = 413;
            throw error;
        }
    }
    if (!body) return {};
    try { return JSON.parse(body); }
    catch {
        const error = new Error("Request body must be valid JSON.");
        error.status = 400;
        throw error;
    }
}

function safeAvatar(user) {
    if (user.avatar) {
        const extension = user.avatar.startsWith("a_") ? "gif" : "png";
        return `https://cdn.discordapp.com/avatars/${user.id}/${user.avatar}.${extension}?size=256`;
    }
    const discriminator = Number(user.discriminator || 0);
    const index = discriminator === 0 ? (BigInt(user.id) >> 22n) % 6n : BigInt(discriminator) % 5n;
    return `https://cdn.discordapp.com/embed/avatars/${index}.png`;
}

async function discordRequest(url) {
    if (!process.env.DISCORD_TOKEN) {
        const error = new Error("DISCORD_TOKEN is required for Discord profile lookup.");
        error.status = 503;
        throw error;
    }
    const response = await fetch(url, {
        headers: { Authorization: `Bot ${process.env.DISCORD_TOKEN}` },
    });
    if (response.status === 429) {
        const retryMs = Math.max(1000, Number(response.headers.get("retry-after") || 1) * 1000);
        await new Promise(resolve => setTimeout(resolve, retryMs));
        return discordRequest(url);
    }
    if (!response.ok) {
        const error = new Error(response.status === 404
            ? "Discord could not find that user."
            : response.status === 403
                ? "Discord denied the lookup. Check the bot token and server permissions."
                : `Discord profile lookup failed (${response.status}).`);
        error.status = response.status === 404 ? 404 : 502;
        throw error;
    }
    return response.json();
}

async function lookupDiscordUser(userId) {
    if (!/^\d{17,20}$/.test(String(userId || ""))) {
        const error = new Error("Enter a valid Discord user ID.");
        error.status = 400;
        throw error;
    }
    const user = await discordRequest(`https://discord.com/api/v10/users/${userId}`);
    const username = user.username || String(userId);
    const displayName = user.global_name || username;
    await getPool().query(
        `insert into public.analytics_players
            (user_id, username, display_name, avatar_url, is_bot, first_seen_at, last_seen_at, profile_updated_at)
         values ($1,$2,$3,$4,$5,now(),now(),now())
         on conflict (user_id) do update set username=excluded.username,
            display_name=excluded.display_name, avatar_url=excluded.avatar_url,
            is_bot=excluded.is_bot, last_seen_at=now(), profile_updated_at=now()`,
        [user.id, username, displayName, safeAvatar(user), Boolean(user.bot)]
    );
    return { id: user.id, username, displayName, avatarUrl: safeAvatar(user), bot: Boolean(user.bot) };
}

async function getDashboard(url) {
    const event = eventFilter(url.searchParams.get("event") || "all");
    const range = periodRange(
        url.searchParams.get("period") || "today",
        url.searchParams.get("start"),
        url.searchParams.get("end")
    );
    const values = [range.start, range.end, event];
    const [summaryResult, leaderboardResult, trendResult, activityResult] = await Promise.all([
        getPool().query(
            `select count(*) filter (where answered_at is not null)::int as attempts,
                    count(*) filter (where answered_at is not null)::int as answered,
                    count(*) filter (where is_correct)::int as correct,
                    count(distinct user_id) filter (where answered_at is not null)::int as players,
                    coalesce(sum(reward) filter (where is_correct),0)::numeric as mora
             from public.analytics_event_attempts
             where started_at >= $1 and started_at < $2 and ($3='all' or event_type=$3)`, values),
        getPool().query(
            `select p.user_id, p.username, p.display_name, p.avatar_url,
                    count(a.attempt_id) filter (where a.answered_at is not null)::int as attempts,
                    count(a.attempt_id) filter (where a.answered_at is not null)::int as answered,
                    count(a.attempt_id) filter (where a.is_correct)::int as wins,
                    coalesce(sum(a.reward) filter (where a.is_correct),0)::numeric as mora,
                    max(a.started_at) as last_played
             from public.analytics_event_attempts a
             join public.analytics_players p on p.user_id=a.user_id
             where a.started_at >= $1 and a.started_at < $2 and ($3='all' or a.event_type=$3)
             group by p.user_id, p.username, p.display_name, p.avatar_url
             having coalesce(sum(a.reward) filter (where a.is_correct),0) > 0
             order by mora desc, wins desc, attempts desc, p.display_name asc limit 100`, values),
        getPool().query(
            `select to_char((started_at at time zone 'Asia/Kolkata')::date, 'YYYY-MM-DD') as day,
                    count(*) filter (where answered_at is not null)::int as attempts,
                    count(*) filter (where is_correct)::int as wins,
                    coalesce(sum(reward) filter (where is_correct),0)::numeric as mora
             from public.analytics_event_attempts
             where started_at >= $1 and started_at < $2 and ($3='all' or event_type=$3)
             group by 1 order by 1`, values),
        getPool().query(
            `select id, event_type, activity, user_id, username, display_name, avatar_url,
                    occurred_at, details
             from public.analytics_activity
             where occurred_at >= $1 and occurred_at < $2 and ($3='all' or event_type=$3)
             order by occurred_at desc limit 8`, values),
    ]);
    const summary = summaryResult.rows[0];
    return {
        range: { period: range.period, start: range.start.toISOString(), end: range.end.toISOString() },
        event,
        summary: {
            attempts: Number(summary.attempts), answered: Number(summary.answered),
            correct: Number(summary.correct), players: Number(summary.players), mora: Number(summary.mora),
            accuracy: Number(summary.answered) ? Number(summary.correct) / Number(summary.answered) * 100 : 0,
        },
        leaderboard: leaderboardResult.rows,
        trend: trendResult.rows,
        activity: activityResult.rows,
    };
}

async function getActivity(url) {
    const event = eventFilter(url.searchParams.get("event") || "all");
    const range = periodRange(url.searchParams.get("period") || "today", url.searchParams.get("start"), url.searchParams.get("end"));
    const limit = Math.min(250, Math.max(1, Number(url.searchParams.get("limit") || 100)));
    const result = await getPool().query(
        `select id, event_type, activity, user_id, username, display_name, avatar_url, occurred_at, details
         from public.analytics_activity
         where occurred_at >= $1 and occurred_at < $2 and ($3='all' or event_type=$3)
         order by occurred_at desc limit $4`, [range.start, range.end, event, limit]);
    return { activity: result.rows, range: { period: range.period } };
}

async function getPayments(url) {
    const range = periodRange(url.searchParams.get("period") || "this_month", url.searchParams.get("start"), url.searchParams.get("end"));
    const status = url.searchParams.get("status") || "all";
    const search = (url.searchParams.get("q") || "").trim().slice(0, 100);
    const event = eventFilter(url.searchParams.get("event") || "all");
    const result = await getPool().query(
        `select pay.*, p.avatar_url
         from public.analytics_payments pay
         left join public.analytics_players p on p.user_id=pay.winner_id
         where pay.created_at >= $1 and pay.created_at < $2
           and ($3='all' or pay.status=$3)
           and ($4='' or pay.username ilike '%' || $4 || '%' or pay.display_name ilike '%' || $4 || '%' or pay.winner_id=$4 or pay.transaction_id ilike '%' || $4 || '%')
           and ($5='all' or ($5='mystery' and lower(pay.event_type) like '%mystery%')
                or ($5='world_pass' and (lower(pay.event_type)='world_pass' or lower(pay.event_type) like '%world pass%')))
         order by pay.created_at desc limit 500`, [range.start, range.end, status, search, event]);
    const summary = await getPool().query(
        `select count(*)::int as count,
                coalesce(sum(reward) filter (where status='paid'),0)::numeric as paid,
                coalesce(sum(reward) filter (where status<>'paid'),0)::numeric as pending
         from public.analytics_payments where created_at >= $1 and created_at < $2
           and ($3='all' or ($3='mystery' and lower(event_type) like '%mystery%')
                or ($3='world_pass' and (lower(event_type)='world_pass' or lower(event_type) like '%world pass%')))` ,
        [range.start, range.end, event]);
    return { payments: result.rows, summary: summary.rows[0], range: { period: range.period } };
}

async function getStaff() {
    const result = await getPool().query(
            `select s.user_id, s.monthly_salary, s.currency, s.notes, s.active, s.created_at,
                p.username, p.display_name, p.avatar_url, p.first_seen_at, p.last_seen_at,
                coalesce(play.attempts,0)::int as attempts, coalesce(play.wins,0)::int as wins,
                coalesce(play.mora,0)::numeric as mora,
                coalesce(pay.paid_this_month,0)::numeric as paid_this_month,
                coalesce(pay.status,'not recorded') as salary_status
         from public.analytics_staff s
         join public.analytics_players p on p.user_id=s.user_id
         left join lateral (
            select count(*) filter (where answered_at is not null) as attempts, count(*) filter (where is_correct) as wins,
                   coalesce(sum(reward) filter (where is_correct),0) as mora
            from public.analytics_event_attempts where user_id=s.user_id
         ) play on true
         left join lateral (
            select sum(amount) filter (where status='paid') as paid_this_month,
                   max(status) as status
            from public.analytics_staff_payments
            where staff_id=s.user_id and period_month=date_trunc('month', now() at time zone 'Asia/Kolkata')::date
         ) pay on true
         order by s.active desc, p.display_name asc`);
    const totals = await getPool().query(
        `select coalesce((select jsonb_object_agg(currency, amount) from (
                    select currency, sum(monthly_salary)::numeric as amount
                    from public.analytics_staff where active group by currency
                ) payroll), '{}'::jsonb) as monthly_payroll,
                count(*) filter (where active)::int as active_staff
         from public.analytics_staff`);
    return { staff: result.rows, totals: totals.rows[0] };
}

async function getWorldPassLegacy() {
    const [inventory, winners] = await Promise.all([
        getPool().query(
            `select p.user_id,p.username,p.display_name,p.avatar_url,
                    i.lifetime,i.total_lifetime,i.lifetime_estimated,i.snapshot_at
             from public.analytics_worldpass_pass_inventory i
             join public.analytics_players p on p.user_id=i.user_id
             where i.total_lifetime > 0
             order by i.total_lifetime desc,p.display_name asc limit 100`),
        getPool().query(
            `select p.user_id,p.username,p.display_name,p.avatar_url,
                    w.wins_total,w.snapshot_at
             from public.analytics_worldpass_winner_stats w
             join public.analytics_players p on p.user_id=w.user_id
             where w.wins_total > 0
             order by w.wins_total desc,p.display_name asc limit 100`),
    ]);
    return { inventory: inventory.rows, winners: winners.rows };
}

async function getPlayer(url, userId) {
    const playerResult = await getPool().query(
        `select * from public.analytics_players where user_id=$1`, [userId]);
    if (!playerResult.rowCount) {
        const error = new Error("Player has no recorded profile yet.");
        error.status = 404;
        throw error;
    }
    const [summary, attempts, payments] = await Promise.all([
        getPool().query(
            `select count(*)::int as attempts, count(*) filter (where is_correct)::int as wins,
                    coalesce(sum(reward) filter (where is_correct),0)::numeric as mora
             from public.analytics_event_attempts where user_id=$1`, [userId]),
        getPool().query(
            `select attempt_id,event_type,event_name,category,question,selected_answer,is_correct,reward,tier,started_at,answered_at
             from public.analytics_event_attempts where user_id=$1 order by started_at desc limit 100`, [userId]),
        getPool().query(
            `select transaction_id,event_name,event_type,reward,status,created_at,paid_at
             from public.analytics_payments where winner_id=$1 order by created_at desc limit 50`, [userId]),
    ]);
    return { player: playerResult.rows[0], summary: summary.rows[0], attempts: attempts.rows, payments: payments.rows };
}

async function addStaff(body) {
    const discordUser = await lookupDiscordUser(String(body.userId || "").trim());
    const salary = Number(body.monthlySalary || 0);
    if (!Number.isFinite(salary) || salary < 0) {
        const error = new Error("Monthly salary must be zero or more.");
        error.status = 400;
        throw error;
    }
    const currency = String(body.currency || "INR").toUpperCase().slice(0, 8);
    const notes = String(body.notes || "").slice(0, 1000);
    await getPool().query(
        `insert into public.analytics_staff (user_id,monthly_salary,currency,notes)
         values ($1,$2,$3,$4)
         on conflict (user_id) do update set monthly_salary=excluded.monthly_salary,
             currency=excluded.currency, notes=excluded.notes, active=true, updated_at=now()`,
        [discordUser.id, salary, currency, notes]);
    return discordUser;
}

async function updateStaff(userId, body) {
    const salary = body.monthlySalary == null ? null : Number(body.monthlySalary);
    if (salary != null && (!Number.isFinite(salary) || salary < 0)) {
        const error = new Error("Monthly salary must be zero or more.");
        error.status = 400;
        throw error;
    }
    const result = await getPool().query(
        `update public.analytics_staff set
            monthly_salary=coalesce($2,monthly_salary), currency=coalesce($3,currency),
            notes=coalesce($4,notes), active=coalesce($5,active), updated_at=now()
         where user_id=$1 returning user_id`,
        [userId, salary, body.currency == null ? null : String(body.currency).toUpperCase().slice(0, 8), body.notes == null ? null : String(body.notes).slice(0, 1000), body.active == null ? null : Boolean(body.active)]);
    if (!result.rowCount) {
        const error = new Error("Staff member not found.");
        error.status = 404;
        throw error;
    }
}

async function recordSalaryPayment(userId, body) {
    const month = String(body.periodMonth || "");
    const amount = Number(body.amount);
    if (!/^\d{4}-\d{2}$/.test(month) || !Number.isFinite(amount) || amount < 0) {
        const error = new Error("Choose a month and enter a valid salary amount.");
        error.status = 400;
        throw error;
    }
    const exists = await getPool().query("select currency from public.analytics_staff where user_id=$1", [userId]);
    if (!exists.rowCount) {
        const error = new Error("Staff member not found.");
        error.status = 404;
        throw error;
    }
    const status = body.status === "pending" ? "pending" : "paid";
    await getPool().query(
        `insert into public.analytics_staff_payments
            (staff_id,period_month,amount,currency,status,paid_at,paid_by,notes)
         values ($1,($2 || '-01')::date,$3,$4,$5,$6,$7,$8)
         on conflict (staff_id,period_month) do update set amount=excluded.amount,
            currency=excluded.currency,status=excluded.status,paid_at=excluded.paid_at,
            paid_by=excluded.paid_by,notes=excluded.notes`,
        [userId, month, amount, body.currency || exists.rows[0].currency,
            status, status === "paid" ? new Date() : null,
            String(body.paidBy || "Dashboard"), String(body.notes || "").slice(0, 1000)]);
}

async function syncGuildPlayers() {
    const guildId = process.env.GUILD_ID;
    if (!guildId) {
        const error = new Error("GUILD_ID is required for the one-time player sync.");
        error.status = 503;
        throw error;
    }
    let after = "0";
    let synced = 0;
    for (let page = 0; page < 100; page += 1) {
        const members = await discordRequest(
            `https://discord.com/api/v10/guilds/${guildId}/members?limit=1000&after=${after}`
        );
        if (!Array.isArray(members) || members.length === 0) break;
        const client = await getPool().connect();
        try {
            await client.query("begin");
            for (const member of members) {
                const user = member.user;
                if (!user?.id) continue;
                await client.query(
                    `insert into public.analytics_players
                        (user_id,username,display_name,avatar_url,is_bot,first_seen_at,last_seen_at,profile_updated_at)
                     values ($1,$2,$3,$4,$5,now(),now(),now())
                     on conflict (user_id) do update set username=excluded.username,
                        display_name=excluded.display_name,avatar_url=excluded.avatar_url,
                        is_bot=excluded.is_bot,last_seen_at=now(),profile_updated_at=now()`,
                    [user.id, user.username || user.id, member.nick || user.global_name || user.username || user.id, safeAvatar(user), Boolean(user.bot)]);
                synced += 1;
            }
            await client.query("commit");
        } catch (error) {
            await client.query("rollback").catch(() => {});
            throw error;
        } finally {
            client.release();
        }
        if (members.length < 1000) break;
        after = String(members[members.length - 1].user.id);
    }
    return { synced };
}

async function handleApi(req, res, url) {
    if (!requireAccess(req, res)) return;
    try {
        if (req.method === "GET" && url.pathname === "/api/dashboard") return json(res, 200, await getDashboard(url));
        if (req.method === "GET" && url.pathname === "/api/activity") return json(res, 200, await getActivity(url));
        if (req.method === "GET" && url.pathname === "/api/payments") return json(res, 200, await getPayments(url));
        if (req.method === "GET" && url.pathname === "/api/staff") return json(res, 200, await getStaff());
        if (req.method === "GET" && url.pathname === "/api/world-pass-legacy") return json(res, 200, await getWorldPassLegacy());
        if (req.method === "GET" && url.pathname.startsWith("/api/players/")) {
            const userId = decodeURIComponent(url.pathname.slice("/api/players/".length));
            return json(res, 200, await getPlayer(url, userId));
        }
        if (req.method === "POST" && url.pathname === "/api/staff") {
            const staff = await addStaff(await readBody(req));
            return json(res, 201, { staff });
        }
        const staffPaymentMatch = url.pathname.match(/^\/api\/staff\/([^/]+)\/payments$/);
        if (req.method === "POST" && staffPaymentMatch) {
            await recordSalaryPayment(decodeURIComponent(staffPaymentMatch[1]), await readBody(req));
            return json(res, 201, { ok: true });
        }
        const staffMatch = url.pathname.match(/^\/api\/staff\/([^/]+)$/);
        if (req.method === "PATCH" && staffMatch) {
            await updateStaff(decodeURIComponent(staffMatch[1]), await readBody(req));
            return json(res, 200, { ok: true });
        }
        if (req.method === "POST" && url.pathname === "/api/players/sync") {
            return json(res, 200, await syncGuildPlayers());
        }
        if (url.pathname.startsWith("/api/")) return json(res, 404, { error: "Endpoint not found." });
    } catch (error) {
        const missingMigration = error.code === "42P01" || error.code === "3F000";
        const message = missingMigration
            ? "Analytics tables are missing. Apply analytics-dashboard/migrations/001_analytics.sql to Supabase first."
            : (error.status ? error.message : "The analytics request failed. Check the server log.");
        console.error("[Analytics API]", error.message);
        return json(res, error.status || (missingMigration ? 503 : 500), { error: message });
    }
    return false;
}

function serveStatic(req, res, url) {
    const requested = url.pathname === "/" ? "/index.html" : decodeURIComponent(url.pathname);
    const resolved = path.resolve(PUBLIC_DIR, `.${requested}`);
    if (!resolved.startsWith(PUBLIC_DIR + path.sep) && resolved !== path.join(PUBLIC_DIR, "index.html")) {
        res.writeHead(403);
        return res.end("Forbidden");
    }
    fs.readFile(resolved, (error, content) => {
        if (error) {
            res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
            return res.end("Not found");
        }
        const extension = path.extname(resolved).toLowerCase();
        const types = { ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".svg": "image/svg+xml" };
        res.writeHead(200, {
            "Content-Type": types[extension] || "application/octet-stream",
            "Cache-Control": extension === ".html" ? "no-store" : "public, max-age=300",
            "X-Content-Type-Options": "nosniff",
            "Content-Security-Policy": "default-src 'self'; img-src 'self' https://cdn.discordapp.com https://media.discordapp.net data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'",
        });
        res.end(content);
    });
}

const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
    if (url.pathname.startsWith("/api/")) {
        const result = await handleApi(req, res, url);
        if (result === false) return;
        return;
    }
    if (req.method !== "GET") {
        res.writeHead(405, { Allow: "GET" });
        return res.end("Method not allowed");
    }
    serveStatic(req, res, url);
});

server.listen(PORT, HOST, () => {
    console.log(`[Analytics] Dashboard available at http://${HOST}:${PORT}`);
});

function shutdown() {
    server.close(() => pool?.end().finally(() => process.exit(0)) || process.exit(0));
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
