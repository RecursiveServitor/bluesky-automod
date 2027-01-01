// One tracker per attempt. Only the plain counters are persisted or sent
// over the event stream. No URLs, DIDs or account credentials are collected.
export class RunScan {
  constructor(signal, activity) {
    this.signal = signal;
    this.activity = activity;
    this.metrics = {
      posts: 0, postsChecked: 0, likes: 0, accounts: 0,
      blockRecords: 0, muteProfiles: 0, readRequests: 0, writeRequests: 0,
      cacheHits: 0, cacheMisses: 0, phaseMs: {},
    };
  }

  phase(name) {
    const m = this.metrics;
    if (m.phase === name) return;
    const now = performance.now();
    if (m.phase) {
      const elapsed = Math.round(now - this.since);
      m.phaseMs[m.phase] = (m.phaseMs[m.phase] ?? 0) + elapsed;
    }
    this.since = now;
    if (name) m.phase = name;
    else delete m.phase;
    this.progress();
  }

  progress() {
    const current = this.activity?.run;
    if (current?.metrics === this.metrics && current.status === 'running') this.activity.progress?.();
  }
}
