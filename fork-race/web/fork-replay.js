(() => {
  "use strict";

  const $ = id => document.getElementById(id);
  const lab = window.forkRaceLab;
  const example = $("rpExample");
  const intros = {
    example: "Alice extends A after two seconds. Bob has 60 seconds to catch up. Watch Charlie choose which branch to extend.",
    scheduled: "Bob keeps mining on B after Alice finds A2. With no deadline, he can still catch up more than 20 minutes later. Watch Charlie’s next block.",
    cached: "Everyone has validated B before Alice finds A2. Bob keeps mining without a deadline. Charlie still needs B2 when Bob’s branch takes the lead.",
    tie: "A and B start with equal work. Bob saw A first but prefers his own B. This time the next discovery decides which branch leads.",
    negative: "If Bob switches to Alice’s branch, a second fork forms on that branch. Follow Bob to see how stale block relay changes his next block.",
  };
  const step = $("rpStep");
  const downloads = [...document.querySelectorAll('input[name="rpDownload"]')];
  const selectedDownload = () => Number(downloads.find(input => input.checked).value) * 1000;
  const selectedPolicy = () => $("replayPolicy").querySelector(":checked").value;
  const seconds = ms => (ms / 1000).toFixed(3) + " s";
  const viewName = () => replay.observer === 0 ? "Bob" : "Charlie";
  const raceConfig = () => ({
    ...lab.replayConfig(), fetchMs: [selectedDownload()], runs: 1, trialOffset: 718980,
    ...lab.draws.get(example.value)?.config,
  });
  const replays = new Map();
  let replay;
  let loading = false;
  let timer;

  function makeReplay(trial, config, draw) {
    const matches = (c, i) => {
      const { result, policy, relay } = trial.cases[i];
      return c.policy === policy && c.relay === relay
        && result.rewards[0] === c.target && result.common_tip === c.common_tip
        && result.blocks.length === c.parents.length
        && result.blocks.every((block, j) => block.parent === c.parents[j]);
    };
    if (trial.master_seed !== config.seed || trial.trial_index !== config.trialOffset ||
        (draw && (trial.target_reward_difference !== draw.delta || !draw.cases.every(matches)))) {
      throw new Error("The simulator returned a different fork. Reload the page to try again.");
    }
    const lanes = policy => ["headers", "blocks"].map(relay =>
      trial.cases.find(c => c.relay === relay && c.policy === policy).result);
    const stay = lanes("persist");
    const switchNow = lanes("honest");
    const observer = draw?.name === "negative" ? 0 : 2;
    const time = (lane, block, kind) => lane.events.find(e =>
      e.miner === observer && e.block === block && e.kind === kind).time_ms;
    const common = {
      observer, delta: trial.target_reward_difference,
      gaps: stay.map((lane, i) => lane.rewards[0] - switchNow[i].rewards[0]),
    };
    if (draw?.name === "negative") return { ...common, ...switchingFork(stay, switchNow, time) };
    if (draw?.name === "tie") return { ...common, ...equalWork(stay, switchNow, time) };

    const [headers, early] = stay;
    const cached = config.cachedMiners.includes(observer);
    const b2 = early.blocks.find(block => block.parent === 2).id;
    const b3 = early.blocks.find(block => block.parent === b2).id;
    const discovery = trial.discoveries.find(d => d.miner === observer).time_ms;
    const earlyTime = time(early, b3, "validated");
    const headersTime = time(headers, b3, "validated");
    const arrival = time(early, b3, "body");
    const ready = time(early, b2, "validated") < arrival;
    const split = earlyTime < discovery && discovery < headersTime;
    const frames = [
      { key: "decision", time: headers.first_displacement_ms },
      { key: "tie", time: time(early, b2, "header") },
      { key: "arrival", time: arrival },
      { key: "early", time: earlyTime },
      { key: "discovery", time: discovery },
      { key: "headers", time: headersTime },
    ].sort((a, b) => a.time - b.time);

    const rewards = result => `${result.rewards[0]} ${result.rewards[0] === 1 ? "block" : "blocks"}`;
    const alternative = (choice, [headers, blocks]) => headers.rewards[0] === blocks.rewards[0]
      ? `${choice} would earn Bob ${rewards(headers)} under either policy.`
      : `${choice} would earn Bob ${rewards(headers)} with stale header relay and ${rewards(blocks)} with stale block relay.`;
    return {
      ...common, frames,
      persist: {
        lanes: stay,
        markers: { early: "B3 validated · stale block relay", discovery: "Charlie mines", headers: "B3 validated · stale header relay" },
        captions: {
          decision: ["Bob stays on B", config.persistenceRule === "unlimited"
            ? "Bob validates A2 but keeps mining on B until he wins or falls two blocks behind. Charlie mines on A2 under both relay policies."
            : "Alice has extended A. Bob validates A2 but keeps mining on B for up to 60 seconds. Charlie mines on A2 under both policies."],
          tie: ["B2 brings the branches level", "Charlie learns about Bob’s second block. He keeps mining on A2 at equal work. With stale block relay, he already has B and requests B2."],
          arrival: ["Bob’s branch takes the lead", ready
            ? "Charlie receives B3. With stale block relay, he has already validated B and B2. With stale header relay, he now requests " + (cached ? "B2." : "both blocks.")
            : "Charlie receives B3. With stale block relay, he’s still waiting for B2. With stale header relay, he now requests both B and B2."],
          early: split
            ? ["Charlie switches to B3 with stale block relay", `With stale header relay, Charlie is still mining on A2. He validates B3 ${seconds(headersTime - earlyTime)} later.`]
            : ["Charlie validates B3 after mining A3", "With stale block relay, Charlie has now validated B3. It ties his own A3, so he keeps mining on A3."],
          discovery: split
            ? ["One discovery, two different blocks", "Charlie finds the next block. He extends A2 to A3 with stale header relay and B3 to B4 with stale block relay."]
            : ["Charlie extends A2 in both races", "Charlie finds A3 before he can validate B3 under either policy. Starting the download early still leaves him waiting for B2."],
          headers: [split ? "Stale block relay changes the winner" : "Alice’s branch wins both races",
            (split ? "With stale header relay, Charlie now validates B3, which ties A3. He later extends A3. With stale block relay, B wins. "
              : "With stale header relay, Charlie now validates B3. He stays on A3 in both races and later extends it. ") + alternative("Switching", switchNow)],
        },
      },
      honest: {
        lanes: switchNow,
        markers: { arrival: "A4 validated · both policies", discovery: "Charlie mines" },
        captions: {
          decision: ["Bob switches to A2", "Bob and Charlie validate Alice’s A2. All three miners now work on the same branch."],
          tie: ["Charlie builds on A3", "The discovery that produced B2 when Bob stayed now extends Alice’s branch. Charlie has validated A3 under both policies."],
          arrival: ["Charlie validates A4", "Bob found another block on Alice’s branch. Charlie can build on A4 without downloading B."],
          early: discovery < earlyTime
            ? ["Charlie stays on A5", "With Bob mining on A, there is no B3 to validate. Charlie continues on A5 under both policies."]
            : ["Charlie stays on A4", "Having B ready makes no difference here. Switch Bob’s choice to staying on B to see where the two races diverge."],
          discovery: ["Charlie finds A5 in both races", "Both policies leave Charlie mining on A4 at the same instant. His next discovery extends that block."],
          headers: ["Alice’s branch wins both races", `B stays off the accepted chain. ${alternative("Staying", stay)}`],
        },
      },
    };
  }

  function equalWork(stay, switchNow, time) {
    const [headers, early] = stay;
    const frames = [
      { key: "decision", time: time(early, 1, "validated") },
      { key: "cached", time: time(early, 2, "validated") },
      { key: "arrival", time: time(early, 3, "body") },
      { key: "early", time: time(early, 3, "validated") },
      { key: "discovery", time: time(early, 4, "mined") },
      { key: "headers", time: time(headers, 3, "validated") },
    ];
    const markers = { early: "B2 validated · stale block relay", discovery: "Charlie mines", headers: "B2 validated · stale header relay" };
    const captions = {
      decision: ["No scheduled child", "Alice and Charlie mine on A. Bob chooses his own block B at equal work. Neither branch has a lead."],
      cached: ["Charlie keeps mining on A", "With stale block relay, Charlie has validated B. He still prefers A because he saw it first."],
      arrival: ["Bob extends B", "Charlie receives B2. With stale header relay, he must now fetch B before he can validate B2."],
      early: ["Charlie can switch sooner", "Charlie starts mining on B2 with stale block relay. With stale header relay, he is still mining on A."],
      discovery: ["Charlie extends different branches", "His discovery produces A2 with stale header relay and B3 with stale block relay."],
      headers: ["Two more blocks under both strategies", "With stale header relay, B2 now ties A2 and Charlie stays on A2. Stale block relay saves B and B2 for Bob whether he switches or stays when behind. The gap is unchanged."],
    };
    return { frames, persist: { lanes: stay, markers, captions }, honest: { lanes: switchNow, markers, captions } };
  }

  function switchingFork(stay, switchNow, time) {
    const [headers, early] = switchNow;
    const frames = [
      { key: "decision", time: headers.first_displacement_ms },
      { key: "fork", time: time(headers, 5, "header") },
      { key: "cached", time: time(early, 5, "validated") },
      { key: "expiry", time: time(stay[0], 5, "mining_tip") },
      { key: "early", time: time(early, 6, "validated") },
      { key: "discovery", time: time(early, 7, "mined") },
      { key: "headers", time: time(headers, 6, "validated") },
    ];
    return {
      frames,
      honest: {
        lanes: switchNow,
        markers: { early: "A4′ validated · stale block relay", discovery: "Bob mines", headers: "A4′ validated · stale header relay" },
        captions: {
          decision: ["Bob switches to A2", "Alice’s branch leads. Bob abandons B and mines on A2."],
          fork: ["Two children of A2", "Bob mines A3. Charlie independently finds a competing block, A3′. With stale header relay, Bob has just received its header."],
          cached: ["Bob has A3′ with stale block relay", "He still mines on his own A3 because the branches tie. With stale header relay, he has yet to request A3′."],
          expiry: ["The second fork is still tied", "Bob has already switched from B, so the original 60-second deadline has no effect on him here."],
          early: ["Charlie extends A3′", "With stale block relay, Bob validates A4′ and starts mining on it. With stale header relay, he must first download A3′."],
          discovery: ["Bob mines on different tips", "He extends A3 to A4 with stale header relay. With stale block relay, he extends Charlie’s A4′ to A5′."],
          headers: ["Switching earns one more block", "Charlie’s chain wins. Stale block relay saves Bob’s A5′. Staying on B would earn the same under either relay policy, so the gap falls by one block."],
        },
      },
      persist: {
        lanes: stay,
        markers: { early: "Bob mines on A4", discovery: "Bob finds A5" },
        captions: {
          decision: ["Bob stays on B", "After seeing A2, Bob gives B another 60 seconds."],
          fork: ["Bob finds B2", "Charlie finds A3. Bob has received it and still has time left to mine on B2."],
          cached: ["Bob validates A3", "Charlie’s block leads by one. Bob keeps mining on B2 under both relay policies."],
          expiry: ["Bob gives up at the deadline", "He switches to Charlie’s A3, which he has already validated in both cases."],
          early: ["Charlie extends A3", "Bob has validated A4 and is mining on it with either relay policy."],
          discovery: ["Bob finds A5", "Both policies put him on the same tip at this discovery."],
          headers: ["No change for staying", "Bob earns the same number of blocks in both cases. Switch his choice to see how stale block relay saves him a block on the other path."],
        },
      },
    };
  }

  function timeline() {
    const { markers } = replay[selectedPolicy()];
    const points = replay.frames.filter(frame => markers[frame.key]);
    const track = $("rpTimeline");
    track.setAttribute("role", "group");
    track.setAttribute("aria-label", "Jump to a validation or discovery in " + viewName() + "’s view");
    track.replaceChildren(...points.map((frame, index) => {
      const jump = document.createElement("button");
      jump.type = "button";
      jump.dataset.event = frame.key;
      jump.style.setProperty("--position", index / (points.length - 1) * 100 + "%");
      const stamp = document.createElement("span");
      stamp.textContent = seconds(frame.time);
      jump.append(stamp, " ", markers[frame.key]);
      jump.addEventListener("click", () => seek(replay.frames.indexOf(frame)));
      return jump;
    }));
  }

  function snapshot(result, time) {
    const known = new Map();
    let mining;
    for (const event of result.events) {
      if (event.time_ms > time || event.miner !== replay.observer) continue;
      const { kind, block } = event;
      if (kind === "mining_tip") mining = event.mining_tip;
      if (kind === "header") known.set(block, "header");
      if (kind === "body") known.set(block, "body");
      if (kind === "validated" || kind === "mined") known.set(block, "validated");
    }
    const nodes = [];
    for (const block of result.blocks) {
      if (!known.has(block.id)) continue;
      const branch = block.id === 0 ? "" : block.id === 1 ? "A" : block.id === 2 ? "B" : nodes[block.parent].branch;
      const sibling = block.height > 1 && nodes.some(node => node.parent === block.parent);
      const prime = sibling || nodes[block.parent]?.prime;
      const name = branch ? branch + (block.height > 1 ? block.height : "") + (prime ? "′" : "") : "Parent";
      nodes[block.id] = { ...block, branch, name, prime, state: known.get(block.id) };
    }
    return { nodes, mining };
  }

  function draw(svg, tip, { nodes, mining }, depth) {
    const status = { header: "header only", body: "downloaded", validated: "validated" };
    const links = [];
    const blocks = [];
    const space = (354 - 153) / Math.max(1, depth - 1);
    const descriptions = [];
    for (const node of nodes.filter(Boolean)) {
      const { id, height, branch, name, state } = node;
      const active = id === mining;
      const x = branch ? 153 + (height - 1) * space : 42;
      const y = !branch ? 69 : branch === "B" || node.prime ? 101 : 37;
      const width = branch ? 36 : 42;
      if (branch) {
        const startY = node.prime && !nodes[node.parent].prime ? 37 : y;
        const path = height > 1 ? `M${x - space + 18} ${startY} L${x - 18} ${y}`
          : branch === "B" ? "M90 69L122 101H135" : "M63 69H90L122 37H135";
        links.push(`<path class="fork-link${branch === "B" ? " to-b" : ""}" d="${path}"/>`);
      }
      blocks.push(`<g transform="translate(${x} ${y})" class="rp-node rp-${state}${branch === "B" ? " on-b" : ""}" data-block="${name}" data-state="${state}">
        ${active ? '<rect class="rp-mining" x="-23" y="-23" width="46" height="46"/>' : ""}
        <rect class="rp-block" x="${-width / 2}" y="-18" width="${width}" height="36"/>
        <text class="block-label" y="6">${branch ? name : "P"}</text>
      </g>`);
      descriptions.push(name + " " + status[state]);
    }
    tip.textContent = viewName() + " mines on " + nodes[mining].name;
    svg.setAttribute("aria-label", tip.textContent + ". " + descriptions.join(", ") + ".");
    svg.innerHTML = links.join("") + blocks.join("");
  }

  function render() {
    const index = step.valueAsNumber;
    const last = index === replay.frames.length - 1;
    const { lanes, captions } = replay[selectedPolicy()];
    const { time, key } = replay.frames[index];
    const views = lanes.map(result => snapshot(result, time));
    const depth = Math.max(...views.flatMap(view => view.nodes.map(node => node.height)));
    draw($("rpHeaders"), $("rpHeaderTip"), views[0], depth);
    draw($("rpBlocks"), $("rpBlockTip"), views[1], depth);
    for (const [i, reward] of [$("rpHeaderReward"), $("rpBlockReward")].entries()) {
      const count = lanes[i].rewards[0];
      reward.textContent = `Bob in 1 h · ${count} accepted block${count === 1 ? "" : "s"}`;
      reward.hidden = !last;
    }
    for (const jump of $("rpTimeline").children) {
      if (jump.dataset.event === key) jump.setAttribute("aria-current", "step");
      else jump.removeAttribute("aria-current");
    }
    $("rpOutcome").hidden = !last;
    const signed = n => (n > 0 ? "+" : "") + String(n).replace("-", "−");
    $("rpGaps").textContent = `Stay − switch is ${signed(replay.gaps[0])} with stale header relay and ${signed(replay.gaps[1])} with stale block relay.`;
    $("rpDelta").textContent = signed(replay.delta) + (Math.abs(replay.delta) === 1 ? " block" : " blocks");
    $("rpTime").textContent = seconds(time);
    $("rpEvent").textContent = captions[key][0];
    $("rpExplanation").textContent = captions[key][1];
    $("rpIndex").textContent = `Event ${index + 1} of ${replay.frames.length}`;
    step.setAttribute("aria-valuetext", $("rpIndex").textContent + " at " + $("rpTime").textContent);
    $("rpPrev").disabled = index === 0;
    $("rpNext").disabled = last;
    if (last) pause();
    $("rpPlay").querySelector("span").textContent = timer ? "Pause" : last ? "Replay" : "Play";
  }

  function pause() {
    clearInterval(timer);
    timer = null;
    $("rpPlay").querySelector("path").setAttribute("d", "M5 3l11 7-11 7Z");
    $("rpPlay").querySelector("span").textContent = step.value === step.max ? "Replay" : "Play";
  }

  function seek(index) {
    pause();
    step.value = index;
    render();
  }

  $("rpPrev").addEventListener("click", () => seek(step.valueAsNumber - 1));
  $("rpNext").addEventListener("click", () => seek(step.valueAsNumber + 1));
  step.addEventListener("input", () => seek(step.value));

  function changeView() {
    if (!replays.size) return;
    const event = replay?.frames[step.valueAsNumber].key ?? "decision";
    const slow = example.value === "example" && selectedDownload() === 5000;
    $("rpOpenPreset").href = "?preset=" + example.value + (slow ? "&download=5" : "") + "#controls";
    replay = replays.get(example.value === "example" ? selectedDownload() : example.value);
    step.max = replay.frames.length - 1;
    timeline();
    seek(replay.frames.findIndex(frame => frame.key === event));
  }

  $("replayPolicy").addEventListener("change", changeView);
  for (const input of downloads) input.addEventListener("change", changeView);
  $("rpPlay").addEventListener("click", () => {
    if (timer) return pause();
    if (step.value === step.max) step.value = 0;
    $("rpPlay").querySelector("path").setAttribute("d", "M4 3h4v14H4zM12 3h4v14h-4z");
    timer = setInterval(() => {
      step.stepUp();
      render();
    }, 4800);
    render();
  });
  document.addEventListener("visibilitychange", () => { if (document.hidden) pause(); });
  $("replayRun").addEventListener("click", () => lab.runConfig({ ...raceConfig(), runs: 10000, trialOffset: 0 }));
  $("replayGrid").addEventListener("click", () => lab.runConfig({ ...lab.replayConfig(true), fetchMs: [selectedDownload()] }));

  const requested = new URLSearchParams(location.search).get("replay");
  if (lab.draws.has(requested)) example.value = requested;
  example.addEventListener("change", () => {
    pause();
    replay = null;
    if (location.protocol !== "file:") {
      const url = new URL(location.href);
      url.searchParams.set("replay", example.value);
      history.replaceState(null, "", url);
    }
    load();
  });

  async function load() {
    if (replay || loading) return;
    loading = true;
    example.disabled = true;
    const key = example.value;
    const original = key === "example";
    const config = raceConfig();
    const notice = $("replayLoading");
    $("rpIntro").textContent = intros[key];
    $("rpSource").textContent = `Seed ${config.seed} · Trial ${config.trialOffset} (zero-based)`
      + (original ? ". Try changing the download time to see when Charlie switches."
        : ` · ${config.fetchMs[0] / 1000} s download. This replay illustrates one outcome. It cannot tell us how often that outcome occurs.`);
    $("rpBatch").textContent = `Run the first 10,000 forks with seed ${config.seed} and the same settings. Compare Bob’s rewards for staying and switching under stale header relay and stale block relay.`;
    $("replayDelay").hidden = !original;
    $("rpSweep").hidden = !original;
    $("replayPolicy").disabled = $("replayDelay").disabled = true;
    $("replayPolicy").querySelector(`[value="${key === "negative" ? "honest" : "persist"}"]`).checked = true;
    $("replayPolicy").querySelector('[value="honest"] + span').textContent = key === "tie" ? "Switch if behind" : "Switch to A2";
    $("replayPlayer").hidden = true;
    notice.hidden = false;
    notice.textContent = "Loading the simulated fork…";
    try {
      const fetchTrace = async (id, settings) => {
        if (replays.has(id)) return;
        const trial = await window.forkRaceBrowser.trace(settings);
        replays.set(id, makeReplay(trial, settings, lab.draws.get(id)?.draw));
      };
      if (original) {
        await Promise.all(downloads.map(input => {
          const delay = Number(input.value) * 1000;
          return fetchTrace(delay, { ...config, fetchMs: [delay] });
        }));
      } else {
        await fetchTrace(key, config);
      }
      changeView();
      notice.hidden = true;
      $("replayPlayer").dataset.example = key;
      $("replayPlayer").hidden = false;
      $("replayPolicy").disabled = $("replayDelay").disabled = false;
    } catch (error) {
      replay = null;
      replays.clear();
      notice.textContent = "Replay unavailable. " + error.message + " ";
      const retry = document.createElement("button");
      retry.textContent = "Try again";
      retry.addEventListener("click", load);
      notice.append(retry);
    } finally {
      loading = false;
      example.disabled = false;
    }
  }

  window.forkReplay = { show(visible) { if (visible) load(); else pause(); } };
})();
