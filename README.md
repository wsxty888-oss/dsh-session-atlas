# 会话检索 · Session Atlas

在 DSH 工作区标题左边加一个「会话检索」按钮（`Ctrl/Cmd+K`），按关键词在所有历史会话里搜，直接告诉你「这件事我是在哪个会话里做的」，回车跳过去。

不联网、不上传任何内容，只读本机 `~/.dsh/sessions/**` 下的会话日志。

## 为什么需要

会话开多了就记不住：改下载页那次是在哪个会话聊的？上次调 `worker.js` 的结论在哪？只记得一个词，比如「摄像头」「官网」「KV」——手动翻几十个会话不现实。

这个插件在 Host 侧对会话日志建一份关键词索引，客户端只做搜索和跳转。

## 用法

1. 打开任意会话，点标题左边的「会话检索」，或按 `Ctrl/Cmd+K`
2. 输入关键词，中文子串即可（「摄像」能命中「摄像头」）
3. 结果显示会话标题、命中处数、最后活动时间、工作区，以及匹配到的原话片段
4. `↑` / `↓` 选择，回车跳转

## 原理

- 扫描 `~/.dsh/sessions/<workspace>/<session-uuid>/session.v4.jsonl.zstd`
- 日志是多个独立压缩 zstd 帧拼接而成：先按 zstd 容器结构走帧边界（不需要解压），再逐帧解压
- 每帧之间让出事件循环，所以全库冷扫描不会卡死 Host
- 索引按 `(文件大小, 修改时间)` 增量更新，平时只扫变化过的文件
- 匹配是字面子串（大小写不敏感），不需要分词

细节见 [docs/DETAIL.md](docs/DETAIL.md)。

## 安装

这是 DSH 插件（Host 半 + Client 半），通过 `cordis.patch.yml` 以 insert 方式注入：

```yaml
- insert:
    - id: session-atlas
      name: '@local/dsh-session-atlas'
```

客户端半依赖 `@deepseek-ai/dsh-client-ui-slots`，无构建步骤，纯 ESM。

## 结构

| 文件 | 作用 |
|---|---|
| `index.js` | Host 侧：扫描、解帧、建索引、提供搜索 API |
| `client.js` | Client 侧：命令面板 UI 与跳转 |
| `locale/*.json` | 中英文案 |
| `docs/DETAIL.md` | 使用与实现细节 |

## 已知边界

- 只在本地会话文件上建索引，不联网
- 首次打开建全库索引（约 8 秒 / 120 个会话），之后增量
- 宿主会话存储格式若从 `session.v4` 升级，解析逻辑需同步改

## 参与

- 发现问题或有想法，直接开 Issue
- 改进代码，欢迎直接提 PR；改解析逻辑时请顺带更新 `docs/DETAIL.md`

## 许可证

[MIT](LICENSE) © 2026 风谷长青（[wsxty888-oss](https://github.com/wsxty888-oss)）

可自由使用、修改、分发与商用，保留版权声明即可。