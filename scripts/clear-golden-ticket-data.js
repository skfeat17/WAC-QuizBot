require('dotenv').config();

const redis = require('../src/services/goldenTicket/goldenTicketRedis');
const PREFIX = 'wac:golden-ticket:loyalty:v1:';
const BATCH_SIZE = 100;

async function main() {
    if (!process.argv.includes('--confirm')) {
        console.log('No data deleted. To remove all Golden Ticket giveaway data, run:');
        console.log('node scripts/clear-golden-ticket-data.js --confirm');
        return;
    }

    const keys = [];
    let cursor = '0';
    do {
        const result = await redis.scan(cursor, { match: `${PREFIX}*`, count: 500 });
        const found = Array.isArray(result) ? result[1] || [] : result?.keys || [];
        cursor = String(Array.isArray(result) ? result[0] : result?.cursor ?? '0');
        keys.push(...found.map(String));
    } while (cursor !== '0');

    let deleted = 0;
    for (let offset = 0; offset < keys.length; offset += BATCH_SIZE) {
        deleted += Number(await redis.del(...keys.slice(offset, offset + BATCH_SIZE))) || 0;
    }
    console.log(`Deleted ${deleted} Golden Ticket Redis keys with prefix ${PREFIX}`);
}

main().catch((error) => {
    console.error('Could not clear Golden Ticket giveaway data:', error.message || error);
    process.exitCode = 1;
});
