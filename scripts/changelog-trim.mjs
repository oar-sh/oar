// The CHANGELOG.md the npm package ships: the repository's file cut to
// [Unreleased] and the newest CHANGELOG_KEEP_RELEASES releases, with one line
// at the top that links the full history on GitHub. The repository keeps the
// full file; scripts/pack-release.mjs writes the cut copy into its
// git-archive tree before it packs, and server/npm-pack-guard.test.mjs
// counts the cut copy's size, not the checkout's.
//
// The cut falls only on a `## [` version heading, never inside an entry.

export const CHANGELOG = 'CHANGELOG.md';
export const CHANGELOG_KEEP_RELEASES = 10;

const HEADING = /^## \[([^\]]+)\]/;

/** The public address of the full changelog, from package.json's repository. */
export function fullChangelogUrl(manifest) {
  const raw = typeof manifest?.repository === 'string' ? manifest.repository : manifest?.repository?.url;
  const match = /github\.com[/:]([\w.-]+)\/([\w.-]+?)(?:\.git)?$/.exec(String(raw || ''));
  if (!match) throw new Error('package.json has no GitHub repository to link the full changelog to');
  return `https://github.com/${match[1]}/${match[2]}/blob/main/${CHANGELOG}`;
}

export function linkLine(manifest) {
  return `The full history of every release is in the repository: ${fullChangelogUrl(manifest)}`;
}

/**
 * The file split at its version headings: the text before the first one,
 * and each section from its heading up to the next heading.
 */
export function changelogSections(text) {
  const lines = String(text).split('\n');
  const sections = [];
  const preamble = [];
  for (const line of lines) {
    const heading = HEADING.exec(line);
    if (heading) sections.push({ version: heading[1], lines: [line] });
    else if (sections.length) sections.at(-1).lines.push(line);
    else preamble.push(line);
  }
  return {
    preamble: preamble.join('\n'),
    sections: sections.map(({ version, lines: body }) => ({ version, text: body.join('\n') })),
  };
}

/** The cut copy of the changelog `text` for the package of `manifest`. */
export function trimChangelog(text, manifest, keep = CHANGELOG_KEEP_RELEASES) {
  const { preamble, sections } = changelogSections(text);
  const kept = [];
  let released = 0;
  for (const section of sections) {
    if (section.version === 'Unreleased') {
      if (released === 0) kept.push(section);
      continue;
    }
    if (released === keep) break;
    kept.push(section);
    released += 1;
  }
  const head = `${preamble.replace(/\n+$/, '')}\n\n${linkLine(manifest)}\n\n`;
  const body = kept.map((section) => section.text.replace(/\n+$/, '')).join('\n\n');
  return `${head}${body}\n`;
}

/**
 * What is wrong with `shipped` as the package's changelog cut from `source`,
 * or []: it must hold the link line before the first heading, open with
 * [Unreleased] (if any) and then the package's own version, hold at most
 * `keep` releases, each section whole and as in `source`, and nothing else.
 */
export function shippedChangelogProblems(shipped, source, manifest, keep = CHANGELOG_KEEP_RELEASES) {
  const problems = [];
  const cut = changelogSections(shipped);
  const full = changelogSections(source);
  if (!cut.preamble.split('\n').includes(linkLine(manifest))) problems.push('no link line to the full changelog before the first heading');
  const versions = cut.sections.map((section) => section.version);
  const firstReleased = versions.findIndex((version) => version !== 'Unreleased');
  if (firstReleased < 0) problems.push('no released version');
  else {
    if (versions[firstReleased] !== manifest.version) problems.push(`the first release is ${versions[firstReleased]}, not the package's ${manifest.version}`);
    if (firstReleased > 1 || (firstReleased === 1 && versions[0] !== 'Unreleased')) problems.push(`before ${versions[firstReleased]} comes ${versions.slice(0, firstReleased).join(', ')}`);
  }
  const released = versions.filter((version) => version !== 'Unreleased');
  if (released.length > keep) problems.push(`${released.length} releases, more than ${keep}`);
  const whole = (text) => text.replace(/\n+$/, '');
  const fullByVersion = new Map(full.sections.map((section) => [section.version, whole(section.text)]));
  for (const section of cut.sections) {
    if (!fullByVersion.has(section.version)) problems.push(`[${section.version}] is not in the full changelog`);
    else if (whole(section.text) !== fullByVersion.get(section.version)) problems.push(`[${section.version}] is not whole`);
  }
  const fullReleased = full.sections.filter((section) => section.version !== 'Unreleased').map((section) => section.version);
  const expected = fullReleased.slice(0, Math.min(keep, fullReleased.length));
  if (released.join() !== expected.join()) problems.push(`releases ${released.join(', ')} are not the newest ${expected.length} (${expected.join(', ')})`);
  return problems;
}
