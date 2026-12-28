'use strict';

// The texts of a pipeline's owner cards: cut to their lengths with a marker
// that says so (clipNoted), and a note after a card's detail kept visible
// (cardDetail). Light on purpose: the engine, the run view and the segment
// handlers all read it.

// The owner's card: its question and detail are cut to these lengths, with a marker.
export const CARD_LIMITS = Object.freeze({ question: 500, detail: 2000 });
// Room a maintainer_gate card's detail keeps free for the note its maintainer's give_up adds to the owner's card.
export const GATE_NOTE_ROOM = 500;

/**
 * `value` clipped to `max` characters; a clipped text ends with a line that
 * says so and how much of it is shown. Under about 45 characters only a
 * marker is left (`[clipped]` at the least). The cut never splits a
 * surrogate pair.
 */
export function clipNoted(value, max) {
  const all = String(value ?? '');
  if (all.length <= max) return all;
  const note = (shown) => `…\n[clipped: ${shown} of ${all.length} characters shown]`;
  let keep = max - note(max).length;
  if (keep > 0 && /[\uD800-\uDBFF]/.test(all[keep - 1])) keep -= 1;
  if (keep > 0) return `${all.slice(0, keep)}${note(keep)}`;
  const bare = `[clipped: ${all.length} characters]`;
  return bare.length <= max ? bare : '[clipped]';
}

/**
 * A card's detail with a note after it (a maintainer's, a hook's): the note
 * keeps at least GATE_NOTE_ROOM, the text before it the rest, each cut with
 * its own marker, so a long note never vanishes under the card's cut.
 */
export function cardDetail(body, note) {
  const before = String(body ?? '');
  const after = String(note ?? '');
  if (!after) return before;
  if (!before) return clipNoted(after, CARD_LIMITS.detail);
  const shownNote = clipNoted(after, Math.max(GATE_NOTE_ROOM - 2, CARD_LIMITS.detail - 2 - before.length));
  return `${clipNoted(before, CARD_LIMITS.detail - 2 - shownNote.length)}\n\n${shownNote}`;
}
