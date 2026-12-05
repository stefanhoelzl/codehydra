/**
 * Names for scratch workspaces: two random words (`amber-fox`). The scratch
 * type names its workspaces itself, so a name only has to be short, readable
 * and free; what the workspace is about goes in its title.
 */

const ADJECTIVES = [
  "amber",
  "azure",
  "bold",
  "brisk",
  "calm",
  "clever",
  "cosmic",
  "crisp",
  "dapper",
  "eager",
  "fuzzy",
  "gentle",
  "golden",
  "happy",
  "hazel",
  "humble",
  "jolly",
  "keen",
  "lively",
  "lucky",
  "mellow",
  "misty",
  "nimble",
  "noble",
  "olive",
  "plucky",
  "quiet",
  "rapid",
  "rosy",
  "rustic",
  "silver",
  "snowy",
  "spry",
  "sunny",
  "swift",
  "tidy",
  "velvet",
  "vivid",
  "witty",
  "zesty",
] as const;

const NOUNS = [
  "badger",
  "beacon",
  "birch",
  "brook",
  "canyon",
  "cedar",
  "comet",
  "coral",
  "crane",
  "dune",
  "ember",
  "falcon",
  "fern",
  "fox",
  "glade",
  "harbor",
  "heron",
  "lagoon",
  "lark",
  "lynx",
  "maple",
  "meadow",
  "otter",
  "owl",
  "pebble",
  "pine",
  "quartz",
  "raven",
  "reef",
  "ridge",
  "robin",
  "sparrow",
  "spruce",
  "summit",
  "thistle",
  "tide",
  "walrus",
  "willow",
  "wren",
  "yak",
] as const;

/** A random number in [0, 1), like `Math.random`. */
export type Random = () => number;

function pick<T>(items: readonly T[], random: Random): T {
  return items[Math.floor(random() * items.length) % items.length]!;
}

/**
 * Two random words no name in `taken` has (compared ignoring case, as
 * workspace names are). Past the first tries a number is appended, so a
 * crowded project still gets a name.
 */
export function randomScratchName(
  taken: (name: string) => boolean,
  random: Random = Math.random
): string {
  for (let attempt = 0; ; attempt++) {
    const base = `${pick(ADJECTIVES, random)}-${pick(NOUNS, random)}`;
    const name = attempt < 20 ? base : `${base}-${attempt}`;
    if (!taken(name.toLowerCase())) return name;
  }
}
