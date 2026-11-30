# WAC Analytics

A standalone local dashboard for Mystery Event and World Pass analytics. The new analytics pipeline writes and reads PostgreSQL/Supabase only. Existing Redis code and stored data are left in place and are not queried by this dashboard.

## Setup

1. In the Supabase SQL Editor, run [`migrations/001_analytics.sql`](migrations/001_analytics.sql), then [`migrations/002_backfill_support.sql`](migrations/002_backfill_support.sql).
2. Keep `DATABASE_URL` in the repository `.env` file as the Supabase PostgreSQL connection string. The bot also needs its existing `DISCORD_TOKEN` and `GUILD_ID` values to look up Discord profiles.
3. Install the root dependency and dashboard dependencies:

   ```powershell
   npm install
   cd analytics-dashboard
   npm install
   npm start
   ```

   Or start it from the repository root with `npm run analytics` after installing the root dependencies.

4. Open `http://127.0.0.1:4173`. The server binds to localhost by default. If you expose it on a network interface, set `ANALYTICS_HOST` and a strong `ANALYTICS_API_KEY`; the server refuses a non-localhost bind without a key. Optional `ANALYTICS_PORT` changes the default port `4173`.

The app loads environment values from `analytics-dashboard/.env` first and the repository `.env` second. Never put the database URL or Discord token in browser code.

## Data collection

- Mystery question reveals and answers are recorded as attempts and activity. The leaderboard ranks players by Mora rewarded in the selected period, matching the bot's top-earners view.
- World Pass entries, answers, tier, reward, and activity logs are recorded. Its leaderboard also ranks by Mora rewarded in the selected period.
- Reward payment creation and paid status are copied into the analytics payments table.
- A player's Discord username, display name, avatar, and first/last-seen times are refreshed when they participate. The **Sync server players** button can seed profiles for current guild members; Discord's Server Members privileged intent and a bot token with access to the guild are required.
- The **Add staff** form fetches a Discord profile by user ID and shows all play history collected for that player. Salary amounts and monthly paid/pending records are stored separately from event rewards.
- Date filters use India Standard Time, consistent with the current leaderboard period boundaries.

Data collection begins when the updated bot is running and the Supabase migrations have been applied.

## Import existing Redis history

The backfill reads Upstash and writes Supabase. It never changes or deletes Redis keys. The repository `.env` needs `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN`, and `DATABASE_URL`. `DISCORD_TOKEN` is optional; when present, the script looks up real Discord usernames and avatars for imported player IDs.

Run a read-only preview first, then run the import:

```powershell
node analytics-dashboard/backfill.js --dry-run
node analytics-dashboard/backfill.js --apply
```

You can also use `npm run analytics-backfill -- --dry-run` and `npm run analytics-backfill -- --apply`. The import is safe to rerun: attempt IDs, transaction IDs, and historical activity keys are upserted or deduplicated.

The script imports retained Mystery attempts, exact Mora reward ledger entries, Mystery daily participation/reward aggregates, retained World Pass challenge attempts and reward records, payment transactions, lifetime pass inventory snapshots, and lifetime World Pass win totals. Aggregate-only rows use a midday timestamp for their Redis day and are marked in metadata because their exact question/time is no longer available. A `*` beside a lifetime pass total indicates Redis did not have an exact lifetime tier count, so the current owned count was used as a lower-bound estimate.

Redis retention limits what can be recovered: Mystery attempt records are kept for about a year, World Pass attempt records for about one day, and payment transaction records for about 30 days. Mystery participation and reward aggregates are retained separately. Expired keys and console-only logs cannot be reconstructed by this script.
