require("dotenv").config();

const {
  getActiveRewardCooldowns,
  randomizeActiveRewardCooldowns,
  clearRewardCooldownsUnder12Hours,
} = require("../src/services/crossword/crosswordCooldownAdmin");

function formatDuration(seconds) {
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  return `${hours}h ${minutes}m`;
}

async function main() {
  const action = process.argv[2];
  if (action === "list") {
    const cooldowns = await getActiveRewardCooldowns();
    console.log(`Active Crossword Reward Mode cooldowns: ${cooldowns.length}`);
    for (const cooldown of cooldowns) {
      console.log(`${cooldown.userId}: ${formatDuration(cooldown.ttl)}`);
    }
    return;
  }

  if (action === "randomize") {
    const cooldowns = await randomizeActiveRewardCooldowns();
    console.log(`Randomized ${cooldowns.length} active cooldown(s) to 12–24 hours.`);
    return;
  }

  if (action === "clear-under-12") {
    const result = await clearRewardCooldownsUnder12Hours();
    console.log(`Cleared ${result.cleared} cooldown(s) under 12 hours; ${result.remaining} cooldown(s) remain.`);
    return;
  }

  console.log("Usage: node scripts/crossword-cooldowns.js <list|randomize|clear-under-12>");
  process.exitCode = 1;
}

main().catch(error => {
  console.error("Crossword cooldown maintenance failed:", error);
  process.exitCode = 1;
});
