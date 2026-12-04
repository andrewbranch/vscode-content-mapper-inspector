import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as vscode from "vscode";

import type { ExtensionAPI, TypeScriptSDK } from "typescript/vscode";
import { getTypeScriptExtension, TypeScriptConnection } from "../src/typeScriptConnection.js";

export async function run(): Promise<void> {
    const folder = vscode.workspace.workspaceFolders?.[0];
    assert.ok(folder, "Open a smoke-test workspace containing smoke.ts.");
    const uri = vscode.Uri.joinPath(folder.uri, "smoke.ts");
    const document = await vscode.workspace.openTextDocument(uri);
    await vscode.window.showTextDocument(document);
    const extension = getTypeScriptExtension();
    assert.ok(extension, "Install a TypeScript 7 extension exposing version-bound SDKs.");
    const extensionAPI = await extension.activate();
    const sdk = await waitForSDK(extensionAPI);
    const module = await sdk.importModule("typescript/async");
    assert.ok(module && typeof module === "object" && "API" in module);

    const output = vscode.window.createOutputChannel("Content Mapper Inspector smoke test", { log: true });
    const connection = new TypeScriptConnection(output);
    try {
        const api = await connection.getAPI();
        assert.equal(api.constructor, module.API, "The inspector must use the selected SDK's API class.");
        {
            await using snapshot = await api.getCurrentLanguageServerSnapshot();
            const project = await snapshot.getDefaultProjectForFile({ uri: uri.toString() });
            assert.ok(project, "The API must see the opened source file's language-server project.");
            const file = await project.program.getSourceFile({ uri: uri.toString() });
            assert.equal(file?.text, document.getText());
        }
        assert.equal(await connection.isContentMapped(uri), false);
        assert.deepEqual(await connection.getContentMapperVirtualFiles(uri), []);

        const initialized = waitForSDK(extensionAPI, sdk);
        await vscode.commands.executeCommand("typescript.native-preview.restart");
        const replacement = await initialized;
        const replacementModule = await replacement.importModule("typescript/async");
        assert.ok(replacementModule && typeof replacementModule === "object" && "API" in replacementModule);
        const replacementAPI = await connection.getAPI();
        assert.notEqual(replacementAPI, api, "A server restart must replace the API connection.");
        assert.equal(replacementAPI.constructor, replacementModule.API);
        const restartedSnapshot = await replacementAPI.getCurrentLanguageServerSnapshot();
        await restartedSnapshot.dispose();

        const result = {
            extension: extension.id,
            sdkVersion: sdk.version,
            replacementVersion: replacement.version,
            matchedClient: true,
            snapshotRead: true,
            reconnectedAfterRestart: true,
        };
        console.log(`Content mapper inspector smoke test passed: ${JSON.stringify(result)}`);
        if (process.env.CONTENT_MAPPER_SMOKE_RESULT) {
            await fs.writeFile(process.env.CONTENT_MAPPER_SMOKE_RESULT, JSON.stringify(result, null, 2));
        }
    }
    finally {
        connection.dispose();
        output.dispose();
    }
}

function waitForSDK(extension: ExtensionAPI, previous?: TypeScriptSDK): Promise<TypeScriptSDK> {
    return new Promise((resolve, reject) => {
        let subscription: vscode.Disposable | undefined;
        let completed = false;
        const timer = setTimeout(() => {
            subscription?.dispose();
            reject(new Error("Timed out waiting for the TypeScript SDK to initialize."));
        }, 60_000);
        subscription = extension.onLanguageServerInitialized(sdk => {
            if (!sdk || typeof sdk.importModule !== "function") {
                completed = true;
                clearTimeout(timer);
                subscription?.dispose();
                reject(new Error("The installed TypeScript 7 extension does not expose version-bound SDKs."));
                return;
            }
            if (sdk !== previous) {
                completed = true;
                clearTimeout(timer);
                subscription?.dispose();
                resolve(sdk);
            }
        });
        if (completed) {
            subscription.dispose();
        }
    });
}
