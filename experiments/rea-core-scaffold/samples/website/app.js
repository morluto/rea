fetch('/api/items').then((response) => response.json()).then((items) => { document.querySelector('#items').textContent = `${items.length} items`; });
