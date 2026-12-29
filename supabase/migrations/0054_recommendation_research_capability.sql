-- =============================================================================
-- 0054_recommendation_research_capability
-- New capability gating Mate's `find-savings` tool (chat-triggered Buy Agent
-- research). Unlike the MVP seed (0029), which grants every capability to every
-- role, this one is granted to owner + manager ONLY: research spends API budget,
-- and POST /api/buy/research already denies staff. Keeping Mate consistent with
-- that spend gate outweighs uniformity with the permissive seed.
-- =============================================================================

insert into role_capabilities (role, capability) values
  ('owner',   'recommendation.research'),
  ('manager', 'recommendation.research')
on conflict (role, capability) do nothing;
