import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

test('publishing the same artifact name creates versions and preserves files', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'klamp-artifacts-'));
  process.env.DATA_DIR = dir;
  process.env.LOG_LEVEL = 'silent';

  const dbModule = await import('../../server/src/db.ts');
  const {
    addArtifact,
    createThread,
    db,
    deleteArtifact,
    getArtifactVersionDiskPaths,
    getArtifactVersionFile,
    listArtifactVersions,
    listArtifacts,
  } = dbModule;

  try {
    const thread = createThread({
      title: 'artifact test',
      model: 'test/model',
      slug: 'artifact-test',
      workdir: '/home/agent/workspace',
      vcpu: 2,
      ramMb: 2048,
    });

    const first = addArtifact({
      threadId: thread.id,
      name: 'plan.html',
      description: 'v1',
      mime: 'text/html',
      size: 10,
      diskPath: '/tmp/plan-v1.html',
    });
    assert.equal(first.version, 1);
    assert.equal(first.versionCount, 1);
    assert.equal(first.createdAt, first.updatedAt);

    const second = addArtifact({
      threadId: thread.id,
      name: 'plan.html',
      description: 'v2',
      mime: 'text/html',
      size: 20,
      diskPath: '/tmp/plan-v2.html',
    });
    assert.equal(second.id, first.id);
    assert.equal(second.version, 2);
    assert.equal(second.versionCount, 2);
    assert.equal(second.createdAt, first.createdAt);
    assert.ok(second.updatedAt >= first.updatedAt);
    assert.equal(second.description, 'v2');
    assert.equal(second.size, 20);

    const versions = listArtifactVersions(first.id);
    assert.deepEqual(
      versions.map((version) => version.version),
      [2, 1],
    );
    assert.equal(versions[0]!.url, `/api/artifacts/${first.id}/raw?version=2`);
    assert.equal(versions[1]!.url, `/api/artifacts/${first.id}/raw?version=1`);
    assert.deepEqual(getArtifactVersionFile(first.id, 1), {
      diskPath: '/tmp/plan-v1.html',
      mime: 'text/html',
      size: 10,
    });
    assert.deepEqual(getArtifactVersionFile(first.id, 2), {
      diskPath: '/tmp/plan-v2.html',
      mime: 'text/html',
      size: 20,
    });
    assert.deepEqual(getArtifactVersionDiskPaths(first.id), [
      '/tmp/plan-v1.html',
      '/tmp/plan-v2.html',
    ]);

    assert.equal(listArtifacts(thread.id).length, 1);
    assert.equal(listArtifacts(thread.id)[0]!.versionCount, 2);

    assert.ok(deleteArtifact(first.id));
    assert.equal(listArtifactVersions(first.id).length, 0);
    assert.equal(listArtifacts(thread.id).length, 0);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
