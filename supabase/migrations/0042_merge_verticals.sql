-- =============================================================================
-- Foundation Spec v2 §5.2 — merge the spec's vertical taxonomy into the existing
-- one. Decision (plan gate): MERGE, not replace. Keep the shelter/food-bank set
-- already wired into vision prompts + zone presets; add the spec's four new ones.
--
-- ALTER TYPE ... ADD VALUE adds an enum label but the new value cannot be used in
-- the SAME transaction that adds it. This migration only adds the labels; the
-- per-vertical config (categories, prompts, identifiers, compliance flags) lives
-- in code (packages/shared-types/src/verticals.ts) and any seed that references a
-- new vertical runs in a later migration / at runtime.
-- =============================================================================

alter type vertical_t add value if not exists 'nursing_home';
alter type vertical_t add value if not exists 'hardware';
alter type vertical_t add value if not exists 'nonprofit';
alter type vertical_t add value if not exists 'it';
