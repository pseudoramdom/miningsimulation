(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const number = new Intl.NumberFormat("en-US", { maximumFractionDigits: 3 });
  const format = (value) => number.format(value);
  const signed = (value) => value < 0 ? "−" + format(-value) : value > 0 ? "+" + format(value) : "0";
  const blocks = (value) => Math.abs(value) === 1 ? "block" : "blocks";
  const forks = (value) => value === 1 ? "fork" : "forks";
  const time = (ms) => format(ms / 1000) + " s";

  const perFork = new Intl.NumberFormat("en-US", { maximumFractionDigits: 6, signDisplay: "exceptZero" });
  const rate = value => perFork.format(value).replace("-", "−");

  let current;
  let original;
  let followupConfig;

  function totals(scenario) {
    const byRelay = {};
    for (const entry of scenario.result.cases) {
      const row = byRelay[entry.relay] ??= {};
      const rewards = entry.metrics.target_rewards;
      // Each observation is a whole block count. Recover the total from its reported mean.
      row[entry.policy] = Math.round(rewards.mean * rewards.count);
    }
    return byRelay;
  }

  function estimate(scenario, name, newOnly = false) {
    const row = scenario.result.comparisons.find(item => item.name === name);
    const metric = newOnly ? row?.target_new_reward_difference : row?.target_reward_difference;
    if (!Number.isFinite(metric?.mean)) return null;
    const trials = metric.count ?? scenario.result.trials;
    const count = newOnly ? row.nonzero_new_reward_trials : row.nonzero_reward_trials;
    // Recover whole blocks before testing the sign of a small gap.
    const total = Math.round(metric.mean * trials);
    const ci = count >= 30 && metric.ci95?.length === 2 && metric.ci95.every(Number.isFinite) ? metric.ci95 : null;
    return { total, trials, count, ci, uncertain: !ci || (ci[0] <= 0 && ci[1] >= 0) };
  }

  function gaps(scenario, newOnly = false) {
    const headers = estimate(scenario, "persist_minus_honest_headers", newOnly);
    const downloads = estimate(scenario, "persist_minus_honest_blocks", newOnly);
    const change = estimate(scenario, "added_persistence_incentive_blocks_vs_headers", newOnly);
    if (!headers || !downloads || !change) return null;
    const outcome = downloads.total > 0 ? (headers.total <= 0 ? "crossing" : "already")
      : downloads.total === 0 ? "tie" : change.total > 0 ? "narrowed" : "switch";
    return { headers, downloads, change, outcome };
  }

  function gapSentence(name, gap) {
    if (gap === 0) return `staying and switching earned ${name} the same number of blocks`;
    return gap < 0 ? `staying cost ${name} ${format(-gap)} ${blocks(gap)}`
      : `staying earned ${name} ${format(gap)} more ${blocks(gap)} than switching`;
  }

  function impactSentence({ headers, downloads, change }) {
    if (change.total === 0) return change.count
      ? "The changes across individual forks canceled out."
      : "Stale block relay left the block-count gap unchanged.";
    const amount = `${format(Math.abs(change.total))} ${blocks(change.total)}`;
    if (headers.total < 0 && downloads.total <= 0) {
      return `Stale block relay ${change.total > 0 ? "reduced" : "increased"} the cost of staying by ${amount}.`;
    }
    if (headers.total > 0 && downloads.total >= 0) {
      return `Stale block relay ${change.total > 0 ? "increased" : "reduced"} the advantage of staying by ${amount}.`;
    }
    return `Stale block relay shifted the gap by ${amount} in favor of ${downloads.total > 0 ? "staying" : "switching"}.`;
  }

  function gainAt({ headers, blocks }) {
    return { switch: blocks.honest - headers.honest, stay: blocks.persist - headers.persist };
  }

  function onlyDelayChanged(previous, next) {
    if (previous?.status !== "complete" || previous.scenario_count !== 1 || next.scenario_count !== 1) return false;
    const { fetchMs: before, ...base } = previous.config;
    const { fetchMs: after, ...settings } = next.config;
    return before[0] !== after[0] && JSON.stringify(base) === JSON.stringify(settings);
  }

  function coverage(scenario, relay) {
    const entry = scenario.result.cases.find(item => item.policy === "honest" && item.relay === relay);
    const metric = entry?.metrics.cached_hashrate_at_child_pct;
    if (!metric || !Number.isFinite(metric.count)) return { value: null, sample: "Not recorded" };
    const value = metric.count > 0 && Number.isFinite(metric.mean) ? format(metric.mean) + "%" : null;
    return { value, sample: `${format(metric.count)} ${forks(metric.count)}` };
  }

  function showCoverage(base, scenario, compare) {
    const table = $("rrCoverage");
    const header = table.tHead.rows[0].cells;
    header[1].hidden = !compare;
    header[1].textContent = time(base.parameters.fetchMs);
    header[2].textContent = time(scenario.parameters.fetchMs);
    ["headers", "blocks"].forEach((relay, index) => {
      const cells = table.tBodies[0].rows[index].cells;
      cells[1].hidden = !compare;
      [base, scenario].forEach((run, column) => {
        const { value, sample } = coverage(run, relay);
        const count = document.createElement("small");
        count.textContent = sample;
        cells[column + 1].replaceChildren(value ?? "—", count);
      });
    });
    const config = scenario.result.config;
    const when = config.initial_deficit ? "at the start" : config.public_child_ms != null
      ? `when A2 appeared at ${time(config.public_child_ms)}` : "when either branch first grew";
    $("rrGainNote").textContent = `Average share of hashpower held by miners with B’s block data ${when}. Counts show measured forks under the switch policy.`;
  }

  function showDelayComparison(base, scenario, target) {
    const before = totals(base);
    const after = totals(scenario);
    const start = time(base.parameters.fetchMs);
    const end = time(scenario.parameters.fetchMs);
    const table = $("rrDelayTable");
    table.tHead.rows[0].cells[1].textContent = start;
    table.tHead.rows[0].cells[2].textContent = end;
    const changes = ["headers", "blocks"].map((relay, index) => {
      return ["honest", "persist"].map((policy, column) => {
        const cells = table.tBodies[0].rows[index * 2 + column].cells;
        const delta = after[relay][policy] - before[relay][policy];
        cells[1].textContent = format(before[relay][policy]);
        cells[2].textContent = format(after[relay][policy]);
        cells[3].textContent = signed(delta);
        return delta;
      });
    });
    const changed = changes.flat().filter(delta => delta !== 0);
    const sameEffect = changes.every(([switched, stayed]) => switched === stayed);
    const describe = delta => delta === 0 ? "the same number of blocks"
      : `${format(Math.abs(delta))} ${delta > 0 ? "more" : "fewer"} ${blocks(delta)}`;
    const gains = gainAt(after);
    const first = coverage(base, "blocks").value;
    const last = coverage(scenario, "blocks").value;
    const timing = first && last && first !== last
      ? ` When the miner switched under stale block relay, the average share of hashpower holding B went from ${first} to ${last}.` : "";
    let effect;
    if (!changed.length) {
      effect = "The four accepted block totals stayed the same." + timing + " Timing can change without changing which blocks miners build on.";
    } else if (changed.length === 1) {
      const mode = changes[0].some(Boolean) ? "stale header relay" : "stale block relay";
      const choice = changes.some(([switched]) => switched) ? "switching" : "staying";
      effect = `With ${mode}, ${choice} earned ${target} ${describe(changed[0])}. The other three totals stayed the same.`;
    } else if (sameEffect) {
      effect = `For both choices, ${target} earned ${describe(changes[0][0])} with stale header relay and ${describe(changes[1][0])} with stale block relay.`;
    } else {
      effect = `${changed.length} of the four accepted block totals changed. The effect depended on the mining choice.`;
    }
    $("rrDelaySummary").textContent = `We changed only the delay, from ${start} to ${end}. ${effect}`;
    const values = gains.switch === gains.stay ? `${signed(gains.stay)} ${blocks(gains.stay)} for both choices`
      : `${signed(gains.switch)} ${blocks(gains.switch)} for switching and ${signed(gains.stay)} for staying`;
    $("rrGains").textContent = `At ${end}, the difference between stale block relay and stale header relay was ${values}.`;
  }

  function showFollowup(result, scenario, target) {
    const base = original.scenarios[0];
    const baseTime = base.parameters.fetchMs;
    const currentTime = scenario.parameters.fetchMs;
    const compare = currentTime !== baseTime;
    $("rrFollowup").classList.toggle("rr-compared", compare);
    $("rrDelayComparison").hidden = !compare;
    $("rrDelaySummary").hidden = !compare;
    if (compare) showDelayComparison(base, scenario, target);
    showCoverage(base, scenario, compare);
    const choices = [100, 1000, 5000, 10000, 30000, 60000];
    const alternatives = choices.filter(ms => ms !== currentTime && ms !== baseTime);
    const delay = $("rrDelay");
    delay.replaceChildren(...alternatives.map(ms => new Option(`${format(ms / 1000)} ${ms === 1000 ? "second" : "seconds"}`, String(ms))));
    const next = scenario.result.trials === 1 && currentTime === 1000
      ? alternatives[0] : alternatives.find(ms => ms >= Math.max(5000, currentTime + 1)) ?? alternatives[0];
    delay.value = String(next);
    $("rrReplayNote").textContent = `This run used ${time(currentTime)}. Keep the same discoveries and compare the next run with the ${time(baseTime)} baseline.`;
    $("rrRerun").textContent = "Rerun experiment";
  }

  function showPayoffs({config, comparisons}) {
    $("rrEconomics").hidden = config.block_reward == null;
    if ($("rrEconomics").hidden) return;
    $("rrMultiplier").textContent = "B pays " + config.block_reward + "×";
    const body = $("rrPayoffs");
    body.replaceChildren();
    const labels = {
      persist_minus_honest_off: "Ordinary relay",
      persist_minus_honest_headers: "Stale header relay",
      persist_minus_honest_blocks: "Stale block relay",
      added_persistence_incentive_blocks_vs_headers: "Block relay − header relay",
    };
    for (const [name, label] of Object.entries(labels)) {
      const row = body.insertRow();
      row.hidden = name === "persist_minus_honest_off" && !$("frShowOrdinary").checked;
      const heading = document.createElement("th");
      heading.scope = "row";
      heading.textContent = label;
      row.append(heading);
      const paired = comparisons.find(entry => entry.name === name);
      row.insertCell().textContent = rate(paired.target_value_difference.mean);
      row.insertCell().textContent = rate(paired.marginal_share_incentive.mean);
    }
    $("rrValueNote").textContent = "The reward gap is the extra value earned by staying. Only B pays the multiplier. All other accepted blocks pay one unit.";
    $("rrShareNote").textContent = "The share incentive subtracts " + format(config.hashrates_pct[0])
      + "% of the network’s change in reward value. A positive result favors staying for a miner who normally earns that share.";
  }

  function showBenchmark({config, cases, comparisons}) {
    const note = $("rrBenchmark");
    if (config.network_model !== "direct" || config.initial_deficit !== 1 || config.max_deficit !== 1
        || config.propagation_ms || config.validation_ms || config.job_switch_ms || config.submit_delay_ms
        || config.tie_policy === "own-block-first" || config.cached_miners.length !== config.hashrates_pct.length - 1) return;
    const p = config.hashrates_pct[0] / 100;
    const x = (config.persistence_ms ?? 0) / config.block_interval_ms;
    const expected = window.forkRaceLab.instantBenchmarks(p, x, config.block_reward)[config.persistence_rule];
    const actual = cases.find(item => item.relay === "blocks" && item.policy === "persist").metrics;
    const paired = comparisons.find(entry => entry.name === "persist_minus_honest_blocks");
    const pct = value => (100 * value).toFixed(4) + "%";
    note.textContent = "With instant delivery, the predicted gap is " + rate(expected.gap)
      + " reward units per fork and the predicted share incentive is " + rate(expected.marginal)
      + ". The simulation gave " + rate(paired.target_value_difference.mean) + " and "
      + rate(paired.marginal_share_incentive.mean) + ". B won in " + pct(actual.rescued.probability)
      + " of forks against a prediction of " + pct(expected.win) + ".";
    note.hidden = false;
  }

  function showEvidence(displacementGroups, cases, counts, { downloads, change }) {
    const modes = ["off", "headers", "blocks"];
    const table = $("rrTable");
    const rows = table.tBodies[0].rows;
    modes.forEach((mode, index) => {
      const { honest, persist } = counts[mode];
      rows[index].hidden = mode === "off" && !$("frShowOrdinary").checked;
      rows[index].cells[1].textContent = format(honest);
      rows[index].cells[2].textContent = format(persist);
      rows[index].cells[3].textContent = signed(persist - honest);
    });
    const gain = gainAt(counts);
    const cells = table.tFoot.rows[0].cells;
    cells[1].textContent = signed(gain.switch);
    cells[2].textContent = signed(gain.stay);
    cells[3].textContent = signed(gain.stay - gain.switch);

    for (const row of $("rrDisplacement").tBodies[0].rows) {
      const group = displacementGroups.find(item => item.name === row.dataset.group);
      row.cells[1].textContent = format(group.trials);
      row.cells[2].textContent = signed(group.target_reward_difference_sum);
    }

    const interval = gap => gap.ci.map(rate).join(" to ");
    const payoff = downloads.ci
      ? `The approximate paired 95% confidence interval for the block-count gap under stale block relay is ${interval(downloads)} blocks per fork.`
        + (downloads.uncertain ? " It includes zero, so the sample leaves the better choice uncertain." : "")
      : "Too few forks gave different block counts for staying and switching to reliably estimate the gap under stale block relay.";
    const effect = change.ci ? `For the change in the gap, the interval is ${interval(change)}.`
      : change.count === 0 ? "Rare effects can go unseen. An observed zero does not rule out a change in the gap."
      : "Too few forks changed the gap to estimate the average effect of stale block relay reliably.";
    $("rrUncertainty").textContent = downloads.trials === 1
      ? "One fork illustrates how the reward can change. More paired forks are needed to estimate the average gap."
      : payoff + " " + effect;

    const unresolved = cases.map(item => item.metrics.unresolved.successes);
    const low = Math.min(...unresolved);
    const high = Math.max(...unresolved);
    const open = low === high ? `${format(low)} ${forks(low)} remained unresolved in each case.`
      : `The number of unresolved forks ranged from ${format(low)} to ${format(high)} across the cases shown.`;
    const resolution = $("rrResolution");
    resolution.textContent = high ? open + " Only blocks on the shared chain count toward rewards."
      : "All nodes agreed on the final tip in every case.";
    const split = relay => {
      const {metrics} = cases.find(item => item.policy === "persist" && item.relay === relay);
      return metrics.unresolved.count - metrics.convergence_ms_including_settlement.count;
    };
    const headers = split("headers"), early = split("blocks");
    if (headers || early) {
      resolution.append(" When the miner stayed, workers still mined on opposite branches in "
        + format(headers) + " " + forks(headers) + " with stale header relay and " + format(early)
        + " with stale block relay. A longer discovery window can change their outcomes.");
    }
  }

  function showSingle(result, refreshFollowup = true) {
    const scenario = result.scenarios[0];
    const { trials } = scenario.result;
    const target = result.config.minerNames[0];
    const counts = totals(scenario);
    const metrics = gaps(scenario);
    const { headers, downloads, change } = metrics;
    const cases = window.forkRaceLab.visibleCases(scenario.result.cases);
    const allOpen = cases.every(item => item.metrics.unresolved.successes === trials);
    const [winner, alternative] = downloads.total > 0 ? ["staying", "switching"] : ["switching", "staying"];
    $("rrHeadline").textContent = allOpen ? "Every fork was still unresolved at the cutoff"
      : downloads.total === 0 ? "Staying and switching tied with stale block relay"
      : `With stale block relay, ${winner} earned ${format(Math.abs(downloads.total))} more ${blocks(downloads.total)} than ${alternative}`;
    if (!allOpen && (scenario.result.config.block_reward ?? 1) !== 1) {
      const payoff = scenario.result.comparisons.find(item => item.name === "persist_minus_honest_blocks").target_value_difference.mean;
      $("rrHeadline").textContent = "With stale block relay, staying " + (payoff === 0 ? "and switching paid the same"
        : (payoff > 0 ? "gained " : "cost ") + rate(Math.abs(payoff)).replace("+", "") + " reward units per fork");
    }
    const summary = $("rrSummary");
    summary.textContent = `With stale header relay, ${gapSentence(target, headers.total)}.`;
    if (trials > 1) {
      const quantity = document.createElement("strong");
      quantity.textContent = `${format(change.count)} of ${format(trials)} forks.`;
      summary.append(" Stale block relay changed the block-count gap in ", quantity);
    }
    $("rrEarned").textContent = "Accepted blocks for " + target;
    $("rrTime").textContent = `${time(scenario.parameters.fetchMs)} download · ${window.forkRaceLab.scenarioPersistence(scenario)}`;
    showPayoffs(scenario.result);
    showBenchmark(scenario.result);
    showEvidence(scenario.result.displacement_groups, cases, counts, metrics);
    $("rrImpact").textContent = impactSentence(metrics);
    const scope = $("rrScope");
    scope.textContent = `The average gap per fork was ${rate(headers.total / trials)} blocks with stale header relay`
      + ` and ${rate(downloads.total / trials)} with stale block relay (ΔG = ${rate(change.total / trials)}).`
      + " Totals include accepted initial blocks. These runs cannot estimate how often forks occur on Bitcoin.";
    if (original && result !== original) scope.append(` The JSON download contains this ${time(scenario.parameters.fetchMs)} run.`);
    $("rrSingle").hidden = false;
    if (refreshFollowup && result.status === "complete" && $("rrBenchmark").hidden) {
      original ??= result;
      showFollowup(result, scenario, target);
      $("rrFollowup").hidden = false;
    }
  }

  function showSweep({ scenarios, scenario_count: total }) {
    const counts = { crossing: 0, already: 0, narrowed: 0, switch: 0, tie: 0 };
    let uncertain = 0;
    for (const scenario of scenarios) {
      const { headers, downloads, outcome } = gaps(scenario);
      counts[outcome]++;
      if (headers.uncertain || downloads.uncertain) uncertain++;
    }
    $("rrHeadline").textContent = `Staying led with stale block relay in ${counts.crossing + counts.already} of ${scenarios.length} completed settings`;
    const settings = n => `${n} ${n === 1 ? "setting" : "settings"}`;
    const summary = [];
    if ((scenarios[0].result.config.block_reward ?? 1) !== 1) {
      $("rrHeadline").textContent = "Staying won more blocks with stale block relay in " + (counts.crossing + counts.already) + " settings";
      const gains = scenarios.filter(({result}) => result.comparisons.find(item =>
        item.name === "persist_minus_honest_blocks").target_value_difference.mean > 0);
      summary.push("With B worth " + scenarios[0].result.config.block_reward + "×, staying paid more in "
        + settings(gains.length) + " with stale block relay.");
    }
    if (counts.crossing) summary.push(`Stale block relay turned a loss or tie for staying into a lead in ${settings(counts.crossing)}.`);
    if (counts.already) summary.push(`Staying led under both policies in ${settings(counts.already)}.`);
    const switched = counts.narrowed + counts.switch;
    if (switched) summary.push(`Switching earned more blocks in ${settings(switched)}.`);
    if (counts.narrowed) summary.push(`Stale block relay narrowed that lead in ${counts.narrowed} of ${switched}.`);
    if (counts.tie) summary.push(`Both choices tied with stale block relay in ${settings(counts.tie)}.`);
    if (uncertain) summary.push(`In ${uncertain} of ${total} settings, at least one gap had too few differences or a 95% interval including zero.`);
    summary.push("Totals include initial blocks. Each interval applies to one comparison.");
    $("rrSummary").textContent = summary.join(" ");
  }

  function update(result) {
    if (result !== current) {
      if (result !== original && result.config !== followupConfig) {
        original = !result.published && onlyDelayChanged(current, result) ? current : null;
      }
      current = result;
    }
    const done = result.completed_scenarios;
    const total = result.scenario_count;
    const runStatus = { running: "Running", complete: "Run complete", cancelled: "Run cancelled", error: "Run failed" };
    $("rrStatus").textContent = result.published ? "Published results" : runStatus[result.status];
    $("rrSettings").textContent = `/ ${format(result.config.runs)} ${forks(result.config.runs)}${total > 1 ? " per configuration" : ""} / Seed ${result.config.seed}`;
    if (result.config.trialOffset) $("rrSettings").textContent += " / First trial " + result.config.trialOffset;
    if (total === 1) $("rrSettings").textContent += ` / ${time(result.config.fetchMs[0])} download`;
    else $("rrSettings").textContent += ` / ${window.forkRaceLab.persistenceLabel(result.config.persistenceRule)}`;
    $("rrDelaySummary").hidden = true;
    $("rrBenchmark").hidden = true;
    $("rrSingle").hidden = true;
    $("rrFollowup").hidden = true;
    $("rrRestore").hidden = !original || original === result || result.status === "running";
    if (!$("rrRestore").hidden) $("rrRestore").textContent = `View original ${time(original.scenarios[0].parameters.fetchMs)} result`;
    if (total === 1 && done === 1 && result.status !== "running") {
      showSingle(result);
      return;
    }
    if (result.status === "complete") {
      showSweep(result);
    } else {
      $("rrHeadline").textContent = { running: "Replaying the forks…", cancelled: "Experiment cancelled.", error: "The experiment stopped." }[result.status];
      $("rrSummary").textContent = done ? `${format(done)} of ${format(total)} configurations finished. You can inspect and download the completed results.`
        : result.status === "running" ? "Each trial replays the same discoveries for staying and switching under each relay policy." : "No configuration finished in this run.";
    }
  }

  $("frShowOrdinary").addEventListener("change", () => {
    if (!$("rrSingle").hidden) showSingle(current, false);
  });
  $("rrRerun").addEventListener("click", () => {
    if (!original || current.status === "running") return;
    followupConfig = { ...original.config, fetchMs: [Number($("rrDelay").value)] };
    try {
      window.forkRaceLab.runConfig(followupConfig);
    } finally {
      followupConfig = null;
    }
  });
  $("rrRestore").addEventListener("click", () => {
    if (original && current.status !== "running") window.forkRaceLab.showCompleted(original);
  });
  window.forkRaceResults = { update, gaps };
})();
