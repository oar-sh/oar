import test from 'node:test';
import assert from 'node:assert/strict';

import { AGY_HOME_MODE, agyOverridesHome, buildAgyEnv } from './agy-env.mjs';

const HOME = '/home/dev/.oar/data/gemini-plan/home';

const relayEnv = {
  PATH: '/usr/bin:/bin',
  HOME: '/home/dev',
  USER: 'dev',
  LANG: 'en_US.UTF-8',
  LC_ALL: 'C.UTF-8',
  TZ: 'UTC',
  TMPDIR: '/tmp',
  XDG_RUNTIME_DIR: '/run/user/1000',
  DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
  XDG_CONFIG_HOME: '/home/dev/.config',
  HTTPS_PROXY: 'http://proxy.example.com:3128',
  no_proxy: 'localhost',
  SSL_CERT_FILE: '/etc/ssl/certs/ca.pem',
  GEMINI_API_KEY: 'fake-gemini-key',
  GOOGLE_API_KEY: 'fake-google-key',
  GOOGLE_APPLICATION_CREDENTIALS: '/home/dev/adc.json',
  GOOGLE_GEMINI_BASE_URL: 'https://gateway.example.com',
  GOOGLE_CLOUD_PROJECT: 'example-project',
  CLOUDSDK_CONFIG: '/home/dev/.config/gcloud',
  AGY_CLI_DISABLE_AUTO_UPDATE: 'false',
  AGY_CLOUD_CODE_ENDPOINT: 'https://gateway.example.com',
  OAR_AGENT_TOKEN: 'oarat1_fake',
  OAR_DATA_DIR: '/home/dev/.oar/data',
  ANTHROPIC_API_KEY: 'fake-anthropic',
  OPENAI_API_KEY: 'fake-openai',
  NODE_OPTIONS: '--require /tmp/hook.js',
};

test('home mode (not the default) replaces HOME with the private home', () => {
  const env = buildAgyEnv(relayEnv, { privateHome: HOME, platform: 'linux', homeMode: 'home' });
  assert.deepEqual(env, {
    PATH: '/usr/bin:/bin',
    USER: 'dev',
    LANG: 'en_US.UTF-8',
    LC_ALL: 'C.UTF-8',
    TZ: 'UTC',
    TMPDIR: '/tmp',
    XDG_RUNTIME_DIR: '/run/user/1000',
    DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
    HTTPS_PROXY: 'http://proxy.example.com:3128',
    no_proxy: 'localhost',
    SSL_CERT_FILE: '/etc/ssl/certs/ca.pem',
    HOME,
    AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
  });
});

test('no Gemini, Google, agy, gcloud or OAR variable and no other key reaches agy', () => {
  for (const homeMode of ['home', 'gemini-dir']) {
    for (const mode of ['acp', 'login', 'usage']) {
      const env = buildAgyEnv(relayEnv, { privateHome: HOME, platform: 'linux', homeMode, mode });
      for (const name of Object.keys(env)) {
        if (name === 'AGY_CLI_DISABLE_AUTO_UPDATE') continue;
        assert.doesNotMatch(name, /^(GEMINI_|GOOGLE_|AGY_|CLOUDSDK_|OAR_)/i, name);
      }
      for (const name of ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'NODE_OPTIONS', 'XDG_CONFIG_HOME']) assert.equal(env[name], undefined);
      assert.equal(env.AGY_CLI_DISABLE_AUTO_UPDATE, 'true');
    }
  }
});

// agy's agent runs its shell commands and tools as children of agy, in agy's
// env: in the default mode no variable there may point into the private home
// (agy's sign-in), so `~/...` from an agent turn stays in the user's home.
test('the default mode is gemini-dir: nothing in the env an agent tool call inherits points into the private home', () => {
  assert.equal(AGY_HOME_MODE, 'gemini-dir');
  for (const mode of ['acp', 'login']) {
    const env = buildAgyEnv(relayEnv, { privateHome: HOME, platform: 'linux', mode });
    assert.equal(env.HOME, '/home/dev', mode);
    for (const [name, value] of Object.entries(env)) assert.equal(value.startsWith(HOME), false, `${mode} ${name}`);
    const winHome = 'C:\\Users\\dev\\AppData\\Roaming\\oar\\data\\gemini-plan\\home';
    const win = buildAgyEnv({
      Path: 'C:\\Windows\\system32', USERPROFILE: 'C:\\Users\\dev', HOMEDRIVE: 'C:', HOMEPATH: '\\Users\\dev',
      APPDATA: 'C:\\Users\\dev\\AppData\\Roaming', LOCALAPPDATA: 'C:\\Users\\dev\\AppData\\Local',
    }, { privateHome: winHome, platform: 'win32', mode });
    assert.equal(win.USERPROFILE, 'C:\\Users\\dev', mode);
    assert.equal(win.APPDATA, 'C:\\Users\\dev\\AppData\\Roaming', mode);
    for (const [name, value] of Object.entries(win)) assert.equal(value.toLowerCase().startsWith(winHome.toLowerCase()), false, `win32 ${mode} ${name}`);
  }
});

test('gemini-dir mode keeps the real HOME for acp and login, never for usage', () => {
  assert.equal(buildAgyEnv(relayEnv, { privateHome: HOME, platform: 'linux', homeMode: 'gemini-dir', mode: 'acp' }).HOME, '/home/dev');
  assert.equal(buildAgyEnv(relayEnv, { privateHome: HOME, platform: 'linux', homeMode: 'gemini-dir', mode: 'login' }).HOME, '/home/dev');
  assert.equal(buildAgyEnv(relayEnv, { privateHome: HOME, platform: 'linux', homeMode: 'gemini-dir', mode: 'usage' }).HOME, HOME);
  assert.equal(agyOverridesHome({ homeMode: 'gemini-dir', mode: 'usage' }), true);
  assert.equal(agyOverridesHome({ homeMode: 'home', mode: 'acp' }), true);
});

test('Windows, home mode: names match case-insensitively and the profile folders move into the private home', () => {
  const winHome = 'C:\\Users\\dev\\AppData\\Roaming\\oar\\data\\gemini-plan\\home';
  const env = buildAgyEnv({
    Path: 'C:\\Windows\\system32',
    SystemRoot: 'C:\\Windows',
    USERPROFILE: 'C:\\Users\\dev',
    APPDATA: 'C:\\Users\\dev\\AppData\\Roaming',
    LOCALAPPDATA: 'C:\\Users\\dev\\AppData\\Local',
    HOMEDRIVE: 'C:',
    HOMEPATH: '\\Users\\dev',
    gemini_api_key: 'fake',
    Google_Application_Credentials: 'C:\\adc.json',
    Oar_Agent_Token: 'fake',
    USERNAME: 'dev',
  }, { privateHome: winHome, platform: 'win32', homeMode: 'home' });
  assert.deepEqual(env, {
    Path: 'C:\\Windows\\system32',
    SystemRoot: 'C:\\Windows',
    USERNAME: 'dev',
    USERPROFILE: winHome,
    HOME: winHome,
    APPDATA: `${winHome}\\AppData\\Roaming`,
    LOCALAPPDATA: `${winHome}\\AppData\\Local`,
    AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
  });
});

test('the locale passes by name only: LC_TOKEN and other LC_ look-alikes are dropped', () => {
  const env = buildAgyEnv({
    PATH: '/usr/bin', LANG: 'de_DE.UTF-8', LC_CTYPE: 'de_DE.UTF-8', LC_MESSAGES: 'C', LC_TIME: 'de_DE.UTF-8',
    LC_TOKEN: 'fake-token', LC_SECRET_KEY: 'fake', LC_TERMINAL: 'iTerm2',
  }, { privateHome: HOME, platform: 'linux' });
  assert.equal(env.LC_CTYPE, 'de_DE.UTF-8');
  assert.equal(env.LC_MESSAGES, 'C');
  assert.equal(env.LC_TIME, 'de_DE.UTF-8');
  for (const name of ['LC_TOKEN', 'LC_SECRET_KEY', 'LC_TERMINAL']) assert.equal(env[name], undefined, name);
});

test('no private home is refused', () => {
  assert.throws(() => buildAgyEnv(relayEnv, { platform: 'linux' }), /private home/);
});

// The relay's own locations reach agy's MCP children through their ACP
// mcpServers entry env only, never agy's process env (its agent's shell).
test('no COPILOT_WEB_RELAY_* variable reaches the agy process env', () => {
  const relayVars = {
    COPILOT_WEB_RELAY_DATA_DIR: '/home/dev/.oar/data',
    COPILOT_WEB_RELAY_CONFIG: '/home/dev/.oar/config.json',
    COPILOT_WEB_RELAY_SERVER_URL: 'http://127.0.0.1:3000',
    COPILOT_WEB_RELAY_ROOT: '/opt/oar',
    COPILOT_WEB_RELAY_SERVER_DIR: '/opt/oar/server',
    COPILOT_WEB_RELAY_LOG_DIR: '/home/dev/.oar/logs',
    copilot_web_relay_data_dir: '/home/dev/.oar/data',
  };
  for (const platform of ['linux', 'win32']) {
    for (const homeMode of ['home', 'gemini-dir']) {
      for (const mode of ['acp', 'login', 'usage']) {
        const env = buildAgyEnv({ PATH: '/usr/bin', ...relayVars }, { privateHome: HOME, platform, homeMode, mode });
        assert.deepEqual(Object.keys(env).filter((name) => /^copilot_web_relay_/i.test(name)), [], `${platform} ${homeMode} ${mode}`);
      }
    }
  }
});

test('no OAR_* variable is ever passed, whatever its case', () => {
  const oarVars = {
    OAR_STEP_TOKEN: 'fake-step', OAR_TOOLS_POLICY: '{"builtin.shell":false}', OAR_AGENT_TOKEN: 'oarat1_fake',
    OAR_DATA_DIR: '/home/dev/.oar/data', OAR_CONFIG: '/home/dev/.oar/config.json', OAR_TELEGRAM_NOTIFY: '1',
    OAR_CONVERSATION_ID: 'conv-1', Oar_Step_Token: 'fake-step',
  };
  for (const platform of ['linux', 'win32']) {
    for (const homeMode of ['home', 'gemini-dir']) {
      for (const mode of ['acp', 'login', 'usage']) {
        const env = buildAgyEnv({ PATH: '/usr/bin', ...oarVars }, { privateHome: HOME, platform, homeMode, mode });
        assert.deepEqual(Object.keys(env).filter((name) => /^oar_/i.test(name)), [], `${platform} ${homeMode} ${mode}`);
        assert.ok(!Object.values(env).includes('fake-step'));
      }
    }
  }
});
