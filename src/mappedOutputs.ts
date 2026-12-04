import type { SourceFile } from "typescript/ast";
import type { API } from "typescript/async";
import type { APIModules } from "typescript/vscode";
import { textLineStarts } from "./textRanges.js";

// Enums from the SDK that produced an output. They travel with the output because a server
// restart can switch to a TypeScript version with different enum values.
export type AstEnums = Pick<APIModules["typescript/ast"], "SpanMapKind" | "SpanMapFeature" | "ScriptKind" | "DiagnosticDirectivePolicy">;

export interface MappedOutput extends Pick<SourceFile, "fileName" | "text" | "originalText" | "scriptKind" | "diagnosticDirectives"> {
    readonly key: string;
    readonly spanMap: NonNullable<SourceFile["spanMap"]>;
    readonly ast: AstEnums;
    readonly originalLineStarts: readonly number[];
    readonly virtualLineStarts: readonly number[];
}

// Every snapshot returns new objects, so compare contents to avoid reloading unchanged documents.
export function areMappedOutputsEqual(left: MappedOutput, right: MappedOutput): boolean {
    return left.key === right.key
        && left.fileName === right.fileName
        && left.text === right.text
        && left.originalText === right.originalText
        && left.scriptKind === right.scriptKind
        && sameSpanMapSegments(left.spanMap.segments, right.spanMap.segments)
        && sameDiagnosticDirectives(left.diagnosticDirectives, right.diagnosticDirectives);
}

export async function collectMappedOutputs(api: API<true>, uri: string, ast: AstEnums): Promise<readonly MappedOutput[]> {
    await using snapshot = await api.getCurrentLanguageServerSnapshot();
    const project = await snapshot.getDefaultProjectForFile({ uri });
    if (!project) {
        return [];
    }

    const canonical = await project.program.getSourceFile({ uri });
    const canonicalSpanMap = canonical?.spanMap;
    // Supplemental outputs point back to their source with canonicalSourceFileName; only collect from the source.
    if (!canonical || !canonicalSpanMap || canonical.canonicalSourceFileName !== undefined) {
        return [];
    }

    const supplementalNames = canonical.supplementalSourceFileNames ?? [];
    const supplemental = await Promise.all(supplementalNames.map(fileName => project.program.getSourceFile(fileName)));
    return [
        toMappedOutput(canonical, canonicalSpanMap, "0", ast),
        ...supplemental.map((file, index) => {
            if (!file) {
                throw new Error("The TypeScript API did not return every supplemental content-mapper output.");
            }
            if (!file.spanMap) {
                throw new Error(`Supplemental content-mapper output "${file.fileName}" does not have a span map.`);
            }
            return toMappedOutput(file, file.spanMap, String(index + 1), ast);
        }),
    ];
}

export async function isContentMapped(api: API<true>, uri: string): Promise<boolean> {
    await using snapshot = await api.getCurrentLanguageServerSnapshot();
    const project = await snapshot.getDefaultProjectForFile({ uri });
    const file = await project?.program.getSourceFile({ uri });
    return file?.spanMap !== undefined && file.canonicalSourceFileName === undefined;
}

function toMappedOutput(
    file: SourceFile,
    spanMap: NonNullable<SourceFile["spanMap"]>,
    key: string,
    ast: AstEnums,
): MappedOutput {
    const fileName = file.virtualFileName ?? file.fileName;
    const { text, originalText, scriptKind, diagnosticDirectives } = file;

    return {
        key,
        ast,
        fileName,
        text,
        originalText,
        scriptKind,
        spanMap,
        diagnosticDirectives,
        originalLineStarts: textLineStarts(originalText),
        virtualLineStarts: [...file.getLineStarts()],
    };
}

function sameSpanMapSegments(
    left: MappedOutput["spanMap"]["segments"],
    right: MappedOutput["spanMap"]["segments"],
): boolean {
    return left.length === right.length && left.every((segment, index) => {
        const other = right[index]!;
        return segment.virtualStart === other.virtualStart
            && segment.virtualEnd === other.virtualEnd
            && segment.originalStart === other.originalStart
            && segment.originalEnd === other.originalEnd
            && segment.kind === other.kind
            && segment.features === other.features;
    });
}

function sameDiagnosticDirectives(
    left: MappedOutput["diagnosticDirectives"],
    right: MappedOutput["diagnosticDirectives"],
): boolean {
    const leftDirectives = left ?? [];
    const rightDirectives = right ?? [];
    return leftDirectives.length === rightDirectives.length
        && leftDirectives.every((directive, index) => {
            const other = rightDirectives[index]!;
            return directive.originalRange.pos === other.originalRange.pos
                && directive.originalRange.end === other.originalRange.end
                && directive.virtualRange.pos === other.virtualRange.pos
                && directive.virtualRange.end === other.virtualRange.end
                && directive.policy === other.policy
                && directive.unusedCode === other.unusedCode;
        });
}
