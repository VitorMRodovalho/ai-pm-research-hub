-- #3329 / ratchet #1822: coluna de estado nasce com domínio declarado. A fila só recebe do helper de anonimização.
ALTER TABLE public.storage_deletion_queue
  ADD CONSTRAINT storage_deletion_queue_source_allowed CHECK (source = ANY (ARRAY['erase_application_pii'::text]));
