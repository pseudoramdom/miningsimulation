(() => {
  "use strict";

  if (location.protocol === "file:" && !document.getElementById("frEmbeddedWorker")) {
    location.replace("../standalone/index.html" + location.search + location.hash);
    return;
  }

  const appName = document.title;
  const titles = {
    study: appName,
    replay: "Replay",
    controls: "Experiment",
    results: "Results",
  };
  const pages = Object.keys(titles).map(id => document.getElementById(id));
  const navigation = document.querySelector(".race-nav");
  const method = document.getElementById("method");
  const resultsLink = document.getElementById("navResults");
  const resultsPage = document.querySelector(".rr-page");
  const fullReport = document.getElementById("fullReport");
  let lastResult;
  let showError = false;
  let openedSweepReport = false;

  function showPage(moveFocus) {
    const fragment = location.hash.slice(1);
    const section = document.getElementById(fragment);
    const inStudy = section?.matches("#study :is(.chapter, .relay-choice, details)[id]");
    let id = inStudy ? "study" : fragment || "study";
    if (!Object.hasOwn(titles, id) || (id === "results" && !lastResult && !showError)) {
      id = id === "results" ? "controls" : "study";
      history.replaceState(null, "", "#" + id);
    }
    const page = document.getElementById(id);
    for (const item of pages) item.hidden = item !== page;
    window.forkReplay.show(id === "replay");
    document.title = id === "study" ? appName : titles[id] + " · " + appName;
    for (const link of navigation.querySelectorAll("a")) {
      if (link.hash === "#" + id) link.setAttribute("aria-current", "page");
      else link.removeAttribute("aria-current");
    }
    if (inStudy) {
      if (section.matches("details")) section.open = true;
      if (moveFocus) {
        const target = section.querySelector("summary, h2");
        if (target.matches("h2")) target.tabIndex = -1;
        target.focus({preventScroll: true});
      }
      section.scrollIntoView();
    } else if (moveFocus) {
      page.tabIndex = -1;
      page.focus({preventScroll: true});
      window.scrollTo(0, 0);
    }
  }

  function openResults() {
    resultsLink.hidden = false;
    if (location.hash !== "#results") {
      history.pushState(null, "", "#results");
      showPage(true);
    }
  }

  window.forkRacePage = {
    onRun(result, error) {
      const newRun = result !== lastResult;
      showError = false;
      resultsPage.hidden = false;
      lastResult = result;
      for (const id of ["replayRun", "replayGrid", "studyPublished", "studyPreview", "studyRun", "boundRun"]) {
        document.getElementById(id).disabled = result.status === "running";
      }
      document.getElementById("frJob").hidden = result.status === "complete";
      fullReport.hidden = !result.completed_scenarios;
      if (newRun) {
        openedSweepReport = false;
        fullReport.open = false;
        fullReport.querySelector("summary").textContent = result.scenario_count > 1
          ? "Explore configurations and uncertainty intervals"
          : "Inspect reward shares, timing and uncertainty";
      }
      if (result.scenario_count > 1 && result.completed_scenarios > 0 && !openedSweepReport) {
        fullReport.open = true;
        openedSweepReport = true;
      }
      window.forkRaceResults.update(result, error);
      if (newRun) openResults();
    },
    onStartError() {
      showError = true;
      resultsPage.hidden = true;
      fullReport.hidden = true;
      openResults();
    },
  };

  document.querySelector(".skip-link").addEventListener("click", event => {
    event.preventDefault();
    document.getElementById("main").focus();
  });
  method.addEventListener("toggle", () => {
    if (!method.open && location.hash === "#method") history.replaceState(null, "", "#study");
  });
  window.addEventListener("hashchange", () => showPage(true));
  showPage(false);
})();
