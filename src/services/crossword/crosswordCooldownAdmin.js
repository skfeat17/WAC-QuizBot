const { redis, key } = require("./crosswordStore");

const REWARD_COOLDOWN_PATTERN = key("mode-cooldown:reward:*");
const MIN_COOLDOWN_SECONDS = 12 * 60 * 60;
const MAX_COOLDOWN_SECONDS = 16 * 60 * 60;

async function getActiveRewardCooldowns() {
  const cooldownKeys = await redis.keys(REWARD_COOLDOWN_PATTERN);
  const entries = await Promise.all(cooldownKeys.map(async cooldownKey => {
    const ttl = Number(await redis.ttl(cooldownKey));
    if (ttl <= 0) return null;
    return {
      key: cooldownKey,
      userId: cooldownKey.slice(key("mode-cooldown:reward:").length),
      ttl,
    };
  }));
  return entries.filter(Boolean).sort((a, b) => a.ttl - b.ttl);
}

async function randomizeActiveRewardCooldowns() {
  const cooldowns = await getActiveRewardCooldowns();
  const updated = await Promise.all(cooldowns.map(async cooldown => {
    const seconds = MIN_COOLDOWN_SECONDS + Math.floor(Math.random() * (MAX_COOLDOWN_SECONDS - MIN_COOLDOWN_SECONDS + 1));
    await redis.set(cooldown.key, "1", { ex: seconds });
    return { ...cooldown, ttl: seconds };
  }));
  return updated;
}

async function clearRewardCooldownsUnder12Hours() {
  const cooldowns = await getActiveRewardCooldowns();
  const expired = cooldowns.filter(cooldown => cooldown.ttl < MIN_COOLDOWN_SECONDS);
  const cleared = await Promise.all(expired.map(cooldown => redis.del(cooldown.key)));
  return { cleared: cleared.filter(Boolean).length, remaining: cooldowns.length - expired.length };
}

module.exports = {
  getActiveRewardCooldowns,
  randomizeActiveRewardCooldowns,
  clearRewardCooldownsUnder12Hours,
};
