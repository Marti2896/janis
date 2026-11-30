-- AttestazioneTrasmissioneFattura (AT, flusso PA) tra le notifiche SdI; metadati della fattura ricevuta (RiceviFatture).
alter table sdi_notifications drop constraint sdi_notifications_type_check;
alter table sdi_notifications add constraint sdi_notifications_type_check check (type in ('RC', 'NS', 'MC', 'NE', 'DT', 'SE', 'AT'));

alter table received_invoices add column metadati_file_name text;
alter table received_invoices add column metadati_bytes bytea;
