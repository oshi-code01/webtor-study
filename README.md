# webtor-clone（学习版）

按 Webtor（webtor.io 开源栈）的核心架构复刻的一个最小学习项目：
**服务端 BitTorrent 客户端 + HTTP Range 流式播放**。浏览器永远不跑 BT，
只发普通 HTTP 请求——这正是 Webtor 与 WebTorrent（浏览器内下种）的根本区别。

## 架构对照（Webtor 组件 → 本项目）

| Webtor 组件 | 作用 | 本项目对应 |
|---|---|---|
| `magnet2torrent` + `torrent-store` | 只有磁力链时，靠 tracker/DHT 从 peer 抓 info 元数据；文件清单在下载前就可得 | `server.js` 的 `client.add()` + `torrent.on('metadata')`：元数据到达前 `/api/torrents` 只报 infoHash，到达后立刻带完整文件清单 |
| `torrent-web-seeder` | 服务端常驻 BT 客户端（anacrolix fork），边下边播、自研 mmap 存储 + LRU 逐出 | Node 版 `webtorrent` 包（服务端模式，TCP/uTP + DHT），数据落 `DOWNLOAD_DIR` |
| `http.ServeContent` 输出流 | Range / If-Range / 断点续传全交给标准库 | `/stream/:infoHash/:index` 手写 Range 解析 + `file.createReadStream({start,end})`，返回 206 与 Content-Range |
| Reader 驱动的分片优先 | 读取位置附近分片提为高优先级 + 预读，点哪播哪 | `file.select()` 把播放文件标为优先 + `createReadStream` 把读取点分片提为 critical（见 server.js 注释） |
| `torrent-http-proxy` + JWT/限速 | SaaS 入口、按 infohash 路由、商业限速（官网免费用户 20 分钟限速） | **不复刻限速**：那是官网的商业策略，不是架构本身。本项目只有可选的密码门（`APP_PASSWORD`，思路同自托管的 `ADMIN_PASSWORD`） |
| `content-transcoder`（ffmpeg 转 HLS） | 浏览器播不了的格式（MKV 等）实时转码 | 未复刻（学习版范围外）；MKV 能否播取决于浏览器自身解码 |

与 Webtor 自托管版的差异：Webtor 把上表拆成 16 个微服务 + K8s 按需拉起；
本项目把同一条链路压进一个 Node 进程，方便逐行对照阅读。

## UI：液态玻璃

按本机技能 `liquid-glass-design` 落地，数值取 MoonTV 换装 v2 的实测结论：

- 玻璃只用在悬浮功能层：顶栏、添加面板（regular）、播放器外框/控制条（thick）；种子卡片与文件列表是内容面，保持实色。
- 深色 tint 用薄 alpha（regular 0.45 / thick 0.60）+ `blur(24px) saturate(180%)`；页面背景不是纯黑，而是深灰蓝渐变 + 全视口彩色光晕层（左上品牌绿 0.15、右上冷蓝 0.13），给玻璃提供可折射的内容——没有这层，玻璃会「看不见」（MoonTV v1 的教训）。
- 降级齐全：`prefers-reduced-transparency` 与不支持 `backdrop-filter` 时切实色面；`prefers-contrast: more` 时加真实边框；文字对比度 ≥ 4.5:1（白色标签压在深色薄 tint 上）。

## 运行

```bash
npm install
node server.js            # http://localhost:8080
```

环境变量：

| 变量 | 默认 | 说明 |
|---|---|---|
| `PORT` | `8080` | 监听端口 |
| `DOWNLOAD_DIR` | `./data` | 种子数据目录（内含 `.torrents/` 存档，见「状态恢复」） |
| `APP_PASSWORD` | 空（不设门） | 设置后全站需密码登录（cookie 30 天） |
| `MAX_PEERS` | `55` | 单种子最大 peer 连接数 |
| `READAHEAD_MB` | `96` | 流式预读窗口（MB）。Webtor seeder 的 `MAX_READAHEAD` 默认 20MB 是 1080p 时代的值，4K 下只够几秒，本版默认放大到 96MB |
| `EXTRA_TRACKERS` | 内置 8 条公共 tracker | 逗号分隔，追加到磁力自带 tracker 之外 |
| `METADATA_TIMEOUT_S` | `120` | 元数据等待超时（秒），超时后 UI 给明确提示（不删种） |

## 功能清单

- **加种子三入口**：磁力链、.torrent 的 URL（上方输入框）、.torrent 文件上传（按钮）。
- **文件列表**：文件名/大小/单文件进度 + 类型徽标（视频/音频/文件）；视频可在线播放，其他文件可直接下载（流接口加 `?download=1` 走附件下载）。
- **任务管理**：暂停/继续/删除（删除同时清数据与存档）；顶部状态条有全局进度、实时上下行、peer 合计，每 2 秒跳动刷新。
- **播放体验**：起播时文件头 2 个分片标 critical 先行（容器头先到才能秒开）；每次 Range 请求按读取点重设预读窗口，拖动即新位置优先；播放器下方有缓冲进度条（已缓冲秒数/总时长）。无效磁力立即报错；元数据超时有黄色提示，不白屏。
- **状态恢复**：元数据到达时把 `.torrent` 存进 `data/.torrents/<infoHash>.torrent`；服务重启时自动扫描恢复任务列表（本地磁盘场景；Render 免费版磁盘临时，重启即丢，属预期）。

数据目录结构：

```
data/
├── <种子内容文件…>        # BT 数据本体
└── .torrents/
    └── <infoHash>.torrent  # 恢复用存档，删除种子时一并清除
```

## 可调参数与调优实验建议

三个参数都可用环境变量改，UI 添加面板下方会显示当前生效值。做实验的方法：
固定同一个种子、同一网络环境，只改一个参数重启服务，对比「元数据到达时间」
（服务端日志 `[metadata]` 的时间）、起播速度（点播放到出画面的体感/秒数）
和状态条的实时速度。

| 参数 | 默认 | 调大 | 调小 |
|---|---|---|---|
| `MAX_PEERS` | 55 | 连接的 peer 更多，热门种子更容易跑满带宽、元数据更快；代价是连接开销与内存占用上升，冷门种子无感（本来就没那么多 peer） | 更省资源、更安静；热门种子可能跑不满速，元数据阶段也可能变慢 |
| `READAHEAD_MB` | 96（4K 码率下约 20–50 秒预读；Webtor 官方默认 20MB 在 4K 下只够 4–10 秒） | 起播与拖动后恢复更稳，弱网/慢 peer 下不易卡顿；代价是预取了可能不看的数据，拖动频繁时浪费带宽 | 更省流量、拖动响应更「精准」；慢 peer 下容易播着播着追上下载进度而卡住 |
| `EXTRA_TRACKERS` | 内置 8 条 | 列表越全，死 tracker 只是多等一轮、活 tracker 命中率更高，元数据与找 peer 更快；全死的列表纯浪费等待 | 精简到已知活的 tracker 时发现最快，但某个 tracker 宕机就少一条发现路径 |

实验建议顺序：先在默认参数下记录基线 → 只把 `READAHEAD_MB` 改成 2 和 100 各播一次
同一部片的同一位置拖动，对比恢复速度 → 再把 `MAX_PEERS` 改成 10 和 150，
对比冷门/热门种子各一个的元数据时间与峰值速度 → 最后试着把 `EXTRA_TRACKERS`
清空（设为空字符串以外的任意死地址）感受「发现路径」对元数据阶段的影响。

## 接口

- `POST /api/add` `{input}` — 入口一/二：magnet 链接或 http(s) 的 .torrent 地址
- `POST /api/add-file`（二进制 body）— 入口三：上传 .torrent 文件
- `GET /api/status` — 全局 + 全部种子的状态与文件清单（前端每 2 秒轮询）
- `GET /api/torrents` — 只返回种子数组（兼容）
- `GET /api/config` — 当前生效的可调参数
- `POST /api/torrent/:infoHash/pause` / `resume` — 暂停 / 继续
- `DELETE /api/torrent/:infoHash` — 移除并删数据与存档
- `GET /stream/:infoHash/:fileIndex` — Range 流式读取（206/200）；`?download=1` 为附件下载
- `POST /login` — 密码门登录（仅设了 `APP_PASSWORD` 时）
- `POST /api/hls/:infoHash/:fileIndex/start` — 触发 HLS 制备（见下节）
- `GET /api/hls/:infoHash/:fileIndex/status` — 制备状态/进度/播放列表地址
- `GET /hls/:infoHash/:fileIndex/index.m3u8|seg_*.ts` — HLS 播放列表与分片

## HLS 制备层（≈ Webtor 的 content-transcoder，2026-12-03 加）

实测教训：原文件整条 Range 直出在桌面 Chrome 上没问题，但在 iPhone 上
播不了——两个原因叠加：① Safari 的 AVFoundation 对数据到达的稳定性
要求远高于 Chrome，一条穿过弱隧道的长流喂不动它；② 它对 H.264 的
profile/level 严格卡表，4K60 却标 L5.1 的文件（上限只够 4K30）会被拒
解码，表现为「时间在走、画面全黑」。Webtor 官网从不直出原文件：服务
端先转码/重封装成 HLS 分片再发，这才是它在手机上稳的原因。本层复刻：

- 点播放 → 服务端 ffprobe 探测 → 编码规范（H.264 且 level 容量够、
  音轨 AAC）则 `-c copy` 只切片（秒级、无损）；否则转码为 1080p30
  H.264 High@L4.2 + AAC（所有 iPhone 可解的标准规格）。
- 产物落在 `data/.hls/<infoHash>/<index>/` 并缓存，删种子时一并清理；
  播放器优先 HLS（Safari 原生 / Chrome 走 hls.js），制备失败自动回退
  `/stream` 直出。原文件始终保留，可下载。
- 制备要求文件已下完；转码速度实测（4 vCPU）约为播放速度的 2 倍，
  播放可边制备边开始，编码始终跑在播放前面。
- 依赖：系统需装 `ffmpeg`（含 ffprobe）。

## 部署到 Render（备忘，未实际部署）

见 `render.yaml`：Node Web Service，`npm install` → `node server.js`。
注意 Render 免费版的限制：① 磁盘是临时的（重启即丢数据，本学习版可接受）；
② 免费实例会休眠，冷启动慢；③ **入站/出站的 UDP 与非 HTTP 流量受限**，
BT 的 DHT/UDP tracker 很可能连不通，只剩 ws/wss tracker 可用，
找 peer 会明显变慢甚至抓不到元数据——这是免费 PaaS 的通病，不是代码问题。
真要长期自托管，建议一台带公网、不限 UDP 的小 VPS 或家里电脑 Docker 跑官方镜像。
