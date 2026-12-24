'use strict';

// The start of a project import (POST /api/conversation/bootstrap with
// `projectImport`): the person's draft, its import session in agent mode
// (its guard holds it to reading; it writes the draft through relay_tool), and
// the fixed prompt as that session's first message, written in the
// bootstrap's own transaction. Its notifications (the Projects view, the
// Inbox) go out once that transaction commits; a refused start leaves
// nothing behind and announces nothing.

import { PROJECT_ERRORS, createProjectService, stripRepoUrl } from './project-service.mjs';
import { IMPORT_PROVIDERS, importTitle } from './project-import.mjs';
import { INBOX_REMOTE_CHANGED_EVENT, PROJECTS_CHANGED_EVENT } from '../../shared/relay-asks.mjs';

// Where Settings → Tools switches relay_tool for an import's provider: its
// name, and the column of that page (OpenAI has none of its own).
const RELAY_TOOL_PLACES = Object.freeze({ github: ['Copilot', 'Copilot'], openai: ['OpenAI', 'Global'], claude: ['Claude', 'Claude'] });

export const IMPORT_START_CODES = Object.freeze({
  invalid: 'IMPORT_INVALID',
  providerNotOffered: 'IMPORT_PROVIDER_NOT_OFFERED',
  needsRelayTool: 'IMPORT_NEEDS_RELAY_TOOL',
  folderRequired: 'IMPORT_FOLDER_REQUIRED',
});

// The fixed first message of an import session; docs/web-ui.md names its git commands.
/** The git commands an import session may run (its Bash allows these only). */
export const IMPORT_GIT_COMMANDS = Object.freeze([
  'git log', 'git show', 'git rev-parse', 'git rev-list', 'git cat-file', 'git merge-base',
  'git ls-files', 'git grep', 'git describe', 'git branch --list', 'git tag --list',
]);

// Only a Claude session runs those git commands; on the Copilot runtime
// (Copilot and OpenAI) the guard rejects every shell request, git included.
const READ_ONLY_LINES = Object.freeze({
  git: [
    '- Read the folder\'s plan, spec and task files, and its git history, inside this folder.',
    '- Write no files, make no commits, change no branch, fetch nothing from the network.',
    `- Run no shell command except one of these git commands at a time: ${IMPORT_GIT_COMMANDS.join(', ')}. No pipes, redirections or other commands.`,
    '- If this folder is a subfolder of its repo, git reads only what lies inside the folder: git log and git show cover only the commits that change it and print nothing for a commit outside it; diffs come from git log -p and git show (git diff is refused), with files after -- (git log -p -- src); name a commit by its full hash, HEAD, or a branch or tag name (HEAD~2, main..HEAD), a file in a commit from here (HEAD~1:src/app.js is this folder\'s src/app.js), and search a commit with git grep <pattern> <commit> --. git describe and git branch -v are refused there.',
  ],
  files: [
    '- Read the folder\'s plan, spec and task files, inside this folder.',
    '- Write no files, make no commits, change no branch, fetch nothing from the network.',
    '- This session has no shell: run no command, git included. Of the history you know only what the files say (a commit\'s hash, a branch\'s name).',
  ],
});

/** The import prompt for a session on `providerType` (the bootstrap's resolved provider). */
export function projectImportPrompt({ key, projectId, repo = null, branch = '', providerType = '' } = {}) {
  const git = providerType === 'claude';
  const target = repo
    ? `The project's repo is ${repo}${branch ? `, target branch ${branch}` : ''}.`
    : 'The project has no repo set.';
  return [
    `Import this folder's project tracking into the draft project "${key}" (id ${projectId}) on this relay.`,
    `The draft is visible only to the owner, who confirms or discards it once you have proposed it. ${target}`,
    '',
    'Your task is to write the draft with relay_tool. Those writes are the work: there is no plan to write and none to have approved.',
    '- Write no plan file and do not ask to leave plan mode: this session is not in plan mode, and its own file writes are refused.',
    `- Ask the owner only through your ask-the-user tool (AskUserQuestion), and only what the ${git ? 'files and history' : 'files'} cannot answer; never end a turn to ask.`,
    '- Do not end your turn before the draft is written and proposed.',
    '',
    'Read only:',
    ...READ_ONLY_LINES[git ? 'git' : 'files'],
    '',
    'Write the draft with relay_tool on this relay:',
    `- update_project on "${key}": the name and goal, milestones.add, and slices.add (milestone, key, title, notes, and spec_ref to each slice's task file). New slices start planned or ready.`,
    '- update_slice for each slice\'s state, with a note naming where the claim comes from (the file, the commit):',
    '  - planned, ready, in_progress and dropped as the files say (dropped needs a note);',
    '  - implemented with the commit (a full hash) or the branch when the project has a repo;',
    '  - verified only with the commit and check_note saying how it was checked (the tests, files or commits that show it). The relay checks the commit in this folder; if the check does not answer ok, it stores the slice as implemented, "claimed verified; not confirmed".',
    git
      ? '- Check each claimed state against the commits before you set it. Claim no more than the history shows.'
      : '- Check each claimed state against the files before you set it. Claim no more than they show.',
    '- You may write to this draft only: no other project, no new project, no other session.',
    '',
    `Then call update_project on "${key}" with propose: true, and reply with a short summary: what you found, and what you could not confirm.`,
  ].join('\n');
}

const TAIL = 'No project or conversation was created.';

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function refusal(status, code, error) {
  return { status, body: { ok: false, code, error: `${error} ${TAIL}` } };
}

/** The import a bootstrap asks for: null (none), { request } or { refusal }. */
export function readImportRequest(body) {
  if (!body || typeof body !== 'object' || !Object.prototype.hasOwnProperty.call(body, 'projectImport')) return null;
  const raw = body.projectImport;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { refusal: refusal(400, IMPORT_START_CODES.invalid, 'projectImport is { key, name, repo?, branch? }.') };
  }
  for (const field of ['project', 'slice']) {
    if (body[field] != null && body[field] !== '') {
      return { refusal: refusal(400, IMPORT_START_CODES.invalid, `An import session belongs to its new draft; leave ${field} out.`) };
    }
  }
  const repoUrl = text(raw.repo);
  const branch = text(raw.branch);
  return {
    request: {
      key: raw.key,
      name: raw.name,
      repo: repoUrl || branch ? { url: repoUrl, branch } : null,
    },
  };
}

/**
 * Whether the import session gets relay_tool: `tools` is the map the
 * bootstrap stores for it (null: nothing stored, every tool on). The project
 * actions it writes the draft with work whether or not Settings → Relays →
 * Agent sessions is on; only the tool selection takes relay_tool away.
 */
export function relayToolOffered(tools) {
  return tools?.relay_tool !== false;
}

/**
 * What refuses an import before anything is written, or null. `providerType`
 * is the bootstrap's resolved provider; `folder` the requested working
 * directory; `person` whether a person (not an agent or another relay) asks;
 * `available` whether this relay's projects can take it; `offered` whether
 * its session gets relay_tool (relayToolOffered).
 */
export function importStartRefusal({ person, available = true, providerType, imageModel = false, folder, offered }) {
  if (!person) return refusal(403, PROJECT_ERRORS.ownerOnly, 'Only the relay\'s owner starts a project import.');
  if (!available) return refusal(503, 'PROJECT_REF_UNAVAILABLE', 'Projects are unavailable on this relay until it restarts.');
  if (!IMPORT_PROVIDERS.includes(providerType) || imageModel) {
    return refusal(400, IMPORT_START_CODES.providerNotOffered, `A project import runs on a provider whose read-only hold the relay enforces: ${IMPORT_PROVIDERS.join(', ')}.`);
  }
  if (!text(folder)) return refusal(400, IMPORT_START_CODES.folderRequired, 'Choose the project\'s folder on this relay.');
  if (!offered) {
    const [label, column] = RELAY_TOOL_PLACES[providerType] || [providerType, 'Global'];
    return refusal(409, IMPORT_START_CODES.needsRelayTool, `The import session writes the draft through relay_tool, which this relay's tool defaults switch off for new ${label} sessions: switch relay_tool on in Settings → Tools (the ${column} column), then start the import again.`);
  }
  return null;
}

/**
 * The start's writes, for the bootstrap: `service` emits through `io` once
 * the outermost transaction commits; `write(conversationId, queue)` runs
 * inside it and makes the draft, marks the session as its importer and
 * queues the prompt for its provider (`providerType`). `queue({ prompt })`
 * writes the message and its queue row.
 */
export function createImportStart({ db, io, selfRelayId, projectRefs }) {
  const service = createProjectService({
    db,
    selfRelayId,
    onChange: (change) => io?.emit?.(PROJECTS_CHANGED_EVENT, { projectId: change.projectId }),
    onVerificationsChange: () => io?.emit?.(INBOX_REMOTE_CHANGED_EVENT),
  });
  function write(conversationId, request, queue, { providerType = '' } = {}) {
    const made = service.createProject({ kind: 'person' }, { key: request.key, name: request.name, state: 'draft', repo: request.repo });
    if (!projectRefs.writeImport(conversationId, made.projectId)) throw new Error('import session ref not written');
    service.imports.inboxChanged();
    // The URL as stored, without its userinfo: the prompt goes to the transcript and the model.
    const repo = request.repo?.url ? stripRepoUrl(request.repo.url) : null;
    queue({ prompt: projectImportPrompt({ key: made.key, projectId: made.projectId, repo, branch: request.repo?.branch || '', providerType }) });
    return { projectId: made.projectId, key: made.key };
  }
  return { service, write, title: importTitle };
}
