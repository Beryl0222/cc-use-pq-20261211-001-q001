# 跨馆借展装箱交接核验台

用离线文件核对出借馆的装箱册、接收馆的独立回执及库房安排。所有示例均为虚构。分钟、克及字节位置采用整数。时间窗和证据范围采用左闭右开。

## 使用

体检命令为 `npm test`，构建为 `npm run build`，完整演示为 `npm run acceptance`，换箱情景演示为 `npm run acceptance-repack`。构建后 `npm run loan-vault -- preview` 可读取以下文件参数。

| 选项 | 输入 |
| --- | --- |
| `--catalog` | 目录版、借展册、部件、运输箱与库房窗口 |
| `--inventory` | 每个收件渠道的编号及相对文件名 |
| `--receipts` | 接收馆对确切封册、箱号和封条的检查 |
| `--plan` | 每册候选入库时段及库房关闭范围 |
| `--at` | 截止分钟 |
| `--width` | 每次读取的字节数，缺省 8192，范围 1 到 65536 |
| `--changes` | 换箱说明的渠道清单（`{streams:[{source,file}]}`），帧协议同来件 |
| `--credentials` | 换箱前已完成卸货的凭据集合（`loan-unloading/1`） |
| `--next-receipts` | 下一扇窗（如周五）新箱实际卸货凭据集合 |
| `--out` | `issue-*` 一次性报告的输出路径 |

`issue` 在同样参数上加 `--report`，生成一次性报告。 `verify` 从报告取截止分钟，使用同一组输入重算。 `trace` 以 `--report --inventory --book --object` 取回档案记载的原字节区间及 Base64。 `read` 检视报告。 `compare` 用 `--before --after` 对照两份已出具报告。

`unloading` 使用 `--report --receipts --at` 核对实际卸货。签出用 `issue-unloading` 加 `--out`，复核用 `verify-unloading`。 `ledger` 用 `--report --ledger` 对照签发与现场排班。 `condition` 用 `--report --diary --at` 核对装载前与入库现场的记录，两者也能用对应 `issue-*` 命令签出文件。

`repack` 把换箱说明当作工作台里可正式办理的收件：`--report` 绑定已签发的交接报告，`--changes` 给出换箱帧渠道清单，`--at` 为受理截止分钟，`--width` 控制分块读取；可选 `--catalog`、`--inventory`、`--receipts` 用于回核对确切原封与原来件，`--credentials` 核对换箱前的已卸凭据，`--next-receipts` 核对下一窗口的新箱卸货。签出用 `issue-repack --out` 生成 `loan-repack-audit/1` 信封，复核用 `verify-repack --out`（允许换用不同 `--width` 重算）。`changes`、`issue-changes`、`verify-changes` 为同义命令。

## 来件

一个帧使用十进制 **UTF-8 字节数**、冒号、对应长度的 JSON 和一个换行字节。每册以 `open` 开始，按 ordinal 依次收 `piece`，在 `close` 核对条目数和内容摘要。内容摘要是各条 JSON 原始载荷的 SHA-256 小写十六进制，用换行号连接后再算 SHA-256。证据中的起止覆盖帧，含长度头和末尾换行。

目录按册保存出借方、接收方、入库时段、预期箱件和质量容差。库房只接收归属正确、实际装载符合预约时长和重量的册。独立回执按册、封条、确切内容摘要与接收馆查找，同一分钟出现互斥结论会留待复核。后续出现的相邻独立件仍各自办理。已出具报告同时绑定目录、回执、计划、来源及确切观察结果。验证要求配套原件和报告对应，允许用不同的块大小读取原件。

合成输入及完整字段例见 `tests/fixtures.ts`、`tests/field.test.ts`。原始档案均在独立目录准备，在正式输出处拒绝覆盖同名文件。

## 换箱说明

换箱说明复用同一套十进制长度帧协议：每个帧是一条 `type:"repack"` 的 JSON，字段为 `id`、`book`、`lender`、`minute`、`objects`（原来件编号数组）、`crate` 与 `seal`（确切原箱、原封）、`newCrate` 与 `newSeal`（新箱、新封），可选 `proof`（原册内容摘要）、`party`（送交方）、`note`。渠道清单同样是 `{streams:[{source,file}]}`，文件必须位于清单目录内；分多次到达的批次可列为多个渠道，同一条说明重复到达按 `id` 去重，同 `id` 内容互异记冲突。只到一半的帧由帧读取器报 `wire:truncated`（或相应帧故障）并保留字节区间，不产生换箱效力。

受理结果 `loan-repack-audit/1` 对每条说明给出 `applied`、`review` 或 `pending`（晚于截止分钟）状态及稳定原因码：`unknown_book`、`lender_mismatch`、`proof_mismatch`、`unknown_original_crate`、`original_seal_mismatch`、`original_item_mismatch`、`original_item_crate_mismatch`、`new_crate_must_differ`、`new_seal_must_differ`、`duplicate_instruction_conflict`、`conflicting_repack_destination`、`original_confirmation_conflict`、`after_cutoff`。完整说明对不上确切原封或原来件时只进入 `review` 队列，绝不生成换箱覆盖；同一原件出现互斥新箱目的地时双方均留待复核。仅针对原箱的旧回执会在 `originalConfirmation` 中按原箱原封回查，不覆盖新箱新封。

有效换箱生成 `changes` 覆盖层（含来源、字节区间与载荷摘要），并在 `books` 中把原箱部件逐件分账：换箱前已卸下且凭据质量与未换部件吻合的为 `already_unloaded`（挂已卸凭据），具备新箱证据的在途件为 `in_transit`（带新箱新封），其余为 `held_original` 或 `unverified_early`。下一次窗口只按 `in_transit` 件合计质量与所选 `placement`（左闭右开、含库房最大质量、预约时长与截止时间检查），`--next-receipts` 中的新箱卸货凭据须落在该窗口、质量等于新箱合计；针对原箱的周五凭据以 `repacked_original_crate` 拒收。`consistency.checks` 汇总质量分账、早期凭据、新箱证据、窗口可用与下一窗卸货五项，`consistent` 要求无硬性问题；复核队列与半截来件作为独立工作清单保留，不阻断已证据闭环的窗口安排。两种读取宽度（如 1 与 8192/65536）产出的审计必须深度一致，签出信封可用不同宽度重算复核。完整叙事见 `tests/repack-scenario.ts`、`tests/repack.test.ts` 与 `tests/repack-accept.ts`。
