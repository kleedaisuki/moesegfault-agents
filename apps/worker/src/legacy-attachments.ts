import type { Env } from './types.js';
import type { Value } from './provider.js';
import { releaseAttachmentPins } from './attachments.js';
import { readChunkJson } from './persistence.js';

const prefix = 'legacy:attachment-release:';
const terminal = new Set(['completed','failed','incomplete','cancelled']);
interface Release { response_id: string }

export async function queueLegacyAttachmentRelease(storage: DurableObjectStorage, run: Value): Promise<void> {
  if (run.response?.attachments?.length) await storage.put(`${prefix}${run.response.id}`, {response_id:run.response.id});
}

export async function reconcileLegacyAttachmentReleases(env: Env, storage: DurableObjectStorage, data: Value): Promise<boolean> {
  const releases = await storage.list<Release>({prefix,limit:16});
  let pending = false;
  for (const [key,release] of releases) {
    const active = data.run;
    if (active?.id === release.response_id || active?.response_id === release.response_id || active?.response?.id === release.response_id) { pending = true; continue; }
    try {
      const response = await readChunkJson<Value>(storage, `typescript.response:${release.response_id}`);
      if (!response || !terminal.has(response.status) || response.provider_pending || response.execution_phase !== 'done') { pending = true; continue; }
      await releaseAttachmentPins(env, data.record.owner_id, release.response_id, data.record.id);
      await storage.delete(key);
    } catch (error) {
      pending = true;
      console.error('legacy.attachment_release_pending', {session_id:data.record.id,response_id:release.response_id,error:String(error)});
    }
  }
  return pending || releases.size === 16 && (await storage.list({prefix,limit:1})).size > 0;
}
