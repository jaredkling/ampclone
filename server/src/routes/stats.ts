import type { FastifyInstance } from 'fastify';
import type { Stats } from '@klamp/shared';
import { paths } from '../config.js';
import { getStats, listThreads } from '../db.js';
import { dirSize, mapLimit } from '../util.js';
import { PRISTINE_IMAGE, qemuImgInfo } from '../vm/images.js';
import { vm } from '../vm/manager.js';

export async function statsRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/stats', async (): Promise<Stats> => {
    const stats = getStats();
    const threads = listThreads();
    const disks = await mapLimit(threads, 4, (thread) => vm.diskBytes(thread.id));
    const vmDisk = disks.reduce((sum, n) => sum + n, 0);
    const base = await qemuImgInfo(paths.baseImage);
    const pristine = await qemuImgInfo(PRISTINE_IMAGE);
    const artifacts = await dirSize(paths.artifacts);
    return {
      ...stats,
      runningVms: threads.filter((t) => t.vmState === 'running').length,
      totalVms: threads.length,
      diskBytes: vmDisk + (base?.actualSize ?? 0) + (pristine?.actualSize ?? 0) + artifacts,
    };
  });
}
