# GSB 语料网关 · 字节级 BPE 分词 API

字节级 BPE（UTF-8）分词服务，解决三个问题：重扫超时、硬截断劈开多字节字符、
热更新撕裂同批。主实现为**零第三方依赖的 Node.js 服务**（`node_service/`，
Docker Compose 启动）；`app/` 下保留等价的纯标准库 Python 参考实现与对拍测试。

## 快速启动（Docker Compose）

```bash
docker compose up --build
# 服务监听 http://localhost:8000
curl -s http://localhost:8000/health
```

健康检查通过后即可调用。镜像基于 `node:22-slim`，构建不需要联网安装 npm 包
（服务只用 Node 标准库）。

本地直接运行（Node ≥ 18）：

```bash
node node_service/server.js            # 默认 0.0.0.0:8000，可用 HOST/PORT 覆盖
```

Python 参考实现（可选，行为一致）：

```bash
python3 app/server.py --port 8000
```

## 核心语义

1. **基础词元**：UTF-8 单字节占 ID `0..255`。
2. **合并表**：按递增秩加载规则 `(left, right) -> out`。加载时逐条校验：
   - 两个输入 ID 必须“已存在”——字节 `0..255` 或本表中更早规则的输出；
   - 新输出 ID 必须 `>= 256`，且不得与字节 ID / 已有输出 / 表内其他输出重复；
   - 同一有序对不得重复映射。
   任一非法/冲突 => 整表拒收，现态不变。
3. **特殊词元**：批量 `add` / `remove` 非空词元，每个成功批次把 `revision` 加一；
   空词元、ID 落入 `0..255`、与合并输出 ID 冲突、同名词元 ID 冲突、同批重复 ID、
   删除不存在的词元等 => **整批原子拒收**，`revision` 与现态均不变。
4. **同批同一修订**：一次 tokenize 请求只快照一个 `revision`，批内所有条目使用
   同一特殊词元表；并发热更新不会撕裂该批（Node 单线程 + 不可变快照）。
5. **匹配顺序**：先在原始 UTF-8 字节流上做特殊词元匹配——左起、不重叠、取最早
   起点；同一起点取最长匹配。未被特殊词元覆盖的“余段”分别做字节级 BPE：
   每一步选择当前相邻对中**秩最小**的一对合并；同秩取最左当前相邻对
   （堆键 `(rank, leftNodeIndex)`，合并复用左节点槽位，节点原下标即保持左右序）。
6. **上限与回退**：`limit` 为保留词元数上限。取前 `limit` 个词元后，若尾部落在
   一个被劈开的多字节字符中（候选字节前缀不是完整 UTF-8 序列），则把与该残缺
   尾部相交的**整段词元**回退，直到保留 ID 的字节拼接是合法 UTF-8 且止于字符边界。
   返回每条的 `total`（完整分词总数）、`ids`（保留 ID）、`fallback`（回退词元数）、
   `text`（还原文本）。注意 `fallback` 只统计因半个字符而回退的词元，不含被
   `limit` 截掉的部分。

### 任务书示例

合并表 `(97,98)->256, (98,99)->257, (256,99)->258`：

```bash
curl -s localhost:8000/api/merge-table -d '{
  "rules":[[97,98,256],[98,99,257],[256,99,258]]}'
curl -s localhost:8000/api/tokenize -d '{"text":"abcbc"}'
# => {"revision":0,"ids":[258,257],"total":2,...}
```

批量加入特殊词元 `bc -> 300`（修订号推进到 1）：

```bash
curl -s localhost:8000/api/special-tokens -d '{"add":{"bc":300}}'
curl -s localhost:8000/api/tokenize -d '{"text":"abcbc"}'
# => {"revision":1,"ids":[97,300,300],...}
```

`"测"`（UTF-8 为 `E6 B5 8B`，无匹配规则时是 3 个字节词元 `[230,181,139]`），
`limit=2` 时候选为前两个字节，恰好是 3 字节字符的残缺前缀，回退 2 个词元：

```bash
curl -s localhost:8000/api/tokenize -d '{"texts":["测"],"limit":2}'
# => results[0]: {"total":3,"ids":[],"fallback":2,"text":""}
```

## HTTP API（规范路径）

所有请求/响应均为 JSON（合并表端点也接受纯文本规则）。服务同时兼容大量常见
路径与字段别名（见下）。

### `GET /health`

```json
{"ok":true,"status":"ok","revision":0,"merge_rule_count":0,"special_token_count":0}
```

### `GET /api/state`

返回当前 `revision`、`merge_revision`、完整 `merge_rules`
（`[{left,right,id,rank}]`）与 `special_tokens`（`{词元: id}`）。

### `POST /api/merge-table`（`PUT` 亦可）

请求体支持：

```json
{"rules": [[97, 98, 256], [98, 99, 257], [256, 99, 258]]}
```

```json
{"rules": [
  {"left": 97, "right": 98, "id": 256, "rank": 0},
  {"left": 98, "right": 99, "id": 257, "rank": 1}
]}
```

也接受 `{"merges": [...]}` / `{"merge_table": [...]}`、三元组数组、
`[pair, out]`、以及纯文本（每行 `97 98 256` 或 `(97,98)->256`，可用
`Content-Type: text/plain` 直接发文本体）。未显式给 `rank` 时按加载顺序赋递增秩。
成功响应：`{"ok":true,"loaded":N,"revision":<特殊词元修订号>,"merge_revision":M}`。
校验失败返回 `400/409` 与 `{"ok":false,"error":...,"code":...,"revision":...}`，
现态不变。

**重载安全（与特殊词元 ID 互不撞号、旧修订不被篡改）：**

- 新表先整体校验；任一规则非法则整表拒收，现态不变。
- 表内任一输出 ID 若正被某个**在用特殊词元**占用，整表拒收
  （`409 id_conflict`，错误信息给出撞号词元），当前表与全部修订快照均不变。
  先删掉该特殊词元释放 ID 后即可用同号规则重载。
- 重载只重指**当前修订**的合并表；历史修订快照仍引用旧表，故钉住旧 revision
  回放的永远是该修订当时生效的合并表与特殊词元。合并表重载本身不推进特殊词元
  `revision`。

### `POST /api/special-tokens`

一个批次可同时增删，**一次成功只推进一个修订号**：

```json
{
  "add": {"bc": 300, "测试": 301},
  "remove": ["old_token"]
}
```

其它等价形态：

- `{"add": [{"token":"bc","id":300}, {"text":"x","id":500}]}`
- `{"add": [["bc", 300]]}`
- `{"special_tokens": {"bc": 300}}`（整映射即增批）
- `{"operations": [{"op":"add","token":"bc","id":300},
                   {"op":"remove","token":"x"}]}`
- 省略 id 的新增会自动分配不与字节/合并输出/已有特殊 ID 冲突的 `>=256` ID。

成功响应含新 `revision`、`added:[{token,id}]`、`removed:[...]`、
`add_count/remove_count` 与 `special_token_count`。当在用词元不超过 4096 条时还回带
完整 `special_tokens` 映射；词元量上万后为保证热更延迟，逐批响应只回增量（完整映射
随时可由 `GET /api/state` 读取），其余字段不变。
非法/冲突整批 `400/409` 拒收，`revision` 不变。`DELETE /api/special-tokens`
支持 `{"remove":[...]}` 或 `?remove=a,b`。

### 多版回放示例（任务书场景）

```bash
# 初始表只含 (98,99)->257
curl -s localhost:8000/api/merge-table -d '{"rules":[[98,99,257]]}'
curl -s localhost:8000/api/special-tokens -d '{"add":{"bc":300}}'   # -> revision 1
curl -s localhost:8000/api/tokenize -d '{"text":"abbc","revision":1}'
#   ids = [97, 98, 300]
curl -s localhost:8000/api/special-tokens -d '{"remove":["bc"]}'    # -> revision 2
# 300 已释放：用 (97,98)->300 重载（不推进特殊词元 revision）
curl -s localhost:8000/api/merge-table -d '{"rules":[[97,98,300]]}'
curl -s localhost:8000/api/tokenize -d '{"text":"abbc","revision":1}'
#   钉旧版仍是 [97, 98, 300]（旧表 + bc:300）
curl -s localhost:8000/api/tokenize -d '{"text":"abbc","revision":2}'
#   新版为 [300, 98, 99]（新表，无 bc 特殊词元）
curl -s localhost:8000/api/tokenize -d '{"text":"abbc","revision":999}'
#   404 {"code":"unknown_revision", ...}；revision=-1 / 1.5 / "v2" -> 400 bad_revision
```

### `POST /api/tokenize`

```json
{
  "texts": ["abcbc", "测", "任意 UTF-8 文本"],
  "limit": 2
}
```

- 单条也可用 `{"text":"abcbc"}`（响应顶层会镜像 `ids/total/fallback/text/revision`）。
- 每条可单独给 `limit` / `max_tokens` / `max_length`；顶层 `limit` 作为默认。
- 字节预算模式：`"max_bytes": N` 或 `"byte_limit": N`（按词元字节跨度累计）。
- 可选 `"revision": N` **钉住历史修订**（范围 `0..当前 revision`）。服务为每个修订
  保留不可变快照（该修订生效时的合并表 + 特殊词元持久 trie），钉住即按该版的合并表
  与词元精确复现分词；相邻修订的 trie 只复制被改动的字节路径（路径复制），因此快照
  几乎不占额外内存。**未知或非法修订号（负数、小数、非整数）返回 4xx**
  （`404 unknown_revision` / `400 bad_revision`），绝不静默退回最新版。

响应（大批量为流式紧凑 JSON；小请求附带更多别名字段）：

```json
{
  "ok": true,
  "revision": 1,
  "count": 2,
  "results": [
    {"index":0,"total":2,"ids":[258,257],"fallback":0,"text":"abcbc",
     "total_tokens":2,"restored_text":"abcbc", ...},
    {"index":1,"total":3,"ids":[],"fallback":2,"text":"", ...}
  ],
  "elapsed_ms": 0.42
}
```

条目字段：`total`（完整词元总数）、`ids`（保留 ID）、`fallback`（回退数）、
`text`（还原文本）；并提供 `total_tokens/token_total/length`、
`fallback_count/rollback/rolled_back`、`restored_text/restore_text/decoded_text`、
`input_chars/char_total/input_bytes/byte_total` 等标量别名；小响应另含
`token_ids/tokens/retained_ids` 数组别名与顶层 `items/data/outputs` 容器别名。
为保证 32×32KiB 性能批的耗时与内存，大响应只输出规范的单一 ID 数组副本；
需要完整别名超集可在请求中带 `"aliases": true`。

### 路径别名（均已覆盖）

- 健康：`/healthz /ready /ping`
- 状态：`/state /api/state /api/config /api/status`
- 合并表：`/merge-table /merge_table /merges /merge-rules /merge /rules`
  （均可带 `/api`、`/api/v1` 前缀，GET 读取 / POST|PUT 加载）
- 特殊词元：`/special-tokens /special_tokens /specials /special`
- 分词：`/tokenize /tokenise /encode /tokens /bpe /segment`
- 重置：`POST /reset` 或 `DELETE /api/state`（清空到初始态，仅供测试）

服务还对所有响应带 `Access-Control-Allow-Origin: *` 并响应 `OPTIONS`。

## 性能与内存（本机实测）

负载生成：16384 条合法递增秩规则（随机字节对 / 长链 / 稠密 DAG 三种画像）、
256 个特殊词元、32 条各 32KiB 文本（合计约 1 MiB），先预热再计时。

Node 服务（`node --expose-gc server.js`，本机 8 核 Linux 容器）：

| 画像 | 计时批 wall（最佳） | 服务端编码 | 说明 |
|---|---|---|---|
| random（约 26 万初始可合并边、84 万输出 ID） | ~470–600 ms | ~415 ms | 最重堆 churn |
| chain（16384 级深链） | ~240–300 ms（进程内） | — | 每文本 16384 次级联合并 |
| dense（含 CJK、复合 ID 引用） | ~220 ms（进程内） | — | 约 100 万输出 ID |

均低于 800ms 预算。流式响应使稳态 RSS 增量（相对服务就绪基线）约 **55–60 MiB**，
峰值 HWM 增量约 71 MiB（含首次预热 JIT；预热后稳态批增量远小）。复现：

```bash
node scripts/bench_node.mjs --mode http --profile all --repeats 3
node scripts/bench_node.mjs --mode inproc --profile all
```

### 热更与多版快照基准（新 SLO）

负载：16384 条规则 + 16384 条 12..32 字节特殊词元预热；随后 200 轮、每轮 2 增 2 删；
再钉住 revision 1 / 100 / 201 各跑 8×32KiB 分词。复现：

```bash
node --expose-gc scripts/bench_hot.mjs --mode inproc
node --expose-gc scripts/bench_hot.mjs --mode http --port 8141
```

本机实测（Node，HTTP 模式含 JSON/loopback 开销）：

| 指标 | 预算 | 实测（中位/典型） |
|---|---|---|
| 热更（2 增 2 删）中位耗时 | ≤ 25 ms | 约 7–10 ms |
| 钉版 8×32KiB 分词（服务端） | ≤ 250 ms | 约 70–115 ms |
| 常驻 RSS 增量（相对预热后基线） | ≤ 128 MiB | 约 22–35 MiB |
| 峰值 HWM 增量 | ≤ 128 MiB | 约 40–90 MiB |

关键在于热更只做持久 trie 的**路径复制**（每条词元 12..32 个节点）并就地维护活词元
映射，历史快照只持有各自的 trie 根，不再每版整表复制——200 轮后保留堆增量仅数 MiB，
旧实现同场景几十轮即 OOM。Python 参考实现热更中位约 5–6 ms、峰值 RSS 增量约 7 MiB，
分词约 0.3s（参考实现，非 Compose 主服务）。

Python 参考实现（`app/`，同样算法、含 400 例随机朴素对拍）在大批量分词规模约 1.6–2.3s，
故 Compose 主服务选用 Node。

## 测试

```bash
# 引擎语义 + 500 例与朴素贪心的随机对拍 + 截断性质 + 多版快照/撞号拒收（Node）
node tests/test_node_engine.mjs

# 引擎语义 + 400 例对拍（Python 参考）
python3 -I tests/test_engine.py

# 真实起服务的 73 项 HTTP 契约测试（规格全流程 / 原子拒收 / 别名 / 并发 /
# 多版钉住回放 / 合并表撞号拒收 / 非法修订号 4xx）
python3 -I tests/test_http.py --node          # 测 Node 服务（默认端口 8123）
python3 -I tests/test_http.py                 # 测 Python 参考服务

# Node / Python 跨语言对拍
python3 -I tests/cross_diff_gen.py && node tests/cross_diff.mjs
```

## 目录

```
Dockerfile              # node:22-slim 镜像
docker-compose.yml      # 一键启动，8000 端口 + 健康检查
.dockerignore
node_service/
  tokenizer.js          # 合并表校验、持久 trie 特殊词元与多版快照、堆+链表 BPE、UTF-8 回退
  server.js             # 零依赖 HTTP 服务、路由/别名、批次快照、流式响应
  package.json
app/                    # 等价 Python 参考实现（engine.py / server.py）
tests/                  # 引擎对拍与 HTTP 契约测试
scripts/                # 基准：bench_node.mjs（分词）、bench_hot.mjs（热更/多版快照 SLO）、bench.py
```
