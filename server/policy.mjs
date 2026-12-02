// Auditor policy is a project-level conduct requirement, not a Core/OS gate.
// Old records have no retroactively invented policy; new records freeze v1.
export function auditPolicy(audit, verdict, final) {
  if (audit.policyVersion !== 1) return undefined;
  const mode = audit.project.auditMode ?? 'engineer';
  if (mode === 'engineer') return {
    mode, state: 'advisory', mayProceed: true,
    reason: 'Findings are advisory. The engineer decides whether to correct, re-audit, or proceed and records the rationale with auditor_decide or the operator Archive decision action.',
  };
  if (!final) return {
    mode, state: 'pending', mayProceed: false,
    reason: 'The Strict audit is not final. Do not proceed with the submitted work until the exact corrected snapshot passes or the operator records an exception.',
  };
  if (audit.exception?.auditId === audit.id && audit.exception.snapshot === audit.snapshot) return {
    mode, state: 'exception', mayProceed: true,
    reason: 'The operator authorized an exception for this audit and exact snapshot. Original findings and verdict are unchanged.',
  };
  if (verdict === 'pass' && typeof audit.snapshot === 'string' && audit.snapshot.trim()) return {
    mode, state: 'passed', mayProceed: true,
    reason: 'The submitted snapshot and scope passed. Read the original reports; this does not resolve a different failed scope or cover later changes or uninspected work.',
  };
  return {
    mode, state: 'blocked', mayProceed: false,
    reason: 'Strict policy: do not proceed with this submitted work. Correct the findings and submit the exact corrected snapshot for a subsequent PASS, or ask the operator to record an exception. Split, Inconclusive and unsuccessful inspections are not a PASS.',
  };
}
