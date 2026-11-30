// Supabase/Postgres analytics writes. This module never reads or writes Redis.
const { Pool } = require("pg");

let pool;

function getPool() {
    if (!process.env.DATABASE_URL) {
        throw new Error("DATABASE_URL is not configured.");
    }

    if (!pool) {
        pool = new Pool({
            connectionString: process.env.DATABASE_URL,
            ssl: process.env.DATABASE_SSL === "false"
                ? false
                : { rejectUnauthorized: false },
            max: 5,
            idleTimeoutMillis: 30000,
            connectionTimeoutMillis: 5000,
        });
    }

    return pool;
}

function avatarUrl(user) {
    try {
        return user?.displayAvatarURL?.({ extension: "png", size: 256 }) || null;
    } catch {
        return null;
    }
}

function userSnapshot(user = {}, member = null) {
    const userId = String(user.id || user.user_id || "");
    const username = String(user.username || user.name || userId || "Unknown");
    const displayName = String(
        member?.displayName || user.globalName || user.global_name || user.displayName || username
    );
    let image = avatarUrl(user);

    if (!image && user.avatar && user.id) {
        const extension = String(user.avatar).startsWith("a_") ? "gif" : "png";
        image = `https://cdn.discordapp.com/avatars/${user.id}/${user.avatar}.${extension}?size=256`;
    }

    return {
        userId,
        username,
        displayName,
        avatarUrl: image,
        isBot: Boolean(user.bot || user.is_bot),
    };
}

async function upsertPlayer(user, member = null) {
    const player = userSnapshot(user, member);
    if (!player.userId) return null;

    await getPool().query(
        `insert into public.analytics_players
            (user_id, username, display_name, avatar_url, is_bot, first_seen_at, last_seen_at, profile_updated_at)
         values ($1, $2, $3, $4, $5, now(), now(), now())
         on conflict (user_id) do update set
            username = excluded.username,
            display_name = excluded.display_name,
            avatar_url = coalesce(excluded.avatar_url, analytics_players.avatar_url),
            is_bot = excluded.is_bot,
            last_seen_at = now(),
            profile_updated_at = now()`,
        [player.userId, player.username, player.displayName, player.avatarUrl, player.isBot]
    );
    return player;
}

async function recordActivity({ eventType, activity, user, member, details = {}, occurredAt, sourceKey = null }) {
    const player = await upsertPlayer(user, member);
    const occurred = occurredAt ? new Date(Number(occurredAt)) : new Date();

    await getPool().query(
        `insert into public.analytics_activity
            (event_type, activity, user_id, username, display_name, avatar_url, occurred_at, details, source_key)
         values ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9)
         on conflict do nothing`,
        [
            eventType,
            String(activity || "Activity"),
            player?.userId || null,
            player?.username || null,
            player?.displayName || null,
            player?.avatarUrl || null,
            Number.isNaN(occurred.getTime()) ? new Date() : occurred,
            JSON.stringify(details || {}),
            sourceKey,
        ]
    );
}

function toDate(value) {
    if (!value) return null;
    const numeric = Number(value);
    const date = new Date(Number.isFinite(numeric) ? numeric : value);
    return Number.isNaN(date.getTime()) ? null : date;
}

async function saveEventAttempt({ eventType, attempt = {}, user, member, eventName }) {
    const player = await upsertPlayer(user || { id: attempt.userId, username: attempt.username }, member);
    const attemptId = String(attempt.attemptId || attempt.id || "");
    if (!attemptId || !player?.userId) return;

    const options = attempt.answers || attempt.options || [];
    const indexAnswer = answer => {
        if (answer == null) return null;
        return Number.isInteger(Number(answer)) && String(answer).trim() !== ""
            ? options[Number(answer)] ?? String(answer)
            : answer;
    };
    const correctAnswer = indexAnswer(attempt.correctAnswer ?? attempt.answer);
    const selectedAnswer = indexAnswer(attempt.selectedAnswer);
    const startedAt = toDate(attempt.createdAt || attempt.startedAt) || new Date();
    const answeredAt = toDate(attempt.answeredAt);
    const answered = attempt.answered === true || answeredAt || typeof attempt.correct === "boolean";
    const eventLabel = eventName || (eventType === "mystery" ? "Mystery Event" : "World Pass Event");

    await getPool().query(
        `insert into public.analytics_event_attempts
            (attempt_id, event_type, event_name, user_id, category, question_id, question,
             options, correct_answer, selected_answer, is_correct, reward, tier, pass_cost,
             started_at, answered_at, transaction_id, metadata)
         values ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18::jsonb)
         on conflict (attempt_id) do update set
            category = coalesce(excluded.category, analytics_event_attempts.category),
            question_id = coalesce(excluded.question_id, analytics_event_attempts.question_id),
            question = coalesce(excluded.question, analytics_event_attempts.question),
            options = case when excluded.options = '[]'::jsonb then analytics_event_attempts.options else excluded.options end,
            correct_answer = coalesce(excluded.correct_answer, analytics_event_attempts.correct_answer),
            selected_answer = coalesce(excluded.selected_answer, analytics_event_attempts.selected_answer),
            is_correct = coalesce(excluded.is_correct, analytics_event_attempts.is_correct),
            reward = greatest(excluded.reward, analytics_event_attempts.reward),
            tier = coalesce(excluded.tier, analytics_event_attempts.tier),
            pass_cost = coalesce(excluded.pass_cost, analytics_event_attempts.pass_cost),
            answered_at = coalesce(excluded.answered_at, analytics_event_attempts.answered_at),
            transaction_id = coalesce(excluded.transaction_id, analytics_event_attempts.transaction_id),
            metadata = analytics_event_attempts.metadata || excluded.metadata`,
        [
            attemptId,
            eventType,
            eventLabel,
            player.userId,
            attempt.category || attempt.subject || attempt.tier || null,
            attempt.questionId == null ? null : String(attempt.questionId),
            attempt.question || null,
            JSON.stringify(options),
            correctAnswer == null ? null : String(correctAnswer),
            selectedAnswer == null ? null : String(selectedAnswer),
            typeof attempt.correct === "boolean" ? attempt.correct : (typeof attempt.isCorrect === "boolean" ? attempt.isCorrect : null),
            Number(attempt.reward || 0),
            attempt.tier || null,
            Number.isFinite(Number(attempt.passCost)) ? Number(attempt.passCost) : null,
            startedAt,
            answered ? (answeredAt || new Date()) : null,
            attempt.transactionId || null,
            JSON.stringify({
                explanation: attempt.explanation || null,
                cooldownSeconds: attempt.cooldownSeconds ?? null,
                expiresAt: attempt.expiresAt ?? null,
            }),
        ]
    );
}

async function upsertPayment(transaction) {
    const player = await upsertPlayer({
        id: transaction.winnerId,
        username: transaction.username,
        globalName: transaction.displayName,
    });
    if (!player) return;

    const createdAt = toDate(transaction.createdAt) || new Date();
    const updatedAt = toDate(transaction.updatedAt) || new Date();
    const paidAt = toDate(transaction.paidAt);

    await getPool().query(
        `insert into public.analytics_payments
            (transaction_id, winner_id, username, display_name, event_name, event_type,
             reward, status, paid_by, paid_at, source_channel_id, source_message_id,
             created_at, updated_at, metadata)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15::jsonb)
         on conflict (transaction_id) do update set
            status = excluded.status,
            paid_by = coalesce(excluded.paid_by, analytics_payments.paid_by),
            paid_at = coalesce(excluded.paid_at, analytics_payments.paid_at),
            updated_at = greatest(excluded.updated_at, analytics_payments.updated_at),
            metadata = analytics_payments.metadata || excluded.metadata`,
        [
            transaction.transactionId,
            player.userId,
            transaction.username || player.username,
            transaction.displayName || player.displayName,
            transaction.eventName || "Unknown Event",
            transaction.eventType || "unknown",
            Number(transaction.reward || 0),
            transaction.status || "unpaid",
            transaction.paidBy || null,
            paidAt,
            transaction.sourceChannelId || null,
            transaction.sourceMessageId || null,
            createdAt,
            updatedAt,
            JSON.stringify({ staffMessages: transaction.staffMessages || [] }),
        ]
    );
}

async function recordPassAward(user, tier) {
    const player = await upsertPlayer(user);
    if (!player || !tier) return;

    await getPool().query(
        `insert into public.analytics_worldpass_pass_inventory
            (user_id, lifetime, total_lifetime, lifetime_estimated, snapshot_at)
         values ($1, jsonb_build_object($2, 1), 1, true, now())
         on conflict (user_id) do update set
            lifetime = jsonb_set(
                analytics_worldpass_pass_inventory.lifetime,
                array[$2],
                to_jsonb(coalesce((analytics_worldpass_pass_inventory.lifetime ->> $2)::integer, 0) + 1),
                true
            ),
            total_lifetime = analytics_worldpass_pass_inventory.total_lifetime + 1,
            snapshot_at = now()`,
        [player.userId, String(tier)]
    );
}

async function recordWorldPassWin(user) {
    const player = await upsertPlayer(user);
    if (!player) return;

    await getPool().query(
        `insert into public.analytics_worldpass_winner_stats (user_id, wins_total, snapshot_at)
         values ($1, 1, now())
         on conflict (user_id) do update set
            wins_total = analytics_worldpass_winner_stats.wins_total + 1,
            snapshot_at = now()`,
        [player.userId]
    );
}

module.exports = {
    upsertPlayer,
    recordActivity,
    saveEventAttempt,
    upsertPayment,
    recordPassAward,
    recordWorldPassWin,
};
