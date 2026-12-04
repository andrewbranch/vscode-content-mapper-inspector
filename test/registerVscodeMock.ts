import { registerHooks } from "node:module";

registerHooks({
    resolve(specifier, context, nextResolve) {
        if (specifier === "vscode") {
            return { url: new URL("./vscodeMock.js", import.meta.url).href, shortCircuit: true };
        }
        return nextResolve(specifier, context);
    },
});
