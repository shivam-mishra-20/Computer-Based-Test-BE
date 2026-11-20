/**
 * Persists rendered artifacts (.pptx/.pdf) to Firebase Storage and returns a
 * public URL, reusing the shared `bucket` from config/firebase. Same upload
 * pattern as fileController (createWriteStream). Objects are PRIVATE; the
 * stored value is the path and is signed on read.
 */
import { bucket } from '../../config/firebase';
import { jobStateOfGeneration, type JobState } from '../../queues/jobState';
import { signUnchecked } from '../../core/storage/storageService';

export interface StoredArtifact {
  url: string;
  storagePath: string;
}

/** A download link to a teacher's own paper or deck stays valid this long. */
const ARTIFACT_LINK_TTL_MS = 60 * 60 * 1000;

/**
 * Turn a stored artifact value into a link the app can download.
 *
 * ── Why this exists ─────────────────────────────────────────────────────────
 * Since P9A (2026-08-19) uploadArtifact stores a private PATH in artifactUrl /
 * pdfArtifactUrl, to be "signed on read". Nothing signed it: every AI route
 * returned the bare path, and the app's Download and PDF buttons handed
 * `ai-content/<owner>/<id>.pdf` to a file downloader as if it were a URL.
 *
 * Rows from before P9A hold a full public URL; those objects are still public,
 * so the URL is returned unchanged.
 *
 * `signUnchecked` is correct only because every caller has already loaded the
 * generation by `{ _id, createdBy: <requester> }` inside the requester's
 * tenant — that owner check is the authorization.
 */
export async function artifactDownloadUrl(stored?: string | null): Promise<string | undefined> {
  if (!stored) return undefined;
  if (/^https?:\/\//i.test(stored)) return stored;
  try {
    return await signUnchecked(stored, ARTIFACT_LINK_TTL_MS);
  } catch (err) {
    console.error('[aiContent] could not sign artifact', stored, (err as Error)?.message);
    return undefined;
  }
}

/**
 * A generation as the API returns it: stored paths replaced by download links,
 * plus `jobState` — the shared job vocabulary (queues/jobState.ts) beside the
 * generation's own `status`, which is unchanged.
 */
export async function withArtifactLinks<T extends { artifactUrl?: string; pdfArtifactUrl?: string; status?: string; error?: unknown }>(
  generation: T,
): Promise<T & { jobState: JobState }> {
  const [artifactUrl, pdfArtifactUrl] = await Promise.all([
    artifactDownloadUrl(generation.artifactUrl),
    artifactDownloadUrl(generation.pdfArtifactUrl),
  ]);
  return { ...generation, artifactUrl, pdfArtifactUrl, jobState: jobStateOfGeneration(generation) };
}

export async function uploadArtifact(
  buffer: Buffer,
  storagePath: string,
  contentType: string,
  metadata: Record<string, string> = {},
): Promise<StoredArtifact> {
  const blob = bucket.file(storagePath);
  const blobStream = blob.createWriteStream({
    metadata: { contentType, metadata },
    resumable: false,
  });

  await new Promise<void>((resolve, reject) => {
    blobStream.on('error', reject);
    blobStream.on('finish', resolve);
    blobStream.end(buffer);
  });

  // No makePublic(). An AI-generated question paper is a tenant document — it
  // was world-readable to anyone with the URL, which for a paper that has not
  // been sat yet is the worst possible default. The caller stores the PATH and
  // signs it per request through `artifactDownloadUrl` below.
  return { url: storagePath, storagePath };
}

/** Best-effort delete; never throws (history delete should still succeed). */
export async function deleteArtifact(storagePath?: string): Promise<void> {
  if (!storagePath) return;
  try {
    await bucket.file(storagePath).delete({ ignoreNotFound: true });
  } catch (err) {
    console.warn('[aiContent] Failed to delete artifact:', storagePath, err);
  }
}

/**
 * Upload a source file to a PRIVATE staging path (no makePublic) so the async
 * pipeline worker — a separate process — can download it back via the Admin
 * SDK's own credentials. BullMQ job payloads carry only this storage ref, never
 * raw file bytes, through Redis.
 */
export async function stageSourceFile(
  buffer: Buffer,
  storagePath: string,
  contentType: string,
): Promise<{ storagePath: string }> {
  const blob = bucket.file(storagePath);
  const blobStream = blob.createWriteStream({
    metadata: { contentType },
    resumable: false,
  });
  await new Promise<void>((resolve, reject) => {
    blobStream.on('error', reject);
    blobStream.on('finish', resolve);
    blobStream.end(buffer);
  });
  return { storagePath };
}
