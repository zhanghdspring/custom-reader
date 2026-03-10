/**
 * 网页正文提取服务 - 返回与 r.jina.ai 兼容的 JSON 格式
 * 用法: GET /https://example.com/ -> { data: { content, title, url } }
 * 基于 Mozilla Readability + Turndown，无需 Puppeteer，轻量快速
 * 支持 HTTP_PROXY/HTTPS_PROXY 环境变量
 */
import http from 'http';
import { ProxyAgent, fetch as undiciFetch } from 'undici';
import { JSDOM } from 'jsdom';
import { Readability } from '@mozilla/readability';
import TurndownService from 'turndown';

const PORT = parseInt(process.env.PORT || '9192', 10);
const turndown = new TurndownService({ headingStyle: 'atx', codeBlockStyle: 'fenced' });

// 表格转 Markdown（GFM 格式）
turndown.addRule('table', {
  filter: 'table',
  replacement: (_content, node) => {
    const rows = Array.from(node.querySelectorAll('tr'));
    if (rows.length === 0) return '';
    const cells = (row) => Array.from(row.querySelectorAll('th, td')).map((c) => (c.textContent || '').trim().replace(/\|/g, '\\|').replace(/\n/g, ' '));
    const lines = rows.map((row) => '| ' + cells(row).join(' | ') + ' |');
    if (lines.length > 1) {
      const colCount = cells(rows[0]).length;
      lines.splice(1, 0, '|' + Array(colCount).fill('---').join('|') + '|');
    }
    return '\n\n' + lines.join('\n') + '\n\n';
  },
});

// 解析相对 URL 为绝对 URL
function resolveUrl(href, baseUrl) {
  if (!href || href.length < 5) return '';
  if (href.startsWith('//')) return 'https:' + href;
  if (href.startsWith('http')) return href;
  if (href.startsWith('/') && baseUrl) {
    try { return new URL(href, baseUrl).href; } catch { return ''; }
  }
  try { return new URL(href, baseUrl).href; } catch { return ''; }
}

// 从 HTML 中解析图片 URL（含懒加载 data-src、picture/srcset、背景图、data-*）
function extractImageUrls(html, baseUrl) {
  const urls = new Set();
  const getAttr = (tag, name) => {
    const re = new RegExp(`${name}=["']([^"']*)["']`, 'i');
    const r = tag.match(re);
    return r ? r[1] : '';
  };
  const addUrl = (src) => {
    if (!src || src.includes('data:') || src.length < 10) return;
    const u = resolveUrl(src, baseUrl);
    if (u.startsWith('http')) urls.add(u);
  };
  const imgAttrs = ['data-src', 'data-original', 'data-lazy-src', 'data-url', 'data-srcset', 'data-actualsrc', 'src'];
  let m;
  const imgRe = /<img[^>]+>/gi;
  while ((m = imgRe.exec(html)) !== null) {
    const tag = m[0];
    let src = '';
    for (const a of imgAttrs) { src = getAttr(tag, a) || src; if (src) break; }
    addUrl(src);
  }
  const srcsetRe = /srcset=["']([^"']+)["']/gi;
  while ((m = srcsetRe.exec(html)) !== null) {
    for (const part of m[1].split(',')) {
      const url = part.trim().split(/\s+/)[0];
      addUrl(url);
    }
  }
  const bgRe = /background(?:-image)?:\s*url\(["']?([^"')]+)["']?\)/gi;
  while ((m = bgRe.exec(html)) !== null) addUrl(m[1].trim());
  return [...urls];
}

// 提取视频 URL
function extractVideoUrls(html, baseUrl) {
  const items = [];
  const add = (url, label) => {
    if (url && url.startsWith('http')) items.push({ url, label });
  };
  const getAttr = (tag, name) => {
    const re = new RegExp(`${name}=["']([^"']*)["']`, 'i');
    const r = tag.match(re);
    return r ? r[1] : '';
  };
  let m;
  const videoRe = /<video[^>]*>[\s\S]*?<\/video>/gi;
  while ((m = videoRe.exec(html)) !== null) {
    const block = m[0];
    const src = getAttr(block, 'src');
    if (src) add(resolveUrl(src, baseUrl), '视频');
    const srcRe = /<source[^>]+src=["']([^"']+)["']/gi;
    let sm;
    while ((sm = srcRe.exec(block)) !== null) add(resolveUrl(sm[1], baseUrl), '视频');
  }
  const sourceRe = /<source[^>]+type=["'](?:video\/[^"']+)["'][^>]+src=["']([^"']+)["']/gi;
  while ((m = sourceRe.exec(html)) !== null) add(resolveUrl(m[1], baseUrl), '视频');
  const ytRe = /(?:youtube\.com\/embed\/|youtu\.be\/)([a-zA-Z0-9_-]{11})/gi;
  while ((m = ytRe.exec(html)) !== null) add(`https://www.youtube.com/watch?v=${m[1]}`, 'YouTube');
  const biliBvRe = /bvid=([^&"']+)/gi;
  while ((m = biliBvRe.exec(html)) !== null) add(`https://www.bilibili.com/video/${m[1]}`, 'B站');
  const biliAvRe = /aid=(\d+)/gi;
  while ((m = biliAvRe.exec(html)) !== null) add(`https://www.bilibili.com/video/av${m[1]}`, 'B站');
  const biliBvFallback = /BV[a-zA-Z0-9]{10}/g;
  while ((m = biliBvFallback.exec(html)) !== null) add(`https://www.bilibili.com/video/${m[0]}`, 'B站');
  const vimeoRe = /vimeo\.com\/(?:video\/)?(\d+)/gi;
  while ((m = vimeoRe.exec(html)) !== null) add(`https://vimeo.com/${m[1]}`, 'Vimeo');
  const douyinRe = /(?:https?:)?\/\/v\.douyin\.com\/[a-zA-Z0-9]+|iesdouyin\.com\/share\/video\/(\d+)/gi;
  while ((m = douyinRe.exec(html)) !== null) {
    const raw = m[0];
    const u = raw.startsWith('http') ? raw : (m[1] ? `https://www.iesdouyin.com/share/video/${m[1]}` : `https://${raw}`);
    add(u, '抖音');
  }
  const kuaishouRe = /(?:https?:)?\/\/(?:v\.kuaishou\.com|www\.kuaishou\.com\/short-video)\/[^"'\s<>]+/gi;
  while ((m = kuaishouRe.exec(html)) !== null) {
    const u = m[0].startsWith('http') ? m[0] : `https:${m[0]}`;
    add(u, '快手');
  }
  const qqRe = /(?:https?:)?\/\/v\.qq\.com\/[^"'\s<>]+|vid=([a-z0-9]+)/gi;
  while ((m = qqRe.exec(html)) !== null) {
    const u = m[1] ? `https://v.qq.com/x/page/${m[1]}.html` : (m[0].startsWith('http') ? m[0] : `https:${m[0]}`);
    add(u, '腾讯视频');
  }
  const youkuRe = /v\.youku\.com\/v_show\/id_([^"'\s?.]+)|player\.youku\.com[^"']*embed\/([^"'\s?]+)/gi;
  while ((m = youkuRe.exec(html)) !== null) {
    const id = m[1] || m[2];
    if (id) add(`https://v.youku.com/v_show/id_${id}.html`, '优酷');
  }
  const xiguaRe = /ixigua\.com\/(\d+)|ixigua\.com\/[^"'\s]+/gi;
  while ((m = xiguaRe.exec(html)) !== null) {
    const u = m[1] ? `https://www.ixigua.com/${m[1]}` : (m[0].startsWith('http') ? m[0] : `https://www.${m[0]}`);
    add(u, '西瓜视频');
  }
  const twitterRe = /(?:twitter|x)\.com\/[^/]+\/status\/(\d+)/gi;
  while ((m = twitterRe.exec(html)) !== null) add(`https://twitter.com/i/status/${m[1]}`, 'Twitter');
  const zhihuRe = /zhihu\.com\/zvideo\/(\d+)/gi;
  while ((m = zhihuRe.exec(html)) !== null) add(`https://www.zhihu.com/zvideo/${m[1]}`, '知乎视频');
  const iframeRe = /<iframe[^>]+src=["']([^"']+)["']/gi;
  const skipIframe = /(?:google|facebook|analytics|doubleclick|adservice|ads\.|tracking)/i;
  while ((m = iframeRe.exec(html)) !== null) {
    const src = m[1];
    if (skipIframe.test(src)) continue;
    const u = resolveUrl(src, baseUrl);
    if (u.startsWith('http') && /(?:youtube|vimeo|bilibili|qq\.com|youku|ixigua|douyin|kuaishou)/i.test(u)) {
      add(u, '嵌入视频');
    }
  }
  return items;
}

// 提取音频 URL
function extractAudioUrls(html, baseUrl) {
  const urls = new Set();
  const getAttr = (tag, name) => {
    const re = new RegExp(`${name}=["']([^"']*)["']`, 'i');
    const r = tag.match(re);
    return r ? r[1] : '';
  };
  const audioRe = /<audio[^>]*>[\s\S]*?<\/audio>/gi;
  let m;
  while ((m = audioRe.exec(html)) !== null) {
    const block = m[0];
    const src = getAttr(block, 'src');
    if (src) urls.add(resolveUrl(src, baseUrl));
    const srcRe = /<source[^>]+src=["']([^"']+)["']/gi;
    let sm;
    while ((sm = srcRe.exec(block)) !== null) urls.add(resolveUrl(sm[1], baseUrl));
  }
  return [...urls];
}

// 提取 Open Graph / meta 元数据
function extractOpenGraph(fullHtml, baseUrl) {
  const items = [];
  const getMeta = (name) => {
    const re = new RegExp(`<meta[^>]+(?:property|name)=["']${name}["'][^>]+content=["']([^"']+)["']`, 'i');
    const m = fullHtml.match(re);
    if (m) return m[1];
    const re2 = new RegExp(`<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["']${name}["']`, 'i');
    const m2 = fullHtml.match(re2);
    return m2 ? m2[1] : '';
  };
  const add = (url, label) => {
    if (url && url.startsWith('http')) items.push({ url, label });
  };
  const ogImage = getMeta('og:image');
  if (ogImage) add(resolveUrl(ogImage, baseUrl), '封面图');
  const ogVideo = getMeta('og:video');
  if (ogVideo) add(resolveUrl(ogVideo, baseUrl), '视频');
  const ogVideoUrl = getMeta('og:video:url');
  if (ogVideoUrl) add(resolveUrl(ogVideoUrl, baseUrl), '视频');
  const ogAudio = getMeta('og:audio');
  if (ogAudio) add(resolveUrl(ogAudio, baseUrl), '音频');
  const twitterImg = getMeta('twitter:image');
  if (twitterImg) add(resolveUrl(twitterImg, baseUrl), 'Twitter 图');
  return items;
}

// 提取文档/PDF 下载链接
function extractDocumentLinks(html, baseUrl) {
  const ext = /\.(pdf|doc|docx|xls|xlsx|xlsm|ppt|pptx|pptm|zip|rar|7z|txt|md|csv|epub|mobi)(?:\?|$)/i;
  const items = [];
  const seen = new Set();
  const add = (href, text) => {
    if (!ext.test(href)) return;
    const u = resolveUrl(href, baseUrl);
    if (!u.startsWith('http') || seen.has(u)) return;
    seen.add(u);
    items.push({ url: u, title: (text || href).replace(/<[^>]+>/g, '').trim().slice(0, 80) });
  };
  let m;
  const aRe = /<a\s[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  while ((m = aRe.exec(html)) !== null) add(m[1], m[2]);
  const hrefRe = /href=["']([^"']+\.(?:pdf|doc|docx|xls|xlsx|zip|rar|txt|md|csv)(?:\?[^"']*)?)["']/gi;
  while ((m = hrefRe.exec(html)) !== null) add(m[1], '');
  return items;
}

// 修复懒加载图片
function fixLazyImages(html, baseUrl) {
  if (!html || typeof html !== 'string') return html;
  const lazyAttrs = ['data-src', 'data-original', 'data-lazy-src', 'data-url', 'data-actualsrc', 'src'];
  return html.replace(/<img([^>]*)>/gi, (match, attrs) => {
    const getAttr = (name) => {
      const re = new RegExp(`${name}=["']([^"']*)["']`, 'i');
      const m = attrs.match(re);
      return m ? m[1] : '';
    };
    let src = '';
    for (const a of lazyAttrs) { src = getAttr(a) || src; if (src && !src.includes('data:')) break; }
    if (!src) return match;
    src = resolveUrl(src, baseUrl) || src;
    const alt = getAttr('alt') || '图片';
    return `<img src="${src}" alt="${alt.replace(/"/g, '&quot;')}">`;
  });
}

function htmlToMarkdown(html) {
  if (!html || typeof html !== 'string') return '';
  try {
    return turndown.turndown(html);
  } catch {
    return html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  }
}

async function fetchAndExtract(targetUrl) {
  const proxy = process.env.HTTPS_PROXY || process.env.HTTP_PROXY;
  const opts = {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
      'Accept-Encoding': 'gzip, deflate, br',
      'Referer': (() => { try { return new URL(targetUrl).origin + '/'; } catch { return 'https://www.google.com/'; } })(),
      'Cache-Control': 'no-cache',
      'Pragma': 'no-cache',
    },
    redirect: 'follow',
    signal: AbortSignal.timeout(30000),
  };
  if (proxy) opts.dispatcher = new ProxyAgent(proxy);
  const res = await undiciFetch(targetUrl, opts);

  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }

  const rawHtml = await res.text();
  const finalUrl = res.url || targetUrl;

  const dom = new JSDOM(rawHtml, { url: finalUrl });
  const reader = new Readability(dom.window.document);
  const article = reader.parse();

  const title = article?.title || new URL(finalUrl).hostname || finalUrl;
  const fullHtml = dom.window.document.body?.innerHTML || '';
  let contentHtml = article?.content || fullHtml;
  contentHtml = fixLazyImages(contentHtml, finalUrl);
  let content = htmlToMarkdown(contentHtml);

  const contentImgCount = (content.match(/!\[[^\]]*\]\([^)]+\)/g) || []).length;
  const allUrls = extractImageUrls(fixLazyImages(fullHtml, finalUrl), finalUrl);
  const skipSmall = (u) => !u.includes('icon') && !u.includes('logo') && !u.includes('1x1') && u.length > 30;
  const filtered = allUrls.filter(skipSmall).slice(0, 15);
  if (filtered.length > 0 && contentImgCount < filtered.length) {
    const imgRegex = /!\[[^\]]*\]\(([^)]+)\)/g;
    const existingUrls = new Set();
    let m;
    while ((m = imgRegex.exec(content)) !== null) existingUrls.add(m[1]);
    const extra = filtered.filter(u => !existingUrls.has(u));
    if (extra.length > 0) {
      content += '\n\n' + extra.map((u, i) => `![图片${i + 1}](${u})`).join('\n');
    }
  }

  const sections = [];
  const ogItems = extractOpenGraph(rawHtml, finalUrl);
  const seenVideo = new Set();
  const seenAudio = new Set();
  const seenImg = new Set();
  const imgRegex = /!\[[^\]]*\]\(([^)]+)\)/g;
  let imgM;
  while ((imgM = imgRegex.exec(content)) !== null) seenImg.add(imgM[1]);
  const videos = extractVideoUrls(fullHtml, finalUrl);
  const ogVideos = ogItems.filter((o) => o.label.includes('视频'));
  const allVideos = [...videos, ...ogVideos.map((o) => ({ url: o.url, label: o.label }))];
  const uniqueVideos = allVideos.filter((v) => {
    if (seenVideo.has(v.url)) return false;
    seenVideo.add(v.url);
    return true;
  });
  if (uniqueVideos.length > 0) {
    sections.push('## 视频与嵌入\n' + uniqueVideos.map((v) => `- [${v.label}](${v.url})`).join('\n'));
  }
  const audios = [...extractAudioUrls(fullHtml, finalUrl), ...ogItems.filter((o) => o.label.includes('音频')).map((o) => o.url)];
  const uniqueAudios = [...new Set(audios)].filter((u) => {
    if (seenAudio.has(u)) return false;
    seenAudio.add(u);
    return true;
  }).slice(0, 10);
  if (uniqueAudios.length > 0) {
    sections.push('## 音频\n' + uniqueAudios.map((u, i) => `- [音频${i + 1}](${u})`).join('\n'));
  }
  const docs = extractDocumentLinks(fullHtml, finalUrl).slice(0, 15);
  if (docs.length > 0) {
    sections.push('## 文档与附件\n' + docs.map((d) => `- [${d.title || '下载'}](${d.url})`).join('\n'));
  }
  const ogImages = ogItems.filter((o) => o.label.includes('图'));
  const extraOgImages = ogImages.filter((o) => !seenImg.has(o.url)).slice(0, 5);
  if (extraOgImages.length > 0) {
    sections.push('## 封面与元数据\n' + extraOgImages.map((o) => `- [${o.label}](${o.url})`).join('\n'));
  }
  if (sections.length > 0) {
    content += '\n\n---\n\n' + sections.join('\n\n');
  }

  return {
    data: {
      content: content || '(未能提取正文)',
      title,
      url: finalUrl,
    },
  };
}

const server = http.createServer(async (req, res) => {
  if (req.method !== 'GET') {
    res.writeHead(405, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Method not allowed' }));
    return;
  }

  const targetUrl = req.url.replace(/^\//, '');

  if (!targetUrl || !targetUrl.startsWith('http')) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Invalid URL. Use: /https://example.com/' }));
    return;
  }

  try {
    const result = await fetchAndExtract(targetUrl);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(result));
  } catch (err) {
    console.error('Extract error:', targetUrl, err.message);
    const msg = err.message || 'Failed to extract content';
    const hint = msg === 'fetch failed' ? ' (网络不可达或目标站拦截，可配置 HTTP_PROXY/HTTPS_PROXY)' : '';
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      error: msg + hint,
      data: { content: '', title: '', url: targetUrl },
    }));
  }
});

server.listen(PORT, () => {
  console.log(`Custom Reader listening on port ${PORT}`);
  console.log(`Usage: GET /https://example.com/`);
});
