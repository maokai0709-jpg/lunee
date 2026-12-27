import { describe, expect, it } from "vitest";
import { fileUriToRelativePath, lspLanguageForMonaco, monacoLanguageForPath, pathToFileUri } from "./languages";

describe("editor language and URI helpers", () => {
  it("maps paths to Monaco and LSP languages", () => {
    expect(monacoLanguageForPath("src/main.rs")).toBe("rust");
    expect(lspLanguageForMonaco("rust")).toBe("rust");
    expect(monacoLanguageForPath("lib/main.dart")).toBe("dart");
    expect(lspLanguageForMonaco("dart")).toBe("dart");
    expect(monacoLanguageForPath("build.gradle.kts")).toBe("kotlin");
    expect(lspLanguageForMonaco("kotlin")).toBe("kotlin");
    expect(monacoLanguageForPath("apps/web/src/App.tsx")).toBe("typescript");
    expect(lspLanguageForMonaco("typescript")).toBe("typescript");
    expect(monacoLanguageForPath("styles/app.scss")).toBe("scss");
    expect(lspLanguageForMonaco("scss")).toBe("css");
    expect(monacoLanguageForPath("README.md")).toBe("markdown");
    expect(lspLanguageForMonaco("markdown")).toBeNull();
  });

  it("round-trips POSIX and Windows file URIs", () => {
    expect(pathToFileUri("/repo/proj", "src/lib.rs")).toBe("file:///repo/proj/src/lib.rs");
    expect(fileUriToRelativePath("file:///repo/proj/src/lib.rs", "/repo/proj")).toBe("src/lib.rs");
    expect(pathToFileUri("C:\\repo\\proj", "src/index.ts")).toBe("file:///C:/repo/proj/src/index.ts");
    expect(fileUriToRelativePath("file:///C:/repo/proj/src/index.ts", "C:\\repo\\proj")).toBe("src/index.ts");
  });
});
