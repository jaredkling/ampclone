import assert from 'node:assert/strict';
import test from 'node:test';
import { parseSnapshotList } from '../../server/src/vm/images.ts';

test('parses qemu-img snapshot -l human output', () => {
  const output = `Snapshot list:
ID      TAG               VM_SIZE                DATE        VM_CLOCK     ICOUNT
1       klampstate          398 MiB 2026-12-06 20:56:02  0000:00:31.939         --
2       second            12 MiB 2026-12-06 21:00:00  0000:00:02.000         --
`;
  assert.deepEqual(parseSnapshotList(output), ['klampstate', 'second']);
});

test('ignores headers, empty output, and malformed lines', () => {
  assert.deepEqual(parseSnapshotList(''), []);
  assert.deepEqual(
    parseSnapshotList(`Snapshot list:
ID      TAG               VM_SIZE                DATE        VM_CLOCK     ICOUNT
`),
    [],
  );
  assert.deepEqual(parseSnapshotList('garbage\n1\nno tag here\n'), []);
});
