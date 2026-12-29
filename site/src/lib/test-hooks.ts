// Test-only module loading: app aliases, extensionless imports, .tsx files and data-URL stand-ins.
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";
import ts from "typescript";

export const moduleUrl = (source: string) => "data:text/javascript," + encodeURIComponent(source);

/** Enough React to call a component once and inspect its element tree and effects. */
export const reactStub = moduleUrl(`
  export const effects = [];
  export const useEffect = effect => { effects.push(effect); };
  export const useRef = value => ({ current: value });
  export const useMemo = make => make();
  export const useState = value => [value, () => {}];
  export const useSyncExternalStore = (_subscribe, read) => read();
  export const Fragment = "fragment";
  export const jsx = (type, props) => ({ type, props });
  export const jsxs = jsx;
`);

export function testHooks(stubs: Record<string, string>) {
  return registerHooks({
    resolve(specifier, context, next) {
      if (Object.hasOwn(stubs, specifier)) return next(stubs[specifier], context);
      const local = specifier.startsWith("@/") ? new URL("../" + specifier.slice(2), import.meta.url)
        : specifier.startsWith(".") && context.parentURL?.includes("/src/") ? new URL(specifier, context.parentURL) : null;
      if (local) {
        const found = ["", ".ts", ".tsx"].map(extension => local.href + extension)
          .find(href => /\.tsx?$/.test(href) && existsSync(fileURLToPath(href)));
        if (found) return next(found, context);
      }
      return next(specifier, context);
    },
    load(url, context, next) {
      if (!url.endsWith(".tsx")) return next(url, context);
      const { outputText } = ts.transpileModule(readFileSync(fileURLToPath(url), "utf8"), {
        compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
      });
      return { format: "module", source: outputText, shortCircuit: true };
    },
  });
}
