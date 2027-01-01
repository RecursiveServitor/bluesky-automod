import { runCommand } from './commands.mjs';

const controller = new AbortController();
const stop = () => controller.abort(new Error('Stopped by operator.'));
process.once('SIGINT', stop);
process.once('SIGTERM', stop);

runCommand(process.argv.slice(2), { signal: controller.signal }).catch(error => {
  console.error(error.message);
  if (error.cause?.code) console.error(error.cause.code);
  process.exitCode = 1;
});
