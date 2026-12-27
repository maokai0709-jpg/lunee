import { describe, expect, it } from "vitest";
import { detectApprovalRisks } from "./approvalRisk";

describe("detectApprovalRisks", () => {
  it("flags high-risk commands and secret accesses", () => {
    expect(detectApprovalRisks("Run shell", "git push --force origin main")).toEqual(["forcePush"]);
    expect(detectApprovalRisks("Run shell", "git push -f origin feat")).toEqual(["forcePush"]);
    expect(detectApprovalRisks("Delete", "rm -rf ./dist")).toEqual(["deleteFiles"]);
    expect(detectApprovalRisks("Branch", "git branch -D old-branch")).toEqual(["deleteBranch"]);
    expect(detectApprovalRisks("Reset", "git reset --hard HEAD~1")).toEqual(["hardReset"]);
    expect(detectApprovalRisks("Perms", "chmod 777 script.sh")).toEqual(["permissions"]);
    expect(detectApprovalRisks("Read", "cat ~/.ssh/id_rsa")).toEqual(["secrets"]);
    expect(detectApprovalRisks("Read", "cat .env.production")).toEqual(["secrets"]);
    expect(detectApprovalRisks("Deploy", "vercel --prod")).toEqual(["deploy"]);
  });

  it("ignores routine safe commands", () => {
    expect(detectApprovalRisks("Test", "cargo test -p lunee-core")).toEqual([]);
    expect(detectApprovalRisks("Git", "git status --short")).toEqual([]);
    expect(detectApprovalRisks("Git", "git push origin feature/safe")).toEqual([]);
  });
});
