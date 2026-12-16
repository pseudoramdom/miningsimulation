(() => {
  "use strict";
  const $ = id => document.getElementById(id);
  const lab = window.forkRaceLab;

  const main = lab.studyData.runs.main;
  const studyConfig = () => ({
    ...lab.replayConfig(), runs: main.trials, seed: main.seed, cachedMiners: main.config.cached_miners,
  });
  $("studyPublished").addEventListener("click", () => {
    const settings = main.config;
    const parameters = {
      hashrate: settings.hashrates_pct[0], fetchMs: settings.fetch_ms,
      persistenceMs: settings.persistence_ms, privateRelay: settings.private_miners.length > 0,
      networkModel: settings.network_model,
    };
    lab.showCompleted({
      schema_version: 1, experiment: "fork-race-sweep", status: "complete", published: true,
      config: studyConfig(), total_trials: main.trials, scenario_count: 1, completed_scenarios: 1,
      scenarios: [{ id: "scenario-001", parameters, miners: settings.hashrates_pct, result: main }],
    });
  });
  $("studyPreview").addEventListener("click", () => lab.runConfig({ ...studyConfig(), runs: 10000 }));
  $("studyRun").addEventListener("click", () => lab.runConfig(studyConfig()));
  function download(filename, data) {
    const link = document.createElement("a");
    link.href = URL.createObjectURL(new Blob([JSON.stringify(data)], {type: "application/json"}));
    link.download = filename;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  }
  $("studyDownload").addEventListener("click", () => {
    const {study_commit, config, runs} = lab.studyData;
    download("fork-race-study.json", {study_commit, config, runs});
  });
  $("estimateDownload").addEventListener("click", () => {
    const {estimates, replays} = lab.studyData;
    download("fork-race-estimates.json", {
      units: "Reward units per fork. Hash thresholds in percent, reductions in percentage points. Worker delays in ms.",
      estimates, replays,
    });
  });

  function bound() {
    const share = $("alpha").valueAsNumber;
    const seconds = $("tau").valueAsNumber;
    const x = seconds / 600;
    const rho = $("rho").valueAsNumber;
    $("rhoValue").value = rho.toFixed(2) + "×";
    const predictions = lab.instantBenchmarks(share / 100, x, rho);
    const signed = value => (value > 0 ? "+" : "") + value.toFixed(6).replace("-", "−");
    for (const [id, rule] of [["strict", "strict"], ["tie", "resolve-tie"], ["unlimited", "unlimited"]]) {
      const {win, gap, marginal} = predictions[rule];
      $(id + "Win").textContent = (100 * win).toFixed(4) + "%";
      $(id + "Gap").textContent = signed(gap);
      $(id + "Marginal").textContent = signed(marginal);
    }
    const mean = share / 100 * x;
    const two = 1 - (1 + mean) * Math.exp(-mean);
    const one = mean * Math.exp(-x);
    const upper = two - one;
    $("alphaValue").value = share + "%";
    $("tauValue").value = seconds + " s";
    $("two").textContent = (100 * two).toFixed(4) + "%";
    $("one").textContent = (100 * one).toFixed(4) + "%";
    $("boundOutput").textContent = seconds === 0
      ? "With zero extra time, the strict rule switches immediately."
      : upper < 0
        ? "Staying costs at least " + (-upper).toFixed(6) + " expected block rewards per fork in this model."
        : "The upper bound is " + upper.toFixed(6) + " blocks per fork. This leaves the sign of the expected gain open.";
  }
  for (const id of ["alpha", "tau", "rho"]) $(id).addEventListener("input", bound);
  bound();
  $("boundRun").addEventListener("click", () => {
    const share = $("alpha").valueAsNumber;
    const remaining = (100 - share) / 2;
    const persistenceRule = document.querySelector('input[name="benchmark"]:checked').value;
    lab.runConfig({
      ...lab.replayConfig(), hashrates: [share], otherWeights: [remaining, remaining],
      baselineHashrates: [share, remaining, remaining], horizonSeconds: 6 * 3600, persistenceRule,
      blockReward: $("rho").valueAsNumber,
      persistenceMs: [persistenceRule === "unlimited" ? 0 : $("tau").valueAsNumber * 1000],
      networkModels: ["direct"], initialDeficit: 1, publicChildMs: null, cachedMiners: [1, 2],
      propagationMs: 0, validationMs: 0, staleHeaderMs: 0, fetchMs: [0],
    });
  });
})();
