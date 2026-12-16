(() => {
  "use strict";

  let activeWorker;
  let cancel;
  const embeddedWorker = document.getElementById("frEmbeddedWorker");
  const workerURL = embeddedWorker
    ? "data:text/javascript;base64," + embeddedWorker.textContent
    : new URL("./fork-race-worker.mjs", document.baseURI);

  window.forkRaceBrowser = {
    trace(config) {
      return new Promise((resolve, reject) => {
        const worker = new Worker(workerURL, { type: "module" });
        const fail = (message) => {
          worker.terminate();
          reject(new Error(message || "Could not load the replay."));
        };
        worker.onerror = (event) => fail(event.message);
        worker.onmessageerror = () => fail();
        worker.onmessage = ({ data }) => {
          const trial = data.scenario?.result.traces?.[0];
          if (!trial) return fail(data.message);
          worker.terminate();
          resolve(trial);
        };
        worker.postMessage({ ...config, runs: 1, trace: true });
      });
    },
    start(config, total, onUpdate, onProgress) {
      if (activeWorker) throw new Error("An experiment is already running.");
      if (typeof Worker === "undefined" || typeof WebAssembly === "undefined") {
        throw new Error("Use a browser that supports WebAssembly and Web Workers to run this experiment.");
      }
      config.seed = BigInt(config.seed).toString();
      const result = {
        schema_version: 1, experiment: "fork-race-sweep", config,
        scenario_count: total, total_trials: total * config.runs,
        completed_scenarios: 0, elapsed_ms: 0, status: "running", scenarios: [],
      };
      const started = performance.now();
      const worker = new Worker(workerURL, { type: "module" });
      const publish = (error) => {
        result.elapsed_ms = Math.round(performance.now() - started);
        onUpdate(result, error);
      };
      const finish = (status, error) => {
        if (activeWorker !== worker) return;
        worker.terminate();
        activeWorker = null;
        cancel = null;
        result.status = status;
        publish(error);
      };
      worker.onmessage = ({ data }) => {
        if (activeWorker !== worker) return;
        if (data.type === "progress") {
          onProgress?.(data.completedTrials, Math.round(performance.now() - started));
        } else if (data.type === "scenario") {
          result.scenarios.push(data.scenario);
          result.completed_scenarios = result.scenarios.length;
          publish();
        } else if (data.type === "complete") {
          finish("complete");
        } else if (data.type === "error") {
          finish("error", data.message);
        }
      };
      worker.onerror = (event) => finish("error", event.message || "Could not load the simulation worker. Reload the page and try again.");
      worker.onmessageerror = () => finish("error", "Could not read the simulation result.");
      try {
        worker.postMessage(config);
      } catch (error) {
        worker.terminate();
        throw error;
      }
      activeWorker = worker;
      cancel = () => finish("cancelled");
      return result;
    },
    cancel() { cancel?.(); },
  };
})();
