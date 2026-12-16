(() => {
  "use strict";

  const appName = document.title;
  const titles = {
    controls: "Experiment",
    results: "Results",
  };
  const pages = Object.keys(titles).map(id => document.getElementById(id));
  const navigation = document.querySelector(".race-nav");
  const resultsLink = document.getElementById("navResults");
  const fullReport = document.getElementById("fullReport");
  let lastResult;
  let showError = false;

  function showPage(moveFocus) {
    const fragment = location.hash.slice(1);
    let id = fragment || "controls";
    if (!Object.hasOwn(titles, id) || (id === "results" && !lastResult && !showError)) {
      id = "controls";
      history.replaceState(null, "", "#" + id);
    }
    const page = document.getElementById(id);
    for (const item of pages) item.hidden = item !== page;
    document.title = titles[id] + " · " + appName;
    for (const link of navigation.querySelectorAll("a")) {
      if (link.hash === "#" + id) link.setAttribute("aria-current", "page");
      else link.removeAttribute("aria-current");
    }
    if (moveFocus) {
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
    onRun(result) {
      const newRun = result !== lastResult;
      showError = false;
      lastResult = result;
      document.getElementById("frJob").hidden = result.status === "complete";
      fullReport.hidden = !result.completed_scenarios;
      if (newRun) openResults();
    },
    onStartError() {
      showError = true;
      fullReport.hidden = true;
      openResults();
    },
  };

  document.querySelector(".skip-link").addEventListener("click", event => {
    event.preventDefault();
    document.getElementById("main").focus();
  });
  window.addEventListener("hashchange", () => showPage(true));
  showPage(false);
})();
