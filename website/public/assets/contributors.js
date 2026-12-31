let t = (message, { count }) => message.replace("{count}", () => count);

const search = document.querySelector("[data-contributors-search]");
const input = document.getElementById("contributor-search");
const status = document.querySelector("[data-contributors-status]");
const empty = document.querySelector("[data-contributors-empty]");
const people = Array.from(document.querySelectorAll("[data-contributor]"));

if (search && input && status && empty) {
  function filterContributors() {
    const query = input.value
      .normalize("NFKC")
      .trim()
      .replace(/^@/, "")
      .replaceAll(/[İı]/g, "i")
      .toLowerCase();
    let count = 0;
    for (const person of people) {
      const matches = person
        .getAttribute("data-contributor")
        .toLowerCase()
        .includes(query);
      person.hidden = !matches;
      if (matches) count += 1;
    }
    status.textContent = t("Contributors: {count}", {
      count: count.toLocaleString(document.documentElement.lang || undefined),
    });
    empty.hidden = count !== 0;
  }

  input.addEventListener("keydown", (event) => {
    if (event.defaultPrevented || event.key !== "Escape") return;
    if (!input.value && !event.isComposing) return;
    event.preventDefault();
    if (event.isComposing) return;
    input.value = "";
    filterContributors();
  });
  input.addEventListener("input", filterContributors);
  input.addEventListener("search", filterContributors);
  window.addEventListener("pageshow", filterContributors);
  const initialQuery = new URLSearchParams(window.location.search).get(
    "contributor",
  );
  if (initialQuery !== null) input.defaultValue = initialQuery;
  filterContributors();
  search.hidden = false;
  import("./i18n.js").then(
    ({ t: translateLabel }) => {
      t = translateLabel;
      filterContributors();
    },
    (cause) => {
      console.error("Contributor label translation failed", cause);
    },
  );
}
