/**
 * ローカル検証用 REST API (在庫・受注)。
 *
 *   node samples/rest-demo/api.ts --port 4103
 *
 *   GET  /health
 *   GET  /openapi.json          … OpenAPI 3.1 定義 (コネクタの自動取り込み検証用)
 *   GET  /products              … 商品一覧 (category / q / limit)
 *   GET  /products/{sku}        … 商品 1 件
 *   GET  /inventory/{sku}       … 在庫数
 *   POST /orders                … 受注登録
 *   GET  /orders/{id}           … 受注 1 件
 *   GET  /stats                 … 集計
 *   GET  /flaky                 … 指定回数だけ 503 を返す (リトライ検証用)
 *   POST /flaky/reset           … flaky カウンタのリセット
 */
import { randomUUID } from 'node:crypto';
import { Router, HttpError } from '../../server/src/util/http.ts';

const portIdx = process.argv.indexOf('--port');
const PORT = portIdx >= 0 ? Number(process.argv[portIdx + 1]) : 4103;

interface Product { sku: string; name: string; category: string; unitPrice: number; stock: number; leadTimeDays: number }
interface Order { id: string; sku: string; quantity: number; customer: string; amount: number; status: string; createdAt: string }

const PRODUCTS: Product[] = [
  { sku: 'AC-1000', name: '業務用エアコン 10kW', category: 'hvac', unitPrice: 480000, stock: 12, leadTimeDays: 14 },
  { sku: 'AC-2000', name: '業務用エアコン 20kW', category: 'hvac', unitPrice: 890000, stock: 3, leadTimeDays: 30 },
  { sku: 'FL-100', name: '一次フィルタ', category: 'parts', unitPrice: 3200, stock: 480, leadTimeDays: 2 },
  { sku: 'FL-200', name: '高性能フィルタ HEPA', category: 'parts', unitPrice: 18500, stock: 64, leadTimeDays: 5 },
  { sku: 'SN-010', name: '温湿度センサ', category: 'sensor', unitPrice: 12800, stock: 0, leadTimeDays: 21 },
  { sku: 'SN-020', name: 'CO2 センサ', category: 'sensor', unitPrice: 24800, stock: 27, leadTimeDays: 10 },
  { sku: 'SV-001', name: '定期点検サービス (年間)', category: 'service', unitPrice: 240000, stock: 999, leadTimeDays: 0 },
];

const ORDERS = new Map<string, Order>();
let flakyCount = 0;

const OPENAPI = {
  openapi: '3.1.0',
  info: { title: 'Lab Inventory API', version: '1.0.0', description: 'AI 連携検証ラボのデモ在庫・受注 API' },
  servers: [{ url: `http://127.0.0.1:${PORT}` }],
  paths: {
    '/products': {
      get: {
        operationId: 'listProducts',
        summary: '商品一覧を取得する',
        description: 'カテゴリやキーワードで商品を絞り込む。category は hvac / parts / sensor / service。',
        parameters: [
          { name: 'category', in: 'query', required: false, schema: { type: 'string', enum: ['hvac', 'parts', 'sensor', 'service'] }, description: '商品カテゴリ' },
          { name: 'q', in: 'query', required: false, schema: { type: 'string' }, description: '商品名の部分一致' },
          { name: 'limit', in: 'query', required: false, schema: { type: 'integer', default: 20 }, description: '最大件数' },
        ],
      },
    },
    '/products/{sku}': {
      get: {
        operationId: 'getProduct',
        summary: '商品 1 件を取得する',
        parameters: [{ name: 'sku', in: 'path', required: true, schema: { type: 'string' }, description: '商品コード (例 AC-1000)' }],
      },
    },
    '/inventory/{sku}': {
      get: {
        operationId: 'getInventory',
        summary: '在庫数と納期を取得する',
        parameters: [{ name: 'sku', in: 'path', required: true, schema: { type: 'string' }, description: '商品コード' }],
      },
    },
    '/orders': {
      post: {
        operationId: 'createOrder',
        summary: '受注を登録する',
        description: '在庫を引き当てて受注を作成する。在庫不足の場合は 409 を返す。',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  sku: { type: 'string', description: '商品コード' },
                  quantity: { type: 'integer', description: '数量', minimum: 1 },
                  customer: { type: 'string', description: '顧客名' },
                },
                required: ['sku', 'quantity', 'customer'],
              },
            },
          },
        },
      },
    },
    '/orders/{id}': {
      get: {
        operationId: 'getOrder',
        summary: '受注 1 件を取得する',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
      },
    },
    '/stats': { get: { operationId: 'getStats', summary: '在庫と受注の集計を取得する' } },
  },
};

const router = new Router();

router.get('/health', () => ({ status: 'ok', service: 'lab-rest-demo', products: PRODUCTS.length, orders: ORDERS.size }));
router.get('/openapi.json', () => OPENAPI);

router.get('/products', (ctx) => {
  const category = ctx.query.get('category');
  const q = (ctx.query.get('q') ?? '').toLowerCase();
  const limit = Number(ctx.query.get('limit') ?? 20);
  let items = PRODUCTS;
  if (category) items = items.filter((p) => p.category === category);
  if (q) items = items.filter((p) => p.name.toLowerCase().includes(q) || p.sku.toLowerCase().includes(q));
  return { count: items.length, items: items.slice(0, limit) };
});

router.get('/products/:sku', (ctx) => {
  const p = PRODUCTS.find((x) => x.sku.toLowerCase() === ctx.params.sku.toLowerCase());
  if (!p) throw new HttpError(404, `商品が見つかりません: ${ctx.params.sku}`);
  return p;
});

router.get('/inventory/:sku', (ctx) => {
  const p = PRODUCTS.find((x) => x.sku.toLowerCase() === ctx.params.sku.toLowerCase());
  if (!p) throw new HttpError(404, `商品が見つかりません: ${ctx.params.sku}`);
  return {
    sku: p.sku, name: p.name, stock: p.stock, leadTimeDays: p.leadTimeDays,
    available: p.stock > 0,
    status: p.stock === 0 ? 'out_of_stock' : p.stock < 10 ? 'low' : 'ok',
  };
});

router.post('/orders', (ctx) => {
  const body = (ctx.body ?? {}) as { sku?: string; quantity?: number; customer?: string };
  if (!body.sku || !body.quantity || !body.customer) {
    throw new HttpError(400, 'sku / quantity / customer は必須です', { received: body });
  }
  const p = PRODUCTS.find((x) => x.sku.toLowerCase() === String(body.sku).toLowerCase());
  if (!p) throw new HttpError(404, `商品が見つかりません: ${body.sku}`);
  const qty = Number(body.quantity);
  if (qty <= 0) throw new HttpError(400, 'quantity は 1 以上である必要があります');
  if (p.stock < qty) throw new HttpError(409, `在庫不足です (${p.sku}: 在庫 ${p.stock} / 要求 ${qty})`, { sku: p.sku, stock: p.stock, requested: qty });

  p.stock -= qty;
  const order: Order = {
    id: `ORD-${randomUUID().slice(0, 8).toUpperCase()}`,
    sku: p.sku, quantity: qty, customer: String(body.customer),
    amount: p.unitPrice * qty, status: 'accepted', createdAt: new Date().toISOString(),
  };
  ORDERS.set(order.id, order);
  return order;
});

router.get('/orders/:id', (ctx) => {
  const o = ORDERS.get(ctx.params.id);
  if (!o) throw new HttpError(404, `受注が見つかりません: ${ctx.params.id}`);
  return o;
});

router.get('/orders', () => ({ count: ORDERS.size, items: [...ORDERS.values()] }));

router.get('/stats', () => {
  const byCategory: Record<string, { skus: number; stock: number; value: number }> = {};
  for (const p of PRODUCTS) {
    const c = (byCategory[p.category] ??= { skus: 0, stock: 0, value: 0 });
    c.skus += 1; c.stock += p.stock; c.value += p.stock * p.unitPrice;
  }
  const orders = [...ORDERS.values()];
  return {
    generatedAt: new Date().toISOString(),
    products: { total: PRODUCTS.length, outOfStock: PRODUCTS.filter((p) => p.stock === 0).map((p) => p.sku), byCategory },
    orders: { count: orders.length, amount: orders.reduce((a, o) => a + o.amount, 0) },
  };
});

router.get('/flaky', (ctx) => {
  const failTimes = Number(ctx.query.get('failTimes') ?? 1);
  flakyCount += 1;
  if (flakyCount <= failTimes) {
    throw new HttpError(503, `一時的な障害 (${flakyCount}/${failTimes} 回目)`, { attempt: flakyCount });
  }
  return { ok: true, attempts: flakyCount, message: 'リトライ後に成功しました' };
});

router.post('/flaky/reset', () => { flakyCount = 0; return { ok: true, flakyCount }; });

await router.listen(PORT);
process.stdout.write(`lab-rest-demo が http://127.0.0.1:${PORT} で待機中 (OpenAPI: /openapi.json)\n`);
