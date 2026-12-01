// Ported from DeepSeek recipe 935817c66f5d6e64838f419692545f06787e485f (MIT; assets/deepseek/LICENSE-RECIPE).
import { numberSource, parseJson } from '../json.js';
import { convert, profile, type Conversation, type Message, type RecordValue, type Tool, type Call } from './convert.js';
import { Prompt, spaced } from './prompt.js';
import { TOOL_INSTRUCTIONS, REASONING_EFFORT_HIGH, REASONING_EFFORT_MAX } from './templates.js';
function toolSchema(tool: Tool): RecordValue { return {name:tool.name,description:tool.description ?? '',parameters:tool.parameters}; }
function toolPrompt(tools: Tool[], v41: boolean): Prompt {
  const names = v41 ? [' calls',' invoke',' parameter'] : ['tool_calls','invoke','parameter'];
  const template = TOOL_INSTRUCTIONS.replaceAll('{dsml}', '｜DSML｜').replaceAll('{thinking_start}','<think>').replaceAll('{thinking_end}','</think>').replaceAll('{tool_calls_block_name}',names[0]).replaceAll('{tool_call_tag_name}',names[1]).replaceAll('{tool_parameter_tag_name}',names[2]);
  const prompt = new Prompt().template(template);
  prompt.plain(tools.filter(tool => !tool.defer_loading).map(tool => spaced(toolSchema(tool),v41)).join('\n'));
  return prompt.plain('\n\nYou MUST strictly follow the above defined tool name and parameter schemas to invoke tool calls.\n');
}
function toolCalls(calls: Call[], v41: boolean): Prompt {
  const prompt = new Prompt(), names = v41 ? [' calls',' invoke',' parameter'] : ['tool_calls','invoke','parameter'];
  prompt.template(`\n\n<｜DSML｜${names[0]}>\n`);
  for (let i = 0; i < calls.length; i++) {
    const call = calls[i];
    if (v41 && i) prompt.plain('\n');
    prompt.template(`<｜DSML｜${names[1]} name="`).plain(call.name).plain('">\n');
    let argumentsValue: RecordValue;
    try { const value = parseJson<RecordValue>(call.arguments); argumentsValue = value && typeof value === 'object' && !Array.isArray(value) ? value : {arguments:call.arguments}; }
    catch { argumentsValue = {arguments:call.arguments}; }
    const keys = Object.keys(argumentsValue);
    for (let j = 0; j < keys.length; j++) {
      const key = keys[j], value = argumentsValue[key];
      if (v41 && j) prompt.plain('\n');
      prompt.template(`<｜DSML｜${names[2]} name="`).plain(key).plain(`" string="${typeof value === 'string'}">`);
      prompt.plain(typeof value === 'string' ? value : spaced(value,v41,numberSource(argumentsValue,key))).template(`</｜DSML｜${names[2]}>`);
      if (!v41) prompt.plain('\n');
    }
    if (v41) prompt.plain('\n');
    prompt.template(`</｜DSML｜${names[1]}>`);
    if (!v41) prompt.plain('\n');
  }
  if (v41) prompt.plain('\n');
  return prompt.template(`</｜DSML｜${names[0]}>`);
}
function normalized(conversation: Conversation, v41: boolean): Message[] {
  const messages: Message[] = [], systems: Message[] = [];
  for (const message of conversation.messages) {
    if (!v41 && message.role === 'system') { if (!message.content.empty()) systems.push(message); continue; }
    const previous = messages.at(-1);
    if (message.role === 'user' && previous?.role === 'user') {
      if (v41 || !message.content.empty()) { if (v41 || !previous.content.empty()) previous.content.plain('\n\n'); previous.content.append(message.content); }
    } else messages.push(message);
  }
  return [...systems,...messages];
}
export function renderDeepSeek(model: string, body: RecordValue): {prompt: Prompt; images: Conversation['images']} {
  const conversation = convert(model, body), v41 = profile(model) === 'v41', messages = normalized(conversation,v41), hasTools = conversation.tools.length > 0;
  const {thinking, effort, required, format} = conversation;
  if (v41 && (hasTools || format)) {
    if (messages[0]?.role !== 'system') messages.unshift({role:'system',content:new Prompt()});
    if (hasTools) messages[0].content.plain('\n\n').append(toolPrompt(conversation.tools,true));
    if (format) messages[0].content.plain(`\n\n## Response Format:\n\nYou MUST strictly adhere to the following schema to reply:\n${spaced(format)}`);
  }
  if (!v41 && (hasTools || format)) {
    let index = messages.findIndex(message => message.role !== 'system'); if (index < 0) index = messages.length;
    if (!index) {messages.unshift({role:'system',content:new Prompt()});index++;}
    if (hasTools) messages.splice(index++,0,{role:'system',content:toolPrompt(conversation.tools,false)});
    if (format) messages.splice(index,0,{role:'system',content:new Prompt().plain(format.type === 'json_object' ? 'You are a helpful assistant designed to output JSON.\n## Response Format:\n\nReply with JSON object ONLY.' : `## Response Format:\n\nYou MUST strictly adhere to the following schema to reply:\n${spaced(format,false)}`)});
  }
  const prompt = new Prompt().special('<｜begin▁of▁sentence｜>');
  if (!v41 && thinking) prompt.plain(['low','minimal'].includes(effort) ? '' : ['max','ultra'].includes(effort) ? REASONING_EFFORT_MAX : REASONING_EFFORT_HIGH);
  let hasSystem = false;
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i], previous = messages[i-1];
    if (v41 && i === 0) {
      if (thinking || message.role === 'system') prompt.special('<｜System｜>');
      if (thinking) prompt.plain(`Reasoning Effort: ${['low','minimal'].includes(effort) ? '50' : ['max','ultra'].includes(effort) ? '100' : '75'} (range 1-100, the higher the value, the more thorough the reasoning)\n\n`);
    }
    if (message.role === 'system') {
      if (v41 && i > 0) prompt.special('<｜System｜>');
      if (!v41 && hasSystem) prompt.plain('\n\n');
      prompt.append(message.content);hasSystem=true;
      if (v41 && message.tools?.length) prompt.plain(`\n\n### Updated Tool Schemas\n\n${message.tools.map(tool => spaced(toolSchema(tool))).join('\n')}`);
      continue;
    }
    if (message.role === 'user' || message.role === 'tool') {
      if (previous?.role === 'tool' || previous?.role === 'user' && (v41 || message.role === 'user')) prompt.plain('\n\n');
      else prompt.special('<｜User｜>');
      if (message.role === 'tool') prompt.plain('<tool_result>').append(message.content).plain('</tool_result>');
      else prompt.append(message.content);
      continue;
    }
    prompt.special('<｜Assistant｜>');
    if (v41) {
      const renderReasoning = thinking && i > 0 && (hasTools || message.prefix);
      prompt.special(renderReasoning ? '<think>' : '</think>');
      if (renderReasoning) { prompt.assistant(message.reasoning ?? ''); if (!(message.prefix && message.content.empty() && !message.calls?.length)) prompt.special('</think>'); }
    } else {
      if (message.reasoning !== undefined && (message.prefix || hasTools)) prompt.special('<think>').assistant(message.reasoning);
      if (!thinking || !message.prefix || !message.content.empty()) prompt.special('</think>');
    }
    prompt.assistant(message.content.text());
    if (message.calls?.length) prompt.append(toolCalls(message.calls,v41));
    if (!message.prefix) prompt.special('<｜end▁of▁sentence｜>');
  }
  if (!messages.at(-1)?.prefix) prompt.special('<｜Assistant｜>').special(thinking ? '<think>' : '</think>');
  if (required && hasTools) prompt.template(`\n\n<｜DSML｜${v41 ? ' calls' : 'tool_calls'}>\n`);
  return {prompt,images:conversation.images};
}
