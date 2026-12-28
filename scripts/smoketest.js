'use strict';

// Smoke test: checks after a deployment that a site answers correctly. The workflow
// .github/workflows/deploy-azure.yml runs it twice: against the package on the runner
// before the deployment, and against the live site afterwards.
//
//   node scripts/smoketest.js --url https://secrets.example.com [options]
//
//   --build ID             expect this build ID (the file build-id of the package) in the answer
//                          of /healthz. The old version answers until the new one has started.
//   --support-url ADDRESS  expect a donation button with this address, or no button for "none"
//   --wait N               repeat the checks for up to N seconds until all succeed (default 0)

const { parseArgs } = require('node:util');

const text = { type: 'string', default: '' };
const { values } = parseArgs({ options: { url: text, build: text, wait: text, 'support-url': text } });
const { url, build, wait } = values;
const waitMs = Number(wait) * 1000;
const supportUrl = values['support-url'].trim();
const noButton = supportUrl.toLowerCase() === 'none';
if (!/^https?:\/\/[^/]/.test(url) || !(waitMs >= 0) || (supportUrl && !noButton && !URL.canParse(supportUrl))) {
  console.error('Usage: node scripts/smoketest.js --url https://host [--build ID] [--support-url ADDRESS] [--wait SECONDS]');
  process.exit(2);
}

async function get(route) {
  const res = await fetch(new URL(route, url), { redirect: 'manual', signal: AbortSignal.timeout(10_000) });
  return { status: res.status, headers: res.headers, body: await res.text() };
}

// Returns a description of the first problem, or nothing if every check succeeds.
async function findProblem() {
  const health = await get('/healthz');
  if (health.status !== 200) return `/healthz returned status ${health.status}`;
  const running = JSON.parse(health.body).build;
  if (build && running !== build) return `the new version is not answering (expected build ${build}, found ${running || 'none'})`;

  // During planned maintenance, the home page is a notice with status 503 and without the button.
  // The page that opens a secret is the ordinary page and remains available.
  let page = await get('/');
  if (page.status === 503 && page.headers.has('retry-after')) page = await get(`/s/${'A'.repeat(22)}`);
  if (page.status !== 200) return `the home page returned status ${page.status}`;
  if (!/^default-src 'none'/.test(page.headers.get('content-security-policy'))) return "the home page lacks Flicker's Content-Security-Policy header";
  if (page.headers.has('set-cookie')) return 'the home page sets a cookie';
  if (supportUrl) {
    const expected = noButton ? 'none' : new URL(supportUrl).href;
    const button = page.body.match(/<a class="tool" href="([^"]*)"/);
    const found = button ? button[1].replace(/&(amp|#39);/g, (_, c) => (c === 'amp' ? '&' : "'")) : 'none';
    if (found !== expected) return `the address of the donation button is ${found}, expected ${expected}`;
  }

  const privacy = await get('/privacy');
  if (privacy.status !== 200) return `/privacy returned status ${privacy.status}`;
  const challenge = await get('/api/challenge');
  if (challenge.status !== 200 || !JSON.parse(challenge.body).signature) return '/api/challenge returned no signed challenge';
}

(async () => {
  const start = Date.now();
  const seconds = () => Math.round((Date.now() - start) / 1000);
  let reported;
  for (;;) {
    const problem = await findProblem().catch((e) => `no valid answer (${e.cause?.code || e.message})`);
    if (!problem) return console.log(`Smoke test passed for ${url} after ${seconds()} s`);
    if (Date.now() - start >= waitMs) {
      process.exitCode = 1;
      return console.error(`Smoke test failed for ${url} after ${seconds()} s: ${problem}`);
    }
    if (problem !== reported) console.log(`${seconds()} s: ${problem}`);
    reported = problem;
    await new Promise((r) => setTimeout(r, Math.min(5000, waitMs / 10)));
  }
})();
