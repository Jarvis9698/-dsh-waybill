# dsh-waybill 通用客户端

`it_master.py` —— 给外部程序（Codex / 任意脚本）用的一行命令接口。
协议和早期版本的 dsh-it-master 客户端完全一致，区别只是不写死路径，并且
派单时自动加「直接执行」前缀和 `git diff` 叮嘱。

## 队列注册表

| 目标 | 队列目录 |
|---|---|
| `proj-b` | `D:\queues\proj-b` |
| `proj-a` | `D:\queues\proj-a` |

加新项目：改 `it_master.py` 顶部的 `队列表`，再在 `cordis.patch.yml` 里加一个实例。

## 用法

```
python it_master.py 派   --目标 proj-a --内容 "把 X 改成 Y" --超时 1800
python it_master.py 状态 --目标 proj-a --编号 20261202T130000-abcd
python it_master.py 取   --目标 proj-a --编号 20261202T130000-abcd --超时 1800
python it_master.py 中断 --目标 proj-a --编号 20261202T130000-abcd --原因 "跑太久"
python it_master.py 催   --目标 proj-a --编号 20261202T130000-abcd --内容 "报告进度"
python it_master.py 概况 --目标 proj-a
python it_master.py 清理 --目标 proj-a --保留 20
```

所有命令输出一行 JSON 到 stdout。退出码：`0` 成功 / `1` 任务失败或超时 / `2@ 参数或环境错误。

派单默认阻塞等结果；加 `--不等` 立刻返回编号，之后用 `取` 跟进（多任务并行推荐）。

## 给 Codex / GPT 的最小调用约定

```
python D:\tools\dsh-waybill\it_master.py 派 --目标 proj-a --内容 "<任务全文>" --超时 1800
```

返回的 JSON 里有 `"回复"` 字段（目标会话写的结构化结论）和 `"状态"`。
**审代码请看 `<队列>/<编号>-diff.txt`，不要只看 `"回复"` 里的文字** ——
回复是自我陈述，diff 才是实际改动。

## 三个手段别混用

| 手段 | 有效状态 | 破坏性 | 用途 |
|---|---|---|---|
| `取消` | 只有排队中 | 无 | 队尾任务不要了（本脚本未封装，直接写 `-取消.json`） |
| `催` | 只有执行中 | 无，当前轮继续 | 磨蹭太久，让它说进展 |
| `中断` | 排队中 + 执行中 | 有，当前轮废掉 | 别干了，换指令 |

中断原因会写进会话日志（`turn/end` 的 `reason.kind = aborted`，
内层 `reason.reason` 带自定义原因），目标会话自己翻日志能看到为什么被掐。

## 已知限制

- 测试库密码等凭证**不要**写进任务正文（`AGENTS.md` 有明文规定）。
- 中断/催问只在「执行中」有意义，状态不对会直接返回「跳过」。
- `催` 依赖模型走到下一个 step 边界；卡在长工具调用里时催不出来，这时才用中断。
