# custom-reader

网页正文提取服务，返回与 Jina r.jina.ai 兼容的 JSON 格式。基于 Mozilla Readability + Turndown，无需 Puppeteer，轻量快速。

## 用法

```
GET /https://example.com/
```

响应：`{ data: { content, title, url } }`

## 启动

### 本地运行

```bash
npm install
npm start
```

### Docker

```bash
docker compose up -d
```

端口：9192

## 代理

支持 `HTTP_PROXY` / `HTTPS_PROXY` 环境变量，用于访问被墙站点。

## 能力

- 正文提取（Readability + Turndown）
- 图片（懒加载、picture/srcset、背景图、Open Graph）
- 视频（YouTube、B站、抖音、快手、腾讯、优酷、Vimeo 等）
- 音频、文档链接（PDF、Office、ZIP 等）
- HTML 表格转 Markdown
