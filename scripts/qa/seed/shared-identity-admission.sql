-- Disposable pre-migration fixture for scripts/qa/shared-identity-admission.sql.
-- Seed historical opt-ins without weakening the new enrollment policy.
INSERT INTO auth.users (id, email) VALUES
  ('00000000-0000-4000-8000-000000001371', 'shared-subscriber@example.test'),
  ('00000000-0000-4000-8000-000000001372', 'shared-owner@example.test'),
  ('00000000-0000-4000-8000-000000001373', 'shared-peer@example.test');

INSERT INTO public.profiles (id, email, account_type) VALUES
  ('00000000-0000-4000-8000-000000001371', 'shared-subscriber@example.test', 'person'),
  ('00000000-0000-4000-8000-000000001372', 'shared-owner@example.test', 'service'),
  ('00000000-0000-4000-8000-000000001373', 'shared-peer@example.test', 'person')
ON CONFLICT (id) DO UPDATE SET account_type = EXCLUDED.account_type;

INSERT INTO public.organizations (id, name) VALUES
  ('00000000-0000-4000-8000-000000001381', 'Shared inbox test organization'),
  ('00000000-0000-4000-8000-000000001382', 'Separate inbox test organization');

INSERT INTO public.organization_members (organization_id, profile_id) VALUES
  ('00000000-0000-4000-8000-000000001381', '00000000-0000-4000-8000-000000001371'),
  ('00000000-0000-4000-8000-000000001381', '00000000-0000-4000-8000-000000001372'),
  ('00000000-0000-4000-8000-000000001382', '00000000-0000-4000-8000-000000001373');

INSERT INTO public.user_identities
  (id, user_id, provider, kind, external_id, secret_ciphertext, secret_iv, shareable)
VALUES
  ('00000000-0000-4000-8000-000000001391', '00000000-0000-4000-8000-000000001372',
    'google', 'oauth', 'paused-mailbox@example.test', 'fixture-ciphertext', 'fixture-iv', true),
  ('00000000-0000-4000-8000-000000001392', '00000000-0000-4000-8000-000000001372',
    'outlook', 'oauth', 'active-mailbox@example.test', 'fixture-outlook', 'fixture-iv', true),
  ('00000000-0000-4000-8000-000000001393', '00000000-0000-4000-8000-000000001372',
    'outlook', 'oauth', 'unshared-mailbox@example.test', 'fixture-legacy', 'fixture-iv', false);

INSERT INTO public.identity_subscriptions (identity_id, subscriber_profile_id, organization_id)
VALUES
  ('00000000-0000-4000-8000-000000001391', '00000000-0000-4000-8000-000000001371',
    '00000000-0000-4000-8000-000000001381'),
  ('00000000-0000-4000-8000-000000001391', '00000000-0000-4000-8000-000000001373',
    '00000000-0000-4000-8000-000000001382'),
  ('00000000-0000-4000-8000-000000001393', '00000000-0000-4000-8000-000000001371',
    '00000000-0000-4000-8000-000000001381');
