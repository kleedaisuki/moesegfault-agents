import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import { createNativeSemanticsScenario } from './native-semantics-journey.mjs';

const capacity = 4096;
const outputBudget = 64;
const oldMarker = 'OLD-WINDOW-CONTENT';
const newMarker = 'LATEST-WINDOW-CONTENT';
const policyMarker = 'DEVELOPER-WINDOW-KEEP';
const fixedMarker = 'NATIVE-IMMUTABLE-PREFIX';
// Each turn fits by itself with the current registered catalog and runtime
// envelope; keeping both turns must still overflow the synthetic byte budget.
const oldInput = `${oldMarker}:` + 'a'.repeat(1450);
const latestInput = `${newMarker}:` + 'b'.repeat(1450);

export function windowFixtureCount(body) {
  // Synthetic endpoint contract, not a claim about a production tokenizer.
  return Buffer.byteLength(JSON.stringify({ input: body.input, tools: body.tools ?? [] }), 'utf8');
}

export function windowFixtureUsage(body) {
  const input = windowFixtureCount(body);
  return { input_tokens: input, output_tokens: 1, total_tokens: input + 1,
    input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
    output_tokens_details: { reasoning_tokens: 0 } };
}

function answer(index) {
  return { type: 'message', id: `upstream-window-${index}`, role: 'assistant', status: 'completed',
    content: [{ type: 'output_text', text: `window-answer-${index}`, annotations: [], logprobs: [] }] };
}

function mentions(body, marker) {
  return JSON.stringify(body.input).split(marker).length - 1;
}

function assertCountPreparedMatches(measurements, generation, tokens) {
  const fields = ['model', 'input', 'tools', 'tool_choice', 'parallel_tool_calls', 'text',
    'reasoning', 'truncation', 'personality'];
  const projection = Object.fromEntries(fields.filter(field => Object.hasOwn(generation, field))
    .map(field => [field, generation[field]]));
  assert.ok(measurements.some(body => isDeepStrictEqual(body, projection) && windowFixtureCount(body) === tokens),
    'The public count measures the complete same native input, tools and countable controls as generation');
}

function expectInput({ old, latest, additional }) {
  return body => {
    assert.equal(mentions(body, fixedMarker), 1, 'The protected pinned prefix appears once');
    assert.equal(mentions(body, policyMarker), 1, 'Historical developer guidance cannot be truncated');
    assert.equal(mentions(body, oldMarker), old ? 1 : 0);
    assert.equal(mentions(body, newMarker), latest ? 1 : 0);
    if (additional) assert.equal(mentions(body, additional), 1);
    assert.ok(windowFixtureCount(body) <= capacity - outputBudget,
      'The actual provider request, not only a planning copy, fits the selected input budget');
  };
}

async function allowFiveSyntheticSessions(context, owner) {
  const now = Math.floor(Date.now() / 1000);
  const subscriptions = [{ id: `synthetic-window-go-${owner}`, product_id: 'agents', plan_id: 'agents-go',
    status: 'active', current_period_start: now - 10, current_period_end: now + 3600,
    entitlements: ['agents.access', 'agents.tier.go'] }];
  await context.db.prepare("INSERT INTO subscription_snapshots(account_id,product_id,subscription_json,fetched_at,valid_until) VALUES(?,'agents',?,?,?) ON CONFLICT(account_id,product_id) DO UPDATE SET subscription_json=excluded.subscription_json,fetched_at=excluded.fetched_at,valid_until=excluded.valid_until")
    .bind(owner, JSON.stringify(subscriptions), now, now + 300).run();
}

async function assertModelLedger(scenario, responses) {
  const rows = (await scenario.db.prepare(`SELECT r.idempotency_key,r.state,CAST(l.quantity AS TEXT) AS quantity,
    CAST(l.amount_microusd AS TEXT) AS amount,l.price_version FROM usage_ledger l
    JOIN usage_reservations r ON r.id=l.reservation_id WHERE r.account_id=? AND l.resource='model'
    ORDER BY r.idempotency_key`).bind(scenario.principal.owner).all()).results;
  assert.deepEqual(rows, responses.map((response, index) => ({ idempotency_key: `completion:${response.value.id}:round:0`, state: 'settled',
    quantity: String(windowFixtureUsage(scenario.state.requests[index]).total_tokens), amount: '0', price_version: 'byok' }))
    .sort((left, right) => left.idempotency_key.localeCompare(right.idempotency_key)));
}

async function outcomeWithoutInference(scenario, body, key) {
  const before = scenario.state.calls;
  const response = await scenario.mf.dispatchFetch('https://agents.test/v1/responses', {
    method: 'POST', headers: { Authorization: `Bearer ${scenario.principal.apiKey}`,
      'Content-Type': 'application/json', 'Idempotency-Key': key },
    body: JSON.stringify({ model: scenario.agent.id, ...body }),
  });
  const value = await response.json();
  assert.ok(response.status === 400 || response.status === 200,
    `Context rejection must be a request error or an accepted failed Response, got ${response.status}`);
  if (response.status === 200) {
    assert.equal(value.status, 'failed');
    assert.equal(value.error?.code, 'server_error');
    assert.equal(value.agents_error_code, 'context_length_exceeded');
  } else {
    assert.equal(value.error?.code, 'context_length_exceeded');
  }
  assert.equal(scenario.state.calls, before, 'An oversized rejected request cannot buy model work');
  return { status: response.status, response_id: value.object === 'response' ? value.id : null };
}

export async function runNativeWindowRejectionJourney(context) {
  const scenario = await createNativeSemanticsScenario(context, 'window-rejection', []);
  scenario.state.count = windowFixtureCount;
  scenario.agent = await context.request('PATCH', `/v1/agents/${scenario.agent.id}`, {
    model: { ...scenario.agent.model, context_window: capacity, max_output_tokens: outputBudget }, compaction_percent: 99,
  }, 200, scenario.principal.apiKey);
  const oversized = 'UNFIT-LATEST-GROUP-' + 'x'.repeat(6000);
  const unfit = await outcomeWithoutInference(scenario, { input: oversized, truncation: 'auto' }, 'window-rejection-auto');
  assert.equal(scenario.state.calls, 0);
  await assertModelLedger(scenario, []);
  return { provider_calls: 0, synthetic_counter_calls: scenario.state.countRequests.length,
    unfit, model_ledger_rows: 0, external_network_calls: 0 };
}

export async function runNativeWindowCountRejectionJourney(context) {
  const scenario = await createNativeSemanticsScenario(context, 'window-count-rejection', []);
  scenario.state.count = windowFixtureCount;
  scenario.agent = await context.request('PATCH', `/v1/agents/${scenario.agent.id}`, {
    model: { ...scenario.agent.model, context_window: capacity, max_output_tokens: outputBudget }, compaction_percent: 99,
  }, 200, scenario.principal.apiKey);
  const sessions = () => context.request('GET', `/v1/agents/${scenario.agent.id}/sessions`, undefined, 200, scenario.principal.apiKey);
  assert.deepEqual((await sessions()).data, []);
  await assert.rejects(scenario.client.responses.inputTokens.count({ model: scenario.agent.id,
    input: 'UNFIT-LATEST-COUNT-GROUP-' + 'x'.repeat(6000), truncation: 'auto' }),
  error => error.status === 400 && error.code === 'context_length_exceeded');
  assert.deepEqual((await sessions()).data, [], 'A rejected read-only fit cannot admit a Session');
  assert.equal(scenario.state.calls, 0);
  assert.ok(scenario.state.countRequests.length >= 1, 'The input is rejected from actual prepared counting, not a character guess');
  await assertModelLedger(scenario, []);
  return { provider_calls: 0, synthetic_counter_calls: scenario.state.countRequests.length,
    status: 400, code: 'context_length_exceeded', no_session_admission: true, model_ledger_rows: 0,
    external_network_calls: 0, counter_kind: 'deterministic-synthetic-provider-endpoint-not-production-tokenizer' };
}

export async function runContextCapacityJourney(context) {
  const custom = 'CURRENT-RESPONSE-INSTRUCTIONS-KEEP';
  const original = 'ORIGINAL-CONTEXT-CAPACITY-INPUT';
  const summaryText = 'COMPACTED-CONTEXT-CAPACITY-GOAL';
  const capacityAtGeneration = [];
  let scenario;
  const usage = async body => {
    const escrow = await context.db.prepare(`SELECT state,remaining_bytes FROM conversation_response_capacity
      WHERE account_id=? AND conversation_id=?`).bind(scenario.principal.owner, conversation.id).first();
    assert.equal(escrow.state, 'reserved', 'Capacity is held before each paid summary/generation');
    assert.ok(escrow.remaining_bytes > 0);
    capacityAtGeneration.push(escrow.remaining_bytes);
    return windowFixtureUsage(body);
  };
  scenario = await createNativeSemanticsScenario(context, 'context-capacity', [
    { output: [{ ...answer('summary'), content: [{ type: 'output_text', text: summaryText, annotations: [], logprobs: [] }] }], usage,
      check: body => {
        assert.ok(JSON.stringify(body.input).includes(original));
        assert.equal(mentions(body, policyMarker), 1);
      } },
    { output: [answer('after-context')], usage, check: body => {
      assert.equal(mentions(body, fixedMarker), 1);
      assert.equal(mentions(body, custom), 1);
      assert.equal(mentions(body, policyMarker), 1);
      assert.equal(mentions(body, summaryText), 1);
      assert.equal(mentions(body, original), 0, 'Generation uses the compacted working view, not the original source');
    } },
  ]);
  scenario.state.count = windowFixtureCount;
  const conversation = await scenario.client.conversations.create();
  const result = await scenario.invoke({ conversation: conversation.id, instructions: custom,
    context_management: [{ type: 'compaction', compact_threshold: 1 }],
    input: [{ role: 'developer', content: policyMarker }, { role: 'user', content: original }], stream: true });
  const wire = await result.text();
  const events = wire.split(/\r?\n/).filter(line => line.startsWith('data:'))
    .map(line => line.slice(5).trim()).filter(line => line && line !== '[DONE]').map(line => JSON.parse(line));
  if (scenario.state.failure) throw scenario.state.failure;
  const response = events.find(event => event.type === 'response.completed')?.response;
  assert.ok(response, JSON.stringify(events.at(-1)));
  assert.equal(scenario.state.calls, 2, 'Exactly one summary and one generation, no replay');
  const compacted = response.output.find(item => item.type === 'compaction');
  assert.ok(compacted?.encrypted_content.startsWith('mcmp1.'));
  for (const type of ['response.output_item.added', 'response.output_item.done']) {
    assert.equal(events.filter(event => event.type === type && event.item.id === compacted.id).length, 1);
  }
  const escrow = await context.db.prepare(`SELECT state,remaining_bytes FROM conversation_response_capacity
    WHERE account_id=? AND conversation_id=?`).bind(scenario.principal.owner, conversation.id).first();
  assert.deepEqual(escrow, { state: 'converted', remaining_bytes: 0 });
  const counters = () => context.db.prepare('SELECT reserved_bytes,retained_bytes FROM conversation_capacity_accounts WHERE account_id=?')
    .bind(scenario.principal.owner).first();
  const retained = await counters();
  assert.equal(retained.reserved_bytes, 0);
  assert.ok(retained.retained_bytes > 4096 && retained.retained_bytes < capacityAtGeneration[0],
    'Only actual published bytes remain; unused pre-generation envelope is refunded');
  const items = (await scenario.client.conversations.items.list(conversation.id, { order: 'asc' })).data;
  assert.ok(items.some(item => JSON.stringify(item).includes(original)));
  const savedResponse = await scenario.read(response.id);
  const savedInput = (await scenario.client.responses.inputItems.list(response.id)).data;
  await scenario.client.conversations.delete(conversation.id);
  assert.deepEqual((await scenario.client.conversations.items.list(conversation.id, { order: 'asc' })).data, items,
    'Standard metadata DELETE preserves items');
  assert.deepEqual(await counters(), retained, 'Metadata deletion is not a capacity refund');
  const purge = () => context.mf.dispatchFetch('https://agents.test/v1/conversations/' + conversation.id + '/purge', {
    method: 'POST', headers: { Authorization: 'Bearer ' + scenario.principal.apiKey },
  });
  assert.equal((await purge()).status, 200);
  const purged = await counters();
  assert.equal(purged.reserved_bytes, 0);
  assert.ok(purged.retained_bytes >= 4096 && purged.retained_bytes < retained.retained_bytes);
  await assert.rejects(scenario.client.conversations.items.list(conversation.id), error => error.status === 404);
  const sessionId = result.headers.get('x-agents-session');
  if (context.restart) { await context.restart(); scenario.db = context.db; }
  else await context.mf.unsafeEvictDurableObject('', 'Session', { name: `${scenario.principal.owner}:${sessionId}` });
  assert.deepEqual(await scenario.read(response.id), savedResponse, 'Conversation purge cannot invalidate independently retained Responses');
  assert.deepEqual((await scenario.client.responses.inputItems.list(response.id)).data, savedInput);
  await scenario.client.responses.inputTokens.count({ model: scenario.agent.id, previous_response_id: response.id, input: 'POST-PURGE-READ-ONLY-COUNT' });
  assert.equal(scenario.state.calls, 2, 'Cold historical count cannot buy another model call');
  assert.equal((await purge()).status, 200);
  assert.deepEqual(await counters(), purged);
  const ledger = (await context.db.prepare(`SELECT r.state,CAST(l.quantity AS TEXT) AS quantity,l.price_version
    FROM usage_ledger l JOIN usage_reservations r ON r.id=l.reservation_id
    WHERE r.account_id=? AND l.resource='model' ORDER BY r.idempotency_key`).bind(scenario.principal.owner).all()).results;
  assert.equal(ledger.length, 2);
  assert.ok(ledger.every(row => row.state === 'settled' && row.price_version === 'byok' && Number(row.quantity) > 0));
  return { provider_calls: 2, capacity_held_before_both_calls: true, actual_conversion_and_unused_release: true,
    protected_server_custom_developer_instructions: true, compaction_item_streamed_once: true,
    metadata_delete_preserves_items: true, explicit_purge_removes_bodies: true, cold_response_survives_purge: true,
    model_ledger_rows: ledger.length, external_network_calls: 0 };
}

export async function runConversationWindowCountJourney(context) {
  const scenario = await createNativeSemanticsScenario(context, 'conversation-window-count', [{
    output: [answer('conversation-count')], usage: windowFixtureUsage,
    check: expectInput({ old: false, latest: true }),
  }]);
  scenario.state.count = windowFixtureCount;
  scenario.agent = await context.request('PATCH', `/v1/agents/${scenario.agent.id}`, {
    model: { ...scenario.agent.model, context_window: capacity, max_output_tokens: outputBudget }, compaction_percent: 99,
  }, 200, scenario.principal.apiKey);
  const conversation = await scenario.client.conversations.create();
  const source = await scenario.invoke({ conversation: conversation.id, truncation: 'auto', input: [
    { role: 'developer', content: policyMarker }, { role: 'user', content: oldInput }, { role: 'user', content: latestInput },
  ] }, 200, 'conversation-window-count-source');
  assert.equal(source.value.status, 'completed');
  assert.equal(scenario.state.calls, 1);
  const sessionId = source.headers.get('x-agents-session');
  const before = await context.request('GET', `/v1/sessions/${sessionId}`, undefined, 200, scenario.principal.apiKey);
  const countBody = { conversation: conversation.id, input: 'READ-ONLY-CONVERSATION-ADDITION' };
  await scenario.client.responses.inputTokens.count(countBody);
  let measured = scenario.state.countRequests.at(-1);
  assert.equal(mentions(measured, oldMarker), 0, 'Conversation counting uses the published native window');
  assert.equal(mentions(measured, newMarker), 1);
  assert.equal(mentions(measured, policyMarker), 1);
  assert.equal(mentions(measured, fixedMarker), 1);
  const after = await context.request('GET', `/v1/sessions/${sessionId}`, undefined, 200, scenario.principal.apiKey);
  assert.equal(after.input_revision, before.input_revision);
  assert.equal(after.last_input_at_ms, before.last_input_at_ms);
  assert.deepEqual(after.messages, before.messages);
  // A new non-Conversation warmup moves the Session head without model work.
  // The Conversation's published predecessor must still select its older ref.
  const upgrade = await context.mf.dispatchFetch('https://agents.test/v1/responses', {
    headers: { Upgrade: 'websocket', Connection: 'Upgrade', Authorization: `Bearer ${scenario.principal.apiKey}` },
  });
  assert.equal(upgrade.status, 101);
  const socket = upgrade.webSocket;
  assert.ok(socket);
  try {
    const terminal = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('new sibling warmup did not finish')), 10000);
      socket.addEventListener('message', message => {
        const event = JSON.parse(message.data);
        if (event.type === 'response.completed' || event.type === 'error') { clearTimeout(timer); resolve(event); }
      });
    });
    socket.accept();
    socket.send(JSON.stringify({ type: 'response.create', model: scenario.agent.id, previous_response_id: source.value.id,
      input: 'SIBLING-HEAD-MUST-NOT-LEAK', generate: false }));
    const event = await terminal;
    assert.equal(event.type, 'response.completed', JSON.stringify(event));
  } finally { socket.close(1000); }
  await context.mf.unsafeEvictDurableObject('', 'Session', { name: `${scenario.principal.owner}:${sessionId}` });
  await scenario.client.responses.inputTokens.count(countBody);
  measured = scenario.state.countRequests.at(-1);
  assert.equal(mentions(measured, oldMarker), 0);
  assert.equal(mentions(measured, newMarker), 1);
  assert.equal(mentions(measured, 'SIBLING-HEAD-MUST-NOT-LEAK'), 0, 'Never select the current Session head instead of the published Response');
  await scenario.client.conversations.update(conversation.id, { metadata: { label: 'metadata-only' } });
  await scenario.client.responses.inputTokens.count(countBody);
  assert.equal(mentions(scenario.state.countRequests.at(-1), oldMarker), 0);
  await scenario.client.conversations.items.create(conversation.id, { items: [{ role: 'user', content: 'EXTERNAL-CONTENT-EDIT' }] });
  const beforeInvalid = scenario.state.countRequests.length;
  await assert.rejects(scenario.client.responses.inputTokens.count(countBody), error => error.status === 400);
  assert.equal(scenario.state.countRequests.length, beforeInvalid, 'A missing authorized model cannot dispatch a guessed count');
  await scenario.client.responses.inputTokens.count({ ...countBody, model: scenario.agent.id });
  assert.equal(mentions(scenario.state.countRequests.at(-1), 'EXTERNAL-CONTENT-EDIT'), 1);
  assert.equal(scenario.state.calls, 1, 'Only the genuinely new source generation executes; every later operation is read-only or warmup');
  return { provider_calls: 1, warmup_generations: 0, conversation_omitted_model_from_owned_predecessor: true,
    immutable_native_window_selected: true, later_session_head_excluded: true, metadata_preserves_anchor: true,
    external_item_edit_invalidates_anchor: true, count_preserves_source_and_user_clock: true, external_network_calls: 0 };
}

export async function runConversationCapacityRejectionJourney(context) {
  const scenario = await createNativeSemanticsScenario(context, 'capacity-rejection', []);
  scenario.state.count = windowFixtureCount;
  const conversation = await scenario.client.conversations.create();
  const before = await context.db.prepare('SELECT retained_bytes FROM conversation_capacity_accounts WHERE account_id=?')
    .bind(scenario.principal.owner).first();
  // Declared synthetic retained history exercises actual conditional SQL and
  // the public rejection boundary without writing 256 MiB or calling a model.
  const occupied = 256 * 1024 * 1024 - before.retained_bytes - 32768;
  await context.db.prepare(`INSERT INTO conversation_capacity_objects(account_id,conversation_id,object_id,digest,bytes,state,updated_at_ms)
    VALUES(?, 'fixture-existing-history', 'retained', ?, ?, 'reserved', 0)`)
    .bind(scenario.principal.owner, 'a'.repeat(64), occupied).run();
  await context.db.prepare(`UPDATE conversation_capacity_objects SET state='retained'
    WHERE account_id=? AND conversation_id='fixture-existing-history'`).bind(scenario.principal.owner).run();
  const request = { conversation: conversation.id, input: 'MUST-REJECT-BEFORE-ANY-MODEL-WORK' };
  const rejected = await scenario.invoke(request, 409, 'capacity-rejected-before-admission');
  assert.equal(rejected.value.error.code, 'conversation_capacity_exceeded');
  assert.equal(rejected.headers.get('x-agents-conversation-writer-released'), 'true');
  const responseId = rejected.headers.get('x-agents-response');
  assert.ok(responseId?.startsWith('resp_'));
  const funding = await context.db.prepare('SELECT state FROM usage_reservations WHERE account_id=? AND id=?')
    .bind(scenario.principal.owner, 'conv-response:' + responseId).first();
  assert.equal(funding.state, 'settled', 'Known rejected admission closes its resource cleanup hold after actual measurements');
  const retry = await scenario.invoke(request, 409, 'capacity-rejected-before-admission');
  assert.equal(retry.value.error.code, 'conversation_request_closed', 'A closed rejected identity cannot reopen a writer');
  await scenario.client.conversations.delete(conversation.id);
  const purged = await context.mf.dispatchFetch('https://agents.test/v1/conversations/' + conversation.id + '/purge', {
    method: 'POST', headers: { Authorization: 'Bearer ' + scenario.principal.apiKey },
  });
  assert.equal(purged.status, 200, 'A known rejected writer must not strand delete/purge behind a pending TTL');
  const escrow = (await context.db.prepare(`SELECT state,remaining_bytes FROM conversation_response_capacity
    WHERE account_id=? AND conversation_id=?`).bind(scenario.principal.owner, conversation.id).all()).results;
  assert.ok(escrow.every(row => row.state === 'released' && row.remaining_bytes === 0));
  assert.equal((await context.db.prepare(`SELECT COUNT(*) AS n FROM usage_ledger l JOIN usage_reservations r ON r.id=l.reservation_id
    WHERE r.account_id=? AND l.resource='model'`).bind(scenario.principal.owner).first()).n, 0);
  assert.equal(scenario.state.calls, 0);
  assert.equal(scenario.state.countRequests.length, 0, 'Capacity rejection precedes even native model preparation');
  return { provider_calls: 0, counter_calls: 0, declared_synthetic_preexisting_history_bytes: occupied,
    pending_writer_reclaimed_immediately: true, known_resource_cleanup_hold_settled: true,
    rejected_identity_fenced: true, metadata_delete_and_explicit_purge_without_TTL_wait: true, external_network_calls: 0 };
}

export async function runNativeWindowJourney(context) {
  const checks = [expectInput({ old: true, latest: false }), expectInput({ old: false, latest: true }),
    expectInput({ old: false, latest: true, additional: 'SAME-HEAD-SHORT-INPUT' }),
    expectInput({ old: true, latest: false, additional: 'ORIGINAL-HISTORICAL-FORK' }),
    expectInput({ old: false, latest: true, additional: 'TRUNCATED-HISTORICAL-FORK' })];
  const actions = checks.map((check, index) => ({ check, output: [answer(index)], usage: windowFixtureUsage }));
  const scenario = await createNativeSemanticsScenario(context, 'window', actions);
  scenario.state.count = windowFixtureCount;
  await allowFiveSyntheticSessions(context, scenario.principal.owner);
  scenario.agent = await context.request('PATCH', `/v1/agents/${scenario.agent.id}`, {
    model: { ...scenario.agent.model, context_window: capacity, max_output_tokens: outputBudget }, compaction_percent: 99,
  }, 200, scenario.principal.apiKey);
  const invoke = (body, key) => scenario.invoke({ ...body }, 200, key);
  const source = await invoke({ truncation: 'auto', input: [
    { role: 'developer', content: policyMarker }, { role: 'user', content: oldInput },
  ] }, 'native-window-original');
  assert.equal(source.value.status, 'completed');
  const original = await scenario.read(source.value.id);
  const originalItems = (await scenario.client.responses.inputItems.list(source.value.id)).data;
  const sessionId = source.headers.get('x-agents-session');
  const before = await context.request('GET', `/v1/sessions/${sessionId}`, undefined, 200, scenario.principal.apiKey);
  assert.ok(Number.isSafeInteger(before.last_input_at_ms));
  assert.ok(Number.isSafeInteger(before.input_revision));
  const continuedBody = { previous_response_id: source.value.id, truncation: 'auto', input: latestInput };
  const callsBeforeCount = scenario.state.calls;
  const countsBeforeCount = scenario.state.countRequests.length;
  const counted = await scenario.client.responses.inputTokens.count({ model: scenario.agent.id,
    previous_response_id: source.value.id, truncation: 'auto', input: latestInput });
  const publicMeasurements = scenario.state.countRequests.slice(countsBeforeCount);
  const afterCount = await context.request('GET', `/v1/sessions/${sessionId}`, undefined, 200, scenario.principal.apiKey);
  assert.equal(scenario.state.calls, callsBeforeCount, 'Input counting must not perform inference');
  assert.deepEqual(afterCount.messages, before.messages, 'Count-only truncation must not alter source or active state');
  assert.equal(afterCount.input_revision, before.input_revision);
  assert.equal(afterCount.last_input_at_ms, before.last_input_at_ms);
  const continued = await invoke(continuedBody, 'native-window-continued');
  assert.equal(continued.value.status, 'completed');
  assert.equal(continued.headers.get('x-agents-session'), sessionId);
  assert.equal(continued.value.truncation, 'auto', 'Public policy is not rewritten to the private upstream control');
  assert.equal(scenario.state.requests[1].truncation, 'disabled', 'The provider receives the already selected window');
  const reported = continued.value.usage ?? continued.value.agents_usage;
  assert.equal(reported.input_tokens, counted.input_tokens,
    'Public count and actual generation use the same fitted native context');
  assert.equal(reported.input_tokens, windowFixtureCount(scenario.state.requests[1]));
  assertCountPreparedMatches(publicMeasurements, scenario.state.requests[1], counted.input_tokens);
  assert.deepEqual(await scenario.read(source.value.id), original, 'Truncation cannot rewrite the old canonical Response');
  assert.deepEqual((await scenario.client.responses.inputItems.list(source.value.id)).data, originalItems);
  const after = await context.request('GET', `/v1/sessions/${sessionId}`, undefined, 200, scenario.principal.apiKey);
  assert.deepEqual(after.messages.slice(0, before.messages.length), before.messages,
    'The immutable source journal is retained even when old model context is dropped');
  assert.ok(JSON.stringify(after.messages).includes(oldMarker));
  const sameHead = await invoke({ previous_response_id: continued.value.id, input: 'SAME-HEAD-SHORT-INPUT' }, 'native-window-head');
  assert.equal(sameHead.value.status, 'completed');
  if (context.restart) {
    await context.restart();
    scenario.db = context.db;
    assert.deepEqual(await scenario.read(source.value.id), original, 'Cold reload preserves the immutable predecessor before forking');
  } else {
    await context.mf.unsafeEvictDurableObject('', 'Session', { name: `${scenario.principal.owner}:${sessionId}` });
  }
  const firstFork = await invoke({ previous_response_id: source.value.id, input: 'ORIGINAL-HISTORICAL-FORK' }, 'native-window-old-fork');
  assert.equal(firstFork.value.status, 'completed');
  const secondFork = await invoke({ previous_response_id: continued.value.id, input: 'TRUNCATED-HISTORICAL-FORK' }, 'native-window-cut-fork');
  assert.equal(secondFork.value.status, 'completed', 'A truncated fork must not recover the old full-source legacy estimate');
  assert.notEqual(firstFork.headers.get('x-agents-session'), secondFork.headers.get('x-agents-session'));
  assert.deepEqual(await scenario.read(source.value.id), original);
  const retry = await invoke({ previous_response_id: continued.value.id, input: 'TRUNCATED-HISTORICAL-FORK' }, 'native-window-cut-fork');
  assert.deepEqual(retry.value, secondFork.value);
  const oversized = 'UNFIT-LATEST-GROUP-' + 'x'.repeat(6000);
  const disabled = await outcomeWithoutInference(scenario, { previous_response_id: secondFork.value.id,
    input: oversized, truncation: 'disabled' }, 'native-window-disabled');
  const unfit = await outcomeWithoutInference(scenario, { previous_response_id: secondFork.value.id, input: oversized,
    truncation: 'auto' }, 'native-window-unfit');
  assert.equal(scenario.state.calls, actions.length, 'Only the five planned generations execute; no summary or retry replay');
  await assertModelLedger(scenario, [source, continued, sameHead, firstFork, secondFork]);
  return { provider_calls: actions.length, synthetic_counter_calls: scenario.state.countRequests.length,
    source_preserved: true, protected_prefix_and_developer_preserved: true, counter_matches_generation: true,
    default_continuation_and_historical_forks_match_native_view: true, disabled, unfit,
    external_network_calls: 0, counter_kind: 'deterministic-synthetic-provider-endpoint-not-production-tokenizer' };
}

export async function runNativeWindowToolsJourney(context) {
  const callId = 'window-client-call';
  const call = { type: 'function_call', id: 'upstream-window-call', call_id: callId,
    name: 'window_echo', arguments: '{}', status: 'completed' };
  const tools = [{ type: 'function', name: 'window_echo', strict: true,
    parameters: { type: 'object', properties: {}, required: [], additionalProperties: false } }];
  const closure = body => {
    expectInput({ old: false, latest: true })(body);
    assert.equal(body.input.filter(item => item.call_id === callId).length, 0,
      'Dropping the oldest closed group removes both its call and result');
  };
  const historical = body => {
    expectInput({ old: true, latest: false, additional: 'TOOL-HISTORICAL-FORK' })(body);
    const pair = body.input.filter(item => item.call_id === callId);
    assert.deepEqual(pair.map(item => item.type), ['function_call', 'function_call_output']);
    assert.equal(pair[1].output, 'historical-result');
  };
  const scenario = await createNativeSemanticsScenario(context, 'window-tools', [
    { output: [call], usage: windowFixtureUsage, check: expectInput({ old: true, latest: false }) },
    { output: [answer('tools-cut')], usage: windowFixtureUsage, check: closure },
    { output: [answer('tools-fork')], usage: windowFixtureUsage, check: historical },
  ]);
  scenario.state.count = windowFixtureCount;
  scenario.agent = await context.request('PATCH', `/v1/agents/${scenario.agent.id}`, {
    model: { ...scenario.agent.model, context_window: capacity, max_output_tokens: outputBudget }, compaction_percent: 99,
  }, 200, scenario.principal.apiKey);
  const invoke = (body, key) => scenario.invoke({ tools, ...body }, 200, key);
  const parent = await invoke({ input: [{ role: 'developer', content: policyMarker },
    { role: 'user', content: oldInput }], truncation: 'auto' }, 'window-tools-parent');
  assert.equal(parent.value.status, 'completed');
  assert.deepEqual(parent.value.output.map(item => item.type), ['function_call']);
  const snapshot = await scenario.read(parent.value.id);
  const output = value => ({ type: 'function_call_output', call_id: callId, output: value });
  const continuedBody = { previous_response_id: parent.value.id, truncation: 'auto',
    input: [output('current-result'), { role: 'user', content: latestInput }] };
  const countsBeforeCount = scenario.state.countRequests.length;
  const count = await scenario.client.responses.inputTokens.count({ model: scenario.agent.id, tools, ...continuedBody });
  const publicMeasurements = scenario.state.countRequests.slice(countsBeforeCount);
  const continued = await invoke(continuedBody, 'window-tools-continued');
  assert.equal(continued.value.status, 'completed');
  assert.equal((continued.value.usage ?? continued.value.agents_usage).input_tokens, count.input_tokens);
  assertCountPreparedMatches(publicMeasurements, scenario.state.requests[1], count.input_tokens);
  const fork = await invoke({ previous_response_id: parent.value.id,
    input: [output('historical-result'), { role: 'user', content: 'TOOL-HISTORICAL-FORK' }] }, 'window-tools-fork');
  assert.equal(fork.value.status, 'completed');
  assert.notEqual(fork.headers.get('x-agents-session'), continued.headers.get('x-agents-session'));
  assert.deepEqual(await scenario.read(parent.value.id), snapshot,
    'The original outstanding-call boundary remains immutable after a dropping continuation');
  const retry = await invoke({ previous_response_id: parent.value.id,
    input: [output('historical-result'), { role: 'user', content: 'TOOL-HISTORICAL-FORK' }] }, 'window-tools-fork');
  assert.deepEqual(retry.value, fork.value);
  assert.equal(scenario.state.calls, 3);
  await assertModelLedger(scenario, [parent, continued, fork]);
  return { provider_calls: 3, synthetic_counter_calls: scenario.state.countRequests.length,
    closed_group_dropped_atomically: true, historical_pending_group_restored_once: true,
    counter_matches_generation: true, external_network_calls: 0 };
}
