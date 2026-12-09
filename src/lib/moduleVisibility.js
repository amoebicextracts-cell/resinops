// ============================================================
// ResinOps — Module tier/visibility resolution
// src/lib/moduleVisibility.js
//
// A module's visibility is resolved in this order:
//   1. "core" modules are always visible (not toggleable).
//   2. An explicit per-facility override (set/cleared in Facility
//      Settings) always wins over the tier default.
//   3. Otherwise, "home"-tier facilities only see "home" modules;
//      "commercial"-tier facilities see everything by default.
//   4. If the caller's own per-scope permissions are known (Supabase mode
//      only), a module in a section they have no access to is hidden too.
//
// Note: module_overrides is a plain facility-editable field, not a
// paywall — it hides/shows modules for declutter, it does not gate
// access. Real pay-per-module enforcement would need a separate,
// server-side entitlements system. Step 4 is the same kind of thing —
// a UX convenience that mirrors the database-enforced section scoping
// added in supabase/migrations/20260723150000_add_section_scoped_permissions.sql,
// not a second copy of the security boundary. The database is still the
// real enforcement; this just avoids showing a page that would come back
// empty.
// ============================================================

import { MODULE_SECTION, MODULES } from "./modules.js";

const SECTION_TO_SCOPE = {
  "Cultivation": "cultivation",
  // No dedicated "post_harvest" scope exists in the database's table_scopes
  // design (cultivation/processing/compliance/people_labor/business/facility
  // are the only real ones) — Post-Harvest's contents (Trim Log, Remediation
  // Calculator) map onto "processing" for this display-only visibility
  // check, matching Remediation Calculator's own scope before this section
  // existed. Real access control is still enforced at the database/table
  // level regardless of this mapping.
  "Post-Harvest": "processing",
  "Processing": "processing",
  "Compliance": "compliance",
  "People & Labor": "people_labor",
  "Business": "business",
  "Facility": "facility",
};

// Modules whose data lives in a different scope than their sidebar section.
// Training sits under People & Labor in the menu but has its own 'training'
// scope, so staff can take training without seeing the employee roster.
const MODULE_SCOPE = {
  training: "training",
};

const EDIT_ROLES = new Set(["owner", "admin", "manager", "member"]);
const VIEW_ROLES = new Set(["owner", "admin", "manager", "member", "viewer"]);

export function isModuleVisible(mod, productTier, overrides, scopeRoles, globalRole) {
  if (mod.tier === "core") return true;
  if (overrides && Object.prototype.hasOwnProperty.call(overrides, mod.id)) {
    if (!overrides[mod.id]) return false;
  } else if (productTier === "home" && mod.tier !== "home") {
    return false;
  }

  // No globalRole means there's no real facility membership loaded — local
  // (no-Supabase) mode, or a brief loading window — so skip scope filtering
  // entirely rather than treating "not loaded yet" as "hide everything".
  if (!globalRole) return true;

  // Owner/admin always see everything, regardless of scope_roles, matching
  // the database's own "owner/admin bypasses scoping" rule.
  if (globalRole === "owner" || globalRole === "admin") return true;

  const section = MODULE_SECTION[mod.id];
  const scope = MODULE_SCOPE[mod.id] || (section && SECTION_TO_SCOPE[section]);
  if (scope) {
    // An explicit 'none' override must win even though it's falsy-adjacent
    // — don't let it fall through to the global-role fallback.
    const hasOverride = scopeRoles && Object.prototype.hasOwnProperty.call(scopeRoles, scope);
    const effectiveRole = hasOverride ? scopeRoles[scope] : globalRole;
    if (!VIEW_ROLES.has(effectiveRole)) return false;
  }
  return true;
}

export { EDIT_ROLES as SCOPE_EDIT_ROLES };

// ── Does this facility cultivate? ────────────────────────────────────────────
// Facilities that only buy flower/biomass and process it (no grow) turn the
// Harvest Batches module off. That one toggle is the signal the rest of the
// app reads, so non-cultivation modules stop assuming a grow exists:
// QC Testing and COA import stop creating placeholder harvest batches, the
// Production Scheduler hides the harvest-input picker, and the Dashboard
// hides clone-cut / harvest widgets. Resolved without the viewer's own
// scope roles on purpose — it describes the facility, not the user.
export const CULTIVATION_MODULE_ID = "harvest";

export function facilityCultivates(productTier, overrides) {
  const mod = MODULES.find((m) => m.id === CULTIVATION_MODULE_ID);
  return mod ? isModuleVisible(mod, productTier, overrides) : true;
}
