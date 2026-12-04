import type { TestContext } from "node:test";
import { API, Snapshot, type ConfiguredProjectId, type Program } from "typescript/async";
import { CaseSensitivity, pathKey, toRootedDirectoryPath, toRootedFilePath } from "typescript/path";

export function createAPIMock(
    t: TestContext,
    getSourceFile?: Program["getSourceFile"],
    onDispose = () => {},
) {
    const api = Object.assign(new API<true>(), { closes: 0, snapshotsDisposed: 0 });
    const projectId = pathKey(toRootedFilePath("/tsconfig.json", undefined), CaseSensitivity.Sensitive) as ConfiguredProjectId;
    const snapshot: Snapshot = new Snapshot(
        {
            snapshot: 1,
            projects: getSourceFile ? [{
                id: projectId,
                handle: 1,
                currentDirectory: toRootedDirectoryPath("/", undefined),
                dirty: false,
                parsedCommandLine: { fileNames: [], options: {}, errors: [] },
            }] : [],
            operation: {},
        },
        fileName => pathKey(toRootedFilePath(fileName, undefined), CaseSensitivity.Sensitive),
        api,
        () => {},
        async () => snapshot,
    );
    const project = snapshot.getProjects()[0];
    if (project && getSourceFile) {
        t.mock.method(project.program, "getSourceFile", getSourceFile);
    }
    t.mock.method(snapshot, "getDefaultProjectForFile", async () => project);
    t.mock.method(snapshot, "dispose", async () => {
        api.snapshotsDisposed++;
        onDispose();
    });
    t.mock.method(api, "getCurrentLanguageServerSnapshot", async () => snapshot);
    t.mock.method(api, "close", async () => { api.closes++; });
    return api;
}
