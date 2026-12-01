import {queueLegacyImageHandoff,reconcileLegacyImageHandoffs} from './legacy-image-terminal.js';
import { parseJson, stringifyJson, canonicalJson, cloneJson, copyNumberSources } from './json.js';
import type { Env } from './types.js';
import { HttpError, json, id, now, seconds, readJson, errorResponse, encoder, decoder, sha256hex, seal, unseal } from './util.js';
import { complete, preparedProviderRequest, sendPrepared, providerConfig, inputMessages, ProviderHttpError, type Completion, type Usage, type Value } from './provider.js';
import { readChunkJson as readStored, writeChunkJson as writeStored } from './persistence.js';
import { expandCompactionContext, effectiveInstructions, nativeMessages, pinnedHash } from './auxiliary.js';
import { resolvePrompt, applyPrompt } from './prompts.js';
import { workspaceOperation, workspaceArgument } from './workspace-management.js';
import { resolveAttachments, releaseAttachmentPins } from './attachments.js';
import { contextWindow, measureContext, requireContextRoom, compactContextResult, truncateContext } from './context.js';
import { validateClientProvider, validateClientResults, isClientCall, projectClientOutput, validateStructuredOutput, validateChoiceOutput } from './client-tools.js';
import { adoptLegacyKnownCompletion, adoptLegacyTerminal, reconcileLegacyTerminal, terminalAuthority, isLegacyRun, migrateLegacyRun, legacyRunFence } from './legacy-session.js';
import { adoptLegacyKnownCompaction } from './legacy-compaction.js';
import { adoptLegacyUndispatched } from './legacy-undispatched.js';
import { prepareLegacyConversationTerminal, queueLegacyConversationRelease, reconcileLegacyConversationReleases } from './legacy-conversation.js';
import { queueLegacyAttachmentRelease, reconcileLegacyAttachmentReleases } from './legacy-attachments.js';
import { legacyBranch, legacyTerminal, legacyWorkspaceBranch, legacyInstructions } from './legacy-branch.js';
import { legacyNativeBranch } from './legacy-native-branch.js';
import { journalPage, notModified } from './session-views.js';
import { cancelLegacyProgrammaticPause, requireLegacyProgrammaticContinuation } from './legacy-programmatic.js';
import { adoptLegacyProgrammaticSuccessor, recoverLegacyProgrammaticSuccessor, supportsLegacyProgrammaticSuccessor, finishLegacyProgrammaticSuccessor, reconcileLegacyProgrammaticFinance } from './legacy-programmatic-successor.js';
import { adoptLegacyChatTerminal, prepareLegacyUnknownChatReceipt, reconcileLegacyChatTerminal } from './legacy-chat.js';
import { TraceContext, emit, runProvenance } from './telemetry.js';
import { canonicalProviderItem, canonicalProviderPart } from './public-items.js';
import { createNativeItemContext, persistNativeOutput, nativeItemToken, resolveNativeInput, resolveNativeInputWithOrigins, resolveNativeConversation, lookupNativeItem, lookupNativeItemRequest, invalidNativeItemLookup } from './native-item-handles.js';
import { projectNativeFrame, streamRound, canonicalNativeId } from './native-stream.js';
import { lowerToolDefinitions, lowerToolChoice, type ToolBindings } from './tool-bindings.js';
import { prepareFileSearchTool, fileSearchDefinitions, isFileSearchTool, executeFileSearch, annotateFileSearch } from './tools/file-search.js';
import { projectItems, projectEvent } from './projection.js';
import { responseView } from './response-view.js';
import { responseInputPage, responseRetrieval } from './response-queries.js';
import { appendResponseEvent, publicationDelta, publishedSequence, requireReplayCursor, sequenceAfter } from './response-events.js';
import { Obfuscation, generateObfuscationSeed, responseObfuscation } from './obfuscation.js';
import { exportTranscript } from './exports.js';
import { ChatTerminalFollowers, chatTerminalFrame, prepareChatReceipt, readChatReceipt, writeChatReceipt, validChatRunId, chatStreamQuery, chatMessageValue, type ChatReceipt, type ChatResult } from './chat-receipts.js';
import { normalizeResponseControls } from './controls.js';
import { canonical, type SessionRecord } from './responses.js';
import { beginRun, reserveRun, reserveSessionResources, settleRun, endExecution, requireResource, recordResource, finishRun, type RunReservation, type ResourceReservation } from './billing.js';
import { prepareDiscoveryContext, compileDiscovery, selectDiscoveryChoice, encodeDiscoveryInput, renderDiscovery, restoreDiscoveryItem, isDiscoverySearch, executeDiscovery, discoveredMcpAlias, programmaticDiscoveryDeclarations, loadedDiscoveryMcp, rewriteDiscoveryChoice } from './tools/discovery.js';
import { initialConfiguration, restoreRegisteredItem, isRegisteredDispatch, registeredCorrection, registeredRevision, latestConfiguration } from './tools/registered-context.js';
import { ProgramMailbox, type ProgramContinuation } from './tools/programmatic-mailbox.js';
import { programmaticGrants, programmaticDefinitions, rewriteProgrammaticChoice, isProgrammaticTool, executeProgram } from './tools/programmatic.js';
import { codeDefinition, isCodeTool, executeCode, codeResourceRoute, codeAlarm, pinCodeInputs, admitCode, finishCodeRun } from './tools/code.js';
import { prepareImageTool, imageDefinition, executeImage, hydrateImageItems, hydrateImageEvent, finishImageDeliveries, finalizeImageDelivery } from './tools/image.js';
import { bindSearch, searchDefinitions, isSearchTool, executeSearch } from './tools/search.js';
import { prepareMcp, mcpDefinitions, mcpListItems, isMcpTool, executeMcp, refreshMcpAuthorization, resumeMcpApproval } from './tools/mcp.js';
import { executeTool, registeredTools, isRegisteredTool, WorkspaceRuntime, operationIdentity } from './tools.js';

interface StoredResponse { id: string; request: Value; request_hash: string; input_items: Value[]; messages: Value[]; created_at: number; status: string; output: Value[]; events: Value[]; usage: Usage | null; error: Value; run_id: string; completed_at: number | null; conversation?: Value; deleted?: boolean; reservation?: RunReservation; provider_pending?: boolean; [key: string]: Value }
interface SessionData { record: SessionRecord; messages: Value[]; response_head?: string; run?: Value; [key: string]: Value }
interface LegacyContinuation { response: Value; messages: Value[]; input_tokens: number; measured_messages: number; compact_count?: number; journal?: Value[]; input_revision?: number; accepted_at?: number }
const terminal = new Set(['completed', 'failed', 'cancelled', 'incomplete']);

export class Session {
  private data?: SessionData;
  private loaded: Promise<void>;
  private coldRecovery?: Promise<void>;
  private executions = new Map<string, Promise<void>>();
  private liveResponses = new Map<string, StoredResponse>();
  private controllers = new Map<string, AbortController>();
  private observers = new Map<string, Set<ReadableStreamDefaultController<Uint8Array>>>();
  private lock: Promise<void> = Promise.resolve();
  private publicCompletions = new Map<string, { promise: Promise<void>; resolve: () => void }>();
  private readonly chatFollowers = new ChatTerminalFollowers();
  private published = new Map<string, number>();
  private unpublished = new Map<string, Value[]>();
  private deliveries = new Map<ReadableStreamDefaultController<Uint8Array>, { sequence: number; tail: Promise<void>; original: boolean; responseId: string; obfuscation: Promise<Obfuscation>; includeObfuscation: boolean; include: string[]; retainedImages?: import('./tools/image.js').RetainedImage[] }>();
  constructor(private readonly state: DurableObjectState, private readonly env: Env) {
    this.loaded = state.blockConcurrencyWhile(async () => {
      this.data = await readStored<SessionData>(state.storage, 'session.v1');
      if (this.data && !this.data.journal) {
        this.data.journal = [];
        for (let i = 0; i < (this.data.journal_count ?? 0); i++) {
          const message = await readStored<Value>(state.storage, `journal:${i}`);
          if (!message) throw new HttpError(500, 'journal_entry_missing');
          this.data.journal.push(message);
        }
        if (!this.data.journal_count) this.data.journal = [...this.data.messages];
      }
    });
  }
  private async serialized<T>(callback: () => Promise<T>): Promise<T> {
    const previous = this.lock; let release!: () => void;
    this.lock = new Promise<void>(resolve => { release = resolve; });
    await previous;
    try { return await callback(); } finally { release(); }
  }
  private ready(): Promise<void> {
    return this.coldRecovery ??= this.loaded.then(() => this.recoverColdExecution()).catch(error => {
      this.coldRecovery = undefined;
      throw error;
    });
  }
  private async recoverColdExecution(): Promise<void> {
    const run = this.data?.run;
    if (isLegacyRun(run)) return this.recoverLegacyProvider(run);
    if (!run?.response_id) {
      if (this.data?.image_handoffs?.length) {
        if (await reconcileLegacyImageHandoffs(this.env,this.state.storage,this.data)) await this.state.storage.setAlarm(now()+60_000);
        await this.save();
      }
      await this.drainLegacySteer(); return;
    }
    const response = await readStored<StoredResponse>(this.state.storage, `typescript.response:${run.response_id}`);
    if (!response) return;
    const finished = terminal.has(response.status);
    if (response.compact_count_after != null) this.data!.compact_count = Math.max(this.data!.compact_count ?? 0, response.compact_count_after);
    if (!finished && this.resumable(response)) {
      this.startExecution(response);
      return;
    }
    if (!response.provider_pending || finished && response.error?.code !== 'provider_outcome_unknown') return;
    await this.failColdProvider(response, response.run_resource ?? response.reservation);
  }
  private resumable(response: StoredResponse): boolean {
    return !!(response.completion_receipt || response.compaction_pending || response.execution_phase === 'finalize' ||
      !response.provider_pending && (response.auto_compacted || response.legacy_undispatched_adoption || response.legacy_steer_undispatched));
  }
  private async resumeLegacyRun(adoption: LegacyContinuation): Promise<void> {
    const response = adoption.response as StoredResponse, data = this.data!;
    await this.saveResponse(response);
    // Rust advances response_head at admission, before writing the final journal.
    data.run = { id: response.run_id, response_id: response.id, provider_in_flight: false, legacy_projection_pending: true };
    data.messages = adoption.messages;
    if (adoption.journal) data.journal = adoption.journal;
    if (response.legacy_programmatic_cold_adoption) { data.pending_client_tools = []; data.pending_general_tools = []; }
    if (adoption.input_revision !== undefined) data.record.input_revision = adoption.input_revision;
    if (adoption.accepted_at !== undefined) data.record.last_input_at_ms = adoption.accepted_at;
    data.input_tokens = adoption.input_tokens;
    data.measured_messages = adoption.measured_messages;
    if (adoption.compact_count !== undefined) data.compact_count = adoption.compact_count;
    data.last_error = null;
    data.record.status = 'running';
    await this.save();
    await this.state.storage.setAlarm(now() + 30_000);
    this.startExecution(response);
  }
  private async recoverLegacyProvider(run: Value): Promise<void> {
    const programmatic = await recoverLegacyProgrammaticSuccessor(this.state.storage, this.data);
    if (programmatic) return this.resumeLegacyRun(programmatic);
    if (!run.response) {
      const chat = await adoptLegacyChatTerminal(this.env, this.state.storage, this.data);
      if (chat) {
        this.data!.input_tokens = chat.input_tokens;
        this.data!.measured_messages = chat.measured_messages;
        const pending = chat.resource_hold_retained || chat.model_reservations_pending;
        this.data!.last_error = pending ? 'resource_reconciliation_pending' : null;
        await this.clearRecoveredRun();
        this.chatFollowers.publishCommitted(run.id, chat.receipt, this.chatJournal());
        if (pending) await this.state.storage.setAlarm(now() + 60_000);
        return;
      }
    }
    if (run.terminal || run.terminal_error) {
      if (run.response?.conversation && !run.response.conversation.prepared && terminalAuthority(run, this.data, false)) {
        if (await prepareLegacyConversationTerminal(this.env, this.data)) await this.save();
        else await this.state.storage.setAlarm(now() + 60_000);
      }
      const adoption = await adoptLegacyTerminal(this.env, this.state.storage, this.data, response => this.view(response));
      if (adoption) {
        const response = adoption.response as StoredResponse;
        await queueLegacyConversationRelease(this.state.storage, adoption.original_run);
        await queueLegacyAttachmentRelease(this.state.storage, adoption.original_run);
        await queueLegacyImageHandoff(this.state.storage, adoption.original_run);
        if (adoption.public_terminal_retained) response.legacy_public_terminal = adoption.public_terminal;
        await this.saveResponse(response);
        this.data!.response_head = response.id;
        if (response.legacy_pending_client_tools) this.data!.pending_client_tools = response.legacy_pending_client_tools;
        this.data!.input_tokens = adoption.input_tokens;
        this.data!.measured_messages = adoption.measured_messages;
        const pending = adoption.resource_hold_retained || adoption.model_reservations_pending;
        this.data!.last_error = pending ? 'resource_reconciliation_pending' : null;
        await this.clearRecoveredRun();
        const conversationPending = await reconcileLegacyConversationReleases(this.env, this.state.storage, this.data);
        const attachmentsPending = await reconcileLegacyAttachmentReleases(this.env, this.state.storage, this.data);
        const imagesPending = await reconcileLegacyImageHandoffs(this.env,this.state.storage,this.data);
        await this.save();
        if (pending || conversationPending || attachmentsPending || imagesPending) await this.state.storage.setAlarm(now() + 60_000);
        return;
      }
    }
    if (run.pending_compaction) {
      const adoption = await adoptLegacyKnownCompaction(this.env, this.state.storage, this.data);
      if (adoption) return this.resumeLegacyRun(adoption);
    } else if (!run.pending_completion && !run.provider_in_flight && !run.compaction_in_flight && !run.terminal && !run.terminal_error) {
      const adoption = await adoptLegacyUndispatched(this.env, this.state.storage, this.data);
      if (adoption) return this.resumeLegacyRun(adoption);
    }
    if (run.pending_completion && !run.pending_compaction && !run.compaction_in_flight && !run.response?.conversation) {
      const adoption = await adoptLegacyKnownCompletion(this.env, this.state.storage, this.data, response => this.view(response));
      if (adoption) {
        await this.saveResponse(adoption.response);
        this.data!.messages = adoption.messages;
        this.data!.input_tokens = adoption.input_tokens;
        this.data!.measured_messages = adoption.measured_messages;
        if (this.data!.legacy_completion_applied !== adoption.response.run_id) {
          this.data!.journal.push(...adoption.journal_append);
          this.data!.legacy_completion_applied = adoption.response.run_id;
        }
        this.data!.response_head = adoption.response.id;
        this.data!.last_error = adoption.resource_hold_retained ? 'resource_reconciliation_pending' : null;
        await this.clearRecoveredRun();
        return;
      }
    }
    if ((!run.provider_in_flight && !run.compaction_in_flight) || run.pending_completion || run.pending_compaction) return;
    const record = this.record();
    const migration = await migrateLegacyRun(this.env, record.owner_id, record.id, run);
    if (migration.outcome !== 'unknown_completion' && migration.outcome !== 'unknown_compaction') return;
    const code = migration.outcome === 'unknown_completion' ? 'provider_outcome_unknown' : 'compaction_outcome_unknown';
    migration.diagnostic = code;
    await writeStored(this.state.storage, `legacy.run.migration:${migration.runId}`, migration);
    this.data!.legacy_run_fence = legacyRunFence(migration);
    let response: StoredResponse | undefined;
    if (migration.responseId) {
      response = await this.response(migration.responseId);
      response.run_id = migration.runId;
      response.provider_pending = true;
      response.next_event_sequence = Math.max(response.next_sequence ?? 0, response.reserved_sequence_end ?? 0,
        run.response?.next_sequence ?? 0, run.response?.reserved_sequence_end ?? 0);
    }
    const chat = !migration.responseId ? await prepareLegacyUnknownChatReceipt(this.state.storage, this.data, code) : undefined;
    await this.failColdProvider(response, { id: migration.runId, owner: record.owner_id,
      sessionId: record.id, runId: migration.runId, reservedMicrousd: '0' }, code);
    if (chat) this.chatFollowers.publishCommitted(migration.runId, chat, this.chatJournal());
  }
  private async failColdProvider(response: StoredResponse | undefined, hold: ResourceReservation | undefined,
    code = 'provider_outcome_unknown'): Promise<void> {
    if (response && !terminal.has(response.status)) {
      response.status = response.cancel_requested ? 'cancelled' : 'failed';
      response.error = response.cancel_requested ? null : { code, message: 'Provider submission outcome is unknown' };
      response.completed_at = seconds();
      this.event(response, response.cancel_requested
        ? { type: 'error', code: 'response_cancelled', message: 'Response cancelled; retrieve its final state using the same response ID', param: null }
        : { type: 'response.failed', response: this.view(response) });
      // Observer delivery always follows durable event publication. Reusing its
      // persisted sequence therefore keeps the terminal above every disclosed delta.
      await this.saveResponse(response);
      emit('provider.outcome_unknown', { session_id: this.record().id, run_id: response.run_id, response_id: response.id, error_code: code });
    }
    let chat: ChatReceipt | undefined;
    if (response?.legacy_chat) {
      this.projectResponse(response);
      chat = await this.saveChatReceipt(response);
    }
    // End the run clock without releasing or fabricating settlement for a
    // dispatched completion whose usage receipt never arrived.
    if (hold) await endExecution(this.env, hold);
    this.data!.last_error = code;
    await this.clearRecoveredRun();
    if (chat) this.chatFollowers.publishCommitted(chat.run_id, chat, this.chatJournal());
  }
  private async clearRecoveredRun(): Promise<void> {
    const record = this.record();
    if (record.status !== 'closed') record.status = 'idle';
    this.data!.run = null;
    await this.save();
    await this.state.storage.setAlarm(Math.max(now() + 1000, record.last_input_at_ms + 10 * 60 * 1000));
  }
  private record(): SessionRecord {
    if (!this.data) throw new HttpError(409, 'session_not_initialized');
    return this.data.record;
  }
  private async save(): Promise<void> {
    const journal: Value[] = this.data?.journal ?? [];
    const saved = await this.state.storage.get<number>('journal:count') ?? 0;
    for (let i = saved; i < journal.length; i++) await writeStored(this.state.storage, `journal:${i}`, journal[i]);
    await writeStored(this.state.storage, 'session.v1', { ...this.data, journal: undefined, journal_count: journal.length });
    if (saved !== journal.length) await this.state.storage.put('journal:count', journal.length);
    const record = this.record();
    await this.env.DB.prepare("UPDATE sessions SET config_snapshot_json=?,status=?,last_input_at=?,closed_at=CASE WHEN ?='closed' THEN ? ELSE NULL END WHERE account_id=? AND id=?").bind(stringifyJson(record), record.status === 'closed' ? 'closed' : 'active', record.last_input_at_ms, record.status, now(), record.owner_id, record.id).run();
  }
  private async response(responseId: string): Promise<StoredResponse> {
    let response = await readStored<StoredResponse>(this.state.storage, `typescript.response:${responseId}`);
    if (!response) {
      const legacy = await readStored<Value>(this.state.storage, `response:${responseId}`) ?? (this.data?.run?.response?.id === responseId ? this.data.run.response : undefined);
      if (legacy) {
        const prior = !legacy.branch_point && legacy.request.previous_response_id ? await this.response(legacy.request.previous_response_id) : undefined;
        const oldUsage = legacy.usage;
        const usage: Usage | null = oldUsage ? { input_tokens: oldUsage.prompt_tokens, output_tokens: oldUsage.completion_tokens, cached_tokens: oldUsage.cached_tokens ?? 0, reasoning_tokens: oldUsage.reasoning_tokens ?? null, cache_write_tokens: oldUsage.cache_write_tokens ?? null } : null;
        const items = Array.isArray(legacy.output) ? legacy.output : legacy.output?.items ?? [];
        const restored: StoredResponse = { ...legacy, images: legacy.images ?? [], request_hash: '', messages: [...(prior?.messages ?? []), ...inputMessages(legacy.input_items ?? []), ...inputMessages(items)], output: items, usage, run_id: `run_${legacy.id}`, error: legacy.error ? { code: legacy.error, message: legacy.error } : null };
        try { Object.assign(restored, await legacyBranch(legacy, this.data)); }
        catch (error) {
          if (!(error instanceof HttpError)) throw error;
          restored.legacy_branch_error = error.code;
        }
        const retainedTerminal = legacyTerminal(legacy);
        if (retainedTerminal) restored.legacy_public_terminal = retainedTerminal;
        response = restored;
      }
    }
    if (!response) throw new HttpError(404, 'not_found', 'Response not found');
    if (response.deleted) throw new HttpError(404, 'not_found', 'Response not retained');
    return response;
  }

  private async saveResponse(response: StoredResponse): Promise<void> {
    const previous = this.published.get(response.id) ?? publishedSequence(response);
    const committed = response.events.at(-1)?.sequence_number ?? previous;
    const retained = response.events.length;
    const pending = publicationDelta(response.events, this.unpublished.get(response.id) ?? [], previous, committed);
    await writeStored(this.state.storage, `typescript.response:${response.id}`, { ...response, published_events: retained, published_sequence: committed });
    response.published_events = retained;
    response.published_sequence = committed;
    this.published.set(response.id, committed);
    const uncommitted = this.unpublished.get(response.id) ?? [];
    const remaining = uncommitted.slice(sequenceAfter(uncommitted, committed));
    if (remaining.length) this.unpublished.set(response.id, remaining); else this.unpublished.delete(response.id);
    for (const event of pending) for (const observer of this.observers.get(response.id) ?? []) this.sendEvent(observer, event);
  }
  private sendEvent(observer: ReadableStreamDefaultController<Uint8Array>, event: Value): void {
    const delivery = this.deliveries.get(observer);
    if (!delivery || event.sequence_number <= delivery.sequence) return;
    delivery.sequence = event.sequence_number;
    const obfuscation = delivery.obfuscation, enabled = delivery.includeObfuscation, original = delivery.original;
    delivery.tail = delivery.tail.then(async () => {
      if ((observer.desiredSize ?? 0) < -1024 * 1024) throw new Error('Observer backpressure exceeded; reconnect using the persisted event cursor');
      const projected = await (await obfuscation).project(event, enabled);
      const hydrated = projectEvent(await hydrateImageEvent(this.env, this.record().owner_id, projected, { original, retained: delivery.retainedImages }), delivery.include);
      observer.enqueue(encoder.encode(`event: ${hydrated.type}\ndata: ${stringifyJson(hydrated)}\n\n`));
    }).catch(error => { try { observer.error(error); } catch {} this.deliveries.delete(observer); });
    this.state.waitUntil(delivery.tail);
  }
  private async closeObserver(observer: ReadableStreamDefaultController<Uint8Array>): Promise<void> {
    const delivery = this.deliveries.get(observer);
    await delivery?.tail;
    if (delivery?.original) { const response = await this.response(delivery.responseId); await finishImageDeliveries(this.env, this.record().owner_id, response.output); }
    try { observer.close(); } catch {}
    this.deliveries.delete(observer);
  }
  private async publicView(response: StoredResponse, original = false, include: string[] = response.request.include ?? []): Promise<Value> {
    const output = await hydrateImageItems(this.env, this.record().owner_id, response.output, { original, retained: response.images });
    if (original) await finishImageDeliveries(this.env, this.record().owner_id, response.output);
    return { ...this.view(response), output: projectItems(output, include) };
  }

  private view(response: StoredResponse): Value {
    return responseView(response, this.record().agent_id);
  }
  private event(response: StoredResponse, event: Value): void {
    const previous = publishedSequence(response, true);
    const next = appendResponseEvent(response, event), pending = this.unpublished.get(response.id) ?? [];
    response.published_sequence ??= previous;
    pending.push(next); this.unpublished.set(response.id, pending);
  }

  private stream(response: StoredResponse, after = -1, original = false, includeObfuscation = true, include: string[] = response.request.include ?? []): Response {
    requireReplayCursor(response, after);
    const subscribers = this.observers.get(response.id) ?? new Set();
    if ([...this.observers.values()].reduce((count, observers) => count + observers.size, 0) >= 8) throw new HttpError(429, 'observer_limit', 'Too many active response observers');
    this.observers.set(response.id, subscribers);
    let observer: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({
      start: controller => {
        observer = controller;
        this.deliveries.set(controller, { sequence: after, tail: Promise.resolve(), original, responseId: response.id, obfuscation: responseObfuscation(this.state.storage, response), includeObfuscation, include, retainedImages: response.images });
        subscribers.add(controller);
        const committed = publishedSequence(response, true);
        for (const event of response.events) if (event.sequence_number > after && event.sequence_number <= committed) this.sendEvent(controller, event);
        if (terminal.has(response.status)) { subscribers.delete(controller); this.state.waitUntil(this.closeObserver(controller)); }
      },
      cancel: () => { subscribers.delete(observer); this.deliveries.delete(observer); },
    }, { highWaterMark: 1024 * 1024, size: bytes => bytes.byteLength });
    return new Response(body, { headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store, no-transform', 'X-Agents-Run': response.run_id } });
  }
  async fetch(req: Request): Promise<Response> {
    try { await this.ready(); return await this.route(req); } catch (error) { return errorResponse(error); }
  }
  private async route(req: Request): Promise<Response> {
    const url = new URL(req.url), path = url.pathname;
    if (path.startsWith('/chat-runs/')) return this.chatRunReceipt(req);
    if (path === '/init' && req.method === 'POST') return this.serialized(async () => {
      const payload = await readJson<Value>(req), record: SessionRecord = payload.record ?? payload;
      if (!this.data) {
        const inherited = payload.inherited;
        this.data = { record, messages: inherited?.messages ?? [], journal: inherited?.journal ?? [], inherited_configuration_pending: !!inherited, ...(inherited?.response ? { response_head: inherited.response.id } : {}) };
        if (inherited?.response?.legacy_native_ready) this.retainLegacyNativeAuthority(inherited.response);
        if (inherited?.response) await this.saveResponse(inherited.response);
        if (inherited?.workspace_branch) await new WorkspaceRuntime({ env: this.env, owner: record.owner_id, sessionId: record.id, agent: record.pinned, state: this.state }).importBranch(inherited.workspace_branch); await this.save(); await this.state.storage.setAlarm(record.last_input_at_ms + 10 * 60 * 1000); }
      if (this.record().id !== record.id || this.record().owner_id !== record.owner_id) throw new HttpError(409, 'session_identity_mismatch');
      return json(this.record());
    });
    if (path === '/native-item') {
      const input = await readJson<Value>(req);
      return json(await lookupNativeItemRequest(this.state.storage, this.record(), input, async id => this.response(id).catch(() => undefined)));
    }
    if (path === '/attachment-pins/reconcile') return this.serialized(async () => {
      const input = await readJson<Value>(req);
      if (input.owner !== undefined && input.owner !== this.record().owner_id) throw new HttpError(403, 'forbidden');
      if (typeof input.response_id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(input.response_id)) throw new HttpError(400, 'invalid_request_error');
      const response = await this.response(input.response_id).catch(error => { if (error instanceof HttpError && error.status === 404) return undefined; throw error; });
      const active = this.data?.run;
      const busy = active?.id === input.response_id || active?.response_id === input.response_id || active?.response?.id === input.response_id;
      const eligible = !busy && (!response || terminal.has(response.status) && !response.provider_pending && response.execution_phase !== 'finalize');
      if (eligible) await releaseAttachmentPins(this.env, this.record().owner_id, input.response_id, this.record().id);
      return json({ response_id: input.response_id, released: eligible });
    });
    if (path === '/state' || path === '/session' || path === '/') return json(this.record());
    if (path === '/status') return json({ ...this.record(), messages: (this.data?.journal ?? this.data?.messages ?? []).map((message: Value) => this.publicMessage(message)), pending_messages: this.data?.pending ?? [], context_tokens: this.data?.input_tokens ?? 0, compact_count: this.data?.compact_count ?? 0, context_window: this.record().pinned.model.context_window, billing_pending: this.data?.last_error === 'resource_reconciliation_pending', last_error: this.data?.last_error ?? null, checkpoint_pending: !!this.data?.checkpoint_error, projection_pending: !!this.data?.projection_pending, checkpoint_error: this.data?.checkpoint_error ?? null, conversation_r2_key: this.data?.archive_key ?? null, run_id: this.data?.run?.id ?? null });
    if (path === '/view') {
      const record = this.record();
      const value = { id: record.id, agent_id: record.agent_id, status: record.status, created_at_ms: record.created_at_ms, input_revision: record.input_revision, last_input_at_ms: record.last_input_at_ms, context_tokens: this.data?.input_tokens ?? 0, context_window: record.pinned.model.context_window, compact_count: this.data?.compact_count ?? 0, context_layout: record.context_layout ?? null, pending_messages: (this.data?.pending ?? []).map((message: Value) => this.publicMessage(message)), message_count: this.data?.journal?.length ?? 0, last_error: this.data?.last_error ?? null, checkpoint_pending: !!this.data?.checkpoint_error, checkpoint_error: this.data?.checkpoint_error ?? null, billing_pending: this.data?.last_error === 'resource_reconciliation_pending', projection_pending: !!this.data?.projection_pending, archive_pending: !!(this.data?.archive_pending || this.data?.archive_preparing), workspace_snapshot: record.workspace_snapshot ?? null, run_id: this.data?.run?.id ?? null, latest_response_id: this.data?.response_head ?? null, pending_local_calls: (this.data?.pending_client_tools ?? []).map((call: Value) => ({ call_id: call.call_id ?? call.id, name: call.name ?? call.function?.name, arguments: call.arguments ?? call.function?.arguments })) };
      const headers = { ETag: `"${await sha256hex(canonicalJson(value))}"`, 'Cache-Control': 'private, no-store' };
      return notModified(req.headers.get('If-None-Match'), headers.ETag) ? new Response(null, { status: 304, headers }) : json(value, 200, headers);
    }
    if (path === '/messages' || path === '/history') return this.journalPage(url);
    if (path === '/export') return exportTranscript(url, { session: this.record(), messages: (this.data?.journal ?? this.data?.messages ?? []).map((message: Value) => this.publicMessage(message)), pending_messages: (this.data?.pending ?? []).map((message: Value) => this.publicMessage(message)), input_tokens: this.data?.input_tokens ?? 0, compact_count: this.data?.compact_count ?? 0, exported_at_ms: now() });
    if (path.startsWith('/code-resources/')) { const record = this.record(); const handle = async () => await codeResourceRoute({ env: this.env, owner: record.owner_id, sessionId: record.id, agent: record.pinned, state: this.state }, req) ?? json({ error: { code: 'not_found' } }, 404); return path === '/code-resources/cancel' ? handle() : this.serialized(handle); }
    if (path === '/workspace/archive' && req.method === 'GET') {
      const record = this.record(), session = this.data!;
      if (!record.pinned.workspace) throw new HttpError(404, 'workspace_not_found', 'This session has no workspace');
      if (record.status !== 'closed' || session.archive_pending || session.run || this.executions.size || session.checkpoint_error) {
        throw new HttpError(409, 'workspace_not_ready', 'Close the session and finish checkpointing before downloading its workspace');
      }
      if (!record.workspace_snapshot) throw new HttpError(404, 'workspace_not_found', 'This session has no committed workspace files');
      return new WorkspaceRuntime({ env: this.env, owner: record.owner_id, sessionId: record.id, agent: record.pinned, state: this.state }).archive(record.workspace_snapshot);
    }
    if (path === '/workspace/commit' || path === '/workspace/restore') return this.serialized(async () => {
      const operation = workspaceOperation(await readJson<Value>(req), path.endsWith('/restore'));
      const record = this.record();
      if (!record.pinned.workspace) throw new HttpError(404, 'workspace_disabled', 'Agent has no workspace');
      if (record.status === 'running' || this.data!.run || this.executions.size || this.data!.archive_pending || this.data!.archive_preparing) {
        throw new HttpError(409, 'session_busy', 'Wait for the active task before modifying workspace state');
      }
      if (record.status === 'closed') throw new HttpError(409, 'session_closed', 'Resume the session before modifying its workspace');
      const argument = workspaceArgument(operation);
      const workspace = new WorkspaceRuntime({ env: this.env, owner: record.owner_id, sessionId: record.id, agent: record.pinned, state: this.state });
      const result = operation.restore ? await workspace.restoreVersion(operation.operation, argument) : await workspace.commit(operation.operation, argument);
      record.workspace_snapshot = await workspace.snapshotMetadata();
      await this.save();
      await this.state.storage.setAlarm(record.last_input_at_ms + 10 * 60 * 1000);
      return json({ ...result, operation_id: operation.operation });
    });
    if (path === '/close') return this.serialized(async () => { if (this.executions.size) throw new HttpError(409, 'session_busy'); if (!await codeAlarm({ env: this.env, owner: this.record().owner_id, sessionId: this.record().id, agent: this.record().pinned, state: this.state })) await this.releaseWorkspace(); this.record().status = 'closed'; await this.save(); return json(this.record()); });
    if (path === '/resume') { if (this.record().status !== 'closed') return json(this.record()); this.record().status = 'idle'; this.record().last_input_at_ms = now(); this.record().input_revision++; await this.save(); await this.state.storage.setAlarm(this.record().last_input_at_ms + 10 * 60 * 1000); return json(this.record()); }
    if (path === '/steer' && req.method === 'POST') return this.legacySteer(await readJson<Value>(req), req.headers.get('traceparent') ?? undefined);
    if (path === '/responses/create') return this.create(await readJson<Value>(req));
    if (path === '/chat' || path === '/append' || path === '/run') return this.chat(await readJson<Value>(req));
    const matched = /^\/responses\/(resp_[A-Za-z0-9_-]+)(?:\/(cancel|input_items|events|context|steer|branch-context|replay))?$/.exec(path);
    if (!matched) throw new HttpError(404, 'not_found');
    const response = await this.response(matched[1]!);
    if (matched[2] === 'replay') { const envelope = await readJson<Value>(req); if (response.request_hash && response.request_hash !== envelope.request_hash) throw new HttpError(409, 'idempotency_conflict'); return this.create(envelope); }
    if (matched[2] === 'branch-context') {
      requireLegacyProgrammaticContinuation(this.data, response);
      if (response.legacy_branch_error) throw new HttpError(409, response.legacy_branch_error);
      const body = await readJson<Value>(req);
      if (response.request.store === false && (!body.execution?.connectionId || response.connection_id !== body.execution.connectionId || body.execution.parentResponseId !== response.id || response.connection_expires_at < now())) throw new HttpError(404, 'not_found');
      if ((response.legacy_branch_point?.native || response.legacy_native_ready) && body.consumer_agent !== undefined && body.consumer_agent !== this.record().agent_id) throw new HttpError(409, 'legacy_branch_native_projection_pending');
      const coldProgram = supportsLegacyProgrammaticSuccessor(this.data, response);
      if (!coldProgram) await legacyNativeBranch(this.env, this.state.storage, response, this.record());
      if (coldProgram && body.consumer_agent !== this.record().agent_id) throw new HttpError(409, 'program_live_continuation_required');
      const workspaceBranch = coldProgram ? undefined : legacyWorkspaceBranch(response, this.record().owner_id);
      return json({ messages: response.messages, pinned: response.pinned_snapshot ?? this.record().pinned, configuration: Object.hasOwn(response, 'configuration_snapshot') ? response.configuration_snapshot : this.record().configuration, workspace_snapshot: response.legacy_branch_point ? null : response.workspace_snapshot ?? this.record().workspace_snapshot, workspace_branch: workspaceBranch, runtime_profile: this.record().runtime_profile, journal: response.legacy_branch_journal ?? (this.data?.journal ?? []).slice(0, response.journal_end ?? this.data?.journal?.length), response, is_head: this.data?.response_head === response.id, programmatic_pause: coldProgram || !!response.programmatic_pause, busy: this.record().status === 'running' });
    }
    if (response.request.store === false && terminal.has(response.status)) throw new HttpError(404, 'not_found', 'Response not retained');
    if (matched[2] === 'steer' && req.method === 'POST') return this.serialized(async () => {
      if (terminal.has(response.status)) throw new HttpError(409, 'response_not_active');
      const body = await readJson<Value>(req), input = body.input ?? body.content;
      const items = typeof input === 'string' ? [{ type: 'message', role: 'user', content: input }] : input;
      if (!Array.isArray(items) || !items.length || items.some(item => item.role !== 'user' || !item.content)) throw new HttpError(400, 'invalid_request_error');
      const submission = id('steer');
      await this.state.storage.put(`typescript.steering:${response.id}:${submission}`, items.map(item => ({ id: item.id ?? id('item'), ...item })));
      this.record().input_revision++; this.record().last_input_at_ms = now(); await this.save();
      return json({ type: 'response.steer.accepted', response_id: response.id, submission_id: submission, input_revision: this.record().input_revision });
    });
    if (matched[2] === 'context') {
      if ((response.legacy_branch_point?.native || response.legacy_native_ready) && response.request.store === false) throw new HttpError(404, 'not_found', 'Response was not stored');
      if (response.legacy_branch_error) throw new HttpError(409, response.legacy_branch_error);
      if ((response.legacy_branch_point?.native || response.legacy_native_ready) && url.searchParams.get('consumer_agent') !== this.record().agent_id) throw new HttpError(409, 'legacy_branch_native_projection_pending');
      await legacyNativeBranch(this.env, this.state.storage, response, this.record());
      return json({ messages: response.messages, native_items: nativeMessages(response.messages), discovery: response.discovery, mcp: response.mcp, search_binding: response.search_binding, code_options: response.code_options, image_binding: response.image_binding, configuration_history: response.configuration_history, runtime_history: response.runtime_history, runtime_profile: this.record().runtime_profile, instructions: response.request.instructions, pinned: response.pinned_snapshot ?? this.record().pinned, configuration: Object.hasOwn(response, 'configuration_snapshot') ? response.configuration_snapshot : this.record().configuration ?? null });
    }
    if (matched[2] === 'input_items' && req.method === 'GET') {
      const { limit, order, after, before } = responseInputPage(url.searchParams);
      let items = order === 'desc' ? [...response.input_items].reverse() : response.input_items;
      const cursor = after ?? before;
      if (cursor) {
        const index = items.findIndex(item => item.id === cursor);
        if (index < 0) throw new HttpError(400, 'invalid_cursor', 'Input item cursor does not belong to this response');
        items = after ? items.slice(index + 1) : items.slice(0, index);
      }
      const data = items.slice(0, limit);
      return json({ object: 'list', data, has_more: items.length > limit, first_id: data[0]?.id ?? null, last_id: data.at(-1)?.id ?? null });
    }
    if (matched[2] === 'cancel' && req.method === 'POST') {
      if (!response.request.background) throw new HttpError(400, 'response_not_background', 'Only background responses can be cancelled');
      if (response.programmatic && response.status === 'completed') return this.serialized(async () => {
        cancelLegacyProgrammaticPause(this.data, response);
        await this.save();
        return json(await this.publicView(response));
      });
      if (response.programmatic_pause) { this.controllers.get(response.id)?.abort(); await new ProgramMailbox(this.state.storage, this.record().owner_id, this.record().id).cancel(response.id); }
      if (!terminal.has(response.status)) return this.serialized(async () => {
        const live = this.liveResponses.get(response.id), current = this.data!.run;
        const active = live ?? (current?.response?.id === response.id ? current.response : undefined);
        if (active?.conversation && (active.conversation.prepared || active.execution_phase === 'finalize' || current?.terminal || current?.terminal_error || current?.ended_at_ms != null)) throw new HttpError(409, 'response_finalizing', 'Response has already decided its terminal outcome');
        if (active) {
          active.cancel_requested = true;
          response.cancel_requested = true;
          if (live) await this.saveResponse(live);
          await this.save();
          // A submitted model result still owns its paid completion receipt.
          // Only an active hosted-code operation is interrupted at this point.
          if (live?.code_options && !live.provider_pending && !live.completion_receipt) this.controllers.get(response.id)?.abort();
        }
        return json(await this.publicView(response));
      });
      return json(await this.publicView(response));
    }
    if (req.method === 'DELETE' && !matched[2]) return this.serialized(async () => {
      if (!terminal.has(response.status)) throw new HttpError(409, 'response_in_progress', 'Cancel and wait for the response before deletion');
      const head = this.data!.response_head === response.id;
      if (head && ((this.data!.pending_client_tools?.length ?? 0) > 0 || (this.data!.pending_general_tools?.length ?? 0) > 0)) throw new HttpError(409, 'client_tool_outputs_required', 'Complete or explicitly decline outstanding function calls before deleting their response');
      if (head) { this.data!.response_head = undefined; await this.save(); }
      await this.env.DB.prepare('INSERT INTO response_blob_tombstones(account_id,response_id) VALUES(?,?) ON CONFLICT DO NOTHING').bind(this.record().owner_id, response.id).run();
      response.deleted = true;
      response.request = { ...response.request, input: null, instructions: null, prompt: null, tools: [], metadata: {}, text: null, reasoning: null, stream_options: null };
      response.resolved_prompt = null; response.discovery = null; response.mcp = null; response.mcp_bindings = []; response.mcp_approvals = [];
      response.attachments = []; response.input_items = []; response.output = []; response.events = []; response.event_bytes = 0;
      response.messages = []; response.source_messages = [];
      response.obfuscation_seed = null; delete response.legacy_public_terminal;
      await this.saveResponse(response);
      const legacy = await readStored<Value>(this.state.storage, `response:${response.id}`);
      if (legacy) {
        for (const key of ['deleted', 'request', 'resolved_prompt', 'discovery', 'mcp_bindings', 'mcp_approvals', 'attachments', 'input_items', 'output', 'events', 'obfuscation_seed']) legacy[key] = response[key];
        await writeStored(this.state.storage, `response:${response.id}`, legacy);
      }
      await this.state.storage.delete(`response-obfuscation:${response.id}`);
      await this.env.DB.prepare("DELETE FROM workspace_blob_refs WHERE account_id=? AND response_id=? AND kind IN ('response','response-artifact','image-delivery')").bind(this.record().owner_id, response.id).run();
      return json({ id: response.id, object: 'response.deleted', deleted: true });
    });
    if (req.method !== 'GET') throw new HttpError(405, 'method_not_allowed');
    const retrieval = responseRetrieval(url.searchParams, matched[2] === 'events');
    return retrieval.stream ? this.stream(response, retrieval.after, false, retrieval.obfuscation, retrieval.include) : json(await this.publicView(response, false, retrieval.include));
  }
  private async create(envelope: Value): Promise<Response> {
    let fresh = false;
    const response = await this.serialized(async () => {
      if (envelope.legacy_steer && this.data!.legacy_steer_tail && !this.data!.run) {
        this.requireLegacySteer();
        await this.appendLegacySteer(envelope.legacy_steer, this.data!.legacy_steer_tail.after, true);
        envelope.response_id = this.data!.legacy_steer_tail.response_id;
        envelope.accepted_revision = this.record().input_revision;
        envelope.legacy_steer = undefined; envelope.legacy_steer_resume = true;
        envelope.execution = { acceptedInputAlreadyRecorded: true };
      }
      if (envelope.legacy_steer_resume) {
        const tail = this.data!.legacy_steer_tail;
        if (tail?.response_id === envelope.response_id) {
          envelope.request.input = tail.messages;
          envelope.request_hash = canonical(envelope.request);
        }
      }
      if (envelope.legacy_steer) {
        this.requireLegacySteer();
        const active = this.data!.run?.response_id;
        if (active) {
          const response = this.liveResponses.get(active) ?? await this.response(active);
          if (response.pending_client_calls?.length) throw new HttpError(409, 'client_tool_outputs_required', 'Submit outstanding function results through Responses before continuing');
          if (response.conversation) await this.reserveLegacySteer(response, envelope.legacy_steer);
          await this.appendLegacySteer(envelope.legacy_steer, active, terminal.has(response.status) || ['finalize', 'done'].includes(response.execution_phase));
          envelope.accepted_revision = this.record().input_revision;
          return response;
        }
      }
      const stored = await this.response(envelope.response_id).catch(error => { if (error instanceof HttpError && error.status === 404) return undefined; throw error; });
      if (stored) {
        if (stored.request_hash && stored.request_hash !== envelope.request_hash) throw new HttpError(409, 'idempotency_conflict');
        return stored;
      }
      fresh = true;
      const record = this.record();
      const programmaticPrevious = envelope.request.previous_response_id ?? envelope.conversation_input?.predecessor_response_id;
      if (programmaticPrevious) {
        const coldProgram = await adoptLegacyProgrammaticSuccessor(this.env, this.state.storage, this.data, envelope, response => this.view(response));
        if (coldProgram) { await this.resumeLegacyRun(coldProgram); return coldProgram.response as StoredResponse; }
        const mailbox = new ProgramMailbox(this.state.storage, record.owner_id, record.id);
        const continuation = await mailbox.prepare(programmaticPrevious, envelope.response_id, envelope.request_hash, envelope.request.input);
        if (continuation) return this.acceptProgramContinuation(envelope, continuation, mailbox);
      }
      if (record.status === 'closed') throw new HttpError(409, 'session_closed');
      if (record.status === 'running') throw new HttpError(409, 'session_busy');
      const configuration = await this.env.DB.prepare('SELECT payload FROM agent_configuration_revisions WHERE account_id=? AND agent_id=? AND revision>? ORDER BY revision DESC LIMIT 1').bind(record.owner_id, record.agent_id, record.configuration?.agent_revision ?? record.pinned.agent_revision).first<{ payload: string }>();
      if (configuration && !this.data?.inherited_configuration_pending) record.configuration = parseJson<Value>(configuration.payload);
      this.data!.inherited_configuration_pending = false;
      const rawRequest = envelope.request;
      const resolvedPrompt = await resolvePrompt(this.env, record.owner_id, rawRequest);
      const request = normalizeResponseControls(resolvedPrompt ? applyPrompt(resolvedPrompt, rawRequest) : rawRequest);
      const provider = await providerConfig(this.env, record.owner_id, record.pinned.model);
      if (!request.previous_response_id && this.data!.legacy_native_provider_binding) {
        const context = await createNativeItemContext(record.owner_id, record.agent_id, record.pinned, provider);
        if (this.data!.legacy_native_provider_binding !== context.provider_binding || this.data!.legacy_native_agent !== record.agent_id
          || this.data!.legacy_native_pin_hash !== context.pin_hash) throw new HttpError(409, 'legacy_branch_native_projection_pending');
      }
      validateClientProvider(request, record.pinned.model, provider.protocol);
      programmaticDefinitions({ env: this.env, owner: record.owner_id, agent: record.pinned }, request.tools ?? []);
      let messages: Value[] = [];
      let inheritedDiscovery: Value;
      let inheritedConfigurationHistory: Value = request.previous_response_id ? undefined : this.data!.legacy_native_configuration_history;
      let inheritedRuntimeHistory: Value = request.previous_response_id ? undefined : this.data!.legacy_native_runtime_history;
      let inheritedNativeWindow = false;
      let inheritedMcp: Value;
      let inheritedMcpCalls: Value[] = [];
      let inheritedPendingMessages: Value[] = [];
      let inheritedHistoryInstructions: Value[] | undefined;
      let inheritedNativeBinding: string | undefined = request.previous_response_id ? undefined : this.data!.legacy_native_provider_binding;
      if (request.previous_response_id) {
        const previous = await this.response(request.previous_response_id);
        await legacyNativeBranch(this.env, this.state.storage, previous, record);
        if (previous.legacy_native_ready && (previous.legacy_native_agent !== record.agent_id
          || await pinnedHash(previous.pinned_snapshot) !== await pinnedHash(record.pinned))) throw new HttpError(409, 'legacy_branch_native_projection_pending');
        if (previous.request.store === false && (!envelope.execution?.connectionId || previous.connection_id !== envelope.execution.connectionId || envelope.execution.parentResponseId !== previous.id || previous.connection_expires_at < now())) throw new HttpError(404, 'not_found', 'Previous response is private to its connection');
        if (!terminal.has(previous.status)) throw new HttpError(409, 'previous_response_in_progress');
        const pending = previous.pending_client_calls ?? previous.output.filter(item => isClientCall(item) && (!item.status || item.status === 'completed') && !previous.completed_tools?.includes(item.call_id));
        validateClientResults(pending, request.input);
        messages = previous.messages; inheritedDiscovery = previous.discovery; inheritedConfigurationHistory = previous.configuration_history; inheritedRuntimeHistory = previous.runtime_history;
        inheritedPendingMessages = previous.legacy_pending_messages ?? [];
        inheritedHistoryInstructions = previous.legacy_history_instructions;
        inheritedNativeBinding = previous.legacy_native_provider_binding;
        inheritedNativeWindow = previous.native_window === true;
        if (previous.pending_mcp_calls?.length) { inheritedMcp = await refreshMcpAuthorization({ env: this.env, owner: record.owner_id, sessionId: record.id, responseId: envelope.response_id, agent: record.pinned, state: this.state }, previous.mcp, request.tools ?? []); inheritedMcpCalls = previous.pending_mcp_calls; }
      } else if (envelope.conversation_input) messages = inputMessages(envelope.conversation_input.items);
      else if (this.data?.messages.length) messages = this.data.messages;
      const pendingSteering = request.previous_response_id ? await this.state.storage.list<Value[]>({ prefix: `typescript.steering:${request.previous_response_id}:` }) : new Map<string, Value[]>();
      let input = typeof request.input === 'string' ? [{ id: `${envelope.response_id}_input_0`, type: 'message', role: 'user', content: [{ type: 'input_text', text: request.input }] }] : (request.input ?? []).map((item: Value, index: number) => ({ id: item.id ?? `${envelope.response_id}_input_${index}`, ...item }));
      if (inheritedNativeBinding && typeof request.input === 'string') input[0].content = request.input;
      if (pendingSteering.size) input.push(...[...pendingSteering.values()].flat());
      await pinCodeInputs(this.env, record.owner_id, record.id, envelope.response_id, request.tools ?? []);
      const resolvedInput = await resolveAttachments(this.env, record.owner_id, input, { responseId: envelope.response_id, sessionId: record.id, storage: this.state.storage, workspace: record.pinned.workspace });
      const originalInput = input; input = resolvedInput.input;
      const expanded = await expandCompactionContext(this.env, record.owner_id, record.agent_id, await pinnedHash(record.pinned), input);
      const nativeContext = await createNativeItemContext(record.owner_id, record.agent_id, record.pinned, { ...provider, model: record.pinned.model.model });
      if (inheritedNativeBinding && nativeContext.provider_binding !== inheritedNativeBinding) throw new HttpError(409, 'legacy_branch_native_projection_pending');
      let nativeInput: Value[];
      let inputProvenance: Value = {};
      try {
        const local = { record, storage: this.state.storage, readResponse: async (id: string) => this.response(id).catch(() => undefined) };
        if (envelope.conversation_input) messages = inputMessages(await resolveNativeConversation(this.env, nativeContext, envelope.conversation_input.items, envelope.conversation_input.item_provenance ?? {}, local, async items => (await expandCompactionContext(this.env, record.owner_id, record.agent_id, await pinnedHash(record.pinned), items)).items));
        const resolved = await resolveNativeInputWithOrigins(this.env, nativeContext, expanded.items, local); nativeInput = resolved.items; inputProvenance = resolved.provenance;
      }
      catch (error) { if (invalidNativeItemLookup(error)) throw new HttpError(400, 'unresolved_native_item'); throw error; }
      const discoveryState = await compileDiscovery(request.tools ?? [], { input: [...nativeMessages(messages), ...nativeInput], inherited: inheritedDiscovery, reservedNames: (record.configuration?.tools ?? record.pinned.tools).map((tool: Value) => tool.name) });
      if (discoveryState) selectDiscoveryChoice(discoveryState, request.tool_choice);
      const encodedInput = discoveryState ? await encodeDiscoveryInput(discoveryState, nativeInput, request.tool_choice) : nativeInput;
      const discovery = { state: discoveryState, input: encodedInput };
      const response: StoredResponse = { obfuscation_seed: generateObfuscationSeed(), discovery: discovery.state, configuration_history: inheritedConfigurationHistory, runtime_history: inheritedRuntimeHistory, native_append_boundary: nativeMessages(messages).length, id: envelope.response_id, request: rawRequest, connection_id: envelope.execution?.connectionId, connection_expires_at: envelope.execution?.connectionExpiresAt, execution_request: request, pinned_snapshot: record.pinned, configuration_snapshot: record.configuration ?? null, workspace_snapshot: record.workspace_snapshot, resolved_prompt: resolvedPrompt, code_options: envelope.code_options, ...(inheritedMcp ? { mcp: inheritedMcp, inherited_mcp_calls: inheritedMcpCalls, mcp_approval_inputs: originalInput.filter((item: Value) => item.type === 'mcp_approval_response') } : {}), traceparent: envelope.traceparent, request_hash: envelope.request_hash, run_request_hash: envelope.request_hash, input_items: originalInput, input_provenance: inputProvenance, attachments: resolvedInput.attachments, base_message_count: messages.length, active_source_begin: messages.length, source_messages: inputMessages(nativeInput), compaction_instructions: expanded.instructions, messages: [...messages, ...inputMessages(discovery.input.filter(item => item.type !== 'mcp_approval_response'))], native_item_context: nativeContext, provider_protocol: provider.protocol, created_at: seconds(), status: 'queued', output: [], events: [], usage: null, error: null, run_id: envelope.response_id, legacy_chat: !!envelope.legacy_chat, completed_at: null, ...(envelope.conversation_input ? { conversation: envelope.conversation_input } : {}) };
      response.messages.push(...inheritedPendingMessages);
      if (inheritedNativeBinding) { response.legacy_native_ready = true; response.legacy_native_provider_binding = inheritedNativeBinding; response.legacy_native_agent = record.agent_id; response.legacy_native_pin_hash = nativeContext.pin_hash; }
      if (inheritedHistoryInstructions) {
        response.legacy_history_instructions = [...inheritedHistoryInstructions, ...inputMessages(nativeInput).filter(message => message.role === 'system' || message.role === 'developer')];
        response.messages = response.messages.filter(message => message.role !== 'system' && message.role !== 'developer');
      }
      if (inheritedNativeWindow) response.native_window = true;
      if (envelope.execution?.warmup) { response.status = 'completed'; response.completed_at = seconds(); this.event(response, { type: 'response.created', response: this.view(response) }); this.event(response, { type: 'response.completed', response: this.view(response) }); await this.saveResponse(response); return response; }
      const imageDeclaration = (request.tools ?? []).find((tool: Value) => tool.type === 'image_generation');
      if (imageDeclaration) response.image_binding = await prepareImageTool({ env: this.env, owner: record.owner_id, agent: record.pinned }, imageDeclaration);
      response.file_search_binding = await prepareFileSearchTool({ env: this.env, owner: record.owner_id, agent: record.pinned }, request.tools ?? []);
      await this.protectTools(response);
      if (response.image_binding) response.image_binding.allowed_file_ids = [...new Set([...response.attachments.map((attachment: Value) => attachment.file_id ?? attachment.id).filter(Boolean), ...input.flatMap((item: Value) => (item.content ?? []).flatMap((part: Value) => part.file_id ? [part.file_id] : [])), ...(imageDeclaration.input_image_mask?.file_id ? [imageDeclaration.input_image_mask.file_id] : [])])];
      if (response.conversation) {
        const capacity = await this.conversationOperation(response, 'reserve', { accepted_revision: response.conversation.revision, session_id: record.id, capacity: { input_items: response.input_items, input_provenance: response.input_provenance ?? {}, agent_id: record.agent_id, pin_hash: await pinnedHash(record.pinned), profile: record.runtime_profile, warmup: false } });
        response.conversation.capacity_generation = capacity.capacity_generation;
        await this.conversationOperation(response, 'activate', { session_id: record.id, accepted_revision: response.conversation.revision, capacity_generation: capacity.capacity_generation });
      }
      record.status = 'running';
      if (!envelope.execution?.acceptedInputAlreadyRecorded) { record.last_input_at_ms = now(); record.input_revision++; }
      if (response.legacy_chat) {
        response.run_id = id('run'); response.chat_source_begin = this.data!.journal?.length ?? 0;
        await this.state.storage.put(`typescript.chat-response:${response.run_id}`, response.id);
      }
      if (envelope.legacy_steer) {
        const message = { role: 'user', content: envelope.legacy_steer };
        this.data!.journal ??= []; this.data!.journal.push(message);
        this.data!.pending ??= []; this.data!.pending.push(message);
        response.legacy_journaled_source_indices = [0]; response.legacy_steer_initial_pending = true; response.legacy_steer_undispatched = true;
        envelope.accepted_revision = record.input_revision;
      }
      if (envelope.legacy_steer_resume) {
        response.legacy_journaled_source_indices = response.source_messages.map((_: Value, index: number) => index);
        response.legacy_steer_initial_pending = true; response.legacy_steer_undispatched = true;
        delete this.data!.legacy_steer_tail;
      }
      this.data!.run = { id: response.run_id, response_id: response.id, provider_in_flight: false };
      this.event(response, { type: 'response.created', response: this.view(response) });
      await this.saveResponse(response); await this.save();
      for (const key of pendingSteering.keys()) await this.state.storage.delete(key);
      await this.state.storage.setAlarm(now() + 30_000);
      for (const observer of this.observers.get(response.id) ?? []) { const delivery = this.deliveries.get(observer); if (delivery) delivery.obfuscation = responseObfuscation(this.state.storage, response); }
      this.startExecution(response);
      return response;
    });
    if (envelope.legacy_steer_return) return json({ queued: true, input_revision: envelope.accepted_revision });
    if (envelope.internal_observer_transfer) return json(this.view(response));
    if (response.request.stream) return this.stream(response, -1, fresh, response.request.stream_options?.include_obfuscation !== false);
    if (!response.request.background && !terminal.has(response.status)) {
      const execution = this.executions.get(response.id);
      if (execution) await (this.publicCompletions.get(response.id)?.promise ?? execution);
      else throw new HttpError(409, 'response_recovery_pending', 'The previous execution requires reconciliation');
    }
    return json(await this.publicView(await this.response(response.id), fresh), 200, { 'X-Agents-Run': response.run_id });
  }
  private startExecution(response: StoredResponse): Promise<void> {
    const existing = this.executions.get(response.id);
    if (existing) return existing;
    this.waiter(response.id);
    this.liveResponses.set(response.id, response);
    const execution = this.execute(response).finally(() => {
      for (const [key, running] of this.executions) if (running === execution) this.executions.delete(key);
      for (const [key, running] of this.liveResponses) if (running === response) this.liveResponses.delete(key);
    });
    this.executions.set(response.id, execution);
    this.state.waitUntil(execution);
    return execution;
  }
  private async execute(response: StoredResponse): Promise<void> {
    const record = this.record(), controller = new AbortController(); this.controllers.set(response.id, controller);
    const startedAt = response.started_at_ms ?? now(); response.started_at_ms = startedAt;
    let resourceHold: ResourceReservation | undefined = response.run_resource ?? response.reservation;
    const context = { env: this.env, owner: record.owner_id, sessionId: record.id, responseId: response.id, runId: response.run_id, round: 0, executionId: response.run_id, resourcePricingJson: undefined as string | undefined, traceparent: response.traceparent, agent: { ...record.pinned, ...(record.configuration ? { tools: record.configuration.tools } : {}) }, state: this.state, signal: controller.signal };
    const trace = TraceContext.fromTraceparent(response.traceparent);
    emit('run.started', await runProvenance(record, response.run_id, this.env.BUILD_ID, trace.trace_id));
    try {
      if (!response.run_resource) { response.run_resource = await beginRun(this.env, record.owner_id, record.id, response.run_id, response.run_request_hash ?? response.request_hash); await requireResource(this.env, response.run_resource, 'run.worker', 'worker', 'wall_ms'); await requireResource(this.env, response.run_resource, 'run.actor', 'durable_object', 'wall_ms'); await this.saveResponse(response); }
      resourceHold = response.run_resource; context.resourcePricingJson = response.run_resource.resourcePricingJson;
      if (response.status !== 'in_progress') { response.status = 'in_progress'; this.event(response, { type: 'response.in_progress', response: this.view(response) }); }
      await this.saveResponse(response);
      let declarations = await this.requestTools(response);
      response.code_options ??= declarations.find((tool: Value) => tool.type === 'code_interpreter');
      if (response.code_options) await admitCode(context, response.code_options);
      response.mcp ??= await prepareMcp(context, response.id, declarations);
      if (response.mcp_approval_inputs && !response.mcp_approvals_applied) {
        for (const input of response.mcp_approval_inputs) {
          const result = await resumeMcpApproval(context, response.mcp, input);
          const call = result.call ?? response.inherited_mcp_calls.find((call: Value) => call.call_id === result.tool_call_id);
          if (!call) throw new HttpError(400, 'invalid_mcp_approval_response');
          if (response.programmatic_pause && terminal.has(response.status)) { await this.finishPausedExecution(response, resourceHold); return; }
          for (const item of result.items ?? []) this.appendToolItem(response, item);
          response.messages.push({ role: 'tool', tool_call_id: call.call_id, content: result.output });
        }
        response.mcp_approvals_applied = true; await this.saveResponse(response);
      }
      if (!response.mcp_listed) { for (const item of mcpListItems(response.mcp)) response.output.push(item); response.mcp_listed = true; await this.saveResponse(response); }
      response.search_binding ??= bindSearch(context, (response.execution_request ?? response.request).tools ?? []);
      response.code_options ??= declarations.find((tool: Value) => tool.type === 'code_interpreter');
      const tools = this.lowerTools(response, context, declarations);
      let request = { ...(response.execution_request ?? response.request), tools, _context: record.pinned.model.protocol === 'responses' ? { pinned: record.pinned, configuration: record.configuration ?? initialConfiguration(record.pinned), configurationHistory: response.configuration_history, runtimeHistory: response.runtime_history, runtimeProfile: record.runtime_profile, activeSourceBegin: response.native_append_boundary ?? 0, responseInstructions: (response.execution_request ?? response.request).instructions ?? response.compaction_instructions, toolChoice: response.request.tool_choice } : undefined, _harness_effects: { max_tool_calls: true, single_tool_call: true, truncation: true }, _pinned_instructions: record.configuration?.instructions ?? record.pinned.instructions, _response_instructions: (response.execution_request ?? response.request).instructions ?? response.compaction_instructions, tool_choice: this.providerToolChoice(response, response.request.tool_choice) };
      let model = { ...record.pinned.model, max_output_tokens: request.max_output_tokens ?? record.pinned.model.max_output_tokens };
      const legacyTarget = response.legacy_native_ready ? await providerConfig(this.env, record.owner_id, record.pinned.model) : undefined;
      if (legacyTarget) {
        const authority = await createNativeItemContext(record.owner_id, record.agent_id, record.pinned, legacyTarget);
        if (authority.provider_binding !== response.legacy_native_provider_binding || authority.pin_hash !== response.legacy_native_pin_hash || record.agent_id !== response.legacy_native_agent) throw new HttpError(409, 'legacy_branch_native_projection_pending');
      }
      const adoptDelivery = async (delivered: {response_id:string}): Promise<void> => {
        const successor = await this.response(delivered.response_id);
        response = successor; context.responseId = successor.id; this.controllers.set(successor.id, controller); this.liveResponses.set(successor.id, successor);
        declarations = await this.requestTools(response);
        request = { ...request, ...(response.execution_request ?? response.request), tools: this.lowerTools(response, context, declarations), _context: record.pinned.model.protocol === 'responses' ? { pinned: record.pinned, configuration: record.configuration ?? initialConfiguration(record.pinned), configurationHistory: response.configuration_history, runtimeHistory: response.runtime_history, runtimeProfile: record.runtime_profile, activeSourceBegin: response.native_append_boundary ?? 0, responseInstructions: (response.execution_request ?? response.request).instructions ?? response.compaction_instructions, toolChoice: response.request.tool_choice } : undefined, _harness_effects: { max_tool_calls: true, single_tool_call: true, truncation: true }, _pinned_instructions: record.configuration?.instructions ?? record.pinned.instructions, _response_instructions: response.request.instructions ?? response.compaction_instructions, tool_choice: this.providerToolChoice(response, response.request.tool_choice) };
        model = { ...record.pinned.model, max_output_tokens: request.max_output_tokens ?? record.pinned.model.max_output_tokens };
      };
      for (let round = response.execution_phase === 'finalize' ? 128 : response.round ?? 0; round < 128; round++) {
        context.round = round;
        if (response.cancel_requested && !response.completion_receipt && !response.compaction_pending) { response.execution_phase = 'finalize'; response.final_outcome = 'cancelled'; break; }
        if (response.legacy_steer_initial_pending) { delete response.legacy_steer_initial_pending; this.data!.pending = []; await this.saveResponse(response); await this.save(); }
        const chatSteering = await this.state.storage.list<Value>({ prefix: `typescript.chat-steering:${response.id}:` });
        if (chatSteering.size) { for (const entry of chatSteering.values()) { const message = entry.legacy_steer_message ?? entry; if (entry.legacy_steer_message) { response.legacy_journaled_source_indices ??= []; response.legacy_journaled_source_indices.push(response.source_messages.length); } response.messages.push(message); response.source_messages.push(message); } await this.saveResponse(response); for (const key of chatSteering.keys()) await this.state.storage.delete(key); this.data!.pending = []; await this.save(); }
        if (controller.signal.aborted) throw new DOMException('Cancelled', 'AbortError');
        let completion: Completion = response.completion_receipt;
        if (!completion) {
          const instructions = response.legacy_compaction_prefix ?? (response.legacy_history_instructions
            ? legacyInstructions(record, response.legacy_history_instructions, request.instructions ?? response.compaction_instructions)
            : effectiveInstructions(record.configuration?.instructions ?? record.pinned.instructions, request.instructions ?? response.compaction_instructions));
          let prepared = await preparedProviderRequest(this.env, record.owner_id, model, instructions, response.messages, request, legacyTarget, trace.child());
          if (prepared.dynamicPlan) {
            response.messages = inputMessages(prepared.body.input.slice(0, prepared.dynamicPlan.input.length)); this.record().context_layout = 'dynamic_v2'; response.configuration_history = prepared.dynamicPlan.configurationHistory; response.runtime_history = prepared.dynamicPlan.runtimeHistory; response.catalog_revision = prepared.dynamicPlan.catalogRevision; response.native_append_boundary = prepared.dynamicPlan.input.length;
            request._context = { ...request._context, configurationHistory: response.configuration_history, runtimeHistory: response.runtime_history, activeSourceBegin: response.native_append_boundary };
            await this.saveResponse(response);
          }
          const explicitCompaction = Array.isArray(request.context_management) && request.context_management.length > 0;
          const compactThreshold = explicitCompaction ? Math.min(...request.context_management.map((entry: Value) => entry.compact_threshold ?? Math.min(model.context_window * (record.pinned.compaction_percent ?? 80) / 100, model.context_window - model.max_output_tokens))) : undefined;
          const autoWindow = request.truncation === 'auto' && prepared.target.protocol === 'responses';
          const measure = (body: typeof prepared) => measureContext(model, body, record.pinned.compaction_percent, (explicitCompaction || !autoWindow && response.native_window === true), controller.signal);
          let measurement = await measure(prepared);
          if (explicitCompaction && measurement.input_tokens === null) throw new HttpError(400, 'context_management_exact_count_unavailable');
          if (!explicitCompaction && !autoWindow && response.native_window && !response.compaction_pending) requireContextRoom(measurement);
          const compactTriggered = explicitCompaction ? measurement.input_tokens! >= compactThreshold! : measurement.should_compact;
          if ((response.compaction_pending || compactTriggered) && (!response.auto_compacted || explicitCompaction && response.compaction_source_end !== (response.source_messages?.length ?? 0)) && (explicitCompaction || response.active_source_begin > 0)) {
            const ownedPositions = new Set<number>([...(response.configuration_history?.updates ?? []), ...(response.runtime_history?.updates ?? []), ...(prepared.dynamicPlan ? [0] : [])]);
            const source = nativeMessages(response.messages).filter((_item, index) => !explicitCompaction || !ownedPositions.has(index));
            const boundary = explicitCompaction ? (response.active_source_begin > 0 ? Math.max(1, source.length - 1 - [...source].reverse().findIndex((item: Value) => item.role === 'user')) : source.length) : nativeMessages(response.messages.slice(0, response.active_source_begin)).length;
            const protectedItems = explicitCompaction ? source.filter(item => item.role === 'developer' || item.role === 'system') : [];
            if (!response.compaction_pending) {
              response.compaction_pending = { round: this.data!.compact_count ?? 0 };
              await this.saveResponse(response);
            }
            const compactedResult = await compactContextResult(this.env, { owner: record.owner_id, session: record.id, response: response.id, agent: record.agent_id, pinned: record.pinned, source, protected_start: boundary, instructions: record.configuration?.instructions ?? record.pinned.instructions, model, controls: request, resource_hold: response.run_resource, completion_event: `compact:${response.compaction_pending.round}`, protected_items: protectedItems, emit_item: explicitCompaction, response_instructions: request.instructions ?? response.compaction_instructions });
            const compacted = compactedResult.items;
            if (!response.compaction_pending.applied) {
              const summaryUsage = compactedResult.usage;
              if (summaryUsage) { const usage: Usage = response.usage ?? { input_tokens: 0, output_tokens: 0, cached_tokens: 0, reasoning_tokens: 0, cache_write_tokens: 0 }; usage.input_tokens += summaryUsage.input_tokens ?? 0; usage.output_tokens += summaryUsage.output_tokens ?? 0; usage.cached_tokens += summaryUsage.input_tokens_details?.cached_tokens ?? 0; const reasoning = summaryUsage.output_tokens_details?.reasoning_tokens ?? null, cacheWrite = summaryUsage.input_tokens_details?.cache_write_tokens ?? null; usage.reasoning_tokens = usage.reasoning_tokens === null || reasoning === null ? null : usage.reasoning_tokens! + reasoning; usage.cache_write_tokens = usage.cache_write_tokens === null || cacheWrite === null ? null : usage.cache_write_tokens! + cacheWrite; response.usage = usage; }
              if (explicitCompaction) for (const item of compactedResult.output.filter(item => item.type === 'compaction')) {
                if (response.output.some(value => value.id === item.id)) continue;
                const outputIndex = response.output.length; response.output.push(item);
                this.event(response, { type: 'response.output_item.added', output_index: outputIndex, item });
                this.event(response, { type: 'response.output_item.done', output_index: outputIndex, item });
              }
              response.compaction_pending.applied = true; await this.saveResponse(response);
            }
            const tailLength = source.length - boundary;
            response.messages = inputMessages(compacted); response.configuration_history = undefined; response.runtime_history = undefined; request._context = { ...request._context, configurationHistory: undefined, runtimeHistory: undefined, activeSourceBegin: Math.max(0, response.messages.length - tailLength) }; response.active_source_begin = Math.max(0, response.messages.length - tailLength); response.auto_compacted = true;
            response.compaction_source_end = response.source_messages?.length ?? 0;
            response.compact_count_after = response.compaction_pending.round + 1; delete response.compaction_pending;
            this.data!.compact_count = Math.max(this.data!.compact_count ?? 0, response.compact_count_after);
            await this.saveResponse(response); await this.save();
            prepared = await preparedProviderRequest(this.env, record.owner_id, model, instructions, response.messages, request, legacyTarget, trace.child());
            if (prepared.dynamicPlan) {
              response.messages = inputMessages(prepared.body.input); response.configuration_history = prepared.dynamicPlan.configurationHistory; response.runtime_history = prepared.dynamicPlan.runtimeHistory; response.native_append_boundary = prepared.dynamicPlan.input.length;
              request._context = { ...request._context, configurationHistory: response.configuration_history, runtimeHistory: response.runtime_history, activeSourceBegin: response.native_append_boundary };
              await this.saveResponse(response);
            }
            measurement = await measure(prepared);
          }
          if (autoWindow) {
            const boundary = response.active_source_begin + (!request._context?.configurationHistory && prepared.dynamicPlan ? 1 : 0);
            const truncated = await truncateContext(model, prepared,
              contextWindow([response.configuration_history, response.runtime_history], boundary), controller.signal, measurement);
            prepared = truncated.prepared; measurement = truncated.measurement;
            response.native_window = true;
            if (truncated.cut) {
              response.messages = inputMessages(prepared.body.input); response.native_append_boundary = prepared.body.input.length;
              response.active_source_begin = truncated.kept_indices.filter(index => index < boundary).length;
              const positions = new Map(truncated.kept_indices.map((old, index) => [old, index]));
              for (const key of ['configuration_history', 'runtime_history']) if (response[key]) { response[key].updates = response[key].updates.filter((old: number) => positions.has(old)).map((old: number) => positions.get(old)); response[key].active = Object.fromEntries(Object.entries(response[key].active).filter(([, old]) => positions.has(old as number)).map(([kind, old]) => [kind, positions.get(old as number)])); }
              request._context = { ...request._context, configurationHistory: response.configuration_history, runtimeHistory: response.runtime_history, activeSourceBegin: response.native_append_boundary };
              await this.saveResponse(response);
            }
          }
          requireContextRoom(measurement);
          this.data!.input_tokens = measurement.input_tokens ?? this.data!.input_tokens ?? 0;
          const event = response.legacy_model_round_base != null
            ? `response:${response.id}:round:${Math.max(0, round - response.legacy_model_round_base)}`
            : `round:${round}`;
          response.reservation = await reserveRun(this.env, record.owner_id, record.id, response.run_id, response.run_request_hash ?? response.request_hash, model, measurement.reservation_input_tokens, event, response.run_resource);
          resourceHold = response.reservation;
          await requireResource(this.env, resourceHold, 'run.worker', 'worker', 'wall_ms');
          await requireResource(this.env, resourceHold, 'run.actor', 'durable_object', 'wall_ms');
          delete response.legacy_steer_undispatched; response.provider_pending = true; await this.saveResponse(response);
          let lastFlush = 0;
          completion = await sendPrepared(prepared, controller.signal, async delta => {
            if (!response.streaming_item) {
              response.streaming_item = { id: `msg_${response.id}_${round}`, type: 'message', status: 'in_progress', role: 'assistant', content: [] };
              this.event(response, { type: 'response.output_item.added', output_index: response.output.length, item: response.streaming_item });
              this.event(response, { type: 'response.content_part.added', item_id: response.streaming_item.id, output_index: response.output.length, content_index: 0, part: { type: 'output_text', text: '', annotations: [], logprobs: [] } });
            }
            response.pending_delta = (response.pending_delta ?? '') + delta;
            this.event(response, { type: 'response.output_text.delta', item_id: response.streaming_item.id, output_index: response.output.length, content_index: 0, delta, logprobs: [] });
            if (now() - lastFlush >= 25) { await this.saveResponse(response); lastFlush = now(); }
          }, async event => {
            const frames = projectNativeFrame(response, round, event, item => this.privateNativeItem(record, item));
            if (event.type === 'response.output_item.done') await this.persistNativePrefix(response, round);
            if (['response.output_text.done','response.content_part.done','response.output_item.done'].includes(event.type)) { const slot = streamRound(response, round).slots[String(event.output_index ?? 0)]; if (slot && !slot.hidden) this.fileAnnotations(response, slot.index); }
            for (const frame of frames) {
              if (frame.item?.type === 'reasoning' && response.output[frame.output_index]?.encrypted_content) frame.item.encrypted_content = response.output[frame.output_index].encrypted_content;
              this.event(response, frame);
            }
            const firstText = event.type === 'response.output_text.delta' && !response.native_text_disclosed;
            if (firstText) response.native_text_disclosed = true;
            if (frames.length && (firstText || now() - lastFlush >= 25 || event.type.endsWith('.done'))) { await this.saveResponse(response); lastFlush = now(); }
          });
          response.provider_pending = false; response.completion_receipt = completion;
          if (prepared.target.protocol === 'responses' && response.native_item_context) await persistNativeOutput(this.state.storage, record, response.native_item_context, response.id, round, completion.output, completion.output.map((_item, index) => canonicalNativeId(response.id, round, index)));
          await this.saveResponse(response);
          emit('provider.completed', { trace_id: trace.trace_id, session_id: record.id, run_id: response.run_id, response_id: response.id, round, input_tokens: completion.usage.input_tokens, output_tokens: completion.usage.output_tokens, cached_tokens: completion.usage.cached_tokens, usage_reported: true });
        }
        resourceHold = response.reservation;
        if (!resourceHold) throw new HttpError(500, 'completion_reservation_missing');
        await settleRun(this.env, response.reservation!, completion.usage as Value, completion.provider_request_id);
        if (record.pinned.model.protocol === 'responses') response.effective_service_tier = completion.effective_service_tier;
        if (!response.completion_usage_applied) {
          const usage: Usage = response.usage ?? { input_tokens: 0, output_tokens: 0, cached_tokens: 0, reasoning_tokens: 0, cache_write_tokens: 0 };
          for (const field of ['input_tokens', 'output_tokens', 'cached_tokens'] as const) usage[field] += completion.usage[field];
          for (const field of ['reasoning_tokens', 'cache_write_tokens'] as const) usage[field] = usage[field] === null || completion.usage[field] === null ? null : usage[field]! + completion.usage[field]!;
          response.usage = usage; response.completion_usage_applied = true; await this.saveResponse(response);
        }
        this.data!.input_tokens = completion.usage.input_tokens + completion.usage.output_tokens;
        this.data!.measured_messages = response.messages.length + (response.completion_applied ? 0 : completion.messages.length);
        response.terminal_validation_error = true;
        validateChoiceOutput(response.request, completion.output, { resolve: item => this.logicalOutput(response, item), firstModelRound: round === 0, incomplete: completion.incomplete || completion.failed === true });
        if (!completion.incomplete && !completion.failed) validateStructuredOutput(request.text?.format, completion.output);
        response.terminal_validation_error = false;
        if (!response.completion_applied) {
          response.messages.push(...completion.messages);
          response.source_messages ??= [];
          response.source_messages.push(...inputMessages(completion.output.flatMap(item => this.journalOutput(response, item))));
          for (const [ordinal, originalItem] of completion.output.entries()) {
            if (originalItem.type === 'function_call' && (isRegisteredDispatch(originalItem) || isProgrammaticTool(originalItem.name) || isCodeTool(originalItem.name) || isMcpTool(response.mcp, originalItem.name) || isSearchTool(response.search_binding, originalItem.name) || isFileSearchTool(response.file_search_binding, originalItem.name) || isDiscoverySearch(response.discovery, originalItem.name) || originalItem.name === response.image_binding?.name)) continue;
            response.terminal_validation_error = true;
            const logical = this.logicalOutput(response, originalItem);
            if (!logical) continue;
            const projected = canonicalProviderItem(logical) ?? logical;
            const item = projectClientOutput(projected, response.discovery ? programmaticDiscoveryDeclarations(response.discovery).concat(declarations.filter((tool: Value) => !['function','custom','namespace'].includes(tool.type))) : declarations);
            response.terminal_validation_error = false;
            const slot = response.provider_protocol === 'responses' ? streamRound(response, round).slots[String(ordinal)] : undefined;
            const index = slot && !slot.hidden ? slot.index : response.output.length;
            item.id = response.provider_protocol === 'responses' ? canonicalNativeId(response.id, round, ordinal) : item.type === 'message' && response.streaming_item ? response.streaming_item.id : item.type === 'function_call' ? `fc_${response.id}_${index}` : `item_${response.id}_${round}_${index}`;
            if (item.type === 'reasoning' && response.native_item_context) item.encrypted_content = await nativeItemToken(this.state.storage, this.env.DATA_ENCRYPTION_KEY, record.owner_id, item.id);
            await writeStored(this.state.storage, `typescript.item:${item.id}`, originalItem);
            if (index === response.output.length) response.output.push(item); else response.output[index] = item;
            if (slot && !slot.hidden) { this.fileAnnotations(response, index); if (!slot.done) this.event(response, { type: 'response.output_item.done', output_index: index, item }); continue; }
            this.event(response, { type: 'response.output_item.added', output_index: index, item: item.type === 'message' || item.type === 'function_call' ? { ...item, status: 'in_progress' } : item });
            if (item.type === 'message') {
              if (!response.streaming_item) this.event(response, { type: 'response.content_part.added', item_id: item.id, output_index: index, content_index: 0, part: { type: 'output_text', text: '', annotations: [], logprobs: [] } });
              if (!response.pending_delta) this.event(response, { type: 'response.output_text.delta', item_id: item.id, output_index: index, content_index: 0, delta: item.content?.[0]?.text ?? '', logprobs: [] });
              this.fileAnnotations(response, index);
              this.event(response, { type: 'response.output_text.done', item_id: item.id, output_index: index, content_index: 0, text: item.content?.[0]?.text ?? '', logprobs: [] });
              this.event(response, { type: 'response.content_part.done', item_id: item.id, output_index: index, content_index: 0, part: item.content?.[0] });
            }
            this.event(response, { type: 'response.output_item.done', output_index: index, item });
          }
          response.completion_applied = true; await this.saveResponse(response);
        }
        if (completion.failed) { response.terminal_provider_failure = true; throw new HttpError(502, 'provider_error', 'Provider response failed'); }
        if (response.cancel_requested) {
          const pending = completion.output.filter(item => item.type === 'function_call');
          for (const [index, call] of pending.entries()) {
            const error = index === 0
              ? { code: 'response_cancelled', execution_status: 'unknown', message: 'No confirmed tool result is available. Inspect the workspace before retrying.', retryable: false }
              : { code: 'tool_not_executed', execution_status: 'not_executed', message: 'Cancelled because another tool invocation stopped the run.', retryable: false };
            const message = { role: 'tool', tool_call_id: call.call_id, content: canonicalJson({ error }) };
            response.messages.push(message); response.source_messages.push(message);
          }
          response.pending_client_calls = [];
          response.execution_phase = 'finalize'; response.final_outcome = 'cancelled'; break;
        }
        record.configuration = await latestConfiguration(this.env, record.owner_id, record.agent_id, record.pinned, record.configuration);
        context.agent = { ...record.pinned, tools: record.configuration.tools };
        request = { ...request, tools: this.lowerTools(response, context, declarations), ...(request._context ? { _context: { ...request._context, configuration: record.configuration } } : {}) };
        const owned = completion.output.filter(item => item.type === 'function_call' && (isRegisteredTool(record.pinned, item.name) || isMcpTool(response.mcp, item.name) || isSearchTool(response.search_binding, item.name) || isFileSearchTool(response.file_search_binding, item.name) || isProgrammaticTool(item.name) || isCodeTool(item.name) || isRegisteredDispatch(item) || isDiscoverySearch(response.discovery, item.name) || !!(response.discovery && discoveredMcpAlias(response.discovery, this.logicalOutput(response, item))) || item.name === response.image_binding?.name));
        let approvalPending = false;
        for (const rawCall of owned) {
          const restored = isRegisteredDispatch(rawCall) ? restoreRegisteredItem(rawCall) : response.discovery && discoveredMcpAlias(response.discovery, this.logicalOutput(response, rawCall)) ? { ...rawCall, name: discoveredMcpAlias(response.discovery, this.logicalOutput(response, rawCall)) } : rawCall;
          if (!restored) throw new HttpError(502, 'invalid_registered_tool_invocation');
          const call = { ...restored, id: `discovery_${await sha256hex(`${response.run_id}:round:${round}:call:${owned.indexOf(rawCall)}`)}` };
          context.round = round;
          response.completed_tools ??= []; response.completed_tool_executions ??= [];
          const executionIdentity = operationIdentity(context, call); context.executionId = executionIdentity;
          if (response.completed_tool_executions.includes(executionIdentity)) continue;
          if (!isProgrammaticTool(call.name)) await this.admitToolCall(response, executionIdentity);
          const catalogCall = isRegisteredDispatch(rawCall) || record.pinned.tools.some((tool: Value) => tool.name === rawCall.name) || record.configuration.tools.some((tool: Value) => tool.name === rawCall.name);
          const correction = catalogCall ? await registeredCorrection(await latestConfiguration(this.env, record.owner_id, record.agent_id, record.pinned, record.configuration), call.name, call.arguments, response.catalog_revision ?? await registeredRevision(record.configuration ?? initialConfiguration(record.pinned))) : undefined;
          const result = correction ? { output: stringifyJson(correction) } : isFileSearchTool(response.file_search_binding, call.name) ? await this.runFileSearch(response, context, call) : isDiscoverySearch(response.discovery, call.name) ? await executeDiscovery(response.discovery, call, response.request.tool_choice, executionIdentity) : call.name === response.image_binding?.name ? await executeImage(context, response.image_binding, call, response.id, async event => { this.event(response, { ...event, output_index: response.output.length }); await this.saveResponse(response); }) : isCodeTool(call.name) ? await executeCode(context, call, response.code_options, async event => { this.event(response, { ...event, output_index: response.output.length }); await this.saveResponse(response); }) : isProgrammaticTool(call.name) ? await executeProgram({ ...context, responseId: response.id, maxCalls: response.request.max_tool_calls ?? 128, onClientCalls: async (calls, scope) => this.pauseProgram(response, calls, scope), beforeCall: async (callId: string, grant) => {
            record.configuration = await latestConfiguration(this.env, record.owner_id, record.agent_id, record.pinned, record.configuration); context.agent = { ...record.pinned, tools: record.configuration.tools };
            const grantDeclarations = response.discovery ? [...declarations.filter((tool: Value) => !['function','custom','namespace'].includes(tool.type)), ...programmaticDiscoveryDeclarations(response.discovery)] : declarations;
            const allowed = programmaticGrants(context, grantDeclarations, response.discovery ? loadedDiscoveryMcp(response.discovery, response.mcp) : response.mcp).some(value => canonical(value.path) === canonical(grant.path) && value.kind === grant.kind);
            if (!allowed) throw new HttpError(400, 'programmatic_tool_revoked');
            await this.admitToolCall(response, operationIdentity(context, { call_id: callId }));
          }, onItems: async items => { if (response.programmatic_pause && terminal.has(response.status)) return; for (const item of items) this.appendToolItem(response, item); await this.saveResponse(response); } }, call, response.discovery ? [...declarations.filter((tool: Value) => !['function','custom','namespace'].includes(tool.type)), ...programmaticDiscoveryDeclarations(response.discovery)] : declarations, async (grant, nested, arguments_, publicCall, programScope) => {
            if (grant.target === 'time') return parseJson<Value>((await executeTool(context, nested)).output);
            if (grant.target === 'mcp') {
              let result = await executeMcp(context, response.mcp, { ...nested, name: grant.alias! }, undefined, 'programmatic');
              if (response.programmatic_pause && terminal.has(response.status)) { await this.finishPausedExecution(response, resourceHold); return; }
          for (const item of result.items ?? []) this.appendToolItem(response, item);
              if (result.pending) {
                await this.pauseProgram(response, [{ grant, call: nested, arguments: arguments_, publicCall: result.items![0] }], { programCallId: programScope.programCallId, expiresAt: programScope.expiresAt });
                const delivered = await new ProgramMailbox(this.state.storage, record.owner_id, record.id).wait(response.id, nested.call_id!, controller.signal);
                await adoptDelivery(delivered);
                result = await executeMcp(context, response.mcp, { ...nested, name: grant.alias! }, delivered.result, 'programmatic');
                if (response.programmatic_pause && terminal.has(response.status)) { await this.finishPausedExecution(response, resourceHold); return; }
          for (const item of result.items ?? []) this.appendToolItem(response, item);
                if (!delivered.result.approve) return { error: { code: 'mcp_approval_denied', message: delivered.result.reason ?? 'Remote tool call was declined' } };
              }
              let value: Value;
              try { value = parseJson<Value>(result.output); } catch { return result.output; }
              if (value.structuredContent !== undefined) return value.structuredContent;
              if (Array.isArray(value.content) && value.content.every((part: Value) => part.type === 'text')) return value.content.map((part: Value) => part.text).join('\n');
              throw new HttpError(400, 'programmatic_mcp_output_unsupported');
            }
            const mailbox = new ProgramMailbox(this.state.storage, record.owner_id, record.id);
            const delivered = await mailbox.wait(response.id, nested.call_id!, controller.signal);
            await adoptDelivery(delivered);
            return delivered.result;
          }, response.discovery ? loadedDiscoveryMcp(response.discovery, response.mcp) : response.mcp) : isSearchTool(response.search_binding, call.name) ? await executeSearch(context, response.search_binding, call) : isMcpTool(response.mcp, call.name) ? await executeMcp(context, response.mcp, call) : await executeTool(context, call);
          if (response.programmatic_pause && terminal.has(response.status)) { await this.finishPausedExecution(response, resourceHold); return; }
          for (const item of result.items ?? []) this.appendToolItem(response, item);
          if ('pending' in result && result.pending) { response.pending_mcp_calls ??= []; response.pending_mcp_calls.push(call); approvalPending = true; }
          else { const message = { role: 'tool', tool_call_id: call.call_id, content: result.output }; response.messages.push(message); response.source_messages.push(message); }
          emit('tool.completed', { trace_id: trace.trace_id, session_id: record.id, run_id: response.run_id, response_id: response.id, tool_name: call.name, tool_call_id: call.call_id, round });
          response.completed_tool_executions.push(executionIdentity); response.completed_tools.push(call.call_id); await this.saveResponse(response);
        }
        const finishRound = await this.serialized(async () => {
          const steering = await this.state.storage.list<Value[]>({ prefix: `typescript.steering:${response.id}:` });
          const waiting = completion.output.flatMap(item => this.ownedFunction(response, context, item) ? [] : [this.logicalOutput(response, item)]).filter(item => item && isClientCall(item));
          response.pending_client_calls = waiting;
          if (steering.size && !waiting.length) {
            response.steering_successor = { keys: [...steering.keys()], input: [...steering.values()].flat() };
            response.final_outcome = 'incomplete'; response.incomplete_reason = 'steered'; response.execution_phase = 'finalize';
          } else if (steering.size) response.steering_pending = waiting.map(item => ({ type: `${item.type}_output`, call_id: item.call_id }));
          const chatPending = (await this.state.storage.list({ prefix: `typescript.chat-steering:${response.id}:`, limit: 1 })).size > 0;
          if (!chatPending && !response.steering_successor && (!owned.length || approvalPending || waiting.length)) { response.execution_phase = 'finalize'; response.final_outcome = completion.incomplete ? 'incomplete' : 'completed'; if (completion.incomplete && !completion.failed) response.incomplete_reason = completion.incomplete_reason ?? 'max_output_tokens'; }
          response.completion_receipt = null; response.completion_applied = false; response.completion_usage_applied = false; response.streaming_item = null; response.native_text_disclosed = false; response.pending_delta = ''; response.round = round + 1;
          await this.saveResponse(response);
          return !!response.steering_successor || !chatPending && (!owned.length || approvalPending || waiting.length);
        });
        if (finishRound) break;
        if (round === 127) throw new HttpError(429, 'tool_budget_exceeded', 'Maximum tool rounds exceeded');
      }
      if (response.code_options) await finishCodeRun(context);
      response.execution_phase = 'finalize';
      response.run_elapsed_ms ??= Math.max(1, now() - startedAt - (response.run_paused_ms ?? 0));
      await this.saveResponse(response);
      if (response.conversation) await this.commitConversation(response);
      if (resourceHold) {
        const elapsed = response.run_elapsed_ms;
        if (response.legacy_programmatic_cold_adoption) {
          const pending = await finishLegacyProgrammaticSuccessor(this.env, this.state.storage, this.data, response);
          this.data!.last_error = pending ? 'resource_reconciliation_pending' : null;
        } else {
          await recordResource(this.env, resourceHold, 'run.worker', 'worker', 'wall_ms', elapsed);
          await recordResource(this.env, resourceHold, 'run.actor', 'durable_object', 'wall_ms', elapsed);
          await finishRun(this.env, resourceHold);
        }
      }
      emit('run.completed', { trace_id: trace.trace_id, session_id: record.id, run_id: response.run_id, response_id: response.id, success: true });
      response.status = response.cancel_requested ? 'cancelled' : response.final_outcome ?? 'completed'; response.execution_phase = 'done';
      response.completed_at = seconds(); this.event(response, response.status === 'cancelled'
        ? { type: 'error', code: 'response_cancelled', message: 'Response cancelled; retrieve its final state using the same response ID', param: null }
        : { type: `response.${response.status}`, response: this.view(response) });
      if (record.pinned.workspace) { const workspace = new WorkspaceRuntime(context); response.workspace_branch = await workspace.exportBranch(); record.workspace_snapshot = await workspace.snapshotMetadata(); }
      response.configuration_snapshot = record.configuration ?? null;
      response.workspace_snapshot = this.record().workspace_snapshot;
      this.projectResponse(response); response.journal_end = this.data!.journal?.length;
      if (response.steering_pending) this.event(response, { type: 'response.steer.pending', response_id: response.id, reason: 'waiting_for_required_input', required_input: response.steering_pending });
      await this.saveResponse(response); await this.save(); this.finishPublic(response.id);
      if (response.steering_successor) await this.advanceSteering(response);
    } catch (error) {
      if (response.programmatic_pause && terminal.has(response.status)) { await this.finishPausedExecution(response, resourceHold); return; }
      if ((response.execution_phase === 'finalize' || response.completion_receipt) && !response.terminal_validation_error && !response.terminal_provider_failure && !controller.signal.aborted) {
        response.status = 'in_progress'; response.accounting_error = String(error);
        console.error(stringifyJson({ event: 'response.finalization_deferred', response_id: response.id, error: String(error) }));
        return;
      }
      if (response.terminal_validation_error || response.terminal_provider_failure) { response.known_terminal_receipt = response.completion_receipt; response.completion_receipt = null; response.execution_phase = 'done'; }
      if (response.code_options) await finishCodeRun(context).catch(() => undefined);
      if (response.conversation) await this.conversationOperation(response, 'release').catch(error => console.error(stringifyJson({ event: 'conversation.release_deferred', error: String(error) })));
      if (resourceHold) {
        response.run_elapsed_ms ??= Math.max(1, now() - startedAt - (response.run_paused_ms ?? 0));
        await this.saveResponse(response);
        try { await recordResource(this.env, resourceHold, 'run.worker', 'worker', 'wall_ms', response.run_elapsed_ms); await recordResource(this.env, resourceHold, 'run.actor', 'durable_object', 'wall_ms', response.run_elapsed_ms); await finishRun(this.env, resourceHold); }
        catch (accounting) { this.data!.last_error = 'resource_reconciliation_pending'; emit('run.failed', { run_id: response.run_id, session_id: record.id, error_code: 'resource_reconciliation_pending' }); }
      }
      if (resourceHold) await endExecution(this.env, resourceHold).catch(accounting => console.error(stringifyJson({ event: 'run.accounting_deferred', response_id: response.id, error: String(accounting) })));
      response.status = controller.signal.aborted || response.cancel_requested ? 'cancelled' : 'failed';
      response.completed_at = seconds(); response.error = controller.signal.aborted ? null : { code: response.legacy_chat && error instanceof ProviderHttpError ? 'provider_http_error' : error instanceof HttpError ? error.code : 'internal_error', message: error instanceof Error ? error.message : String(error) };
      this.event(response, response.status === 'cancelled'
        ? { type: 'error', code: 'response_cancelled', message: 'Response cancelled; retrieve its final state using the same response ID', param: null }
        : { type: `response.${response.status}`, response: this.view(response) });
      emit('run.failed', { trace_id: trace.trace_id, session_id: record.id, run_id: response.run_id, error_code: response.error?.code });
      console.error(stringifyJson({ event: 'response.execution_failed', response_id: response.id, error: String(error) }));
    } finally {
      const pending = !terminal.has(response.status);
      const successorRunning = this.data!.run?.response_id && this.data!.run.response_id !== response.id;
      const persist = async (): Promise<void> => {
        if (!successorRunning) this.record().status = pending ? 'running' : 'idle';
        if (!pending && !successorRunning) this.data!.run = null;
        if (response.legacy_chat && !pending) this.projectResponse(response);
        const receipt = response.legacy_chat && !pending ? await this.saveChatReceipt(response) : undefined;
        await this.saveResponse(response); await this.save();
        if (response.legacy_chat && !pending) this.chatFollowers.publishCommitted(response.run_id, receipt, this.chatJournal());
      };
      if (response.legacy_chat) await this.serialized(persist); else await persist();
      if (!pending) await finalizeImageDelivery(this.env, record.owner_id, response.id, response.request.store !== false, (response.completed_at ?? seconds()) * 1000);
      if (!pending && !response.provider_pending) await releaseAttachmentPins(this.env, record.owner_id, response.id, record.id).catch(error => console.error(stringifyJson({ event: 'attachment.release_deferred', error: String(error) })));
      if (!pending && this.data!.legacy_steer_tail) this.state.waitUntil(this.drainLegacySteer());
      await this.state.storage.setAlarm(pending || successorRunning || this.data!.legacy_steer_tail ? now() + 30_000 : this.record().last_input_at_ms + 10 * 60 * 1000);
      this.finishPublic(response.id);
      for (const [key, value] of this.controllers) if (value === controller) { this.controllers.delete(key); this.liveResponses.delete(key); }
      for (const observer of this.observers.get(response.id) ?? []) await this.closeObserver(observer);
      this.observers.delete(response.id);
    }
  }
  private fileAnnotations(response: StoredResponse, outputIndex: number): void {
    const message = response.output[outputIndex];
    if (message?.type !== 'message') return;
    const added = annotateFileSearch([...response.output.filter(item => item.type === 'file_search_call'), message]);
    response.file_annotation_events ??= [];
    for (const annotation of added) {
      const contentIndex = message.content.findIndex((part: Value) => part.annotations?.includes(annotation)), annotationIndex = message.content[contentIndex].annotations.indexOf(annotation);
      const identity = canonical([message.id, contentIndex, annotation]);
      if (response.file_annotation_events.includes(identity)) continue;
      response.file_annotation_events.push(identity);
      this.event(response, { type: 'response.output_text.annotation.added', item_id: message.id, output_index: outputIndex, content_index: contentIndex, annotation_index: annotationIndex, annotation });
    }
  }
  private async runFileSearch(response: StoredResponse, context: Value, call: Value): Promise<Value> {
    const itemId = `hosted_${await sha256hex(operationIdentity(context, call))}`, index = response.output.length;
    const item = { id: itemId, type: 'file_search_call', status: 'in_progress', queries: [], results: null };
    response.output.push(item); this.event(response, { type: 'response.output_item.added', output_index: index, item });
    this.event(response, { type: 'response.file_search_call.in_progress', item_id: itemId, output_index: index });
    this.event(response, { type: 'response.file_search_call.searching', item_id: itemId, output_index: index });
    await this.saveResponse(response);
    const result = await executeFileSearch(context, response.file_search_binding, call);
    for (const completed of result.items ?? []) if (completed.id === itemId) { response.output[index] = completed; this.event(response, { type: 'response.file_search_call.completed', item_id: itemId, output_index: index }); this.event(response, { type: 'response.output_item.done', output_index: index, item: completed }); }
    await this.saveResponse(response); return result;
  }
  private async finishPausedExecution(response: StoredResponse, resources?: ResourceReservation): Promise<void> {
    response.programmatic_native_terminal = true; response.completion_receipt = null;
    response.run_elapsed_ms ??= Math.max(1, (response.programmatic_paused_at ?? now()) - response.started_at_ms - (response.run_paused_ms ?? 0));
    await this.saveResponse(response);
    if (!resources) return;
    if (response.code_options) await finishCodeRun({ env: this.env, owner: this.record().owner_id, sessionId: this.record().id, agent: this.record().pinned, state: this.state, runId: response.run_id, resourcePricingJson: resources.resourcePricingJson });
    await recordResource(this.env, resources, 'run.worker', 'worker', 'wall_ms', response.run_elapsed_ms);
    await recordResource(this.env, resources, 'run.actor', 'durable_object', 'wall_ms', response.run_elapsed_ms);
    await finishRun(this.env, resources);
  }
  private async pauseProgram(response: StoredResponse, calls: Value[], scope: { programCallId: string; expiresAt: number }): Promise<void> {
    const record = this.record(), mailbox = new ProgramMailbox(this.state.storage, record.owner_id, record.id);
    await mailbox.pauseBatch({ programCallId: scope.programCallId, runId: response.run_id, responseId: response.id, expiresAt: scope.expiresAt }, calls);
    response.programmatic_pause = true; response.programmatic_origin ??= response.id; response.programmatic_paused_at = now(); response.status = 'completed'; response.completed_at = seconds();
    if (response.conversation) await this.commitConversation(response);
    this.event(response, { type: 'response.completed', response: this.view(response) });
    this.projectResponse(response); await this.saveResponse(response); await this.save(); this.finishPublic(response.id);
    for (const observer of this.observers.get(response.id) ?? []) await this.closeObserver(observer); this.observers.delete(response.id);
  }
  private async advanceSteering(parent: StoredResponse): Promise<void> {
    const record = this.record(), intent = parent.steering_successor;
    const responseId = `resp_${(await sha256hex(`steering-successor-v1\0${parent.id}\0${intent.keys.join('\0')}`)).slice(0, 32)}`;
    const request = { ...parent.request, previous_response_id: parent.id, input: [], background: false };
    const requestHash = await sha256hex(canonical(request));
    await this.env.DB.prepare('INSERT INTO response_routes(id,account_id,session_id,agent_id,request_hash,created_at) VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING').bind(responseId, record.owner_id, record.id, record.agent_id, requestHash, now()).run();
    this.data!.run = null; record.status = 'idle'; await this.save();
    const observers = this.observers.get(parent.id);
    if (observers) { this.observers.delete(parent.id); this.observers.set(responseId, observers); for (const observer of observers) { const delivery = this.deliveries.get(observer); if (delivery) { delivery.sequence = -1; delivery.responseId = responseId; } } }
    const created = await this.create({ response_id: responseId, request_hash: requestHash, request, internal_observer_transfer: true, execution: { connectionId: parent.connection_id, connectionExpiresAt: parent.connection_expires_at, parentResponseId: parent.id, acceptedInputAlreadyRecorded: true } });
    await created.body?.cancel();
  }
  private waiter(responseId: string): Promise<void> {
    let waiter = this.publicCompletions.get(responseId);
    if (!waiter) { let resolve!: () => void; const promise = new Promise<void>(done => { resolve = done; }); waiter = { promise, resolve }; this.publicCompletions.set(responseId, waiter); }
    return waiter.promise;
  }
  private finishPublic(responseId: string): void { this.publicCompletions.get(responseId)?.resolve(); this.publicCompletions.delete(responseId); }
  private async acceptProgramContinuation(envelope: Value, plan: ProgramContinuation, mailbox: ProgramMailbox): Promise<StoredResponse> {
    const record = this.record(), previous = await this.response(plan.pause.response), origin = previous.programmatic_origin ?? previous.id;
    const execution = this.executions.get(origin);
    if (!execution) throw new HttpError(409, 'program_runtime_lost', 'The original native execution channel is no longer active');
    const rawRequest = envelope.request, resolved = await resolvePrompt(this.env, record.owner_id, rawRequest);
    const effective = resolved ? applyPrompt(resolved, rawRequest) : rawRequest;
    const mcp = await refreshMcpAuthorization({ env: this.env, owner: record.owner_id, sessionId: record.id, responseId: envelope.response_id, agent: record.pinned, state: this.state }, previous.mcp, effective.tools ?? []);
    const input = (effective.input ?? []).map((item: Value) => ({ id: item.id ?? id('item'), ...item }));
    const response: StoredResponse = { ...cloneJson(previous), id: envelope.response_id, request: rawRequest, execution_request: effective, resolved_prompt: resolved, obfuscation_seed: generateObfuscationSeed(), private_tools_encrypted: undefined, request_hash: envelope.request_hash, created_at: seconds(), completed_at: null, status: 'in_progress', output: [], events: [], published_events: 0, published_sequence: -1, event_sequence: 0, next_event_sequence: 0, event_bytes: 0, input_items: input, inherited_public_ids: [...new Set([...(previous.inherited_public_ids ?? []), ...previous.output.map(item => item.id)])], source_messages: inputMessages(input), usage: { input_tokens: 0, output_tokens: 0, cached_tokens: 0, reasoning_tokens: 0, cache_write_tokens: 0 }, error: null, mcp, programmatic_pause: false, programmatic_origin: origin, run_paused_ms: (previous.run_paused_ms ?? 0) + Math.max(0, now() - previous.programmatic_paused_at), ...(envelope.conversation_input ? { conversation: envelope.conversation_input } : { conversation: undefined }) };
    if (response.conversation) { const capacity = await this.conversationOperation(response, 'reserve', { accepted_revision: response.conversation.revision, session_id: record.id, capacity: { input_items: input, input_provenance: response.input_provenance ?? {}, agent_id: record.agent_id, pin_hash: await pinnedHash(record.pinned), profile: record.runtime_profile } }); response.conversation.capacity_generation = capacity.capacity_generation; await this.conversationOperation(response, 'activate', { accepted_revision: response.conversation.revision, session_id: record.id, capacity_generation: capacity.capacity_generation }); }
    await this.protectTools(response);
    this.event(response, { type: 'response.created', response: this.view(response) }); this.event(response, { type: 'response.in_progress', response: this.view(response) });
    for (const item of plan.remaining.map(call => call.item)) this.appendToolItem(response, item);
    if (plan.remaining.length) { response.programmatic_pause = true; response.programmatic_paused_at = now(); response.status = 'completed'; response.completed_at = seconds(); this.event(response, { type: 'response.completed', response: this.view(response) }); }
    this.waiter(response.id); this.executions.set(response.id, execution); this.data!.run.response_id = response.id; record.last_input_at_ms = now(); record.input_revision++;
    await this.saveResponse(response); await this.save(); await mailbox.commit(plan); await mailbox.activate(response.id);
    if (plan.remaining.length) this.finishPublic(response.id);
    return response;
  }
  private async commitConversation(response: StoredResponse): Promise<void> {
    const record = this.record();
    await this.conversationOperation(response, 'commit', { accepted_revision: response.conversation.revision, capacity_generation: response.conversation.capacity_generation, session_id: record.id, agent_id: record.agent_id, pin_hash: await pinnedHash(record.pinned), items: [...response.input_items, ...response.output], item_provenance: response.input_provenance ?? {}, output_provenance: response.native_item_context ? { source_session_id: record.id, response_id: response.id, provider_binding: response.native_item_context.provider_binding } : undefined });
  }
  private async admitToolCall(response: StoredResponse, callId: string): Promise<void> {
    response.tool_budget_ids ??= [];
    if (response.tool_budget_ids.includes(callId)) return;
    if (response.tool_budget_ids.length >= (response.request.max_tool_calls ?? 128)) throw new HttpError(429, 'tool_budget_exceeded', 'Response tool call budget exhausted');
    response.tool_budget_ids.push(callId); await this.saveResponse(response);
  }
  private appendToolItem(response: StoredResponse, item: Value): void {
    if (response.inherited_public_ids?.includes(item.id)) return;
    if (['function_call_output', 'custom_tool_call_output'].includes(item.type) && response.input_items.some(input => input.type === item.type && input.call_id === item.call_id && input.caller?.type === 'program')) return;
    const existing = response.output.findIndex(value => value.id === item.id);
    if (existing >= 0) { response.output[existing] = item; this.sourceToolItem(response, item); return; }
    const index = response.output.length;
    this.event(response, { type: 'response.output_item.added', output_index: index, item: item.type === 'message' || item.type === 'function_call' ? { ...item, status: 'in_progress' } : item });
    response.output.push(item);
    this.sourceToolItem(response, item);
    this.event(response, { type: 'response.output_item.done', output_index: index, item });
  }
  private sourceToolItem(response: StoredResponse, item: Value): void {
    response.source_tool_ids ??= [];
    if (response.source_tool_ids.includes(item.id)) return;
    response.source_tool_ids.push(item.id); response.source_messages ??= []; response.source_messages.push(...inputMessages([item]));
  }
  private projectResponse(response: StoredResponse): void {
    const run = this.data!.run;
    const pending = run?.response_id === response.id && run.legacy_projection_pending;
    if (this.data!.response_head === response.id && !pending) return;
    if (pending) delete run.legacy_projection_pending;
    this.data!.messages = response.messages;
    this.data!.journal = [...(this.data!.journal ?? []), ...(response.source_messages ?? response.messages.slice(response.base_message_count ?? 0)).filter((_: Value, index: number) => !response.legacy_journaled_source_indices?.includes(index))];
    this.data!.response_head = response.id; this.data!.pending_client_tools = response.pending_client_calls ?? [];
    if (response.legacy_native_ready) this.retainLegacyNativeAuthority(response);
  }
  private retainLegacyNativeAuthority(response: Value): void {
    this.data!.legacy_native_provider_binding = response.legacy_native_provider_binding;
    this.data!.legacy_native_agent = response.legacy_native_agent;
    this.data!.legacy_native_pin_hash = response.legacy_native_pin_hash;
    this.data!.legacy_native_configuration_history = response.configuration_history;
    this.data!.legacy_native_runtime_history = response.runtime_history;
  }
  private async conversationOperation(response: StoredResponse, operation: string, fields: Value = {}): Promise<Value> {
    const record = this.record(), conversation = response.conversation;
    const result = await this.env.CONVERSATION_STATE.get(this.env.CONVERSATION_STATE.idFromName(`${record.owner_id}:${conversation.id}`)).fetch(`https://conversation/responses/${operation}`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Agents-Owner': record.owner_id, ...(response.run_resource ? { 'X-Agents-Resource-Reservation': stringifyJson(response.run_resource) } : {}) }, body: stringifyJson({ response_id: response.id, ...fields }) });
    if (!result.ok) throw new HttpError(result.status, 'conversation_update_failed', await result.text());
    return result.json();
  }
  private ownedFunction(response: StoredResponse, context: Value, item: Value): boolean {
    if (item.type !== 'function_call') return false;
    return isRegisteredDispatch(item) || isRegisteredTool(context.agent, item.name) || isProgrammaticTool(item.name) || isCodeTool(item.name) || isMcpTool(response.mcp, item.name) || isSearchTool(response.search_binding, item.name) || isFileSearchTool(response.file_search_binding, item.name) || isDiscoverySearch(response.discovery, item.name) || item.name === response.image_binding?.name || !!(response.discovery && discoveredMcpAlias(response.discovery, this.logicalOutput(response, item)));
  }
  private journalOutput(response: StoredResponse, raw: Value): Value[] {
    if (raw.type === 'function_call' && !isRegisteredDispatch(raw) && (isCodeTool(raw.name) || isProgrammaticTool(raw.name) || isMcpTool(response.mcp, raw.name) || isSearchTool(response.search_binding, raw.name) || isFileSearchTool(response.file_search_binding, raw.name) || isDiscoverySearch(response.discovery, raw.name) || raw.name === response.image_binding?.name)) return [];
    const logical = this.logicalOutput(response, raw);
    return logical ? [logical] : [];
  }
  private logicalOutput(response: StoredResponse, raw: Value): Value {
    if (isRegisteredDispatch(raw)) return restoreRegisteredItem(raw);
    if (raw.type === 'function_call') {
      if (isCodeTool(raw.name)) return { ...raw, type: 'code_interpreter_call' };
      if (raw.name === response.image_binding?.name) return { ...raw, type: 'image_generation_call' };
      if (isSearchTool(response.search_binding, raw.name)) return { ...raw, type: 'web_search_call' };
      if (isFileSearchTool(response.file_search_binding, raw.name)) return { ...raw, type: 'file_search_call' };
      if (isProgrammaticTool(raw.name) || isMcpTool(response.mcp, raw.name)) return cloneJson(raw);
    }
    return response.discovery ? restoreDiscoveryItem(response.discovery, raw, response.request.tool_choice) : cloneJson(raw);
  }
  private privateNativeItem(record: SessionRecord, item: Value): boolean {
    return item.type === 'function_call' && (item.name?.startsWith('__agents_') || record.pinned.tools.some((tool: Value) => tool.name === item.name));
  }
  private async persistNativePrefix(response: StoredResponse, round: number): Promise<void> {
    if (!response.native_item_context) return;
    const state = streamRound(response, round), items: Value[] = [];
    for (let ordinal = 0; state.done[String(ordinal)]; ordinal++) items.push(state.native[String(ordinal)]);
    if (!items.length) return;
    await persistNativeOutput(this.state.storage, this.record(), response.native_item_context, response.id, round, items, items.map((_item, ordinal) => canonicalNativeId(response.id, round, ordinal)));
    for (const [ordinal, raw] of items.entries()) {
      const slot = state.slots[String(ordinal)];
      if (raw.type === 'reasoning' && slot && !slot.hidden) response.output[slot.index].encrypted_content = await nativeItemToken(this.state.storage, this.env.DATA_ENCRYPTION_KEY, this.record().owner_id, slot.id);
    }
  }
  private toolBindings(response: StoredResponse): ToolBindings { return { mcp: response.mcp, search_binding: response.search_binding, code_options: response.code_options, image_binding: response.image_binding, discovery: response.discovery, file_search_binding: response.file_search_binding }; }
  private providerToolChoice(response: StoredResponse, choice: Value): Value { return lowerToolChoice(choice, this.toolBindings(response)); }
  private lowerTools(response: StoredResponse, context: Value, declarations: Value[]): Value[] { return lowerToolDefinitions(context, declarations, this.toolBindings(response)); }
  private publicTools(tools: Value[]): Value[] {
    return tools.map(tool => {
      if (tool.type !== 'mcp') return cloneJson(tool);
      const { authorization, headers, ...visible } = tool;
      return visible;
    });
  }
  private async protectTools(response: StoredResponse): Promise<void> {
    const effective = response.execution_request ?? response.request, tools = effective.tools ?? [];
    if (!tools.some((tool: Value) => tool.type === 'mcp' && (tool.authorization || tool.headers))) return;
    response.private_tools_encrypted = await seal(this.env.DATA_ENCRYPTION_KEY, `response:private-tools:${this.record().owner_id}:${response.id}`, stringifyJson(tools));
    response.request = { ...response.request, tools: this.publicTools(response.request.tools ?? []) };
    response.execution_request = { ...effective, tools: this.publicTools(tools) };
  }
  private async requestTools(response: StoredResponse): Promise<Value[]> {
    if (!response.private_tools_encrypted) return (response.execution_request ?? response.request).tools ?? [];
    return parseJson<Value[]>(await unseal(this.env.DATA_ENCRYPTION_KEY, `response:private-tools:${this.record().owner_id}:${response.id}`, response.private_tools_encrypted));
  }
  private publicMessage(message: Value): Value {
    const { _native_item, ...value } = message;
    if (!value.role && _native_item) return canonicalProviderItem(_native_item) ?? projectItems([_native_item])[0];
    copyNumberSources(message, value); return value;
  }
  private async journalPage(url: URL): Promise<Response> {
    return json(await journalPage(url, this.record().id, this.data?.journal ?? this.data?.messages ?? [], message => this.publicMessage(message)));
  }
  private requireLegacySteer(): void {
    if (this.data!.pending_client_tools?.length || this.data!.pending_general_tools?.length) throw new HttpError(409, 'client_tool_outputs_required', 'Submit outstanding function results through Responses before continuing');
    if (this.data!.archive_preparing || this.data!.archive_pending) throw new HttpError(409, 'session_closing', 'Session is being archived');
    if (this.record().status === 'closed') throw new HttpError(409, 'session_closed', 'Resume the archived session before appending messages');
  }
  private async reserveLegacySteer(response: StoredResponse, content: string): Promise<void> {
    const binding = response.conversation!, record = this.record();
    if (terminal.has(response.status) || response.execution_phase === 'finalize' || response.execution_phase === 'done' || binding.prepared || response.cancel_requested) throw new HttpError(409, 'conversation_finalizing', 'Conversation response no longer accepts input');
    if (!binding.capacity_generation) throw new HttpError(409, 'conversation_capacity_generation_missing', 'Conversation input has no active capacity envelope');
    const submission = id('steer'), item = { id: id('msg'), type: 'message', role: 'user', content: [{ type: 'input_text', text: content }] };
    try {
      await this.conversationOperation(response, 'input', { session_id: record.id, capacity_generation: binding.capacity_generation, submission_id: submission, capacity: { input_items: [item], input_provenance: {}, agent_id: record.agent_id, pin_hash: await pinnedHash(record.pinned), profile: record.runtime_profile, warmup: false } });
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
      let body: Value; try { body = parseJson(error.message); } catch { throw error; }
      if (typeof body.error?.code !== 'string') throw error;
      const { code, message, type: _type, ...extra } = body.error;
      throw new HttpError(error.status, code, message, extra);
    }
    response.input_items.push(item);
    await this.saveResponse(response);
  }
  private async appendLegacySteer(content: string, responseId: string, continuation: boolean): Promise<void> {
    const message = { role: 'user', content }, record = this.record();
    if (continuation) {
      this.data!.legacy_steer_tail ??= { response_id: id('resp'), after: responseId, messages: [] };
      this.data!.legacy_steer_tail.messages.push(message);
    } else await this.state.storage.put(`typescript.chat-steering:${responseId}:${id('input')}`, { legacy_steer_message: message });
    this.data!.pending ??= []; this.data!.pending.push(message);
    this.data!.journal ??= []; this.data!.journal.push(message);
    record.input_revision++; record.last_input_at_ms = Math.max(record.last_input_at_ms, now());
    await this.save(); await this.state.storage.setAlarm(now() + 30_000);
  }
  private async drainLegacySteer(): Promise<void> {
    const tail = this.data?.legacy_steer_tail;
    if (!tail || this.data!.run || this.record().status !== 'idle' || this.data!.pending_client_tools?.length || this.data!.pending_general_tools?.length) return;
    const request = { model: this.record().agent_id, input: tail.messages, stream: false, background: true };
    try {
      const created = await this.create({ response_id: tail.response_id, request_hash: canonical(request), request, legacy_chat: true, legacy_steer_resume: true, execution: { acceptedInputAlreadyRecorded: true } });
      await created.body?.cancel();
    } catch (error) {
      this.data!.last_error = error instanceof HttpError ? error.code : 'steering_continuation_pending';
      await this.save(); await this.state.storage.setAlarm(now() + 30_000);
    }
  }
  private async legacySteer(body: Value, traceparent?: string): Promise<Response> {
    if (this.data!.pending_client_tools?.length || this.data!.pending_general_tools?.length) this.requireLegacySteer();
    if (typeof body.content !== 'string') throw new HttpError(400, 'invalid_message', 'content must be a string');
    if (!body.content.length || encoder.encode(body.content).length > 256 * 1024) throw new HttpError(400, 'invalid_message', 'content must contain 1 to 262144 bytes');
    const request = { model: this.record().agent_id, input: body.content, stream: false, background: true };
    return this.create({ response_id: id('resp'), request_hash: canonical(request), request, legacy_chat: true, legacy_steer: body.content, legacy_steer_return: true, traceparent });
  }
  private async chat(body: Value): Promise<Response> {
    const messages = body.messages ?? (body.content ? [{ role: 'user', content: body.content }] : []);
    if (!Array.isArray(messages) || !messages.length || messages.some(message => message.role !== 'user' || typeof message.content !== 'string' || !message.content.trim())) throw new HttpError(400, 'invalid_request_error', 'Only nonempty user messages may be appended');
    const request = { model: this.record().agent_id, input: messages, stream: body.stream ?? false, background: false, ...(this.data?.response_head ? { previous_response_id: this.data.response_head } : {}) };
    const responseId = id('resp');
    const created = await this.create({ response_id: responseId, request_hash: canonical(request), request, legacy_chat: true });
    if (body.stream) return this.chatStream(created, responseId);
    await this.executions.get(responseId);
    await created.body?.cancel();
    const response = await this.response(responseId), result = this.chatOutcome(response);
    if ('error' in result) throw new HttpError(502, result.error === 'provider_http_error' ? 'provider_error' : result.error, 'Agent run failed; inspect session diagnostics');
    return json(result.completion, 200, { 'X-Agents-Run': response.run_id });
  }
  private chatJournal(): Value[] { return (this.data?.journal ?? []).map((message: Value) => this.publicMessage(message)); }
  private chatUsage(response: StoredResponse): Value {
    const usage = response.usage;
    return { prompt_tokens: usage?.input_tokens ?? 0, completion_tokens: usage?.output_tokens ?? 0, total_tokens: (usage?.input_tokens ?? 0) + (usage?.output_tokens ?? 0), cached_tokens: usage?.cached_tokens ?? 0 };
  }
  private chatOutcome(response: StoredResponse): ChatResult {
    if (response.status === 'failed' || response.status === 'cancelled') return { error: response.error?.code ?? 'response_cancelled' };
    const message = [...(response.source_messages ?? [])].reverse().find((entry: Value) => entry.role === 'assistant');
    if (!message) throw new HttpError(404, 'chat_observation_unavailable');
    const usage = this.chatUsage(response);
    return { completion: { id: response.run_id, object: 'chat.completion', created: response.completed_at ?? response.created_at, model: this.record().agent_id, choices: [{ index: 0, message: chatMessageValue(this.publicMessage(message)), finish_reason: 'stop' }], usage: { prompt_tokens:usage.prompt_tokens,completion_tokens:usage.completion_tokens,total_tokens:usage.total_tokens,prompt_tokens_details:{cached_tokens:usage.cached_tokens} } } };
  }
  private async saveChatReceipt(response: StoredResponse): Promise<ChatReceipt | undefined> {
    const previous = await readStored<ChatReceipt>(this.state.storage, `chat:terminal:${response.run_id}`);
    if (previous) return previous;
    const receipt = prepareChatReceipt({ id: response.run_id, source_begin: response.chat_source_begin, total: this.chatUsage(response) }, this.chatOutcome(response), this.chatJournal(), this.record().agent_id);
    if (receipt) await writeChatReceipt(this.state.storage, receipt);
    return receipt;
  }
  private async chatRunReceipt(req: Request): Promise<Response> {
    const url = new URL(req.url), runId = url.pathname.slice('/chat-runs/'.length), stream = chatStreamQuery(url.search ? url.search.slice(1) : null);
    if (req.method !== 'GET' || !validChatRunId(runId) || stream === undefined) throw new HttpError(400, 'invalid_chat_run', 'Use an exact Chat run ID and optional stream=true');
    const record = this.record(), hold = await reserveSessionResources(this.env, record.owner_id, record.id, `chat_read:${crypto.randomUUID()}`);
    await requireResource(this.env, hold, 'chat.observe', 'durable_object', 'wall_ms');
    const started = now();
    try {
      return await this.serialized(async () => {
        const active = this.data?.run;
        if (active?.id === runId) {
          const response = active.response_id ? await this.response(active.response_id) : undefined;
          if (!response?.legacy_chat && !(active.source_begin != null && !active.response)) throw new HttpError(404, 'chat_observation_unavailable', 'Chat run is unavailable');
          return stream ? this.chatFollowers.subscribe(runId) : json({ run_id: runId, status: 'in_progress' }, 202);
        }
        return json(await readChatReceipt(this.state.storage, runId, this.chatJournal(), active));
      });
    } finally {
      await recordResource(this.env, hold, 'chat.observe', 'durable_object', 'wall_ms', Math.max(0, now() - started));
      await finishRun(this.env, hold);
    }
  }
  private chatStream(source: Response, responseId: string): Response {
    if (!source.body) return source;
    const model = this.record().agent_id;
    const body = source.body.pipeThrough(new TextDecoderStream()).pipeThrough(new TransformStream<string, Uint8Array>({
      transform: async (chunk, controller) => {
        streamBuffer += chunk;
        let boundary: number;
        while ((boundary = streamBuffer.indexOf('\n\n')) >= 0) {
          const frame = streamBuffer.slice(0, boundary); streamBuffer = streamBuffer.slice(boundary + 2);
          const data = frame.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
          if (!data) continue;
          const event = parseJson<Value>(data);
          const response = event.response;
          if (response) createdAt = response.created_at;
          const emit = (delta: Value, finish: string | null, usage?: Value): void => controller.enqueue(encoder.encode(`data: ${stringifyJson({ id: completionId, object: 'chat.completion.chunk', created: createdAt, model, choices: [{ index: 0, delta, finish_reason: finish }], ...(usage ? { usage } : {}) })}\n\n`));
          if (event.type === 'response.created') emit({ role: 'assistant' }, null);
          if (event.type === 'response.output_text.delta') emit({ content: event.delta }, null);
          if (event.type === 'response.completed' || event.type === 'response.incomplete') {
            await this.executions.get(responseId);
            const stored = await this.response(responseId);
            controller.enqueue(encoder.encode(`data: ${stringifyJson(chatTerminalFrame(stored.run_id, this.chatOutcome(stored), model, this.chatUsage(stored)))}\n\n`));
            controller.enqueue(encoder.encode('data: [DONE]\n\n'));
          }
          if (event.type === 'response.failed' || event.type === 'response.cancelled') {
            await this.executions.get(responseId);
            const stored = await this.response(responseId);
            controller.enqueue(encoder.encode(`data: ${stringifyJson(chatTerminalFrame(stored.run_id, this.chatOutcome(stored), model, this.chatUsage(stored)))}\n\ndata: [DONE]\n\n`));
          }
        }
      },
    }));
    let streamBuffer = '', completionId = source.headers.get('X-Agents-Run') ?? '', createdAt = seconds();
    return new Response(body, { headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store, no-transform', ...(source.headers.get('X-Agents-Run') ? { 'X-Agents-Run': source.headers.get('X-Agents-Run')! } : {}) } });
  }

  async alarm(): Promise<void> {
    await this.ready();
    if (!this.data) return;
    if (this.data.legacy_steer_tail && !this.data.run) await this.drainLegacySteer();
    if (isLegacyRun(this.data.run) && this.data.run.response?.conversation && !this.data.run.response.conversation.prepared) await this.recoverLegacyProvider(this.data.run);
    const conversationReleases = this.data.conversation_releases?.length ?? 0;
    const imageHandoffs = this.data.image_handoffs?.length ?? 0;
    const conversationPending = await reconcileLegacyConversationReleases(this.env, this.state.storage, this.data);
    const attachmentsPending = await reconcileLegacyAttachmentReleases(this.env, this.state.storage, this.data);
    const imagesPending = await reconcileLegacyImageHandoffs(this.env,this.state.storage,this.data);
    const programmaticPending = await reconcileLegacyProgrammaticFinance(this.env, this.state.storage, this.data);
    if (conversationReleases !== (this.data.conversation_releases?.length ?? 0) || imageHandoffs !== (this.data.image_handoffs?.length ?? 0)) await this.save();
    const adoption = await reconcileLegacyTerminal(this.env, this.state.storage, this.data, response => this.view(response))
      ?? await reconcileLegacyChatTerminal(this.env, this.state.storage, this.data);
    const retryTerminal = conversationPending || attachmentsPending || imagesPending || programmaticPending || !!(adoption?.resource_hold_retained || adoption?.model_reservations_pending);
    if ((adoption || programmaticPending === false) && !this.data.run && this.data.last_error === 'resource_reconciliation_pending' && !retryTerminal) {
      this.data.last_error = null; await this.save();
    }
    const retainedCode = await codeAlarm({ env: this.env, owner: this.record().owner_id, sessionId: this.record().id, agent: this.record().pinned, state: this.state });
    if (this.record().status === 'closed') {
      if (retryTerminal) await this.state.storage.setAlarm(now() + 60_000);
      return;
    }
    if (this.executions.size) { await this.state.storage.setAlarm(now() + 30_000); return; }
    if (isLegacyRun(this.data.run)) {
      const migration = await migrateLegacyRun(this.env, this.record().owner_id, this.record().id, this.data.run);
      await writeStored(this.state.storage, `legacy.run.migration:${migration.runId}`, migration);
      this.data.last_error = migration.diagnostic; this.data.legacy_run_fence = legacyRunFence(migration);
      await this.save(); await this.state.storage.setAlarm(now() + 60_000); return;
    }
    if (this.data.run) {
      const response = await this.response(this.data.run.response_id).catch(() => undefined);
      if (response && terminal.has(response.status) && !response.error) this.projectResponse(response);
      if (response && !terminal.has(response.status) && this.resumable(response)) {
        await this.startExecution(response); return;
      }
      if (response && !terminal.has(response.status)) { response.status = 'failed'; response.error = { code: 'execution_interrupted', message: 'Execution was interrupted; the provider submission is retained for accounting reconciliation' }; response.completed_at = seconds(); this.event(response, { type: 'response.failed', response: this.view(response) }); if (response.reservation) await endExecution(this.env, response.reservation); await this.saveResponse(response); }
      this.data.run = null; this.record().status = 'idle'; await this.save();
    }
    const deadline = this.record().last_input_at_ms + 10 * 60 * 1000;
    if (now() < deadline) { await this.state.storage.setAlarm(retryTerminal ? Math.min(deadline, now() + 60_000) : deadline); return; }
    if (!retainedCode) if (!await codeAlarm({ env: this.env, owner: this.record().owner_id, sessionId: this.record().id, agent: this.record().pinned, state: this.state })) await this.releaseWorkspace(); this.record().status = 'closed'; await this.save();
    if (retryTerminal) await this.state.storage.setAlarm(now() + 60_000);
  }
  private async releaseWorkspace(): Promise<void> {
    const record = this.record();
    if (!record.pinned.workspace) return;
    const workspace = new WorkspaceRuntime({ env: this.env, owner: record.owner_id, sessionId: record.id, agent: record.pinned, state: this.state });
    await workspace.checkpoint(); record.workspace_snapshot = await workspace.snapshotMetadata(); await workspace.release();
  }
}
export class Session4G extends Session {}
