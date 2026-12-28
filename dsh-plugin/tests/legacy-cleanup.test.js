import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  realpathSync, rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  applyCopyQuarantine, applyLegacyCleanup, hashTree, rollbackFromBackup, scanLegacyState,
} from "../scripts/plan-legacy-cleanup.js";
import {
  CAMPAIGN_TOMBSTONES_FILE, buildCampaignTombstones, serializeCampaignTombstones,
} from "../lib/campaign-tombstones.js";
import { CommitWriter } from "../lib/commit-writer.js";

const SCRIPT = fileURLToPath(new URL("../scripts/plan-legacy-cleanup.js", import.meta.url));
const LOCK_CONTENT = "fixture-lock-not-a-real-token";
const TOMBSTONE_REL = `instances/default/${CAMPAIGN_TOMBSTONES_FILE}`;
const TOMBSTONE_PATH = join("instances", "default", CAMPAIGN_TOMBSTONES_FILE);
const NOW = new Date("2026-12-23T18:30:00.000Z");
const TOMBSTONE_DIGEST = "a".repeat(64);
const TOMBSTONE_UPDATED_AT = "2026-12-01T00:00:00.000Z";

const CANDIDATE_IDS = [
  "c_legacy_terminal", "c_paused_legacy_1", "c_paused_legacy_2",
  "c_tmp_str", "c_tmp_terminal",
].sort();
const KEEP_IDS = [
  "c_active_path_str", "c_active_team_uuid", "c_active_team_path", "c_active_owner_path_id",
  "c_workspace_id_path", "c_blocked_live", "c_no_ws_blocked", "c_paused_no_ws",
  "c_keep_owner_ref", "c_live_ref", "c_identity_conflict_ref", "c_team_ref",
  "c_paused_active", "c_blocked", "old2",
].sort();
const UNKNOWN_IDS = [
  "c_identity_conflict", "c_subpath_str", "c_no_workspace", "c_unresolved_uuid",
  "not_an_object", "old1",
].sort();
const ALL_CAMPAIGN_IDS = [...CANDIDATE_IDS, ...KEEP_IDS, ...UNKNOWN_IDS].sort();
const DUTY_CANDIDATE_IDS = [
  "d_live_legacy_campaign", "d_live_legacy_workspace", "d_live_legacy_workspace_2",
].sort();
const MODIFIED_FILES = [
  "instances/default/duty.json", "instances/default/project-owners.json",
  "instances/default/state.json", "instances/default/teams.json",
].sort();
const MOVED_FILES = ["campaigns/old1.json", "campaigns/old2.json", "state.json"].sort();
const CHANGED_FILES = [...MODIFIED_FILES, ...MOVED_FILES, TOMBSTONE_REL].sort();
const ATTACHMENT_FILES = [
  "instances/default/campaigns/c_legacy_terminal/artifact.txt",
  "instances/default/campaigns/c_tmp_str/attachment.txt",
  "instances/default/campaigns/c_active_path_str/note.txt",
];

function sha256(buffer) { return createHash("sha256").update(buffer).digest("hex"); }
function sha256File(file) { return sha256(readFileSync(file)); }
function sorted(values) { return [...values].sort(); }
function putText(file, text, mode = 0o644) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text, { mode });
  chmodSync(file, mode);
}
function putJson(file, value) {
  putText(file, `${JSON.stringify(value, null, 2)}\n`);
}
function readJsonFile(file) { return JSON.parse(readFileSync(file, "utf8")); }
function tempParent(prefix) { return mkdtempSync(join(tmpdir(), prefix)); }
function runCli(args, { home } = {}) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: "utf8",
    env: home ? { ...process.env, HOME: home } : process.env,
  });
}
function fileMtimes(root) {
  const result = {};
  const walk = (directory, rel) => {
    for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const abs = join(directory, entry.name);
      const relPath = rel ? `${rel}/${entry.name}` : entry.name;
      const stat = statSync(abs);
      result[relPath] = { mtimeMs: stat.mtimeMs, directory: entry.isDirectory() };
      if (entry.isDirectory()) walk(abs, relPath);
    }
  };
  walk(root, "");
  return result;
}

function campaignFixture() {
  return {
    c_legacy_terminal: { status: "completed", workspace: "/work/legacy-project", workspaceId: null },
    c_paused_legacy_1: { status: "paused", workspace: "/work/legacy-project", workspaceId: null },
    c_paused_legacy_2: { status: "paused", workspace: "/work/legacy-project", workspaceId: null },
    c_tmp_str: { status: "cancelled", workspace: "/tmp/old-run", workspaceId: null },
    c_tmp_terminal: { status: "completed", workspace: "/tmp", workspaceId: null },
    c_active_path_str: { status: "completed", workspace: "/work/active-a", workspaceId: null },
    c_active_team_uuid: { status: "completed", workspace: "/work/active-b", workspaceId: "uuid-active-b" },
    c_active_team_path: { status: "completed", workspace: "/work/active-a", workspaceId: "/work/active-a" },
    c_active_owner_path_id: { status: "completed", workspace: "/work/active-c", workspaceId: "/work/active-c" },
    c_workspace_id_path: { status: "completed", workspace: null, workspaceId: "/work/active-c" },
    c_blocked_live: { status: "blocked", workspace: null, workspaceId: null },
    c_no_ws_blocked: { status: "blocked", workspace: null, workspaceId: null },
    c_paused_no_ws: { status: "paused", workspace: null, workspaceId: null },
    c_keep_owner_ref: { status: "completed", workspace: null, workspaceId: null },
    c_live_ref: { status: "completed", workspace: null, workspaceId: null },
    c_identity_conflict_ref: { status: "completed", workspace: "/work/active-b", workspaceId: "uuid-unresolved" },
    c_team_ref: { status: "completed", workspace: "/work/active-a", workspaceId: null },
    c_paused_active: { status: "paused", workspace: "/work/active-a", workspaceId: "uuid-active-a" },
    c_blocked: { status: "blocked", workspace: null, workspaceId: null },
    c_identity_conflict: { status: "completed", workspace: "/work/active-a", workspaceId: "uuid-unresolved" },
    c_subpath_str: { status: "completed", workspace: "/work/active-a/smoke7", workspaceId: null },
    c_no_workspace: { status: "cancelled" },
    c_unresolved_uuid: { status: "completed", workspace: "/work/other", workspaceId: "uuid-unknown" },
    not_an_object: "junk",
  };
}

function populateFixture(root) {
  const inst = join(root, "instances", "default");
  const marker = { version: 1, kind: "legacy-v1", ok: true, instanceId: "default" };
  putJson(join(root, "migrations", "legacy-v1.done.json"), marker);
  putJson(join(root, "state.json"), {
    version: 1,
    campaigns: {
      old1: { status: "cancelled", workspace: {} },
      old2: { status: "blocked", workspace: {} },
    },
    updatedAt: "2026-12-13T00:00:00.000Z",
  });
  putJson(join(root, "campaigns", "old1.json"), { id: "old1", status: "cancelled" });
  putJson(join(root, "campaigns", "old2.json"), { id: "old2", status: "blocked" });
  putText(join(root, "ledger.jsonl"), "root-ledger-line\n");
  putText(join(root, "manuals", "guide.md"), "# manual\n");
  putText(join(root, "shared", "notes.txt"), "shared notes\n");

  putJson(join(inst, "project-owners.json"), {
    version: 1,
    workspaces: {
      "/work/active-a": {
        primary: { sessionId: "s-a" }, activeCampaignId: "c_keep_owner_ref",
        revokedSessions: [{ sessionId: "old-a" }],
      },
      "/work/active-b": {
        primary: { sessionId: "s-b" }, activeCampaignId: "c_identity_conflict_ref",
        revokedSessions: [{ sessionId: "old-b" }],
      },
      "/work/active-c": {
        primary: { sessionId: "s-c" }, activeCampaignId: null,
        revokedSessions: [{ sessionId: "old-c" }],
      },
      "/work/legacy-project": {
        primary: null, activeCampaignId: null,
        revokedSessions: [{ sessionId: "legacy-1" }, { sessionId: "legacy-2" }],
      },
      "/work/malformed-owner": { primary: false, revokedSessions: [] },
      "/work/junk-owner": "junk",
    },
  });

  putJson(join(inst, "teams.json"), {
    version: 1,
    teams: [
      {
        id: "team_active_path", name: "active path team", status: "active",
        workspaceId: "uuid-active-a", workspacePath: "/work/active-a", assignments: [],
      },
      {
        id: "team_active_uuid", name: "active uuid team", status: "active",
        workspaceId: "uuid-active-b", workspacePath: "/work/active-b", assignments: [],
      },
      {
        id: "team_active_running", name: "active running team", status: "active",
        workspaceId: "/work/active-c", workspacePath: "/work/active-c",
        assignments: [{ id: "asg_active_run", state: "running", campaignId: "c_team_ref" }],
      },
      {
        id: "team_retired", name: "retired team", status: "retired",
        workspaceId: "uuid-retired", workspacePath: "/work/retired",
        assignments: [{ id: "asg_old", state: "failed", goal: "ORIGINAL ASSIGNMENT TEXT" }],
      },
      {
        id: "team_retired_running", name: "retired still running", status: "retired",
        workspaceId: "uuid-retired-running", workspacePath: "/work/retired-running",
        assignments: [{ id: "asg_bad", state: "running", goal: "should not isolate" }],
      },
      {
        name: "retired missing id", status: "retired",
        workspaceId: "uuid-missing", workspacePath: "/work/missing", assignments: [],
      },
      {
        id: "team_unknown", name: "unknown status", status: "paused",
        workspaceId: "uuid-unknown", workspacePath: "/work/unknown", assignments: [],
      },
    ],
  });

  const campaignFixtures = {
    ...campaignFixture(),
    old1: { status: "cancelled" },
    old2: { status: "blocked" },
  };
  putJson(join(inst, "state.json"), {
    version: 2,
    indexVersion: 2,
    instanceId: "default",
    updatedAt: "2026-12-23T00:00:00.000Z",
    objective: "fixture index metadata preserved",
    campaigns: campaignFixtures,
  });

  putJson(join(inst, "duty.json"), {
    version: 1,
    items: [
      { id: "d_live_ref", kind: "follow", state: "sent", campaignId: "c_live_ref", workspaceId: "/work/active-b" },
      { id: "d_live_blocked", kind: "follow", state: "open", campaignId: "c_blocked_live", workspaceId: "/work/active-b" },
      { id: "d_live_no_ws_blocked", kind: "follow", state: "open", campaignId: "c_no_ws_blocked", workspaceId: "/work/active-b" },
      { id: "d_live_legacy_campaign", kind: "follow", state: "open", campaignId: "c_paused_legacy_1", workspaceId: "/work/active-a" },
      { id: "d_live_legacy_workspace", kind: "follow", state: "running", campaignId: "c_active_path_str", workspaceId: "/work/legacy-project" },
      { id: "d_live_legacy_workspace_2", kind: "follow", state: "open", campaignId: "c_active_path_str", workspaceId: "/work/legacy-project" },
      ...Array.from({ length: 8 }, (_, index) => ({
        id: `d_acked_legacy_${index + 1}`, kind: "follow", state: "acked",
        campaignId: "c_paused_legacy_1", workspaceId: "/work/legacy-project",
      })),
      { id: "d_acked_active", kind: "follow", state: "acked", campaignId: "c_active_path_str", workspaceId: "/work/active-c" },
      { id: "d_failed_legacy", kind: "follow", state: "failed", campaignId: "c_paused_legacy_1", workspaceId: "/work/legacy-project" },
    ],
  });

  putText(join(inst, "ledger.jsonl"), "instance-ledger-line\n");
  putText(join(inst, "team-reports.jsonl"), "team-report-line\n");
  putText(join(inst, "team-assignment-receipts.jsonl"), "receipt-line\n");
  putText(join(inst, "comm-journal.jsonl"), "comm-journal-line\n");
  putText(join(inst, "insights", "verification.txt"), "verification evidence\n");

  for (const [id, campaign] of Object.entries(campaignFixtures)) {
    const object = campaign && typeof campaign === "object" ? campaign : {};
    putJson(join(inst, "campaigns", `${id}.json`), {
      id,
      status: object.status || "unknown",
      objective: `fixture snapshot ${id}`,
      workspace: object.workspace ?? null,
      workspaceId: object.workspaceId ?? null,
      note: `snapshot:${id}`,
      nodes: [],
      units: [],
    });
  }
  putText(join(inst, "campaigns", "c_legacy_terminal", "artifact.txt"), "legacy terminal attachment\n");
  putText(join(inst, "campaigns", "c_tmp_str", "attachment.txt"), "tmp attachment\n");
  putText(join(inst, "campaigns", "c_active_path_str", "note.txt"), "keep attachment\n");
}

function makeFixture() {
  const root = mkdtempSync(join(tmpdir(), "agent-cluster-legacy-cleanup-"));
  populateFixture(root);
  return root;
}

function evidenceFiles() {
  return [
    "ledger.jsonl",
    "instances/default/ledger.jsonl",
    "instances/default/team-reports.jsonl",
    "instances/default/team-assignment-receipts.jsonl",
    "instances/default/comm-journal.jsonl",
    "instances/default/insights/verification.txt",
    "manuals/guide.md",
    "shared/notes.txt",
    ...ALL_CAMPAIGN_IDS.map((id) => `instances/default/campaigns/${id}.json`),
    ...ATTACHMENT_FILES,
  ].sort();
}
function evidenceHashes(root) {
  return Object.fromEntries(evidenceFiles().map((relPath) => [relPath, sha256File(join(root, ...relPath.split("/")))]));
}

function tombstoneFile(root, instanceId = "default") {
  return join(root, "instances", instanceId, CAMPAIGN_TOMBSTONES_FILE);
}
function writeValidTombstone(root, ids, {
  instanceId = "default", fileInstanceId = instanceId, planDigest = TOMBSTONE_DIGEST,
  updatedAt = TOMBSTONE_UPDATED_AT, mode = 0o600,
} = {}) {
  const file = tombstoneFile(root, fileInstanceId);
  const doc = buildCampaignTombstones({ instanceId, planDigest, campaignIds: ids, updatedAt });
  putText(file, serializeCampaignTombstones(doc), mode);
  return { file, doc };
}

function fixtureById(rows, key, value) {
  const row = rows.find((item) => item[key] === value);
  assert.ok(row, `fixture row not found: ${key}=${value}`);
  return row;
}

function applyFixture(root, aux, { now = NOW, suffix = "main" } = {}) {
  return applyLegacyCleanup({
    stateDir: root,
    backupDir: join(aux, `backup-${suffix}`),
    quarantineDir: join(aux, `quarantine-${suffix}`),
    now,
  });
}

test("17:02 语义扫描：分类、计划、digest、计数，且不残留 archived 概念", (t) => {
  const root = makeFixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const before = hashTree(root);
  const scan = scanLegacyState(root, { instanceId: "default" });
  assert.deepEqual(hashTree(root), before, "scan 必须只读");

  assert.equal(scan.version, 2);
  assert.equal(scan.instanceId, "default");
  assert.equal(scan.production, false);
  assert.deepEqual(scan.errors, []);
  assert.deepEqual(scan.promotions, []);
  assert.deepEqual(scan.counts.projectOwners, { keep: 3, candidate: 1, unknown: 2 });
  assert.deepEqual(scan.counts.teams, { keep: 3, candidate: 1, unknown: 3 });
  assert.deepEqual(scan.counts.campaigns, { keep: 15, candidate: 5, unknown: 6 });
  assert.deepEqual(scan.counts.duty, { keep: 13, candidate: 3, unknown: 0 });
  assert.deepEqual(scan.counts.legacyRootCarriers, { keep: 0, candidate: 3, unknown: 0 });
  assert.equal(scan.counts.liveDutyItems, 6);
  assert.deepEqual(scan.counts.liveDuty, {
    total: 6, keep: 3, isolate: 3, states: { sent: 1, open: 4, running: 1 },
  });
  assert.equal(scan.counts.dutyItems, 16);
  assert.equal(scan.counts.revokedSessions, 5);
  assert.equal(scan.counts.activeOwnerRevokedSessions, 3);
  assert.equal(scan.counts.isolatedRevokedSessions, 2);
  assert.equal(scan.counts.activeTeamRunningAssignments, 1);
  assert.equal(scan.counts.retiredTeamRunningAssignments, 1);
  assert.deepEqual(scan.counts.actions, {
    ownerWorkspaces: 1, teamIds: 1, campaignIds: 5, dutyIds: 3, legacyRootCarriers: 3, total: 13,
  });
  assert.equal(scan.counts.rootLedgerPresent, true);
  assert.equal(scan.counts.instanceLedgerPresent, true);

  assert.deepEqual(scan.migration, {
    markerPresent: true, ok: true, legacyCampaignIds: 2, rootStateCampaignIds: 2, legacyCovered: true,
  });
  const expectedPlan = {
    ownerWorkspaces: ["/work/legacy-project"],
    teamIds: ["team_retired"],
    campaignIds: CANDIDATE_IDS,
    dutyIds: DUTY_CANDIDATE_IDS,
    legacyRootCarriers: MOVED_FILES,
  };
  assert.deepEqual(scan.plan, expectedPlan);
  assert.equal(scan.planDigest, sha256(Buffer.from(JSON.stringify(expectedPlan))));

  const owner = (workspace) => fixtureById(scan.owners, "workspace", workspace);
  assert.equal(owner("/work/active-a").disposition, "keep");
  assert.equal(owner("/work/active-a").reason, "active_project_owner");
  assert.equal(owner("/work/active-a").activeCampaignId, "c_keep_owner_ref");
  assert.equal(owner("/work/active-a").revokedSessions, 1);
  assert.equal(owner("/work/active-b").activeCampaignId, "c_identity_conflict_ref");
  assert.equal(owner("/work/active-c").activeCampaignId, null);
  assert.equal(owner("/work/legacy-project").disposition, "candidate");
  assert.equal(owner("/work/legacy-project").reason, "legacy_project_without_primary_owner");
  assert.equal(owner("/work/legacy-project").revokedSessions, 2);
  assert.equal(owner("/work/malformed-owner").disposition, "unknown");
  assert.equal(owner("/work/malformed-owner").reason, "owner_primary_unrecognized");
  assert.equal(owner("/work/junk-owner").disposition, "unknown");
  assert.equal(owner("/work/junk-owner").reason, "unrecognized_owner_record");

  const team = (id) => fixtureById(scan.teams, "id", id);
  assert.equal(team("team_active_path").reason, "active_team");
  assert.equal(team("team_active_running").reason, "active_team");
  assert.equal(team("team_active_running").runningAssignments, 1);
  assert.equal(team("team_retired").disposition, "candidate");
  assert.equal(team("team_retired").reason, "retired_team_card_evidence_preserved");
  assert.equal(team("team_retired").runningAssignments, 0);
  assert.equal(team("team_retired_running").disposition, "unknown");
  assert.equal(team("team_retired_running").reason, "retired_but_running_assignment");
  assert.equal(team("team_retired_running").runningAssignments, 1);
  const missingIdTeam = scan.teams.find((row) => row.name === "retired missing id");
  assert.equal(missingIdTeam.disposition, "unknown");
  assert.equal(missingIdTeam.reason, "retired_team_missing_id");
  assert.equal(team("team_unknown").disposition, "unknown");
  assert.equal(team("team_unknown").reason, "unrecognized_team_status");

  const campaign = (id) => fixtureById(scan.campaigns, "id", id);
  const expectedCampaign = {
    c_legacy_terminal: ["candidate", "legacy_project_whole_group"],
    c_paused_legacy_1: ["candidate", "legacy_project_whole_group"],
    c_paused_legacy_2: ["candidate", "legacy_project_whole_group"],
    c_tmp_str: ["candidate", "tmp_terminal_unreferenced"],
    c_tmp_terminal: ["candidate", "tmp_terminal_unreferenced"],
    c_active_path_str: ["keep", "active_project_exact_identity"],
    c_active_team_uuid: ["keep", "active_project_exact_identity"],
    c_active_team_path: ["keep", "active_project_exact_identity"],
    c_active_owner_path_id: ["keep", "active_project_exact_identity"],
    c_workspace_id_path: ["keep", "active_project_exact_identity"],
    c_blocked_live: ["keep", "non_terminal_campaign"],
    c_no_ws_blocked: ["keep", "non_terminal_campaign"],
    c_paused_no_ws: ["keep", "non_terminal_campaign"],
    c_keep_owner_ref: ["keep", "terminal_referenced_by_active_work"],
    c_live_ref: ["keep", "terminal_referenced_by_active_work"],
    c_identity_conflict_ref: ["keep", "terminal_referenced_by_active_work"],
    c_team_ref: ["keep", "active_project_exact_identity"],
    c_paused_active: ["keep", "non_terminal_campaign"],
    c_blocked: ["keep", "non_terminal_campaign"],
    old2: ["keep", "non_terminal_campaign"],
    c_identity_conflict: ["unknown", "terminal_active_identity_conflict"],
    c_subpath_str: ["unknown", "terminal_active_project_subpath_not_exact"],
    c_no_workspace: ["unknown", "terminal_without_workspace_identity"],
    c_unresolved_uuid: ["unknown", "terminal_workspace_id_unresolved"],
    not_an_object: ["unknown", "non_object_campaign_record"],
    old1: ["unknown", "terminal_without_workspace_identity"],
  };
  assert.deepEqual(sorted(Object.keys(expectedCampaign)), sorted(ALL_CAMPAIGN_IDS));
  for (const [id, [disposition, reason]] of Object.entries(expectedCampaign)) {
    assert.equal(campaign(id).disposition, disposition, id);
    assert.equal(campaign(id).reason, reason, id);
  }
  assert.equal(campaign("c_identity_conflict").identityConflict, true);
  assert.equal(campaign("c_identity_conflict").pathActive, true);
  assert.equal(campaign("c_identity_conflict").idActive, false);
  assert.equal(campaign("c_identity_conflict").referencedByActiveOwner, false);
  assert.equal(campaign("c_identity_conflict").referencedByLiveDuty, false);
  assert.equal(campaign("c_identity_conflict_ref").identityConflict, true);
  assert.equal(campaign("c_identity_conflict_ref").referencedByActiveOwner, true);
  assert.equal(campaign("c_workspace_id_path").pathActive, false);
  assert.equal(campaign("c_workspace_id_path").idActive, true);
  assert.equal(campaign("c_workspace_id_path").identityConflict, false);
  assert.equal(campaign("c_live_ref").referencedByLiveDuty, true);
  assert.equal(campaign("c_keep_owner_ref").referencedByActiveOwner, true);
  assert.equal(campaign("c_no_ws_blocked").referencedByLiveDuty, true);
  assert.equal("archived" in campaign("c_legacy_terminal"), false, "campaign 行不得有 archived 字段");
  assert.deepEqual(Object.keys(campaign("c_legacy_terminal")).sort(), [
    "disposition", "id", "idActive", "identityConflict", "pathActive", "reason",
    "referencedByActiveOwner", "referencedByLiveDuty", "status", "workspace", "workspaceId",
  ].sort());

  const duty = (id) => fixtureById(scan.duty, "id", id);
  assert.equal(duty("d_live_ref").reason, "live_duty_of_preserved_work");
  assert.equal(duty("d_live_blocked").reason, "live_duty_of_preserved_work");
  assert.equal(duty("d_live_no_ws_blocked").reason, "live_duty_of_preserved_work");
  for (const id of DUTY_CANDIDATE_IDS) {
    assert.equal(duty(id).disposition, "candidate", id);
    assert.equal(duty(id).reason, "live_duty_of_legacy_project", id);
  }
  for (let index = 1; index <= 8; index += 1) {
    const row = duty(`d_acked_legacy_${index}`);
    assert.equal(row.disposition, "keep", row.id);
    assert.equal(row.reason, "non_live_historical_never_isolated", row.id);
  }
  assert.equal(duty("d_acked_active").reason, "non_live_historical_never_isolated");
  assert.equal(duty("d_failed_legacy").reason, "non_live_historical_never_isolated");

  assert.equal(fixtureById(scan.legacyRootCarriers, "relPath", "state.json").disposition, "candidate");
  assert.equal(fixtureById(scan.legacyRootCarriers, "relPath", "state.json").reason, "migrated_legacy_index_covered_by_instance");
  for (const name of ["old1", "old2"]) {
    const row = fixtureById(scan.legacyRootCarriers, "relPath", `campaigns/${name}.json`);
    assert.equal(row.disposition, "candidate");
    assert.equal(row.reason, "migrated_legacy_campaign_covered_by_instance");
  }
  assert.deepEqual(scan.preservedAlways, [
    "ledger.jsonl", "instances/*/ledger.jsonl",
    "instances/*/campaigns/*",
    "instances/*/team-reports.jsonl", "instances/*/team-assignment-receipts.jsonl",
    "instances/*/comm-journal.jsonl", "manuals/*", "shared/*", "migrations/*",
  ]);
  assert.equal("archived" in scan.counts.campaigns, false);
  assert.equal(/archive/i.test(JSON.stringify(scan)), false, "scan 输出不应再出现 archived 概念");
});

test("根载体：迁移 marker 缺失或根 campaign 未被实例覆盖时不做 candidate", (t) => {
  const root = makeFixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const markerPath = join(root, "migrations", "legacy-v1.done.json");
  const marker = readJsonFile(markerPath);
  rmSync(markerPath);
  let scan = scanLegacyState(root);
  assert.deepEqual(scan.counts.legacyRootCarriers, { keep: 0, candidate: 0, unknown: 3 });
  assert.deepEqual(scan.plan.legacyRootCarriers, []);
  for (const row of scan.legacyRootCarriers) {
    assert.equal(row.disposition, "unknown");
    assert.equal(row.reason, "migration_marker_missing_or_uncovered");
  }
  assert.equal(scan.migration.markerPresent, false);
  assert.equal(scan.migration.legacyCovered, true);

  putJson(markerPath, marker);
  putJson(join(root, "campaigns", "old3.json"), { id: "old3", status: "cancelled" });
  scan = scanLegacyState(root);
  assert.deepEqual(scan.counts.legacyRootCarriers, { keep: 0, candidate: 0, unknown: 4 });
  assert.deepEqual(scan.plan.legacyRootCarriers, []);
  assert.equal(scan.migration.legacyCampaignIds, 3);
  assert.equal(scan.migration.legacyCovered, false);
  for (const row of scan.legacyRootCarriers) {
    assert.equal(row.reason, "migration_marker_missing_or_uncovered");
  }
});

test("apply：记录级移除、载体移动、tombstone、manifest、隔离原文与证据字节", (t) => {
  const root = makeFixture();
  const aux = tempParent("agent-cluster-legacy-apply-");
  t.after(() => { rmSync(root, { recursive: true, force: true }); rmSync(aux, { recursive: true, force: true }); });
  const inst = join(root, "instances", "default");
  const backupDir = join(aux, "backup-main");
  const quarantineDir = join(aux, "quarantine-main");

  const beforeScan = scanLegacyState(root);
  const beforeState = readJsonFile(join(inst, "state.json"));
  const beforeOwners = readJsonFile(join(inst, "project-owners.json"));
  const beforeTeams = readJsonFile(join(inst, "teams.json"));
  const beforeDuty = readJsonFile(join(inst, "duty.json"));
  const evidenceBefore = evidenceHashes(root);
  const modifiedBefore = Object.fromEntries(MODIFIED_FILES.map((relPath) => [
    relPath, sha256File(join(root, ...relPath.split("/"))),
  ]));
  const carriersBefore = Object.fromEntries(MOVED_FILES.map((relPath) => [relPath, sha256File(join(root, ...relPath.split("/")))]));

  const result = applyLegacyCleanup({
    stateDir: root, instanceId: "default", backupDir, quarantineDir, now: NOW,
  });

  assert.equal(result.ok, true);
  assert.equal(result.applied, true);
  assert.equal(result.changed, true);
  assert.equal(result.version, 2);
  assert.equal(result.kind, "legacy-cleanup-apply-result");
  assert.match(result.appliedAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(result.planDigest, beforeScan.planDigest);
  assert.equal(result.actions, 8, "4 索引 modified + 3 载体 moved + 1 tombstone created");
  assert.deepEqual(result.modified, MODIFIED_FILES);
  assert.deepEqual(result.moved, MOVED_FILES);
  assert.deepEqual(result.created, [TOMBSTONE_REL]);
  assert.deepEqual(result.changedFiles, CHANGED_FILES);
  assert.equal(result.actions, result.changedFiles.length);
  assert.deepEqual(result.removed, {
    owners: ["/work/legacy-project"],
    teams: ["team_retired"],
    campaigns: CANDIDATE_IDS,
    duty: DUTY_CANDIDATE_IDS,
    legacyRootCarriers: MOVED_FILES,
  });
  assert.deepEqual(result.isolated, result.removed);
  assert.deepEqual(result.removedCounts, {
    owners: 1, teams: 1, campaigns: 5, duty: 3, legacyRootCarriers: 3,
  });
  assert.deepEqual(result.recordActions, {
    owners: 1, teams: 1, campaigns: 5, duty: 3, legacyRootCarriers: 3, total: 13,
  });
  assert.equal(result.backupIntegrity.entries, 8);
  assert.equal(result.backupIntegrity.verified, true);
  assert.equal(result.manifestPath, join(realpathSync(backupDir), "manifest.json"));
  assert.equal(result.quarantineRecords, join(realpathSync(quarantineDir), "records"));
  assert.equal("campaignArchive" in result, false);
  assert.equal("campaignSnapshots" in result, false);
  assert.equal("fileChanges" in result, true);
  assert.equal(result.fileChanges.length, 8);
  assert.equal(result.fileChanges.find((item) => item.relPath === TOMBSTONE_REL).action, "created");
  assert.equal(result.fileChanges.find((item) => item.relPath === TOMBSTONE_REL).beforeSha256, null);
  assert.equal(result.fileChanges.find((item) => item.relPath === "state.json").action, "moved");
  assert.equal(result.fileChanges.find((item) => item.relPath === "state.json").quarantinePath, "legacy-root/state.json");

  const afterScan = scanLegacyState(root);
  assert.deepEqual(result.counts.before, beforeScan.counts);
  assert.deepEqual(result.counts.after, afterScan.counts);
  assert.deepEqual(afterScan.counts.campaigns, { keep: 15, candidate: 0, unknown: 6 });
  assert.deepEqual(afterScan.counts.projectOwners, { keep: 3, candidate: 0, unknown: 2 });
  assert.deepEqual(afterScan.counts.teams, { keep: 3, candidate: 0, unknown: 3 });
  assert.deepEqual(afterScan.counts.duty, { keep: 13, candidate: 0, unknown: 0 });
  assert.deepEqual(afterScan.counts.legacyRootCarriers, { keep: 0, candidate: 0, unknown: 0 });
  assert.deepEqual(afterScan.counts.liveDuty, { total: 3, keep: 3, isolate: 0, states: { sent: 1, open: 2 } });
  assert.equal(afterScan.counts.liveDutyItems, 3);
  assert.equal(afterScan.counts.dutyItems, 13);

  const tombstone = readJsonFile(join(root, ...TOMBSTONE_REL.split("/")));
  assert.deepEqual(Object.keys(tombstone), [
    "version", "kind", "instanceId", "planDigest", "updatedAt", "campaignIds",
  ]);
  assert.equal(tombstone.version, 1);
  assert.equal(tombstone.kind, "campaign-tombstones");
  assert.equal(tombstone.instanceId, "default");
  assert.equal(tombstone.planDigest, beforeScan.planDigest);
  assert.equal(tombstone.updatedAt, NOW.toISOString());
  assert.deepEqual(tombstone.campaignIds, CANDIDATE_IDS);
  assert.equal(statSync(join(root, ...TOMBSTONE_REL.split("/"))).mode & 0o777, 0o600);
  assert.equal(statSync(join(root, ...TOMBSTONE_REL.split("/"))).isFile(), true);
  assert.equal(existsSync(join(root, "writer.lock")), false, "apply 不得创建根 writer.lock");
  assert.equal(existsSync(join(inst, "writer.lock")), false, "apply 不得创建实例 writer.lock");

  const afterState = readJsonFile(join(inst, "state.json"));
  for (const id of CANDIDATE_IDS) {
    assert.equal(Object.prototype.hasOwnProperty.call(afterState.campaigns, id), false, id);
  }
  assert.deepEqual(sorted(Object.keys(afterState.campaigns)), sorted(Object.keys(beforeState.campaigns).filter((id) => !CANDIDATE_IDS.includes(id))));
  assert.equal(afterState.objective, beforeState.objective);
  assert.equal(JSON.stringify(afterState).includes("archived"), false, "state 索引不得写入 archived");

  const afterDuty = readJsonFile(join(inst, "duty.json"));
  const afterDutyIds = afterDuty.items.map((item) => item.id);
  for (const id of DUTY_CANDIDATE_IDS) assert.equal(afterDutyIds.includes(id), false, id);
  for (let index = 1; index <= 8; index += 1) assert.equal(afterDutyIds.includes(`d_acked_legacy_${index}`), true);
  assert.equal(afterDutyIds.includes("d_acked_active"), true);
  assert.equal(afterDutyIds.includes("d_failed_legacy"), true);
  assert.equal(afterDutyIds.includes("d_live_ref"), true);
  assert.equal(afterDuty.items.length, 13);

  const afterOwners = readJsonFile(join(inst, "project-owners.json"));
  assert.equal(Object.prototype.hasOwnProperty.call(afterOwners.workspaces, "/work/legacy-project"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(afterOwners.workspaces, "/work/active-a"), true);
  assert.equal(Object.prototype.hasOwnProperty.call(afterOwners.workspaces, "/work/malformed-owner"), true);
  assert.equal(Object.prototype.hasOwnProperty.call(afterOwners.workspaces, "/work/junk-owner"), true);
  const afterTeams = readJsonFile(join(inst, "teams.json"));
  assert.equal(afterTeams.teams.some((team) => team.id === "team_retired"), false);
  assert.equal(afterTeams.teams.some((team) => team.id === "team_retired_running"), true);

  assert.deepEqual(evidenceHashes(root), evidenceBefore, "所有快照/附件/ledger/证据字节不变");
  for (const relPath of MOVED_FILES) {
    assert.equal(existsSync(join(root, ...relPath.split("/"))), false, `${relPath} 已移走`);
    const quarantined = join(quarantineDir, "legacy-root", ...relPath.split("/"));
    assert.equal(existsSync(quarantined), true);
    assert.equal(sha256File(quarantined), carriersBefore[relPath]);
  }

  const ownersRecord = readJsonFile(join(quarantineDir, "records", "owners.json"));
  assert.equal(ownersRecord.kind, "legacy-cleanup-quarantine-owners");
  assert.equal(ownersRecord.stateDir, realpathSync(root));
  assert.equal(ownersRecord.instanceId, "default");
  assert.equal(ownersRecord.planDigest, beforeScan.planDigest);
  assert.equal(ownersRecord.quarantinedAt, NOW.toISOString());
  assert.deepEqual(ownersRecord.records, { "/work/legacy-project": beforeOwners.workspaces["/work/legacy-project"] });
  assert.equal(ownersRecord.records["/work/legacy-project"].revokedSessions.length, 2);

  const teamsRecord = readJsonFile(join(quarantineDir, "records", "teams.json"));
  assert.equal(teamsRecord.kind, "legacy-cleanup-quarantine-teams");
  assert.deepEqual(teamsRecord.records, [beforeTeams.teams.find((team) => team.id === "team_retired")]);

  const campaignsRecord = readJsonFile(join(quarantineDir, "records", "campaigns.json"));
  assert.equal(campaignsRecord.kind, "legacy-cleanup-quarantine-campaigns");
  assert.deepEqual(sorted(Object.keys(campaignsRecord.records)), CANDIDATE_IDS);
  for (const id of CANDIDATE_IDS) {
    assert.deepEqual(campaignsRecord.records[id], beforeState.campaigns[id], id);
    assert.equal("summary" in campaignsRecord.records[id], false);
    assert.equal("archiveAction" in campaignsRecord.records[id], false);
    assert.equal("archivedAt" in campaignsRecord.records[id], false);
  }

  const dutyRecord = readJsonFile(join(quarantineDir, "records", "duty.json"));
  assert.equal(dutyRecord.kind, "legacy-cleanup-quarantine-duty");
  assert.deepEqual(sorted(dutyRecord.records.map((item) => item.id)), DUTY_CANDIDATE_IDS);
  for (const item of dutyRecord.records) {
    assert.deepEqual(item, beforeDuty.items.find((original) => original.id === item.id));
  }

  const recordsManifest = readJsonFile(join(quarantineDir, "records", "manifest.json"));
  assert.equal(recordsManifest.kind, "legacy-cleanup-quarantine-records");
  assert.deepEqual(recordsManifest.removed, {
    owners: ["/work/legacy-project"],
    teams: ["team_retired"],
    campaigns: CANDIDATE_IDS,
    duty: DUTY_CANDIDATE_IDS,
    legacyRootCarriers: MOVED_FILES,
  });
  assert.deepEqual(recordsManifest.counts, {
    owners: 1, teams: 1, campaigns: 5, duty: 3, legacyRootCarriers: 3,
  });
  assert.equal(recordsManifest.legacyRootDir, "legacy-root/");
  assert.equal("campaignSnapshots" in recordsManifest.counts, false);

  const manifest = readJsonFile(join(backupDir, "manifest.json"));
  assert.equal(manifest.kind, "legacy-cleanup-backup");
  assert.equal(manifest.entries.length, 8);
  assert.deepEqual(manifest.entries.map((entry) => entry.relPath), CHANGED_FILES);
  assert.deepEqual(manifest.changedFiles, CHANGED_FILES);
  assert.deepEqual(manifest.modified, MODIFIED_FILES);
  assert.deepEqual(manifest.moved, MOVED_FILES);
  assert.deepEqual(manifest.created, [TOMBSTONE_REL]);
  assert.equal(manifest.entries.length, manifest.changedFiles.length);
  const createdEntry = manifest.entries.find((entry) => entry.relPath === TOMBSTONE_REL);
  assert.equal(createdEntry.action, "created");
  assert.equal(createdEntry.backupPath, null);
  assert.equal(createdEntry.sha256, sha256File(join(root, ...TOMBSTONE_REL.split("/"))));
  assert.equal(createdEntry.mode, 0o600);
  assert.equal(createdEntry.size, statSync(join(root, ...TOMBSTONE_REL.split("/"))).size);
  assert.equal(existsSync(join(backupDir, "files", ...TOMBSTONE_REL.split("/"))), false, "created 文件没有 backup");
  for (const entry of manifest.entries.filter((item) => item.action !== "created")) {
    assert.ok(["modified", "moved"].includes(entry.action));
    assert.equal(entry.backupPath, `files/${entry.relPath}`);
    const backupFile = join(backupDir, ...entry.backupPath.split("/"));
    assert.equal(existsSync(backupFile), true, entry.relPath);
    const buffer = readFileSync(backupFile);
    assert.equal(buffer.length, entry.size, entry.relPath);
    assert.equal(sha256(buffer), entry.sha256, entry.relPath);
    assert.equal(statSync(backupFile).mode & 0o777, 0o600, entry.relPath);
  }
  for (const [relPath, hash] of Object.entries(modifiedBefore)) {
    assert.equal(sha256File(join(backupDir, "files", ...relPath.split("/"))), hash, `${relPath} 备份是 apply 前原字节`);
  }
  assert.equal(sha256File(join(backupDir, "files", "state.json")), carriersBefore["state.json"]);

  assert.deepEqual(readJsonFile(join(backupDir, "apply-result.json")), result);
  assert.equal(statSync(backupDir).mode & 0o777, 0o700);
  assert.equal(statSync(quarantineDir).mode & 0o777, 0o700);
  assert.equal(statSync(join(quarantineDir, "records", "owners.json")).mode & 0o777, 0o600);
  assert.deepEqual(readJsonFile(join(backupDir, "manifest.json")).entries.map((entry) => entry.relPath), CHANGED_FILES);
  assert.equal(existsSync(join(root, "writer.lock")), false);
});

test("二次 apply 严格 no-op：state/backup/quarantine 的树哈希与 mtime 均不变", (t) => {
  const root = makeFixture();
  const aux = tempParent("agent-cluster-legacy-noop-");
  t.after(() => { rmSync(root, { recursive: true, force: true }); rmSync(aux, { recursive: true, force: true }); });
  const backupDir = join(aux, "backup-main");
  const quarantineDir = join(aux, "quarantine-main");
  applyLegacyCleanup({ stateDir: root, instanceId: "default", backupDir, quarantineDir, now: NOW });

  const beforeTree = hashTree(root);
  const beforeMtimes = fileMtimes(root);
  const beforeBackup = hashTree(backupDir);
  const beforeQuarantine = hashTree(quarantineDir);
  const currentScan = scanLegacyState(root);

  const second = applyLegacyCleanup({
    stateDir: root, instanceId: "default", backupDir, quarantineDir, now: NOW,
  });

  assert.equal(second.ok, true);
  assert.equal(second.applied, false);
  assert.equal(second.changed, false);
  assert.equal(second.actions, 0);
  assert.deepEqual(second.changedFiles, []);
  assert.deepEqual(second.modified, []);
  assert.deepEqual(second.moved, []);
  assert.deepEqual(second.created, []);
  assert.deepEqual(second.fileChanges, []);
  assert.deepEqual(second.removedCounts, { owners: 0, teams: 0, campaigns: 0, duty: 0, legacyRootCarriers: 0 });
  assert.deepEqual(second.recordActions, { owners: 0, teams: 0, campaigns: 0, duty: 0, legacyRootCarriers: 0, total: 0 });
  assert.deepEqual(second.removed, { owners: [], teams: [], campaigns: [], duty: [], legacyRootCarriers: [] });
  assert.equal(second.manifestPath, null);
  assert.deepEqual(second.backupIntegrity, { entries: 0, verified: true });
  assert.equal(second.planDigest, currentScan.planDigest);
  const descriptor = second.tombstones[0];
  assert.equal(second.tombstones.length, 1);
  assert.equal(descriptor.existingBefore, true);
  assert.equal(descriptor.created, false);
  assert.equal(descriptor.modified, false);
  assert.equal(descriptor.written, false);
  assert.equal(descriptor.actuallyWritten, false);
  assert.deepEqual(descriptor.addedIds, []);
  assert.deepEqual(descriptor.ids, CANDIDATE_IDS);
  assert.equal(descriptor.mode, 0o600);

  assert.deepEqual(hashTree(root), beforeTree, "stateDir 文件树 hash 不变");
  assert.deepEqual(fileMtimes(root), beforeMtimes, "stateDir mtime 不变");
  assert.deepEqual(hashTree(backupDir), beforeBackup, "backup 不产生新文件");
  assert.deepEqual(hashTree(quarantineDir), beforeQuarantine, "quarantine 不产生新文件");
  assert.equal(readJsonFile(join(backupDir, "manifest.json")).entries.length, 8);
});

test("已有合法 tombstone：只追加 candidate，保留旧 id；无新 id 不重写；无候选不创建", (t) => {
  const aux = tempParent("agent-cluster-legacy-tombstone-");
  t.after(() => rmSync(aux, { recursive: true, force: true }));

  // A. 既有墓碑 + 只含一个当前 candidate：追加其余 candidate，保留消失的旧 id。
  {
    const root = makeFixture();
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const oldIds = ["c_old_gone", "c_paused_legacy_1"].sort();
    const { file, doc } = writeValidTombstone(root, oldIds, {
      planDigest: "b".repeat(64), updatedAt: "2026-11-01T00:00:00.000Z", mode: 0o640,
    });
    const beforeScan = scanLegacyState(root);
    const oldBytes = readFileSync(file);
    const result = applyFixture(root, aux, { suffix: "merge" });
    const added = CANDIDATE_IDS.filter((id) => !oldIds.includes(id));
    assert.deepEqual(result.tombstones, [{
      path: realpathSync(file),
      relPath: TOMBSTONE_REL,
      existingBefore: true,
      created: false,
      modified: true,
      addedIds: added,
      ids: [...oldIds, ...added].sort(),
      sha256: sha256File(file),
      mode: 0o600,
      written: true,
      actuallyWritten: true,
    }]);
    assert.equal(result.actions, 8);
    assert.equal(result.created.length, 0);
    assert.equal(result.modified.includes(TOMBSTONE_REL), true);
    assert.deepEqual(result.changedFiles, CHANGED_FILES);
    const updated = readJsonFile(file);
    assert.deepEqual(updated.campaignIds, [...oldIds, ...added].sort());
    assert.equal(updated.planDigest, beforeScan.planDigest);
    assert.equal(updated.updatedAt, NOW.toISOString());
    assert.equal(updated.instanceId, "default");
    assert.equal(statSync(file).mode & 0o777, 0o600);

    const manifest = readJsonFile(join(aux, "backup-merge", "manifest.json"));
    assert.equal(manifest.entries.length, 8);
    assert.deepEqual(manifest.created, []);
    assert.equal(manifest.entries.filter((entry) => entry.action === "modified").length, 5);
    const tombstoneEntry = manifest.entries.find((entry) => entry.relPath === TOMBSTONE_REL);
    assert.equal(tombstoneEntry.action, "modified");
    assert.equal(tombstoneEntry.sha256, sha256(oldBytes));
    assert.equal(tombstoneEntry.mode, 0o640);
    assert.equal(existsSync(join(aux, "backup-merge", ...tombstoneEntry.backupPath.split("/"))), true);
    assert.deepEqual(readFileSync(join(aux, "backup-merge", ...tombstoneEntry.backupPath.split("/"))), oldBytes);

    const rollback = rollbackFromBackup({ stateDir: root, backupDir: join(aux, "backup-merge") });
    assert.equal(rollback.createdDeleted.length, 0);
    assert.equal(rollback.restored.includes(TOMBSTONE_REL), true);
    assert.deepEqual(readFileSync(file), oldBytes);
    assert.equal(statSync(file).mode & 0o777, 0o640, "既有墓碑回滚恢复原 mode");
    assert.equal(readJsonFile(file).planDigest, "b".repeat(64), "既有墓碑回滚恢复原 planDigest");
    assert.equal(readJsonFile(file).updatedAt, "2026-11-01T00:00:00.000Z");
    rmSync(root, { recursive: true, force: true });
  }

  // B. 既有墓碑已覆盖全部当前 candidate：不得重写（字节与 mtime 不变）。
  {
    const root = makeFixture();
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const existingIds = [...CANDIDATE_IDS, "c_old_gone"].sort();
    const { file } = writeValidTombstone(root, existingIds, {
      planDigest: "c".repeat(64), updatedAt: "2026-10-01T00:00:00.000Z", mode: 0o640,
    });
    const beforeBytes = readFileSync(file);
    const beforeMtime = statSync(file).mtimeMs;
    const result = applyFixture(root, aux, { suffix: "no-rewrite" });
    assert.equal(result.applied, true);
    assert.equal(result.actions, 7, "4 索引 + 3 载体，墓碑无可追加 id");
    assert.deepEqual(result.created, []);
    assert.equal(result.modified.includes(TOMBSTONE_REL), false);
    assert.equal(result.tombstones.length, 1);
    assert.equal(result.tombstones[0].existingBefore, true);
    assert.equal(result.tombstones[0].modified, false);
    assert.equal(result.tombstones[0].created, false);
    assert.equal(result.tombstones[0].written, false);
    assert.equal(result.tombstones[0].actuallyWritten, false);
    assert.deepEqual(result.tombstones[0].addedIds, []);
    assert.deepEqual(result.tombstones[0].ids, existingIds);
    assert.equal(result.tombstones[0].sha256, sha256(beforeBytes));
    assert.equal(result.tombstones[0].mode, 0o640);
    assert.deepEqual(readFileSync(file), beforeBytes, "墓碑文件字节不变");
    assert.equal(statSync(file).mtimeMs, beforeMtime, "墓碑文件 mtime 不变");
    assert.equal(readJsonFile(file).planDigest, "c".repeat(64), "不因本次 apply 更新 planDigest");
    assert.equal(readJsonFile(file).updatedAt, "2026-10-01T00:00:00.000Z");
    const manifest = readJsonFile(join(aux, "backup-no-rewrite", "manifest.json"));
    assert.equal(manifest.entries.length, 7);
    assert.deepEqual(manifest.created, []);
    assert.equal(manifest.entries.some((entry) => entry.relPath === TOMBSTONE_REL), false);
    assert.equal(existsSync(join(aux, "backup-no-rewrite", "files", ...TOMBSTONE_REL.split("/"))), false);
    rmSync(root, { recursive: true, force: true });
  }

  // C. 无候选且无墓碑文件：tombstone 路径不创建。
  {
    const root = tempParent("agent-cluster-legacy-nocandidate-");
    t.after(() => rmSync(root, { recursive: true, force: true }));
    putJson(join(root, "instances", "default", "state.json"), {
      version: 2, instanceId: "default", campaigns: { c_keep: { status: "paused", workspaceId: null } },
    });
    const auxNo = tempParent("agent-cluster-legacy-nocandidate-aux-");
    t.after(() => rmSync(auxNo, { recursive: true, force: true }));
    const before = hashTree(root);
    const result = applyLegacyCleanup({
      stateDir: root, instanceId: "default",
      backupDir: join(auxNo, "backup"), quarantineDir: join(auxNo, "quarantine"), now: NOW,
    });
    assert.equal(result.ok, true);
    assert.equal(result.applied, false);
    assert.equal(result.actions, 0);
    assert.deepEqual(result.tombstones, []);
    assert.equal(existsSync(join(root, ...TOMBSTONE_REL.split("/"))), false);
    assert.deepEqual(hashTree(root), before);
    assert.equal(existsSync(join(auxNo, "backup")), false);
    assert.equal(existsSync(join(auxNo, "quarantine")), false);
  }

  // D. 既有墓碑含已消失旧 id，但当前无 candidate：不重写、不创建/删除 id。
  {
    const root = tempParent("agent-cluster-legacy-oldonly-");
    t.after(() => rmSync(root, { recursive: true, force: true }));
    putJson(join(root, "instances", "default", "state.json"), {
      version: 2, instanceId: "default", campaigns: { c_keep: { status: "paused", workspaceId: null } },
    });
    const auxOld = tempParent("agent-cluster-legacy-oldonly-aux-");
    t.after(() => rmSync(auxOld, { recursive: true, force: true }));
    const { file } = writeValidTombstone(root, ["c_old_gone"], { mode: 0o600 });
    const beforeBytes = readFileSync(file);
    const beforeMtime = statSync(file).mtimeMs;
    const result = applyLegacyCleanup({
      stateDir: root, instanceId: "default",
      backupDir: join(auxOld, "backup"), quarantineDir: join(auxOld, "quarantine"), now: NOW,
    });
    assert.equal(result.applied, false);
    assert.equal(result.tombstones.length, 1);
    assert.deepEqual(result.tombstones[0].ids, ["c_old_gone"]);
    assert.equal(result.tombstones[0].written, false);
    assert.deepEqual(readFileSync(file), beforeBytes);
    assert.equal(statSync(file).mtimeMs, beforeMtime);
    assert.equal(existsSync(join(auxOld, "backup")), false);
  }
});

test("已有墓碑含当前 keep/unknown id：fail-closed 拒绝且零写入", (t) => {
  const root = makeFixture();
  const aux = tempParent("agent-cluster-legacy-conflict-");
  t.after(() => { rmSync(root, { recursive: true, force: true }); rmSync(aux, { recursive: true, force: true }); });
  const file = join(root, ...TOMBSTONE_REL.split("/"));
  for (const id of ["c_active_path_str", "c_paused_no_ws", "c_identity_conflict"]) {
    writeValidTombstone(root, [id]);
    const tombstoneBytes = readFileSync(file);
    const before = hashTree(root);
    const backupDir = join(aux, `backup-${id}`);
    const quarantineDir = join(aux, `quarantine-${id}`);
    assert.throws(
      () => applyLegacyCleanup({ stateDir: root, instanceId: "default", backupDir, quarantineDir, now: NOW }),
      /refuse_tombstone_conflict/,
      id,
    );
    assert.deepEqual(hashTree(root), before, `${id} 拒绝须零写入`);
    assert.deepEqual(readFileSync(file), tombstoneBytes);
    assert.equal(existsSync(backupDir), false);
    assert.equal(existsSync(quarantineDir), false);
    assert.equal(existsSync(join(root, ...TOMBSTONE_REL.split("/"))), true);
  }
  assert.equal(statSync(file).isFile(), true);
});

test("坏墓碑文件/目录/符号链接/不可读：apply 整体拒绝、零写入、不覆盖", (t) => {
  const root = makeFixture();
  const aux = tempParent("agent-cluster-legacy-badtomb-");
  t.after(() => { rmSync(root, { recursive: true, force: true }); rmSync(aux, { recursive: true, force: true }); });
  const file = join(root, ...TOMBSTONE_REL.split("/"));
  const validText = serializeCampaignTombstones(buildCampaignTombstones({
    instanceId: "default", planDigest: TOMBSTONE_DIGEST, campaignIds: ["c_old_gone"], updatedAt: TOMBSTONE_UPDATED_AT,
  }));
  const cases = [
    { name: "invalid-json", setup: () => putText(file, "{not json", 0o600), pattern: /refuse_tombstone_invalid/ },
    {
      name: "invalid-schema",
      setup: () => putText(file, JSON.stringify({
        version: 1, kind: "campaign-tombstones", instanceId: "default",
        planDigest: "not-a-digest", updatedAt: TOMBSTONE_UPDATED_AT, campaignIds: [],
      }), 0o600),
      pattern: /refuse_tombstone_invalid/,
    },
    {
      name: "instance-mismatch",
      setup: () => {
        const mismatched = serializeCampaignTombstones(buildCampaignTombstones({
          instanceId: "other", planDigest: TOMBSTONE_DIGEST, campaignIds: ["c_old_gone"], updatedAt: TOMBSTONE_UPDATED_AT,
        }));
        putText(file, mismatched, 0o600);
      },
      pattern: /refuse_tombstone_invalid/,
    },
    {
      name: "unsorted-ids",
      setup: () => putText(file, JSON.stringify({
        version: 1, kind: "campaign-tombstones", instanceId: "default", planDigest: TOMBSTONE_DIGEST,
        updatedAt: TOMBSTONE_UPDATED_AT, campaignIds: ["c_tmp_str", "c_legacy_terminal"],
      }), 0o600),
      pattern: /refuse_tombstone_invalid/,
    },
    { name: "directory", setup: () => mkdirSync(file, { recursive: true }), pattern: /refuse_tombstone_not_regular_file/ },
    {
      name: "symlink",
      setup: () => {
        const target = join(aux, "tombstone-link-target.json");
        putText(target, validText, 0o600);
        mkdirSync(dirname(file), { recursive: true });
        symlinkSync(target, file);
      },
      pattern: /refuse_tombstone_symlink/,
    },
  ];

  let index = 0;
  for (const item of cases) {
    rmSync(file, { recursive: true, force: true });
    item.setup();
    const before = hashTree(root);
    const backupDir = join(aux, `backup-bad-${index}`);
    const quarantineDir = join(aux, `quarantine-bad-${index}`);
    index += 1;
    assert.throws(
      () => applyLegacyCleanup({ stateDir: root, instanceId: "default", backupDir, quarantineDir, now: NOW }),
      item.pattern,
      item.name,
    );
    assert.deepEqual(hashTree(root), before, `${item.name} 须零写入且不覆盖`);
    assert.equal(existsSync(backupDir), false, item.name);
    assert.equal(existsSync(quarantineDir), false, item.name);
  }

  rmSync(file, { recursive: true, force: true });
  putText(file, validText, 0o600);
  const beforeUnreadable = hashTree(root);
  if (process.getuid?.() === 0) {
    t.diagnostic("root 进程下 chmod 000 仍可读，跳过不可读墓碑用例");
  } else {
    chmodSync(file, 0o000);
    const backupDir = join(aux, "backup-unreadable");
    const quarantineDir = join(aux, "quarantine-unreadable");
    assert.throws(
      () => applyLegacyCleanup({ stateDir: root, instanceId: "default", backupDir, quarantineDir, now: NOW }),
      /refuse_tombstone_unreadable/,
    );
    assert.equal(existsSync(backupDir), false);
    assert.equal(existsSync(quarantineDir), false);
    chmodSync(file, 0o600);
    assert.deepEqual(hashTree(root), beforeUnreadable);
  }
});

test("apply 目标 guard：路径重叠/已有目标/非目录全部拒绝且不创建墓碑", (t) => {
  const root = makeFixture();
  const aux = tempParent("agent-cluster-legacy-targets-");
  t.after(() => { rmSync(root, { recursive: true, force: true }); rmSync(aux, { recursive: true, force: true }); });
  const cases = [
    {
      name: "backup-inside-state",
      build: () => ({ backupDir: join(root, "backup"), quarantineDir: join(aux, "q0") }),
      pattern: /refuse_backup_or_quarantine_inside_state_dir/,
    },
    {
      name: "quarantine-inside-state",
      build: () => ({ backupDir: join(aux, "b1"), quarantineDir: join(root, "quarantine") }),
      pattern: /refuse_backup_or_quarantine_inside_state_dir/,
    },
    {
      name: "same-root",
      build: () => ({ backupDir: join(aux, "same"), quarantineDir: join(aux, "same") }),
      pattern: /refuse_backup_quarantine_overlap/,
    },
    {
      name: "nested",
      build: () => ({ backupDir: join(aux, "outer"), quarantineDir: join(aux, "outer", "inner") }),
      pattern: /refuse_backup_quarantine_overlap/,
    },
    {
      name: "backup-is-file",
      build: () => {
        const backupDir = join(aux, "backup-file");
        putText(backupDir, "not a directory");
        return { backupDir, quarantineDir: join(aux, "q-file") };
      },
      pattern: /refuse_backup_target_not_directory/,
    },
    {
      name: "quarantine-is-file",
      build: () => {
        const quarantineDir = join(aux, "quarantine-file");
        putText(quarantineDir, "not a directory");
        return { backupDir: join(aux, "b-file"), quarantineDir };
      },
      pattern: /refuse_quarantine_target_not_directory/,
    },
    {
      name: "backup-manifest-exists",
      build: () => {
        const backupDir = join(aux, "backup-existing");
        putText(join(backupDir, "manifest.json"), "{}\n");
        return { backupDir, quarantineDir: join(aux, "q-existing") };
      },
      pattern: /refuse_backup_exists/,
    },
    {
      name: "backup-target-exists",
      build: () => {
        const backupDir = join(aux, "backup-target");
        putJson(join(backupDir, "files", "instances", "default", "state.json"), {});
        return { backupDir, quarantineDir: join(aux, "q-target") };
      },
      pattern: /refuse_backup_target_exists/,
    },
    {
      name: "quarantine-record-exists",
      build: () => {
        const quarantineDir = join(aux, "quarantine-record");
        putJson(join(quarantineDir, "records", "owners.json"), {});
        return { backupDir: join(aux, "b-record"), quarantineDir };
      },
      pattern: /refuse_quarantine_target_exists/,
    },
    {
      name: "quarantine-carrier-exists",
      build: () => {
        const quarantineDir = join(aux, "quarantine-carrier");
        putJson(join(quarantineDir, "legacy-root", "state.json"), {});
        return { backupDir: join(aux, "b-carrier"), quarantineDir };
      },
      pattern: /refuse_quarantine_target_exists/,
    },
  ];
  for (const item of cases) {
    const { backupDir, quarantineDir } = item.build();
    const before = hashTree(root);
    assert.throws(
      () => applyLegacyCleanup({ stateDir: root, instanceId: "default", backupDir, quarantineDir, now: NOW }),
      item.pattern,
      item.name,
    );
    assert.deepEqual(hashTree(root), before, item.name);
    assert.equal(existsSync(join(root, ...TOMBSTONE_REL.split("/"))), false, item.name);
  }
});

test("候选源在 scan 与写入之间缺失：refuse_plan_stale，且不建墓碑/backup/quarantine", (t) => {
  const root = makeFixture();
  const aux = tempParent("agent-cluster-legacy-stale-");
  t.after(() => { rmSync(root, { recursive: true, force: true }); rmSync(aux, { recursive: true, force: true }); });
  const statePath = join(root, "instances", "default", "state.json");
  let mutated = false;
  const now = {
    toISOString() {
      if (!mutated) {
        mutated = true;
        const doc = readJsonFile(statePath);
        delete doc.campaigns.c_paused_legacy_1;
        putJson(statePath, doc);
      }
      return NOW.toISOString();
    },
  };
  const backupDir = join(aux, "backup-stale");
  const quarantineDir = join(aux, "quarantine-stale");
  assert.throws(
    () => applyLegacyCleanup({ stateDir: root, instanceId: "default", backupDir, quarantineDir, now }),
    /refuse_plan_stale/,
  );
  assert.equal(mutated, true, "夹具确实制造了扫描后的并发改动");
  assert.equal(existsSync(join(root, ...TOMBSTONE_REL.split("/"))), false);
  assert.equal(existsSync(backupDir), false);
  assert.equal(existsSync(quarantineDir), false);
  assert.equal(Object.prototype.hasOwnProperty.call(readJsonFile(statePath).campaigns, "c_paused_legacy_1"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(readJsonFile(statePath).campaigns, "c_legacy_terminal"), true);
});

test("rollback：恢复索引与载体、删除新建墓碑；再次 rollback 幂等", (t) => {
  const root = makeFixture();
  const aux = tempParent("agent-cluster-legacy-rollback-");
  t.after(() => { rmSync(root, { recursive: true, force: true }); rmSync(aux, { recursive: true, force: true }); });
  const backupDir = join(aux, "backup-main");
  const before = hashTree(root);
  const preState = readJsonFile(join(root, "instances", "default", "state.json"));
  const applied = applyLegacyCleanup({
    stateDir: root, instanceId: "default", backupDir, quarantineDir: join(aux, "quarantine-main"), now: NOW,
  });
  assert.equal(applied.actions, 8);
  const afterApply = hashTree(root);
  assert.equal(existsSync(join(root, ...TOMBSTONE_REL.split("/"))), true);
  const rollback = rollbackFromBackup({ stateDir: root, backupDir });
  assert.equal(rollback.ok, true);
  assert.equal(rollback.kind, "legacy-cleanup-rollback-result");
  assert.equal(rollback.restoredCount, 7);
  assert.deepEqual(rollback.restored, [...MODIFIED_FILES, ...MOVED_FILES].sort());
  assert.deepEqual(rollback.deleted, [TOMBSTONE_REL]);
  assert.deepEqual(rollback.createdDeleted, [TOMBSTONE_REL]);
  assert.deepEqual(rollback.createdAlreadyAbsent, []);
  assert.deepEqual(rollback.counts, { modified: 4, moved: 3, created: 1, restored: 7, deleted: 1 });
  assert.equal(rollback.backupIntegrity.entries, 8);
  assert.equal(rollback.backupIntegrity.backupFiles, 7);
  assert.equal(existsSync(join(root, ...TOMBSTONE_REL.split("/"))), false);
  assert.deepEqual(hashTree(root), before, "rollback 后逐文件 hash 回到 apply 前");
  assert.deepEqual(readJsonFile(join(root, "instances", "default", "state.json")).campaigns, preState.campaigns);
  assert.equal(existsSync(join(backupDir, "rollback-result.json")), true);
  assert.notDeepEqual(hashTree(root), afterApply);

  const second = rollbackFromBackup({ stateDir: root, backupDir });
  assert.equal(second.ok, true);
  assert.deepEqual(second.restored, rollback.restored);
  assert.deepEqual(second.deleted, []);
  assert.deepEqual(second.createdDeleted, []);
  assert.deepEqual(second.createdAlreadyAbsent, [TOMBSTONE_REL]);
  assert.deepEqual(second.counts, { modified: 4, moved: 3, created: 1, restored: 7, deleted: 0 });
  assert.deepEqual(hashTree(root), before, "重复 rollback 幂等");
});

test("rollback 前校验 created：漂移拒绝零写入；缺失视为幂等已完成", (t) => {
  const aux = tempParent("agent-cluster-legacy-rollback-drift-");
  t.after(() => rmSync(aux, { recursive: true, force: true }));

  {
    const root = makeFixture();
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const backupDir = join(aux, "backup-drift");
    applyLegacyCleanup({
      stateDir: root, instanceId: "default", backupDir, quarantineDir: join(aux, "quarantine-drift"), now: NOW,
    });
    const file = join(root, ...TOMBSTONE_REL.split("/"));
    writeFileSync(file, Buffer.concat([readFileSync(file), Buffer.from("\n")]));
    const before = hashTree(root);
    assert.throws(
      () => rollbackFromBackup({ stateDir: root, backupDir }),
      /refuse_rollback_created_changed/,
    );
    assert.deepEqual(hashTree(root), before, "created 漂移时不得恢复任何文件或删除墓碑");
    assert.equal(existsSync(file), true);
    assert.equal(Object.prototype.hasOwnProperty.call(readJsonFile(join(root, "instances", "default", "state.json")).campaigns, "c_legacy_terminal"), false);
  }

  {
    const root = makeFixture();
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const backupDir = join(aux, "backup-missing-created");
    const before = hashTree(root);
    applyLegacyCleanup({
      stateDir: root, instanceId: "default", backupDir, quarantineDir: join(aux, "quarantine-missing-created"), now: NOW,
    });
    rmSync(join(root, ...TOMBSTONE_REL.split("/")));
    const rollback = rollbackFromBackup({ stateDir: root, backupDir });
    assert.equal(rollback.ok, true);
    assert.deepEqual(rollback.deleted, []);
    assert.deepEqual(rollback.createdDeleted, []);
    assert.deepEqual(rollback.createdAlreadyAbsent, [TOMBSTONE_REL]);
    assert.deepEqual(hashTree(root), before);
  }
});

test("rollback 备份/manifest 损坏：完整校验失败即零写入", (t) => {
  const root = makeFixture();
  const aux = tempParent("agent-cluster-legacy-rollback-bad-");
  t.after(() => { rmSync(root, { recursive: true, force: true }); rmSync(aux, { recursive: true, force: true }); });
  const backupDir = join(aux, "backup-good");
  applyLegacyCleanup({
    stateDir: root, instanceId: "default", backupDir, quarantineDir: join(aux, "quarantine-good"), now: NOW,
  });
  const stateAfterApply = hashTree(root);

  const variants = [
    {
      name: "manifest-json",
      mutate: (dir) => writeFileSync(join(dir, "manifest.json"), "{bad"),
      pattern: /refuse_manifest_invalid/,
    },
    {
      name: "backup-hash",
      mutate: (dir) => {
        const manifest = readJsonFile(join(dir, "manifest.json"));
        const entry = manifest.entries.find((item) => item.action === "modified");
        const file = join(dir, ...entry.backupPath.split("/"));
        const buffer = Buffer.from(readFileSync(file));
        buffer[0] ^= 0xff;
        writeFileSync(file, buffer);
      },
      pattern: /backup_corrupt/,
    },
    {
      name: "backup-missing",
      mutate: (dir) => {
        const manifest = readJsonFile(join(dir, "manifest.json"));
        const entry = manifest.entries.find((item) => item.action === "moved");
        rmSync(join(dir, ...entry.backupPath.split("/")));
      },
      pattern: /backup_missing/,
    },
    {
      name: "changed-files-mismatch",
      mutate: (dir) => {
        const manifestPath = join(dir, "manifest.json");
        const manifest = readJsonFile(manifestPath);
        manifest.changedFiles.pop();
        putJson(manifestPath, manifest);
      },
      pattern: /refuse_manifest_changed_files_mismatch/,
    },
    {
      name: "created-entry-backup",
      mutate: (dir) => {
        const manifestPath = join(dir, "manifest.json");
        const manifest = readJsonFile(manifestPath);
        const entry = manifest.entries.find((item) => item.action === "created");
        entry.backupPath = "files/should-not-exist";
        putJson(manifestPath, manifest);
      },
      pattern: /refuse_manifest_created_backup_present/,
    },
    {
      name: "bad-action",
      mutate: (dir) => {
        const manifestPath = join(dir, "manifest.json");
        const manifest = readJsonFile(manifestPath);
        manifest.entries[0].action = "deleted";
        putJson(manifestPath, manifest);
      },
      pattern: /refuse_manifest_bad_action/,
    },
  ];

  for (const [index, item] of variants.entries()) {
    const dir = join(aux, `backup-bad-${index}`);
    cpSync(backupDir, dir, { recursive: true });
    item.mutate(dir);
    assert.throws(
      () => rollbackFromBackup({ stateDir: root, backupDir: dir }),
      item.pattern,
      item.name,
    );
    assert.deepEqual(hashTree(root), stateAfterApply, `${item.name} 必须零写入`);
    assert.equal(existsSync(join(root, ...TOMBSTONE_REL.split("/"))), true, item.name);
  }
});

test("CLI：只读 scan --out、--instance、--out 互斥、--help、apply-copy 与 rollback", (t) => {
  const root = makeFixture();
  const aux = tempParent("agent-cluster-legacy-cli-");
  t.after(() => { rmSync(root, { recursive: true, force: true }); rmSync(aux, { recursive: true, force: true }); });
  const before = hashTree(root);

  const out = join(aux, "scan.json");
  const scan = runCli(["--state-dir", root, "--out", out]);
  assert.equal(scan.status, 0, scan.stderr);
  const scanJson = readJsonFile(out);
  assert.equal(scanJson.counts.campaigns.candidate, 5);
  assert.equal(scanJson.counts.actions.total, 13);
  assert.equal(scanJson.planDigest, sha256(Buffer.from(JSON.stringify(scanJson.plan))));
  assert.equal(statSync(out).mode & 0o777, 0o600);
  assert.deepEqual(hashTree(root), before, "scan 只读，不改 stateDir");

  const insideOut = runCli(["--state-dir", root, "--out", join(root, "scan.json")]);
  assert.equal(insideOut.status, 1);
  assert.match(insideOut.stderr, /refuse_out_inside_state_dir/);
  assert.equal(existsSync(join(root, "scan.json")), false);
  assert.deepEqual(hashTree(root), before);

  const instanceScan = runCli(["--state-dir", root, "--instance", "default"]);
  assert.equal(instanceScan.status, 0, instanceScan.stderr);
  assert.equal(JSON.parse(instanceScan.stdout).instanceId, "default");
  const otherInstance = runCli(["--state-dir", root, "--instance", "other-instance"]);
  assert.equal(otherInstance.status, 0, otherInstance.stderr);
  assert.equal(JSON.parse(otherInstance.stdout).instanceId, "other-instance");
  assert.deepEqual(hashTree(root), before, "--instance 只读扫描不改 stateDir");

  const help = runCli(["--help"]);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /scan 只读/);
  assert.match(help.stdout, /campaign-tombstones\.json/);
  assert.equal(/archive/i.test(help.stdout), false);
  assert.match(help.stdout, /--apply-copy/);
  assert.match(help.stdout, /--yes-copy-only/);

  const backupDir = join(aux, "backup-cli");
  const quarantineDir = join(aux, "quarantine-cli");
  const outWithApply = runCli([
    "--state-dir", root, "--apply", "--backup-dir", backupDir, "--quarantine-dir", quarantineDir,
    "--out", join(aux, "apply.json"),
  ]);
  assert.equal(outWithApply.status, 1);
  assert.match(outWithApply.stderr, /refuse_out_with_write_mode/);
  assert.equal(existsSync(backupDir), false);
  assert.deepEqual(hashTree(root), before);

  const apply = runCli([
    "--state-dir", root, "--apply-copy", "--backup-dir", backupDir,
    "--quarantine-dir", quarantineDir, "--yes-copy-only",
  ]);
  assert.equal(apply.status, 0, apply.stderr);
  const appliedJson = JSON.parse(apply.stdout);
  assert.equal(appliedJson.applied, true);
  assert.equal(appliedJson.actions, 8);
  assert.equal(existsSync(join(root, ...TOMBSTONE_REL.split("/"))), true);
  assert.deepEqual(readJsonFile(join(backupDir, "manifest.json")).created, [TOMBSTONE_REL]);
  assert.equal(applyCopyQuarantine, applyLegacyCleanup);

  const second = runCli([
    "--state-dir", root, "--apply", "--backup-dir", backupDir, "--quarantine-dir", quarantineDir,
  ]);
  assert.equal(second.status, 0, second.stderr);
  assert.equal(JSON.parse(second.stdout).applied, false);
  assert.equal(JSON.parse(second.stdout).changed, false);

  const rollback = runCli(["--state-dir", root, "--rollback", "--backup-dir", backupDir]);
  assert.equal(rollback.status, 0, rollback.stderr);
  assert.equal(JSON.parse(rollback.stdout).ok, true);
  assert.deepEqual(hashTree(root), before);
});

test("生产 guard：fake HOME 双确认、writer.lock 两侧存在拒绝、拒绝不建墓碑", (t) => {
  const guardAux = tempParent("agent-cluster-legacy-guard-");
  t.after(() => rmSync(guardAux, { recursive: true, force: true }));
  const fakeHome = join(guardAux, "fake-home");
  const fakeProd = join(fakeHome, ".dsh", "storages", "agent-cluster");
  populateFixture(fakeProd);

  const scan = runCli(["--state-dir", fakeProd, "--out", join(guardAux, "prod-scan.json")], { home: fakeHome });
  assert.equal(scan.status, 0, scan.stderr);
  const scanJson = readJsonFile(join(guardAux, "prod-scan.json"));
  assert.equal(scanJson.production, true);
  const planDigest = scanJson.planDigest;
  const noLockTree = hashTree(fakeProd);
  const baseApply = (suffix) => [
    "--state-dir", fakeProd, "--apply",
    "--backup-dir", join(guardAux, `backup-${suffix}`),
    "--quarantine-dir", join(guardAux, `quarantine-${suffix}`),
  ];
  const denied = [
    { suffix: "none", args: baseApply("none"), code: /refuse_production_write/ },
    { suffix: "prod", args: [...baseApply("prod"), "--confirm-production", fakeProd], code: /refuse_production_write/ },
    { suffix: "plan", args: [...baseApply("plan"), "--confirm-plan", planDigest], code: /refuse_production_write/ },
    {
      suffix: "yes-copy-only",
      args: [...baseApply("yes-copy-only"), "--yes-copy-only"],
      code: /refuse_production_write/,
    },
  ];
  for (const item of denied) {
    const result = runCli(item.args, { home: fakeHome });
    assert.equal(result.status, 1, `${item.suffix} 应拒绝`);
    assert.match(result.stderr, item.code, item.suffix);
    assert.equal(`${result.stdout}\n${result.stderr}`.includes(LOCK_CONTENT), false);
    assert.equal(existsSync(join(guardAux, `backup-${item.suffix}`)), false, item.suffix);
    assert.equal(existsSync(join(guardAux, `quarantine-${item.suffix}`)), false, item.suffix);
    assert.deepEqual(hashTree(fakeProd), noLockTree, `${item.suffix} 拒绝不得写入`);
    assert.equal(existsSync(join(fakeProd, ...TOMBSTONE_REL.split("/"))), false, item.suffix);
  }

  putText(join(fakeProd, "writer.lock"), `${LOCK_CONTENT}\n`);
  putText(join(fakeProd, "instances", "default", "writer.lock"), `${LOCK_CONTENT}\n`);
  const bothLocksTree = hashTree(fakeProd);
  const bothLocks = runCli([
    ...baseApply("both-locks"), "--confirm-production", fakeProd, "--confirm-plan", planDigest,
  ], { home: fakeHome });
  assert.equal(bothLocks.status, 1);
  assert.match(bothLocks.stderr, /refuse_writer_lock_present/);
  assert.equal(`${bothLocks.stdout}\n${bothLocks.stderr}`.includes(LOCK_CONTENT), false);
  assert.equal(existsSync(join(guardAux, "backup-both-locks")), false);
  assert.deepEqual(hashTree(fakeProd), bothLocksTree);
  assert.equal(existsSync(join(fakeProd, ...TOMBSTONE_REL.split("/"))), false);

  rmSync(join(fakeProd, "writer.lock"));
  const instanceOnlyTree = hashTree(fakeProd);
  const instanceOnly = runCli([
    ...baseApply("instance-lock"), "--confirm-production", fakeProd, "--confirm-plan", planDigest,
  ], { home: fakeHome });
  assert.equal(instanceOnly.status, 1);
  assert.match(instanceOnly.stderr, /refuse_writer_lock_present/);
  assert.equal(`${instanceOnly.stdout}\n${instanceOnly.stderr}`.includes(LOCK_CONTENT), false);
  assert.equal(existsSync(join(guardAux, "backup-instance-lock")), false);
  assert.deepEqual(hashTree(fakeProd), instanceOnlyTree);
  assert.equal(existsSync(join(fakeProd, ...TOMBSTONE_REL.split("/"))), false);

  putText(join(fakeProd, "writer.lock"), `${LOCK_CONTENT}\n`);
  rmSync(join(fakeProd, "instances", "default", "writer.lock"));
  const rootOnlyTree = hashTree(fakeProd);
  const rootOnly = runCli([
    ...baseApply("root-lock"), "--confirm-production", fakeProd, "--confirm-plan", planDigest,
  ], { home: fakeHome });
  assert.equal(rootOnly.status, 1);
  assert.match(rootOnly.stderr, /refuse_writer_lock_present/);
  assert.equal(`${rootOnly.stdout}\n${rootOnly.stderr}`.includes(LOCK_CONTENT), false);
  assert.equal(existsSync(join(guardAux, "backup-root-lock")), false);
  assert.deepEqual(hashTree(fakeProd), rootOnlyTree);
  assert.equal(existsSync(join(fakeProd, ...TOMBSTONE_REL.split("/"))), false);

  rmSync(join(fakeProd, "writer.lock"));
  const allowedBefore = hashTree(fakeProd);
  const allowedBackup = join(guardAux, "backup-allowed");
  const allowedQuarantine = join(guardAux, "quarantine-allowed");
  const allowed = runCli([
    "--state-dir", fakeProd, "--apply", "--backup-dir", allowedBackup,
    "--quarantine-dir", allowedQuarantine, "--confirm-production", fakeProd, "--confirm-plan", planDigest,
  ], { home: fakeHome });
  assert.equal(allowed.status, 0, allowed.stderr);
  assert.equal(allowed.stdout.includes(LOCK_CONTENT), false);
  const allowedResult = JSON.parse(allowed.stdout);
  assert.equal(allowedResult.applied, true);
  assert.equal(allowedResult.planDigest, planDigest);
  assert.equal(readJsonFile(join(allowedBackup, "manifest.json")).entries.length, 8);
  assert.equal(existsSync(join(fakeProd, ...TOMBSTONE_REL.split("/"))), true);

  const afterApply = hashTree(fakeProd);
  const deniedRollback = runCli(["--state-dir", fakeProd, "--rollback", "--backup-dir", allowedBackup], { home: fakeHome });
  assert.equal(deniedRollback.status, 1);
  assert.match(deniedRollback.stderr, /refuse_production_write/);
  assert.deepEqual(hashTree(fakeProd), afterApply);

  putText(join(fakeProd, "instances", "default", "writer.lock"), `${LOCK_CONTENT}\n`);
  const lockedRollbackTree = hashTree(fakeProd);
  const lockedRollback = runCli([
    "--state-dir", fakeProd, "--rollback", "--backup-dir", allowedBackup,
    "--confirm-production", fakeProd, "--confirm-plan", planDigest,
  ], { home: fakeHome });
  assert.equal(lockedRollback.status, 1);
  assert.match(lockedRollback.stderr, /refuse_writer_lock_present/);
  assert.equal(`${lockedRollback.stdout}\n${lockedRollback.stderr}`.includes(LOCK_CONTENT), false);
  assert.deepEqual(hashTree(fakeProd), lockedRollbackTree);

  rmSync(join(fakeProd, "instances", "default", "writer.lock"));
  const rollback = runCli([
    "--state-dir", fakeProd, "--rollback", "--backup-dir", allowedBackup,
    "--confirm-production", fakeProd, "--confirm-plan", planDigest,
  ], { home: fakeHome });
  assert.equal(rollback.status, 0, rollback.stderr);
  assert.equal(JSON.parse(rollback.stdout).ok, true);
  assert.deepEqual(hashTree(fakeProd), allowedBefore, "生产伪目录 rollback 后回到 apply 前");
});

test("blast radius：apply 后可 boot，CommitWriter 不复活墓碑 campaign，快照仍保留", (t) => {
  const aux = tempParent("agent-cluster-legacy-boot-");
  t.after(() => rmSync(aux, { recursive: true, force: true }));
  const writerRoot = join(aux, "writer-store");
  const writerInst = join(writerRoot, "instances", "default");
  const createdAt = "2026-01-01T00:00:00.000Z";
  putJson(join(writerInst, "state.json"), {
    version: 2,
    indexVersion: 2,
    instanceId: "default",
    campaigns: {
      c_cand: {
        id: "c_cand", status: "completed", workspace: "/tmp/boot-old", workspaceId: null,
        objective: "cleanup candidate", createdAt, updatedAt: createdAt,
      },
      c_keep: {
        id: "c_keep", status: "paused", workspaceId: null,
        objective: "non-terminal keep", createdAt, updatedAt: createdAt,
      },
    },
  });
  for (const [id, status, objective, workspace] of [
    ["c_cand", "completed", "cleanup candidate", "/tmp/boot-old"],
    ["c_keep", "paused", "non-terminal keep", null],
  ]) {
    putJson(join(writerInst, "campaigns", `${id}.json`), {
      id, status, objective, workspace, workspaceId: null, nodes: [], units: [],
      createdAt, updatedAt: createdAt,
    });
  }
  const beforeSnapshot = sha256File(join(writerInst, "campaigns", "c_cand.json"));
  const applied = applyLegacyCleanup({
    stateDir: writerRoot, instanceId: "default",
    backupDir: join(aux, "backup"), quarantineDir: join(aux, "quarantine"), now: NOW,
  });
  assert.equal(applied.ok, true);
  assert.equal(applied.actions, 2, "state 索引 modified + tombstone created");
  assert.deepEqual(applied.removed.campaigns, ["c_cand"]);
  assert.deepEqual(applied.tombstones[0].ids, ["c_cand"]);
  assert.equal(existsSync(join(writerRoot, "writer.lock")), false, "boot 前必须没有 writer.lock");
  assert.equal(existsSync(join(writerInst, "writer.lock")), false);

  const writer = new CommitWriter({ stateDir: writerRoot, instanceId: "default" });
  writer.init();
  const afterBoot = readJsonFile(join(writerInst, "state.json"));
  assert.equal(Object.prototype.hasOwnProperty.call(afterBoot.campaigns, "c_cand"), false, "boot 不得复活");
  assert.deepEqual(Object.keys(afterBoot.campaigns), ["c_keep"]);
  assert.deepEqual(writer.listCampaigns().map((row) => row.id), ["c_keep"]);
  assert.equal(writer.getCampaign("c_cand"), null);
  assert.equal(writer.getCampaign("c_keep").id, "c_keep");
  assert.equal(existsSync(join(writerInst, "campaigns", "c_cand.json")), true, "快照保留");
  assert.equal(sha256File(join(writerInst, "campaigns", "c_cand.json")), beforeSnapshot, "证据字节不变");
  writer.close();

  const restarted = new CommitWriter({ stateDir: writerRoot, instanceId: "default" });
  restarted.init();
  assert.equal(Object.prototype.hasOwnProperty.call(readJsonFile(join(writerInst, "state.json")).campaigns, "c_cand"), false);
  assert.deepEqual(restarted.listCampaigns().map((row) => row.id), ["c_keep"]);
  restarted.close();
});

test("旧 manifest 兼容：无 created 字段且无 created 条目时仍可 rollback", (t) => {
  const aux = tempParent("agent-cluster-legacy-oldmanifest-");
  t.after(() => rmSync(aux, { recursive: true, force: true }));
  const root = join(aux, "store");
  putJson(join(root, "migrations", "legacy-v1.done.json"), {
    version: 1, kind: "legacy-v1", ok: true, instanceId: "default",
  });
  putJson(join(root, "state.json"), { version: 1, campaigns: { c1: { status: "paused" } } });
  putJson(join(root, "campaigns", "c1.json"), { id: "c1", status: "paused" });
  putJson(join(root, "instances", "default", "state.json"), {
    version: 2, instanceId: "default", campaigns: { c1: { status: "paused", workspaceId: null } },
  });
  const before = hashTree(root);
  const applied = applyLegacyCleanup({
    stateDir: root, instanceId: "default",
    backupDir: join(aux, "backup"), quarantineDir: join(aux, "quarantine"), now: NOW,
  });
  assert.equal(applied.ok, true);
  assert.equal(applied.actions, 2);
  assert.deepEqual(applied.tombstones, []);
  assert.deepEqual(readJsonFile(join(aux, "backup", "manifest.json")).created, []);
  assert.equal(existsSync(join(root, ...TOMBSTONE_REL.split("/"))), false);
  const manifestPath = join(aux, "backup", "manifest.json");
  const manifest = readJsonFile(manifestPath);
  delete manifest.created;
  putJson(manifestPath, manifest);
  assert.equal("created" in readJsonFile(manifestPath), false);
  const rollback = rollbackFromBackup({ stateDir: root, backupDir: join(aux, "backup") });
  assert.equal(rollback.ok, true);
  assert.deepEqual(hashTree(root), before);
});

test("apply copy alias 与模块导出保持", () => {
  assert.equal(applyCopyQuarantine, applyLegacyCleanup);
  assert.equal(typeof hashTree, "function");
  assert.equal(typeof scanLegacyState, "function");
  assert.equal(typeof rollbackFromBackup, "function");
  assert.equal(typeof lstatSync, "function");
});
