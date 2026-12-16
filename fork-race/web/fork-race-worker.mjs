import { createForkRaceRunner } from "./wasm-runner.mjs";

// Match Python's math.fsum when redistributing a target's hashpower, including
// on browsers without Math.sumPrecise. All inputs here are positive and finite.
function preciseSum(values) {
  if (Math.sumPrecise) return Math.sumPrecise(values);
  const partials = [];
  for (let value of values) {
    let count = 0;
    for (let partial of partials) {
      if (Math.abs(value) < Math.abs(partial)) [value, partial] = [partial, value];
      const high = value + partial;
      const low = partial - (high - value);
      if (low) partials[count++] = low;
      value = high;
    }
    partials.length = count;
    partials.push(value);
  }
  let high = partials.pop();
  while (partials.length) {
    const previous = high;
    const next = partials.pop();
    high = previous + next;
    const low = next - (high - previous);
    if (low) {
      // Correct a halfway rounding when the remaining tail has the same sign.
      if (low * partials.at(-1) > 0 && (high + 2 * low) - high === 2 * low) high += 2 * low;
      break;
    }
  }
  return high;
}

function minerShares(target, weights) {
  const largest = Math.max(...weights);
  const relative = weights.map((weight) => weight / largest);
  const total = preciseSum(relative);
  const miners = [target, ...relative.map((weight) => (100 - target) * weight / total)];
  miners[miners.length - 1] = 100 - preciseSum(miners.slice(0, -1));
  if (miners.some((share) => !Number.isFinite(share) || share <= 0)) {
    throw new Error("Choose hashpower values that give every miner a positive share.");
  }
  return miners;
}

function configurations(config) {
  const dimensions = {
    hashrate: config.hashrates,
    fetchMs: config.fetchMs,
    persistenceMs: config.persistenceMs,
    privateRelay: config.comparePrivateRelay ? [false, true] : [Boolean(config.privateMiners.length)],
    networkModel: config.networkModels,
  };
  let combinations = [{}];
  for (const [key, values] of Object.entries(dimensions)) {
    combinations = combinations.flatMap((combination) => values.map((value) => ({ ...combination, [key]: value })));
  }
  return combinations;
}

function scenarioArgs(config, parameters, miners) {
  const ids = (list) => list.join(",") || "none";
  const rule = config.persistenceRule ?? "strict";
  const args = [
    "--json", "--runs", config.runs, "--seed", config.seed, "--miners", miners.join(","),
    "--initial-deficit", config.initialDeficit, "--submit-delay-ms", config.submitDelayMs,
    "--job-switch-ms", config.jobSwitchMs,
    "--first-seen", config.firstSeen, "--tie-policy", config.tiePolicy,
    "--skip-equal-work-fetch", Number(config.skipEqualWorkFetch),
    "--cached-miners", ids(config.cachedMiners), "--relay-miners", ids(config.relayMiners),
    "--private-miners", ids(parameters.privateRelay ? config.privateMiners : []),
    "--private-propagation-ms", config.privatePropagationMs,
    "--network-model", parameters.networkModel, "--peer-links", config.peerLinks.map((edge) => edge.join("-")).join(","),
    "--stale-source-peers", ids(config.staleSourcePeers), "--horizon-seconds", config.horizonSeconds,
    "--propagation-ms", config.propagationMs, "--stale-header-ms", config.staleHeaderMs,
    "--validation-ms", config.validationMs, "--fetch-ms", parameters.fetchMs,
    "--persistence-rule", rule, "--max-deficit", config.maxDeficit,
    "--block-reward", config.blockReward,
  ];
  if (rule !== "unlimited") args.push("--persistence-ms", parameters.persistenceMs);
  if (config.publicChildMs !== null) args.push("--public-child-ms", config.publicChildMs);
  if (config.fetchMiners !== null) args.push("--fetch-miners", ids(config.fetchMiners));
  if (config.serveMiners !== null) args.push("--serve-miners", ids(config.serveMiners));
  if (config.trialOffset) args.push("--trial-offset", config.trialOffset);
  if (config.trace) args.push("--trace-trials", "1");
  return args.map(String);
}

self.onmessage = async ({ data: config }) => {
  try {
    const run = await createForkRaceRunner();
    const plan = configurations(config);
    let nextProgress = 0;
    for (const [index, parameters] of plan.entries()) {
      const miners = minerShares(parameters.hashrate, config.otherWeights);
      const result = run(scenarioArgs(config, parameters, miners), completed => {
        const now = performance.now();
        if (now < nextProgress) return;
        nextProgress = now + 250;
        self.postMessage({ type: "progress", completedTrials: index * config.runs + completed });
      });
      if (result.model !== "conditional-fork-race" || result.model_version !== 7 || result.schema_version !== 2
          || result.cases?.length !== 6 || !Array.isArray(result.comparisons)) {
        throw new Error("The simulation returned an unexpected result format. Reload the page and try again.");
      }
      const id = "scenario-" + String(index + 1).padStart(3, "0");
      self.postMessage({ type: "scenario", scenario: { id, parameters, miners, result } });
    }
    self.postMessage({ type: "complete" });
  } catch (error) {
    self.postMessage({ type: "error", message: error.message || String(error) });
  }
};
