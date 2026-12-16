(() => {
  "use strict";

  const escape = (value) => String(value).replace(/[&<>"']/g, (character) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[character]);
  const seconds = (ms) => `${ms / 1000} s`;
  const nameOf = (miner, index) => miner.name.trim() || `Miner ${index + 1}`;

  function settings(values, format) {
    if (!values?.length) return "—";
    if (values.length <= 4) return values.map(format).join(" / ");
    return `${format(values[0])} to ${format(values.at(-1))} · ${values.length} settings`;
  }

  function alternateShares(state) {
    const shares = state.config?.hashrates;
    const baseline = state.miners.find((miner) => miner.id === state.targetId).hashrate;
    return shares?.some((share) => share !== baseline) ? shares : null;
  }

  function timing(state) {
    const { config } = state;
    const shares = alternateShares(state);
    if (!shares && !(config?.fetchMs.length > 1 || config?.persistenceMs.length > 1)) return "";
    return `<dl class="sd-timing">
      <div><dt>Missing block download</dt><dd>${settings(config?.fetchMs, seconds)}</dd></div>
      <div><dt>Persistence rule</dt><dd>${window.forkRaceLab.persistenceLabel(config.persistenceRule, settings(config.persistenceMs, seconds))}</dd></div>
      ${shares ? `<div><dt>Target shares tested</dt><dd>${settings(shares, (value) => `${value}%`)}</dd></div>` : ""}
    </dl>`;
  }

  function block(label, x, y, caption, scheduled = false) {
    const attr = label === "A2" ? ` data-scheduled="${scheduled}"` : "";
    const width = label === "P" ? 42 : 36;
    return `<g data-fork-block="${label}"${attr} transform="translate(${x} ${y})" class="sd-block${label === "B" ? " on-b" : ""}">
      <rect x="${-width / 2}" y="-18" width="${width}" height="36"/>
      <text class="block-label" y="6">${label}</text>
      <text class="sd-block-caption" y="33">${caption}</text>
    </g>`;
  }

  function fork(state) {
    const scheduled = state.start === "controlled";
    const behind = state.start === "1";
    const hasChild = scheduled || behind;
    const secondsInput = String(state.publicChildSeconds).trim();
    const childMs = state.config?.publicChildMs ?? (secondsInput ? Number(secondsInput) * 1000 : NaN);
    const time = Number.isFinite(childMs) && childMs >= 0 ? seconds(childMs) : "time unset";
    const owner = state.miners.find((miner) => miner.id !== state.targetId);
    const target = state.miners.find((miner) => miner.id === state.targetId);
    const ownerName = escape(nameOf(owner, state.miners.indexOf(owner)));
    const targetName = escape(nameOf(target, state.miners.indexOf(target)));
    const status = behind ? "B starts one block behind" : scheduled ? "Scheduled public block" : "Equal work";
    const description = `Blocks A and B share parent P. ${ownerName} mined A. ${targetName}, the target, mined B.${hasChild ? (behind ? " A2 already extends A." : ` A2 is scheduled at ${time}.`) : ""}`;
    const choice = behind ? "A2 already extends A." : targetName + " starts on " + state.tieChoice + ".";
    const parentX = hasChild ? 43 : 75;
    const splitX = hasChild ? 86 : 140;
    const tipX = hasChild ? 180 : 240;
    return `<section class="sd-panel sd-fork" aria-labelledby="sdForkHeading">
      <header class="sd-head"><h2 id="sdForkHeading">Starting fork</h2><span>${status}</span></header>
      <div class="sd-fork-plot"><svg class="fork-diagram" viewBox="0 0 355 154" role="img" aria-label="${description}">
        <path class="fork-link" d="M${parentX + 21} 70 H${splitX} l31 -31 H${tipX - 18}"/>
        <path class="fork-link to-b" d="M${splitX} 70 l39 39 H${tipX - 18}"/>
        ${hasChild ? `<path class="fork-link${scheduled ? " sd-scheduled" : ""}" d="M${tipX + 18} 39 H279"/>` : ""}
        ${block("P", parentX, 70, "Parent")}${block("A", tipX, 39, "Public block")}${block("B", tipX, 109, "Target’s block")}
        ${hasChild ? block("A2", 297, 39, scheduled ? `At ${time}` : "Public child", scheduled) : ""}
      </svg></div>
      <p class="sd-caption"><strong>${targetName}</strong> mined B. <strong>${ownerName}</strong> mined A. ${choice}${scheduled ? ` A2 will extend A at ${time}.` : ""}</p>
    </section>`;
  }

  function columnsForWidth(width) {
    return Math.min(8, Math.max(4, Math.floor(width / 115)));
  }

  function positions(count, forwarding, lineLayout, maxColumns) {
    const columns = count > 8 ? maxColumns : !lineLayout && count >= 4 ? Math.ceil(count / 2) : Math.min(count, 4);
    const rows = Math.ceil(count / columns);
    const top = forwarding ? 66 : 27;
    const rowHeight = 86;
    const points = Array.from({ length: count }, (_, i) => {
      const row = Math.floor(i / columns);
      const index = i % columns;
      const occupied = Math.min(count - row * columns, columns);
      const column = row % 2 === 0 ? index : occupied - index - 1;
      const x = 100 * (column + 0.5) / occupied;
      const offset = count === 3 && index !== 1 ? 32 : 0;
      return { x, y: top + row * rowHeight + offset };
    });
    return { points, height: top + (rows - 1) * rowHeight + (count === 3 ? 98 : 72), columns };
  }

  function link(a, b, attributes) {
    if (a.y === b.y && Math.abs(b.x - a.x) > 60) {
      const midX = (a.x + b.x) * 5;
      return `<path ${attributes} d="M${a.x * 10} ${a.y} Q${midX} ${a.y + 70} ${b.x * 10} ${b.y}"></path>`;
    }
    return `<line ${attributes} x1="${a.x}%" y1="${a.y}" x2="${b.x}%" y2="${b.y}"></line>`;
  }

  function closeRing(first, last, attributes) {
    const fromX = first.x * 10;
    const toX = last.x * 10;
    const bottom = last.y + 59;
    const destination = last.x <= 50 ? `V${last.y} H${toX}` : `V${bottom} H995 V${last.y} H${toX}`;
    return `<path ${attributes} d="M${fromX} ${first.y} H5 ${destination}"></path>`;
  }

  function minerFacts(state, miner, index) {
    const target = miner.id === state.targetId;
    const holdsB = target || miner.cached;
    const member = Boolean(state.privateEnabled && miner.private);
    const name = nameOf(miner, index);
    const share = Number.isFinite(miner.hashrate) ? `${miner.hashrate}%` : "—";
    const publicBlocks = state.start === "1" ? "A + A2" : "A";
    const holdings = holdsB ? `${publicBlocks} + B` : state.start === "1" ? publicBlocks : "A only";
    const roles = [`${name}, ${share} of hashpower`, target ? "target miner" : "", `starts with ${holdings.replaceAll(" + ", " and ")}`,
      miner.relay ? "participates in stale-tip relay" : "stale-tip relay off",
      miner.relay && state.customFetch ? (miner.fetch ? "fetches stale blocks" : "does not fetch stale blocks") : "",
      miner.relay && state.customServe ? (miner.serve ? "serves stale blocks" : "does not serve stale blocks") : "",
      member ? (state.comparePrivate ? "private member in group-on runs" : "private group member") : ""].filter(Boolean).join(", ");
    return { target, member, name, share, holdings, roles };
  }

  function relayExceptions(state, facts) {
    const groups = [];
    function addGroup(label, active, applies) {
      if (!active) return;
      const names = facts.filter((_, i) => applies(state.miners[i])).map((miner) => escape(miner.name));
      if (names.length) groups.push(`<p><strong>${label}</strong> ${names.join(", ")}.</p>`);
    }
    addGroup("Public stale-tip relay off for", true, (miner) => !miner.relay);
    addGroup("Skip proactive stale-block downloads", state.customFetch, (miner) => miner.relay && !miner.fetch);
    addGroup("Skip serving stale blocks", state.customServe, (miner) => miner.relay && !miner.serve);
    return groups.length ? `<div class="sd-exceptions">${groups.join("")}</div>` : "";
  }

  function network(state, open, maxColumns) {
    const miners = state.miners;
    const count = miners.length;
    const forwarding = state.network !== "direct";
    const compare = state.network === "compare";
    const { points, columns, height } = positions(count, forwarding, forwarding && state.layout === "line", maxColumns);
    const pointById = new Map(miners.map((miner, i) => [miner.id, points[i]]));
    const facts = miners.map((miner, i) => minerFacts(state, miner, i));
    const directEdges = !forwarding && count <= 8;
    const aggregate = count > 8 && (!forwarding || state.layout === "complete");
    const source = { x: 50, y: 14 };
    const paths = [];
    if (forwarding && !aggregate) {
      for (const [a, b] of state.edges) {
        if (!pointById.has(a) || !pointById.has(b)) continue;
        const attributes = `class="sd-peer" data-peer-link="${a}-${b}"`;
        const outside = count > 8 && state.layout === "ring" && a === miners[0].id && b === miners.at(-1).id;
        paths.push((outside ? closeRing : link)(pointById.get(a), pointById.get(b), attributes));
      }
    } else if (directEdges) {
      for (let i = 0; i < count; i++) {
        for (let j = i + 1; j < count; j++) paths.push(link(points[i], points[j], 'class="sd-direct"'));
      }
    }
    if (forwarding) {
      for (const id of state.sourcePeerIds) {
        if (pointById.has(id)) paths.push(link(source, pointById.get(id), `class="sd-source-link" data-source-link="${id}"`));
      }
    }
    const nodes = facts.map(({ target, member, name, share, holdings, roles }, i) => {
      const p = points[i];
      return `<div class="sd-miner${target ? " sd-target" : ""}" role="img" aria-label="${escape(roles)}" title="${escape(roles)}"
        data-graph-miner="${miners[i].id}" data-private="${member}" style="left:${p.x}%;top:${p.y}px;width:${98 / columns}%">
        <span class="sd-circle">${share}</span><strong>${escape(name)}</strong>
        <span class="sd-holding">${target ? "Target · " : ""}${holdings}</span></div>`;
    }).join("");
    const layout = { line: "line", ring: "ring", complete: "all-to-all" }[state.layout];
    const title = forwarding ? `${compare ? "Comparing delivery" : "Peer forwarding"} · ${layout}` : "Direct delivery";
    const latency = state.config ? ` (${seconds(state.config.propagationMs)}${forwarding ? " per link" : ""})` : "";
    const sourceNote = state.sourcePeerIds.length ? "Dashed links connect the external stale-block source." : "The external source has no connected peers.";
    let caption = forwarding
      ? `${compare ? "Forwarding shown. " : ""}Blocks travel along peer links${latency}. ${compare ? "The direct run delivers each new block to everyone. " : ""}${sourceNote}`
      : `Every new block goes directly to all other miners${latency}.`;
    if (aggregate) caption += ` The group represents all ${count * (count - 1) / 2} connections.`;
    if (state.privateEnabled) {
      const members = facts.filter((miner) => miner.member).length;
      const timing = state.config ? ` at ${seconds(state.config.privatePropagationMs)}` : "";
      caption += ` Miners with dashed rings (${members}) share full blocks privately${timing}${state.comparePrivate ? " in group-on runs" : ""}.`;
    }
    if (alternateShares(state)) caption += " Circles show the baseline hashpower shares.";
    const neighbors = new Map(miners.map((miner) => [miner.id, []]));
    if (forwarding) {
      const names = new Map(miners.map((miner, i) => [miner.id, facts[i].name]));
      for (const [a, b] of state.edges) {
        neighbors.get(a).push(names.get(b));
        neighbors.get(b).push(names.get(a));
      }
    }
    const roster = facts.map(({ roles }, i) => {
      const id = miners[i].id;
      const adjacency = forwarding ? ` Linked peers include ${neighbors.get(id).join(", ")}.${state.sourcePeerIds.includes(id) ? " Connected to the external source." : ""}` : "";
      return `<li>${escape(roles)}.${escape(adjacency)}</li>`;
    }).join("");
    return `<section class="sd-panel sd-network" data-network-model="${state.network}" aria-labelledby="sdNetworkHeading">
      <header class="sd-head"><h2 id="sdNetworkHeading">Miner network</h2><span>${title}</span></header>
      <div class="sd-network-plot${aggregate ? " sd-aggregate" : ""}" style="height:${height}px"><svg class="sd-links" viewBox="0 0 1000 ${height}" preserveAspectRatio="none" aria-hidden="true">${paths.join("")}</svg>
        ${forwarding ? `<span class="sd-source" style="top:${source.y}px">External source</span>` : ""}${nodes}</div>
      <p class="sd-caption">${caption}</p>
      ${relayExceptions(state, facts)}
      <details class="sd-roster"${open ? " open" : ""}><summary>Miner details <span>(${count})</span></summary><ul>${roster}</ul></details>
    </section>`;
  }

  let lastState;
  let drawnColumns;
  let observer;

  function render(state) {
    const root = document.getElementById("frSetupDiagram");
    if (!root || state.miners.length < 2) return;
    const roster = root.querySelector(".sd-roster");
    const open = roster?.open;
    const restoreFocus = roster?.querySelector("summary") === document.activeElement;
    lastState = state;
    drawnColumns = columnsForWidth(root.clientWidth);
    root.innerHTML = `<div class="sd-scene${state.miners.length > 8 ? " sd-many" : ""}">${fork(state)}${network(state, open, drawnColumns)}${timing(state)}</div>`;
    if (restoreFocus) root.querySelector(".sd-roster summary").focus();
    if (!observer) {
      observer = new ResizeObserver(() => {
        if (lastState.miners.length > 8 && columnsForWidth(root.clientWidth) !== drawnColumns) render(lastState);
      });
      observer.observe(root);
    }
  }

  window.forkRaceDiagram = { render };
})();
