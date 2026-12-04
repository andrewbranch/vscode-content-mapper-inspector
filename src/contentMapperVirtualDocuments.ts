import * as path from "node:path";
import * as vscode from "vscode";
import type { SpanMapSegment } from "typescript/ast";

import { areMappedOutputsEqual, type AstEnums, type MappedOutput } from "./mappedOutputs.js";
import {
    type DiagnosticDirectiveNode,
    DiagnosticDirectivesView,
} from "./diagnosticDirectivesView.js";

const virtualDocumentScheme = "typescript-content-mapper-inspector";
const activeEditorIsContentMappedContext = "typescript.contentMapperInspector.activeEditorIsContentMapped";
const configurationSection = "typescript.contentMapperInspector";
const highlightAllMappingsSetting = "highlightAllMappings";
export const showVirtualDocumentsCommand = "typescript.contentMapperInspector.showVirtualDocuments";

export interface ContentMapperVirtualFilesProvider {
    readonly onDidInitializeLanguageServer: vscode.Event<void>;
    getContentMapperVirtualFiles(uri: vscode.Uri): Promise<readonly MappedOutput[]>;
    isContentMapped(uri: vscode.Uri): Promise<boolean>;
}

interface VirtualDocumentEntry {
    readonly sourceUri: vscode.Uri;
    output: MappedOutput;
    mtime: number;
}

export function registerContentMapperVirtualDocumentProvider(
    provider: ContentMapperVirtualFilesProvider,
    output: vscode.LogOutputChannel,
): vscode.Disposable {
    return new ContentMapperVirtualDocumentProvider(provider, output);
}

class ContentMapperVirtualDocumentProvider implements vscode.FileSystemProvider, vscode.Disposable {
    private readonly changeEmitter = new vscode.EventEmitter<vscode.FileChangeEvent[]>();
    private readonly entries = new Map<string, VirtualDocumentEntry>();
    private readonly sourceToVirtualUris = new Map<string, readonly vscode.Uri[]>();
    private readonly refreshTimers = new Map<string, NodeJS.Timeout>();
    private readonly evictionTimers = new Map<string, NodeJS.Timeout>();
    private inspectionTimer: NodeJS.Timeout | undefined;
    private activeEditorContextTimer: NodeJS.Timeout | undefined;
    private activeEditorContextVersion = 0;
    private lastContentMappedCheckError: string | undefined;
    // Verbatim (green), Atom (amber), Alias (blue), in the order used by mappingDecorationRanges.
    private readonly mappingColors = ["70, 180, 90", "230, 165, 35", "65, 145, 235"];
    private readonly mappingDecorations = this.mappingColors.map(rgb =>
        vscode.window.createTextEditorDecorationType({
            backgroundColor: `rgba(${rgb}, 0.18)`,
            border: `1px solid rgba(${rgb}, 0.85)`,
        })
    );
    private readonly dimMappingDecorations = this.mappingColors.map(rgb =>
        vscode.window.createTextEditorDecorationType({
            backgroundColor: `rgba(${rgb}, 0.1)`,
            border: `1px dashed rgba(${rgb}, 0.55)`,
        })
    );
    private readonly decoratedEditors = new Set<vscode.TextEditor>();
    private readonly highlightedMappings = new Map<string, { readonly mappings: readonly SpanMapSegment[]; readonly ast: AstEnums; }>();
    private readonly diagnosticDirectivesView: DiagnosticDirectivesView;
    private readonly disposables: vscode.Disposable[];

    readonly onDidChangeFile = this.changeEmitter.event;

    constructor(
        private readonly provider: ContentMapperVirtualFilesProvider,
        private readonly output: vscode.LogOutputChannel,
    ) {
        this.diagnosticDirectivesView = new DiagnosticDirectivesView(node => {
            void this.revealDiagnosticDirective(node).catch(error => {
                this.output.error(`Could not reveal diagnostic directive: ${String(error)}`);
                void vscode.window.showErrorMessage(vscode.l10n.t("Could not reveal diagnostic directive: {0}", errorMessage(error)));
            });
        });
        this.disposables = [
            this.changeEmitter,
            this.diagnosticDirectivesView,
            ...this.mappingDecorations,
            ...this.dimMappingDecorations,
            vscode.workspace.registerFileSystemProvider(virtualDocumentScheme, this, {
                isCaseSensitive: true,
                isReadonly: true,
            }),
            vscode.languages.registerHoverProvider(
                { scheme: virtualDocumentScheme },
                { provideHover: (document, position) => this.provideMappingHover(document, position) },
            ),
            vscode.commands.registerCommand(showVirtualDocumentsCommand, () => this.showActiveDocument()),
            vscode.workspace.onDidChangeTextDocument(event => {
                if (event.document.uri.scheme === virtualDocumentScheme) {
                    this.scheduleInspection();
                }
                else {
                    this.scheduleRefresh(event.document.uri);
                    if (event.document === vscode.window.activeTextEditor?.document) {
                        this.scheduleActiveEditorContextUpdate(event.document);
                    }
                }
            }),
            vscode.workspace.onDidSaveTextDocument(document => this.scheduleRefresh(document.uri)),
            vscode.workspace.onDidCloseTextDocument(document => {
                if (document.uri.scheme === virtualDocumentScheme) {
                    this.scheduleSourceEviction(document.uri);
                }
            }),
            vscode.workspace.onDidDeleteFiles(event => {
                for (const uri of event.files) {
                    this.purgeAffectedSources(uri);
                }
            }),
            vscode.workspace.onDidRenameFiles(event => {
                for (const { oldUri } of event.files) {
                    this.purgeAffectedSources(oldUri);
                }
            }),
            // New diagnostics usually mean the language server has rechecked the file, so its outputs may have changed.
            vscode.languages.onDidChangeDiagnostics(event => {
                const document = vscode.window.activeTextEditor?.document;
                for (const uri of event.uris) {
                    this.scheduleRefresh(uri);
                    if (document?.uri.toString() === uri.toString()) {
                        this.scheduleActiveEditorContextUpdate(document);
                    }
                }
            }),
            vscode.window.onDidChangeActiveTextEditor(editor => {
                this.updateActiveEditorContext(editor);
                const inspectedSource = this.showDiagnosticDirectivesForEditor(editor);
                if (inspectedSource) {
                    this.refreshSource(inspectedSource);
                }
                this.scheduleInspection();
            }),
            vscode.window.onDidChangeTextEditorSelection(event => {
                if (event.textEditor === vscode.window.activeTextEditor) {
                    this.scheduleInspection();
                }
            }),
            vscode.window.onDidChangeVisibleTextEditors(() => this.scheduleInspection()),
            vscode.workspace.onDidChangeConfiguration(event => {
                if (event.affectsConfiguration(`${configurationSection}.${highlightAllMappingsSetting}`)) {
                    this.scheduleInspection();
                }
            }),
            provider.onDidInitializeLanguageServer(() => {
                this.refreshServerState();
            }),
        ];
        this.updateActiveEditorContext(vscode.window.activeTextEditor);
    }

    watch(): vscode.Disposable {
        return new vscode.Disposable(() => {});
    }

    async stat(uri: vscode.Uri): Promise<vscode.FileStat> {
        const entry = await this.getOrCreateEntry(uri);
        if (!entry) {
            throw vscode.FileSystemError.FileNotFound(uri);
        }
        return {
            type: vscode.FileType.File,
            ctime: 0,
            mtime: entry.mtime,
            size: Buffer.byteLength(entry.output.text),
            permissions: vscode.FilePermission.Readonly,
        };
    }

    readDirectory(): [string, vscode.FileType][] {
        return [];
    }

    createDirectory(uri: vscode.Uri): void {
        throw vscode.FileSystemError.NoPermissions(uri);
    }

    async readFile(uri: vscode.Uri): Promise<Uint8Array> {
        const entry = await this.getOrCreateEntry(uri);
        if (!entry) {
            throw vscode.FileSystemError.FileNotFound(uri);
        }
        return Buffer.from(entry.output.text);
    }

    writeFile(uri: vscode.Uri): void {
        throw vscode.FileSystemError.NoPermissions(uri);
    }

    delete(uri: vscode.Uri): void {
        throw vscode.FileSystemError.NoPermissions(uri);
    }

    rename(oldUri: vscode.Uri): void {
        throw vscode.FileSystemError.NoPermissions(oldUri);
    }

    dispose(): void {
        this.activeEditorContextVersion++;
        void vscode.commands.executeCommand("setContext", activeEditorIsContentMappedContext, false);
        for (const timer of this.refreshTimers.values()) {
            clearTimeout(timer);
        }
        this.refreshTimers.clear();
        for (const timer of this.evictionTimers.values()) {
            clearTimeout(timer);
        }
        this.evictionTimers.clear();
        if (this.inspectionTimer) {
            clearTimeout(this.inspectionTimer);
            this.inspectionTimer = undefined;
        }
        this.clearActiveEditorContextTimer();
        for (const disposable of this.disposables.splice(0)) {
            disposable.dispose();
        }
    }

    private async getOrCreateEntry(uri: vscode.Uri): Promise<VirtualDocumentEntry | undefined> {
        const existing = this.entries.get(uri.toString());
        if (existing) {
            return existing;
        }
        const parsed = parseVirtualUri(uri);
        if (!parsed) {
            return undefined;
        }
        const outputs = await this.loadOutputs(parsed.sourceUri);
        this.storeOutputs(parsed.sourceUri, outputs);
        return this.entries.get(uri.toString());
    }

    private async showActiveDocument(): Promise<void> {
        const sourceEditor = vscode.window.activeTextEditor;
        const sourceUri = sourceEditor?.document.uri;
        if (!sourceEditor || !sourceUri || sourceUri.scheme === virtualDocumentScheme) {
            void vscode.window.showInformationMessage(vscode.l10n.t("Open a content-mapped source file to show its virtual TypeScript documents."));
            return;
        }

        try {
            const outputs = await this.loadOutputs(sourceUri);
            if (outputs.length === 0) {
                this.purgeCachedSource(sourceUri);
                this.diagnosticDirectivesView.show(sourceUri, []);
                void vscode.window.showInformationMessage(vscode.l10n.t("The active file is not transformed by a TypeScript content mapper."));
                return;
            }
            const { virtualUris, changes } = this.storeOutputs(sourceUri, outputs);
            this.diagnosticDirectivesView.show(sourceUri, outputs);
            if (changes.length !== 0) {
                this.changeEmitter.fire(changes);
            }
            const targetColumn = sourceEditor.viewColumn === undefined
                ? vscode.ViewColumn.Beside
                : sourceEditor.viewColumn + 1;

            // Open in reverse order so the canonical output (index 0) ends up as the active, focused tab.
            for (let index = virtualUris.length - 1; index >= 0; index--) {
                const uri = virtualUris[index]!;
                const entry = this.entries.get(uri.toString())!;
                const document = await this.openVirtualDocument(uri, entry.output);
                await vscode.window.showTextDocument(document, {
                    preview: false,
                    preserveFocus: index !== 0,
                    viewColumn: targetColumn,
                });
            }
            this.scheduleInspection();
        }
        catch (error) {
            this.output.error(`Could not show content mapper virtual documents: ${String(error)}`);
            void vscode.window.showInformationMessage(vscode.l10n.t("Content mapper inspector is unavailable: {0}", errorMessage(error)));
        }
    }

    private loadOutputs(sourceUri: vscode.Uri): Promise<readonly MappedOutput[]> {
        return this.provider.getContentMapperVirtualFiles(sourceUri);
    }

    private async openVirtualDocument(uri: vscode.Uri, output: MappedOutput): Promise<vscode.TextDocument> {
        const document = await vscode.workspace.openTextDocument(uri);
        return vscode.languages.setTextDocumentLanguage(document, languageIdForScriptKind(output));
    }

    private updateActiveEditorContext(editor: vscode.TextEditor | undefined): void {
        this.clearActiveEditorContextTimer();
        const version = ++this.activeEditorContextVersion;
        void this.updateActiveEditorContextNow(editor, version).catch(error => {
            this.output.error(`Could not update the active content mapper context: ${String(error)}`);
        });
    }

    private scheduleActiveEditorContextUpdate(document: vscode.TextDocument): void {
        this.clearActiveEditorContextTimer();
        this.activeEditorContextTimer = setTimeout(() => {
            this.activeEditorContextTimer = undefined;
            const editor = vscode.window.activeTextEditor;
            if (editor?.document === document) {
                this.updateActiveEditorContext(editor);
            }
        }, 100);
    }

    private clearActiveEditorContextTimer(): void {
        if (this.activeEditorContextTimer) {
            clearTimeout(this.activeEditorContextTimer);
            this.activeEditorContextTimer = undefined;
        }
    }

    private async updateActiveEditorContextNow(editor: vscode.TextEditor | undefined, version: number): Promise<void> {
        let isContentMapped = editor?.document.uri.scheme === virtualDocumentScheme;
        if (editor?.document.uri.scheme === "file") {
            try {
                isContentMapped = await this.provider.isContentMapped(editor.document.uri);
                this.lastContentMappedCheckError = undefined;
            }
            catch (error) {
                // This runs on every editor switch, so only log when the failure reason changes.
                const message = String(error);
                if (message !== this.lastContentMappedCheckError) {
                    this.lastContentMappedCheckError = message;
                    this.output.warn(`Could not determine whether ${editor.document.uri.toString()} is content-mapped: ${message}`);
                }
            }
        }
        // Discard stale results if the active editor changed or the provider was disposed while awaiting.
        if (version === this.activeEditorContextVersion) {
            await vscode.commands.executeCommand("setContext", activeEditorIsContentMappedContext, isContentMapped);
        }
    }

    private storeOutputs(
        sourceUri: vscode.Uri,
        outputs: readonly MappedOutput[],
    ): { readonly virtualUris: readonly vscode.Uri[]; readonly changes: vscode.FileChangeEvent[]; } {
        const sourceKey = sourceUri.toString();
        const previousUris = this.sourceToVirtualUris.get(sourceKey) ?? [];
        const nextUris = outputs.map(output => virtualUriForOutput(sourceUri, output));
        const nextKeys = new Set(nextUris.map(uri => uri.toString()));
        const changes: vscode.FileChangeEvent[] = [];

        for (const previousUri of previousUris) {
            if (!nextKeys.has(previousUri.toString())) {
                this.entries.delete(previousUri.toString());
                this.highlightedMappings.delete(previousUri.toString());
                changes.push({ type: vscode.FileChangeType.Deleted, uri: previousUri });
            }
        }

        outputs.forEach((mappedOutput, index) => {
            const uri = nextUris[index]!;
            const existing = this.entries.get(uri.toString());
            let mtime = existing?.mtime ?? Date.now();
            // VS Code only rereads the file if mtime increases, even when two changes land in the same millisecond.
            if (existing && !areMappedOutputsEqual(existing.output, mappedOutput)) {
                mtime = Math.max(Date.now(), existing.mtime + 1);
            }
            this.entries.set(uri.toString(), {
                sourceUri,
                output: mappedOutput,
                mtime,
            });
            if (!existing) {
                changes.push({ type: vscode.FileChangeType.Created, uri });
            }
            else if (!areMappedOutputsEqual(existing.output, mappedOutput)) {
                changes.push({ type: vscode.FileChangeType.Changed, uri });
            }
        });
        this.sourceToVirtualUris.set(sourceKey, nextUris);
        return { virtualUris: nextUris, changes };
    }

    private showDiagnosticDirectivesForEditor(editor: vscode.TextEditor | undefined): vscode.Uri | undefined {
        const sourceUri = editor && this.inspectedSourceUri(editor);
        if (!sourceUri) {
            this.diagnosticDirectivesView.clear();
            return undefined;
        }
        const outputs = (this.sourceToVirtualUris.get(sourceUri.toString()) ?? [])
            .map(uri => this.entries.get(uri.toString())?.output)
            .filter(output => output !== undefined);
        this.diagnosticDirectivesView.show(sourceUri, outputs);
        return sourceUri;
    }

    private inspectedSourceUri(editor: vscode.TextEditor): vscode.Uri | undefined {
        if (editor.document.uri.scheme === virtualDocumentScheme) {
            return this.entries.get(editor.document.uri.toString())?.sourceUri;
        }
        return this.sourceToVirtualUris.has(editor.document.uri.toString()) ? editor.document.uri : undefined;
    }

    private scheduleSourceEviction(closedVirtualUri: vscode.Uri): void {
        const entry = this.entries.get(closedVirtualUri.toString());
        const parsed = entry ? undefined : parseVirtualUri(closedVirtualUri);
        const sourceUri = entry?.sourceUri ?? parsed?.sourceUri;
        if (!sourceUri) {
            return;
        }
        const sourceKey = sourceUri.toString();
        const existing = this.evictionTimers.get(sourceKey);
        if (existing) {
            clearTimeout(existing);
        }
        // setTextDocumentLanguage emits a close/open pair, so wait a turn before deciding the URI is unused.
        this.evictionTimers.set(
            sourceKey,
            setTimeout(() => {
                this.evictionTimers.delete(sourceKey);
                this.evictSourceIfUnused(sourceUri);
            }, 0),
        );
    }

    private evictSourceIfUnused(sourceUri: vscode.Uri): void {
        const sourceKey = sourceUri.toString();
        const virtualUris = this.sourceToVirtualUris.get(sourceKey);
        if (!virtualUris) {
            return;
        }
        const virtualKeys = new Set(virtualUris.map(uri => uri.toString()));
        const hasOpenVirtualDocument = vscode.workspace.textDocuments.some(document => virtualKeys.has(document.uri.toString()));
        if (hasOpenVirtualDocument) {
            return;
        }
        this.purgeCachedSource(sourceUri);
    }

    private purgeAffectedSources(deletedUri: vscode.Uri): void {
        const sourceUris = [...this.sourceToVirtualUris.keys()]
            .map(source => vscode.Uri.parse(source))
            .filter(sourceUri => uriIsEqualOrChild(sourceUri, deletedUri));
        for (const sourceUri of sourceUris) {
            this.purgeCachedSource(sourceUri);
        }
    }

    private purgeCachedSource(sourceUri: vscode.Uri): void {
        const sourceKey = sourceUri.toString();
        const refreshTimer = this.refreshTimers.get(sourceKey);
        if (refreshTimer) {
            clearTimeout(refreshTimer);
            this.refreshTimers.delete(sourceKey);
        }
        const evictionTimer = this.evictionTimers.get(sourceKey);
        if (evictionTimer) {
            clearTimeout(evictionTimer);
            this.evictionTimers.delete(sourceKey);
        }
        const virtualUris = this.deleteCachedSource(sourceUri);
        this.diagnosticDirectivesView.clear(sourceUri);
        if (virtualUris.length !== 0) {
            this.changeEmitter.fire(virtualUris.map(uri => ({ type: vscode.FileChangeType.Deleted, uri })));
        }
        this.scheduleInspection();
    }

    private deleteCachedSource(sourceUri: vscode.Uri): readonly vscode.Uri[] {
        const sourceKey = sourceUri.toString();
        const virtualUris = this.sourceToVirtualUris.get(sourceKey) ?? [];
        this.sourceToVirtualUris.delete(sourceKey);
        for (const uri of virtualUris) {
            const key = uri.toString();
            this.entries.delete(key);
            this.highlightedMappings.delete(key);
        }
        return virtualUris;
    }

    private scheduleRefresh(sourceUri: vscode.Uri): void {
        const sourceKey = sourceUri.toString();
        if (!this.sourceToVirtualUris.has(sourceKey)) {
            return;
        }
        const existing = this.refreshTimers.get(sourceKey);
        if (existing) {
            clearTimeout(existing);
        }
        this.refreshTimers.set(
            sourceKey,
            setTimeout(() => {
                this.refreshTimers.delete(sourceKey);
                this.refreshSource(sourceUri);
            }, 100),
        );
    }

    private refreshSource(sourceUri: vscode.Uri): void {
        void this.refresh(sourceUri).catch(error => {
            this.output.warn(`Could not refresh ${sourceUri.toString()}: ${String(error)}`);
        });
    }

    private refreshCachedSources(): void {
        for (const source of this.sourceToVirtualUris.keys()) {
            this.refreshSource(vscode.Uri.parse(source));
        }
    }

    private refreshServerState(): void {
        this.updateActiveEditorContext(vscode.window.activeTextEditor);
        this.refreshCachedSources();
    }

    private async refresh(sourceUri: vscode.Uri): Promise<void> {
        const sourceKey = sourceUri.toString();
        const previousUris = this.sourceToVirtualUris.get(sourceKey);
        if (!previousUris) {
            return;
        }

        const outputs = await this.loadOutputs(sourceUri);
        // Ignore a response if the source was evicted or replaced while the request was in flight.
        if (this.sourceToVirtualUris.get(sourceKey) !== previousUris) {
            return;
        }
        if (outputs.length === 0) {
            this.purgeCachedSource(sourceUri);
            return;
        }

        const { changes } = this.storeOutputs(sourceUri, outputs);
        this.diagnosticDirectivesView.refresh(sourceUri, outputs);
        if (changes.length !== 0) {
            this.changeEmitter.fire(changes);
        }
        this.scheduleInspection();
    }

    private async revealDiagnosticDirective(node: DiagnosticDirectiveNode): Promise<void> {
        const sourceUri = node.sourceUri;
        const virtualUri = virtualUriForOutput(sourceUri, node.output);
        const entry = await this.getOrCreateEntry(virtualUri);
        if (!entry) {
            throw new Error(`Could not load virtual document "${node.output.fileName}".`);
        }

        const sourceEditor = vscode.window.visibleTextEditors.find(
            editor => editor.document.uri.toString() === sourceUri.toString(),
        );
        const virtualEditor = vscode.window.visibleTextEditors.find(
            editor => editor.document.uri.toString() === virtualUri.toString(),
        );
        const inspectorEditor = virtualEditor ?? vscode.window.visibleTextEditors.find(editor => {
            if (editor.document.uri.scheme !== virtualDocumentScheme) {
                return false;
            }
            return parseVirtualUri(editor.document.uri)?.sourceUri.toString() === sourceUri.toString();
        });
        const targetColumn = inspectorEditor?.viewColumn
            ?? (sourceEditor?.viewColumn === undefined ? vscode.ViewColumn.Beside : sourceEditor.viewColumn + 1);

        try {
            const sourceDocument = sourceEditor?.document ?? await vscode.workspace.openTextDocument(sourceUri);
            const sourceRange = rangeFromOffsets(sourceDocument, node.directive.originalRange.pos, node.directive.originalRange.end);
            await vscode.window.showTextDocument(sourceDocument, {
                preserveFocus: true,
                preview: false,
                selection: sourceRange.isEmpty ? undefined : sourceRange,
                viewColumn: sourceEditor?.viewColumn,
            });
        }
        catch (error) {
            this.output.debug(`Could not reveal the diagnostic directive in ${sourceUri.toString()}: ${String(error)}`);
        }

        const virtualDocument = await this.openVirtualDocument(virtualUri, entry.output);
        const virtualRange = rangeFromOffsets(virtualDocument, node.directive.virtualRange.pos, node.directive.virtualRange.end);
        const revealedVirtualEditor = await vscode.window.showTextDocument(virtualDocument, {
            preserveFocus: false,
            preview: false,
            selection: virtualRange.isEmpty ? undefined : virtualRange,
            viewColumn: targetColumn,
        });
        if (virtualRange.isEmpty) {
            this.clearInspection();
        }
        else {
            revealedVirtualEditor.revealRange(virtualRange, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
            this.scheduleInspection();
        }
    }

    private scheduleInspection(): void {
        if (this.inspectionTimer) {
            clearTimeout(this.inspectionTimer);
        }
        this.inspectionTimer = setTimeout(() => {
            this.inspectionTimer = undefined;
            this.inspectActiveSelection();
        }, 0);
    }

    private inspectActiveSelection(): void {
        const editor = vscode.window.activeTextEditor;
        this.paintMappings(editor ? this.selectedMappings(editor) : new Map());
    }

    /** Returns the mappings under the editor's cursor, keyed by virtual document URI. */
    private selectedMappings(editor: vscode.TextEditor): Map<string, readonly SpanMapSegment[]> {
        const selected = new Map<string, readonly SpanMapSegment[]>();
        if (editor.document.uri.scheme === virtualDocumentScheme) {
            const entry = this.entries.get(editor.document.uri.toString());
            if (!entry) {
                return selected;
            }
            const offset = editor.document.offsetAt(editor.selection.active);
            void this.diagnosticDirectivesView.revealVirtualRange(entry.sourceUri, entry.output, offset).catch(error => {
                this.output.debug(`Could not reveal the selected virtual diagnostic directive: ${String(error)}`);
            });
            selected.set(
                editor.document.uri.toString(),
                entry.output.spanMap.segments.filter(mapping => containsOffset(mapping.virtualStart, mapping.virtualEnd, offset)),
            );
            return selected;
        }

        const virtualUris = this.sourceToVirtualUris.get(editor.document.uri.toString());
        if (!virtualUris) {
            return selected;
        }
        const offset = editor.document.offsetAt(editor.selection.active);
        void this.diagnosticDirectivesView.revealOriginalRange(editor.document.uri, offset).catch(error => {
            this.output.debug(`Could not reveal the selected original diagnostic directive: ${String(error)}`);
        });
        // One source offset can map into multiple virtual outputs.
        for (const virtualUri of virtualUris) {
            const entry = this.entries.get(virtualUri.toString());
            if (entry) {
                selected.set(
                    virtualUri.toString(),
                    entry.output.spanMap.segments.filter(mapping => containsOffset(mapping.originalStart, mapping.originalEnd, offset)),
                );
            }
        }
        return selected;
    }

    /**
     * Decorates every visible source/virtual editor pair: selected mappings are highlighted,
     * and the remaining mappings are dimmed when the highlightAllMappings setting is enabled.
     */
    private paintMappings(selected: ReadonlyMap<string, readonly SpanMapSegment[]>): void {
        const highlightAll = vscode.workspace.getConfiguration(configurationSection).get(highlightAllMappingsSetting, true);
        const decorationTypes = [...this.mappingDecorations, ...this.dimMappingDecorations];
        const editorRanges = new Map<vscode.TextEditor, vscode.Range[][]>();
        const rangesFor = (editor: vscode.TextEditor) => {
            let ranges = editorRanges.get(editor);
            if (!ranges) {
                ranges = decorationTypes.map(() => []);
                editorRanges.set(editor, ranges);
            }
            return ranges;
        };
        const addRanges = (target: vscode.Range[][], ranges: readonly vscode.Range[][], start: number) => {
            ranges.forEach((kindRanges, kind) => {
                const targetRanges = target[start + kind]!;
                for (const range of kindRanges) {
                    targetRanges.push(range);
                }
            });
        };

        // The same document may be visible in several editor groups; decorate all of them.
        const editorsByUri = new Map<string, vscode.TextEditor[]>();
        for (const editor of vscode.window.visibleTextEditors) {
            const key = editor.document.uri.toString();
            const editors = editorsByUri.get(key);
            if (editors) {
                editors.push(editor);
            }
            else {
                editorsByUri.set(key, [editor]);
            }
        }

        this.highlightedMappings.clear();
        for (const [virtualKey, virtualEditors] of editorsByUri) {
            const entry = virtualEditors[0]!.document.uri.scheme === virtualDocumentScheme ? this.entries.get(virtualKey) : undefined;
            const sourceEditors = entry && editorsByUri.get(entry.sourceUri.toString());
            if (!entry || !sourceEditors) {
                continue;
            }
            const { ast } = entry.output;
            const highlighted = selected.get(virtualKey) ?? [];
            if (highlighted.length !== 0) {
                this.highlightedMappings.set(virtualKey, { mappings: highlighted, ast });
            }
            const highlightedSet = new Set(highlighted);
            const dimmed = highlightAll ? entry.output.spanMap.segments.filter(mapping => !highlightedSet.has(mapping)) : [];
            const sourceDocument = sourceEditors[0]!.document;
            const virtualDocument = virtualEditors[0]!.document;
            const bright = mappingDecorationRanges(sourceDocument, virtualDocument, highlighted, ast);
            const dim = mappingDecorationRanges(sourceDocument, virtualDocument, dimmed, ast);
            for (const sourceEditor of sourceEditors) {
                addRanges(rangesFor(sourceEditor), bright.source, 0);
                addRanges(rangesFor(sourceEditor), dim.source, this.mappingDecorations.length);
            }
            for (const virtualEditor of virtualEditors) {
                addRanges(rangesFor(virtualEditor), bright.virtual, 0);
                addRanges(rangesFor(virtualEditor), dim.virtual, this.mappingDecorations.length);
            }
        }

        for (const editor of this.decoratedEditors) {
            if (!editorRanges.has(editor)) {
                for (const decoration of decorationTypes) {
                    editor.setDecorations(decoration, []);
                }
            }
        }
        this.decoratedEditors.clear();
        for (const [editor, ranges] of editorRanges) {
            decorationTypes.forEach((decoration, index) => editor.setDecorations(decoration, ranges[index]!));
            if (ranges.some(kindRanges => kindRanges.length !== 0)) {
                this.decoratedEditors.add(editor);
            }
        }
    }

    private clearInspection(): void {
        this.paintMappings(new Map());
    }

    private provideMappingHover(document: vscode.TextDocument, position: vscode.Position): vscode.Hover | undefined {
        // Only hover over mappings highlighted by the current selection, to avoid cluttering normal hovers.
        const highlighted = this.highlightedMappings.get(document.uri.toString());
        if (!highlighted) {
            return undefined;
        }
        const offset = document.offsetAt(position);
        const mappings = highlighted.mappings.filter(mapping => containsOffset(mapping.virtualStart, mapping.virtualEnd, offset));
        if (mappings.length === 0) {
            return undefined;
        }

        const contents = new vscode.MarkdownString();
        mappings.forEach((mapping, index) => {
            if (index !== 0) {
                contents.appendMarkdown("\n\n---\n\n");
            }
            contents.appendMarkdown(`**${vscode.l10n.t("Span kind: {0}", `${mappingKindName(mapping.kind, highlighted.ast)} (${mapping.kind})`)}**`);
            const features = featureNames(mapping.features, highlighted.ast);
            const mask = mapping.features ?? highlighted.ast.SpanMapFeature.All;
            contents.appendMarkdown(`\n\n${vscode.l10n.t("Features ({0}):", mask)}`);
            contents.appendMarkdown(features.length === 0
                ? ` ${vscode.l10n.t("None")}`
                : "\n\n" + features.map(feature => `- ${feature}`).join("\n"));
        });
        const first = mappings[0]!;
        return new vscode.Hover(contents, rangeFromOffsets(document, first.virtualStart, first.virtualEnd));
    }
}

// A zero-length span contains only its own offset, so it can still be hovered.
function containsOffset(start: number, end: number, offset: number): boolean {
    return start === end ? offset === start : start <= offset && offset < end;
}

function rangeFromOffsets(document: vscode.TextDocument, start: number, end: number): vscode.Range {
    return new vscode.Range(document.positionAt(start), document.positionAt(end));
}

function uriIsEqualOrChild(uri: vscode.Uri, parent: vscode.Uri): boolean {
    return uri.scheme === parent.scheme
        && uri.authority === parent.authority
        && (uri.path === parent.path || uri.path.startsWith(parent.path.endsWith("/") ? parent.path : parent.path + "/"));
}

function mappingDecorationRanges(
    source: vscode.TextDocument,
    virtual: vscode.TextDocument,
    mappings: readonly SpanMapSegment[],
    ast: AstEnums,
): { readonly source: vscode.Range[][]; readonly virtual: vscode.Range[][]; } {
    const ranges = {
        source: [[], [], []] as vscode.Range[][],
        virtual: [[], [], []] as vscode.Range[][],
    };
    for (const mapping of mappings) {
        const kind = mapping.kind === ast.SpanMapKind.Verbatim ? 0
            : mapping.kind === ast.SpanMapKind.Atom ? 1
            : mapping.kind === ast.SpanMapKind.Alias ? 2
            : undefined;
        if (kind === undefined) {
            continue;
        }
        if (mapping.originalStart !== mapping.originalEnd) {
            ranges.source[kind]!.push(rangeFromOffsets(source, mapping.originalStart, mapping.originalEnd));
        }
        if (mapping.virtualStart !== mapping.virtualEnd) {
            ranges.virtual[kind]!.push(rangeFromOffsets(virtual, mapping.virtualStart, mapping.virtualEnd));
        }
    }
    return ranges;
}

function mappingKindName(kind: SpanMapSegment["kind"], { SpanMapKind }: AstEnums): string {
    switch (kind) {
        case SpanMapKind.Verbatim:
            return vscode.l10n.t("Verbatim");
        case SpanMapKind.Atom:
            return vscode.l10n.t("Atom");
        case SpanMapKind.Alias:
            return vscode.l10n.t("Alias");
        default:
            return vscode.l10n.t("Unknown");
    }
}

function featureNames(features: SpanMapSegment["features"], { SpanMapFeature }: AstEnums): string[] {
    const featureLabels = [
        { mask: SpanMapFeature.Hover, label: () => vscode.l10n.t("Hover") },
        { mask: SpanMapFeature.SignatureHelp, label: () => vscode.l10n.t("Signature Help") },
        { mask: SpanMapFeature.Completion, label: () => vscode.l10n.t("Completion") },
        { mask: SpanMapFeature.Definition, label: () => vscode.l10n.t("Definition") },
        { mask: SpanMapFeature.TypeDefinition, label: () => vscode.l10n.t("Type Definition") },
        { mask: SpanMapFeature.Implementation, label: () => vscode.l10n.t("Implementation") },
        { mask: SpanMapFeature.References, label: () => vscode.l10n.t("References") },
        { mask: SpanMapFeature.DocumentHighlights, label: () => vscode.l10n.t("Document Highlights") },
        { mask: SpanMapFeature.Rename, label: () => vscode.l10n.t("Rename") },
        { mask: SpanMapFeature.CallHierarchy, label: () => vscode.l10n.t("Call Hierarchy") },
        { mask: SpanMapFeature.CodeActions, label: () => vscode.l10n.t("Code Actions") },
        { mask: SpanMapFeature.Formatting, label: () => vscode.l10n.t("Formatting") },
        { mask: SpanMapFeature.InlayHints, label: () => vscode.l10n.t("Inlay Hints") },
        { mask: SpanMapFeature.SemanticTokens, label: () => vscode.l10n.t("Semantic Tokens") },
        { mask: SpanMapFeature.FoldingRanges, label: () => vscode.l10n.t("Folding Ranges") },
        { mask: SpanMapFeature.SelectionRanges, label: () => vscode.l10n.t("Selection Ranges") },
        { mask: SpanMapFeature.LinkedEditing, label: () => vscode.l10n.t("Linked Editing") },
        { mask: SpanMapFeature.AutoInsert, label: () => vscode.l10n.t("Auto Insert") },
        { mask: SpanMapFeature.DocumentSymbols, label: () => vscode.l10n.t("Document Symbols") },
        { mask: SpanMapFeature.CodeLens, label: () => vscode.l10n.t("CodeLens") },
    ];
    // An omitted feature mask enables all features; an explicit 0 enables none.
    return featureLabels
        .filter(feature => ((features ?? SpanMapFeature.All) & feature.mask) !== 0)
        .map(feature => `${feature.label()} (${feature.mask})`);
}

function virtualUriForOutput(sourceUri: vscode.Uri, output: MappedOutput): vscode.Uri {
    return vscode.Uri.from({
        scheme: virtualDocumentScheme,
        path: `/${virtualFileName(output)}`,
        query: new URLSearchParams({
            source: sourceUri.toString(),
            output: output.key,
        }).toString(),
    });
}

function virtualFileName(output: MappedOutput): string {
    const fileName = path.basename(output.fileName);
    const extension = extensionForScriptKind(output);
    return fileName.toLowerCase().endsWith(extension) ? fileName : fileName + extension;
}

function parseVirtualUri(uri: vscode.Uri): { readonly sourceUri: vscode.Uri; readonly outputKey: string; } | undefined {
    const params = new URLSearchParams(uri.query);
    const source = params.get("source");
    const outputKey = params.get("output");
    return source && outputKey ? { sourceUri: vscode.Uri.parse(source), outputKey } : undefined;
}

function extensionForScriptKind({ scriptKind, ast: { ScriptKind } }: MappedOutput): string {
    switch (scriptKind) {
        case ScriptKind.JS:
            return ".js";
        case ScriptKind.JSX:
            return ".jsx";
        case ScriptKind.TSX:
            return ".tsx";
        case ScriptKind.JSON:
            return ".json";
        default:
            return ".ts";
    }
}

function languageIdForScriptKind({ scriptKind, ast: { ScriptKind } }: MappedOutput): string {
    switch (scriptKind) {
        case ScriptKind.JS:
            return "javascript";
        case ScriptKind.JSX:
            return "javascriptreact";
        case ScriptKind.TSX:
            return "typescriptreact";
        case ScriptKind.JSON:
            return "json";
        default:
            return "typescript";
    }
}

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}
