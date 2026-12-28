const crypto = require('crypto');
const { levelTimesSeconds: LEVEL_TIMES, wordsPerLevel } = require("./crosswordConfig.json");
const CrosswordAi = require("./CrosswordAi");
const WORD_BANKS = [
  [
    ["ASIA", "The world's largest continent"], ["NEPAL", "A Himalayan country home to Mount Everest"], ["INDIA", "A South Asian country with the Taj Mahal"], ["PERU", "A country home to Machu Picchu"], ["EGYPT", "A country home to the ancient pyramids"], ["ROME", "Italy's capital city"], ["SEOUL", "South Korea's capital"], ["LAOS", "A landlocked country in Southeast Asia"], ["IRAN", "A country on the Persian Gulf"], ["NILE", "The river flowing through Egypt"], ["GANGES", "A sacred river of northern India"], ["AGRA", "Indian city famous for the Taj Mahal"], ["HANOI", "Vietnam's capital city"], ["LIMA", "Peru's capital city"], ["JAPAN", "An island country in East Asia"],
    ["BREAD", "A baked staple made from flour and water"], ["PASTA", "An Italian staple often served with sauce"], ["PIZZA", "A baked dish topped with sauce and cheese"], ["SUSHI", "A Japanese dish often made with vinegared rice"], ["CURRY", "A spiced dish popular across South Asia"], ["TACO", "A folded tortilla filled with savory ingredients"], ["RAMEN", "Japanese noodle soup served in broth"], ["MANGO", "A sweet tropical fruit with golden flesh"], ["PITA", "A round flatbread with a pocket"], ["FETA", "A salty white cheese from Greece"], ["NAAN", "A soft flatbread baked in a tandoor"], ["MOCHI", "A chewy Japanese rice cake"], ["KIMCHI", "Korean fermented cabbage side dish"], ["BIRYANI", "A fragrant South Asian rice dish"], ["TANDOORI", "Food cooked in a cylindrical clay oven"],
  ],
  [
    ["TOKYO", "Japan's capital"], ["KOREA", "A peninsula shared by two countries"], ["TAJ", "Famous marble mausoleum in Agra"], ["DELTA", "Landform at a river's mouth"], ["ASWAN", "Egyptian city on the Nile"], ["KYOTO", "Historic Japanese city with many temples"], ["NEPAL", "A Himalayan country home to Mount Everest"], ["ISLAND", "Land surrounded by water"], ["TEMPLE", "A place of worship"], ["DESERT", "A very dry region with little rainfall"], ["RIVER", "A natural flowing watercourse"], ["CANAL", "A human-made waterway"], ["ATLAS", "A collection of maps"], ["SAHARA", "The world's largest hot desert"], ["BALI", "Indonesian island known for beaches and temples"], ["CHINA", "An East Asian country with the Great Wall"], ["AFRICA", "The continent where the Sahara is located"], ["MONSOON", "A seasonal wind that often brings heavy rain"],
    ["PYRAMID", "A famous ancient Egyptian tomb with triangular sides"], ["SAMURAI", "A member of Japan's historic warrior class"], ["SPICE", "A dried ingredient used to season food"], ["MUSEUM", "A place where artworks or historic objects are displayed"], ["KIMONO", "A traditional Japanese robe"], ["SUSHI", "A Japanese dish often made with vinegared rice"], ["PAELLA", "A Spanish rice dish traditionally cooked in a wide pan"], ["KEBAB", "Seasoned meat cooked on a skewer"], ["OLIVE", "A small fruit pressed to make much Mediterranean oil"], ["GELATO", "Italian-style frozen dessert"], ["TAGINE", "A North African stew named for its clay pot"], ["MOCHI", "A chewy Japanese rice cake"], ["FALAFEL", "Fried chickpea balls popular in Middle Eastern cuisine"], ["TEMPURA", "Japanese seafood or vegetables dipped in batter and fried"],
  ],
  [
    ["SAHARA", "The world's largest hot desert"], ["EVEREST", "Earth's highest mountain above sea level"], ["HIMALAYA", "The mountain range containing Mount Everest"], ["AMAZON", "A vast rainforest and river in South America"], ["ANTARCTICA", "The coldest continent surrounding the South Pole"], ["ARCHIPELAGO", "A group or chain of islands"], ["PENINSULA", "Land almost surrounded by water"], ["EQUATOR", "Imaginary line dividing north and south"], ["GLACIER", "A slow-moving river of ice"], ["VOLCANO", "A mountain that can erupt lava"], ["MONSOON", "Seasonal winds bringing heavy rain"], ["TUNDRA", "A cold, treeless biome"], ["SAVANNA", "A tropical grassland with scattered trees"], ["LAGOON", "A shallow body of water near the coast"], ["CANYON", "A deep valley with steep sides"], ["TIBET", "A high plateau in Central Asia"], ["ANDES", "A long mountain range in South America"],
    ["COLISEUM", "Ancient Roman amphitheater in the heart of Rome"], ["ACROPOLIS", "Ancient hilltop citadel overlooking Athens"], ["PETRA", "Jordanian city famous for buildings carved in rose-red rock"], ["MACHU", "First word in the name of Peru's famous Inca citadel"], ["LOUVRE", "Paris museum home to the Mona Lisa"], ["ANGKOR", "Cambodian temple complex including Wat ___"], ["SPHINX", "Ancient Egyptian statue with a lion's body and human head"], ["AZTEC", "Mesoamerican civilization centered in the Valley of Mexico"], ["INCA", "Andean empire whose capital was Cusco"], ["MOAI", "Large stone statues on Easter Island"], ["TERRACOTTA", "Chinese army of life-size clay warriors"], ["BIRYANI", "Spiced rice dish popular across South Asia"], ["CEVICHE", "Latin American dish of citrus-marinated seafood"], ["TAGINE", "North African stew named after its clay cooking pot"], ["KIMCHI", "Korean fermented cabbage dish"], ["GELATO", "Italian-style frozen dessert"],
  ],
];

function shuffle(items) { const out = [...items]; for (let i = out.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); [out[i], out[j]] = [out[j], out[i]]; } return out; }
function getMainWordPool() {
  return [...new Map(WORD_BANKS.flat().map(([word, clue]) => [word.toUpperCase(), { word: word.toUpperCase(), clue }])).values()]
    .filter(entry => /^[A-Z]{3,12}$/.test(entry.word));
}
function wordCells(entry) {
  return [...entry.word].map((letter, offset) => ({ row: entry.row + (entry.direction === "down" ? offset : 0), col: entry.col + (entry.direction === "across" ? offset : 0), letter, direction: entry.direction, offset }));
}
function validPlacement(candidate, placed) {
  const occupied = new Map(placed.flatMap(e => wordCells(e).map(cell => [`${cell.row},${cell.col}`, cell])));
  const cells = wordCells(candidate); let crossings = 0;
  for (const cell of cells) {
    const old = occupied.get(`${cell.row},${cell.col}`);
    if (old) { if (old.letter !== cell.letter || old.direction === cell.direction) return false; crossings++; }
    const neighbors = candidate.direction === "across" ? [[cell.row - 1, cell.col], [cell.row + 1, cell.col]] : [[cell.row, cell.col - 1], [cell.row, cell.col + 1]];
    if (neighbors.some(([r, c]) => occupied.has(`${r},${c}`) && !old)) return false;
  }
  const first = cells[0], last = cells[cells.length - 1];
  const before = candidate.direction === "across" ? `${first.row},${first.col - 1}` : `${first.row - 1},${first.col}`;
  const after = candidate.direction === "across" ? `${last.row},${last.col + 1}` : `${last.row + 1},${last.col}`;
  return crossings > 0 && !occupied.has(before) && !occupied.has(after);
}
function placementCandidates(entry, placed) {
  const occupied = new Map(placed.flatMap(e => wordCells(e).map(cell => [`${cell.row},${cell.col}`, cell])));
  const result = [];
  for (let wi = 0; wi < entry.word.length; wi++) for (const cell of occupied.values()) {
    if (cell.letter !== entry.word[wi] || cell.direction === entry.direction) continue;
    const row = cell.row - (entry.direction === "down" ? wi : 0), col = cell.col - (entry.direction === "across" ? wi : 0);
    const candidate = { ...entry, row, col };
    if (validPlacement(candidate, placed)) result.push(candidate);
  }
  return shuffle(result);
}
function arrangeWords(words) {
  for (let attempt = 0; attempt < 60; attempt++) {
    const order = shuffle(words); const placed = [{ ...order[0], row: 0, col: 0, direction: "across" }];
    function extend(index) {
      if (index >= order.length) return placed;
      for (const direction of ["down", "across"]) {
        const options = placementCandidates({ ...order[index], direction }, placed);
        for (const candidate of options) { placed.push(candidate); if (extend(index + 1)) return placed; placed.pop(); }
      }
      return null;
    }
    const result = extend(1);
    if (result) {
      const allCells = result.flatMap(wordCells), minRow = Math.min(...allCells.map(cell => cell.row)), minCol = Math.min(...allCells.map(cell => cell.col));
      return result.map(e => ({ word: e.word, clue: e.clue, row: e.row - minRow, col: e.col - minCol, direction: e.direction }));
    }
  }
  return null;
}
function generateLevel(levelIndex, aiEntries = [], timeLimitSeconds = LEVEL_TIMES[levelIndex], excludedWords = []) {
  const excluded = new Set(excludedWords.map(word => String(word).toUpperCase()));
  const source = [...new Map([...aiEntries.map(({ word, clue, category }) => [word, `${category}: ${clue}`]), ...(WORD_BANKS[levelIndex] || [])].map(([word, clue]) => [word.toUpperCase(), { word: word.toUpperCase(), clue }])).values()].filter(entry => /^[A-Z]{3,12}$/.test(entry.word) && !excluded.has(entry.word));
  const targetSize = Math.min(Math.max(1, Number(wordsPerLevel) || 1), source.length);
  if (targetSize === 0) throw new Error("No crossword words are available for this level.");
  for (let attempt = 0; attempt < 50; attempt++) {
    const words = shuffle(source).slice(0, targetSize);
    const entries = arrangeWords(words); if (entries) return { timeLimitSeconds, entries };
  }
  // If the configured grid size cannot be arranged from a smaller pool, try
  // progressively smaller crosswords before using the final safe fallback.
  for (let size = targetSize - 1; size >= 2; size--) {
    for (let attempt = 0; attempt < 50; attempt++) {
      const entries = arrangeWords(shuffle(source).slice(0, size));
      if (entries) return { timeLimitSeconds, entries };
    }
  }
  const safe = [
    { word: "ASIA", clue: "Geography: Earth's largest continent", row: 0, col: 0, direction: "across" },
    { word: "SAGO", clue: "Food: Starch used in pearls for desserts", row: 0, col: 1, direction: "down" },
    { word: "GAS", clue: "Geography: State of water vapor in the air", row: 0, col: 2, direction: "across" },
  ];
  const unseenSafe = safe.filter(entry => !excluded.has(entry.word));
  if (unseenSafe.length) return { timeLimitSeconds, entries: unseenSafe.slice(0, targetSize) };
  throw new Error("No unseen crossword words are available for this level.");
}

module.exports = { LEVEL_TIMES, generateLevel, shuffle, CrosswordAi, WORD_BANKS, getMainWordPool };
