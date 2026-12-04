import * as vscode from "vscode";

export function createLog(): vscode.LogOutputChannel {
    return {
        name: "Test",
        logLevel: vscode.LogLevel.Info,
        onDidChangeLogLevel: new vscode.EventEmitter<vscode.LogLevel>().event,
        trace() {},
        debug() {},
        info() {},
        warn() {},
        error() {},
        append() {},
        appendLine() {},
        replace() {},
        clear() {},
        show() {},
        hide() {},
        dispose() {},
    };
}
