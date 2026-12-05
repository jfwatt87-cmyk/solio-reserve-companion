// Solio's own printed "Solio Birds & Mammals List" (photographed at reception, 4 Dec 2026).
// Names and groups are kept as Solio prints them, so the app matches the sheet and what the guides say.
// Bird names follow Stevenson & Fanshawe, Birds of East Africa, 2nd edition 2024; the mammals are from the
// October 2024 census with KWS. One change from the sheet: "Great White Pelicanv" loses its stray "v".
// Birds only for now (James, 4 Dec 2026).
// Reference data only: no places, no times. A tick records that a species was seen, nothing about where.

import { TRAITS, type Colour, type Size } from "./birdTraits";

const SHEET: { title: string; names: string[] }[] = [
  {
    title: "Ostriches & large ground birds",
    names: [
      "Common Ostrich", "Grey Crowned-Crane", "Denham's Bustard", "Kori Bustard", "White-bellied Bustard",
      "Black-bellied Bustard",
    ],
  },
  {
    title: "Waterbirds",
    names: [
      "Great White Pelican", "Pink-backed Pelican", "Little Grebe", "Great Cormorant", "Long-tailed Cormorant",
      "Black-crowned Night-Heron", "Cattle Egret", "Squacco Heron", "Striated Heron", "Great White Egret",
      "Purple Heron", "Grey Heron", "Black-headed Heron", "Hamerkop", "White Stork", "Yellow-billed Stork",
      "Black Stork", "Abdim's Stork", "Saddle-billed Stork", "Marabou Stork", "African Sacred Ibis", "Hadada Ibis",
      "Glossy Ibis", "African Spoonbill", "Lesser Flamingo", "Egyptian Goose", "Spur-winged Goose",
      "Knob-billed Duck", "White-faced Whistling-Duck", "Red-billed Teal", "Hottentot Teal", "African Black Duck",
      "Yellow-billed Duck",
    ],
  },
  {
    title: "Birds of prey",
    names: [
      "Black Kite", "Black-winged Kite", "Secretarybird", "African Fish-Eagle", "White-backed Vulture",
      "Rüppell's Vulture", "Black-chested Snake-Eagle", "Brown Snake-Eagle", "Western Marsh-Harrier",
      "Montagu's Harrier", "Pallid Harrier", "Eastern Chanting-Goshawk", "Gabar Goshawk", "African Goshawk",
      "Little Sparrowhawk", "Black Sparrowhawk", "African Harrier-Hawk", "European Honey-buzzard",
      "Grasshopper Buzzard", "Augur Buzzard", "Eurasian Buzzard", "Tawny Eagle", "Lesser Spotted Eagle",
      "African Hawk-Eagle", "Bateleur", "Long-crested Eagle", "Martial Eagle", "Crowned Eagle", "Common Kestrel",
      "Lesser Kestrel", "Bat Hawk", "African Hobby", "Eurasian Hobby", "Amur Falcon", "Lanner Falcon",
    ],
  },
  {
    title: "Gamebirds & wetland birds",
    names: [
      "Helmeted Guineafowl", "Shelley's Francolin", "Hildebrandt's Spurfowl", "Crested Francolin",
      "Yellow-necked Spurfowl", "Harlequin Quail", "Common Buttonquail", "Corncrake", "Black Crake", "African Rail",
      "Red-knobbed Coot", "Common Moorhen",
    ],
  },
  {
    title: "Waders & shorebirds",
    names: [
      "Spotted Thick-knee", "Temminck's Courser", "Collared Pratincole", "Blacksmith Lapwing", "Spur-winged Lapwing",
      "Crowned Lapwing", "Black-winged Lapwing", "Senegal Lapwing", "Three-banded Plover", "Ruff",
      "Common Sandpiper", "Wood Sandpiper", "Green Sandpiper", "Common Greenshank", "Common Snipe",
    ],
  },
  {
    title: "Doves, pigeons, parrots & turacos",
    names: [
      "African Green-Pigeon", "Eastern Bronze-naped Pigeon", "Speckled Pigeon", "African Olive Pigeon",
      "Emerald-spotted Wood-Dove", "Tambourine Dove", "Namaqua Dove", "Ring-necked Dove", "Red-eyed Dove",
      "Laughing Dove", "Dusky Turtle Dove", "Meyer's Parrot", "Red-fronted Parrot", "Hartlaub's Turaco",
      "White-bellied Go-away-bird",
    ],
  },
  {
    title: "Cuckoos, owls & night birds",
    names: [
      "Great Spotted Cuckoo", "Jacobin Cuckoo", "Levaillant's Cuckoo", "African Cuckoo", "Common Cuckoo",
      "Madagascar Cuckoo", "Red-chested Cuckoo", "Black Cuckoo", "Diederik Cuckoo", "Klaas's Cuckoo",
      "African Emerald Cuckoo", "White-browed Coucal", "Barn Owl", "African Grass Owl", "Marsh Owl",
      "African Wood Owl", "Eurasian Scops-Owl", "Verreaux's Eagle-Owl", "Montane Nightjar", "Sombre Nightjar",
    ],
  },
  {
    title: "Kingfishers, bee-eaters, rollers, hornbills & woodpeckers",
    names: [
      "Little Swift", "White-rumped Swift", "Alpine Swift", "Mottled Swift", "Scarce Swift", "African Palm Swift",
      "Speckled Mousebird", "Blue-naped Mousebird", "Narina Trogon", "Pied Kingfisher", "Striped Kingfisher",
      "Grey-headed Kingfisher", "Giant Kingfisher", "Malachite Kingfisher", "Little Bee-eater",
      "Cinnamon-chested Bee-eater", "European Bee-eater", "Blue-cheeked Bee-eater", "Northern Carmine Bee-eater",
      "Broad-billed Roller", "Lilac-breasted Roller", "Purple Roller", "Green Woodhoopoe", "Common Scimitarbill",
      "African Hoopoe", "Eurasian Hoopoe", "Crowned Hornbill", "Silvery-cheeked Hornbill", "Red-fronted Tinkerbird",
      "Red-fronted Barbet", "D'Arnaud's Barbet", "Greater Honeyguide", "Scaly-throated Honeyguide",
      "Lesser Honeyguide", "Brown-backed Honeybird", "Nubian Woodpecker", "Cardinal Woodpecker",
      "Bearded Woodpecker", "Eastern Grey Woodpecker",
    ],
  },
  {
    title: "Swallows, larks & open country birds",
    names: [
      "Rufous-naped Lark", "Foxy Lark", "Red-capped Lark", "Fischer's Sparrow-Lark", "Rock Martin", "Sand Martin",
      "Banded Martin", "Northern House Martin", "Red-rumped Swallow", "Barn Swallow", "Angola Swallow",
      "Ethiopian Swallow", "Wire-tailed Swallow", "Black Saw-wing", "African Pied Wagtail", "Western Yellow Wagtail",
      "Yellow-throated Longclaw", "Rosy-throated Longclaw", "African Pipit", "Bush Pipit", "Plain-backed Pipit",
      "Red-throated Pipit", "Tree Pipit",
    ],
  },
  {
    title: "Robins, thrushes, chats & warblers",
    names: [
      "Black Cuckooshrike", "Common Bulbul", "White-browed Robin-Chat", "Abyssinian Thrush", "African Thrush",
      "Bare-eyed Thrush", "Rufous-tailed Rock-Thrush", "Little Rock-Thrush", "Northern Ant-eater-Chat",
      "Northern Wheatear", "Isabelline Wheatear", "Pied Wheatear", "Thrush Nightingale", "White-throated Robin",
      "Common Redstart", "White-browed Scrub-Robin", "Spotted Palm-Thrush", "Eurasian Reed Warbler",
      "Common Whitethroat", "Eurasian Blackcap", "Buff-bellied Warbler", "Willow Warbler", "Red-faced Crombec",
      "Yellow-bellied Eremomela", "Brown Parisoma", "Pectoral-patch Cisticola", "Rattling Cisticola",
      "Tawny-flanked Prinia", "Grey-capped Warbler", "Grey-backed Camaroptera", "Yellow-breasted Apalis",
    ],
  },
  {
    title: "Flycatchers, babblers & sunbirds",
    names: [
      "White-eyed Slaty Flycatcher", "Southern Black Flycatcher", "Pale Flycatcher", "Spotted Flycatcher",
      "African Dusky Flycatcher", "Chinspot Batis", "African Paradise-flycatcher", "Rufous Chatterer",
      "Arrow-marked Babbler", "Black-lored Babbler", "White-bellied Tit", "Kenya White-eye", "Bronze Sunbird",
      "Golden-winged Sunbird", "Green-headed Sunbird", "Scarlet-chested Sunbird", "Amethyst Sunbird",
      "Mariqua Sunbird", "Variable Sunbird", "Collared Sunbird",
    ],
  },
  {
    title: "Shrikes, starlings & corvids",
    names: [
      "Common Fiscal", "Lesser Grey Shrike", "Red-tailed Shrike", "Red-backed Shrike", "Tropical Boubou", "Brubru",
      "Slate-coloured Boubou", "Black-backed Puffback", "Black-crowned Tchagra", "Brown-crowned Tchagra",
      "Orange-breasted Bushshrike", "Grey-headed Bushshrike", "Northern White-crowned Shrike",
      "White-crested Helmetshrike", "Fork-tailed Drongo", "Cape Crow", "Pied Crow", "Fan-tailed Raven",
      "Eastern Black-headed Oriole", "Eurasian Golden Oriole", "Red-billed Oxpecker", "Yellow-billed Oxpecker",
      "Red-winged Starling", "Greater Blue-eared Starling", "Rüppell's Starling", "Violet-backed Starling",
      "Superb Starling", "Hildebrandt's Starling", "Wattled Starling",
    ],
  },
  {
    title: "Weavers, waxbills & finches",
    names: [
      "Kenya Rufous Sparrow", "Chestnut Sparrow", "Parrot-billed Sparrow", "Yellow-spotted Bush-Sparrow",
      "White-browed Sparrow-Weaver", "Grey-capped Social-Weaver", "Village Weaver", "Spectacled Weaver",
      "Speke's Weaver", "Baglafecht Weaver", "Chestnut Weaver", "Holub's Golden Weaver", "Red-headed Weaver",
      "Red-billed Quelea", "Long-tailed Widowbird", "Jackson's Widowbird", "Red-collared Widowbird", "Yellow Bishop",
      "White-winged Widowbird", "Red-cheeked Cordon-bleu", "Purple Grenadier", "Red-billed Firefinch",
      "Yellow-bellied Waxbill", "Common Waxbill", "Crimson-rumped Waxbill", "Grey-headed Silverbill", "Quailfinch",
      "Bronze Mannikin", "Black-and-white Mannikin", "Pin-tailed Whydah", "Straw-tailed Whydah",
      "Village Indigobird", "Brimstone Canary", "African Citril", "Reichenow's Seedeater", "Streaky Seedeater",
      "Cinnamon-breasted Bunting", "Golden-breasted Bunting",
    ],
  },
];

// The sheet's mammals (October 2024 census with KWS), as printed. Held back: the tab is birds only for now.
export const MAMMALS: string[] = [
      "Antbear", "Black tipped mongoose", "Bush buck", "Cape Buffalo", "Caracal", "Cheetah", "Colobus monkeys",
      "Coypu swamp rodent", "Eastern Black Rhino", "Eland", "Elephant", "Grants Gazelle", "Hippo", "Impala",
      "Jacksons Hartebeest", "Leopard Tortoise", "Leopard", "Leopard Melanistic", "Lion", "Olive Baboon",
      "Oryx Antelope", "Ostriches", "Polcat", "Porcupines", "Reed Buck", "Reticulated Giraffe", "Rothchild Giraffe",
      "Serval Cat", "Serval Cat Melanistic", "Silver backed Jackal", "Jackal Melanistic", "Small spotted Genet",
      "Southern White Rhino", "Spotted hyena", "Striped Hyena", "Suni antelope", "Swamp mongoose", "Sykes monkey",
      "Thomson Gazelle", "Vervet monkey", "Warthogs", "Waterbuck", "White bearded Wildebeest",
      "White tailed mongoose", "Zebra",
    ];

/** Lower-case words with accents, apostrophes and hyphens removed: "Rüppell's Fish-Eagle" → "ruppells fish eagle". */
export function searchKey(s: string): string {
  return s
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

export interface ChecklistItem {
  /** Slug of the name as Solio prints it. Renaming a species drops its old ticks (loadSeen filters unknown ids). */
  id: string;
  name: string;
  key: string;
  size: Size;
  colours: Colour[];
}

export const CHECKLIST: { title: string; items: ChecklistItem[] }[] = SHEET.map((g) => ({
  title: g.title,
  items: g.names.map((name) => {
    const key = searchKey(name);
    const traits = (TRAITS[name] ?? "").split(" ");
    return { id: key.replace(/ /g, "-"), name, key, size: traits[0] as Size, colours: traits.slice(1) as Colour[] };
  }),
}));

export const CHECKLIST_IDS: ReadonlySet<string> = new Set(CHECKLIST.flatMap((g) => g.items.map((i) => i.id)));

/** Every word typed must appear in the name, in any order: "eagle fish" finds African Fish-Eagle. */
export function matches(item: ChecklistItem, query: string): boolean {
  return searchKey(query).split(" ").every((w) => item.key.includes(w));
}
