import fs from 'node:fs';
import path from 'node:path';

/**
 * Small append-only diagnostics log for the Host side. Callers pass only
 * event names, state names and bounded error strings — never transcripts,
 * audio, credentials or full environment variables.
 */
export class RuntimeLog {
  constructor(filePath) {
    this.filePath = filePath;
  }

  write(event, fields = {}) {
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      const line = JSON.stringify({
        time: new Date().toISOString(),
        event,
        ...fields,
      });
      fs.appendFileSync(this.filePath, `${line}\n`, 'utf8');
    } catch {
      // Diagnostics must never break voice control.
    }
  }
}
