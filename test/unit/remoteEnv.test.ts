import { describe, expect, it } from 'vitest';
import { buildRemoteAgentEnv } from '../../src/lib/remoteEnv.js';

describe('buildRemoteAgentEnv', () => {
  it('keeps runtime and provider config variables while stripping WebLatexMCP, git, and cloud secrets', () => {
    const env = buildRemoteAgentEnv({
      HOME: '/Users/test',
      PATH: '/usr/bin:/bin',
      USER: 'test',
      LC_ALL: 'en_US.UTF-8',
      CODEX_HOME: '/Users/test/.codex',
      ANTHROPIC_CONFIG_DIR: '/Users/test/.anthropic',
      WEB_LATEX_MCP_TOKEN: 'secret-token',
      WEB_LATEX_MCP_WORKSPACE: '/tmp/ws',
      WLM_SECRET: 'nope',
      OVERLEAF_GIT_TOKEN: 'olp-secret',
      GITHUB_TOKEN: 'gh-secret',
      GH_TOKEN: 'gh-secret-2',
      GITLAB_TOKEN: 'gl-secret',
      GIT_ASKPASS: '/bin/false',
      SSH_AUTH_SOCK: '/tmp/ssh.sock',
      AWS_SECRET_ACCESS_KEY: 'aws-secret',
      RANDOM_API_KEY: 'should-not-leak',
      HF_TOKEN: 'hf-secret',
      NPM_TOKEN: 'npm-secret',
    });

    expect(env).toEqual({
      HOME: '/Users/test',
      PATH: '/usr/bin:/bin',
      USER: 'test',
      LC_ALL: 'en_US.UTF-8',
      CODEX_HOME: '/Users/test/.codex',
      ANTHROPIC_CONFIG_DIR: '/Users/test/.anthropic',
    });
  });
});
