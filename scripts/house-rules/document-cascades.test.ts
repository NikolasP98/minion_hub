import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { expect, it } from 'vitest';

const guard = readFileSync(new URL('./document-cascades.sql', import.meta.url), 'utf8');

it('checks the deleting edge in the catalog, including cascades not expressed as literal DDL', async () => {
  const db = new PGlite();
  try {
    await db.exec(`
			CREATE TABLE pos_tickets(id bigint PRIMARY KEY);
			CREATE TABLE pos_ticket_lines(ticket_id bigint REFERENCES pos_tickets(id) ON DELETE CASCADE);
			CREATE TABLE pos_payments(ticket_id bigint REFERENCES pos_tickets(id) ON DELETE CASCADE);
			CREATE TABLE cache(ticket_id bigint REFERENCES pos_tickets(id) ON DELETE CASCADE);
			CREATE TABLE fin_invoices(cached_id bigint);
			CREATE TABLE cache_source(id bigint PRIMARY KEY);
			SET search_path = pg_catalog;
		`);
    await expect(db.exec(guard)).resolves.toBeDefined();
    await db.exec(`DO $$ BEGIN
			EXECUTE 'ALTER TABLE public.fin_invoices ADD FOREIGN KEY (cached_id) REFERENCES public.cache_source(id) ON DELETE '
				|| 'CASCADE';
		END $$;`);
    await expect(db.exec(guard)).rejects.toThrow(
      /Unexpected CASCADE deleting protected documents: fin_invoices/,
    );
  } finally {
    await db.close();
  }
});
