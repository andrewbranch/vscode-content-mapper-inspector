import * as vscode from "vscode";

import type { API } from "typescript/async";
import type { APIModules, ExtensionAPI, TypeScriptSDK } from "typescript/vscode";
import type { ContentMapperVirtualFilesProvider } from "./contentMapperVirtualDocuments.js";
import { collectMappedOutputs, isContentMapped } from "./mappedOutputs.js";

const typeScriptExtensionIds = ["typescriptteam.vscode-typescript", "typescriptteam.native-preview"] as const;

// Prefer whichever extension is active, but still return an inactive one so callers can say it isn't running.
export function getTypeScriptExtension(): vscode.Extension<ExtensionAPI> | undefined {
    const extensions = typeScriptExtensionIds.map(id => vscode.extensions.getExtension<ExtensionAPI>(id));
    return extensions.find(extension => extension?.isActive) ?? extensions.find(extension => extension !== undefined);
}

export class TypeScriptConnection implements ContentMapperVirtualFilesProvider, vscode.Disposable {
    private readonly serverInitializedEmitter = new vscode.EventEmitter<void>();
    private apiPromise: Promise<{ api: API<true>; ast: APIModules["typescript/ast"]; }> | undefined;
    private serverListener: vscode.Disposable | undefined;
    private serverExtension: vscode.Extension<ExtensionAPI> | undefined;
    private sdk: TypeScriptSDK | undefined;
    private disposed = false;

    constructor(private readonly output: vscode.LogOutputChannel) {}

    readonly onDidInitializeLanguageServer = this.serverInitializedEmitter.event;

    async getAPI(): Promise<API<true>> {
        return (await this.getConnection()).api;
    }

    private async getConnection(): Promise<{ api: API<true>; ast: APIModules["typescript/ast"]; }> {
        if (this.disposed) {
            throw new Error("The content mapper inspector has been disposed.");
        }
        if (!this.apiPromise) {
            const promise = this.connect();
            this.apiPromise = promise;
            // Clear failed attempts so later calls retry, unless a server restart already replaced this promise.
            void promise.catch(() => {
                if (this.apiPromise === promise) {
                    this.apiPromise = undefined;
                }
            });
        }
        return this.apiPromise;
    }

    async getContentMapperVirtualFiles(uri: vscode.Uri) {
        const { api, ast } = await this.getConnection();
        return collectMappedOutputs(api, uri.toString(), ast);
    }

    async isContentMapped(uri: vscode.Uri): Promise<boolean> {
        return isContentMapped(await this.getAPI(), uri.toString());
    }

    dispose(): void {
        this.disposed = true;
        this.serverListener?.dispose();
        this.serverListener = undefined;
        this.serverExtension = undefined;
        this.sdk = undefined;
        this.serverInitializedEmitter.dispose();
        this.invalidate();
    }

    private async connect(): Promise<{ api: API<true>; ast: APIModules["typescript/ast"]; }> {
        const extension = getTypeScriptExtension();
        if (!extension?.isActive) {
            throw new Error("The TypeScript 7 extension is not running.");
        }

        const extensionAPI = extension.exports;
        if (!isTypeScriptExtensionAPI(extensionAPI)) {
            throw new Error("The running TypeScript 7 extension does not expose its API connection.");
        }
        if (!this.serverListener || this.serverExtension !== extension) {
            this.serverListener?.dispose();
            this.serverExtension = extension;
            this.sdk = undefined;
            // onLanguageServerInitialized invokes the listener synchronously if a server is already running;
            // only treat later invocations as server restarts.
            let registering = true;
            this.serverListener = extensionAPI.onLanguageServerInitialized(sdk => {
                this.sdk = sdk;
                if (!registering) {
                    this.invalidate();
                    this.serverInitializedEmitter.fire();
                }
            });
            registering = false;
        }

        const sdk = this.sdk;
        if (!sdk) {
            throw new Error("The TypeScript language server has not initialized a version-matched SDK.");
        }

        // The "typescript" package isn't shipped with this extension, so load modules from the server's SDK.
        // The server may restart or this connection may be disposed during any await, so check after each one.
        const module = await sdk.importModule("typescript/async");
        this.checkCurrentSDK(sdk);
        const ast = await sdk.importModule("typescript/ast");
        this.checkCurrentSDK(sdk);
        const pipe = await sdk.initializeAPIConnection();
        this.checkCurrentSDK(sdk);
        const api = await module.API.fromLSPConnection({ pipe });
        if (this.disposed || sdk !== this.sdk) {
            await api.close();
            this.checkCurrentSDK(sdk);
        }
        this.output.info(`Connected to the TypeScript ${sdk.version} API provided by the TypeScript 7 extension.`);
        return { api, ast };
    }

    private checkCurrentSDK(sdk: TypeScriptSDK): void {
        if (this.disposed) {
            throw new Error("The content mapper inspector has been disposed.");
        }
        if (sdk !== this.sdk) {
            throw new Error("The TypeScript language server changed while connecting to its API.");
        }
    }

    private invalidate(): void {
        const previous = this.apiPromise;
        this.apiPromise = undefined;
        if (previous) {
            void previous.then(({ api }) => api.close()).catch(error => {
                this.output.debug(`Error closing the previous TypeScript API connection: ${String(error)}`);
            });
        }
    }
}

function isTypeScriptExtensionAPI(value: unknown): value is ExtensionAPI {
    if (!value || typeof value !== "object") {
        return false;
    }
    const candidate = value as Partial<ExtensionAPI>;
    return typeof candidate.onLanguageServerInitialized === "function";
}

