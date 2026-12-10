// Resolve the immutable artifact consumed by a successful deployment to TEST.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import process from 'node:process';

const repo = 'ucdavis/caes-ai';
function api(path, ...options) {
  return JSON.parse(execFileSync('gh', ['api', `repos/${repo}/${path}`, ...options], { encoding: 'utf8' }));
}

function testedArtifact(job) {
  const records = job.steps.filter(step => step.name.startsWith('Record verified TEST artifact '));
  if (records.length) {
    assert.equal(records.length, 1, 'Ambiguous TEST deployment record.');
    assert.equal(records[0].conclusion, 'success', 'TEST did not record a verified artifact.');
    const record = /^Record verified TEST artifact ([1-9]\d*) SHA-256 (?:sha256:)?([0-9a-f]{64})$/.exec(records[0].name);
    assert.ok(record, 'Invalid TEST artifact record.');
    return { id: record[1], digest: `sha256:${record[2]}` };
  }

  // Earlier TEST runs recorded the downloaded ID and digest only in the deploy job log.
  const log = execFileSync('gh', ['run', 'view', '--repo', repo, '--job', String(job.id), '--log'],
    { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  const downloads = [...log.matchAll(/Z\s+artifact-ids: ([1-9]\d*)\s*$/gm)];
  assert.equal(downloads.length, 1, 'Cannot identify the artifact deployed to TEST. Select a fresh TEST run.');
  const hashes = [...log.matchAll(/Z SHA256 digest of downloaded artifact is ([0-9a-f]{64})\s*$/gm)];
  assert.equal(hashes.length, 1, 'Cannot verify the TEST download digest. Select a fresh TEST run.');
  return { id: downloads[0][1], digest: `sha256:${hashes[0][1]}` };
}

function candidate(runId) {
  assert.match(runId, /^[1-9]\d*$/, 'Enter the numeric Deploy Azure test run ID.');
  const run = api(`actions/runs/${runId}`);
  assert.ok(String(run.id) === runId && run.repository.full_name === repo && run.head_repository?.id === run.repository.id &&
    run.path === '.github/workflows/deploy-azure-test.yml' && run.head_branch === 'main' &&
    ['push', 'workflow_dispatch'].includes(run.event), 'Select a main deployment from the trusted TEST workflow.');
  assert.ok(run.status === 'completed' && run.conclusion === 'success', 'The selected TEST run must have succeeded.');
  assert.match(run.head_sha, /^[0-9a-f]{40}$/);
  const comparison = api(`compare/${run.head_sha}...main?per_page=1`, '--jq', '{status}');
  assert.ok(['ahead', 'identical'].includes(comparison.status), 'The TEST commit must still be on main.');

  const { jobs } = api(`actions/runs/${runId}/attempts/${run.run_attempt}/jobs?per_page=100`);
  const deploy = jobs.find(job => job.name === 'deploy');
  assert.ok(deploy?.conclusion === 'success' && deploy.head_sha === run.head_sha, 'The TEST deploy job must have succeeded.');
  for (const name of ['Download the tested server ZIP', 'Deploy the built package', 'Verify the deployed commit, database and authentication']) {
    assert.ok(deploy.steps.some(step => step.name === name && step.conclusion === 'success'), `Missing successful TEST step: ${name}`);
  }

  const { id, digest } = testedArtifact(deploy);
  const artifact = api(`actions/artifacts/${id}`);
  assert.ok(String(artifact.id) === id && artifact.workflow_run?.id === run.id &&
    artifact.workflow_run.head_sha === run.head_sha && artifact.workflow_run.repository_id === run.repository.id,
    'The artifact does not belong to this TEST run and commit.');
  assert.match(artifact.name, new RegExp(`^azure-test-${run.head_sha}-[1-9]\\d*$`));
  assert.ok(artifact.expired === false && Date.parse(artifact.expires_at) > Date.now(), 'The tested artifact has expired.');
  assert.equal(artifact.digest, digest, 'The artifact digest differs from the verified TEST artifact.');
  return { runId, attempt: run.run_attempt, sha: run.head_sha, id, digest };
}

try {
  const selected = candidate(process.argv[2] ?? '');
  const json = JSON.stringify(selected);
  if (process.env.APPROVED_CANDIDATE) {
    assert.deepEqual(selected, JSON.parse(process.env.APPROVED_CANDIDATE), 'The TEST candidate changed after review. Dispatch a new promotion.');
  }
  const runUrl = `https://github.com/${repo}/actions/runs/${selected.runId}`;
  const summary = [
    '### Production release candidate',
    '',
    `- [TEST run ${selected.runId}, attempt ${selected.attempt}](${runUrl}/attempts/${selected.attempt})`,
    `- [Commit \`${selected.sha}\`](https://github.com/${repo}/commit/${selected.sha})`,
    `- [Artifact ${selected.id}](${runUrl}/artifacts/${selected.id})`,
    `- SHA-256 \`${selected.digest.slice(7)}\``,
    '',
  ].join('\n');
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `candidate=${json}\n`);
  process.stdout.write(json + '\n');
} catch (error) {
  process.stderr.write(error.message + '\n');
  process.exitCode = 1;
}
