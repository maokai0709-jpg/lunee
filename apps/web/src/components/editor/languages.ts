const EXT_TO_MONACO: Record<string, string> = {
  ts: "typescript",
  mts: "typescript",
  cts: "typescript",
  tsx: "typescript",
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  jsx: "javascript",
  rs: "rust",
  dart: "dart",
  py: "python",
  go: "go",
  c: "c",
  h: "c",
  cc: "cpp",
  cpp: "cpp",
  cxx: "cpp",
  hpp: "cpp",
  hxx: "cpp",
  cs: "csharp",
  m: "objective-c",
  mm: "objective-c",
  json: "json",
  jsonc: "json",
  arb: "json",
  css: "css",
  scss: "scss",
  less: "less",
  html: "html",
  htm: "html",
  vue: "vue",
  svelte: "html",
  xml: "xml",
  svg: "xml",
  plist: "xml",
  xaml: "xml",
  md: "markdown",
  markdown: "markdown",
  mdx: "mdx",
  yml: "yaml",
  yaml: "yaml",
  toml: "ini",
  ini: "ini",
  properties: "ini",
  conf: "ini",
  cfg: "ini",
  env: "ini",
  sh: "shell",
  bash: "shell",
  zsh: "shell",
  ps1: "powershell",
  bat: "bat",
  cmd: "bat",
  sql: "sql",
  java: "java",
  kt: "kotlin",
  kts: "kotlin",
  gradle: "java",
  swift: "swift",
  rb: "ruby",
  php: "php",
  scala: "scala",
  lua: "lua",
  ex: "elixir",
  exs: "elixir",
  proto: "protobuf",
  graphql: "graphql",
  gql: "graphql",
  tf: "hcl",
  tfvars: "hcl",
  r: "r",
  pl: "perl",
};

const MONACO_TO_LSP: Record<string, string> = {
  rust: "rust",
  dart: "dart",
  kotlin: "kotlin",
  typescript: "typescript",
  javascript: "javascript",
  python: "python",
  go: "go",
  java: "java",
  swift: "swift",
  c: "c",
  cpp: "cpp",
  json: "json",
  css: "css",
  scss: "css",
  less: "css",
  html: "html",
  vue: "vue",
  yaml: "yaml",
};

export function monacoLanguageForPath(filePath: string): string {
  const base = filePath.split(/[\\/]/).pop()?.toLowerCase() ?? "";
  if (base === "dockerfile") return "dockerfile";
  if (base === "makefile") return "shell";
  if (base.startsWith(".env")) return "ini";
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return "plaintext";
  const ext = base.slice(dot + 1);
  return EXT_TO_MONACO[ext] ?? "plaintext";
}

export function lspLanguageForMonaco(monacoLang: string): string | null {
  return MONACO_TO_LSP[monacoLang] ?? null;
}

export const languageLabelForPath = monacoLanguageForPath;

export function pathToFileUri(cwd: string, relOrAbs: string): string {
  const isAbs = /^(?:[a-zA-Z]:[\\/]|\/)/.test(relOrAbs);
  const full = isAbs ? relOrAbs : `${cwd.replace(/[\\/]+$/, "")}/${relOrAbs.replace(/^[\\/]+/, "")}`;
  const normalized = full.replace(/\\/g, "/");
  if (/^[a-zA-Z]:\//.test(normalized)) {
    return `file:///${encodeURI(normalized)}`;
  }
  return `file://${encodeURI(normalized.startsWith("/") ? normalized : `/${normalized}`)}`;
}

export interface LspTarget {
  serverKey: string;
  languageId: string;
}

const EXT_TO_LSP_TARGET: Record<string, LspTarget> = {
  ts: { serverKey: "typescript", languageId: "typescript" },
  mts: { serverKey: "typescript", languageId: "typescript" },
  cts: { serverKey: "typescript", languageId: "typescript" },
  tsx: { serverKey: "typescript", languageId: "typescriptreact" },
  js: { serverKey: "javascript", languageId: "javascript" },
  mjs: { serverKey: "javascript", languageId: "javascript" },
  cjs: { serverKey: "javascript", languageId: "javascript" },
  jsx: { serverKey: "javascript", languageId: "javascriptreact" },
  rs: { serverKey: "rust", languageId: "rust" },
  dart: { serverKey: "dart", languageId: "dart" },
  py: { serverKey: "python", languageId: "python" },
  go: { serverKey: "go", languageId: "go" },
  c: { serverKey: "c", languageId: "c" },
  h: { serverKey: "c", languageId: "c" },
  cc: { serverKey: "cpp", languageId: "cpp" },
  cpp: { serverKey: "cpp", languageId: "cpp" },
  cxx: { serverKey: "cpp", languageId: "cpp" },
  hpp: { serverKey: "cpp", languageId: "cpp" },
  hxx: { serverKey: "cpp", languageId: "cpp" },
  kt: { serverKey: "kotlin", languageId: "kotlin" },
  kts: { serverKey: "kotlin", languageId: "kotlin" },
  java: { serverKey: "java", languageId: "java" },
  swift: { serverKey: "swift", languageId: "swift" },
  vue: { serverKey: "vue", languageId: "vue" },
  json: { serverKey: "json", languageId: "json" },
  arb: { serverKey: "json", languageId: "json" },
  jsonc: { serverKey: "json", languageId: "jsonc" },
  css: { serverKey: "css", languageId: "css" },
  scss: { serverKey: "css", languageId: "scss" },
  less: { serverKey: "css", languageId: "less" },
  html: { serverKey: "html", languageId: "html" },
  htm: { serverKey: "html", languageId: "html" },
  yml: { serverKey: "yaml", languageId: "yaml" },
  yaml: { serverKey: "yaml", languageId: "yaml" },
};

export function lspTargetForPath(filePath: string): LspTarget | null {
  const base = filePath.split(/[\\/]/).pop()?.toLowerCase() ?? "";
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return null;
  return EXT_TO_LSP_TARGET[base.slice(dot + 1)] ?? null;
}

const grammarCache = new Map<string, Promise<import("@codemirror/state").Extension | null>>();

export function loadLanguageExtension(filePath: string): Promise<import("@codemirror/state").Extension | null> {
  const base = filePath.split(/[\\/]/).pop()?.toLowerCase() ?? "";
  const key =
    base === "dockerfile" || base.startsWith("dockerfile.")
      ? "dockerfile"
      : base === "makefile" || base === "gnumakefile"
        ? "sh"
        : base === "cmakelists.txt"
          ? "cmake"
          : base.startsWith(".env")
            ? "ini"
            : base.includes(".")
              ? base.slice(base.lastIndexOf(".") + 1)
              : "";
  const cached = grammarCache.get(key);
  if (cached) return cached;
  const legacy = async (load: () => Promise<import("@codemirror/language").StreamParser<unknown>>) => {
    const [{ StreamLanguage }, parser] = await Promise.all([import("@codemirror/language"), load()]);
    return StreamLanguage.define(parser);
  };
  const load = (async () => {
    switch (key) {
      case "ts":
      case "mts":
      case "cts":
        return (await import("@codemirror/lang-javascript")).javascript({ typescript: true });
      case "tsx":
        return (await import("@codemirror/lang-javascript")).javascript({ typescript: true, jsx: true });
      case "js":
      case "mjs":
      case "cjs":
        return (await import("@codemirror/lang-javascript")).javascript();
      case "jsx":
        return (await import("@codemirror/lang-javascript")).javascript({ jsx: true });
      case "rs":
        return (await import("@codemirror/lang-rust")).rust();
      case "py":
        return (await import("@codemirror/lang-python")).python();
      case "go":
        return (await import("@codemirror/lang-go")).go();
      case "c":
      case "h":
      case "cc":
      case "cpp":
      case "cxx":
      case "hpp":
      case "hxx":
        return (await import("@codemirror/lang-cpp")).cpp();
      case "json":
      case "jsonc":
      case "arb":
        return (await import("@codemirror/lang-json")).json();
      case "css":
      case "scss":
      case "less":
        return (await import("@codemirror/lang-css")).css();
      case "html":
      case "htm":
      case "svelte":
        return (await import("@codemirror/lang-html")).html();
      case "vue":
        return (await import("@codemirror/lang-vue")).vue();
      case "java":
      case "gradle":
        return (await import("@codemirror/lang-java")).java();
      case "kt":
      case "kts":
        return legacy(async () => (await import("@codemirror/legacy-modes/mode/clike")).kotlin);
      case "dart":
        return legacy(async () => (await import("@codemirror/legacy-modes/mode/clike")).dart);
      case "cs":
        return legacy(async () => (await import("@codemirror/legacy-modes/mode/clike")).csharp);
      case "scala":
        return legacy(async () => (await import("@codemirror/legacy-modes/mode/clike")).scala);
      case "swift":
        return legacy(async () => (await import("@codemirror/legacy-modes/mode/swift")).swift);
      case "sh":
      case "bash":
      case "zsh":
        return legacy(async () => (await import("@codemirror/legacy-modes/mode/shell")).shell);
      case "dockerfile":
        return legacy(async () => (await import("@codemirror/legacy-modes/mode/dockerfile")).dockerFile);
      case "toml":
        return legacy(async () => (await import("@codemirror/legacy-modes/mode/toml")).toml);
      case "ini":
      case "properties":
      case "conf":
      case "cfg":
      case "env":
        return legacy(async () => (await import("@codemirror/legacy-modes/mode/properties")).properties);
      case "rb":
        return legacy(async () => (await import("@codemirror/legacy-modes/mode/ruby")).ruby);
      case "lua":
        return legacy(async () => (await import("@codemirror/legacy-modes/mode/lua")).lua);
      case "pl":
        return legacy(async () => (await import("@codemirror/legacy-modes/mode/perl")).perl);
      case "r":
        return legacy(async () => (await import("@codemirror/legacy-modes/mode/r")).r);
      case "proto":
        return legacy(async () => (await import("@codemirror/legacy-modes/mode/protobuf")).protobuf);
      case "ps1":
        return legacy(async () => (await import("@codemirror/legacy-modes/mode/powershell")).powerShell);
      case "groovy":
        return legacy(async () => (await import("@codemirror/legacy-modes/mode/groovy")).groovy);
      case "cmake":
        return legacy(async () => (await import("@codemirror/legacy-modes/mode/cmake")).cmake);
      case "diff":
      case "patch":
        return legacy(async () => (await import("@codemirror/legacy-modes/mode/diff")).diff);
      case "http":
        return legacy(async () => (await import("@codemirror/legacy-modes/mode/http")).http);
      case "hs":
        return legacy(async () => (await import("@codemirror/legacy-modes/mode/haskell")).haskell);
      case "clj":
      case "cljs":
        return legacy(async () => (await import("@codemirror/legacy-modes/mode/clojure")).clojure);
      case "erl":
        return legacy(async () => (await import("@codemirror/legacy-modes/mode/erlang")).erlang);
      case "xml":
      case "svg":
        return (await import("@codemirror/lang-xml")).xml();
      case "md":
      case "markdown":
        return (await import("@codemirror/lang-markdown")).markdown();
      case "yml":
      case "yaml":
        return (await import("@codemirror/lang-yaml")).yaml();
      case "sql":
        return (await import("@codemirror/lang-sql")).sql();
      default:
        return null;
    }
  })().catch(() => null);
  grammarCache.set(key, load);
  return load;
}

export function fileUriToRelativePath(uri: string, cwd: string): string | null {
  try {
    const raw = decodeURIComponent(uri.replace(/^file:\/\//i, ""));
    const normFile = raw.replace(/^\/([a-zA-Z]:\/)/, "$1").replace(/\\/g, "/");
    const normCwd = cwd.replace(/\\/g, "/").replace(/\/+$/, "");
    if (normFile.toLowerCase().startsWith(`${normCwd.toLowerCase()}/`)) {
      return normFile.slice(normCwd.length + 1);
    }
    return normFile;
  } catch {
    return null;
  }
}
