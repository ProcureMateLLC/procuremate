-- Track whether an organization has a saved payment method.
--
-- Setup-mode "add a card" checkout leaves billing_status = 'trialing' (the card
-- is saved, not charged), so status alone can't tell whether a card is on file.
-- The app shell uses this flag to stop showing the "add a payment method" trial
-- banner once a card has been saved. Set to true by the setup_intent.succeeded
-- webhook (handleCardAdded). Existing card-holders are backfilled out-of-band.
alter table public.organizations
  add column if not exists has_payment_method boolean not null default false;
