/**
 * WAC World Puzzle uploader
 * - No Gemini / no AI generation.
 * - Uses the built-in curated 300-puzzle catalogue below.
 * - Gets a matching photo from Pexels and stores the puzzles in Upstash Redis.
 *
 * Install:
 *   npm install dotenv @upstash/redis
 *
 * .env:
 *   UPSTASH_REDIS_REST_URL=...
 *   UPSTASH_REDIS_REST_TOKEN=...
 *   PEXELS_API_KEY=...
 *
 * Run:
 *   node upload-world-puzzles.js          # upload up to 10 new puzzles
 *   node upload-world-puzzles.js 30       # attempt all 300 (Pexels quota permitting)
 */

require("dotenv").config();

const { Redis } = require("@upstash/redis");

const redis = new Redis({
  url: process.env.UPSTASH_REDIS_REST_URL,
  token: process.env.UPSTASH_REDIS_REST_TOKEN,
});

const POOL_KEY = "wac:worldpuzzle:puzzle-pool:v1";
const BATCH_SIZE = 10;
const DELAY_BETWEEN_REQUESTS_MS = 350;

const CATALOGUE = [
  {
    "country": "Botswana",
    "category": "Nature",
    "title": "The Okavango Delta",
    "fact": "This inland delta spreads into the Kalahari and creates seasonal wetlands that support abundant wildlife.",
    "url": ""
  },
  {
    "country": "Brazil",
    "category": "Nature",
    "title": "The Amazon Rainforest",
    "fact": "The Amazon is the world's largest tropical rainforest and contains an extraordinary diversity of plants and animals.",
    "url": ""
  },
  {
    "country": "Canada",
    "category": "Nature",
    "title": "The Canadian Rockies",
    "fact": "These mountain ranges contain glaciers, alpine lakes and habitats for animals such as elk and grizzly bears.",
    "url": ""
  },
  {
    "country": "Chile",
    "category": "Nature",
    "title": "Torres del Paine National Park",
    "fact": "The park is known for dramatic granite peaks, glaciers, lakes and Patagonian steppe.",
    "url": ""
  },
  {
    "country": "China",
    "category": "Nature",
    "title": "Zhangjiajie National Forest Park",
    "fact": "Tall sandstone pillars rise from forested valleys and helped inspire the floating-mountain scenery in the film Avatar.",
    "url": ""
  },
  {
    "country": "Costa Rica",
    "category": "Nature",
    "title": "Monteverde Cloud Forest",
    "fact": "Moist air creates persistent cloud and mist that support orchids, mosses, birds and other specialised life.",
    "url": ""
  },
  {
    "country": "Ecuador",
    "category": "Nature",
    "title": "The Galápagos Islands",
    "fact": "The islands' isolated ecosystems helped Charles Darwin develop ideas that contributed to his theory of evolution.",
    "url": ""
  },
  {
    "country": "Finland",
    "category": "Nature",
    "title": "Lake Saimaa",
    "fact": "Finland's largest lake system contains a rare freshwater ringed seal found nowhere else in the wild.",
    "url": ""
  },
  {
    "country": "Iceland",
    "category": "Nature",
    "title": "Jökulsárlón Glacier Lagoon",
    "fact": "Icebergs break from Breiðamerkurjökull glacier and drift through this lagoon toward the Atlantic.",
    "url": ""
  },
  {
    "country": "India",
    "category": "Nature",
    "title": "The Sundarbans Mangroves",
    "fact": "The Sundarbans form the world's largest mangrove forest and provide habitat for the Bengal tiger.",
    "url": ""
  },
  {
    "country": "Indonesia",
    "category": "Nature",
    "title": "Komodo National Park",
    "fact": "The park protects Komodo dragons and a rich mix of marine and island habitats.",
    "url": ""
  },
  {
    "country": "Japan",
    "category": "Nature",
    "title": "Arashiyama Bamboo Grove",
    "fact": "A path through towering bamboo creates one of Kyoto's best-known natural landscapes.",
    "url": ""
  },
  {
    "country": "Kenya",
    "category": "Nature",
    "title": "Maasai Mara",
    "fact": "The reserve is famous for its savanna wildlife and the seasonal migration of wildebeest and zebras.",
    "url": ""
  },
  {
    "country": "Madagascar",
    "category": "Nature",
    "title": "Avenue of the Baobabs",
    "fact": "Large baobab trees line a dirt road in western Madagascar and are an iconic feature of the region.",
    "url": ""
  },
  {
    "country": "Malaysia",
    "category": "Nature",
    "title": "Kinabalu Park",
    "fact": "Mount Kinabalu rises above Borneo's forests and the park protects exceptional plant diversity.",
    "url": ""
  },
  {
    "country": "Mexico",
    "category": "Nature",
    "title": "Cenotes of the Yucatán",
    "fact": "These natural sinkholes expose groundwater and were important water sources in the limestone peninsula.",
    "url": ""
  },
  {
    "country": "Mongolia",
    "category": "Nature",
    "title": "Gobi Desert",
    "fact": "The Gobi includes gravel plains, rocky mountains and rare desert wildlife rather than only sand dunes.",
    "url": ""
  },
  {
    "country": "Namibia",
    "category": "Nature",
    "title": "Deadvlei",
    "fact": "Ancient dark camel-thorn trees stand on a pale clay pan surrounded by towering red dunes.",
    "url": ""
  },
  {
    "country": "Nepal",
    "category": "Nature",
    "title": "Sagarmatha National Park",
    "fact": "The park includes Mount Everest and protects high Himalayan ecosystems and Sherpa cultural landscapes.",
    "url": ""
  },
  {
    "country": "New Zealand",
    "category": "Nature",
    "title": "Milford Sound",
    "fact": "This glacial fiord is framed by steep cliffs, waterfalls and temperate rainforest.",
    "url": ""
  },
  {
    "country": "Norway",
    "category": "Nature",
    "title": "Geirangerfjord",
    "fact": "The deep fjord is bordered by steep mountains and well-known waterfalls such as the Seven Sisters.",
    "url": ""
  },
  {
    "country": "Peru",
    "category": "Nature",
    "title": "Manu National Park",
    "fact": "The park spans Andean highlands and Amazonian lowlands, creating habitats for remarkable biodiversity.",
    "url": ""
  },
  {
    "country": "Philippines",
    "category": "Nature",
    "title": "Chocolate Hills",
    "fact": "Hundreds of rounded limestone hills turn brown in the dry season, giving the landscape its name.",
    "url": ""
  },
  {
    "country": "Poland",
    "category": "Nature",
    "title": "Białowieża Forest",
    "fact": "This ancient woodland is one of Europe's last major remnants of primeval lowland forest and shelters European bison.",
    "url": ""
  },
  {
    "country": "Portugal",
    "category": "Nature",
    "title": "Laurisilva of Madeira",
    "fact": "This ancient laurel forest is a surviving example of a once widespread subtropical forest type.",
    "url": ""
  },
  {
    "country": "Rwanda",
    "category": "Nature",
    "title": "Volcanoes National Park",
    "fact": "The park protects mountain gorillas in the Virunga volcanic range.",
    "url": ""
  },
  {
    "country": "South Africa",
    "category": "Nature",
    "title": "Table Mountain National Park",
    "fact": "The mountain's fynbos vegetation is part of the exceptionally diverse Cape Floristic Region.",
    "url": ""
  },
  {
    "country": "South Korea",
    "category": "Nature",
    "title": "Hallasan",
    "fact": "This shield volcano forms Jeju Island's highest point and contains varied ecosystems along its slopes.",
    "url": ""
  },
  {
    "country": "Sri Lanka",
    "category": "Nature",
    "title": "Sinharaja Forest Reserve",
    "fact": "This tropical rainforest is an important refuge for endemic birds, plants and other wildlife.",
    "url": ""
  },
  {
    "country": "Tanzania",
    "category": "Nature",
    "title": "Serengeti National Park",
    "fact": "The Serengeti's grasslands support large herds of migrating wildebeest, zebras and gazelles.",
    "url": ""
  },
  {
    "country": "Thailand",
    "category": "Nature",
    "title": "Khao Sok National Park",
    "fact": "Ancient rainforest, limestone cliffs and Cheow Lan Lake define this southern Thai park.",
    "url": ""
  },
  {
    "country": "Turkey",
    "category": "Nature",
    "title": "Pamukkale",
    "fact": "Mineral-rich thermal waters have deposited white travertine terraces down the hillside.",
    "url": ""
  },
  {
    "country": "Uganda",
    "category": "Nature",
    "title": "Bwindi Impenetrable Forest",
    "fact": "This montane rainforest is a major refuge for endangered mountain gorillas.",
    "url": ""
  },
  {
    "country": "United States",
    "category": "Nature",
    "title": "Grand Canyon",
    "fact": "The Colorado River has carved a vast canyon through layered rock over millions of years.",
    "url": ""
  },
  {
    "country": "Australia",
    "category": "Nature",
    "title": "Great Barrier Reef",
    "fact": "The reef is the world's largest coral reef system and supports an immense range of marine life.",
    "url": ""
  },
  {
    "country": "Argentina",
    "category": "Nature",
    "title": "Iguazú Falls",
    "fact": "The Iguazú River plunges over a broad series of waterfalls surrounded by subtropical rainforest.",
    "url": ""
  },
  {
    "country": "Austria",
    "category": "Nature",
    "title": "Hohe Tauern National Park",
    "fact": "Austria's largest national park protects high Alpine peaks, glaciers and mountain habitats.",
    "url": ""
  },
  {
    "country": "Bhutan",
    "category": "Nature",
    "title": "Phobjikha Valley",
    "fact": "This glacial valley is a wintering ground for endangered black-necked cranes.",
    "url": ""
  },
  {
    "country": "Cambodia",
    "category": "Nature",
    "title": "Tonlé Sap",
    "fact": "The lake expands dramatically during the monsoon and supports floating villages and productive fisheries.",
    "url": ""
  },
  {
    "country": "Colombia",
    "category": "Nature",
    "title": "Cocora Valley",
    "fact": "The valley is known for wax palms, Colombia's national tree, rising above green Andean slopes.",
    "url": ""
  },
  {
    "country": "Democratic Republic of the Congo",
    "category": "Nature",
    "title": "Virunga National Park",
    "fact": "Virunga contains active volcanic landscapes and habitats for mountain gorillas.",
    "url": ""
  },
  {
    "country": "France",
    "category": "Nature",
    "title": "Camargue",
    "fact": "This Rhône delta is known for wetlands, salt flats, flamingos and free-roaming white horses.",
    "url": ""
  },
  {
    "country": "Germany",
    "category": "Nature",
    "title": "Black Forest",
    "fact": "The forested uplands of southwestern Germany are known for wooded valleys, rivers and traditional villages.",
    "url": ""
  },
  {
    "country": "Greece",
    "category": "Nature",
    "title": "Samaria Gorge",
    "fact": "This long gorge cuts through the White Mountains of Crete and provides habitat for the Cretan wild goat.",
    "url": ""
  },
  {
    "country": "Ireland",
    "category": "Nature",
    "title": "Cliffs of Moher",
    "fact": "The cliffs rise above the Atlantic and provide nesting habitat for many seabirds.",
    "url": ""
  },
  {
    "country": "Italy",
    "category": "Nature",
    "title": "Dolomites",
    "fact": "The pale limestone peaks are renowned for dramatic cliffs, alpine meadows and distinctive geology.",
    "url": ""
  },
  {
    "country": "Jordan",
    "category": "Nature",
    "title": "Wadi Rum",
    "fact": "Wind-shaped sandstone mountains and desert valleys form a striking protected landscape.",
    "url": ""
  },
  {
    "country": "Laos",
    "category": "Nature",
    "title": "Kuang Si Falls",
    "fact": "Turquoise pools and cascading limestone waterfalls are a popular natural feature near Luang Prabang.",
    "url": ""
  },
  {
    "country": "Morocco",
    "category": "Nature",
    "title": "Toubkal National Park",
    "fact": "The park protects North Africa's highest mountain and surrounding High Atlas landscapes.",
    "url": ""
  },
  {
    "country": "Switzerland",
    "category": "Nature",
    "title": "Aletsch Glacier",
    "fact": "The Great Aletsch Glacier is the largest glacier in the Alps and flows through a high mountain valley.",
    "url": ""
  },
  {
    "country": "France",
    "category": "Landmarks",
    "title": "Eiffel Tower",
    "fact": "Built for the 1889 World's Fair, the tower became one of the most recognisable symbols of Paris.",
    "url": ""
  },
  {
    "country": "India",
    "category": "Landmarks",
    "title": "Taj Mahal",
    "fact": "Mughal emperor Shah Jahan commissioned this white-marble mausoleum in memory of Mumtaz Mahal.",
    "url": ""
  },
  {
    "country": "China",
    "category": "Landmarks",
    "title": "Great Wall of China",
    "fact": "Different Chinese states built and connected defensive walls over many centuries; the surviving sections vary by era.",
    "url": ""
  },
  {
    "country": "Egypt",
    "category": "Landmarks",
    "title": "Great Pyramid of Giza",
    "fact": "Built for Pharaoh Khufu, it is the only surviving wonder of the ancient world's traditional Seven Wonders.",
    "url": ""
  },
  {
    "country": "Jordan",
    "category": "Landmarks",
    "title": "Petra",
    "fact": "The Nabataeans carved monumental tombs and buildings into rose-coloured rock at this ancient trading city.",
    "url": ""
  },
  {
    "country": "Italy",
    "category": "Landmarks",
    "title": "Colosseum",
    "fact": "The ancient Roman amphitheatre hosted public spectacles and remains a major monument of imperial Rome.",
    "url": ""
  },
  {
    "country": "United States",
    "category": "Landmarks",
    "title": "Statue of Liberty",
    "fact": "France gifted the statue to the United States, and it was dedicated in New York Harbor in 1886.",
    "url": ""
  },
  {
    "country": "Brazil",
    "category": "Landmarks",
    "title": "Christ the Redeemer",
    "fact": "The Art Deco statue overlooks Rio de Janeiro from the summit of Mount Corcovado.",
    "url": ""
  },
  {
    "country": "Peru",
    "category": "Landmarks",
    "title": "Machu Picchu",
    "fact": "The Inca citadel sits high in the Andes and is celebrated for its stonework and mountain setting.",
    "url": ""
  },
  {
    "country": "United Kingdom",
    "category": "Landmarks",
    "title": "Stonehenge",
    "fact": "This prehistoric stone circle was built in stages on Salisbury Plain over many centuries.",
    "url": ""
  },
  {
    "country": "Cambodia",
    "category": "Landmarks",
    "title": "Angkor Wat",
    "fact": "The vast temple complex was built in the Khmer Empire and is dedicated originally to the Hindu god Vishnu.",
    "url": ""
  },
  {
    "country": "Mexico",
    "category": "Landmarks",
    "title": "Chichén Itzá",
    "fact": "The Maya city includes El Castillo, a stepped pyramid associated with the feathered-serpent deity Kukulkan.",
    "url": ""
  },
  {
    "country": "Greece",
    "category": "Landmarks",
    "title": "Acropolis of Athens",
    "fact": "The rocky citadel includes the Parthenon and other monuments of ancient classical Athens.",
    "url": ""
  },
  {
    "country": "Australia",
    "category": "Landmarks",
    "title": "Sydney Opera House",
    "fact": "Its sail-like roof forms were designed by Jørn Utzon and the building opened in 1973.",
    "url": ""
  },
  {
    "country": "Russia",
    "category": "Landmarks",
    "title": "Saint Basil's Cathedral",
    "fact": "The colourful onion-domed church on Moscow's Red Square was completed in the sixteenth century.",
    "url": ""
  },
  {
    "country": "Spain",
    "category": "Landmarks",
    "title": "Sagrada Família",
    "fact": "Antoni Gaudí's basilica in Barcelona remains an evolving architectural work begun in 1882.",
    "url": ""
  },
  {
    "country": "Turkey",
    "category": "Landmarks",
    "title": "Hagia Sophia",
    "fact": "The Istanbul monument has served as a Byzantine cathedral, Ottoman mosque, museum and mosque again.",
    "url": ""
  },
  {
    "country": "Japan",
    "category": "Landmarks",
    "title": "Mount Fuji",
    "fact": "Japan's highest mountain is an active stratovolcano and a celebrated subject in art and pilgrimage.",
    "url": ""
  },
  {
    "country": "United Arab Emirates",
    "category": "Landmarks",
    "title": "Burj Khalifa",
    "fact": "The Dubai skyscraper opened in 2010 and is the world's tallest building.",
    "url": ""
  },
  {
    "country": "Chile",
    "category": "Landmarks",
    "title": "Moai of Rapa Nui",
    "fact": "The island's monumental stone figures were carved by the Rapa Nui people, mostly between the thirteenth and sixteenth centuries.",
    "url": ""
  },
  {
    "country": "Zimbabwe",
    "category": "Landmarks",
    "title": "Great Zimbabwe",
    "fact": "The medieval stone city was a major centre of trade and political power in southern Africa.",
    "url": ""
  },
  {
    "country": "Mali",
    "category": "Landmarks",
    "title": "Great Mosque of Djenné",
    "fact": "The monumental earthen mosque is rebuilt and maintained through a community plastering tradition.",
    "url": ""
  },
  {
    "country": "Iran",
    "category": "Landmarks",
    "title": "Persepolis",
    "fact": "The ceremonial capital of the Achaemenid Empire contains monumental stairways, reliefs and palace remains.",
    "url": ""
  },
  {
    "country": "Cambodia",
    "category": "Landmarks",
    "title": "Bayon Temple",
    "fact": "The central temple of Angkor Thom is famous for its towers carved with serene stone faces.",
    "url": ""
  },
  {
    "country": "France",
    "category": "Landmarks",
    "title": "Mont-Saint-Michel",
    "fact": "The tidal island is crowned by a medieval abbey and linked to the mainland by a causeway.",
    "url": ""
  },
  {
    "country": "Germany",
    "category": "Landmarks",
    "title": "Brandenburg Gate",
    "fact": "The neoclassical Berlin monument became a symbol of German division and reunification.",
    "url": ""
  },
  {
    "country": "Netherlands",
    "category": "Landmarks",
    "title": "Kinderdijk Windmills",
    "fact": "The historic windmills formed part of a water-management system that helped drain low-lying land.",
    "url": ""
  },
  {
    "country": "Portugal",
    "category": "Landmarks",
    "title": "Belém Tower",
    "fact": "The sixteenth-century Lisbon fortification guarded the entrance to the Tagus River and commemorated maritime expansion.",
    "url": ""
  },
  {
    "country": "South Korea",
    "category": "Landmarks",
    "title": "Gyeongbokgung Palace",
    "fact": "Built in the Joseon dynasty, the Seoul palace served as a principal royal residence.",
    "url": ""
  },
  {
    "country": "Sri Lanka",
    "category": "Landmarks",
    "title": "Sigiriya",
    "fact": "The ancient rock fortress rises above the surrounding plain and contains gardens and frescoes.",
    "url": ""
  },
  {
    "country": "Tanzania",
    "category": "Landmarks",
    "title": "Mount Kilimanjaro",
    "fact": "Africa's highest mountain is a dormant volcanic massif with several ecological zones.",
    "url": ""
  },
  {
    "country": "Ethiopia",
    "category": "Landmarks",
    "title": "Rock-Hewn Churches of Lalibela",
    "fact": "Medieval churches were carved directly into rock and remain important pilgrimage sites.",
    "url": ""
  },
  {
    "country": "Iraq",
    "category": "Landmarks",
    "title": "Ziggurat of Ur",
    "fact": "The restored mud-brick structure was part of an ancient Sumerian temple complex.",
    "url": ""
  },
  {
    "country": "Lebanon",
    "category": "Landmarks",
    "title": "Baalbek Roman Ruins",
    "fact": "The site contains monumental Roman temples, including the exceptionally large Temple of Jupiter.",
    "url": ""
  },
  {
    "country": "Myanmar",
    "category": "Landmarks",
    "title": "Shwedagon Pagoda",
    "fact": "The gilded stupa in Yangon is one of Myanmar's most revered Buddhist sites.",
    "url": ""
  },
  {
    "country": "Nepal",
    "category": "Landmarks",
    "title": "Boudhanath Stupa",
    "fact": "The great Buddhist stupa in Kathmandu is an important centre of Tibetan Buddhist practice.",
    "url": ""
  },
  {
    "country": "Oman",
    "category": "Landmarks",
    "title": "Bahla Fort",
    "fact": "The mud-brick fort is part of a historic oasis settlement and a UNESCO World Heritage site.",
    "url": ""
  },
  {
    "country": "Poland",
    "category": "Landmarks",
    "title": "Wawel Castle",
    "fact": "The Kraków complex was a residence of Polish kings and includes Renaissance and Gothic elements.",
    "url": ""
  },
  {
    "country": "Romania",
    "category": "Landmarks",
    "title": "Bran Castle",
    "fact": "The Transylvanian castle is popularly linked with Dracula, though that association is largely literary and touristic.",
    "url": ""
  },
  {
    "country": "Saudi Arabia",
    "category": "Landmarks",
    "title": "Hegra",
    "fact": "The Nabataean site contains monumental rock-cut tombs in the desert of AlUla.",
    "url": ""
  },
  {
    "country": "Singapore",
    "category": "Landmarks",
    "title": "Merlion Park",
    "fact": "The Merlion statue combines a lion head and fish body as a symbol associated with Singapore.",
    "url": ""
  },
  {
    "country": "Sweden",
    "category": "Landmarks",
    "title": "Vasa Museum",
    "fact": "The museum houses the remarkably preserved seventeenth-century warship Vasa, which sank on its maiden voyage.",
    "url": ""
  },
  {
    "country": "Thailand",
    "category": "Landmarks",
    "title": "Wat Arun",
    "fact": "The Temple of Dawn on the Chao Phraya River is known for its decorated central prang.",
    "url": ""
  },
  {
    "country": "Tunisia",
    "category": "Landmarks",
    "title": "Amphitheatre of El Jem",
    "fact": "The enormous Roman amphitheatre is among the best-preserved of its kind in North Africa.",
    "url": ""
  },
  {
    "country": "Ukraine",
    "category": "Landmarks",
    "title": "Saint Sophia Cathedral",
    "fact": "Kyiv's cathedral is known for its medieval mosaics and frescoes.",
    "url": ""
  },
  {
    "country": "Vietnam",
    "category": "Landmarks",
    "title": "Ha Long Bay",
    "fact": "Limestone karsts rise from the sea in this celebrated bay in northern Vietnam.",
    "url": ""
  },
  {
    "country": "Yemen",
    "category": "Landmarks",
    "title": "Old City of Sana'a",
    "fact": "The historic city is known for its distinctive multi-storey tower houses and decorated windows.",
    "url": ""
  },
  {
    "country": "Austria",
    "category": "Landmarks",
    "title": "Schönbrunn Palace",
    "fact": "The former Habsburg summer residence in Vienna is surrounded by formal gardens.",
    "url": ""
  },
  {
    "country": "Belgium",
    "category": "Landmarks",
    "title": "Atomium",
    "fact": "Built for the 1958 Brussels World's Fair, the structure represents an enlarged iron crystal.",
    "url": ""
  },
  {
    "country": "Mexico",
    "category": "Landmarks",
    "title": "Palace of Fine Arts",
    "fact": "Mexico City's cultural centre combines Art Nouveau and Art Deco architectural features.",
    "url": ""
  },
  {
    "country": "Japan",
    "category": "Food",
    "title": "Sushi",
    "fact": "Sushi combines vinegared rice with ingredients such as seafood, vegetables or egg; it has many regional forms.",
    "url": ""
  },
  {
    "country": "Italy",
    "category": "Food",
    "title": "Neapolitan Pizza",
    "fact": "Traditional Neapolitan pizza is known for a soft, airy crust and simple toppings such as tomato and mozzarella.",
    "url": ""
  },
  {
    "country": "India",
    "category": "Food",
    "title": "Masala Dosa",
    "fact": "This South Indian dish is a crisp fermented-rice-and-lentil crepe commonly filled with spiced potato.",
    "url": ""
  },
  {
    "country": "Mexico",
    "category": "Food",
    "title": "Tacos al Pastor",
    "fact": "The dish features marinated pork cooked on a vertical spit and commonly served with pineapple, onion and coriander.",
    "url": ""
  },
  {
    "country": "Thailand",
    "category": "Food",
    "title": "Pad Thai",
    "fact": "This stir-fried rice-noodle dish often includes egg, tofu or shrimp, tamarind and crushed peanuts.",
    "url": ""
  },
  {
    "country": "Vietnam",
    "category": "Food",
    "title": "Phở",
    "fact": "This noodle soup is commonly served with a fragrant broth, rice noodles, herbs and beef or chicken.",
    "url": ""
  },
  {
    "country": "France",
    "category": "Food",
    "title": "Croissant",
    "fact": "The buttery laminated pastry is made by folding dough with layers of butter before baking.",
    "url": ""
  },
  {
    "country": "Spain",
    "category": "Food",
    "title": "Paella Valenciana",
    "fact": "This rice dish from Valencia traditionally features ingredients such as rabbit, chicken, beans and saffron.",
    "url": ""
  },
  {
    "country": "Greece",
    "category": "Food",
    "title": "Moussaka",
    "fact": "A baked layered dish often combines aubergine, minced meat and a creamy béchamel topping.",
    "url": ""
  },
  {
    "country": "Turkey",
    "category": "Food",
    "title": "Baklava",
    "fact": "Thin pastry layers are filled with nuts and sweetened with syrup or honey.",
    "url": ""
  },
  {
    "country": "China",
    "category": "Food",
    "title": "Peking Duck",
    "fact": "The celebrated Beijing dish is known for crisp skin and is often served with thin pancakes and accompaniments.",
    "url": ""
  },
  {
    "country": "South Korea",
    "category": "Food",
    "title": "Kimchi",
    "fact": "Kimchi is a family of fermented vegetable dishes, commonly made with napa cabbage or radish and seasoned with chilli.",
    "url": ""
  },
  {
    "country": "Indonesia",
    "category": "Food",
    "title": "Nasi Goreng",
    "fact": "This Indonesian fried rice is often seasoned with sweet soy sauce and served with egg or other toppings.",
    "url": ""
  },
  {
    "country": "Malaysia",
    "category": "Food",
    "title": "Nasi Lemak",
    "fact": "Coconut-milk rice is served with accompaniments such as sambal, anchovies, peanuts, cucumber and egg.",
    "url": ""
  },
  {
    "country": "Singapore",
    "category": "Food",
    "title": "Chilli Crab",
    "fact": "The local seafood dish features crab cooked in a sweet, savoury and spicy tomato-based sauce.",
    "url": ""
  },
  {
    "country": "Sri Lanka",
    "category": "Food",
    "title": "Kottu Roti",
    "fact": "Chopped flatbread is stir-fried with vegetables, spices and often egg or meat on a hot griddle.",
    "url": ""
  },
  {
    "country": "Nepal",
    "category": "Food",
    "title": "Momos",
    "fact": "These steamed or fried dumplings are commonly filled with vegetables or meat and served with dipping sauce.",
    "url": ""
  },
  {
    "country": "Pakistan",
    "category": "Food",
    "title": "Nihari",
    "fact": "This slow-cooked meat stew is traditionally flavoured with warming spices and often eaten with flatbread.",
    "url": ""
  },
  {
    "country": "Bangladesh",
    "category": "Food",
    "title": "Hilsa Curry",
    "fact": "Hilsa is a prized river fish often cooked with mustard-based sauces in Bengali cuisine.",
    "url": ""
  },
  {
    "country": "Afghanistan",
    "category": "Food",
    "title": "Kabuli Pulao",
    "fact": "The rice dish is often topped with carrots and raisins and served with lamb or other meat.",
    "url": ""
  },
  {
    "country": "Iran",
    "category": "Food",
    "title": "Fesenjan",
    "fact": "This rich Persian stew combines ground walnuts and pomegranate molasses, often with poultry.",
    "url": ""
  },
  {
    "country": "Lebanon",
    "category": "Food",
    "title": "Tabbouleh",
    "fact": "The fresh salad is built around parsley, with bulgur, tomato, mint, lemon and olive oil.",
    "url": ""
  },
  {
    "country": "Israel",
    "category": "Food",
    "title": "Shakshuka",
    "fact": "Eggs are gently cooked in a spiced tomato and pepper sauce, often served with bread.",
    "url": ""
  },
  {
    "country": "Ethiopia",
    "category": "Food",
    "title": "Injera",
    "fact": "This spongy sour flatbread is made from teff and serves as both a staple and an edible base for stews.",
    "url": ""
  },
  {
    "country": "Morocco",
    "category": "Food",
    "title": "Tagine",
    "fact": "The name refers to both a conical cooking vessel and slow-cooked dishes prepared in it.",
    "url": ""
  },
  {
    "country": "Nigeria",
    "category": "Food",
    "title": "Jollof Rice",
    "fact": "This West African rice dish is cooked in a seasoned tomato and pepper base, with regional variations.",
    "url": ""
  },
  {
    "country": "Ghana",
    "category": "Food",
    "title": "Fufu",
    "fact": "Pounded starchy foods such as cassava and plantain form a soft dough served with soups and stews.",
    "url": ""
  },
  {
    "country": "Senegal",
    "category": "Food",
    "title": "Thieboudienne",
    "fact": "Often regarded as Senegal's national dish, it combines fish, rice and vegetables in a seasoned sauce.",
    "url": ""
  },
  {
    "country": "South Africa",
    "category": "Food",
    "title": "Bobotie",
    "fact": "This baked dish layers spiced minced meat with an egg-based topping and is often served with yellow rice.",
    "url": ""
  },
  {
    "country": "Kenya",
    "category": "Food",
    "title": "Nyama Choma",
    "fact": "The Swahili phrase means grilled meat, commonly goat or beef, served with simple sides.",
    "url": ""
  },
  {
    "country": "Tanzania",
    "category": "Food",
    "title": "Zanzibar Pilau",
    "fact": "Spiced rice cooked with ingredients such as meat, cloves, cinnamon and cardamom is popular in Zanzibar.",
    "url": ""
  },
  {
    "country": "Egypt",
    "category": "Food",
    "title": "Koshari",
    "fact": "This filling street food combines rice, lentils and pasta with tomato sauce, chickpeas and crispy onions.",
    "url": ""
  },
  {
    "country": "Sudan",
    "category": "Food",
    "title": "Ful Medames",
    "fact": "Slow-cooked fava beans are seasoned with ingredients such as oil, lemon, garlic and cumin.",
    "url": ""
  },
  {
    "country": "United States",
    "category": "Food",
    "title": "New York Bagel",
    "fact": "The chewy ring-shaped bread is traditionally boiled before baking and is a staple of New York delis.",
    "url": ""
  },
  {
    "country": "Canada",
    "category": "Food",
    "title": "Poutine",
    "fact": "The Quebec dish combines fries, cheese curds and hot gravy.",
    "url": ""
  },
  {
    "country": "Brazil",
    "category": "Food",
    "title": "Feijoada",
    "fact": "This hearty stew of beans and meat is widely associated with Brazilian cuisine.",
    "url": ""
  },
  {
    "country": "Argentina",
    "category": "Food",
    "title": "Empanadas",
    "fact": "Baked or fried pastry pockets are filled with ingredients such as beef, cheese, corn or vegetables.",
    "url": ""
  },
  {
    "country": "Peru",
    "category": "Food",
    "title": "Ceviche",
    "fact": "Fresh fish is marinated in citrus juice and commonly mixed with onion, chilli and coriander.",
    "url": ""
  },
  {
    "country": "Chile",
    "category": "Food",
    "title": "Pastel de Choclo",
    "fact": "This baked dish layers a sweetcorn topping over a savoury filling that often includes beef, chicken and olives.",
    "url": ""
  },
  {
    "country": "Colombia",
    "category": "Food",
    "title": "Arepas",
    "fact": "These round corn cakes are cooked on a griddle or baked and may be split and filled.",
    "url": ""
  },
  {
    "country": "Venezuela",
    "category": "Food",
    "title": "Pabellón Criollo",
    "fact": "The national dish commonly combines shredded beef, black beans, rice and fried plantain.",
    "url": ""
  },
  {
    "country": "Cuba",
    "category": "Food",
    "title": "Ropa Vieja",
    "fact": "Shredded beef is simmered in a tomato-based sauce with peppers and onions.",
    "url": ""
  },
  {
    "country": "Jamaica",
    "category": "Food",
    "title": "Ackee and Saltfish",
    "fact": "This national dish pairs ackee fruit with salted cod and is often served for breakfast.",
    "url": ""
  },
  {
    "country": "Haiti",
    "category": "Food",
    "title": "Soup Joumou",
    "fact": "This pumpkin soup is traditionally eaten on January 1 to mark Haitian independence.",
    "url": ""
  },
  {
    "country": "United Kingdom",
    "category": "Food",
    "title": "Fish and Chips",
    "fact": "Battered fried fish with chips became a widely recognised British takeaway meal.",
    "url": ""
  },
  {
    "country": "Ireland",
    "category": "Food",
    "title": "Irish Stew",
    "fact": "The traditional stew is commonly made with lamb or mutton, potatoes, onions and sometimes carrots.",
    "url": ""
  },
  {
    "country": "Germany",
    "category": "Food",
    "title": "Pretzel",
    "fact": "The distinctive knotted bread is commonly boiled in an alkaline solution before baking.",
    "url": ""
  },
  {
    "country": "Austria",
    "category": "Food",
    "title": "Wiener Schnitzel",
    "fact": "The classic Viennese dish is a thin breaded and fried veal cutlet.",
    "url": ""
  },
  {
    "country": "Switzerland",
    "category": "Food",
    "title": "Cheese Fondue",
    "fact": "Melted cheese is kept warm in a shared pot and eaten by dipping pieces of bread.",
    "url": ""
  },
  {
    "country": "Australia",
    "category": "Food",
    "title": "Lamington",
    "fact": "This sponge cake is coated in chocolate icing and rolled in desiccated coconut.",
    "url": ""
  },
  {
    "country": "India",
    "category": "Architecture",
    "title": "Hawa Mahal",
    "fact": "The Jaipur palace facade has many small windows designed to allow royal women to observe street life unseen.",
    "url": ""
  },
  {
    "country": "Spain",
    "category": "Architecture",
    "title": "Alhambra",
    "fact": "The Granada palace-fortress is celebrated for intricate Islamic geometric decoration, courtyards and gardens.",
    "url": ""
  },
  {
    "country": "France",
    "category": "Architecture",
    "title": "Palace of Versailles",
    "fact": "The former royal residence is famous for its Hall of Mirrors and extensive formal gardens.",
    "url": ""
  },
  {
    "country": "Italy",
    "category": "Architecture",
    "title": "Florence Cathedral Dome",
    "fact": "Filippo Brunelleschi's innovative masonry dome became a landmark of Renaissance engineering.",
    "url": ""
  },
  {
    "country": "Turkey",
    "category": "Architecture",
    "title": "Blue Mosque",
    "fact": "Istanbul's Sultan Ahmed Mosque is known for its cascading domes and blue Iznik tile interiors.",
    "url": ""
  },
  {
    "country": "Iran",
    "category": "Architecture",
    "title": "Nasir al-Mulk Mosque",
    "fact": "The mosque's coloured glass windows cast vivid patterns of light across its interior.",
    "url": ""
  },
  {
    "country": "Morocco",
    "category": "Architecture",
    "title": "Ben Youssef Madrasa",
    "fact": "The historic Marrakesh school is decorated with carved stucco, cedar wood and geometric tilework.",
    "url": ""
  },
  {
    "country": "Uzbekistan",
    "category": "Architecture",
    "title": "Registan Square",
    "fact": "Samarkand's monumental ensemble of three madrasas is a celebrated example of Timurid-era architecture.",
    "url": ""
  },
  {
    "country": "China",
    "category": "Architecture",
    "title": "Forbidden City",
    "fact": "The Beijing palace complex served as the imperial residence of Chinese emperors for centuries.",
    "url": ""
  },
  {
    "country": "Japan",
    "category": "Architecture",
    "title": "Himeji Castle",
    "fact": "The brilliant white castle is a well-preserved example of Japanese feudal castle architecture.",
    "url": ""
  },
  {
    "country": "South Korea",
    "category": "Architecture",
    "title": "Changdeokgung Palace",
    "fact": "The Joseon palace is admired for its buildings arranged in harmony with the natural landscape.",
    "url": ""
  },
  {
    "country": "Thailand",
    "category": "Architecture",
    "title": "Grand Palace Bangkok",
    "fact": "The complex served as the official residence of Siamese kings and includes the Temple of the Emerald Buddha.",
    "url": ""
  },
  {
    "country": "Cambodia",
    "category": "Architecture",
    "title": "Banteay Srei",
    "fact": "The Khmer temple is famed for finely carved pink sandstone reliefs.",
    "url": ""
  },
  {
    "country": "Indonesia",
    "category": "Architecture",
    "title": "Borobudur",
    "fact": "The Buddhist monument is built as a series of terraces decorated with relief panels and stupas.",
    "url": ""
  },
  {
    "country": "Myanmar",
    "category": "Architecture",
    "title": "Ananda Temple",
    "fact": "The Bagan temple combines a cruciform plan with tall spires and four large standing Buddha images.",
    "url": ""
  },
  {
    "country": "Nepal",
    "category": "Architecture",
    "title": "Patan Durbar Square",
    "fact": "The historic square contains Newar palace buildings, courtyards and intricately carved temples.",
    "url": ""
  },
  {
    "country": "Sri Lanka",
    "category": "Architecture",
    "title": "Temple of the Tooth",
    "fact": "The Kandy temple complex enshrines a relic revered by Buddhists and includes traditional Kandyan architecture.",
    "url": ""
  },
  {
    "country": "Russia",
    "category": "Architecture",
    "title": "Saint Petersburg Winter Palace",
    "fact": "The Baroque palace was a principal residence of Russian emperors and now forms part of the Hermitage complex.",
    "url": ""
  },
  {
    "country": "Germany",
    "category": "Architecture",
    "title": "Cologne Cathedral",
    "fact": "The Gothic cathedral is known for its twin spires and extensive stained-glass windows.",
    "url": ""
  },
  {
    "country": "Czech Republic",
    "category": "Architecture",
    "title": "Prague Castle",
    "fact": "The large castle complex includes palaces, churches and St Vitus Cathedral overlooking the city.",
    "url": ""
  },
  {
    "country": "Hungary",
    "category": "Architecture",
    "title": "Hungarian Parliament Building",
    "fact": "The Budapest landmark combines Gothic Revival features with a prominent riverside dome.",
    "url": ""
  },
  {
    "country": "Romania",
    "category": "Architecture",
    "title": "Palace of the Parliament",
    "fact": "The Bucharest building is a monumental example of late twentieth-century state architecture.",
    "url": ""
  },
  {
    "country": "Portugal",
    "category": "Architecture",
    "title": "Pena Palace",
    "fact": "The Romanticist palace above Sintra combines vivid colours with eclectic architectural styles.",
    "url": ""
  },
  {
    "country": "United Kingdom",
    "category": "Architecture",
    "title": "Westminster Palace",
    "fact": "The Gothic Revival complex houses the UK Parliament and includes the Elizabeth Tower.",
    "url": ""
  },
  {
    "country": "Netherlands",
    "category": "Architecture",
    "title": "Rietveld Schröder House",
    "fact": "Designed by Gerrit Rietveld, the house uses flexible partitions and geometric forms associated with De Stijl.",
    "url": ""
  },
  {
    "country": "Finland",
    "category": "Architecture",
    "title": "Helsinki Central Library Oodi",
    "fact": "The contemporary library uses an expressive timber-and-glass design as a public civic space.",
    "url": ""
  },
  {
    "country": "Norway",
    "category": "Architecture",
    "title": "Oslo Opera House",
    "fact": "The building's sloping roof is designed as a public walkable surface beside the fjord.",
    "url": ""
  },
  {
    "country": "Denmark",
    "category": "Architecture",
    "title": "Grundtvig's Church",
    "fact": "The Copenhagen church is notable for its monumental expressionist brick architecture.",
    "url": ""
  },
  {
    "country": "Sweden",
    "category": "Architecture",
    "title": "Stockholm City Hall",
    "fact": "The building is known for its brick exterior and the Blue Hall, which hosts the Nobel banquet.",
    "url": ""
  },
  {
    "country": "Belgium",
    "category": "Architecture",
    "title": "Brussels Grand Place Guildhalls",
    "fact": "The square is surrounded by ornate historic guild buildings and the Gothic town hall.",
    "url": ""
  },
  {
    "country": "Austria",
    "category": "Architecture",
    "title": "Hundertwasserhaus",
    "fact": "The Vienna apartment building is known for irregular floors, colourful surfaces and planted terraces.",
    "url": ""
  },
  {
    "country": "Switzerland",
    "category": "Architecture",
    "title": "The Chapel Bridge",
    "fact": "Lucerne's covered wooden bridge includes a distinctive octagonal water tower and historic paintings.",
    "url": ""
  },
  {
    "country": "Mexico",
    "category": "Architecture",
    "title": "Palacio de Bellas Artes",
    "fact": "The Mexico City building blends Art Nouveau exterior elements with an Art Deco interior.",
    "url": ""
  },
  {
    "country": "Brazil",
    "category": "Architecture",
    "title": "Cathedral of Brasília",
    "fact": "Oscar Niemeyer's modernist cathedral is formed by curved concrete columns and a glass roof.",
    "url": ""
  },
  {
    "country": "United States",
    "category": "Architecture",
    "title": "Fallingwater",
    "fact": "Frank Lloyd Wright designed the house to extend over a waterfall in the Pennsylvania woodland.",
    "url": ""
  },
  {
    "country": "Canada",
    "category": "Architecture",
    "title": "Habitat 67",
    "fact": "Moshe Safdie's Montreal housing complex is assembled from interlocking prefabricated concrete modules.",
    "url": ""
  },
  {
    "country": "Australia",
    "category": "Architecture",
    "title": "Royal Exhibition Building",
    "fact": "The Melbourne building was constructed for international exhibitions and has a grand dome.",
    "url": ""
  },
  {
    "country": "New Zealand",
    "category": "Architecture",
    "title": "Te Papa Tongarewa",
    "fact": "The national museum in Wellington combines contemporary design with spaces for Māori and Pacific heritage.",
    "url": ""
  },
  {
    "country": "South Africa",
    "category": "Architecture",
    "title": "Mapungubwe Interpretation Centre",
    "fact": "The centre uses dry-stacked stone vaults and draws on local materials and landscape.",
    "url": ""
  },
  {
    "country": "Ghana",
    "category": "Architecture",
    "title": "Larabanga Mosque",
    "fact": "The historic mosque is a celebrated example of Sudano-Sahelian earthen architecture.",
    "url": ""
  },
  {
    "country": "Mali",
    "category": "Architecture",
    "title": "Tomb of Askia",
    "fact": "The pyramidal earthen structure in Gao is associated with the Songhai Empire.",
    "url": ""
  },
  {
    "country": "Senegal",
    "category": "Architecture",
    "title": "African Renaissance Monument",
    "fact": "The monumental bronze sculpture in Dakar depicts a family rising from a hillside.",
    "url": ""
  },
  {
    "country": "Qatar",
    "category": "Architecture",
    "title": "Museum of Islamic Art",
    "fact": "I. M. Pei's Doha museum uses geometric forms inspired by Islamic architecture.",
    "url": ""
  },
  {
    "country": "United Arab Emirates",
    "category": "Architecture",
    "title": "Louvre Abu Dhabi Dome",
    "fact": "The museum's dome creates a filtered 'rain of light' through layered geometric patterns.",
    "url": ""
  },
  {
    "country": "Saudi Arabia",
    "category": "Architecture",
    "title": "Kingdom Centre",
    "fact": "The Riyadh skyscraper is recognised by its distinctive inverted-arch opening near the top.",
    "url": ""
  },
  {
    "country": "Oman",
    "category": "Architecture",
    "title": "Royal Opera House Muscat",
    "fact": "The venue combines contemporary performance facilities with architectural references to Omani tradition.",
    "url": ""
  },
  {
    "country": "Iraq",
    "category": "Architecture",
    "title": "Abbasid Palace Baghdad",
    "fact": "The historic brick palace is an important surviving example of Abbasid-era architecture.",
    "url": ""
  },
  {
    "country": "Georgia",
    "category": "Architecture",
    "title": "Gergeti Trinity Church",
    "fact": "The stone church stands dramatically beneath Mount Kazbek in the Caucasus.",
    "url": ""
  },
  {
    "country": "Armenia",
    "category": "Architecture",
    "title": "Garni Temple",
    "fact": "The first-century Greco-Roman-style temple is a rare surviving pagan monument in Armenia.",
    "url": ""
  },
  {
    "country": "Azerbaijan",
    "category": "Architecture",
    "title": "Heydar Aliyev Center",
    "fact": "Zaha Hadid designed the Baku cultural centre with flowing, curving surfaces and minimal sharp angles.",
    "url": ""
  },
  {
    "country": "India",
    "category": "Culture",
    "title": "Diwali",
    "fact": "The festival of lights is celebrated by many communities and commonly symbolises the triumph of light over darkness.",
    "url": ""
  },
  {
    "country": "Japan",
    "category": "Culture",
    "title": "Hanami",
    "fact": "People gather to appreciate cherry blossoms, often sharing food beneath flowering trees.",
    "url": ""
  },
  {
    "country": "China",
    "category": "Culture",
    "title": "Mid-Autumn Festival",
    "fact": "Families gather to admire the full moon and share mooncakes during this harvest festival.",
    "url": ""
  },
  {
    "country": "South Korea",
    "category": "Culture",
    "title": "Chuseok",
    "fact": "The harvest festival brings families together for ancestral rituals, food and visits to hometowns.",
    "url": ""
  },
  {
    "country": "Thailand",
    "category": "Culture",
    "title": "Songkran",
    "fact": "The traditional Thai New Year is marked by water celebrations, family visits and temple activities.",
    "url": ""
  },
  {
    "country": "Myanmar",
    "category": "Culture",
    "title": "Thingyan",
    "fact": "The Burmese New Year festival is associated with water-splashing and acts of merit.",
    "url": ""
  },
  {
    "country": "Laos",
    "category": "Culture",
    "title": "Boun Pi Mai",
    "fact": "Lao New Year celebrations include water rituals, temple visits and community festivities.",
    "url": ""
  },
  {
    "country": "Cambodia",
    "category": "Culture",
    "title": "Khmer New Year",
    "fact": "The holiday marks the traditional new year with family gatherings, games and temple visits.",
    "url": ""
  },
  {
    "country": "Vietnam",
    "category": "Culture",
    "title": "Tết",
    "fact": "Vietnamese Lunar New Year is a major family holiday associated with ancestral remembrance and festive foods.",
    "url": ""
  },
  {
    "country": "Indonesia",
    "category": "Culture",
    "title": "Bali Nyepi",
    "fact": "The Balinese Day of Silence is observed with a day of quiet, fasting and restricted activity.",
    "url": ""
  },
  {
    "country": "Malaysia",
    "category": "Culture",
    "title": "Hari Raya Aidilfitri",
    "fact": "Muslims celebrate the end of Ramadan with prayers, family visits and shared meals.",
    "url": ""
  },
  {
    "country": "Singapore",
    "category": "Culture",
    "title": "Chinese New Year",
    "fact": "The lunar new year is celebrated with family reunions, festive decorations and traditions such as giving red packets.",
    "url": ""
  },
  {
    "country": "Philippines",
    "category": "Culture",
    "title": "Sinulog Festival",
    "fact": "The Cebu festival honours the Santo Niño with religious processions, music and dance.",
    "url": ""
  },
  {
    "country": "Nepal",
    "category": "Culture",
    "title": "Dashain",
    "fact": "This major Nepali festival celebrates the victory of good over evil and includes family gatherings.",
    "url": ""
  },
  {
    "country": "Bhutan",
    "category": "Culture",
    "title": "Paro Tshechu",
    "fact": "The annual religious festival features masked dances and displays of sacred Buddhist art.",
    "url": ""
  },
  {
    "country": "Sri Lanka",
    "category": "Culture",
    "title": "Esala Perahera",
    "fact": "The Kandy procession honours the Sacred Tooth Relic with dancers, drummers and decorated elephants.",
    "url": ""
  },
  {
    "country": "Pakistan",
    "category": "Culture",
    "title": "Basant",
    "fact": "The spring festival has been associated with kite flying, especially in Lahore; local rules and practices vary.",
    "url": ""
  },
  {
    "country": "Bangladesh",
    "category": "Culture",
    "title": "Pohela Boishakh",
    "fact": "The Bengali New Year is welcomed with colourful processions, music and traditional foods.",
    "url": ""
  },
  {
    "country": "Mongolia",
    "category": "Culture",
    "title": "Naadam",
    "fact": "The festival celebrates the 'three manly games': wrestling, horse racing and archery.",
    "url": ""
  },
  {
    "country": "Kazakhstan",
    "category": "Culture",
    "title": "Nauryz",
    "fact": "The spring equinox festival marks renewal and is celebrated with visits, music and traditional food.",
    "url": ""
  },
  {
    "country": "Uzbekistan",
    "category": "Culture",
    "title": "Navruz",
    "fact": "The spring festival is marked by community gatherings and the preparation of sumalak.",
    "url": ""
  },
  {
    "country": "Iran",
    "category": "Culture",
    "title": "Nowruz",
    "fact": "The Persian New Year begins at the spring equinox and is celebrated with family traditions and the Haft-Seen table.",
    "url": ""
  },
  {
    "country": "Turkey",
    "category": "Culture",
    "title": "Whirling Dervish Ceremony",
    "fact": "The Mevlevi Sema is a spiritual ceremony featuring music and a carefully structured whirling movement.",
    "url": ""
  },
  {
    "country": "Saudi Arabia",
    "category": "Culture",
    "title": "Ardah",
    "fact": "The traditional sword dance is performed by lines of men accompanied by poetry and drums.",
    "url": ""
  },
  {
    "country": "United Arab Emirates",
    "category": "Culture",
    "title": "Al Ayala",
    "fact": "This traditional performance uses rows of performers, rhythmic drums and poetry at celebrations.",
    "url": ""
  },
  {
    "country": "Morocco",
    "category": "Culture",
    "title": "Gnawa Music",
    "fact": "Gnawa music blends spiritual poetry, rhythmic percussion and the deep tones of the guembri lute.",
    "url": ""
  },
  {
    "country": "Ethiopia",
    "category": "Culture",
    "title": "Timkat",
    "fact": "The Ethiopian Orthodox celebration of Epiphany includes processions and the blessing of water.",
    "url": ""
  },
  {
    "country": "Ghana",
    "category": "Culture",
    "title": "Homowo",
    "fact": "The Ga harvest festival commemorates overcoming famine and includes traditional foods and community rituals.",
    "url": ""
  },
  {
    "country": "Nigeria",
    "category": "Culture",
    "title": "Durbar Festival",
    "fact": "The festival features elaborate horse processions and displays of traditional horsemanship in northern Nigeria.",
    "url": ""
  },
  {
    "country": "Kenya",
    "category": "Culture",
    "title": "Maasai Adumu",
    "fact": "The jumping dance is performed by Maasai warriors during communal celebrations.",
    "url": ""
  },
  {
    "country": "South Africa",
    "category": "Culture",
    "title": "Gumboot Dance",
    "fact": "The dance developed among mine workers and uses rhythmic boot slaps and stamping as percussion.",
    "url": ""
  },
  {
    "country": "Rwanda",
    "category": "Culture",
    "title": "Kwita Izina",
    "fact": "Rwanda's gorilla-naming ceremony celebrates conservation and the protection of mountain gorillas.",
    "url": ""
  },
  {
    "country": "Mexico",
    "category": "Culture",
    "title": "Día de los Muertos",
    "fact": "Families remember deceased loved ones with ofrendas, photographs, flowers and favourite foods.",
    "url": ""
  },
  {
    "country": "Guatemala",
    "category": "Culture",
    "title": "Giant Kite Festival",
    "fact": "In Sumpango and Santiago Sacatepéquez, colourful kites are flown around the Day of the Dead.",
    "url": ""
  },
  {
    "country": "Peru",
    "category": "Culture",
    "title": "Inti Raymi",
    "fact": "The Festival of the Sun in Cusco draws on Inca traditions and is staged around the winter solstice.",
    "url": ""
  },
  {
    "country": "Bolivia",
    "category": "Culture",
    "title": "Oruro Carnival",
    "fact": "The carnival combines elaborate dances, music and religious traditions, including the Diablada.",
    "url": ""
  },
  {
    "country": "Brazil",
    "category": "Culture",
    "title": "Carnival in Rio",
    "fact": "Rio's carnival is famous for samba-school parades, elaborate costumes and large street celebrations.",
    "url": ""
  },
  {
    "country": "Argentina",
    "category": "Culture",
    "title": "Tango",
    "fact": "Tango developed in the Río de la Plata region and combines music, dance and improvisation.",
    "url": ""
  },
  {
    "country": "Chile",
    "category": "Culture",
    "title": "Cueca",
    "fact": "The cueca is Chile's national dance and is traditionally performed with handkerchiefs.",
    "url": ""
  },
  {
    "country": "United States",
    "category": "Culture",
    "title": "Mardi Gras in New Orleans",
    "fact": "The celebration features parades, music, masked traditions and community krewes.",
    "url": ""
  },
  {
    "country": "Canada",
    "category": "Culture",
    "title": "Powwow",
    "fact": "Indigenous powwows bring communities together through dance, singing, regalia and social gatherings.",
    "url": ""
  },
  {
    "country": "Ireland",
    "category": "Culture",
    "title": "Traditional Irish Session",
    "fact": "Musicians gather informally in pubs or community spaces to play traditional tunes together.",
    "url": ""
  },
  {
    "country": "Spain",
    "category": "Culture",
    "title": "La Tomatina",
    "fact": "The annual festival in Buñol is known for a large, playful tomato-throwing event.",
    "url": ""
  },
  {
    "country": "France",
    "category": "Culture",
    "title": "Fête de la Musique",
    "fact": "The annual music celebration fills streets and public spaces with free performances.",
    "url": ""
  },
  {
    "country": "Germany",
    "category": "Culture",
    "title": "Oktoberfest",
    "fact": "Munich's famous folk festival features Bavarian food, music, rides and traditional clothing.",
    "url": ""
  },
  {
    "country": "Switzerland",
    "category": "Culture",
    "title": "Alphorn Tradition",
    "fact": "The long wooden alphorn is used in Alpine music and historically helped communication across valleys.",
    "url": ""
  },
  {
    "country": "Norway",
    "category": "Culture",
    "title": "Sámi National Day",
    "fact": "The day celebrates Sámi culture, language and identity across Sápmi.",
    "url": ""
  },
  {
    "country": "New Zealand",
    "category": "Culture",
    "title": "Māori Haka",
    "fact": "The haka is a group performance involving posture, movement and chanting, with different forms and purposes.",
    "url": ""
  },
  {
    "country": "Australia",
    "category": "Culture",
    "title": "Aboriginal Dot Painting",
    "fact": "Dot painting is one contemporary art practice used by some Aboriginal artists; styles and meanings vary by community.",
    "url": ""
  },
  {
    "country": "Fiji",
    "category": "Culture",
    "title": "Meke",
    "fact": "The traditional Fijian performance combines dance, chanting and storytelling.",
    "url": ""
  },
  {
    "country": "Botswana",
    "category": "Geography",
    "title": "Okavango Delta Inland Basin",
    "fact": "The Okavango is unusual because its river waters spread into an inland basin rather than reaching the sea.",
    "url": ""
  },
  {
    "country": "Brazil",
    "category": "Geography",
    "title": "Meeting of the Waters",
    "fact": "Near Manaus, the dark Rio Negro and sandy-coloured Solimões flow side by side for several kilometres before mixing.",
    "url": ""
  },
  {
    "country": "Canada",
    "category": "Geography",
    "title": "Bay of Fundy",
    "fact": "The bay is known for some of the world's highest tidal ranges, shaped by its funnel-like form and resonance.",
    "url": ""
  },
  {
    "country": "Chile",
    "category": "Geography",
    "title": "Atacama Desert",
    "fact": "The Atacama is one of the driest non-polar deserts on Earth, with some areas receiving very little rainfall.",
    "url": ""
  },
  {
    "country": "China",
    "category": "Geography",
    "title": "Three Gorges",
    "fact": "The Yangtze River cuts through three steep gorges in central China, creating a dramatic river landscape.",
    "url": ""
  },
  {
    "country": "Colombia",
    "category": "Geography",
    "title": "Cano Cristales",
    "fact": "The river is sometimes called the 'river of five colours' because aquatic plants colour its bed seasonally.",
    "url": ""
  },
  {
    "country": "Denmark",
    "category": "Geography",
    "title": "Wadden Sea",
    "fact": "This intertidal coastal region spans several countries and is important for migratory birds and marine life.",
    "url": ""
  },
  {
    "country": "Ecuador",
    "category": "Geography",
    "title": "Equator Line",
    "fact": "Ecuador takes its name from the equator, which crosses the country just north of Quito.",
    "url": ""
  },
  {
    "country": "Egypt",
    "category": "Geography",
    "title": "Nile River",
    "fact": "The Nile flows north through northeastern Africa and has supported settlement and agriculture for millennia.",
    "url": ""
  },
  {
    "country": "Ethiopia",
    "category": "Geography",
    "title": "Danakil Depression",
    "fact": "This low-lying region contains salt flats, volcanic features and some of the hottest recorded average conditions on Earth.",
    "url": ""
  },
  {
    "country": "Finland",
    "category": "Geography",
    "title": "Lakeland",
    "fact": "Finland's lake district contains thousands of lakes shaped by glacial processes.",
    "url": ""
  },
  {
    "country": "France",
    "category": "Geography",
    "title": "Loire Valley",
    "fact": "The Loire is France's longest river and its valley is known for fertile landscapes and historic châteaux.",
    "url": ""
  },
  {
    "country": "Germany",
    "category": "Geography",
    "title": "Rhine Gorge",
    "fact": "The Middle Rhine Valley is a narrow river corridor lined with castles, vineyards and historic towns.",
    "url": ""
  },
  {
    "country": "Greece",
    "category": "Geography",
    "title": "Cyclades",
    "fact": "The Cyclades are an Aegean island group arranged around the sacred island of Delos.",
    "url": ""
  },
  {
    "country": "Iceland",
    "category": "Geography",
    "title": "Thingvellir Rift Valley",
    "fact": "The landscape lies in a rift zone where the North American and Eurasian tectonic plates move apart.",
    "url": ""
  },
  {
    "country": "India",
    "category": "Geography",
    "title": "Thar Desert",
    "fact": "The Thar Desert stretches across northwestern India and southeastern Pakistan and includes dunes and scrubland.",
    "url": ""
  },
  {
    "country": "Indonesia",
    "category": "Geography",
    "title": "Ring of Fire",
    "fact": "Indonesia lies along active tectonic plate boundaries and has many volcanoes and frequent earthquakes.",
    "url": ""
  },
  {
    "country": "Japan",
    "category": "Geography",
    "title": "Japanese Archipelago",
    "fact": "Japan is an island arc formed along active tectonic boundaries in the Pacific region.",
    "url": ""
  },
  {
    "country": "Jordan",
    "category": "Geography",
    "title": "Dead Sea",
    "fact": "The Dead Sea lies in a deep continental depression and its highly saline water makes floating unusually easy.",
    "url": ""
  },
  {
    "country": "Kazakhstan",
    "category": "Geography",
    "title": "Caspian Sea Shore",
    "fact": "The Caspian is the world's largest inland body of water and is bordered by five countries.",
    "url": ""
  },
  {
    "country": "Kenya",
    "category": "Geography",
    "title": "Great Rift Valley",
    "fact": "The East African Rift is a vast zone where the Earth's crust is pulling apart, creating escarpments and lakes.",
    "url": ""
  },
  {
    "country": "Madagascar",
    "category": "Geography",
    "title": "Mozambique Channel",
    "fact": "The channel separates Madagascar from mainland Africa and contains important marine ecosystems.",
    "url": ""
  },
  {
    "country": "Mexico",
    "category": "Geography",
    "title": "Yucatán Peninsula",
    "fact": "Much of the peninsula is made of porous limestone, where groundwater flows through caves and sinkholes.",
    "url": ""
  },
  {
    "country": "Mongolia",
    "category": "Geography",
    "title": "Orkhon Valley",
    "fact": "The valley has been a centre of nomadic empires and contains important archaeological landscapes.",
    "url": ""
  },
  {
    "country": "Nepal",
    "category": "Geography",
    "title": "Himalayan Range",
    "fact": "The Himalayas formed through the collision of the Indian and Eurasian tectonic plates.",
    "url": ""
  },
  {
    "country": "Netherlands",
    "category": "Geography",
    "title": "Dutch Polders",
    "fact": "Polders are areas of reclaimed land protected by dikes and managed through drainage systems.",
    "url": ""
  },
  {
    "country": "New Zealand",
    "category": "Geography",
    "title": "Southern Alps",
    "fact": "The mountain range runs along the South Island and includes Aoraki / Mount Cook, the country's highest peak.",
    "url": ""
  },
  {
    "country": "Norway",
    "category": "Geography",
    "title": "Lofoten Islands",
    "fact": "The archipelago lies above the Arctic Circle and is known for steep mountains rising from the sea.",
    "url": ""
  },
  {
    "country": "Peru",
    "category": "Geography",
    "title": "Lake Titicaca",
    "fact": "The high-altitude lake lies in the Andes on the border of Peru and Bolivia.",
    "url": ""
  },
  {
    "country": "Philippines",
    "category": "Geography",
    "title": "Philippine Archipelago",
    "fact": "The country consists of more than seven thousand islands in the western Pacific.",
    "url": ""
  },
  {
    "country": "Poland",
    "category": "Geography",
    "title": "Masurian Lake District",
    "fact": "Glacial activity shaped this northeastern Polish region, leaving a landscape dotted with lakes.",
    "url": ""
  },
  {
    "country": "Portugal",
    "category": "Geography",
    "title": "Azores Archipelago",
    "fact": "The nine volcanic islands lie in the North Atlantic where tectonic plates meet.",
    "url": ""
  },
  {
    "country": "Russia",
    "category": "Geography",
    "title": "Lake Baikal",
    "fact": "Baikal is the world's deepest freshwater lake and contains many species found nowhere else.",
    "url": ""
  },
  {
    "country": "Saudi Arabia",
    "category": "Geography",
    "title": "Rub' al Khali",
    "fact": "The Empty Quarter is one of the largest continuous sand deserts in the world.",
    "url": ""
  },
  {
    "country": "South Africa",
    "category": "Geography",
    "title": "Cape of Good Hope",
    "fact": "The rocky headland lies on the Cape Peninsula; the nearby Cape Agulhas is Africa's southernmost point.",
    "url": ""
  },
  {
    "country": "South Korea",
    "category": "Geography",
    "title": "Korean Peninsula",
    "fact": "The peninsula extends south from northeastern Asia and is bordered by the Yellow Sea and Sea of Japan/East Sea.",
    "url": ""
  },
  {
    "country": "Spain",
    "category": "Geography",
    "title": "Meseta Central",
    "fact": "The broad elevated plateau occupies much of Spain's interior and shapes its climate and river systems.",
    "url": ""
  },
  {
    "country": "Sri Lanka",
    "category": "Geography",
    "title": "Central Highlands",
    "fact": "Sri Lanka's central highlands contain mountains, cloud forests and important headwaters.",
    "url": ""
  },
  {
    "country": "Switzerland",
    "category": "Geography",
    "title": "Swiss Plateau",
    "fact": "The plateau between the Alps and Jura contains many of Switzerland's largest cities and farms.",
    "url": ""
  },
  {
    "country": "Tanzania",
    "category": "Geography",
    "title": "Lake Tanganyika",
    "fact": "This long, deep African lake is one of the world's oldest freshwater lakes and borders four countries.",
    "url": ""
  },
  {
    "country": "Thailand",
    "category": "Geography",
    "title": "Isthmus of Kra",
    "fact": "The narrow land bridge connects the Malay Peninsula with mainland Southeast Asia.",
    "url": ""
  },
  {
    "country": "Turkey",
    "category": "Geography",
    "title": "Bosphorus Strait",
    "fact": "The strait runs through Istanbul and connects the Black Sea with the Sea of Marmara.",
    "url": ""
  },
  {
    "country": "Ukraine",
    "category": "Geography",
    "title": "Carpathian Mountains",
    "fact": "The mountain arc crosses western Ukraine and continues through several Central and Eastern European countries.",
    "url": ""
  },
  {
    "country": "United States",
    "category": "Geography",
    "title": "Great Lakes",
    "fact": "The five Great Lakes form the largest group of freshwater lakes by total area.",
    "url": ""
  },
  {
    "country": "Vietnam",
    "category": "Geography",
    "title": "Mekong Delta",
    "fact": "The Mekong branches into a fertile delta in southern Vietnam before flowing into the South China Sea.",
    "url": ""
  },
  {
    "country": "Zambia",
    "category": "Geography",
    "title": "Victoria Falls",
    "fact": "The Zambezi River plunges over a broad basalt edge, creating one of the world's largest waterfalls by combined width and height.",
    "url": ""
  },
  {
    "country": "Argentina",
    "category": "Geography",
    "title": "Pampas",
    "fact": "The Pampas are fertile temperate grasslands that support extensive agriculture and cattle ranching.",
    "url": ""
  },
  {
    "country": "Australia",
    "category": "Geography",
    "title": "Great Artesian Basin",
    "fact": "This vast underground water system is one of the largest artesian groundwater basins in the world.",
    "url": ""
  },
  {
    "country": "Italy",
    "category": "Geography",
    "title": "Po Valley",
    "fact": "The broad plain of northern Italy is drained by the Po River and is a major agricultural region.",
    "url": ""
  },
  {
    "country": "United Kingdom",
    "category": "Geography",
    "title": "The Scottish Highlands",
    "fact": "This mountainous region includes glens, lochs and some of the UK's highest peaks.",
    "url": ""
  }
];

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalize(value) {
  return String(value || "").trim().toLowerCase().replace(/[^a-z0-9]+/g, " ");
}

async function getExistingPool() {
  const value = await redis.get(POOL_KEY);
  if (!value) return [];

  if (Array.isArray(value)) return value;

  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  return [];
}

async function getPexelsImage(title, country) {
  if (!process.env.PEXELS_API_KEY) {
    throw new Error("Missing PEXELS_API_KEY in .env");
  }

  const query = encodeURIComponent(`${title} ${country}`);
  const endpoint =
    `https://api.pexels.com/v1/search?query=${query}&orientation=landscape&per_page=20`;

  const response = await fetch(endpoint, {
    headers: { Authorization: process.env.PEXELS_API_KEY },
  });

  if (response.status === 429) {
    const retryAfter = Number(response.headers.get("retry-after")) || 60;
    console.warn(`Pexels rate limit. Waiting ${retryAfter}s...`);
    await sleep(retryAfter * 1000);
    return getPexelsImage(title, country);
  }

  if (!response.ok) {
    const body = await response.text();
    throw new Error(`Pexels API ${response.status}: ${body.slice(0, 250)}`);
  }

  const result = await response.json();
  const photos = result.photos || [];
  if (!photos.length) return null;

  // Prefer a landscape image with a usable URL.
  const photo = photos.find((item) => item.src?.large) || photos[0];
  return photo.src?.large2x || photo.src?.large || photo.src?.original || null;
}

async function main() {
  if (!process.env.UPSTASH_REDIS_REST_URL || !process.env.UPSTASH_REDIS_REST_TOKEN) {
    throw new Error("Missing UPSTASH_REDIS_REST_URL or UPSTASH_REDIS_REST_TOKEN in .env");
  }

  const requestedBatches = Math.max(1, Number(process.argv[2]) || 1);
  const maxNewPuzzles = requestedBatches * BATCH_SIZE;

  const existing = await getExistingPool();
  const knownTitles = new Set(existing.map((p) => normalize(p.title)));
  const knownImages = new Set(existing.map((p) => p.url).filter(Boolean));

  const pending = CATALOGUE.filter((p) => !knownTitles.has(normalize(p.title)));
  const target = pending.slice(0, maxNewPuzzles);

  console.log(`Existing puzzles: ${existing.length}`);
  console.log(`Catalogue puzzles remaining: ${pending.length}`);
  console.log(`This run will attempt: ${target.length}`);

  let added = 0;
  let skipped = 0;

  for (const item of target) {
    try {
      const imageUrl = await getPexelsImage(item.title, item.country);
      await sleep(DELAY_BETWEEN_REQUESTS_MS);

      if (!imageUrl) {
        console.warn(`SKIP (no Pexels image): ${item.title}`);
        skipped++;
        continue;
      }

      if (knownImages.has(imageUrl)) {
        console.warn(`SKIP (duplicate image): ${item.title}`);
        skipped++;
        continue;
      }

      const puzzle = {
        country: item.country,
        category: item.category,
        title: item.title,
        fact: item.fact,
        url: imageUrl,
      };

      existing.push(puzzle);
      knownTitles.add(normalize(item.title));
      knownImages.add(imageUrl);
      added++;

      // Save after every successful puzzle so progress is not lost.
      await redis.set(POOL_KEY, existing);

      console.log(`[${existing.length}] ADDED: ${item.title}`);
    } catch (error) {
      console.error(`FAILED: ${item.title} — ${error.message}`);
      skipped++;
      if (String(error.message).includes("Pexels API 401")) {
        throw new Error("Pexels rejected the API key. Check PEXELS_API_KEY.");
      }
    }
  }

  console.log("\nUpload finished.");
  console.log(`Added this run: ${added}`);
  console.log(`Skipped/failed: ${skipped}`);
  console.log(`Total puzzles in Redis: ${existing.length}`);
  console.log(`Redis key: ${POOL_KEY}`);
}

main().catch((error) => {
  console.error("\nUploader stopped:", error.message);
  process.exitCode = 1;
});

