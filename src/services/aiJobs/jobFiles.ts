/**
 * Where an accepted AI job keeps its uploaded input until a worker reads it.
 *
 * A persistent job must survive the process that accepted it, so the upload
 * cannot stay in that process's memory (the in-process jobs lost it on every
 * restart). Redis is not the place either: BullMQ payloads carry only a
 * reference, never file bytes — the same rule as the PPT pipeline.
 *
 * Default: tenant-aware object storage (`putTenantFile`), PRIVATE, under the
 * job's organization — or, for the legacy deployment with no organization, the
 * private unattributed namespace. The worker reads it back with the Admin SDK
 * and the file is deleted when the job finishes, fails for good or is
 * cancelled; the recovery sweep removes anything a crash left behind.
 *
 * AI_JOB_STAGING=disk keeps staged files in a local directory instead
 * (AI_JOB_STAGING_DIR). For tests and single-machine development only: other
 * instances cannot read another machine's disk, so it is refused in
 * production.
 */
import { createHash } from 'crypto';
import { promises as fsp } from 'fs';
import os from 'os';
import path from 'path';
import type { StorageModule } from '../../core/storage/paths';

export interface StagedFile {
  storagePath: string;
  mimeType: string;
  originalName: string;
  size: number;
  sha256: string;
  /** 'storage' (object storage) or 'disk' (AI_JOB_STAGING=disk). */
  backend: 'storage' | 'disk';
}

const isProd = () => (process.env.NODE_ENV || '').toLowerCase() === 'production';
let warnedDiskInProd = false;

function backend(): 'storage' | 'disk' {
  const wanted = String(process.env.AI_JOB_STAGING || '').toLowerCase() === 'disk' ? 'disk' : 'storage';
  if (wanted === 'disk' && isProd()) {
    if (!warnedDiskInProd) {
      warnedDiskInProd = true;
      console.warn('[aiJobs] AI_JOB_STAGING=disk is refused in production (other instances cannot read this disk); using object storage.');
    }
    return 'storage';
  }
  return wanted;
}

const diskRoot = () => process.env.AI_JOB_STAGING_DIR || path.join(os.tmpdir(), 'ai-job-staging');

export function sha256(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex');
}

export async function stageJobFile(input: {
  buffer: Buffer;
  originalName: string;
  mimeType: string;
  module: StorageModule;
  jobId: string;
  orgId: string | null;
}): Promise<StagedFile> {
  const ext = (path.extname(input.originalName || '').toLowerCase() || '.bin').replace(/[^a-z0-9.]/g, '');
  const common = {
    mimeType: input.mimeType,
    originalName: input.originalName,
    size: input.buffer.length,
    sha256: sha256(input.buffer),
  };
  if (backend() === 'disk') {
    const dir = path.join(diskRoot(), input.jobId.replace(/[^a-zA-Z0-9_-]/g, ''));
    await fsp.mkdir(dir, { recursive: true });
    const file = path.join(dir, `source${ext}`);
    await fsp.writeFile(file, input.buffer);
    return { ...common, storagePath: file, backend: 'disk' };
  }
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { putTenantFile } = require('../../core/storage/storageService');
  const stored = await putTenantFile({
    buffer: input.buffer,
    fileName: `job-source${ext}`,
    contentType: input.mimeType || 'application/octet-stream',
    module: input.module,
    entityId: input.jobId,
    orgId: input.orgId,
  });
  return { ...common, storagePath: stored.storagePath, backend: 'storage' };
}

export async function readJobFile(file: Pick<StagedFile, 'storagePath' | 'backend'>): Promise<Buffer> {
  if (file.backend === 'disk') return fsp.readFile(file.storagePath);
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { downloadUnchecked } = require('../../core/storage/storageService');
  return downloadUnchecked(file.storagePath);
}

/** Best effort: a file that cannot be deleted now is retried by the recovery sweep. */
export async function deleteJobFile(file: Pick<StagedFile, 'storagePath' | 'backend'> | undefined | null, orgId: string | null): Promise<boolean> {
  if (!file?.storagePath) return true;
  try {
    if (file.backend === 'disk') {
      await fsp.rm(path.dirname(file.storagePath), { recursive: true, force: true });
      return true;
    }
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { deleteTenantFile } = require('../../core/storage/storageService');
    await deleteTenantFile(file.storagePath, { orgId });
    return true;
  } catch (err) {
    console.warn(`[aiJobs] could not delete staged file ${file.storagePath}:`, (err as Error).message);
    return false;
  }
}
