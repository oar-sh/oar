// The pipeline editor's Scripts tab: the pipeline's own scripts (the routes
// under /api/pipelines/:id/scripts), a list beside a light code editor, and
// a script's history with its diffs and Revert. pipelines-ui.js keeps the
// editor and hands this its request, its repaint and the open editor; the
// state lives on the editor (editor.scripts), so it goes with the editor
// when that closes.
//
// The code field is a transparent textarea over a highlighted `pre` with the
// same font metrics, and a gutter with the line numbers. Colours come from
// the page's highlight.js (globalThis.hljs) by the file ending; an ending it
// does not know, or code above SCRIPT_COLOUR_LIMIT, is plain text. The
// highlighter escapes the text it is given, as everywhere else on the page.
// Tab and Shift+Tab indent (a selection too), Enter keeps the indent, Escape
// then Tab leaves the field; every edit goes in through insertText (or
// setRangeText where the browser lacks it), so the browser's undo keeps it.
//
// Every script has its own Save with a note, its own unsaved mark and its
// own conflict banner, apart from the pipeline's. New, Rename and Delete act
// at once; Rename waits for the pipeline's text to be saved, since it
// rewrites the steps that name the script.

import { renderHistory } from './pipelines-view.mjs';

// The twin of SCRIPT_PROGRAMS and SCRIPT_PROGRAM_ENDINGS of
// shared/pipeline-local-segments.mjs, which the browser cannot import
// (pipeline-script-editor.test.mjs compares).
export const SCRIPT_PROGRAMS = Object.freeze(['auto', 'python', 'bash', 'node', 'powershell', 'cmd']);
export const SCRIPT_PROGRAM_ENDINGS = Object.freeze({
  python: Object.freeze(['.py']),
  bash: Object.freeze(['.sh', '.bash']),
  node: Object.freeze(['.js', '.mjs', '.cjs']),
  powershell: Object.freeze(['.ps1']),
  cmd: Object.freeze(['.cmd', '.bat']),
});
export const SCRIPT_PROGRAM_LABELS = Object.freeze({
  auto: 'Automatic',
  python: 'Python',
  bash: 'Bash',
  node: 'Node.js',
  powershell: 'PowerShell',
  cmd: 'Windows batch',
  own: 'Own',
});
// Above this many bytes the code is plain text: highlighting it on every key would lag.
export const SCRIPT_COLOUR_LIMIT = 100 * 1024;
const LINE_PX = 20;

// highlight.js's names by file ending; one the page's build lacks is plain text.
const LANGUAGE_BY_ENDING = Object.freeze({
  py: 'python', sh: 'bash', bash: 'bash', js: 'javascript', mjs: 'javascript', cjs: 'javascript',
  ps1: 'powershell', cmd: 'dos', bat: 'dos', json: 'json', yml: 'yaml', yaml: 'yaml', rb: 'ruby',
  pl: 'perl', ts: 'typescript', sql: 'sql', lua: 'lua', php: 'php', r: 'r', go: 'go', md: 'markdown',
  xml: 'xml', html: 'xml', css: 'css', ini: 'ini', toml: 'ini',
});

const toText = (value) => (typeof value === 'string' ? value.trim() : '');
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const endingOf = (name) => {
  const match = /\.([A-Za-z0-9]+)$/.exec(String(name || ''));
  return match ? match[1].toLowerCase() : '';
};

function el(doc, tag, className, text = null) {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  if (text !== null && text !== undefined) node.textContent = String(text);
  return node;
}

function button(doc, className, text, data = {}) {
  const node = el(doc, 'button', className, text);
  node.type = 'button';
  for (const [key, value] of Object.entries(data)) node.dataset[key] = value;
  return node;
}

// ─── Programs and colours ────────────────────────────────────────────────────

/** The program `auto` picks for a script by its ending ('' when none does). */
export function autoProgramOf(name) {
  const ending = endingOf(name);
  if (!ending) return '';
  return Object.entries(SCRIPT_PROGRAM_ENDINGS).find(([, endings]) => endings.includes(`.${ending}`))?.[0] || '';
}

/**
 * The Program list's first entry: "Automatic (python3)" with what this relay
 * found for the script's ending (GET /api/pipelines/script-programs), else
 * plain "Automatic" (no list, no script, an ending no program takes).
 * `platform` is the relay's: on Windows auto never picks bash, and cmd is
 * there only, as the step's check has it.
 */
export function automaticLabel(name, programs, platform = '') {
  const program = autoProgramOf(name);
  if (program === 'bash' && platform === 'win32') return `${SCRIPT_PROGRAM_LABELS.auto} (never bash on Windows: choose a program)`;
  if (program === 'cmd' && platform && platform !== 'win32') return `${SCRIPT_PROGRAM_LABELS.auto} (cmd is on Windows only: choose a program)`;
  if (!program || !programs || typeof programs !== 'object' || !Object.hasOwn(programs, program)) return SCRIPT_PROGRAM_LABELS.auto;
  const found = toText(programs[program]?.found);
  return `${SCRIPT_PROGRAM_LABELS.auto} (${found || `no ${SCRIPT_PROGRAM_LABELS[program]} found`})`;
}

/** The highlight.js language for a script's name, or '' (plain text). */
export function scriptLanguage(name, hljs = globalThis.hljs) {
  const language = LANGUAGE_BY_ENDING[endingOf(name)] || '';
  return language && typeof hljs?.getLanguage === 'function' && hljs.getLanguage(language) ? language : '';
}

function overColourLimit(code) {
  if (code.length > SCRIPT_COLOUR_LIMIT) return true;
  if (code.length * 3 <= SCRIPT_COLOUR_LIMIT) return false;
  return new TextEncoder().encode(code).length > SCRIPT_COLOUR_LIMIT;
}

/** The `code` element under the field: the text, coloured when it may be. */
function codeNode(doc, code, name, hljs) {
  const node = el(doc, 'code', 'pipeline-script-hl');
  // A last empty line has no height in a pre; the textarea shows it, so does this.
  node.textContent = code.endsWith('\n') || code === '' ? `${code} ` : code;
  const language = overColourLimit(code) ? '' : scriptLanguage(name, hljs);
  if (language && typeof hljs?.highlightElement === 'function') {
    node.classList.add(`language-${language}`);
    try {
      hljs.highlightElement(node);
    } catch {}
  }
  return node;
}

function gutterLines(doc, gutter, count) {
  if (gutter.childElementCount === count) return;
  while (gutter.childElementCount > count) gutter.lastElementChild.remove();
  for (let line = gutter.childElementCount + 1; line <= count; line += 1) gutter.append(el(doc, 'div', 'pipeline-text-line', String(line)));
}

/** The field's colours and line numbers painted again for `code`, the textarea left alone. */
export function paintScriptCode(frame, code, name, hljs = globalThis.hljs) {
  const doc = frame?.ownerDocument;
  const pre = frame?.querySelector('.pipeline-script-pre');
  if (!doc || !pre) return false;
  pre.replaceChildren(codeNode(doc, code, name, hljs));
  const gutter = frame.querySelector('.pipeline-text-gutter');
  if (gutter) gutterLines(doc, gutter, code.split('\n').length);
  const area = frame.querySelector('textarea');
  if (area) area.rows = Math.max(12, code.split('\n').length + 1);
  fitScrollPadding(frame);
  return true;
}

/**
 * The frame keeps the sticky line numbers' width clear when it scrolls to
 * the caret (Home after a long line): they grow with the number of lines.
 */
export function fitScrollPadding(frame) {
  const gutter = frame?.querySelector?.('.pipeline-text-gutter');
  const width = Math.ceil(gutter?.getBoundingClientRect?.().width || 0);
  if (!gutter || !frame.style) return false;
  frame.style.scrollPaddingLeft = `${width}px`;
  return true;
}

/**
 * A repaint around the code field: the new page goes into `host` around the
 * same textarea, which never leaves the document (a field taken out or moved
 * loses the browser's undo). Each node on the way down stays and takes the
 * new one's attributes; the nodes beside the way are the new page's. False,
 * with nothing changed, when the new page has no field with the same script
 * and code at the same place.
 */
export function repaintAround(host, next, area) {
  const fresh = next?.querySelector?.('[data-script-code]');
  if (!host || !area?.isConnected || !fresh || fresh.dataset.scriptId !== area.dataset.scriptId || fresh.value !== area.value) return false;
  const was = [];
  for (let node = area; node && node !== host; node = node.parentNode) was.unshift(node);
  const now = [];
  for (let node = fresh; node; node = node.parentNode) now.unshift(node);
  if (was[0]?.parentNode !== host || now[0] !== next || was.length !== now.length) return false;
  if (was.some((node, at) => node.nodeName !== now[at].nodeName)) return false;
  for (const node of [...host.childNodes]) if (node !== was[0]) node.remove();
  for (let at = 0; at < was.length; at += 1) {
    const [old, young] = [was[at], now[at]];
    for (const { name } of [...old.attributes]) if (!young.hasAttribute(name)) old.removeAttribute(name);
    for (const { name, value } of [...young.attributes]) if (old.getAttribute(name) !== value) old.setAttribute(name, value);
    if (old === area) break;
    const [keep, mate] = [was[at + 1], now[at + 1]];
    for (const node of [...old.childNodes]) if (node !== keep) node.remove();
    const before = [];
    for (let node = mate.previousSibling; node; node = node.previousSibling) before.unshift(node);
    const after = [];
    for (let node = mate.nextSibling; node; node = node.nextSibling) after.push(node);
    keep.before(...before);
    keep.after(...after);
  }
  area.readOnly = fresh.readOnly;
  area.rows = fresh.rows;
  return true;
}

// ─── Keys ────────────────────────────────────────────────────────────────────

/** The indent one Tab adds: four spaces where the language's custom is four, else two. */
export function indentUnitOf(name) {
  return ['py', 'ps1', 'cmd', 'bat'].includes(endingOf(name)) ? '    ' : '  ';
}

const lineStartOf = (value, at) => value.lastIndexOf('\n', at - 1) + 1;

/**
 * Tab or Shift+Tab (`outdent`) at a selection, as one edit { from, to, text,
 * selStart, selEnd } or null (nothing to take away). No selection: Tab
 * inserts the unit at the caret. A selection: every line it touches moves
 * (a selection that ends at a line's start leaves that line).
 */
export function indentEdit(value, start, end, { outdent = false, unit = '  ' } = {}) {
  const text = String(value ?? '');
  if (!outdent && start === end) return { from: start, to: end, text: unit, selStart: start + unit.length, selEnd: start + unit.length };
  const from = lineStartOf(text, start);
  let last = end > start && text[end - 1] === '\n' ? end - 1 : end;
  if (last < from) last = from;
  const lineEnd = text.indexOf('\n', last);
  const to = lineEnd < 0 ? text.length : lineEnd;
  const lines = text.slice(from, to).split('\n');
  const width = unit === '\t' ? 1 : unit.length;
  const moved = lines.map((line) => {
    if (!outdent) return { line: line ? unit + line : line, delta: line ? unit.length : 0 };
    const lead = /^(\t| +)/.exec(line)?.[0] || '';
    const take = lead.startsWith('\t') ? 1 : Math.min(lead.length, width);
    return { line: line.slice(take), delta: -take };
  });
  if (outdent && moved.every((entry) => entry.delta === 0)) return null;
  const firstDelta = moved[0].delta;
  const total = moved.reduce((sum, entry) => sum + entry.delta, 0);
  const selStart = start === end ? Math.max(from, start + firstDelta) : Math.max(from, start + (start > from ? firstDelta : 0));
  const selEnd = start === end ? selStart : end + total;
  return { from, to, text: moved.map((entry) => entry.line).join('\n'), selStart, selEnd };
}

/** Enter: a line break and the indent of the line the caret is on. */
export function enterEdit(value, start, end) {
  const text = String(value ?? '');
  const from = lineStartOf(text, start);
  const indent = /^[ \t]*/.exec(text.slice(from, start))[0];
  const insert = `\n${indent}`;
  return { from: start, to: end, text: insert, selStart: start + insert.length, selEnd: start + insert.length };
}

/**
 * One edit into the textarea the way the browser's undo keeps it: the range
 * selected, then insertText; where the browser has no insertText,
 * setRangeText and an input event. Never by setting `value`.
 */
export function applyEdit(area, edit, doc = area?.ownerDocument) {
  if (!area || !edit) return false;
  area.focus();
  area.setSelectionRange(edit.from, edit.to);
  let done = false;
  try {
    done = !!doc?.execCommand?.('insertText', false, edit.text);
  } catch {}
  if (!done) {
    area.setRangeText(edit.text, edit.from, edit.to, 'end');
    area.dispatchEvent(new (doc?.defaultView?.Event || Event)('input', { bubbles: true }));
  }
  area.setSelectionRange(edit.selStart, edit.selEnd);
  return true;
}

/**
 * A key in the code field: true when it was one of the field's own (Tab,
 * Shift+Tab, Enter; the caller lets it be). Escape arms the next Tab to
 * leave the field, as the browser's Tab would.
 */
export function scriptFieldKey(event, area, { name = '', doc = area?.ownerDocument } = {}) {
  if (!area || area.readOnly || event.altKey || event.ctrlKey || event.metaKey || event.isComposing) return false;
  if (event.key === 'Escape') {
    area.dataset.tabLeaves = '1';
    return false;
  }
  const leaves = area.dataset.tabLeaves === '1';
  delete area.dataset.tabLeaves;
  if (event.key === 'Tab') {
    if (leaves) return false;
    event.preventDefault();
    const edit = indentEdit(area.value, area.selectionStart, area.selectionEnd, { outdent: event.shiftKey, unit: indentUnitOf(name) });
    if (edit) applyEdit(area, edit, doc);
    return true;
  }
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault();
    applyEdit(area, enterEdit(area.value, area.selectionStart, area.selectionEnd), doc);
    return true;
  }
  return false;
}

// ─── Texts ───────────────────────────────────────────────────────────────────

function actorWho(by) {
  if (!by || typeof by !== 'object') return '';
  if (by.kind === 'person') return 'you (another tab)';
  const session = toText(by.conversationId);
  const relay = toText(by.relayName);
  if (!session) return relay ? `an agent on ${relay}` : 'an agent';
  return `session ${session.slice(0, 8)}${relay ? ` on ${relay}` : ''}`;
}

/** The script's conflict banner from PIPELINE_CONFLICT's details (or a socket event's version). */
export function scriptConflictText(name, details) {
  const version = Number(details?.version);
  const who = actorWho(details?.by);
  return `The script ${toText(name) || 'here'} was changed elsewhere${who ? ` by ${who}` : ''}${Number.isFinite(version) ? `; it is at revision ${version} now` : ''}.`;
}

/** The segments that use a script, for its row: "used by a, b" or "not used". */
export function usedByText(summary) {
  const segments = Array.isArray(summary?.usedBy) ? summary.usedBy.filter((key) => toText(key)) : [];
  return segments.length ? `used by ${segments.join(', ')}` : 'not used';
}

/** Why a script cannot be deleted now ('' when it can): the segments that run it. */
export function deleteRefusal(summary) {
  const segments = Array.isArray(summary?.usedBy) ? summary.usedBy.filter((key) => toText(key)) : [];
  if (!segments.length) return '';
  return `${toText(summary.name)} is used by segment${segments.length > 1 ? 's' : ''} ${segments.join(', ')}: point ${segments.length > 1 ? 'them' : 'it'} at another script or a program first.`;
}

/**
 * A new script segment: it starts with the first choice, a script of this
 * pipeline (the first one, if any), instead of a placeholder command.
 */
export function scriptSegmentStart(segment, scripts = []) {
  if (!segment || segment.type !== 'script') return segment;
  const { command, ...rest } = segment;
  const first = (Array.isArray(scripts) ? scripts : []).map((entry) => toText(entry?.name)).find(Boolean);
  return first ? { ...rest, script: first } : rest;
}

// ─── The tab ─────────────────────────────────────────────────────────────────

function nameForm(doc, { kind, value = '', error = '' }) {
  const form = el(doc, 'form', 'pipelines-new-form pipeline-script-form');
  form.dataset[kind === 'new' ? 'scriptNewForm' : 'scriptRenameForm'] = '1';
  const input = el(doc, 'input', 'pipelines-input');
  input.name = 'name';
  input.required = true;
  input.maxLength = 64;
  input.placeholder = 'name, e.g. build.py';
  input.value = value;
  input.setAttribute('aria-label', kind === 'new' ? 'New script name' : 'New name');
  const go = el(doc, 'button', 'chat-title-action-btn', kind === 'new' ? 'Create' : 'Rename');
  go.type = 'submit';
  form.append(input, go, button(doc, 'chat-title-action-btn', 'Cancel', kind === 'new' ? { scriptNewCancel: '1' } : { scriptRenameCancel: '1' }));
  if (error) form.append(el(doc, 'p', 'pipelines-problem', error));
  return form;
}

function renderList(doc, state, { readOnly }) {
  const side = el(doc, 'div', 'pipeline-scripts-list');
  if (!readOnly) {
    const bar = el(doc, 'div', 'pipelines-toolbar');
    bar.append(button(doc, 'chat-title-action-btn', '+ New script', { scriptNew: '1' }));
    side.append(bar);
    if (state.creating) side.append(nameForm(doc, { kind: 'new', value: state.creating.name, error: state.creating.error }));
  }
  if (state.failed) side.append(el(doc, 'p', 'pipelines-problem', `The scripts could not be loaded: ${state.failed}`));
  else if (state.loading && !state.list.length) side.append(el(doc, 'p', 'pipelines-empty', 'Loading…'));
  else if (!state.list.length) side.append(el(doc, 'p', 'pipelines-empty', 'No scripts yet.'));
  if (state.list.length) {
    const list = el(doc, 'ul', 'pipeline-scripts-items');
    for (const entry of state.list) {
      const item = el(doc, 'li', '');
      const open = state.current?.id === entry.id;
      const pick = button(doc, `pipeline-script-item${open ? ' is-open' : ''}`, '', { scriptPick: toText(entry.id) });
      if (open) pick.setAttribute('aria-current', 'true');
      pick.append(el(doc, 'span', 'pipeline-name', toText(entry.name)));
      if (open && state.current.dirty) pick.append(el(doc, 'span', 'pipeline-dirty', 'unsaved'));
      const facts = el(doc, 'span', 'pipeline-row-facts');
      facts.append(el(doc, 'span', '', plural(Number(entry.lines) || 0, 'line', 'lines')));
      facts.append(el(doc, 'span', Array.isArray(entry.usedBy) && entry.usedBy.length ? '' : 'pipeline-script-unused', usedByText(entry)));
      pick.append(facts);
      item.append(pick);
      list.append(item);
    }
    side.append(list);
  }
  if (state.deleted?.length) side.append(renderDeleted(doc, state));
  return side;
}

/** The deleted scripts, folded at the list's end: each opens with its history and Restore. */
function renderDeleted(doc, state) {
  const box = el(doc, 'div', 'pipeline-scripts-deleted');
  const toggle = button(doc, 'pipeline-scripts-deleted-toggle', `${state.deletedOpen ? '▾' : '▸'} Deleted (${state.deleted.length})`, { scriptDeletedToggle: '1' });
  toggle.setAttribute('aria-expanded', state.deletedOpen ? 'true' : 'false');
  box.append(toggle);
  if (!state.deletedOpen) return box;
  const list = el(doc, 'ul', 'pipeline-scripts-items');
  for (const entry of state.deleted) {
    const item = el(doc, 'li', '');
    const open = state.current?.id === entry.id;
    const pick = button(doc, `pipeline-script-item is-deleted${open ? ' is-open' : ''}`, '', { scriptPick: toText(entry.id) });
    if (open) pick.setAttribute('aria-current', 'true');
    pick.append(el(doc, 'span', 'pipeline-name', toText(entry.name)));
    const facts = el(doc, 'span', 'pipeline-row-facts');
    facts.append(el(doc, 'span', '', plural(Number(entry.lines) || 0, 'line', 'lines')));
    const day = String(entry.deletedAt || '').slice(0, 10);
    if (day) facts.append(el(doc, 'span', '', `deleted ${day}`));
    pick.append(facts);
    item.append(pick);
    list.append(item);
  }
  box.append(list);
  return box;
}

function renderCodeField(doc, current, { readOnly, hljs }) {
  const frame = el(doc, 'div', 'pipeline-text-frame pipeline-script-frame');
  const gutter = el(doc, 'div', 'pipeline-text-gutter');
  gutter.setAttribute('aria-hidden', 'true');
  const code = String(current.draft ?? '');
  gutterLines(doc, gutter, code.split('\n').length);
  const stack = el(doc, 'div', 'pipeline-script-stack');
  const pre = el(doc, 'pre', 'pipeline-script-pre');
  pre.setAttribute('aria-hidden', 'true');
  pre.append(codeNode(doc, code, current.name, hljs));
  const area = el(doc, 'textarea', 'pipeline-text-area pipeline-script-area');
  area.value = code;
  // The caret at the start: a field set by script has it at the end, and focus by key would scroll there.
  area.setSelectionRange(0, 0);
  area.spellcheck = false;
  area.wrap = 'off';
  area.readOnly = readOnly;
  area.dataset.scriptCode = '1';
  area.dataset.scriptId = toText(current.id);
  area.id = `pipeline-script-area-${toText(current.id)}`;
  area.setAttribute('autocapitalize', 'off');
  area.setAttribute('autocomplete', 'off');
  area.rows = Math.max(12, code.split('\n').length + 1);
  area.title = 'Tab indents, Shift+Tab takes the indent away; press Escape, then Tab, to leave the field.';
  stack.append(pre, area);
  frame.append(gutter, stack);
  const label = el(doc, 'label', 'pipelines-field-text pipeline-text-label', `Code of ${toText(current.name)}`);
  label.htmlFor = area.id;
  return { label, frame };
}

function renderCurrent(doc, state, { readOnly, pipelineDirty, hljs }) {
  const main = el(doc, 'div', 'pipeline-scripts-main');
  const current = state.current;
  if (state.notice) main.append(el(doc, 'p', 'pipeline-banner is-notice', state.notice));
  if (!current) {
    main.append(el(doc, 'p', 'pipelines-empty', state.list.length ? 'Pick a script to edit it.' : 'A script step runs one of these by name.'));
    return main;
  }
  if (current.loading) {
    main.append(el(doc, 'p', 'pipelines-empty', 'Loading…'));
    return main;
  }
  if (current.failed) {
    main.append(el(doc, 'p', 'pipelines-problem', current.failed));
    return main;
  }
  const deleted = !!current.deletedAt;
  const fixed = readOnly || deleted;
  const head = el(doc, 'div', 'pipeline-editor-head');
  const title = el(doc, 'div', 'pipeline-editor-title');
  title.append(el(doc, 'span', 'pipeline-name', toText(current.name)));
  title.append(el(doc, 'span', 'pipeline-version', `revision ${Number(current.version) || 1}`));
  if (deleted) title.append(el(doc, 'span', 'pipeline-warn-badge', 'deleted'));
  if (current.dirty) title.append(el(doc, 'span', 'pipeline-dirty', 'unsaved code'));
  head.append(title);
  const actions = el(doc, 'div', 'pipeline-editor-actions');
  actions.append(state.view === 'history'
    ? button(doc, 'chat-title-action-btn', 'Code', { scriptCodeView: '1' })
    : button(doc, 'chat-title-action-btn', 'History', { scriptHistory: '1' }));
  if (!fixed) {
    const rename = button(doc, 'chat-title-action-btn', 'Rename…', { scriptRename: '1' });
    rename.disabled = !!state.renaming || current.saving;
    if (pipelineDirty) {
      rename.disabled = true;
      rename.title = 'Save the pipeline first: a rename also changes the steps that use the script.';
    }
    actions.append(rename, button(doc, 'chat-title-action-btn is-danger', 'Delete…', { scriptDelete: '1' }));
  }
  if (deleted && !readOnly) actions.append(button(doc, 'chat-title-action-btn', 'Restore', { scriptRestore: '1' }));
  head.append(actions);
  main.append(head);
  if (state.renaming && !fixed) main.append(nameForm(doc, { kind: 'rename', value: state.renaming.name, error: state.renaming.error }));
  if (deleted) main.append(el(doc, 'p', 'pipeline-banner is-warn', `This script was deleted. Its history stays${readOnly ? '' : '; Restore brings it back under its name while that is free'}.`));
  if (current.notice) main.append(el(doc, 'p', 'pipeline-banner is-notice', current.notice));
  if (current.conflict) {
    const banner = el(doc, 'div', 'pipeline-banner is-warn pipeline-script-conflict');
    // Said at once by a screen reader: it came from elsewhere, not from a key.
    banner.setAttribute('role', 'alert');
    banner.append(el(doc, 'span', '', current.conflict.text));
    banner.append(button(doc, 'chat-title-action-btn', 'Load theirs (drop mine)', { scriptReload: '1' }));
    banner.append(button(doc, 'chat-title-action-btn', 'Keep mine', { scriptKeepMine: '1' }));
    main.append(banner);
  }
  if (state.view === 'history') {
    main.append(renderHistory(doc, {
      ...state.history,
      version: Number(current.version) || 0,
      readOnly: fixed || current.dirty,
      data: { rev: 'scriptRev', revert: 'scriptRevert', older: 'scriptOlder' },
      noChange: '(no change in the code)',
    }));
    return main;
  }
  const { label, frame } = renderCodeField(doc, current, { readOnly: fixed, hljs });
  main.append(label, frame);
  if (!fixed) {
    const row = el(doc, 'div', 'pipeline-script-save');
    const note = el(doc, 'input', 'pipelines-input');
    note.type = 'text';
    note.placeholder = 'Note (optional)';
    note.value = current.note || '';
    note.maxLength = 500;
    note.dataset.scriptNote = '1';
    note.setAttribute('aria-label', 'Note for this revision');
    const save = button(doc, 'chat-title-action-btn is-primary', current.saving ? 'Saving…' : 'Save script', { scriptSave: '1' });
    save.disabled = !!current.saving || !current.dirty;
    row.append(note, save);
    main.append(row);
  }
  return main;
}

/** The unsaved marks and the Save button of the open script, set in place. */
export function paintScriptDirty(root, current, doc) {
  if (!root || !current) return;
  const save = root.querySelector('[data-script-save]');
  if (save) save.disabled = !!current.saving || !current.dirty;
  const marks = [
    [root.querySelector('.pipeline-script-item.is-open'), 'unsaved'],
    [root.querySelector('.pipeline-scripts-main .pipeline-editor-title'), 'unsaved code'],
  ];
  for (const [host, text] of marks) {
    if (!host) continue;
    const mark = host.querySelector(':scope > .pipeline-dirty');
    if (current.dirty && !mark) host.querySelector(':scope > .pipeline-name')?.after(el(doc, 'span', 'pipeline-dirty', text));
    else if (!current.dirty && mark) mark.remove();
  }
}

/**
 * The Scripts tab: the list (name, lines, the segments that use it or "not
 * used", New script) and the open script (its head with Rename, Delete and
 * History, the code field and its Save with a note, or its history).
 * `readOnly` (a narrow screen): the list on top, nothing to change.
 */
export function renderScriptsTab(doc, state, { readOnly = false, pipelineDirty = false, hljs = globalThis.hljs } = {}) {
  const root = el(doc, 'div', `pipeline-scripts${readOnly ? ' is-narrow' : ''}`);
  root.append(renderList(doc, state, { readOnly }), renderCurrent(doc, state, { readOnly, pipelineDirty, hljs }));
  return root;
}

// ─── The actions ─────────────────────────────────────────────────────────────

const LEAVE_SCRIPT = (name) => `Leave ${name}? Its unsaved code is lost.`;

export function freshScriptsState() {
  return {
    list: [],
    deleted: [],
    deletedOpen: false,
    loaded: false,
    loading: false,
    failed: '',
    current: null,
    view: 'code',
    history: { revisions: [], nextBefore: null, loading: false, failed: '', open: null },
    creating: null,
    renaming: null,
    notice: '',
  };
}

/**
 * The Scripts tab's actions. `editor()` answers the open pipeline editor;
 * `ownWrite(run)` marks a write whose socket event is no change from
 * elsewhere; `scriptsChanged({ renamed })` asks the editor to read the
 * pipeline again (its problems, and its text after a rename);
 * `assignScript(segment, name)` points a segment at a new script.
 */
export function createScriptEditor({
  request,
  pipelineUrl,
  editor,
  renderNow,
  ownWrite = (run) => run(),
  scriptsChanged = () => {},
  assignScript = () => {},
  confirm = (text) => globalThis.confirm?.(text),
  doc = () => globalThis.document,
  hljs = () => globalThis.hljs,
  narrow = () => false,
}) {
  const state = () => {
    const open = editor();
    if (!open) return null;
    if (!open.scripts) open.scripts = freshScriptsState();
    return open.scripts;
  };
  const scriptUrl = (open, id, rest = '') => pipelineUrl(open.id, `/scripts${id ? `/${encodeURIComponent(id)}` : ''}${rest}`);
  const dirty = () => !!editor()?.scripts?.current?.dirty;
  /** Whether the open script may be left: asked when its code is unsaved. */
  const mayLeave = () => {
    const current = editor()?.scripts?.current;
    return !current?.dirty || !!confirm(LEAVE_SCRIPT(current.name));
  };

  // A write of the tab. Its own socket event can come before its answer; what
  // is heard meanwhile waits (noteChange) and is weighed once the answer is
  // in (settle): a version past the answer's is a change from elsewhere.
  async function write(run) {
    const scripts = state();
    scripts.writes = (scripts.writes || 0) + 1;
    try {
      return await ownWrite(run);
    } finally {
      scripts.writes -= 1;
    }
  }

  /** The open script changed elsewhere: read again, or the banner over unsaved code. */
  function changedElsewhere(current, version) {
    if (current.dirty) {
      current.conflict = { text: scriptConflictText(current.name, { version }) };
      renderNow();
    } else {
      void select(current.id, { force: true });
    }
  }

  /** After a write's answer or a read: the open script's heard version past its own is from elsewhere. */
  function settle() {
    const scripts = state();
    const current = scripts?.current;
    if (!scripts || scripts.writes || current?.loading) return;
    const heard = Number(scripts.heard?.[current?.id]);
    scripts.heard = {};
    if (current?.id && heard > Number(current.version)) changedElsewhere(current, heard);
  }

  async function load() {
    const open = editor();
    const scripts = state();
    if (!scripts) return;
    scripts.loading = true;
    renderNow();
    // The deleted ones come along, for the folded Deleted entry.
    const answer = await request('GET', scriptUrl(open, '', '?deleted=1'));
    if (editor() !== open) return;
    scripts.loading = false;
    if (answer.ok && Array.isArray(answer.body?.scripts)) {
      scripts.list = answer.body.scripts.filter((entry) => !entry.deletedAt);
      scripts.deleted = answer.body.scripts.filter((entry) => entry.deletedAt);
      scripts.loaded = true;
      scripts.failed = '';
    } else if (!answer.ok) {
      scripts.failed = answer.error;
    }
    renderNow();
  }

  async function select(id, { force = false } = {}) {
    const open = editor();
    const scripts = state();
    if (!scripts || !id) return false;
    if (!force && scripts.current?.id === id && !scripts.current.failed) return true;
    if (!force && !mayLeave()) return false;
    scripts.current = { id, name: [...scripts.list, ...scripts.deleted].find((entry) => entry.id === id)?.name || '', loading: true };
    scripts.view = 'code';
    scripts.renaming = null;
    scripts.history = freshScriptsState().history;
    renderNow();
    const answer = await request('GET', scriptUrl(open, id));
    if (editor() !== open || scripts.current?.id !== id) return false;
    if (!answer.ok) {
      scripts.current = { id, name: scripts.current.name, failed: answer.code === 'script_not_found' ? 'That script is not in this pipeline.' : `The script could not be read: ${answer.error}` };
      renderNow();
      settle();
      return false;
    }
    take(answer.body.script);
    renderNow();
    settle();
    return true;
  }

  function take(script) {
    const scripts = state();
    scripts.current = {
      id: script.id,
      name: script.name,
      version: script.version,
      code: String(script.code ?? ''),
      draft: String(script.code ?? ''),
      dirty: false,
      deletedAt: script.deletedAt || null,
      note: '',
      saving: false,
      conflict: null,
      notice: '',
    };
  }

  async function save() {
    const open = editor();
    const current = state()?.current;
    if (!current?.id || current.saving || !current.dirty || current.deletedAt) return;
    current.saving = true;
    renderNow();
    const sent = current.draft;
    const answer = await write(() => request('PATCH', scriptUrl(open, current.id), { code: sent, version: current.version, ...(toText(current.note) ? { note: current.note } : {}) }));
    // Another script open now: what was heard for it meanwhile is weighed all the same.
    if (editor() !== open || state().current !== current) return settle();
    current.saving = false;
    if (!answer.ok) {
      if (answer.code === 'PIPELINE_CONFLICT') current.conflict = { text: scriptConflictText(current.name, answer.details) };
      else current.notice = `Not saved: ${answer.error}`;
      renderNow();
      settle();
      return;
    }
    current.version = answer.body.version;
    current.code = sent;
    current.dirty = current.draft !== sent;
    current.note = '';
    current.conflict = null;
    current.notice = answer.body.unchanged ? 'Nothing to save.' : `Saved as revision ${answer.body.version}.`;
    renderNow();
    settle();
    await load();
    scriptsChanged({ renamed: false });
  }

  /** Load theirs: the newest code replaces the unsaved one. */
  async function loadTheirs() {
    const current = state()?.current;
    if (!current?.id) return;
    await select(current.id, { force: true });
  }

  /** Keep mine: the next Save goes over the newest revision, which stays in the history. */
  async function keepMine() {
    const open = editor();
    const current = state()?.current;
    if (!current?.id) return;
    const answer = await request('GET', scriptUrl(open, current.id));
    if (editor() !== open || state().current !== current || !answer.ok) return;
    current.version = answer.body.script.version;
    current.code = String(answer.body.script.code ?? '');
    current.dirty = current.draft !== current.code;
    current.conflict = null;
    current.notice = `Saving now replaces revision ${current.version}; it stays in the history.`;
    renderNow();
  }

  async function create(name) {
    const open = editor();
    const scripts = state();
    if (!scripts?.creating) return;
    const wanted = toText(name);
    scripts.creating = { ...scripts.creating, name: wanted, error: '' };
    if (!wanted) return;
    // The new script opens in place of this one: unsaved code is asked about first.
    if (!mayLeave()) return;
    const answer = await write(() => request('POST', scriptUrl(open), { name: wanted, code: '' }));
    if (editor() !== open) return;
    if (!answer.ok) {
      scripts.creating = { ...scripts.creating, error: answer.error };
      renderNow();
      settle();
      return;
    }
    const segment = scripts.creating.segment;
    scripts.creating = null;
    scripts.notice = '';
    await load();
    await select(answer.body.scriptId, { force: true });
    if (segment) assignScript(segment, answer.body.name);
    scriptsChanged({ renamed: false });
  }

  async function rename(name) {
    const open = editor();
    const scripts = state();
    const current = scripts?.current;
    if (!current?.id || !scripts.renaming) return;
    const wanted = toText(name);
    scripts.renaming = { name: wanted, error: '' };
    if (!wanted || wanted === current.name) {
      scripts.renaming = null;
      return renderNow();
    }
    if (open.dirty) {
      scripts.renaming = { name: wanted, error: 'Save the pipeline first: a rename also changes the steps that use the script.' };
      return renderNow();
    }
    const answer = await write(() => request('POST', scriptUrl(open, current.id, '/rename'), { name: wanted, version: current.version, pipelineVersion: open.pipeline.version }));
    if (editor() !== open || scripts.current !== current) return settle();
    if (!answer.ok) {
      const error = answer.code === 'PIPELINE_CONFLICT'
        ? (answer.details?.scriptId ? scriptConflictText(current.name, answer.details) : 'The pipeline was changed elsewhere; load it again first.')
        : answer.error;
      scripts.renaming = { name: wanted, error };
      renderNow();
      settle();
      return;
    }
    scripts.renaming = null;
    current.name = answer.body.name;
    current.version = answer.body.version;
    current.notice = answer.body.pipelineRev ? `Renamed; the steps that use it now name ${answer.body.name}.` : `Renamed to ${answer.body.name}.`;
    renderNow();
    settle();
    // The pipeline's new revision is known before the list is read: its event, coming meanwhile, is ours.
    scriptsChanged({ renamed: !!answer.body.pipelineRev, pipelineVersion: answer.body.pipelineRev || null });
    await load();
  }

  async function remove() {
    const open = editor();
    const scripts = state();
    const current = scripts?.current;
    if (!current?.id) return;
    // A script a step runs is not deleted: the steps would point at nothing.
    const summary = scripts.list.find((entry) => entry.id === current.id) || { name: current.name, usedBy: [] };
    const refusal = deleteRefusal({ ...summary, name: current.name });
    if (refusal) {
      current.notice = refusal;
      return renderNow();
    }
    const lost = current.dirty ? ' Its unsaved code is lost.' : '';
    if (!confirm(`Delete script ${current.name}? It is kept with its history and can be restored.${lost}`)) return;
    const answer = await write(() => request('DELETE', scriptUrl(open, current.id, `?version=${encodeURIComponent(current.version)}`)));
    if (editor() !== open || scripts.current !== current) return settle();
    if (!answer.ok) {
      if (answer.code === 'script_in_use') current.notice = deleteRefusal({ name: current.name, usedBy: answer.details?.segments || [] }) || answer.error;
      else if (answer.code === 'PIPELINE_CONFLICT') current.conflict = { text: scriptConflictText(current.name, answer.details) };
      else current.notice = `Not deleted: ${answer.error}`;
      renderNow();
      settle();
      return;
    }
    scripts.current = null;
    scripts.notice = `Script ${current.name} was deleted.`;
    settle();
    await load();
    scriptsChanged({ renamed: false });
  }

  async function restore() {
    const open = editor();
    const scripts = state();
    const current = scripts?.current;
    if (!current?.id || !current.deletedAt) return;
    const answer = await write(() => request('POST', scriptUrl(open, current.id, '/restore'), { version: current.version }));
    if (editor() !== open || scripts.current !== current) return settle();
    if (!answer.ok) {
      current.notice = `Not restored: ${answer.error}`;
      renderNow();
      settle();
      return;
    }
    await load();
    await select(current.id, { force: true });
    if (state().current) state().current.notice = `Restored as revision ${answer.body.version}.`;
    renderNow();
    scriptsChanged({ renamed: false });
  }

  async function loadHistory({ before = null } = {}) {
    const open = editor();
    const scripts = state();
    const current = scripts?.current;
    if (!current?.id) return;
    scripts.history.loading = true;
    renderNow();
    const answer = await request('GET', scriptUrl(open, current.id, `/revisions${before ? `?before=${encodeURIComponent(before)}` : ''}`));
    if (editor() !== open || scripts.current !== current) return;
    scripts.history.loading = false;
    if (!answer.ok) scripts.history.failed = answer.error;
    else {
      scripts.history.failed = '';
      scripts.history.revisions = before ? [...scripts.history.revisions, ...answer.body.revisions] : answer.body.revisions;
      scripts.history.nextBefore = answer.body.nextBefore;
    }
    renderNow();
  }

  async function openRevision(rev, { toggle = true } = {}) {
    const open = editor();
    const scripts = state();
    const current = scripts?.current;
    if (!current?.id) return;
    if (toggle && scripts.history.open?.rev === rev) {
      scripts.history.open = null;
      return renderNow();
    }
    scripts.history.open = { rev, loading: true };
    renderNow();
    const answer = await request('GET', scriptUrl(open, current.id, `/revisions/${encodeURIComponent(rev)}`));
    if (editor() !== open || scripts.current !== current || scripts.history.open?.rev !== rev) return;
    scripts.history.open = answer.ok ? { rev, diff: answer.body.revision.diff, code: answer.body.revision.code } : { rev, failed: answer.error };
    renderNow();
  }

  async function revertTo(rev) {
    const open = editor();
    const scripts = state();
    const current = scripts?.current;
    if (!current?.id || current.dirty || !confirm(`Revert ${current.name} to revision ${rev}? This makes a new revision with its code.`)) return;
    const answer = await write(() => request('POST', scriptUrl(open, current.id, '/revert'), { rev, version: current.version }));
    if (editor() !== open || scripts.current !== current) return settle();
    if (!answer.ok) {
      if (answer.code === 'PIPELINE_CONFLICT') current.conflict = { text: scriptConflictText(current.name, answer.details) };
      else current.notice = `Not reverted: ${answer.error}`;
      renderNow();
      settle();
      return;
    }
    // Read again (what was heard meanwhile is weighed after that read).
    await select(current.id, { force: true });
    const now = state().current;
    if (now) {
      now.notice = `Reverted to revision ${rev} (now revision ${answer.body.version}).`;
      state().view = 'history';
      await loadHistory();
    }
    await load();
    scriptsChanged({ renamed: false });
  }

  /** The tab opened at a script's revision (a run's step): by id, so a renamed or deleted one is found. */
  async function openAt({ id, rev = null } = {}) {
    const scripts = state();
    if (!scripts || !id) return false;
    if (scripts.current?.id !== id && !mayLeave()) return false;
    if (!scripts.loaded) void load();
    if (scripts.current?.id !== id || scripts.current.failed) {
      if (!(await select(id, { force: true }))) return false;
    }
    if (!rev) return true;
    state().view = 'history';
    await loadHistory();
    await openRevision(Number(rev), { toggle: false });
    return true;
  }

  /** The panel's Edit script: the tab at that script, by name. */
  async function edit(name) {
    const scripts = state();
    if (!scripts) return false;
    if (!scripts.loaded) await load();
    const entry = state()?.list.find((item) => item.name === name);
    if (!entry) {
      state().notice = `There is no script ${name} in this pipeline.`;
      renderNow();
      return false;
    }
    return select(entry.id);
  }

  /** The panel's New script: the tab with the name form, the new script then set on `segment`. */
  function startNew({ segment = '', name = '' } = {}) {
    const scripts = state();
    if (!scripts) return;
    scripts.creating = { name, error: '', segment };
    if (!scripts.loaded) void load();
    renderNow();
  }

  return {
    load,
    dirty,
    mayLeave,
    openAt,
    edit,
    startNew,
    /** The scripts as the panel and the checks know them: the tab's list once loaded, else the pipeline's. */
    list() {
      const open = editor();
      if (open?.scripts?.loaded) return open.scripts.list;
      return Array.isArray(open?.pipeline?.scripts) ? open.pipeline.scripts : [];
    },
    body({ readOnly = false } = {}) {
      const scripts = state() || freshScriptsState();
      return renderScriptsTab(doc(), scripts, { readOnly, pipelineDirty: !!editor()?.dirty, hljs: hljs() });
    },
    /** A click inside the editor: true when it was one of the tab's. */
    click(hit) {
      const scripts = state();
      if (!scripts) return false;
      const fixed = narrow();
      let node;
      if (hit('[data-script-new]')) {
        if (fixed) return true;
        scripts.creating = { name: '', error: '', segment: '' };
        renderNow();
      } else if (hit('[data-script-new-cancel]')) {
        scripts.creating = null;
        renderNow();
      } else if (hit('[data-script-deleted-toggle]')) {
        scripts.deletedOpen = !scripts.deletedOpen;
        renderNow();
      } else if ((node = hit('[data-script-pick]'))) {
        void select(node.dataset.scriptPick);
      } else if (hit('[data-script-save]')) {
        if (!fixed) void save();
      } else if (hit('[data-script-rename]')) {
        if (fixed || !scripts.current) return true;
        scripts.renaming = { name: scripts.current.name, error: '' };
        renderNow();
      } else if (hit('[data-script-rename-cancel]')) {
        scripts.renaming = null;
        renderNow();
      } else if (hit('[data-script-delete]')) {
        if (!fixed) void remove();
      } else if (hit('[data-script-restore]')) {
        if (!fixed) void restore();
      } else if (hit('[data-script-history]')) {
        scripts.view = 'history';
        void loadHistory();
      } else if (hit('[data-script-code-view]')) {
        scripts.view = 'code';
        renderNow();
      } else if (hit('[data-script-reload]')) {
        void loadTheirs();
      } else if (hit('[data-script-keep-mine]')) {
        void keepMine();
      } else if ((node = hit('[data-script-rev]'))) {
        void openRevision(Number(node.dataset.scriptRev));
      } else if ((node = hit('[data-script-revert]'))) {
        if (!fixed) void revertTo(Number(node.dataset.scriptRevert));
      } else if ((node = hit('[data-script-older]'))) {
        void loadHistory({ before: Number(node.dataset.scriptOlder) });
      } else {
        return false;
      }
      return true;
    },
    /** A form sent inside the editor: true when it was the tab's (New, Rename). */
    submit(form) {
      if (!state() || narrow()) return false;
      const name = String(form?.elements?.name?.value || '');
      if (form?.matches?.('[data-script-new-form]')) void create(name);
      else if (form?.matches?.('[data-script-rename-form]')) void rename(name);
      else return false;
      return true;
    },
    /** Typing in the code field or the note: the draft follows, painted in place. */
    input(target) {
      const current = editor()?.scripts?.current;
      if (!current || !target?.matches) return false;
      if (target.matches('[data-script-note]')) {
        current.note = target.value;
        return true;
      }
      if (!target.matches('[data-script-code]') || target.dataset.scriptId !== current.id) return false;
      const was = current.dirty;
      current.draft = target.value;
      current.dirty = current.draft !== current.code;
      paintScriptCode(target.closest('.pipeline-script-frame'), current.draft, current.name, hljs());
      // In place, not a repaint: moving the field in the page empties the browser's undo.
      if (was !== current.dirty) paintScriptDirty(target.closest('.pipeline-scripts'), current, doc());
      return true;
    },
    /** A key in the code field (Tab, Shift+Tab, Enter, Escape). */
    key(event) {
      const area = event?.target;
      if (!area?.matches?.('[data-script-code]')) return false;
      return scriptFieldKey(event, area, { name: editor()?.scripts?.current?.name || '', doc: doc() });
    },
    /**
     * Before a repaint: the code field and the note as they are (focus,
     * caret, scroll, undo history). The repaint goes in around it
     * (`repaint(host, next, kept)`); after it, `restore(host, kept)` puts the
     * caret and the scroll back.
     */
    keep(host) {
      const area = host?.querySelector?.('[data-script-code]');
      const active = doc()?.activeElement;
      const note = active?.matches?.('[data-script-note]') ? { start: active.selectionStart, end: active.selectionEnd } : null;
      if (!area) return note ? { note } : null;
      const frame = area.closest('.pipeline-script-frame');
      return {
        area,
        focused: active === area,
        start: area.selectionStart,
        end: area.selectionEnd,
        top: frame?.scrollTop || 0,
        left: frame?.scrollLeft || 0,
        note,
      };
    },
    /** The new page `next` into `host` around the kept code field: false when it has to replace it all. */
    repaint(host, next, kept) {
      return !!kept?.area && repaintAround(host, next, kept.area);
    },
    restore(host, kept) {
      fitScrollPadding(host?.querySelector?.('.pipeline-script-frame'));
      if (!kept) return;
      const current = editor()?.scripts?.current;
      if (kept.note) {
        const note = host.querySelector('[data-script-note]');
        if (note) {
          note.focus();
          try { note.setSelectionRange(kept.note.start, kept.note.end); } catch {}
        }
      }
      const fresh = host.querySelector('[data-script-code]');
      if (!kept.area || !fresh || !current || fresh.dataset.scriptId !== kept.area.dataset.scriptId || kept.area.value !== current.draft) return;
      if (fresh !== kept.area) {
        kept.area.readOnly = fresh.readOnly;
        kept.area.rows = fresh.rows;
        fresh.replaceWith(kept.area);
      }
      const frame = kept.area.closest('.pipeline-script-frame');
      if (kept.focused) {
        kept.area.focus();
        kept.area.setSelectionRange(kept.start, kept.end);
      }
      if (frame) {
        frame.scrollTop = kept.top;
        frame.scrollLeft = kept.left;
      }
    },
    /**
     * Socket (pipelines_changed, action 'script'): the list reloads; the open
     * script changed elsewhere loads again, or shows its conflict banner
     * when its code is unsaved. Our own writes are at that version already;
     * one heard during an own write, or while the script is read, waits for
     * that answer (settle).
     */
    noteChange(detail) {
      const open = editor();
      if (detail?.action !== 'script' || !open?.id || detail.pipelineId !== open.id || !open.scripts) return false;
      void load();
      const scripts = open.scripts;
      const current = scripts.current;
      const changed = detail.script;
      if (scripts.writes || current?.loading) {
        const id = toText(changed?.id);
        if (id) scripts.heard = { ...scripts.heard, [id]: Math.max(Number(changed.version) || 0, Number(scripts.heard?.[id]) || 0) };
        return true;
      }
      if (!current?.id || changed?.id !== current.id || !(Number(changed.version) > Number(current.version))) return true;
      changedElsewhere(current, changed.version);
      return true;
    },
  };
}

// The tab's look; pipelines-ui.js adds it to the page with the others.
export const PIPELINE_SCRIPTS_CSS = `
  .pipeline-scripts { display: grid; grid-template-columns: minmax(calc(180px * var(--ui-scale)), 24%) minmax(0, 1fr); gap: calc(10px * var(--ui-scale)); align-items: start; min-width: 0; }
  .pipeline-scripts.is-narrow { grid-template-columns: minmax(0, 1fr); }
  @media (max-width: 760px) { .pipeline-scripts { grid-template-columns: minmax(0, 1fr); } }
  .pipeline-scripts-list, .pipeline-scripts-main { display: grid; gap: calc(8px * var(--ui-scale)); min-width: 0; }
  .pipeline-scripts-list .pipelines-toolbar { justify-content: flex-start; }
  .pipeline-scripts-items { list-style: none; margin: 0; padding: 0; display: grid; gap: calc(4px * var(--ui-scale)); }
  .pipeline-script-item { display: grid; gap: calc(2px * var(--ui-scale)); width: 100%; min-height: 44px; padding: calc(6px * var(--ui-scale)) calc(8px * var(--ui-scale)); border: 1px solid var(--border); border-radius: calc(8px * var(--ui-scale)); background: var(--bg2); color: var(--text); font: inherit; text-align: left; cursor: pointer; overflow-wrap: anywhere; }
  .pipeline-script-item:hover, .pipeline-script-item:focus-visible { border-color: var(--accent); outline: none; }
  .pipeline-script-item.is-open { border-color: var(--accent); }
  .pipeline-script-unused { font-style: italic; }
  .pipeline-script-conflict { display: flex; flex-wrap: wrap; align-items: center; gap: calc(6px * var(--ui-scale)); }
  .pipeline-script-conflict > span { flex: 1 1 16em; }
  .pipeline-scripts-deleted { margin-top: calc(8px * var(--ui-scale)); }
  .pipeline-scripts-deleted-toggle { min-height: 44px; padding: 0 calc(4px * var(--ui-scale)); border: 0; background: none; color: var(--muted); font: inherit; cursor: pointer; }
  .pipeline-scripts-deleted-toggle:focus-visible { outline: 2px solid var(--accent); }
  .pipeline-script-item.is-deleted { opacity: 0.8; border-style: dashed; }
  /* The code keeps highlight.js's github-dark colours in both themes, as the chat's code blocks do. */
  /* The line numbers stay at the left while a long line scrolls. */
  .pipeline-script-frame > .pipeline-text-gutter { position: sticky; left: 0; z-index: 1; }
  /* The code column is as wide as the longest line, so its dark background scrolls along with it. */
  .pipeline-script-frame { grid-template-columns: auto minmax(max-content, 1fr); }
  .pipeline-script-stack { display: grid; background: #0d1117; }
  .pipeline-script-stack > * { grid-area: 1 / 1; }
  .pipeline-script-pre, .pipeline-script-area { margin: 0; padding: calc(6px * var(--ui-scale)); font-family: var(--font-mono, monospace); font-size: 13px; line-height: ${LINE_PX}px; white-space: pre; tab-size: 4; letter-spacing: normal; word-spacing: normal; }
  .pipeline-script-pre { pointer-events: none; color: #c9d1d9; background: none; overflow: visible; }
  .pipeline-script-pre .pipeline-script-hl, .pipeline-script-pre .hljs { display: block; padding: 0; background: none; font: inherit; white-space: inherit; }
  .pipeline-script-area { width: 100%; height: 100%; box-sizing: border-box; color: transparent; caret-color: #c9d1d9; background: none; overflow: hidden; }
  .pipeline-script-area::selection { background: color-mix(in srgb, var(--accent) 35%, transparent); color: transparent; }
  .pipeline-script-area[readonly] { cursor: default; }
  .pipeline-script-save { display: flex; flex-wrap: wrap; gap: calc(6px * var(--ui-scale)); align-items: center; }
  .pipeline-script-save .pipelines-input { flex: 1 1 calc(220px * var(--ui-scale)); min-width: 0; }
`;
