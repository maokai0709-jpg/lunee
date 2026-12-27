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
  vue: "html",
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
  c: "c",
  cpp: "cpp",
  json: "json",
  css: "css",
  scss: "css",
  less: "css",
  html: "html",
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

export function pathToFileUri(cwd: string, relOrAbs: string): string {
  const isAbs = /^(?:[a-zA-Z]:[\\/]|\/)/.test(relOrAbs);
  const full = isAbs ? relOrAbs : `${cwd.replace(/[\\/]+$/, "")}/${relOrAbs.replace(/^[\\/]+/, "")}`;
  const normalized = full.replace(/\\/g, "/");
  if (/^[a-zA-Z]:\//.test(normalized)) {
    return `file:///${encodeURI(normalized)}`;
  }
  return `file://${encodeURI(normalized.startsWith("/") ? normalized : `/${normalized}`)}`;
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
