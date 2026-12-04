import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import test from "node:test";
import * as vscode from "vscode";

import { activate } from "../src/extension.js";
import { createLog } from "./log.js";
import { mockVscode } from "./vscodeMock.js";

test("activation wires the standalone provider and disposes it cleanly", t => {
    mockVscode.reset();
    t.mock.method(vscode.window, "createOutputChannel", () => createLog());
    const subscriptions: vscode.Disposable[] = [];
    activate({ subscriptions } as vscode.ExtensionContext);

    assert.ok(mockVscode.fileSystemProvider);
    assert.ok(mockVscode.registeredCommands.has("typescript.contentMapperInspector.showVirtualDocuments"));
    assert.ok(mockVscode.treeProviders.has("typescript.contentMapperInspector.diagnosticDirectives"));
    for (const subscription of subscriptions) {
        subscription.dispose();
    }
    assert.equal(mockVscode.registeredCommands.size, 0);
    assert.equal(mockVscode.contexts.get("typescript.contentMapperInspector.activeEditorIsContentMapped"), false);
});

test("the manifest exposes standalone commands without a first-party debug gate or dependency", async () => {
    const manifest = JSON.parse(await fs.readFile(new URL("../../package.json", import.meta.url), "utf8"));
    assert.equal(manifest.extensionDependencies, undefined);
    assert.ok(manifest.activationEvents.includes("onStartupFinished"));
    assert.ok(manifest.activationEvents.includes("onFileSystem:typescript-content-mapper-inspector"));
    const command = manifest.contributes.commands[0];
    assert.equal(command.command, "typescript.contentMapperInspector.showVirtualDocuments");
    assert.equal(
        manifest.contributes.views.explorer[0].when,
        "typescript.contentMapperInspector.activeEditorIsContentMapped",
    );
    assert.equal(
        manifest.contributes.menus.commandPalette[0].when,
        "typescript.contentMapperInspector.activeEditorIsContentMapped && resourceScheme != typescript-content-mapper-inspector",
    );
    assert.equal(
        manifest.contributes.menus["editor/title/context"][0].when,
        "typescript.contentMapperInspector.activeEditorIsContentMapped && resourceScheme != typescript-content-mapper-inspector",
    );
    const builtEntry = new URL(`../../${manifest.main}`, import.meta.url);
    assert.ok((await fs.stat(builtEntry)).isFile());
});

test("emitted extension code has no runtime TypeScript package imports", async () => {
    // "typescript" is a devDependency not shipped in the VSIX; runtime modules must come from sdk.importModule.
    const directory = new URL("../src/", import.meta.url);
    for (const file of await fs.readdir(directory)) {
        if (file.endsWith(".js")) {
            const code = await fs.readFile(new URL(file, directory), "utf8");
            assert.doesNotMatch(code, /\b(?:from\s*|import\s*(?:\(\s*)?)["']typescript(?:\/|["'])/, file);
        }
    }
});
