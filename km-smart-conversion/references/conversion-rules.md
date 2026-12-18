# 智能转译实现参考

## 模型决策与截图

- 当前实现按源码中高能力候选模型的顺序尝试，再考虑已配置或默认模型。每个候选依次尝试 `max`、`xhigh`、`high`。仅在首次选型遇到明确的模型或推理档不支持时尝试下一个组合。首次成功后本次采集固定使用该组合。当前候选和顺序以源码为准。
- 决策结合用例目标、当前阶段、相关导航、近期已执行动作和当前页面。模型一次返回一个动作，`elements` 只能引用当前页面编号，`evidence` 只写实际观察到的界面事实。回看刚执行的操作时，已完成则推进，需要中间动作则在新页面重新判断。
- 启动阶段通过项目配置打开目标 App，本身不写入 YAML。检查阶段可核对一个或多个能证明预期的可见元素。点击、长按、清空和输入使用当前可操作的单个元素。实际执行所需触点可由当前控件边界计算，YAML 保存可复验的定位器。
- 截图是否可用取决于后台是否允许当前配置服务地址接收截图，以及当前页面是否满足截图条件。确认目标 App 在前台后使用目标区域画面辅助理解控件位置。截图受限时用控件树继续，证据仍不足时记为待补全。权限或服务地址的变更以当前授权为准。

## 旧步骤复用

- 阶段签名包含项目 App 配置及原阶段内容。通过 `workbench.captureStages` 的 `start` 和 `count` 取出步骤范围，验证 `digest`，并检查该范围没有 `pending`。用 `complete` 判断是否还有动作需要采集。
- 历史文件缺少阶段记录时，实现可在审核版本一致的条件下按旧的步骤描述匹配。旧登录阶段缺少清空动作时，重新识别对应表单，避免叠加旧输入。
- 回放中的每个动作或检查都在当前页面重新匹配。保留已确认的动作，再从更新后的界面继续。受前序失败阻断的阶段可保留旧定位供下次重采，并明确标注本次未执行。

## YAML 与保存保护

- `testinfo` 保存归档 ID、标题和执行标志。`testcase` 按实际操作顺序保存步骤。`workbench` 保存 `projectId`、`module`、审核版本 `version`、`origin`、`conversionMode` 和 `captureStages`。`origin` 保留 `projectId`、`archiveId`、`reviewVersion` 和 `caseCodes`。
- 通用步骤字段是 `operate_type` 和 `path`。元素步骤另存 `find_type` 和 `element_info`。输入使用 `send_content`。实际核对文本或描述时，可保存 `check_attribute` 和 `check_value`。草稿阻塞项使用 `operate_type: pending`，在 `path` 中说明缺失条件或未执行原因。
- 以项目和归档为键找已有转换。已有多份历史文件时，优先选择非草稿，再优先真机采集，最后比较修改时间。首次转换才创建目标文件。
- 取消、缺少确认成功的采集步骤、已有 YAML 时发生页面读取失败、归档已删除、目标 YAML 被修改或删除、文件正在排队或运行，都要保护原文件。含待补全项的 YAML 在场景编排补全后才能进入执行调度。

## 源码索引

- 采集阶段、定位器、模型指令、回放与输出字段由 `plan`、`locator_for`、`MODEL_INSTRUCTIONS`、`PhoneFlow`、`previous_stage` 和 `generate` 实现。 [case_conversion.py](../../automation-workbench/case_conversion.py)
- 归档版本校验、模型选择、截图授权和保存保护由 `conversion_source`、`convert_archive`、`conversion_decider`、`conversion_vision_enabled` 和 `convert_on_device` 实现。 [server.py](../../automation-workbench/server.py)
- 文件夹筛选和草稿入口见智能转译页面。 [conversions.js](../../automation-workbench/static/conversions.js)
- 定位器和欢歌底部导航分别见 `smartLocators` 和 `smartBottomTabs`。 [smart-cases.js](../../automation-workbench/static/smart-cases.js)
