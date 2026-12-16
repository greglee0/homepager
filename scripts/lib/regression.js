import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { minifyCss, minifyHtml, writeCache } from './utils.js';
import { parseFeed, parseJsonFeed, loadPosts } from './feed.js';
import { loadBing } from './bing.js';
import { loadGithubData } from './github.js';

/** 验证空白敏感内容、Atom 链接选择及独立接口失败时的缓存回退。 */
export async function runRegressionChecks() {
  const body = '<body><pre>  a\n b</pre><textarea> a\n b </textarea><div style="white-space: pre">  x\n  <b> y </b>  z</div><span>a</span> <span>b</span><script>var s = "a  b";</script><style>.x { white-space: pre; }</style></body>';
  const html = '<head>\n <title>a  b</title>\n <script>var s = " >  < ";</script>\n <style>.a { content: "  > <  "; }</style>\n <meta charset="utf-8">\n </head>' + body;
  const minified = minifyHtml(html);
  assert.equal(minified.slice(minified.indexOf('<body>')), body);
  assert.ok(minified.includes('<title>a  b</title>'));
  assert.ok(minified.includes('<script>var s = " >  < ";</script>'));
  assert.ok(minified.includes('<style>.a { content: "  > <  "; }</style>'));
  assert.ok(minified.length < html.length);
  const tricky = '<head>\n<meta content=" >  < ">\n<script>var s="</head> >  < ";</script>\n</head><body></body>';
  assert.ok(minifyHtml(tricky).includes('<meta content=" >  < ">'));
  assert.ok(minifyHtml(tricky).includes('<script>var s="</head> >  < ";</script>'));
  const css = '/* heading */\n.a :hover { content: "  /* text */  "; width: calc(100% - 2px); background: url("data:image/svg+xml,a  b"); }\n.b/**/.c { --label: " a  b "; }';
  const compact = minifyCss(css);
  for (const preserved of ['.a :hover', '"  /* text */  "', 'calc(100% - 2px)', 'url("data:image/svg+xml,a  b")', '.b/**/.c', '" a  b "']) assert.ok(compact.includes(preserved), preserved);
  assert.ok(!compact.includes('heading'));
  const atom = '<feed><entry><title>A &amp; B &#x4e2d;</title><link rel="self" href="/api/1"/><link rel="alternate" href="/posts/1/?a=1&amp;b=2"/><published>2026-01-23T04:13:33Z</published><summary>hello</summary></entry><entry><title>bad</title><link href="http://["/></entry></feed>';
  assert.deepEqual(parseFeed(atom, 'https://blog.greglee.cn/atom.xml'), [{ title: 'A & B 中', url: 'https://blog.greglee.cn/posts/1/?a=1&b=2', date: '2026-01-23T04:13:33.000Z', summary: 'hello' }]);
  assert.throws(() => parseJsonFeed('{"items":{}}', 'https://example.com/feed.json'), /数组/);

  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'homepager-check-'));
  const originalFetch = globalThis.fetch;
  const originalWarn = console.warn;
  const originalLog = console.log;
  const warnings = [];
  console.warn = (...args) => warnings.push(args.join(' '));
  console.log = () => {};
  try {
    await fs.mkdir(path.join(root, 'data'));
    const github = { user: null, repos: [], featured: {}, contributions: null, releases: {}, fetchedAt: 'cached' };
    const posts = { posts: [{ title: 'cache', url: 'https://example.com/post', date: null, summary: '' }], source: 'cached', fetchedAt: 'cached' };
    const bing = { images: [{ id: 'cached', desktop: 'https://www.bing.com/cached.jpg', mobile: 'https://www.bing.com/cached-mobile.jpg', date: '20260101' }] };
    for (const [name, data] of Object.entries({ github, posts, bing })) await fs.writeFile(path.join(root, 'data', name + '.json'), JSON.stringify(data));
    const config = { profile: { github: 'test' }, projects: [{ repo: 'test/repo' }], releases: [{ repo: 'test/repo' }], wallpaper: { bing: true, markets: ['zh-CN'] }, blog: { feeds: ['https://example.com/atom.xml'] } };
    for (const mode of ['network', 'timeout', 'rate-limit', 'invalid-json', 'invalid-shape']) {
      let requests = 0;
      globalThis.fetch = async (url, options) => {
        requests++;
        assert.ok(options.signal instanceof AbortSignal, '每个网络请求都必须带超时信号');
        if (mode === 'network') throw new Error('network unavailable');
        if (mode === 'timeout') throw new DOMException('request timed out', 'TimeoutError');
        if (mode === 'rate-limit') return new Response('limited', { status: 429, statusText: 'Too Many Requests' });
        return new Response(mode === 'invalid-json' ? '{bad json' : '{}');
      };
      assert.deepEqual(await loadGithubData(config, root), github, mode + ': GitHub');
      assert.deepEqual(await loadBing(config, root), bing, mode + ': Bing');
      assert.deepEqual(await loadPosts(config, root), posts, mode + ': feed');
      assert.ok(requests >= 7);
    }
    const user = { login: 'test', avatar_url: 'https://avatars.githubusercontent.com/u/1', public_repos: 1, followers: 2, following: 3 };
    const repo = { full_name: 'test/repo', name: 'repo', html_url: 'https://github.com/test/repo', stargazers_count: 4, forks_count: 1 };
    globalThis.fetch = async (url, options) => {
      assert.ok(options.signal instanceof AbortSignal);
      if (url.includes('bing.com')) {
        if (url.includes('idx=7')) return new Response('limited', { status: 429 });
        return Response.json({ images: [{ urlbase: '/th?id=OHR.Fresh_ZH-CN123', enddate: '20261216', title: 'fresh' }] });
      }
      if (url.includes('example.com')) return new Response(atom);
      if (url.endsWith('/graphql')) return Response.json({ data: { user: { contributionsCollection: { contributionCalendar: { totalContributions: 1, weeks: [{ contributionDays: [{ date: '2026-12-16', contributionCount: 1, contributionLevel: 'FIRST_QUARTILE' }] }] } } } } });
      if (url.includes('/releases?')) return Response.json([{ tag_name: 'v1', html_url: 'https://github.com/test/repo/releases/v1', assets: [], body: '- test' }]);
      if (url.includes('/repos?')) return Response.json([repo]);
      return Response.json(url.includes('/users/') ? user : repo);
    };
    const freshGithub = await loadGithubData(config, root);
    assert.equal(freshGithub.user.login, 'test');
    assert.equal(freshGithub.repos[0].stargazers_count, 4);
    assert.equal(freshGithub.releases['test/repo'].latest.tag, 'v1');
    const freshBing = await loadBing(config, root);
    assert.equal(freshBing.images[0].id, 'ohr.fresh');
    assert.ok(freshBing.images.some((img) => img.id === 'cached'), '部分地区失败时保留旧壁纸');
    assert.equal((await loadPosts(config, root)).posts[0].date, '2026-01-23T04:13:33.000Z');
    assert.ok(warnings.some((s) => s.includes('429')));
    assert.ok(warnings.some((s) => s.includes('格式异常')));
    // 用目录占用缓存文件路径，验证缓存写入失败不影响本次数据使用。
    const unwritable = path.join(root, 'blocked.json');
    await fs.mkdir(unwritable);
    await writeCache(unwritable, { ok: true }, 'test');
    assert.ok(warnings.some((s) => s.includes('缓存写入失败')));
  } finally {
    globalThis.fetch = originalFetch;
    console.warn = originalWarn;
    console.log = originalLog;
    await fs.rm(root, { recursive: true, force: true });
  }
  console.log('  ✓ 回归检查：空白保护、Atom、网络/超时/限流/坏响应回退、缓存写入失败');
}
