import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const sidecar = fileURLToPath(new URL('../packages/@codepapr/ui/dist-sidecar/agent-runtime.mjs', import.meta.url));
const repo = fileURLToPath(new URL('../', import.meta.url));

export function smokeBinary(name, env = process.env) {
  const override = name === 'codepapr-cli' ? env.CODEPAPR_CLI_BIN : env.CODEPAPR_SERVER_BIN;
  if (override) return resolve(repo, override);
  const targetDir = resolve(repo, env.CARGO_TARGET_DIR || 'target');
  const target = basename(env.CARGO_BUILD_TARGET || '', '.json');
  return join(targetDir, target, 'debug', name + (process.platform === 'win32' ? '.exe' : ''));
}

// These fixtures must not connect to a running daemon, inherit a model key,
// or act on the caller's Git index. Keep the real OS environment for tools.
export function smokeEnv(home, overrides = {}, source = process.env) {
  const env = Object.fromEntries(Object.entries(source).filter(([name]) =>
    !/^(?:CODEPAPR_|GIT_|(?:HOME|USERPROFILE|.*_API_KEY|NODE_OPTIONS|NODE_PATH|HTTPS?_PROXY|ALL_PROXY)$)/i.test(name)
  ));
  return {
    ...env, HOME: home, USERPROFILE: home, CODEPAPR_TEST_HOME: home,
    CODEPAPR_SETTINGS_VAULT_DIR: join(home, 'vault'),
    CODEPAPR_AGENT_NODE: process.execPath,
    CODEPAPR_AGENT_SIDECAR_SCRIPT: sidecar,
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(home, 'gitconfig'),
    GIT_CEILING_DIRECTORIES: dirname(home),
    ...overrides,
  };
}
