import createModule from "./fork-race-engine.mjs";

export async function createForkRaceRunner({wasmBinary} = {}) {
    let output = [];
    let errors = [];
    const module = await createModule({
        // With supplied bytes the loader only needs a name. A data: module has no directory.
        ...(wasmBinary ? {wasmBinary, locateFile: name => name} : {}),
        print: line => output.push(line),
        printErr: line => errors.push(line),
    });

    return (args, onProgress) => {
        module.onTrialProgress = onProgress;
        output = [];
        errors = [];
        // Emscripten's callMain prepends argv[0] and allocates argv on the Wasm stack.
        const stack = module.stackSave();
        try {
            const status = module.callMain([...args]);
            if (status !== 0) {
                throw new Error(errors.join("\n") || `Fork-race engine exited with status ${status}`);
            }
            return JSON.parse(output.join("\n"));
        } finally {
            module.onTrialProgress = undefined;
            module.stackRestore(stack);
            output = [];
            errors = [];
        }
    };
}
