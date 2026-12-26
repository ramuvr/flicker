#!/usr/bin/env node
'use strict';

// Command-line client: creates a one-time link through the API.
//
//   echo -n "the secret" | FLICKER_URL=https://secrets.example.com FLICKER_API_KEY=fk_... \
//     node clients/cli/flicker.js create --expires 1h
//   FLICKER_URL=... FLICKER_API_KEY=... node clients/cli/flicker.js usage
//
// The secret is read from standard input, never from the command line, so it does not
// end up in shell history or the process list. The link is printed to standard output.

const { loadConfig, createSecretLink, getUsage, EXPIRY_PRESETS } = require('../lib/flicker-client.js');

const USAGE = `Usage: flicker create [--expires ${Object.keys(EXPIRY_PRESETS).join('|')}]
       flicker usage
create: reads the secret from standard input and prints a one-time link.
usage:  shows this month's links created, monthly quota and rate limit for your key.
Settings (environment): FLICKER_URL, FLICKER_API_KEY.`;

async function readStdin() {
  if (process.stdin.isTTY) process.stderr.write('Type or paste the secret, then press Ctrl-D (Ctrl-Z then Enter on Windows):\n');
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return Buffer.concat(chunks).toString('utf8');
}

(async () => {
  const [command, ...rest] = process.argv.slice(2);
  if (command === 'usage' && rest.length === 0) {
    try {
      const u = await getUsage(loadConfig());
      const quota = u.monthlyQuota === null ? 'no monthly quota' : `${u.remaining} of ${u.monthlyQuota} left`;
      process.stdout.write(`${u.month}: ${u.linksCreated} links created (${quota}); rate limit ${u.ratePerMinute}/min; key ${u.keyExpiresAt ? `expires ${u.keyExpiresAt.slice(0, 10)}` : 'does not expire'}\n`);
    } catch (e) {
      console.error(`Error: ${e.message}`);
      process.exit(1);
    }
    return;
  }
  if (command !== 'create') {
    console.error(USAGE);
    process.exit(command === '--help' || command === '-h' ? 0 : 2);
  }
  let expires = '24h';
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--expires' && rest[i + 1]) expires = rest[++i];
    else {
      console.error(`Unknown argument "${rest[i]}". The secret is read from standard input, not the command line.\n${USAGE}`);
      process.exit(2);
    }
  }
  try {
    const config = loadConfig();
    const text = await readStdin();
    const { link, expiresAt } = await createSecretLink(text, expires, config);
    process.stdout.write(`${link}\n`);
    process.stderr.write(`One-time link created; it expires ${expiresAt} or when first opened.\n`);
  } catch (e) {
    console.error(`Error: ${e.message}`);
    process.exit(1);
  }
})();
