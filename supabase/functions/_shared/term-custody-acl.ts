// #2023 — who may see the PMI-GO's folder of signed Volunteer Terms. No imports on purpose: the guard
// (tests/contracts/2023-via-do-pmigo-no-drive.test.mjs) runs this function directly under Node.

export type AclEntry = { id?: string; type?: string; role?: string; emailAddress?: string; deleted?: boolean };
export type AclFinding = { kind: string; detail: string };

/**
 * The folder may hold exactly two live entries: the owner (the chapter's account) and the directorate as reader.
 * Pure, so the guard can exercise it: anything else is a finding, and so is the directorate missing.
 */
export function evaluateAcl(perms: AclEntry[], cfg: { owner_email: string; reader_email: string }): AclFinding[] {
  const owner = cfg.owner_email.toLowerCase();
  const reader = cfg.reader_email.toLowerCase();
  const findings: AclFinding[] = [];
  let readerSeen = false;
  for (const p of perms) {
    if (p.deleted) continue;
    const email = String(p.emailAddress ?? "").toLowerCase();
    if (p.type !== "user") {
      findings.push({ kind: "acesso_nao_nominal", detail: `${p.type}:${p.role}` });
      continue;
    }
    if (email === owner && p.role === "owner") continue;
    if (email === reader && p.role === "reader") { readerSeen = true; continue; }
    if (email === reader) {
      findings.push({ kind: "diretoria_com_papel_errado", detail: String(p.role) });
      continue;
    }
    findings.push({ kind: "pessoa_fora_da_lista", detail: `${p.role}` });
  }
  if (!readerSeen) findings.push({ kind: "diretoria_sem_acesso", detail: reader });
  return findings;
}
