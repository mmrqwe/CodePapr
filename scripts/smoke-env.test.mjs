import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { smokeBinary, smokeEnv } from './smoke-env.mjs';
import { workspaceSources } from './workspace-sources.mjs';

it('isolates the simulated host, credentials, Git and model environment', () => {
  const caller = {
    PATH: 'tool-path', HOME: 'original-home', UserProfile: 'user',
    CodePapr_Server_Url: 'outside', CODEPAPR_AUTH_TOKEN: 'outside',
    CODEPAPR_SETTINGS_VAULT_DIR: 'outside', OPENAI_API_KEY: 'outside',
    GIT_DIR: 'other-repo', GIT_INDEX_FILE: 'other-index', node_options: 'options',
    https_proxy: 'outside',
  };
  const home = join('fixtures', 'home');
  const env = smokeEnv(home, {}, caller);
  expect(env).toMatchObject({ PATH: 'tool-path', HOME: home, USERPROFILE: home,
    CODEPAPR_SETTINGS_VAULT_DIR: join(home, 'vault'), GIT_CEILING_DIRECTORIES: 'fixtures' });
  expect(Object.values(env)).not.toContain('outside');
  expect(env.GIT_DIR).toBeUndefined();
  expect(env.GIT_INDEX_FILE).toBeUndefined();
  expect(env.node_options).toBeUndefined();
  expect(caller.HOME).toBe('original-home');
});

it('keeps intentional per-scenario overrides such as a private test server', () => {
  const overrides = { CODEPAPR_SERVER_URL: '127.0.0.1:4567', CODEPAPR_AGENT_SIDECAR_SCRIPT: 'mock.mjs' };
  expect(smokeEnv('fixture', overrides, {})).toMatchObject(overrides);
});

it('locates the binaries Cargo actually built and respects explicit paths', () => {
  const ext = process.platform === 'win32' ? '.exe' : '';
  expect(smokeBinary('codepapr-cli', {})).toBe(join(process.cwd(), 'target', 'debug', 'codepapr-cli' + ext));
  const env = { CARGO_TARGET_DIR: 'build-output', CARGO_BUILD_TARGET: join('custom', 'native.json') };
  expect(smokeBinary('codepapr-server', env)).toBe(join(process.cwd(), 'build-output', 'native', 'debug', 'codepapr-server' + ext));
  const overrides = { ...env, CODEPAPR_CLI_BIN: 'my-cli', CODEPAPR_SERVER_BIN: 'my-server' };
  expect(smokeBinary('codepapr-cli', overrides)).toBe(join(process.cwd(), 'my-cli'));
  expect(smokeBinary('codepapr-server', overrides)).toBe(join(process.cwd(), 'my-server'));
});

it('resolves workspace source entries even when no earlier build exists', () => {
  for (const [name, entry] of Object.entries(workspaceSources)) {
    expect(entry.endsWith('/' + name + '/src/index.ts')).toBe(true);
    expect(existsSync(entry), entry).toBe(true);
  }
});
