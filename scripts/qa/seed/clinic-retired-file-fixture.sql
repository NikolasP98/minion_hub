-- Disposable native clinic QA only. Create a prior import before applying
-- any of the clinic file migrations. The legacy trigger hides its original link.
insert into public.crm_contacts(id,org_id,display_name) values
  ('10000000-0000-4000-8000-000000000226','613e6475-7c2f-4382-8fe1-b4586f9ee44f','Synthetic retired contact');
with pdf as (
  select 'qa-retired-clinic-pdf' id,'613e6475-7c2f-4382-8fe1-b4586f9ee44f' org,
    'Historia clínica - copia app BP 2026-01-02.pdf' name
), stored as (
  insert into public.files(id,tenant_id,file_name,b2_file_key,content_type,size_bytes,category)
  select id,org::uuid,name,org||'/attachments/'||id||'/'||name,'application/pdf',10,'attachment' from pdf
  returning *
)
insert into public.attachment_file_state(org_id,file_id,file_key,access_modules)
select tenant_id::text,id,b2_file_key,array['crm'] from stored;
insert into public.attachment_links(org_id,file_id,object_type,object_id) values
  ('613e6475-7c2f-4382-8fe1-b4586f9ee44f','qa-retired-clinic-pdf','crm_contact','10000000-0000-4000-8000-000000000226');
insert into public.doc_audit_log(org_id,ref_type,ref_id,op,changes,actor_name) values
  ('613e6475-7c2f-4382-8fe1-b4586f9ee44f','crm_contact','10000000-0000-4000-8000-000000000226','attachment.link',
   '[{"field":"fileId","old":null,"new":"qa-retired-clinic-pdf"}]','Importación app clínica BP (copia 02/01/2026)');
update public.crm_contacts set deleted_at=now() where id='10000000-0000-4000-8000-000000000226';
