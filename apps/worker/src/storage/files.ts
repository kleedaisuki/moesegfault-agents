import { parseJson,stringifyJson,cloneJson,canonicalJson } from '../json.js';
import type { Env } from '../types.js';
import { HttpError } from '../util.js';
import { accountEntitlement, registerStorageObject, removeStorageObject, ensureAllowance, reserveAccountResources, requireResource, recordResource, finishRun } from '../billing.js';
import { json, fail, hash, list, limit, body, type Json } from './common.js';
const purposes = new Set(['user_data', 'assistants', 'agents', 'vision', 'batch', 'fine-tune', 'evals']);
const filenameValid = (name: unknown): name is string => typeof name === 'string' && !!name.trim() && new TextEncoder().encode(name).length <= 255 && name !== '.' && name !== '..' && !/[\p{Cc}/\\]/u.test(name);
const publicFile = (f: Json): Json => ({ id: f.id, object: 'file', bytes: f.bytes, created_at: Math.floor(f.created_at_ms / 1000), filename: f.filename, purpose: f.purpose, status: f.status === 'processed' ? 'processed' : f.status === 'uploading' ? 'uploaded' : 'error', sha256: f.sha256, content_type: f.content_type, updated_at: Math.floor(f.updated_at_ms / 1000), ...(f.status === 'processed' ? {} : { diagnostics: { upload_status: f.status, operation_id: f.reservation_id } }) });
async function ensureSpace(env: Env, owner: string): Promise<Json> {
  const id = `space_${await hash(owner)}`, now = Date.now();
  await env.DB.prepare("INSERT INTO spaces(id,account_id,name,created_at_ms,updated_at_ms) VALUES(?,?,'My Space',?,?) ON CONFLICT(account_id) DO NOTHING").bind(id, owner, now, now).run();
  return (await env.DB.prepare('SELECT * FROM spaces WHERE account_id=?').bind(owner).first<Json>())!;
}
async function limits(env: Env, owner: string): Promise<{ bytes: number; files: number; file_bytes: number; versions: number }> {
  const { tier } = await accountEntitlement(env, owner);
  const plan = ({ free: [268435456, 100], go: [1073741824, 1000], plus: [10737418240, 5000], pro: [107374182400, 50000] } as Record<string, number[]>)[tier] ?? [268435456, 100];
  return { bytes: plan[0]!, files: plan[1]!, file_bytes: 67108864, versions: plan[1]! };
}
export async function files(req: Request, env: Env, owner: string): Promise<Response | undefined> {
  const url = new URL(req.url), path = url.pathname, method = req.method;
  if (path === '/v1/space') {
    if (!['GET', 'PATCH'].includes(method)) return fail(405, 'method_not_allowed', 'Method not allowed');
    const space = await ensureSpace(env, owner);
    if (method === 'PATCH') {
      const input = await body(req);
      if (!input || Object.keys(input).length !== 1 || typeof input.name !== 'string' || !input.name.trim() || new TextEncoder().encode(input.name).length > 100 || /\p{Cc}/u.test(input.name)) return fail(400, 'invalid_file_request', 'Provide a valid Space name');
      space.name = input.name; space.updated_at_ms = Date.now();
      await env.DB.prepare('UPDATE spaces SET name=?,updated_at_ms=? WHERE account_id=?').bind(space.name, space.updated_at_ms, owner).run();
    }
    const usage = await env.DB.prepare("SELECT (SELECT COALESCE(SUM(bytes),0) FROM (SELECT MAX(bytes) bytes FROM space_storage_capacity WHERE account_id=?1 GROUP BY object_key)) bytes,(SELECT COUNT(*) FROM space_files WHERE account_id=?1 AND status IN ('uploading','processed','deleting')) files,(SELECT COUNT(*) FROM workspace_versions WHERE account_id=?1) versions,(SELECT COALESCE(SUM(archive_bytes),0) FROM (SELECT object_key,MAX(archive_bytes) archive_bytes FROM workspace_versions WHERE account_id=?1 GROUP BY object_key)) version_bytes").bind(owner).first<Json>();
    const cap = await limits(env, owner);
    return json({ id: space.id, object: 'space', name: space.name, created_at: Math.floor(space.created_at_ms / 1000), updated_at: Math.floor(space.updated_at_ms / 1000), usage: { ...usage, limit_bytes: cap.bytes, limit_files: cap.files, file_limit_bytes: cap.file_bytes, limit_versions: cap.versions } });
  }
  const match = /^\/v1\/(?:space\/)?files(?:\/([^/]+)(?:\/(content))?)?\/?$/.exec(path);
  if (!match) return undefined;
  const id = match[1];
  if (!id && method === 'POST') return upload(req, env, owner);
  if (!id && method === 'GET') {
    const count = limit(url), order = url.searchParams.get('order') ?? 'desc', purpose = url.searchParams.get('purpose') ?? '', after = url.searchParams.get('after') ?? '';
    if (!count || !['asc', 'desc'].includes(order) || (purpose && !purposes.has(purpose))) return fail(400, 'invalid_file_request', 'Invalid file list parameters');
    const cursor = after ? await env.DB.prepare("SELECT created_at_ms,id FROM space_files WHERE id=? AND account_id=? AND status!='deleted'").bind(after, owner).first<Json>() : undefined;
    if (after && !cursor) return fail(400, 'invalid_file_request', 'File cursor is not available in your Space');
    const result = await env.DB.prepare(`SELECT * FROM space_files WHERE account_id=? AND status!='deleted' AND (?='' OR purpose=?) AND (?='' OR (created_at_ms,id) ${order === 'asc' ? '>' : '<'} (?,?)) ORDER BY created_at_ms ${order},id ${order} LIMIT ?`).bind(owner, purpose, purpose, after, cursor?.created_at_ms ?? 0, after, count + 1).all<Json>();
    return list(result.results.slice(0, count).map(publicFile), result.results.length > count);
  }
  if (!id) return fail(405, 'method_not_allowed', 'Method not allowed');
  const file = await env.DB.prepare(`SELECT * FROM space_files WHERE id=? AND account_id=? ${method === "DELETE" ? "AND status IN ('processed','deleting','deleted','failed')" : "AND status!='deleted'"}`).bind(id, owner).first<Json>();
  if (!file) return fail(404, 'file_not_found', 'File not found');
  if (match[2]) return method === 'GET' && file.status === 'processed' ? downloadFileObject(req, env, file) : fail(404, 'file_not_found', 'File not found');
  if (method === 'GET') return json(publicFile(file));
  if (method === 'PATCH') {
    if(file.status!=='processed')return fail(404,'file_not_found','File not found');
    const input = await body(req);
    if (!input || Object.keys(input).length !== 1 || !filenameValid(input.filename)) return fail(400, 'invalid_file_request', 'Provide a valid filename');
    file.filename = input.filename; file.updated_at_ms = Date.now();
    await env.DB.prepare('UPDATE space_files SET filename=?,updated_at_ms=? WHERE id=? AND account_id=? AND status=\'processed\'').bind(file.filename, file.updated_at_ms, id, owner).run();
    return json(publicFile(file));
  }
  if (method !== 'DELETE') return fail(405, 'method_not_allowed', 'Method not allowed');
  if (file.status === 'deleted') return json({ id, object: 'file', deleted: true });
  if (await env.DB.prepare('SELECT file_id FROM file_attachment_pins WHERE file_id=? LIMIT 1').bind(id).first()) return fail(409,'file_in_use','The file is in use by an active response; retry after it finishes or is cancelled');
  if(file.status!=='failed'){const claimed=await env.DB.prepare("UPDATE space_files SET status='deleting',deletion_reason='user',updated_at_ms=? WHERE id=? AND account_id=? AND status IN ('processed','deleting') AND NOT EXISTS(SELECT 1 FROM file_attachment_pins WHERE file_id=space_files.id) RETURNING id").bind(Date.now(),id,owner).first();if(!claimed)return fail(409,'file_in_use','The file is in use by an active response; retry after it finishes or is cancelled');}
  if(file.blob_key)await env.DB.prepare("DELETE FROM workspace_blob_refs WHERE account_id=? AND kind='space-file' AND ref_id=?").bind(owner,id).run();
  else{await env.WORKSPACES.delete(file.object_key);await removeStorageObject(env,file.object_key,Date.now());}
  await env.DB.prepare("UPDATE space_files SET status='deleted',updated_at_ms=? WHERE id=? AND account_id=?").bind(Date.now(), id, owner).run();
  return json({ id, object: 'file', deleted: true });
}
async function upload(req: Request, env: Env, owner: string, inlineKey: string | null = null): Promise<Response> {
  const url = new URL(req.url), mime = req.headers.get('content-type') ?? 'application/octet-stream';
  let filename: string, purpose: string, contentType: string, bytes: number, sha: string, source: ReadableStream | ArrayBuffer;
  if (!req.headers.has('content-length')) return fail(411, 'file_length_required', 'Provide Content-Length for the upload');
  if (mime.toLowerCase().startsWith('multipart/form-data;')) {
    if (Number(req.headers.get('content-length')) > 16842752) return fail(413, 'file_too_large', 'The file exceeds the upload size limit');
    const form = await req.formData(), file = form.get('file');
    if (!(file instanceof File) || form.getAll('file').length !== 1 || form.getAll('purpose').length > 1 || [...form.keys()].some(k => !['file', 'purpose'].includes(k))) return fail(400, 'invalid_file_request', 'Provide one file and a valid purpose');
    filename = file.name; purpose = String(form.get('purpose') ?? 'user_data'); contentType = file.type || 'application/octet-stream'; bytes = file.size;
    if (bytes > 16777216) return fail(413, 'file_too_large', 'The file exceeds the upload size limit');
    source = await file.arrayBuffer(); sha = await hash(source);
  } else {
    filename = url.searchParams.get('filename') ?? ''; purpose = url.searchParams.get('purpose') ?? 'user_data'; contentType = mime;
    bytes = Number(req.headers.get('content-length')); sha = req.headers.get('x-content-sha256') ?? ''; source = req.body ?? new ArrayBuffer(0);
    if (!/^[0-9a-f]{64}$/.test(sha) || !Number.isSafeInteger(bytes) || bytes < 0) return fail(400, 'invalid_file_request', 'Raw uploads require filename, length and SHA-256');
  }
  if (bytes > 67108864) return fail(413, 'file_too_large', 'The file exceeds the upload size limit');
  if (!filenameValid(filename) || !purposes.has(purpose) || !contentType || contentType.length > 127 || /[^\x20-\x7e]/.test(contentType)) return fail(400, 'invalid_file_request', 'Invalid filename, content type or file purpose');
  if (await env.DB.prepare('SELECT account_id FROM resource_account_blocks WHERE account_id=?').bind(owner).first()) return fail(402, 'storage_debt', 'Resolve outstanding storage charges before adding files');
  await ensureAllowance(env, owner);
  const space = await ensureSpace(env, owner), cap = await limits(env, owner), id = `file-${crypto.randomUUID().replaceAll('-', '')}`, key = `spaces/${await hash(owner)}/files/${id}`, run = `space-upload:${id}`, now = Date.now();
  const inserted = await env.DB.prepare("INSERT INTO space_files(id,account_id,space_id,filename,purpose,content_type,object_key,bytes,sha256,status,reservation_id,created_at_ms,updated_at_ms,recovery_at_ms,inline_key) SELECT ?1,?2,?3,?4,?5,?6,?7,?8,?9,'uploading',?10,?11,?11,?11+150000,?14 WHERE (SELECT COALESCE(SUM(bytes),0) FROM (SELECT MAX(bytes) bytes FROM space_storage_capacity WHERE account_id=?2 GROUP BY object_key))<=?12-?8 AND (SELECT COUNT(*) FROM space_files WHERE account_id=?2 AND status IN ('uploading','processed','deleting'))<?13 AND (?14 IS NULL OR NOT EXISTS(SELECT 1 FROM space_files WHERE account_id=?2 AND inline_key=?14 AND status IN ('uploading','processed'))) ON CONFLICT DO NOTHING RETURNING id").bind(id, owner, space.id, filename, purpose, contentType, key, bytes, sha, run, now, cap.bytes, cap.files, inlineKey).first();
  if (!inserted) return fail(409, 'space_limit_exceeded', 'Your Space storage or file-count limit has been reached');
  const reservation = await reserveAccountResources(env, owner, run);
  await requireResource(env, reservation, 'file.upload', 'r2_operation', 'class_a');
  let dispatched = false;
  try {
    dispatched=true;
    const object = await putUpload(env,key,source,bytes,sha,contentType);
    if (!object || object.size !== bytes) throw new Error('file_upload_failed');
  } catch (error) {
    console.error('space.upload_failed', { account_id: owner, file_id: id, error: String(error) });
    await env.DB.prepare("UPDATE space_files SET upload_outcome='failed',upload_operations=?,updated_at_ms=? WHERE id=? AND account_id=? AND status='uploading'").bind(dispatched ? 1 : 0, Date.now(), id, owner).run();
    await recordResource(env, reservation, 'file.upload', 'r2_operation', 'class_a', dispatched ? 1 : 0);
    await finishRun(env, reservation);
    await env.DB.prepare("UPDATE space_files SET status='deleting',deletion_reason='upload_abort',updated_at_ms=? WHERE id=? AND account_id=? AND status='uploading'").bind(Date.now(),id,owner).run();
    await env.WORKSPACES.delete(key);
    await env.DB.prepare("UPDATE space_files SET status='failed',updated_at_ms=? WHERE id=? AND account_id=? AND status='deleting'").bind(Date.now(),id,owner).run();
    return fail(400, 'file_upload_failed', 'File upload did not complete or its checksum did not match; upload it again as a new file');
  }
  await env.DB.prepare("UPDATE space_files SET upload_outcome='stored',upload_operations=1 WHERE id=? AND account_id=? AND status='uploading'").bind(id,owner).run();
  await recordResource(env, reservation, 'file.upload', 'r2_operation', 'class_a', 1);
  await registerStorageObject(env, owner, null, key, bytes, now);
  await env.DB.prepare("UPDATE space_files SET status='processed',updated_at_ms=? WHERE id=? AND account_id=? AND status='uploading'").bind(Date.now(), id, owner).run();
  await finishRun(env, reservation);
  return json(publicFile({ id, filename, purpose, content_type: contentType, bytes, sha256: sha, created_at_ms: now, updated_at_ms: Date.now(), status: 'processed' }));
}
async function putUpload(env:Env,key:string,source:ReadableStream|ArrayBuffer,bytes:number,sha:string,contentType:string):Promise<R2Object|null>{
  const options={sha256:sha,httpMetadata:{contentType},customMetadata:{sha256:sha}};
  if(source instanceof ArrayBuffer)return env.WORKSPACES.put(key,source,options);
  const transfer=new FixedLengthStream(bytes),abort=new AbortController(),timer=setTimeout(()=>abort.abort(new Error('file_upload_timeout')),120000);
  try{
    const piped=source.pipeTo(transfer.writable,{signal:abort.signal});
    const [object]=await Promise.all([env.WORKSPACES.put(key,transfer.readable,options),piped]);
    return object;
  }finally{clearTimeout(timer);abort.abort();}
}
export async function downloadFileObject(req: Request, env: Env, file: Json): Promise<Response> {
  const etag = `"${file.sha256}"`, size = Number(file.bytes), headers = new Headers({ ETag: etag, 'Accept-Ranges': 'bytes', 'X-Content-Sha256': file.sha256, 'X-Content-Type-Options': 'nosniff' });
  const none = req.headers.get('if-none-match');
  if (none && (none.trim() === '*' || none.split(',').some(x => x.trim().replace(/^W\//, '') === etag))) return new Response(null, { status: 304, headers });
  let range: { offset: number; length: number } | undefined;
  const requested = req.headers.get('range'), ifRange = req.headers.get('if-range');
  if (requested && (!ifRange || ifRange.trim() === etag) && !requested.includes(',') && requested.toLowerCase().startsWith('bytes=')) {
    const match = /^bytes=(\d*)-(\d*)$/i.exec(requested.trim());
    let start = NaN, end = NaN;
    if (match && (match[1] || match[2])) {
      start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
      end = match[1] ? (match[2] ? Math.min(size - 1, Number(match[2])) : size - 1) : size - 1;
    }
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= size || end < start || (!match?.[1] && Number(match?.[2]) === 0)) {
      headers.set('Content-Range', `bytes */${size}`);
      return new Response(stringifyJson({ error: { code: 'invalid_range', message: 'Requested file byte range cannot be satisfied', type: 'agents_error' } }), { status: 416, headers });
    }
    range = { offset: start, length: end - start + 1 };
  }
  const resources=await reserveAccountResources(env,String(file.account_id),`file-read:${crypto.randomUUID()}`);
  await requireResource(env,resources,'file.read','r2_operation','class_b');
  const object = await env.WORKSPACES.get(file.blob_key ?? file.object_key, range ? { range } : undefined);
  await recordResource(env,resources,'file.read','r2_operation','class_b',1);
  await finishRun(env,resources);
  if (!object) return fail(409, 'file_not_ready', 'File content is unavailable');
  headers.set('Content-Type', file.content_type); headers.set('Content-Length', String(range?.length ?? size));
  const name=String(file.filename),fallback=Array.from(name,c=>/^[A-Za-z0-9._-]$/.test(c)?c:'_').join(''),encoded=Array.from(new TextEncoder().encode(name),byte=>byte>=48&&byte<=57||byte>=65&&byte<=90||byte>=97&&byte<=122||[46,45,95].includes(byte)?String.fromCharCode(byte):`%${byte.toString(16).padStart(2,'0').toUpperCase()}`).join('');
  headers.set('Content-Disposition',`attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`);

  if (range) headers.set('Content-Range', `bytes ${range.offset}-${range.offset + range.length - 1}/${size}`);
  return new Response(object.body, { status: range ? 206 : 200, headers });
}

export interface OwnedFile {
  id:string; account_id:string; filename:string; purpose:string; content_type:string; object_key:string;
  blob_key:string|null; bytes:number; sha256:string; status:string; reservation_id:string; created_at_ms:number; updated_at_ms:number;
}
export async function saveBytesIdempotent(env:Env,owner:string,key:string,filename:string,media:string,bytes:Uint8Array):Promise<OwnedFile>{
  if(bytes.length>16777216)throw new HttpError(413,'file_too_large','The inline file exceeds the upload size limit');
  const inlineKey=await hash(key),sha=await hash(bytes);
  const find=()=>env.DB.prepare("SELECT * FROM space_files WHERE account_id=? AND inline_key=? AND status IN ('uploading','processed')").bind(owner,inlineKey).first<OwnedFile>();
  let existing=await find();
  if(existing){
    if(existing.sha256!==sha||existing.bytes!==bytes.length||existing.filename!==filename||existing.content_type!==media)throw new HttpError(409,'file_publication_conflict','The inline file identity has different content');
    if(existing.status==='processed')return existing;
    throw new HttpError(409,'file_upload_pending','An identical inline file is still being stored');
  }
  const request=new Request(`https://files.internal/v1/files?filename=${encodeURIComponent(filename)}&purpose=user_data`,{method:'POST',headers:{'content-type':media,'content-length':String(bytes.length),'x-content-sha256':sha},body:bytes});
  const response=await upload(request,env,owner,inlineKey);
  if(!response.ok){existing=await find();if(existing?.status==='processed'&&existing.sha256===sha)return existing;const error=await response.json() as {error:{code:string;message:string}};throw new HttpError(response.status,error.error.code,error.error.message);}
  existing=await find();if(!existing)throw new HttpError(409,'file_upload_pending','Inline file publication is pending');
  return existing;
}
