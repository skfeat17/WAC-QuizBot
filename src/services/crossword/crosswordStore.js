const { Redis } = require('@upstash/redis');
const redis = new Redis({ url: process.env.UPSTASH_REDIS_REST_URL, token: process.env.UPSTASH_REDIS_REST_TOKEN });
const PREFIX = 'wac:crossword:';
const key = suffix => `${PREFIX}${suffix}`;
module.exports = { redis, key };
