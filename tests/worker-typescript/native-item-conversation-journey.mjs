import assert from 'node:assert/strict';
import { createNativeSemanticsScenario } from '../worker/native-semantics-journey.mjs';

export async function runConversationNativeItemJourney(context) {
  const privateText = 'CONVERSATION_PRIVATE_REASONING', privateCipher = 'CONVERSATION_VENDOR_CIPHERTEXT';
  const reasoning = { id: 'vendor-conversation-reasoning', type: 'reasoning', summary: [{ type: 'summary_text', text: 'Portable public evidence.' }], content: [{ type: 'reasoning_text', text: privateText }], encrypted_content: privateCipher };
  const message = { id: 'vendor-conversation-answer', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Retain this evidence.', annotations: [], logprobs: [] }] };
  const verify = body => {
    const native = body.input.filter(item => item.type === 'reasoning');
    assert.equal(native.length, 1);
    assert.deepEqual(native[0], reasoning, 'Conversation provenance restores authoritative private bytes without relying on public encrypted_content');
    assert.ok(!JSON.stringify(body).includes('mnri1.'));
  };
  const scenario = await createNativeSemanticsScenario(context, 'conversation-native-provenance', [
    { output: [reasoning, message] },
    { output: [{ ...message, id: 'vendor-conversation-continuation', content: [{ type: 'output_text', text: 'Private context continued.', annotations: [], logprobs: [] }] }], check: verify },
  ]);
  const conversation = await scenario.client.conversations.create();
  const source = await scenario.invoke({ conversation: conversation.id, input: 'Create private native context.' });
  assert.equal(source.value.status, 'completed');
  const publicReasoning = source.value.output.find(item => item.type === 'reasoning');
  assert.equal(publicReasoning.encrypted_content, undefined, 'The source intentionally omits encrypted-content include');
  const listed = await scenario.client.conversations.items.list(conversation.id);
  assert.ok(listed.data.some(item => item.id === publicReasoning.id));
  assert.ok(!JSON.stringify(listed).includes(privateText));
  assert.ok(!JSON.stringify(listed).includes(privateCipher));
  scenario.state.count = body => { verify(body); return 121; };
  const counted = await scenario.client.responses.inputTokens.count({ model: scenario.agent.id, conversation: conversation.id });
  assert.equal(counted.input_tokens, 121);
  const continued = await scenario.invoke({ conversation: conversation.id, input: 'Continue using the trusted source.' });
  assert.equal(continued.value.status, 'completed');
  assert.ok(!JSON.stringify(continued.value).includes(privateText));
  assert.ok(!JSON.stringify(continued.value).includes(privateCipher));
  assert.equal(scenario.state.calls, 2);
  assert.equal(scenario.state.countCalls, 1);
  await assert.rejects(scenario.client.conversations.items.create(conversation.id, { items: [{ ...publicReasoning, created_by: source.value.id, source_session_id: source.headers.get('X-Agents-Session') }] }), error => error.status === 400);
  await scenario.client.conversations.items.create(conversation.id, { items: [{ type: 'reasoning', id: 'caller_forged_origin', summary: [], source_session_id: source.headers.get('X-Agents-Session'), response_id: source.value.id, provider_binding: 'a'.repeat(64), created_by: source.value.id }] });
  await assert.rejects(scenario.client.responses.inputTokens.count({ model: scenario.agent.id, conversation: conversation.id }), error => error.status === 400);
  assert.equal(scenario.state.calls, 2);
  assert.equal(scenario.state.countCalls, 1, 'Caller-written origin fields are not trusted provenance and cannot reach provider counting');
  return { private_conversation_continuation: true, provider_calls: 2, exact_provider_counter_calls: 1, public_metadata_cannot_grant_native_authority: true };
}
