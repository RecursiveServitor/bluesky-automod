import { deviceStorage } from './storage.js';
import { blueskyContext } from './context.js';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { crc32 } from 'node:zlib';
import { createHash } from 'node:crypto';

// Small, deterministic ZIP with stored entries. No host packages or writable
// release directory are needed to serve the origin-specific extension.
function zip(files) {
  const local = [];
  const directory = [];
  let offset = 0;
  for (const [file, bytes] of files) {
    const name = Buffer.from(file);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(33, 12); // 1980-01-01
    header.writeUInt32LE(crc32(bytes), 14);
    header.writeUInt32LE(bytes.length, 18);
    header.writeUInt32LE(bytes.length, 22);
    header.writeUInt16LE(name.length, 26);
    local.push(header, name, bytes);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50);
    entry.writeUInt16LE(20, 4);
    header.copy(entry, 6, 4);
    entry.writeUInt32LE(offset, 42);
    directory.push(entry, name);
    offset += header.length + name.length + bytes.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  const index = Buffer.concat(directory);
  end.writeUInt32LE(index.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, index, end]);
}

export async function extensionArchive(origin, browser) {
  const url = new URL(origin);
  if (url.protocol !== 'https:' || origin !== url.origin || url.hostname.includes('*') ||
      !['firefox', 'chromium'].includes(browser)) throw new Error('Use an HTTPS origin and firefox or chromium.');
  const manifest = {
    manifest_version: 3, version: '1.6.0', name: 'Bluesky automod',
    description: 'Inspect blocks and mutes and manage Bluesky moderation with your private dashboard.',
    action: { default_popup: 'popup.html', default_title: 'Bluesky automod', default_icon: 'icon.png' },
    icons: { 128: 'icon.png' },
    permissions: ['activeTab', 'storage', 'scripting'],
    optional_host_permissions: ['https://bsky.app/*'],
    background: browser === 'firefox' ? { scripts: ['background.js'] } : { service_worker: 'background.js' },
    host_permissions: ['https://' + url.hostname + '/*'],
  };
  if (browser === 'firefox') {
    const key = createHash('sha256').update(origin).digest('hex').slice(0, 20);
    manifest.browser_specific_settings = { gecko: {
      id: 'automod-' + key + '@servitor.eu', strict_min_version: '140.0',
      data_collection_permissions: { required: ['authenticationInfo', 'browsingActivity'] },
    }, gecko_android: { strict_min_version: '142.0' } };
  }
  const files = [['manifest.json', Buffer.from(JSON.stringify(manifest, null, 2))],
    ['config.js', Buffer.from('export const origin = ' + JSON.stringify(origin) + ';\n')]];
  files.push(['LICENSE', await readFile(new URL('../LICENSE', import.meta.url))]);
  for (const file of ['NOTICE.txt', 'popup.html', 'popup.css', 'popup.js', 'storage.js', 'context.js', 'icon.png']) {
    files.push([file, await readFile(new URL(file, import.meta.url))]);
  }
  for (const file of ['badges.js', 'badges.css']) {
    files.push([file, await readFile(new URL('../dashboard/' + file, import.meta.url))]);
  }
  // Registered content scripts and Firefox event pages run as classic scripts.
  // Package the same URL parser inside both, without page-accessible resources.
  for (const file of ['inline.js', 'background.js']) {
    const script = await readFile(new URL(file, import.meta.url), 'utf8');
    files.push([file, Buffer.from("(() => {\n'use strict';\n" + blueskyContext.toString() + '\n' +
      (file === 'background.js' ? deviceStorage.toString() + '\n' : '') + script + '\n})();')]);
  }
  return zip(files);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , origin, directory = 'dist'] = process.argv;
  await mkdir(directory, { recursive: true });
  for (const browser of ['firefox', 'chromium']) {
    await writeFile(join(directory, 'automod-' + browser + '.zip'), await extensionArchive(origin, browser));
  }
}
