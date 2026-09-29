import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { getPath, render, renderValue, evalCondition } from '../server/src/util/template.ts';

const ctx = {
  input: { name: '田中', count: 3, tags: ['a', 'b'] },
  steps: {
    fetch: { status: 'succeeded', output: { text: 'hello', data: { items: [{ sku: 'A-1' }, { sku: 'B-2' }], count: 2 } } },
    judge: { status: 'succeeded', output: { data: { score: 0.82, level: 'high' } } },
    jp: { status: 'succeeded', output: { data: { 本文: 'レポート本文', 判定: '公開可' } } },
  },
  vars: { 作成者: 'ラボ' },
  env: { SOME_ENV: 'x' },
};

describe('パス解決', () => {
  test('ネストしたオブジェクトを辿れる', () => {
    assert.equal(getPath(ctx, 'steps.fetch.output.text'), 'hello');
    assert.equal(getPath(ctx, 'steps.judge.output.data.score'), 0.82);
  });

  test('配列添字を解決できる', () => {
    assert.equal(getPath(ctx, 'steps.fetch.output.data.items[1].sku'), 'B-2');
  });

  test('存在しないパスは undefined', () => {
    assert.equal(getPath(ctx, 'steps.none.output.text'), undefined);
    assert.equal(getPath(ctx, 'steps.fetch.output.text.deep'), undefined);
  });

  test('日本語のプロパティ名も解決できる', () => {
    assert.equal(getPath(ctx, 'steps.jp.output.data.本文'), 'レポート本文');
    assert.equal(getPath(ctx, 'vars.作成者'), 'ラボ');
  });
});

describe('テンプレート展開', () => {
  test('文字列に埋め込める', () => {
    assert.equal(renderValue('こんにちは ${{ input.name }} さん', ctx), 'こんにちは 田中 さん');
  });

  test('式のみの場合は生の値を返す', () => {
    const v = renderValue('${{ steps.fetch.output.data.items }}', ctx);
    assert.ok(Array.isArray(v));
    assert.equal((v as unknown[]).length, 2);
  });

  test('未解決の値は空文字になる', () => {
    assert.equal(renderValue('[${{ steps.none.output.text }}]', ctx), '[]');
  });

  test('オブジェクトを再帰的に展開する', () => {
    const out = render({ a: '${{ input.name }}', b: { c: ['${{ input.count }}'] } }, ctx);
    assert.deepEqual(out, { a: '田中', b: { c: [3] } });
  });

  test('パイプが適用される', () => {
    assert.equal(renderValue('${{ steps.fetch.output.data.items | length }}', ctx), 2);
    assert.equal(renderValue('${{ input.name | upper }}', ctx), '田中');
    assert.equal(renderValue('${{ input.tags | join:- }}', ctx), 'a-b');
    assert.equal(renderValue('${{ steps.none.output.x | default:なし }}', ctx), 'なし');
    assert.equal(renderValue('${{ steps.judge.output.data | json }}', ctx), '{"score":0.82,"level":"high"}');
  });

  test('未知のパイプはエラーになる', () => {
    assert.throws(() => renderValue('${{ input.name | nosuch }}', ctx), /未知のパイプ/);
  });
});

describe('条件式', () => {
  test('数値比較', () => {
    assert.equal(evalCondition('steps.judge.output.data.score >= 0.7', ctx), true);
    assert.equal(evalCondition('steps.judge.output.data.score > 0.9', ctx), false);
  });

  test('文字列比較', () => {
    assert.equal(evalCondition("steps.judge.output.data.level == 'high'", ctx), true);
    assert.equal(evalCondition("steps.judge.output.data.level != 'low'", ctx), true);
  });

  test('論理演算と括弧', () => {
    assert.equal(evalCondition("steps.judge.output.data.score >= 0.7 && steps.fetch.status == 'succeeded'", ctx), true);
    assert.equal(evalCondition("(steps.judge.output.data.score < 0.5) || steps.fetch.output.data.count == 2", ctx), true);
    assert.equal(evalCondition('!(steps.judge.output.data.score >= 0.7)', ctx), false);
  });

  test('contains / startsWith / matches', () => {
    assert.equal(evalCondition("steps.fetch.output.text contains 'ell'", ctx), true);
    assert.equal(evalCondition("steps.fetch.output.text startsWith 'he'", ctx), true);
    assert.equal(evalCondition("steps.judge.output.data.level matches '^hi'", ctx), true);
    assert.equal(evalCondition("input.tags contains 'b'", ctx), true);
  });

  test('日本語プロパティ名を含む条件', () => {
    assert.equal(evalCondition("steps.jp.output.data.本文 != ''", ctx), true);
    assert.equal(evalCondition("steps.jp.output.data.判定 == '公開可'", ctx), true);
  });

  test('未定義は偽として扱う', () => {
    assert.equal(evalCondition("steps.none.output.text != ''", ctx), false);
  });

  test('不正な式はエラーになる', () => {
    assert.throws(() => evalCondition("steps.a == 'x", ctx), /閉じられていない文字列/);
    assert.throws(() => evalCondition('(steps.a == 1', ctx), /閉じ括弧/);
  });

  test('eval は使われない (任意コードが実行されない)', () => {
    assert.throws(() => evalCondition('process.exit(1)', ctx));
  });
});

describe('複数プレースホルダ', () => {
  test('1 文字列に複数の式があっても個別に展開される', () => {
    assert.equal(renderValue('${{ input.name }}-${{ input.count }}', ctx), '田中-3');
    assert.equal(renderValue('${{ input.count }}${{ input.count }}', ctx), '33');
  });

  test('単一の式のみなら型を保った値を返す', () => {
    assert.equal(renderValue('${{ input.count }}', ctx), 3);
    assert.equal(typeof renderValue('${{ input.count }}', ctx), 'number');
  });

  test('前後に文字があると文字列化される', () => {
    assert.equal(renderValue('n=${{ input.count }}', ctx), 'n=3');
  });
});
