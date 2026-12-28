import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { JANITOR_AUTHOR_EMAIL, STATE_FILE } from './config.js';

/**
 * Runs the whole engine as the action does, against a real repository with a real origin,
 * worktrees, commits and pushes. Only the two outside services are stand-ins, put first on
 * PATH: `claude` plans one fix and then makes it, and `gh` accepts the PR.
 */

const FAKE_CLAUDE = `#!/usr/bin/env node
const fs = require('fs');
fs.readFileSync(0);
let answer;
if (process.argv.includes('--permission-mode')) {
    fs.appendFileSync('app.txt', 'fixed\\n');
    answer = { summary: 'Added a line.', checksPassed: true };
} else {
    answer = { fixes: [{ slug: 'add-line', title: 'Add a line', description: 'Add a line to app.txt.', files: ['app.txt'] }] };
}
console.log(JSON.stringify({ type: 'result', subtype: 'success', structured_output: answer }));
`;

const FAKE_GH = `#!/usr/bin/env bash
case "$1 $2" in
    "repo view") echo main ;;
    "pr list") echo '[]' ;;
    "pr create") [ -n "$GH_FAIL_CREATE" ] && exit 1; echo https://github.com/acme/app/pull/1 ;;
    *) exit 1 ;;
esac
`;

const SCRIPTS_DIR = path.dirname(fileURLToPath(import.meta.url));

describe('a full sweep', { skip: process.platform === 'win32' ? 'the stand-in CLIs are POSIX scripts' : false }, () => {
    let root: string;
    let repo: string;
    let summaryFile: string;

    const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf-8', stdio: 'pipe' }).trim();
    const pushedBranches = () => git('ls-remote', '--heads', 'origin', 'janitor/*').split('\n').filter(Boolean).map(l => l.split('\t')[1]);

    function runSweep(lintCommand: string, extraEnv: Record<string, string> = {}) {
        return spawnSync(process.execPath, ['--import', 'tsx', 'code-janitor.ts', repo], {
            cwd: SCRIPTS_DIR,
            encoding: 'utf-8',
            timeout: 60_000,
            env: {
                HOME: root,
                PATH: `${path.join(root, 'bin')}${path.delimiter}${process.env.PATH}`,
                AI_PROVIDER: 'claude-code',
                AI_MODEL: 'sonnet',
                LINT_CMD: lintCommand,
                TEST_CMD: 'true',
                LLM_MAX_RETRIES: '0',
                GITHUB_STEP_SUMMARY: summaryFile,
                ...extraEnv,
            },
        });
    }

    beforeEach(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'janitor-sweep-'));
        repo = path.join(root, 'repo');
        summaryFile = path.join(root, 'summary.md');
        fs.mkdirSync(path.join(root, 'bin'));
        fs.writeFileSync(path.join(root, 'bin/claude'), FAKE_CLAUDE, { mode: 0o755 });
        fs.writeFileSync(path.join(root, 'bin/gh'), FAKE_GH, { mode: 0o755 });

        execFileSync('git', ['init', '-q', '--bare', '-b', 'main', path.join(root, 'origin.git')]);
        fs.mkdirSync(path.join(repo, 'android'), { recursive: true });
        git('init', '-q', '-b', 'main');
        git('config', 'user.name', 'Dev');
        git('config', 'user.email', 'dev@example.com');
        git('remote', 'add', 'origin', path.join(root, 'origin.git'));
        fs.writeFileSync(path.join(repo, '.gitignore'), 'local.properties\n');
        fs.writeFileSync(path.join(repo, 'android/build.gradle'), '\n');
        for (const line of ['one', 'two']) {
            fs.appendFileSync(path.join(repo, 'app.txt'), `${line}\n`);
            git('add', '-A');
            git('commit', '-q', '-m', line);
        }
        git('push', '-q', 'origin', 'main');
        // What an Android workflow writes into the checkout before the janitor starts.
        fs.writeFileSync(path.join(repo, 'android/local.properties'), 'sdk.dir=/sdk\n');
    });

    afterEach(() => {
        fs.rmSync(root, { recursive: true, force: true });
    });

    it('opens a PR for a fix whose checks need the gitignored local.properties', () => {
        const run = runSweep('grep -q sdk.dir android/local.properties');

        assert.equal(run.status, 0, run.stdout + run.stderr);
        const branches = pushedBranches();
        assert.equal(branches.length, 1);
        git('fetch', '-q', 'origin', branches[0]);
        assert.equal(git('show', '--format=%ae', '--name-only', 'FETCH_HEAD'), `${JANITOR_AUTHOR_EMAIL}\n\napp.txt`);
        assert.ok(fs.existsSync(path.join(repo, STATE_FILE)));
        assert.match(fs.readFileSync(summaryFile, 'utf-8'), /PRs opened \| 1 /);
    });

    it('counts a chore whose PR failed to open against max_prs_per_run', () => {
        fs.mkdirSync(path.join(repo, '.code-janitor/chores'), { recursive: true });
        fs.writeFileSync(path.join(repo, '.code-janitor/chores/tidy.toml'), 'instructions = "Add a line."\nfiles = ["app.txt"]\nonce = true\n');
        git('add', '.code-janitor');
        git('commit', '-q', '-m', 'add chore');
        git('push', '-q', 'origin', 'main');

        const run = runSweep('true', { MAX_PRS: '1', GH_FAIL_CREATE: '1' });

        assert.equal(run.status, 1, run.stdout + run.stderr);
        const branches = pushedBranches();
        assert.equal(branches.length, 1, run.stdout + run.stderr);
        assert.match(branches[0], /chore-tidy/);
    });

    it('fails the run when main is green but every fix fails its checks', () => {
        const run = runSweep('case "$PWD" in *janitor-worktree*) echo broken here; exit 1 ;; esac');

        assert.equal(run.status, 1, run.stdout + run.stderr);
        assert.deepEqual(pushedBranches(), []);
        assert.match(fs.readFileSync(summaryFile, 'utf-8'), /Run failed: No PR was opened: all 1 attempted fix\(es\) failed: 'add-line' \(Failed at lint\)/);
    });
});
