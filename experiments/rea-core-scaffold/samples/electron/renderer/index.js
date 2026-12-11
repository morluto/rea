document.querySelector('#search').addEventListener('input', async (event) => {
  const result = await window.notes.search(event.target.value);
  document.querySelector('#result').textContent = `${result.matches.length} results`;
});
