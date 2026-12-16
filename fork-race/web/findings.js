(() => {
  "use strict";

  const $ = id => document.getElementById(id);
  const study = window.forkRaceLab.studyData.estimates;
  const names = {strict: "Strict · 60 s", tie: "Resolve a tie", open: "No deadline"};
  const signed = (value, digits) => (value > 0 ? "+" : "") + value.toFixed(digits).replace("-", "−");
  const perMillion = value => {
    const scaled = value * 1e6;
    return signed(scaled, Math.abs(scaled) < 1 ? 3 : Math.abs(scaled) < 10 ? 2 : 1);
  };
  const interval = ({low, high}, format = perMillion) =>
    low === null ? "Too few changes" : `[${format(low)}, ${format(high)}]`;

  function measure(id, draw) {
    const panel = $(id);
    const picker = panel.querySelector(".choices");
    picker.innerHTML = `<fieldset><legend class="fr-sr-only">Incentive measure</legend>
      <label><input type="radio" name="${id}Metric" value="D" checked>Reward gap (D)</label>
      <label><input type="radio" name="${id}Metric" value="M">Share incentive (M)</label>
    </fieldset>`;
    const update = () => {
      const m = picker.querySelector("input:checked").value;
      const definition = panel.querySelector(".definition");
      if (definition) definition.textContent = m === "D"
        ? "D measures Bob’s rewards for staying minus his rewards for switching."
        : "M measures the incentive to increase Bob’s share of all rewards. It accounts for the change in total rewards.";
      draw(m);
    };
    panel.addEventListener("input", update);
    update();
  }

  function forest(target, rows) {
    const values = rows.flatMap(([, v]) => [v.low, v.mean, v.high]).filter(Number.isFinite);
    const min = Math.min(0, ...values);
    const max = Math.max(0, ...values);
    const x = value => 100 * (value - min) / (max - min || 1);
    $(target).innerHTML = rows.map(([label, v]) => {
      const range = v.low === null ? "" :
        `<span class="whisker" style="left:${x(v.low)}%;width:${x(v.high) - x(v.low)}%"></span>`;
      return `<div class="effect">
        <span>${label}</span>
        <span class="scale" aria-hidden="true">
          <span class="origin" style="left:${x(0)}%"></span>
          ${range}<span class="estimate" style="left:${x(v.mean)}%"></span>
        </span>
        <span class="reading">${perMillion(v.mean)}<small>${interval(v)}</small></span>
      </div>`;
    }).join("");
  }

  measure("reference", m => {
    const rules = Object.keys(names);
    forest("referencePlot", rules.map(r => [names[r], study.reference[r][m].delta]));
    $("policyGaps").innerHTML = rules.map(r => {
      const gap = study.reference[r][m];
      return `<tr><th scope="row">${names[r]}</th>
        <td>${signed(gap.headers, 6)}</td><td>${signed(gap.downloads, 6)}</td></tr>`;
    }).join("");
  });

  measure("delayStudy", m => {
    $("delayRows").innerHTML = study.delays[$("delayRule").value].map(row =>
      `<tr><th scope="row">${row.ms / 1000} s</th><td>${row.counts[m]}</td>
        <td>${perMillion(row[m].mean)}</td><td>${interval(row[m])}</td></tr>`).join("");
  });
  function valueRow(label, value, uncertainty = "") {
    return `<div><dt>${label}</dt><dd>${value}${uncertainty && `<small>${uncertainty}</small>`}</dd></div>`;
  }

  function crossing(result, variable) {
    const hash = variable === "hash";
    $("crossingTitle").textContent = (hash ? "Break-even hashpower" : "Break-even reward for B") + " · six-hour cutoff";
    $("crossingAssumption").textContent = hash
      ? "All blocks pay one reward. Alice and Charlie split the remaining hashpower equally."
      : "Bob has 30% of the hashpower. Only B pays a multiple of the usual reward.";
    if (!result) {
      $("crossingData").textContent = "No crossing estimated. The strict rule’s reward gap stayed negative over the 26–52% exploratory sweep.";
      return;
    }
    const level = n => n.toFixed(hash ? 4 : 5) + (hash ? "%" : "×");
    const shift = n => signed(n, 5) + (hash ? " pp" : "×");
    const row = (label, v, fmt) => valueRow(label, fmt(v.mean), interval(v, fmt));
    $("crossingData").innerHTML = `<dl class="estimates">
      ${row("Stale header relay", result.headers, level)}
      ${row("Stale block relay", result.downloads, level)}
      ${row(hash ? "Reduction in percentage points" : "Reduction", result.shift, shift)}
    </dl>`;
  }

  function plotSweep(rows, index, metric) {
    const values = rows.map(r => r.headers);
    const low = Math.min(0, ...values);
    const high = Math.max(0, ...values);
    const x = i => 66 + 502 * i / (rows.length - 1);
    const y = v => 178 - 148 * (v - low) / (high - low);
    const picked = rows[index];
    const guide = n => `<path class="guide" d="M66 ${y(n)}H568"/>
      <text x="57" y="${y(n) + 5}" text-anchor="end">${n ? signed(n, 3) : "0"}</text>`;
    const ticks = rows.map((r, i) => ![26, 31, 36, 41, 46, 52].includes(r.pct) ? ""
      : `<text x="${x(i)}" y="211" text-anchor="middle">${r.pct}%</text>`).join("");
    $("sweepCurve").innerHTML = `<svg viewBox="0 0 600 225" role="img"
      aria-label="${metric} per fork under stale header relay from 26 to 52 percent hashpower. At ${picked.pct} percent the gap is ${signed(picked.headers, 6)}.">
      ${[...new Set([low, 0, high])].filter(v => !v || Math.abs(y(v) - y(0)) > 20).map(guide).join("")}${ticks}
      <path class="zero" d="M66 ${y(0)}H568"/>
      <polyline points="${values.map((v, i) => x(i) + "," + y(v)).join(" ")}"/>
      <path class="cursor" d="M${x(index)} 20V185"/>
      <circle cx="${x(index)}" cy="${y(picked.headers)}" r="6"/>
    </svg>`;
    $("sweepValue").value = picked.pct + "%";
    $("sweepShare").setAttribute("aria-valuetext", picked.pct + "%");
    $("sweepData").innerHTML = valueRow("Stale header relay", signed(picked.headers, 7))
      + valueRow("Stale block relay", signed(picked.downloads, 7))
      + valueRow("Change per million", perMillion(picked.delta.mean), interval(picked.delta));
  }

  measure("thresholdStudy", m => {
    const rule = $("crossingRule").value;
    const variable = $("crossingVariable").value;
    crossing(study.thresholds[rule][m][variable], variable);
    plotSweep(study.grid[rule][m], $("sweepShare").valueAsNumber - 26, m);
  });

  measure("preference", m => {
    forest("workerPlot", study.equal.map(row => [`${row.submit} / ${row.job} ms`, row[m]]));
  });

  const networkNotes = {
    complete: "Charlie can receive blocks directly from Bob.",
    private: "A private link carries blocks between Bob and Charlie in 10 ms.",
    cached: "All three miners have B at the start of the race.",
    "no-alice-service": "Alice can announce stale headers but will not serve the blocks.",
    "no-charlie-fetch": "Charlie receives stale announcements but opts out of proactive downloads.",
    "no-bob-relay": "The external source can still announce B to Alice.",
    "no-charlie-relay": "Charlie does not participate in stale tip relay.",
    none: "No miner participates in stale tip relay.",
    tree: "Nine miners share a tree. Bob connects to just one peer.",
    mesh: "Each of the nine miners connects to every other miner.",
  };

  function topology(name) {
    const large = ["tree", "mesh"].includes(name);
    let nodes = [[66, 70], [290, 70], [514, 70]];
    let links = [[0, 1], [1, 2]];
    if (name === "tree") {
      nodes = [[40, 110], [155, 110], [285, 50], [285, 170], [415, 20], [415, 80], [415, 140], [415, 200], [545, 20]];
      links = [[0, 1], [1, 2], [1, 3], [2, 4], [2, 5], [3, 6], [3, 7], [4, 8]];
    } else if (name === "mesh") {
      nodes = Array.from({length: 9}, (_, i) => {
        const angle = 2 * Math.PI * i / 9;
        return [290 - 240 * Math.cos(angle), 110 - 90 * Math.sin(angle)];
      });
      links = nodes.flatMap((_, i) => nodes.slice(0, i).map((_, j) => [j, i]));
    }
    const direct = ["complete", "private"].includes(name);
    const names = ["Bob", "Alice", "Charlie"];
    const path = links.map(([i, j]) => `M${nodes[i]}L${nodes[j]}`).join("");
    $("relayPaths").innerHTML = `<svg viewBox="0 0 580 ${large ? 220 : 118}" aria-hidden="true">
      <path d="${path}"/>
      ${direct ? `<path class="${name}" d="M66 70Q290 -45 514 70"/>` : ""}
      ${nodes.map(([x, y], i) => `<circle cx="${x}" cy="${y}" r="9"/>
        ${!large || i === 0 ? `<text x="${x}" y="${y + 37}">${names[i]}</text>` : ""}`).join("")}
    </svg>`;
  }

  measure("connections", m => {
    const name = $("networkCase").value;
    const row = study.network.find(r => r.name === name);
    const compareWith = {tree: "mesh", mesh: "tree"}[name] ?? "line";
    const baseline = study.network.find(r => r.name === compareWith);
    const change = v => v.zero ? "No change observed" : perMillion(v.mean);
    const label = $("networkCase").selectedOptions[0].textContent;
    const control = {tree: "Nine-miner tree", mesh: "Nine-miner mesh", line: "Three-miner line"}[compareWith];
    topology(name);
    $("networkNote").textContent = networkNotes[name];
    $("networkData").innerHTML = [baseline, row].map(r =>
      valueRow(r === baseline ? control : label, change(r[m]), r[m].zero ? "" : interval(r[m]))
    ).join("");
    const count = row.n.toLocaleString("en-US");
    $("networkUnits").textContent = `Change in ${m} per million forks from stale header relay to stale block relay. One-hour cutoff, ${count} weighted draws per network. Brackets show approximate 95% intervals where estimable.`;
  });

})();
