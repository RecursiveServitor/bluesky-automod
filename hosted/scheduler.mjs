// Each recovery pass can start work for other accounts while a slow one is
// still busy. The app serializes work per account. Shutdown drains both clocks.
export function startScheduler(app, interval) {
  let currentTick;
  const recoveries = new Set();
  function recover() {
    const recovery = app.recover().catch(() => console.error('Batch recovery failed.'))
      .finally(() => recoveries.delete(recovery));
    recoveries.add(recovery);
  }
  recover();
  const recoveryTimer = setInterval(recover, 5000);
  const timer = setInterval(() => {
    if (currentTick) return;
    currentTick = app.tick().catch(() => console.error('Scheduled run management failed.'))
      .finally(() => { currentTick = undefined; });
  }, interval * 1000);
  return async function stop() {
    clearInterval(timer);
    clearInterval(recoveryTimer);
    await Promise.all([currentTick, ...recoveries]);
  };
}
