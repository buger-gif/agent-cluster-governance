/**
 * result-prompt-contract.js — 执行与复核节点唯一的最终回复 JSON 契约模板（单一权威）。
 *
 * 只保留引擎解析器真实消费的字段（status/summary/evidence/acceptedUnitIds/checks/pass/groupAccepted/artifacts）；
 * 池自动 verifier、角色手册输出契约段与 campaign nodePrompt 引用同一份契约常量，不再各处各写一套格式。
 */

export const WORKER_RESULT_JSON_EXAMPLE = '{"status":"completed","summary":"一句话结论","evidence":[{"type":"file","ref":"可回读文件路径","note":"证明了什么"}]}';

export const VERIFIER_RESULT_JSON_EXAMPLE = '{"status":"completed","pass":true,"summary":"验收结论与关键依据","evidence":[{"type":"file","ref":"实际存在的证据路径","note":"核对了什么"}],"checks":[{"name":"完成标准","ok":true,"detail":"实际核对结果","blocking":true}]}';

/** campaign 节点统一结果 JSON 示例（applyVerification / cell groupAccepted / strictEnvelope 解析直接消费）。 */
export const CAMPAIGN_RESULT_JSON_EXAMPLE = '{"status":"completed","summary":"<=120字","evidence":[{"type":"file","ref":"...","note":"..."}],"acceptedUnitIds":["u1"],"checks":[{"name":"...","ok":true,"detail":"...","blocking":true}],"pass":true,"groupAccepted":true}';

/** artifacts 真实元数据精简契约（可选；strictEnvelope 开启时非法元数据会被拒收）。 */
export const ARTIFACTS_CONTRACT_LINE = 'artifacts 可省略或写 []；仅在登记真实产物时填写，每项必须是 {"artifactId":"<标识符>","workspaceId":"<标识符>","path":"<规范化相对路径>","hash":"<64位小写sha256 hex>","bytes":<非负整数>}（hash 为 64位小写sha256 hex，bytes 为非负整数，path 用相对路径）。不要自造 {"type":"file","ref":"...","note":"..."} 写进 artifacts；格式非法会被 strictEnvelope 拒收。';

/** 池工作单元结尾提示行（pool assignment 不解析 acceptedUnitIds，只读结论+证据）。 */
export function workerResultPromptLines() {
  return [
    "结束时给一句简短结论，并在最后输出唯一一个 ```json 代码块（不输出其它代码块），字段示例：",
    WORKER_RESULT_JSON_EXAMPLE,
    "status 只能填 completed 或 failed；未验证或未完成写 failed 并在 summary 说明卡点；只引用可回查的真实证据。",
  ];
}

/** 独立 verifier 结尾提示行（campaign verify 传 campaign=true 带 acceptedUnitIds；池自动复核用精简版）。 */
export function verifierResultPromptLines({ campaign = false } = {}) {
  if (campaign) {
    return [
      "你是独立验收者：不要修改任何产物、不要重复执行单元工作；可以用只读命令检查文件/证据，判定必须引用上面的单元证据，不要替人类做 R2/R3 决定；你的通过只产生 verified，不等于 accepted；最终接受只由真人或明确关口决定，不代签。",
      "checks 中只有真正必须通过的检查才标 blocking:true（失败时 pass:true 也不能放行）；提示性检查标 blocking:false。",
      "你的最终回复必须且只能包含一个 ```json 代码块（不要标题、散文或其它代码块），字段示例：",
      CAMPAIGN_RESULT_JSON_EXAMPLE,
      "pass 必填 true|false；任一 blocking 检查不成立或缺证据时 pass:false；acceptedUnitIds 列出本次确认通过的单元 id。",
      ARTIFACTS_CONTRACT_LINE,
    ];
  }
  return [
    "你是独立验收者：不要修改产物，可用只读命令检查文件/证据，逐条对照完成标准实读核对；生产者自报与摘要只是线索；你的通过只产生 verified，不等于 accepted；最终接受只由真人或明确关口决定，不代签。",
    "最终回复只输出一个 ```json 代码块（不要标题、散文或其它代码块），字段示例：",
    VERIFIER_RESULT_JSON_EXAMPLE,
    "status 为 completed（正常给出判定）或 failed（无法完成验收）；pass 为布尔值，evidence 至少一条，checks 中只有真正必须通过的检查才标 blocking:true，仅提示性检查标 blocking:false。",
    "任一 blocking 检查不成立或缺少证据时必须 pass:false；不得把未验证写成 pass:true，不替人类做 R2/R3 决定。",
  ];
}

/** campaign 普通节点（unit/integrate/cell/lead）统一结果契约段。 */
export function campaignResultPromptLines(kind = "unit") {
  const lines = [
    "结论带可回查证据，不要替人类做 R2/R3 决定。",
    "结束时先写简短结论与证据，然后输出唯一一个 ```json 代码块，字段示例：",
    CAMPAIGN_RESULT_JSON_EXAMPLE,
  ];
  if (kind === "cell") lines.push("小组节点的 groupAccepted 必须显式给出（true=组目标达成，false=有成员未完成）。");
  lines.push(ARTIFACTS_CONTRACT_LINE);
  return lines;
}
