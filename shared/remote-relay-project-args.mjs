// The project actions' arguments of relay_tool (shared/remote-relay-contract.mjs,
// which imports this): the checks of list_projects, read_project,
// update_project, update_slice, next_slice and propose_rule.
// SDK-free and side-effect free, like the contract.
//
// The shapes only. Text is handed on as given (trimmed): the project service
// keeps its own limits and says which one a value breaks. Keys inside a list
// item the action does not take are named in `ignoredInside`.

function toText(value) {
  return String(value ?? '').trim();
}

const PROJECT_ITEM_FIELDS = Object.freeze({
  milestones: Object.freeze(['add', 'update', 'order', 'park', 'unpark']),
  milestone: Object.freeze(['key', 'title', 'goal', 'after']),
  milestoneUpdate: Object.freeze(['milestone', 'key', 'title', 'goal', 'version']),
  slices: Object.freeze(['add', 'move', 'milestone', 'order']),
  slice: Object.freeze(['milestone', 'key', 'title', 'notes', 'spec_ref', 'depends_on', 'after', 'state', 'target_branch']),
  move: Object.freeze(['slice', 'milestone', 'after', 'version']),
  link: Object.freeze(['kind', 'ref', 'title']),
  merged: Object.freeze(['commit']),
  releases: Object.freeze(['add', 'update', 'put', 'remove', 'delete', 'close', 'notes']),
  release: Object.freeze(['key', 'title', 'goal', 'after']),
  releaseUpdate: Object.freeze(['release', 'key', 'title', 'goal', 'after', 'version']),
  releaseItems: Object.freeze(['release', 'milestones', 'slices', 'version']),
  releaseClose: Object.freeze(['release', 'release_version', 'commit', 'tag', 'notes', 'version']),
  releaseNotes: Object.freeze(['release', 'notes', 'version']),
  backfill: Object.freeze(['slices']),
  backfillSlice: Object.freeze(['milestone', 'key', 'title', 'state', 'commit', 'branch', 'note', 'target_branch']),
});

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/**
 * One project field: { ok, value } with value undefined when it is empty, or
 * { ok:false, error }. kind: text, list (of text), or flag.
 */
function projectField(input, key, kind, label = key) {
  const value = input?.[key];
  if (kind === 'flag') {
    if (value === undefined || value === null || value === false || value === '' || value === 'false') return { ok: true };
    if (value === true || value === 'true') return { ok: true, value: true };
    return { ok: false, error: `${label} must be true or false` };
  }
  if (kind === 'list') {
    if (value === undefined || value === null || value === '') return { ok: true };
    if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) return { ok: false, error: `${label} must be a list of text` };
    const items = value.map((item) => item.trim()).filter(Boolean);
    return { ok: true, value: items.length ? items : undefined };
  }
  if (kind === 'version') {
    if (value === undefined || value === null || value === '') return { ok: true };
    const number = typeof value === 'string' ? Number(value.trim()) : value;
    if (!Number.isInteger(number) || number < 1) return { ok: false, error: `${label} must be a whole number of at least 1 (the version read_project showed)` };
    return { ok: true, value: number };
  }
  if (value === undefined || value === null) return { ok: true };
  if (typeof value !== 'string') return { ok: false, error: `${label} must be text` };
  return { ok: true, value: value.trim() || undefined };
}

/** Copies the listed fields of `source` into `target`; the first error, or null. */
function copyProjectFields(source, target, fields, prefix = '') {
  for (const [key, kind] of fields) {
    const field = projectField(source, key, kind, `${prefix}${key}`);
    if (!field.ok) return field.error;
    if (field.value !== undefined) target[key] = field.value;
  }
  return null;
}

function readProjectItems(input, key, { itemFields, kinds, required, max, ignored, label, unknownKeys }) {
  const value = input?.[key];
  if (value === undefined || value === null || (Array.isArray(value) && !value.length)) return { ok: true };
  if (!Array.isArray(value) || value.some((item) => !isPlainObject(item))) return { ok: false, error: `${label} must be a list of objects` };
  if (value.length > max) return { ok: false, error: `${label} takes at most ${max} at a time` };
  const items = [];
  for (const [index, item] of value.entries()) {
    const prefix = `${label}[${index}].`;
    unknownKeys(item, itemFields, prefix, ignored);
    const out = {};
    const error = copyProjectFields(item, out, kinds, prefix);
    if (error) return { ok: false, error };
    const missing = required.find((name) => out[name] === undefined);
    if (missing) return { ok: false, error: `${prefix}${missing} is required` };
    items.push(out);
  }
  return { ok: true, value: items };
}

/**
 * The checks of one project action's arguments, put into `args`. `invalid`
 * and `isEmptyArgument` are the contract's; `views`, `sliceStates`,
 * `linkKinds` and `limits` its REMOTE_RELAY_PROJECT_* lists.
 */
export function validateProjectArgs(action, input, args, { invalid, isEmptyArgument, views, sliceStates, linkKinds, limits }) {
  const unknownKeys = (value, allowed, prefix, into) => {
    for (const key of Object.keys(value)) {
      if (!allowed.includes(key) && !isEmptyArgument(value[key])) into.push(`${prefix}${key}`.slice(0, 60));
    }
  };
  const projectItems = (source, key, options) => readProjectItems(source, key, { ...options, unknownKeys });
  if (action === 'list_projects') return { ok: true, action, args };
  const ignoredInside = [];
  const done = () => ({ ok: true, action, args, ...(ignoredInside.length ? { ignoredInside } : {}) });
  const own = (fields) => copyProjectFields(input, args, fields);
  let error = own([['project', 'text']]);
  if (error) return invalid(error);
  if (!args.project) {
    return invalid(`${action} needs project (its key or id${action === 'update_project' ? '; with create: true the new project\'s key' : ''})`);
  }
  if (action === 'next_slice') return done();
  if (action === 'propose_rule') {
    error = own([['text', 'text']]);
    if (error) return invalid(error);
    return args.text ? done() : invalid('propose_rule needs text: the one standing rule to put before the owner');
  }
  if (action === 'read_project') {
    error = own([['milestone', 'text'], ['view', 'text'], ['states', 'list'], ['slice', 'text']]);
    if (error) return invalid(error);
    if (args.slice !== undefined) {
      const other = ['view', 'states', 'milestone'].filter((name) => !isEmptyArgument(input?.[name]));
      if (other.length) return invalid(`read_project with slice reads that one slice and takes no ${other.join(', ')}: leave ${other.length > 1 ? 'them' : 'it'} out, or read without slice`);
      return done();
    }
    if (args.view !== undefined) {
      args.view = args.view.toLowerCase();
      if (!views.includes(args.view)) return invalid(`view must be one of: ${views.join(', ')}`);
      if (args.view === 'full') delete args.view;
    }
    if (args.states !== undefined) {
      if (args.view !== 'compact') return invalid('states goes with view "compact" (a full read lists every slice)');
      args.states = [...new Set(args.states.map((state) => state.toLowerCase()))];
      const unknown = args.states.filter((state) => !sliceStates.includes(state));
      if (unknown.length) return invalid(`states lists slice states: ${sliceStates.join(', ')}`);
    }
    return done();
  }
  if (action === 'update_project') {
    error = own([['create', 'flag'], ['name', 'text'], ['goal', 'text'], ['repo', 'text'], ['branch', 'text'], ['close_milestone', 'text'], ['propose', 'flag'], ['version', 'version']]);
    if (error) return invalid(error);
    if (args.create && !args.name) return invalid('update_project with create needs name');
    if ((args.repo === undefined) !== (args.branch === undefined)) {
      return invalid('update_project takes repo and branch together: the repository to propose and its branch');
    }
    for (const [key, itemKey] of [['milestones', 'milestone'], ['slices', 'slice']]) {
      const value = input?.[key];
      if (value === undefined || value === null || isEmptyArgument(value)) continue;
      if (!isPlainObject(value)) return invalid(`${key} must be an object`);
      unknownKeys(value, PROJECT_ITEM_FIELDS[key], `${key}.`, ignoredInside);
      const out = {};
      const added = projectItems(value, 'add', {
        itemFields: PROJECT_ITEM_FIELDS[itemKey],
        kinds: itemKey === 'milestone'
          ? [['key', 'text'], ['title', 'text'], ['goal', 'text'], ['after', 'text']]
          : [['milestone', 'text'], ['key', 'text'], ['title', 'text'], ['notes', 'text'], ['spec_ref', 'text'], ['depends_on', 'list'], ['after', 'text'], ['state', 'text'], ['target_branch', 'text']],
        required: itemKey === 'milestone' ? ['key', 'title'] : ['milestone', 'key', 'title'],
        max: limits.addMax,
        ignored: ignoredInside,
        label: `${key}.add`,
      });
      if (!added.ok) return invalid(added.error);
      if (added.value) out.add = added.value;
      if (key === 'milestones') {
        const updated = projectItems(value, 'update', {
          itemFields: PROJECT_ITEM_FIELDS.milestoneUpdate,
          kinds: [['milestone', 'text'], ['key', 'text'], ['title', 'text'], ['goal', 'text'], ['version', 'version']],
          required: ['milestone'],
          max: limits.addMax,
          ignored: ignoredInside,
          label: 'milestones.update',
        });
        if (!updated.ok) return invalid(updated.error);
        for (const [index, item] of (updated.value || []).entries()) {
          // An empty goal clears it; an empty key or title is no change.
          if (typeof value.update[index].goal === 'string' && item.goal === undefined) item.goal = '';
          if (!['key', 'title', 'goal'].some((name) => item[name] !== undefined)) {
            return invalid(`milestones.update[${index}] needs key, title or goal (what to change)`);
          }
        }
        if (updated.value) out.update = updated.value;
      }
      if (key === 'slices') {
        const moved = projectItems(value, 'move', {
          itemFields: PROJECT_ITEM_FIELDS.move,
          kinds: [['slice', 'text'], ['milestone', 'text'], ['after', 'text'], ['version', 'version']],
          required: ['slice', 'milestone'],
          max: limits.addMax,
          ignored: ignoredInside,
          label: 'slices.move',
        });
        if (!moved.ok) return invalid(moved.error);
        if (moved.value) out.move = moved.value;
      }
      error = copyProjectFields(value, out, key === 'slices' ? [['milestone', 'text'], ['order', 'list']] : [['order', 'list'], ['park', 'list'], ['unpark', 'list']], `${key}.`);
      if (error) return invalid(error);
      for (const field of ['order', 'park', 'unpark']) {
        if (out[field]?.length > limits.orderMax) return invalid(`${key}.${field} lists at most ${limits.orderMax}`);
      }
      if (key === 'slices' && out.order && !out.milestone) return invalid('slices.order needs slices.milestone (whose slices it orders)');
      if (Object.keys(out).length) args[key] = out;
    }
    const releases = input?.releases;
    if (releases !== undefined && releases !== null && !isEmptyArgument(releases)) {
      if (!isPlainObject(releases)) return invalid('releases must be an object');
      unknownKeys(releases, PROJECT_ITEM_FIELDS.releases, 'releases.', ignoredInside);
      const out = {};
      const lists = [
        ['add', PROJECT_ITEM_FIELDS.release, [['key', 'text'], ['title', 'text'], ['goal', 'text'], ['after', 'text']], ['key']],
        ['update', PROJECT_ITEM_FIELDS.releaseUpdate, [['release', 'text'], ['key', 'text'], ['title', 'text'], ['goal', 'text'], ['after', 'text'], ['version', 'version']], ['release']],
        ['put', PROJECT_ITEM_FIELDS.releaseItems, [['release', 'text'], ['milestones', 'list'], ['slices', 'list'], ['version', 'version']], ['release']],
        ['remove', PROJECT_ITEM_FIELDS.releaseItems, [['release', 'text'], ['milestones', 'list'], ['slices', 'list'], ['version', 'version']], ['release']],
      ];
      for (const [field, itemFields, kinds, required] of lists) {
        const read = projectItems(releases, field, { itemFields, kinds, required, max: limits.addMax, ignored: ignoredInside, label: `releases.${field}` });
        if (!read.ok) return invalid(read.error);
        if (!read.value) continue;
        for (const [index, item] of read.value.entries()) {
          // An empty after puts the group on top; an empty goal clears it.
          if (field === 'update') {
            for (const name of ['after', 'goal']) {
              if (typeof releases.update[index][name] === 'string' && item[name] === undefined) item[name] = '';
            }
            if (!['key', 'title', 'goal', 'after'].some((name) => item[name] !== undefined)) return invalid(`releases.update[${index}] needs key, title, goal or after (what to change)`);
          }
          if ((field === 'put' || field === 'remove') && !item.milestones && !item.slices) return invalid(`releases.${field}[${index}] needs milestones or slices`);
        }
        out[field] = read.value;
      }
      error = copyProjectFields(releases, out, [['delete', 'list']], 'releases.');
      if (error) return invalid(error);
      for (const [field, itemFields, kinds, required] of [
        ['close', PROJECT_ITEM_FIELDS.releaseClose, [['release', 'text'], ['release_version', 'text'], ['commit', 'text'], ['tag', 'text'], ['notes', 'text'], ['version', 'version']], ['release', 'commit']],
        ['notes', PROJECT_ITEM_FIELDS.releaseNotes, [['release', 'text'], ['notes', 'text'], ['version', 'version']], ['release', 'notes']],
      ]) {
        const value = releases[field];
        if (value === undefined || value === null || isEmptyArgument(value)) continue;
        if (!isPlainObject(value)) return invalid(`releases.${field} must be an object: {${itemFields.join(', ')}}`);
        const prefix = `releases.${field}.`;
        unknownKeys(value, itemFields, prefix, ignoredInside);
        const item = {};
        error = copyProjectFields(value, item, kinds, prefix);
        if (error) return invalid(error);
        const missing = required.find((name) => item[name] === undefined);
        if (missing) return invalid(`${prefix}${missing} is required`);
        out[field] = item;
      }
      if (Object.keys(out).length) args.releases = out;
    }
    // A backfill of shipped slices, for the owner's one card: at most addMax a call.
    const backfill = input?.backfill;
    if (backfill !== undefined && backfill !== null && !isEmptyArgument(backfill)) {
      if (!isPlainObject(backfill)) return invalid('backfill must be an object: {slices}');
      unknownKeys(backfill, PROJECT_ITEM_FIELDS.backfill, 'backfill.', ignoredInside);
      const read = projectItems(backfill, 'slices', {
        itemFields: PROJECT_ITEM_FIELDS.backfillSlice,
        kinds: [['milestone', 'text'], ['key', 'text'], ['title', 'text'], ['state', 'text'], ['commit', 'text'], ['branch', 'text'], ['note', 'text'], ['target_branch', 'text']],
        required: ['milestone', 'key', 'title', 'commit'],
        max: limits.addMax,
        ignored: ignoredInside,
        label: 'backfill.slices',
      });
      if (!read.ok) return invalid(read.error);
      for (const [index, item] of (read.value || []).entries()) {
        item.state = (item.state || 'implemented').toLowerCase();
        if (item.state === 'verified') return invalid(`backfill.slices[${index}].state: a backfill never sets verified (implemented or merged)`);
        if (!['implemented', 'merged'].includes(item.state)) return invalid(`backfill.slices[${index}].state is implemented or merged`);
      }
      if (!read.value) return invalid('backfill.slices lists the slices to book');
      args.backfill = { slices: read.value };
    }
    const changes = ['create', 'name', 'goal', 'repo', 'milestones', 'slices', 'close_milestone', 'releases', 'backfill', 'propose'].filter((key) => args[key] !== undefined);
    if (!changes.length) return invalid('update_project needs something to do: create, name, goal, repo and branch, milestones, slices, close_milestone, releases, backfill or propose');
    return done();
  }
  // update_slice
  error = own([['slice', 'text'], ['state', 'text'], ['note', 'text'], ['notes', 'text'], ['append_note', 'text'], ['milestone', 'text'], ['after', 'text'], ['commit', 'text'], ['branch', 'text'], ['check_note', 'text'], ['repo', 'text'], ['version', 'version']]);
  if (error) return invalid(error);
  if (!args.slice) return invalid('update_slice needs slice (its key or id)');
  if (args.after !== undefined && args.milestone === undefined) return invalid('update_slice: after goes with milestone (the milestone the slice moves to). Nothing was changed.');
  if (args.state) {
    args.state = args.state.toLowerCase();
    if (!sliceStates.includes(args.state)) return invalid(`state must be one of: ${sliceStates.join(', ')}`);
  } else {
    // External evidence of a merged mark takes its branch and check_note.
    const external = args.repo !== undefined && isPlainObject(input?.merged) ? ['branch', 'check_note'] : [];
    const loose = ['note', 'commit', 'branch', 'check_note'].filter((key) => args[key] !== undefined && !external.includes(key));
    if (loose.length) return invalid(`update_slice: ${loose.join(', ')} ${loose.length > 1 ? 'go' : 'goes'} with state (the move ${loose.length > 1 ? 'they belong' : 'it belongs'} to). Nothing was changed.`);
  }
  const link = input?.link;
  if (link !== undefined && link !== null && !isEmptyArgument(link)) {
    if (!isPlainObject(link)) return invalid('link must be an object: {kind, ref, title?}');
    unknownKeys(link, PROJECT_ITEM_FIELDS.link, 'link.', ignoredInside);
    const out = {};
    error = copyProjectFields(link, out, [['kind', 'text'], ['ref', 'text'], ['title', 'text']], 'link.');
    if (error) return invalid(error);
    if (!out.kind || !out.ref) return invalid('link needs kind and ref');
    out.kind = out.kind.toLowerCase();
    if (!linkKinds.includes(out.kind)) return invalid(`link.kind must be one of: ${linkKinds.join(', ')}`);
    args.link = out;
  }
  const merged = input?.merged;
  if (merged !== undefined && merged !== null && !isEmptyArgument(merged)) {
    if (!isPlainObject(merged)) return invalid('merged must be an object: {commit}');
    unknownKeys(merged, PROJECT_ITEM_FIELDS.merged, 'merged.', ignoredInside);
    const out = {};
    error = copyProjectFields(merged, out, [['commit', 'text']], 'merged.');
    if (error) return invalid(error);
    if (!out.commit) return invalid('merged needs commit (the full commit id on the target branch)');
    if (args.state) return invalid('merged goes without state: a verified commit whose check answers ok is marked by itself. Nothing was changed.');
    args.merged = out;
  }
  // repo: external evidence, the commit lives in that repository (not the project's).
  if (args.repo !== undefined && !(['implemented', 'verified'].includes(args.state) || args.merged)) {
    return invalid('update_slice: repo (external evidence) goes with state implemented or verified and commit, or with merged. Nothing was changed.');
  }
  if (args.repo !== undefined && args.state && !args.commit) return invalid('update_slice: repo (external evidence) needs commit, the full commit id in that repository. Nothing was changed.');
  // The slice's own target branch: text sets it, "" or null clears it (the project's target again).
  if (input?.target_branch !== undefined) {
    if (input.target_branch !== null && typeof input.target_branch !== 'string') return invalid('target_branch must be text: a branch name, or "" or null to clear it');
    args.target_branch = toText(input.target_branch);
  }
  // The slice's dependencies: the whole list replaces what it has, [] removes
  // them all; null is not given. A blank entry is refused, never dropped: it
  // would turn [""] into [] and clear the list.
  if (input?.depends_on !== undefined && input.depends_on !== null) {
    if (!Array.isArray(input.depends_on) || input.depends_on.some((item) => typeof item !== 'string')) {
      return invalid('depends_on must be a list of slices of the project (keys or ids), or [] to remove them all');
    }
    const refs = input.depends_on.map(toText);
    if (refs.some((ref) => !ref)) return invalid('depends_on entries name slices (keys or ids); a blank one is refused ([] removes them all). Nothing was changed.');
    args.depends_on = [...new Set(refs)];
  }
  if (args.notes !== undefined && args.append_note !== undefined) {
    return invalid('update_slice takes notes (replaces them) or append_note (adds a paragraph), not both. Nothing was changed.');
  }
  if (!args.state && args.notes === undefined && args.append_note === undefined && !args.link && !args.merged && args.target_branch === undefined && args.milestone === undefined && args.depends_on === undefined) {
    return invalid('update_slice needs something to do: state, notes, append_note, link, merged, target_branch, milestone or depends_on');
  }
  return done();
}
