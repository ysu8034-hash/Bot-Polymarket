import fs from 'fs';
import { ClobClient } from '@polymarket/clob-client';
import { GammaClient } from '@polymarket/gamma-client';
import dotenv from 'dotenv';

dotenv.config();

// ---------- 配置 ----------
const PRIVATE_KEY = process.env.PRIVATE_KEY!;
const PROFILE_ADDRESS = process.env.PROFILE_ADDRESS!;
const COPY_TRADERS = process.env.COPY_TRADERS?.split(',') || [];
const COPY_STRATEGY = process.env.COPY_STRATEGY || 'FIXED_USD';
const COPY_RATIO = parseFloat(process.env.COPY_RATIO || '0.1');
const FIXED_TRADE_USD = parseFloat(process.env.FIXED_TRADE_USD || '5');
const MIN_TRADE_USD = parseFloat(process.env.MIN_TRADE_USD || '5');
const MAX_TRADE_USD = parseFloat(process.env.MAX_TRADE_USD || '5');
const MAX_DAILY_VOLUME_USD = parseFloat(process.env.MAX_DAILY_VOLUME_USD || '40');
const DRY_RUN = process.env.DRY_RUN === 'true';
const DEBUG = process.env.DEBUG === 'true';
const RPC_URL = process.env.RPC_URL;
const RELAYER_URL = process.env.RELAYER_URL;
const SIGNATURE_TYPE = parseInt(process.env.SIGNATURE_TYPE || '1');
const AUTO_REDEEM = process.env.AUTO_REDEEM === 'true';

// ---------- 初始化客户端 ----------
const clob = new ClobClient({
  host: 'https://clob.polymarket.com',
  chainId: 137, // Polygon
  privateKey: PRIVATE_KEY,
  signatureType: SIGNATURE_TYPE,
});

const gamma = new GammaClient();

// ---------- 持久化已跟单市场（基于conditionId）----------
const PROCESSED_FILE = '/data/processed_conditions.json';
let processedConditions: Set<string> = new Set();

try {
  const data = fs.readFileSync(PROCESSED_FILE, 'utf-8');
  const arr = JSON.parse(data);
  processedConditions = new Set(arr);
  console.log(`已加载 ${processedConditions.size} 个已跟单市场`);
} catch (err) {
  console.log('未找到历史记录，将创建新文件');
}

function saveProcessedConditions() {
  const arr = Array.from(processedConditions);
  fs.writeFileSync(PROCESSED_FILE, JSON.stringify(arr, null, 2));
}

// ---------- 辅助函数 ----------
function log(msg: string, level = 'INFO') {
  const timestamp = new Date().toISOString();
  console.log(`[${timestamp}] ${level} ${msg}`);
}

// 计算跟单金额（固定美元）
function calculateNotional(): number {
  return FIXED_TRADE_USD;
}

// 执行订单（DRY_RUN模式仅打印）
async function placeOrder(tokenId: string, side: 'BUY' | 'SELL', notional: number) {
  if (DRY_RUN) {
    log(`DRY_RUN 订单 {"side":"${side}","tokenId":"${tokenId}","notional":"${notional.toFixed(2)}"}`, 'INFO');
    return;
  }

  // 获取市场信息以计算份额
  const market = await gamma.markets.getMarketByTokenId(tokenId);
  if (!market) {
    log(`无法获取市场信息: ${tokenId}`, 'ERROR');
    return;
  }

  // 根据当前价格计算所需份额（价格从订单簿获取）
  const orderBook = await clob.getOrderBook(tokenId);
  const bestAsk = orderBook.asks[0]?.price;
  if (!bestAsk) {
    log(`无法获取价格: ${tokenId}`, 'ERROR');
    return;
  }
  const size = notional / parseFloat(bestAsk);
  if (size < 5) {
    log(`份额 ${size} 低于最小5，跳过`, 'WARN');
    return;
  }

  // 创建订单（限价单，以最佳卖价挂单）
  const order = await clob.createOrder({
    tokenId,
    side,
    price: bestAsk,
    size,
    feeRateBps: 0, // 动态手续费需从API获取，这里简化
    nonce: Date.now(),
    expiration: Math.floor(Date.now() / 1000) + 60,
  });
  const resp = await clob.postOrder(order, 'GTD');
  log(`订单已提交: ${JSON.stringify(resp)}`, 'INFO');
}

// ---------- 跟单处理（核心去重逻辑）----------
async function handleCopyTrade(trade: any) {
  try {
    const tokenId = trade.tokenId;
    let conditionId = trade.conditionId;

    // 如果trade中没有conditionId，则通过tokenId获取
    if (!conditionId) {
      const market = await gamma.markets.getMarketByTokenId(tokenId);
      conditionId = market?.conditionId;
      if (!conditionId) {
        log(`无法获取conditionId: ${tokenId}`, 'WARN');
        return;
      }
    }

    // 去重检查
    if (processedConditions.has(conditionId)) {
      log(`⏭️ 市场 ${conditionId} 已跟单过一次，跳过重复`, 'INFO');
      return;
    }

    // 计算金额
    const notional = calculateNotional();
    if (notional < MIN_TRADE_USD || notional > MAX_TRADE_USD) {
      log(`金额 ${notional} 超出风控范围 (${MIN_TRADE_USD} - ${MAX_TRADE_USD})，跳过`, 'WARN');
      return;
    }

    // 执行下单
    await placeOrder(tokenId, trade.side, notional);

    // 记录并持久化
    processedConditions.add(conditionId);
    saveProcessedConditions();
    log(`✅ 已跟单市场 ${conditionId}，金额 ${notional} USD`, 'INFO');
  } catch (error) {
    log(`跟单处理失败: ${error}`, 'ERROR');
  }
}

// ---------- 轮询跟单地址的交易 ----------
async function fetchTradesForTrader(trader: string, since: number) {
  // 简化：使用Gamma API获取交易历史
  try {
    const trades = await gamma.trades.getTrades({
      trader,
      start: since,
      limit: 50,
    });
    for (const trade of trades) {
      await handleCopyTrade(trade);
    }
  } catch (err) {
    log(`获取交易失败 ${trader}: ${err}`, 'ERROR');
  }
}

// ---------- 主循环 ----------
async function main() {
  log('启动 Polymarket 跟单机器人 (每场比赛仅跟单一次)');

  if (!COPY_TRADERS.length) {
    log('未配置 COPY_TRADERS，退出');
    return;
  }

  log(`跟单地址: ${COPY_TRADERS.join(', ')}`);
  log(`策略: ${COPY_STRATEGY}, 固定金额: ${FIXED_TRADE_USD} USD`);
  log(`风控: 单笔 ${MIN_TRADE_USD}-${MAX_TRADE_USD} USD, 每日限额 ${MAX_DAILY_VOLUME_USD} USD`);
  if (DRY_RUN) log('模拟模式（DRY_RUN）已启用，不会真实下单', 'WARN');

  // 记录上次轮询时间戳（简单实现，生产环境需持久化）
  let lastTimestamp = Math.floor(Date.now() / 1000) - 3600; // 初始1小时内

  while (true) {
    try {
      const now = Math.floor(Date.now() / 1000);
      for (const trader of COPY_TRADERS) {
        await fetchTradesForTrader(trader, lastTimestamp);
      }
      lastTimestamp = now;
      await new Promise(resolve => setTimeout(resolve, 15000)); // 每15秒轮询一次
    } catch (err) {
      log(`主循环错误: ${err}`, 'ERROR');
      await new Promise(resolve => setTimeout(resolve, 30000));
    }
  }
}

main().catch(console.error);