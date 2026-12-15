// What every kill OAR issues goes through.
//
// OAR ends processes it started: npm installs, agent CLIs, session workers,
// a commit check's git. A kill that names the wrong pid (one Windows has
// handed on, a record read wrong) can end the relay itself, which then exits
// with no line that says why. So every kill is said before it is sent, with
// the pid, whether its tree goes too and who sends it; and a few targets are
// never killed, whatever the caller thinks: pid 1 and below (on POSIX 0 is
// the own group and -1 every process this user may signal), this process
// and its parent (in the runtime the supervisor, in a session worker the
// runtime, in the CLI the shell that runs it). On POSIX the negated pid, the
// group of either, is refused too.

function toPid(value) {
  const pid = Number(value);
  return Number.isInteger(pid) ? pid : null;
}

/**
 * Whether `pid` may be killed: true after a `[kill] pid= tree= by=` line,
 * false after a `[kill] refused …` line. `pid` may be negative (a POSIX
 * process group). `tree` says the whole tree goes (taskkill /T, a group).
 */
export function checkKillTarget(pid, {
  tree = false,
  by = 'unknown',
  selfPid = process.pid,
  parentPid = process.ppid,
  logger = console,
} = {}) {
  const target = toPid(pid);
  const group = target !== null && target < 0;
  const holder = target === null ? null : Math.abs(target);
  const said = `pid=${pid} tree=${tree || group ? 'yes' : 'no'} by=${by}`;
  let reason = '';
  if (holder === null || holder <= 1) reason = 'not a process of its own';
  else if (holder === toPid(selfPid)) reason = group ? 'this process\'s own group' : 'this process';
  else if (holder === toPid(parentPid)) reason = group ? 'the parent\'s group' : 'this process\'s parent';
  if (reason) {
    try { logger?.warn?.(`[kill] refused ${said}: ${reason}`); } catch {}
    return false;
  }
  try { logger?.log?.(`[kill] ${said}`); } catch {}
  return true;
}

/**
 * The pids of `pids` that may be killed, each checked as checkKillTarget
 * checks it (a list for one Stop-Process or taskkill call).
 */
export function killablePids(pids, options = {}) {
  return (Array.isArray(pids) ? pids : []).filter((pid) => checkKillTarget(pid, options));
}
