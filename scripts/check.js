#!/usr/bin/env node
import { promises as fs } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from './build.js';
import { readJSON } from './lib/utils.js';
import { runRegressionChecks } from './lib/regression.js';
import config from '../site.config.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const problems = [];

/**
 * 收集对象中所有叶子节点的点号路径，用于比较两份语言文件是否一致
 * @param {object} obj 语言字典
 * @param {string} [prefix] 当前路径前缀
 * @returns {string[]} 路径列表
 */
function keysOf(obj, prefix = '') {
  return Object.entries(obj).flatMap(([k, v]) =>
    v && typeof v === 'object' && !Array.isArray(v) ? keysOf(v, `${prefix}${k}.`) : [`${prefix}${k}`],
  );
}

/**
 * 检查中英文语言文件的键是否完全一致
 */
async function checkI18n() {
  const zh = await readJSON(path.join(ROOT, 'src/i18n/zh.json'));
  const en = await readJSON(path.join(ROOT, 'src/i18n/en.json'));
  const a = new Set(keysOf(zh));
  const b = new Set(keysOf(en));
  [...a].filter((k) => !b.has(k)).forEach((k) => problems.push(`en.json 缺少键 ${k}`));
  [...b].filter((k) => !a.has(k)).forEach((k) => problems.push(`zh.json 缺少键 ${k}`));
}

/**
 * 用 node --check 检查前端脚本语法
 */
function checkJsSyntax() {
  try {
    execFileSync(process.execPath, ['--check', path.join(ROOT, 'src/assets/js/main.js')], { stdio: 'pipe' });
  } catch (err) {
    problems.push(`main.js 语法错误：${err.stderr?.toString().trim()}`);
  }
}

/**
 * 检查生成的 HTML 中引用的站内资源是否都存在
 * @param {string} outDir 构建输出目录
 * @param {string} base 部署子路径
 */
async function checkLinks(outDir, base) {
  const pages = ['index.html', 'en/index.html', '404.html'];
  for (const page of pages) {
    const html = await fs.readFile(path.join(outDir, page), 'utf8').catch(() => null);
    if (html == null) {
      problems.push(`缺少页面 ${page}`);
      continue;
    }
    if (!html.includes('<title>')) problems.push(`${page} 缺少 <title>`);
    if (/(?:https?:\/\/greglee0\.github\.io|http:\/\/blog\.greglee\.cn)\/homepager(?:[\/"'\s<#?]|$)/i.test(html)) {
      problems.push(`${page} 残留旧站点绝对地址`);
    }
    if (page !== '404.html') {
      const url = config.site.url.replace(/^http:/, 'https:').replace(/\/+$/, '') + (page === 'index.html' ? '/' : '/en/');
      if (!html.includes(`<link rel="canonical" href="${url}">`)) problems.push(`${page} canonical 错误`);
      for (const [lang, suffix] of [['zh-CN', '/'], ['en', '/en/'], ['x-default', '/']]) {
        if (!html.includes(`hreflang="${lang}" href="${config.site.url}${suffix}"`)) problems.push(`${page} 缺少正确的 ${lang} hreflang`);
      }
      const ld = html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/);
      try {
        if (JSON.parse(ld?.[1])['@type'] !== 'Person') throw new Error('类型错误');
      } catch {
        problems.push(`${page} Person JSON-LD 无效`);
      }
    }
    const refs = [...html.matchAll(/(?:href|src)="([^"#]+)"/g)].map((m) => m[1]);
    for (const ref of refs) {
      if (!ref.startsWith(base) || ref.startsWith('//')) continue;
      let rel = ref.slice(base.length);
      if (rel === '' || rel.endsWith('/')) rel += 'index.html';
      try {
        await fs.access(path.join(outDir, rel));
      } catch {
        problems.push(`${page} 引用了不存在的文件 ${ref}`);
      }
    }
    const ids = new Set([...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]));
    for (const [, id] of html.matchAll(/href="#([^"]+)"/g)) {
      if (!ids.has(id)) problems.push(`${page} 的锚点 #${id} 没有对应元素`);
    }
  }
}

/**
 * 扫描英文首页的可见文本，限制汉字只出现在明确列出的外部数据中
 * @param {string} outDir 构建输出目录
 */
async function checkEnglishHan(outDir) {
  const page = 'en/index.html';
  const raw = await fs.readFile(path.join(outDir, page), 'utf8');
  const data = raw.match(/<script>window\.__SITE__=([\s\S]*?)<\/script>/);
  const quotes = JSON.parse(data?.[1] || '{}').quotes || [];
  if (!Array.isArray(quotes)) problems.push(page + ' must contain a language-specific quote list');
  for (const quote of Array.isArray(quotes) ? quotes : []) {
    if (/[\u4e00-\u9fff]/.test((quote.text || '') + (quote.from || ''))) problems.push(page + ' contains undeclared Chinese in a local quote');
  }
  const html = raw
    .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, '')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, '');
  const tokens = html.match(/<!--[\s\S]*?-->|<![^>]*>|<\/?[a-z][^>]*>|[^<]+/gi) || [];
  const voidTags = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
  const stack = [];
  const external = [];

  for (const token of tokens) {
    if (token.startsWith('<!--') || token.startsWith('<!')) continue;
    const closing = token.match(/^<\/\s*([a-z][\w:-]*)/i);
    if (closing) {
      const index = stack.map((item) => item.tag).lastIndexOf(closing[1].toLowerCase());
      if (index >= 0) stack.length = index;
      continue;
    }
    const opening = token.match(/^<([a-z][\w:-]*)\b/i);
    if (opening) {
      const tag = opening[1].toLowerCase();
      const className = (token.match(/\bclass=["']([^"']*)["']/i) || [])[1] || '';
      if (!voidTags.has(tag) && !/\/\s*>$/.test(token)) stack.push({ tag, className: className.split(/\s+/) });
      continue;
    }

    const visibleText = token.replace(/&#(?:x([\da-f]+)|(\d+));/gi, (_, hex, dec) => {
      const code = parseInt(hex || dec, hex ? 16 : 10);
      return code <= 0x10ffff ? String.fromCodePoint(code) : '';
    });
    if (!/[\u4e00-\u9fff]/.test(visibleText)) continue;
    const classes = stack.flatMap((item) => item.className);
    const last = stack[stack.length - 1];
    let source = '';
    if (classes.includes('repo-card') && (classes.includes('repo-name') || classes.includes('repo-desc'))) source = 'GitHub repository names/descriptions (external data)';
    else if (classes.includes('notes')) source = 'GitHub release notes (external data)';
    else if (classes.includes('post-card') && ['h3', 'p'].includes(last?.tag)) source = 'Blog Atom post title/summary (external data)';
    else if (classes.includes('wallpaper-credit')) source = 'Bing wallpaper title (external data)';
    else if (classes.includes('friend') && (classes.includes('friend-avatar') || last?.tag === 'b')) source = 'Friend site name/avatar initial (external data)';
    const text = visibleText.replace(/\s+/g, ' ').trim();
    if (source) external.push({ source, text });
    else if (text) problems.push(page + ' contains undeclared Chinese text: ' + text);
  }

  console.log('ℹ ' + page + ' external-data Han whitelist: ' + external.length + ' text nodes');
  external.forEach(({ source, text }) => console.log('  - ' + source + ': ' + text));
}

/**
 * 完整检查：语言文件、脚本语法、离线构建、链接完整性
 */
async function main() {
  console.log('▶ 开始检查');
  await checkI18n();
  checkJsSyntax();
  await runRegressionChecks();
  const base = '/homepager/';
  const { outDir } = await build({ offline: true, base });
  await checkLinks(outDir, base);
  await checkEnglishHan(outDir);
  const manifest = await readJSON(path.join(outDir, 'manifest.webmanifest'));
  if (manifest?.start_url !== base || manifest?.scope !== base || !manifest?.icons?.length) problems.push('manifest 部署范围或图标缺失');
  for (const icon of manifest?.icons || []) {
    await fs.access(path.join(outDir, icon.src.slice(base.length))).catch(() => problems.push(`manifest 图标不存在：${icon.src}`));
  }
  const sitemap = await fs.readFile(path.join(outDir, 'sitemap.xml'), 'utf8');
  for (const suffix of ['/', '/en/']) {
    if (!sitemap.includes(`<loc>${config.site.url}${suffix}</loc><lastmod>`)) problems.push(`sitemap 缺少 ${suffix} 或 lastmod`);
  }
  if (problems.length) {
    console.error(`✗ 发现 ${problems.length} 个问题：\n  - ${problems.join('\n  - ')}`);
    process.exit(1);
  }
  console.log('✓ 检查通过');
}

main().catch((err) => {
  console.error(`✗ ${err.message}`);
  process.exit(1);
});
