import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import * as vscode from "vscode";

import * as asyncModule from "typescript/async";
import * as astModule from "typescript/ast";
import type { API } from "typescript/async";
import type { APIModules, TypeScriptSDK } from "typescript/vscode";
import { createSourceFile, createToken } from "typescript/ast/factory";
import { CaseSensitivity, pathKey, toRootedFilePath } from "typescript/path";
import { TypeScriptConnection } from "../src/typeScriptConnection.js";
import { createLog } from "./log.js";
import { mockVscode } from "./vscodeMock.js";
import { createAPIMock } from "./apiMock.js";

test.beforeEach(() => mockVscode.reset());

for (const extensionId of ["typescriptteam.vscode-typescript", "typescriptteam.native-preview"]) {
    test(`connects to the TypeScript 7 extension using ${extensionId}`, async t => {
        const { connection, sdk } = setup(t, true, extensionId);

        assert.equal(await connection.getAPI(), sdk.api);
        assert.deepEqual(mockVscode.queriedExtensionIds, [
            "typescriptteam.vscode-typescript", "typescriptteam.native-preview",
        ]);
    });
}

test("prefers the new extension ID when both extensions are active", async t => {
    const current = setup(t);
    const legacy = setup(t, true, "typescriptteam.native-preview");

    assert.equal(await current.connection.getAPI(), current.sdk.api);
    assert.deepEqual(legacy.sdk.imports, []);
});

test("uses the active legacy extension when the new extension is inactive", async t => {
    const current = setup(t);
    current.extension.isActive = false;
    const legacy = setup(t, true, "typescriptteam.native-preview");

    assert.equal(await current.connection.getAPI(), legacy.sdk.api);
    assert.deepEqual(current.sdk.imports, []);
});

test("reports that TypeScript 7 is unavailable when neither extension is installed", async t => {
    const { connection } = setup(t);
    mockVscode.typeScriptExtensions.clear();

    await assert.rejects(connection.getAPI(), /The TypeScript 7 extension is not running/);
});

test("imports the selected SDK's API and opens its matching pipe once", async t => {
    const { connection, sdk } = setup(t);
    const api = createAPIMock(t);
    sdk.connect = async () => api;
    mockVscode.configuration.set("js/ts.tsdk.path", "/unrelated-sdk");

    const [first, second] = await Promise.all([connection.getAPI(), connection.getAPI()]);

    assert.equal(first, api);
    assert.equal(second, api);
    assert.deepEqual(sdk.imports, ["typescript/async", "typescript/ast"]);
    assert.deepEqual(sdk.pipes, ["selected-pipe"]);
    assert.equal(await connection.isContentMapped(vscode.Uri.file("/component.vue")), false);
    assert.deepEqual(await connection.getContentMapperVirtualFiles(vscode.Uri.file("/component.vue")), []);
    assert.equal(api.snapshotsDisposed, 2);
});

test("does not activate or connect to an inactive TypeScript 7 extension", async t => {
    const { connection, sdk, extension } = setup(t);
    extension.isActive = false;

    await assert.rejects(connection.getAPI(), /not running/);
    assert.deepEqual(sdk.imports, []);
});

test("connects when initialization occurs after listener registration", async t => {
    const { connection, sdk, initialize } = setup(t, false);
    await assert.rejects(connection.getAPI(), /has not initialized/);
    let restarts = 0;
    connection.onDidInitializeLanguageServer(() => restarts++);

    initialize(sdk);
    const api = await connection.getAPI();

    assert.equal(api, sdk.api);
    assert.equal(restarts, 1);
    assert.deepEqual(sdk.imports, ["typescript/async", "typescript/ast"]);
});

test("reconnects with the replacement SDK's module and pipe after a restart", async t => {
    const { connection, sdk, initialize } = setup(t);
    let restarts = 0;
    connection.onDidInitializeLanguageServer(() => restarts++);
    assert.equal(await connection.getAPI(), sdk.api);
    assert.equal(restarts, 0);

    const replacement = new FakeSDK("replacement", t);
    initialize(replacement);

    assert.equal(await connection.getAPI(), replacement.api);
    assert.equal(sdk.api.closes, 1);
    assert.equal(restarts, 1);
    assert.deepEqual(sdk.pipes, ["selected-pipe"]);
    assert.deepEqual(replacement.imports, ["typescript/async", "typescript/ast"]);
    assert.deepEqual(replacement.pipes, ["replacement-pipe"]);
});

test("keeps each output paired with the AST module from its own SDK", async t => {
    const { connection, sdk, initialize } = setup(t);
    const filePath = toRootedFilePath("/component.vue", undefined);
    const file = {
        ...createSourceFile([], createToken(astModule.SyntaxKind.EndOfFile), "text", filePath, pathKey(filePath, CaseSensitivity.Sensitive)),
        originalText: "text",
        spanMap: new astModule.SpanMap([]),
        getLineStarts: () => [0],
    };
    sdk.ast = { ...astModule };
    sdk.connect = async () => createAPIMock(t, async () => file);
    const [first] = await connection.getContentMapperVirtualFiles(vscode.Uri.file("/component.vue"));
    assert.equal(first?.ast, sdk.ast);

    const replacement = new FakeSDK("replacement", t);
    replacement.ast = { ...astModule };
    replacement.connect = async () => createAPIMock(t, async () => file);
    initialize(replacement);
    const [second] = await connection.getContentMapperVirtualFiles(vscode.Uri.file("/component.vue"));
    assert.equal(second?.ast, replacement.ast);
    assert.equal(first?.ast, sdk.ast);
});

test("does not reselect the client from configuration before the server actually restarts", async t => {
    const { connection, sdk } = setup(t);
    const first = await connection.getAPI();
    mockVscode.fireConfiguration("typescript.tsdk");

    assert.equal(await connection.getAPI(), first);
    assert.equal(sdk.api.closes, 0);
    assert.equal(sdk.imports.length, 2);
});

test("replaces the old extension's initialization listener when the new ID takes over", async t => {
    const legacy = setup(t, true, "typescriptteam.native-preview");
    assert.equal(await legacy.connection.getAPI(), legacy.sdk.api);
    // Install the new extension, then restart the legacy server. The connection should switch to the
    // new extension and ignore later legacy restarts.
    const current = setup(t);
    legacy.initialize(new FakeSDK("old-restart", t));
    const replacement = await legacy.connection.getAPI();

    assert.equal(replacement, current.sdk.api);
    assert.equal(legacy.sdk.api.closes, 1);
    legacy.initialize(new FakeSDK("ignored-old-restart", t));
    assert.equal(await legacy.connection.getAPI(), replacement);
    assert.equal(current.sdk.pipes.length, 1);
});

test("retries a failed API connection", async t => {
    const { connection, sdk } = setup(t);
    sdk.connect = async () => { throw new Error("Connection failed"); };
    await assert.rejects(connection.getAPI(), /Connection failed/);
    sdk.connect = async () => sdk.api;

    assert.equal(await connection.getAPI(), sdk.api);
    assert.equal(sdk.pipes.length, 2);
});

test("an older connection failure does not discard a replacement connection", async t => {
    const { connection, sdk, initialize } = setup(t);
    const pending = deferred<API<true>>();
    const started = deferred<void>();
    sdk.connect = () => {
        started.resolve();
        return pending.promise;
    };
    const failed = assert.rejects(connection.getAPI(), /Old connection failed/);
    await started.promise;
    const replacement = new FakeSDK("replacement", t);
    initialize(replacement);
    assert.equal(await connection.getAPI(), replacement.api);

    pending.reject(new Error("Old connection failed"));
    await failed;

    assert.equal(await connection.getAPI(), replacement.api);
    assert.equal(replacement.pipes.length, 1);
});

test("does not open an obsolete SDK's pipe when the server restarts during module loading", async t => {
    const { connection, sdk, initialize } = setup(t);
    const pending = deferred<APIModules["typescript/async"]>();
    sdk.moduleRequest = pending.promise;
    const failed = assert.rejects(connection.getAPI(), /server changed/);
    const replacement = new FakeSDK("replacement", t);
    initialize(replacement);
    pending.resolve(sdk.module);
    await failed;

    assert.deepEqual(sdk.pipes, []);
    assert.equal(await connection.getAPI(), replacement.api);
});

test("does not use a pipe returned after its SDK is replaced", async t => {
    const { connection, sdk, initialize } = setup(t);
    const pending = deferred<string>();
    const started = deferred<void>();
    t.mock.method(sdk, "initializeAPIConnection", () => {
        started.resolve();
        return pending.promise;
    });
    const failed = assert.rejects(connection.getAPI(), /server changed/);
    await started.promise;
    initialize(new FakeSDK("replacement", t));
    pending.resolve("old-pipe");
    await failed;

    assert.deepEqual(sdk.pipes, []);
});

test("does not open a pipe if the SDK changes while loading AST enums", async t => {
    const { connection, sdk, initialize } = setup(t);
    const pending = deferred<APIModules["typescript/ast"]>();
    const started = deferred<void>();
    sdk.astRequest = pending.promise;
    t.mock.method(sdk, "importModule", (path: string) => {
        sdk.imports.push(path);
        if (path === "typescript/ast") {
            started.resolve();
            return pending.promise;
        }
        return Promise.resolve(sdk.module);
    });
    const failed = assert.rejects(connection.getAPI(), /server changed/);
    await started.promise;
    const replacement = new FakeSDK("replacement", t);
    initialize(replacement);
    pending.resolve(astModule);
    await failed;
    assert.deepEqual(sdk.pipes, []);
    assert.equal(await connection.getAPI(), replacement.api);
});

test("closes an obsolete API that finishes connecting after a restart", async t => {
    const { connection, sdk, initialize } = setup(t);
    const pending = deferred<API<true>>();
    const started = deferred<void>();
    sdk.connect = () => {
        started.resolve();
        return pending.promise;
    };
    const failed = assert.rejects(connection.getAPI(), /server changed/);
    await started.promise;
    const replacement = new FakeSDK("replacement", t);
    initialize(replacement);
    pending.resolve(sdk.api);
    await failed;

    assert.equal(sdk.api.closes, 1);
    assert.equal(await connection.getAPI(), replacement.api);
});

test("closes an API that finishes connecting after disposal", async t => {
    const { connection, sdk } = setup(t);
    const pending = deferred<API<true>>();
    const started = deferred<void>();
    sdk.connect = () => {
        started.resolve();
        return pending.promise;
    };
    const failed = assert.rejects(connection.getAPI(), /disposed/);
    await started.promise;
    connection.dispose();
    pending.resolve(sdk.api);
    await failed;

    assert.equal(sdk.api.closes, 1);
    await assert.rejects(connection.getAPI(), /disposed/);
});

test("reports missing matching API packages without falling back to another SDK", async t => {
    const { connection, sdk } = setup(t);
    t.mock.method(sdk, "importModule", async () => {
        throw new Error("The selected TypeScript server does not provide a matching JavaScript API package.");
    });

    await assert.rejects(connection.getAPI(), /does not provide a matching/);
    assert.deepEqual(sdk.pipes, []);
});

test("disposal closes the active API and unsubscribes from SDK initialization", async t => {
    const { connection, sdk, initialize } = setup(t);
    await connection.getAPI();
    connection.dispose();
    initialize(new FakeSDK("replacement", t));
    await Promise.resolve();

    assert.equal(sdk.api.closes, 1);
    await assert.rejects(connection.getAPI(), /disposed/);
});

function setup(t: TestContext, ready = true, extensionId = "typescriptteam.vscode-typescript") {
    const sdk = new FakeSDK("selected", t);
    let selected: TypeScriptSDK | undefined = ready ? sdk : undefined;
    const initialized = new vscode.EventEmitter<TypeScriptSDK>();
    const extension = {
        isActive: true,
        extensionPath: "/unused",
        exports: {
            registerContentMappers: () => new vscode.Disposable(() => {}),
            registerLspMiddleware: () => new vscode.Disposable(() => {}),
            onLanguageServerInitialized(listener: (sdk: TypeScriptSDK) => unknown) {
                const subscription = initialized.event(listener);
                if (selected) {
                    listener(selected);
                }
                return subscription;
            },
        },
    };
    mockVscode.typeScriptExtensions.set(extensionId, extension);
    const connection = new TypeScriptConnection(createLog());
    t.after(() => connection.dispose());
    return {
        connection, sdk, extension,
        initialize(next: TypeScriptSDK) {
            selected = next;
            initialized.fire(next);
        },
    };
}

class FakeSDK implements TypeScriptSDK {
    readonly packageJsonPath = undefined;
    readonly imports: string[] = [];
    readonly pipes: string[] = [];
    readonly api: ReturnType<typeof createAPIMock>;
    readonly module: APIModules["typescript/async"];
    moduleRequest: Promise<APIModules["typescript/async"]> | undefined;
    astRequest: Promise<APIModules["typescript/ast"]> | undefined;
    ast: APIModules["typescript/ast"] = astModule;
    connect = async (): Promise<API<true>> => this.api;

    constructor(readonly version: string, t: TestContext) {
        this.api = createAPIMock(t);
        const sdk = this;
        this.module = {
            ...asyncModule,
            API: class<FromLSP extends boolean = false> extends asyncModule.API<FromLSP> {
                static override fromLSPConnection(options: asyncModule.LSPConnectionOptions): Promise<API<true>> {
                    sdk.pipes.push(options.pipe);
                    return sdk.connect();
                }
            },
        };
    }

    importModule<K extends keyof APIModules>(exportPath: K): Promise<APIModules[K]>;
    importModule(exportPath: string): Promise<unknown>;
    async importModule(exportPath: string): Promise<unknown> {
        this.imports.push(exportPath);
        if (exportPath === "typescript/async") {
            return this.moduleRequest ?? this.module;
        }
        assert.equal(exportPath, "typescript/ast");
        return this.astRequest ?? this.ast;
    }

    async initializeAPIConnection(): Promise<string> {
        return `${this.version}-pipe`;
    }

    isCurrent(): boolean {
        return true;
    }
}

function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
}
