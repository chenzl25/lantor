// Profiles store stable names, never the build-specific URL of an asset.
const collections = {
  Classic: [
    ["green-slime", "Green Slime"],
    ["ribbon-pig", "Ribbon Pig"],
    ["orange-mushroom", "Orange Mushroom"],
    ["snow-yeti", "Snow Yeti"],
    ["pink-bean", "Pink Bean"],
    ["penguin-prince", "Penguin Prince"],
    ["sky-dragon", "Sky Dragon"],
    ["banana-monkey", "Banana Monkey"],
    ["violet-bat", "Violet Bat"],
    ["moon-bunny", "Moon Bunny"],
    ["stump", "Tree Stump"],
    ["tiger-cub", "Tiger Cub"],
    ["snow-seal", "Snow Seal"],
    ["wizard-cat", "Wizard Cat"],
    ["eggshell-chick", "Eggshell Chick"],
    ["ruby-fox", "Ruby Fox"],
  ],
  Forest: [
    ["red-snail", "Red Snail"],
    ["red-panda", "Red Panda"],
    ["daisy-frog", "Daisy Frog"],
    ["blue-mushroom", "Blue Mushroom"],
    ["bell-lamb", "Bell Lamb"],
    ["acorn-chipmunk", "Acorn Chipmunk"],
    ["bumblebee", "Bumblebee"],
    ["peach-spirit", "Peach Spirit"],
    ["bamboo-panda", "Bamboo Panda"],
    ["professor-owl", "Professor Owl"],
    ["flower-fawn", "Flower Fawn"],
    ["scarf-corgi", "Scarf Corgi"],
    ["apple-hedgehog", "Apple Hedgehog"],
    ["sleepy-koala", "Sleepy Koala"],
    ["sunflower-lion", "Sunflower Lion"],
    ["mint-dino", "Mint Dino"],
  ],
  Mystic: [
    ["fire-sprite", "Fire Sprite"],
    ["ice-wolf", "Ice Wolf"],
    ["void-mage", "Void Mage"],
    ["rainbow-unicorn", "Rainbow Unicorn"],
    ["pirate-octopus", "Pirate Octopus"],
    ["slime-king", "Slime King"],
    ["stone-golem", "Stone Golem"],
    ["pink-axolotl", "Pink Axolotl"],
    ["scarlet-imp", "Scarlet Imp"],
    ["patch-ghost", "Patch Ghost"],
    ["chest-mimic", "Chest Mimic"],
    ["star-ninja", "Star Ninja"],
    ["cloud-star", "Cloud Star"],
    ["winged-knight", "Winged Knight"],
    ["goblin-pilot", "Goblin Pilot"],
    ["moon-moth", "Moon Moth"],
  ],
};

export const adventureCollections = Object.entries(collections).map(([name, entries]) => ({
  name,
  avatars: entries.map(([id, label]) => ({
    value: `adventure:${id}`,
    name: label,
    src: new URL(`./avatars/adventure/${id}.webp`, import.meta.url).href,
  })),
}));

export const adventureAvatars = adventureCollections.flatMap(({ avatars }) => avatars);

export function adventureAvatar(value?: string) {
  if (!value?.startsWith("adventure:")) return undefined;
  return adventureAvatars.find((avatar) => avatar.value === value);
}
