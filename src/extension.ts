import * as vscode from "vscode";

import { registerContentMapperVirtualDocumentProvider } from "./contentMapperVirtualDocuments.js";
import { TypeScriptConnection } from "./typeScriptConnection.js";

export function activate(context: vscode.ExtensionContext): void {
    const output = vscode.window.createOutputChannel("TypeScript Content Mapper Inspector", { log: true });
    const connection = new TypeScriptConnection(output);
    context.subscriptions.push(
        output,
        connection,
        registerContentMapperVirtualDocumentProvider(connection, output),
    );
}

export function deactivate(): void {}
