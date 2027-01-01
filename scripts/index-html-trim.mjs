// The server/public/index.html the npm package ships: the repository's file
// with its inline <style> trimmed of comments, indentation and blank lines.
// Nothing else changes: the same rules, selectors and declarations in the same
// order, strings and url() kept as written, the markup and scripts untouched.
// The repository keeps the commented source; scripts/pack-release.mjs writes
// the trimmed copy into its git-archive tree before it packs, and
// server/npm-pack-guard.test.mjs counts the trimmed copy's size.

export const INDEX_HTML = 'server/public/index.html';

// A <style> element on lines of its own, as index.html writes it.
const STYLE_BLOCK = /^<style>\n([\s\S]*?)\n<\/style>$/gm;

const isSpace = (c) => c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\f';

/** The end (exclusive) of the string that opens at `start`, escapes kept. */
function stringEnd(css, start) {
  const quote = css[start];
  let i = start + 1;
  while (i < css.length) {
    const c = css[i];
    if (c === '\\') i += 2;
    else if (c === quote) return i + 1;
    else if (c === '\n') return i; // a bad string ends at the line break
    else i += 1;
  }
  return css.length;
}

/** The end (exclusive) of an unquoted url( ... ) whose `url(` starts at `start`, or -1. */
function unquotedUrlEnd(css, start) {
  if (!/^url\($/i.test(css.slice(start, start + 4))) return -1;
  if (start > 0 && /[\w-]/.test(css[start - 1])) return -1;
  let i = start + 4;
  while (i < css.length && isSpace(css[i])) i += 1;
  if (css[i] === '"' || css[i] === "'") return -1;
  while (i < css.length && css[i] !== ')') i += css[i] === '\\' ? 2 : 1;
  return Math.min(i + 1, css.length);
}

/**
 * CSS text without comments, indentation and blank lines. A run of
 * whitespace and comments becomes one line break when it spans one, else it
 * stays as it was (a comment in it counts as one space); a comment touching
 * no whitespace is kept, since dropping it could join two tokens.
 */
export function trimCss(css) {
  const text = String(css);
  let out = '';
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (isSpace(c) || text.startsWith('/*', i)) {
      const start = i;
      let spaced = false;
      let newline = false;
      let commented = false;
      while (i < text.length) {
        if (isSpace(text[i])) {
          spaced = true;
          if (text[i] === '\n') newline = true;
          i += 1;
        } else if (text.startsWith('/*', i)) {
          commented = true;
          const close = text.indexOf('*/', i + 2);
          i = close < 0 ? text.length : close + 2;
        } else break;
      }
      if (!spaced) out += text.slice(start, i);
      else if (out === '' || i >= text.length) continue;
      else if (newline) out += '\n';
      else out += commented ? ' ' : text.slice(start, i);
    } else if (c === '"' || c === "'") {
      const end = stringEnd(text, i);
      out += text.slice(i, end);
      i = end;
    } else if (c === '\\') {
      out += text.slice(i, i + 2);
      i += 2;
    } else {
      const end = unquotedUrlEnd(text, i);
      if (end > 0) {
        out += text.slice(i, end);
        i = end;
      } else {
        out += c;
        i += 1;
      }
    }
  }
  return out;
}

/**
 * index.html with each of its <style> blocks trimmed (trimCss). A style with
 * a backslash stops the pack: a hex escape's closing space followed by a line
 * break or comment would lose the whitespace after it (`.\31 \n.foo` becomes
 * `.\31\n.foo`), turning a descendant selector into a compound one.
 */
export function trimIndexHtml(html) {
  return String(html).replace(STYLE_BLOCK, (_block, css) => {
    if (css.includes('\\')) {
      throw new Error(`${INDEX_HTML}: its <style> holds a backslash (a CSS escape). The pack trim cannot keep every escape's `
        + 'whitespace, so it stops rather than ship CSS that may read differently. Drop the escape, or teach scripts/index-html-trim.mjs to keep it.');
    }
    return `<style>\n${trimCss(css)}\n</style>`;
  });
}
