(() => {
  "use strict";

  const $ = id => document.getElementById(id);
  const stateName = {header: "header only", body: "awaiting validation", validated: "validated", stale: "stale"};

  // Keep each block in place when the reader moves between events or changes rules.
  function diagram(svg, columns) {
    const width = 92 + columns * 72;
    svg.setAttribute("viewBox", `0 0 ${width} 136`);
    const nodes = [["P", 33, 68]];
    for (const [branch, y] of [["A", 36], ["B", 100]]) {
      for (let i = 1; i <= columns; ++i) {
        nodes.push([branch + (i === 1 ? "" : i), 53 + 72 * i, y]);
      }
    }
    svg.innerHTML = nodes.map(([name, x, y]) => {
      const branch = name[0];
      const link = name === "A" ? "M51 68H67L99 36H107" : name === "B" ? "M67 68L99 100H107" : `M${x - 54} ${y}h36`;
      return `<g data-block="${name}" class="rp-node${branch === "B" ? " on-b" : ""}">
        ${name === "P" ? "" : `<path class="fork-link${branch === "B" ? " to-b" : ""}" d="${link}"/>`}
        <g transform="translate(${x} ${y})">
          <rect class="rp-mining" x="-23" y="-23" width="46" height="46"/>
          <rect class="rp-block" x="-18" y="-18" width="36" height="36"/>
          <text class="block-label" y="6">${name}</text>
        </g>
      </g>`;
    }).join("");
    const blocks = [...svg.querySelectorAll("[data-block]")];
    const label = svg.closest("div").querySelector(".example-label strong");
    return (states, tip, text) => {
      const descriptions = [];
      for (const block of blocks) {
        const name = block.dataset.block;
        const state = ["P", "A", "A2"].includes(name) ? "validated" : states[name];
        block.classList.toggle("absent", !state);
        for (const key of Object.keys(stateName)) block.classList.toggle("rp-" + key, key === state);
        block.classList.toggle("mining", name === tip);
        if (state) descriptions.push(name + " " + stateName[state]);
      }
      label.textContent = text;
      svg.setAttribute("aria-label", text + ". " + descriptions.join(", ") + ".");
    };
  }

  function timeline(figure, steps, initial, render) {
    const controls = figure.querySelector(".example-steps");
    const caption = figure.querySelector("figcaption");
    const play = document.createElement("button");
    play.type = "button";
    let index = initial;
    let replay = initial > 0;
    let timer;
    const last = steps.length - 1;
    const buttons = steps.map((step, i) => {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = step;
      button.addEventListener("click", () => {
        replay = false;
        pause();
        show(i);
      });
      controls.append(button);
      return button;
    });
    controls.append(play);

    function pause() {
      clearInterval(timer);
      timer = null;
      play.textContent = replay || index === last ? "Replay" : "Play";
    }
    function show(i) {
      index = i;
      buttons.forEach((button, j) => button.setAttribute("aria-pressed", String(j === i)));
      caption.textContent = render(i);
      if (i === last || !timer) pause();
    }
    play.addEventListener("click", () => {
      if (timer) return pause();
      if (replay || index === last) {
        replay = false;
        show(0);
      }
      play.textContent = "Pause";
      timer = setInterval(() => show(index + 1), 3500);
    });
    window.addEventListener("hashchange", pause);
    document.addEventListener("visibilitychange", () => { if (document.hidden) pause(); });
    show(index);
    return () => {
      pause();
      show(index);
    };
  }

  const relay = $("relayExample");
  const [headers, blocks] = [...relay.querySelectorAll("svg")].map(svg => diagram(svg, 4));
  timeline(relay, ["B", "B2", "B3", "Charlie mines"], 0, i => {
    const waiting = {B: "header"};
    const ready = {B: "validated"};
    if (i >= 1) {
      waiting.B2 = "header";
      ready.B2 = "validated";
    }
    if (i >= 2) {
      waiting.B3 = "body";
      ready.B3 = "validated";
    }
    if (i === 3) {
      waiting.A3 = "validated";
      ready.B4 = "validated";
    }
    const left = i === 3 ? "A3" : "A2";
    const right = ["A2", "A2", "B3", "B4"][i];
    headers(waiting, left, "Charlie mines on " + left);
    blocks(ready, right, "Charlie mines on " + right);
    return [
      "Charlie mines on A2 in both cases. The dashed square means he only has B’s header. A filled square means he has validated the block.",
      "Bob finds B2 and ties A2. Charlie keeps mining on A2. With stale block relay he has time to validate B2.",
      "B3 puts Bob ahead. With headers, Charlie still needs B and B2. With both already validated, he can check B3 and switch to it.",
      "Charlie finds a block during that delay. With headers he extends A2 to A3. With blocks he extends B3 to B4.",
    ][i];
  });

  const deadline = $("deadlineExample");
  const bob = diagram(deadline.querySelector("svg"), 4);
  const rules = document.querySelector(".example-rules");
  const refresh = timeline(deadline, ["0 s", "59 s", "60 s", "75 s", "90 s"], 2, i => {
    const rule = rules.querySelector("input:checked").value;
    const stop = {strict: 2, tie: 3, open: 4}[rule];
    const switched = i >= stop;
    const other = i === 4 ? "A4" : i === 3 ? "A3" : "A2";
    const tip = switched ? other : i === 0 ? "B" : "B2";
    const states = {B: switched ? "stale" : "validated"};
    if (i >= 1) states.B2 = states.B;
    if (i >= 3) states.A3 = "validated";
    if (i === 4) states.A4 = "validated";
    deadline.querySelector(".example-label span").textContent = [
      "Alice leads", "Bob ties", rule === "open" ? "Still tied" : "Deadline", "Alice finds A3", "Alice finds A4",
    ][i];
    bob(states, tip, "Bob mines on " + tip);
    if (i === 0) return "Bob validates A2. He is one block behind and chooses to keep mining on B.";
    if (i === 1) return "Bob finds B2 at 59 seconds. Alice keeps mining on A2. The branches have equal work.";
    if (i === 2) return {
      strict: "Bob found B2 at 59 seconds. One second later he switches to A2. The hatched blocks, B and B2, become stale.",
      tie: "Bob tied the race at 59 seconds. The deadline passes while the branches are tied, so he keeps mining on B2 until the tie breaks.",
      open: "Bob tied the race at 59 seconds. He has no timer and keeps mining on B2, even if Alice pulls one block ahead.",
    }[rule];
    if (i === 3) return {
      strict: "Alice extends A2. Bob already switched at 60 seconds and now follows A3.",
      tie: "Alice breaks the tie with A3. The deadline has passed, so Bob switches to A3.",
      open: "Alice breaks the tie with A3. Bob is only one block behind, so he keeps trying on B2.",
    }[rule];
    return rule === "open"
      ? "A4 leaves Bob two blocks behind. Even without a deadline, he now gives up and switches to A4."
      : `Alice adds A4. Bob has been following her branch since ${rule === "strict" ? "60" : "75"} seconds.`;
  });
  rules.addEventListener("change", refresh);

  const rewards = $("rewardExample");
  const [leave, stay] = [...rewards.querySelectorAll("svg")].map(svg => diagram(svg, 3));
  const rows = $("examplePayoffs").tBodies[0].rows;
  timeline(rewards, ["0 s", "59 s", "60 s"], 2, i => {
    const settled = i === 2;
    const branch = settled ? "stale" : "validated";
    leave({B: "stale", A3: i ? "validated" : null}, null, i ? "Bob earns 1" : "Bob follows A2");
    stay({B: branch, B2: i ? branch : null}, null, settled ? "Bob earns 0" : "Race open");
    rows[1].cells[1].textContent = i ? "1" : "0";
    rows[2].cells[1].textContent = i ? "3" : "2";
    for (const [index, value] of [2, 0, 2].entries()) {
      rows[index].cells[2].textContent = settled ? value : "—";
    }
    return [
      "Bob can join Alice on A2 or keep mining on B. A dash means the fork is still open and rewards are undecided.",
      "Bob finds a block at 59 seconds. Switching earns him A3. Staying gives him B2, which only ties A2. The tie is still open.",
      "Bob’s discovery earns one reward on A2. On B it only ties the race. At the deadline he abandons B and B2, shown hatched.",
    ][i];
  });
})();
