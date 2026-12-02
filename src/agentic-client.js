import WebSocket from 'ws';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { SteeringState } from './steering.js';

export class AgenticError extends Error {
  constructor(message, code = '') {
    super(message);
    this.name = 'AgenticError';
    this.code = code;
  }
}

function contextLimitError(error) {
  if (error?.code === 'context_length_exceeded' || /maximum context length|context[_ ](?:length|window)[_ ](?:exceeded|limit)|prompt (?:is )?too long/i.test(error?.message || '')) {
    return new AgenticError('The conversation and retrieved results exceeded the model’s context limit. Ask for a narrower query or start a new Slack thread.', 'context_length_exceeded');
  }
  return null;
}

export function atomicJSON(file, value) {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, JSON.stringify(value, null, 2), { mode: 0o600 });
    renameSync(temp, file);
  } finally {
    rmSync(temp, { force: true });
  }
}

export function readJSON(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    throw new AgenticError('Saved state could not be read. Ask an admin to inspect the state directory.');
  }
}

export function scopeKey(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 24);
}

// Only these gateway-owned tools are currently exposed. No local command execution.
export function gatewayTools(names = '', domains = [], vectorStoreIds = []) {
  const requested = [...new Set(names.split(',').map(x => x.trim()).filter(Boolean))];
  for (const name of requested) {
    if (!['web_search', 'code_interpreter', 'file_search'].includes(name)) throw new AgenticError(`Unsupported agent tool: ${name}. Supported: web_search, code_interpreter, file_search.`);
  }
  if (requested.includes('file_search') && (!Array.isArray(vectorStoreIds) || !vectorStoreIds.length ||
      vectorStoreIds.some(id => typeof id !== 'string' || !/^[\w-]{1,128}$/.test(id)))) {
    throw new AgenticError('File search needs configured vectorStoreIds for your role. Ask an admin to add a knowledge base.');
  }
  return requested.map(type => {
    if (type === 'code_interpreter') return { type, container: { type: 'auto' } };
    if (type === 'file_search') return { type, vector_store_ids: [...new Set(vectorStoreIds)], max_num_results: 5 };
    return { type, ...(domains.length ? { filters: { allowed_domains: domains } } : {}) };
  });
}

export function outputText(response) {
  const parts = (response.output || [])
    .filter(item => item.type === 'message' && item.role === 'assistant' && item.phase !== 'commentary'
      && (!item.agent || item.agent.agent_name === '/root'))
    .flatMap(item => item.content || []);
  let text = parts.map(part => part.type === 'output_text' ? part.text : part.type === 'refusal' ? part.refusal : '').filter(Boolean).join('\n');
  const citations = new Map();
  const files = new Map();
  for (const part of parts) {
    for (const a of part.annotations || []) {
      if (a.type === 'url_citation' && /^https?:\/\//i.test(a.url)) citations.set(a.url, a.title || a.url);
      if (a.type === 'file_citation' && typeof a.filename === 'string' && typeof a.file_id === 'string') files.set(a.file_id, a.filename.replace(/[\r\n<>`]/g, ' '));
    }
  }
  const missing = [...citations].filter(([url]) => !text.includes(url));
  for (const [id, filename] of files) text = text.split(`【${id}】`).join(`(${filename})`);
  return text + (missing.length ? '\n\nSources:\n' + missing.map(([url, title]) => `- [${title.replace(/[\[\]\n]/g, ' ')}](${url.replace(/\)/g, '%29')})`).join('\n') : '')
    + (files.size ? '\n\nFile sources: ' + [...new Set(files.values())].join(', ') : '');
}

export function validateResponse(response, allowedFunctions = []) {
  if (!response || response.status !== 'completed' || typeof response.id !== 'string') {
    throw new AgenticError('The gateway did not complete the response.', response?.status);
  }
  if (!Array.isArray(response.output)) throw new AgenticError('The gateway returned an invalid output.');
  const pending = response.output.find(item => ['function_call', 'custom_tool_call', 'shell_call', 'local_shell_call', 'mcp_approval_request'].includes(item.type)
    && !(item.type === 'function_call' && allowedFunctions.includes(item.name) && typeof item.call_id === 'string'));
  if (pending) throw new AgenticError(`The gateway requested an unsupported client tool (${pending.type}).`);
  const failed = response.output.find(item => item.type === 'web_search_call' && item.status === 'failed');
  if (failed) throw new AgenticError('Web search failed. Check the gateway search provider configuration.', 'web_search_failed');
  if (response.output.some(item => item.type === 'file_search_call' && ['failed', 'incomplete'].includes(item.status))) {
    throw new AgenticError('File search did not complete. Check the configured vector stores.', 'file_search_failed');
  }
  const codeCalls = response.output.filter(item => item.type === 'code_interpreter_call');
  if (codeCalls.length && !codeCalls.some(item => item.status === 'completed')) {
    throw new AgenticError('Code execution did not complete. Check the gateway interpreter limits and configuration.', 'code_interpreter_failed');
  }
  if (!outputText(response).trim() && !response.output.some(item => item.type === 'function_call' && allowedFunctions.includes(item.name))) throw new AgenticError('The model returned no answer. Check the model and its tool-call parser.');
  return response;
}

// A connection belongs to one Slack job. Research reuses it between sections.
// Closing it cancels that job without interrupting any other user's connection.
export class AgenticClient {
  constructor({ url, token = '', model, timeoutMs = 600_000, maxFrameBytes = 16 * 1024 * 1024, maxRequestBytes = 10 * 1024 * 1024, maxOutputTokens = 8192 } = {}) {
    const endpoint = new URL(url);
    if (!['ws:', 'wss:'].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.hash || endpoint.search) {
      throw new AgenticError('AGENTIC_WS_URL must be a ws:// or wss:// URL without credentials, query, or fragment.');
    }
    if (!endpoint.pathname.endsWith('/v1/responses')) throw new AgenticError('AGENTIC_WS_URL must end in /v1/responses.');
    if (!model?.trim()) throw new AgenticError('AGENTIC_MODEL must match a model served by the gateway.');
    this.url = endpoint.href;
    this.token = token;
    this.model = model;
    this.timeoutMs = timeoutMs;
    this.maxFrameBytes = maxFrameBytes;
    this.maxRequestBytes = maxRequestBytes;
    this.maxOutputTokens = maxOutputTokens;
    this.socket = null;
    this.busy = false;
    this.active = null;
  }

  steer(input) {
    if (!this.active || !this.socket || this.socket.readyState !== WebSocket.OPEN) throw new AgenticError('There is no running response to steer.');
    if (this.active.multiAgent) throw new AgenticError('Steering is supported for standard requests; this request uses multiple agents.');
    if (typeof input !== 'string' || !input.trim()) throw new AgenticError('Provide an update after steer.');
    if (Buffer.byteLength(input) > 24_000) throw new AgenticError('The steering update is too long. Keep it below 24 KB.');
    return this.active.steering.begin(input, frame => {
      this.socket.send(JSON.stringify(frame), error => {
        if (error) this.close();
      });
    });
  }

  close() {
    const socket = this.socket;
    this.socket = null;
    // terminate also interrupts a pending upgrade; keep an error listener installed.
    if (socket && socket.readyState !== WebSocket.CLOSED) socket.terminate();
  }

  async respond({ functionHandlers = {}, ...options } = {}) {
    const allowedFunctions = (options.tools || []).filter(tool => tool.type === 'function' && Object.hasOwn(functionHandlers, tool.name)).map(tool => tool.name);
    const results = new Map();
    const execute = async (call, signal = options.signal) => {
      if (call.type !== 'function_call' || !allowedFunctions.includes(call.name) || !call.call_id || call.namespace) {
        throw new AgenticError('The gateway requested an unsupported client tool.');
      }
      if (signal?.aborted) throw signal.reason;
      if (!results.has(call.call_id)) {
        const result = await functionHandlers[call.name](call.arguments, { signal });
        results.set(call.call_id, JSON.stringify(result));
      }
      return { type: 'function_call_output', call_id: call.call_id, output: results.get(call.call_id) };
    };
    let request = options;
    for (let round = 0; round < 5; round++) {
      const response = await this.respondOnce({ ...request, allowedFunctions, liveExecute: options.multiAgent ? execute : null });
      const calls = response.output.filter(item => item.type === 'function_call' && !results.has(item.call_id));
      if (!calls.length) {
        if (!outputText(response).trim()) throw new AgenticError('The model returned no answer after its local tools completed.');
        return response;
      }
      if (options.multiAgent) throw new AgenticError('The multi-agent response ended with an unresolved client tool.');
      if (round === 4 || calls.length > 3) throw new AgenticError('The local tool limit was reached. Ask for fewer outputs.');
      const outputs = [];
      for (const call of calls) {
        outputs.push(await execute(call));
      }
      if (options.signal?.aborted) throw options.signal.reason;
      // Like the playground, use the retained parent on the same WebSocket even
      // with store:false. An unstored parent cannot survive a reconnect.
      request = { ...options, input: outputs, previousResponseId: response.id };
    }
  }

  async respondOnce({ input, tools = [], previousResponseId, store = true, signal, onEvent, maxToolCalls = 12, instructions, multiAgent = null, allowedFunctions = [], liveExecute = null } = {}) {
    if (this.busy) throw new AgenticError('This job already has an active response.');
    if (signal?.aborted) throw signal.reason || new DOMException('Cancelled', 'AbortError');
    if (multiAgent && (!multiAgent.enabled || !Number.isSafeInteger(multiAgent.max_concurrent_subagents) || multiAgent.max_concurrent_subagents < 1)) {
      throw new AgenticError('Multi-agent mode requires a positive max_concurrent_subagents.');
    }
    if (multiAgent && !store) throw new AgenticError('Multi-agent execution requires stored responses. Enable thread memory before using multi-agent mode.');
    if (!store && previousResponseId && this.socket?.readyState !== WebSocket.OPEN) {
      throw new AgenticError('The WebSocket holding the unstored response is no longer available. Start a new request.');
    }
    const streamId = randomUUID();
    const include = [];
    // URL citations arrive on output_text without the optional search-source
    // expansion, which some vLLM Responses servers reject when forwarded.
    if (tools.some(tool => tool.type === 'file_search')) include.push('file_search_call.results');
    const frame = JSON.stringify({
      type: 'response.create', stream_id: streamId, model: this.model, input,
      tools, store, stream: true, max_output_tokens: this.maxOutputTokens,
      // The gateway rejects max_tool_calls on multi-agent requests.
      multi_agent: multiAgent || { enabled: false }, parallel_tool_calls: true,
      ...(!multiAgent ? { max_tool_calls: maxToolCalls } : {}),
      ...(include.length ? { include } : {}),
      ...(previousResponseId ? { previous_response_id: previousResponseId } : {}),
      ...(instructions ? { instructions } : {}),
    });
    if (Buffer.byteLength(frame) > this.maxRequestBytes) throw new AgenticError('The request is too large. Share fewer or smaller attachments.');
    this.busy = true;
    const steering = new SteeringState((message, code) => new AgenticError(message, code));
    this.active = { steering, multiAgent: Boolean(multiAgent) };
    try {
      if (!this.socket || this.socket.readyState !== WebSocket.OPEN) {
        this.close();
        this.socket = new WebSocket(this.url, {
          headers: this.token ? { Authorization: `Bearer ${this.token}` } : {},
          handshakeTimeout: Math.min(this.timeoutMs, 15_000),
          maxPayload: this.maxFrameBytes,
          followRedirects: false,
          perMessageDeflate: false,
        });
        this.socket.on('error', () => {});
      }
      const socket = this.socket;
      return await new Promise((resolve, reject) => {
        let settled = false;
        let responseId = null;
        const liveCalls = new Set();
        const pendingCalls = new Set();
        const liveController = new AbortController();
        const finish = (error, value) => {
          if (settled) return;
          settled = true;
          liveController.abort(error || new AgenticError('The response ended.'));
          steering.reject(error || new AgenticError('The response ended before the steering update was applied.'));
          clearTimeout(timer);
          signal?.removeEventListener('abort', abort);
          for (const [event, listener] of listeners) socket.off(event, listener);
          if (error) { this.close(); reject(error); }
          else resolve(value);
        };
        const abort = () => finish(signal.reason || new DOMException('Cancelled', 'AbortError'));
        const timer = setTimeout(() => finish(new AgenticError('The gateway request timed out.', 'timeout')), this.timeoutMs);
        const open = () => socket.send(frame, error => { if (error) finish(new AgenticError('Could not send the WebSocket request.')); });
        const message = (data, binary) => {
          try {
            if (binary) throw new AgenticError('Expected a JSON text frame from the gateway.');
            let event = JSON.parse(data.toString());
            if (event.stream_id && event.stream_id !== streamId) return;
            const deferred = steering.event(event);
            onEvent?.(event);
            if (deferred) event = deferred;
            if (event.type === 'response.created') responseId = event.response?.id;
            if (event.type === 'response.inject.failed') throw new AgenticError('The gateway rejected a client-tool result.', 'injection_failed');
            if (liveExecute && event.type === 'response.output_item.done' && ['function_call', 'custom_tool_call', 'tool_search_call'].includes(event.item?.type)) {
              const call = event.item;
              if (!responseId || !call.call_id || liveCalls.has(call.call_id)) throw new AgenticError('Invalid or repeated live client call.');
              if (liveCalls.size >= 5) throw new AgenticError('The local tool limit was reached. Ask for fewer outputs.');
              liveCalls.add(call.call_id);
              pendingCalls.add(call.call_id);
              const targetResponse = responseId;
              liveExecute(call, liveController.signal).then(output => {
                if (settled) return;
                pendingCalls.delete(call.call_id);
                socket.send(JSON.stringify({ type: 'response.inject', response_id: targetResponse, input: [output] }), error => {
                  if (error) finish(new AgenticError('Could not send the client-tool result.'));
                });
              }).catch(error => finish(error instanceof AgenticError ? error : new AgenticError('Local tool execution failed.')));
            }
            if (event.type === 'error') {
              const contextError = contextLimitError(event.error);
              if (contextError) throw contextError;
              const code = typeof event.error?.code === 'string' ? event.error.code : '';
              const missing = code === 'previous_response_not_found';
              if (/code_interpreter.*(?:disabled|not ready)/i.test(event.error?.message || '')) {
                throw new AgenticError('Code interpreter is unavailable. Build the gateway with embedded-code-interpreter and enable its runtime before using this tool.', code);
              }
              throw new AgenticError(missing
                ? 'Thread memory is no longer available on the gateway. Start a new Slack thread.'
                : 'The gateway rejected the request. Check the gateway logs and configuration.', code);
            }
            if (steering.deferTerminal(event)) return;
            if (['response.failed', 'response.incomplete'].includes(event.type)) {
              const contextError = contextLimitError(event.response?.error);
              if (contextError) throw contextError;
              throw new AgenticError('The model response did not finish. Try a smaller request or raise the output limit.', event.type);
            }
            if (event.type === 'response.completed') {
              if (pendingCalls.size) throw new AgenticError('The response ended while client tools were still executing.');
              finish(null, validateResponse(event.response, allowedFunctions));
            }
          } catch (error) {
            finish(error instanceof AgenticError ? error : new AgenticError('Invalid event received from the gateway.'));
          }
        };
        const listeners = [
          ['open', open], ['message', message],
          ['error', () => finish(new AgenticError('WebSocket connection failed. Check the gateway URL, token, and proxy upgrade support.'))],
          ['close', () => finish(new AgenticError('WebSocket disconnected before the answer completed. The request was not retried.'))],
        ];
        for (const [event, listener] of listeners) socket.on(event, listener);
        signal?.addEventListener('abort', abort, { once: true });
        if (signal?.aborted) abort();
        else if (socket.readyState === WebSocket.OPEN) open();
      });
    } finally {
      this.busy = false;
      this.active = null;
    }
  }
}

export function clientSettings(env = process.env) {
  const positive = (name, fallback) => {
    const value = Number(env[name] || fallback);
    if (!Number.isSafeInteger(value) || value < 1) throw new AgenticError(`${name} must be a positive integer.`);
    return value;
  };
  return {
    url: env.AGENTIC_WS_URL || 'ws://127.0.0.1:9000/v1/responses',
    token: env.AGENTIC_API_KEY || '',
    model: env.AGENTIC_MODEL,
    timeoutMs: positive('AGENTIC_TIMEOUT_MS', 600_000),
    maxOutputTokens: positive('AGENTIC_MAX_OUTPUT_TOKENS', 8192),
    maxRequestBytes: positive('AGENTIC_MAX_REQUEST_BYTES', 10 * 1024 * 1024),
    maxConcurrentSubagents: positive('AGENTIC_MAX_CONCURRENT_SUBAGENTS', 3),
  };
}
