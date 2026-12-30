export function normalizeVirtualPath(input: string): string {
  const raw = input.replace(/\\/g, "/");
  const driveMatch = /^([A-Za-z]:)/.exec(raw);
  const drive = driveMatch?.[1] ?? "";
  const prefix = drive ? drive.toUpperCase() : raw.startsWith("/") ? "/" : "";
  const rest = drive ? raw.slice(drive.length) : raw;
  const parts = rest.split("/");
  const out: string[] = [];
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (out.length > 0 && out[out.length - 1] !== "..") out.pop();
      else if (!prefix) out.push("..");
      continue;
    }
    out.push(part);
  }
  const body = out.join("/");
  if (driveMatch) return `${prefix}/${body}`;
  if (prefix === "/") return `/${body}`;
  return body || ".";
}

export function dirnameOf(p: string): string {
  const n = normalizeVirtualPath(p);
  const idx = n.lastIndexOf("/");
  if (idx < 0) return ".";
  if (idx === 0) return "/";
  return n.slice(0, idx);
}

export function joinPath(dir: string, rel: string): string {
  return normalizeVirtualPath(`${dir.replace(/\/+$/, "")}/${rel}`);
}

const TS_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".d.ts", ".js", ".jsx", ".mjs", ".cjs"];

export function candidateModulePaths(baseInput: string): string[] {
  const base = normalizeVirtualPath(baseInput);
  let stem = base;
  if (/\.(tsx?|mts|cts|jsx?|mjs|cjs)$/i.test(base)) stem = base.slice(0, base.lastIndexOf("."));
  const out: string[] = [];
  const push = (v: string) => { if (!out.includes(v)) out.push(v); };
  if (stem !== base) {
    for (const ext of [".ts", ".tsx", ".d.ts", ".mts", ".cts"]) push(stem + ext);
    push(base);
  } else {
    push(base);
  }
  for (const ext of TS_EXTENSIONS) push(stem + ext);
  for (const ext of TS_EXTENSIONS) push(`${stem}/index${ext}`);
  return out;
}

export function isCodeFile(path: string): boolean {
  const lower = path.toLowerCase();
  return /\.(tsx?|mts|cts|jsx?|mjs|cjs)$/.test(lower);
}

export function extractImportSpecifiers(text: string): string[] {
  const out = new Set<string>();
  const push = (s: string | undefined) => {
    if (s && s.length < 200) out.add(s);
  };
  const patterns = [
    /(?:from|import)\s*\(?\s*["']([^"']+)["']/g,
    /export\s+\*\s+from\s*["']([^"']+)["']/g,
    /require\s*\(\s*["']([^"']+)["']/g,
  ];
  for (const re of patterns) {
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      if (out.size >= 80) break;
      push(m[1]);
    }
  }
  const refTypes = /\/\/\/\s*<reference\s+types="([^"]+)"/g;
  let rm: RegExpExecArray | null;
  while ((rm = refTypes.exec(text)) !== null) {
    if (out.size >= 120) break;
    push(`@types/${rm[1]}`);
    push(rm[1]);
  }
  return [...out].slice(0, 120);
}

export function extractReferencePaths(text: string): string[] {
  const out: string[] = [];
  const re = /\/\/\/\s*<reference\s+path="([^"]+)"/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    if (out.length >= 40) break;
    out.push(m[1]!);
  }
  return out;
}

export function resolveTsconfigAlias(
  spec: string,
  baseDir: string,
  baseUrl: string | undefined,
  paths: Record<string, string[]> | undefined,
): string | null {
  if (!paths || typeof paths !== "object") return null;
  const base = normalizeVirtualPath(`${baseDir}/${baseUrl ?? "."}`);
  const entries = Object.entries(paths);
  for (const [pattern, targets] of entries) {
    if (!pattern.includes("*")) {
      if (pattern === spec && targets.length > 0) return joinPath(base, targets[0]!);
      continue;
    }
    const starIdx = pattern.indexOf("*");
    const prefix = pattern.slice(0, starIdx);
    const suffix = pattern.slice(starIdx + 1);
    if (spec.startsWith(prefix) && spec.endsWith(suffix) && spec.length >= prefix.length + suffix.length && targets.length > 0) {
      const middle = spec.slice(prefix.length, spec.length - suffix.length);
      const mapped = targets[0]!.replace("*", middle);
      return joinPath(base, mapped);
    }
  }
  return null;
}

export interface PackageJsonShape {
  types?: string;
  typings?: string;
  main?: string;
  exports?: unknown;
}

export function typesEntryFromPackageJson(pkg: PackageJsonShape): string {
  if (typeof pkg.types === "string" && pkg.types) return pkg.types;
  if (typeof pkg.typings === "string" && pkg.typings) return pkg.typings;
  const exp = pkg.exports;
  if (exp && typeof exp === "object") {
    const root = (exp as Record<string, unknown>)["."] ?? exp;
    if (typeof root === "string" && /\.d\.(m|c)?ts$/.test(root)) return root;
    if (root && typeof root === "object") {
      const node = (root as Record<string, unknown>).types ?? (root as Record<string, unknown>).import;
      if (typeof node === "string" && node.endsWith(".d.ts")) return node;
      if (node && typeof node === "object") {
        const t = (node as Record<string, unknown>).types;
        if (typeof t === "string" && t.endsWith(".d.ts")) return t;
      }
    }
  }
  if (typeof pkg.main === "string" && pkg.main.endsWith(".js")) {
    return pkg.main.slice(0, -3) + ".d.ts";
  }
  return "index.d.ts";
}
