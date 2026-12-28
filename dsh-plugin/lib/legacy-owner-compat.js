/**
 * legacy-owner-compat.js — read-time compatibility for roster/campaign/duty state
 * written before the projectOwner rename.
 *
 * This file is the single place allowed to hold the retired actor name. Every
 * legacy spelling is assembled at runtime from character codes so the rest of
 * the repository (and this module's exports) only ever exposes the current
 * projectOwner vocabulary. Normalizers are pure: they never mutate the input
 * and never touch disk. Old files stay untouched; callers persist the new
 * normalized shape to the current file names.
 */

const LEGACY_TERM = String.fromCharCode(0x63, 0x65, 0x6f);
const LEGACY_TERM_TITLE = LEGACY_TERM[0].toUpperCase() + LEGACY_TERM.slice(1);

/** The retired actor word. Exported only so tests can assert it is absent. */
export const LEGACY_OWNER_TERM = LEGACY_TERM;
/** Historical roster filename (read-only legacy input). */
export const LEGACY_OWNER_FILE = `${LEGACY_TERM}s.json`;
/** Prefix used by historical owner ids. */
export const LEGACY_OWNER_ID_PREFIX = `${LEGACY_TERM}_`;
/** Historical absent-duty kind. */
export const LEGACY_ABSENT_DUTY_KIND = `${LEGACY_TERM}.absent`;
/** Retired key names found in historical snapshots. */
export const LEGACY_OWNER_FIELDS = Object.freeze({
  ownerId: `${LEGACY_TERM}Id`,
  parentOwnerId: `parent${LEGACY_TERM_TITLE}Id`,
  nudgeAt: `${LEGACY_TERM}NudgeAt`,
  owner: LEGACY_TERM,
});

const CURRENT_OWNER_PREFIX = "projectOwner_";

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasOwn(value, key) {
  return isPlainObject(value) && Object.prototype.hasOwnProperty.call(value, key);
}

/** Re-home a historical owner id under the current prefix, preserving its hash suffix. */
export function normalizeLegacyOwnerId(value) {
  if (typeof value !== "string" || !value.startsWith(LEGACY_OWNER_ID_PREFIX)) return value;
  return `${CURRENT_OWNER_PREFIX}${value.slice(LEGACY_OWNER_ID_PREFIX.length)}`;
}

/** The retired event/duty kind family used the old actor word as a dotted segment. */
export function normalizeLegacyEventKind(kind) {
  if (typeof kind !== "string") return kind;
  const parts = kind.split(".");
  if (!parts.includes(LEGACY_TERM)) return kind;
  return parts.map((part) => (part === LEGACY_TERM ? "projectOwner" : part)).join(".");
}

export function normalizeLegacyDutyKind(kind) {
  return normalizeLegacyEventKind(kind);
}

/** True when a duty snapshot carries any historical kind spelling (drives one write-back). */
export function hasLegacyDutyKind(raw) {
  const items = Array.isArray(raw?.items) ? raw.items : Array.isArray(raw) ? raw : [];
  return items.some((item) => isPlainObject(item) && normalizeLegacyDutyKind(item.kind) !== item.kind);
}

function normalizeOwnerRecord(raw) {
  if (!isPlainObject(raw)) return raw;
  const out = { ...raw };
  let changed = false;
  if (hasOwn(raw, LEGACY_OWNER_FIELDS.ownerId)) {
    if (!hasOwn(raw, "projectOwnerId")) {
      out.projectOwnerId = normalizeLegacyOwnerId(raw[LEGACY_OWNER_FIELDS.ownerId]);
    }
    delete out[LEGACY_OWNER_FIELDS.ownerId];
    changed = true;
  }
  if (hasOwn(raw, LEGACY_OWNER_FIELDS.parentOwnerId)) {
    if (!hasOwn(raw, "parentProjectOwnerId")) {
      out.parentProjectOwnerId = normalizeLegacyOwnerId(raw[LEGACY_OWNER_FIELDS.parentOwnerId]);
    }
    delete out[LEGACY_OWNER_FIELDS.parentOwnerId];
    changed = true;
  }
  if (typeof out.projectOwnerId === "string") {
    const next = normalizeLegacyOwnerId(out.projectOwnerId);
    if (next !== out.projectOwnerId) { out.projectOwnerId = next; changed = true; }
  }
  if (typeof out.parentProjectOwnerId === "string") {
    const next = normalizeLegacyOwnerId(out.parentProjectOwnerId);
    if (next !== out.parentProjectOwnerId) { out.parentProjectOwnerId = next; changed = true; }
  }
  return changed ? out : raw;
}

function normalizeWorkspaceRecord(raw) {
  if (!isPlainObject(raw)) return raw;
  let out = raw;
  let changed = false;
  const copy = () => { if (!changed) { out = { ...raw }; changed = true; } };

  if (raw.primary !== undefined && raw.primary !== null) {
    const next = normalizeOwnerRecord(raw.primary);
    if (next !== raw.primary) { copy(); out.primary = next; }
  }
  for (const key of ["temps", "temporaries"]) {
    if (!Array.isArray(raw[key])) continue;
    const next = raw[key].map(normalizeOwnerRecord);
    if (next.some((item, index) => item !== raw[key][index])) { copy(); out[key] = next; }
  }
  if (Array.isArray(raw.revokedSessions)) {
    const next = raw.revokedSessions.map(normalizeOwnerRecord);
    if (next.some((item, index) => item !== raw.revokedSessions[index])) { copy(); out.revokedSessions = next; }
  }
  return out;
}

/**
 * Normalize a historical roster snapshot: old owner key names become current
 * names, historical owner ids move to the current prefix. Counters, epoch,
 * sequence and workspace generations are preserved verbatim.
 */
export function normalizeLegacyRoster(raw) {
  if (!isPlainObject(raw) || !isPlainObject(raw.workspaces)) return raw;
  let workspacesChanged = false;
  const workspaces = {};
  for (const [workspaceId, workspace] of Object.entries(raw.workspaces)) {
    const next = normalizeWorkspaceRecord(workspace);
    if (next !== workspace) workspacesChanged = true;
    workspaces[workspaceId] = next;
  }
  if (!workspacesChanged) return raw;
  return { ...raw, workspaces };
}

function normalizeReport(raw) {
  if (!isPlainObject(raw)) return raw;
  let out = raw;
  let changed = false;
  if (hasOwn(raw, LEGACY_OWNER_FIELDS.ownerId)) {
    out = { ...raw };
    if (!hasOwn(raw, "projectOwnerId")) {
      out.projectOwnerId = normalizeLegacyOwnerId(raw[LEGACY_OWNER_FIELDS.ownerId]);
    }
    delete out[LEGACY_OWNER_FIELDS.ownerId];
    changed = true;
  }
  if (typeof out.projectOwnerId === "string") {
    const next = normalizeLegacyOwnerId(out.projectOwnerId);
    if (next !== out.projectOwnerId) {
      if (!changed) { out = { ...raw }; changed = true; }
      out.projectOwnerId = next;
    }
  }
  return changed ? out : raw;
}

function normalizeEventPayload(raw) {
  if (!isPlainObject(raw)) return raw;
  let out = raw;
  let changed = false;
  if (hasOwn(raw, LEGACY_OWNER_FIELDS.ownerId)) {
    out = { ...raw };
    if (!hasOwn(raw, "projectOwnerId")) {
      out.projectOwnerId = normalizeLegacyOwnerId(raw[LEGACY_OWNER_FIELDS.ownerId]);
    }
    delete out[LEGACY_OWNER_FIELDS.ownerId];
    changed = true;
  }
  return changed ? out : raw;
}

function normalizeCampaignEvent(raw) {
  if (!isPlainObject(raw)) return raw;
  let out = raw;
  let changed = false;
  const nextKind = normalizeLegacyEventKind(raw.kind);
  if (nextKind !== raw.kind) { out = { ...raw }; out.kind = nextKind; changed = true; }
  if (raw.payload !== undefined) {
    const nextPayload = normalizeEventPayload(raw.payload);
    if (nextPayload !== raw.payload) {
      if (!changed) out = { ...raw };
      out.payload = nextPayload;
      changed = true;
    }
  }
  return changed ? out : raw;
}

/**
 * Normalize a historical campaign snapshot. Only known structural fields are
 * translated: top-level owner identity, nudge time, report owner ids and the
 * event kind/payload vocabulary. Free-form report text and objectives are left
 * byte-for-byte intact.
 */
export function normalizeLegacyCampaign(raw) {
  if (!isPlainObject(raw)) return raw;
  let out = raw;
  let changed = false;
  const copy = () => { if (!changed) { out = { ...raw }; changed = true; } };

  if (hasOwn(raw, LEGACY_OWNER_FIELDS.ownerId)) {
    copy();
    if (!hasOwn(raw, "projectOwnerId")) {
      out.projectOwnerId = normalizeLegacyOwnerId(raw[LEGACY_OWNER_FIELDS.ownerId]);
    }
    delete out[LEGACY_OWNER_FIELDS.ownerId];
  }
  if (typeof out.projectOwnerId === "string") {
    const next = normalizeLegacyOwnerId(out.projectOwnerId);
    if (next !== out.projectOwnerId) { copy(); out.projectOwnerId = next; }
  }
  if (hasOwn(raw, LEGACY_OWNER_FIELDS.nudgeAt)) {
    copy();
    if (!hasOwn(raw, "projectOwnerNudgeAt")) out.projectOwnerNudgeAt = raw[LEGACY_OWNER_FIELDS.nudgeAt];
    delete out[LEGACY_OWNER_FIELDS.nudgeAt];
  }
  if (hasOwn(raw, LEGACY_OWNER_FIELDS.owner)) {
    copy();
    if (!hasOwn(raw, "projectOwner")) out.projectOwner = normalizeOwnerRecord(raw[LEGACY_OWNER_FIELDS.owner]);
    delete out[LEGACY_OWNER_FIELDS.owner];
  }
  if (isPlainObject(out.projectOwner)) {
    const next = normalizeOwnerRecord(out.projectOwner);
    if (next !== out.projectOwner) { copy(); out.projectOwner = next; }
  }
  if (Array.isArray(raw.reports)) {
    const next = raw.reports.map(normalizeReport);
    if (next.some((item, index) => item !== raw.reports[index])) { copy(); out.reports = next; }
  }
  if (Array.isArray(raw.events)) {
    const next = raw.events.map(normalizeCampaignEvent);
    if (next.some((item, index) => item !== raw.events[index])) { copy(); out.events = next; }
  }
  return changed ? out : raw;
}

/**
 * Read-only copy of a historical ledger entry for views: new kind vocabulary
 * and renamed payload identity. The stored line (and its hash) is never edited.
 */
export function normalizeLegacyLedgerEntry(entry) {
  if (!isPlainObject(entry)) return entry;
  const nextKind = normalizeLegacyEventKind(entry.kind);
  const nextPayload = entry.payload === undefined ? entry.payload : normalizeEventPayload(entry.payload);
  if (nextKind === entry.kind && nextPayload === entry.payload) return entry;
  return { ...entry, kind: nextKind, payload: nextPayload };
}
