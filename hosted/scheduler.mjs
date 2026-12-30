// Account-level workers coalesce overlapping passes. Track outstanding passes
// so shutdown can wait for their checkpoints.
export function startScheduler(app, interval) {
  const recoveries = new Set();
  const checks = new Set();
  function recover() {
    const recovery = app.recover().catch(() => console.error('Batch recovery failed.'))
      .finally(() => recoveries.delete(recovery));
    recoveries.add(recovery);
  }
  recover();
  const recoveryTimer = setInterval(recover, 5000);
  const cadence = interval * 1000;
  let scheduledAt = Date.now();
  const timer = setInterval(() => {
    // Use the clock's deadlines so dispatch jitter cannot skip a whole interval.
    scheduledAt += cadence;
    const check = app.tick(cadence, scheduledAt).catch(() => console.error('Scheduled run management failed.'))
      .finally(() => checks.delete(check));
    checks.add(check);
  }, cadence);
  return async function stop() {
    clearInterval(timer);
    clearInterval(recoveryTimer);
    await Promise.all([...checks, ...recoveries]);
  };
}
