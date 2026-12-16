(() => {
  "use strict";

  const maps = [
    {
      comparison: "downloads",
      title: "Stay − switch with stale block relay",
      meaning: "Positive values mean the target earned more by staying.",
    },
    {
      comparison: "change",
      title: "Change in the gap vs. stale header relay",
      meaning: "Positive values mean stale block relay favors staying, even if switching still pays more.",
    },
  ];
  const signed = new Intl.NumberFormat("en-US", { maximumFractionDigits: 4, signDisplay: "exceptZero" });
  const format = (value) => signed.format(value).replace("-", "−");
  const seconds = (ms) => `${ms / 1000} s`;

  function element(tag, text, className) {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (className) node.className = className;
    return node;
  }

  function sliceName({ parameters, result }) {
    const network = (parameters.networkModel ?? result.config.network_model) === "forwarding" ? "Forwarding" : "Direct";
    const privateRelay = parameters.privateRelay ?? result.config.private_miners?.length;
    return `${network} · ${seconds(parameters.fetchMs)} · Private relay ${privateRelay ? "on" : "off"}`;
  }

  function estimate(scenario, comparison, newOnly) {
    const metrics = window.forkRaceResults.gaps(scenario, newOnly);
    if (!metrics) return null;
    const metric = metrics[comparison];
    const { total, trials, count, ci, uncertain } = metric;
    const value = total * 10000 / trials;
    const interval = ci ? `Approx. paired 95% interval ${format(ci[0] * 10000)} to ${format(ci[1] * 10000)} · ` : "";
    const frequency = Number.isFinite(count) ? `${count.toLocaleString("en-US")} of ${trials.toLocaleString("en-US")} forks differed` : "Count unavailable";
    const detail = interval + frequency + ".";
    if (comparison === "change") return { value, sparse: uncertain, detail };

    const outcome = {
      crossing: "Staying led only with stale block relay.",
      already: "Staying led under both policies.",
      narrowed: "Stale block relay narrowed the lead for switching.",
      switch: "Switching led with stale block relay.",
      tie: "Both choices tied with stale block relay.",
    }[metrics.outcome];
    const baseline = format(metrics.headers.total * 10000 / trials) + (metrics.headers.uncertain ? "*" : "");
    return { value, sparse: uncertain, detail: `${detail} The gap under stale header relay was ${baseline}. ${outcome}` };
  }

  function chart(map, scenarios, selected, shares, times, onSelect, newOnly) {
    const cells = scenarios.map((scenario) => ({ scenario, metric: estimate(scenario, map.comparison, newOnly) }));
    const limit = Math.max(...cells.map(({ metric }) => Math.abs(metric?.value ?? 0)));
    const panel = element("section", undefined, "fr-heatmap");
    const scroll = element("div", undefined, "fr-heat-scroll");
    const table = element("table");
    table.setAttribute("aria-label", `${map.title} per 10,000 forks by target hashpower and extra mining time`);
    const head = table.createTHead().insertRow();
    for (const label of ["Extra time", ...shares.map((share) => `${share}%`)]) {
      const th = element("th", label);
      th.scope = "col";
      head.append(th);
    }
    const body = table.createTBody();
    for (const time of times) {
      const row = body.insertRow();
      const th = element("th", seconds(time));
      th.scope = "row";
      row.append(th);
      for (const share of shares) {
        const td = row.insertCell();
        const cell = cells.find(({ scenario: { parameters: p } }) => p.hashrate === share && p.persistenceMs === time);
        if (!cell?.metric) {
          td.textContent = "—";
          td.setAttribute("aria-label", "No result");
          continue;
        }
        const { scenario, metric } = cell;
        const button = element("button", format(metric.value));
        button.type = "button";
        button.dataset.scenario = scenario.id;
        button.setAttribute("aria-pressed", scenario === selected);
        button.title = `${share}% hashpower, ${seconds(time)} extra. ${format(metric.value)} blocks per 10,000 forks. ${metric.detail}`;
        button.setAttribute("aria-label", button.title);
        if (metric.sparse) button.append(element("sup", "*"));
        if (metric.value !== 0) {
          button.style.setProperty("--heat", metric.value > 0 ? "var(--heat-gain)" : "var(--heat-loss)");
          button.style.setProperty("--strength", `${100 * Math.abs(metric.value) / limit}%`);
        }
        button.addEventListener("click", () => onSelect(scenario.id));
        td.append(button);
      }
    }
    scroll.append(table);
    const legend = element("div", undefined, "fr-heat-scale");
    if (limit) {
      legend.append(element("span", format(-limit)), element("span", "0"), element("span", format(limit)));
    } else {
      legend.textContent = cells.some(({ metric }) => metric) ? "All observed values are zero" : "No results";
    }
    const metric = cells.find(({ scenario }) => scenario === selected)?.metric;
    const detail = element("p", `${selected.parameters.hashrate}% · ${seconds(selected.parameters.persistenceMs)} extra · ${metric?.detail ?? "No result"}`);
    detail.setAttribute("role", "status");
    panel.append(element("h3", map.title), element("p", map.meaning), scroll, legend, detail);
    return panel;
  }

  function render(root, result, selectedId, onSelect, rewardBasis) {
    const selected = result?.scenarios.find((scenario) => scenario.id === selectedId);
    const shares = result?.config.hashrates ?? [];
    const times = result?.config.persistenceMs ?? [];
    root.hidden = !selected || shares.length < 2 || times.length < 2;
    if (root.hidden) {
      root.replaceChildren();
      return;
    }
    const p = selected.parameters;
    const slices = new Map();
    for (const scenario of result.scenarios) {
      const name = sliceName(scenario);
      if (!slices.has(name)) slices.set(name, []);
      slices.get(name).push(scenario);
    }
    const current = sliceName(selected);
    const container = element("div", undefined, "fr-heatmaps");
    const heading = element("div", undefined, "fr-heat-heading");
    heading.append(element("h2", "When does staying pay?"));
    if (slices.size > 1) {
      const select = element("select");
      select.setAttribute("aria-label", "Network and download settings for both heatmaps");
      for (const name of slices.keys()) select.add(new Option(name, name, false, name === current));
      select.addEventListener("change", () => {
        const slice = slices.get(select.value);
        const sameCell = slice.find(({ parameters }) => parameters.hashrate === p.hashrate && parameters.persistenceMs === p.persistenceMs);
        onSelect((sameCell || slice[0]).id);
      });
      heading.append(select);
    } else {
      heading.append(element("p", current));
    }
    const newOnly = rewardBasis === "new";
    const units = newOnly ? "New accepted target blocks" : "Accepted target blocks, including the initial fork";
    const grid = element("div", undefined, "fr-heat-grid");
    for (const map of maps) grid.append(chart(map, slices.get(current), selected, shares, times, onSelect, newOnly));
    container.append(heading, element("p", `${units}, per 10,000 supplied forks. Select a cell to inspect the same hashpower and extra mining time in both tables.`), grid,
      element("p", "* Fewer than 30 forks differed, or the interval includes zero or is unavailable. An observed zero can miss rare effects.", "fr-heat-note"));

    // Streaming results and selection changes rebuild the tables while a reader may be navigating them.
    const focused = root.contains(document.activeElement) ? document.activeElement : null;
    const panel = [...root.querySelectorAll(".fr-heatmap")].indexOf(focused?.closest(".fr-heatmap"));
    const offsets = [...root.querySelectorAll(".fr-heat-scroll")].map((node) => [node.scrollLeft, node.scrollTop]);
    root.replaceChildren(container);
    root.querySelectorAll(".fr-heat-scroll").forEach((node, index) => {
      if (offsets[index]) node.scrollTo(...offsets[index]);
    });
    if (focused) {
      const target = panel < 0 ? root.querySelector("select") :
        grid.children[panel].querySelector(`button[data-scenario="${CSS.escape(focused.dataset.scenario)}"]`);
      target?.focus({ preventScroll: true });
    }
  }

  window.forkHeatmaps = { render };
})();
