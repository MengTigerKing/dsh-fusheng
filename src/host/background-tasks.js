import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { shortReport, taskTitle } from '../core/dual-track.js';

const states = {
  queued: '已提交', running: '执行中', stopping: '正在取消', unknown: '状态待确认',
  completed: '已结束', aborted: '已停止', failed: '未能完成',
};
const active = (task) => ['queued', 'running', 'stopping', 'unknown'].includes(task.state);
const label = (task) => task.number + '号任务';

// Each voice job owns a normal top-level DSH Session. A message ID pins
// ownership to one turn, even if somebody later chats in the same tab.
export class BackgroundTasks {
  #host;
  #ctx;
  #file;
  #tasks = new Map();
  #reports = [];
  #next = 1;
  #onReport;
  #ensureAccess;
  #disposed = false;
  #lastReport = null;
  #openTurns = new Map();
  #preparing = new Set();

  constructor({ host, ctx, onReport, ensureAccess }) {
    this.#ensureAccess = ensureAccess;
    this.#host = host;
    this.#ctx = ctx;
    this.#onReport = onReport;
    this.#file = path.join(path.dirname(host.config.agent.stateFile), 'background-tasks.json');
    try {
      const data = JSON.parse(fs.readFileSync(this.#file, 'utf8'));
      if (data.version !== 1 || !Array.isArray(data.tasks)) return;
      for (const job of data.tasks) {
        if (!Number.isSafeInteger(job?.number) || job.number < 1 || typeof job.sessionId !== 'string'
          || typeof job.messageId !== 'string' || typeof job.title !== 'string' || !Object.hasOwn(states, job.state)) continue;
        this.#tasks.set(job.sessionId, job);
        this.#next = Math.max(this.#next, job.number + 1);
      }
      this.#reports = (data.reports ?? []).filter((item) => this.#tasks.has(item?.sessionId) && typeof item.text === 'string');
      this.#lastReport = data.lastReport?.text ? data.lastReport : null;
    } catch (error) {
      if (error.code !== 'ENOENT') host.log.write('background-state-unavailable');
    }
  }

  #save() {
    try {
      const jobs = [...this.#tasks.values()];
      for (const job of jobs.slice(0, -40)) {
        if (!active(job) && !this.#reports.some(r => r.sessionId === job.sessionId)
          && this.#lastReport?.sessionId !== job.sessionId) this.#tasks.delete(job.sessionId);
      }
      // Never store WAV, prompts, tool arguments or full assistant messages.
      const tasks = [...this.#tasks.values()].map(({ reply, ...job }) => job);
      const body = JSON.stringify({ version: 1, tasks, reports: this.#reports, lastReport: this.#lastReport });
      fs.mkdirSync(path.dirname(this.#file), { recursive: true });
      fs.writeFileSync(this.#file + '.tmp', body, { mode: 0o600 });
      fs.renameSync(this.#file + '.tmp', this.#file);
    } catch (error) {
      this.#host.log.write('background-save-failed', { code: error.code });
    }
  }

  async #agent(sessionId) {
    const live = this.#ctx.get?.('agents')?.get?.(sessionId);
    if (live) return live;
    const resolved = await this.#ctx.get?.('sessionController')?.resolveAgent?.(sessionId);
    return resolved?.agent;
  }

  async restore() {
    // Replay DSH's event history only. Never resubmit a job on startup.
    for (const job of this.#tasks.values()) {
      if (this.#disposed || !active(job)) continue;
      try {
        const agent = await this.#agent(job.sessionId);
        if (this.#disposed || !active(job)) continue;
        const events = agent?.session?.ownEvents?.() ?? [];
        for (const event of events) {
          this.observe(job.sessionId, event);
          if (!active(job)) break;
        }
        if (!active(job)) continue;
        if (agent?.inbox?.nextTurn?.some(item => item.id === job.messageId)) job.state = 'queued';
        else if (!agent || agent.status === 'idle') job.state = 'unknown';
        this.#save();
      } catch {
        if (!this.#disposed && active(job)) {
          job.state = 'unknown';
          this.#save();
        }
      }
    }
  }

  async start({ sessionId, text, isCurrent, reasoningEffort }) {
    if (this.#tasks.has(sessionId)) throw new Error('duplicate task session');
    const number = this.#next++;
    const title = taskTitle(text);
    const controller = this.#ctx.get?.('sessionController');
    try {
      await controller?.rename?.({ sessionId, title: '后台 ' + number + ' · ' + title });
    } catch (error) {
      this.#host.log.write('background-rename-failed', { number, code: error.code });
    }
    if (this.#disposed || !isCurrent()) return;
    const job = { sessionId, number, title };
    if (!await this.#submit(job, text, reasoningEffort, isCurrent)) return;
    return '已提交到后台，' + label(job) + '。';
  }

  async #submit(job, text, reasoningEffort, isCurrent) {
    const messageId = randomUUID();
    Object.assign(job, { messageId, state: 'queued', turn: null, reply: '' });
    this.#tasks.set(job.sessionId, job);
    this.#save();
    this.#preparing.add(messageId);
    try {
      await this.#host.agentBridge().submit(job.sessionId, text, {
        messageId, reasoningEffort,
        isCurrent: () => !this.#disposed && isCurrent() && job.messageId === messageId && job.state === 'queued',
        onSubmitting: () => this.#preparing.delete(messageId),
        onEffortFallback: ({ requested, effective }) => this.#host.log.write('background-effort-fallback', {
          number: job.number, requested, effective,
        }),
      });
      if (this.#preparing.has(messageId)) {
        if (job.messageId === messageId && job.state === 'queued') {
          job.state = 'aborted';
          this.#save();
        }
        return false;
      }
      this.#host.log.write('background-submitted', { number: job.number, sessionIdSuffix: job.sessionId.slice(-8) });
      return true;
    } catch (error) {
      if (job.messageId !== messageId || job.state === 'aborted') return false;
      job.state = 'failed';
      this.#save();
      throw error;
    } finally {
      this.#preparing.delete(messageId);
    }
  }

  async control(intent, isCurrent, reasoningEffort) {
    const jobs = [...this.#tasks.values()];
    const running = jobs.filter(active);
    if (intent.kind === 'list') {
      const visible = running.length ? running : jobs.slice(-3);
      const names = visible.slice(0, 5).map(j => label(j) + '，' + j.title.slice(0, 15) + '，' + states[j.state]);
      return (running.length ? '后台有' + running.length + '个待处理任务。' : '目前没有进行中的后台任务。') + names.join('。');
    }
    if (intent.kind === 'replay') {
      const item = this.nextReport ?? this.#lastReport;
      return item ?? '暂时没有后台汇报。';
    }
    const job = intent.number === undefined ? running[0] : jobs.find(t => t.number === intent.number);
    if (intent.number === undefined && running.length > 1) return '有多个任务，请说要取消的任务编号。';
    if (!job) return '没有找到对应的后台任务。';
    if (intent.kind === 'status') return label(job) + '，' + job.title + '，' + states[job.state] + '。';
    // During capability lookup the message is not in DSH's inbox yet. Mark
    // the cancellation synchronously so a resolving lookup cannot race it.
    if (intent.kind === 'cancel' && job.state === 'queued' && this.#preparing.has(job.messageId)) {
      if (!isCurrent() || this.#disposed) return;
      job.state = 'aborted';
      this.#save();
      return label(job) + '已取消。';
    }
    const agent = await this.#agent(job.sessionId);
    if (!isCurrent() || this.#disposed) return;
    if (!agent) return '暂时无法连接' + label(job) + '，请查看任务对话。';
    if (intent.kind === 'amend') {
      const previous = job.messageId;
      const state = job.state;
      if (state !== 'running' && (active(job) || (agent.status && agent.status !== 'idle'))) {
        return label(job) + '暂时无法追加，请稍后再试。';
      }
      await this.#ensureAccess(job.sessionId, agent);
      if (!isCurrent() || this.#disposed) return;
      if (previous !== job.messageId || state !== job.state) return label(job) + '状态已变化，请重新确认。';
      if (job.state === 'running') {
        this.#host.agentBridge().submit(job.sessionId, intent.text, { delivery: 'steer' });
      } else if (active(job) || (agent.status && agent.status !== 'idle')) {
        return label(job) + '暂时无法追加，请稍后再试。';
      } else {
        if (!await this.#submit(job, intent.text, reasoningEffort, isCurrent)) return;
      }
      return '已补充到' + label(job) + '。';
    }
    if (intent.kind !== 'cancel' || !active(job) || job.state === 'stopping') return label(job) + states[job.state] + '。';
    if (job.state === 'unknown') return '无法确认任务状态，请在对应对话里操作。';
    if (job.state === 'queued') {
      if (!agent.inbox?.remove?.(job.messageId)) return '任务正在启动，请稍后再试。';
      job.state = 'aborted';
      this.#save();
      return label(job) + '已取消。';
    }
    this.#host.agentBridge().cancel(job.sessionId, { keepInbox: true });
    if (active(job)) job.state = 'stopping';
    this.#save();
    return '已请求停止' + label(job) + '。';
  }

  observe(id, event) {
    const job = this.#tasks.get(id);
    if (this.#disposed || !job || !active(job)) return;
    const { type, data = {} } = event;
    if (type === 'turn/start') {
      this.#openTurns.set(id, data.turn);
      return;
    }
    if (type === 'user/message') {
      const message = data.message ?? data;
      if (message.id !== job.messageId) return;
      const turn = data.turn ?? this.#openTurns.get(id);
      if (!Number.isFinite(turn)) return;
      job.turn = turn;
      if (job.state !== 'stopping') job.state = 'running';
      this.#save();
      return;
    }
    if (job.turn == null || (data.turn ?? this.#openTurns.get(id)) !== job.turn) return;
    if (type === 'assistant/message' && !data.interrupted) {
      const text = data.message?.content?.filter(b => b.type === 'text').map(b => b.text).join(' ');
      if (text) job.reply = shortReport(text);
    }
    if (type !== 'turn/end') return;
    const reason = data.reason?.kind;
    job.state = reason === 'completed' ? 'completed' : reason === 'aborted' ? 'aborted' : 'failed';
    this.#openTurns.delete(id);
    const text = label(job) + states[job.state] + '。' + (job.state === 'completed' ? job.reply ?? '' : '');
    delete job.reply;
    this.#reports.push({ sessionId: id, messageId: job.messageId, text });
    this.#save();
    this.#host.log.write('background-settled', { number: job.number, state: job.state, pending: this.#reports.length });
    this.#onReport(this.#reports.at(-1));
  }

  get pendingReports() { return this.#reports.values(); }
  get nextReport() { return this.#reports[0]; }

  acknowledge(report) {
    if (this.nextReport !== report) return;
    this.#lastReport = this.#reports.shift();
    this.#save();
  }

  dispose() { this.#disposed = true; }
}
