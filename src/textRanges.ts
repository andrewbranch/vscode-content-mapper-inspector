import type { ReadonlyTextRange } from "typescript/ast";

export function containsNonEmptyTextRange(range: ReadonlyTextRange, offset: number): boolean {
    return range.pos < range.end && range.pos <= offset && offset < range.end;
}

export function textRangePreview(text: string, range: ReadonlyTextRange, maxLength = 80): string {
    const preview = text.slice(range.pos, range.end).trim().replace(/\s+/g, " ");
    // Count Unicode code points so truncation doesn't split surrogate pairs.
    const characters = [...preview];
    if (characters.length <= maxLength) {
        return preview;
    }
    return `${characters.slice(0, Math.max(0, maxLength - 3)).join("")}...`;
}

export function textPositionAt(text: string, offset: number): { readonly line: number; readonly character: number; } {
    return textPositionAtLineStarts(textLineStarts(text), text.length, offset);
}

export function textLineStarts(text: string): readonly number[] {
    const starts = [0];
    for (let index = 0; index < text.length; index++) {
        const character = text.charCodeAt(index);
        // Handle \r\n, \r, and \n line endings.
        if (character === 13) {
            if (index + 1 < text.length && text.charCodeAt(index + 1) === 10) {
                index++;
            }
            starts.push(index + 1);
        }
        else if (character === 10) {
            starts.push(index + 1);
        }
    }
    return starts;
}

export function textPositionAtLineStarts(
    lineStarts: readonly number[],
    textLength: number,
    offset: number,
): { readonly line: number; readonly character: number; } {
    const limit = Math.min(Math.max(offset, 0), textLength);
    // Binary search for the last line start <= limit.
    let low = 0;
    let high = lineStarts.length;
    while (low + 1 < high) {
        const middle = Math.floor((low + high) / 2);
        if (lineStarts[middle]! <= limit) {
            low = middle;
        }
        else {
            high = middle;
        }
    }
    return { line: low, character: limit - lineStarts[low]! };
}
