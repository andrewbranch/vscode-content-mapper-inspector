import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";

import { DiagnosticDirectivePolicy, ScriptKind, SpanMap, SpanMapFeature, SpanMapKind, SyntaxKind, type SourceFile, type SpanMapSegment } from "typescript/ast";
import * as ast from "typescript/ast";
import { createSourceFile, createToken } from "typescript/ast/factory";
import { CaseSensitivity, pathKey, toRootedFilePath } from "typescript/path";
import { areMappedOutputsEqual, collectMappedOutputs, isContentMapped } from "../src/mappedOutputs.js";
import { createAPIMock } from "./apiMock.js";
import { textLineStarts } from "../src/textRanges.js";

test("collects canonical and supplemental outputs", async t => {
    const canonical = sourceFile("/component.vue", "export {}", [{
        virtualStart: 0, virtualEnd: 6, originalStart: 10, originalEnd: 16, kind: SpanMapKind.Verbatim,
    }], ["/component.vue.0.ts"]);
    const supplemental = sourceFile("/component.vue.0.ts", "declare const value: string", [{
        virtualStart: 8, virtualEnd: 13, originalStart: 20, originalEnd: 25, kind: SpanMapKind.Atom, features: SpanMapFeature.Hover,
    }]);
    const api = apiForFiles(t, new Map([
        ["/component.vue", canonical],
        ["/component.vue.0.ts", supplemental],
    ]));

    const outputs = await collectMappedOutputs(api, "file:///component.vue", ast);

    assert.equal(outputs.length, 2);
    assert.equal(outputs[0]?.key, "0");
    assert.equal(outputs[1]?.key, "1");
    assert.deepEqual(outputs[0]?.spanMap.segments[0], {
        virtualStart: 0, virtualEnd: 6, originalStart: 10, originalEnd: 16,
        kind: SpanMapKind.Verbatim, features: SpanMapFeature.All,
    });
    assert.equal(outputs[0]?.spanMap, canonical.spanMap);
    assert.equal(outputs[0]?.spanMap.segments, canonical.spanMap?.segments);
    assert.equal(outputs[1]?.spanMap, supplemental.spanMap);
    assert.equal(outputs[1]?.spanMap.segments[0]?.features, 1);
    assert.equal(api.snapshotsDisposed, 1);
});

test("returns no outputs for an ordinary source file", async t => {
    const ordinary = sourceFile("/main.ts", "export {}", [], undefined, { spanMap: undefined });
    const api = apiForFiles(t, new Map([["/main.ts", ordinary]]));

    assert.deepEqual(await collectMappedOutputs(api, "file:///main.ts", ast), []);
});

test("reuses every segment of a large span map after releasing the snapshot", async t => {
    const file = sourceFile("/component.vue", "export {}", Array.from({ length: 10_000 }, (_, index) => ({
        virtualStart: index * 2, virtualEnd: index * 2 + 1,
        originalStart: index * 3, originalEnd: index * 3 + 1, kind: SpanMapKind.Verbatim,
    })));
    const api = apiForFiles(t, new Map([["/component.vue", file]]));
    const mapped = (await collectMappedOutputs(api, "file:///component.vue", ast))[0]!;

    assert.equal(api.snapshotsDisposed, 1);
    assert.equal(mapped.spanMap, file.spanMap);
    assert.equal(mapped.spanMap.segments, file.spanMap?.segments);
    assert.equal(mapped.spanMap.segments.length, 10_000);
    assert.equal(mapped.spanMap.segments[9_999], file.spanMap?.segments[9_999]);
});

test("span-map lookup caches do not affect output equality", async t => {
    const file = sourceFile("/component.vue", "export {}", [{
        virtualStart: 0, virtualEnd: 6, originalStart: 1, originalEnd: 7, kind: SpanMapKind.Verbatim,
    }]);
    const api = apiForFiles(t, new Map([["/component.vue", file]]));
    const before = (await collectMappedOutputs(api, "file:///component.vue", ast))[0]!;
    // Querying a span map fills in its internal lookup caches.
    before.spanMap.originalToVirtualPositions(2, SpanMapFeature.Hover);
    const after = (await collectMappedOutputs(api, "file:///component.vue", ast))[0]!;

    assert.ok(areMappedOutputsEqual(before, after));
});

test("absent and empty diagnostic directives are treated equally", async t => {
    const file = sourceFile("/component.vue", "export {}", []);
    const files = new Map([["/component.vue", file]]);
    const api = apiForFiles(t, files);
    const absent = (await collectMappedOutputs(api, "file:///component.vue", ast))[0]!;
    files.set("/component.vue", { ...file, diagnosticDirectives: [] });
    const empty = (await collectMappedOutputs(api, "file:///component.vue", ast))[0]!;

    assert.equal(absent.diagnosticDirectives, undefined);
    assert.ok(areMappedOutputsEqual(empty, absent));
});

test("uses virtual file metadata and exposes diagnostic directives", async t => {
    const canonical = sourceFile("/component.vue", "export {}", [], undefined, {
        virtualFileName: toRootedFilePath("/component.vue.ts", undefined),
        diagnosticDirectives: [{
            originalRange: { pos: 1, end: 4 },
            virtualRange: { pos: 2, end: 8 },
            policy: DiagnosticDirectivePolicy.Expect,
            unusedCode: 2578,
        }],
    });
    const api = apiForFiles(t, new Map([["/component.vue", canonical]]));

    const outputs = await collectMappedOutputs(api, "file:///component.vue", ast);

    assert.equal(outputs[0]?.fileName, "/component.vue.ts");
    assert.equal(outputs[0]?.diagnosticDirectives, canonical.diagnosticDirectives);
});

test("disposes the snapshot when a supplemental output is unavailable", async t => {
    const canonical = sourceFile("/component.vue", "export {}", [], ["/component.vue.0.ts"]);
    const api = apiForFiles(t, new Map([["/component.vue", canonical]]));

    await assert.rejects(collectMappedOutputs(api, "file:///component.vue", ast), /did not return every supplemental/);
    assert.equal(api.snapshotsDisposed, 1);
});

test("compares detached text and mapping metadata rather than API object identity", async t => {
    const file = sourceFile("/component.vue", "export {}", [], undefined, {
        diagnosticDirectives: [{
            originalRange: { pos: 0, end: 0 }, virtualRange: { pos: 0, end: 6 }, policy: DiagnosticDirectivePolicy.Ignore, unusedCode: 0,
        }],
    });
    const files = new Map([["/component.vue", file]]);
    const api = apiForFiles(t, files);
    const first = (await collectMappedOutputs(api, "file:///component.vue", ast))[0]!;
    files.set("/component.vue", { ...file });
    const unchanged = (await collectMappedOutputs(api, "file:///component.vue", ast))[0]!;
    assert.ok(areMappedOutputsEqual(first, unchanged));
    assert.equal(first.originalText, "<template />");
    assert.equal("identity" in first, false);

    for (const change of [
        { text: "export { value }" },
        { originalText: "<script />" },
        { spanMap: new SpanMap([{
            virtualStart: 0, virtualEnd: 6, originalStart: 1, originalEnd: 7, kind: SpanMapKind.Verbatim,
        }]) },
        { diagnosticDirectives: [] },
        { scriptKind: ScriptKind.TSX },
        { virtualFileName: toRootedFilePath("/renamed.ts", undefined) },
    ] satisfies Partial<SourceFile>[]) {
        files.set("/component.vue", { ...file, ...change });
        const updated = (await collectMappedOutputs(api, "file:///component.vue", ast))[0]!;
        assert.equal(areMappedOutputsEqual(updated, first), false);
    }
});

test("eligibility reads only the canonical file and releases its snapshot", async t => {
    const file = sourceFile("/component.vue", "export {}", [], ["/missing-supplemental.ts"]);
    const files = new Map([["/component.vue", file]]);
    const api = apiForFiles(t, files);
    assert.equal(await isContentMapped(api, "file:///component.vue"), true);
    assert.equal(api.snapshotsDisposed, 1);
    files.set("/component.vue", { ...file, canonicalSourceFileName: toRootedFilePath("/canonical.vue", undefined) });
    assert.equal(await isContentMapped(api, "file:///component.vue"), false);
    assert.deepEqual(await collectMappedOutputs(api, "file:///component.vue", ast), []);
    assert.equal(api.snapshotsDisposed, 3);
    files.clear();
    assert.equal(await isContentMapped(api, "file:///component.vue"), false);
});

test("releases the snapshot when source-file loading fails", async t => {
    const api = createAPIMock(t, async () => { throw new Error("Read failed"); });

    await assert.rejects(collectMappedOutputs(api, "file:///component.vue", ast), /Read failed/);
    assert.equal(api.snapshotsDisposed, 1);
    await assert.rejects(isContentMapped(api, "file:///component.vue"), /Read failed/);
    assert.equal(api.snapshotsDisposed, 2);
});

function sourceFile(
    fileName: string,
    text: string,
    segments: readonly SpanMapSegment[],
    supplementalSourceFileNames?: readonly string[],
    extra: Partial<SourceFile> = {},
): SourceFile {
    const path = toRootedFilePath(fileName, undefined);
    return {
        ...createSourceFile([], createToken(SyntaxKind.EndOfFile), text, path, pathKey(path, CaseSensitivity.Sensitive)),
        fileName: path,
        text,
        originalText: "<template />",
        scriptKind: ScriptKind.TS,
        getLineStarts: () => textLineStarts(text),
        spanMap: new SpanMap(segments),
        supplementalSourceFileNames: supplementalSourceFileNames?.map(name => toRootedFilePath(name, undefined)),
        ...extra,
    };
}

function apiForFiles(t: TestContext, files: ReadonlyMap<string, SourceFile>) {
    return createAPIMock(t, async file => {
        const name = typeof file === "string" ? file : new URL(file.uri).pathname;
        return files.get(name);
    });
}
