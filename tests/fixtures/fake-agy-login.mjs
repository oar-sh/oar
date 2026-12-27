// A stand-in for `agy acp --login --disable-telemetry` in tests: no network,
// no real binary. It checks the hard limits it is started with, prints a fake
// Google sign-in link, reads one line from stdin and exits 0 for a code that
// contains `fake-code-ok`, else 1 with an invalid_grant line.
//
// FAKE_AGY_LOGIN_MODE: normal (default) | die-before-code | no-url | slow-exit
import readline from 'node:readline';

const mode = process.env.FAKE_AGY_LOGIN_MODE || 'normal';
const args = process.argv.slice(2);

if (args[0] !== 'acp' || !args.includes('--login') || !args.includes('--disable-telemetry')) {
  process.stderr.write(`fake agy: bad args ${JSON.stringify(args)}\n`);
  process.exit(3);
}
if (Object.keys(process.env).some((name) => /^(GEMINI_|GOOGLE_|CLOUDSDK_|OAR_)/i.test(name))) {
  process.stderr.write('fake agy: a forbidden variable reached the environment\n');
  process.exit(4);
}
if (process.env.AGY_CLI_DISABLE_AUTO_UPDATE !== 'true') {
  process.stderr.write('fake agy: auto update not disabled\n');
  process.exit(5);
}

const url = 'https://accounts.google.com/o/oauth2/auth?client_id=fake-client&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&code_challenge=fake-challenge&state=fake-state';

if (mode === 'no-url') {
  process.stdout.write('starting…\n');
  setInterval(() => {}, 1000);
} else {
  process.stdout.write(`Open this link in a browser to sign in:\n${url}\n`);
  process.stdout.write('Paste the code or the page address here: ');
  if (mode === 'die-before-code') {
    setTimeout(() => {
      process.stderr.write('fatal: callback listener crashed (token ya29.fakeAccessToken123)\n');
      process.exit(2);
    }, 30);
  } else {
    const rl = readline.createInterface({ input: process.stdin });
    rl.once('line', (line) => {
      rl.close();
      const value = String(line).trim();
      if (value.includes('fake-code-ok')) {
        const done = () => { process.stdout.write('\nSigned in.\n'); process.exit(0); };
        if (mode === 'slow-exit') setTimeout(done, 200); else done();
        return;
      }
      process.stderr.write(`invalid_grant: Invalid code verifier for ${value} (refresh 1//fakeRefreshToken456)\n`);
      process.exit(1);
    });
  }
}
