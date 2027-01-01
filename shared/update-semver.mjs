// Minimal version comparison for OAR's update check: releases are X.Y.Z,
// X.Y.Z-beta.N or a release candidate (X.Y.Z-rc.N, the preferred form; older
// ones are named X.Y.Z-RCN). Not a general semver implementation on purpose —
// anything unparseable compares as "no update" instead of guessing.

export function parseSemverIsh(value) {
  const text = String(value ?? '').trim();
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(text);
  if (!match) return null;
  const prerelease = match[4]
    ? match[4].split('.').map((part) => (/^\d+$/.test(part) ? Number(part) : part))
    : null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease,
  };
}

// "RC10" → ['rc', 10], so RC10 sorts above RC2 instead of below it as text.
function splitTrailingNumber(id) {
  const match = /^([A-Za-z-]+)(\d+)$/.exec(id);
  return match ? [match[1].toLowerCase(), Number(match[2])] : null;
}

function compareIdentifiers(l, r) {
  const left = splitTrailingNumber(l);
  const right = splitTrailingNumber(r);
  if (left && right && left[0] === right[0] && left[1] !== right[1]) return left[1] < right[1] ? -1 : 1;
  return l < r ? -1 : 1;
}

// A release candidate's ids in one form: RC2, rc2, RC.2 and rc.2 all read
// ['rc', 2], so the old and the preferred names sort by their number.
function candidateIds(ids) {
  return ids.flatMap((id) => {
    if (typeof id !== 'string') return [id];
    const match = /^rc(\d*)$/i.exec(id);
    if (!match) return [id];
    return match[1] ? ['rc', Number(match[1])] : ['rc'];
  });
}

/** -1 | 0 | 1; a prerelease sorts below the release with the same triple. */
export function compareSemverIsh(a, b) {
  const left = typeof a === 'object' && a !== null ? a : parseSemverIsh(a);
  const right = typeof b === 'object' && b !== null ? b : parseSemverIsh(b);
  if (!left || !right) return 0;
  for (const key of ['major', 'minor', 'patch']) {
    if (left[key] !== right[key]) return left[key] < right[key] ? -1 : 1;
  }
  if (!left.prerelease && !right.prerelease) return 0;
  if (!left.prerelease) return 1;
  if (!right.prerelease) return -1;
  const lefts = candidateIds(left.prerelease);
  const rights = candidateIds(right.prerelease);
  const length = Math.max(lefts.length, rights.length);
  for (let i = 0; i < length; i += 1) {
    const l = lefts[i];
    const r = rights[i];
    if (l === undefined) return -1;
    if (r === undefined) return 1;
    if (l === r) continue;
    if (typeof l === 'number' && typeof r === 'number') return l < r ? -1 : 1;
    if (typeof l === 'number') return -1; // numeric identifiers sort first
    if (typeof r === 'number') return 1;
    return compareIdentifiers(l, r);
  }
  return 0;
}

/** 'stable' | 'beta' | 'rc': the manifest channel a relay of this version follows. */
export function channelForVersion(version) {
  const parsed = parseSemverIsh(version);
  const first = parsed?.prerelease?.[0];
  if (typeof first !== 'string') return 'stable';
  const id = first.toLowerCase();
  if (id.startsWith('beta')) return 'beta';
  if (/^rc\d*$/.test(id)) return 'rc';
  return 'stable';
}

/** A stable relay is offered releases only, never a prerelease (beta or rc). */
export function versionFitsChannel(version, channel) {
  const parsed = parseSemverIsh(version);
  if (!parsed) return false;
  return channel !== 'stable' || !parsed.prerelease;
}

/**
 * The latest.json entry a relay on `channel` is offered: its own channel's,
 * else the stable one; null when that names no usable version for the channel
 * (a prerelease in the stable entry is never offered to a stable relay).
 */
export function manifestEntryFor(manifest, channel) {
  const entry = manifest?.channels?.[channel] || manifest?.channels?.stable;
  return entry && versionFitsChannel(entry.version, channel) ? entry : null;
}
