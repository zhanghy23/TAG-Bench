# TAG-Bench v8.3 固定需求

`catalog.json` 列出当前 40 款游戏，指向 `targets/<game-id>.json`，内含完整描述及逐项 condition/expectedOutcome。
文件逐字节复制自既有正式评测需求，没有重新调用模型生成。用 `SHA256SUMS.txt` 验证未变化。

Fight Back 已替换 Solar Defence；Cannonbolf、Market Street Tycoon 不在当前目录。
不分发参考游戏源码，也不附历史被测模型实现或答案。

下载仓库后直接读取 `targets/`；完整操作见 `skills/tag-bench-eval/SKILL.md`。
skill 自带相同需求 ZIP 和已验证的 v8.3 Harness 快照，不依赖原作者 GitHub 上传权限。
最终输出评分、报告和视频 ZIP；不得手工增删需求或给模型验证反馈重写代码。
