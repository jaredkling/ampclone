import assert from 'node:assert/strict';
import test from 'node:test';
import { baseArgs } from '../../server/src/vm/images.ts';

function common(overrides: Partial<Parameters<typeof baseArgs>[0]> = {}) {
  return {
    name: 'abc123',
    uuid: '11111111-2222-4333-8444-555555555555',
    vcpu: 4,
    ramMb: 4096,
    disk: '/data/vms/id/overlay.qcow2',
    seed: '/data/vms/id/seed.iso',
    qmpPath: '/data/vms/id/qmp.sock',
    hostForwards: [
      { hostPort: 22100, guestPort: 22 },
      { hostPort: 23100, guestPort: 3000 },
    ],
    ...overrides,
  };
}

function pair(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index === -1 ? undefined : args[index + 1];
}

test('restricted VM args use KVM, CoW disk, host forwards and guestfwd proxy', () => {
  const args = baseArgs(
    common({
      restricted: true,
      guestProxyCmd: "/tmp/bridge.sh",
      loadSnapshot: 'klampstate',
    }),
  );

  assert.equal(pair(args, '-machine'), 'q35,accel=kvm');
  assert.equal(pair(args, '-cpu'), 'host');
  assert.equal(pair(args, '-smp'), '4');
  assert.equal(pair(args, '-m'), '4096');
  assert.equal(pair(args, '-uuid'), '11111111-2222-4333-8444-555555555555');
  assert.equal(pair(args, '-loadvm'), 'klampstate');

  const drives = args.filter((arg) => arg.startsWith('file='));
  assert.ok(
    drives.includes(
      'file=/data/vms/id/overlay.qcow2,if=virtio,cache=writeback,discard=unmap',
    ),
  );
  assert.ok(
    drives.includes('file=/data/vms/id/seed.iso,format=raw,if=virtio,readonly=on'),
    'cloud-init seed must be attached read-only',
  );

  const netdev = pair(args, '-netdev');
  assert.ok(netdev, 'netdev missing');
  assert.match(netdev!, /(^|,)restrict=on(,|$)/);
  assert.match(netdev!, /hostfwd=tcp:127\.0\.0\.1:22100-:22/);
  assert.match(netdev!, /hostfwd=tcp:127\.0\.0\.1:23100-:3000/);
  assert.match(
    netdev!,
    /guestfwd=tcp:10\.0\.2\.100:3128-cmd:\/tmp\/bridge.sh/,
    'guest egress must be the only host path',
  );
  assert.equal(pair(args, '-qmp'), 'unix:/data/vms/id/qmp.sock,server=on,wait=off');
  assert.equal(pair(args, '-display'), 'none');
});

test('additional guestfwd endpoints are added alongside the egress proxy', () => {
  const args = baseArgs(
    common({
      restricted: true,
      guestProxyCmd: '/tmp/proxy-bridge.sh',
      guestForwards: [
        { host: '10.0.2.100', guestPort: 3127, cmd: '/tmp/secrets-bridge.sh' },
      ],
    }),
  );
  const netdev = pair(args, '-netdev');
  assert.ok(netdev);
  assert.match(netdev!, /guestfwd=tcp:10\.0\.2\.100:3128-cmd:\/tmp\/proxy-bridge\.sh/);
  assert.match(netdev!, /guestfwd=tcp:10\.0\.2\.100:3127-cmd:\/tmp\/secrets-bridge\.sh/);
});

test('unrestricted builder VM can reach the network to install packages', () => {
  const args = baseArgs(common({ hostForwards: [{ hostPort: 22100, guestPort: 22 }] }));
  const netdev = pair(args, '-netdev');
  assert.ok(netdev);
  assert.doesNotMatch(netdev!, /restrict=on/);
  assert.doesNotMatch(netdev!, /guestfwd=/);
  assert.equal(pair(args, '-loadvm'), undefined);
});

test('restricted args without a bridge have no egress path at all', () => {
  const args = baseArgs(common({ restricted: true }));
  const netdev = pair(args, '-netdev');
  assert.ok(netdev);
  assert.match(netdev!, /restrict=on/);
  assert.doesNotMatch(
    netdev!,
    /guestfwd=/,
    'no guestfwd means no egress, but still no host gateway',
  );
});
