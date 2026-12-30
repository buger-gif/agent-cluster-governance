/**
 * tools.js — 对话即入口：在 DSH 任意会话里用工具触发集群治理。
 *
 * 本文件只保留对外导出与 createClusterTools 组装；具体实现按职责拆在同目录：
 * - tools-common.js       低层错误/身份/渲染小件与 constructTaskHints
 * - tools-render.js       renderCampaign 及按段落拆开的渲染 helper
 * - tools-task-*.js       cluster_task 各 action handler、报告/指标/项目卡片校验、描述与 schema
 * - tools-team.js         cluster_team 与 team_* 管理动作
 * - tools-work-runtime.js startWorkRuntime / controlWork 内部执行体
 * - tools-entry.js        首会话项目负责人认领、角色解析与最终定义包装
 *
 * 约定（task-23 / spec 0003 §8.2）：
 * - 身份只来自宿主入口事实：工具的 `exec.agent` → `actorFromTool`（kind=agent/trust=host）。
 *   参数里的 approver/by 一律不是身份来源；人类 grant 只能由面板验证人类或当前回合会话用户消息经项目负责人提交；agent 不得代签。
 * - 引擎错误（403/409/422）与 ConstraintError 原样渲染成「中文说明（code=…, status=…）」，
 *   不吞掉、不伪造成成功。
 * - 引擎尚未实现的能力（retryNode/reverifyNode/exportCampaign）显式返回 501 not_implemented。
 * - task-30（W8-D）能力边界只在工具层收紧：
 *   1) 导出仅 verified human（human+verified+panel）可调用，agent/匿名一律 403；人类导出走面板。
 *   2) 任务的 workspacePath/workspaceId 只属于项目负责人会话/人类入口；调用者若是某个
 *      campaign 节点会话（只读扫描 nodes[].sessionId），显式选工作区返回 403
 *      execution_agent_no_cross_workspace；不传工作区（继承 cwd）仍允许。
 *   两处都 fail-closed，且不改变 HTTP/REST 路径与旧错误码语义。
 */
import { createToolRuntime } from "./tools-runtime.js";
import { buildClusterDefinitions } from "./tools-schemas.js";
import { wrapClusterDefinitions } from "./tools-entry.js";

export {
  constructTaskHints,
  CROSS_WORKSPACE_CODE,
  errorText,
  failure,
  toLosslessJson,
  actorOrNull,
  projectOwnerStoodDownToolBlock,
  withClusterStanddownGate,
  collectExecutionSessionIds,
  campaignUnitProgress,
  renderCheckpoint,
  renderCancelImpact,
  normalizeUnitSpec,
} from "./tools-common.js";
export { renderCampaign } from "./tools-render.js";
export { resolveTaskCallerRole } from "./tools-entry.js";

export function createClusterTools(options = {}) {
  const runtime = createToolRuntime(options);
  return wrapClusterDefinitions(runtime, buildClusterDefinitions(runtime));
}
