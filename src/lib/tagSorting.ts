import type { TagRefInfo } from "../types/branchManager";

interface SemverInfo {
  major: number;
  minor: number;
  patch: number;
  prerelease: string;
  isSemver: boolean;
}

const SEMVER_PATTERN = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-(.+))?$/i;
const NATURAL_COLLATOR = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
const NON_SEMVER: SemverInfo = { major: 0, minor: 0, patch: 0, prerelease: "", isSemver: false };

function parseSemver(str: string): SemverInfo {
  // Matches optional 'v' or 'V' prefix, followed by major.minor.patch.
  // Optional pre-release info starting with '-' can follow.
  const match = SEMVER_PATTERN.exec(str.trim());
  if (match) {
    return {
      major: parseInt(match[1], 10),
      minor: match[2] !== undefined ? parseInt(match[2], 10) : 0,
      patch: match[3] !== undefined ? parseInt(match[3], 10) : 0,
      prerelease: match[4] || "",
      isSemver: true,
    };
  }
  return NON_SEMVER;
}

type IndexedTag = { tag: TagRefInfo; semver: SemverInfo };

function compareIndexedTags(a: IndexedTag, b: IndexedTag): number {
  const semverA = a.semver;
  const semverB = b.semver;

  if (semverA.isSemver && semverB.isSemver) {
    if (semverA.major !== semverB.major) {
      return semverB.major - semverA.major;
    }
    if (semverA.minor !== semverB.minor) {
      return semverB.minor - semverA.minor;
    }
    if (semverA.patch !== semverB.patch) {
      return semverB.patch - semverA.patch;
    }

    // Prerelease comparison: version without prerelease is higher
    if (semverA.prerelease !== semverB.prerelease) {
      if (semverA.prerelease === "") return -1; // a is higher
      if (semverB.prerelease === "") return 1;  // b is higher
      // Both have prereleases, compare alphabetically descending
      return NATURAL_COLLATOR.compare(semverB.prerelease, semverA.prerelease);
    }

    // Fully identical version fields, fall back to string comparison descending
    return NATURAL_COLLATOR.compare(b.tag.name, a.tag.name);
  }

  // If only one is semver, semver comes first
  if (semverA.isSemver) return -1;
  if (semverB.isSemver) return 1;

  // Neither is semver, compare alphabetically descending
  return NATURAL_COLLATOR.compare(b.tag.name, a.tag.name);
}

export function sortTags(tags: TagRefInfo[]): TagRefInfo[] {
  if (tags.length <= 1) return tags.slice();
  return tags
    .map((tag) => ({ tag, semver: parseSemver(tag.name) }))
    .sort(compareIndexedTags)
    .map((entry) => entry.tag);
}
