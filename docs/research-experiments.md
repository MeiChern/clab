# Clab Research 实验与图表

在研究群选择项目工作目录并创建研究任务。在项目根目录放置 `research-experiment.json`，然后在桌面端打开「群聊设置 → 实验与图表 → 运行实验」。Clab 在本机执行配置里声明的脚本。请使用自己信任的脚本。

```json
{
  "data": [{ "id": "observations", "path": "data/observations.csv" }],
  "steps": [
    {
      "id": "summarize",
      "script": "analysis/summarize.R",
      "inputs": ["observations"],
      "outputs": [{ "id": "summary", "path": "summary.csv", "kind": "table" }]
    },
    {
      "id": "plot",
      "script": "analysis/plot.R",
      "inputs": ["summary"],
      "outputs": [{ "id": "trend", "path": "trend.png", "kind": "figure" }]
    }
  ]
}
```

- Clab 按输入和输出的声明顺序，将绝对路径作为参数传给脚本。R 用 `commandArgs(trailingOnly = TRUE)`，Python 用 `sys.argv[1:]`。脚本在独立工作目录运行，输入是副本，输出写入指定参数路径。辅助脚本、配置和环境锁文件可作为 `data` 声明，再列入对应步骤的 `inputs`。需要指定解释器时，在 Clab 启动环境设置 `CLAB_RSCRIPT` 或 `CLAB_PYTHON`。
- `path` 使用项目相对路径，目录分隔符为 `/`。`id` 从小写字母开始，可包含小写字母、数字、`_` 和 `-`。表支持 UTF-8 CSV、TSV、JSON，图支持 PNG、JPEG、SVG、PDF。实验面板显示各步的输入、耗时和版本，并可下载产物。
- 更新数据文件或脚本后，选择「按依赖重跑」。Clab 按文件内容比对版本，沿用仍有效的产物。下游步骤只在自己声明的输入、脚本或配置改变时执行；重算后输出内容相同的分支会停在本步。要跑完每个步骤并全面复核报告，选择「全量重跑」。分析依赖必须显式声明，已安装包和其他环境变化可通过更新环境锁文件触发重跑。
- 每个步骤的结果全部通过文件校验后，Clab 会保存断点。关闭或意外退出 Clab 时正在执行的实验会在重新打开后自动继续。脚本失败或手动停止后，可以在实验面板选择「从断点续跑」，也可选择「从头重跑」。续跑按当前输入、脚本和产物版本判断哪些步骤可沿用，中断时尚未完成校验的步骤会重新执行。
- 报告中的 `A-SUMMARY` 和 `A-TREND` 分别对应结果表和图件。Clab 按产物版本定位受影响的结论，复核通过后在原消息更新报告。数值由结果表的摘录核对，图件以版本追踪，较长表格应配一份含关键数值及单位的摘要表。
