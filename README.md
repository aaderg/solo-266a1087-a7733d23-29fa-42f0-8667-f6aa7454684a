# 行车记录片段归档（MP4 片段库）

把行车记录仪导出的 MP4 入库后，浏览器里可以直接播放、随意拖动进度条；下载得到的是
**moov 前置**（faststart）的文件，且各轨每个样本读到的字节与原片完全相同。已经 faststart
的原片按原样提供，不做任何改动。

## 快速开始

```bash
docker compose up --build
# 打开 http://localhost:8080
```

数据保存在名为 `archive-data` 的 Docker 卷里，`docker compose down` 后重建不会丢失。

不想用 Docker 时：

```bash
npm install
DATA_DIR=./data PORT=8080 npm start
```

## 它做了什么

上传的非分片 MP4 只存一份原始字节（`data/blobs/<id>.mp4`）。读取时按需构造一个“虚拟
faststart 流”：

* 原始文件已是 moov 在前 → 直接原样提供（逐字节等于上传文件）。
* moov 在末尾（行车记录仪的常见导出布局）→ 把 `ftyp` 等前置 box、`moov`、随后是原来的
  `mdat` 等 box 按新顺序拼接，**只重写 moov 里 stco/co64 的 chunk 偏移**，媒体样本字节
  原封不动地来自原片。因此：

  * 浏览器拿到 moov 就能起播，拖动进度条时按 Range 读取任意区间；
  * 任何区间读到的字节，都与“整段下载后同一位置的字节”完全一致；
  * 下载文件各轨每个样本的字节与原片相同（测试里逐个样本比对）。

### 存储占用

卷上只有：原片（每段一份）+ 每个片段一个几百字节的入库回执 + 上传过程中的临时文件。
没有第二份媒体副本，也没有离线转码产物。启动后各类操作只会让占用维持在
“已存原片总长 + 少量元数据”以内，远低于要求的 8 MiB 余量。

### 校验与错误

上传时完整解析顶层 box 与 moov 内的样本表，并按需重算每个样本的位置。以下情况直接拒绝、
不入库，并返回**原因**和**字节偏移**（HTTP 415）：

| 情况 | 返回的 `reason` 示例 |
| --- | --- |
| box 长度小于头长 | `box 'mdat' at byte 40 declares size 4, smaller than its 8-byte header` |
| box 长度越过文件末尾 | `box 'mdat' at byte 40 declares size ... (overrun at byte ...)` |
| 文件截断 | `truncated box header at byte ...` |
| 缺 moov / 缺 mdat | `no moov box found in file` / `no mdat box found in file` |
| 样本偏移在 mdat 之外 | `sample 0 of track ... spans bytes [...] which is outside every mdat payload ...` |
| 分片 MP4（moof） | `fragmented MP4 is not supported: found a 'moof' box at byte ...` |

错误响应形如：

```json
{
  "error": "invalid_mp4",
  "reason": "sample 0 of track at byte 113620 spans bytes [40, 6726) which is outside every mdat payload ([48, 113211))",
  "byteOffset": 40,
  "code": "SAMPLE_OUTSIDE_MDAT"
}
```

被拒绝的上传不会改变库内已有片段，服务继续正常响应。

### 删除与在途读取

每个正在进行的读取都会在内存里“持有”该片段（引用计数 + 打开的文件句柄）。删除时先撤下
列表和回执，等最后一个在途读取把内容完整发完后才真正 unlink 原文件。因此慢速下载或播放
途中删除片段，正在进行的请求仍会拿到完整内容，读完后空间才释放。

### 强停重启

入库是事务式的：媒体先落盘并 fsync，随后写入并 fsync 回执（`data/meta/<id>.json`），
回执出现才算入库成功。进程被 `SIGKILL` 后重启时：

* 有回执且原片长度匹配 → 保留；
* 只有原片没有回执（提交中途被杀）→ 清理；
* 只有回执没有有效原片 → 丢弃回执；
* 上传临时目录里的半截文件 → 清理。

所以重启后只保留真正回执成功的片段。

## HTTP 接口

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/clips` | 片段列表 |
| POST | `/api/clips` | 上传原始字节；文件名放 `X-File-Name`（百分号编码）或 `?name=` |
| DELETE | `/api/clips/:id` | 删除（在途读取完成后释放空间） |
| GET/HEAD | `/api/clips/:id/file` | 播放用流，支持 `Range` |
| GET/HEAD | `/api/clips/:id/download` | 同上，附加 `Content-Disposition: attachment` |
| GET | `/api/health` | 健康检查 |

`Range` 支持 `bytes=a-b`、`bytes=a-`、`bytes=-n`；越界返回 `416` 且带
`Content-Range: bytes */<size>`。

## 开发与测试

```bash
npm test
```

测试使用 Node 内置 test runner，覆盖：faststart 原样提供、moov 重写后逐样本字节一致、
任意 Range 与整段下载的对应区间一致、各类结构错误的原因/偏移、拒绝后库不变、删除时在途
读取完整性、SIGKILL 重启后的恢复、以及磁盘占用不超过原片总长 + 8 MiB。

`test/fixtures/` 下的样例 MP4 由 ffmpeg 生成（H.264 + AAC，含 faststart 与非 faststart
两种布局）。

## 环境变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `PORT` | `8080` | 监听端口 |
| `HOST` | `0.0.0.0` | 监听地址 |
| `DATA_DIR` | `./data` | 数据目录 |
| `MAX_UPLOAD_BYTES` | 8 GiB | 单次上传上限 |
