import {concentrated, equal, estimate, parseShares} from "./propagation.mjs";

const byId = id => document.getElementById(id);
const formatTime = t => t > 0 && t < 1 ? Math.round(t * 1000) + " ms" : t + " s";
function percent(value, signed = false, places = 3) {
    const magnitude = Math.abs(value * 100).toFixed(places);
    const sign = Number(magnitude) === 0 ? "" : value < 0 ? "−" : signed ? "+" : "";
    return sign + magnitude + "%";
}

let delay = 10;
let shares = concentrated;
let customShares = [...concentrated];
let samples;
let step = 3;
let timer;
let curves;
const distribution = byId("distribution");
const allMiners = byId("all");
const points = byId("samples");
const hasSamples = () => shares === concentrated;
const smallest = () => shares.indexOf(shares.at(-1));

function drawRace() {
    const fork = delay > 2;
    const lost = fork && step === 3;
    const message = [
        "Alice finds A on P and starts mining on A immediately. She sends A to Bob.",
        delay <= 1 ? "Bob already has A. Both miners are working on the same tip."
            : "A is still in transit. Bob continues to mine on P.",
        fork ? "Bob finds B on P before A reaches him. Each miner keeps building on their own block."
            : "Bob has received A. His new block B extends A, so there’s no race.",
        fork ? "Alice extends A at 30 s. When Bob receives A2, he switches to Alice’s branch and B becomes stale."
            : "At 30 s Alice builds C on B. All three blocks are on the same chain.",
    ][step];
    byId("contrast").textContent = fork ? "Try a 1-second delay" : "Try a 10-second delay";
    byId("outcome").textContent = byId("race-alt").textContent = message;
    byId("bob-block").setAttribute("transform", fork ? "translate(170 112)" : "translate(285 46)");
    byId("bob-edge").setAttribute("d", fork ? "M94 79L133 112H170" : "M170 46H285");
    byId("last-edge").setAttribute("d", fork ? "M170 46H351" : "M285 46H418");
    byId("last-block").setAttribute("transform", fork ? "translate(351 46)" : "translate(418 46)");
    byId("last-block").querySelector("text").textContent = fork ? "A2" : "C";
    byId("bob-label").setAttribute("y", fork ? 36 : -28);
    byId("bob-label").textContent = lost ? "Bob · stale" : "Bob";
    byId("bob-block").classList.toggle("stale", lost);
    for (const name of ["bob", "last"]) {
        const hide = step < (name === "bob" ? 2 : 3);
        for (const part of ["edge", "block"]) byId(name + "-" + part).style.display = hide ? "none" : "";
    }
    byId("relay-progress").style.display = step === 1 ? "" : "none";
    byId("in-flight").setAttribute("cx", 185 + 217 * (delay <= 1 ? 1 : 1 / delay));
    byId("receipt").textContent = delay <= 1 ? "Bob has A" : "A arrives at " + formatTime(delay);
    for (const b of document.querySelectorAll("[data-step]")) b.setAttribute("aria-pressed", Number(b.dataset.step) === step);
    byId("play").textContent = timer ? "Pause" : step < 3 ? "Play" : "Replay";
}

function stop() {
    clearInterval(timer);
    timer = undefined;
}
document.querySelectorAll("[data-step]").forEach(b => b.addEventListener("click", () => {
    stop();
    step = Number(b.dataset.step);
    drawRace();
}));
byId("contrast").addEventListener("click", () => {
    stop();
    step = 0;
    changeDelay(delay > 2 ? 1 : 10);
    byId("play").click();
});
byId("play").addEventListener("click", () => {
    if (timer) {
        stop();
    } else {
        if (step === 3) step = 0;
        timer = setInterval(() => {
            if (++step === 3) stop();
            drawRace();
        }, 2400);
    }
    drawRace();
});

function seriesFor(metric) {
    const last = smallest();
    const miner = (i, style) => ({
        label: last === 0 ? "All miners" : shares[i] + "% miner", style,
        value: row => row[metric][i],
    });
    if (last === 0) return [miner(0, "big")];
    const list = [miner(0, "big")];
    if (metric === "stale") list.push({label: "Network", style: "average", value: row => row.network});
    list.push(miner(last, "little"));
    if (allMiners.checked) {
        for (let i = 1; i < last; i++) {
            if (shares[i] !== shares[i - 1]) list.push(miner(i, "other"));
        }
    }
    return list;
}

const plots = ["stale", "revenue"].map(metric => {
    const svg = byId(metric + "-chart").querySelector("svg");
    const values = byId(metric + "-values");
    const earnings = metric === "revenue";
    let moveCursor;
    let pick;

    function draw() {
        const width = Math.max(240, Math.round(svg.getBoundingClientRect().width));
        const narrow = width < 460;
        const top = 18;
        const bottom = narrow ? 191 : 221;
        const left = 52;
        const right = width - (narrow ? 12 : 119);
        const byRate = earnings && byId("axis").value === "network";
        const axis = byRate ? "network" : "seconds";
        const end = curves.at(-1);
        const x = row => left + (right - left) * row[axis] / end[axis];
        const lines = seriesFor(metric);
        const focus = lines.filter(s => s.style !== "other");
        const maximum = Math.max(...lines.map(s => Math.abs(s.value(end))));
        const limit = Math.max(1, Math.ceil(maximum * 100 * (earnings ? 2 : 1))) / (earnings ? 200 : 100);
        const zero = earnings ? (top + bottom) / 2 : bottom;
        const y = value => zero - value / limit * (zero - top);
        const precision = Math.max(2, -Math.floor(Math.log10(end.network * 25)) + 1);
        const shortAxis = byRate && (width < 335 || (precision > 2 && width < 520));
        const parts = [];
        svg.setAttribute("viewBox", `0 0 ${width} ${bottom + 56}`);
        for (let tick = 0; tick <= 4; tick++) {
            const rate = limit * (1 - tick / (earnings ? 2 : 4));
            const yy = y(rate);
            const xx = left + (right - left) * tick / 4;
            const label = byRate ? Number((end.network * 100 * tick / 4).toFixed(precision)) + "%" : 5 * tick + " s";
            parts.push(`<path class="${rate ? "grid" : "baseline"}" d="M${left} ${yy}H${right}"/>
                <text x="${left - 8}" y="${yy + 4}" text-anchor="end">${Number((100 * rate).toFixed(2))}%</text>`);
            if (shortAxis && tick % 2) continue;
            parts.push(`<text x="${xx}" y="${bottom + 21}" text-anchor="${tick === 4 && narrow ? "end" : "middle"}">${label}</text>`);
        }
        parts.push(`<text x="${(left + right) / 2}" y="${bottom + 48}" text-anchor="middle">${byRate ? "Network stale rate" : "Propagation delay"}</text>`);
        for (const line of lines.reverse()) {
            const pts = curves.map(row => x(row).toFixed(2) + "," + y(line.value(row)).toFixed(2));
            parts.push(`<polyline class="curve ${line.style}" points="${pts.join(" ")}"/>`);
        }
        if (hasSamples() && points.checked && samples) {
            for (const line of focus) {
                for (const sample of samples) {
                    const row = {seconds: sample.ms / 1000, network: sample.network[0], [metric]: sample[metric].map(pair => pair[0])};
                    parts.push(`<circle class="sample ${line.style}" cx="${x(row)}" cy="${y(line.value(row))}" r="3.8"><title>${formatTime(row.seconds)} · ${line.label} · ${percent(line.value(row), earnings)}</title></circle>`);
                }
            }
        }
        if (!narrow) {
            const labels = focus.map(s => ({...s, lineY: y(s.value(end))})).sort((a,b) => a.lineY - b.lineY);
            let next = top;
            labels.forEach((s, i) => {
                const yy = Math.min(bottom - (labels.length - i - 1) * 20, Math.max(s.lineY, next));
                next = yy + 20;
                parts.push(`<path class="leader ${s.style}" d="M${right} ${s.lineY}l12 ${yy - s.lineY}"/>
                    <text class="line-label ${s.style}" x="${right + 16}" y="${yy + 4}">${s.label}</text>`);
            });
        }
        parts.push(`<g class="cursor"><path d="M0 ${top}V${bottom}"/>${focus.map(s =>
            `<circle class="${s.style}" r="5"/>`).join("")}</g>`);
        svg.innerHTML = parts.join("");
        const cursor = svg.querySelector(".cursor");
        values.innerHTML = focus.map(s => `<div class="${s.style}">${s.label}<strong></strong></div>`).join("");
        const numbers = values.querySelectorAll("strong");
        const dots = cursor.querySelectorAll("circle");
        moveCursor = row => {
            cursor.setAttribute("transform", `translate(${x(row)} 0)`);
            focus.forEach((s, i) => {
                dots[i].setAttribute("cy", y(s.value(row)));
                numbers[i].textContent = percent(s.value(row), earnings);
            });
        };
        pick = clientX => {
            const rect = svg.getBoundingClientRect();
            const px = (clientX - rect.left) * width / rect.width;
            const nearest = curves.reduce((a, b) => Math.abs(x(a) - px) < Math.abs(x(b) - px) ? a : b);
            changeDelay(nearest.seconds);
        };
        moveCursor(estimate(shares, delay));
    }

    svg.addEventListener("pointerdown", e => {
        if (e.button !== 0 || !e.isPrimary) return;
        svg.setPointerCapture(e.pointerId);
        pick(e.clientX);
    });
    svg.addEventListener("pointermove", e => {
        if (svg.hasPointerCapture(e.pointerId)) pick(e.clientX);
    });
    return {draw, update: row => moveCursor(row)};
});

function tr(label, ...cells) {
    return `<tr><th scope="row">${label}</th>${cells.map(value => `<td>${value}</td>`).join("")}</tr>`;
}

function renderNumbers(row) {
    const last = smallest();
    const indices = last ? [0, last] : [0];
    const equalShares = last === 0;
    const gap = row.revenue[0] - row.revenue[last];
    const relativeLoss = delay ? row.stale[last] / row.stale[0] : 1;
    byId("comparison").textContent = !delay ? "With instant propagation, nobody loses a block to a propagation race."
        : equalShares ? "Every miner loses the same fraction of blocks. No miner gains a larger share of accepted rewards."
        : relativeLoss < 1.005 ? "The two miners have nearly identical stale rates at this hashrate distribution."
        : `At ${formatTime(delay)}, about ${(row.network * 1000).toFixed(2)} out of 1,000 blocks go stale. The ${shares[last]}% miner’s stale rate is ${relativeLoss.toFixed(2)} times the ${shares[0]}% miner’s rate.`;
    byId("revenue-note").textContent = `At a network stale rate of ${percent(row.network)}, ` +
        (gap < 1e-12 ? "all miners earn their proportional share." :
            `the gap between the largest and smallest miner is ${(gap * 100).toFixed(3)} percentage points relative to fair share.`);
    const margin = Number(byId("margin").value);
    byId("margin-label").textContent = margin + "%";
    byId("margin").setAttribute("aria-valuetext", margin + "%");
    const table = byId("profits");
    table.caption.textContent = `At ${formatTime(delay)} of delay and a ${margin}% starting margin`;
    table.tHead.innerHTML = `<tr><th>Change</th>${indices.map(i => `<th>${equalShares ? "All miners" : shares[i] + "% miner"}</th>`).join("")}</tr>`;
    table.tBodies[0].innerHTML = tr("Revenue", ...indices.map(i => percent(row.revenue[i], true))) +
        tr("Profit", ...indices.map(i => percent(row.revenue[i] * 100 / margin, true, 2)));
    if (byId("breakdown").open) {
        byId("rates").innerHTML = shares.map((share, i) => tr(share + "%", percent(row.stale[i]),
            percent(share / 100 * (1 + row.revenue[i])), percent(row.revenue[i], true))).join("");
    }
}

const decimal = new Intl.NumberFormat("en-US", {minimumFractionDigits: 3, maximumFractionDigits: 7});
const delaySliders = ["race-delay", "competitor-delay", "delay", "revenue-delay"].map(byId);

function setText(selector, value) {
    for (const node of document.querySelectorAll(selector)) node.textContent = value;
}

function updateCompetitor() {
    const alice = byId("alice-share");
    const share = alice.valueAsNumber;
    const others = (100 - share) / 100;
    const rate = others / 600;
    const mean = rate * delay;
    const none = Math.exp(-mean);
    const one = mean * none;
    const probability = -Math.expm1(-mean);
    const multiple = probability - one;
    const places = probability > 0 && probability < 0.0001 ? 5 : 3;

    alice.setAttribute("aria-valuetext", share + "%");
    setText("[data-alice-share]", share + "%");
    setText("[data-other-share]", (100 - share) + "%");
    setText("[data-other-fraction]", others);
    setText("[data-mean]", decimal.format(mean));
    setText("[data-competitor]", percent(probability, false, places));
    byId("alice-fraction").textContent = share / 100;
    byId("other-rate").textContent = decimal.format(rate);
    byId("window-seconds").textContent = delay;
    byId("no-competitor").textContent = percent(none, false, places);
    byId("one-discovery").textContent = percent(one, false, places);
    byId("multiple-discoveries").textContent = multiple > 0 && multiple < 1e-7
        ? "<0.00001%" : percent(multiple, false, 5);
}

function changeDelay(seconds) {
    delay = seconds;
    for (const input of delaySliders) {
        input.value = seconds;
        input.setAttribute("aria-valuetext", formatTime(seconds));
    }
    setText("[data-delay]", formatTime(seconds));
    byId("simple-rate").textContent = percent(seconds / 600);
    updateCompetitor();
    drawRace();
    const row = estimate(shares, delay);
    plots.forEach(plot => plot.update(row));
    renderNumbers(row);
}

function drawPlots() {
    for (const plot of plots) plot.draw();
}

function configure(next) {
    shares = next;
    byId("custom").hidden = distribution.value !== "custom";
    const distinct = new Set(shares);
    const last = smallest();
    byId("composition").innerHTML = shares.map((share, i) =>
        `<span style="width:${share}%" class="${share === shares[0] ? "big" : share === shares[last] ? "little" : "other"}" title="Miner ${i + 1} · ${share}%"></span>`).join("");
    byId("mix").textContent = !last ? `${shares.length} miners with ${shares[0]}% each` :
        `${shares.length} miners · ${shares.join("% · ")}%`;
    allMiners.disabled = distinct.size <= 2;
    if (allMiners.disabled) allMiners.checked = false;
    if (!hasSamples()) points.checked = false;
    points.disabled = !hasSamples() || !samples;
    byId("validation").hidden = !hasSamples() || !samples;
    byId("sample-status").textContent = !hasSamples() ? "Simulation points are available for the concentrated preset."
        : samples === null ? "The simulation data could not load. The analytical charts still work."
        : !samples ? "Loading simulation data…" : points.checked ? "Open circles are simulated means. Tap or drag either chart to change the delay."
        : "Tap or drag either chart to change the delay for the whole article.";
    curves = Array.from({length: 201}, (_, i) => estimate(shares, i / 10));
    drawPlots();
    changeDelay(delay);
}

byId("custom").addEventListener("submit", e => {
    e.preventDefault();
    try {
        customShares = parseShares(byId("shares").value);
        byId("share-error").textContent = "";
        byId("shares").removeAttribute("aria-invalid");
        configure(customShares);
    } catch (error) {
        byId("share-error").textContent = error.message + " The charts still show the previous shares.";
        byId("shares").setAttribute("aria-invalid", "true");
        byId("shares").focus();
    }
});
distribution.addEventListener("change", () => {
    byId("share-error").textContent = "";
    byId("shares").removeAttribute("aria-invalid");
    if (distribution.value === "custom") {
        byId("shares").value = customShares.join(", ");
        configure(customShares);
    } else configure(distribution.value === "equal" ? equal : concentrated);
});
byId("alice-share").addEventListener("input", updateCompetitor);
for (const slider of delaySliders) {
    slider.addEventListener("input", () => changeDelay(slider.valueAsNumber));
}
byId("axis").addEventListener("change", drawPlots);
allMiners.addEventListener("change", drawPlots);
points.addEventListener("change", () => configure(shares));
byId("breakdown").addEventListener("toggle", () => renderNumbers(estimate(shares, delay)));
byId("margin").addEventListener("input", () => renderNumbers(estimate(shares, delay)));

function showSamples() {
    const [key, index] = byId("metric").value.split("-");
    const get = row => key === "network" ? row.network : row[key][index];
    byId("runs").innerHTML = samples.map(sample => {
        const seconds = sample.ms / 1000;
        const [mean, error] = get(sample);
        const signed = key === "revenue";
        return tr(formatTime(seconds), percent(get(estimate(concentrated, seconds)), signed, 4),
            percent(mean, signed, 4), percent(error, false, 4));
    }).join("");
}

byId("metric").addEventListener("change", showSamples);
configure(concentrated);
new ResizeObserver(drawPlots).observe(byId("charts"));
fetch("./propagation-sample.json").then(response => {
    if (!response.ok) throw new Error("Missing simulation results");
    return response.json();
}).then(data => {
    samples = data.samples;
    showSamples();
    configure(shares);
}).catch(() => {
    samples = null;
    configure(shares);
});
