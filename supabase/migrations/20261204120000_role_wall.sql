-- Phase 2: the view-only wall screen is its own role. (A new enum value cannot be used in the
-- transaction that adds it, so it has a migration to itself.)
alter type public.user_role add value if not exists 'wall';
