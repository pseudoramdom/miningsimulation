(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const browser = window.forkRaceBrowser;
  const dimensions = {
    hashrate: { label: "Target hashpower", unit: "%", config: "hashrates", scale: 1 },
    fetchMs: { label: "Block download time", unit: "seconds", config: "fetchMs", scale: 1000 },
    persistenceMs: { label: "Extra mining time", unit: "seconds", config: "persistenceMs", scale: 1000 },
    privateRelay: { label: "Private relay group", unit: "", scale: 1 },
    networkModel: { label: "Network delivery", unit: "", config: "networkModels" },
  };
  const networkLabels = { direct: "Direct delivery", forwarding: "Peer-to-peer forwarding" };
  const relayLabels = { off: "Ordinary relay", headers: "Stale header relay", blocks: "Stale block relay" };
  const relayColors = { off: "var(--ink-muted)", headers: "var(--accent)", blocks: "var(--hue-tip)", incentive: "var(--hue-important)" };
  const poolNames = ["Bob", "Alice", "Charlie", "Dana", "Eve", "Frank", "Grace"];
  const replaySeed = "42";
  const query = new URLSearchParams(location.search);
  const studyData = JSON.parse($("studyData").textContent);
  const draws = new Map(studyData.replays.map(draw => {
    const args = draw.arguments;
    const arg = flag => args.includes(flag) ? args[args.indexOf(flag) + 1] : null;
    const config = {
      seed: arg("--seed"), trialOffset: Number(arg("--trial-offset")), runs: 1,
      fetchMs: [Number(arg("--fetch-ms"))], horizonSeconds: Number(arg("--horizon-seconds")),
      persistenceRule: arg("--persistence-rule"), persistenceMs: [Number(arg("--persistence-ms"))],
      firstSeen: arg("--first-seen") ?? "b", tiePolicy: arg("--tie-policy") ?? "first-seen",
      publicChildMs: arg("--public-child-ms") === null ? null : Number(arg("--public-child-ms")),
      cachedMiners: arg("--cached-miners") === "none" ? [] : arg("--cached-miners").split(",").map(Number),
    };
    return [draw.name, { config, draw }];
  }));
  const comparedInputs = [["frFetch", "fetchMs"], ["frPersistence", "persistenceMs"]];
  let presetConfig;
  let nextMinerId = 0;
  const model = {
    result: null, running: false,
    renderedCount: -1, selected: null, filters: {}, formVersion: 0, runVersion: 0,
    miners: [], targetId: null, sourcePeerIds: [],
    sweeps: {
      hashrate: { enabled: false, values: [20, 30, 40] },
      fetchMs: { enabled: false, values: [0.1, 1, 5] },
      persistenceMs: { enabled: false, values: [10, 60, 300] },
    },
  };

  const escape = (value) => String(value).replace(/[&<>"']/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#039;" }[character]));
  const number = (value, digits = 5) => Number.isFinite(value)
    ? value.toLocaleString(undefined, { maximumFractionDigits: digits }) : "—";
  const seconds = (value) => `${number(value / 1000, 3)} s`;
  const dimensionValue = (key, value) => key === "networkModel" ? networkLabels[value] || value : key === "privateRelay" ? value ? "Enabled" : "Disabled" : number(value / dimensions[key].scale, 6);
  const parameterValue = (scenario, key) => key === "networkModel" ? scenario.parameters.networkModel ?? scenario.result.config.network_model ?? "direct" : key === "privateRelay" ? Number(Boolean(scenario.parameters.privateRelay ?? scenario.result.config.private_miners?.length)) : scenario.parameters[key];
  const targetMiner = () => model.miners.find((miner) => miner.id === model.targetId);
  const minerName = (miner, index = 0) => miner?.name.trim() || `Miner ${index + 1}`;

  function instantBenchmarks(p, x, rho = 1) {
    // Sum the Poisson tails backwards to retain precision for rare wins.
    const tail = [Math.exp(-x)];
    for (let n = 1; n <= x || tail[n - 1] > 1e-20; ++n) tail.push(tail[n - 1] * x / n);
    for (let n = tail.length - 2; n >= 1; --n) tail[n] += tail[n + 1];

    const q = 1 - p, repeat = p * q;
    let strictWin = 0, tieWin = 0, strictGap = 0, tieGap = 0, chain = 0;
    for (let k = 1, reach = p; 2 * k - 1 < tail.length; ++k, reach *= repeat) {
      const tie = reach * tail[2 * k - 1];
      const strict = p * reach * (tail[2 * k] ?? 0);
      const extended = p * tie;
      chain -= tie;
      strictWin += strict;
      tieWin += extended;
      strictGap += (k + 1) * strict - tie;
      tieGap += (k + 1) * extended - tie;
    }
    const d = 1 - repeat, win = p * p / d;
    function payoff(win, blocks, length) {
      const premium = (rho - 1) * win;
      const gap = blocks + premium;
      return {win, gap, marginal: gap - p * (length + premium)};
    }
    return {
      strict: payoff(strictWin, strictGap, chain),
      "resolve-tie": payoff(tieWin, tieGap, chain),
      unlimited: payoff(win, win - p * q * q / (d * d), -p / d),
    };
  }

  function persistenceLabel(rule = "strict", deadline) {
    if (rule === "unlimited") return "No deadline";
    const label = rule === "resolve-tie" ? "Resolve a tie" : "Strict deadline";
    return deadline ? `${label} (${deadline})` : label;
  }

  function scenarioPersistence(scenario) {
    return persistenceLabel(scenario.result.config.persistence_rule, seconds(scenario.parameters.persistenceMs));
  }

  function edited() {
    model.formVersion++;
    validateForm();
    updateSummary();
  }

  function newMiner(name, hashrate) {
    return { id: nextMinerId++, name, hashrate, cached: false, relay: true, private: false, fetch: true, serve: true };
  }

  function renderMinerSetup() {
    renderMiners();
    updateMinerSummary();
    renderNetworkSettings();
  }

  function renderMiners() {
    $("frMinerRows").innerHTML = model.miners.map((miner, index) => {
      const name = escape(minerName(miner, index));
      const target = miner.id === model.targetId;
      return `<tr data-miner-id="${miner.id}" class="${target ? "fr-target-row" : ""}">
        <td class="editor-miner"><div><input type="radio" name="frTarget" value="${miner.id}" aria-label="Study ${name}" ${target ? "checked" : ""}><label class="fr-sr-only" for="frName-${miner.id}">Miner ${index + 1} name</label><input id="frName-${miner.id}" data-property="name" value="${escape(miner.name)}" maxlength="80" type="text" autocomplete="off"></div></td>
        <td class="fr-share-cell"><label class="fr-sr-only" for="frShare-${miner.id}">${name} hashpower (%)</label><div class="fr-percent"><input id="frShare-${miner.id}" data-property="hashrate" type="number" min="1" max="99" step="1" value="${Number.isFinite(miner.hashrate) ? miner.hashrate : ""}"><span>%</span></div></td>
        <td class="editor-start"><span class="fr-mobile-label">Starts on </span><span class="editor-block"></span></td>
        <td class="fr-property-cell"><label><input data-property="cached" type="checkbox" aria-label="${name} already has the stale block" ${target || miner.cached ? "checked" : ""} ${target ? "disabled" : ""}><span class="fr-mobile-label">Has checked B</span></label></td>
        <td class="fr-property-cell"><label><input data-property="relay" type="checkbox" aria-label="${name} receives public stale-tip relay" ${miner.relay ? "checked" : ""}><span class="fr-mobile-label">Public relay</span></label></td>
        <td class="fr-property-cell" data-private-column ${$("frPrivateEnabled").checked ? "" : "hidden"}><label><input data-property="private" type="checkbox" aria-label="${name} joins the private relay group" ${miner.private ? "checked" : ""}><span class="fr-mobile-label">Private relay group</span></label></td>
        <td class="fr-remove-cell"><button type="button" data-remove-miner="${miner.id}" aria-label="Remove ${name}" ${model.miners.length <= 2 ? "disabled" : ""}><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8"/></svg></button></td>
      </tr>`;
    }).join("");
    $("frAddMiner").disabled = model.miners.length >= 32;
    renderPrivateSettings();
    renderBodyRoles();
  }

  function renderBodyRoles() {
    const customFetch = $("frCustomFetch").checked;
    const forwarding = $("frNetworkModel").value !== "direct";
    $("frServeOption").hidden = !forwarding;
    $("frServeHeading").hidden = !forwarding;
    $("frCustomServe").disabled = !forwarding;
    const customServe = forwarding && $("frCustomServe").checked;
    const participants = model.miners.filter((miner) => miner.relay);
    $("frRoleTable").hidden = !(customFetch || customServe) || !participants.length;
    $("frRoleEmpty").hidden = !(customFetch || customServe) || Boolean(participants.length);
    $("frRoleRows").innerHTML = participants.map((miner) => {
      const name = escape(minerName(miner, model.miners.indexOf(miner)));
      const cell = (role, custom) => `<td><input data-role="${role}" type="checkbox" aria-label="${name} can ${role} stale blocks" ${custom ? "" : "disabled"} ${!custom || miner[role] ? "checked" : ""}></td>`;
      return `<tr data-miner-id="${miner.id}"><th scope="row">${name}</th>${cell("fetch", customFetch)}${forwarding ? cell("serve", customServe) : ""}</tr>`;
    }).join("");
  }

  function initialTieChoice() {
    return $("frTiePolicy").value === "own-block-first" ? "B" : $("frFirstSeen").value.toUpperCase();
  }

  function renderStartingFork() {
    const controlled = $("frDeficit").value === "controlled";
    const behind = $("frDeficit").value === "1";
    $("frFirstSeenField").hidden = behind;
    $("frFirstSeen").disabled = behind;
    $("frTiePolicyHelp").textContent = $("frTiePolicy").value === "own-block-first"
      ? "Prefer the target’s own block when it ties another miner’s tip, even if the target saw the other block first."
      : "Keep the first validated tip when another block ties it. Other miners always use this rule.";
    $("frPublicChildField").hidden = !controlled;
    $("frPublicChild").disabled = !controlled;
    $("frForkHelp").textContent = controlled
      ? "A2 extends A at the time below, giving B a fixed window to spread."
      : behind
        ? "A2 already exists. The target decides immediately whether to stay on B."
        : "Both blocks are available to the target at the start. Persistence applies only after B falls behind.";
  }

  function renderPrivateSettings() {
    const enabled = $("frPrivateEnabled").checked;
    $("frPrivateOptions").hidden = !enabled;
    document.querySelectorAll("[data-private-column]").forEach((cell) => { cell.hidden = !enabled; });
    $("frPrivatePropagation").disabled = !enabled;
    $("frComparePrivate").disabled = !enabled;
  }

  function peerLinks() {
    const layout = $("frPeerLayout").value;
    const ids = model.miners.map((miner) => miner.id);
    const edges = [];
    for (let a = 0; a < ids.length; a++) {
      for (let b = a + 1; b < ids.length; b++) {
        if (layout === "complete" || b === a + 1 || layout === "ring" && a === 0 && b === ids.length - 1) edges.push([ids[a], ids[b]]);
      }
    }
    return edges;
  }

  function canonicalLinks(edges) {
    return edges.map((edge) => [...edge].sort((a, b) => a - b)).sort(([a, b], [c, d]) => a - c || b - d);
  }

  function renderNetworkSettings() {
    const ids = new Set(model.miners.map((miner) => miner.id));
    const hadSource = model.sourcePeerIds.length > 0;
    model.sourcePeerIds = model.sourcePeerIds.filter((id) => ids.has(id));
    if (hadSource && !model.sourcePeerIds.length) {
      const source = model.miners.find((miner) => miner.id !== model.targetId);
      model.sourcePeerIds = source ? [source.id] : [];
      $("frNetworkResetNote").textContent = `The connected source miner was removed. The external source now connects to ${source ? minerName(source) : "no miners"}.`;
      $("frNetworkResetNote").hidden = false;
    }
    const selected = $("frNetworkModel").value;
    const forwarding = selected !== "direct";
    $("frNetworkOptions").hidden = !forwarding;
    $("frPeerLayout").disabled = !forwarding;
    $("frSkipEqualWorkFetch").disabled = !forwarding;
    $("frStaleSource").disabled = !forwarding;
    $("frNetworkHelp").textContent = selected === "direct"
      ? "Every newly mined block goes straight to every other miner."
      : selected === "compare" ? "Compare direct delivery with the peer network below using the same discoveries."
        : "Blocks travel between connected miners. A miner can know about a competing branch without passing it on.";
    $("frPropagationLabel").textContent = selected === "forwarding" ? "Delivery per peer link" : "New block delivery";
    $("frPropagationHelp").textContent = !forwarding
      ? "Time for a newly mined block to reach each other miner."
      : "Each hop adds this much delay. Direct delivery takes one hop.";
    $("frStaleHeaderHelp").textContent = forwarding
      ? "Time per hop to announce a competing block. The block data travels separately."
      : "Time to learn that a competing block exists, before receiving its data.";
    $("frFetchHelp").textContent = forwarding
      ? "Time to fetch each missing block from a peer. Requests can run in parallel."
      : "Time to fetch a missing block. Blocks already on hand skip this delay.";
    const sourceOptions = model.miners.map((miner, index) => `<option value="${miner.id}">${escape(minerName(miner, index))}</option>`);
    const multiple = model.sourcePeerIds.length > 1 && model.sourcePeerIds.length !== model.miners.length;
    $("frStaleSource").innerHTML = `${sourceOptions.join("")}<option value="all">Every miner</option><option value="none">No connected miners</option>${multiple ? '<option value="subset">Selected miners</option>' : ""}`;
    $("frStaleSource").value = !model.sourcePeerIds.length ? "none" : model.sourcePeerIds.length === model.miners.length ? "all" : multiple ? "subset" : String(model.sourcePeerIds[0]);
    const edges = peerLinks();
    const layout = $("frPeerLayout").value;
    $("frPeerDescription").textContent = layout === "complete" ? "Every miner is connected to every other miner."
        : `${layout === "ring" ? "A ring" : "A line"} follows the miner list’s order. Choosing a different target keeps these links unchanged.`;
    $("frPeerMapSummary").textContent = `See named connections · ${edges.length} links`;
    const names = new Map(model.miners.map((miner, index) => [miner.id, minerName(miner, index)]));
    $("frPeerMap").innerHTML = model.miners.map((miner) => {
      const neighbors = edges.flatMap(([a, b]) => a === miner.id ? [b] : b === miner.id ? [a] : []);
      return `<div><dt>${escape(names.get(miner.id))}</dt><dd>${neighbors.map((id) => escape(names.get(id))).join(", ") || "No connected miners"}</dd></div>`;
    }).join("");
  }

  function updateMinerSummary() {
    const total = model.miners.reduce((sum, miner) => sum + miner.hashrate, 0);
    $("frTotal").textContent = `${number(total, 3)}%`;
    $("frTotal").classList.toggle("fr-invalid", total !== 100);
    const target = targetMiner();
    $("frTargetNote").textContent = `${minerName(target)} always holds a copy of B.`;
    const behind = $("frDeficit").value === "1";
    for (const [index, miner] of model.miners.entries()) {
      const name = minerName(miner, index);
      const row = $("frMinerRows").querySelector(`[data-miner-id="${miner.id}"]`);
      if (!row) continue;
      const start = row.querySelector(".editor-block");
      const isTarget = miner.id === model.targetId;
      start.textContent = isTarget ? (behind ? "B displaced" : "Block " + initialTieChoice()) : (behind ? "Block A2" : "Block A");
      start.classList.toggle("on-b", isTarget && (behind || initialTieChoice() === "B"));
      row.querySelector('[name="frTarget"]').setAttribute("aria-label", `Study ${name}`);
      row.querySelector(`label[for="frShare-${miner.id}"]`).textContent = `${name} hashpower (%)`;
      row.querySelector('[data-property="cached"]').setAttribute("aria-label", `${name} already has the stale block`);
      row.querySelector('[data-property="relay"]').setAttribute("aria-label", `${name} receives public stale-tip relay`);
      row.querySelector('[data-property="private"]').setAttribute("aria-label", `${name} joins the private relay group`);
      row.querySelector('[data-remove-miner]').setAttribute("aria-label", `Remove ${name}`);
    }
  }

  function renderSweeps() {
    const rule = $("frPersistenceRule").value;
    const unlimited = rule === "unlimited";
    $("frPersistenceRuleHelp").textContent = {
      strict: "Stop mining B at the deadline if it is still behind or tied.",
      "resolve-tie": "At the deadline, switch if B is behind. If the branches are tied, keep mining B until one takes the lead.",
      unlimited: "Keep mining B without a timer. The maximum deficit and simulation duration still apply.",
    }[rule];
    $("frPersistenceField").hidden = unlimited;
    if (unlimited) model.sweeps.persistenceMs.enabled = false;
    $("frSweepDimensions").innerHTML = Object.entries(model.sweeps).map(([key, sweep]) => {
      if (unlimited && key === "persistenceMs") return "";
      const dim = dimensions[key];
      return `<div class="fr-sweep-dimension">
        <label class="fr-check-label"><input type="checkbox" data-sweep-toggle="${key}" ${sweep.enabled ? "checked" : ""}>Vary ${dim.label.toLowerCase()}</label>
        <div class="fr-sweep-values" ${sweep.enabled ? "" : "hidden"}>
          ${sweep.values.map((value, index) => `<div class="fr-sweep-value"><label class="fr-sr-only" for="frSweep-${key}-${index}">${dim.label} value ${index + 1} (${dim.unit})</label><input id="frSweep-${key}-${index}" data-sweep-key="${key}" data-sweep-index="${index}" type="number" min="${key === "hashrate" ? "0.001" : "0"}" max="${key === "hashrate" ? "99.999" : "86400"}" step="0.001" value="${value}"><span>${key === "hashrate" ? "%" : "s"}</span><button type="button" data-remove-value="${key}" data-value-index="${index}" aria-label="Remove ${dim.label.toLowerCase()} value ${index + 1}" ${sweep.values.length <= 1 ? "disabled" : ""}><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8"/></svg></button></div>`).join("")}
          <button type="button" class="fr-add-value" data-add-value="${key}" ${sweep.values.length >= 128 ? "disabled" : ""}>Add value</button>
        </div>
      </div>`;
    }).join("");
    $("frHashSweepHelp").hidden = !model.sweeps.hashrate.enabled;
    for (const [id, key] of comparedInputs) {
      const enabled = model.sweeps[key].enabled;
      $(id).disabled = enabled || (unlimited && key === "persistenceMs");
      $(id).parentElement.hidden = enabled;
      $(`${id}Compared`).hidden = !enabled;
    }
  }

  function whole(id, label, minimum, maximum) {
    const raw = $(id).value.trim();
    if (!/^\d+$/.test(raw)) throw new Error(`${label}: enter a whole number.`);
    const value = Number(raw);
    if (!Number.isSafeInteger(value) || value < minimum || value > maximum) throw new Error(`${label}: use a value from ${minimum} to ${maximum}.`);
    return value;
  }

  function duration(raw, label) {
    if (String(raw).trim() === "") throw new Error(`${label}: enter a time in seconds.`);
    const value = Number(raw);
    const milliseconds = Math.round(value * 1000);
    if (!Number.isFinite(value) || value < 0 || value > 86400 || Math.abs(milliseconds - value * 1000) > 1e-7) {
      throw new Error(`${label}: use 0–86,400 seconds with up to three decimal places.`);
    }
    return milliseconds;
  }

  function dimensionValues(key, fallback) {
    const sweep = model.sweeps[key];
    if (!sweep.enabled) return [fallback];
    const label = dimensions[key].label;
    const values = sweep.values.map((raw) => {
      if (key !== "hashrate") return duration(raw, label);
      const value = Number(raw);
      if (String(raw).trim() === "" || !Number.isFinite(value) || value <= 0 || value >= 100) throw new Error(`${label}: comparison values must be above 0 and below 100%.`);
      return value;
    });
    if (!values.length || values.length > 128) throw new Error(`${label}: enter between 1 and 128 values.`);
    if (new Set(values).size !== values.length) throw new Error(`${label}: remove duplicate comparison values.`);
    return values.sort((a, b) => a - b);
  }

  function payload() {
    if (model.miners.length < 2 || model.miners.length > 32) throw new Error("Use between 2 and 32 miners for a fork race.");
    if (model.miners.some((miner) => !Number.isInteger(miner.hashrate) || miner.hashrate < 1 || miner.hashrate > 99)) throw new Error("Each miner needs a whole-number hashpower from 1% to 99%.");
    if (model.miners.reduce((sum, miner) => sum + miner.hashrate, 0) !== 100) throw new Error("Adjust the miners’ hashpower so the network total is 100%.");
    if (model.miners.some((miner) => !miner.name.trim() || miner.name.trim().length > 80)) throw new Error("Give every miner a name of 1–80 characters.");
    const targetIndex = model.miners.findIndex((miner) => miner.id === model.targetId);
    if (targetIndex < 0) throw new Error("Choose the target miner to study.");
    const order = [targetIndex, ...model.miners.map((_, index) => index).filter((index) => index !== targetIndex)];
    const miners = order.map((index) => model.miners[index]);
    const engineIds = new Map(miners.map((miner, index) => [miner.id, index]));
    const networkModels = $("frNetworkModel").value === "compare" ? ["direct", "forwarding"] : [$("frNetworkModel").value];
    const hashrates = dimensionValues("hashrate", miners[0].hashrate);
    const fetchMs = dimensionValues("fetchMs", model.sweeps.fetchMs.enabled ? 0 : duration($("frFetch").value, "Missing block download time"));
    const persistenceRule = $("frPersistenceRule").value;
    const persistenceMs = persistenceRule === "unlimited" ? [0]
      : dimensionValues("persistenceMs", model.sweeps.persistenceMs.enabled ? 0 : duration($("frPersistence").value, "Extra mining time"));
    const blockReward = $("frBlockReward").valueAsNumber;
    if (!Number.isFinite(blockReward) || blockReward <= 0 || blockReward > 1000000) throw new Error("Enter a reward for B above zero and at most 1,000,000.");
    const seed = $("frSeed").value.trim();
    if (!/^\d+$/.test(seed) || seed.length > 20 || BigInt(seed) > 18446744073709551615n) throw new Error("Random seed: use an unsigned 64-bit whole number of at most 20 digits.");
    const privateMiners = $("frPrivateEnabled").checked ? miners.flatMap((miner, index) => miner.private ? [index] : []) : [];
    if ($("frPrivateEnabled").checked && privateMiners.length < 2) throw new Error("Private relay group: select at least two miners, or turn the group off.");
    const result = {
      hashrates, fetchMs, persistenceRule, persistenceMs, blockReward,
      networkModels,
      skipEqualWorkFetch: networkModels.includes("forwarding") && $("frSkipEqualWorkFetch").value === "skip",
      peerLinks: canonicalLinks(peerLinks().map((edge) => edge.map((id) => engineIds.get(id)))),
      staleSourcePeers: (model.sourcePeerIds || []).map((id) => engineIds.get(id)).sort((a, b) => a - b),
      privateMiners,
      privatePropagationMs: $("frPrivateEnabled").checked ? duration($("frPrivatePropagation").value, "Private group block delivery") : 10,
      comparePrivateRelay: $("frPrivateEnabled").checked && $("frComparePrivate").checked,
      otherWeights: miners.slice(1).map((miner) => miner.hashrate),
      cachedMiners: miners.flatMap((miner, index) => index !== 0 && miner.cached ? [index] : []),
      relayMiners: miners.flatMap((miner, index) => miner.relay ? [index] : []),
      fetchMiners: $("frCustomFetch").checked ? miners.flatMap((miner, index) => miner.relay && miner.fetch ? [index] : []) : null,
      serveMiners: networkModels.includes("forwarding") && $("frCustomServe").checked ? miners.flatMap((miner, index) => miner.relay && miner.serve ? [index] : []) : null,
      minerNames: miners.map((miner) => miner.name.trim()), minerOrder: order,
      baselineHashrates: miners.map((miner) => miner.hashrate),
      initialDeficit: $("frDeficit").value === "1" ? 1 : 0,
      firstSeen: $("frDeficit").value === "1" ? "b" : $("frFirstSeen").value,
      tiePolicy: $("frTiePolicy").value,
      publicChildMs: $("frDeficit").value === "controlled" ? duration($("frPublicChild").value, "Time before public child") : null,
      submitDelayMs: duration($("frSubmitDelay").value, "Block submission delay"),
      jobSwitchMs: duration($("frJobSwitch").value, "Worker job-switch delay"),
      runs: whole("frRuns", "Trials per configuration", 1, 1000000), seed,
      horizonSeconds: whole("frHorizon", "Discovery horizon", 1, 86400),
      propagationMs: duration($("frPropagation").value, "New block delivery"),
      staleHeaderMs: duration($("frStaleHeader").value, "Stale-tip announcement"),
      validationMs: duration($("frValidation").value, "Block validation"),
      maxDeficit: whole("frMaxDeficit", "Block-deficit limit", 0, 100),
    };
    if (!$("frOffsetField").hidden) result.trialOffset = whole("frOffset", "First trial index", 0, 1000000 - result.runs);
    if (result.publicChildMs !== null && result.publicChildMs >= result.horizonSeconds * 1000) throw new Error("Schedule the public child before the discovery horizon.");
    const count = scenarioCount(result);
    const baseCount = count / networkModels.length;
    if (count > 128) throw new Error(`${count} configurations exceeds the limit of 128. Remove some comparison values.`);
    if (count * result.runs > 2000000) throw new Error("This comparison exceeds 2,000,000 total trials. Reduce the trials or number of values.");
    const networkWork = networkModels.reduce((sum, network) => sum + (network === "forwarding" ? 4 : 1), 0);
    if (baseCount * networkWork * result.runs * (1 + result.horizonSeconds / 600) * miners.length ** 2 > 252000000) throw new Error("This comparison exceeds the work limit. Forwarding is budgeted at four times direct delivery. Reduce the horizon, number of miners, trials, or comparison values.");
    return result;
  }

  function scenarioCount(config) {
    return config.hashrates.length * config.fetchMs.length * config.persistenceMs.length * (config.comparePrivateRelay ? 2 : 1) * config.networkModels.length;
  }

  let diagramFrame;
  function scheduleDiagram(config) {
    cancelAnimationFrame(diagramFrame);
    diagramFrame = requestAnimationFrame(() => window.forkRaceDiagram.render({
      miners: model.miners,
      targetId: model.targetId,
      sourcePeerIds: model.sourcePeerIds,
      edges: peerLinks(),
      network: $("frNetworkModel").value,
      layout: $("frPeerLayout").value,
      start: $("frDeficit").value,
      tieChoice: initialTieChoice(),
      publicChildSeconds: $("frPublicChild").value,
      privateEnabled: $("frPrivateEnabled").checked,
      comparePrivate: $("frComparePrivate").checked,
      customFetch: $("frCustomFetch").checked,
      customServe: !$("frCustomServe").disabled && $("frCustomServe").checked,
      config,
    }));
  }

  function validateForm(drawSetup = true) {
    let error = "";
    let config = null;
    try {
      config = payload();
      const count = scenarioCount(config);
      const trials = number(config.runs, 0);
      const forks = config.runs === 1 ? "fork" : "forks";
      const download = config.fetchMs.length === 1 ? `${seconds(config.fetchMs[0])} download` : `${config.fetchMs.length} download times`;
      $("frPreviewForks").textContent = `${trials} ${forks}${count > 1 ? " per setup" : ""}`;
      $("frPlan").textContent = `${number(count, 0)} ${count === 1 ? "setup" : "setups"} · ${download}`;
    } catch (exception) {
      error = exception.message;
      $("frPreviewForks").textContent = "Check settings";
      $("frPlan").textContent = "";
    }
    for (const [id, key] of comparedInputs) {
      if (!model.sweeps[key].enabled) continue;
      const values = config?.[key];
      const summary = !values ? "Check values" : values.length > 3 ? `${values.length} values` : values.map(seconds).join(" / ");
      $(`${id}Compared`).textContent = `${summary} · Edit comparison`;
    }
    $("frDeficitUnit").textContent = $("frMaxDeficit").valueAsNumber === 1 ? "block" : "blocks";
    const snapshot = JSON.stringify(config);
    presetConfig ??= snapshot;
    const modified = snapshot !== presetConfig;
    $("frPresetState").hidden = !modified;
    const description = modified
      ? "The next run will use your edits. Selecting a preset restores its strategy, reward, timing and relay settings."
      : presetDescriptions[$("frPreset").value];
    if ($("frPresetHelp").textContent !== description) $("frPresetHelp").textContent = description;
    $("frResetPreset").disabled = !modified;
    $("frInputError").textContent = error;
    $("frInputError").hidden = !error;
    $("frRun").disabled = Boolean(error) || model.running;
    $("frRun").textContent = model.running ? "Running…" : "Run experiment";
    if (drawSetup) scheduleDiagram(config);
    return !error;
  }

  const gridShares = [10, 20, 30, 40];
  const gridSeconds = [3, 15, 60, 300];

  function applyPreset() {
    if (model.running) return;
    const selected = $("frPreset").value;
    const grid = selected === "threshold";
    const archived = draws.get(selected)?.config;
    const example = selected === "example" || Boolean(archived);
    const reference = ["reference", "resolve-tie", "no-deadline"].includes(selected);
    const study = reference || example || selected === "equal-work" || ["preview", "published", "short", "slow", "threshold"].includes(selected);
    const instant = selected === "instant";
    const preset = study ? "controlled" : instant ? "behind" : selected;
    if (preset === "simple" || study || instant) {
      model.miners = [30, 35, 35].map((share, index) => newMiner(poolNames[index], share));
      model.targetId = model.miners[0].id;
    }
    const publicMiner = model.miners.find((miner) => miner.id !== model.targetId);
    for (const miner of model.miners) {
      miner.cached = !["uncached", "private", "multihop", "collector", "controlled"].includes(preset) && miner.id === publicMiner?.id;
      miner.relay = true;
      miner.fetch = preset !== "collector" || miner.id === publicMiner?.id;
      miner.serve = true;
      miner.private = preset === "private" && (miner.id === model.targetId || miner.id === publicMiner?.id);
    }
    $("frBodyRoles").open = preset === "collector";
    $("frCustomFetch").checked = preset === "collector";
    $("frCustomServe").checked = false;
    $("frPrivateEnabled").checked = preset === "private";
    $("frComparePrivate").checked = preset === "private";
    $("frPrivatePropagation").value = 0.01;
    $("frNetworkModel").value = ["multihop", "controlled", "collector"].includes(preset) ? "forwarding" : "direct";
    $("frSkipEqualWorkFetch").value = "fetch";
    $("frPeerLayout").value = "line";
    model.sourcePeerIds = publicMiner ? [publicMiner.id] : [];
    $("frNetworkResetNote").hidden = true;
    const defaults = {
      frDeficit: preset === "controlled" ? "controlled" : preset === "behind" ? 1 : 0,
      frPublicChild: 2, frFirstSeen: "b", frTiePolicy: "first-seen", frSubmitDelay: 0, frJobSwitch: 0,
      frFetch: 1, frPersistenceRule: "strict", frPersistence: 60, frBlockReward: 1, frMaxDeficit: 1,
      frRuns: example ? 1 : 10000, frSeed: study || instant ? replaySeed : "1", frHorizon: 3600,
      frPropagation: 0.1, frStaleHeader: 0.1, frValidation: 0.05,
    };
    $("frOffsetField").hidden = !example;
    defaults.frOffset = example ? 718980 : 0;
    if (["published", "short", "slow"].includes(selected)) defaults.frRuns = 1000000;
    if (selected === "slow" || (selected === "example" && query.get("download") === "5")) defaults.frFetch = 5;
    if (selected === "short") defaults.frPersistence = 3;
    if (reference) {
      defaults.frHorizon = 6 * 3600;
      defaults.frPersistenceRule = { reference: "strict", "resolve-tie": "resolve-tie", "no-deadline": "unlimited" }[selected];
    }
    if (selected === "equal-work") {
      defaults.frDeficit = 0;
      defaults.frFirstSeen = "a";
      defaults.frTiePolicy = "own-block-first";
      defaults.frPersistenceRule = "unlimited";
    }
    if (archived) {
      defaults.frSeed = archived.seed;
      defaults.frOffset = archived.trialOffset;
      defaults.frFetch = archived.fetchMs[0] / 1000;
      defaults.frHorizon = archived.horizonSeconds;
      defaults.frPersistenceRule = archived.persistenceRule;
      defaults.frPersistence = archived.persistenceMs[0] / 1000;
      defaults.frDeficit = archived.publicChildMs === null ? 0 : "controlled";
      if (archived.publicChildMs !== null) defaults.frPublicChild = archived.publicChildMs / 1000;
      defaults.frFirstSeen = archived.firstSeen;
      defaults.frTiePolicy = archived.tiePolicy;
      model.miners.forEach((miner, i) => { miner.cached = archived.cachedMiners.includes(i); });
    }
    if (instant) {
      defaults.frHorizon = 6 * 3600;
      defaults.frValidation = defaults.frPropagation = defaults.frFetch = defaults.frStaleHeader = 0;
      for (const miner of model.miners) miner.cached = true;
    }
    for (const [id, value] of Object.entries(defaults)) $(id).value = value;
    for (const sweep of Object.values(model.sweeps)) sweep.enabled = false;
    model.sweeps.hashrate.values = [20, 30, 40];
    model.sweeps.fetchMs.values = [0.1, 1, 5];
    model.sweeps.persistenceMs.values = [10, 60, 300];
    if (grid) {
      model.sweeps.hashrate = { enabled: true, values: [...gridShares] };
      model.sweeps.persistenceMs = { enabled: true, values: [...gridSeconds] };
    }
    renderStartingFork();
    renderMinerSetup();
    renderSweeps();
    presetConfig = undefined;
    edited();
  }

  function durationLabel(seconds) {
    if (seconds < 60) return seconds + "s";
    return Math.floor(seconds / 60) + "m " + (seconds % 60) + "s";
  }

  function reportProgress(completed, elapsedMs) {
    const total = model.result.total_trials;
    const percent = Math.floor(completed * 100 / total);
    const progress = $("frProgress");
    progress.max = total;
    progress.value = completed;
    $("frProgressLabel").textContent = `${number(completed, 0)} of ${number(total, 0)} ${total === 1 ? "fork" : "forks"} · ${percent}%`;
    $("frElapsed").textContent = "Elapsed " + durationLabel(Math.floor(elapsedMs / 1000));
    const estimate = model.running && completed > 0 && completed < total && elapsedMs >= 1000;
    const remaining = estimate ? Math.ceil(elapsedMs / 1000 * (total - completed) / completed) : 0;
    $("frRemaining").textContent = remaining ? "About " + durationLabel(remaining) + " left" : "";
  }

  function receiveResult(result, error) {
    const previous = model.result === result ? $("frProgress").value : 0;
    model.result = result;
    model.running = result.status === "running";
    $("frFields").disabled = model.running;
    $("frProgress").hidden = false;
    reportProgress(Math.max(previous, result.completed_scenarios * result.config.runs), result.elapsed_ms ?? 0);
    const label = { running: "Running", complete: "Complete", cancelled: "Cancelled", error: "Run failed" }[result.status];
    $("frHeaderStatus").textContent = model.running && result.scenario_count > 1
      ? `${label} · ${result.completed_scenarios} of ${result.scenario_count} configurations complete` : label;
    $("frCancel").hidden = !model.running;
    $("frJobError").hidden = !error;
    $("frJobError").textContent = error || "";
    $("frDownload").disabled = !result.completed_scenarios;
    renderResults();
    validateForm(false);
    window.forkRacePage?.onRun(result, error);
  }

  function resetReport() {
    model.selected = null;
    model.filters = {};
    model.renderedCount = -1;
  }

  function runConfig(config, formVersion = null) {
    if (model.running) return false;
    try {
      const result = browser.start(config, scenarioCount(config), receiveResult, reportProgress);
      model.runVersion = formVersion;
      resetReport();
      receiveResult(result);
      return true;
    } catch (exception) {
      $("frJob").hidden = false;
      $("frProgress").hidden = true;
      $("frElapsed").textContent = "";
      $("frRemaining").textContent = "";
      $("frProgressLabel").textContent = "Could not start the experiment";
      $("frJobError").hidden = false;
      $("frJobError").textContent = exception.message;
      $("frCancel").hidden = true;
      $("frHeaderStatus").textContent = "Run not started";
      window.forkRacePage?.onStartError(exception);
      return false;
    }
  }

  function comparison(scenario, name) {
    return scenario.result.comparisons?.find((item) => item.name === name);
  }

  function rewardKey(share = false, difference = true) {
    return `target_${$("frRewardBasis").value === "new" ? "new_" : ""}reward${share ? "_share" : difference ? "" : "s"}${difference ? "_difference" : ""}`;
  }

  function rewardDifference(scenario, name, share = false) {
    return comparison(scenario, name)?.[rewardKey(share)];
  }

  function advantage(scenario, relay, share = false) {
    return rewardDifference(scenario, `persist_minus_honest_${relay}`, share);
  }

  function visibleRelays() {
    return $("frShowOrdinary").checked ? ["off", "headers", "blocks"] : ["headers", "blocks"];
  }

  function visibleCases(cases) {
    const relays = visibleRelays();
    return cases.filter(item => relays.includes(item.relay));
  }

  function incentive(scenario) {
    return comparison(scenario, "added_persistence_incentive_blocks_vs_headers");
  }

  function estimateNumber(value, showSign = true, digits = 6) {
    if (!Number.isFinite(value)) return "Not recorded";
    if (value === 0) return "0";
    const magnitude = Math.abs(value);
    const formatted = magnitude < 10 ** -digits ? value.toExponential(2) : number(value, digits);
    return `${showSign && value > 0 ? "+" : ""}${formatted}`;
  }

  function reportNumber(value, scale, showSign = true) {
    const digits = scale === 10000 ? Math.abs(value) >= 100 ? 2 : Math.abs(value) >= 1 ? 3 : 4 : scale === 0.001 ? 3 : 6;
    return estimateNumber(value, showSign, digits);
  }

  function interval(metric, scale = 1, showSign = true) {
    return metric?.ci95?.length === 2 && metric.ci95.every(Number.isFinite)
      ? `95% CI ${reportNumber(metric.ci95[0] * scale, scale, showSign)} to ${reportNumber(metric.ci95[1] * scale, scale, showSign)}` : "95% interval not recorded";
  }

  function metricCell(metric, scale = 1, showSign = true, unit = "") {
    if (!metric) return '<span class="fr-unavailable">Not recorded</span>';
    if (!Number.isFinite(metric.mean)) return `<span class="fr-unavailable">${metric.count === 0 ? "No matched trials" : "No estimate"}</span>`;
    return `<span class="fr-estimate">${reportNumber(metric.mean * scale, scale, showSign)}${unit}</span><span class="fr-interval">${interval(metric, scale, showSign)}</span>`;
  }

  function changedTrials(scenario) {
    return incentive(scenario)?.[$("frRewardBasis").value === "new" ? "nonzero_new_reward_trials" : "nonzero_reward_trials"];
  }

  function trialCount(rate) {
    if (!Number.isFinite(rate?.successes) || !Number.isFinite(rate?.count)) return '<span class="fr-unavailable">Not recorded</span>';
    return `${number(rate.successes, 0)} / ${number(rate.count, 0)}<span class="fr-interval">${Number.isFinite(rate.probability) ? `${number(rate.probability * 100, 3)}%` : "Rate not recorded"}</span>`;
  }

  function updateSummary() {
    if (!model.result) {
      $("frSummary").textContent = model.running ? "Waiting for the first configuration. Completed results appear here as the sweep runs." : "No results yet.";
      return;
    }
    const result = model.result;
    const count = result.scenarios.length;
    const config = result.config;
    const edited = !model.running && model.runVersion !== null && model.formVersion !== model.runVersion;
    const versions = [...new Set(result.scenarios.map((scenario) => scenario.result.model_version).filter(Number.isFinite))];
    const version = versions.length ? ` · model ${versions.join(" / ")}` : " · model version not recorded";
    const networks = (config.networkModels || ["direct"]).map((network) => networkLabels[network]).join(" / ");
    $("frSummary").textContent = `${count} of ${result.scenario_count} configurations · ${number(config.runs, 0)} paired trials each · seed ${config.seed}${config.trialOffset ? " from trial " + config.trialOffset : ""} · ${number(config.horizonSeconds, 0)}s discovery horizon${version}. ${networks}. ${edited ? "Settings edited; displayed results still use the last run’s settings." : "Results are conditional on a supplied fork."}`;
  }

  function valuesFor(dimension) {
    const config = model.result && model.result.config;
    if (dimension === "networkModel") return config?.networkModels || [...new Set((model.result?.scenarios || []).map((scenario) => parameterValue(scenario, dimension)))];
    if (dimension === "privateRelay") {
      if (config?.comparePrivateRelay) return [0, 1];
      return [...new Set((model.result?.scenarios || []).map((scenario) => parameterValue(scenario, dimension)))].sort();
    }
    const values = config && config[dimensions[dimension].config];
    return values || [...new Set((model.result?.scenarios || []).map((scenario) => scenario.parameters[dimension]))].sort((a, b) => a - b);
  }

  function syncFilters(resetAxis = false) {
    if (!model.result) return;
    $("frAxis").querySelector('[value="persistenceMs"]').disabled = model.result.config.persistenceRule === "unlimited";
    if (resetAxis) $("frAxis").value = Object.keys(dimensions).find((key) => valuesFor(key).length > 1) || "hashrate";
    const axis = $("frAxis").value;
    $("frFilters").innerHTML = "";
    for (const [key, dimension] of Object.entries(dimensions)) {
      if (key === axis) continue;
      const values = valuesFor(key);
      if (!values.includes(model.filters[key])) model.filters[key] = values[0];
      if (values.length < 2) continue;
      const field = document.createElement("div");
      field.className = "field";
      const label = document.createElement("label");
      label.htmlFor = `frFilter-${key}`;
      label.textContent = dimension.label;
      const select = document.createElement("select");
      select.id = label.htmlFor;
      for (const value of values) {
        const option = document.createElement("option");
        option.value = String(value);
        option.textContent = `${dimensionValue(key, value)} ${dimension.unit}`;
        option.selected = value === model.filters[key];
        select.append(option);
      }
      select.addEventListener("change", () => { model.filters[key] = key === "networkModel" ? select.value : Number(select.value); drawChart(); });
      field.append(label, select);
      $("frFilters").append(field);
    }
    $("frFilters").hidden = !$("frFilters").children.length;
    $("frAxisField").hidden = Object.keys(dimensions).filter((key) => valuesFor(key).length > 1).length < 2;
  }

  function selectScenario(id) {
    model.selected = id;
    const scenario = model.result.scenarios.find((item) => item.id === id);
    if (scenario) {
      for (const key of Object.keys(dimensions)) model.filters[key] = parameterValue(scenario, key);
      syncFilters();
    }
    renderTable();
    renderDetails();
    drawChart();
  }

  function renderTable() {
    const scenarios = model.result?.scenarios || [];
    const relays = visibleRelays();
    $("frOrdinaryColumn").hidden = !relays.includes("off");
    $("frResultsPanel").hidden = !scenarios.length;
    $("frResultsUnits").textContent = `${$("frRewardBasis").value === "new" ? "New accepted" : "Accepted"} target blocks per 10,000 supplied forks; reward-share changes in percentage points. Intervals are approximate 95% sampling intervals.`;
    $("frResultsBody").innerHTML = scenarios.map((scenario, index) => {
      const p = scenario.parameters;
      const extraName = "added_persistence_incentive_blocks_vs_headers";
      const changed = changedTrials(scenario);
      const unresolved = scenario.result.cases.find((item) => item.relay === "blocks" && item.policy === "persist")?.metrics.unresolved;
      return `<tr aria-selected="${scenario.id === model.selected}">
        <td><button type="button" class="fr-scenario-button" data-scenario="${escape(scenario.id)}" aria-label="Inspect configuration ${index + 1}">${index + 1}</button></td>
        <td>${networkLabels[parameterValue(scenario, "networkModel")]}</td>
        <td>${number(p.hashrate, 6)}%</td><td>${seconds(p.fetchMs)}</td><td>${scenarioPersistence(scenario)}</td><td>${dimensionValue("privateRelay", parameterValue(scenario, "privateRelay"))}</td>
        ${relays.map(relay => `<td>${metricCell(advantage(scenario, relay), 10000)}</td>`).join("")}
        <td>${metricCell(rewardDifference(scenario, extraName), 10000)}</td><td>${metricCell(rewardDifference(scenario, extraName, true), 100)}</td>
        <td>${Number.isFinite(changed) ? `${number(changed, 0)} / ${number(scenario.result.trials, 0)}` : "Not recorded"}</td>
        <td>${trialCount(unresolved)}<span class="fr-interval">Stale block relay / continue own branch</span></td>
      </tr>`;
    }).join("");
  }

  function renderDetails() {
    window.forkHeatmaps.render($("frHeatmaps"), model.result, model.selected, selectScenario, $("frRewardBasis").value);
    const scenario = model.result?.scenarios.find((item) => item.id === model.selected);
    $("frDetail").hidden = !scenario;
    if (!scenario) return;
    const index = model.result.scenarios.indexOf(scenario) + 1;
    const p = scenario.parameters;
    $("frDetailHeading").textContent = `Configuration ${index} details`;
    const names = model.result.config.minerNames || scenario.miners.map((_, index) => `Miner ${index + 1}`);
    const privateIds = scenario.result.config.private_miners || [];
    const privateDescription = parameterValue(scenario, "privateRelay")
      ? `Private group: ${privateIds.map((id) => names[id]).join(", ")}; full-block delivery ${seconds(scenario.result.config.private_propagation_ms ?? model.result.config.privatePropagationMs ?? 10)}.`
      : "Private group disabled.";
    const basis = $("frRewardBasis").value === "new" ? "Rewards count new blocks only." : "Rewards include the supplied initial blocks when accepted.";
    const network = parameterValue(scenario, "networkModel");
    const networkConfig = scenario.result.config;
    const jobSwitch = networkConfig.job_switch_ms ?? model.result.config.jobSwitchMs;
    const publicChild = networkConfig.public_child_ms ?? model.result.config.publicChildMs;
    const start = publicChild != null ? `Starts tied. ${names[1]} extends the public branch at ${seconds(publicChild)}.` : networkConfig.initial_deficit ? "Starts one block behind." : "Starts at equal work.";
    const tie = networkConfig.tie_policy === "own-block-first" ? "Prefers own block" : "Keeps first validated tip";
    const first = networkConfig.initial_deficit ? "" : " First seen " + (networkConfig.first_seen ?? "b").toUpperCase() + ".";
    const multiplier = " Original B pays " + (networkConfig.block_reward ?? 1) + "×.";
    const timing = jobSwitch != null ? ` Block submission delay ${seconds(networkConfig.submit_delay_ms ?? 0)}. Worker job-switch delay ${seconds(jobSwitch)}.` : "";
    $("frDetailDescription").textContent = `${names[0]} is the target. ${start}${first} ${tie} at equal work.${multiplier} Download time ${seconds(p.fetchMs)}. ${scenarioPersistence(scenario)}. Maximum deficit ${networkConfig.max_deficit} ${networkConfig.max_deficit === 1 ? "block" : "blocks"}.${timing} ${privateDescription} ${basis}`;
    const sourceNames = (networkConfig.stale_source_peers || []).map((id) => names[id]).join(", ");
    $("frDetailNetwork").textContent = network === "forwarding"
      ? `Peer-to-peer forwarding uses ${networkConfig.peer_links?.length ?? "unrecorded"} miner connections. External stale-block source: ${sourceNames || "no connected miners"}. ${networkConfig.skip_equal_work_fetch === undefined ? "" : networkConfig.skip_equal_work_fetch ? "Sensitivity check: ordinary neighbors keep only the equal-work header." : "Ordinary neighbors fetch competing equal-work bodies."}`
      : "Direct delivery baseline: newly mined blocks are sent directly to every miner. Peer connections and source connections are inactive in this model.";
    const relayIds = networkConfig.relay_miners || [];
    const participantNames = (ids) => ids.filter((id) => relayIds.includes(id)).map((id) => names[id]).join(", ") || "none";
    $("frDetailRoles").textContent = Number.isFinite(jobSwitch)
      ? `Miners receiving stale tip announcements: ${participantNames(relayIds)}. Miners requesting blocks early under stale block relay: ${participantNames(networkConfig.fetch_miners ?? relayIds)}. ${network === "forwarding" ? "Willing to serve: " + participantNames(networkConfig.serve_miners ?? relayIds) + "." : ""}` : "";
    $("frResultMiners").innerHTML = scenario.miners.map((value, index) => `<span>${escape(names[index])}<strong>${number(value, 4)}%</strong></span>`).join("");
    const cases = visibleCases(scenario.result.cases);
    $("frDetailBody").innerHTML = cases.map((item) => {
      const m = item.metrics;
      return `<tr><td>${relayLabels[item.relay]}</td><td>${item.policy === "honest" ? "Follow strongest chain" : "Continue own branch"}</td>
        <td>${metricCell(m[rewardKey(false, false)], 10000, false)}</td><td>${metricCell(m[rewardKey(true, false)], 100, false, "%")}</td>
        <td>${trialCount(m.rescued)}</td><td>${trialCount(m.rescue_unresolved)}</td><td>${trialCount(m.unresolved)}</td></tr>`;
    }).join("");
    $("frNetworkBody").innerHTML = cases.map((item) => {
      const m = item.metrics;
      return `<tr><td>${relayLabels[item.relay]}<span class="fr-interval">${item.policy === "honest" ? "Follow strongest chain" : "Continue own branch"}</span></td>
        <td>${metricCell(m.new_accepted_rewards, 10000, false)}</td><td>${metricCell(m.new_stale_blocks, 10000, false)}</td><td>${metricCell(m.new_unresolved_blocks, 10000, false)}</td>
        <td>${metricCell(m.network_settled_ms, 0.001, false, " s")}</td><td>${metricCell(m.event_queue_drained_ms, 0.001, false, " s")}</td></tr>`;
    }).join("");
    renderDisplacement(scenario, cases);
    renderOutcomes(scenario);
  }

  function renderDisplacement(scenario, cases) {
    const {displacement_groups: groups, trials} = scenario.result;
    const reward = $("frRewardBasis").value === "new" ? "target_new_reward_difference_sum" : "target_reward_difference_sum";
    const labels = { both: "Both relay modes", headers_only: "Only with stale header relay", blocks_only: "Only with stale block relay", neither: "Neither relay mode" };
    $("frDisplacementBody").innerHTML = groups ? Object.entries(labels).map(([name, label]) => {
      const group = groups.find((item) => item.name === name);
      if (!group) return `<tr><td>${label}</td><td colspan="2">Not recorded</td></tr>`;
      const contribution = trials > 0 ? group[reward] * 10000 / trials : NaN;
      return `<tr><td>${label}</td><td>${number(group.trials, 0)} / ${number(trials, 0)}</td><td>${reportNumber(contribution, 10000)}</td></tr>`;
    }).join("") : '<tr><td colspan="3">Displacement groups were not recorded for this run.</td></tr>';
    $("frSwitchBody").innerHTML = cases.map(({relay, policy, metrics}) => {
      const sampled = (metric, scale, unit) => metricCell(metric, scale, false, unit)
        + (metric ? `<span class="fr-interval">${number(metric.count, 0)} / ${number(trials, 0)} trials</span>` : "");
      return `<tr><td>${relayLabels[relay]}<span class="fr-interval">${policy === "honest" ? "Follow strongest chain" : "Continue own branch"}</span></td>
        <td>${trialCount(metrics.displaced)}</td><td>${metricCell(metrics.first_displacement_ms, 0.001, false, " s")}</td>
        <td>${metricCell(metrics.lower_work_job_ms, 0.001, false, " s")}</td><td>${sampled(metrics.cached_hashrate_at_child_pct, 1, "%")}</td>
        <td>${sampled(metrics.weighted_switch_ms, 0.001, " s")}</td></tr>`;
    }).join("");
  }

  function renderOutcomes(scenario) {
    if (!scenario) return;
    const selection = $("frOutcomeComparison").value;
    const policyComparison = selection === "persist_honest";
    const [positive, negative] = selection.split("_");
    const positiveLabel = policyComparison ? "Continue only" : `${relayLabels[positive]} only`;
    const negativeLabel = policyComparison ? "Honest only" : `${relayLabels[negative]} only`;
    const groups = policyComparison ? visibleRelays() : ["honest", "persist"];
    const counts = (outcome, suffix) => [
      ["Both", "both"], [positiveLabel, "positive_only"], [negativeLabel, "negative_only"], ["Neither", "neither"],
    ].map(([label, key]) => `<span><span>${label}</span><strong>${Number.isFinite(outcome?.[`${key}_${suffix}`]) ? number(outcome[`${key}_${suffix}`], 0) : "Not recorded"}</strong></span>`).join("");
    $("frOutcomeBody").innerHTML = groups.map((group) => {
      const name = policyComparison ? `persist_minus_honest_${group}` : `${positive}_minus_${negative}_${group}`;
      const outcome = scenario.result.paired_outcomes?.find((item) => item.name === name);
      const label = policyComparison ? relayLabels[group] : group === "honest" ? "Follow strongest chain" : "Continue own branch";
      return `<tr><td>${label}</td><td>${metricCell(outcome?.convergence_difference_ms_both, 0.001, true, " s")}</td><td><div class="fr-outcome-counts">${counts(outcome, "converged")}</div></td>
        <td>${metricCell(outcome?.weighted_switch_difference_ms_both, 0.001, true, " s")}</td><td><div class="fr-outcome-counts">${counts(outcome, "switched")}</div></td>
        <td>${metricCell(outcome?.new_stale_blocks_difference_both_resolved, 10000)}</td><td><div class="fr-outcome-counts">${counts(outcome, "resolved")}</div></td></tr>`;
    }).join("");
  }

  function renderResults() {
    const scenarios = model.result?.scenarios || [];
    const first = model.renderedCount <= 0 && scenarios.length > 0;
    model.renderedCount = scenarios.length;
    $("frChartControls").hidden = !scenarios.length;
    if (!scenarios.some((scenario) => scenario.id === model.selected)) model.selected = scenarios[0]?.id || null;
    if (model.result) syncFilters(first);
    renderTable();
    renderDetails();
    drawChart();
    const rare = scenarios.filter((scenario) => Number.isFinite(changedTrials(scenario)) && changedTrials(scenario) < 30).length;
    $("frRareNotice").hidden = !rare;
    $("frRareNotice").textContent = `${rare} configuration${rare === 1 ? " has" : "s have"} fewer than 30 trials with a nonzero extra block-reward incentive. Treat these estimates cautiously; a [0, 0] interval with no differences observed does not establish zero effect.`;
    updateSummary();
  }

  function reportSeries(extra) {
    return extra ? [
      { key: "honestGain", name: "blocks_minus_headers_honest", label: "Gain when switching", color: relayColors.blocks },
      { key: "persistGain", name: "blocks_minus_headers_persist", label: "Gain when staying", color: relayColors.headers },
      { key: "incentive", name: "added_persistence_incentive_blocks_vs_headers", label: "Change in the reward gap", color: relayColors.incentive },
    ] : visibleRelays().map((key) => ({ key, name: `persist_minus_honest_${key}`, label: relayLabels[key], color: relayColors[key] }));
  }

  function drawComparisonRows(scenarios, extra) {
    const definitions = reportSeries(extra);
    const showValue = $("frRewardBasis").value === "total" && scenarios[0].result.config.block_reward != null;
    const valueHeading = showValue ? '<th scope="col">Reward value<br>per 10,000 forks</th><th scope="col">Share incentive<br>per 10,000 forks</th>' : "";
    function valueCell(scenario, name) {
      if (!showValue) return "";
      const item = comparison(scenario, name);
      return '<td data-label="Reward units / 10,000 forks">' + metricCell(item.target_value_difference, 10000)
        + '</td><td data-label="Share incentive / 10,000 forks">' + metricCell(item.marginal_share_incentive, 10000) + '</td>';
    }
    const row = (scenario, item) => `<tr${item.key === "incentive" ? ' class="fr-primary-effect"' : ""}>
      <th scope="row"><span class="fr-series-dot" style="background:${item.color}" aria-hidden="true"></span>${item.label}</th>
      <td data-label="Accepted blocks / 10,000 forks">${metricCell(rewardDifference(scenario, item.name), 10000)}</td><td data-label="Block share · percentage points">${metricCell(rewardDifference(scenario, item.name, true), 100)}</td>${valueCell(scenario, item.name)}</tr>`;
    $("frChart").innerHTML = scenarios.map((scenario) => {
      const index = model.result.scenarios.indexOf(scenario) + 1;
      const changed = changedTrials(scenario);
      const sampleMessage = changed === 0
        ? `No trial changed the extra block-reward incentive in these ${number(scenario.result.trials, 0)} paired trials. A displayed zero and [0, 0] interval do not prove equal benefit.`
        : Number.isFinite(changed) ? `${number(changed, 0)} of ${number(scenario.result.trials, 0)} trials changed the extra block-reward incentive. The interval reflects sampling uncertainty within this model.`
        : "Changed-trial counts were not recorded in this result.";
      const context = extra ? `<tr class="fr-context-heading"><th colspan="${showValue ? 5 : 3}" scope="colgroup">Overall strategy difference · stay − switch</th></tr>${reportSeries(false).map(item => row(scenario, item)).join("")}` : "";
      return `<section class="fr-difference-group" aria-label="Configuration ${index} differences">
        <div class="fr-difference-heading"><h4>Configuration ${index} · ${networkLabels[parameterValue(scenario, "networkModel")]}${scenarios.length > 1 ? ` · private relay ${parameterValue(scenario, "privateRelay") ? "enabled" : "disabled"}` : ""}</h4><p>${number(scenario.parameters.hashrate, 6)}% target hashpower · ${seconds(scenario.parameters.fetchMs)} download · ${scenarioPersistence(scenario)}</p></div>
        <div class="fr-table-scroll" tabindex="0" aria-label="Exact paired reward differences for configuration ${index}"><table class="fr-difference-table"><thead><tr><th scope="col">${extra ? "Stale block relay − stale header relay" : "Stay − switch"}</th><th scope="col">Accepted target blocks<br>per 10,000 forks</th><th scope="col">Target block share<br>percentage points</th>${valueHeading}</tr></thead><tbody>${definitions.map((item) => row(scenario, item)).join("")}${context}</tbody></table></div>
        <p class="fr-sample-note">${sampleMessage}</p></section>`;
    }).join("");
  }

  function drawChart() {
    if ($("forkRaceView").hidden) return;
    const extra = $("frMetric").value === "incentive";
    const newOnly = $("frRewardBasis").value === "new";
    const measure = $("frMeasure");
    for (const field of ["target_value_difference", "marginal_share_incentive"]) {
      measure.querySelector('[value="' + field + '"]').disabled = newOnly;
    }
    if (measure.selectedOptions[0]?.disabled) measure.value = "blocks";
    const share = measure.value === "share";
    const economic = !share && measure.value !== "blocks";
    $("frChartHeading").textContent = extra ? "What changes with stale block relay?" : "Staying versus switching";
    $("frChartMeaning").textContent = extra
      ? "Subtract the result under stale header relay from the result under stale block relay. The change in the gap is the gain when staying minus the gain when switching."
      : "Staying on the displaced branch minus switching to the strongest chain. Positive values favor staying and negative values favor switching.";
    $("frChartNote").textContent = `${newOnly ? "Only new blocks count toward rewards." : "Rewards include the supplied initial blocks when accepted."} Block counts, reward values and marginal share incentives are per 10,000 supplied forks. Block-share differences are in percentage points. Approximate 95% intervals use paired trials. Rare changes can go unobserved.`;
    const scenarios = model.result?.scenarios || [];
    $("frLegend").innerHTML = "";
    $("frMeasureField").hidden = true;
    $("frChart").classList.remove("fr-chart-rows");
    if (!scenarios.length) {
      $("frChart").innerHTML = `<div class="fr-empty"><h3>${model.running ? "Running the first configuration" : "Compare a fork, then explore the conditions"}</h3><p>${model.running ? "The chart and table will fill as each configuration completes." : "Choose a preset or adjust the miners, then run the experiment."}</p></div>`;
      return;
    }
    const axis = $("frAxis").value;
    const filtered = scenarios.filter((scenario) => Object.keys(dimensions).every((key) => key === axis || parameterValue(scenario, key) === model.filters[key])).sort((a, b) => axis === "networkModel" ? parameterValue(a, axis).localeCompare(parameterValue(b, axis)) : parameterValue(a, axis) - parameterValue(b, axis));
    if (!filtered.length) {
      $("frChart").innerHTML = '<div class="fr-empty"><h3>This slice has no completed results yet</h3><p>Choose another filter value or wait for more configurations to finish.</p></div>';
      return;
    }
    if (filtered.length === 1 || ["privateRelay", "networkModel"].includes(axis)) {
      $("frChart").classList.add("fr-chart-rows");
      drawComparisonRows(filtered, extra);
      return;
    }
    $("frMeasureField").hidden = false;
    const definitions = reportSeries(extra);
    $("frLegend").innerHTML = definitions.map((item) => `<span class="fr-legend-item"><svg aria-hidden="true" viewBox="0 0 24 12"><line x1="1" y1="6" x2="23" y2="6" stroke="${item.color}" stroke-width="2"${item.key === "off" ? ' stroke-dasharray="4 3"' : ""}/><circle cx="12" cy="6" r="3" fill="${item.color}"/></svg>${item.label}</span>`).join("");
    const scale = share ? 100 : 10000;
    const series = definitions.map((item) => ({ ...item, points: filtered.map((scenario) => ({
      scenario, x: parameterValue(scenario, axis), metric: economic ? comparison(scenario, item.name)?.[measure.value] : rewardDifference(scenario, item.name, share),
    })).filter((point) => Number.isFinite(point.metric?.mean)) }));
    const values = series.flatMap((line) => line.points.flatMap((point) => [point.metric.mean, ...(point.metric.ci95 || [])])).filter(Number.isFinite).map((value) => value * scale);
    if (!values.length) {
      $("frLegend").innerHTML = "";
      $("frChart").innerHTML = '<div class="fr-empty"><h3>This measure was not recorded</h3><p>Older results may not include reward-share estimates. Choose accepted target blocks, or run this configuration again.</p></div>';
      return;
    }
    const width = Math.max(300, $("frChart").clientWidth);
    const unit = economic ? (measure.value === "target_value_difference" ? "Reward" : "Share incentive") + " / 10,000 forks" : width < 420
      ? share ? "Reward-share change (pp)" : "Target blocks / 10,000 forks"
      : share ? "Block-share difference (percentage points)" : "Accepted target blocks / 10,000 forks";
    const height = 320;
    const left = width < 420 ? 66 : 82, right = 22, top = 34, bottom = 58;
    const plotWidth = width - left - right, plotHeight = height - top - bottom;
    let minY = Math.min(0, ...values), maxY = Math.max(0, ...values);
    if (minY === maxY) { minY = -scale / model.result.config.runs; maxY = scale / model.result.config.runs; }
    const pad = (maxY - minY) * 0.12;
    minY -= pad; maxY += pad;
    const xValues = valuesFor(axis);
    const minX = Math.min(...xValues), maxX = Math.max(...xValues);
    const x = (value) => left + (maxX === minX ? plotWidth / 2 : (value - minX) / (maxX - minX) * plotWidth);
    const y = (value) => top + plotHeight - (value - minY) / (maxY - minY) * plotHeight;
    const tickText = (value) => Math.abs(value) > 0 && Math.abs(value) < 0.0001 ? value.toExponential(1) : number(value, 4);
    const svg = [`<svg viewBox="0 0 ${width} ${height}" role="img" aria-label="${escape($("frChartHeading").textContent)} by ${escape(dimensions[axis].label)}"><desc>Points show paired mean differences. Whiskers show approximate 95 percent intervals. Select a configuration below for its exact estimates. Zero is a reference, not evidence of equivalence.</desc>`];
    for (let i = 0; i <= 4; i++) {
      const value = minY + (maxY - minY) * i / 4;
      const py = y(value);
      svg.push(`<line x1="${left}" y1="${py}" x2="${width - right}" y2="${py}" stroke="var(--rule)"/><text x="${left - 8}" y="${py + 4}" text-anchor="end">${tickText(value)}</text>`);
    }
    svg.push(`<line x1="${left}" y1="${y(0)}" x2="${width - right}" y2="${y(0)}" stroke="var(--ink-muted)" stroke-dasharray="3 3"/><text x="${left}" y="18" class="fr-axis-title">${unit}</text>`);
    const maxTicks = Math.max(2, Math.floor(plotWidth / 85));
    const ticks = xValues.filter((_, i) => xValues.length <= maxTicks || i % Math.ceil((xValues.length - 1) / (maxTicks - 1)) === 0 || i === xValues.length - 1);
    for (const value of ticks) {
      const anchor = minX === maxX ? "middle" : value === minX ? "start" : value === maxX ? "end" : "middle";
      svg.push(`<line x1="${x(value)}" y1="${height - bottom}" x2="${x(value)}" y2="${height - bottom + 5}" stroke="var(--rule-strong)"/><text x="${x(value)}" y="${height - bottom + 22}" text-anchor="${anchor}">${dimensionValue(axis, value)}</text>`);
    }
    svg.push(`<text x="${left + plotWidth / 2}" y="${height - 12}" class="fr-axis-title" text-anchor="middle">${escape(dimensions[axis].label)}${dimensions[axis].unit ? ` (${dimensions[axis].unit})` : ""}</text>`);
    for (const line of series) {
      const points = line.points.map((point) => `${x(point.x)},${y(point.metric.mean * scale)}`).join(" ");
      if (line.points.length > 1) svg.push(`<polyline points="${points}" fill="none" stroke="${line.color}" stroke-width="2"${line.key === "off" ? ' stroke-dasharray="5 4"' : ""}/>`);
      for (const point of line.points) {
        const px = x(point.x), py = y(point.metric.mean * scale), ci = point.metric.ci95;
        const title = `${line.label}: ${reportNumber(point.metric.mean * scale, scale)}; ${interval(point.metric, scale)}. ${dimensions[axis].label}: ${dimensionValue(axis, point.x)} ${dimensions[axis].unit}.`;
        if (ci?.every(Number.isFinite)) svg.push(`<path d="M${px},${y(ci[0] * scale)} V${y(ci[1] * scale)} M${px - 4},${y(ci[0] * scale)} H${px + 4} M${px - 4},${y(ci[1] * scale)} H${px + 4}" fill="none" stroke="${line.color}" stroke-width="1.4" opacity="0.7"/>`);
        svg.push(`<circle cx="${px}" cy="${py}" r="${line.key === "off" ? 5 : 3.5}" fill="${line.key === "off" ? "var(--paper)" : line.color}" stroke="${line.color}" stroke-width="1.5"><title>${escape(title)}</title></circle>`);
      }
    }
    svg.push("</svg>");
    $("frChart").innerHTML = svg.join("");
  }

  const presetDescriptions = {
    reference: "Strict 60-second deadline with a six-hour discovery window. This direct sample uses the study settings. The published estimates use weighted sampling over 20 seeds.",
    "resolve-tie": "If B ties at 60 seconds, Bob waits for a winner. This direct sample uses the same six-hour discovery window as the weighted study.",
    "no-deadline": "Bob waits without a timer but switches when two blocks behind. This direct sample uses the same six-hour discovery window as the weighted study.",
    "equal-work": "Bob saw A first but prefers his own block B. The next discovery breaks the tie. Compare with keeping the first validated tip under “When does the miner switch?”",
    scheduled: "One replay fork. Bob stays on B without a deadline after Alice mines A2. Charlie’s next discovery can change branches.",
    cached: "The same replay with B already validated by Alice and Charlie. Watch what happens when they need B2.",
    tie: "One replay fork without a scheduled A2. Bob saw A first but prefers B at equal work.",
    negative: "One replay fork with five-second downloads. Bob’s switching payoff improves and his staying payoff stays the same.",
    preview: "The first 10,000 forks of the study. Bob starts with B, Alice extends A after two seconds and Charlie connects through Alice.",
    published: "One million paired forks with seed 42. This can take several minutes. You can cancel from Results.",
    short: "Bob gives up after three seconds. All other settings match the main million-fork experiment.",
    slow: "Missing blocks take five seconds to download. The same million forks run with 60 seconds of persistence.",
    instant: "Bob is one block behind. All miners know both branches and can switch immediately. Compare each persistence rule with its mathematical benchmark.",
    simple: "A and B start tied. Bob mined B and Alice already has a copy. New blocks go directly to every miner.",
    example: "Seed 42, trial 718980. Compare one-second and five-second downloads to see when Charlie switches.",
    current: "Keep your miners and target. Start tied with one other miner holding B and direct delivery to everyone.",
    uncached: "Only the target has B at the start. Other miners must fetch it before they can build on it.",
    behind: "B starts one block behind. Compare switching immediately with giving B more time to catch up.",
    controlled: "Miners exchange blocks over a line of peers before A2 extends A at a scheduled time. Only the target starts with B.",
    threshold: "Use the replay network to compare four hashpower shares and four extra mining times. Edit the lists under Compare different conditions.",
    collector: "All miners announce competing blocks. Only the miner that found A downloads them early.",
    private: "Run each fork twice, with and without a private connection between the miners that found A and B.",
    multihop: "Blocks travel along a line of miners. Only the target starts with B. An outside relay announces B to the miner that found A.",
  };

  $("frResetPreset").addEventListener("click", applyPreset);
  $("frPreset").addEventListener("change", applyPreset);
  for (const [id, key] of comparedInputs) {
    $(`${id}Compared`).addEventListener("click", () => {
      const toggle = $("frSweepDimensions").querySelector(`[data-sweep-toggle="${key}"]`);
      toggle.focus({preventScroll: true});
      toggle.scrollIntoView({block: "center"});
    });
  }
  $("frAddMiner").addEventListener("click", () => {
    if (model.running || model.miners.length >= 32) return;
    const largest = model.miners.reduce((best, miner) => miner.hashrate > best.hashrate ? miner : best);
    if (largest.hashrate > 1) largest.hashrate--;
    const used = new Set(model.miners.map(miner => miner.name.trim().toLowerCase()));
    let name = poolNames.find(pool => !used.has(pool.toLowerCase()));
    for (let index = model.miners.length + 1; !name; index++) {
      if (!used.has(`miner ${index}`)) name = `Miner ${index}`;
    }
    const added = newMiner(name, 1);
    if ($("frStaleSource").value === "all") model.sourcePeerIds.push(added.id);
    model.miners.push(added);
    renderMinerSetup();
    edited();
  });
  $("frMinerRows").addEventListener("input", (event) => {
    const row = event.target.closest("[data-miner-id]");
    if (!row || model.running) return;
    const miner = model.miners.find((item) => item.id === Number(row.dataset.minerId));
    const property = event.target.dataset.property;
    if (property === "name" || property === "hashrate") {
      miner[property] = property === "name" ? event.target.value : event.target.valueAsNumber;
      renderBodyRoles();
      updateMinerSummary();
      renderNetworkSettings();
    } else if (property === "cached" || property === "relay" || property === "private") {
      miner[property] = event.target.checked;
      if (property === "relay") renderBodyRoles();
    }
  });
  $("frPersistenceRule").addEventListener("change", renderSweeps);
  for (const id of ["frDeficit", "frFirstSeen", "frTiePolicy"]) {
    $(id).addEventListener("change", () => { renderStartingFork(); updateMinerSummary(); });
  }
  $("frCustomFetch").addEventListener("change", renderBodyRoles);
  $("frCustomServe").addEventListener("change", renderBodyRoles);
  $("frRoleRows").addEventListener("input", (event) => {
    const input = event.target.closest("[data-role]");
    if (!input || model.running) return;
    const id = Number(input.closest("[data-miner-id]").dataset.minerId);
    model.miners.find((miner) => miner.id === id)[input.dataset.role] = input.checked;
  });
  $("frMinerRows").addEventListener("change", (event) => {
    if (event.target.name === "frTarget" && !model.running) {
      model.targetId = Number(event.target.value);
      renderMinerSetup(); edited();
      $("frMinerRows").querySelector(`[name="frTarget"][value="${model.targetId}"]`).focus();
    }
  });
  $("frMinerRows").addEventListener("click", (event) => {
    const remove = event.target.closest("[data-remove-miner]");
    if (!remove || model.running || model.miners.length <= 2) return;
    const id = Number(remove.dataset.removeMiner);
    const removed = model.miners.find((miner) => miner.id === id);
    model.miners = model.miners.filter((miner) => miner.id !== id);
    const largest = model.miners.reduce((best, miner) => miner.hashrate > best.hashrate ? miner : best);
    largest.hashrate += removed.hashrate;
    if (model.targetId === id) model.targetId = largest.id;
    renderMinerSetup();
    edited();
  });
  $("frSweepDimensions").addEventListener("change", (event) => {
    const key = event.target.dataset.sweepToggle;
    if (key) { model.sweeps[key].enabled = event.target.checked; renderSweeps(); edited(); }
  });
  $("frSweepDimensions").addEventListener("input", (event) => {
    const key = event.target.dataset.sweepKey;
    if (key) model.sweeps[key].values[Number(event.target.dataset.sweepIndex)] = event.target.value;
  });
  $("frSweepDimensions").addEventListener("click", (event) => {
    const add = event.target.closest("[data-add-value]");
    const remove = event.target.closest("[data-remove-value]");
    if (model.running) return;
    if (add) {
      const sweep = model.sweeps[add.dataset.addValue];
      if (sweep.values.length < 128) sweep.values.push("");
      renderSweeps(); edited();
      const inputs = $("frSweepDimensions").querySelectorAll(`[data-sweep-key="${add.dataset.addValue}"]`);
      inputs[inputs.length - 1].focus();
    } else if (remove) {
      const sweep = model.sweeps[remove.dataset.removeValue];
      if (sweep.values.length > 1) sweep.values.splice(Number(remove.dataset.valueIndex), 1);
      renderSweeps(); edited();
    }
  });
  $("frPrivateEnabled").addEventListener("change", () => {
    if ($("frPrivateEnabled").checked && !model.miners.some((miner) => miner.private)) {
      const partner = model.miners.find((miner) => miner.id !== model.targetId);
      for (const miner of model.miners) miner.private = miner.id === model.targetId || miner.id === partner?.id;
    }
    renderMiners();
    validateForm();
  });
  $("frNetworkModel").addEventListener("change", () => {
    renderNetworkSettings();
    renderBodyRoles();
  });
  $("frPeerLayout").addEventListener("change", () => { $("frNetworkResetNote").hidden = true; renderNetworkSettings(); });
  $("frStaleSource").addEventListener("change", () => {
    const value = $("frStaleSource").value;
    if (value !== "subset") model.sourcePeerIds = value === "all" ? model.miners.map((miner) => miner.id) : value === "none" ? [] : [Number(value)];
    renderNetworkSettings();
  });
  $("frForm").addEventListener("submit", (event) => {
    event.preventDefault();
    if (!model.running && validateForm()) runConfig(payload(), model.formVersion);
  });
  $("frForm").addEventListener("input", event => {
    if (event.target !== $("frPreset") && event.target !== $("frShowOrdinary")) edited();
  });
  $("frShowOrdinary").addEventListener("change", () => {
    const comparison = $("frOutcomeComparison");
    const show = $("frShowOrdinary").checked;
    if (!show && comparison.value.endsWith("_off")) comparison.value = "blocks_headers";
    for (const option of comparison.querySelectorAll('[value$="_off"]')) {
      option.hidden = option.disabled = !show;
    }
    if (model.result) renderResults();
  });
  $("frForm").addEventListener("change", () => { validateForm(); updateSummary(); });
  $("frCancel").addEventListener("click", () => browser.cancel());
  $("frDownload").addEventListener("click", () => {
    if (!model.result?.completed_scenarios) return;
    const anchor = document.createElement("a");
    anchor.href = URL.createObjectURL(new Blob([JSON.stringify(model.result)], { type: "application/json" }));
    anchor.download = "fork-race-sweep.json";
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(anchor.href), 1000);
  });
  $("frMetric").addEventListener("change", drawChart);
  $("frMeasure").addEventListener("change", drawChart);
  $("frRewardBasis").addEventListener("change", renderResults);
  $("frOutcomeComparison").addEventListener("change", () => renderOutcomes(model.result?.scenarios.find((scenario) => scenario.id === model.selected)));
  $("frAxis").addEventListener("change", () => { syncFilters(); drawChart(); });
  $("frResultsBody").addEventListener("click", (event) => {
    const button = event.target.closest("[data-scenario]");
    if (button) selectScenario(button.dataset.scenario);
  });
  new ResizeObserver(() => requestAnimationFrame(drawChart)).observe($("frChart"));

  $("frPreset").value = "preview";
  applyPreset();
  const defaultConfig = payload();
  const requestedPreset = query.get("preset");
  if (Array.from($("frPreset").options).some(option => option.value === requestedPreset)) {
    $("frPreset").value = requestedPreset;
    applyPreset();
  }
  window.forkRaceLab = {
    studyData,
    visibleCases,
    draws,
    instantBenchmarks,
    persistenceLabel,
    scenarioPersistence,
    replaySeed,
    replayConfig(grid = false) {
      const config = structuredClone(defaultConfig);
      config.networkModels = ["forwarding"];
      config.publicChildMs = 2000;
      if (grid) {
        config.hashrates = [...gridShares];
        config.persistenceMs = gridSeconds.map(seconds => seconds * 1000);
      }
      return config;
    },
    runConfig,
    showCompleted(result) {
      if (model.running || result?.status !== "complete" || result.scenario_count !== 1 || result.completed_scenarios !== 1) return false;
      model.runVersion = null;
      resetReport();
      receiveResult(result);
      return true;
    },
  };
})();
