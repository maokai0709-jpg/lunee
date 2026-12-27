export type ApprovalRiskKind =
  | "forcePush"
  | "deleteFiles"
  | "deleteBranch"
  | "hardReset"
  | "permissions"
  | "secrets"
  | "deploy";

const RULES: { kind: ApprovalRiskKind; pattern: RegExp }[] = [
  { kind: "forcePush", pattern: /\bgit\s+push\b[^\n]*(?:\s--force(?:-with-lease)?\b|\s-f\b|\s\+[A-Za-z0-9_./-]+)/i },
  {
    kind: "deleteFiles",
    pattern: /(?:\brm\s+(?:-[a-z]*r[a-z]*f|-[a-z]*f[a-z]*r|--recursive\s+--force|--force\s+--recursive)\b|\brmdir\s+\/s\b|\bdel\s+\/s\b|\bRemove-Item\b[^\n]*-Recurse\b)/i,
  },
  {
    kind: "deleteBranch",
    pattern: /(?:\bgit\s+branch\b[^\n]*(?:\s-D\b|\s--delete\s+--force\b)|\bgit\s+push\b[^\n]*\s--delete\b)/i,
  },
  {
    kind: "hardReset",
    pattern: /(?:\bgit\s+reset\s+--hard\b|\bgit\s+clean\b[^\n]*\s-[a-z]*f)/i,
  },
  {
    kind: "permissions",
    pattern: /(?:\bchmod\s+(?:-R\s+)?(?:777|a\+rwx|o\+w)\b|\bchown\s+-R\b)/i,
  },
  {
    kind: "secrets",
    pattern: /(?:^|[\s'"`/\\])(?:\.env(?:\.[a-z0-9_-]+)?|id_rsa|id_ed25519|credentials\.json|\.[a-z0-9_-]*\.(?:pem|key|p12|pfx))(?:$|[\s'"`/\\:])|\b(?:API_KEY|SECRET_KEY|PRIVATE_KEY|ACCESS_TOKEN|TAURI_SIGNING_PRIVATE_KEY)\b/i,
  },
  {
    kind: "deploy",
    pattern: /\b(?:kubectl\s+apply|terraform\s+apply|helm\s+upgrade|fly\s+deploy|vercel\s+--prod|wrangler\s+deploy|npm\s+publish|cargo\s+publish)\b/i,
  },
];

/** Pure client-side scan highlighting high-risk actions on pending approval cards. */
export function detectApprovalRisks(...texts: (string | null | undefined)[]): ApprovalRiskKind[] {
  const combined = texts.filter(Boolean).join("\n");
  if (!combined) return [];
  const found: ApprovalRiskKind[] = [];
  for (const rule of RULES) {
    if (rule.pattern.test(combined)) found.push(rule.kind);
  }
  return found;
}
