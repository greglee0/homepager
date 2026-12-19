import path from 'node:path';
import { readJSON, writeCache } from './utils.js';

const BING = 'https://www.bing.com';

/** 默认抓取的 Bing 地区：不同地区每天的壁纸不一样，合起来每天能有好几张 */
const DEFAULT_MARKETS = ['zh-CN', 'en-US', 'ja-JP', 'en-GB', 'de-DE', 'fr-FR', 'en-IN', 'en-CA', 'en-AU', 'it-IT', 'es-ES', 'pt-BR'];

/**
 * 从 urlbase 中取出图片的唯一名称，用来给不同地区的同一张图去重
 *
 * 不同地区的后缀不一样，有 "_ZH-CN123"、"_EN-US123"，也有不带地区的 "_ROW123"，
 * 所以统一取第一个下划线之前的部分，例如：
 * "/th?id=OHR.FallLeaves_ZH-CN1234567" 和 "/th?id=OHR.FallLeaves_ROW7654321" → "OHR.FallLeaves"
 * @param {string} urlbase Bing 返回的 urlbase
 * @returns {string} 图片名称（小写）
 */
export function imageKey(urlbase) {
  const id = (urlbase.match(/id=([^&]+)/) || [])[1] || urlbase;
  return id.split('_')[0].toLowerCase();
}

/**
 * 清洗 Bing 壁纸标题：占位标题 Info 改用版权文字中的作品名。
 * @param {unknown} title Bing 返回的标题
 * @param {unknown} copyright Bing 返回的版权说明
 * @returns {string} 可展示的壁纸标题
 */
export function cleanWallpaperTitle(title, copyright) {
  const value = String(title || '').trim();
  if (value && !/^info$/i.test(value)) return value;
  return String(copyright || '')
    .replace(/\s*\(©[^)]*\)\s*$/i, '')
    .trim() || value;
}

/**
 * 请求某个地区从第 idx 天开始的 n 张壁纸
 * @param {string} mkt 地区
 * @param {number} idx 从几天前开始（0 为今天）
 * @param {number} n 数量，Bing 最多返回 8 张
 * @returns {Promise<object[]>} 原始图片列表
 */
async function fetchArchive(mkt, idx, n) {
  const url = `${BING}/HPImageArchive.aspx?format=js&idx=${idx}&n=${n}&mkt=${encodeURIComponent(mkt)}`;
  const res = await fetch(url, { headers: { 'User-Agent': 'homepager-build' }, signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`${res.status} ${res.statusText} (${mkt})`);
  const json = await res.json();
  if (!Array.isArray(json?.images) || !json.images.length || json.images.some((img) =>
    typeof img?.urlbase !== 'string' || !/^\/th\?id=OHR\.[\w-]+$/.test(img.urlbase) ||
    typeof (img.enddate || img.startdate) !== 'string' || !/^\d{8}$/.test(img.enddate || img.startdate),
  )) throw new Error(`图片响应格式异常 (${mkt}, idx=${idx})`);
  return json.images;
}

/**
 * 获取 Bing 壁纸列表（多个地区 × 最近约 15 天，去重后按日期倒序）
 *
 * 构建时请求，配合每日定时构建实现每天自动更新；失败时回退到 data/bing.json 缓存。
 * 列表第一张是今天默认地区（通常是 zh-CN）的壁纸。
 * @param {object} config 站点配置
 * @param {string} root 项目根目录
 * @param {{ offline?: boolean }} [opts] offline 为 true 时只读缓存
 * @returns {Promise<{ images: Array<{ id: string, desktop: string, mobile: string, thumb: string, title: string, copyright: string, link: string, date: string }> }|null>}
 */
export async function loadBing(config, root, opts = {}) {
  const cfg = config.wallpaper || {};
  if (!cfg.bing) return null;
  const cacheFile = path.join(root, 'data', 'bing.json');
  const cached = await readJSON(cacheFile);
  // 兼容旧版只有一张图的缓存格式
  const legacy = cached && !cached.images && cached.desktop ? { images: [{ id: cached.desktop, thumb: cached.desktop, ...cached }] } : cached;
  const cache = Array.isArray(legacy?.images) && legacy.images.every((img) => typeof img?.desktop === 'string' && typeof img?.mobile === 'string')
    ? {
        ...legacy,
        images: legacy.images.map((img) => (img.title === undefined ? img : { ...img, title: cleanWallpaperTitle(img.title, img.copyright) })),
      }
    : null;
  if (!cache) console.warn('  ⚠ Bing 缓存缺失或格式异常，使用默认渐变背景');
  if (opts.offline) return cache;

  const markets = cfg.markets?.length ? cfg.markets : DEFAULT_MARKETS;
  const tasks = markets.flatMap((mkt) => [fetchArchive(mkt, 0, 8), fetchArchive(mkt, 7, 8)]);
  const settled = await Promise.allSettled(tasks);
  settled.forEach((s, i) => {
    if (s.status === 'rejected') console.warn(`  ⚠ Bing ${markets[Math.floor(i / 2)]}/idx=${i % 2 ? 7 : 0}：${s.reason?.message || s.reason}（保留可用缓存）`);
  });
  const seen = new Map();
  const hashes = new Set();
  settled.forEach((s, i) => {
    if (s.status !== 'fulfilled') return;
    const mkt = markets[Math.floor(i / 2)];
    for (const img of s.value) {
      if (!img?.urlbase) continue;
      const key = imageKey(img.urlbase);
      // 同一张图只保留第一个地区（配置靠前的地区优先，中文标题优先）；名称或图片哈希相同都算重复
      if (seen.has(key) || (img.hsh && hashes.has(img.hsh))) continue;
      if (img.hsh) hashes.add(img.hsh);
      seen.set(key, {
        id: key,
        desktop: `${BING}${img.urlbase}_1920x1080.jpg`,
        mobile: `${BING}${img.urlbase}_1080x1920.jpg`,
        thumb: `${BING}${img.urlbase}_400x240.jpg`,
        copyright: img.copyright || '',
        title: cleanWallpaperTitle(img.title, img.copyright),
        link: img.copyrightlink && /^https?:/.test(img.copyrightlink) ? img.copyrightlink : BING,
        date: img.enddate || img.startdate || '',
        mkt,
      });
    }
  });

  if (!seen.size) {
    const reason = settled.find((s) => s.status === 'rejected')?.reason?.message || '没有图片';
    console.warn(`  ⚠ Bing 壁纸：${reason}（使用缓存）`);
    return cache;
  }
  // 按日期倒序；同一天保持地区顺序，保证第一张是今天的默认地区壁纸
  if (settled.some((s) => s.status === 'rejected')) {
    for (const img of cache?.images || []) {
      if (!seen.has(img.id)) seen.set(img.id, img);
    }
  }
  // idx=0 的默认市场图片优先；其它市场的日期可能因时区领先一天。
  const defaultImageId = settled[0]?.status === 'fulfilled'
    ? imageKey(settled[0].value[0].urlbase)
    : cache?.images?.find((img) => img.mkt === markets[0])?.id || null;
  const images = [...seen.values()]
    .map((img, order) => ({ img, order }))
    .sort((a, b) => {
      if (a.img.id === defaultImageId) return -1;
      if (b.img.id === defaultImageId) return 1;
      return String(b.img.date || '').localeCompare(String(a.img.date || '')) || a.order - b.order;
    })
    .map(({ img }) => img)
    .slice(0, cfg.max || 40);
  const data = { images, fetchedAt: new Date().toISOString() };
  await writeCache(cacheFile, data, 'Bing');
  const failed = settled.filter((s) => s.status === 'rejected').length;
  console.log(`  ✓ Bing 壁纸：${images.length} 张（${tasks.length - failed}/${tasks.length} 个请求成功）`);
  return data;
}
