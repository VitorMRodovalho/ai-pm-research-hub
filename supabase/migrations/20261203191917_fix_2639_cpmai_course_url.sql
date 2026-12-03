-- #2639: the PMI-CPMAI page moved; the old URL now renders PMI's 404 page.
-- Keep public.courses in parity with src/data/trail.ts (guard courses-trail-sync).
UPDATE public.courses
   SET url = 'https://www.pmi.org/certifications/ai-project-management-cpmai'
 WHERE code = 'PMI_CPMAI_MASTER'
   AND url = 'https://www.pmi.org/certifications/managing-artificial-intelligence';