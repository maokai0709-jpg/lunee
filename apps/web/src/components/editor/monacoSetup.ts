import * as monaco from "monaco-editor";

let initialized = false;

export const LUNEE_DARK_THEME = "lunee-dark";
export const LUNEE_LIGHT_THEME = "lunee-light";

export function ensureMonaco(): typeof monaco {
  if (!initialized) {
    initialized = true;
    (self as unknown as { MonacoEnvironment?: monaco.Environment }).MonacoEnvironment = {
      getWorker(_moduleId: string, label: string) {
        if (label === "json") {
          return new Worker(new URL("../../../node_modules/monaco-editor/esm/vs/language/json/json.worker.js", import.meta.url), {
            type: "module",
          });
        }
        if (label === "css" || label === "scss" || label === "less") {
          return new Worker(new URL("../../../node_modules/monaco-editor/esm/vs/language/css/css.worker.js", import.meta.url), {
            type: "module",
          });
        }
        if (label === "html" || label === "handlebars" || label === "razor") {
          return new Worker(new URL("../../../node_modules/monaco-editor/esm/vs/language/html/html.worker.js", import.meta.url), {
            type: "module",
          });
        }
        if (label === "typescript" || label === "javascript") {
          return new Worker(new URL("../../../node_modules/monaco-editor/esm/vs/language/typescript/ts.worker.js", import.meta.url), {
            type: "module",
          });
        }
        return new Worker(new URL("../../../node_modules/monaco-editor/esm/vs/editor/editor.worker.js", import.meta.url), {
          type: "module",
        });
      },
    };

    const tsCompilerOptions: monaco.typescript.CompilerOptions = {
      target: monaco.typescript.ScriptTarget.ESNext,
      module: monaco.typescript.ModuleKind.ESNext,
      moduleResolution: monaco.typescript.ModuleResolutionKind.NodeJs,
      jsx: monaco.typescript.JsxEmit.ReactJSX,
      allowJs: true,
      allowNonTsExtensions: true,
      esModuleInterop: true,
      skipLibCheck: true,
      strict: false,
    };
    monaco.typescript.typescriptDefaults.setCompilerOptions(tsCompilerOptions);
    monaco.typescript.javascriptDefaults.setCompilerOptions(tsCompilerOptions);
    monaco.typescript.typescriptDefaults.setEagerModelSync(true);
    monaco.typescript.javascriptDefaults.setEagerModelSync(true);

    monaco.editor.defineTheme(LUNEE_LIGHT_THEME, {
      base: "vs",
      inherit: true,
      rules: [
        { token: "comment", foreground: "6a737d", fontStyle: "italic" },
        { token: "keyword", foreground: "cf222e" },
        { token: "storage", foreground: "cf222e" },
        { token: "string", foreground: "0a3069" },
        { token: "number", foreground: "0550ae" },
        { token: "type", foreground: "953800" },
        { token: "type.identifier", foreground: "953800" },
        { token: "identifier.function", foreground: "8250df" },
        { token: "function", foreground: "8250df" },
        { token: "delimiter", foreground: "24292f" },
        { token: "operator", foreground: "0550ae" },
        { token: "tag", foreground: "116329" },
        { token: "attribute.name", foreground: "0550ae" },
        { token: "attribute.value", foreground: "0a3069" },
      ],
      colors: {},
    });

    monaco.editor.defineTheme(LUNEE_DARK_THEME, {
      base: "vs-dark",
      inherit: true,
      rules: [
        { token: "comment", foreground: "8b949e", fontStyle: "italic" },
        { token: "keyword", foreground: "ff7b72" },
        { token: "storage", foreground: "ff7b72" },
        { token: "string", foreground: "a5d6ff" },
        { token: "number", foreground: "79c0ff" },
        { token: "type", foreground: "ffa657" },
        { token: "type.identifier", foreground: "ffa657" },
        { token: "identifier.function", foreground: "d2a8ff" },
        { token: "function", foreground: "d2a8ff" },
        { token: "delimiter", foreground: "c9d1d9" },
        { token: "operator", foreground: "79c0ff" },
        { token: "tag", foreground: "7ee787" },
        { token: "attribute.name", foreground: "79c0ff" },
        { token: "attribute.value", foreground: "a5d6ff" },
      ],
      colors: {},
    });
  }
  return monaco;
}
