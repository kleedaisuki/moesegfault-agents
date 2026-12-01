import worker, { AuthSession, Session, Session4G, ConversationState, FileIngest } from '../../apps/worker/src/index.js';
import { ModelOperation as ActualModelOperation } from '../../apps/worker/src/auxiliary.js';
import { readChunkJson, writeChunkJson } from '../../apps/worker/src/persistence.js';
import type { Env } from '../../apps/worker/src/types.js';
export { AuthSession, Session, Session4G, ConversationState, FileIngest };
export class ModelOperation extends ActualModelOperation {
  constructor(private readonly testState: DurableObjectState, env: Env) { super(testState, env); }
  override async fetch(req: Request): Promise<Response> {
    if (new URL(req.url).pathname !== '/testing') return super.fetch(req);
    const input: any = await req.json();
    if (input.action === 'seed') {
      await this.testState.storage.put('compact.receipt.v1', input.receipt);
      await writeChunkJson(this.testState.storage, 'compact.input.v1', input.prepared);
      if (input.known) await writeChunkJson(this.testState.storage, 'compact.result.v1', input.known);
    }
    if (input.action === 'expire') {
      const receipt: any = await this.testState.storage.get('compact.receipt.v1');
      receipt.expires_at_ms = Date.now() - 1;
      await this.testState.storage.put('compact.receipt.v1', receipt);
      await super.alarm();
    }
    return Response.json({ receipt: await this.testState.storage.get('compact.receipt.v1'), output: await readChunkJson(this.testState.storage, 'compact.output.v1') });
  }
}
export default worker;
