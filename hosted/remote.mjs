import { readFile } from 'node:fs/promises';
import { request } from 'node:http';
import { join } from 'node:path';
import { fileRuleActions } from '../review.mjs';

async function draftFrom(path) {
  if (!path) throw new Error('Provide a JSON file or - for standard input.');
  if (path !== '-') return JSON.parse(await readFile(path, 'utf8'));
  process.stdin.setEncoding('utf8');
  let contents = '';
  for await (const chunk of process.stdin) contents += chunk;
  return JSON.parse(contents);
}

async function main() {
  const [first, ...rest] = process.argv.slice(2);
  if (!first || first === '--help') {
    console.log('Usage: ./automod remote invite|uninvite DID\n       ./automod remote DID COMMAND\n       ./automod remote DID sessions list|revoke ID|revoke-all\n       ./automod remote DID submission-token rotate [LIST] [--actions ACTION,...]\n       ./automod remote keys status|prepare|activate KID|retire KID');
    return;
  }
  const isInvitation = first === 'invite' || first === 'uninvite';
  if (isInvitation && rest.length !== 1) throw new Error('Provide one account DID.');
  const did = isInvitation ? rest[0] : first;
  const args = isInvitation ? [first] : rest;
  let draft;
  const fileIndex = args[0] === 'submit' ? 1 :
    args[0] === 'rules' && fileRuleActions.includes(args[1]) ? 2 : undefined;
  if (fileIndex !== undefined) {
    const optionalSelector = args[0] === 'submit' || ['preview', 'snapshot'].includes(args[1]);
    if (args.length !== fileIndex + 1 && !(optionalSelector && args.length === fileIndex + 2)) {
      throw new Error('Provide one JSON file.');
    }
    draft = await draftFrom(args[fileIndex]);
    args[fileIndex] = '-';
  }
  if (!process.env.BSKY_AUTOMOD_HOST_DIR) throw new Error('Use the ./automod launcher.');
  const socketPath = join(process.env.BSKY_AUTOMOD_HOST_DIR, 'operator.sock');
  const body = JSON.stringify({ did, args, draft });
  const data = await new Promise((resolve, reject) => {
    const req = request({
      socketPath, path: '/', method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
    }, async response => {
      try {
        response.setEncoding('utf8');
        let raw = '';
        for await (const chunk of response) raw += chunk;
        const result = JSON.parse(raw);
        if (response.statusCode !== 200) throw new Error(result.error);
        resolve(result);
      } catch (error) {
        reject(error);
      }
    });
    req.on('error', error => reject(new Error('Cannot reach the hosted operator socket (' + error.code + ').')));
    req.end(body);
  });
  for (const row of data) console.log(JSON.stringify(row));
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
