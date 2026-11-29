
const {
    setPassInventory,
} = require("./worldPass/worldPassRedis");

const ADMIN_USER_ID = "759810328791482428";

async function setMyPasses() {
    const passes = {
        explorer: 6,
        voyager: 2,
        pathfinder: 0,
        discoverer: 1,
        celestial: 0,
    };

    const updated = await setPassInventory(
        ADMIN_USER_ID,
        passes
    );

    console.log("🎟️ World Pass inventory replaced successfully!");
    console.log(updated);
}

setMyPasses().catch(console.error);
