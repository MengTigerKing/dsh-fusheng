import { Worker } from 'node:worker_threads';

/** One download worker per host. A new attempt waits for cancellation to release file handles. */
export class TtsDownload {
  #directory;
  #factory;
  #installed;
  #notify;
  #active = null;
  #stopping = Promise.resolve();
  #disposed = false;
  #state = 'missing';
  #percent = 0;

  constructor({ directory, installed, notify, workerFactory = (url, options) => new Worker(url, options) }) {
    this.#directory = directory;
    this.#factory = workerFactory;
    this.#installed = installed;
    this.#notify = notify;
  }

  #snapshot() {
    return { type: 'tts-download-status', state: this.#state, percent: this.#percent };
  }

  status() {
    if (!this.#active && !this.#disposed) {
      if (this.#installed()) {
        this.#state = 'ready';
        this.#percent = 100;
      } else if (this.#state === 'ready') {
        this.#state = 'missing';
        this.#percent = 0;
      }
    }
    return this.#snapshot();
  }

  async start() {
    if (this.#disposed) return;
    if (this.#active) return this.#notify(this.status());
    const job = { worker: null };
    this.#active = job;
    this.#state = 'downloading';
    this.#percent = 0;
    this.#notify(this.status());
    await this.#stopping;
    if (this.#active !== job) return;
    try {
      const worker = this.#factory(new URL('../../scripts/download-tts.mjs', import.meta.url), {
        workerData: { directory: this.#directory },
      });
      job.worker = worker;
      worker.on('message', ({ percent, verified }) => {
        if (this.#active !== job) return;
        if (verified === true) return this.#finish(job, 'ready');
        if (!Number.isInteger(percent) || percent <= this.#percent || percent >= 100) return;
        this.#percent = percent;
        this.#notify(this.status());
      });
      worker.once('error', () => this.#finish(job, 'error'));
      worker.once('exit', () => this.#finish(job, 'error'));
    } catch {
      this.#finish(job, 'error');
    }
  }

  #finish(job, state) {
    if (job !== this.#active) return;
    this.#active = null;
    this.#state = state;
    if (state === 'ready') this.#percent = 100;
    if (job.worker) this.#stopping = Promise.resolve(job.worker.terminate()).catch(() => {});
    if (!this.#disposed) this.#notify(this.#snapshot());
  }

  cancel() {
    if (this.#active) this.#finish(this.#active, 'cancelled');
  }

  dispose() {
    this.#disposed = true;
    this.cancel();
  }
}
