/**
 * EPUB automation runner — integration, end to end, with no database and no
 * real model.
 *
 *   1. Route: runnerRouteEnv hands the child ONE approved zero-cost route,
 *      with the provider policy body (OpenRouter's zero-price / no-data-
 *      collection pins); nothing when no route is approved.
 *   2. Secrets: PROVIDER_SECRET_ENV strips every provider key, including the
 *      GOOGLE_APPLICATION_CREDENTIALS_BASE64 service-account key.
 *   3. The REAL scripts/automation-runner.js, as the server spawns it, against
 *      a fake backend (status / record / bulk-import) and a fake model, on a
 *      generated two-question EPUB: questions are extracted through the
 *      approved route and imported; the record is closed.
 *   4. The REAL enhancer stops on a paid reply (cost > 0) and on a retired
 *      model (404) instead of retrying.
 *
 *   npx ts-node --transpile-only scripts/safety/automation-runner.test.ts
 */
/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-var-requires */
import http from 'http';
import os from 'os';
import path from 'path';
import { promises as fsp } from 'fs';
import { spawn } from 'child_process';
import type { AddressInfo } from 'net';

Object.assign(process.env, {
  REDIS_ENABLED: 'false',
  AI_PRIMARY_PROVIDER: 'groq',
  AI_SECONDARY_PROVIDER: 'openrouter',
  GROQ_ENABLED: 'true',
  GROQ_API_KEY: 'gsk_runnertestkeyrunnertestkey',
  GROQ_MODEL_TEXT: 'openai/gpt-oss-120b',
  GROQ_MODEL_FAST: 'openai/gpt-oss-20b',
  OPENROUTER_ENABLED: 'true',
  OPENROUTER_API_KEY: 'sk-or-v1-runnertestkeyrunnertest',
  OPENROUTER_MODEL_TEXT: 'dots-studio/dots-3-note-preview:free',
  GEMINI_ENABLED: 'false',
});

const { aiConfig, runnerRouteEnv, PROVIDER_SECRET_ENV } = require('../../src/ai');

let checks = 0;
let failures = 0;
function check(label: string, ok: boolean, detail = '') {
  checks++;
  if (ok) console.log(`  ✓ ${label}`);
  else {
    failures++;
    console.log(`  ✗ ${label}${detail ? `\n      ${detail}` : ''}`);
  }
}

const CHAPTER = `<?xml version="1.0" encoding="utf-8"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>Ch 1</title></head><body>
<h1>Chapter 1 Laws of Motion</h1>
<h2>Exercise 1.1</h2>
<p>1. A body of mass 2 kg moving at 10 m/s is brought to rest in 4 s. Find the force acting on it.</p>
<p>2. State Newton's second law of motion and write its mathematical form.</p>
</body></html>`;

async function makeEpub(file: string) {
  const JSZip = require('jszip');
  const zip = new JSZip();
  zip.file('mimetype', 'application/epub+zip');
  zip.file('META-INF/container.xml', `<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`);
  zip.file('OEBPS/content.opf', `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Class 11 Physics CBSE Test Book</dc:title><dc:creator>Runner Test</dc:creator><dc:identifier id="id">runner-test</dc:identifier><dc:subject>Physics</dc:subject></metadata><manifest><item id="c1" href="ch1.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="c1"/></spine></package>`);
  zip.file('OEBPS/ch1.xhtml', CHAPTER);
  await fsp.writeFile(file, await zip.generateAsync({ type: 'nodebuffer' }));
}

/** A fake model and a fake backend on one port. */
function fakes() {
  const state = {
    modelMode: 'ok' as 'ok' | 'paid' | 'retired',
    modelRequests: [] as any[],
    modelAuth: [] as string[],
    imported: [] as any[],
    records: [] as any[],
    updates: [] as any[],
  };
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => (raw += d));
    req.on('end', () => {
      const send = (status: number, body: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      const body = raw ? JSON.parse(raw) : {};
      const url = req.url || '';
      if (url.endsWith('/chat/completions')) {
        state.modelRequests.push(body);
        state.modelAuth.push(String(req.headers.authorization || ''));
        if (state.modelMode === 'retired') return send(404, { error: { message: 'model not found' } });
        const content = JSON.stringify({
          questions: [
            { question: 'A body of mass 2 kg moving at 10 m/s is brought to rest in 4 s. Find the force acting on it.', options: [], answer: '5 N', question_type: 'short', subject: 'Physics', topic_name: 'Laws of Motion', chapter_name: 'Laws of Motion', class: '11', board: 'CBSE', difficulty: 'easy', marks: 2, uncertain: false },
            { question: "State Newton's second law of motion and write its mathematical form.", options: [], answer: 'F = ma', question_type: 'short', subject: 'Physics', topic_name: 'Laws of Motion', chapter_name: 'Laws of Motion', class: '11', board: 'CBSE', difficulty: 'easy', marks: 2, uncertain: false },
          ],
        });
        return send(200, { choices: [{ message: { content }, finish_reason: 'stop' }], usage: { total_tokens: 50, ...(state.modelMode === 'paid' ? { cost: 0.0002 } : {}) } });
      }
      if (url === '/api/automation/status') return send(200, { success: true, status: { isEnabled: true, lastRun: null } });
      if (url === '/api/automation/status/reset') return send(200, { success: true });
      if (url === '/api/automation/record' && req.method === 'POST') {
        state.records.push(body);
        return send(200, { success: true, recordId: 'rec-1' });
      }
      if (url.startsWith('/api/automation/record/')) {
        state.updates.push(body);
        return send(200, { success: true });
      }
      if (url === '/api/automation/bulk-import-questions') {
        state.imported.push(...(body.questions || []));
        return send(200, { success: true, count: (body.questions || []).length });
      }
      send(404, { message: `unexpected ${req.method} ${url}` });
    });
  });
  return new Promise<{ port: number; state: typeof state; close: () => void }>((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve({ port: (server.address() as AddressInfo).port, state, close: () => server.close() })),
  );
}

function run(script: string, env: Record<string, string>, args: string[] = []): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [script, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    child.on('exit', (code) => resolve({ code, out }));
  });
}

async function main() {
  console.log('\n1. The route the child receives');
  const route = runnerRouteEnv('fast');
  check('one approved route: Groq fast model', route?.AI_RUNNER_MODEL === 'openai/gpt-oss-20b' && /groq/.test(route?.AI_RUNNER_BASE_URL || ''), JSON.stringify(route && { ...route, AI_RUNNER_API_KEY: '***' }));
  check('only that provider\'s key travels', route?.AI_RUNNER_API_KEY === process.env.GROQ_API_KEY);
  aiConfig.providers.groq.enabled = false;
  const or = runnerRouteEnv('fast');
  const orExtra = JSON.parse(or?.AI_RUNNER_EXTRA_BODY || '{}');
  check('OpenRouter route carries max_price 0 and data_collection deny', orExtra.provider?.max_price?.completion === 0 && orExtra.provider?.data_collection === 'deny', or?.AI_RUNNER_EXTRA_BODY);
  check('…and its reasoning control', orExtra.reasoning?.enabled === false);
  aiConfig.providers.openrouter.enabled = false;
  check('no approved route → null (the controller answers 503)', runnerRouteEnv('fast') === null);
  aiConfig.providers.groq.enabled = true;
  aiConfig.providers.openrouter.enabled = true;

  console.log('\n2. Secrets the child never inherits');
  const parentEnv: Record<string, string> = {
    GROQ_API_KEY: 'x', OPENROUTER_API_KEY: 'x', GEMINI_API_KEY: 'x', NVIDIA_API_KEY: 'x', OLLAMA_HOST: 'x',
    GOOGLE_APPLICATION_CREDENTIALS: 'x', GOOGLE_APPLICATION_CREDENTIALS_BASE64: 'x', PATH: 'p', MONGO_URI: 'm',
  };
  const inherited = Object.keys(parentEnv).filter((k) => !PROVIDER_SECRET_ENV.test(k));
  check('every provider key and Google credential is stripped', inherited.sort().join(',') === 'MONGO_URI,PATH', inherited.join(','));

  console.log('\n3. The real runner, end to end');
  const f = await fakes();
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'runner-test-'));
  try {
    await fsp.mkdir(path.join(root, 'class_11'));
    await makeEpub(path.join(root, 'class_11', 'physics-test.epub'));
    const childEnv: Record<string, string> = {
      ...Object.fromEntries(Object.entries(process.env).filter(([k, v]) => v !== undefined && !PROVIDER_SECRET_ENV.test(k))) as Record<string, string>,
      ...route!,
      AI_RUNNER_BASE_URL: `http://127.0.0.1:${f.port}/v1`,
      TARGET_FOLDER: 'class_11',
      SELECTED_FILES: JSON.stringify([]),
      EPUB_BASE_PATH: root,
      BACKEND_API_KEY: 'test-token',
      BACKEND_API_URL: `http://127.0.0.1:${f.port}`,
      AI_ENHANCER_CONCURRENCY: '1',
    };
    const r = await run(path.join(__dirname, '..', 'automation-runner.js'), childEnv);
    check('runner exits cleanly', r.code === 0, r.out.slice(-800));
    check('the model was called through the approved route', f.state.modelRequests.length > 0 && f.state.modelRequests.every((b) => b.model === 'openai/gpt-oss-20b'));
    check('with the route\'s key, JSON mode and the reasoning control', f.state.modelAuth.every((a) => a === `Bearer ${process.env.GROQ_API_KEY}`) && f.state.modelRequests.every((b) => b.response_format?.type === 'json_object' && b.reasoning_effort === 'low'));
    check('the book was recorded', f.state.records.length === 1 && /Physics/.test(JSON.stringify(f.state.records[0])), JSON.stringify(f.state.records));
    check('extracted questions were imported', f.state.imported.length >= 1 && f.state.imported.some((q) => /Newton|force/i.test(JSON.stringify(q))), `imported ${f.state.imported.length}`);
    check('the record was closed', f.state.updates.length >= 1, JSON.stringify(f.state.updates).slice(0, 200));

    console.log('\n4. The real enhancer refuses to spend or to retry a dead route');
    const probe = path.join(root, 'probe.js');
    await fsp.writeFile(
      probe,
      `const { createEnhancer } = require(${JSON.stringify(path.join(__dirname, '..', 'ai-enhancer.js'))});
       const e = createEnhancer();
       e.enhanceQuestions([{ text: '1. Define impulse.', blockType: 'question' }], { subject: 'Physics', chapter: 'Ch', class: '11', board: 'CBSE' }, { concurrency: 1 })
        .then((qs) => { console.log('RESULT', JSON.stringify({ n: qs.length, review: qs.every((q) => q.needsReview === true) })); })
        .catch((err) => { console.log('ERROR', JSON.stringify({ message: err.message, permanent: !!err.permanent })); });`,
    );
    for (const mode of ['paid', 'retired'] as const) {
      f.state.modelMode = mode;
      const before = f.state.modelRequests.length;
      const p = await run(probe, childEnv);
      const calls = f.state.modelRequests.length - before;
      check(`${mode === 'paid' ? 'a reply reporting a cost' : 'a 404 (retired model)'} is not retried (${calls} call)`, calls === 1, p.out.slice(-400));
      // Fail-soft by design: nothing AI-written comes back — the source text
      // returns flagged needsReview for a person to check.
      check('…and returns only the source text, flagged for human review', /RESULT \{"n":\d+,"review":true\}/.test(p.out), p.out.slice(-200));
    }
  } finally {
    f.close();
    await fsp.rm(root, { recursive: true, force: true });
  }

  console.log(`\n${failures ? '✗ FAILED' : '✓ PASSED'} — ${checks - failures}/${checks} checks\n`);
  process.exit(failures ? 1 : 0);
}

main().catch((err) => {
  console.error('\nharness error:', err);
  process.exit(1);
});
