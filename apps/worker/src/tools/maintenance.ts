import type { Env } from "../types.js";
import {
  finishRun,
  recordResource,
  removeStorageObject,
  requireResource,
  reserveAccountResources,
} from "../billing.js";
import { sha256hex } from "../util.js";

type BlobRow = { object_key: string; account_id: string; status: string };
export async function workspaceMaintenance(env: Env): Promise<void> {
  await env.DB.prepare(
    "DELETE FROM workspace_blob_refs WHERE kind='fork-transfer' AND lease_until_ms<=?",
  )
    .bind(Date.now())
    .run();
  const rows = await env.DB.prepare(
    "SELECT object_key,account_id,status FROM workspace_blobs b WHERE lease_until_ms<=? AND NOT EXISTS(SELECT 1 FROM workspace_blob_refs r WHERE r.object_key=b.object_key) AND NOT EXISTS(SELECT 1 FROM workspace_versions v WHERE v.object_key=b.object_key) AND NOT EXISTS(SELECT 1 FROM space_files f WHERE f.blob_key=b.object_key AND f.status IN ('uploading','processed','deleting')) ORDER BY lease_until_ms,object_key LIMIT 32",
  )
    .bind(Date.now())
    .all<BlobRow>();
  for (const row of rows.results) {
    try {
      const claimed = await env.DB.prepare(
        "UPDATE workspace_blobs SET status='deleting' WHERE object_key=? AND account_id=? AND lease_until_ms<=? AND NOT EXISTS(SELECT 1 FROM workspace_blob_refs WHERE object_key=?) RETURNING object_key",
      )
        .bind(row.object_key, row.account_id, Date.now(), row.object_key)
        .first();
      if (!claimed) continue;
      const operation = `blob-gc:${await sha256hex(row.object_key)}`;
      const hold = await reserveAccountResources(
        env,
        row.account_id,
        operation,
      );
      const observation = await env.DB.prepare(
        "SELECT status FROM resource_observations WHERE run_id=? AND event_key='blob.delete'",
      )
        .bind(hold.id)
        .first<{ status: string }>();
      if (observation?.status !== "observed") {
        await requireResource(
          env,
          hold,
          "blob.delete",
          "r2_operation",
          "class_a",
        );
        await env.WORKSPACES.delete(row.object_key);
        await recordResource(
          env,
          hold,
          "blob.delete",
          "r2_operation",
          "class_a",
          1,
        );
      }
      await finishRun(env, hold);
      await removeStorageObject(env, row.object_key);
      await env.DB.prepare(
        "DELETE FROM workspace_blobs WHERE object_key=? AND account_id=? AND status='deleting' AND NOT EXISTS(SELECT 1 FROM workspace_blob_refs WHERE object_key=?)",
      )
        .bind(row.object_key, row.account_id, row.object_key)
        .run();
    } catch (error) {
      console.error(
        JSON.stringify({
          event: "workspace.blob_gc_deferred",
          object_key: row.object_key,
          error: String(error),
        }),
      );
    }
  }
  await env.DB.prepare(
    "DELETE FROM owner_blob_capacity_holds WHERE expires_at_ms<=?",
  )
    .bind(Date.now())
    .run();
}
