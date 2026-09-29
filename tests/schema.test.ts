import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { validate, formatIssues, type JsonSchema } from '../server/src/util/schema.ts';
import { LineFramer, parseSse, sseFrame } from '../server/src/util/jsonrpc.ts';

describe('JSON Schema 検証', () => {
  const schema: JsonSchema = {
    type: 'object',
    properties: {
      sku: { type: 'string', pattern: '^[A-Z]{2}-\\d+$' },
      quantity: { type: 'integer', minimum: 1, maximum: 100 },
      customer: { type: 'string', default: '既定顧客' },
      category: { type: 'string', enum: ['hvac', 'parts', 'sensor'] },
      tags: { type: 'array', items: { type: 'string' } },
      nested: { type: 'object', properties: { flag: { type: 'boolean', default: false } } },
    },
    required: ['sku', 'quantity'],
  };

  test('正しい入力は通る', () => {
    const r = validate(schema, { sku: 'AC-1000', quantity: 2, category: 'hvac' });
    assert.equal(r.valid, true, formatIssues(r.issues));
  });

  test('必須項目の欠落を検出する', () => {
    const r = validate(schema, { sku: 'AC-1000' });
    assert.equal(r.valid, false);
    assert.match(formatIssues(r.issues), /quantity/);
  });

  test('default が適用される', () => {
    const r = validate(schema, { sku: 'AC-1000', quantity: 1 });
    assert.equal((r.value as Record<string, unknown>).customer, '既定顧客');
  });

  test('ネストした default も適用される', () => {
    const r = validate(schema, { sku: 'AC-1000', quantity: 1, nested: {} });
    assert.deepEqual((r.value as Record<string, { flag: boolean }>).nested, { flag: false });
  });

  test('default がある必須項目は欠落扱いにしない', () => {
    const s: JsonSchema = { type: 'object', properties: { a: { type: 'string', default: 'x' } }, required: ['a'] };
    const r = validate(s, {});
    assert.equal(r.valid, true);
    assert.equal((r.value as Record<string, unknown>).a, 'x');
  });

  test('型違反を検出する', () => {
    const r = validate(schema, { sku: 'AC-1000', quantity: 'たくさん' });
    assert.equal(r.valid, false);
    assert.match(formatIssues(r.issues), /型が不正/);
  });

  test('範囲・パターン・enum を検証する', () => {
    assert.equal(validate(schema, { sku: 'AC-1000', quantity: 0 }).valid, false);
    assert.equal(validate(schema, { sku: 'xx', quantity: 1 }).valid, false);
    assert.equal(validate(schema, { sku: 'AC-1000', quantity: 1, category: 'unknown' }).valid, false);
  });

  test('配列要素も検証する', () => {
    const r = validate(schema, { sku: 'AC-1000', quantity: 1, tags: ['ok', 3] });
    assert.equal(r.valid, false);
    assert.match(formatIssues(r.issues), /tags\[1\]/);
  });

  test('スキーマ未指定なら常に通る', () => {
    assert.equal(validate(undefined, { anything: true }).valid, true);
  });

  test('integer は number として許容される', () => {
    const s: JsonSchema = { type: 'object', properties: { n: { type: 'number' } } };
    assert.equal(validate(s, { n: 3 }).valid, true);
  });
});

describe('JSON-RPC 補助', () => {
  test('LineFramer は分割受信を復元する', () => {
    const f = new LineFramer();
    assert.deepEqual(f.push('{"jsonrpc":"2.0",'), []);
    const out = f.push('"id":1,"result":{}}\n{"jsonrpc":"2.0","id":2,"result":1}\n');
    assert.equal(out.length, 2);
    assert.equal((out[1] as { id: number }).id, 2);
  });

  test('LineFramer は JSON でない行を捨てる', () => {
    const f = new LineFramer();
    const out = f.push('server started\n{"jsonrpc":"2.0","id":1,"result":{}}\n');
    assert.equal(out.length, 1);
  });

  test('SSE フレームを生成して読み戻せる', async () => {
    const payload = { kind: 'status-update', state: 'working' };
    const text = sseFrame(payload, 'message');
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(text));
        controller.close();
      },
    });
    const events: unknown[] = [];
    for await (const ev of parseSse(stream)) events.push(JSON.parse(ev.data));
    assert.deepEqual(events, [payload]);
  });

  test('SSE は複数行 data を連結する', async () => {
    const raw = 'data: {"a":1,\ndata: "b":2}\n\n';
    const stream = new ReadableStream<Uint8Array>({
      start(c) { c.enqueue(new TextEncoder().encode(raw)); c.close(); },
    });
    const events: unknown[] = [];
    for await (const ev of parseSse(stream)) events.push(JSON.parse(ev.data));
    assert.deepEqual(events, [{ a: 1, b: 2 }]);
  });
});
