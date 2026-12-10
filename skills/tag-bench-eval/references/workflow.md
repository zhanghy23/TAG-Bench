# 执行、错误分类与恢复

附带运行器已在 macOS/POSIX 做离线验证；Linux 需补齐 Chromium 系统依赖，Windows 建议使用 WSL/Linux 容器。不要把这些离线测试声称为已经实际调用了某个新模型。

## 参数与导入

评测分成两套独立连接：`--trace-base-url` 对应固定 GPT-5.6-sol，`--judge-base-url` 对应用户选择的评审服务；分别在终端输入各自 Key。`--judge-model` 由用户明确提供，用于视频功能主判与画面评分；`--image-review-model` 可另选图片复核模型，不填则使用已选的视频模型（需要用户确认）。两种 Judge 当前共享 Judge URL/Key；若来自不同接口/凭据，须先适配连接，不擅自复用 Trace Key。生成模型另有独立 URL/Key。

新 plan 的 schemaVersion=3，`evaluation.traceBaseUrl`、`judgeBaseUrl`、`judgeModel`、`imageReviewModel` 都必须明确记录，Key 不存 plan。`init` 没收到 `--judge-model` 时在真实终端询问，无 TTY 则报错，没有 Seed 默认值。保留读取 v1/v2 已记录模型以恢复或导出旧任务；v1 的 `evaluation.baseUrl` 与旧 CLI `--evaluation-base-url` 只兼容复用 **URL**，会提示弃用。两个 Key 仍独立输入，不允许留空继承，新旧参数不能混用。用户选择的服务必须兼容当前 Chat Completions 协议、JSON 判定契约和对应视频/图片输入；不支持时报告未评分/配置问题，不静默改用 Seed 或其他模型。

生成默认 Chat Completions SSE、JSON object、temperature=1、max_tokens=128000、每轮 1800 秒、最多 3 轮。先确认服务支持；不支持的请求不能靠盲目大队列重试解决。Kimi-K2.6 默认 temperature=0.6、`extraBody.thinking.type=disabled`。其他模型特有参数写入 plan.extraBody，不静默猜测协议。

导入：`init ... --import-root /absolute/generated`，布局 `<game-id>/game-source/{package.json,index.html,tsconfig.json,src/main.ts}`，同时必须有 `<game-id>/targets.json` 且哈希一致。用户需确认模型来源。复制到独立 run 后 `generationRegenerated=false`；输入缺失/契约不合法是输入问题，不直接算模型 0 分。

Harness 核心文件须与内置 e2bac5b 哈希一致。Trace 固定 `gpt-5.6-sol`，`VLM_JUDGE_MODEL` 和 `VLM_IMAGE_REVIEW_MODEL` 分别取用户确认的两个模型，显式覆盖历史配置默认值。分别设置 `TRACE_AGENT_BASE_URL` 与 `VLM_JUDGE_BASE_URL`；内部 Key 为 `TAG_BENCH_TRACE_KEY`、`TAG_BENCH_JUDGE_KEY`，按阶段只给所需子进程，构建/Replay 不继承。Trace 最多 30 次基础设施重试；selection `repair-waves=1`、`repair-rounds-per-wave=5`。

Probe Plan 第三轮后保留合法项，仅非法 single_probe 降 composite_required；requirement_missing 和原 composite_required 不改业务判断。非法 JSON、身份对齐失败、其他状态契约非法仍可失败。插桩保留已接受修改，未解决单探针按 Harness 转组合验证；零覆盖仍尝试视觉选片，但 Replay 可能继续失败。

## 错误与计分

| 情况 | 处理 |
| --- | --- |
| 完整有效报告 | completed，原报告功能/动态/画面分 |
| 完整 stop 但生成 JSON/源码契约非法 | fallback-scored，base 0、dynamic 0、无画面；不反馈错误重写 |
| install 成功后，Vite 因明确源码语法等问题构建失败 | 同上；下载/权限/磁盘失败不算源码 0 分 |
| Replay 失败，但完整终态 selection 对全部需求分类且 coverableTargets=0 | base 0；replay_trace_issue/excluded 为 dynamic，code_issue/skip_unmet 为失败；标记非 Judge 完成，无画面分 |
| Trace/Probe/Judge 格式错误、部分 Judge、证据不全 | unscored；保留准确阶段和证据，不凭日志猜逐项判定 |
| 401/403、路由/无实例、持续 429/5xx、DNS/网络/磁盘 | unscored；立即停止整批，余项 not-started，不记模型失败分 |
| 报告有效但视频被清理 | 保留报告分数，artifactIssues 标记包不完整，不声称视频齐全 |

冗余 ID 索引与 targets.results 矛盾时不要改原报告。导出器拒绝矛盾报告；经用户确认才能在独立、注明来源的副本修正冗余索引，不能改判定/分数。

## 恢复（需要用户授权）

运行器不覆盖已有 run、无自动 --force。保留旧 attempt；说明拟复用证据，再恢复。

- 仅缺 Judge：核对 targets、final suite/selection、所有视频和 sidecar 一致，复制到新 attempt，用 `judge-final-suite --resume`，不重做生成/Trace。
- Trace/selection 中断：Harness 原生 `trace --resume` / `select-traces --resume`。先核对提交、固定需求及源码哈希，不混入其他模型/旧版本缓存。
- Replay 失败：区分原始源码、仪表化改动和运行基础设施。可证实的零覆盖计分先导出；新 attempt 再重试，不删除旧视频。
- 完整 stop 但生成契约失败不是续写；用户明确要新生成才创建新 run ID。

手工恢复也使用同一 public-config 和该任务已确认的评测模型，更新规范 manifest/timing/marker，不能只把 status 改 completed。以当前 CLI help 为准，仓库历史 README 的 v5/v6 描述不是当前默认流程。

这里“同一评测模型”指该任务 manifest 中已确认的模型。新选 Judge 要用新 attempt，不把旧 Judge 的部分结果与新 Judge 缓存拼接。导出的 CSV、JSON 和 HTML 均保留视频/画面 Judge 与图片复核 Judge 的准确 ID；不同 Judge 的分数不能直接混作同口径排名。

输出用持久目录，不用可能被清理的 /tmp。远端只复制 skill/需求/源码并核验，密钥在目标终端输入，不能写文件后 SCP。可选唯一 tmux，必须给用户完整启动和 attach 命令；没有 tmux 就普通终端，不假定底部 UI 可见。

导出允许明确标注 partial 快照；活跃游戏不是终态，均分不能静默把 unscored 补 0。视频保留原始 WebM 和时间轴，不为打包改变帧率；Judge 提交 MP4 若存在也保留。最终 ZIP 不依赖 GitHub token、作者服务器或 Demo。
