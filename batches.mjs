// A started preview is the durable job. Unapproved previews have no run ID.
export function due(preview, now = Date.now()) {
  return !!preview.runId && !preview.suspended && (!preview.retryAt || Date.parse(preview.retryAt) <= now);
}

export function scheduleRetry(preview, error, now = Date.now()) {
  const count = (preview.failures ?? 0) + 1;
  preview.failures = count;
  preview.error = error.message;
  delete preview.retryAt;
  const status = error.httpStatus;
  if (status === 401 || status === 403 || error.authorization) {
    preview.suspended = 'authorization';
  } else if (status >= 400 && status < 500 && ![408, 409, 425, 429].includes(status) &&
      error.xrpcCode !== 'InvalidSwap') {
    preview.suspended = 'manual';
  } else {
    const delay = Math.max(error.retryAfter ?? 0, Math.min(3600, 30 * 2 ** (count - 1)));
    preview.retryAt = new Date(now + delay * 1000).toISOString();
  }
}
