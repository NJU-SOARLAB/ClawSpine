#!/usr/bin/env node
/** Deploy one provider credential through encrypted stdin, never argv/job YAML.
 * Run `receive` only over an already authenticated SSH channel to an owned host. */
import { mkdirSync, lstatSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export function receiveProviderKey(path, value) {
  const target = resolve(path), directory = dirname(target);
  if (['/', '/tmp', '/var/tmp', process.env.HOME].includes(directory)) throw new Error('Use a dedicated private credential directory');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const stat = lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o077)) throw new Error('Credential directory must be private');
  const token = value.trim();
  if (!token || token.length > 8192 || /[^\x21-\x7e]/.test(token)) throw new Error('Invalid provider credential payload');
  writeFileSync(target, token + '\n', { flag: 'wx', mode: 0o600 });
  return { stored: true, mode: '0600', secretPrinted: false };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (process.argv[2] !== 'receive' || !process.argv[3] || process.argv.length !== 4) throw new Error('Usage: provider-key.mjs receive PRIVATE_FILE');
  let bytes = 0; const chunks = [];
  for await (const chunk of process.stdin) { bytes += chunk.length; if (bytes > 8192) throw new Error('Credential input too large'); chunks.push(chunk); }
  console.log(JSON.stringify(receiveProviderKey(process.argv[3], Buffer.concat(chunks).toString('utf8'))));
}
