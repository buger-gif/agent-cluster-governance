/**
 * 常驻团队治理违规历史的只读归一。
 *
 * 旧数据可能只有 assignment.stopReason=team_governance_violation，而没有 team.violations
 * 字段；这类旧交办本身就是治理失败证据，不能因 runtime 为空或插件重载而看不见。
 * 只读派生，不往 teams.json 写伪造的 code/subagentId/tool/callId；已有持久 violations
 * 时以其为准，避免把同一批旧交办重复计入历史。
 */

export const TEAM_GOVERNANCE_VIOLATION_STOP_REASON = "team_governance_violation";

export function isLegacyTeamGovernanceViolation(violation) {
  if (violation?.legacy === true) return true;
  return !(typeof violation?.code === "string" && violation.code.trim());
}

/** 从旧 assignment 派生缺失细分字段的治理违规历史行（不含编造的 code/subagentId/tool/callId）。 */
export function legacyTeamGovernanceViolations(team) {
  const assignments = Array.isArray(team?.assignments) ? team.assignments : [];
  const seen = new Set();
  const rows = [];
  for (const assignment of assignments) {
    if (!assignment || assignment.stopReason !== TEAM_GOVERNANCE_VIOLATION_STOP_REASON) continue;
    const assignmentId = typeof assignment.id === "string" && assignment.id.trim() ? assignment.id.trim() : null;
    if (assignmentId) {
      if (seen.has(assignmentId)) continue;
      seen.add(assignmentId);
    }
    const at = typeof assignment.endedAt === "string" && assignment.endedAt
      ? assignment.endedAt
      : (typeof assignment.startedAt === "string" && assignment.startedAt ? assignment.startedAt : null);
    rows.push({
      legacy: true,
      stopReason: TEAM_GOVERNANCE_VIOLATION_STOP_REASON,
      assignmentId,
      at,
      missing: ["code", "subagentId", "tool", "callId"],
    });
  }
  return rows;
}

/**
 * 有效治理违规历史：持久 violations 优先（已有详细证据时不重复叠加旧交办），
 * 否则从历史治理失败交办只读派生。
 */
export function teamGovernanceViolations(team) {
  const persisted = Array.isArray(team?.violations) ? team.violations : [];
  if (persisted.length > 0) return persisted;
  return legacyTeamGovernanceViolations(team);
}
