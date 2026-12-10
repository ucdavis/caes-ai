import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { after, test } from 'node:test';
import { fileURLToPath, URL } from 'node:url';

const cli = fileURLToPath(new URL('./promotion-candidate.mjs', import.meta.url));
const repo = 'ucdavis/caes-ai';
const sha = 'a'.repeat(40);
const digest = 'sha256:' + 'b'.repeat(64);
const selected = { runId: '123', attempt: 2, sha, id: '456', digest };
const temp = mkdtempSync(join(tmpdir(), 'caes-ai-promote-'));
after(() => rmSync(temp, { recursive: true, force: true }));

// Shell out to the candidate selector with the same GitHub API and CLI responses
// that an operator would see. The test process has no cloud credentials.
writeFileSync(join(temp, 'gh'), `#!${process.execPath}
const responses = JSON.parse(process.env.GH_RESPONSES);
const reply = responses[process.argv.slice(2).join(' ')];
if (reply === undefined) process.exit(1);
console.log(typeof reply === 'string' ? reply : JSON.stringify(reply));
`, { mode: 0o700 });

function fixture() {
  const run = { id: 123, repository: { full_name: repo, id: 42 }, head_repository: { id: 42 },
    head_branch: 'main', head_sha: sha, run_attempt: 2, path: '.github/workflows/deploy-azure-test.yml',
    event: 'workflow_dispatch', status: 'completed', conclusion: 'success' };
  const deploy = { name: 'deploy', id: 789, head_sha: sha, conclusion: 'success', steps: [
    'Download the tested server ZIP', 'Deploy the built package', 'Verify the deployed commit, database and authentication',
    `Record verified TEST artifact 456 SHA-256 ${digest.slice(7)}`,
  ].map(name => ({ name, conclusion: 'success' })) };
  const artifact = { id: 456, name: `azure-test-${sha}-1`, expired: false,
    expires_at: '2099-01-01T00:00:00Z', workflow_run: { id: 123, head_sha: sha, repository_id: 42 }, digest };
  const responses = {
    [`api repos/${repo}/actions/runs/123`]: run,
    [`api repos/${repo}/compare/${sha}...main?per_page=1 --jq {status}`]: { status: 'ahead' },
    [`api repos/${repo}/actions/runs/123/attempts/2/jobs?per_page=100`]: { jobs: [deploy] },
    [`api repos/${repo}/actions/artifacts/456`]: artifact,
  };
  return { run, deploy, artifact, responses };
}
function resolve(responses, approved = '', runId = '123') {
  return spawnSync(process.execPath, [cli, runId], { encoding: 'utf8', env: {
    PATH: temp, GH_RESPONSES: JSON.stringify(responses), APPROVED_CANDIDATE: approved,
  } });
}

test('promotes the recorded artifact even when only the TEST deploy job was retried', () => {
  const result = resolve(fixture().responses, JSON.stringify(selected));
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), selected);
});

test('older TEST attempts must identify exactly one downloaded artifact in their deploy log', () => {
  const { deploy, responses } = fixture();
  deploy.steps.pop();
  const key = `run view --repo ${repo} --job 789 --log`;
  responses[key] = 'deploy\tUNKNOWN STEP\t2026-09-04T11:00:00Z   artifact-ids: 456\n';
  assert.notEqual(resolve(responses).status, 0);
  responses[key] += `deploy\tUNKNOWN STEP\t2026-09-04T11:00:01Z SHA256 digest of downloaded artifact is ${digest.slice(7)}\n`;
  assert.equal(resolve(responses).status, 0);
  responses[key] += 'deploy\tUNKNOWN STEP\t2026-09-04T11:01:00Z   artifact-ids: 999';
  assert.notEqual(resolve(responses).status, 0);
});

test('rejects untrusted runs, missing verification, and invalid or expired artifacts', () => {
  const cases = [
    f => { f.run.event = 'pull_request'; },
    f => { f.run.head_branch = 'feature'; },
    f => { f.run.head_repository.id = 43; },
    f => { f.run.path = '.github/workflows/ci.yml'; },
    f => { f.run.conclusion = 'failure'; },
    f => { f.deploy.steps[2].conclusion = 'skipped'; },
    f => { f.artifact.expired = true; },
    f => { f.artifact.expires_at = '2000-01-01T00:00:00Z'; },
    f => { f.artifact.workflow_run.id = 124; },
    f => { f.artifact.id = 457; },
    f => { f.artifact.digest = null; },
    f => { f.artifact.digest = 'sha256:' + 'c'.repeat(64); },
    f => { delete f.responses[`api repos/${repo}/actions/artifacts/456`]; },
  ];
  for (const change of cases) {
    const f = fixture();
    change(f);
    assert.notEqual(resolve(f.responses).status, 0, change.toString());
  }
  assert.notEqual(resolve({}, '', 'main').status, 0);
});

test('rejects a different ID, digest or TEST attempt after approval', () => {
  const { responses } = fixture();
  for (const change of [{ id: '987' }, { digest: 'sha256:' + 'c'.repeat(64) }, { attempt: 1 }]) {
    const result = resolve(responses, JSON.stringify({ ...selected, ...change }));
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /candidate changed after review/);
  }
});
