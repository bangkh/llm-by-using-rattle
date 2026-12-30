// Run with Node 24+ in a checkout of bangkh/llm-by-using-rattle.
// node shell/dev/compare-usage.mjs /path/to/llm-core-rattle
// Only isolated test directories and fabricated data are used. No provider is contacted.
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { readFileSync, existsSync } from 'node:fs';
import assert from 'node:assert/strict';

process.env.LLM_TMP ||= tmpdir();
const { CoreDriver, feed, tempData } = await import(pathToFileURL(resolve('shell/tests/core-driver.ts')).href);
const model = { id: 'p', label: 'Mock', endpoint: 'openrouter', provider_model: 'fake/p',
  enabled: true, context_window: 32000, tags: ['chat'], price: { input: 1000000, output: 1000000 } };

function amounts(dir) {
  const log = resolve(dir, 'reference-log.jsonl');
  if (existsSync(log)) return readFileSync(log, 'utf8').trim().split('\n').map(v => JSON.parse(v))
    .filter(v => ['hold', 'settle'].includes(v.k)).map(v => v.micro);
  const bytes = readFileSync(resolve(dir, 'log.bin'));
  const values = [];
  for (let i = 0; i < bytes.length;) {
    const head = bytes.readUInt32LE(i), body = bytes.readUInt32LE(i + 4);
    const obj = JSON.parse(bytes.toString('utf8', i + 8, i + 8 + head));
    if ('hold' in obj || 'settle' in obj) values.push(obj.micro);
    i += 12 + head + body;
  }
  return values;
}

async function run(name, literal, extra = '') {
  const data = tempData({ spend_limit: 3000, models: [model] });
  const core = new CoreDriver(data);
  async function ask(id) {
    core.send({ t: 'chat', id, conv: null, models: ['p'], text: '안녕' });
    return (await core.until(m => ['http_request', 'error'].includes(m.t), 15000)).at(-1);
  }
  try {
    core.send({ t: 'hello', version: '0.2' });
    assert.equal((await core.next(15000)).t, 'ready');
    const first = await ask('c1');
    assert.equal(first.t, 'http_request');
    const event = 'data: {' + extra + '"choices":[{"delta":{"content":"안녕하세요"}}],"usage":{"prompt_tokens":' + literal + ',"completion_tokens":7}}\n\ndata: [DONE]\n\n';
    feed(core, first.req, Buffer.from(event), 13);
    const done = (await core.until(m => m.t === 'done' || m.t === 'error', 15000)).at(-1);
    const [hold, settled] = amounts(data.dir);
    const next = await ask('c2');
    console.log(JSON.stringify({core: name, prompt_tokens_literal: literal, error_is_null: !!extra,
      result: done.code ?? done.t, usage: done.usage, hold, settled, next: next.code ?? next.t}));
  } finally {
    await core.close();
  }
}
const candidates = [['TypeScript', [process.execPath, resolve('shell/reference-core/main.ts')]]];
for (const file of process.argv.slice(2)) candidates.push([file.split('/').at(-1), [resolve(file)]]);
for (const [name, cmd] of candidates) {
  process.env.CORE_CMD = JSON.stringify(cmd);
  await run(name, '12');
  await run(name, '12.0');
  await run(name, '12', '"error":null,');
}
