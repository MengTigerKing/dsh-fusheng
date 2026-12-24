import { randomUUID } from 'node:crypto';
import { AdapterError } from './errors.js';
import { REASONING_EFFORTS } from '../shared/reasoning-effort.js';

/**
 * Narrow bridge from a final voice command to a new plugin-owned DSH Session.
 * It uses the installed 0.3.0-rc.4 public surfaces:
 *   ctx.sessionController.create({ workspaceId | cwd }) -> { sessionId }
 *   ctx.agents.get(sessionId) -> Agent.followup/steer(message), Agent.cancel(...)
 * It does not import orb, does not run a model, and does not implement tools.
 *
 * The bridge is deliberately not called at plugin load. Creating a Session is
 * an explicit future host action, so importing this module has no side effects.
 */
export class DshAgentBridge {
  constructor({ sessionController, agents, newMessageId = randomUUID } = {}) {
    if (
      !sessionController
      || typeof sessionController.create !== 'function'
      || !agents
      || typeof agents.get !== 'function'
    ) {
      throw new AdapterError('INVALID_ADAPTER', 'DSH Agent 桥需要 sessionController.create 与 agents.get。');
    }
    if (typeof newMessageId !== 'function') {
      throw new AdapterError('INVALID_ADAPTER', 'newMessageId 必须是函数。');
    }
    this.sessionController = sessionController;
    this.agents = agents;
    this.newMessageId = newMessageId;
  }

  /**
   * Create the plugin's own DSH Session. Exactly one location form is required:
   * a DSH workspaceId, or a directory passed as cwd.
   * @param {{workspaceId?: string, cwd?: string}} location
   * @returns {Promise<string>} newly created Session identity
   */
  async createSession(location = {}) {
    if (location === null || typeof location !== 'object' || Array.isArray(location)) {
      throw new AdapterError('INVALID_INPUT', 'createSession 的位置参数必须是对象。');
    }
    const hasWorkspace = typeof location.workspaceId === 'string' && location.workspaceId.length > 0;
    const hasCwd = typeof location.cwd === 'string' && location.cwd.length > 0;
    if (hasWorkspace === hasCwd) {
      throw new AdapterError('INVALID_INPUT', 'createSession 需要且只能提供 workspaceId 或 cwd 之一。');
    }
    const request = hasWorkspace ? { workspaceId: location.workspaceId } : { cwd: location.cwd };
    let created;
    try {
      created = await this.sessionController.create(request);
    } catch (cause) {
      throw new AdapterError('SESSION_CREATE_FAILED', `创建 DSH 会话失败：${cause instanceof Error ? cause.message : String(cause)}`, { cause });
    }
    if (!created || typeof created.sessionId !== 'string' || created.sessionId.length === 0) {
      throw new AdapterError('INVALID_SESSION_RESULT', 'DSH 会话服务未返回有效的 sessionId。');
    }
    return created.sessionId;
  }

  /**
   * Send a final, non-control transcript as a normal user message. The caller
   * must classify control/wake phrases first; this method rejects empty text
   * but cannot know that a phrase was meant as a control.
   * @param {string} sessionId
   * @param {string} text
   * @param {{delivery?: 'followup' | 'steer', messageId?: string,
   *   reasoningEffort?: 'off' | 'low' | 'high' | 'max', isCurrent?: () => boolean,
   *   onSubmitting?: () => void, onEffortFallback?: (info: object) => void}} [options]
   * @returns {string | undefined | Promise<string | undefined>} Message id, or
   *   undefined when cancelled. Model capability lookup is asynchronous.
   */
  submit(sessionId, text, options = {}) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      throw new AdapterError('INVALID_INPUT', 'sessionId 必须是非空字符串。');
    }
    if (typeof text !== 'string' || text.trim().length === 0) {
      throw new AdapterError('INVALID_INPUT', '发送到 DSH 的消息文本不能为空。');
    }
    const delivery = options.delivery ?? 'followup';
    if (delivery !== 'followup' && delivery !== 'steer') {
      throw new AdapterError('INVALID_INPUT', "delivery 只能是 'followup' 或 'steer'。");
    }
    const requested = options.reasoningEffort;
    if (requested !== undefined && !REASONING_EFFORTS.includes(requested)) {
      throw new AdapterError('INVALID_INPUT', '推理强度只能是 off、low、high 或 max。');
    }

    const agent = this.agents.get(sessionId);
    if (!agent) {
      throw new AdapterError('AGENT_NOT_READY', '对应的 DSH Agent 尚未就绪；本条语音既未重试也未丢弃到其他会话。');
    }
    if (delivery === 'steer' && typeof agent.steer !== 'function') {
      throw new AdapterError('AGENT_NOT_READY', '当前 DSH Agent 不支持 steer。');
    }
    if (delivery === 'followup' && typeof agent.followup !== 'function') {
      throw new AdapterError('AGENT_NOT_READY', '当前 DSH Agent 不支持 followup。');
    }
    const message = {
      id: options.messageId ?? this.newMessageId(),
      role: 'user',
      content: [{ type: 'text', text }],
      source: { kind: 'user' },
    };
    const send = () => {
      if (options.isCurrent && !options.isCurrent()) return;
      try {
        options.onSubmitting?.();
        if (delivery === 'steer') agent.steer(message);
        else agent.followup(message);
      } catch (cause) {
        throw new AdapterError('AGENT_SUBMIT_FAILED', `语音消息未进入 DSH 会话：${cause instanceof Error ? cause.message : String(cause)}`, { cause });
      }
      return message.id;
    };
    // A steer belongs to the running turn and keeps its original selection.
    if (requested === undefined || delivery === 'steer') return send();
    return this.#submitWithEffort(agent, requested, options, send);
  }

  async #submitWithEffort(agent, requested, options, send) {
    const current = agent.model?.current?.();
    let reasoning;
    if (!current?.provider || !current.model || typeof agent.model.select !== 'function') {
      options.onEffortFallback?.({ requested, effective: current?.reasoningEffort });
      return send();
    }
    let selected;
    try {
      const llm = agent.ctx?.get?.('llm') ?? agent.ctx?.llm;
      if (typeof llm?.resolveModelInfo === 'function') {
        const info = await llm.resolveModelInfo(current.provider, current.model);
        reasoning = info?.reasoning;
        const supports = value => reasoning?.efforts?.some(({ id }) => id === value);
        if (supports(requested)) selected = requested;
        else if (requested === 'off' && supports('low')) selected = 'low';
      } else {
        // Older agents only know the original three levels.
        selected = requested === 'off' ? 'low' : requested;
      }
    } catch {
      // Preserve the existing choice if the capability lookup fails.
    }
    if (options.isCurrent && !options.isCurrent()) return;
    const latest = agent.model.current();
    // Selections are durable for future steps in this Session. Do not replace
    // a model the user switched to during lookup or modify an active turn.
    const sameRoute = latest?.provider === current.provider && latest?.model === current.model;
    if (selected && sameRoute && agent.status !== 'running') {
      // sessionController.selectModel also persists a global default.
      if (selected !== latest.reasoningEffort) agent.model.select({ ...latest, reasoningEffort: selected });
      if (selected !== requested) options.onEffortFallback?.({ requested, effective: selected });
    } else {
      const effective = latest?.reasoningEffort ?? (sameRoute ? reasoning?.defaultEffort : undefined);
      if (effective !== requested) options.onEffortFallback?.({ requested, effective });
    }
    return send();
  }

  // A queued voice request may be behind a manually started turn. Remove
  // only that message. A claimed request can be stopped without clearing
  // unrelated followups in the session's inbox.
  cancelRequest(sessionId, messageId) {
    const agent = this.agents.get(sessionId);
    if (agent?.inbox?.remove?.(messageId)) return 'removed';
    this.cancel(sessionId, { keepInbox: true });
    return 'stopping';
  }

  /**
   * Cancel the active DSH Agent turn, optionally keeping queued inbox items.
   * The host must also abort its own TTS/ASR work and bump the state-machine
   * epoch; this method only forwards the DSH-side cancellation.
   */
  cancel(sessionId, { keepInbox = false } = {}) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      throw new AdapterError('INVALID_INPUT', 'sessionId 必须是非空字符串。');
    }
    const agent = this.agents.get(sessionId);
    if (!agent) throw new AdapterError('AGENT_NOT_READY', '对应的 DSH Agent 尚未就绪，无法取消。');
    if (typeof agent.cancel !== 'function') throw new AdapterError('AGENT_NOT_READY', '当前 DSH Agent 不支持 cancel。');
    agent.cancel({ kind: 'user' }, keepInbox ? { keepInbox: true } : undefined);
  }
}
