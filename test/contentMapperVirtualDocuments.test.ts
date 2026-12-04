import assert from "node:assert/strict";
import test from "node:test";

import * as vscode from "vscode";
import {
    type ContentMapperVirtualFilesProvider,
    registerContentMapperVirtualDocumentProvider,
    showVirtualDocumentsCommand,
} from "../src/contentMapperVirtualDocuments.js";
import { ScriptKind, SpanMap, SpanMapFeature, SpanMapKind } from "typescript/ast";
import * as ast from "typescript/ast";
import { toRootedFilePath } from "typescript/path";
import type { MappedOutput } from "../src/mappedOutputs.js";
import { textLineStarts } from "../src/textRanges.js";
import { mockVscode, window as mockWindow } from "./vscodeMock.js";
import { createLog } from "./log.js";

test.beforeEach(() => mockVscode.reset());

test("restores a virtual URI through the backend", async t => {
    const backend = new FakeBackend();
    const sourceUri = vscode.Uri.file("/workspace/component.vue");
    const virtualUri = virtualUriFor(sourceUri);
    backend.requests.push(Promise.resolve([output("restored", "one")]));
    const disposable = registerProvider(backend);
    t.after(() => disposable.dispose());

    assert.equal(Buffer.from(await mockVscode.fileSystemProvider.readFile(virtualUri)).toString(), "restored");
    assert.deepEqual(backend.requestedUris, [sourceUri.toString()]);
    const tree = mockVscode.treeProviders.get("typescript.contentMapperInspector.diagnosticDirectives");
    assert.deepEqual(tree.getChildren(), []);
});

test("inspects API segments using endpoint ranges, feature masks, and zero-length spans", async t => {
    const backend = new FakeBackend();
    const sourceUri = vscode.Uri.file("/workspace/component.vue");
    const virtualUri = virtualUriFor(sourceUri);
    const mapped = {
        ...output("01234567890123456789", "one"),
        spanMap: new SpanMap([
            { virtualStart: 3, virtualEnd: 7, originalStart: 10, originalEnd: 14, kind: SpanMapKind.Verbatim },
            { virtualStart: 7, virtualEnd: 10, originalStart: 20, originalEnd: 23, kind: SpanMapKind.Atom, features: SpanMapFeature.Hover },
            { virtualStart: 10, virtualEnd: 10, originalStart: 25, originalEnd: 28, kind: SpanMapKind.Alias, features: SpanMapFeature.None },
            { virtualStart: 12, virtualEnd: 15, originalStart: 30, originalEnd: 30, kind: SpanMapKind.Alias, features: SpanMapFeature.Hover },
        ]),
    };
    backend.requests.push(Promise.resolve([mapped]));
    const disposable = registerProvider(backend);
    t.after(() => disposable.dispose());
    await mockVscode.fileSystemProvider.readFile(virtualUri);
    const source = sourceEditor(sourceUri, "0123456789012345678901234567890123456789");
    const virtual = sourceEditor(virtualUri, mapped.text);
    mockWindow.visibleTextEditors = [source, virtual];

    await select(source, 10);
    assert.deepEqual(decoratedRanges(source), [[10, 14]]);
    assert.deepEqual(decoratedRanges(virtual), [[3, 7]]);
    // Unselected mappings are dimmed, skipping empty sides.
    assert.deepEqual(decoratedRanges(source, "dashed"), [[20, 23], [25, 28]]);
    assert.deepEqual(decoratedRanges(virtual, "dashed"), [[7, 10], [12, 15]]);
    let hover = await hoverAt(3);
    assert.deepEqual([hover?.range?.start.character, hover?.range?.end.character], [3, 7]);
    assert.match(hoverText(hover), /Verbatim/);
    assert.match(hoverText(hover), /CodeLens/);

    // End offsets are exclusive for non-empty spans.
    await select(source, 14);
    assert.deepEqual(decoratedRanges(source), []);
    assert.deepEqual(decoratedRanges(virtual), []);
    assert.deepEqual(decoratedRanges(virtual, "dashed"), [[3, 7], [7, 10], [12, 15]]);

    mockVscode.configuration.set("typescript.contentMapperInspector.highlightAllMappings", false);
    mockVscode.fireConfiguration("typescript.contentMapperInspector.highlightAllMappings");
    await tick();
    assert.deepEqual(decoratedRanges(source, "dashed"), []);
    assert.deepEqual(decoratedRanges(virtual, "dashed"), []);
    assert.equal(await hoverAt(6), undefined);

    await select(virtual, 7);
    assert.deepEqual(decoratedRanges(source), [[20, 23]]);
    assert.deepEqual(decoratedRanges(virtual), [[7, 10]]);
    hover = await hoverAt(9);
    assert.deepEqual([hover?.range?.start.character, hover?.range?.end.character], [7, 10]);
    assert.match(hoverText(hover), new RegExp(`Atom \\(${SpanMapKind.Atom}\\)`));
    assert.match(hoverText(hover), new RegExp(`Features \\(${SpanMapFeature.Hover}\\):\n\n- Hover \\(${SpanMapFeature.Hover}\\)$`));
    assert.doesNotMatch(hoverText(hover), /CodeLens|Signature Help/);

    // Zero-length virtual span: highlights the non-empty source range and still hovers at offset 10.
    await select(virtual, 10);
    assert.deepEqual(decoratedRanges(source), [[25, 28]]);
    assert.deepEqual(decoratedRanges(virtual), []);
    hover = await hoverAt(10);
    assert.equal(hover?.range?.isEmpty, true);
    assert.match(hoverText(hover), /Alias/);
    assert.match(hoverText(hover), /Features \(0\): None/);
    assert.equal(await hoverAt(11), undefined);

    // Zero-length source span: highlights only the virtual range.
    await select(source, 30);
    assert.deepEqual(decoratedRanges(source), []);
    assert.deepEqual(decoratedRanges(virtual), [[12, 15]]);
    hover = await hoverAt(14);
    assert.deepEqual([hover?.range?.start.character, hover?.range?.end.character], [12, 15]);
    assert.equal(await hoverAt(15), undefined);

    // The source is split into a second editor group; the active split decorates both copies.
    const split = sourceEditor(sourceUri, source.document.getText());
    mockWindow.visibleTextEditors = [source, virtual, split];
    await select(split, 20);
    assert.deepEqual(decoratedRanges(split), [[20, 23]]);
    assert.deepEqual(decoratedRanges(source), [[20, 23]]);
    assert.deepEqual(decoratedRanges(virtual), [[7, 10]]);

    async function select(editor: ReturnType<typeof sourceEditor>, offset: number) {
        editor.selection.active = new vscode.Position(0, offset);
        if (mockWindow.activeTextEditor === editor) {
            mockVscode.fireSelection(editor);
        }
        else {
            backend.requests.push(Promise.resolve([mapped]));
            mockVscode.fireActiveEditor(editor);
        }
        await tick();
        await tick();
    }

    async function hoverAt(offset: number) {
        const provider = mockVscode.hoverProvider;
        assert.ok(provider?.provideHover);
        return provider.provideHover(virtual.document, new vscode.Position(0, offset), {
            isCancellationRequested: false,
            onCancellationRequested: new vscode.EventEmitter<void>().event,
        });
    }
});

test("opens canonical and supplemental documents beside the source and focuses the canonical output", async t => {
    const backend = new FakeBackend();
    const sourceUri = vscode.Uri.file("/workspace/component.vue");
    const canonical = output("export {}", "one");
    const supplemental = {
        ...output("declare const value: string", "two"),
        key: "1",
        fileName: toRootedFilePath("/workspace/component.vue.0.ts", undefined),
    };
    backend.requests.push(Promise.resolve([canonical, supplemental]));
    mockVscode.setActiveEditor({ ...sourceEditor(sourceUri), viewColumn: 1 });
    const opened: string[] = [];
    const shown: vscode.TextDocumentShowOptions[] = [];
    const languages: string[] = [];
    t.mock.method(vscode.workspace, "openTextDocument", async (uri: vscode.Uri) => {
        opened.push(uri.toString());
        return { uri };
    });
    t.mock.method(vscode.languages, "setTextDocumentLanguage", async (document: vscode.TextDocument, language: string) => {
        languages.push(language);
        return document;
    });
    t.mock.method(vscode.window, "showTextDocument", async (_document: vscode.TextDocument, options: vscode.TextDocumentShowOptions) => {
        shown.push(options);
    });
    const disposable = registerProvider(backend);
    t.after(() => disposable.dispose());

    await mockVscode.runCommand(showVirtualDocumentsCommand);

    assert.equal(opened.length, 2);
    assert.equal(new URLSearchParams(vscode.Uri.parse(opened[0]!).query).get("output"), "1");
    assert.equal(new URLSearchParams(vscode.Uri.parse(opened[1]!).query).get("output"), "0");
    assert.ok(opened.every(uri => vscode.Uri.parse(uri).scheme === "typescript-content-mapper-inspector"));
    assert.deepEqual(languages, ["typescript", "typescript"]);
    assert.deepEqual(shown, [
        { preview: false, preserveFocus: true, viewColumn: 2 },
        { preview: false, preserveFocus: false, viewColumn: 2 },
    ]);
});

test("uses the output SDK enums for language, extension, mapping colors and hover", async t => {
    const sdkAst = {
        ...ast,
        ScriptKind: { ...ast.ScriptKind },
        SpanMapKind: { ...ast.SpanMapKind },
        SpanMapFeature: { ...ast.SpanMapFeature },
    };
    // Change enum values so the test fails if the code uses values other than the SDK's.
    Object.defineProperty(sdkAst.ScriptKind, "JS", { value: 10 });
    Object.defineProperty(sdkAst.SpanMapKind, "Verbatim", { value: 10 });
    Object.defineProperty(sdkAst.SpanMapFeature, "Hover", { value: 1 << 20 });
    const mapped: MappedOutput = {
        ...output("abcdef", "abcdef"),
        ast: sdkAst,
        fileName: toRootedFilePath("/workspace/component.vue", undefined),
        scriptKind: sdkAst.ScriptKind.JS,
        spanMap: new SpanMap([{
            virtualStart: 1, virtualEnd: 3, originalStart: 2, originalEnd: 4,
            kind: sdkAst.SpanMapKind.Verbatim, features: sdkAst.SpanMapFeature.Hover,
        }]),
    };
    const backend = new FakeBackend();
    backend.requests.push(Promise.resolve([mapped]));
    const sourceUri = vscode.Uri.file("/workspace/component.vue");
    const source = sourceEditor(sourceUri, "abcdef");
    mockVscode.setActiveEditor(source);
    let openedUri: vscode.Uri | undefined;
    let language: string | undefined;
    t.mock.method(vscode.workspace, "openTextDocument", async (uri: vscode.Uri) => {
        openedUri = uri;
        return { uri };
    });
    t.mock.method(vscode.languages, "setTextDocumentLanguage", async (document: vscode.TextDocument, id: string) => {
        language = id;
        return document;
    });
    t.mock.method(vscode.window, "showTextDocument", async () => {});
    const disposable = registerProvider(backend);
    t.after(() => disposable.dispose());
    await mockVscode.runCommand(showVirtualDocumentsCommand);

    assert.ok(openedUri);
    assert.equal(openedUri.path, "/component.vue.js");
    assert.equal(language, "javascript");
    const virtual = sourceEditor(openedUri, mapped.text);
    mockWindow.visibleTextEditors = [source, virtual];
    mockVscode.setActiveEditor(virtual);
    virtual.selection.active = new vscode.Position(0, 1);
    mockVscode.fireSelection(virtual);
    await tick();

    assert.deepEqual(decoratedRanges(source), [[2, 4]]);
    assert.deepEqual(decoratedRanges(virtual), [[1, 3]]);
    const hover = await mockVscode.hoverProvider!.provideHover!(virtual.document, new vscode.Position(0, 1), {
        isCancellationRequested: false,
        onCancellationRequested: new vscode.EventEmitter<void>().event,
    });
    assert.match(hoverText(hover), /Span kind: Verbatim \(10\)/);
    assert.match(hoverText(hover), /- Hover \(1048576\)/);
});

test("ignores an older overlapping refresh response", async t => {
    const backend = new FakeBackend();
    const sourceUri = vscode.Uri.file("/workspace/component.vue");
    const virtualUri = virtualUriFor(sourceUri);
    backend.requests.push(Promise.resolve([output("initial", "one")]));
    const disposable = registerProvider(backend);
    t.after(() => disposable.dispose());
    await mockVscode.fileSystemProvider.readFile(virtualUri);

    const first = deferred<readonly MappedOutput[]>();
    const second = deferred<readonly MappedOutput[]>();
    backend.requests.push(first.promise, second.promise);
    const editor = sourceEditor(sourceUri);
    mockVscode.fireActiveEditor(editor);
    mockVscode.fireActiveEditor(editor);
    second.resolve([output("newest", "three")]);
    await second.promise;
    await tick();
    first.resolve([output("stale", "two")]);
    await first.promise;
    await tick();

    assert.equal(Buffer.from(await mockVscode.fileSystemProvider.readFile(virtualUri)).toString(), "newest");
});

test("purges virtual files when the source is deleted", async t => {
    const backend = new FakeBackend();
    const sourceUri = vscode.Uri.file("/workspace/component.vue");
    const virtualUri = virtualUriFor(sourceUri);
    backend.requests.push(Promise.resolve([output("initial", "one")]));
    const disposable = registerProvider(backend);
    t.after(() => disposable.dispose());
    await mockVscode.fileSystemProvider.readFile(virtualUri);

    mockVscode.fireDelete(sourceUri);

    assert.deepEqual(
        mockVscode.fileChanges.map(change => [change.type, change.uri.toString()]),
        [[vscode.FileChangeType.Deleted, virtualUri.toString()]],
    );
});

test("purges stale outputs when the command finds no mapped files", async t => {
    const backend = new FakeBackend();
    const sourceUri = vscode.Uri.file("/workspace/component.vue");
    const virtualUri = virtualUriFor(sourceUri);
    backend.requests.push(
        Promise.resolve([output("initial", "one")]),
        Promise.resolve([]),
    );
    const disposable = registerProvider(backend);
    t.after(() => disposable.dispose());
    await mockVscode.fileSystemProvider.readFile(virtualUri);
    mockVscode.setActiveEditor(sourceEditor(sourceUri));

    await mockVscode.runCommand(showVirtualDocumentsCommand);

    assert.deepEqual(
        mockVscode.fileChanges.map(change => [change.type, change.uri.toString()]),
        [[vscode.FileChangeType.Deleted, virtualUri.toString()]],
    );
});

test("evicts cached outputs after the last virtual document closes", async t => {
    const backend = new FakeBackend();
    const sourceUri = vscode.Uri.file("/workspace/component.vue");
    const virtualUri = virtualUriFor(sourceUri);
    backend.requests.push(
        Promise.resolve([output("initial", "one")]),
        Promise.resolve([output("reloaded", "two")]),
    );
    const disposable = registerProvider(backend);
    t.after(() => disposable.dispose());
    const document = { uri: virtualUri };
    mockVscode.setTextDocuments(document);
    await mockVscode.fileSystemProvider.readFile(virtualUri);

    mockVscode.setTextDocuments();
    mockVscode.fireClose(document);
    await tick();

    assert.equal(Buffer.from(await mockVscode.fileSystemProvider.readFile(virtualUri)).toString(), "reloaded");
    assert.equal(backend.requestedUris.length, 2);
});

test("does not reload unchanged outputs from a fresh API snapshot", async t => {
    const backend = new FakeBackend();
    const sourceUri = vscode.Uri.file("/workspace/component.vue");
    const virtualUri = virtualUriFor(sourceUri);
    backend.requests.push(
        Promise.resolve([output("initial", "one")]),
        Promise.resolve([output("initial", "one")]),
    );
    const disposable = registerProvider(backend);
    t.after(() => disposable.dispose());
    await mockVscode.fileSystemProvider.readFile(virtualUri);
    const before = await mockVscode.fileSystemProvider.stat(virtualUri);
    mockVscode.fireActiveEditor(sourceEditor(sourceUri));
    await tick();

    assert.deepEqual(mockVscode.fileChanges, []);
    assert.equal((await mockVscode.fileSystemProvider.stat(virtualUri)).mtime, before.mtime);
});

test("refreshes same-text outputs when mapping metadata changes", async t => {
    const backend = new FakeBackend();
    const sourceUri = vscode.Uri.file("/workspace/component.vue");
    const virtualUri = virtualUriFor(sourceUri);
    backend.requests.push(
        Promise.resolve([output("unchanged text", "one")]),
        Promise.resolve([output("unchanged text", "two")]),
    );
    const disposable = registerProvider(backend);
    t.after(() => disposable.dispose());
    await mockVscode.fileSystemProvider.readFile(virtualUri);
    const before = await mockVscode.fileSystemProvider.stat(virtualUri);
    mockVscode.fireActiveEditor(sourceEditor(sourceUri));
    await tick();

    assert.deepEqual(
        mockVscode.fileChanges.map(change => [change.type, change.uri.toString()]),
        [[vscode.FileChangeType.Changed, virtualUri.toString()]],
    );
    assert.ok((await mockVscode.fileSystemProvider.stat(virtualUri)).mtime > before.mtime);
});

test("purges inspected sources when their containing directory is renamed", async t => {
    const backend = new FakeBackend();
    const sourceUri = vscode.Uri.file("/workspace/components/component.vue");
    const virtualUri = virtualUriFor(sourceUri);
    backend.requests.push(Promise.resolve([output("initial", "one")]));
    const disposable = registerProvider(backend);
    t.after(() => disposable.dispose());
    await mockVscode.fileSystemProvider.readFile(virtualUri);

    mockVscode.fireRename(vscode.Uri.file("/workspace/components"), vscode.Uri.file("/workspace/renamed"));

    assert.deepEqual(
        mockVscode.fileChanges.map(change => [change.type, change.uri.toString()]),
        [[vscode.FileChangeType.Deleted, virtualUri.toString()]],
    );
});

test("does not resurrect a deleted source when an in-flight refresh finishes", async t => {
    const backend = new FakeBackend();
    const sourceUri = vscode.Uri.file("/workspace/component.vue");
    const virtualUri = virtualUriFor(sourceUri);
    const pending = deferred<readonly MappedOutput[]>();
    backend.requests.push(Promise.resolve([output("initial", "one")]), pending.promise);
    const disposable = registerProvider(backend);
    t.after(() => disposable.dispose());
    await mockVscode.fileSystemProvider.readFile(virtualUri);
    mockVscode.fireActiveEditor(sourceEditor(sourceUri));
    mockVscode.fireDelete(sourceUri);
    pending.resolve([output("stale", "two")]);
    await tick();

    assert.deepEqual(
        mockVscode.fileChanges.map(change => [change.type, change.uri.toString()]),
        [[vscode.FileChangeType.Deleted, virtualUri.toString()]],
    );
});

test("treats mapped source editors and their virtual documents as content-mapped", async t => {
    const backend = new FakeBackend();
    const sourceUri = vscode.Uri.file("/workspace/component.vue");
    mockVscode.setActiveEditor(sourceEditor(sourceUri));
    const disposable = registerProvider(backend);
    t.after(() => disposable.dispose());
    await tick();

    assert.equal(mockVscode.contexts.get("typescript.contentMapperInspector.activeEditorIsContentMapped"), true);
    mockVscode.fireActiveEditor(sourceEditor(virtualUriFor(sourceUri)));
    await tick();
    assert.equal(mockVscode.contexts.get("typescript.contentMapperInspector.activeEditorIsContentMapped"), true);
    mockVscode.fireActiveEditor(sourceEditor(vscode.Uri.parse("untitled:Untitled-1")));
    await tick();
    assert.equal(mockVscode.contexts.get("typescript.contentMapperInspector.activeEditorIsContentMapped"), false);
});

for (const initiallyMapped of [true, false]) {
    test(`diagnostics update active source eligibility from ${initiallyMapped} to ${!initiallyMapped} without cached outputs`, async t => {
        const backend = new FakeBackend();
        const sourceUri = vscode.Uri.file("/workspace/component.vue");
        const context = "typescript.contentMapperInspector.activeEditorIsContentMapped";
        backend.isMapped = initiallyMapped;
        mockVscode.setActiveEditor(sourceEditor(sourceUri));
        const disposable = registerProvider(backend);
        t.after(() => disposable.dispose());
        await tick();
        assert.equal(mockVscode.contexts.get(context), initiallyMapped);

        t.mock.timers.enable({ apis: ["setTimeout"] });
        backend.isMapped = !initiallyMapped;
        mockVscode.fireDiagnostics(vscode.Uri.file("/workspace/other.vue"));
        t.mock.timers.tick(100);
        await Promise.resolve();
        assert.deepEqual(backend.eligibilityUris, [sourceUri.toString()]);
        assert.equal(mockVscode.contexts.get(context), initiallyMapped);

        mockVscode.fireDiagnostics(vscode.Uri.parse(sourceUri.toString()));
        mockVscode.fireDiagnostics(vscode.Uri.parse(sourceUri.toString()));
        t.mock.timers.tick(100);
        await Promise.resolve();

        assert.equal(mockVscode.contexts.get(context), !initiallyMapped);
        assert.deepEqual(backend.eligibilityUris, [sourceUri.toString(), sourceUri.toString()]);
        assert.deepEqual(backend.requestedUris, []);
    });
}

class FakeBackend implements ContentMapperVirtualFilesProvider {
    readonly initialized = new vscode.EventEmitter<void>();
    readonly onDidInitializeLanguageServer = this.initialized.event;
    readonly requests: Promise<readonly MappedOutput[]>[] = [];
    readonly requestedUris: string[] = [];
    readonly eligibilityUris: string[] = [];
    isMapped = true;

    getContentMapperVirtualFiles(uri: vscode.Uri): Promise<readonly MappedOutput[]> {
        this.requestedUris.push(uri.toString());
        const request = this.requests.shift();
        assert.ok(request, "Unexpected backend request");
        return request;
    }

    async isContentMapped(uri: vscode.Uri): Promise<boolean> {
        this.eligibilityUris.push(uri.toString());
        return this.isMapped;
    }
}

function registerProvider(backend: FakeBackend): vscode.Disposable {
    return registerContentMapperVirtualDocumentProvider(backend, createLog());
}

function output(text: string, originalText: string): MappedOutput {
    return {
        key: "0",
        ast,
        fileName: toRootedFilePath("/workspace/component.vue.ts", undefined),
        text,
        originalText,
        scriptKind: ScriptKind.TS,
        spanMap: new SpanMap([]),
        diagnosticDirectives: [],
        originalLineStarts: textLineStarts(originalText),
        virtualLineStarts: textLineStarts(text),
    };
}

function virtualUriFor(sourceUri: vscode.Uri): vscode.Uri {
    return vscode.Uri.from({
        scheme: "typescript-content-mapper-inspector",
        path: "/component.vue.ts",
        query: new URLSearchParams({
            source: sourceUri.toString(),
            output: "0",
        }).toString(),
    });
}

function sourceEditor(uri: vscode.Uri, text = "") {
    const decorations = new Map<vscode.TextEditorDecorationType, readonly vscode.Range[]>();
    return {
        document: textDocument(uri, text),
        decorations,
        selection: { active: new vscode.Position(0, 0) },
        setDecorations(decoration: vscode.TextEditorDecorationType, ranges: readonly vscode.Range[]) {
            decorations.set(decoration, ranges);
        },
    };
}

function textDocument(uri: vscode.Uri, text: string): vscode.TextDocument {
    const range = new vscode.Range(new vscode.Position(0, 0), new vscode.Position(0, text.length));
    return {
        uri,
        fileName: uri.fsPath,
        isUntitled: uri.scheme === "untitled",
        languageId: "typescript",
        version: 1,
        encoding: "utf8",
        isDirty: false,
        isClosed: false,
        eol: vscode.EndOfLine.LF,
        lineCount: 1,
        async save() { return true; },
        lineAt() {
            return {
                lineNumber: 0, text, range, rangeIncludingLineBreak: range,
                firstNonWhitespaceCharacterIndex: 0, isEmptyOrWhitespace: text.trim() === "",
            };
        },
        offsetAt(position) { return position.character; },
        positionAt(offset) { return new vscode.Position(0, Math.min(Math.max(offset, 0), text.length)); },
        getText(selection) { return selection ? text.slice(selection.start.character, selection.end.character) : text; },
        getWordRangeAtPosition() { return undefined; },
        validateRange(selection) { return selection; },
        validatePosition(position) { return position; },
    };
}

function decoratedRanges(editor: ReturnType<typeof sourceEditor>, style: "solid" | "dashed" = "solid") {
    return [...editor.decorations]
        .filter(([decoration]) => (decoration as unknown as { options: vscode.DecorationRenderOptions; }).options.border?.startsWith(`1px ${style}`))
        .flatMap(([, ranges]) => ranges.map(range => [range.start.character, range.end.character]));
}

function hoverText(hover: vscode.Hover | null | undefined): string {
    const contents = hover?.contents[0];
    assert.ok(contents && typeof contents === "object" && "value" in contents);
    return contents.value;
}

function deferred<T>(): { promise: Promise<T>; resolve(value: T): void; } {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>(r => resolve = r);
    return { promise, resolve };
}

function tick(): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, 0));
}
