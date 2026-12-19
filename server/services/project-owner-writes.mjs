'use strict';

// The owner path's write ids (project-owner-ops.mjs), for project-service.mjs.
// An owner op sent from a paired relay's page carries a write id
// (`<viewer relay>:owner:<sent>`). Its final answer, `{ status, body }`, is
// stored once under the project's id, so a resend gets that answer and runs
// nothing. The service's own writes get no such id.
//
// The service hands in its parts: `repo` (writeResult, insertWriteResult),
// `transact` (reentrant), `locateProject(ref)`, `iso()`; `writeIdOf(value)`
// checks a write id and answers it; `otherWrite()` throws for a write id an
// agent's write used; `storable(error)` whether a refusal is stored (an op's
// own rule, never one that says where the project is).

function parseStored(json) {
  try {
    return JSON.parse(json);
  } catch {
    return null;
  }
}

export function createOwnerWrites({ repo, transact, locateProject, iso, writeIdOf, otherWrite, storable, logger = console }) {
  function outcomeOf(row) {
    const stored = parseStored(row.outcome_json);
    if (!stored || typeof stored !== 'object' || !stored.owner) otherWrite();
    return stored.owner;
  }

  /** The answer stored for an owner op's write id: `{ projectId, outcome }` (outcome null when none). */
  function ownerReplay(ref, writeIdInput) {
    const writeId = writeIdOf(writeIdInput);
    const project = locateProject(ref);
    const prior = repo.writeResult(project.id, writeId);
    return { projectId: project.id, outcome: prior ? outcomeOf(prior) : null };
  }

  /** Store an owner op's final answer (an async op's, once it ended); a first one stays. */
  function ownerStore(projectId, writeIdInput, outcome) {
    const writeId = writeIdOf(writeIdInput);
    transact(() => repo.insertWriteResult(String(projectId ?? '').trim(), writeId, JSON.stringify({ owner: outcome }), iso()));
  }

  /**
   * One synchronous owner op under its write id: the stored answer when the
   * id was seen, else `apply(project)` and its answer stored in the same
   * transaction (both commit, or neither). `apply` returns `{ status, body }`
   * or throws; a refusal `storable` takes is stored afterwards as
   * `refused(error)`. Answers `{ projectId, outcome, replayed }`.
   */
  function ownerWrite(ref, writeIdInput, apply, { refused = null } = {}) {
    const writeId = writeIdOf(writeIdInput);
    const at = iso();
    let projectId = null;
    try {
      return transact(() => {
        const project = locateProject(ref);
        projectId = project.id;
        const prior = repo.writeResult(project.id, writeId);
        if (prior) return { projectId, outcome: outcomeOf(prior), replayed: true };
        const outcome = apply(project);
        repo.insertWriteResult(project.id, writeId, JSON.stringify({ owner: outcome }), at);
        return { projectId, outcome, replayed: false };
      });
    } catch (error) {
      // Rolled back: nothing moved and nothing is told.
      if (projectId && refused && storable(error)) {
        try {
          const outcome = refused(error);
          transact(() => repo.insertWriteResult(projectId, writeId, JSON.stringify({ owner: outcome }), at));
        } catch (storeError) {
          logger?.warn?.(`[projects] could not store a refused owner write's outcome: ${storeError?.message || storeError}`);
        }
      }
      throw error;
    }
  }

  return { ownerReplay, ownerStore, ownerWrite };
}
