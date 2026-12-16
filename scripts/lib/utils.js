import { promises as fs } from 'node:fs';
import path from 'node:path';

/**
 * 转义 HTML 特殊字符，防止配置或接口数据中的内容破坏页面结构
 * @param {unknown} value 任意值
 * @returns {string} 转义后的字符串
 */
export function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * 从双语字段中取出当前语言的值
 * @param {string|object|Array} value 字符串、{ zh, en } 对象或数组
 * @param {string} lang 语言代码
 * @returns {*} 当前语言对应的值，缺失时回退到中文
 */
export function pick(value, lang) {
  if (value && typeof value === 'object' && !Array.isArray(value) && ('zh' in value || 'en' in value)) {
    return value[lang] ?? value.zh ?? value.en;
  }
  return value;
}

/**
 * 按点号路径读取 i18n 文本，并替换 {name} 形式的占位符
 * @param {object} dict 语言字典
 * @param {string} key 例如 "footer.running"
 * @param {object} [vars] 占位符变量
 * @returns {string} 翻译后的文本，找不到时返回 key 本身
 */
export function translate(dict, key, vars = {}) {
  const raw = key.split('.').reduce((obj, k) => (obj == null ? obj : obj[k]), dict);
  if (typeof raw !== 'string') return key;
  return raw.replace(/\{(\w+)\}/g, (_, name) => (name in vars ? vars[name] : `{${name}}`));
}

/**
 * 读取 JSON 文件，文件不存在或解析失败时返回默认值
 * @param {string} file 文件路径
 * @param {*} fallback 默认值
 * @returns {Promise<*>} 解析结果
 */
export async function readJSON(file, fallback = null) {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch {
    return fallback;
  }
}

/**
 * 写入文件，自动创建上级目录
 * @param {string} file 文件路径
 * @param {string|Buffer} content 文件内容
 */
export async function writeFile(file, content) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, content);
}

/**
 * 递归复制目录
 * @param {string} src 源目录
 * @param {string} dest 目标目录
 */
export async function copyDir(src, dest) {
  await fs.mkdir(dest, { recursive: true });
  for (const entry of await fs.readdir(src, { withFileTypes: true })) {
    const from = path.join(src, entry.name);
    const to = path.join(dest, entry.name);
    if (entry.isDirectory()) await copyDir(from, to);
    else await fs.copyFile(from, to);
  }
}

/**
 * 保守压缩 CSS：保护字符串、转义和 url，仅删除整行注释并收拢结构空白
 * 保留行内注释，避免把词法单元粘连，或把复合选择器变成后代选择器。
 * @param {string} css 原始 CSS
 * @returns {string} 压缩后的 CSS
 */
export function minifyCss(css) {
  const keep = [];
  const masked = css.replace(/"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|url\((?:"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|\\[\s\S]|[^)"'\\])*\)|\/\*[\s\S]*?\*\/|\\(?:[0-9a-f]{1,6}(?:\r\n|[\t\n\f\r ])?|[\s\S])/gi, (token, offset) => {
    if (token.startsWith('/*') && /(?:^|\n)[\t ]*$/.test(css.slice(0, offset)) && /^[\t ]*(?:\r?\n|$)/.test(css.slice(offset + token.length))) return '';
    keep.push(token);
    return `\u0000${keep.length - 1}\u0000`;
  });
  return masked
    .replace(/[\t\n\f\r ]+/g, ' ')
    .replace(/\s*([{};])\s*/g, '$1')
    .trim()
    .replace(/\u0000(\d+)\u0000/g, (_, i) => keep[Number(i)]);
}

/**
 * 仅压缩 head 的标签间空白，原样保留 body 及原始文本标签
 * body 的 white-space 可能由样式表、继承或脚本决定，零依赖构建不猜测其布局。
 * @param {string} html 原始 HTML
 * @returns {string} 压缩后的 HTML
 */
export function minifyHtml(html) {
  const keep = [];
  let prefix = 'minify-keep-';
  while (html.includes(prefix)) prefix += 'x';
  const masked = html.replace(/<(script|style|title|pre|textarea)\b[^>]*>[\s\S]*?<\/\1\s*>|<!--[\s\S]*?-->|"[^"]*"|'[^']*'/gi, (token) => {
    keep.push(token);
    return `<${prefix}${keep.length - 1}>`;
  });
  return masked
    .replace(/<head\b[^>]*>[\s\S]*?<\/head>/i, (head) => head.replace(/>\s+</g, '><'))
    .replace(new RegExp(`<${prefix}(\\d+)>`, 'g'), (_, i) => keep[Number(i)]);
}

/** 写入可再生的数据缓存；磁盘只读或缓存写入失败不应中断页面构建。 */
export async function writeCache(file, data, label) {
  try {
    await writeFile(file, JSON.stringify(data, null, 2) + '\n');
  } catch (err) {
    console.warn(`  ⚠ ${label} 缓存写入失败：${err.message}（本次仍使用已获取的数据）`);
  }
}
