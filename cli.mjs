import { runCommand } from './commands.mjs';

runCommand(process.argv.slice(2)).catch(error => {
  console.error(error.message);
  if (error.cause?.code) console.error(error.cause.code);
  process.exitCode = 1;
});
