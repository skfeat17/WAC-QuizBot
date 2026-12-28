// Marks the event ended at its configured deadline without deleting scores.
const { getState, setState } = require('./weeklyRedis');
let schedulerTimer = null;
let activeRecovery = null;
let activeClient = null;
let schedulerTickRunning = false;
async function checkCompetitionDeadline() {
    try {
        const state = await getState();
        if (!state || state.status !== 'active' || Date.now() < state.endsAt) return;
        state.status = 'ended';
        state.endedAt = Date.now();
        state.endReason = 'deadline';
        await setState(state);
        console.log('[competition] The event reached its configured deadline. Scores and question history remain saved until /competition action:end.');
    } catch (error) {
        console.error('[competition] deadline check failed:', error.message || error);
    }
}
function startWeeklyScheduler(client = null, recoverExpired = null) {
    activeClient = client || activeClient;
    activeRecovery = recoverExpired || activeRecovery;
    if (schedulerTimer) return;
    const tick = async () => {
        if (schedulerTickRunning) return;
        schedulerTickRunning = true;
        try {
            await checkCompetitionDeadline();
            if (activeClient && activeRecovery) await activeRecovery(activeClient);
        } catch (error) {
            console.error('[competition] scheduler tick failed:', error.message || error);
        } finally {
            schedulerTickRunning = false;
        }
    };
    tick();
    schedulerTimer = setInterval(tick, 6000 * 1000);
    schedulerTimer.unref?.();
}
async function finalizeWeekly() {
    const state = await getState();
    if (!state || state.status !== 'active') return { ended: false };
    state.status = 'ended';
    state.endedAt = Date.now();
    state.endReason = 'admin';
    await setState(state);
    return { ended: true };
}
module.exports = { startWeeklyScheduler, finalizeWeekly };
