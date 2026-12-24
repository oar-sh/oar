/**
 * Windows: a script's processes in a job object that ends with the step and
 * with this relay.
 *
 * Windows has no process groups: taskkill /T walks the tree from a pid, so a
 * process whose parent has already exited is not found by it. A job holds the
 * whole tree instead (a process started inside a job is in it too). The job
 * lives in a small PowerShell "keeper" this relay starts for each script:
 * it makes the job (KILL_ON_JOB_CLOSE), the relay names the script's pid once
 * it runs, and the keeper ends the job when told to, or when its stdin closes:
 * the step ended, or this relay went away in any manner. Closing the job's
 * last handle ends every process still in it.
 *
 * A keeper that cannot start or cannot take the pid is told in the log; the
 * script then runs without a job, as on other systems before (taskkill /T).
 */
import { spawn as nodeSpawn } from 'node:child_process';
import { restoreSqliteTempEnv } from './database-file.mjs';

const KEEPER_TYPE = `
using System;
using System.Runtime.InteropServices;
public static class OarScriptJob {
  [StructLayout(LayoutKind.Sequential)] struct Basic {
    public long PerProcessUserTimeLimit; public long PerJobUserTimeLimit; public uint LimitFlags;
    public UIntPtr MinimumWorkingSetSize; public UIntPtr MaximumWorkingSetSize; public uint ActiveProcessLimit;
    public UIntPtr Affinity; public uint PriorityClass; public uint SchedulingClass;
  }
  [StructLayout(LayoutKind.Sequential)] struct Io { public ulong A, B, C, D, E, F; }
  [StructLayout(LayoutKind.Sequential)] struct Extended {
    public Basic BasicLimitInformation; public Io IoInfo;
    public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed;
  }
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr CreateJobObject(IntPtr attributes, string name);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetInformationJobObject(IntPtr job, int infoClass, ref Extended info, int length);
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool TerminateJobObject(IntPtr job, uint exitCode);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool CloseHandle(IntPtr handle);
  public static IntPtr Create() {
    IntPtr job = CreateJobObject(IntPtr.Zero, null);
    if (job == IntPtr.Zero) throw new Exception("CreateJobObject " + Marshal.GetLastWin32Error());
    Extended info = new Extended();
    info.BasicLimitInformation.LimitFlags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    if (!SetInformationJobObject(job, 9, ref info, Marshal.SizeOf(typeof(Extended)))) throw new Exception("SetInformationJobObject " + Marshal.GetLastWin32Error());
    return job;
  }
  public static string Assign(IntPtr job, uint pid) {
    IntPtr process = OpenProcess(0x0101, false, pid); // PROCESS_SET_QUOTA | PROCESS_TERMINATE
    if (process == IntPtr.Zero) return "failed OpenProcess " + Marshal.GetLastWin32Error();
    bool ok = AssignProcessToJobObject(job, process);
    int error = Marshal.GetLastWin32Error();
    CloseHandle(process);
    return ok ? "assigned" : "failed AssignProcessToJobObject " + error;
  }
  public static string Kill(IntPtr job) {
    return TerminateJobObject(job, 1) ? "killed" : "failed TerminateJobObject " + Marshal.GetLastWin32Error();
  }
}`;

// One answer line per command line; stdin's end ends the keeper and with it the job.
const KEEPER_SCRIPT = `$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
${KEEPER_TYPE}
'@
$job = [OarScriptJob]::Create()
[Console]::Out.WriteLine('ready')
[Console]::Out.Flush()
while ($null -ne ($line = [Console]::In.ReadLine())) {
  if ($line -match '^assign (\\d+)$') { $answer = [OarScriptJob]::Assign($job, [uint32]$Matches[1]) }
  elseif ($line -eq 'kill') { $answer = [OarScriptJob]::Kill($job) }
  else { $answer = 'failed unknown command' }
  [Console]::Out.WriteLine($answer)
  [Console]::Out.Flush()
}
`;

export const SCRIPT_JOB_KEEPER_ARGS = Object.freeze([
  '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
  '-EncodedCommand', Buffer.from(KEEPER_SCRIPT, 'utf16le').toString('base64'),
]);

/**
 * Starts a keeper with its job. Resolves { assign(pid), kill(), end() } once
 * the job exists, or null (told to `logger`) when it could not be made.
 * assign and kill resolve true when the keeper did it.
 */
export function startScriptJob({ spawnImpl = nodeSpawn, readyTimeoutMs = 30_000, answerTimeoutMs = 15_000, logger = console } = {}) {
  const warn = (message) => logger?.warn?.(`[pipelines] ${message}`);
  return new Promise((resolve) => {
    let keeper;
    try {
      keeper = spawnImpl('powershell.exe', SCRIPT_JOB_KEEPER_ARGS, { env: restoreSqliteTempEnv({ ...process.env }), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (error) {
      warn(`a script runs without a job object: its keeper did not start (${error?.message || error})`);
      resolve(null);
      return;
    }
    let buffer = '';
    let errors = '';
    let ready = false;
    let gone = false;
    const waiting = [];
    const answered = (line) => {
      if (!ready) {
        if (line !== 'ready') return;
        ready = true;
        clearTimeout(timer);
        resolve(job);
        return;
      }
      waiting.shift()?.(line);
    };
    const end = () => {
      try { keeper.stdin?.end(); } catch {}
    };
    const fail = (why) => {
      if (gone) return;
      gone = true;
      clearTimeout(timer);
      for (const answer of waiting.splice(0)) answer('failed keeper gone');
      if (!ready) {
        warn(`a script runs without a job object: its keeper ${why}${errors.trim() ? `: ${errors.trim().slice(0, 300)}` : ''}`);
        try { keeper.kill(); } catch {}
        resolve(null);
      }
    };
    const timer = setTimeout(() => fail(`was not ready within ${Math.round(readyTimeoutMs / 1000)} s`), readyTimeoutMs);
    keeper.stdout?.setEncoding?.('utf8');
    keeper.stdout?.on('data', (chunk) => {
      buffer += chunk;
      let at;
      while ((at = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, at).trim();
        buffer = buffer.slice(at + 1);
        if (line) answered(line);
      }
    });
    keeper.stderr?.setEncoding?.('utf8');
    keeper.stderr?.on('data', (chunk) => {
      if (errors.length < 2000) errors += chunk;
    });
    keeper.stdin?.on?.('error', () => {});
    keeper.on('error', (error) => fail(`did not start (${error?.message || error})`));
    keeper.on('exit', (code) => fail(`ended (exit ${code})`));

    function ask(line) {
      if (gone) return Promise.resolve(false);
      return new Promise((done) => {
        const timeout = setTimeout(() => {
          const index = waiting.indexOf(reply);
          if (index !== -1) waiting.splice(index, 1, () => {});
          done(false);
        }, answerTimeoutMs);
        function reply(answer) {
          clearTimeout(timeout);
          if (!answer.startsWith('failed')) return done(true);
          warn(`the job object of a script: ${line.split(' ')[0]} ${answer}`);
          return done(false);
        }
        waiting.push(reply);
        try {
          keeper.stdin.write(`${line}\n`);
        } catch {
          waiting.splice(waiting.indexOf(reply), 1);
          clearTimeout(timeout);
          done(false);
        }
      });
    }

    const job = {
      pid: keeper.pid ?? null,
      /** Puts the process (and what it starts from now on) into the job. */
      assign: (pid) => (Number.isSafeInteger(pid) && pid > 0 ? ask(`assign ${pid}`) : Promise.resolve(false)),
      /** Ends every process in the job now. */
      kill: () => ask('kill'),
      /** The step ended: the keeper exits and what is left in the job ends with it. */
      end,
    };
  });
}
