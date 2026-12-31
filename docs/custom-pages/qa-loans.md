# Synthetic Loans pack

Use a separate seeded loopback database called `loans_pack_qa`. Load `custom-pages.expand.review.sql` and `qa-loans.fixture.sql` into that database. The browser still uses GoTrue. If the auth provider uses a separate test database, copy only the selected seeded users' newly minted session records into the disposable database so the existing session authority can verify them. Use fixture credentials and keep external gateways disconnected.

Start Vite on loopback with the synthetic stack's environment, `SUPABASE_DB_URL` pointing to the disposable database, `HUB_QA_LOANS_PACK=1` and `PUBLIC_CUSTOM_PAGES_ENABLED=false`. The regular custom-page editor stays off during this trial. The sample also checks the repository's DEV backend guard and loopback request origin. Its SQL is outside the migration runner.

Sign in as a seeded platform admin and open `/home/loans-qa`. Apply the displayed version, then open **Loans overview** from the menu. The status filter uses the existing custom-page table and the seeded finance invoice statuses. Remove hides the menu entry and the saved page. Restore recovers the same IDs.

For staff verification, grant the seeded fixture role `page:<nav_id>:view` with the normal `permission_rules` shape in the disposable database. Verify that a second seeded organization gets a generic 404 at the same page and read URLs. Deny Finance view or turn the existing Finance switch Off to prove the read returns no rows. To check rollback, fail a menu write in the disposable database and confirm that the install, page and menu are as they were before Apply.

To test a pending update, set `offered_version` and `offered_digest` on the same fixture row as the local database owner. Keep v1 as the approved release. The admin load reports the offer, while the menu and data still use v1. The fixture only supports v1. Verify that the page and data return 404 when v1 is revoked or incompatible, even while the offer is present.

The fixture's one install row and its release evidence exist only in local QA. Replace this adapter through the shared install writer and Off contracts before shared activation. No authoring, custom code or real data belongs in the sample.
