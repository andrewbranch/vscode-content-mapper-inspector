import assert from "node:assert/strict";
import test from "node:test";
import * as vscode from "vscode";

import { DiagnosticDirectivePolicy, ScriptKind, SpanMap } from "typescript/ast";
import * as ast from "typescript/ast";
import { toRootedFilePath } from "typescript/path";
import type { MappedOutput } from "../src/mappedOutputs.js";
import { DiagnosticDirectivesView } from "../src/diagnosticDirectivesView.js";
import { textLineStarts } from "../src/textRanges.js";
import { mockVscode } from "./vscodeMock.js";

test.beforeEach(() => mockVscode.reset());

test("directive nodes retain their source and stable parent links", t => {
    const view = new DiagnosticDirectivesView(() => {});
    t.after(() => view.dispose());
    const sourceUri = vscode.Uri.file("/component.vue");
    view.show(sourceUri, [output()]);
    const parent = view.getChildren()[0]!;
    const node = view.getChildren(parent)[0]!;

    assert.equal(node.kind, "directive");
    if (node.kind !== "directive") {
        assert.fail("Expected a directive");
    }
    assert.equal(node.sourceUri, sourceUri);
    assert.equal(view.getParent(node), parent);
    assert.equal(view.getChildren(parent)[0], node);
    assert.match(String(view.getTreeItem(node).description), /2:1.*1:1.*first second/);
});

test("empty original ranges are omitted from descriptions and never selected", async t => {
    const view = new DiagnosticDirectivesView(() => {});
    t.after(() => view.dispose());
    const sourceUri = vscode.Uri.file("/component.vue");
    const initial = output();
    const file: MappedOutput = {
        ...initial,
        diagnosticDirectives: [{
            originalRange: { pos: 0, end: 0 },
            virtualRange: { pos: 0, end: initial.text.length },
            policy: DiagnosticDirectivePolicy.Ignore,
            unusedCode: 0,
        }],
    };
    view.show(sourceUri, [file]);
    const node = view.getChildren(view.getChildren()[0]!)[0]!;
    assert.equal(view.getTreeItem(node).description, "1:1  first second");
    await view.revealOriginalRange(sourceUri, 0);
    assert.deepEqual(mockVscode.treeReveals, []);
    await view.revealVirtualRange(sourceUri, file, 0);
    assert.equal(mockVscode.treeReveals[0], node);
});

test("cursor synchronization selects a directive once without executing its command", async t => {
    let commandCalls = 0;
    const view = new DiagnosticDirectivesView(() => { commandCalls++; });
    t.after(() => view.dispose());
    const sourceUri = vscode.Uri.file("/component.vue");
    const file = output();
    view.show(sourceUri, [file]);
    const node = view.getChildren(view.getChildren()[0]!)[0]!;
    await view.revealOriginalRange(sourceUri, 2);
    await view.revealVirtualRange(sourceUri, file, 1);
    await view.revealOriginalRange(vscode.Uri.file("/other.vue"), 2);

    assert.deepEqual(mockVscode.treeReveals, [node]);
    assert.equal(commandCalls, 0);
    view.clear(vscode.Uri.file("/other.vue"));
    assert.equal(view.getChildren().length, 1);
    view.clear(sourceUri);
    assert.deepEqual(view.getChildren(), []);
});

test("cursor synchronization does not open a hidden view", async t => {
    mockVscode.treeViewVisible = false;
    const view = new DiagnosticDirectivesView(() => {});
    t.after(() => view.dispose());
    const sourceUri = vscode.Uri.file("/component.vue");
    view.show(sourceUri, [output()]);
    await view.revealOriginalRange(sourceUri, 2);

    assert.deepEqual(mockVscode.treeReveals, []);
});

test("uses the output SDK's directive policy in labels and tooltips", t => {
    const sdkAst = { ...ast, DiagnosticDirectivePolicy: { ...ast.DiagnosticDirectivePolicy } };
    Object.defineProperty(sdkAst.DiagnosticDirectivePolicy, "Expect", { value: 7 });
    const initial = output();
    const file: MappedOutput = {
        ...initial,
        ast: sdkAst,
        diagnosticDirectives: [{
            ...initial.diagnosticDirectives![0]!,
            policy: sdkAst.DiagnosticDirectivePolicy.Expect,
        }],
    };
    const view = new DiagnosticDirectivesView(() => {});
    t.after(() => view.dispose());
    view.show(vscode.Uri.file("/component.vue"), [file]);
    const item = view.getTreeItem(view.getChildren(view.getChildren()[0]!)[0]!);
    assert.equal(item.label, "Expect");
    assert.ok(item.tooltip instanceof vscode.MarkdownString);
    assert.match(item.tooltip.value, /Unused diagnostic code: 2578/);
});

function output(): MappedOutput {
    return {
        key: "0",
        ast,
        fileName: toRootedFilePath("/component.vue.ts", undefined),
        text: "first\nsecond",
        originalText: "a\rcomponent",
        scriptKind: ScriptKind.TS,
        spanMap: new SpanMap([]),
        originalLineStarts: textLineStarts("a\rcomponent"),
        virtualLineStarts: textLineStarts("first\nsecond"),
        diagnosticDirectives: [{
            originalRange: { pos: 2, end: 11 },
            virtualRange: { pos: 0, end: 12 },
            policy: DiagnosticDirectivePolicy.Expect,
            unusedCode: 2578,
        }],
    };
}
