require("dotenv").config();
const { GoogleGenAI } = require("@google/genai");
const fs = require("fs");
const path = require("path");
const { redis, key } = require("./crosswordStore");

const POOL_KEY = key("ai-pool:v1");
const BACKUP_POINTER_KEY = key("backup-pool:pointer:v1");
const BACKUP_PATH = path.join(__dirname, "crosswordBackupPool.json");
const BATCH_SIZE = 18;
const ai = process.env.GEMINI_API_KEY ? new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY }) : null;
const SEEDS = [
  ["ASIA", "Geography", "Earth's largest continent"], ["PERU", "Geography", "South American country home to Machu Picchu"], ["NEPAL", "Geography", "Himalayan country home to Mount Everest"], ["NILE", "Geography", "River flowing through Egypt"], ["DELTA", "Geography", "Landform at a river's mouth"],
  ["ROME", "History", "Ancient empire's capital city"], ["INCA", "History", "Andean empire that built Machu Picchu"], ["MAYA", "History", "Mesoamerican civilization known for its calendar"], ["MING", "History", "Chinese dynasty that built much of the Great Wall"],
  ["PETRA", "Landmark", "Jordanian city carved into rose-red rock"], ["AGRA", "Landmark", "Indian city where the Taj Mahal stands"], ["TAJ", "Landmark", "Marble mausoleum in Agra"], ["GIZA", "Landmark", "Egyptian plateau with famous pyramids"], ["DELHI", "Landmark", "Indian capital with the Red Fort"],
  ["TACO", "Food", "Mexican dish served in a folded tortilla"], ["PIZZA", "Food", "Italian dish topped with sauce and cheese"], ["SUSHI", "Food", "Japanese dish made with vinegared rice"], ["NAAN", "Food", "South Asian flatbread often baked in a tandoor"], ["MOCHI", "Food", "Chewy Japanese rice cake"], ["CURRY", "Food", "Spiced dish popular across South Asia"], ["PITA", "Food", "Round flatbread with a pocket"], ["MISO", "Food", "Japanese fermented soybean paste"],
];

function normalize(entry) {
  const word = String(entry?.word || "").toUpperCase().replace(/[^A-Z]/g, "");
  const category = String(entry?.category || "").trim();
  const clue = String(entry?.clue || "").trim();
  if (!/^[A-Z]{3,12}$/.test(word) || !["Geography", "History", "Landmark", "Food"].includes(category) || clue.length < 8 || clue.length > 130) return null;
  return { word, category, clue };
}
function shuffle(items) { const out = [...items]; for (let i = out.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [out[i], out[j]] = [out[j], out[i]]; } return out; }
async function generateBatch(existing) {
  if (!ai) return [];
  const excluded = existing.map(item => item.word).join(", ");
  const response = await ai.models.generateContent({
    model: "gemini-3.1-flash-lite",
    contents: `Create ${BATCH_SIZE} accurate, family-friendly crossword entries. Answers must be a single English word of 3 to 12 letters, strictly about geography, history, landmarks, or food. Give a concise clue that uniquely identifies the answer. Return JSON array of objects {"word":"...","category":"Geography|History|Landmark|Food","clue":"..."}. Do not use these answers: ${excluded}`,
    config: { responseMimeType: "application/json" },
  });
  const parsed = JSON.parse(response.text || "[]");
  if (!Array.isArray(parsed)) throw new Error("CrosswordAi returned a non-array pool batch.");
  return parsed.map(normalize).filter(Boolean);
}
async function getPool() {
  try {
    const stored = await redis.get(POOL_KEY);
    const cached = Array.isArray(stored) ? stored.map(normalize).filter(Boolean) : [];
    const known = new Set(cached.map(item => item.word));
    for (const [word, category, clue] of SEEDS) if (!known.has(word)) cached.push({ word, category, clue });
    return cached;
  } catch (error) {
    console.warn("[CrosswordAi] Redis pool read failed:", error.message);
    return SEEDS.map(([word, category, clue]) => ({ word, category, clue }));
  }
}
function getBackupPool() {
  try {
    const parsed = JSON.parse(fs.readFileSync(BACKUP_PATH, "utf8"));
    return (Array.isArray(parsed) ? parsed : parsed.entries || []).map(normalize).filter(Boolean);
  } catch (error) {
    console.error("[CrosswordAi] Backup crossword pool could not be loaded:", error.message);
    return [];
  }
}
async function loanBackupEntries(count, knownWords) {
  if (count <= 0) return [];
  const backup = getBackupPool();
  if (!backup.length) return [];
  const loaned = [];
  let scanned = 0, pointer = 0;
  while (loaned.length < count && scanned < backup.length) {
    const batch = Math.min(Math.max(count - loaned.length, 8), backup.length - scanned);
    pointer = Number(await redis.incrby(BACKUP_POINTER_KEY, batch));
    const start = pointer - batch;
    for (let offset = 0; offset < batch; offset++) {
      const entry = backup[(start + offset) % backup.length];
      if (!knownWords.has(entry.word)) { loaned.push(entry); knownWords.add(entry.word); }
    }
    scanned += batch;
  }
  console.log(`[CROSSWORD] Backup pool loaned ${loaned.length} entries; cursor ${pointer}/${backup.length}.`);
  return loaned;
}
async function fillPool({ minimum = 30, force = false } = {}) {
  const lockKey = key("ai-pool:refill-lock");
  let lock;
  try { lock = await redis.set(lockKey, String(Date.now()), { nx: true, ex: 120 }); }
  catch (error) { console.warn("[CrosswordAi] Could not acquire pool lock:", error.message); }
  if (lock !== "OK") return getPool();
  try {
    const pool = await getPool();
    const known = new Set(pool.map(item => item.word));
    if (!force && pool.length >= minimum) return pool;
    const merged = [...pool];
    let additions = [];
    try { additions = await generateBatch(merged); }
    catch (error) { console.warn("[CrosswordAi] AI pool refill failed; falling back to backup JSON:", error.message); }
    for (const item of additions) if (!known.has(item.word)) { merged.push(item); known.add(item.word); }
    for (const [word, category, clue] of SEEDS) if (!known.has(word)) { merged.push({ word, category, clue }); known.add(word); }
    const backup = await loanBackupEntries(Math.max(0, minimum - merged.length), known);
    merged.push(...backup);
    await redis.set(POOL_KEY, merged);
    return merged;
  } finally {
    try { await redis.del(lockKey); } catch {}
  }
}
async function generateLevel(levelIndex, { excludedWords = [] } = {}) {
  let pool = await getPool();
  if (pool.length < 30) {
    try { pool = await fillPool({ minimum: 30 }); }
    catch (error) { console.warn("[CrosswordAi] AI refill failed; using available entries:", error.message); }
  }
  const excluded = new Set(excludedWords.map(word => String(word).toUpperCase()));
  let candidates = shuffle(pool.map(normalize).filter(item => item && !excluded.has(item.word)));
  if (candidates.length < 3) {
    try {
      pool = await fillPool({ minimum: pool.length + 30, force: true });
      candidates = shuffle(pool.map(normalize).filter(item => item && !excluded.has(item.word)));
    } catch (error) { console.warn("[CrosswordAi] Could not expand exhausted word pool:", error.message); }
  }
  if (candidates.length < 3) candidates = shuffle([...new Map([...pool, ...SEEDS.map(([word, category, clue]) => ({ word, category, clue }))].map(item => [item.word, item])).values()].map(normalize).filter(item => item && !excluded.has(item.word)));
  const selected = [];
  for (const preferDifferentCategory of [true, false]) {
    for (const item of candidates) {
      if (!selected.some(old => old.word === item.word) && (!preferDifferentCategory || selected.length === 0 || !selected.some(old => old.category === item.category))) selected.push(item);
      if (selected.length >= 3) break;
    }
    if (selected.length >= 3) break;
  }
  if (!selected.length) throw new Error("CrosswordAi has no valid short words available.");
  return selected;
}

module.exports = { fillPool, generateLevel, getPool, normalize, SEEDS };
